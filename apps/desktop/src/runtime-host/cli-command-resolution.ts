import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ResolvedCliCommand } from './protocol';

export type CliCommandCandidate = Readonly<{
  executable: string;
  source: ResolvedCliCommand['source'];
}>;

export function windowsCliExecutableMissing(
  executable: string,
  unresolvedCommand: string,
): boolean {
  if (process.platform !== 'win32') return false;
  // The standard Windows resolver returns the bare command only when it found no candidate.
  if (executable === unresolvedCommand) return true;
  if (!isAbsolute(executable)) return false;
  try {
    statSync(executable);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

export function environmentValue(
  environment: Readonly<NodeJS.ProcessEnv>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32') return environment[key];
  const matched = Object.keys(environment).find(
    (candidate) => candidate.toLowerCase() === key.toLowerCase(),
  );
  return matched === undefined ? undefined : environment[matched];
}

type ParsedVersion = Readonly<{
  major: number;
  minor: number;
  patch: number;
  prerelease: boolean;
}>;

const SOURCE_PRIORITY: Readonly<Record<ResolvedCliCommand['source'], number>> = {
  explicit: 0,
  'desktop-direct': 1,
  'desktop-versioned': 2,
  'user-local': 3,
  path: 4,
  npm: 5,
  fallback: 6,
};

const COMPATIBILITY_PRIORITY: Readonly<Record<ResolvedCliCommand['compatibility'], number>> = {
  verified: 0,
  compatible: 1,
  untested: 2,
  unsupported: 3,
};

export async function probeCliCommandCandidates(input: {
  kind: 'codex' | 'claude' | 'grok';
  candidates: readonly CliCommandCandidate[];
  environment: Readonly<NodeJS.ProcessEnv>;
  timeoutMs: number;
  deadlineAt?: number;
}): Promise<ResolvedCliCommand | null> {
  return probeFirstCapableCliCommand(input.kind, input.candidates, async (candidate) => {
    const version = await probeVersion(
      input.kind,
      candidate.executable,
      input.environment,
      input.timeoutMs,
      input.deadlineAt,
    );
    if (version === null) return null;
    const capabilities = await probeRequiredCapabilities(
      input.kind,
      candidate.executable,
      input.environment,
      input.timeoutMs,
      input.deadlineAt,
    );
    if (capabilities === null) return null;
    return {
      ...candidate,
      version,
      compatibility: compatibilityFor(input.kind, version),
      capabilities,
    } satisfies ResolvedCliCommand;
  });
}

function isDesktopCandidate({ source }: CliCommandCandidate): boolean {
  return source === 'desktop-direct' || source === 'desktop-versioned';
}

export async function probeFirstCapableCliCommand(
  kind: 'codex' | 'claude' | 'grok',
  candidates: readonly CliCommandCandidate[],
  probe: (candidate: CliCommandCandidate) => Promise<ResolvedCliCommand | null>,
): Promise<ResolvedCliCommand | null> {
  const unique = deduplicateCandidates(candidates);
  const explicit = unique.filter(({ source }) => source === 'explicit');
  const desktop = unique.filter(isDesktopCandidate);
  const userLocal = unique.filter(({ source }) => source === 'user-local');
  const preferred =
    explicit.length > 0
      ? explicit.slice(0, 1)
      : kind === 'codex' && desktop.length > 0
        ? desktop
        : kind === 'claude' && userLocal.length > 0
          ? userLocal.slice(0, 1)
          : unique.slice(0, 1);
  const selected = await probeAndSelect(preferred, probe);
  if (selected !== null || kind !== 'codex' || explicit.length > 0 || desktop.length === 0)
    return selected;
  const fallback = unique.filter((candidate) => !isDesktopCandidate(candidate));
  return probeAndSelect(fallback.slice(0, 1), probe);
}

async function probeAndSelect(
  candidates: readonly CliCommandCandidate[],
  probe: (candidate: CliCommandCandidate) => Promise<ResolvedCliCommand | null>,
): Promise<ResolvedCliCommand | null> {
  const resolved: ResolvedCliCommand[] = [];
  for (const candidate of candidates) {
    const candidateResolution = await probe(candidate);
    if (candidateResolution !== null) resolved.push(candidateResolution);
  }
  return selectResolvedCliCommand(resolved);
}

export function selectResolvedCliCommand(
  candidates: readonly ResolvedCliCommand[],
): ResolvedCliCommand | null {
  return (
    [...candidates]
      .filter(({ compatibility }) => compatibility !== 'unsupported')
      .sort((left, right) => {
        const leftVersion = parseVersion(left.version);
        const rightVersion = parseVersion(right.version);
        // Desktop updates can leave a working copy with an older model catalog behind.
        if (isDesktopCandidate(left) && isDesktopCandidate(right)) {
          const stability =
            Number(left.compatibility === 'untested') - Number(right.compatibility === 'untested');
          if (stability !== 0) return stability;
          if (leftVersion !== null && rightVersion !== null) {
            const version = compareVersion(rightVersion, leftVersion);
            if (version !== 0) return version;
          }
        }
        const source = SOURCE_PRIORITY[left.source] - SOURCE_PRIORITY[right.source];
        if (source !== 0) return source;
        const compatibility =
          COMPATIBILITY_PRIORITY[left.compatibility] - COMPATIBILITY_PRIORITY[right.compatibility];
        if (compatibility !== 0) return compatibility;
        if (leftVersion !== null && rightVersion !== null) {
          const version = compareVersion(rightVersion, leftVersion);
          if (version !== 0) return version;
        }
        return left.executable.localeCompare(right.executable);
      })[0] ?? null
  );
}

export function compatibilityFor(
  kind: 'codex' | 'claude' | 'grok',
  versionText: string,
): ResolvedCliCommand['compatibility'] {
  const version = parseVersion(versionText);
  if (version === null || version.prerelease) return 'untested';
  if (kind === 'grok') {
    if (
      version.major !== 1 ||
      compareVersion(version, { major: 1, minor: 0, patch: 40, prerelease: false }) < 0
    )
      return 'unsupported';
    return 'compatible';
  }
  const verified = kind === 'codex' ? [0, 144, 4] : [2, 1, 218];
  if (
    version.major === verified[0] &&
    version.minor === verified[1] &&
    version.patch === verified[2]
  )
    return 'verified';
  const minimum: ParsedVersion =
    kind === 'codex'
      ? { major: 0, minor: 136, patch: 0, prerelease: false }
      : { major: 2, minor: 1, patch: 170, prerelease: false };
  return compareVersion(version, minimum) >= 0 ? 'compatible' : 'unsupported';
}

function deduplicateCandidates(candidates: readonly CliCommandCandidate[]): CliCommandCandidate[] {
  const seen = new Set<string>();
  const result: CliCommandCandidate[] = [];
  for (const candidate of candidates) {
    const key =
      process.platform === 'win32' ? candidate.executable.toLowerCase() : candidate.executable;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

async function probeVersion(
  kind: 'codex' | 'claude' | 'grok',
  executable: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  timeoutMs: number,
  deadlineAt?: number,
): Promise<string | null> {
  const result = await probeCommand(
    executable,
    ['--version'],
    environment,
    timeoutMs,
    512,
    deadlineAt,
  );
  const version = result?.stdout.trim() ?? '';
  return result?.code === 0 && isSafeCliVersionText(kind, version) ? version : null;
}

export function isSafeCliVersionText(kind: 'codex' | 'claude' | 'grok', version: string): boolean {
  if (version === '' || version.length > 128) return false;
  if (kind === 'grok')
    return /^grok \d+\.\d+\.\d+(?: \([a-f0-9]{7,40}\))?(?: \[stable\])?$/u.test(version);
  const pattern =
    kind === 'codex'
      ? /^(?:codex|codex-cli) v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u
      : /^(?:claude-code )?v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(?: \(Claude Code\))?$/u;
  return pattern.test(version);
}

async function probeRequiredCapabilities(
  kind: 'codex' | 'claude' | 'grok',
  executable: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  timeoutMs: number,
  deadlineAt?: number,
): Promise<string[] | null> {
  if (kind === 'grok') {
    const result = await probeCommand(
      executable,
      ['agent', '--help'],
      environment,
      timeoutMs,
      16 * 1024,
      deadlineAt,
    );
    if (
      result?.code !== 0 ||
      !/\bstdio\b/u.test(result.output) ||
      !result.output.includes('--no-leader') ||
      !result.output.includes('--agent-profile')
    )
      return null;
    return ['version_probe', 'acp', 'agent_profile', 'no_leader'];
  }
  if (kind === 'codex') {
    const result = await probeCommand(
      executable,
      ['app-server', '--help'],
      environment,
      timeoutMs,
      8 * 1024,
      deadlineAt,
    );
    if (result?.code !== 0) return null;
    const capabilities = capabilitiesFromCodexAppServerHelp(result.output);
    return capabilities.length === 3 ? capabilities : null;
  }
  const result = await probeCommand(
    executable,
    ['--help'],
    environment,
    timeoutMs,
    64 * 1024,
    deadlineAt,
  );
  if (result?.code !== 0) return null;
  const capabilities = capabilitiesFromClaudeHelp(result.output);
  return capabilities.length === 6 ? capabilities : null;
}

export function capabilitiesFromCodexAppServerHelp(help: string): string[] {
  const capabilities = ['version_probe', 'app_server'];
  if (/(?:^|\s)--strict-config(?:[=\s,]|$)/mu.test(help)) capabilities.push('strict_config');
  return capabilities;
}

export function capabilitiesFromClaudeHelp(help: string): string[] {
  const required = [
    ['--output-format', 'stream_json'],
    ['--include-partial-messages', 'partial_messages'],
    ['--strict-mcp-config', 'strict_mcp_config'],
    ['--safe-mode', 'safe_mode'],
    ['--no-session-persistence', 'no_session_persistence'],
  ] as const;
  return [
    'version_probe',
    ...required
      .filter(([flag]) => new RegExp(`(?:^|\\s)${flag}(?:[=\\s,]|$)`, 'mu').test(help))
      .map(([, capability]) => capability),
  ];
}

function probeCommand(
  executable: string,
  args: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv>,
  timeoutMs: number,
  outputLimit: number,
  deadlineAt?: number,
): Promise<{ code: number | null; output: string; stdout: string } | null> {
  const remainingMs =
    deadlineAt === undefined ? timeoutMs : Math.min(timeoutMs, deadlineAt - Date.now());
  if (remainingMs <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    const stdoutChunks: Buffer[] = [];
    let outputBytes = 0;
    let child;
    try {
      child = spawn(executable, args, {
        env: { ...environment },
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null);
    }, remainingMs);
    timer.unref?.();
    const finish = (
      value: { code: number | null; output: string; stdout: string } | null,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const collect = (chunk: Buffer, stdout: boolean): void => {
      if (outputBytes >= outputLimit) return;
      const accepted = chunk.subarray(0, outputLimit - outputBytes);
      chunks.push(accepted);
      if (stdout) stdoutChunks.push(accepted);
      outputBytes += accepted.byteLength;
    };
    child.stdout.on('data', (chunk: Buffer) => collect(chunk, true));
    child.stderr.on('data', (chunk: Buffer) => collect(chunk, false));
    child.once('error', () => finish(null));
    child.once('exit', (code) => {
      finish({
        code,
        output: Buffer.concat(chunks).toString('utf8'),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      });
    });
  });
}

function parseVersion(value: string): ParsedVersion | null {
  const match = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)([-+][0-9A-Za-z.-]+)?(?:\s|$)/u.exec(value);
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  return { major, minor, patch, prerelease: match[4]?.startsWith('-') === true };
}

function compareVersion(left: ParsedVersion, right: ParsedVersion): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}
