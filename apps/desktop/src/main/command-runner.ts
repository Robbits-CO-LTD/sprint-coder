import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  delimiter,
  extname,
  isAbsolute,
  join,
  posix as posixPath,
  relative,
  win32 as windowsPath,
} from 'node:path';
import { promisify } from 'node:util';
import {
  createExecutionSpec,
  validateExecutionSpec,
  type ExecutionSpec,
} from '@sprint-coder/domain';
import {
  createPathGuard,
  currentWorkspaceRootIdentityDigest,
  pathGuardIdentityDigest,
  revalidatePathGuard,
  type PathGuard,
} from './path-guard';
import {
  desktopControlArgvIsInert,
  desktopControlArgvMode,
  isDesktopControlScreenshot,
  isDesktopControlExecutable,
  desktopControlArgvRefusal,
  desktopControlEnvironment,
  desktopControlOwnWindowOwner,
  desktopControlScopeOptionRefusal,
  desktopControlStateRoot,
  outsideWorkspaceRoots,
  runsOutsideCommandSandbox,
  type DesktopControlSessionVariables,
} from './desktop-control';
import { desktopControlActivity, type DesktopControlActivity } from './desktop-control-activity';
import { sanitizeTerminalOutput, type TerminalOutputSanitizer } from './ansi-sanitizer';
import { nativeSafeFsAddonPath } from './native-safe-fs';
import { queryNativeProcessIdentity } from './native-process-identity';
import {
  getTrustedWindowsSystemDirectory,
  isRootOwnedSystemExecutable,
  linuxSandboxExecutionImage,
  prepareExecutionImage,
  sealExecutablePath,
  sealProtectedWindowsInstallationImage,
  sealedExecutableIdentityDigest,
  type PreparedExecutionImage,
  type SealedExecutableIdentity,
} from './prepared-execution-image';
import { createStreamingSecretRedactor } from './secret-redactor';
import { secureLogger } from './secure-logger';
import {
  assignProcessToOwnedJob,
  closeOwnedJob,
  releaseOwnedJob,
  terminateOwnedJob,
  WINDOWS_JOB_WRAPPER,
  windowsJobWrapperCommand,
  windowsJobWrapperDetached,
} from './windows-process-job';
import { sandboxRunnerPath, verifySandboxRunnerDigest } from './sandbox-runner';
import { sandboxNodeOptions } from './sandbox-node-pipe-guard';
import { bundledMacNodePath } from './macos-bundled-node';
import { createCommandOutputDecoder, windowsConsoleEncoding } from './command-output-decoder';
import {
  sandboxedProgramNotice,
  unknownCommandNames,
  windowsSandboxShellLine,
} from './windows-sandbox-shell';
import { windowsSandboxToolsDirectory } from './windows-sandbox-tools';
import { GIT_INSTALL_GUIDANCE, GITHUB_CLI_INSTALL_GUIDANCE } from './git-install-guidance';
import type { WindowsExecutableFileVersion } from './windows-pe-version';

export type CommandOutputChunk = Readonly<{
  seq: number;
  stream: 'stdout' | 'stderr';
  text: string;
  byteLength: number;
}>;

const outputLimit = 64 * 1024;

function utf8Prefix(data: Buffer, size: number) {
  let end = Math.min(data.length, size);
  while (end > 0 && end < data.length && (data[end]! & 0xc0) === 0x80) end--;
  return data.subarray(0, end);
}
function utf8Suffix(data: Buffer, size: number) {
  let start = Math.max(0, data.length - size);
  while (start < data.length && (data[start]! & 0xc0) === 0x80) start++;
  return data.subarray(start);
}

class OutputStream {
  bytes = 0;
  seq = 0;
  private data = Buffer.alloc(0);
  private recent = '';
  denied = false;

  append(chunk: CommandOutputChunk) {
    this.seq = chunk.seq;
    this.bytes += chunk.byteLength;
    const scan = this.recent + chunk.text;
    this.denied ||= /not permitted|EPERM|sandbox|Permission denied/iu.test(scan);
    this.recent = scan.slice(-32);
    const data = Buffer.concat([this.data, Buffer.from(chunk.text)]);
    this.data =
      data.length <= outputLimit
        ? data
        : Buffer.concat([
            utf8Prefix(data, outputLimit / 4),
            utf8Suffix(data, (3 * outputLimit) / 4),
          ]);
  }

  text(limit: number) {
    if (this.bytes <= limit) return this.data.toString();
    const head = utf8Prefix(this.data, Math.floor(limit / 4));
    const tail = utf8Suffix(this.data, limit - head.length - 64);
    return (
      head.toString() +
      '\n[… ' +
      (this.bytes - head.length - tail.length) +
      ' bytes omitted …]\n' +
      tail.toString()
    );
  }
}

/** Bound memory independently of the durable stream. A quiet stream lends its unused space. */
export class CommandToolOutput {
  private readonly stdout = new OutputStream();
  private readonly stderr = new OutputStream();
  append(chunk: CommandOutputChunk) {
    this[chunk.stream].append(chunk);
  }
  get truncated() {
    return this.stdout.bytes + this.stderr.bytes > outputLimit;
  }
  hint(spec: ExecutionSpec, result: CommandResult | null) {
    return executionSpecSandboxMode(spec) === 'sandboxed' &&
      result?.exitCode != null &&
      result.exitCode !== 0 &&
      !result.canceled &&
      (this.stdout.denied || this.stderr.denied)
      ? {
          hint: 'The sandbox may have denied this operation. If needed, retry exec_command with escalate:true to request permission outside the sandbox.',
        }
      : {};
  }
  text() {
    const share = (other: OutputStream) => outputLimit - Math.min(outputLimit / 2, other.bytes);
    return {
      stdout: this.stdout.text(share(this.stderr)),
      stderr: this.stderr.text(share(this.stdout)),
    };
  }
  chunks() {
    const output = this.text();
    return (['stdout', 'stderr'] as const)
      .filter((stream) => this[stream].bytes > 0)
      .map((stream) => ({
        seq: this[stream].seq,
        stream,
        text: output[stream],
        byteLength: Buffer.byteLength(output[stream]),
      }))
      .sort((a, b) => a.seq - b.seq);
  }
}

export type CommandResult = Readonly<{
  executionId: string;
  exitCode: number | null;
  signal: string | null;
  canceled: boolean;
  termination: 'natural' | 'cooperative' | 'forced';
  durationMs: number;
  outputBytes: number;
  truncated: boolean;
}>;

export type PrepareExecutionSpecInput = Readonly<{
  rootId?: string | undefined;
  workspacePath: string;
  workspaceRoots?: readonly string[];
  expectedWorkspaceRoots?: readonly { path: string; digest: string | undefined }[];
  expectedRootIdentityDigest?: string | undefined;
  executable: string;
  argv: readonly string[];
  cwd?: string | undefined;
  allowOutboundNetwork?: boolean;
  mode?: Exclude<CommandSandboxMode, 'desktop'>;
  shellLine?: string;
  resolveEnvironment?: ShellEnvironmentResolver;
  allowProtectedWindowsSingleLinkGitVersionProbe?: boolean;
}>;

type PreparedIdentity = {
  pathGuard: PathGuard;
  executable: SealedExecutableIdentity;
  workspaceRoots: readonly string[];
  rootIdentities: readonly { path: string; digest: string }[];
  trustedExecutableName?: string;
  allowOutboundNetwork: boolean;
  mode: CommandSandboxMode;
  shellLine?: string;
  requireSandboxedSingleLinkGitVersionProbe?: true;
};

const issuedSpecs = new WeakMap<object, PreparedIdentity>();
const execFileAsync = promisify(execFile);

// The platform shell is available in packaged macOS/Linux builds, unlike Electron's fused-off
// RunAsNode mode. It remains the process-group leader, reports the target outcome on fd 3, then
// execs an ignored-TERM sleep in place so its captured PID/start identity stays verifiable.
const POSIX_COMMAND_WRAPPER = String.raw`
IFS= read -r control_nonce <&4 || exit 125
exec 4<&-
trap '' TERM
exec 6<&0
if [ ! -x "$1" ]; then
  printf '{"nonce":"%s","type":"spawnError","status":126}\n' "$control_nonce" >&3
  exec /bin/sleep 2147483647
fi
(
  trap - TERM
  IFS= read -r gate <&5 || exit 125
  exec 5<&-
  exec "$@" 3>&- <&6 6<&-
) &
target_pid=$!
printf '{"nonce":"%s","type":"started","pid":%s}\n' "$control_nonce" "$target_pid" >&3
# Linux shells may diagnose a signal-terminated asynchronous job from wait on the shell's
# stderr. That supervisor-owned diagnostic must not contaminate the requested command's stderr.
wait "$target_pid" 2>/dev/null
status=$?
printf '{"nonce":"%s","type":"outcome","exitCode":%s,"signal":null}\n' "$control_nonce" "$status" >&3
exec /bin/sleep 2147483647
`;

export function posixSupervisorCommand(): string {
  return '/bin/sh';
}

export class CommandRunnerError extends Error {
  constructor(
    readonly code:
      | 'EXECUTION_SPEC_INVALID'
      | 'ARGV_REPEATS_EXECUTABLE'
      | 'NODE_TEST_ISOLATION_REQUIRED'
      | 'EXECUTION_IDENTITY_CHANGED'
      | 'SPAWN_FAILED'
      | 'OUTPUT_OVERFLOW'
      | 'PROCESS_TREE_TERMINATION_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'CommandRunnerError';
  }
}

export class CommandExecutableNotFoundError extends CommandRunnerError {
  constructor(message: string) {
    super('EXECUTION_SPEC_INVALID', message);
  }
}

const developmentVariables = [
  'NVM_DIR',
  'PYENV_ROOT',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOROOT',
  'JAVA_HOME',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'BUN_INSTALL',
  'PNPM_HOME',
  'VOLTA_HOME',
  'HOMEBREW_PREFIX',
  'DEVELOPER_DIR',
  'USER',
  'LOGNAME',
  'SHELL',
  'SSH_AUTH_SOCK',
] as const;

type ShellEnvironmentResolver = () => Promise<Readonly<NodeJS.ProcessEnv>>;
const environments = new WeakMap<ShellEnvironmentResolver, ReturnType<ShellEnvironmentResolver>>();

export async function commandShell(): Promise<string> {
  if (process.platform === 'win32')
    return windowsPath.join(
      getTrustedWindowsSystemDirectory(),
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
  const preferred = process.env['SHELL'];
  // macOS starts only the system's own binaries directly, so a Homebrew shell falls back to
  // /bin/zsh. The login environment still comes from the person's own shell.
  const candidates =
    preferred &&
    isAbsolute(preferred) &&
    ['bash', 'zsh'].includes(basename(preferred)) &&
    (process.platform !== 'darwin' || (await isRootOwnedSystemExecutable(preferred)))
      ? [preferred]
      : [];
  for (const path of [...candidates, '/bin/zsh', '/bin/bash', '/bin/sh'])
    if (
      await stat(path).then(
        (s) => s.isFile(),
        () => false,
      )
    )
      return path;
  throw new CommandRunnerError('EXECUTION_SPEC_INVALID', 'No supported command shell found');
}

async function readLoginEnvironment(): Promise<NodeJS.ProcessEnv> {
  if (process.platform === 'win32' || process.env['VITEST']) return {};
  const preferred = process.env['SHELL'];
  const shell =
    preferred &&
    isAbsolute(preferred) &&
    (await stat(preferred).then(
      (s) => s.isFile(),
      () => false,
    ))
      ? preferred
      : await commandShell();
  return probeLoginEnvironment(shell);
}

export async function probeLoginEnvironment(shell: string): Promise<NodeJS.ProcessEnv> {
  const keys = ['PATH', ...developmentVariables];
  const marker = randomUUID();
  const args = keys.map((key) => '"$' + key + '"').join(' ');
  // Only consume the NUL-delimited record, never startup banners, traces or stderr.
  const script = `printf '%s\\0' '${marker}' ${args} '${marker}'`;
  return new Promise((resolve) => {
    const child = spawn(shell, ['-ilc', 'exec /bin/sh -c "$SPRINT_CODER_ENVIRONMENT_PROBE"'], {
      cwd: homedir(),
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
      env: {
        HOME: homedir(),
        USER: process.env['USER'],
        LOGNAME: process.env['LOGNAME'],
        SHELL: shell,
        // The login shell only exports; sh prints. fish joins its own "$PATH" with spaces.
        SPRINT_CODER_ENVIRONMENT_PROBE: script,
        PATH: buildControlledEnvironment()['PATH'],
        SSH_AUTH_SOCK: process.env['SSH_AUTH_SOCK'],
      },
    });
    const output: Buffer[] = [];
    let size = 0;
    const stop = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* already exited */
        }
      }
      child.stdout.destroy();
      resolve({});
    };
    const timer = setTimeout(stop, 10_000);
    child.stdout.on('data', (data: Buffer) => {
      size += data.length;
      if (size > 256 * 1024) stop();
      else output.push(data);
    });
    child.once('error', () => {
      clearTimeout(timer);
      resolve({});
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const record = Buffer.concat(output)
        .toString()
        .split(marker + '\0');
      if (code !== 0 || record.length !== 3 || Buffer.byteLength(record[1]!) > 64 * 1024)
        return resolve({});
      const values = record[1]!.split('\0');
      if (values.length !== keys.length + 1 || !values[0] || values.at(-1) !== '')
        return resolve({});
      resolve(Object.fromEntries(keys.map((key, i) => [key, values[i]])));
    });
  });
}

export function warmCommandEnvironment(resolver: ShellEnvironmentResolver = readLoginEnvironment) {
  const current = environments.get(resolver);
  if (current) return current;
  const pending: ReturnType<ShellEnvironmentResolver> = Promise.resolve()
    .then(resolver)
    // One slow or failed shell start (common right after login) must not hide the person's tools
    // for the rest of the session.
    .then((env) => (env['PATH'] ? env : resolver()))
    .catch(() => ({}));
  environments.set(resolver, pending);
  return pending;
}

async function commandEnvironmentFor(
  roots: readonly string[],
  resolver?: ShellEnvironmentResolver,
): Promise<Record<string, string>> {
  const base = buildControlledEnvironment();
  const login = await warmCommandEnvironment(resolver);
  const env: Record<string, string> = { ...base };
  for (const key of developmentVariables) {
    const value =
      login[key] ??
      (process.platform === 'win32' || ['USER', 'LOGNAME', 'SHELL', 'SSH_AUTH_SOCK'].includes(key)
        ? process.env[key]
        : undefined);
    if (value && !value.includes('\0') && value.length < 8192) env[key] = value;
  }
  if (process.platform !== 'win32' && !env['HOME']) env['HOME'] = homedir();
  const path = new Set<string>();
  for (const entry of [login['PATH'], base['PATH']].flatMap((p) => p?.split(delimiter) ?? [])) {
    if (!isAbsolute(entry) || entry.includes('\0') || !outsideWorkspaceRoots(entry, roots))
      continue;
    path.add(entry);
  }
  env['PATH'] = [...path].join(delimiter);
  if (
    process.platform === 'darwin' &&
    !(await resolveBareExecutable('node', env).catch(() => null))
  ) {
    const bundled = await bundledMacNodePath();
    if (bundled && outsideWorkspaceRoots(dirname(bundled), roots)) {
      path.add(dirname(bundled));
      env['PATH'] = [...path].join(delimiter);
    }
  }
  return env;
}

export type CommandSandboxMode = 'sandboxed' | 'full' | 'escalated' | 'desktop' | 'runner';

export function executionSpecSandboxMode(input: unknown): CommandSandboxMode | undefined {
  return typeof input === 'object' && input !== null ? issuedSpecs.get(input)?.mode : undefined;
}

export async function prepareExecutionSpec(
  input: PrepareExecutionSpecInput,
): Promise<ExecutionSpec> {
  const roots =
    input.mode === 'full' || input.mode === 'escalated'
      ? (input.workspaceRoots ?? [input.workspacePath])
      : [input.workspacePath, ...(input.workspaceRoots ?? [])];
  const workspaceRoots = [
    ...new Set(
      process.platform === 'darwin' && input.mode !== 'full' && input.mode !== 'escalated'
        ? await Promise.all(roots.map((root) => realpath(root)))
        : roots,
    ),
  ];
  const rootIdentities = (input.expectedWorkspaceRoots ?? []).map(({ path, digest }) => {
    if (
      !digest ||
      !workspaceRoots.includes(path) ||
      currentWorkspaceRootIdentityDigest(path) !== digest
    )
      throw new CommandRunnerError(
        'EXECUTION_IDENTITY_CHANGED',
        '作業フォルダーが変更されたため、コマンドを実行しませんでした。',
      );
    return { path, digest };
  });
  const controlledEnvironment = await commandEnvironmentFor(
    workspaceRoots,
    input.resolveEnvironment,
  );
  // A shell line gets the person's own Node through PATH. Started directly, macOS accepts only the
  // bundled one.
  const resolveDirect = async (name: string): Promise<string> => {
    const bundled =
      process.platform === 'darwin' && name === 'node' ? await bundledMacNodePath() : null;
    return bundled && outsideWorkspaceRoots(dirname(bundled), workspaceRoots)
      ? bundled
      : resolveBareExecutable(name, controlledEnvironment);
  };
  const absolute = isAbsolute(input.executable);
  const executablePath = absolute ? input.executable : await resolveDirect(input.executable);
  const executableCanonicalPath = await realpath(executablePath);
  const lookupName = basename(input.executable);
  // An absolute spelling gains a bare-name rule only when a fresh controlled PATH lookup
  // independently identifies this executable. A same-named file in the workspace never does.
  const namedPath = absolute
    ? await resolveDirect(lookupName)
        .then((path) => realpath(path))
        .catch(() => null)
    : executableCanonicalPath;
  rejectArgvRepeatingExecutable(input.executable, executableCanonicalPath, input.argv);
  const executableStats = await stat(executableCanonicalPath, { bigint: true });
  if (!executableStats.isFile())
    throw new CommandRunnerError('EXECUTION_SPEC_INVALID', 'Executable must be a regular file');
  const trustedWindowsSystemDirectory =
    process.platform === 'win32' ? await realpath(getTrustedWindowsSystemDirectory()) : undefined;
  const allowSourceHardlinks =
    (await isTrustedWindowsMultiLinkExecutable(
      executableCanonicalPath,
      trustedWindowsSystemDirectory,
    )) ||
    (process.platform === 'darwin' &&
      executableStats.nlink > 1n &&
      (await isRootOwnedSystemExecutable(executableCanonicalPath)));
  let protectedWindowsImage =
    process.platform === 'win32' && executableStats.nlink !== 1n && !allowSourceHardlinks
      ? await sealProtectedWindowsInstallationImage(executableCanonicalPath, workspaceRoots)
      : undefined;
  // Git の cmd ラッパーは自分の位置から mingw の実行ファイルを探す。
  if (
    process.platform === 'win32' &&
    input.allowProtectedWindowsSingleLinkGitVersionProbe === true &&
    input.allowOutboundNetwork !== true &&
    workspaceRoots.length === 1 &&
    (input.workspaceRoots?.length ?? 0) <= 1 &&
    executableStats.nlink === 1n &&
    !allowSourceHardlinks &&
    input.argv.length === 1 &&
    input.argv[0] === '--version' &&
    namedPath === executableCanonicalPath &&
    ['git', 'git.exe'].includes(lookupName.toLowerCase()) &&
    windowsPath.normalize(executablePath).toLowerCase() === executableCanonicalPath.toLowerCase() &&
    !executablePath.split(/[\\/]/u).includes('..') &&
    trustedWindowsSystemDirectory !== undefined &&
    isStandardWindowsGitWrapper(executableCanonicalPath, trustedWindowsSystemDirectory)
  ) {
    protectedWindowsImage = await sealProtectedWindowsInstallationImage(
      executableCanonicalPath,
      workspaceRoots,
      { allowMainHardlinks: false, includeGitAuxiliaries: true },
    );
  }
  if (executableStats.nlink !== 1n && !allowSourceHardlinks && protectedWindowsImage === undefined)
    throw new CommandRunnerError('EXECUTION_SPEC_INVALID', 'Executable must have one link');
  const pathGuard = await createPathGuard({
    rootId: input.rootId,
    workspacePath: input.workspacePath,
    expectedRootIdentityDigest: input.expectedRootIdentityDigest,
    targetPath: input.cwd ?? '.',
    operation: 'read',
  });
  if (pathGuard.targetIdentity?.kind !== 'directory')
    throw new CommandRunnerError('EXECUTION_SPEC_INVALID', 'Command cwd must be a directory');
  const executableIdentity =
    protectedWindowsImage ??
    (await sealExecutablePath(executableCanonicalPath, allowSourceHardlinks));
  const mode =
    input.mode &&
    isDesktopControlExecutable(
      executableCanonicalPath,
      executableIdentity.interpreter ? null : executableIdentity.digest,
    )
      ? 'desktop'
      : (input.mode ?? 'runner');
  if (mode !== 'full' && mode !== 'escalated') delete controlledEnvironment['SSH_AUTH_SOCK'];
  const identity: PreparedIdentity = {
    mode,
    ...(input.shellLine === undefined ? {} : { shellLine: input.shellLine }),
    pathGuard,
    executable: executableIdentity,
    workspaceRoots,
    rootIdentities,
    ...(namedPath === executableCanonicalPath &&
    outsideWorkspaceRoots(executableCanonicalPath, workspaceRoots)
      ? { trustedExecutableName: lookupName }
      : {}),
    allowOutboundNetwork:
      (mode === 'sandboxed' || mode === 'runner') && input.allowOutboundNetwork === true,
    ...(protectedWindowsImage?.allowSourceHardlinks === false
      ? { requireSandboxedSingleLinkGitVersionProbe: true as const }
      : {}),
  };
  const spec = createExecutionSpec({
    absoluteExecutable: executableCanonicalPath,
    executionIdentityDigest: commandExecutionIdentityDigest(identity),
    argv: normalizeTrustedWindowsCmdArgv(
      executableCanonicalPath,
      trustedWindowsSystemDirectory,
      input.argv,
    ),
    cwdIdentity: {
      canonicalPath: pathGuard.resolvedPath,
      identityDigest: pathGuardIdentityDigest(pathGuard),
    },
    envDelta: controlledEnvironment,
    // The spawn below keeps stdio[0] as a pipe so an approved `write_stdin` can reach the
    // process. Declaring `closed` here would have been a lie about the approved subject
    // (Issue #473); `approved-writes` says what is true: stdin stays writable, and every write
    // passes through permission evaluation on its own.
    stdinMode: 'approved-writes',
    shell: 'none',
  });
  issuedSpecs.set(spec, identity);
  return spec;
}

function commandExecutionIdentityDigest(identity: PreparedIdentity): string {
  const executableDigest = sealedExecutableIdentityDigest(identity.executable);
  return createHash('sha256')
    .update(
      JSON.stringify([
        identity.mode,
        identity.allowOutboundNetwork,
        identity.shellLine !== undefined,
        identity.workspaceRoots,
        identity.rootIdentities,
        executableDigest,
        identity.requireSandboxedSingleLinkGitVersionProbe === true,
      ]),
    )
    .digest('hex');
}

export async function resolveBareExecutable(
  executable: string,
  environment: Readonly<Record<string, string>>,
): Promise<string> {
  if (
    executable.length < 1 ||
    executable.length > 255 ||
    executable.includes('/') ||
    executable.includes('\\') ||
    !/^[a-zA-Z0-9._+-]+$/u.test(executable)
  )
    throw new CommandRunnerError(
      'EXECUTION_SPEC_INVALID',
      'Executable must be absolute or one sanitized bare name',
    );
  const searchPath = environment['PATH'];
  if (searchPath === undefined)
    throw new CommandRunnerError('EXECUTION_SPEC_INVALID', 'Sanitized executable PATH is empty');
  const names =
    process.platform === 'win32' && extname(executable) === ''
      ? [`${executable}.exe`, `${executable}.com`]
      : [executable];
  let checked = false;
  let uncertain = false;
  for (const directory of searchPath.split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    for (const name of names) {
      checked = true;
      const candidate = join(directory, name);
      try {
        const candidateStats = await stat(candidate);
        if (
          !candidateStats.isFile() ||
          (process.platform !== 'win32' && (candidateStats.mode & 0o111) === 0)
        ) {
          uncertain = true;
          continue;
        }
        return candidate;
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') uncertain = true;
        // Continue through the sealed, fixed PATH. No shell lookup or cwd fallback is allowed.
      }
    }
  }
  let message = 'Executable was not found on the sanitized PATH';
  const name =
    process.platform === 'win32' ? executable.toLowerCase().replace(/\.exe$/, '') : executable;
  if (name === 'git') message = GIT_INSTALL_GUIDANCE;
  if (name === 'gh') message = GITHUB_CLI_INSTALL_GUIDANCE;
  if (checked && !uncertain) throw new CommandExecutableNotFoundError(message);
  throw new CommandRunnerError('EXECUTION_SPEC_INVALID', message);
}

export function isStandardWindowsGitWrapper(path: string, systemDirectory: string): boolean {
  const root = windowsPath.parse(systemDirectory).root.toLowerCase();
  if (!/^[a-z]:\\$/u.test(root) || windowsPath.parse(path).root.toLowerCase() !== root)
    return false;
  const parts = path.slice(root.length).toLowerCase().split('\\');
  return (
    parts.length === 4 &&
    (parts[0] === 'program files' || parts[0] === 'program files (x86)') &&
    parts[1] === 'git' &&
    parts[2] === 'cmd' &&
    parts[3] === 'git.exe'
  );
}

export function isWindowsVersionProbe(
  executable: string,
  launchPath: string,
  trustedName: string | undefined,
  argv: readonly string[],
  roots: readonly string[],
): boolean {
  // The sealed launch copy has a random name. Classify the approved source, matched on the
  // controlled PATH, while Main still has its identity. This selects a narrower workspace ACL.
  const name = windowsPath.basename(executable).toLowerCase();
  return (
    argv.length === 1 &&
    argv[0] === '--version' &&
    ['git.exe', 'gh.exe', 'python.exe'].includes(name) &&
    (trustedName?.toLowerCase() === name || trustedName?.toLowerCase() === name.slice(0, -4)) &&
    outsideWorkspaceRoots(executable, roots) &&
    outsideWorkspaceRoots(launchPath, roots)
  );
}

/**
 * The Windows sandbox runner's argv. A version probe keeps its fixed shape (`--exec-version` takes
 * exactly `--version`). Any other command may name the read-only interpreter runtime folders.
 */
export function windowsSandboxRunnerArguments(
  input: Readonly<{
    versionProbe: boolean;
    network: boolean;
    workspacePath: string;
    protectedHome: string;
    useExistingImageAccess: boolean;
    runtimeReadRoots?: readonly string[] | undefined;
    command: readonly string[];
  }>,
): string[] {
  const runtimeReadRoots = input.versionProbe ? [] : (input.runtimeReadRoots ?? []);
  return [
    input.versionProbe ? '--exec-version' : '--exec',
    input.network ? 'workspace-write-network' : 'workspace-write',
    input.workspacePath,
    '--protected-home',
    input.protectedHome,
    ...(input.useExistingImageAccess ? ['--use-existing-image-access'] : []),
    ...(runtimeReadRoots.length === 0 ? [] : ['--runtime-read', JSON.stringify(runtimeReadRoots)]),
    '--',
    ...input.command,
  ];
}

async function isTrustedWindowsMultiLinkExecutable(
  canonicalPath: string,
  trustedSystemDirectory?: string,
): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  if (canonicalPath.toLowerCase() === (await realpath(process.execPath)).toLowerCase()) return true;
  const systemDirectory =
    trustedSystemDirectory ?? (await realpath(getTrustedWindowsSystemDirectory()));
  const childPath = relative(systemDirectory, canonicalPath);
  return childPath !== '' && !childPath.startsWith('..') && !isAbsolute(childPath);
}

// Providers repeat the executable as argv[0] even though the managed tool contract requires
// arguments only. CommandRunner spawns `[launchPath, ...argvPrefix, ...spec.argv]`, so the repeated
// spelling reaches the process as its first real argument: `/usr/bin/tee` with `["tee", "out"]`
// created a file literally named `tee`, and `/bin/echo` with `["/bin/echo", "x"]` printed the
// executable back.
//
// A repetition cannot be told apart from a first operand that legitimately carries the
// executable's own name — `/usr/bin/find` with `["find", "-delete"]` means the `find` directory,
// and silently dropping it would widen the deletion to the whole cwd — so the call is refused
// rather than rewritten. Nothing is sealed, no approval is raised, and the provider gets an error
// it can correct by resending argv.
//
// Only argv[0] is examined, and only when it spells this executable: a different leading
// executable name (`env`-style wrappers) and a repetition in a later position both stay legal.
export function argvRepeatsExecutable(
  requestedExecutable: string,
  canonicalExecutable: string,
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const first = argv[0];
  if (first === undefined || first.length < 1) return false;
  const paths = platform === 'win32' ? windowsPath : posixPath;
  // Windows spellings differ only by case and separator. Nothing else is folded — `./name` stays
  // distinct from `name` on both platforms, so a first operand can always be spelled unambiguously.
  const fold = (value: string): string =>
    platform === 'win32' ? value.toLowerCase().replaceAll('/', '\\') : value;
  const spellings = new Set<string>();
  for (const executable of [requestedExecutable, canonicalExecutable]) {
    if (executable.length < 1) continue;
    spellings.add(fold(executable));
    const base = paths.basename(executable);
    if (base.length < 1) continue;
    spellings.add(fold(base));
    // A Windows name resolves with `.exe`/`.com` appended, so the provider's extension-less
    // spelling — bare (`node`) or as a full path (`C:\\tools\\runner`) — is the same repetition as
    // the sealed `node.exe` / `runner.exe`. No other suffix is an implicit Windows executable
    // extension here, so `runner.bin` never matches `runner`.
    if (platform === 'win32' && /\.(?:exe|com)$/iu.test(base)) {
      spellings.add(fold(base.slice(0, -4)));
      spellings.add(fold(executable.slice(0, -4)));
    }
  }
  return spellings.has(fold(first));
}

function rejectArgvRepeatingExecutable(
  requestedExecutable: string,
  canonicalExecutable: string,
  argv: readonly string[],
): void {
  if (!argvRepeatsExecutable(requestedExecutable, canonicalExecutable, argv)) return;
  const name = (process.platform === 'win32' ? windowsPath : posixPath).basename(
    requestedExecutable,
  );
  secureLogger.warn(
    'Command argv repeated the executable and was rejected before approval',
    {
      requestedExecutable,
      canonicalExecutable,
      // Only the offending executable spelling and the argv length are recorded; the remaining
      // arguments can carry caller-supplied values and no spec or command row exists to hold them.
      repeatedArgv0: argv[0],
      argvLength: argv.length,
    },
    { event: 'command_argv_executable_rejected' },
  );
  throw new CommandRunnerError(
    'ARGV_REPEATS_EXECUTABLE',
    `argv must contain arguments only; the executable "${name}" was repeated as argv[0] — resend without it. If that first argument is genuinely meant for the program, spell it so it cannot be read as the executable (for example "./${name}").`,
  );
}

// libuv creates child stdio pipes as `\\?\pipe\uv\...`. An AppContainer only allows
// `\\?\pipe\LOCAL\...`, and the access denial is retried forever, so default `node --test`
// (one piped child per file) never finishes. In-process isolation does not open those pipes.
const NODE_INLINE_SCRIPT_OPTIONS: ReadonlySet<string> = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-pe',
]);
const NODE_TEST_ISOLATION_OPTIONS: ReadonlySet<string> = new Set([
  '--experimental-test-isolation',
  '--test-isolation',
]);
const NODE_OPTIONS_WITH_SEPARATE_VALUE: ReadonlySet<string> = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-concurrency',
  '--test-timeout',
  '--test-shard',
  '--test-coverage-include',
  '--test-coverage-exclude',
  '--test-coverage-branches',
  '--test-coverage-functions',
  '--test-coverage-lines',
  '--disable-warning',
  '--watch-path',
  '--env-file',
  '--env-file-if-exists',
  '--conditions',
  '-C',
  '--input-type',
  '--title',
  '--inspect-port',
  '--debug-port',
  '--cpu-prof-dir',
  '--cpu-prof-name',
  '--heap-prof-dir',
  '--heap-prof-name',
  '--diagnostic-dir',
  '--report-dir',
  '--report-directory',
  '--report-filename',
  '--redirect-warnings',
  '--openssl-config',
  '--icu-data-dir',
  '--tls-keylog',
  '--snapshot-blob',
  '--localstorage-file',
  '--experimental-config-file',
  '--experimental-sea-config',
  '--experimental-default-type',
  '--unhandled-rejections',
  '--dns-result-order',
  '--test-global-setup',
  '--allow-fs-read',
  '--allow-fs-write',
]);
// Common flags that never take a separate value, so a bare token after them is a positional.
const NODE_BOOLEAN_OPTIONS: ReadonlySet<string> = new Set([
  '-i',
  '-c',
  '--check',
  '--interactive',
  '--enable-source-maps',
  '--no-warnings',
  '--no-deprecation',
  '--pending-deprecation',
  '--throw-deprecation',
  '--trace-deprecation',
  '--trace-warnings',
  '--trace-uncaught',
  '--trace-exit',
  '--abort-on-uncaught-exception',
  '--expose-gc',
  '--preserve-symlinks',
  '--preserve-symlinks-main',
  '--watch',
  '--watch-preserve-output',
  '--inspect',
  '--inspect-brk',
  '--inspect-wait',
  '--cpu-prof',
  '--heap-prof',
  '--frozen-intrinsics',
  '--no-addons',
  '--no-global-search-paths',
  '--experimental-vm-modules',
  '--experimental-strip-types',
  '--no-experimental-strip-types',
  '--experimental-transform-types',
  '--experimental-detect-module',
  '--experimental-require-module',
  '--no-experimental-require-module',
  '--experimental-test-coverage',
  '--experimental-test-module-mocks',
  '--experimental-test-snapshots',
  '--test-only',
  '--test-force-exit',
  '--test-update-snapshots',
]);
type NodeOptionToken = Readonly<{ name: string; value: string | undefined }>;

// Node accepts `_` in place of `-` in long option names (`--experimental_test_isolation`).
function nodeOptionToken(arg: string): NodeOptionToken {
  if (!arg.startsWith('--')) return { name: arg, value: undefined };
  const equals = arg.indexOf('=');
  return {
    name: (equals < 0 ? arg : arg.slice(0, equals)).replaceAll('_', '-'),
    value: equals < 0 ? undefined : arg.slice(equals + 1),
  };
}

// Pure judgment of whether `argv` would run `canonicalExecutable` as process-isolated `node
// --test` inside the Windows command sandbox. Kept separate from
// `rejectWindowsSandboxedNodeTestIsolation` so a caller can check this first, before doing any
// work (such as reading the executable's file version) that is only worth doing when a rejection
// is actually about to happen (Issue #549).
export function shouldRejectWindowsSandboxedNodeTestIsolation(
  canonicalExecutable: string,
  argv: readonly string[],
  options: { platform?: NodeJS.Platform; sandboxed: boolean },
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' || !options.sandboxed) return false;
  const executableName = windowsPath.basename(canonicalExecutable).toLowerCase();
  if (executableName !== 'node.exe' && executableName !== 'node') return false;

  let testRequested = false;
  let isolationMode: string | undefined;
  // What the previous option does with a following bare token: `value` for a listed option that
  // takes one, `maybe` for an unlisted option given without `=`, `none` otherwise.
  let pending: 'value' | 'maybe' | 'none' = 'none';
  // Set once a bare token after `--test` could have been either an option value or the first test
  // file. From then on Node may already have stopped reading options, so `none` is not trusted.
  let ambiguousAfterTest = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--' || arg === '-') break;
    if (!arg.startsWith('-')) {
      // Node stops reading its own options at the first positional argument (the script, or the
      // first test file with `--test`). Scanning stops only where Node certainly stops, so a
      // `--test` or an isolation override that Node reads is never missed: a bare token after a
      // listed value option is its value, one after an unlisted option may be either and scanning
      // continues, and any other bare token is the first positional.
      const previous = pending;
      pending = 'none';
      if (previous === 'value') continue;
      if (previous === 'maybe') {
        if (testRequested) ambiguousAfterTest = true;
        continue;
      }
      break;
    }
    const option = nodeOptionToken(arg);
    pending = 'none';
    if (NODE_INLINE_SCRIPT_OPTIONS.has(option.name)) break;
    if (option.name === '--test') {
      testRequested = true;
      continue;
    }
    if (NODE_TEST_ISOLATION_OPTIONS.has(option.name)) {
      let mode = option.value;
      if (mode === undefined) {
        mode = argv[index + 1];
        index += 1;
      }
      isolationMode = mode === 'none' && ambiguousAfterTest ? undefined : mode;
      continue;
    }
    if (option.value === undefined)
      pending = NODE_OPTIONS_WITH_SEPARATE_VALUE.has(option.name)
        ? 'value'
        : NODE_BOOLEAN_OPTIONS.has(option.name) || option.name.startsWith('--no-')
          ? 'none'
          : 'maybe';
  }

  return testRequested && isolationMode !== 'none';
}

const NODE_TEST_ISOLATION_REJECTION_PREAMBLE =
  'Inside the Windows command sandbox, node --test with process isolation starts every test ' +
  'file as a child process with piped stdio. The sandbox cannot create those pipes and Node ' +
  'retries forever, so the command would never finish.';

const NODE_TEST_ISOLATION_OWN_SCRIPT_NOTE =
  'If --test is an argument to your own script, the same placement also passes, and Node ' +
  'ignores the flag without --test.';

// The newest release of each line known to bundle libuv older than 1.53 (checked against
// nodejs.org/dist/index.json on 2026-10-06). libuv 1.53.0 fixes the AppContainer pipe name
// (libuv/libuv#5181). A newer release is not rejected here: the in-sandbox pipe guard reads its
// real libuv and still fails fast when the fix is missing, so this table never needs an update
// to stay safe (Issue #734). Lines missing from it are older and all bundle an older libuv,
// except the ones after it, which are left to the guard.
const NODE_LAST_RELEASE_WITH_OLD_LIBUV: ReadonlyMap<number, readonly [number, number]> = new Map([
  [22, [23, 3]],
  [24, [21, 0]],
  [26, [10, 0]],
]);
const NODE_NEWEST_LINE_WITH_OLD_LIBUV = 26;

function mayCarryLibuvPipeFix(version: WindowsExecutableFileVersion): boolean {
  const last = NODE_LAST_RELEASE_WITH_OLD_LIBUV.get(version.major);
  if (last === undefined) return version.major > NODE_NEWEST_LINE_WITH_OLD_LIBUV;
  return compareMajorMinor([version.minor, version.build], last) > 0;
}

function formatWindowsExecutableFileVersion(version: WindowsExecutableFileVersion): string {
  return `v${version.major}.${version.minor}.${version.build}`;
}

// Node 22.8 introduced --experimental-test-isolation=none; Node 23.6 stabilized it (without the
// `experimental-` prefix) as --test-isolation=none. Compares only major.minor: the flag a given
// Node accepts never depends on the patch/build number.
function compareMajorMinor(a: readonly [number, number], b: readonly [number, number]): number {
  return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
}

// Builds the one instruction that matches `nodeVersion`, or — when the version could not be
// read — the same both-flags guidance the message always carried, plus a prompt to check the
// version first (Issue #549 acceptance criteria).
//
// A file version below 22.8 gets that same guidance instead of an instruction of its own: an
// executable named node.exe may be a shim or another binary whose version resource is not its
// Node version (0.0.0, 1.0.0, ...), and stating "older than 22.8" would then withhold both flags
// from a Node that accepts one.
function buildNodeTestIsolationRejectionMessage(
  nodeVersion: WindowsExecutableFileVersion | null | undefined,
): string {
  if (
    nodeVersion === null ||
    nodeVersion === undefined ||
    compareMajorMinor([nodeVersion.major, nodeVersion.minor], [22, 8]) < 0
  ) {
    return [
      NODE_TEST_ISOLATION_REJECTION_PREAMBLE,
      'First check the version with node.exe --version, then put ' +
        '--experimental-test-isolation=none (Node 22.8 to 23.5) or --test-isolation=none ' +
        '(Node 23.6 and later) right after node.exe, before --test and every other option, so ' +
        'tests run in-process.',
      NODE_TEST_ISOLATION_OWN_SCRIPT_NOTE,
      'On any Node version, running one test file directly with node.exe <file> (without ' +
        '--test) also runs in-process.',
    ].join(' ');
  }

  const versionText = formatWindowsExecutableFileVersion(nodeVersion);
  const majorMinor: readonly [number, number] = [nodeVersion.major, nodeVersion.minor];
  const flag =
    compareMajorMinor(majorMinor, [23, 6]) < 0
      ? '--experimental-test-isolation=none'
      : '--test-isolation=none';
  return [
    NODE_TEST_ISOLATION_REJECTION_PREAMBLE,
    `This node.exe is ${versionText}, so put ${flag} right after node.exe, before --test and ` +
      'every other option, so tests run in-process.',
    NODE_TEST_ISOLATION_OWN_SCRIPT_NOTE,
  ].join(' ');
}

export function rejectWindowsSandboxedNodeTestIsolation(
  canonicalExecutable: string,
  argv: readonly string[],
  options: {
    platform?: NodeJS.Platform;
    sandboxed: boolean;
    // The rejected node.exe's own file version, when the caller could read it (Issue #549). Picks
    // the one instruction that matches this Node, and lets a release that may carry the libuv
    // fix through (Issue #734).
    nodeVersion?: WindowsExecutableFileVersion | null;
  },
): void {
  if (!shouldRejectWindowsSandboxedNodeTestIsolation(canonicalExecutable, argv, options)) return;
  if (options.nodeVersion && mayCarryLibuvPipeFix(options.nodeVersion)) return;
  secureLogger.warn(
    'Node test process isolation was rejected before approval',
    {
      // Basename only. Argv values and the full executable path stay out of the log.
      canonicalExecutable: windowsPath.basename(canonicalExecutable),
      argvLength: argv.length,
    },
    { event: 'command_node_test_isolation_rejected' },
  );
  throw new CommandRunnerError(
    'NODE_TEST_ISOLATION_REQUIRED',
    buildNodeTestIsolationRejectionMessage(options.nodeVersion),
  );
}

export function normalizeTrustedWindowsCmdArgv(
  canonicalExecutable: string,
  trustedSystemDirectory: string | undefined,
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  if (
    platform !== 'win32' ||
    trustedSystemDirectory === undefined ||
    windowsPath.dirname(canonicalExecutable).toLowerCase() !==
      windowsPath.normalize(trustedSystemDirectory).toLowerCase() ||
    windowsPath.basename(canonicalExecutable).toLowerCase() !== 'cmd.exe'
  )
    return argv;
  const first = argv[0]?.toLowerCase();
  if (first === '/d') return argv;
  if (first === '-c' || first === '-e' || first === '/c') {
    // Normalize the Unix-style aliases emitted by some providers as well as native `/c` so the
    // approval and execution records share one canonical command form.
    return ['/d', '/s', '/c', ...argv.slice(1)];
  }
  // `/d` disables Command Processor AutoRun hooks so the approved argv is the only command that
  // runs. Preserve other native switches (including `/k`) after the mandatory guard.
  return ['/d', ...argv];
}

export function executionSpecPathGuard(spec: ExecutionSpec): PathGuard {
  const identity = issuedSpecs.get(spec);
  if (identity === undefined)
    throw new CommandRunnerError(
      'EXECUTION_SPEC_INVALID',
      'ExecutionSpec was not sealed by CommandRunner preparation',
    );
  return identity.pathGuard;
}

/** For project rules, a bare-name allow belongs only to a command found on the controlled PATH. */
export function projectCommandFacts(input: unknown) {
  if (typeof input !== 'object' || input === null) return undefined;
  const identity = issuedSpecs.get(input);
  if (identity === undefined) return undefined;
  const spec = input as ExecutionSpec;
  return {
    guard: identity.pathGuard,
    mode: identity.mode,
    ...(identity.shellLine === undefined ? {} : { shellLine: identity.shellLine }),
    target: {
      tool: 'Bash' as const,
      executable: spec.absoluteExecutable,
      argv: spec.argv,
      trustedExecutableName: identity.trustedExecutableName,
    },
  };
}

/**
 * The SHA-256 of the executable bytes sealed when this ExecutionSpec was prepared, which the
 * ExecutionSpec's identity digest binds; `null` for a spec this module did not seal, or one that
 * runs through a script interpreter (its bytes are not the program that starts).
 */
export function executionSpecContentDigest(spec: unknown): string | null {
  if (typeof spec !== 'object' || spec === null) return null;
  const identity = issuedSpecs.get(spec);
  if (identity === undefined || identity.executable.interpreter !== undefined) return null;
  const sealed = spec as ExecutionSpec;
  return sealed.executionIdentityDigest === commandExecutionIdentityDigest(identity)
    ? identity.executable.digest
    : null;
}

const DEFAULT_OUTPUT_LIMIT = 16 * 1024 * 1024;
// The native capture accepts PNGs up to 64 MiB. Its private stdout carries base64
// plus a JSON envelope before Main can fit the picture to the model's smaller limit.
const SCREENSHOT_OUTPUT_LIMIT = 4 * Math.ceil((64 * 1024 * 1024) / 3) + 64 * 1024;

type RunnerOptions = Readonly<{
  batchIntervalMs?: number;
  maxBatchBytes?: number;
  maxBufferedBytes?: number;
  maxOutputBytes?: number;
  cancelGraceMs?: number;
  sandboxed?: boolean;
  /** Raised for each desktop-control run that may move the pointer; Main's own by default. */
  desktopControlActivity?: DesktopControlActivity;
}>;

export type RunOptions = Readonly<{
  /** Main consumes the capture privately and publishes only its metadata. */
  privateScreenshotOutput?: true;
  signal?: AbortSignal;
  /**
   * The Turn's Workspace roots. Given, a sandboxed runner starts this one command outside the
   * sandbox when the sealed image about to start is the shipped desktop-control binary, by its
   * bytes, and it lives outside every root (see `runsOutsideCommandSandbox`).
   * Callers pass it only for a call prepared as desktop control and allowed on its card,
   * or one that only prints the bundled guides, help, the version or its own status.
   */
  desktopControlWorkspaceRoots?: readonly string[];
  /**
   * For a desktop-control run allowed by an app-wide Task grant: the `<pid>:<process instance>` a
   * window id it names must still belong to (`desktopControlEnvironment`). Absent otherwise.
   */
  desktopControlExpectedWindowOwner?: string;
  /**
   * For a desktop-control run Main places in the multi-agent session it keeps for the Task: the
   * session and agent id it runs as (`desktopControlEnvironment`). Absent otherwise, and the run's
   * variables are then as they always were.
   */
  desktopControlSession?: DesktopControlSessionVariables;
  beforeSpawn?: () => void;
  onChunk?: (chunk: CommandOutputChunk) => void | Promise<void>;
  /** Sanitized model-only tail after the durable output quota has been reached. */
  onOverflow?: (chunk: CommandOutputChunk) => void;
  onBatch?: (chunks: readonly CommandOutputChunk[]) => void | Promise<void>;
  onStarted?: (
    process: Readonly<{
      executionId: string;
      pid: number;
      startedAt: number;
      processStartIdentity: string;
      executionImageDigest: string;
      executionImageIdentity: string;
    }>,
  ) => void;
}>;

type ActiveProcess = {
  lease: string;
  child: ChildProcess;
  pid: number;
  startedAt: number;
  processStartIdentity: string;
  settled: Promise<void>;
  resolveSettled: () => void;
  outcome: Promise<{ exitCode: number | null; signal: string | null }>;
  posixOwnedMembers?: Map<number, string>;
  posixIdentityMonitor?: ReturnType<typeof setTimeout>;
  windowsJobId?: string;
  /**
   * Set only for the approved desktop-control run: the image the command itself runs from. Closing
   * its Job then terminates just the members running this image, so an app the command launched
   * outlives it. Stop and every forced termination still terminate the whole Job.
   */
  windowsJobCommandImage?: string;
  windowsOwnedPids?: Promise<readonly Readonly<{ pid: number; processStartIdentity: string }>[]>;
  executionImage?: PreparedExecutionImage;
};

export class CommandRunner {
  private readonly batchIntervalMs: number;
  private readonly maxBatchBytes: number;
  private readonly maxBufferedBytes: number;
  private readonly maxOutputBytes: number | undefined;
  private readonly cancelGraceMs: number;
  private readonly sandboxed: boolean;
  private readonly desktopControlActivity: DesktopControlActivity;
  private readonly active = new Map<string, ActiveProcess>();

  constructor(options: RunnerOptions = {}) {
    this.batchIntervalMs = options.batchIntervalMs ?? 100;
    this.maxBatchBytes = options.maxBatchBytes ?? 64 * 1024;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 1024 * 1024;
    this.maxOutputBytes = options.maxOutputBytes;
    this.cancelGraceMs = options.cancelGraceMs ?? 1_500;
    this.sandboxed = options.sandboxed ?? false;
    this.desktopControlActivity = options.desktopControlActivity ?? desktopControlActivity;
    if (
      this.batchIntervalMs < 1 ||
      this.maxBatchBytes < 1 ||
      this.maxBatchBytes > 64 * 1024 ||
      this.maxBufferedBytes < this.maxBatchBytes ||
      (this.maxOutputBytes !== undefined && this.maxOutputBytes < 1) ||
      this.cancelGraceMs < 0
    )
      throw new Error('Invalid CommandRunner limits');
  }

  get activeCount(): number {
    return this.active.size;
  }

  get isSandboxed(): boolean {
    return this.sandboxed;
  }

  writeStdin(executionId: string, chars: string, close = false): boolean {
    const active = this.active.get(executionId);
    if (active === undefined || active.child.stdin === null || active.child.stdin.destroyed)
      return false;
    if (chars.length > 0) active.child.stdin.write(chars);
    if (close) active.child.stdin.end();
    return true;
  }

  terminate(executionId: string, force = false): boolean {
    const active = this.active.get(executionId);
    if (active === undefined) return false;
    return this.signalOwnedTree(executionId, active.lease, force ? 'SIGKILL' : 'SIGTERM');
  }

  async dispose(): Promise<void> {
    const entries = [...this.active.entries()];
    const forceResults = await Promise.allSettled(
      entries.map(([executionId, active]) => this.forceOwnedTree(executionId, active.lease)),
    );
    await Promise.all(
      entries.map(async ([executionId, active], index) => {
        if (
          process.platform === 'win32' ||
          forceResults[index]?.status !== 'fulfilled' ||
          (active.child.exitCode === null && active.child.signalCode === null)
        )
          return;
        if (await this.waitForOwnedTreeExit(executionId, active.lease, 3_000))
          this.releaseActive(executionId, active);
      }),
    );
    const settlements = entries.map(([, active]) => active.settled);
    const settled = await Promise.race([
      Promise.allSettled(settlements).then(() => true),
      delay(5_000).then(() => false),
    ]);
    const forceFailure = forceResults.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (forceFailure !== undefined) throw forceFailure.reason;
    if (!settled)
      throw new CommandRunnerError(
        'PROCESS_TREE_TERMINATION_FAILED',
        'CommandRunner shutdown could not drain every owned process',
      );
  }

  async run(spec: ExecutionSpec, options: RunOptions = {}): Promise<CommandResult> {
    // Read once per app start, before the checks below: the first copy of Node takes seconds, in
    // which nothing that was checked may change and a stop must still take effect.
    const legacyEncoding = await windowsConsoleEncoding();
    const sandboxTools = await this.windowsSandboxTools(spec, options);
    const executionImage = await this.revalidate(
      spec,
      this.sandboxed ? options.desktopControlWorkspaceRoots : undefined,
    );
    const preparedIdentity = issuedSpecs.get(spec);
    if (preparedIdentity === undefined)
      throw new CommandRunnerError(
        'EXECUTION_SPEC_INVALID',
        'ExecutionSpec identity is unavailable',
      );
    let retainedExecutionImage = false;
    // Lowers the desktop-control activity this run raised (see below), once.
    let endDesktopControlActivity: (() => void) | undefined;
    // The started process's close, which a run that could not end its process tree waits for.
    let processClosed: Promise<unknown> | undefined;
    try {
      if (options.signal?.aborted)
        return {
          executionId: randomUUID(),
          exitCode: null,
          signal: null,
          canceled: true,
          termination: 'cooperative',
          durationMs: 0,
          outputBytes: 0,
          truncated: false,
        };
      const executionId = randomUUID();
      const lease = randomUUID();
      const posixControlNonce = randomUUID();
      // Decided after revalidation on the digest of the sealed image that is about to start, never
      // on a path resolved again here. On Windows that digest is of the bytes read through the
      // handle that holds the private launch copy against writes, renames and deletes; on Linux of
      // the sealed memfd the process starts from; on macOS of the private copy read before the
      // shipped file is started from its own path (see `prepareExecutionImage`). It must also equal
      // the bytes sealed at prepare. An image with an argv prefix runs through an interpreter and
      // never qualifies.
      const desktopControl =
        (preparedIdentity.mode === 'desktop' || preparedIdentity.mode === 'runner') &&
        this.sandboxed &&
        options.desktopControlWorkspaceRoots !== undefined &&
        executionImage.argvPrefix.length === 0 &&
        executionImage.digest === executionSpecContentDigest(spec) &&
        runsOutsideCommandSandbox(
          spec.absoluteExecutable,
          executionImage.digest,
          options.desktopControlWorkspaceRoots,
        );
      if (desktopControl && preparedIdentity.requireSandboxedSingleLinkGitVersionProbe)
        throw new CommandRunnerError(
          'EXECUTION_IDENTITY_CHANGED',
          'Git probe requires the command sandbox',
        );
      const maxOutputBytes =
        this.maxOutputBytes ??
        (desktopControl && options.privateScreenshotOutput && isDesktopControlScreenshot(spec.argv)
          ? SCREENSHOT_OUTPUT_LIMIT
          : DEFAULT_OUTPUT_LIMIT);
      const desktopControlRefusal = desktopControl
        ? (desktopControlArgvRefusal(spec.argv, options.desktopControlWorkspaceRoots ?? []) ??
          (options.desktopControlSession === undefined
            ? null
            : desktopControlScopeOptionRefusal(spec.argv)))
        : null;
      if (desktopControlRefusal !== null)
        throw new CommandRunnerError('EXECUTION_SPEC_INVALID', desktopControlRefusal);
      // On macOS the run keeps its state only in Sprint Coder's private folder, never in the
      // binary's default folder in the home (`configureDesktopControlStateRoot`).
      if (desktopControl && process.platform === 'darwin' && desktopControlStateRoot() === null)
        throw new CommandRunnerError(
          'EXECUTION_SPEC_INVALID',
          'デスクトップ操作の実行を拒否した: 操作の記録を置く Sprint Coder のフォルダーを用意できなかった。',
        );
      // A run that may move the pointer (any but one that only prints or reads the screen) raises
      // the activity before it is spawned, which tells every window before this returns: they then
      // refuse drops from outside, so a drag it lets go over Sprint Coder lands nothing there. It is
      // lowered when the run ends, however it ends (the outer `finally`).
      if (desktopControl) {
        const mode = desktopControlArgvMode(spec.argv);
        if (mode !== 'inert' && mode !== 'read')
          endDesktopControlActivity = this.desktopControlActivity.begin();
      }
      const startedAt = Date.now();
      if (
        preparedIdentity.mode === 'sandboxed' &&
        preparedIdentity.rootIdentities.some(
          ({ path, digest }) => currentWorkspaceRootIdentityDigest(path) !== digest,
        )
      )
        throw new CommandRunnerError(
          'EXECUTION_IDENTITY_CHANGED',
          '作業フォルダーが変更されたため、コマンドを実行しませんでした。',
        );
      options.beforeSpawn?.();
      let child: ChildProcess;
      if (desktopControl)
        secureLogger.info(
          'Desktop control command runs outside the command sandbox',
          {
            executable: basename(spec.absoluteExecutable),
            // Whether it only prints guides, help, version or status, and so ran without a card.
            inert: desktopControlArgvIsInert(spec.argv),
          },
          { event: 'command_desktop_control_unsandboxed' },
        );
      const outside = preparedIdentity.mode === 'full' || preparedIdentity.mode === 'escalated';
      const sandboxExecutable =
        !this.sandboxed || desktopControl || outside ? null : sandboxRunnerPath();
      // Outside the sandbox the desktop-control binary starts in its own folder, which is outside
      // every Workspace root, so neither it nor an app it launches can pick up a file the agent wrote
      // there (a bare launch name or a DLL). This differs from the cwd shown on the approval card
      // and kept in the ExecutionSpec, which stay as approved.
      const launchCwd = desktopControl
        ? dirname(spec.absoluteExecutable)
        : spec.cwdIdentity.canonicalPath;
      if (
        preparedIdentity.allowOutboundNetwork &&
        !desktopControl &&
        (!['darwin', 'win32'].includes(process.platform) || sandboxExecutable === null)
      )
        throw new CommandRunnerError('SPAWN_FAILED', 'The outbound-network sandbox is unavailable');
      const launchImage =
        process.platform === 'linux' && sandboxExecutable !== null
          ? linuxSandboxExecutionImage(executionImage)
          : { ...executionImage, sandboxArguments: [] };
      // Outside the sandbox the PATH also leaves out every folder inside the Workspace, so a bare
      // launch name cannot resolve to a file the agent wrote there.
      const envDelta = desktopControl
        ? desktopControlEnvironment(
            spec.envDelta,
            options.desktopControlWorkspaceRoots ?? [],
            {},
            options.desktopControlExpectedWindowOwner,
            { image: spec.absoluteExecutable, hostPid: process.pid },
            options.desktopControlSession,
            // Every run: no operation may act on Sprint Coder's own windows.
            desktopControlOwnWindowOwner(),
          )
        : spec.envDelta;
      const commandEnvironment =
        process.platform === 'win32'
          ? windowsCommandEnvironment(
              envDelta,
              sandboxTools === null
                ? executionImage.environment
                : {
                    ...executionImage.environment,
                    PATH: [envDelta['PATH'], sandboxTools].filter(Boolean).join(delimiter),
                  },
              sandboxExecutable !== null,
            )
          : buildEnvironment(envDelta, launchImage.environment);
      try {
        const windows = process.platform === 'win32';
        if (sandboxExecutable !== null) verifySandboxRunnerDigest(sandboxExecutable);
        child = spawn(
          windows ? windowsJobWrapperCommand() : posixSupervisorCommand(),
          [
            ...(windows
              ? ['-e', WINDOWS_JOB_WRAPPER]
              : [
                  '-c',
                  POSIX_COMMAND_WRAPPER,
                  'sprint-coder-command-supervisor',
                  ...(sandboxExecutable === null
                    ? []
                    : [
                        sandboxExecutable,
                        '--exec',
                        preparedIdentity.allowOutboundNetwork
                          ? 'workspace-write-network'
                          : 'workspace-write',
                        preparedIdentity.pathGuard.workspacePath,
                        '--protected-home',
                        homedir(),
                        ...(process.platform === 'darwin'
                          ? preparedIdentity.workspaceRoots
                              .filter((root) => root !== preparedIdentity.pathGuard.workspacePath)
                              .flatMap((root) => ['--workspace-root', root])
                          : []),
                        ...launchImage.sandboxArguments,
                        '--',
                      ]),
                  launchImage.launchPath,
                  ...launchImage.argvPrefix,
                  ...spec.argv,
                ]),
          ],
          {
            cwd: launchCwd,
            // The host Job wrapper creates pipes outside AppContainer and must stay unguarded.
            // Only its payload below inherits the sandbox compatibility preload.
            env: windows
              ? windowsCommandEnvironment(envDelta, executionImage.environment, false)
              : commandEnvironment,
            shell: false,
            stdio: windows
              ? ['pipe', 'pipe', 'pipe', 'pipe']
              : ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe', ...executionImage.descriptors],
            detached: windows ? windowsJobWrapperDetached(desktopControl) : true,
            windowsHide: true,
          },
        );
      } catch (error) {
        throw new CommandRunnerError('SPAWN_FAILED', errorMessage(error));
      }
      const processClosePromise = waitForClose(child);
      processClosed = processClosePromise;
      const posixControl =
        process.platform === 'win32'
          ? undefined
          : waitForPosixCommandOutcome(child, posixControlNonce);
      const outcomePromise = posixControl?.outcome ?? processClosePromise;
      void outcomePromise.catch(() => undefined);
      try {
        await waitForSpawn(child);
      } catch (error) {
        throw new CommandRunnerError('SPAWN_FAILED', errorMessage(error));
      }
      if (child.pid === undefined)
        throw new CommandRunnerError('SPAWN_FAILED', 'Command process did not receive a PID');
      if (process.platform === 'win32') {
        const shell =
          sandboxExecutable === null || preparedIdentity.shellLine === undefined
            ? null
            : windowsSandboxShellLine(
                spec.argv.at(-1)!,
                preparedIdentity.pathGuard.workspacePath,
                launchCwd,
              );
        try {
          assignProcessToOwnedJob(child.pid, executionId);
          // A descendant may keep stdout/stderr open after the wrapper exits. Waiting for
          // 'close' to release the kill-on-close Job would then wait on our own cleanup.
          // Still drain both pipes before settling. Desktop launches have a separate release policy.
          if (!desktopControl) child.once('exit', () => closeOwnedJob(executionId));
          const controlInput = child.stdio[3] as NodeJS.WritableStream | null | undefined;
          controlInput?.end(
            JSON.stringify({
              executable: sandboxExecutable ?? executionImage.launchPath,
              nativeAddonPath: nativeSafeFsAddonPath(),
              argv:
                sandboxExecutable === null
                  ? [...executionImage.argvPrefix, ...spec.argv]
                  : windowsSandboxRunnerArguments({
                      versionProbe: isWindowsVersionProbe(
                        spec.absoluteExecutable,
                        executionImage.launchPath,
                        preparedIdentity.trustedExecutableName,
                        [...executionImage.argvPrefix, ...spec.argv],
                        [
                          preparedIdentity.pathGuard.workspacePath,
                          ...preparedIdentity.workspaceRoots,
                        ],
                      ),
                      useExistingImageAccess:
                        preparedIdentity.executable.protectedWindowsInstallation === true,
                      network: preparedIdentity.allowOutboundNetwork,
                      workspacePath: preparedIdentity.pathGuard.workspacePath,
                      protectedHome: homedir(),
                      runtimeReadRoots: executionImage.windowsRuntimeReadRoots,
                      command: [
                        executionImage.launchPath,
                        ...executionImage.argvPrefix,
                        ...(shell === null ? spec.argv : [...spec.argv.slice(0, -1), shell.line]),
                      ],
                    }),
              cwd: launchCwd,
              env: { ...commandEnvironment, ...shell?.environment },
            }),
          );
        } catch (error) {
          child.kill();
          throw new CommandRunnerError('SPAWN_FAILED', errorMessage(error));
        }
      } else {
        const nonceInput = child.stdio[4] as NodeJS.WritableStream | null | undefined;
        nonceInput?.end(`${posixControlNonce}\n`);
      }
      let resolveSettled = (): void => undefined;
      const settled = new Promise<void>((resolve) => {
        resolveSettled = resolve;
      });
      const active: ActiveProcess = {
        lease,
        child,
        pid: child.pid,
        startedAt,
        processStartIdentity: 'pending',
        settled,
        resolveSettled,
        outcome: processClosePromise,
        ...(process.platform === 'win32' ? {} : { posixOwnedMembers: new Map<number, string>() }),
        ...(process.platform === 'win32' ? { windowsJobId: executionId } : {}),
        ...(process.platform === 'win32' && desktopControl
          ? { windowsJobCommandImage: executionImage.launchPath }
          : {}),
      };
      this.active.set(executionId, active);
      const bufferedOutput: { stream: 'stdout' | 'stderr'; data: Buffer }[] = [];
      let bufferedOutputBytes = 0;
      let outputConsumer = (stream: 'stdout' | 'stderr', data: Buffer): void => {
        const copy = Buffer.from(data);
        bufferedOutput.push({ stream, data: copy });
        bufferedOutputBytes += copy.byteLength;
        if (bufferedOutputBytes >= this.maxBufferedBytes) {
          child.stdout?.pause();
          child.stderr?.pause();
        }
      };
      child.stdout?.on('data', (data: Buffer) => outputConsumer('stdout', data));
      child.stderr?.on('data', (data: Buffer) => outputConsumer('stderr', data));
      const processStartIdentity = readProcessStartIdentity(child.pid);
      if (
        processStartIdentity === 'unavailable' ||
        processStartIdentity.startsWith('unsupported:')
      ) {
        try {
          await this.forceUnidentifiedProcess(active);
          this.active.delete(executionId);
          active.resolveSettled();
          throw new CommandRunnerError(
            'SPAWN_FAILED',
            'Command process start identity is unavailable',
          );
        } catch (error) {
          if (
            error instanceof CommandRunnerError &&
            error.code === 'PROCESS_TREE_TERMINATION_FAILED'
          ) {
            retainedExecutionImage = true;
            active.executionImage = executionImage;
            this.retainUntilOutcome(executionId, active);
          }
          throw error;
        }
      }
      active.processStartIdentity = processStartIdentity;
      try {
        if (posixControl !== undefined) {
          const targetPid = await posixControl.started;
          const targetStartIdentity = readProcessStartIdentity(targetPid);
          const targetGroupId = readPosixProcessGroupId(targetPid);
          if (
            targetStartIdentity === 'unavailable' ||
            targetStartIdentity.startsWith('unsupported:') ||
            targetGroupId !== active.pid
          )
            throw new CommandRunnerError('SPAWN_FAILED', 'POSIX target identity is unavailable');
          active.posixOwnedMembers?.set(targetPid, targetStartIdentity);
        }
      } catch (error) {
        try {
          await this.terminateKnownAndWait(executionId, lease, active.outcome);
          this.releaseActive(executionId, active);
        } catch (terminationError) {
          if (
            terminationError instanceof CommandRunnerError &&
            terminationError.code === 'PROCESS_TREE_TERMINATION_FAILED'
          ) {
            retainedExecutionImage = true;
            active.executionImage = executionImage;
            this.retainUntilOutcome(executionId, active);
          }
          throw terminationError;
        }
        throw error;
      }
      try {
        options.onStarted?.({
          executionId,
          pid: child.pid,
          startedAt,
          processStartIdentity,
          executionImageDigest: executionImage.digest,
          executionImageIdentity: executionImage.identity,
        });
        if (posixControl !== undefined) {
          const targetGate = (
            child.stdio as unknown as readonly (NodeJS.WritableStream | null | undefined)[]
          )[5];
          targetGate?.end('run\n');
          this.startPosixIdentityMonitor(active);
        }
      } catch (error) {
        try {
          await this.terminateKnownAndWait(executionId, lease, active.outcome);
          this.active.delete(executionId);
          active.resolveSettled();
          throw error;
        } catch (terminationError) {
          if (
            terminationError instanceof CommandRunnerError &&
            terminationError.code === 'PROCESS_TREE_TERMINATION_FAILED'
          ) {
            retainedExecutionImage = true;
            active.executionImage = executionImage;
            this.retainUntilOutcome(executionId, active);
          }
          throw terminationError;
        }
      }

      let nextSeq = 1;
      let outputBytes = 0;
      let pendingBytes = 0;
      let truncated = false;
      let sinkError: unknown;
      let canceled = false;
      let termination: CommandResult['termination'] = 'natural';
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      // `sealed` marks a segment that has already been snapshotted into a batch handed to the sink.
      // `queueText` must not append to such a segment: the batch holds a value copy, so a late append
      // would be invisible to the sink yet still removed by this flush's `pending.splice`, silently
      // losing that output (see the regression test in command-runner.test.ts).
      const pending: {
        stream: 'stdout' | 'stderr';
        text: string;
        byteLength: number;
        sealed?: boolean;
      }[] = [];
      const decoders = {
        stdout: createCommandOutputDecoder(legacyEncoding),
        stderr: createCommandOutputDecoder(legacyEncoding),
      };
      // The latest diagnostics of a sandboxed Windows shell line, searched once it has ended.
      const watchUnknownPrograms =
        process.platform === 'win32' &&
        sandboxExecutable !== null &&
        preparedIdentity.shellLine !== undefined;
      let diagnostics = '';
      const sanitizers: Record<'stdout' | 'stderr', TerminalOutputSanitizer> = {
        stdout: sanitizeTerminalOutput.createStream(),
        stderr: sanitizeTerminalOutput.createStream(),
      };
      const redactors = {
        stdout: createStreamingSecretRedactor(),
        stderr: createStreamingSecretRedactor(),
      };
      let terminationError: unknown;
      const ownedCancellationSignals = new Set<'SIGTERM' | 'SIGKILL'>();
      let rejectTerminationFailure: ((error: unknown) => void) | undefined;
      const terminationFailure = new Promise<never>((_resolve, reject) => {
        rejectTerminationFailure = reject;
      });
      let terminationWatchdog: ReturnType<typeof setTimeout> | undefined;

      let flushChain = Promise.resolve();
      const flush = (): Promise<void> => {
        if (flushTimer !== undefined) clearTimeout(flushTimer);
        flushTimer = undefined;
        flushChain = flushChain.then(async () => {
          while (pending.length > 0 && sinkError === undefined) {
            const count = pending.length;
            // Seal before snapshotting: from here until the splice below these segments are in
            // flight, and any further output must start a new segment instead of appending to one
            // the sink has already been handed a copy of. Fields are listed explicitly rather than
            // spread so `sealed` never leaks into the public CommandOutputChunk shape.
            const batch = pending.slice(0, count).map((segment, index) => {
              segment.sealed = true;
              return Object.freeze({
                seq: nextSeq + index,
                stream: segment.stream,
                text: segment.text,
                byteLength: segment.byteLength,
              });
            });
            try {
              if (options.onBatch !== undefined) await options.onBatch(Object.freeze(batch));
              else if (options.onChunk !== undefined)
                for (const chunk of batch) await options.onChunk(chunk);
            } catch (error) {
              sinkError = error;
              truncated = true;
              try {
                await this.forceOwnedTree(executionId, lease);
                terminationWatchdog = setTimeout(() => {
                  const failure = new CommandRunnerError(
                    'PROCESS_TREE_TERMINATION_FAILED',
                    'Process did not close after output persistence failed',
                  );
                  terminationError = failure;
                  rejectTerminationFailure?.(failure);
                }, 5_000);
              } catch (terminationFailure) {
                sinkError = terminationFailure;
                terminationError = terminationFailure;
                rejectTerminationFailure?.(terminationFailure);
              }
              break;
            }
            pending.splice(0, count);
            pendingBytes -= batch.reduce((total, chunk) => total + chunk.byteLength, 0);
            nextSeq += count;
          }
          if (pendingBytes < this.maxBufferedBytes) {
            child.stdout?.resume();
            child.stderr?.resume();
          }
        });
        return flushChain;
      };
      const overflow = { stdout: new OutputStream(), stderr: new OutputStream() };
      const queueText = (stream: 'stdout' | 'stderr', text: string): void => {
        if (text.length === 0 || (truncated && !options.onOverflow)) return;
        for (const part of splitUtf8(text, this.maxBatchBytes)) {
          const byteLength = Buffer.byteLength(part);
          if (truncated || outputBytes + byteLength > maxOutputBytes) {
            truncated = true;
            if (!options.onOverflow) break;
            overflow[stream].append({ seq: 0, stream, text: part, byteLength });
            continue;
          }
          outputBytes += byteLength;
          pendingBytes += byteLength;
          const previous = pending.at(-1);
          if (
            previous !== undefined &&
            previous.sealed !== true &&
            previous.stream === stream &&
            previous.byteLength + byteLength <= this.maxBatchBytes
          ) {
            previous.text += part;
            previous.byteLength += byteLength;
          } else pending.push({ stream, text: part, byteLength });
        }
        if (pendingBytes >= this.maxBufferedBytes) {
          child.stdout?.pause();
          child.stderr?.pause();
          void flush();
        } else if (pendingBytes >= this.maxBatchBytes) void flush();
        else if (flushTimer === undefined)
          flushTimer = setTimeout(() => void flush(), this.batchIntervalMs);
      };
      const ingest = (stream: 'stdout' | 'stderr', data: Buffer): void => {
        const decoded = decoders[stream].write(data);
        const text = redactors[stream].write(sanitizers[stream].write(decoded));
        if (watchUnknownPrograms && stream === 'stderr')
          diagnostics = (diagnostics + text).slice(-32 * 1024);
        queueText(stream, text);
      };
      outputConsumer = ingest;
      for (const buffered of bufferedOutput) ingest(buffered.stream, buffered.data);
      bufferedOutput.length = 0;
      bufferedOutputBytes = 0;
      if (pendingBytes < this.maxBufferedBytes) {
        child.stdout?.resume();
        child.stderr?.resume();
      }
      let streamsFinalized = false;
      const finalizeStreams = async (): Promise<void> => {
        if (streamsFinalized) return;
        streamsFinalized = true;
        queueText(
          'stdout',
          redactors.stdout.write(
            sanitizers.stdout.write(decoders.stdout.end()) + sanitizers.stdout.end(),
          ) + redactors.stdout.end(),
        );
        queueText(
          'stderr',
          redactors.stderr.write(
            sanitizers.stderr.write(decoders.stderr.end()) + sanitizers.stderr.end(),
          ) + redactors.stderr.end(),
        );
        for (const name of unknownCommandNames(diagnostics)) {
          const notice = await sandboxedProgramNotice(name, spec.envDelta['PATH'] ?? '');
          if (notice !== null) queueText('stderr', notice);
        }
        await flush();
        // No more durable chunks can follow. Give each remaining stream one cursor so polls
        // after the last persisted batch can still return the final diagnostics exactly once.
        for (const stream of ['stdout', 'stderr'] as const) {
          const tail = overflow[stream];
          if (tail.bytes)
            options.onOverflow?.({
              seq: nextSeq++,
              stream,
              text: tail.text(outputLimit),
              byteLength: tail.bytes,
            });
        }
      };

      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      let resolveForce: (() => void) | undefined;
      let forcePromise: Promise<void> | undefined;
      const cancel = (): void => {
        if (canceled) return;
        canceled = true;
        termination = 'cooperative';
        if (process.platform !== 'win32' && this.signalOwnedTree(executionId, lease, 'SIGTERM'))
          ownedCancellationSignals.add('SIGTERM');
        forcePromise = new Promise<void>((resolve) => {
          resolveForce = resolve;
        });
        forceTimer = setTimeout(() => {
          void (async () => {
            try {
              if (await this.forceOwnedTree(executionId, lease)) {
                termination = 'forced';
                if (process.platform !== 'win32') ownedCancellationSignals.add('SIGKILL');
              }
              if (terminationWatchdog === undefined)
                terminationWatchdog = setTimeout(() => {
                  const failure = new CommandRunnerError(
                    'PROCESS_TREE_TERMINATION_FAILED',
                    'Canceled process tree did not close after forced termination',
                  );
                  terminationError = failure;
                  rejectTerminationFailure?.(failure);
                }, 5_000);
            } catch (error) {
              terminationError = error;
              rejectTerminationFailure?.(error);
            }
            resolveForce?.();
          })();
        }, this.cancelGraceMs);
      };
      options.signal?.addEventListener('abort', cancel, { once: true });
      if (options.signal?.aborted) cancel();

      let retainActive = false;
      let outcomeObserved = false;
      try {
        const outcome = await waitForOutcomeOrTerminationFailure(
          outcomePromise,
          terminationFailure,
        );
        outcomeObserved = true;
        if (
          canceled &&
          process.platform !== 'win32' &&
          this.ownedTreeAlive(executionId, lease) &&
          !this.ownedPosixGroupHasDescendants(executionId, lease)
        ) {
          if (forceTimer !== undefined) clearTimeout(forceTimer);
          forceTimer = undefined;
          resolveForce?.();
          await this.forceOwnedTree(executionId, lease);
          if (!(await this.waitForOwnedTreeExit(executionId, lease, 5_000)))
            throw new CommandRunnerError(
              'PROCESS_TREE_TERMINATION_FAILED',
              'Cooperatively canceled command supervisor did not close',
            );
        } else if (canceled && this.ownedTreeAlive(executionId, lease)) await forcePromise;
        else if (forceTimer !== undefined) {
          clearTimeout(forceTimer);
          forceTimer = undefined;
          resolveForce?.();
        }
        if (terminationError !== undefined) throw terminationError;
        if (terminationWatchdog !== undefined) clearTimeout(terminationWatchdog);
        if (!canceled && process.platform !== 'win32')
          await this.drainNaturalPosixTree(executionId, lease);
        if (process.platform !== 'win32')
          await waitWithTimeout(
            processClosePromise,
            5_000,
            'POSIX command supervisor did not close after group drain',
          );
        await finalizeStreams();
        if (sinkError !== undefined) throw sinkError;
        const reportedOutcome =
          process.platform === 'win32'
            ? outcome
            : outcomeFromOwnedCancellationSignal(outcome, ownedCancellationSignals);
        return Object.freeze({
          executionId,
          ...reportedOutcome,
          canceled,
          termination,
          durationMs: Date.now() - startedAt,
          outputBytes,
          truncated,
        });
      } catch (error) {
        if (
          process.platform !== 'win32' &&
          (!(error instanceof CommandRunnerError) ||
            error.code !== 'PROCESS_TREE_TERMINATION_FAILED')
        ) {
          if (this.ownedTreeAlive(executionId, lease)) {
            await this.forceOwnedTree(executionId, lease);
            await waitWithTimeout(
              processClosePromise,
              5_000,
              'POSIX command supervisor did not close after outcome rejection',
            );
          }
        }
        if (
          error instanceof CommandRunnerError &&
          error.code === 'PROCESS_TREE_TERMINATION_FAILED'
        ) {
          retainActive = true;
          retainedExecutionImage = true;
          active.executionImage = executionImage;
          sinkError = error;
          const release = async (): Promise<void> => {
            try {
              await finalizeStreams();
            } finally {
              this.releaseActive(executionId, active);
            }
          };
          if (!outcomeObserved) void active.outcome.then(release, release);
          else if (process.platform !== 'win32')
            void this.releaseWhenOwnedTreeExits(executionId, active).then(release, release);
        }
        throw error;
      } finally {
        if (flushTimer !== undefined) clearTimeout(flushTimer);
        if (forceTimer !== undefined) clearTimeout(forceTimer);
        if (terminationWatchdog !== undefined) clearTimeout(terminationWatchdog);
        options.signal?.removeEventListener('abort', cancel);
        // A Stop ends everything the run started, the apps a desktop-control `launch` opened
        // included, even when it lands while the final output is saved after the command itself
        // ended (and the forced termination never came).
        if (canceled) delete active.windowsJobCommandImage;
        if (!retainActive) this.releaseActive(executionId, active);
      }
    } finally {
      // A process this run could not end may still hold the pointer: lower only once it closes.
      if (endDesktopControlActivity !== undefined) {
        if (retainedExecutionImage && processClosed !== undefined)
          void processClosed.then(endDesktopControlActivity, endDesktopControlActivity);
        else endDesktopControlActivity();
      }
      if (!retainedExecutionImage) await executionImage.close();
    }
  }

  /** A folder with a Node.js the Windows sandbox can read, or null (see windows-sandbox-tools). */
  private async windowsSandboxTools(
    spec: ExecutionSpec,
    options: RunOptions,
  ): Promise<string | null> {
    const identity = issuedSpecs.get(spec);
    if (
      identity === undefined ||
      options.signal?.aborted ||
      process.platform !== 'win32' ||
      !this.sandboxed ||
      identity.mode === 'full' ||
      identity.mode === 'escalated' ||
      options.desktopControlWorkspaceRoots !== undefined ||
      (spec.argv.length === 1 && spec.argv[0] === '--version')
    )
      return null;
    const roots = [identity.pathGuard.workspacePath, ...identity.workspaceRoots];
    const node = await resolveBareExecutable('node', spec.envDelta)
      .then(async (path) =>
        outsideWorkspaceRoots(path, roots) && outsideWorkspaceRoots(await realpath(path), roots)
          ? path
          : null,
      )
      .catch(() => null);
    // After a stop the copy goes on in the background for the next command.
    let stop = (): void => undefined;
    const stopped = new Promise<null>((resolve) => (stop = () => resolve(null)));
    options.signal?.addEventListener('abort', stop, { once: true });
    if (options.signal?.aborted) stop();
    const directory = await Promise.race([windowsSandboxToolsDirectory(node), stopped]);
    options.signal?.removeEventListener('abort', stop);
    // A command may write in its Workspace, so nothing kept there can be trusted on PATH.
    return directory !== null && outsideWorkspaceRoots(directory, roots) ? directory : null;
  }

  /**
   * `desktopControlWorkspaceRoots` lets macOS start the shipped desktop-control executable from its
   * own path (`prepareExecutionImage` judges that itself); it is passed only for a sandboxed run.
   */
  private async revalidate(
    spec: ExecutionSpec,
    desktopControlWorkspaceRoots?: readonly string[],
  ): Promise<PreparedExecutionImage> {
    const identity = issuedSpecs.get(spec);
    if (!validateExecutionSpec(spec) || identity === undefined)
      throw new CommandRunnerError(
        'EXECUTION_SPEC_INVALID',
        'ExecutionSpec was not sealed by CommandRunner preparation',
      );
    try {
      if (identity.mode === 'sandboxed' && !this.sandboxed)
        throw new Error('Sandboxed command requires the OS sandbox');
      if (
        identity.requireSandboxedSingleLinkGitVersionProbe &&
        (process.platform !== 'win32' ||
          this.sandboxed !== true ||
          desktopControlWorkspaceRoots !== undefined ||
          identity.allowOutboundNetwork !== false ||
          identity.workspaceRoots.length !== 1 ||
          spec.argv.length !== 1 ||
          spec.argv[0] !== '--version' ||
          identity.executable.protectedWindowsInstallation !== true ||
          identity.executable.allowSourceHardlinks !== false ||
          !identity.executable.auxiliaryExecutables?.length)
      )
        throw new Error('Git probe requires the original sandbox and execution identity');
      await revalidatePathGuard(identity.pathGuard);
      if (spec.executionIdentityDigest !== commandExecutionIdentityDigest(identity))
        throw new Error('Approved execution identity changed');
      return await prepareExecutionImage(identity.executable, true, {
        ...(desktopControlWorkspaceRoots === undefined ? {} : { desktopControlWorkspaceRoots }),
        ...(this.sandboxed ? { sandboxedWorkspaceRoots: identity.workspaceRoots } : {}),
        ...(identity.executable.protectedWindowsInstallation
          ? { windowsInstallationWorkspaceRoots: identity.workspaceRoots }
          : {}),
      });
    } catch (error) {
      throw new CommandRunnerError('EXECUTION_IDENTITY_CHANGED', errorMessage(error));
    }
  }

  private signalOwnedTree(
    executionId: string,
    lease: string,
    signal: 'SIGTERM' | 'SIGKILL',
  ): boolean {
    const active = this.active.get(executionId);
    if (active === undefined || active.lease !== lease) return false;
    const leaderAlive = active.child.exitCode === null && active.child.signalCode === null;
    try {
      if (process.platform === 'win32') return false;
      if (!leaderAlive) return this.signalRecordedPosixMembers(active, signal);
      if (!this.posixLeaderSignalIsOwned(active)) return false;
      process.kill(-active.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  private async forceOwnedTree(executionId: string, lease: string): Promise<boolean> {
    const active = this.active.get(executionId);
    if (active === undefined || active.lease !== lease) return false;
    if (active.processStartIdentity === 'pending') {
      await this.forceUnidentifiedProcess(active);
      return true;
    }
    try {
      if (process.platform === 'win32') {
        if (active.windowsJobId !== undefined) return terminateOwnedJob(active.windowsJobId);
        let descendants: readonly Readonly<{ pid: number; processStartIdentity: string }>[];
        try {
          descendants = await (active.windowsOwnedPids ?? captureWindowsProcessTree(active.pid));
        } catch {
          descendants = await captureWindowsProcessTree(active.pid);
        }
        const candidates = [
          ...[...descendants].reverse(),
          { pid: active.pid, processStartIdentity: active.processStartIdentity },
        ];
        const current = await queryWindowsProcesses();
        const targets = candidates.filter(
          (candidate) =>
            current.get(candidate.pid)?.processStartIdentity === candidate.processStartIdentity,
        );
        await Promise.allSettled(targets.map(({ pid }) => runTaskkill(pid, true)));
        await verifyWindowsProcessesExited(targets, 3_000);
        return targets.length > 0;
      }
      const leaderAlive = active.child.exitCode === null && active.child.signalCode === null;
      if (!leaderAlive) return this.signalRecordedPosixMembers(active, 'SIGKILL');
      if (!this.posixLeaderSignalIsOwned(active)) return false;
      process.kill(-active.pid, 'SIGKILL');
      return true;
    } catch (error) {
      if (error instanceof CommandRunnerError) throw error;
      if (process.platform === 'win32')
        throw new CommandRunnerError('PROCESS_TREE_TERMINATION_FAILED', errorMessage(error));
      return false;
    }
  }

  private async drainNaturalPosixTree(executionId: string, lease: string): Promise<void> {
    if (!this.ownedTreeAlive(executionId, lease)) return;
    this.signalOwnedTree(executionId, lease, 'SIGTERM');
    await this.waitForOwnedDescendantsExit(executionId, lease, this.cancelGraceMs);
    await this.forceOwnedTree(executionId, lease);
    if (await this.waitForOwnedTreeExit(executionId, lease, 5_000)) return;
    throw new CommandRunnerError(
      'PROCESS_TREE_TERMINATION_FAILED',
      'Naturally completed command left an owned process group that could not be drained',
    );
  }

  private async waitForOwnedDescendantsExit(
    executionId: string,
    lease: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.ownedPosixGroupHasDescendants(executionId, lease)) {
      if (Date.now() >= deadline) return false;
      await delay(Math.min(20, Math.max(1, deadline - Date.now())));
    }
    return true;
  }

  private ownedPosixGroupHasDescendants(executionId: string, lease: string): boolean {
    const active = this.active.get(executionId);
    if (active === undefined || active.lease !== lease || process.platform === 'win32')
      return false;
    try {
      return readPosixGroupMembers(active.pid).some((pid) => pid !== active.pid);
    } catch {
      // An unverifiable group is treated as still populated; force remains identity-gated.
      return true;
    }
  }

  private posixLeaderSignalIsOwned(active: ActiveProcess): boolean {
    return posixGroupSignalIsAuthorized({
      leaderAlive: true,
      expectedGroupId: active.pid,
      observedGroupId: readPosixProcessGroupId(active.pid),
      expectedStartIdentity: active.processStartIdentity,
      observedStartIdentity: readProcessStartIdentity(active.pid),
    });
  }

  private signalRecordedPosixMembers(
    active: ActiveProcess,
    signal: 'SIGTERM' | 'SIGKILL',
  ): boolean {
    let signaled = false;
    for (const [pid, startIdentity] of active.posixOwnedMembers ?? []) {
      if (
        readPosixProcessGroupId(pid) !== active.pid ||
        readProcessStartIdentity(pid) !== startIdentity
      )
        continue;
      try {
        // Do not enumerate the group between this identity check and the per-PID signal. If the
        // witness disappears, an unrelated reused PGID is never signaled as a group.
        process.kill(pid, signal);
        signaled = true;
      } catch {
        // The verified member exited before the signal; retain ownership and fail closed.
      }
    }
    return signaled;
  }

  private startPosixIdentityMonitor(active: ActiveProcess): void {
    const startedAt = Date.now();
    const capture = async (): Promise<void> => {
      try {
        const members = await readPosixGroupMemberIdentities(active.pid);
        if (members.get(active.pid) !== active.processStartIdentity) return;
        for (const [pid, startIdentity] of members)
          if (pid !== active.pid) active.posixOwnedMembers?.set(pid, startIdentity);
      } catch {
        // Monitoring is advisory. Signal-time identity checks remain fail-closed.
      } finally {
        if (
          active.child.exitCode === null &&
          active.child.signalCode === null &&
          active.posixIdentityMonitor !== undefined
        ) {
          const intervalMs = Date.now() - startedAt < 500 ? 25 : 100;
          active.posixIdentityMonitor = setTimeout(() => void capture(), intervalMs);
          active.posixIdentityMonitor.unref();
        }
      }
    };
    active.posixIdentityMonitor = setTimeout(() => void capture(), 0);
    active.posixIdentityMonitor.unref();
  }

  private async waitForOwnedTreeExit(
    executionId: string,
    lease: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.ownedTreeAlive(executionId, lease)) {
      if (Date.now() >= deadline) return false;
      await delay(Math.min(20, Math.max(1, deadline - Date.now())));
    }
    return true;
  }

  private async terminateKnownAndWait(
    executionId: string,
    lease: string,
    outcome: Promise<unknown>,
  ): Promise<void> {
    await this.forceOwnedTree(executionId, lease);
    await waitWithTimeout(outcome, 5_000, 'Owned process did not close after forced termination');
  }

  private async forceUnidentifiedProcess(active: ActiveProcess): Promise<void> {
    try {
      if (process.platform === 'win32' && active.windowsJobId !== undefined)
        terminateOwnedJob(active.windowsJobId);
      else if (process.platform === 'win32') await runTaskkill(active.pid, true);
      else process.kill(-active.pid, 'SIGKILL');
      await waitWithTimeout(
        active.outcome,
        5_000,
        'Unidentified process did not close after forced termination',
      );
    } catch (error) {
      if (error instanceof CommandRunnerError && error.code === 'PROCESS_TREE_TERMINATION_FAILED')
        throw error;
      throw new CommandRunnerError('PROCESS_TREE_TERMINATION_FAILED', errorMessage(error));
    }
  }

  private retainUntilOutcome(executionId: string, active: ActiveProcess): void {
    const release = (): void => this.releaseActive(executionId, active);
    void active.outcome.then(release, release);
  }

  private async releaseWhenOwnedTreeExits(
    executionId: string,
    active: ActiveProcess,
  ): Promise<void> {
    while (
      this.active.get(executionId) === active &&
      this.ownedTreeAlive(executionId, active.lease)
    )
      await delay(100);
  }

  private releaseActive(executionId: string, active: ActiveProcess): void {
    if (this.active.get(executionId) === active) this.active.delete(executionId);
    if (active.posixIdentityMonitor !== undefined) {
      clearTimeout(active.posixIdentityMonitor);
      delete active.posixIdentityMonitor;
    }
    if (active.windowsJobId !== undefined) {
      if (active.windowsJobCommandImage === undefined) closeOwnedJob(active.windowsJobId);
      else releaseOwnedJob(active.windowsJobId, active.windowsJobCommandImage);
    }
    const executionImage = active.executionImage;
    delete active.executionImage;
    if (executionImage === undefined) active.resolveSettled();
    else void executionImage.close().finally(active.resolveSettled);
  }

  private ownedTreeAlive(executionId: string, lease: string): boolean {
    const active = this.active.get(executionId);
    if (active === undefined || active.lease !== lease) return false;
    if (process.platform === 'win32') return true;
    try {
      process.kill(-active.pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

export function posixGroupIdentityMatches(
  input: Readonly<{
    expectedGroupId: number;
    observedGroupId: number | null;
    expectedStartIdentity: string;
    observedStartIdentity: string;
  }>,
): boolean {
  return (
    input.observedGroupId === input.expectedGroupId &&
    input.observedStartIdentity === input.expectedStartIdentity
  );
}

export function posixGroupSignalIsAuthorized(
  input: Readonly<{
    leaderAlive: boolean;
    expectedGroupId: number;
    observedGroupId: number | null;
    expectedStartIdentity: string;
    observedStartIdentity: string;
  }>,
): boolean {
  return input.leaderAlive && posixGroupIdentityMatches(input);
}

function readPosixProcessGroupId(pid: number): number | null {
  if (process.platform === 'win32') return null;
  try {
    const value = execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1_000,
    }).trim();
    const groupId = Number.parseInt(value, 10);
    return Number.isInteger(groupId) && groupId > 0 ? groupId : null;
  } catch {
    return null;
  }
}

function readPosixGroupMembers(groupId: number): number[] {
  return execFileSync('/bin/ps', ['-axo', 'pid=,pgid='], {
    encoding: 'utf8',
    timeout: 1_000,
  })
    .trim()
    .split('\n')
    .flatMap((line) => {
      const [pidText, groupText] = line.trim().split(/\s+/);
      const pid = Number(pidText);
      return Number(groupText) === groupId && Number.isInteger(pid) && pid > 0 ? [pid] : [];
    });
}

async function readPosixGroupMemberIdentities(groupId: number): Promise<Map<number, string>> {
  const { stdout } = await execFileAsync('/bin/ps', ['-axo', 'pid=,pgid=,lstart='], {
    encoding: 'utf8',
    timeout: 1_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const identities = new Map<number, string>();
  for (const line of stdout.trim().split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match === null || Number(match[2]) !== groupId) continue;
    const pid = Number(match[1]);
    const startIdentity =
      process.platform === 'linux'
        ? readProcessStartIdentity(pid)
        : `${process.platform}:${match[3]?.trim() ?? ''}`;
    if (startIdentity !== 'unavailable' && !startIdentity.startsWith('unsupported:'))
      identities.set(pid, startIdentity);
  }
  return identities;
}

async function captureWindowsProcessTree(
  rootPid: number,
): Promise<readonly Readonly<{ pid: number; processStartIdentity: string }>[]> {
  if (process.platform !== 'win32') return [];
  const processes = await queryWindowsProcesses();
  const descendants: Readonly<{ pid: number; processStartIdentity: string }>[] = [];
  let frontier = [rootPid];
  while (frontier.length > 0) {
    const parents = new Set(frontier);
    const children = [...processes.values()].filter((process) => parents.has(process.parentPid));
    descendants.push(...children);
    frontier = children.map(({ pid }) => pid);
  }
  return descendants;
}

async function runTaskkill(pid: number, force: boolean): Promise<void> {
  const args = ['/PID', String(pid), '/T'];
  if (force) args.push('/F');
  await execFileAsync(join(getTrustedWindowsSystemDirectory(), 'taskkill.exe'), args, {
    shell: false,
    windowsHide: true,
    timeout: 3_000,
  });
}

type WindowsProcessIdentity = Readonly<{
  pid: number;
  parentPid: number;
  processStartIdentity: string;
}>;

async function queryWindowsProcesses(): Promise<ReadonlyMap<number, WindowsProcessIdentity>> {
  if (process.platform !== 'win32') return new Map();
  const script =
    `Get-CimInstance Win32_Process | ForEach-Object { ` +
    `[PSCustomObject]@{pid=[int]$_.ProcessId;parentPid=[int]$_.ParentProcessId;` +
    `identity=('win32:' + $_.CreationDate.ToUniversalTime().Ticks)} } | ConvertTo-Json -Compress`;
  const { stdout } = await execFileAsync(
    join(getTrustedWindowsSystemDirectory(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', timeout: 3_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  if (stdout.trim().length === 0) return new Map();
  const parsed = JSON.parse(stdout) as
    | { pid: number; parentPid: number; identity: string }
    | { pid: number; parentPid: number; identity: string }[];
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return new Map(
    rows.flatMap((row) => {
      if (!Number.isInteger(row.pid) || row.pid <= 0) return [];
      const identity = queryNativeProcessIdentity(row.pid);
      const pid = identity?.pid ?? row.pid;
      const parentPid = identity?.parentPid ?? row.parentPid;
      const processStartIdentity = identity?.startIdentity ?? row.identity;
      if (!Number.isInteger(parentPid) || parentPid < 0 || typeof processStartIdentity !== 'string')
        return [];
      return [[pid, { pid, parentPid, processStartIdentity }] as const];
    }),
  );
}

async function verifyWindowsProcessesExited(
  targets: readonly Readonly<{ pid: number; processStartIdentity: string }>[],
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const current = await queryWindowsProcesses();
    const survivors = targets.filter(
      (target) => current.get(target.pid)?.processStartIdentity === target.processStartIdentity,
    );
    if (survivors.length === 0) return;
    await delay(50);
  }
  throw new CommandRunnerError(
    'PROCESS_TREE_TERMINATION_FAILED',
    'Windows process tree did not terminate before the deadline',
  );
}

function waitForSpawn(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSpawn = (): void => {
      child.off('error', onError);
      resolve();
    };
    const onError = (error: Error): void => {
      child.off('spawn', onSpawn);
      reject(error);
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

function waitForClose(
  child: ChildProcess,
): Promise<{ exitCode: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => {
    child.once('error', (error) => reject(new CommandRunnerError('SPAWN_FAILED', error.message)));
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
  });
}

function waitForPosixCommandOutcome(
  child: ChildProcess,
  expectedNonce: string,
): Readonly<{
  started: Promise<number>;
  outcome: Promise<{ exitCode: number | null; signal: string | null }>;
}> {
  const control = child.stdio[3] as NodeJS.ReadableStream | null | undefined;
  if (control === null || control === undefined)
    return {
      started: Promise.reject(new CommandRunnerError('SPAWN_FAILED', 'Missing POSIX control pipe')),
      outcome: waitForClose(child),
    };
  let resolveStarted: (pid: number) => void = () => undefined;
  let rejectStarted: (error: unknown) => void = () => undefined;
  const started = new Promise<number>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  const outcome = new Promise<{ exitCode: number | null; signal: string | null }>(
    (resolve, reject) => {
      let settled = false;
      let startSettled = false;
      let buffer = '';
      const finish = (outcome: { exitCode: number | null; signal: string | null }): void => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      control.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        if (buffer.length > 64 * 1024 && !settled) {
          settled = true;
          reject(new CommandRunnerError('SPAWN_FAILED', 'POSIX control message exceeded limit'));
          return;
        }
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          try {
            const value = JSON.parse(line) as Partial<{
              nonce: string;
              type: string;
              pid: number;
              status: number;
              exitCode: number | null;
              signal: string | null;
            }>;
            if (value.nonce !== expectedNonce)
              throw new Error('POSIX control message authentication failed');
            if (value.type === 'started' && Number.isInteger(value.pid) && Number(value.pid) > 0) {
              if (!startSettled) {
                startSettled = true;
                resolveStarted(Number(value.pid));
              }
            } else if (value.type === 'spawnError' && typeof value.status === 'number') {
              const spawnError = new CommandRunnerError(
                'SPAWN_FAILED',
                `POSIX target exec failed with status ${value.status}`,
              );
              if (!startSettled) {
                startSettled = true;
                rejectStarted(spawnError);
              }
              settled = true;
              reject(spawnError);
            } else if (
              value.type === 'outcome' &&
              (typeof value.exitCode === 'number' || value.exitCode === null) &&
              (typeof value.signal === 'string' || value.signal === null)
            )
              finish({ exitCode: value.exitCode, signal: value.signal });
            else throw new Error('Malformed POSIX command outcome');
          } catch (error) {
            if (!settled) {
              settled = true;
              reject(new CommandRunnerError('SPAWN_FAILED', errorMessage(error)));
            }
          }
          newline = buffer.indexOf('\n');
        }
      });
      child.once('error', (error) => {
        const spawnError = new CommandRunnerError('SPAWN_FAILED', error.message);
        if (!startSettled) rejectStarted(spawnError);
        if (!settled) reject(spawnError);
      });
      const finishFromSupervisorExit = (exitCode: number | null, signal: string | null): void => {
        if (!startSettled)
          rejectStarted(new CommandRunnerError('SPAWN_FAILED', 'POSIX target did not start'));
        finish({ exitCode, signal });
      };
      // `close` waits for inherited stdout/stderr handles. A hostile target can kill the shell
      // leader while retaining those handles, so use `exit` to begin the owned-group drain.
      child.once('exit', finishFromSupervisorExit);
      child.once('close', finishFromSupervisorExit);
    },
  );
  void started.catch(() => undefined);
  return { started, outcome };
}

function outcomeFromOwnedCancellationSignal(
  outcome: Readonly<{ exitCode: number | null; signal: string | null }>,
  sentSignals: ReadonlySet<'SIGTERM' | 'SIGKILL'>,
): { exitCode: number | null; signal: string | null } {
  // A POSIX shell exposes both explicit exit(128 + N) and signal N as the same status. Preserve
  // high explicit exit codes unless this runner sent the matching cancellation signal itself.
  const matchingSignal =
    outcome.exitCode === 128 + 15 && sentSignals.has('SIGTERM')
      ? 'SIGTERM'
      : outcome.exitCode === 128 + 9 && sentSignals.has('SIGKILL')
        ? 'SIGKILL'
        : undefined;
  return matchingSignal === undefined
    ? { exitCode: outcome.exitCode, signal: outcome.signal }
    : { exitCode: null, signal: matchingSignal };
}

export function waitForOutcomeOrTerminationFailure<T>(
  outcome: Promise<T>,
  terminationFailure: Promise<never>,
): Promise<T> {
  return Promise.race([outcome, terminationFailure]);
}

export function readProcessStartIdentity(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) return 'invalid';
  try {
    if (process.platform === 'linux') {
      const statLine = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = statLine.lastIndexOf(')');
      return `linux:${statLine.slice(close + 2).split(' ')[19] ?? ''}`;
    }
    if (process.platform === 'darwin' || process.platform === 'freebsd')
      return `${process.platform}:${execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 1_000,
      }).trim()}`;
    if (process.platform === 'win32') {
      const nativeIdentity = queryNativeProcessIdentity(pid);
      if (nativeIdentity !== null) return nativeIdentity.startIdentity;
      return `win32:${execFileSync(
        join(getTrustedWindowsSystemDirectory(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        ],
        { encoding: 'utf8', timeout: 3_000, windowsHide: true },
      ).trim()}`;
    }
  } catch {
    return 'unavailable';
  }
  return `unsupported:${pid}`;
}

function buildEnvironment(
  delta: Readonly<Record<string, string>>,
  internal?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const environment = Object.fromEntries([
    ...Object.entries(delta),
    ...Object.entries(internal ?? {}),
  ]);
  if (process.platform === 'linux') {
    for (const key of Object.keys(environment)) {
      if (/^LD_(?:AUDIT|LIBRARY_PATH|PRELOAD)$/u.test(key)) delete environment[key];
    }
  }
  return environment;
}

/**
 * Environment for a Windows command launch. The Job wrapper and the sandbox runner both pass
 * their own environment on to the command, so this is what the command sees.
 *
 * Inside the AppContainer sandbox, Node's realpath-based module resolution walks up to the drive
 * root, so a workspace-relative require() or import fails with EPERM (`lstat 'C:\'`). Only
 * sandboxed launches therefore add --preserve-symlinks, and they drop any other NODE_OPTIONS.
 * Unsandboxed commands keep the approved environment, so pnpm, npm link and monorepo symlink
 * layouts resolve as they do outside Sprint Coder.
 */
export function windowsCommandEnvironment(
  delta: Readonly<Record<string, string>>,
  internal: Readonly<Record<string, string>> | undefined,
  sandboxed: boolean,
): NodeJS.ProcessEnv {
  return buildEnvironment(
    delta,
    sandboxed
      ? {
          ...internal,
          NODE_OPTIONS: sandboxNodeOptions(),
          SPRINT_CODER_SANDBOX_NODE_PIPE_GUARD: '1',
          // npm runs a package's install script through pipes, which today's Node cannot create in
          // the sandbox (Issue #734). In the foreground it shares npm's own output instead.
          npm_config_foreground_scripts: 'true',
        }
      : internal,
  );
}

export function buildControlledEnvironment(
  platform: NodeJS.Platform = process.platform,
  source: Readonly<NodeJS.ProcessEnv> = process.env,
): Readonly<Record<string, string>> {
  const commonAllowed = [
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TMPDIR',
    'TMP',
    'TEMP',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
  ];
  const windowsAllowed = [
    'PATH',
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'PROGRAMW6432',
    'SYSTEMDRIVE',
    'NUMBER_OF_PROCESSORS',
    'PSMODULEPATH',
  ];
  const environment: Record<string, string> = {};
  const sourceByCaseInsensitiveKey = new Map(
    Object.entries(source).map(([key, value]) => [key.toUpperCase(), value]),
  );
  for (const key of platform === 'win32' ? [...commonAllowed, ...windowsAllowed] : commonAllowed) {
    const value =
      platform === 'win32' ? sourceByCaseInsensitiveKey.get(key.toUpperCase()) : source[key];
    if (value !== undefined) environment[key] = value;
  }
  if (platform === 'win32') {
    const systemDirectory =
      process.platform === 'win32' ? getTrustedWindowsSystemDirectory() : 'C:\\Windows\\System32';
    const windowsRoot = windowsPath.dirname(systemDirectory);
    environment['SYSTEMROOT'] = windowsRoot;
    environment['WINDIR'] = windowsRoot;
    environment['COMSPEC'] = windowsPath.join(systemDirectory, 'cmd.exe');
    environment['PATH'] = sanitizedWindowsPath(environment['PATH'], windowsRoot);
    // AppContainer cannot inspect drive-root ancestors while Node resolves a relative entrypoint.
    // Preserve only the main path so workspace scripts and npm can start without granting the
    // sandbox read access to C:\ or the user's profile hierarchy. Never inherit user NODE_OPTIONS.
    // Sandboxed launches add module preservation in windowsCommandEnvironment.
    environment['NODE_OPTIONS'] = '--preserve-symlinks-main';
    const home = environment['HOME'];
    const userProfile = environment['USERPROFILE'];
    if (home === undefined && userProfile !== undefined) environment['HOME'] = userProfile;
    if (userProfile === undefined && home !== undefined) environment['USERPROFILE'] = home;
  } else {
    const searchPath = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
    if (platform === 'darwin') {
      // Do not shadow the system Git with a Homebrew image that native execution cannot seal.
      searchPath.push('/opt/homebrew/bin');
      const home = source['HOME'];
      if (home !== undefined && posixPath.isAbsolute(home)) environment['HOME'] = home;
    }
    environment['PATH'] = searchPath.join(':');
  }
  return environment;
}

function sanitizedWindowsPath(sourcePath: string | undefined, windowsRoot: string): string {
  const candidates = [
    windowsPath.join(windowsRoot, 'System32'),
    windowsRoot,
    ...(sourcePath?.split(';') ?? []),
  ];
  const seen = new Set<string>();
  const accepted: string[] = [];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!/^[a-zA-Z]:[\\/]/u.test(trimmed) || trimmed.includes('\0')) continue;
    const normalizedPath = windowsPath.normalize(trimmed);
    const normalized =
      normalizedPath.length > 3 ? normalizedPath.replace(/[\\/]+$/u, '') : normalizedPath;
    const identity = normalized.toLowerCase();
    if (seen.has(identity)) continue;
    seen.add(identity);
    accepted.push(normalized);
  }
  return accepted.join(';');
}

function splitUtf8(text: string, maxBytes: number): string[] {
  const parts: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character);
    if (currentBytes > 0 && currentBytes + characterBytes > maxBytes) {
      parts.push(current);
      current = '';
      currentBytes = 0;
    }
    current += character;
    currentBytes += characterBytes;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitWithTimeout<T>(outcome: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return Promise.race([
    outcome,
    delay(timeoutMs).then(() => {
      throw new CommandRunnerError('PROCESS_TREE_TERMINATION_FAILED', message);
    }),
  ]);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
