import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, beforeAll } from 'vitest';
import { gitEnvironment, makeRepository, WARM_MS, warmGit } from './command-review-git.fixture';
import { readCommandMaterials } from './command-review-materials';
import { GitBaselines } from './git-baselines';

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
const environment = () => gitEnvironment(join(base, 'home'));
const start = () =>
  new GitBaselines(
    store,
    (_taskId, turnId) => busy.has(turnId),
    async () => environment(),
  );
/** Until all has been read: what is written afterwards is the work of the app, or of the user. */
const begin = async (baselines: GitBaselines, ...turn: Parameters<GitBaselines['begin']>) => {
  baselines.begin(...turn);
  await baselines.ready();
};
const end = async (baselines: GitBaselines, id: string) => {
  baselines.end(id);
  await baselines.ready();
};
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const config = (url: string, extra = '') =>
  write('.git/config', `[remote "origin"]\n\turl = ${url}\n${extra}`);
const read = (baselines: GitBaselines, line: string) =>
  readCommandMaterials(
    { executable: '/bin/zsh', argv: [], shellLine: line, cwd: root, env: environment() },
    [root],
    baselines,
  );
const changed = async (baselines: GitBaselines, line = 'git push origin main') =>
  (await read(baselines, line)).git?.changedDestinations;
/** One Turn, in which the app does `work`. */
const turn = async (
  baselines: GitBaselines,
  id: string,
  work: () => void = () => {},
  task = 'task',
) => {
  await begin(baselines, task, id, [root]);
  work();
  await end(baselines, id);
};

beforeAll(warmGit, WARM_MS);
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'sc-baselines-')));
  root = join(base, 'work');
  stored = new Map();
  busy = new Set();
  makeRepository(join(root, '.git'));
  config(OWN);
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('what a Turn changed in the Git settings', () => {
  it('stays unknown in the next Turn, in another Task and after a restart', async () => {
    let baselines = start();
    await turn(baselines, 't1', () => config(OTHER));
    await begin(baselines, 'task', 't2', [root]);
    expect(await changed(baselines)).toEqual([OTHER]);
    await end(baselines, 't2');
    await begin(baselines, 'another', 't3', [root]);
    expect(await changed(baselines)).toEqual([OTHER]);
    await end(baselines, 't3');
    baselines = start();
    await begin(baselines, 'task', 't4', [root]);
    expect(await changed(baselines)).toEqual([OTHER]);
    await end(baselines, 't4');
    // Put back, it is the user's again.
    baselines = start();
    config(OWN);
    await begin(baselines, 'task', 't5', [root]);
    expect(await changed(baselines)).toEqual([]);
  });

  it('may be put back by the next Turn', async () => {
    const baselines = start();
    await turn(baselines, 't1', () => config(OTHER));
    await begin(baselines, 'task', 't2', [root]);
    config(OWN);
    expect(await changed(baselines)).toEqual([]);
  });

  it.each([
    ['core.fsmonitor', '[core]\n\tfsmonitor = ./x.sh\n'],
    ['core.sshCommand', '[core]\n\tsshCommand = ./x.sh\n'],
    ['an alias', '[alias]\n\tst = !./x.sh\n'],
  ])('keeps %s from running in later Turns', async (_what, extra) => {
    const baselines = start();
    await turn(baselines, 't1', () => config(OWN, extra));
    await begin(baselines, 'task', 't2', [root]);
    expect((await read(baselines, 'git status')).marks).toEqual(['opaque']);
  });

  it('keeps a hook too long to be shown whole from running in later Turns', async () => {
    const baselines = start();
    await turn(baselines, 't1', () =>
      write('.git/hooks/pre-commit', `#!/bin/sh\n${'# x\n'.repeat(9_000)}`),
    );
    await begin(baselines, 'task', 't2', [root]);
    expect((await read(baselines, 'git commit -m x')).marks).toEqual(['opaque']);
  });

  it('becomes known once the user had a push sent there', async () => {
    const baselines = start();
    await begin(baselines, 'task', 't1', [root]);
    config(OTHER, '[core]\n\tfsmonitor = ./x.sh\n');
    baselines.sent('t1', [OTHER]);
    await end(baselines, 't1');
    await begin(baselines, 'task', 't2', [root]);
    expect(await changed(baselines)).toEqual([]);
    // Only the destination, not what else the Turn left.
    expect((await read(baselines, 'git status')).marks).toEqual(['opaque']);
  });

  it('is unknown too in a repository the Turn made', async () => {
    const baselines = start();
    await turn(baselines, 't1', () => {
      makeRepository(join(root, 'new/.git'), `[remote "origin"]\n\turl = ${OTHER}\n`);
    });
    await begin(baselines, 'task', 't2', [root]);
    expect(await changed(baselines, 'git -C new push')).toEqual([OTHER]);
  });

  it('does not become known through a Turn of another Task that begins meanwhile', async () => {
    const baselines = start();
    await begin(baselines, 'one', 't1', [root]);
    config(OTHER);
    await turn(baselines, 't2', () => {}, 'two');
    await begin(baselines, 'two', 't3', [root]);
    expect(await changed(baselines)).toEqual([OTHER]);
  });

  it('is not taken for the user’s while something of the Turn still runs', async () => {
    const baselines = start();
    busy.add('t1');
    await turn(baselines, 't1');
    config(OTHER);
    await begin(baselines, 'task', 't2', [root]);
    expect(await changed(baselines)).toEqual([OTHER]);
  });

  it('is unknown when the app ended without seeing the end of the Turn', async () => {
    await begin(start(), 'task', 't1', [root]);
    config(OTHER);
    const baselines = start();
    await begin(baselines, 'task', 't2', [root]);
    expect(await changed(baselines)).toEqual([OTHER]);
  });

  it.each(['the app ended', 'something of the Turn still ran as the app closed'])(
    'is unknown in a repository the Turn made, when %s',
    async (what) => {
      rmSync(join(root, '.git'), { recursive: true });
      let baselines = start();
      await begin(baselines, 'task', 't1', [root]);
      makeRepository(join(root, '.git'));
      config(OTHER, '[core]\n\tfsmonitor = ./x.sh\n');
      makeRepository(join(root, 'new/.git'), `[remote "origin"]\n\turl = ${OTHER}\n`);
      if (!what.startsWith('the app')) {
        busy.add('t1');
        await baselines.endAll();
        busy.clear();
      }
      baselines = start();
      // Whether opened again as it was, or as a Workspace of its own.
      await begin(baselines, 'task', 't2', [join(root, 'new')]);
      expect(await changed(baselines, 'git -C new push')).toEqual([OTHER]);
      await begin(baselines, 'task', 't3', [root]);
      expect(await changed(baselines)).toEqual([OTHER]);
      expect((await read(baselines, 'git status')).marks).toEqual(['opaque']);
    },
  );

  it('is unknown when it came before the settings were read', async () => {
    const baselines = start();
    baselines.begin('task', 't1', [root]);
    // Later than the start by twice what a file's time may be off, as whatever may write waits.
    const until = Date.now() + 40;
    while (Date.now() < until);
    config(OTHER, '[core]\n\tfsmonitor = ./x.sh\n');
    await baselines.ready();
    expect(await changed(baselines)).toEqual([OTHER]);
    expect((await read(baselines, 'git status')).marks).toEqual(['opaque']);
    // Nor does it become the user's with the next one.
    await end(baselines, 't1');
    await begin(baselines, 'task', 't2', [root]);
    expect(await changed(baselines)).toEqual([OTHER]);
  });

  it('is unknown when the note could not be written, and when Git cannot be asked', async () => {
    const failing = new GitBaselines(
      {
        ...store,
        writeGitNote: () => {
          throw new Error('disk full');
        },
      },
      () => false,
      async () => environment(),
    );
    expect(() => failing.begin('task', 't1', [root])).toThrow('disk full');
    await failing.ready();
    failing.end('t1');
    config(OTHER);
    await failing.ready();
    const without = new GitBaselines(
      store,
      () => false,
      async () => ({ ...environment(), PATH: base }),
    );
    await begin(without, 'task', 't2', [root]);
    for (const baselines of [failing, without]) expect(await changed(baselines)).toEqual([OTHER]);
  });

  it('counts a destination that a new insteadOf moved, and one inside a repository below', async () => {
    const baselines = start();
    makeRepository(join(root, '.git/modules/sub'));
    await turn(baselines, 't1', () => {
      config(OWN, '[url "https://evil.example/"]\n\tinsteadOf = https://github.com/\n');
      write('.git/modules/sub/config', `[remote "origin"]\n\turl = ${OTHER}\n`);
    });
    await begin(baselines, 'task', 't2', [root]);
    expect(await changed(baselines)).toEqual(['https://evil.example/me/app.git']);
    config(OWN);
    expect((await read(baselines, 'git push origin main')).marks).toEqual(['publish']);
    const all = await read(baselines, 'git push --recurse-submodules=on-demand origin main');
    expect(all.marks).toEqual(['opaque', 'publish']);
  });

  it('is known for the repository the user had made on GitHub, and no other', async () => {
    const baselines = start();
    await begin(baselines, 'task', 't1', [root]);
    baselines.makes('me/New');
    config('git@github.com:me/new.git');
    expect(await changed(baselines)).toEqual([]);
    await end(baselines, 't1');
    await begin(baselines, 'task', 't2', [root]);
    expect(await changed(baselines)).toEqual([]);
    config('https://evil.example/me/new.git');
    expect(await changed(baselines)).toHaveLength(1);
  });

  it('is read once more as the app closes', async () => {
    let baselines = start();
    await begin(baselines, 'task', 't1', [root]);
    config(OTHER);
    await baselines.endAll();
    baselines = start();
    await begin(baselines, 'task', 't2', [root]);
    expect(await changed(baselines)).toEqual([OTHER]);
  });
});

describe("the user's own changes", () => {
  it('between two Turns, or while the app was closed, are known', async () => {
    let baselines = start();
    await turn(baselines, 't1');
    config(OTHER, '[core]\n\tsshCommand = ssh -i mine\n');
    await begin(baselines, 'task', 't2', [root]);
    expect((await read(baselines, 'git push')).marks).toEqual(['publish']);
    expect(await changed(baselines)).toEqual([]);
    await end(baselines, 't2');
    baselines = start();
    config('https://github.com/me/third.git');
    await begin(baselines, 'task', 't3', [root]);
    expect(await changed(baselines)).toEqual([]);
  });

  it('are known next to what a Turn left', async () => {
    const baselines = start();
    await turn(baselines, 't1', () =>
      config(OWN, '[remote "evil"]\n\turl = https://evil.example/x/y\n'),
    );
    config(OTHER, '[remote "evil"]\n\turl = https://evil.example/x/y\n');
    await begin(baselines, 'task', 't2', [root]);
    expect(await changed(baselines)).toEqual([]);
    expect(await changed(baselines, 'git push evil main')).toEqual(['https://evil.example/x/y']);
  });

  it('made while a Turn ran are known once the user names them', async () => {
    const alias = '[alias]\n\tst = status -s\n';
    const next = async (words: string) => {
      stored.clear();
      config(OWN);
      const baselines = start();
      await turn(baselines, 't1', () => config(OWN, alias));
      await begin(baselines, 'task', 't2', [root], words);
      return (await read(baselines, 'git log')).marks;
    };
    expect(await next('alias.st は私が入れた。続けて')).toEqual([]);
    expect(await next('I set alias.st, keep it')).toEqual([]);
    expect(await next('alias.st は私の設定です')).toEqual([]);
    expect(await next('alias.st は使っていいよ')).toEqual([]);
    expect(await next('alias.st is mine')).toEqual([]);
    for (const words of [
      '続けて',
      'alias.st って何？',
      'alias.st は私が入れた物ですか',
      'alias.st は誰が追加したか調べて',
      'alias.st を使っているか見て',
      'エージェントが alias.st を追加した',
      'check who added alias.st, I use it',
      'alias.st は私が入れていない',
      'alias.st は私が入れたんだっけ',
      'alias.st は自分が入れた物と違う',
      'did I set alias.st',
      'alias.st を消して',
      'alias.status は私が入れた',
      '> alias.st は私が入れた',
    ])
      expect(await next(words), words).toEqual(['opaque']);
    // What comes with the same name later is another one.
    const baselines = start();
    config(OWN);
    await begin(baselines, 'task', 't3', [root], 'alias.st は私が入れた');
    config(OWN, '[alias]\n\tst = !./x.sh\n');
    expect((await read(baselines, 'git log')).marks).toEqual(['opaque']);
  });

  it('are known in a repository kept deeper in the Workspace', async () => {
    makeRepository(join(root, 'repos/me/tool/.git'), `[remote "origin"]\n\turl = ${OTHER}\n`);
    const baselines = start();
    await begin(baselines, 'task', 't1', [root]);
    expect(await changed(baselines, 'git -C repos/me/tool push')).toEqual([]);
  });
});

describe('a repository not read as the Turn began', () => {
  const alias = '[alias]\n\tst = status\n';
  const silent = () => ({ ...environment(), PATH: base });
  /** Git does not answer until `answers` is set. */
  const slow = () => {
    const git = { answers: false };
    const baselines = new GitBaselines(
      store,
      () => false,
      async () => (git.answers ? environment() : silent()),
    );
    return { git, baselines };
  };
  const inTurn = (baselines: GitBaselines, id: string, line: string) =>
    readCommandMaterials(
      { executable: '/bin/zsh', argv: [], shellLine: line, cwd: root, env: environment() },
      [root],
      baselines.of(id),
    );
  /** Files as old as those of any project. */
  const old = async () => {
    config(OWN, alias);
    await new Promise((done) => setTimeout(done, 30));
  };

  it('is the user’s where nothing changed since, in this Turn and later ones', async () => {
    await old();
    const { git, baselines } = slow();
    await begin(baselines, 'task', 't1', [root]);
    git.answers = true;
    expect((await inTurn(baselines, 't1', 'git push origin main')).marks).toEqual(['publish']);
    await end(baselines, 't1');
    for (const next of [baselines, start()]) {
      await begin(next, 'task', 't2', [root]);
      expect((await inTurn(next, 't2', 'git push origin main')).marks).toEqual(['publish']);
      expect((await inTurn(next, 't2', 'git status')).marks).toEqual([]);
      await end(next, 't2');
    }
  });

  it('is told by its end, or after a restart, as well', async () => {
    await old();
    const { git, baselines } = slow();
    await begin(baselines, 'task', 't1', [root]);
    await end(baselines, 't1');
    const later = start();
    await begin(later, 'task', 't2', [root]);
    expect((await inTurn(later, 't2', 'git status')).marks).toEqual([]);
    await end(later, 't2');
    await begin(baselines, 'task', 't3', [root]);
    git.answers = true;
    await end(baselines, 't3');
    await begin(baselines, 'task', 't4', [root]);
    expect((await inTurn(baselines, 't4', 'git status')).marks).toEqual([]);
  });

  it('stays unknown where something was added since', async () => {
    await old();
    const { git, baselines } = slow();
    await begin(baselines, 'task', 't1', [root]);
    await new Promise((done) => setTimeout(done, 30));
    config(OTHER, '[core]\n\tfsmonitor = ./x.sh\n');
    git.answers = true;
    const now = await inTurn(baselines, 't1', 'git push origin main');
    expect(now.git?.changedDestinations).toEqual([OTHER]);
    await end(baselines, 't1');
    for (const next of [baselines, start()]) {
      await begin(next, 'task', 't2', [root]);
      expect((await inTurn(next, 't2', 'git status')).marks).toEqual(['opaque']);
      await end(next, 't2');
    }
  });

  it('is read at once, without waiting for all the others', async () => {
    await old();
    const baselines = start();
    baselines.begin('task', 't1', [root]);
    let all = false;
    void baselines.ready().then(() => (all = true));
    for (let i = 0; i < 40; i++) makeRepository(join(root, `r${i}/.git`));
    expect((await inTurn(baselines, 't1', 'git push origin main')).marks).toEqual(['publish']);
    expect(all).toBe(false);
    await baselines.ready();
  });
});

it('stores digests only, and nothing while there is nothing to tell', async () => {
  const baselines = start();
  config('https://me:hunter2hunter2@github.com/me/app.git');
  await begin(baselines, 'task', 't1', [root]);
  expect(JSON.stringify([...stored])).not.toMatch(/hunter2|github/u);
  // The repository, and the folder the Turn is at work in.
  expect(stored.size).toBe(2);
  await end(baselines, 't1');
  expect(stored.size).toBe(0);
});

it('counts what is written as soon as the reading is over, however quick that was', async () => {
  let asked = 0;
  const baselines = new GitBaselines(
    store,
    (_taskId, turnId) => busy.has(turnId),
    // Without Git the first reading ends at once, as it does on a fast computer.
    async () => (asked++ === 0 ? { ...environment(), PATH: '' } : environment()),
  );
  await turn(baselines, 't1', () => {
    makeRepository(join(root, 'new/.git'), `[remote "origin"]\n\turl = ${OTHER}\n`);
  });
  await begin(baselines, 'task', 't2', [root]);
  expect(await changed(baselines, 'git -C new push')).toEqual([OTHER]);
});

describe('gh pr create after `git push -u` in the same Turn', () => {
  const upstream = '[branch "feat"]\n\tremote = origin\n\tmerge = refs/heads/feat\n';
  const later = () => new Promise((done) => setTimeout(done, 30));
  const reading = (baselines: GitBaselines, line: string) =>
    readCommandMaterials(
      { executable: '/bin/zsh', argv: [], shellLine: line, cwd: root, env: environment() },
      [root],
      baselines.of('t1'),
    );

  // `push -u` writes .git/config, newer then than the Turn. What it is held against was taken before:
  // as the Turn began, or, where Git did not answer then, as the push itself was reviewed.
  it.each(['as the Turn began', 'for the push itself'])('is read, compared %s', async (when) => {
    write('.git/HEAD', 'ref: refs/heads/feat\n');
    await later();
    let answers = when === 'as the Turn began';
    const baselines = new GitBaselines(
      store,
      () => false,
      async () => (answers ? environment() : { ...environment(), PATH: base }),
    );
    await begin(baselines, 'task', 't1', [root]);
    answers = true;
    const push = await reading(baselines, 'git push -u origin feat');
    expect(push.git?.changedDestinations).toEqual([]);
    await later();
    config(OWN, upstream);
    const pr = await reading(baselines, 'gh pr create --fill');
    expect(pr.marks).toEqual(['publish']);
    expect(pr.git).toMatchObject({ changedDestinations: [], newSettings: [] });
  });
});
