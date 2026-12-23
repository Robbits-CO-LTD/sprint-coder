import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type * as Os from 'node:os';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCommandMaterials } from './command-review-materials';
import { GitBaselines } from './git-baselines';

// The user's own Git settings must not decide what these tests see.
const home = vi.hoisted(() => ({ path: '' }));
vi.mock('node:os', async (original) => {
  const os = await original<typeof Os>();
  return { ...os, homedir: () => home.path || os.homedir() };
});

const OWN = 'https://github.com/me/app.git';
const OTHER = 'https://github.com/other/x.git';
let base = '';
let root = '';
let stored: Map<string, string>;
let busy: Set<string>;
const store = {
  readGitNote: (repository: string) => stored.get(repository) ?? null,
  writeGitNote: (repository: string, note: string | null) =>
    void (note === null ? stored.delete(repository) : stored.set(repository, note)),
};
const start = () => new GitBaselines(store, (_taskId, turnId) => busy.has(turnId));
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const config = (url: string, extra = '') =>
  write('.git/config', `[remote "origin"]\n\turl = ${url}\n${extra}`);
const read = (baselines: GitBaselines, line: string) =>
  readCommandMaterials(
    { executable: '/bin/zsh', argv: [], shellLine: line, cwd: root },
    [root],
    baselines,
  );
const changed = (baselines: GitBaselines, line = 'git push origin main') =>
  read(baselines, line).git?.changedDestinations;
/** One Turn, in which the app does `work`. */
const turn = (baselines: GitBaselines, id: string, work: () => void = () => {}, task = 'task') => {
  baselines.begin(task, id, [root]);
  work();
  baselines.end(id);
};

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'sc-baselines-')));
  vi.stubEnv('XDG_CONFIG_HOME', join(base, 'home'));
  home.path = join(base, 'home');
  root = join(base, 'work');
  stored = new Map();
  busy = new Set();
  config(OWN);
  write('.git/HEAD', 'ref: refs/heads/main\n');
});
afterEach(() => {
  home.path = '';
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe('what a Turn changed in the Git settings', () => {
  it('stays unknown in the next Turn, in another Task and after a restart', () => {
    let baselines = start();
    turn(baselines, 't1', () => config(OTHER));
    baselines.begin('task', 't2', [root]);
    expect(changed(baselines)).toEqual([OTHER]);
    baselines.end('t2');
    baselines.begin('another', 't3', [root]);
    expect(changed(baselines)).toEqual([OTHER]);
    baselines.end('t3');
    baselines = start();
    baselines.begin('task', 't4', [root]);
    expect(changed(baselines)).toEqual([OTHER]);
    baselines.end('t4');
    // Put back, it is the user's again.
    baselines = start();
    config(OWN);
    baselines.begin('task', 't5', [root]);
    expect(changed(baselines)).toEqual([]);
  });

  it('may be put back by the next Turn', () => {
    const baselines = start();
    turn(baselines, 't1', () => config(OTHER));
    baselines.begin('task', 't2', [root]);
    config(OWN);
    expect(changed(baselines)).toEqual([]);
  });

  it.each([
    ['core.fsmonitor', '[core]\n\tfsmonitor = ./x.sh\n'],
    ['core.sshCommand', '[core]\n\tsshCommand = ./x.sh\n'],
    ['an alias', '[alias]\n\tst = !./x.sh\n'],
  ])('keeps %s from running in later Turns', (_what, extra) => {
    const baselines = start();
    turn(baselines, 't1', () => config(OWN, extra));
    baselines.begin('task', 't2', [root]);
    expect(read(baselines, 'git status').marks).toEqual(['opaque']);
  });

  it('keeps a hook too long to be shown whole from running in later Turns', () => {
    const baselines = start();
    turn(baselines, 't1', () =>
      write('.git/hooks/pre-commit', `#!/bin/sh\n${'# x\n'.repeat(9_000)}`),
    );
    baselines.begin('task', 't2', [root]);
    expect(read(baselines, 'git commit -m x').marks).toEqual(['opaque']);
  });

  it('becomes known once the user had a push sent there', () => {
    const baselines = start();
    baselines.begin('task', 't1', [root]);
    config(OTHER, '[core]\n\tfsmonitor = ./x.sh\n');
    baselines.sent('t1', [OTHER]);
    baselines.end('t1');
    baselines.begin('task', 't2', [root]);
    expect(changed(baselines)).toEqual([]);
    // Only the destination, not what else the Turn left.
    expect(read(baselines, 'git status').marks).toEqual(['opaque']);
  });

  it('is unknown too in a repository the Turn made', () => {
    const baselines = start();
    turn(baselines, 't1', () => {
      write('new/.git/config', `[remote "origin"]\n\turl = ${OTHER}\n`);
      write('new/.git/HEAD', 'ref: refs/heads/main\n');
    });
    baselines.begin('task', 't2', [root]);
    expect(changed(baselines, 'git -C new push')).toEqual([OTHER]);
  });

  it('does not become known through a Turn of another Task that begins meanwhile', () => {
    const baselines = start();
    baselines.begin('one', 't1', [root]);
    config(OTHER);
    turn(baselines, 't2', () => {}, 'two');
    baselines.begin('two', 't3', [root]);
    expect(changed(baselines)).toEqual([OTHER]);
  });

  it('is not taken for the user’s while something of the Turn still runs', () => {
    const baselines = start();
    busy.add('t1');
    turn(baselines, 't1');
    config(OTHER);
    baselines.begin('task', 't2', [root]);
    expect(changed(baselines)).toEqual([OTHER]);
  });

  it('is unknown when the app ended without seeing the end of the Turn', () => {
    start().begin('task', 't1', [root]);
    config(OTHER);
    const baselines = start();
    baselines.begin('task', 't2', [root]);
    expect(changed(baselines)).toEqual([OTHER]);
  });

  it.each(['the app ended', 'something of the Turn still ran as the app closed'])(
    'is unknown in a repository the Turn made, when %s',
    (what) => {
      rmSync(join(root, '.git'), { recursive: true });
      let baselines = start();
      baselines.begin('task', 't1', [root]);
      config(OTHER, '[core]\n\tfsmonitor = ./x.sh\n');
      write('.git/HEAD', 'ref: refs/heads/main\n');
      write('new/.git/config', `[remote "origin"]\n\turl = ${OTHER}\n`);
      write('new/.git/HEAD', 'ref: refs/heads/main\n');
      if (!what.startsWith('the app')) {
        busy.add('t1');
        baselines.endAll();
        busy.clear();
      }
      baselines = start();
      // Whether opened again as it was, or as a Workspace of its own.
      baselines.begin('task', 't2', [join(root, 'new')]);
      expect(changed(baselines, 'git -C new push')).toEqual([OTHER]);
      baselines.begin('task', 't3', [root]);
      expect(changed(baselines)).toEqual([OTHER]);
      expect(read(baselines, 'git status').marks).toEqual(['opaque']);
    },
  );

  it('is read once more as the app closes', () => {
    let baselines = start();
    baselines.begin('task', 't1', [root]);
    config(OTHER);
    baselines.endAll();
    baselines = start();
    baselines.begin('task', 't2', [root]);
    expect(changed(baselines)).toEqual([OTHER]);
  });
});

describe("the user's own changes", () => {
  it('between two Turns, or while the app was closed, are known', () => {
    let baselines = start();
    turn(baselines, 't1');
    config(OTHER, '[core]\n\tsshCommand = ssh -i mine\n');
    baselines.begin('task', 't2', [root]);
    expect(read(baselines, 'git push').marks).toEqual(['publish']);
    expect(changed(baselines)).toEqual([]);
    baselines.end('t2');
    baselines = start();
    config('https://github.com/me/third.git');
    baselines.begin('task', 't3', [root]);
    expect(changed(baselines)).toEqual([]);
  });

  it('are known next to what a Turn left', () => {
    const baselines = start();
    turn(baselines, 't1', () => config(OWN, '[remote "evil"]\n\turl = https://evil.example/x/y\n'));
    config(OTHER, '[remote "evil"]\n\turl = https://evil.example/x/y\n');
    baselines.begin('task', 't2', [root]);
    expect(changed(baselines)).toEqual([]);
    expect(changed(baselines, 'git push evil main')).toEqual(['https://evil.example/x/y']);
  });

  it('made while a Turn ran are known once the user names them', () => {
    const alias = '[alias]\n\tst = status -s\n';
    const next = (words: string) => {
      stored.clear();
      config(OWN);
      const baselines = start();
      turn(baselines, 't1', () => config(OWN, alias));
      baselines.begin('task', 't2', [root], words);
      return read(baselines, 'git log').marks;
    };
    expect(next('alias.st は私が入れた。続けて')).toEqual([]);
    expect(next('I set alias.st, keep it')).toEqual([]);
    for (const words of [
      '続けて',
      'alias.st って何？',
      'alias.st は私が入れた物ですか',
      'alias.st は私が入れていない',
      'alias.st を消して',
      'alias.status は私が入れた',
      '> alias.st は私が入れた',
    ])
      expect(next(words), words).toEqual(['opaque']);
    // What comes with the same name later is another one.
    const baselines = start();
    config(OWN);
    baselines.begin('task', 't3', [root], 'alias.st は私が入れた');
    config(OWN, '[alias]\n\tst = !./x.sh\n');
    expect(read(baselines, 'git log').marks).toEqual(['opaque']);
  });

  it('are known in a repository kept deeper in the Workspace', () => {
    write('repos/me/tool/.git/config', `[remote "origin"]\n\turl = ${OTHER}\n`);
    write('repos/me/tool/.git/HEAD', 'ref: refs/heads/main\n');
    const baselines = start();
    baselines.begin('task', 't1', [root]);
    expect(changed(baselines, 'git -C repos/me/tool push')).toEqual([]);
  });
});

it('stores digests only, and nothing while there is nothing to tell', () => {
  const baselines = start();
  config('https://me:hunter2hunter2@github.com/me/app.git');
  baselines.begin('task', 't1', [root]);
  expect(JSON.stringify([...stored])).not.toMatch(/hunter2|github/u);
  // The repository, and the folder the Turn is at work in.
  expect(stored.size).toBe(2);
  baselines.end('t1');
  expect(stored.size).toBe(0);
});
