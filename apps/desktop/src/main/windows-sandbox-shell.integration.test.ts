import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CommandRunner, commandShell, prepareExecutionSpec } from './command-runner';
import { windowsConsoleEncoding } from './command-output-decoder';
import { sandboxRunnerPath } from './sandbox-runner';
import {
  configureWindowsSandboxTools,
  windowsSandboxToolsDirectory,
} from './windows-sandbox-tools';

const npm = join(dirname(process.execPath), 'node_modules', 'npm');
const available =
  process.platform === 'win32' &&
  existsSync(sandboxRunnerPath()) &&
  basename(process.execPath).toLowerCase() === 'node.exe' &&
  existsSync(npm);

/** Real AppContainer, real PowerShell; a Node installation the sandbox cannot read. */
describe.skipIf(!available)('shell lines in the Windows command sandbox', () => {
  let base = '';
  let installation = '';
  let workspace = '';
  let tools = '';

  beforeAll(async () => {
    // The real name: a temp folder can be given by its short one (`RUNNER~1`).
    base = await realpath(await mkdtemp(join(tmpdir(), 'sc-sandbox-shell-')));
    installation = join(base, 'node home');
    workspace = join(base, "作業 it's");
    tools = join(base, 'tools');
    await mkdir(join(installation, 'node_modules'), { recursive: true });
    await mkdir(join(workspace, 'sub'), { recursive: true });
    await copyFile(process.execPath, join(installation, 'node.exe'));
    for (const name of ['npm', 'npm.cmd', 'npm.ps1', 'npx.cmd'])
      await copyFile(join(dirname(process.execPath), name), join(installation, name));
    await cp(npm, join(installation, 'node_modules', 'npm'), { recursive: true });
    await writeFile(join(installation, 'only-here.cmd'), '@echo only-here\r\n');
    await writeFile(join(installation, 'private.txt'), 'private');
    await writeFile(
      join(workspace, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        scripts: { hello: 'node hello.js' },
        dependencies: { local: 'file:local' },
      }),
    );
    await writeFile(join(workspace, 'hello.js'), "console.log('script', 6 * 7, '日本語😀');\n");
    await mkdir(join(workspace, 'local'));
    await writeFile(
      join(workspace, 'local', 'package.json'),
      JSON.stringify({
        name: 'local',
        version: '1.0.0',
        scripts: { postinstall: 'node -e "console.log(`install script`)"' },
      }),
    );
    configureWindowsSandboxTools(tools);
  }, 60_000);

  afterAll(async () => {
    configureWindowsSandboxTools(undefined);
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function run(line: string, cwd = '.', path = installation) {
    const spec = await prepareExecutionSpec({
      workspacePath: workspace,
      cwd,
      executable: await commandShell(),
      argv: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', line],
      shellLine: line,
      mode: 'sandboxed',
      resolveEnvironment: async () => ({ PATH: path }),
    });
    expect(spec.argv.at(-1)).toBe(line);
    let stdout = '';
    let stderr = '';
    const result = await new CommandRunner({ sandboxed: true }).run(spec, {
      onChunk: ({ stream, text }) => {
        if (stream === 'stdout') stdout += text;
        else stderr += text;
      },
    });
    return { exitCode: result.exitCode, lines: stdout.trim().split(/\r?\n/u), stderr };
  }

  it('runs node, npm and the node inside a package script', async () => {
    const result = await run(
      '"$(node --version)"; "$((Get-Command node).Source)"; npm run --silent hello; exit $LASTEXITCODE',
    );
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
    expect(result.lines[0]).toBe(process.version);
    expect(result.lines[1]!.toLowerCase()).toContain(tools.toLowerCase());
    expect(result.lines[2]).toBe('script 42 日本語😀');
  }, 60_000);

  it('installs a package that has an install script', async () => {
    const result = await run(
      'npm install --no-audit --no-fund --offline --install-links; exit $LASTEXITCODE',
    );
    expect(result.stderr).not.toContain('npm error');
    expect(result.exitCode).toBe(0);
    expect(result.lines).toContain('install script');
    expect(existsSync(join(workspace, 'node_modules', 'local', 'package.json'))).toBe(true);
  }, 60_000);

  it('starts in the requested folder with real paths and moves only inside the Workspace', async () => {
    const result = await run(
      [
        '"$PWD"; (Get-Location).Path; cmd /c cd',
        'cd ..; "$PWD"; cd "$PWD\\sub"; cmd /c cd',
        '"x" > "a b.txt"; "y" > c.txt; mkdir d | Out-Null',
        'mv c.txt d; ren d\\c.txt e.txt; Test-Path d\\e.txt',
        'rm -Recurse -Force d; ls *.txt | rm; (ls).Count',
      ].join('\n'),
      'sub',
    );
    const sub = join(workspace, 'sub');
    expect(result.stderr).toBe('');
    expect(result.lines).toEqual([sub, sub, sub, workspace, sub, 'True', '0']);
  }, 60_000);

  it('takes the parameters of the wrapped commands as PowerShell does and leaves no variables', async () => {
    const result = await run(
      [
        '1..3 | ForEach-Object { $n++ }; "$n"',
        '"a" > a.txt; Remove-Item a.txt -Confirm:$false; Test-Path a.txt',
        '"b" > b.txt; $p = @{ Path = "b.txt"; Force = $true }; Remove-Item @p; Test-Path b.txt',
        '"c" > c.txt; Get-Item c.txt | Move-Item -Destination sub; Get-ChildItem sub | Remove-Item; (ls sub).Count',
        'Remove-Item nope 2>$null; $?; cd nope 2>$null; $?',
        'try { Remove-Item nope -ErrorAction Stop } catch { "caught" }',
        '(Resolve-Path hello.js).Path; "$(Resolve-Path hello.js)"',
        'Remove-Item nope 2>$null',
      ].join('\n'),
    );
    const script = join(workspace, 'hello.js');
    expect(result.stderr).toBe('');
    expect(result.lines).toEqual([
      '3',
      'False',
      'False',
      '0',
      'False',
      'False',
      'caught',
      script,
      script,
    ]);
    expect(result.exitCode).toBe(1);
  }, 60_000);

  it('does not print its setup with Write-Error, and accepts a comment before `using`', async () => {
    const result = await run(
      '# note\nusing namespace System.IO\n[Path]::GetFileName("a/b"); Write-Error "broken"',
    );
    expect(result.lines).toEqual(['b']);
    expect(result.stderr).toContain('broken');
    expect(result.stderr).not.toContain('__sc');
    expect(result.stderr.length).toBeLessThan(600);
  }, 60_000);

  it('stops at once while the first copy of Node is still being made', async () => {
    const other = join(base, 'tools-stopped');
    configureWindowsSandboxTools(other);
    try {
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: await commandShell(),
        argv: ['-NoProfile', '-Command', 'node --version'],
        shellLine: 'node --version',
        mode: 'sandboxed',
        resolveEnvironment: async () => ({ PATH: installation }),
      });
      const controller = new AbortController();
      const run = new CommandRunner({ sandboxed: true }).run(spec, { signal: controller.signal });
      controller.abort();
      let copied = false;
      const copy = windowsSandboxToolsDirectory(join(installation, 'node.exe')).then((path) => {
        copied = true;
        return path;
      });
      expect((await run).canceled).toBe(true);
      expect(copied).toBe(false);
      expect(await copy).not.toBeNull();
    } finally {
      configureWindowsSandboxTools(tools);
    }
  }, 60_000);

  it('keeps the exit code, errors at the first line and `using` in front', async () => {
    const result = await run('using namespace System.IO\n[Path]::GetFileName("a/b"); exit 7');
    expect(result.lines).toEqual(['b']);
    expect(result.exitCode).toBe(7);
    const failed = await run('Get-Item nothing-here');
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain('nothing-here');
    expect(failed.stderr).not.toContain('__sc');
  }, 60_000);

  it('reads console code page and UTF-8 output of an unsandboxed command', async (context) => {
    if ((await windowsConsoleEncoding()) !== 'shift_jis') return context.skip();
    const spec = await prepareExecutionSpec({
      workspacePath: workspace,
      executable: process.execPath,
      argv: [
        '-e',
        "process.stdout.write(Buffer.concat([Buffer.from('93fa967b8cea', 'hex'), Buffer.from(' 日本語')]))",
      ],
    });
    let text = '';
    await new CommandRunner().run(spec, { onChunk: (chunk) => void (text += chunk.text) });
    expect(text).toBe('日本語 日本語');
  }, 30_000);

  it('says why an installed program is unavailable, and stays silent about unknown ones', async () => {
    const result = await run('only-here; no-such-program-anywhere');
    expect(result.stderr).toContain(join(installation, 'only-here.cmd'));
    expect(result.stderr.match(/\[Sprint Coder\]/gu)).toHaveLength(1);
  }, 60_000);

  it('does not open anything else of the installation or let the copy be changed', async () => {
    const directory = (await windowsSandboxToolsDirectory(join(installation, 'node.exe')))!;
    const cli = join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const before = await readFile(cli, 'utf8');
    const result = await run(
      [
        `foreach ($p in '${join(installation, 'private.txt')}', '${join(installation, 'node.exe')}') { try { [IO.File]::OpenRead($p).Close(); 'read' } catch { 'refused' } }`,
        `foreach ($p in '${cli}', '${join(directory, 'node.exe')}', '${join(directory, 'new.txt')}') { try { [IO.File]::WriteAllText($p, 'x'); 'written' } catch { 'refused' } }`,
      ].join('\n'),
    );
    expect(result.lines).toEqual(Array(5).fill('refused'));
    expect(await readFile(cli, 'utf8')).toBe(before);
    expect(existsSync(join(directory, 'private.txt'))).toBe(false);
    expect(existsSync(join(directory, 'only-here.cmd'))).toBe(false);
  }, 60_000);

  it('never takes a node from the Workspace', async () => {
    const planted = join(workspace, 'bin');
    await mkdir(planted);
    await copyFile(process.execPath, join(planted, 'node.exe'));
    const result = await run('(Get-Command node).Source', '.', `${planted};${installation}`);
    expect(result.lines[0]!.toLowerCase()).toContain(tools.toLowerCase());
  }, 60_000);

  it('replaces a copy that was changed between app starts, and reuses an intact one', async () => {
    const node = join(installation, 'node.exe');
    const first = (await windowsSandboxToolsDirectory(node))!;
    const created = (await stat(join(first, 'node.exe'))).birthtimeMs;
    configureWindowsSandboxTools(tools);
    expect(await windowsSandboxToolsDirectory(node)).toBe(first);
    expect((await stat(join(first, 'node.exe'))).birthtimeMs).toBe(created);

    const cli = join('node_modules', 'npm', 'bin', 'npm-cli.js');
    configureWindowsSandboxTools(tools);
    await writeFile(join(first, cli), 'process.exit(99)');
    const second = (await windowsSandboxToolsDirectory(node))!;
    expect(await readFile(join(second, cli))).toEqual(await readFile(join(installation, cli)));
    expect(await readdir(tools)).toEqual([basename(second)]);
    // While in use the program itself cannot be replaced.
    await expect(writeFile(join(second, 'node.exe'), 'x')).rejects.toThrow();
  }, 60_000);

  it('keeps the copy in use when another Node is prepared', async () => {
    const other = join(base, 'other node');
    await cp(installation, other, { recursive: true });
    await writeFile(join(other, 'node_modules', 'npm', 'extra.js'), '// another version');
    const root = join(base, 'two tools');
    configureWindowsSandboxTools(root);
    try {
      await mkdir(join(root, 'node-older'), { recursive: true });
      const directories = await Promise.all(
        [installation, other].map((from) => windowsSandboxToolsDirectory(join(from, 'node.exe'))),
      );
      expect(new Set(directories).size).toBe(2);
      expect((await readdir(root)).sort()).toEqual(
        directories.map((path) => basename(path!)).sort(),
      );
      for (const directory of directories)
        for (const path of ['node.exe', 'npm.cmd', 'node_modules/npm/bin/npm-cli.js'])
          expect(existsSync(join(directory!, path))).toBe(true);
    } finally {
      configureWindowsSandboxTools(tools);
    }
  }, 60_000);

  it('makes no copy of a Node the sandbox can already read', async () => {
    const readable = join(base, 'readable');
    await mkdir(readable);
    execFileSync('C:\\Windows\\System32\\icacls.exe', [
      readable,
      '/grant',
      '*S-1-15-2-1:(OI)(CI)RX',
      '/Q',
    ]);
    await copyFile(process.execPath, join(readable, 'node.exe'));
    expect(await windowsSandboxToolsDirectory(join(readable, 'node.exe'))).toBeNull();
  }, 60_000);
});
