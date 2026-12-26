import * as childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll } from 'vitest';
import { makeRepository, WARM_MS, warmGit } from './command-review-git.fixture';
import { readGitState, readRepositories } from './command-review-git';
import { readCommandMaterials } from './command-review-materials';

/** While set, every question to Git goes to a process that never answers, or answers late. */
const hung = vi.hoisted(() => ({ on: false, late: 0, children: [] as unknown[] }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof childProcess>();
  return {
    ...real,
    spawn: (...asked: Parameters<typeof real.spawn>) => {
      if (hung.late > 0) {
        // Git itself, but started late, as Apple's `/usr/bin/git` can be.
        const script = `setTimeout(() => process.exit(require('node:child_process').spawnSync(${JSON.stringify(
          asked[0],
        )}, ${JSON.stringify(asked[1])}, { stdio: 'inherit' }).status), ${hung.late})`;
        return real.spawn(process.execPath, ['-e', script], asked[2]!);
      }
      if (!hung.on) return real.spawn(...asked);
      const child = real.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], asked[2]!);
      hung.children.push(child);
      return child;
    },
  };
});

const env = process.env as Record<string, string>;
let root: string;
beforeAll(warmGit, WARM_MS);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'review-stop-'));
  childProcess.execFileSync('git', ['init', '-q', root]);
  childProcess.execFileSync('git', [
    '-C',
    root,
    'remote',
    'add',
    'origin',
    'https://github.com/me/app.git',
  ]);
});
afterEach(async () => {
  hung.on = false;
  hung.late = 0;
  hung.children = [];
  // A Git killed by a stop may hold the folder for a moment yet.
  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const collect = async (
  options: Parameters<typeof readCommandMaterials>[3],
  prepare?: () => Promise<void>,
) => {
  const started = performance.now();
  const materials = await readCommandMaterials(
    { executable: '/bin/zsh', argv: [], shellLine: 'git push origin main', cwd: root, env },
    [root],
    prepare && { get: () => undefined, made: () => false, prepare },
    options,
  );
  return { materials, took: performance.now() - started };
};
const forever = () => new Promise<void>(() => {});
const ended = () =>
  vi.waitFor(() => {
    for (const child of hung.children as childProcess.ChildProcess[])
      expect(child.signalCode).toBe('SIGKILL');
  });

describe('collecting what the review reads', () => {
  it('ends at its limit when Git hangs, unconfirmed, and ends the Git it started', async () => {
    hung.on = true;
    const { materials, took } = await collect({ limitMs: 300 });
    expect(materials.marks).toContain('opaque');
    expect(materials.isCurrent()).toBe(false);
    expect(took).toBeLessThan(1500);
    expect(hung.children.length).toBeGreaterThan(0);
    await ended();
  });

  it('ends at its limit when the baseline is never ready', async () => {
    const { materials, took } = await collect({ limitMs: 1500 }, forever);
    expect(materials.marks).toContain('opaque');
    expect(materials.isCurrent()).toBe(false);
    expect(took).toBeLessThan(3000);
  });

  it.each(['Git', 'the baseline'])('ends at once on a stop while %s hangs', async (what) => {
    hung.on = what === 'Git';
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    const { materials, took } = await collect(
      { signal: stop.signal },
      what === 'Git' ? undefined : forever,
    );
    expect(materials.marks).toContain('opaque');
    expect(took).toBeLessThan(1000);
    await ended();
  });

  it('gives what was cut off a digest of its own, so that no refusal of it is kept', async () => {
    // Before anything was read and kept.
    hung.on = true;
    const unread = (await collect({ limitMs: 300 })).materials.digest;
    expect((await collect({ limitMs: 300 })).materials.digest).not.toBe(unread);
    hung.on = false;
    const cut = () => collect({ limitMs: 1500 }, forever);
    const first = (await cut()).materials.digest;
    expect((await cut()).materials.digest).not.toBe(first);
  });

  it.each([1_700, 4_000])(
    'reads a Git that takes %i ms to answer each question',
    async (late) => {
      hung.late = late;
      const { materials } = await collect({});
      expect(materials.marks).not.toContain('opaque');
    },
    60_000,
  );

  it('reads as ever within the limit', async () => {
    const { materials } = await collect({ signal: new AbortController().signal });
    expect(materials.marks).not.toContain('opaque');
  });
});

describe('reading the repositories of a Workspace', () => {
  it('ends the Git still running at its limit, and tells that some are missing', async () => {
    hung.on = true;
    const onLate = vi.fn();
    const started = performance.now();
    expect((await readRepositories([root], env, { onLate, limitMs: 300 })).size).toBe(0);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(onLate).toHaveBeenCalled();
    await ended();
  });

  it('counts an initialized submodule once', async () => {
    const names = Array.from({ length: 101 }, (_, i) => `s${i}`);
    for (const name of names) {
      makeRepository(join(root, '.git', 'modules', name));
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, '.git'), `gitdir: ../.git/modules/${name}\n`);
    }
    const sha = '1'.repeat(40);
    childProcess.execFileSync('git', [
      ...['-C', root, 'update-index', '--add'],
      ...names.flatMap((name) => ['--cacheinfo', `160000,${sha},${name}`]),
    ]);
    expect((await readGitState(root, env))?.state).toBeTruthy();
  }, 60_000);
});
