import { execFile, execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type SafeGitResult = Readonly<{ stdout: string; stderr: string }>;

export type SafeGitExec = (
  file: string,
  args: readonly string[],
  options: Readonly<{
    env: NodeJS.ProcessEnv;
    timeout?: number;
    maxBuffer?: number;
    input?: string;
  }>,
) => Promise<SafeGitResult>;

type SafeGitOptions = Readonly<{
  timeout: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  input?: string;
  respectHostExcludes?: boolean;
}>;

export const MAX_SAFE_GIT_INPUT_BYTES = 1_048_576;
const INPUT_LIMIT_ERROR = 'Git input exceeds the maximum byte length';
const boundedInput = (input: string | undefined) =>
  input === undefined || Buffer.byteLength(input, 'utf8') <= MAX_SAFE_GIT_INPUT_BYTES;

const FILTER_CONFIG_KEY = /^filter\.(.+)\.(?:clean|smudge|process|required)$/iu;
const MERGE_DRIVER_CONFIG_KEY = /^merge\.(.+)\.driver$/iu;
const SAFE_CONFIG_SUBSECTION = /^[a-zA-Z0-9._-]+$/u;
const CONFIG_LIST_ARGS = ['config', '--no-includes', '--name-only', '--list'] as const;
const AUTOCRLF_CONFIG_ARGS = [
  'config',
  '--no-includes',
  '--show-scope',
  '--null',
  '--type=bool-or-str',
  '--get-all',
  'core.autocrlf',
] as const;
type Autocrlf = 'true' | 'false' | 'input';
const AUTOCRLF_CONFIG_ERROR = 'Unable to read Git line-ending configuration';
const ALLOWED_COMMANDS = new Set([
  'add',
  'branch',
  'cherry-pick',
  'commit',
  'diff',
  'hash-object',
  'ls-files',
  'merge-base',
  'merge-tree',
  'reset',
  'rev-list',
  'rev-parse',
  'show',
  'status',
  'worktree',
]);

export function safeGitEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  _platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (source['PATH'] !== undefined) env['PATH'] = source['PATH'];
  if (source['HOME'] !== undefined) env['HOME'] = source['HOME'];
  if (source['SYSTEMROOT'] !== undefined) env['SYSTEMROOT'] = source['SYSTEMROOT'];
  // Git's documented null-config path also works in Git for Windows. Newer Windows
  // Git for Windows versions reject NUL as a config filename before any command runs.
  const nullConfig = '/dev/null';
  env['GIT_CONFIG_GLOBAL'] = nullConfig;
  env['GIT_CONFIG_SYSTEM'] = nullConfig;
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_OPTIONAL_LOCKS'] = '0';
  env['GIT_ATTR_NOSYSTEM'] = '1';
  env['GIT_PAGER'] = 'cat';
  env['PAGER'] = 'cat';
  env['LC_ALL'] = 'C';
  return env;
}

export function safeGitInvocationArgs(
  cwd: string,
  command: readonly string[],
  localConfigNames: string,
): string[] {
  const filterDrivers = new Set<string>();
  for (const key of localConfigNames.split(/\r?\n/u)) {
    const normalized = key.trim();
    if (normalized === 'include.path' || /^includeif\..+\.path$/iu.test(normalized))
      throw new Error('Repository-local Git config includes are not allowed');
    if (MERGE_DRIVER_CONFIG_KEY.test(normalized))
      throw new Error('Repository-local Git merge drivers are not allowed');
    const match = FILTER_CONFIG_KEY.exec(normalized);
    if (match?.[1] !== undefined && match[1] !== '') {
      if (!SAFE_CONFIG_SUBSECTION.test(match[1]))
        throw new Error('Repository-local Git filter name is unsafe');
      filterDrivers.add(match[1]);
    }
  }
  const filterOverrides = [...filterDrivers]
    .sort()
    .flatMap((driver) => [
      '-c',
      `filter.${driver}.clean=`,
      '-c',
      `filter.${driver}.smudge=`,
      '-c',
      `filter.${driver}.process=`,
      '-c',
      `filter.${driver}.required=false`,
    ]);
  return [
    '--no-pager',
    '--no-replace-objects',
    ...(process.platform === 'win32' ? ['-c', 'core.protectNTFS=true'] : []),
    ...(process.platform === 'darwin' ? ['-c', 'core.protectHFS=true'] : []),
    '-c',
    'core.hooksPath=',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.pager=cat',
    '-c',
    'core.attributesFile=',
    '-c',
    'submodule.recurse=false',
    '-c',
    'checkout.recurseSubmodules=false',
    '-c',
    'pager.status=false',
    '-c',
    'pager.diff=false',
    '-c',
    'diff.external=',
    '-c',
    'interactive.diffFilter=',
    '-c',
    'commit.gpgSign=false',
    '-c',
    'tag.gpgSign=false',
    ...filterOverrides,
    '-C',
    cwd,
    ...hardenGitCommand(command),
  ];
}

export async function safeGitExec(
  exec: SafeGitExec,
  cwd: string,
  command: readonly string[],
  options: SafeGitOptions,
): Promise<SafeGitResult> {
  if (!boundedInput(options.input)) throw new Error(INPUT_LIMIT_ERROR);
  const env = safeGitEnvironment(options.env);
  const config = await exec('git', configProbeArgs(cwd), { env, timeout: options.timeout });
  const args = safeGitInvocationArgs(cwd, command, config.stdout);
  // A private index must respect the user's ignore file without inheriting
  // executable host configuration. Query only its resolved path.
  if (options.respectHostExcludes) {
    const probe = autocrlfProbeOptions(options);
    const { stdout } = await exec(
      'git',
      configProbeArgs(cwd, [
        'config',
        '--null',
        '--path',
        '--default=',
        '--get',
        'core.excludesFile',
      ]),
      { ...probe, maxBuffer: 64 * 1024 },
    );
    if (
      !stdout.endsWith('\0') ||
      stdout.indexOf('\0') !== stdout.length - 1 ||
      stdout.includes('\uFFFD')
    )
      throw new Error('Invalid Git excludes path');
    const xdg = probe.env['XDG_CONFIG_HOME'];
    const excludes = stdout.slice(0, -1) || (xdg ? join(xdg, 'git', 'ignore') : '');
    if (excludes) args.unshift('-c', 'core.excludesFile=' + excludes);
  }
  const autocrlf = await exec(
    'git',
    configProbeArgs(cwd, AUTOCRLF_CONFIG_ARGS),
    autocrlfProbeOptions(options),
  ).then(
    ({ stdout }) => hostAutocrlfConfig(stdout),
    () => null,
  );
  if (autocrlf === null) throw new Error(AUTOCRLF_CONFIG_ERROR);
  const isolated = createAutocrlfEnvironment(env, autocrlf);
  if (isolated === null) throw new Error(AUTOCRLF_CONFIG_ERROR);
  try {
    return await exec('git', args, {
      env: isolated.env,
      timeout: options.timeout,
      // Only a caller that reads a long listing widens the default buffer.
      ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
      ...(options.input === undefined ? {} : { input: options.input }),
    });
  } finally {
    isolated.dispose();
  }
}

export function safeGitExecFileSync(
  cwd: string,
  command: readonly string[],
  options: SafeGitOptions,
): string {
  if (!boundedInput(options.input)) throw new Error(INPUT_LIMIT_ERROR);
  const env = safeGitEnvironment(options.env);
  const common = {
    encoding: 'utf8' as const,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    windowsHide: true,
    env,
  };
  const config = execFileSync('git', configProbeArgs(cwd), common);
  const args = safeGitInvocationArgs(cwd, command, config);
  let autocrlf: Autocrlf | null;
  try {
    autocrlf = hostAutocrlfConfig(
      execFileSync('git', configProbeArgs(cwd, AUTOCRLF_CONFIG_ARGS), {
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
        ...autocrlfProbeOptions(options),
      }),
    );
  } catch {
    throw new Error(AUTOCRLF_CONFIG_ERROR);
  }
  if (autocrlf === null) throw new Error(AUTOCRLF_CONFIG_ERROR);
  const isolated = createAutocrlfEnvironment(env, autocrlf);
  if (isolated === null) throw new Error(AUTOCRLF_CONFIG_ERROR);
  try {
    return execFileSync('git', args, { ...common, env: isolated.env, input: options.input });
  } finally {
    isolated.dispose();
  }
}

export function safeGitSpawnSync(
  cwd: string,
  command: readonly string[],
  options: SafeGitOptions,
): SpawnSyncReturns<string> | null {
  if (!boundedInput(options.input)) return null;
  const env = safeGitEnvironment(options.env);
  const common = {
    encoding: 'utf8' as const,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    windowsHide: true,
    env,
  };
  const config = spawnSync('git', configProbeArgs(cwd), common);
  if (config.error !== undefined || config.status !== 0) return null;
  const args = safeGitInvocationArgs(cwd, command, config.stdout);
  const policy = spawnSync('git', configProbeArgs(cwd, AUTOCRLF_CONFIG_ARGS), {
    encoding: 'utf8',
    windowsHide: true,
    ...autocrlfProbeOptions(options),
  });
  if (policy.error !== undefined || policy.status !== 0) return null;
  const autocrlf = hostAutocrlfConfig(policy.stdout);
  if (autocrlf === null) return null;
  const isolated = createAutocrlfEnvironment(env, autocrlf);
  if (isolated === null) return null;
  try {
    return spawnSync('git', args, { ...common, env: isolated.env, input: options.input });
  } finally {
    isolated.dispose();
  }
}

/** Process adapter for already guarded invocations; both async callers share stdin ownership. */
export const gitExecFile: SafeGitExec = (file, args, invocationOptions) =>
  new Promise((resolve, reject) => {
    let inputError: Error | null = null;
    let inputFinished = invocationOptions.input === undefined;
    let completed: { error: Error | null; stdout: string; stderr: string } | undefined;
    let settled = false;
    const finish = () => {
      if (settled || !inputFinished || completed === undefined) return;
      settled = true;
      const error = completed.error ?? inputError;
      if (error !== null) {
        // Callers can classify a Git failure without adding subprocess output to structured logs.
        if (!('stderr' in error))
          Object.defineProperty(error, 'stderr', { value: completed.stderr });
        reject(error);
      } else resolve({ stdout: completed.stdout, stderr: completed.stderr });
    };
    const child = execFile(
      file,
      args as string[],
      {
        env: invocationOptions.env,
        timeout: invocationOptions.timeout,
        ...(invocationOptions.maxBuffer === undefined
          ? {}
          : { maxBuffer: invocationOptions.maxBuffer }),
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        completed = { error, stdout: stdout.toString(), stderr: stderr.toString() };
        finish();
      },
    );
    if (invocationOptions.input !== undefined) {
      const failInput = (error: Error) => {
        inputError ??= error;
        inputFinished = true;
        if (!child.killed) child.kill();
        // The execFile callback owns process completion. Do not dispose the temporary
        // config or start fallback while the child is still using its input/config.
        finish();
      };
      if (child.stdin === null) failInput(new Error('Unable to send Git input'));
      else {
        child.stdin.on('error', failInput);
        try {
          child.stdin.end(invocationOptions.input, (error?: Error | null) => {
            if (error) failInput(error);
            else {
              inputFinished = true;
              finish();
            }
          });
        } catch (error) {
          failInput(error instanceof Error ? error : new Error('Unable to send Git input'));
        }
      }
    }
  });

export function safeGitExecFile(
  cwd: string,
  command: readonly string[],
  options: SafeGitOptions,
): Promise<string | null> {
  return safeGitExec(gitExecFile, cwd, command, options).then(
    ({ stdout }) => stdout,
    () => null,
  );
}

// Read only the conversion policy from host configuration. Actual Git commands still use
// the isolated environment; hooks, filters and other host settings never cross this boundary.
function autocrlfProbeOptions(options: SafeGitOptions) {
  const source = options.env ?? process.env;
  const env = safeGitEnvironment(source);
  delete env['GIT_CONFIG_GLOBAL'];
  delete env['GIT_CONFIG_SYSTEM'];
  // Git for Windows derives HOME from these when HOME is absent. XDG may name a user config
  // elsewhere on any OS. Preserve locations only, never environment-injected Git config.
  for (const key of ['XDG_CONFIG_HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH'])
    if (source[key] !== undefined) env[key] = source[key];
  return { env, timeout: options.timeout, maxBuffer: 1_024 };
}

function hostAutocrlfConfig(output: string): Autocrlf | null {
  const fields = output.toLowerCase().split('\0');
  if (fields.pop() !== '' || fields.length % 2 !== 0) return null;
  // --get-all has no --default. A probe-only command value guarantees a result, but must
  // never become the host policy or reach a child Git as an inherited command override.
  if (fields.at(-2) !== 'command' || fields.at(-1) !== 'false') return null;
  let policy: Autocrlf = 'false';
  for (let index = 0; index < fields.length; index += 2) {
    const scope = fields[index];
    const value = fields[index + 1];
    if (value !== 'true' && value !== 'false' && value !== 'input') return null;
    if (scope === 'system' || scope === 'global') policy = value;
    else if (scope !== 'local' && scope !== 'worktree' && scope !== 'command') return null;
  }
  return policy;
}

function createAutocrlfEnvironment(env: NodeJS.ProcessEnv, policy: Autocrlf) {
  let directory: string | undefined;
  const dispose = () => {
    if (directory === undefined) return;
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // This private file holds only an enum. Cleanup must not replace the result of a
      // completed commit or other mutating command with a transient filesystem error.
    }
  };
  try {
    directory = mkdtempSync(join(tmpdir(), 'sprint-coder-git-config-'));
    const config = join(directory, 'config');
    // A low-priority host fallback lets every repository, including submodules, apply its
    // own local/worktree policy. Only this enum crosses from host configuration.
    writeFileSync(config, `[core]\n autocrlf = ${policy}\n`, { flag: 'wx', mode: 0o600 });
    return { env: { ...env, GIT_CONFIG_GLOBAL: config }, dispose };
  } catch {
    dispose();
    return null;
  }
}

function configProbeArgs(cwd: string, query: readonly string[] = CONFIG_LIST_ARGS): string[] {
  return [
    '--no-pager',
    '-c',
    'core.hooksPath=',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.pager=cat',
    '-c',
    'core.attributesFile=',
    ...(query === AUTOCRLF_CONFIG_ARGS ? ['-c', 'core.autocrlf=false'] : []),
    '-C',
    cwd,
    ...query,
  ];
}

function hardenGitCommand(command: readonly string[]): string[] {
  // The only additional operations needed for Team's private workspace snapshots.
  if (
    command.length === 5 &&
    command[0] === 'update-index' &&
    command[1] === '--add' &&
    command[2] === '--remove' &&
    command[3] === '-z' &&
    command[4] === '--stdin'
  )
    return [...command];
  if (command.length === 2 && command[0] === 'init' && command[1] === '--template=')
    return [...command];
  if (
    command.length === 3 &&
    command[0] === 'apply' &&
    command[1] === '--index' &&
    command[2] === '-'
  )
    return [...command];
  const commandIndex = gitCommandIndex(command);
  const name = command[commandIndex];
  if (name === undefined) throw new Error('Git command is required');
  if (!ALLOWED_COMMANDS.has(name)) throw new Error(`Git command is not allowed: ${name}`);
  const prefix = command.slice(0, commandIndex);
  const rest = command.slice(commandIndex + 1);
  if (name === 'diff')
    return [
      ...prefix,
      name,
      '--no-ext-diff',
      '--no-textconv',
      ...without(rest, '--no-ext-diff', '--no-textconv'),
    ];
  if (name === 'show')
    return [
      ...prefix,
      name,
      '--no-ext-diff',
      '--no-textconv',
      ...without(rest, '--no-ext-diff', '--no-textconv'),
    ];
  if (name === 'hash-object')
    return [...prefix, name, '--no-filters', ...without(rest, '--no-filters')];
  if (name === 'commit')
    return [
      ...prefix,
      name,
      '--no-verify',
      '--no-gpg-sign',
      ...without(rest, '--no-verify', '--no-gpg-sign'),
    ];
  if (name === 'cherry-pick' && !rest.includes('--abort'))
    return [
      ...prefix,
      name,
      '--no-gpg-sign',
      '--no-edit',
      ...without(rest, '--no-gpg-sign', '--no-edit'),
    ];
  return [...prefix, name, ...rest];
}

function gitCommandIndex(command: readonly string[]): number {
  let index = 0;
  while (command[index] === '-c') {
    if (command[index + 1] === undefined) throw new Error('Git -c requires a value');
    index += 2;
  }
  return index;
}

function without(values: readonly string[], ...blocked: readonly string[]): string[] {
  const blockedSet = new Set(blocked);
  return values.filter((value) => !blockedSet.has(value));
}
