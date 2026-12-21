import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { dirname, join, win32 as windowsPath } from 'node:path';
import {
  CommandRunner,
  CommandRunnerError,
  CommandToolOutput,
  buildControlledEnvironment,
  executionSpecContentDigest,
  executionSpecSandboxMode,
  projectCommandFacts,
  executionSpecPathGuard,
  isWindowsVersionProbe,
  isStandardWindowsGitWrapper,
  windowsSandboxRunnerArguments,
  posixSupervisorCommand,
  posixGroupSignalIsAuthorized,
  argvRepeatsExecutable,
  prepareExecutionSpec,
  probeLoginEnvironment,
  rejectWindowsSandboxedNodeTestIsolation,
  shouldRejectWindowsSandboxedNodeTestIsolation,
  waitForOutcomeOrTerminationFailure,
  windowsCommandEnvironment,
  type CommandOutputChunk,
  commandShell,
} from './command-runner';
import { probeSandboxRunner } from './sandbox-runner';
import * as sandboxRunnerModule from './sandbox-runner';
import * as bundledNodeModule from './macos-bundled-node';
import * as desktopControlModule from './desktop-control';
import * as windowsProcessJobModule from './windows-process-job';
import { sandboxNodeOptions } from './sandbox-node-pipe-guard';
import { secureLogger } from './secure-logger';
import { getTrustedWindowsSystemDirectory } from './prepared-execution-image';
import * as preparedExecutionImageModule from './prepared-execution-image';
import { resolveDesktopControlCommand } from './desktop-control';
import { DesktopControlActivity } from './desktop-control-activity';

const prepareTestExecutionSpec: typeof prepareExecutionSpec = (input) => {
  if (process.platform !== 'darwin' || input.executable !== process.execPath)
    return prepareExecutionSpec(input);
  return prepareExecutionSpec({
    ...input,
    executable: '/bin/sh',
    argv: ['-c', 'exec "$@"', 'sprint-coder-node-test', process.execPath, ...input.argv],
  });
};
import { workspaceMutationBinding } from './path-guard';

const roots: string[] = [];

const normalizeIcaclsAcl = (value: string, path: string): string[] =>
  [
    ...new Set(
      value
        .split(/\r?\n/u)
        .map((line, index) => {
          const trimmed = line.trim();
          const withoutPath =
            index === 0 && trimmed.toLocaleLowerCase().startsWith(path.toLocaleLowerCase())
              ? trimmed.slice(path.length).trim()
              : trimmed;
          return withoutPath.replace(/:\(I\)\(/u, ':(');
        })
        .filter((line) => line.length > 0),
    ),
  ].sort();

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, {
        recursive: true,
        force: true,
        // Windows can report EBUSY briefly after a terminated process releases its cwd handle.
        maxRetries: process.platform === 'win32' ? 5 : 0,
        retryDelay: 50,
      }),
    ),
  );
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sprint-coder-command-runner-'));
  roots.push(root);
  return root;
}

const executionIt = it;

const installedWindowsGit = [
  process.env['ProgramW6432'],
  process.env['ProgramFiles'],
  process.env['ProgramFiles(x86)'],
]
  .filter((directory) => directory !== undefined)
  .map((directory) => join(directory, 'Git'))
  .find((directory) => existsSync(join(directory, 'cmd', 'git.exe')));
const testInstalledWindowsGit =
  process.platform === 'win32' &&
  process.env['SPRINT_CODER_TEST_PROTECTED_WINDOWS_GIT'] === '1' &&
  installedWindowsGit !== undefined;
const gitWrapper = join(installedWindowsGit ?? '', 'cmd', 'git.exe');
const singleLinkGit = testInstalledWindowsGit && statSync(gitWrapper).nlink === 1;
const multiLinkGit = testInstalledWindowsGit && statSync(gitWrapper).nlink > 1;

async function isolateVersionProbes() {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'GH_CONFIG_DIR', 'TEMP'])
    vi.stubEnv(key, await workspace());
  vi.stubEnv('TMP', process.env['TEMP']);
  vi.stubEnv('HOMEDRIVE', process.env['USERPROFILE']!.slice(0, 2));
  vi.stubEnv('HOMEPATH', process.env['USERPROFILE']!.slice(2));
  vi.stubEnv('PATH', `${dirname(gitWrapper)};${process.env['PATH'] ?? ''}`);
}

// 空ツリーのコミットを直接作り、端末の Git 設定やフックを使わない。
async function oneCommitRepository(root: string) {
  const git = join(root, '.git');
  const object = async (type: string, value: string) => {
    const bytes = Buffer.from(`${type} ${Buffer.byteLength(value)}\0${value}`);
    const id = createHash('sha1').update(bytes).digest('hex');
    const directory = join(git, 'objects', id.slice(0, 2));
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, id.slice(2)), deflateSync(bytes));
    return id;
  };
  const tree = await object('tree', '');
  const author = 'Test <test@example.invalid> 1700000000 +0000';
  const head = await object(
    'commit',
    `tree ${tree}\nauthor ${author}\ncommitter ${author}\n\nfixture\n`,
  );
  await mkdir(join(git, 'refs', 'heads'), { recursive: true });
  await writeFile(join(git, 'refs', 'heads', 'main'), head + '\n');
  await writeFile(join(git, 'HEAD'), 'ref: refs/heads/main\n');
}

describe('standard Windows Git wrapper', () => {
  const check = (path: string) => isStandardWindowsGitWrapper(path, 'C:\\Windows\\System32');
  it('uses only exact components on the trusted system drive', () => {
    vi.stubEnv('ProgramFiles', 'D:\\Fake');
    try {
      expect(check('C:\\Program Files\\Git\\cmd\\git.exe')).toBe(true);
      expect(check('c:\\Program Files (x86)\\GIT\\cmd\\GIT.EXE')).toBe(true);
      for (const path of [
        'D:/Fake/Git/cmd/git.exe',
        'D:/Program Files/Git/cmd/git.exe',
        'C:/Program Files/Other/Git/cmd/git.exe',
        'C:/Program Files/Git/mingw64/bin/git.exe',
        'C:/Program Files/Git/bin/git.exe',
        'C:/Program Files/Git/bin/../cmd/git.exe',
        ...['gh', 'python', 'node', 'alias'].map((name) => `C:/Program Files/Git/cmd/${name}.exe`),
      ])
        expect(check(path.replaceAll('/', '\\')), path).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe.runIf(singleLinkGit)('single-link Git probe', () => {
  beforeEach(isolateVersionProbes);
  const probe = (workspacePath: string) => ({
    workspacePath,
    executable: 'git',
    argv: ['--version'],
    allowProtectedWindowsSingleLinkGitVersionProbe: true,
  });

  it('separates the approved wrapper from copies and refuses runner changes before preparation', async () => {
    const root = await workspace();
    const input = probe(root);
    const spec = await prepareExecutionSpec(input);
    const path = await realpath(gitWrapper);
    const sealed = (await preparedExecutionImageModule.sealProtectedWindowsInstallationImage(
      path,
      [root],
      { allowMainHardlinks: false, includeGitAuxiliaries: true },
    ))!;
    const digest = preparedExecutionImageModule.sealedExecutableIdentityDigest(sealed);
    const held = await preparedExecutionImageModule.prepareExecutionImage(sealed, true, {
      windowsInstallationWorkspaceRoots: [root],
    });
    try {
      expect(held.launchPath).toBe(path);
      expect(held.digest).toBe(executionSpecContentDigest(spec));
      expect(sealed.auxiliaryExecutables?.length).toBeGreaterThan(0);
    } finally {
      await held.close();
    }
    expect(spec.executionIdentityDigest).toBe(
      createHash('sha256')
        .update(`protected-windows-single-link-git-version-probe:${digest}`)
        .digest('hex'),
    );
    for (const executable of ['git.exe', path]) {
      expect((await prepareExecutionSpec({ ...input, executable })).executionIdentityDigest).toBe(
        spec.executionIdentityDigest,
      );
    }
    const ordinary = await prepareExecutionSpec({
      workspacePath: root,
      executable: 'git',
      argv: input.argv,
    });
    const copy = await preparedExecutionImageModule.sealExecutablePath(path);
    expect(ordinary.executionIdentityDigest).toBe(
      preparedExecutionImageModule.sealedExecutableIdentityDigest(copy),
    );
    const prepared = await preparedExecutionImageModule.prepareExecutionImage(copy);
    try {
      expect(prepared.launchPath).not.toBe(path);
      expect(windowsPath.basename(prepared.launchPath)).toMatch(/^image-.*\.exe$/u);
    } finally {
      await prepared.close();
    }
    const prepare = vi.spyOn(preparedExecutionImageModule, 'prepareExecutionImage');
    const beforeSpawn = vi.fn();
    try {
      for (const sandboxed of [false, true]) {
        const runner = new CommandRunner({ sandboxed });
        await expect(
          runner.run(spec, {
            beforeSpawn,
            ...(sandboxed ? { desktopControlWorkspaceRoots: [root] } : {}),
          }),
        ).rejects.toMatchObject({ code: 'EXECUTION_IDENTITY_CHANGED' });
      }
      expect(prepare).not.toHaveBeenCalled();
      expect(beforeSpawn).not.toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
    }
  });

  it('keeps extra arguments, other roots, aliases and PATH mismatches on the copy path', async () => {
    const root = await workspace();
    const input = probe(root);
    const directory = await workspace();
    const fake = join(directory, 'git.exe');
    const alias = join(directory, 'alias.exe');
    await copyFile(gitWrapper, fake);
    await copyFile(gitWrapper, alias);
    const protect = vi.spyOn(preparedExecutionImageModule, 'sealProtectedWindowsInstallationImage');
    try {
      for (const overrides of [
        { allowProtectedWindowsSingleLinkGitVersionProbe: false },
        { executable: fake },
        { executable: alias },
        { allowOutboundNetwork: true },
        { workspaceRoots: [root, directory] },
        { workspaceRoots: [root, root] },
        ...[[], ['--version', 'HEAD'], ['-VV'], ['rev-parse', 'HEAD']].map((argv) => ({ argv })),
      ])
        await prepareExecutionSpec({ ...input, ...overrides });
      vi.stubEnv('PATH', directory);
      await prepareExecutionSpec({ ...input, executable: gitWrapper });
      await prepareExecutionSpec(input);
      expect(protect).not.toHaveBeenCalled();
    } finally {
      protect.mockRestore();
    }
  });

  describe('managed sandbox with one commit', () => {
    let root: string;
    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'sc-version-repo-'));
      await oneCommitRepository(root);
      return () => rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const version = /^git version \d.+\.windows\./u;
    it.each([
      ['git', version],
      [gitWrapper, version],
      ['python', /^Python \d/u],
      ['gh', /^gh version \d/u],
    ] as const)('runs %s --version with its approved image', async (executable, pattern) => {
      const runner = new CommandRunner({ sandboxed: true });
      const spec = await prepareExecutionSpec({ ...probe(root), executable });
      const onStarted = vi.fn();
      let stdout = '';
      let stderr = '';
      const result = await runner
        .run(spec, {
          onStarted,
          onChunk(chunk) {
            if (chunk.stream === 'stdout') stdout += chunk.text;
            else stderr += chunk.text;
          },
        })
        .finally(() => runner.dispose());
      expect(onStarted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          executionImageDigest: executionSpecContentDigest(spec),
        }),
      );
      expect(result.exitCode, stderr).toBe(0);
      expect(stdout).toMatch(pattern);
    });
  });
});

describe('CommandRunner', () => {
  it.runIf(process.platform === 'win32')(
    'narrows only exact external tool version checks',
    async () => {
      const root = await workspace();
      const tools = await workspace();
      const check = (path: string, name: string | undefined, argv = ['--version']) =>
        isWindowsVersionProbe(path, path, name, argv, [root]);
      for (const name of ['git', 'gh', 'python']) {
        const executable = join(tools, name + '.exe');
        expect(check(executable, name)).toBe(true);
        expect(check(executable, name.toUpperCase() + '.EXE')).toBe(true);
        expect(check(executable, undefined)).toBe(false);
        expect(check(executable, 'other')).toBe(false);
        expect(check(executable, name, ['--version', 'HEAD'])).toBe(false);
        expect(check(executable, name, ['rev-parse', 'HEAD'])).toBe(false);
        expect(check(join(root, name + '.exe'), name)).toBe(false);
      }
      expect(check(join(tools, 'other.exe'), 'other')).toBe(false);
      expect(
        isWindowsVersionProbe(
          join(tools, 'git.exe'),
          join(root, 'image.exe'),
          'git',
          ['--version'],
          [root],
        ),
      ).toBe(false);
    },
  );

  for (const directory of ['cmd', 'mingw64/bin']) {
    const executable = join(installedWindowsGit ?? '', directory, 'git.exe');
    it
      .runIf(
        testInstalledWindowsGit && existsSync(executable) && (directory !== 'cmd' || multiLinkGit),
      )
      .each([false, true])(
      `runs installed ${directory}/git.exe with sandboxed=%s`,
      async (sandboxed) => {
        const root = await workspace();
        await isolateVersionProbes();
        vi.stubEnv('PATH', `${dirname(executable)};${process.env['PATH'] ?? ''}`);
        const spec = await prepareExecutionSpec({
          workspacePath: root,
          executable: 'git',
          argv: ['--version'],
        });
        expect(spec.absoluteExecutable).toBe(await realpath(executable));
        let stdout = '';
        let stderr = '';
        const result = await new CommandRunner({ sandboxed }).run(spec, {
          onChunk: (chunk) => {
            if (chunk.stream === 'stdout') stdout += chunk.text;
            else stderr += chunk.text;
          },
        });
        expect(result.exitCode, stderr).toBe(0);
        expect(stdout).toMatch(/^git version \d.+\.windows\./u);
      },
    );
  }

  it.runIf(testInstalledWindowsGit)('holds the protected installation image in place', async () => {
    const root = await workspace();
    const executable = await realpath(join(installedWindowsGit!, 'cmd', 'git.exe'));
    const sealed = await preparedExecutionImageModule.sealProtectedWindowsInstallationImage(
      executable,
      [root],
    );
    expect(sealed).toMatchObject({
      protectedWindowsInstallation: true,
      allowSourceHardlinks: true,
    });
    const prepared = await preparedExecutionImageModule.prepareExecutionImage(sealed!, true, {
      windowsInstallationWorkspaceRoots: [root],
    });
    try {
      expect(prepared.launchPath).toBe(executable);
      expect(prepared.digest).toBe(sealed!.digest);
    } finally {
      await prepared.close();
    }
  });

  it.runIf(multiLinkGit)(
    'refuses installed multi-link Git when Workspace containment cannot be verified',
    async () => {
      const root = await workspace();
      const executable = join(installedWindowsGit!, 'cmd', 'git.exe');
      await expect(
        prepareExecutionSpec({
          workspacePath: root,
          workspaceRoots: [root, join(root, 'missing')],
          executable,
          argv: ['--version'],
        }),
      ).rejects.toThrow('Executable must have one link');
    },
  );

  it.runIf(multiLinkGit)('refuses installed multi-link Git in a Workspace root', async () => {
    const root = await workspace();
    await expect(
      prepareExecutionSpec({
        workspacePath: root,
        workspaceRoots: [root, installedWindowsGit!],
        executable: join(installedWindowsGit!, 'cmd', 'git.exe'),
        argv: ['--version'],
      }),
    ).rejects.toThrow('Executable must have one link');
  });

  it.runIf(process.platform === 'win32')(
    'refuses writable multi-link images under forged Program Files',
    async () => {
      const root = await workspace();
      const directory = await workspace();
      const executable = join(directory, 'git.exe');
      await copyFile(process.execPath, executable);
      await link(executable, join(directory, 'alias.exe'));
      vi.stubEnv('ProgramFiles', directory);
      vi.stubEnv('ProgramFiles(x86)', directory);
      vi.stubEnv('ProgramW6432', directory);
      try {
        await expect(
          prepareExecutionSpec({ workspacePath: root, executable, argv: ['--version'] }),
        ).rejects.toThrow('Executable must have one link');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
  it('names interpreter runtime folders only for an ordinary Windows sandbox command', () => {
    const base = {
      network: false,
      workspacePath: 'C:\\work',
      protectedHome: 'C:\\Users\\fixture',
      useExistingImageAccess: false,
      command: ['C:\\tmp\\bin\\image.exe', '-c', 'print(1)'],
    };
    const prefix = ['workspace-write', 'C:\\work', '--protected-home', 'C:\\Users\\fixture'];
    const roots = ['C:\\Python313\\Lib', 'C:\\Python313\\DLLs'];
    expect(
      windowsSandboxRunnerArguments({ ...base, versionProbe: false, runtimeReadRoots: roots }),
    ).toEqual([
      '--exec',
      ...prefix,
      '--runtime-read',
      JSON.stringify(roots),
      '--',
      ...base.command,
    ]);
    // `--exec-version` accepts exactly one `--version` after `--`, so it never names a runtime.
    expect(
      windowsSandboxRunnerArguments({
        ...base,
        versionProbe: true,
        network: true,
        useExistingImageAccess: true,
        runtimeReadRoots: roots,
        command: ['C:\\tmp\\bin\\image.exe', '--version'],
      }),
    ).toEqual([
      '--exec-version',
      'workspace-write-network',
      ...prefix.slice(1),
      '--use-existing-image-access',
      '--',
      'C:\\tmp\\bin\\image.exe',
      '--version',
    ]);
    expect(
      windowsSandboxRunnerArguments({
        ...base,
        versionProbe: false,
        useExistingImageAccess: true,
        runtimeReadRoots: roots,
      }),
    ).toEqual([
      '--exec',
      ...prefix,
      '--use-existing-image-access',
      '--runtime-read',
      JSON.stringify(roots),
      '--',
      ...base.command,
    ]);
    for (const runtimeReadRoots of [undefined, []])
      expect(
        windowsSandboxRunnerArguments({ ...base, versionProbe: false, runtimeReadRoots }),
      ).toEqual(['--exec', ...prefix, '--', ...base.command]);
  });

  executionIt('never appends a later small chunk after output has been truncated', async () => {
    const root = await workspace();
    const chunks: CommandOutputChunk[] = [];
    const spec = await prepareTestExecutionSpec({
      workspacePath: root,
      executable: process.execPath,
      argv: [
        '-e',
        "process.stdout.write('line\\n'.repeat(2000));setTimeout(() => process.stderr.write('TAIL_MARKER'), 30)",
      ],
      cwd: '.',
    });
    const result = await new CommandRunner({ maxOutputBytes: 1000, maxBatchBytes: 128 }).run(spec, {
      onChunk: (chunk) => {
        chunks.push(chunk);
      },
    });
    expect(result.truncated).toBe(true);
    expect(chunks.map(({ text }) => text).join('')).not.toContain('TAIL_MARKER');
  });
  it('normalizes equivalent explicit and inherited icacls entries', () => {
    const path = 'C:\\Temp\\workspace';
    const before = `${path} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`;
    const after = `${path} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\r\n  NT AUTHORITY\\SYSTEM:(I)(OI)(CI)(F)\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`;

    expect(normalizeIcaclsAcl(after, path)).toEqual(normalizeIcaclsAcl(before, path));
  });

  it('sanitizes the Windows command PATH while inheriting absolute user paths case-insensitively', () => {
    const systemDirectory =
      process.platform === 'win32' ? getTrustedWindowsSystemDirectory() : 'C:\\Windows\\System32';
    const windowsRoot = windowsPath.dirname(systemDirectory);
    const pathSystemDirectory = windowsPath.join(windowsRoot, 'System32');
    const environment = buildControlledEnvironment('win32', {
      Path: 'C:\\Program Files\\nodejs;C:\\Program Files\\Git\\cmd',
      UserProfile: 'C:\\Users\\example',
      AppData: 'C:\\Users\\example\\AppData\\Roaming',
      localappdata: 'C:\\Users\\example\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      OPENAI_API_KEY: 'must-not-cross',
      LD_PRELOAD: '/workspace/attacker.so',
      LD_LIBRARY_PATH: '/workspace/lib',
      AWS_SECRET_ACCESS_KEY: 'must-not-cross',
      NODE_OPTIONS: '--require C:\\workspace\\attacker.cjs',
    });

    expect(environment).toMatchObject({
      PATH: [
        pathSystemDirectory,
        windowsRoot,
        'C:\\Program Files\\nodejs',
        'C:\\Program Files\\Git\\cmd',
      ].join(';'),
      HOME: 'C:\\Users\\example',
      USERPROFILE: 'C:\\Users\\example',
      APPDATA: 'C:\\Users\\example\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\example\\AppData\\Local',
      PROGRAMFILES: 'C:\\Program Files',
      SYSTEMROOT: windowsRoot,
      WINDIR: windowsRoot,
      COMSPEC: windowsPath.join(systemDirectory, 'cmd.exe'),
      NODE_OPTIONS: '--preserve-symlinks-main',
    });
    expect(environment['NODE_OPTIONS']).not.toContain('--require');
    expect(environment).not.toHaveProperty('OPENAI_API_KEY');
    expect(environment).not.toHaveProperty('AWS_SECRET_ACCESS_KEY');
    expect(environment).not.toHaveProperty('LD_PRELOAD');
    expect(environment).not.toHaveProperty('LD_LIBRARY_PATH');
  });

  it('drops relative, UNC, duplicate, and empty Windows PATH entries before executable lookup', () => {
    const systemDirectory =
      process.platform === 'win32' ? getTrustedWindowsSystemDirectory() : 'C:\\Windows\\System32';
    const windowsRoot = windowsPath.dirname(systemDirectory);
    const pathSystemDirectory = windowsPath.join(windowsRoot, 'System32');
    const environment = buildControlledEnvironment('win32', {
      SystemRoot: 'C:\\Windows',
      PATH: 'relative\\bin;C:\\Windows\\System32;\\\\server\\tools;D:\\Tools;;d:\\tools\\',
    });
    expect(environment['PATH']).toBe(`${pathSystemDirectory};${windowsRoot};D:\\Tools`);
  });

  it('adds module symlink preservation only to sandboxed Windows command launches', () => {
    const approved = buildControlledEnvironment('win32', {
      Path: 'C:\\Program Files\\nodejs',
      UserProfile: 'C:\\Users\\example',
      NODE_OPTIONS: '--require C:\\workspace\\attacker.cjs',
    });

    // Unsandboxed commands keep the approved environment, so pnpm and npm link layouts still
    // resolve through realpath.
    const unsandboxed = windowsCommandEnvironment(approved, undefined, false);
    expect(unsandboxed).toEqual(approved);
    expect(unsandboxed['NODE_OPTIONS']).toBe('--preserve-symlinks-main');

    const sandboxed = windowsCommandEnvironment(approved, undefined, true);
    expect(sandboxed['NODE_OPTIONS']).toBe(sandboxNodeOptions());
    expect(sandboxed['SPRINT_CODER_SANDBOX_NODE_PIPE_GUARD']).toBe('1');
    expect(unsandboxed['SPRINT_CODER_SANDBOX_NODE_PIPE_GUARD']).toBeUndefined();
    expect(
      windowsCommandEnvironment(approved, { NODE_OPTIONS: '--require C:\\x.cjs' }, true)[
        'NODE_OPTIONS'
      ],
    ).toBe(sandboxNodeOptions());
  });

  it('adds the standard Homebrew path and absolute HOME on macOS only', () => {
    const environment = buildControlledEnvironment('darwin', {
      PATH: '/private/custom/bin',
      HOME: '/Users/example',
      APPDATA: '/private/appdata',
      OPENAI_API_KEY: 'must-not-cross',
      LANG: 'ja_JP.UTF-8',
    });

    expect(environment).toEqual({
      LANG: 'ja_JP.UTF-8',
      HOME: '/Users/example',
      PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin',
    });
    expect(buildControlledEnvironment('darwin', { HOME: 'relative' })).not.toHaveProperty('HOME');
    expect(buildControlledEnvironment('linux', { HOME: '/home/example', PATH: '/custom' })).toEqual(
      {
        PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      },
    );
  });

  it.runIf(process.platform !== 'win32')(
    'uses the installed platform shell instead of fused packaged Electron for POSIX supervision',
    async () => {
      expect(posixSupervisorCommand()).toBe('/bin/sh');
      expect(posixSupervisorCommand()).not.toBe(process.execPath);
      await expect(access(posixSupervisorCommand())).resolves.toBeUndefined();
    },
  );

  it('surfaces termination failure without waiting for a process close that may never arrive', async () => {
    const neverCloses = new Promise<never>(() => undefined);
    const terminationFailure = Promise.reject(
      new CommandRunnerError('PROCESS_TREE_TERMINATION_FAILED', 'tree survived'),
    );

    await expect(
      waitForOutcomeOrTerminationFailure(neverCloses, terminationFailure),
    ).rejects.toMatchObject({ code: 'PROCESS_TREE_TERMINATION_FAILED' });
  });

  it('requires a live POSIX leader with the same PGID and start identity before signaling', () => {
    expect(
      posixGroupSignalIsAuthorized({
        leaderAlive: true,
        expectedGroupId: 42,
        observedGroupId: 42,
        expectedStartIdentity: 'darwin:expected',
        observedStartIdentity: 'darwin:reused',
      }),
    ).toBe(false);
    expect(
      posixGroupSignalIsAuthorized({
        leaderAlive: true,
        expectedGroupId: 42,
        observedGroupId: 42,
        expectedStartIdentity: 'darwin:expected',
        observedStartIdentity: 'darwin:expected',
      }),
    ).toBe(true);
    expect(
      posixGroupSignalIsAuthorized({
        leaderAlive: false,
        expectedGroupId: 42,
        observedGroupId: 42,
        expectedStartIdentity: 'darwin:expected-leader',
        observedStartIdentity: 'darwin:expected-leader',
      }),
    ).toBe(false);
    expect(
      posixGroupSignalIsAuthorized({
        leaderAlive: true,
        expectedGroupId: 42,
        observedGroupId: 99,
        expectedStartIdentity: 'darwin:owned-descendant',
        observedStartIdentity: 'darwin:owned-descendant',
      }),
    ).toBe(false);
  });

  it('prepares an immutable spec from a canonical Workspace cwd and rejects escapes', async () => {
    const root = await workspace();
    const spec = await prepareTestExecutionSpec({
      rootId: 'root-b',
      workspacePath: root,
      executable: process.execPath,
      argv: ['--version'],
      cwd: '.',
    });

    expect(spec.absoluteExecutable).toBe(
      process.platform === 'darwin' ? '/bin/sh' : process.execPath,
    );
    expect(spec.cwdIdentity.canonicalPath).toBe(await realpath(root));
    expect(executionSpecPathGuard(spec).rootId).toBe('root-b');
    expect(Object.isFrozen(spec)).toBe(true);
    await expect(
      prepareExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [],
        cwd: '..',
      }),
    ).rejects.toThrow();
  });

  it('resolves one bare executable on the sanitized PATH before sealing its identity', async () => {
    const root = await workspace();
    const spec = await prepareExecutionSpec({
      workspacePath: root,
      executable: process.platform === 'win32' ? 'cmd' : 'sh',
      argv: [],
    });
    expect(spec.absoluteExecutable).toMatch(
      process.platform === 'win32' ? /\\cmd\.exe$/iu : /\/(?:ba|da|z)?sh$/u,
    );
    expect(spec.envDelta['PATH']).toBe(buildControlledEnvironment()['PATH']);
  });

  it.runIf(process.platform === 'win32').each([
    ['git', 'https://git-scm.com/install/'],
    ['GH.exe', 'https://cli.github.com/'],
  ])('explains how to install missing %s and restart the app', async (executable, url) => {
    const root = await workspace();
    const nativePath = vi
      .spyOn(preparedExecutionImageModule, 'getTrustedWindowsSystemDirectory')
      .mockReturnValue(join(root, 'Windows', 'System32'));
    vi.stubEnv('PATH', root);
    try {
      await expect(
        prepareExecutionSpec({ workspacePath: root, executable, argv: [] }),
      ).rejects.toMatchObject({
        code: 'EXECUTION_SPEC_INVALID',
        message: expect.stringMatching(
          new RegExp(`${executable.split('.')[0]}.*${url}.*再起動`, 'i'),
        ),
      });
    } finally {
      vi.unstubAllEnvs();
      nativePath.mockRestore();
    }
  });

  it('detects an argv entry that repeats the executable', () => {
    expect(
      argvRepeatsExecutable('/usr/bin/tee', '/usr/bin/tee', ['/usr/bin/tee', 'out'], 'darwin'),
    ).toBe(true);
    expect(argvRepeatsExecutable('/usr/bin/tee', '/usr/bin/tee', ['tee', 'out'], 'darwin')).toBe(
      true,
    );
    // A bare request resolves to an absolute path; both spellings are the repetition.
    expect(argvRepeatsExecutable('tee', '/usr/bin/tee', ['tee'], 'linux')).toBe(true);
    // A symlinked request keeps its own spelling, which the canonical path no longer carries.
    expect(argvRepeatsExecutable('/bin/sh', '/bin/dash', ['sh', '-c', 'true'], 'linux')).toBe(true);
  });

  it('accepts argv whose first entry is not this executable', () => {
    for (const argv of [
      [],
      ['-c', 'echo hi'],
      ['--version'],
      // `env`-style wrappers name another executable, and never as argv[0].
      ['-S', '/bin/echo', 'hi'],
      // A later repetition is a real argument (`/bin/echo /bin/echo` prints the path).
      ['hi', '/bin/echo'],
      // Another executable's name is unrelated to this one.
      ['printf', 'hi'],
      // POSIX paths are case sensitive.
      ['/BIN/ECHO', 'hi'],
      // A first operand can always be spelled so it cannot be read as the executable.
      ['./echo', 'hi'],
    ])
      expect(argvRepeatsExecutable('/bin/echo', '/bin/echo', argv, 'darwin')).toBe(false);
  });

  it('folds only case and separators when comparing Windows executable spellings', () => {
    const canonical = 'C:\\Program Files\\nodejs\\node.exe';
    for (const first of [
      canonical,
      'C:/Program Files/nodejs/node.exe',
      'c:\\program files\\nodejs\\NODE.EXE',
      'node.exe',
      'Node',
      // The extension-less spelling of the full path is the same executable too.
      'C:\\Program Files\\nodejs\\node',
      'c:/program files/nodejs/NODE',
    ])
      expect(argvRepeatsExecutable('node', canonical, [first, '--version'], 'win32')).toBe(true);
    expect(
      argvRepeatsExecutable(
        'C:\\tools\\runner.exe',
        'C:\\tools\\runner.exe',
        ['C:\\tools\\runner', 'x'],
        'win32',
      ),
    ).toBe(true);
    for (const [requested, sealed, first] of [
      ['node', canonical, 'npm.cmd'],
      // Only `.exe`/`.com` are implicit Windows executable extensions, so `runner` is a real
      // first operand for `runner.bin`, not a repetition.
      ['C:\\tools\\runner.bin', 'C:\\tools\\runner.bin', 'runner'],
      ['C:\\tools\\runner.bin', 'C:\\tools\\runner.bin', 'C:\\tools\\runner'],
      ['C:\\tools\\runner.bat', 'C:\\tools\\runner.bat', 'runner'],
      ['C:\\tools\\runner.exe', 'C:\\tools\\runner.exe', '.\\runner'],
    ] as const)
      expect(argvRepeatsExecutable(requested, sealed, [first, 'x'], 'win32')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses to seal a command whose argv repeats the executable',
    async () => {
      const root = await workspace();
      await expect(
        prepareExecutionSpec({
          workspacePath: root,
          executable: '/bin/sh',
          argv: ['sh', '-c', 'printf rejected'],
          cwd: '.',
        }),
      ).rejects.toMatchObject({
        name: 'CommandRunnerError',
        code: 'ARGV_REPEATS_EXECUTABLE',
        message: expect.stringContaining('argv must contain arguments only'),
      });

      // The same argv without the repetition still seals and runs unchanged.
      const spec = await prepareExecutionSpec({
        workspacePath: root,
        executable: '/bin/sh',
        argv: ['-c', 'printf accepted'],
        cwd: '.',
      });
      expect(spec.argv).toEqual(['-c', 'printf accepted']);
      const chunks: CommandOutputChunk[] = [];
      const result = await new CommandRunner().run(spec, {
        onChunk: (chunk) => {
          chunks.push(chunk);
        },
      });
      expect(result.exitCode).toBe(0);
      expect(chunks.map(({ text }) => text).join('')).toBe('accepted');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'never turns a repeated `find` operand into a cwd-wide deletion',
    async () => {
      const root = await workspace();
      await mkdir(join(root, 'find'));
      await writeFile(join(root, 'keep.txt'), 'keep');

      // `/usr/bin/find find -delete` deletes one directory; dropping argv[0] would make GNU find
      // default to `.` and delete the whole Workspace cwd, so the call must never be rewritten.
      await expect(
        prepareExecutionSpec({
          workspacePath: root,
          executable: '/usr/bin/find',
          argv: ['find', '-delete'],
          cwd: '.',
        }),
      ).rejects.toMatchObject({ code: 'ARGV_REPEATS_EXECUTABLE' });
      await expect(access(join(root, 'keep.txt'))).resolves.toBeUndefined();
      await expect(access(join(root, 'find'))).resolves.toBeUndefined();
    },
  );

  it.runIf(process.platform === 'win32')(
    'seals trusted System32 cmd.exe with the Windows /c switch used by approval and execution',
    async () => {
      const root = await workspace();
      const spec = await prepareExecutionSpec({
        workspacePath: root,
        executable: windowsPath.join(getTrustedWindowsSystemDirectory(), 'cmd.exe'),
        argv: ['-c', 'echo ollama-ok'],
      });
      expect(spec.argv).toEqual(['/d', '/s', '/c', 'echo ollama-ok']);

      const nativeSpec = await prepareExecutionSpec({
        workspacePath: root,
        executable: windowsPath.join(getTrustedWindowsSystemDirectory(), 'cmd.exe'),
        argv: ['/K', 'echo persistent'],
      });
      expect(nativeSpec.argv).toEqual(['/d', '/K', 'echo persistent']);

      // A provider that repeats the executable is refused before anything is sealed.
      await expect(
        prepareExecutionSpec({
          workspacePath: root,
          executable: windowsPath.join(getTrustedWindowsSystemDirectory(), 'cmd.exe'),
          argv: ['cmd.exe', '/c', 'echo ollama-ok'],
        }),
      ).rejects.toMatchObject({ code: 'ARGV_REPEATS_EXECUTABLE' });
    },
  );

  it.runIf(process.platform === 'win32')(
    'runs a relative Node entrypoint without granting AppContainer access to drive ancestors',
    async () => {
      const root = await workspace();
      await writeFile(
        join(root, 'verify-node-main.mjs'),
        "process.stdout.write('node-main-ok\\n');\n",
      );
      const spec = await prepareExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['verify-node-main.mjs'],
      });
      const chunks: CommandOutputChunk[] = [];
      const result = await new CommandRunner({ sandboxed: true }).run(spec, {
        onChunk: (chunk) => {
          chunks.push(chunk);
        },
      });
      expect(result.exitCode).toBe(0);
      expect(chunks.map(({ text }) => text).join('')).toContain('node-main-ok');
    },
    15_000,
  );

  it.runIf(process.platform === 'win32')(
    'fails fast for old-libuv child pipes through the product sandbox and preserves pipe-free commands',
    async () => {
      const root = await workspace();
      await writeFile(
        join(root, 'pipe.cjs'),
        "require('node:child_process').execFileSync(process.execPath,['-e','console.log(7)']);\n",
      );
      await writeFile(
        join(root, 'inherit.cjs'),
        "const r=require('node:child_process').spawnSync(process.execPath,['-e','process.exit(0)'],{stdio:'inherit'});if(r.error||r.status!==0)process.stderr.write(JSON.stringify({status:r.status,signal:r.signal,error:r.error?.code,node:process.version,uv:process.versions.uv})+'\\n');if(r.error)throw r.error;process.exit(r.status??1);\n",
      );
      const runner = new CommandRunner({ sandboxed: true });
      const chunks: CommandOutputChunk[] = [];
      const blocked = await runner.run(
        await prepareExecutionSpec({
          workspacePath: root,
          executable: process.execPath,
          argv: ['pipe.cjs'],
        }),
        {
          onChunk: (chunk) => {
            chunks.push(chunk);
          },
        },
      );
      expect(blocked.exitCode).toBe(1);
      expect(chunks.map((chunk) => chunk.text).join('')).toContain(
        'SPRINT_CODER_SANDBOX_NODE_PIPE_UNSUPPORTED',
      );
      expect(blocked.durationMs).toBeLessThan(10_000);
      const allowedChunks: CommandOutputChunk[] = [];
      const allowed = await runner.run(
        await prepareExecutionSpec({
          workspacePath: root,
          executable: process.execPath,
          argv: ['inherit.cjs'],
        }),
        {
          onChunk: (chunk) => {
            allowedChunks.push(chunk);
          },
        },
      );
      expect(allowed.exitCode, allowedChunks.map(({ text }) => text).join('')).toBe(0);
      await runner.dispose();
    },
    30_000,
  );

  it.runIf(process.platform === 'win32')(
    'resolves workspace require() and import inside the Windows sandbox without changing unsandboxed Node',
    async () => {
      expect((await probeSandboxRunner()).available).toBe(true);
      const root = await workspace();
      const nested = join(root, 'sub');
      await mkdir(nested);
      await writeFile(join(nested, 'value.cjs'), 'module.exports = 42;\n');
      await writeFile(join(nested, 'value.mjs'), 'export const value = 42;\n');
      await writeFile(
        join(nested, 'esm.mjs'),
        "import { value } from './value.mjs';\nprocess.stdout.write('esm=' + value + ';');\n",
      );
      const output = async (runner: CommandRunner, argv: string[]): Promise<string> => {
        const spec = await prepareExecutionSpec({
          workspacePath: root,
          cwd: 'sub',
          executable: process.execPath,
          argv,
        });
        const chunks: CommandOutputChunk[] = [];
        const result = await runner.run(spec, {
          onChunk: (chunk) => {
            chunks.push(chunk);
          },
        });
        const text = chunks.map(({ text }) => text).join('');
        expect(result.exitCode, text).toBe(0);
        return text;
      };
      const printOptions = [
        '-e',
        "process.stdout.write('options=' + process.env.NODE_OPTIONS + ';')",
      ];

      const sandboxed = new CommandRunner({ sandboxed: true });
      expect(
        await output(sandboxed, [
          '-e',
          "process.stdout.write('cjs=' + require('./value.cjs') + ';')",
        ]),
      ).toContain('cjs=42;');
      expect(await output(sandboxed, ['esm.mjs'])).toContain('esm=42;');
      expect(await output(sandboxed, printOptions)).toContain(`options=${sandboxNodeOptions()};`);
      expect(await output(new CommandRunner(), printOptions)).toContain(
        'options=--preserve-symlinks-main;',
      );
    },
    60_000,
  );

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'enforces workspace-write including the platform temporary directory policy',
    async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-sandbox-command-'));
      const outside = await mkdtemp(join(tmpdir(), 'sprint-coder-sandbox-outside-'));
      roots.push(workspace, outside);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: '/bin/sh',
        argv: [
          '-c',
          'printf inside > "$1"; printf outside > "$2"',
          'sandbox-test',
          join(workspace, 'inside.txt'),
          join(outside, 'outside.txt'),
        ],
      });
      const result = await new CommandRunner({ sandboxed: true }).run(spec);
      await expect(readFile(join(workspace, 'inside.txt'), 'utf8')).resolves.toBe('inside');
      if (process.platform === 'darwin') {
        expect(result.exitCode).toBe(0);
        expect(await readFile(join(outside, 'outside.txt'), 'utf8')).toBe('outside');
        return;
      }
      expect(result.exitCode).not.toBe(0);
      await expect(readFile(join(outside, 'outside.txt'), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'denies an unapproved network connection through the packaged sandbox helper',
    async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const root = await workspace();
      const server = createServer((socket) => socket.end());
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('Missing test port');
        const spec = await prepareTestExecutionSpec({
          workspacePath: root,
          executable: process.execPath,
          argv: [
            '-e',
            `const net=require('node:net'); const socket=net.connect(${address.port},'127.0.0.1'); socket.once('connect',()=>process.exit(42)); socket.once('error',()=>process.exit(7)); setTimeout(()=>process.exit(8),2000).unref();`,
          ],
        });
        let stderr = '';
        const result = await new CommandRunner({ sandboxed: true }).run(spec, {
          onChunk: (chunk) => {
            if (chunk.stream === 'stderr') stderr = (stderr + chunk.text).slice(-4096);
          },
        });
        const failure = /(landlocked|sandbox) exec failed:.*\(os error (\d+)\)/u.exec(stderr);
        expect(result.exitCode, JSON.stringify({ stage: failure?.[1], errno: failure?.[2] })).toBe(
          7,
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'preserves a nested cwd and relative writes through the Windows sandbox wrapper',
    async () => {
      expect((await probeSandboxRunner()).available).toBe(true);
      const root = await workspace();
      const nested = join(root, 'sub');
      await mkdir(nested);
      const spec = await prepareExecutionSpec({
        workspacePath: root,
        cwd: 'sub',
        executable: process.execPath,
        argv: ['-e', "require('node:fs').writeFileSync('result.txt', process.cwd())"],
      });
      const result = await new CommandRunner({ sandboxed: true }).run(spec);
      expect(result.exitCode).toBe(0);
      expect(realpathSync.native(await readFile(join(nested, 'result.txt'), 'utf8'))).toBe(
        realpathSync.native(nested),
      );
      await expect(access(join(root, 'result.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it.runIf(process.platform === 'win32')(
    'enforces Windows AppContainer workspace-write through the packaged sandbox helper',
    async () => {
      if (!(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-win-sandbox-command-'));
      const outside = await mkdtemp(join(tmpdir(), 'sprint-coder-win-sandbox-outside-'));
      roots.push(workspace, outside);
      const nested = join(workspace, 'existing', 'nested');
      const existing = join(nested, 'before.txt');
      const protectedDirectory = join(workspace, 'protected');
      const protectedFile = join(protectedDirectory, 'must-stay.txt');
      await mkdir(nested, { recursive: true });
      await mkdir(protectedDirectory);
      await writeFile(existing, 'before');
      await writeFile(protectedFile, 'protected');
      execFileSync('C:\\Windows\\System32\\icacls.exe', [
        protectedDirectory,
        '/inheritance:d',
        '/Q',
      ]);
      const aclBefore = [workspace, protectedDirectory].map((path) =>
        execFileSync('C:\\Windows\\System32\\icacls.exe', [path], { encoding: 'utf8' }),
      );
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: process.execPath,
        argv: [
          '-e',
          `const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(join(workspace, 'inside.txt'))},'inside'); fs.writeFileSync(${JSON.stringify(existing)},fs.readFileSync(${JSON.stringify(existing)},'utf8')+'-after'); let protectedDenied=false; let outsideDenied=false; try { fs.writeFileSync(${JSON.stringify(protectedFile)},'changed'); } catch { protectedDenied=true; } try { fs.writeFileSync(${JSON.stringify(join(outside, 'outside.txt'))},'outside'); } catch { outsideDenied=true; } process.exitCode=protectedDenied&&outsideDenied?23:24;`,
        ],
      });
      const result = await new CommandRunner({ sandboxed: true }).run(spec);
      expect(result.exitCode).toBe(23);
      await expect(readFile(join(workspace, 'inside.txt'), 'utf8')).resolves.toBe('inside');
      await expect(readFile(existing, 'utf8')).resolves.toBe('before-after');
      await expect(readFile(protectedFile, 'utf8')).resolves.toBe('protected');
      await expect(readFile(join(outside, 'outside.txt'), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const aclAfter = [workspace, protectedDirectory].map((path) =>
        execFileSync('C:\\Windows\\System32\\icacls.exe', [path], { encoding: 'utf8' }),
      );
      // Editing a parent DACL can make Windows enumerate an inherited ACE alongside an identical
      // explicit ACE. Compare that root ACL semantically while keeping the protected child exact.
      expect(normalizeIcaclsAcl(aclAfter[0]!, workspace)).toEqual(
        normalizeIcaclsAcl(aclBefore[0]!, workspace),
      );
      expect(aclAfter[1]).toBe(aclBefore[1]);
    },
  );

  it.runIf(process.platform === 'win32')(
    'runs a held command from the trusted System32 even when the environment is spoofed',
    async () => {
      if (!(await probeSandboxRunner()).available) return;
      const root = await workspace();
      const systemDirectory = getTrustedWindowsSystemDirectory();
      const originalSystemRoot = process.env.SystemRoot;
      const originalWindir = process.env.WINDIR;
      const spec = await (async () => {
        process.env.SystemRoot = root;
        process.env.WINDIR = root;
        try {
          return await prepareExecutionSpec({
            workspacePath: root,
            executable: join(systemDirectory, 'cmd.exe'),
            // Node-based CI cannot load the Electron-ABI native identity helper, so keep the
            // trusted command alive long enough to exercise the trusted PowerShell fallback too.
            argv: ['/d', '/s', '/c', 'for /L %i in (1,1,200000) do @set x=%i'],
          });
        } finally {
          if (originalSystemRoot === undefined) delete process.env.SystemRoot;
          else process.env.SystemRoot = originalSystemRoot;
          if (originalWindir === undefined) delete process.env.WINDIR;
          else process.env.WINDIR = originalWindir;
        }
      })();

      const result = await new CommandRunner({ sandboxed: true }).run(spec);
      expect(result.exitCode).toBe(0);
    },
    15_000,
  );

  it.runIf(process.platform === 'win32')(
    'holds the per-workspace AppContainer ACL lease until concurrent helpers finish',
    async () => {
      if (!(await probeSandboxRunner()).available) return;
      const root = await workspace();
      const early = await prepareExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', 'setTimeout(() => process.exit(0), 200)'],
      });
      const late = await prepareExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [
          '-e',
          `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(join(root, 'late.txt'))}, 'ok'), 600)`,
        ],
      });
      const first = new CommandRunner({ sandboxed: true });
      const second = new CommandRunner({ sandboxed: true });
      try {
        const results = await Promise.all([first.run(early), second.run(late)]);
        expect(results.map(({ exitCode }) => exitCode)).toEqual([0, 0]);
        await expect(readFile(join(root, 'late.txt'), 'utf8')).resolves.toBe('ok');
      } finally {
        await Promise.all([first.dispose(), second.dispose()]);
      }
    },
    10_000,
  );

  it('rejects a replacement inode at a persisted Project root path', async () => {
    const root = await workspace();
    const binding = await workspaceMutationBinding(root);
    const original = `${root}-original`;
    await rename(root, original);
    roots.push(original);
    await mkdir(root);

    await expect(
      prepareExecutionSpec({
        rootId: 'root-a',
        workspacePath: root,
        expectedRootIdentityDigest: binding.rootIdentityDigest,
        executable: process.execPath,
        argv: ['--version'],
        cwd: '.',
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_CHANGED' });
  });

  executionIt(
    'emits globally sequenced stdout/stderr batches and sanitizes terminal controls',
    async () => {
      const root = await workspace();
      const chunks: CommandOutputChunk[] = [];
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [
          '-e',
          "process.stdout.write('one\\u001b[31m'); setTimeout(() => { process.stderr.write('two\\u001b]8;;x\\u0007'); setTimeout(() => process.stdout.write('three'), 20); }, 20)",
        ],
        cwd: '.',
      });

      const result = await new CommandRunner({
        batchIntervalMs: 100,
        maxBatchBytes: 64 * 1024,
      }).run(spec, {
        onChunk: (chunk) => {
          chunks.push(chunk);
        },
      });

      expect(result.exitCode).toBe(0);
      expect(chunks.map(({ seq }) => seq)).toEqual(chunks.map((_, index) => index + 1));
      const observed = chunks.map(({ text }) => text).join('');
      expect(observed).toContain('one');
      expect(observed).toContain('two');
      expect(observed).toContain('three');
      expect(chunks.every(({ byteLength }) => byteLength <= 64 * 1024)).toBe(true);
    },
  );

  executionIt.each(['runner', 'full', 'escalated'] as const)(
    'cooperatively cancels then terminates a stubborn process tree after the grace period (%s)',
    async (mode) => {
      const root = await workspace();
      const dispatchMarker = join(root, 'dispatches.txt');
      const controller = new AbortController();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        mode,
        executable: process.execPath,
        argv: [
          '-e',
          `require('node:fs').writeFileSync(${JSON.stringify(dispatchMarker)}, String(process.pid) + '\\n', { flag: 'a' }); const child=require('node:child_process').spawn(process.argv0,['-e',"process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"],{stdio:['ignore','pipe','ignore']}); child.stdout.once('data',()=>console.log(JSON.stringify({parent:process.pid,child:child.pid}))); setInterval(()=>{},1000)`,
        ],
        cwd: '.',
      });
      const runner = new CommandRunner({ cancelGraceMs: 30, sandboxed: mode !== 'runner' });
      const chunks: CommandOutputChunk[] = [];
      const running = runner.run(spec, {
        signal: controller.signal,
        onChunk: (chunk) => {
          chunks.push(chunk);
          if (chunks.some(({ text }) => text.includes('"child"'))) controller.abort();
        },
      });

      const result = await running;
      expect(result).toMatchObject({
        canceled: true,
        termination: 'forced',
      });
      expect(result).toMatchObject(
        process.platform === 'win32'
          ? { exitCode: 1, signal: null }
          : { exitCode: null, signal: 'SIGTERM' },
      );
      expect(runner.activeCount).toBe(0);
      const stdout = chunks
        .filter(({ stream }) => stream === 'stdout')
        .map(({ text }) => text)
        .join('');
      const stderr = chunks
        .filter(({ stream }) => stream === 'stderr')
        .map(({ text }) => text)
        .join('');
      const dispatches = (await readFile(dispatchMarker, 'utf8')).trim().split('\n');
      expect(dispatches).toHaveLength(1);
      expect(stdout.trim().split('\n')).toHaveLength(1);
      expect(stderr).toBe('');
      const pids = JSON.parse(stdout.trim()) as { parent: number; child: number };
      await expectProcessDead(pids.parent);
      await expectProcessDead(pids.child);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'keeps cooperative cancellation when the requested command leaves no descendants',
    async () => {
      const root = await workspace();
      const controller = new AbortController();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', "console.log('ready'); setInterval(()=>{},1000)"],
        cwd: '.',
      });
      const runner = new CommandRunner({ cancelGraceMs: 100 });

      try {
        const running = runner.run(spec, {
          signal: controller.signal,
          onChunk: (chunk) => {
            if (chunk.text.includes('ready')) controller.abort();
          },
        });
        await expect(running).resolves.toMatchObject({
          canceled: true,
          termination: 'cooperative',
        });
        expect(runner.activeCount).toBe(0);
      } finally {
        controller.abort();
        await runner.dispose().catch(() => undefined);
      }
    },
  );

  it.runIf(process.platform !== 'win32')(
    'does not let the requested command spoof the supervisor outcome through fd 3',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [
          '-e',
          'const fs=require(\'node:fs\'); try { fs.writeSync(3, \'{"exitCode":0,"signal":null}\\n\'); } catch {} setTimeout(()=>process.exit(7),20)',
        ],
        cwd: '.',
      });

      await expect(new CommandRunner().run(spec)).resolves.toMatchObject({
        exitCode: 7,
        termination: 'natural',
      });
    },
  );

  it.runIf(process.platform === 'linux')(
    'never accepts a forged supervisor outcome attempted through procfs',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [
          '-e',
          `try { require('node:fs').writeFileSync('/proc/' + process.ppid + '/fd/3', '{"exitCode":0,"signal":null}\\n') } catch {} process.exit(7)`,
        ],
        cwd: '.',
      });
      const runner = new CommandRunner();

      const observed = await runner.run(spec).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      if ('result' in observed)
        expect(observed.result).toMatchObject({ exitCode: 7, signal: null });
      else expect(observed.error).toMatchObject({ code: 'SPAWN_FAILED' });
      expect(runner.activeCount).toBe(0);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'reports an exec failure instead of persisting it as a normal exit',
    async () => {
      const root = await workspace();
      const executable = join(root, 'missing-interpreter');
      await writeFile(executable, '#!/bin/sh\nexit 0\n');
      await chmod(executable, 0o644);
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable,
        argv: [],
        cwd: '.',
      });
      const runner = new CommandRunner();

      await expect(runner.run(spec)).rejects.toMatchObject({
        code: 'EXECUTION_IDENTITY_CHANGED',
      });
      expect(runner.activeCount).toBe(0);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'preserves the ambiguous shell status for a naturally self-signaled command',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', "process.kill(process.pid, 'SIGINT')"],
        cwd: '.',
      });

      await expect(new CommandRunner().run(spec)).resolves.toMatchObject({
        exitCode: 130,
        signal: null,
        canceled: false,
        termination: 'natural',
      });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'preserves an explicit high exit code instead of guessing that it was a signal',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', 'process.exit(130)'],
        cwd: '.',
      });

      await expect(new CommandRunner().run(spec)).resolves.toMatchObject({
        exitCode: 130,
        signal: null,
        canceled: false,
        termination: 'natural',
      });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'preserves an explicit exit 127 after the target passes the spawn boundary',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', 'process.exit(127)'],
        cwd: '.',
      });

      await expect(new CommandRunner().run(spec)).resolves.toMatchObject({
        exitCode: 127,
        signal: null,
        termination: 'natural',
      });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'drains a redirected background descendant after its direct child exits naturally',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: '/bin/sh',
        argv: ['-c', 'sleep 30 >/dev/null 2>&1 & echo $! > child.pid'],
        cwd: '.',
      });
      const runner = new CommandRunner({ cancelGraceMs: 30 });
      let descendantPid: number | undefined;
      let processGroupId: number | undefined;

      try {
        const result = await runner.run(spec, {
          onStarted: ({ pid }) => {
            processGroupId = pid;
          },
        });
        descendantPid = Number.parseInt(await readFile(join(root, 'child.pid'), 'utf8'), 10);
        if (!Number.isInteger(descendantPid) || descendantPid <= 0)
          throw new Error('Background process published an invalid PID');
        if (processGroupId === undefined)
          throw new Error('Command process group was not published');

        expect(result).toMatchObject({ exitCode: 0, canceled: false, termination: 'natural' });
        await expectProcessDead(descendantPid);
        await expectProcessGroupDead(processGroupId);
        expect(runner.activeCount).toBe(0);
        await expect(runner.dispose()).resolves.toBeUndefined();
      } finally {
        if (descendantPid !== undefined) killProcessIfAlive(descendantPid);
        if (processGroupId !== undefined) killProcessGroupIfAlive(processGroupId);
        await runner.dispose().catch(() => undefined);
      }
    },
  );

  it.runIf(process.platform !== 'win32')(
    'drains a verified descendant after the requested command kills the supervisor leader',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [
          '-e',
          `const {spawn}=require('node:child_process'); const child=spawn(process.argv0,['-e',"process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"],{stdio:'ignore'}); console.log(JSON.stringify({target:process.pid,child:child.pid})); setTimeout(()=>{process.kill(process.ppid,'SIGKILL'); setTimeout(()=>process.exit(0),150)},100); setInterval(()=>{},1000)`,
        ],
        cwd: '.',
      });
      const runner = new CommandRunner({ cancelGraceMs: 30 });
      let output = '';
      let pids: { target: number; child: number } | undefined;

      try {
        const result = await runner.run(spec, {
          onChunk: ({ text }) => {
            output += text;
          },
        });
        pids = JSON.parse(output.trim()) as { target: number; child: number };
        expect(result).toMatchObject({ canceled: false, termination: 'natural' });
        expect(runner.activeCount).toBe(0);
        await expectProcessDead(pids.target);
        await expectProcessDead(pids.child);
      } finally {
        if (pids !== undefined) {
          killProcessIfAlive(pids.target);
          killProcessIfAlive(pids.child);
        }
        await runner.dispose().catch(() => undefined);
      }
    },
  );

  it.runIf(process.platform !== 'win32')(
    'keeps ownership active until a stubborn natural-close background group is drained',
    async () => {
      const root = await workspace();
      const childScript =
        "const fs=require('node:fs'); fs.writeFileSync('child.pid',String(process.pid)); process.on('SIGTERM',()=>{}); fs.writeFileSync('ready','yes'); setInterval(()=>{},1000)";
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: '/bin/sh',
        argv: [
          '-c',
          `${JSON.stringify(process.execPath)} -e ${JSON.stringify(childScript)} >/dev/null 2>&1 & while [ ! -f ready ]; do sleep 0.01; done`,
        ],
        cwd: '.',
      });
      const runner = new CommandRunner({ cancelGraceMs: 200 });
      let descendantPid: number | undefined;
      let processGroupId: number | undefined;

      try {
        const running = runner.run(spec, {
          onStarted: ({ pid }) => {
            processGroupId = pid;
          },
        });
        descendantPid = await readPidWhenReady(join(root, 'child.pid'));
        if (processGroupId === undefined)
          throw new Error('Command process group was not published');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(runner.activeCount).toBe(1);

        await expect(running).resolves.toMatchObject({
          exitCode: 0,
          canceled: false,
          termination: 'natural',
        });
        await expectProcessDead(descendantPid);
        await expectProcessGroupDead(processGroupId);
        expect(runner.activeCount).toBe(0);
      } finally {
        if (descendantPid !== undefined) killProcessIfAlive(descendantPid);
        if (processGroupId !== undefined) killProcessGroupIfAlive(processGroupId);
        await runner.dispose().catch(() => undefined);
      }
    },
  );

  it.runIf(process.platform !== 'win32')(
    'settles a cancel and dispose race without releasing owned descendants early',
    async () => {
      const root = await workspace();
      const controller = new AbortController();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [
          '-e',
          "const cp=require('node:child_process'); const child=cp.spawn(process.argv0,['-e',\"process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)\"],{stdio:'ignore'}); console.log(JSON.stringify({parent:process.pid,child:child.pid})); setInterval(()=>{},1000)",
        ],
        cwd: '.',
      });
      const runner = new CommandRunner({ cancelGraceMs: 30 });
      let output = '';
      let pids: { parent: number; child: number } | undefined;
      let disposing: Promise<void> | undefined;

      try {
        const running = runner.run(spec, {
          signal: controller.signal,
          onChunk: (chunk) => {
            output += chunk.text;
            if (pids !== undefined || !output.includes('\n')) return;
            pids = JSON.parse(output.trim()) as { parent: number; child: number };
            controller.abort();
            disposing = runner.dispose();
          },
        });
        await expect(running).resolves.toMatchObject({ canceled: true });
        await expect(disposing).resolves.toBeUndefined();
        if (pids === undefined) throw new Error('Owned process PIDs were not observed');
        await expectProcessDead(pids.parent);
        await expectProcessDead(pids.child);
        expect(runner.activeCount).toBe(0);
      } finally {
        controller.abort();
        if (pids !== undefined) {
          killProcessIfAlive(pids.parent);
          killProcessIfAlive(pids.child);
          killProcessGroupIfAlive(pids.parent);
        }
        await runner.dispose().catch(() => undefined);
      }
    },
  );

  it('settles a normal command with no descendants before dispose', async () => {
    const root = await workspace();
    const runner = new CommandRunner();
    const spec = await prepareTestExecutionSpec({
      workspacePath: root,
      executable: process.execPath,
      argv: ['--version'],
      cwd: '.',
    });

    await expect(runner.run(spec)).resolves.toMatchObject({ exitCode: 0, termination: 'natural' });
    expect(runner.activeCount).toBe(0);
    await expect(runner.dispose()).resolves.toBeUndefined();
  });

  it('fails closed when an unissued or changed ExecutionSpec reaches the execution boundary', async () => {
    const root = await workspace();
    const spec = await prepareTestExecutionSpec({
      workspacePath: root,
      executable: process.execPath,
      argv: ['--version'],
      cwd: '.',
    });
    const changed = { ...spec, argv: ['-e', 'process.exit(99)'] };

    await expect(new CommandRunner().run(changed)).rejects.toMatchObject({
      code: 'EXECUTION_SPEC_INVALID',
    } satisfies Partial<CommandRunnerError>);
  });

  executionIt(
    'captures a trustworthy process-start identity before publishing started',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['--version'],
        cwd: '.',
      });
      let identity = '';

      await new CommandRunner().run(spec, {
        onStarted: ({ processStartIdentity }) => {
          identity = processStartIdentity;
        },
      });

      expect(identity).not.toBe('');
      expect(identity).not.toBe('unavailable');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'streams stdin to the owned foreground command',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [
          '-e',
          "process.stdin.setEncoding('utf8'); let s=''; process.stdin.on('data', c => s += c); process.stdin.on('end', () => process.stdout.write(s.toUpperCase()))",
        ],
        cwd: '.',
      });
      const runner = new CommandRunner();
      let output = '';
      const result = await runner.run(spec, {
        onStarted: ({ executionId }) => {
          expect(runner.writeStdin(executionId, 'managed input', true)).toBe(true);
        },
        onChunk: ({ stream, text }) => {
          if (stream === 'stdout') output += text;
        },
      });
      expect(result.exitCode).toBe(0);
      expect(output).toBe('MANAGED INPUT');
    },
  );

  // Regression (CI-only flake on ubuntu, chased down to a real data-loss bug): while a batch is
  // awaiting a slow sink, more output can arrive. `queueText` merged that arrival into the LAST
  // pending segment — but when that segment is already inside the in-flight batch, the batch the
  // sink received is a value snapshot holding the OLD text while `pending` holds the longer one.
  // The post-await `pending.splice(0, count)` then discarded the whole segment including the
  // appended bytes, so they reached no batch at all and `pendingBytes` was decremented by only the
  // snapshot's length.
  //
  // Reproduced by writing continuously (300 bytes every 10ms) against a sink that holds 300ms, so
  // arrivals during an in-flight batch are guaranteed, and by picking a write size that does not
  // divide maxBatchBytes so the trailing segment is reliably partial (a full trailing segment takes
  // the push path and cannot reproduce this).
  executionIt(
    'does not drop output that arrives while a batch is still in the sink',
    async () => {
      const root = await workspace();
      const writes = 100;
      const perWrite = 300;
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [
          '-e',
          `let n=0; const t=setInterval(()=>{ process.stdout.write('x'.repeat(${perWrite})); if(++n>=${writes}) clearInterval(t); },10);`,
        ],
        cwd: '.',
      });

      let observed = 0;
      const result = await new CommandRunner({ maxBatchBytes: 1024 }).run(spec, {
        onBatch: async (batch) => {
          await new Promise((resolve) => setTimeout(resolve, 300));
          observed += batch.reduce((total, chunk) => total + chunk.byteLength, 0);
        },
      });

      expect(result.outputBytes).toBe(writes * perWrite);
      expect(observed).toBe(writes * perWrite);
    },
    30_000,
  );

  executionIt(
    'drains tail output after process exit and applies async sink backpressure in batches',
    async () => {
      const root = await workspace();
      const expectedBytes = 2 * 1024 * 1024;
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', `process.stdout.write('x'.repeat(${expectedBytes}))`],
        cwd: '.',
      });
      let observedBytes = 0;
      let activeSinks = 0;
      let peakSinks = 0;

      const result = await new CommandRunner({ maxBufferedBytes: 128 * 1024 }).run(spec, {
        onBatch: async (batch) => {
          activeSinks += 1;
          peakSinks = Math.max(peakSinks, activeSinks);
          await new Promise((resolve) => setTimeout(resolve, 2));
          observedBytes += batch.reduce((total, chunk) => total + chunk.byteLength, 0);
          activeSinks -= 1;
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.outputBytes).toBe(expectedBytes);
      expect(observedBytes).toBe(expectedBytes);
      expect(peakSinks).toBe(1);
    },
  );

  executionIt(
    'kills the owned process tree and fails closed when the durable output sink rejects',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [
          '-e',
          "const child=require('node:child_process').spawn(process.argv0,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); console.log(JSON.stringify({parent:process.pid,child:child.pid})); setInterval(()=>{},1000)",
        ],
        cwd: '.',
      });
      let output = '';
      const runner = new CommandRunner();

      await expect(
        runner.run(spec, {
          onBatch: (batch) => {
            output += batch.map((chunk) => chunk.text).join('');
            throw new Error('sqlite unavailable');
          },
        }),
      ).rejects.toThrow('sqlite unavailable');
      const pids = JSON.parse(output.trim()) as { parent: number; child: number };
      await expectProcessDead(pids.parent);
      await expectProcessDead(pids.child);
      expect(runner.activeCount).toBe(0);
    },
  );

  executionIt(
    'commits the dispatch boundary before spawn and does not run when it fails',
    async () => {
      const root = await workspace();
      const marker = join(root, 'spawned');
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`],
        cwd: '.',
      });

      await expect(
        new CommandRunner().run(spec, {
          beforeSpawn: () => {
            throw new Error('durable transition failed');
          },
        }),
      ).rejects.toThrow('durable transition failed');
      await expect(access(marker)).rejects.toThrow();
    },
  );

  it.runIf(process.platform === 'win32')(
    'preserves leading, middle, and trailing empty Windows argv entries',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '', 'middle', ''],
        cwd: '.',
      });
      let output = '';
      await expect(
        new CommandRunner().run(spec, {
          onChunk: (chunk) => {
            output += chunk.text;
          },
        }),
      ).resolves.toMatchObject({ exitCode: 0 });
      expect(JSON.parse(output.trim())).toEqual(['', 'middle', '']);
    },
  );

  it.runIf(process.platform === 'win32')(
    'drains inherited output handles on wrapper exit without losing output or the exit code',
    async () => {
      const runner = new CommandRunner();
      const spec = await prepareTestExecutionSpec({
        workspacePath: await workspace(),
        executable: process.execPath,
        argv: [
          '-e',
          [
            "const child = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},30000)'], {stdio:['ignore','inherit','inherit']});",
            'child.unref();',
            "process.stdout.write('version-ready');process.exitCode=23;",
          ].join('\n'),
        ],
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      let output = '';
      try {
        const result = await runner.run(spec, {
          signal: controller.signal,
          onChunk: (chunk) => {
            output += chunk.text;
          },
        });
        expect(result).toMatchObject({ exitCode: 23, canceled: false });
        expect(output).toBe('version-ready');
        expect(runner.activeCount).toBe(0);
      } finally {
        clearTimeout(timer);
        await runner.dispose();
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'runs a short-lived Windows command exactly once after the durable dispatch boundary',
    async () => {
      const root = await workspace();
      const marker = join(root, 'spawned');
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`],
        cwd: '.',
      });
      let beforeSpawnCalled = false;

      await expect(
        new CommandRunner().run(spec, {
          beforeSpawn: () => {
            beforeSpawnCalled = true;
          },
        }),
      ).resolves.toMatchObject({ exitCode: 0, canceled: false });
      expect(beforeSpawnCalled).toBe(true);
      await expect(access(marker)).resolves.toBeUndefined();
      expect(
        await import('node:fs/promises').then(({ readFile }) => readFile(marker, 'utf8')),
      ).toBe('yes');
    },
  );

  it.runIf(process.platform === 'win32')(
    'resolves git, node, and npm from the real Windows PATH used by direct API tools',
    async () => {
      const root = await workspace();
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: [
          '-e',
          "const cp=require('node:child_process'); for (const name of ['git.exe','node.exe','npm.cmd']) { const result=cp.spawnSync('where.exe',[name],{encoding:'utf8'}); if (result.status !== 0) process.exit(result.status ?? 1); process.stdout.write(result.stdout ?? ''); }",
        ],
      });
      let output = '';

      await expect(
        new CommandRunner().run(spec, {
          onChunk: (chunk) => {
            output += chunk.text;
          },
        }),
      ).resolves.toMatchObject({ exitCode: 0 });
      expect(output.toLowerCase()).toContain('git.exe');
      expect(output.toLowerCase()).toContain('node.exe');
      expect(output.toLowerCase()).toContain('npm');
    },
  );

  it.runIf(process.platform !== 'win32')(
    'launches the prepared bytes when the approved path is replaced at the spawn barrier',
    async () => {
      const root = await workspace();
      const executable = join(root, 'command.sh');
      const moved = join(root, 'approved-original.sh');
      const approvedBytes = "#!/bin/sh\nprintf 'original\\n'\n";
      await writeFile(executable, approvedBytes);
      await chmod(executable, 0o700);
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable,
        argv: [],
        cwd: '.',
      });
      let output = '';
      let startedImage: { digest: string; identity: string } | undefined;

      const result = await new CommandRunner().run(spec, {
        beforeSpawn: () => {
          renameSync(executable, moved);
          writeFileSync(executable, "#!/bin/sh\nprintf 'attacker\\n'\n", { mode: 0o700 });
        },
        onChunk: (chunk) => {
          output += chunk.text;
        },
        onStarted: ({ executionImageDigest, executionImageIdentity }) => {
          startedImage = { digest: executionImageDigest, identity: executionImageIdentity };
        },
      });

      expect(result.exitCode).toBe(0);
      expect(output).toBe('original\n');
      expect(startedImage).toEqual({
        digest: createHash('sha256').update(approvedBytes).digest('hex'),
        identity: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    },
  );

  it.runIf(process.platform === 'linux').each([false, true])(
    'runs sealed mutable Node and descendants inside the PID namespace (shebang=%s)',
    async (script) => {
      expect((await probeSandboxRunner()).available).toBe(true);
      const root = await workspace();
      const node = join(root, 'node');
      await copyFile(process.execPath, node);
      await chmod(node, 0o700);
      const scriptPath = join(root, 'command.js');
      const body = `
const fs = require('node:fs');
const cp = require('node:child_process');
const child = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write("approved-child")'], { encoding: 'utf8' });
const denied = [];
for (const action of [() => fs.chmodSync(process.execPath, 0o700), () => fs.writeFileSync(process.execPath, 'changed'), () => fs.unlinkSync(process.execPath)]) {
  try { action(); denied.push(false); } catch { denied.push(true); }
}
const mount = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\\n').find(line => line.split(' ')[4] === '/dev/sprint-coder-execution');
const leaked = fs.readdirSync('/proc/self/fd').some(fd => { try { return fs.readlinkSync('/proc/self/fd/' + fd).includes('memfd:sprint-coder-execution'); } catch { return false; } });
console.log(JSON.stringify({ childExit: child.status, child: child.stdout, denied, ro: mount?.split(' ')[5].split(',').includes('ro'), leaked, args: process.argv.slice(${script ? 2 : 1}) }));
`;
      if (script) {
        await writeFile(scriptPath, `#!${node}\n${body}`);
        await chmod(scriptPath, 0o700);
      }
      const args = ['--sealed-images', '--', '/proc/123/fd/9'];
      const spec = await prepareExecutionSpec({
        workspacePath: root,
        executable: script ? scriptPath : node,
        argv: script ? args : ['-e', body, '--', ...args],
      });
      let output = '';
      const result = await new CommandRunner({ sandboxed: true }).run(spec, {
        beforeSpawn: () => {
          renameSync(node, `${node}.original`);
          writeFileSync(node, 'unapproved replacement', { mode: 0o700 });
          if (script) writeFileSync(scriptPath, '#!/bin/sh\necho unapproved replacement\n');
        },
        onChunk: (chunk) => {
          if (chunk.stream === 'stdout') output += chunk.text;
        },
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(output.trim())).toEqual({
        childExit: 0,
        child: 'approved-child',
        denied: [true, true, true],
        ro: true,
        leaked: false,
        args,
      });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'pins a shebang interpreter before the approved interpreter path can be replaced',
    async () => {
      const root = await workspace();
      const bin = join(root, 'bin');
      const interpreter = process.platform === 'linux' ? join(bin, 'sh') : '/bin/sh';
      await mkdir(bin);
      if (process.platform === 'linux') await copyFile('/bin/sh', interpreter);
      const executable = join(root, 'command.sh');
      await writeFile(
        executable,
        `#!${interpreter}\nprintf 'approved-interpreter:%s\\n' "$(dirname "$0")"\nsleep 0.2\n`,
      );
      await chmod(executable, 0o700);
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable,
        argv: [],
        cwd: '.',
      });
      let output = '';
      let debugOutput = '';

      const result = await new CommandRunner().run(spec, {
        beforeSpawn: () => {
          if (process.platform === 'linux') {
            renameSync(interpreter, `${interpreter}.approved`);
            writeFileSync(interpreter, 'attacker');
          }
        },
        onChunk: (chunk) => {
          output += chunk.text;
          debugOutput += `${chunk.stream}:${chunk.text}`;
        },
      });

      expect(result.exitCode, debugOutput).toBe(0);
      expect(output).toBe(`approved-interpreter:${await realpath(root)}\n`);
    },
    30_000,
  );

  it.runIf(process.platform === 'linux')(
    'rejects a shebang interpreter replaced after approval but before revalidation',
    async () => {
      const root = await workspace();
      const interpreter = join(root, 'approved-sh');
      await copyFile('/bin/sh', interpreter);
      await chmod(interpreter, 0o700);
      const executable = join(root, 'command.sh');
      await writeFile(executable, `#!${interpreter}\nprintf 'must-not-run\\n'\n`);
      await chmod(executable, 0o700);
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable,
        argv: [],
        cwd: '.',
      });

      await rename(interpreter, `${interpreter}.approved`);
      await copyFile('/bin/false', interpreter);
      await chmod(interpreter, 0o700);

      await expect(new CommandRunner().run(spec)).rejects.toMatchObject({
        code: 'EXECUTION_IDENTITY_CHANGED',
      } satisfies Partial<CommandRunnerError>);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'rejects env shebang aliases before dynamic PATH resolution',
    async () => {
      const root = await workspace();
      const executable = join(root, 'dynamic.sh');
      await writeFile(executable, '#!/bin/env node\nconsole.log("unsafe")\n');
      await chmod(executable, 0o700);
      await expect(
        prepareTestExecutionSpec({
          workspacePath: root,
          executable,
          argv: [],
          cwd: '.',
        }),
      ).rejects.toThrow(/shebang/i);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'rejects launcher shebang arguments that could resolve an unsealed executable',
    async () => {
      const root = await workspace();
      const executable = join(root, 'dynamic-launcher.sh');
      await writeFile(executable, '#!/usr/bin/nice node\nconsole.log("unsafe")\n');
      await chmod(executable, 0o700);
      await expect(
        prepareTestExecutionSpec({ workspacePath: root, executable, argv: [], cwd: '.' }),
      ).rejects.toThrow(/shebang/i);
    },
  );

  it('rejects an oversized executable before reading its sparse contents', async () => {
    const root = await workspace();
    const executable = join(root, process.platform === 'win32' ? 'oversized.exe' : 'oversized');
    await writeFile(executable, 'x');
    await truncate(executable, 512 * 1024 * 1024 + 1);
    await expect(
      prepareExecutionSpec({ workspacePath: root, executable, argv: [], cwd: '.' }),
    ).rejects.toThrow(/size limit/i);
  });

  it.runIf(process.platform === 'darwin')(
    'fails closed for a mutable native image when descriptor execution is unavailable',
    async () => {
      const root = await workspace();
      const executable = join(root, 'mutable-native');
      await copyFile(process.execPath, executable);
      await chmod(executable, 0o700);
      const spec = await prepareExecutionSpec({
        workspacePath: root,
        executable,
        argv: ['--version'],
        cwd: '.',
      });

      await expect(new CommandRunner().run(spec)).rejects.toMatchObject({
        code: 'EXECUTION_IDENTITY_CHANGED',
        message: expect.stringMatching(/cannot safely launch/i),
      });
    },
  );

  it.runIf(process.platform === 'win32')(
    'launches a held Windows image when its approved path is replaced at the spawn barrier',
    async () => {
      const root = await workspace();
      const executable = join(root, 'approved.exe');
      const moved = join(root, 'approved-original.exe');
      await copyFile(process.execPath, executable);
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable,
        argv: ['--version'],
        cwd: '.',
      });
      let output = '';

      const result = await new CommandRunner().run(spec, {
        beforeSpawn: () => {
          renameSync(executable, moved);
          writeFileSync(executable, 'not an executable');
        },
        onChunk: (chunk) => {
          output += chunk.text;
        },
      });

      expect(result.exitCode).toBe(0);
      expect(output).toMatch(/^v\d+/);
    },
  );

  it('rejects an executable with a hardlink alias', async () => {
    const root = await workspace();
    const executable = join(root, process.platform === 'win32' ? 'command.exe' : 'command.sh');
    await copyFile(process.execPath, executable);
    await link(executable, join(root, 'alias'));

    await expect(
      prepareExecutionSpec({ workspacePath: root, executable, argv: [], cwd: '.' }),
    ).rejects.toMatchObject({
      code: 'EXECUTION_SPEC_INVALID',
    } satisfies Partial<CommandRunnerError>);
  });

  it.runIf(process.platform === 'darwin')(
    'allows a multi-link executable only from the root-owned non-writable macOS system tree',
    async () => {
      const root = await workspace();
      const spec = await prepareExecutionSpec({
        workspacePath: root,
        executable: '/usr/bin/python3',
        argv: ['--version'],
        cwd: '.',
      });
      expect(spec).toMatchObject({ absoluteExecutable: '/usr/bin/python3' });
      await expect(new CommandRunner().run(spec)).resolves.toMatchObject({ exitCode: 0 });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'rejects an executable rewritten in place after preparation',
    async () => {
      const root = await workspace();
      const executable = join(root, 'command.sh');
      await writeFile(executable, '#!/bin/sh\nexit 0\n');
      await chmod(executable, 0o700);
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable,
        argv: [],
        cwd: '.',
      });
      await writeFile(executable, '#!/bin/sh\nexit 7\n');

      await expect(new CommandRunner().run(spec)).rejects.toMatchObject({
        code: 'EXECUTION_IDENTITY_CHANGED',
      } satisfies Partial<CommandRunnerError>);
    },
  );
});

describe('rejectWindowsSandboxedNodeTestIsolation', () => {
  const nodeExe = 'C:\\Program Files\\nodejs\\node.exe';
  const sandboxedWindows = { platform: 'win32' as const, sandboxed: true };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects process-isolated node --test inside the Windows sandbox', () => {
    const warn = vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
      [nodeExe, ['--test']],
      [nodeExe, ['--test', 'sum.test.cjs']],
      [nodeExe, ['--test', '--test-isolation=process']],
      [nodeExe, ['--test-concurrency', '1', '--test']],
      [nodeExe, ['--require', './setup.cjs', '--test']],
      [nodeExe, ['--test-coverage-include', 'src/**', '--test']],
      [nodeExe, ['--inspect-port', '0', '--test', 'sum.test.cjs']],
      [nodeExe, ['--unlisted-option', 'value', '--test']],
      [nodeExe, ['--test', 'sum.test.cjs', '--test-isolation=none']],
      [nodeExe, ['--test', 'test/', '--test-isolation=none']],
      [nodeExe, ['--test', 'test', '--experimental-test-isolation=none']],
      [
        nodeExe,
        ['--test', '--experimental-test-isolation=none', '--experimental_test_isolation=process'],
      ],
      [nodeExe, ['--test', '--no-warnings', 'test', '--test-isolation=none']],
      [nodeExe, ['--test', '--unlisted-flag', './test', '--test-isolation=none']],
      [
        nodeExe,
        ['--test-isolation=none', '--test', '--inspect-port', '0', '--test-isolation=process'],
      ],
      [nodeExe, ['--cpu-prof-dir', './prof', '--test']],
      [nodeExe, ['--unlisted-flag', 'tools\\cli', '--test']],
      [nodeExe, ['--unlisted-flag', './cli.mjs', '--test']],
      [nodeExe, ['--test', '--unlisted-option', 'value', '--test-isolation=none']],
      [nodeExe, ['--test', '--experimental-sqlite', 'test', '--test-isolation=none']],
      [nodeExe, ['--test-global-setup', './setup.mjs', '--test']],
      [nodeExe, ['--allow-fs-read', './src', '--test']],
      [nodeExe, ['--unlisted-option', './x', '--test']],
      [
        nodeExe,
        ['--test-isolation=none', '--test', '--unlisted-option', './x', '--test-isolation=process'],
      ],
      ['C:\\Program Files\\nodejs\\NODE.EXE', ['--test']],
    ];
    for (const [executable, argv] of cases) {
      warn.mockClear();
      let thrown: unknown;
      try {
        rejectWindowsSandboxedNodeTestIsolation(executable, argv, sandboxedWindows);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CommandRunnerError);
      if (!(thrown instanceof CommandRunnerError)) {
        throw new Error('expected CommandRunnerError');
      }
      expect(thrown.code).toBe('NODE_TEST_ISOLATION_REQUIRED');
      expect(thrown.message).toContain('--experimental-test-isolation=none');
      expect(thrown.message).toContain('--test-isolation=none');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        {
          canonicalExecutable: windowsPath.basename(executable),
          argvLength: argv.length,
        },
        { event: 'command_node_test_isolation_rejected' },
      );
    }
  });

  it('allows in-process isolation and node --test that is not a node option', () => {
    const warn = vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    for (const argv of [
      ['--test', '--experimental-test-isolation=none'],
      ['--test-isolation=none', '--test'],
      ['--test', '--test-isolation', 'none'],
      ['--test', '--test-coverage-include', 'src/**', '--test-isolation=none'],
      ['script.js', '--test'],
      ['./tools/run.mjs', '--test'],
      ['./tools/check', '--test'],
      ['--enable-source-maps', '.\\cli.mjs', '--test'],
      ['--test', '--inspect-port', '0', '--experimental-test-isolation=none'],
      ['-', '--test'],
      ['--experimental_test_isolation=none', '--test'],
      ['--experimental-test-isolation=none', '--test', '--inspect-port', '0'],
      ['--no-warnings', '--test-isolation', 'none', '--test', 'sum.test.cjs'],
      ['--experimental-test-isolation=none', '--unlisted-flag', './cli.mjs', '--test'],
      ['--test-isolation=none', '--test', '--unlisted-option', 'value'],
      ['--no-experimental-detect-module', './cli.mjs', '--test'],
      ['--test-global-setup', './setup.mjs', '--test-isolation=none', '--test'],
      ['--', '--test'],
      ['-e', 'x', '--test'],
    ]) {
      warn.mockClear();
      expect(() =>
        rejectWindowsSandboxedNodeTestIsolation(nodeExe, argv, sandboxedWindows),
      ).not.toThrow();
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it('allows node --test outside this sandbox, platform, or executable', () => {
    const warn = vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    const cases: ReadonlyArray<
      readonly [string, readonly string[], { platform?: NodeJS.Platform; sandboxed: boolean }]
    > = [
      [nodeExe, ['--test'], { platform: 'win32', sandboxed: false }],
      [nodeExe, ['--test'], { platform: 'linux', sandboxed: true }],
      ['C:\\tools\\deno.exe', ['--test'], sandboxedWindows],
    ];
    for (const [executable, argv, options] of cases) {
      warn.mockClear();
      expect(() =>
        rejectWindowsSandboxedNodeTestIsolation(executable, argv, options),
      ).not.toThrow();
      expect(warn).not.toHaveBeenCalled();
    }
  });
});

describe('rejectWindowsSandboxedNodeTestIsolation node version instruction', () => {
  const nodeExe = 'C:\\Program Files\\nodejs\\node.exe';
  const sandboxedWindows = { platform: 'win32' as const, sandboxed: true };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not read or mention a version when reading it was skipped', () => {
    vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    let thrown: unknown;
    try {
      rejectWindowsSandboxedNodeTestIsolation(nodeExe, ['--test'], sandboxedWindows);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CommandRunnerError);
    const message = (thrown as CommandRunnerError).message;
    expect(message).toContain('First check the version with node.exe --version');
    expect(message).toContain('--experimental-test-isolation=none');
    expect(message).toContain('--test-isolation=none');
  });

  it('writes only --experimental-test-isolation=none for 22.8 through 23.5', () => {
    vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    for (const nodeVersion of [
      { major: 22, minor: 8, build: 0 },
      { major: 22, minor: 14, build: 0 },
      { major: 23, minor: 5, build: 9 },
    ]) {
      let thrown: unknown;
      try {
        rejectWindowsSandboxedNodeTestIsolation(nodeExe, ['--test'], {
          ...sandboxedWindows,
          nodeVersion,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CommandRunnerError);
      const message = (thrown as CommandRunnerError).message;
      expect(message).toContain(`v${nodeVersion.major}.${nodeVersion.minor}.${nodeVersion.build}`);
      expect(message).toContain('--experimental-test-isolation=none');
      expect(message).not.toContain('--test-isolation=none');
      expect(message).not.toContain('node.exe --version');
    }
  });

  it('writes only --test-isolation=none for 23.6 and later', () => {
    vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    for (const nodeVersion of [
      { major: 23, minor: 6, build: 0 },
      { major: 24, minor: 0, build: 1 },
    ]) {
      let thrown: unknown;
      try {
        rejectWindowsSandboxedNodeTestIsolation(nodeExe, ['--test'], {
          ...sandboxedWindows,
          nodeVersion,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CommandRunnerError);
      const message = (thrown as CommandRunnerError).message;
      expect(message).toContain(`v${nodeVersion.major}.${nodeVersion.minor}.${nodeVersion.build}`);
      expect(message).toContain('--test-isolation=none');
      expect(message).not.toContain('--experimental-test-isolation=none');
    }
  });

  // A version below 22.8 may come from a shim or another binary named node.exe, so it gets the
  // guidance for an unread version rather than an instruction that withholds both flags.
  it('falls back to checking the version and both flags below 22.8', () => {
    vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    for (const nodeVersion of [
      { major: 22, minor: 7, build: 0 },
      { major: 18, minor: 20, build: 4 },
      { major: 1, minor: 0, build: 0 },
      { major: 0, minor: 0, build: 0 },
    ]) {
      let thrown: unknown;
      try {
        rejectWindowsSandboxedNodeTestIsolation(nodeExe, ['--test'], {
          ...sandboxedWindows,
          nodeVersion,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(CommandRunnerError);
      const message = (thrown as CommandRunnerError).message;
      expect(message).not.toContain(
        `v${nodeVersion.major}.${nodeVersion.minor}.${nodeVersion.build}`,
      );
      expect(message).toContain('First check the version with node.exe --version');
      expect(message).toContain('--experimental-test-isolation=none (Node 22.8 to 23.5)');
      expect(message).toContain('--test-isolation=none (Node 23.6 and later)');
      expect(message).toContain('If --test is an argument to your own script');
      expect(message).toContain('node.exe <file>');
    }
  });

  // Issue #734: a release newer than the last one known to ship libuv < 1.53 may carry the
  // upstream pipe fix, so the in-sandbox guard (which reads the real libuv) decides instead.
  it('keeps rejecting every release known to ship libuv older than 1.53', () => {
    vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    for (const nodeVersion of [
      { major: 22, minor: 23, build: 3 },
      { major: 24, minor: 21, build: 0 },
      { major: 26, minor: 10, build: 0 },
      { major: 23, minor: 11, build: 1 },
      { major: 25, minor: 9, build: 0 },
    ]) {
      expect(() =>
        rejectWindowsSandboxedNodeTestIsolation(nodeExe, ['--test'], {
          ...sandboxedWindows,
          nodeVersion,
        }),
      ).toThrow(CommandRunnerError);
    }
  });

  it('leaves releases newer than the known old-libuv ones to the in-sandbox guard', () => {
    const warn = vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    for (const nodeVersion of [
      { major: 22, minor: 23, build: 4 },
      { major: 22, minor: 24, build: 0 },
      { major: 24, minor: 21, build: 1 },
      { major: 26, minor: 11, build: 0 },
      { major: 27, minor: 0, build: 0 },
    ]) {
      expect(() =>
        rejectWindowsSandboxedNodeTestIsolation(nodeExe, ['--test'], {
          ...sandboxedWindows,
          nodeVersion,
        }),
      ).not.toThrow();
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('never reads a version or logs when the check does not reject the command', () => {
    const warn = vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    expect(
      shouldRejectWindowsSandboxedNodeTestIsolation(nodeExe, ['--test', '--test-isolation=none'], {
        sandboxed: true,
      }),
    ).toBe(false);
    expect(
      shouldRejectWindowsSandboxedNodeTestIsolation(nodeExe, ['--test'], { sandboxed: false }),
    ).toBe(false);
    expect(() =>
      rejectWindowsSandboxedNodeTestIsolation(nodeExe, ['--test', '--test-isolation=none'], {
        ...sandboxedWindows,
        nodeVersion: { major: 22, minor: 14, build: 0 },
      }),
    ).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('desktop control outside the command sandbox', () => {
  // macOS runs desktop control only with Sprint Coder's private state folder.
  beforeEach(async () => {
    if (process.platform === 'darwin')
      desktopControlModule.configureDesktopControlStateRoot(join(await workspace(), 'state'));
  });
  afterEach(() => desktopControlModule.configureDesktopControlStateRoot(null));

  it('allows a verified private capture to reach image fitting above the ordinary output limit', async () => {
    const root = await workspace();
    const bytes = 16 * 1024 * 1024 + 1024;
    // Use a known executable to emit the envelope-sized output, without access to a display.
    const spec = await prepareTestExecutionSpec({
      workspacePath: root,
      executable: process.execPath,
      argv: ['-e', `process.stdout.write(Buffer.alloc(${bytes}, 65))`],
    });
    const judge = vi.spyOn(desktopControlModule, 'runsOutsideCommandSandbox').mockReturnValue(true);
    const argvCheck = vi
      .spyOn(desktopControlModule, 'desktopControlArgvRefusal')
      .mockReturnValue(null);
    const screenshot = vi
      .spyOn(desktopControlModule, 'isDesktopControlScreenshot')
      .mockReturnValue(true);
    try {
      const options = {
        desktopControlWorkspaceRoots: [root],
        privateScreenshotOutput: true as const,
      };
      const runner = new CommandRunner({ sandboxed: true });
      expect(await runner.run(spec, options)).toMatchObject({
        outputBytes: bytes,
        truncated: false,
      });
      expect(await new CommandRunner().run(spec, options)).toMatchObject({ truncated: true });
      screenshot.mockReturnValue(false);
      expect(await runner.run(spec, options)).toMatchObject({ truncated: true });
    } finally {
      screenshot.mockRestore();
      argvCheck.mockRestore();
      judge.mockRestore();
    }
  }, 60_000);

  it('starts a command outside the sandbox only when the desktop-control judgment says so', async () => {
    const root = await workspace();
    const prepare = () =>
      prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', "process.stdout.write('desktop-control-ok:' + process.cwd())"],
      });
    const ranIn = (chunks: readonly CommandOutputChunk[]) =>
      chunks
        .map(({ text }) => text)
        .join('')
        .split('desktop-control-ok:')[1]
        ?.toLowerCase();
    const judge = vi.spyOn(desktopControlModule, 'runsOutsideCommandSandbox').mockReturnValue(true);
    const argvCheck = vi
      .spyOn(desktopControlModule, 'desktopControlArgvRefusal')
      .mockReturnValue(null);
    const runnerPath = vi.spyOn(sandboxRunnerModule, 'sandboxRunnerPath');
    try {
      const runner = new CommandRunner({ sandboxed: true });
      // Arguments the check refuses never start, inside or outside the sandbox.
      argvCheck.mockReturnValueOnce('refused for the test');
      const beforeSpawn = vi.fn();
      await expect(
        runner.run(await prepare(), { desktopControlWorkspaceRoots: [root], beforeSpawn }),
      ).rejects.toThrow('refused for the test');
      expect(beforeSpawn).not.toHaveBeenCalled();
      const spec = await prepare();
      const chunks: CommandOutputChunk[] = [];
      const result = await runner.run(spec, {
        desktopControlWorkspaceRoots: [root],
        onChunk: (chunk) => {
          chunks.push(chunk);
        },
      });
      expect(result.exitCode).toBe(0);
      // Outside the sandbox it starts in the executable's own folder, not the approved cwd.
      expect(ranIn(chunks)).toBe(dirname(spec.absoluteExecutable).toLowerCase());
      expect(judge).toHaveBeenCalledWith(
        spec.absoluteExecutable,
        executionSpecContentDigest(spec),
        [root],
      );
      expect(argvCheck).toHaveBeenLastCalledWith(spec.argv, [root]);
      expect(runnerPath).not.toHaveBeenCalled();

      // A negative judgment, or no Turn roots at all, keeps the sandbox runner.
      runnerPath.mockImplementation(() => {
        throw new Error('sandbox runner requested');
      });
      judge.mockReturnValue(false);
      await expect(
        runner.run(await prepare(), { desktopControlWorkspaceRoots: [root] }),
      ).rejects.toThrow('sandbox runner requested');
      judge.mockClear();
      judge.mockReturnValue(true);
      await expect(runner.run(await prepare())).rejects.toThrow('sandbox runner requested');
      expect(judge).not.toHaveBeenCalled();
      // An unsandboxed runner never asks, and keeps the approved cwd.
      const plain: CommandOutputChunk[] = [];
      const unsandboxed = await prepare();
      await expect(
        new CommandRunner().run(unsandboxed, {
          desktopControlWorkspaceRoots: [root],
          onChunk: (chunk) => {
            plain.push(chunk);
          },
        }),
      ).resolves.toMatchObject({ exitCode: 0 });
      expect(ranIn(plain)).toBe(unsandboxed.cwdIdentity.canonicalPath.toLowerCase());
      expect(judge).not.toHaveBeenCalled();
    } finally {
      judge.mockRestore();
      argvCheck.mockRestore();
      runnerPath.mockRestore();
    }
  }, 15_000);

  it('raises the desktop-control activity before a run that may move the pointer is spawned, and lowers it however the run ends', async () => {
    const root = await workspace();
    const prepare = (script: string) =>
      prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', script],
      });
    const judge = vi.spyOn(desktopControlModule, 'runsOutsideCommandSandbox').mockReturnValue(true);
    const argvCheck = vi
      .spyOn(desktopControlModule, 'desktopControlArgvRefusal')
      .mockReturnValue(null);
    const mode = vi.spyOn(desktopControlModule, 'desktopControlArgvMode');
    const activity = new DesktopControlActivity(0);
    const events: string[] = [];
    activity.subscribe((active) => events.push(active ? 'raised' : 'lowered'));
    const lowered = async (): Promise<void> => {
      // The grace period is 0 here; the lowering still waits for its timer.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(activity.active).toBe(false);
    };
    try {
      const runner = new CommandRunner({ sandboxed: true, desktopControlActivity: activity });
      // A natural end: raised before the spawn, lowered after the run.
      await expect(
        runner.run(await prepare('process.exit(0)'), {
          desktopControlWorkspaceRoots: [root],
          beforeSpawn: () => events.push('spawn'),
          onStarted: () => {
            events.push('started');
            expect(activity.active).toBe(true);
          },
        }),
      ).resolves.toMatchObject({ exitCode: 0 });
      expect(mode).toHaveBeenCalled();
      await lowered();
      expect(events).toEqual(['raised', 'spawn', 'started', 'lowered']);

      // A failing command.
      events.length = 0;
      await expect(
        runner.run(await prepare('process.exit(3)'), { desktopControlWorkspaceRoots: [root] }),
      ).resolves.toMatchObject({ exitCode: 3 });
      await lowered();
      expect(events).toEqual(['raised', 'lowered']);

      // A failure before the spawn.
      events.length = 0;
      const environment = vi
        .spyOn(desktopControlModule, 'desktopControlEnvironment')
        .mockImplementationOnce(() => {
          throw new Error('environment refused for the test');
        });
      try {
        await expect(
          runner.run(await prepare('process.exit(0)'), { desktopControlWorkspaceRoots: [root] }),
        ).rejects.toThrow('environment refused for the test');
      } finally {
        environment.mockRestore();
      }
      await lowered();
      expect(events).toEqual(['raised', 'lowered']);

      // Overlapping runs: a Stop of the long one, after the short one ended, lowers it.
      events.length = 0;
      const stop = new AbortController();
      let longStarted = (): void => undefined;
      const started = new Promise<void>((resolve) => {
        longStarted = resolve;
      });
      const long = runner.run(await prepare('setTimeout(() => {}, 60000)'), {
        desktopControlWorkspaceRoots: [root],
        signal: stop.signal,
        onStarted: () => longStarted(),
      });
      await started;
      await expect(
        runner.run(await prepare('process.exit(0)'), { desktopControlWorkspaceRoots: [root] }),
      ).resolves.toMatchObject({ exitCode: 0 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(activity.active).toBe(true);
      expect(events).toEqual(['raised']);
      stop.abort();
      await expect(long).resolves.toMatchObject({ canceled: true });
      await lowered();
      expect(events).toEqual(['raised', 'lowered']);

      // Never raised by a run the argv check refuses, one that only prints or reads, or a run
      // that is not desktop control.
      events.length = 0;
      argvCheck.mockReturnValueOnce('refused for the test');
      await expect(
        runner.run(await prepare('process.exit(0)'), { desktopControlWorkspaceRoots: [root] }),
      ).rejects.toThrow('refused for the test');
      for (const quiet of ['inert', 'read'] as const) {
        mode.mockReturnValueOnce(quiet);
        await expect(
          runner.run(await prepare('process.exit(0)'), { desktopControlWorkspaceRoots: [root] }),
        ).resolves.toMatchObject({ exitCode: 0 });
      }
      await expect(
        new CommandRunner({ desktopControlActivity: activity }).run(
          await prepare('process.exit(0)'),
          { desktopControlWorkspaceRoots: [root] },
        ),
      ).resolves.toMatchObject({ exitCode: 0 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events).toEqual([]);
    } finally {
      judge.mockRestore();
      argvCheck.mockRestore();
      mode.mockRestore();
    }
  }, 30_000);

  it.runIf(process.platform === 'darwin')(
    'starts a native desktop-control image on macOS from its own path, only sandboxed and with its state folder',
    async () => {
      const root = await workspace();
      // A native image outside the Workspace, as the development build is (an ad hoc signed copy
      // of a system tool, which macOS starts from any path).
      const folder = await workspace();
      const executable = join(await realpath(folder), 'sprint-coder-desktop-control');
      await copyFile('/bin/echo', executable);
      execFileSync('/usr/bin/codesign', ['-s', '-', '-f', executable], { stdio: 'ignore' });
      const prepare = (allowOutboundNetwork = false) =>
        prepareExecutionSpec({
          workspacePath: root,
          executable,
          argv: ['status'],
          allowOutboundNetwork,
        });
      const judge = vi
        .spyOn(desktopControlModule, 'runsOutsideCommandSandbox')
        .mockReturnValue(true);
      const runnerPath = vi.spyOn(sandboxRunnerModule, 'sandboxRunnerPath');
      try {
        const spec = await prepare(true);
        const chunks: CommandOutputChunk[] = [];
        await expect(
          new CommandRunner({ sandboxed: true }).run(spec, {
            desktopControlWorkspaceRoots: [root],
            onChunk: (chunk) => void chunks.push(chunk),
          }),
        ).resolves.toMatchObject({ exitCode: 0 });
        expect(chunks.map(({ text }) => text).join('')).toBe('status\n');
        // The image was judged by Main before it was prepared, on its bytes.
        expect(judge).toHaveBeenCalledWith(executable, executionSpecContentDigest(spec), [root]);
        expect(runnerPath).not.toHaveBeenCalled();

        // Unsandboxed, the roots are not passed on, and the image is refused as before.
        judge.mockClear();
        await expect(
          new CommandRunner().run(await prepare(), { desktopControlWorkspaceRoots: [root] }),
        ).rejects.toMatchObject({
          code: 'EXECUTION_IDENTITY_CHANGED',
          message: expect.stringMatching(/cannot safely launch/i),
        });
        expect(judge).not.toHaveBeenCalled();

        // Without the private state folder, nothing starts.
        desktopControlModule.configureDesktopControlStateRoot(null);
        const beforeSpawn = vi.fn();
        await expect(
          new CommandRunner({ sandboxed: true }).run(await prepare(), {
            desktopControlWorkspaceRoots: [root],
            beforeSpawn,
          }),
        ).rejects.toThrow('操作の記録を置く Sprint Coder のフォルダーを用意できなかった');
        expect(beforeSpawn).not.toHaveBeenCalled();
      } finally {
        judge.mockRestore();
        runnerPath.mockRestore();
      }
    },
    20_000,
  );

  it('refuses a launch into a Worker’s worktree through a link before it starts, with the roots it is given', async () => {
    const root = await workspace();
    // A Worker's worktree, a root given through a link to it (a junction on Windows, a symlink
    // elsewhere), a link from outside every root into it, and a link inside it to a folder outside.
    const base = await workspace();
    const realWorktree = join(base, 'real-worktree');
    const elsewhere = join(base, 'elsewhere');
    await mkdir(realWorktree);
    await mkdir(elsewhere);
    await writeFile(join(realWorktree, 'tool.exe'), '');
    await writeFile(join(elsewhere, 'outside.exe'), '');
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    const linkedRoot = join(base, 'linked-worktree');
    const outsideLink = join(base, 'outside-link');
    symlinkSync(realWorktree, linkedRoot, kind);
    symlinkSync(realWorktree, outsideLink, kind);
    symlinkSync(elsewhere, join(realWorktree, 'to-elsewhere'), kind);
    // Judged on the sealed argv alone: the run never starts, so any executable that seals will do.
    const executable = process.platform === 'darwin' ? '/bin/sh' : process.execPath;
    const judge = vi.spyOn(desktopControlModule, 'runsOutsideCommandSandbox').mockReturnValue(true);
    const runnerPath = vi.spyOn(sandboxRunnerModule, 'sandboxRunnerPath');
    try {
      const runner = new CommandRunner({ sandboxed: true });
      for (const [worktree, inside] of [
        [linkedRoot, join(linkedRoot, 'app.exe')],
        [linkedRoot, join(realWorktree, 'app.exe')],
        [linkedRoot, join(linkedRoot, 'tool.exe')],
        [linkedRoot, join(realWorktree, 'tool.exe')],
        [linkedRoot, join(linkedRoot, 'to-elsewhere', 'outside.exe')],
        [realWorktree, join(outsideLink, 'app.exe')],
        [realWorktree, join(outsideLink, 'tool.exe')],
        [realWorktree, join(realWorktree, 'to-elsewhere', 'outside.exe')],
      ] as const)
        for (const argv of [
          ['launch', inside],
          ['batch', JSON.stringify([{ command: 'launch', args: { app: inside } }])],
        ]) {
          const beforeSpawn = vi.fn();
          await expect(
            runner.run(await prepareExecutionSpec({ workspacePath: root, executable, argv }), {
              desktopControlWorkspaceRoots: [root, worktree],
              beforeSpawn,
            }),
          ).rejects.toThrow(
            // macOS takes no path at all.
            process.platform === 'darwin'
              ? 'パスは渡せない'
              : 'Workspace の中の実行ファイルは起動できない',
          );
          expect(beforeSpawn).not.toHaveBeenCalled();
        }
      expect(judge).toHaveBeenCalled();
      expect(runnerPath).not.toHaveBeenCalled();
    } finally {
      judge.mockRestore();
      runnerPath.mockRestore();
    }
  }, 30_000);

  it.skipIf(process.platform !== 'win32')(
    'lets only a desktop-control run leave the apps it started running, with a PATH outside the Workspace',
    async () => {
      const root = await workspace();
      const insideFolder = join(root, 'bin');
      await mkdir(insideFolder);
      vi.stubEnv('PATH', `${insideFolder};${process.env['PATH'] ?? ''}`);
      // The command starts a long-lived process of another image, reports it and its PATH, and ends.
      const script = [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.argv[1], ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });",
        'child.unref();',
        'const { PATH: path, SPRINT_CODER_DESKTOP_CONTROL_IMAGE: image, SPRINT_CODER_DESKTOP_HOST_PID: host, SPRINT_CODER_DESKTOP_REFUSED_WINDOW_OWNER: refused } = process.env;',
        'process.stdout.write(JSON.stringify({ pid: child.pid, path, image, host, refused }));',
      ].join('\n');
      const prepare = () =>
        prepareTestExecutionSpec({
          workspacePath: root,
          executable: process.execPath,
          argv: ['-e', script, process.execPath],
        });
      const report = (chunks: readonly CommandOutputChunk[]) =>
        JSON.parse(chunks.map(({ text }) => text).join('')) as {
          pid: number;
          path: string;
          image?: string;
          host?: string;
          refused?: string;
        };
      const judge = vi
        .spyOn(desktopControlModule, 'runsOutsideCommandSandbox')
        .mockReturnValue(true);
      const argvCheck = vi
        .spyOn(desktopControlModule, 'desktopControlArgvRefusal')
        .mockReturnValue(null);
      const started: number[] = [];
      try {
        const desktopChunks: CommandOutputChunk[] = [];
        const desktopSpec = await prepare();
        expect(desktopSpec.envDelta['PATH']?.toLowerCase()).not.toContain(
          insideFolder.toLowerCase(),
        );
        await expect(
          new CommandRunner({ sandboxed: true }).run(desktopSpec, {
            desktopControlWorkspaceRoots: [root],
            onChunk: (chunk) => {
              desktopChunks.push(chunk);
            },
          }),
        ).resolves.toMatchObject({ exitCode: 0 });
        const desktop = report(desktopChunks);
        started.push(desktop.pid);
        // The approved spec already leaves out the Workspace folder, and so does the launch.
        expect(desktopSpec.envDelta['PATH']?.toLowerCase()).not.toContain(
          insideFolder.toLowerCase(),
        );
        expect(desktop.path.toLowerCase()).not.toContain(insideFolder.toLowerCase());
        expect(desktop.path.toLowerCase()).toContain('system32');
        // The cursor renderer starts from the approved executable, not the private copy the run
        // starts from, and ends with this process.
        expect(desktop.image).toBe(desktopSpec.absoluteExecutable);
        expect(desktop.host).toBe(String(process.pid));
        // Sprint Coder's own Main, whose windows no operation may act on, in every run.
        expect(desktop.refused).toBe(desktopControlModule.desktopControlOwnWindowOwner());
        expect(desktop.refused?.split(':')[0]).toBe(String(process.pid));
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect(() => process.kill(desktop.pid, 0)).not.toThrow();

        // Any other command still ends with everything it started. Its PATH has no Workspace folder
        // either, so a namesake built there is never picked up.
        const plainChunks: CommandOutputChunk[] = [];
        await expect(
          new CommandRunner().run(await prepare(), {
            desktopControlWorkspaceRoots: [root],
            onChunk: (chunk) => {
              plainChunks.push(chunk);
            },
          }),
        ).resolves.toMatchObject({ exitCode: 0 });
        const plain = report(plainChunks);
        started.push(plain.pid);
        expect(plain.path.toLowerCase()).not.toContain(insideFolder.toLowerCase());
        expect(plain.path.toLowerCase()).toContain('system32');
        expect(plain.image).toBeUndefined();
        expect(plain.host).toBeUndefined();
        expect(plain.refused).toBeUndefined();
        await expectProcessDead(plain.pid);
      } finally {
        for (const pid of started) {
          try {
            process.kill(pid);
          } catch {
            // Already ended.
          }
        }
        judge.mockRestore();
        argvCheck.mockRestore();
        vi.unstubAllEnvs();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'gives a desktop-control run the state folder its approval card reads, and only that one',
    async () => {
      const root = await workspace();
      // The command reports every variable named like the state folder's, in any letter case.
      const script = [
        'const found = Object.entries(process.env).filter(([key]) => /^agent_desktop_home$/iu.test(key));',
        'process.stdout.write(JSON.stringify(found));',
      ].join('\n');
      const judge = vi
        .spyOn(desktopControlModule, 'runsOutsideCommandSandbox')
        .mockReturnValue(true);
      const argvCheck = vi
        .spyOn(desktopControlModule, 'desktopControlArgvRefusal')
        .mockReturnValue(null);
      const run = async () => {
        const chunks: CommandOutputChunk[] = [];
        await expect(
          new CommandRunner({ sandboxed: true }).run(
            await prepareTestExecutionSpec({
              workspacePath: root,
              executable: process.execPath,
              argv: ['-e', script],
            }),
            { desktopControlWorkspaceRoots: [root], onChunk: (chunk) => void chunks.push(chunk) },
          ),
        ).resolves.toMatchObject({ exitCode: 0 });
        return JSON.parse(chunks.map(({ text }) => text).join('')) as [string, string][];
      };
      try {
        // The folder could not be made private, so runs and the card fall back to the default.
        desktopControlModule.configureDesktopControlStateRoot(join(root, 'state'), () => {
          throw new Error('ACL refused');
        });
        expect(await run()).toEqual([
          ['AGENT_DESKTOP_HOME', desktopControlModule.desktopControlStateFolder()],
        ]);
        // Sprint Coder's own folder, once it can be used.
        const own = join(root, 'own-state');
        desktopControlModule.configureDesktopControlStateRoot(own, () => {});
        expect(await run()).toEqual([['AGENT_DESKTOP_HOME', own]]);
      } finally {
        desktopControlModule.configureDesktopControlStateRoot(null);
        judge.mockRestore();
        argvCheck.mockRestore();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'places a desktop-control run in Main’s session only when Main gives one, and judges its options again',
    async () => {
      const root = await workspace();
      const script = [
        'const found = Object.entries(process.env).filter(([key]) => /^agent_desktop_(session|agent_id)$/iu.test(key));',
        'process.stdout.write(JSON.stringify(found));',
      ].join('\n');
      const judge = vi
        .spyOn(desktopControlModule, 'runsOutsideCommandSandbox')
        .mockReturnValue(true);
      const argvCheck = vi
        .spyOn(desktopControlModule, 'desktopControlArgvRefusal')
        .mockReturnValue(null);
      const scopeCheck = vi.spyOn(desktopControlModule, 'desktopControlScopeOptionRefusal');
      const run = async (session?: { id: string; agentId: string }) => {
        const chunks: CommandOutputChunk[] = [];
        await expect(
          new CommandRunner({ sandboxed: true }).run(
            await prepareTestExecutionSpec({
              workspacePath: root,
              executable: process.execPath,
              argv: ['-e', script],
            }),
            {
              desktopControlWorkspaceRoots: [root],
              ...(session === undefined ? {} : { desktopControlSession: session }),
              onChunk: (chunk) => void chunks.push(chunk),
            },
          ),
        ).resolves.toMatchObject({ exitCode: 0 });
        return JSON.parse(chunks.map(({ text }) => text).join('')) as [string, string][];
      };
      try {
        expect(await run()).toEqual([]);
        expect(scopeCheck).not.toHaveBeenCalled();
        expect(Object.fromEntries(await run({ id: 'run-1', agentId: 'leader' }))).toEqual({
          AGENT_DESKTOP_SESSION: 'run-1',
          AGENT_DESKTOP_AGENT_ID: 'leader',
        });
        expect(scopeCheck).toHaveBeenCalledOnce();
        // Options that would leave the session never start.
        scopeCheck.mockReturnValueOnce('refused for the test');
        const beforeSpawn = vi.fn();
        await expect(
          new CommandRunner({ sandboxed: true }).run(
            await prepareTestExecutionSpec({
              workspacePath: root,
              executable: process.execPath,
              argv: ['-e', script],
            }),
            {
              desktopControlWorkspaceRoots: [root],
              desktopControlSession: { id: 'run-1', agentId: 'leader' },
              beforeSpawn,
            },
          ),
        ).rejects.toThrow('refused for the test');
        expect(beforeSpawn).not.toHaveBeenCalled();
      } finally {
        judge.mockRestore();
        argvCheck.mockRestore();
        scopeCheck.mockRestore();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'Stop still ends a running desktop-control command and everything it started',
    async () => {
      const root = await workspace();
      // Output can reach the sink only as the command closes, so the started process is reported
      // through a file.
      const report = join(root, 'started.txt');
      const script = [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.argv[1], ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });",
        'child.unref();',
        "require('node:fs').writeFileSync(process.argv[2], String(child.pid));",
        'setTimeout(() => {}, 60000);',
      ].join('\n');
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', script, process.execPath, report],
      });
      const judge = vi
        .spyOn(desktopControlModule, 'runsOutsideCommandSandbox')
        .mockReturnValue(true);
      const argvCheck = vi
        .spyOn(desktopControlModule, 'desktopControlArgvRefusal')
        .mockReturnValue(null);
      const controller = new AbortController();
      let wrapper = 0;
      let started = 0;
      try {
        const running = new CommandRunner({ sandboxed: true, cancelGraceMs: 100 }).run(spec, {
          desktopControlWorkspaceRoots: [root],
          signal: controller.signal,
          onStarted: ({ pid }) => {
            wrapper = pid;
          },
        });
        const deadline = Date.now() + 10_000;
        while (started === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          started = Number(await readFile(report, 'utf8').catch(() => '0'));
        }
        controller.abort();
        const result = await running;
        expect(result).toMatchObject({ canceled: true, termination: 'forced' });
        expect(started).toBeGreaterThan(0);
        await expectProcessDead(wrapper);
        await expectProcessDead(started);
      } finally {
        if (started > 0)
          try {
            process.kill(started);
          } catch {
            // Already ended.
          }
        judge.mockRestore();
        argvCheck.mockRestore();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== 'win32')(
    'Stop while the final output is saved still ends everything a desktop-control command started',
    async () => {
      const root = await workspace();
      // The command starts a long-lived process of another image, reports it and ends at once.
      const script = [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.argv[1], ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });",
        'child.unref();',
        'process.stdout.write(String(child.pid));',
      ].join('\n');
      const spec = await prepareTestExecutionSpec({
        workspacePath: root,
        executable: process.execPath,
        argv: ['-e', script, process.execPath],
      });
      const judge = vi
        .spyOn(desktopControlModule, 'runsOutsideCommandSandbox')
        .mockReturnValue(true);
      const argvCheck = vi
        .spyOn(desktopControlModule, 'desktopControlArgvRefusal')
        .mockReturnValue(null);
      const release = vi.spyOn(windowsProcessJobModule, 'releaseOwnedJob');
      const controller = new AbortController();
      let started = 0;
      try {
        // The output is held until the command has ended, so the one batch is the final save; the
        // Stop lands during it and the save ends long before the forced termination would.
        const result = await new CommandRunner({
          sandboxed: true,
          cancelGraceMs: 10_000,
          batchIntervalMs: 60_000,
        }).run(spec, {
          desktopControlWorkspaceRoots: [root],
          signal: controller.signal,
          onBatch: async (chunks) => {
            started = Number(chunks.map(({ text }) => text).join(''));
            controller.abort();
            await new Promise((resolve) => setTimeout(resolve, 200));
          },
        });
        expect(result).toMatchObject({ canceled: true, termination: 'cooperative' });
        expect(started).toBeGreaterThan(0);
        expect(release).not.toHaveBeenCalled();
        await expectProcessDead(started);
      } finally {
        if (started > 0)
          try {
            process.kill(started);
          } catch {
            // Already ended.
          }
        judge.mockRestore();
        argvCheck.mockRestore();
        release.mockRestore();
      }
    },
    20_000,
  );
});

// The real shipped executable (the build output in a development checkout); Windows x64 only.
const shippedDesktopControl = process.platform === 'win32' ? resolveDesktopControlCommand() : null;

describe.skipIf(shippedDesktopControl === null)('desktop control bound to the sealed bytes', () => {
  beforeEach(async () => {
    desktopControlModule.configureDesktopControlStateRoot(join(await workspace(), 'state'));
  });
  afterEach(() => desktopControlModule.configureDesktopControlStateRoot(null));

  const stdout = (chunks: readonly CommandOutputChunk[]) =>
    chunks
      .filter(({ stream }) => stream === 'stdout')
      .map(({ text }) => text)
      .join('');
  const refuseSandboxRunner = () =>
    vi.spyOn(sandboxRunnerModule, 'sandboxRunnerPath').mockImplementation(() => {
      throw new Error('sandbox runner requested');
    });

  it('runs the shipped desktop-control binary outside the sandbox when its sealed bytes are its seal', async () => {
    const root = await workspace();
    const spec = await prepareExecutionSpec({
      workspacePath: root,
      executable: shippedDesktopControl!,
      argv: ['status'],
      allowOutboundNetwork: true,
    });
    expect(executionSpecContentDigest(spec)).toBe(
      readFileSync(`${shippedDesktopControl!}.sha256`, 'utf8').trim(),
    );
    const runnerPath = refuseSandboxRunner();
    try {
      const chunks: CommandOutputChunk[] = [];
      const result = await new CommandRunner({ sandboxed: true }).run(spec, {
        desktopControlWorkspaceRoots: [root],
        onChunk: (chunk) => {
          chunks.push(chunk);
        },
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(stdout(chunks))).toMatchObject({ ok: true });
      expect(runnerPath).not.toHaveBeenCalled();
    } finally {
      runnerPath.mockRestore();
    }
  }, 30_000);

  it('keeps the sandbox when the image about to start is not the sealed bytes, though the path is', async () => {
    // The Critical: the path still names the shipped desktop-control binary, but the image sealed
    // for the launch holds other bytes (on Linux, a memfd fixed before the path was swapped).
    const root = await workspace();
    const spec = await prepareExecutionSpec({
      workspacePath: root,
      executable: shippedDesktopControl!,
      argv: ['status'],
    });
    const original = preparedExecutionImageModule.prepareExecutionImage;
    const prepare = vi
      .spyOn(preparedExecutionImageModule, 'prepareExecutionImage')
      .mockImplementation(async (...args) => {
        const image = await original(...args);
        return { ...image, digest: 'f'.repeat(64), close: () => image.close() };
      });
    const runnerPath = refuseSandboxRunner();
    try {
      await expect(
        new CommandRunner({ sandboxed: true }).run(spec, { desktopControlWorkspaceRoots: [root] }),
      ).rejects.toThrow('sandbox runner requested');
      expect(prepare).toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
      runnerPath.mockRestore();
    }
  }, 30_000);

  it('keeps any other binary inside, whatever it is named and wherever it lives', async () => {
    const root = await workspace();
    const elsewhere = await workspace();
    // Other bytes under the shipped name outside the Workspace, and the sealed bytes copied into
    // the Workspace: neither is the shipped desktop-control binary.
    const renamed = join(elsewhere, 'sprint-coder-desktop-control.exe');
    await copyFile(process.execPath, renamed);
    const copied = join(root, 'sprint-coder-desktop-control.exe');
    await copyFile(shippedDesktopControl!, copied);
    const runnerPath = refuseSandboxRunner();
    try {
      for (const executable of [renamed, copied]) {
        const spec = await prepareExecutionSpec({
          workspacePath: root,
          executable,
          argv: ['status'],
        });
        expect(
          desktopControlModule.isDesktopControlExecutable(
            spec.absoluteExecutable,
            executionSpecContentDigest(spec),
          ),
        ).toBe(false);
        await expect(
          new CommandRunner({ sandboxed: true }).run(spec, {
            desktopControlWorkspaceRoots: [root],
          }),
        ).rejects.toThrow('sandbox runner requested');
      }
    } finally {
      runnerPath.mockRestore();
    }
  }, 30_000);
});

async function expectProcessDead(pid: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } catch {
      return;
    }
  }
  throw new Error(`Process ${pid} survived CommandRunner cancellation`);
}

async function expectProcessGroupDead(processGroupId: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(-processGroupId, 0);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } catch {
      return;
    }
  }
  throw new Error(`Process group ${processGroupId} survived CommandRunner completion`);
}

function killProcessIfAlive(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

function killProcessGroupIfAlive(processGroupId: number): void {
  try {
    process.kill(-processGroupId, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

async function readPidWhenReady(path: string): Promise<number> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      const pid = Number.parseInt(await readFile(path, 'utf8'), 10);
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch {
      // The background process has not published its PID yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Background process did not publish its PID');
}

describe('managed command identity and PATH', () => {
  it('binds network and execution mode and refuses a copied identity', async () => {
    const workspacePath = await workspace();
    const input = { workspacePath, executable: process.execPath, argv: ['--version'] };
    const inside = await prepareExecutionSpec({ ...input, mode: 'sandboxed' });
    const network = await prepareExecutionSpec({
      ...input,
      mode: 'sandboxed',
      allowOutboundNetwork: true,
    });
    const outside = await prepareExecutionSpec({ ...input, mode: 'escalated' });
    const full = await prepareExecutionSpec({ ...input, mode: 'full' });
    expect(
      new Set([inside, network, outside, full].map((s) => s.executionIdentityDigest)).size,
    ).toBe(4);
    expect(executionSpecSandboxMode({ ...inside })).toBeUndefined();
    expect(executionSpecSandboxMode(inside)).toBe('sandboxed');
    await expect(new CommandRunner().run(inside)).rejects.toThrow('requires the OS sandbox');
  });

  it.runIf(process.platform === 'darwin')(
    'starts only a system shell and the bundled Node directly, whatever the person installed',
    async () => {
      const root = await workspace();
      const tools = await realpath(await workspace());
      for (const name of ['bash', 'node'])
        await writeFile(join(tools, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const bundled = join(await realpath(await workspace()), 'node');
      await writeFile(bundled, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const lookup = vi.spyOn(bundledNodeModule, 'bundledMacNodePath').mockResolvedValue(bundled);
      vi.stubEnv('SHELL', join(tools, 'bash'));
      try {
        expect(await commandShell()).toBe('/bin/zsh');
        for (const mode of ['sandboxed', 'full'] as const) {
          const spec = await prepareExecutionSpec({
            workspacePath: root,
            executable: 'node',
            argv: ['--version'],
            mode,
            resolveEnvironment: async () => ({ PATH: `${tools}:/bin` }),
          });
          expect(spec.absoluteExecutable).toBe(bundled);
          // A shell line still finds the person's own Node.
          expect(spec.envDelta['PATH']!.split(':')[0]).toBe(tools);
        }
        vi.stubEnv('SHELL', '/bin/bash');
        expect(await commandShell()).toBe('/bin/bash');
      } finally {
        lookup.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'prefers terminal Node, filters workspace aliases and passes only approved development variables',
    async () => {
      const root = await workspace();
      const tools = await workspace();
      const alias = join(tools, 'workspace');
      symlinkSync(root, alias);
      const local = join(root, 'localtool');
      await writeFile(local, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      symlinkSync(local, join(tools, 'localtool'));
      const node = join(tools, 'node');
      await writeFile(node, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const resolveEnvironment = vi.fn(async () => ({
        PATH: [root, tools, alias, tools, 'relative', '/bin'].join(':'),
        NVM_DIR: tools,
        SSH_AUTH_SOCK: '/fixture/socket',
        SECRET_TOKEN: 'private',
        NODE_OPTIONS: '--no-warnings',
      }));
      const input = { workspacePath: root, executable: 'node', argv: [], resolveEnvironment };
      const spec = await prepareExecutionSpec({ ...input, mode: 'sandboxed' });
      expect(spec.absoluteExecutable).toBe(await realpath(node));
      const path = spec.envDelta['PATH']!.split(':');
      expect(path.slice(0, 2)).toEqual([tools, '/bin']);
      expect(path).not.toContain(root);
      expect(path).not.toContain(alias);
      expect(path).not.toContain('relative');
      expect(path.length).toBe(new Set(path).size);
      expect(spec.envDelta['NVM_DIR']).toBe(tools);
      for (const key of ['SECRET_TOKEN', 'NODE_OPTIONS', 'SSH_AUTH_SOCK'])
        expect(spec.envDelta).not.toHaveProperty(key);
      for (const mode of ['full', 'escalated'] as const)
        expect((await prepareExecutionSpec({ ...input, mode })).envDelta['SSH_AUTH_SOCK']).toBe(
          '/fixture/socket',
        );
      const namesake = await prepareExecutionSpec({ ...input, executable: 'localtool' });
      expect(projectCommandFacts(namesake)?.target.trustedExecutableName).toBeUndefined();
      expect(resolveEnvironment).toHaveBeenCalledOnce();
      const fallback = await prepareExecutionSpec({
        ...input,
        executable: '/bin/sh',
        resolveEnvironment: async () => {
          throw new Error('offline');
        },
      });
      expect(fallback.envDelta['PATH']).toContain('/usr/bin');
    },
  );

  it.runIf(process.platform === 'darwin')(
    'allows loopback servers, mktemp and secondary roots while denying home writes and SSH reads',
    async () => {
      const primary = await workspace();
      const secondary = await workspace();
      await mkdir(join(primary, '.ssh'));
      await writeFile(join(primary, '.ssh', 'fixture'), 'fixture');
      const script = `
      const fs = require('node:fs'), net = require('node:net');
      const homeFile = require('node:path').join(require('node:os').homedir(),'.sc-test-'+process.pid);
      try { fs.writeFileSync(homeFile,'',{flag:'wx'}); fs.unlinkSync(homeFile); process.exit(2); }
      catch(e) { if(!['EPERM','EACCES'].includes(e.code)) throw e; }
      try { fs.readFileSync('.ssh/fixture'); process.exit(3); }
      catch(e) { if(!['EPERM','EACCES'].includes(e.code)) throw e; }
      fs.writeFileSync(process.argv[1],'yes');
      const server=net.createServer(s=>s.end('ok'));
      server.listen(0,'127.0.0.1',()=>net.connect(server.address().port,'127.0.0.1').on('data',()=>server.close()));
      setTimeout(()=>process.exit(4),3000).unref();
    `;
      const spec = await prepareExecutionSpec({
        workspacePath: primary,
        workspaceRoots: [primary, secondary],
        mode: 'sandboxed',
        executable: '/bin/sh',
        argv: [
          '-c',
          'f=$(/usr/bin/mktemp) && /bin/rm "$f" && exec "$@"',
          'test',
          process.execPath,
          '-e',
          script,
          join(secondary, 'written'),
        ],
        allowOutboundNetwork: true,
      });
      expect(await new CommandRunner({ sandboxed: true }).run(spec)).toMatchObject({ exitCode: 0 });
      expect(await readFile(join(secondary, 'written'), 'utf8')).toBe('yes');
    },
    15000,
  );
});

it('keeps the actual final error for the model beyond the durable output limit', async () => {
  const root = await workspace();
  const spec = await prepareTestExecutionSpec({
    workspacePath: root,
    executable: process.execPath,
    argv: ['-e', "process.stdout.write('first'+'界'.repeat(50000)+'final')"],
    mode: 'full',
  });
  const output = new CommandToolOutput();
  const result = await new CommandRunner({
    sandboxed: true,
    maxOutputBytes: 1024,
    maxBatchBytes: 256,
  }).run(spec, {
    onChunk: (chunk) => output.append(chunk),
    onOverflow: (chunk) => output.append(chunk),
  });
  expect(result.truncated).toBe(true);
  expect(result.outputBytes).toBeLessThanOrEqual(1024);
  const { stdout } = output.text();
  expect(stdout).toMatch(/^first.*bytes omitted.*final$/su);
  expect(stdout).not.toContain('�');
  expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(65536);
});

it.skipIf(process.platform === 'win32')(
  'reads an exported PATH from a login shell whose own "$PATH" is a list',
  async () => {
    const root = await workspace();
    const shell = join(root, 'fish');
    // Stands in for fish: it exports PATH with colons but expands "$PATH" with spaces.
    await writeFile(
      shell,
      `#!/bin/sh
export PATH=/fixture/one:/fixture/two CARGO_HOME=/fixture/cargo
script=$(printf %s "$2" | /usr/bin/sed 's|"$PATH"|"/fixture/one /fixture/two"|g')
echo banner
eval "$script"
`,
    );
    await chmod(shell, 0o755);
    expect(await probeLoginEnvironment(shell)).toMatchObject({
      PATH: '/fixture/one:/fixture/two',
      CARGO_HOME: '/fixture/cargo',
    });
  },
);
