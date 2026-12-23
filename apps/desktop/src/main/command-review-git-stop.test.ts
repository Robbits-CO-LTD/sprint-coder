import * as childProcess from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('reads a Git that takes 1.7 s to answer each question', async () => {
    hung.late = 1_700;
    const { materials } = await collect({});
    expect(materials.marks).not.toContain('opaque');
  });

  it('reads as ever within the limit', async () => {
    const { materials } = await collect({ signal: new AbortController().signal });
    expect(materials.marks).not.toContain('opaque');
  });
});
