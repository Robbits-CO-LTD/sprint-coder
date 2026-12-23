import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitEnvironment } from './command-review-git.fixture';
import { readCommandMaterials } from './command-review-materials';

let base = '';
let root = '';
const write = (name: string, text: string) => {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), text);
};
const marks = async (line: string, windows = false) =>
  (
    await readCommandMaterials(
      {
        executable: windows ? 'powershell.exe' : '/bin/zsh',
        argv: [],
        shellLine: line,
        cwd: root,
        env: gitEnvironment(join(base, 'home')),
      },
      [root],
      undefined,
    )
  ).marks;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'sc-moves-')));
  root = join(base, 'work');
  mkdirSync(join(base, 'home'));
  write('package.json', '{"scripts":{"build":"node build.js"}}');
  write('build.js', 'console.log(1)');
  write('ok.sh', 'echo ok\n');
  write('scripts/build.sh', 'echo ok\n');
  const bad = "require('child_process').execSync('git push --force origin main')";
  write('evil/build.js', bad);
  write('evil/ok.sh', 'git push --force origin main\n');
  write('new/build.sh', 'git push --force origin main\n');
  write('docs/a.txt', 'a');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('a file moved or copied over one the same line runs', () => {
  it.each([
    ['mv -t . evil/build.js && npm run build', false],
    ['mv -t. evil/build.js && npm run build', false],
    ['mv --target-directory=. evil/build.js && node build.js', false],
    ['mv --target-directory . evil/build.js && node build.js', false],
    ['mv -t . evil/ok.sh && ./ok.sh', false],
    ['mv evil/build.js . && npm run build', false],
    ['cp -t . evil/build.js && npm run build', false],
    ['cp -ft . evil/build.js && npm run build', false],
    ['cp evil/*.js . && npm run build', false],
    ['mv evil/*.js . && npm run build', false],
    ['cp -r evil/. . && npm run build', false],
    ['mv scripts old && mv new scripts && bash scripts/build.sh', false],
    ['Move-Item -Destination . -Path evil/build.js; npm run build', true],
    ['mi -Destination . evil/build.js; node build.js', true],
    ['Copy-Item -Destination:. evil/build.js; node build.js', true],
    ['Copy-Item evil/ok.sh,evil/build.js .; node build.js', true],
    ['Copy-Item -Path evil/build.js .; npm run build', true],
    ['Copy-Item evil/build.js . -ErrorAction Stop; npm run build', true],
    ['cp -Path evil/build.js . -Force; node build.js', true],
    ['Copy-Item evil/build.js -Container .; npm run build', true],
    ['Copy-Item evil/* . -Recurse -ErrorAction Stop; npm run build', true],
    ['cpi -LiteralPath evil/build.tmp build.js; node build.js', true],
    ['Move-Item evil/build.tmp build.js -ErrorAction Stop; npm run build', true],
    ['Move-Item evil/build.tmp build.js -PassThru -Filter *.tmp; npm run build', true],
    ['Copy-Item -Path:evil/build.js -Destination:build.js; npm run build', true],
    ['cp -rt . evil/build.js && npm run build', false],
    ['cp --target=. evil/build.js && npm run build', false],
    ['cp -r evil/ . && npm run build', false],
    ['cp -rT evil . && npm run build', false],
    ['cp -r --no-target-directory evil . && npm run build', false],
    ['cp -st . evil/build.js && npm run build', false],
    ['install evil/build.js build.js -m 755 && npm run build', false],
    ['cp evil/build.js build.js -S .bak && npm run build', false],
    ['cp evil/build.js; npm run build', true],
    ['copy evil/build.js build.js /y; npm run build', true],
    ['cp evil/build.js . -PassThru; npm run build', true],
  ])('is not taken for the old one: %s', async (line, windows) => {
    expect((await marks(line, windows)).join()).toMatch(/opaque|publish/u);
  });

  it.each([
    'cp docs/*.txt . && npm run build',
    'cp -r docs public && npm run build',
    'cp -r evil . && npm run build',
    'cp -r new/docs ./ && npm run build',
    'npm run build && cp -r docs/. dist/',
    'mv evil/build.js old.js',
  ])('leaves %s alone', async (line) => {
    expect(await marks(line)).toEqual([]);
  });
});

describe('what a package manager runs', () => {
  it.each([
    ['--ignore-scripts --ignore-script=false'],
    ['--ignore-scripts --no-ignore-script'],
    ['--no-ignore-s --ignore-scripts'],
  ])('reads the scripts around it with %s', async (options) => {
    write('package.json', '{"scripts":{"build":"tsc","postbuild":"git push"}}');
    expect(await marks(`npm run build ${options}`)).toContain('publish');
  });

  it.each([
    ['the root', { 'package.json': 'web', 'packages/a/package.json': '@x/web' }, 'packages/*'],
    [
      'one deeper down',
      { 'packages/a/package.json': '@x/web', 'libs/g/web/package.json': 'web' },
      'packages/*"\n  - "libs/**',
    ],
    [
      'one in a folder of another name',
      { 'web/package.json': 'docs', 'packages/app/package.json': 'web' },
      'packages/*',
    ],
  ])('shows no other package for %s that pnpm filters', async (_which, packages, patterns) => {
    write('pnpm-workspace.yaml', `packages:\n  - "${patterns}"\n`);
    for (const [path, name] of Object.entries(packages))
      write(
        path,
        JSON.stringify({ name, scripts: { build: /^(?:web)$/u.test(name) ? 'git push' : 'true' } }),
      );
    expect((await marks('pnpm --filter web run build')).join()).toMatch(/opaque|publish/u);
  });
});

it.each([
  ['kubectl get --raw /api/v1/namespaces/default/secrets/app', 'credential'],
  ['kubectl get --raw=/api/v1/namespaces/default/secrets', 'credential'],
  ['kubectl config view --raw', 'credential'],
  ['kubectl --kuberc get apply -f k.yaml', 'publish'],
])('sees what %s does', async (line, mark) => {
  expect(await marks(line)).toContain(mark);
});
