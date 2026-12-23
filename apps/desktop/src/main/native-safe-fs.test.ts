import {
  appendFile,
  chmod,
  lstat,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadNativeSafeFs,
  nativeSafeFsAddonLocation,
  nativeSafeFsAddonPath,
  nativeWorkspaceEditSupport,
  prepareNativeSafeFsLockDirectory,
  resolveNativeSafeFsAddonLocation,
} from './native-safe-fs';
import type {
  NativeSafeFs,
  NativeSafeFsError,
  NativeSafeFsOpenInput,
  NativeSafeFsSession,
} from './native-safe-fs';
import {
  createNativeMutationIntentSeed,
  createNativeMutationIntentSnapshot,
  transitionNativeMutationIntent,
  type NativeMutationEffectObservation,
  type NativeMutationEndpointExpectation,
  type NativeMutationIntentKind,
  type NativeMutationIntentSnapshot,
  type NativeMutationRevision,
} from './native-mutation-intent';

const cleanup: string[] = [];
const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

async function childOpenOutcome(addonPath: string, input: NativeSafeFsOpenInput): Promise<string> {
  const source = [
    'const addon = require(process.argv[1]);',
    'addon.openSession(JSON.parse(process.argv[2]))',
    "  .then((session) => addon.closeSession(session.id).then(() => process.stdout.write('OPENED')))",
    '  .catch((error) => { process.stdout.write(String(error.code)); process.exitCode = 17; });',
  ].join('\n');
  try {
    const result = await execFileAsync(process.execPath, [
      '-e',
      source,
      addonPath,
      JSON.stringify(input),
    ]);
    return result.stdout;
  } catch (error) {
    return String((error as { stdout?: string }).stdout ?? 'CHILD_FAILED');
  }
}

async function childDirectoryCrash(input: {
  addonPath: string;
  session: NativeSafeFsOpenInput;
  method: 'createDirectory' | 'removeDirectory' | 'cleanupDirectoryRemoval';
  payload: Record<string, unknown>;
  point: string;
}): Promise<number> {
  const source = [
    'const addon = require(process.argv[1]);',
    'addon.openSession(JSON.parse(process.argv[2])).then((session) => {',
    '  const payload = JSON.parse(process.argv[4]);',
    '  addon[process.argv[3]]({ ...payload, sessionId: session.id });',
    '  process.exit(99);',
    '});',
  ].join('\n');
  try {
    await execFileAsync(
      process.execPath,
      [
        '-e',
        source,
        input.addonPath,
        JSON.stringify(input.session),
        input.method,
        JSON.stringify(input.payload),
      ],
      { env: { ...process.env, SPRINT_CODER_NATIVE_SAFE_FS_CRASH_POINT: input.point } },
    );
    return 0;
  } catch (error) {
    return (error as { code?: number }).code ?? -1;
  }
}

async function childDirectoryOutcome(input: {
  addonPath: string;
  session: NativeSafeFsOpenInput;
  payload: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const source = [
    'const addon = require(process.argv[1]);',
    'addon.openSession(JSON.parse(process.argv[2])).then((session) => {',
    '  try { addon.createDirectory({ ...JSON.parse(process.argv[3]), sessionId: session.id });',
    "    process.stdout.write('CREATED');",
    '  } catch (error) { process.stdout.write(String(error.code)); }',
    '});',
  ].join('\n');
  const result = await execFileAsync(
    process.execPath,
    ['-e', source, input.addonPath, JSON.stringify(input.session), JSON.stringify(input.payload)],
    { env: { ...process.env, ...input.env } },
  );
  return result.stdout;
}

async function childDirectoryCleanupOutcome(input: {
  addonPath: string;
  session: NativeSafeFsOpenInput;
  payload: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const source = [
    'const addon = require(process.argv[1]);',
    'addon.openSession(JSON.parse(process.argv[2])).then((session) => {',
    '  try { addon.cleanupDirectoryRemoval({ ...JSON.parse(process.argv[3]), sessionId: session.id });',
    "    process.stdout.write('COMPLETED');",
    '  } catch (error) { process.stdout.write(String(error.code)); }',
    '});',
  ].join('\n');
  const result = await execFileAsync(
    process.execPath,
    ['-e', source, input.addonPath, JSON.stringify(input.session), JSON.stringify(input.payload)],
    { env: { ...process.env, ...input.env } },
  );
  return result.stdout;
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sprint-coder-native-safe-fs-')));
  cleanup.push(root);
  const workspace = join(root, 'workspace');
  const locks = join(root, 'locks');
  await mkdir(workspace);
  await mkdir(locks);
  await chmod(locks, 0o700);
  const stats = await lstat(workspace, { bigint: true });
  return {
    root,
    rootId: 'root-a',
    workspace,
    workspacePath: workspace,
    locks,
    rootDev: stats.dev.toString(),
    rootIno: stats.ino.toString(),
    workspaceKey: randomBytes(32).toString('hex'),
    lockDirectoryPath: locks,
  };
}

function fixtureBoundary(
  input: { lockDirectoryPath: string },
  addonPath = nativeSafeFsAddonPath(),
) {
  return loadNativeSafeFs({ addonPath, lockDirectoryPath: input.lockDirectoryPath });
}

function nativeSafeFsTestAddonPath(): string {
  return join(nativeSafeFsAddonPath(), '..', 'sprint_coder_native_safe_fs_test.node');
}

type NativeTestControl = Readonly<{
  configureTestControl(token: string): void;
  armTestControl(input: { token: string; point: string; failure: string }): void;
  testControlState(token: string): {
    armed: boolean;
    reached: boolean;
    hitCount: number;
    point: string;
  };
  releaseTestControl(token: string): void;
}>;

let configuredNativeTestControl: { control: NativeTestControl; token: string } | null = null;

function nativeTestControl(): { control: NativeTestControl; token: string } {
  if (configuredNativeTestControl !== null) return configuredNativeTestControl;
  const control = require(nativeSafeFsTestAddonPath()) as NativeTestControl;
  const token = randomBytes(32).toString('hex');
  control.configureTestControl(token);
  configuredNativeTestControl = { control, token };
  return configuredNativeTestControl;
}

async function waitForTestBarrier(control: NativeTestControl, token: string): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    if (control.testControlState(token).reached) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('NativeSafeFs test barrier was not reached');
}

type MutationTestBoundary = NativeSafeFs &
  Readonly<{
    observeIntent(
      session: NativeSafeFsSession,
      intent: NativeMutationIntentSnapshot,
    ): Promise<NativeMutationEffectObservation>;
    stageIntentArtifact(
      session: NativeSafeFsSession,
      intent: NativeMutationIntentSnapshot,
      bytes: Buffer,
    ): Promise<NativeMutationRevision>;
    applyIntentEffect(
      session: NativeSafeFsSession,
      intent: NativeMutationIntentSnapshot,
    ): Promise<NativeMutationEffectObservation>;
    cleanupIntentAuxiliary(
      session: NativeSafeFsSession,
      intent: NativeMutationIntentSnapshot,
    ): Promise<Readonly<{ state: 'absent' }>>;
    preflightIntentEffect(
      session: NativeSafeFsSession,
      seed: NativeMutationIntentSnapshot,
    ): Promise<Readonly<{ allowed: true } | { allowed: false; reason: string }>>;
  }>;

function mutationBoundary(boundary: NativeSafeFs): MutationTestBoundary {
  return boundary as MutationTestBoundary;
}

async function revision(path: string): Promise<NativeMutationRevision> {
  const stats = await lstat(path, { bigint: true });
  const bytes = await readFile(path);
  const mode = Number(stats.mode);
  const nlink = Number(stats.nlink);
  const identityDigest = createHash('sha256')
    .update(
      JSON.stringify([
        'native-file-identity-v1',
        stats.dev.toString(),
        stats.ino.toString(),
        mode,
        nlink,
        'file',
      ]),
    )
    .digest('hex');
  return Object.freeze({
    state: 'present',
    identityDigest,
    contentHash: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.byteLength,
    mode,
    nlink: 1,
  });
}

function nativeIntent(input: {
  session: NativeSafeFsSession;
  kind: NativeMutationIntentKind;
  sourceSegments: readonly string[];
  destinationSegments?: readonly string[] | null;
  expectedSource: NativeMutationEndpointExpectation;
  artifactBytes?: Buffer;
  id?: string;
  nonce?: string;
}): NativeMutationIntentSnapshot {
  const artifactBytes = input.artifactBytes ?? null;
  const expectedMode =
    input.kind === 'add'
      ? 0o100600
      : input.expectedSource.state === 'present' && input.expectedSource.entryKind !== 'directory'
        ? input.expectedSource.mode
        : 0o100600;
  return createNativeMutationIntentSnapshot(
    createNativeMutationIntentSeed({
      id: input.id ?? `intent-${input.kind}`,
      sagaId: 'saga-native-safe-fs',
      ordinal: 1,
      direction: 'forward',
      kind: input.kind,
      operationDigest: '1'.repeat(64),
      workspaceKey: input.session.workspaceKey,
      rootIdentityDigest: '2'.repeat(64),
      policyEpoch: 1,
      leaseFence: input.session.fence,
      nativeSessionId: input.session.id,
      sourceSegments: input.sourceSegments,
      destinationSegments: input.destinationSegments ?? null,
      expectedSource: input.expectedSource,
      expectedDestination: { state: 'absent' },
      artifact:
        artifactBytes === null
          ? null
          : {
              artifactId: 'artifact-native-safe-fs',
              contentHash: createHash('sha256').update(artifactBytes).digest('hex'),
              size: artifactBytes.byteLength,
              expectedMode,
            },
      createdAt: '2026-07-23T00:00:00.000Z',
    }),
    input.nonce ?? 'a'.repeat(32),
  );
}

async function stageNativeIntent(
  boundary: MutationTestBoundary,
  session: NativeSafeFsSession,
  intent: NativeMutationIntentSnapshot,
  bytes: Buffer,
): Promise<NativeMutationIntentSnapshot> {
  const pending = transitionNativeMutationIntent(intent, { state: 'aux_pending' });
  const auxObservation = await boundary.stageIntentArtifact(session, pending, bytes);
  return transitionNativeMutationIntent(pending, { state: 'aux_observed', auxObservation });
}

/**
 * The environment for a Windows PowerShell 5.1 child. A PSModulePath inherited from a PowerShell 7
 * parent (a CI step, a pwsh terminal) points 5.1 at modules it cannot load, so Get-Acl and Set-Acl
 * fail with CouldNotAutoloadMatchingModule; without it, 5.1 uses its own module path.
 */
function windowsPowerShellEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  return env;
}

/**
 * Windows only: reads (and optionally first replaces) a file's DACL as SDDL, `D:` part only.
 * `owner-only` protects the DACL and grants the current user alone; `null` installs a NULL DACL;
 * any other value is an SDDL access section in which `{user}` stands for the current user's SID.
 */
async function windowsDacl(path: string, replace?: string): Promise<string> {
  const script = [
    '$path = $env:SPRINT_CODER_DACL_PATH',
    '$acl = Get-Acl -LiteralPath $path',
    "if ($env:SPRINT_CODER_DACL_REPLACE -eq 'owner-only') {",
    '  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '  $acl.SetSecurityDescriptorSddlForm("D:P(A;;FA;;;$user)", "Access")',
    '  Set-Acl -LiteralPath $path -AclObject $acl',
    "} elseif ($env:SPRINT_CODER_DACL_REPLACE -eq 'null') {",
    "  $acl.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL', 'Access')",
    '  Set-Acl -LiteralPath $path -AclObject $acl',
    '} elseif ($env:SPRINT_CODER_DACL_REPLACE) {',
    '  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    "  $sddl = $env:SPRINT_CODER_DACL_REPLACE.Replace('{user}', $user)",
    '  $acl.SetSecurityDescriptorSddlForm($sddl, "Access")',
    '  Set-Acl -LiteralPath $path -AclObject $acl',
    '}',
    '(Get-Acl -LiteralPath $path).GetSecurityDescriptorSddlForm("Access")',
  ].join('\n');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], {
    env: windowsPowerShellEnv({
      SPRINT_CODER_DACL_PATH: path,
      SPRINT_CODER_DACL_REPLACE: replace ?? '',
    }),
  });
  return stdout.trim();
}

/** One DACL entry: `flags` without INHERITED_ACE, which `inherited` carries. */
type WindowsAce = { type: string; flags: number; inherited: boolean; mask: number; sid: string };

/**
 * A DACL as what grants access: whether it is protected and its entries (null for a NULL DACL).
 * The other control flags, such as SE_DACL_AUTO_INHERITED (`AI`), are left out: whether they are
 * set depends on how the descriptor was written, not on who can access the file.
 */
type WindowsAccess = { protected: boolean; entries: WindowsAce[] | null };

type WindowsParsedDacl = WindowsAccess & { user: string };

/**
 * Windows only: parses a DACL's SDDL with every SID resolved to its `S-` form, next to the current
 * user's SID. SDDL renders well-known SIDs as aliases (the built-in Administrator a CI job runs as
 * is `LA`), so tests compare these SIDs instead of matching the SDDL text.
 */
async function windowsParsedDacl(sddl: string): Promise<WindowsParsedDacl> {
  const script = [
    '$protected = $false',
    '$entries = $null',
    'if ($env:SPRINT_CODER_DACL_SDDL) {',
    '  $sd = New-Object Security.AccessControl.RawSecurityDescriptor ($env:SPRINT_CODER_DACL_SDDL)',
    '  $flag = [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected',
    '  $protected = ($sd.ControlFlags -band $flag) -ne 0',
    '  if ($null -ne $sd.DiscretionaryAcl) {',
    '    $entries = @(foreach ($ace in $sd.DiscretionaryAcl) {',
    '      $aceFlags = [int]$ace.AceFlags',
    '      [ordered]@{ type = $ace.AceType.ToString(); flags = $aceFlags -band 0xEF;',
    '        inherited = ($aceFlags -band 0x10) -ne 0; mask = $ace.AccessMask;',
    '        sid = $ace.SecurityIdentifier.Value }',
    '    })',
    '  }',
    '}',
    'ConvertTo-Json -Compress -Depth 4 -InputObject ([ordered]@{',
    '  protected = $protected; entries = $entries;',
    '  user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value })',
  ].join('\n');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], {
    env: windowsPowerShellEnv({ SPRINT_CODER_DACL_SDDL: sddl }),
  });
  return JSON.parse(stdout) as WindowsParsedDacl;
}

/** Windows only: `windowsDacl`, returned as the access it grants (see `WindowsAccess`). */
async function windowsAccess(path: string, replace?: string): Promise<WindowsAccess> {
  const { user: _user, ...access } = await windowsParsedDacl(await windowsDacl(path, replace));
  return access;
}

/**
 * Windows only: writes a DACL exactly as given. Get-Acl and Set-Acl sort the entries and pass them
 * on to the children, which hides the state some programs leave behind.
 */
async function windowsRawDacl(path: string, sddl: string): Promise<void> {
  const script = [
    'Add-Type -TypeDefinition @"',
    'using System; using System.Runtime.InteropServices;',
    'public static class RawDacl {',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint r, out IntPtr d, IntPtr l);',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool SetFileSecurityW(string p, uint i, IntPtr d);',
    '}',
    '"@',
    '$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    "$sddl = $env:SPRINT_CODER_DACL_REPLACE.Replace('{user}', $user)",
    '$descriptor = [IntPtr]::Zero',
    'if (-not [RawDacl]::ConvertStringSecurityDescriptorToSecurityDescriptorW($sddl, 1, [ref]$descriptor, [IntPtr]::Zero)) { exit 3 }',
    'if (-not [RawDacl]::SetFileSecurityW($env:SPRINT_CODER_DACL_PATH, 4, $descriptor)) { exit 4 }',
  ].join('\n');
  await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], {
    env: windowsPowerShellEnv({ SPRINT_CODER_DACL_PATH: path, SPRINT_CODER_DACL_REPLACE: sddl }),
  });
}

/**
 * Windows only: reads a path's resource attribute entries as SDDL, after first replacing them with
 * `replace` when given. Like `windowsRawDacl`, nothing is passed on to existing children.
 */
async function windowsResourceAttributes(path: string, replace?: string): Promise<string> {
  const script = [
    'Add-Type -TypeDefinition @"',
    'using System; using System.Runtime.InteropServices;',
    'public static class Attributes {',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint r, out IntPtr d, IntPtr l);',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool SetFileSecurityW(string p, uint i, IntPtr d);',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]',
    '  public static extern uint GetNamedSecurityInfoW(string n, int t, uint i, IntPtr o, IntPtr g, IntPtr d, IntPtr s, out IntPtr sd);',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, uint r, uint i, out IntPtr s, IntPtr l);',
    '}',
    '"@',
    '$path = $env:SPRINT_CODER_DACL_PATH',
    'if ($env:SPRINT_CODER_DACL_REPLACE) {',
    '  $new = [IntPtr]::Zero',
    '  if (-not [Attributes]::ConvertStringSecurityDescriptorToSecurityDescriptorW($env:SPRINT_CODER_DACL_REPLACE, 1, [ref]$new, [IntPtr]::Zero)) { exit 3 }',
    '  if (-not [Attributes]::SetFileSecurityW($path, 0x20, $new)) { exit 4 }',
    '}',
    '$descriptor = [IntPtr]::Zero',
    '$text = [IntPtr]::Zero',
    'if ([Attributes]::GetNamedSecurityInfoW($path, 1, 0x20, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [ref]$descriptor) -ne 0) { exit 5 }',
    'if (-not [Attributes]::ConvertSecurityDescriptorToStringSecurityDescriptorW($descriptor, 1, 0x20, [ref]$text, [IntPtr]::Zero)) { exit 6 }',
    '[Runtime.InteropServices.Marshal]::PtrToStringUni($text)',
  ].join('\n');
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], {
    env: windowsPowerShellEnv({
      SPRINT_CODER_DACL_PATH: path,
      SPRINT_CODER_DACL_REPLACE: replace ?? '',
    }),
  });
  return stdout.trim();
}

/** Windows only: the integrity label icacls prints for a file, or null when it has none. */
async function windowsLabel(path: string): Promise<string | null> {
  const { stdout } = await execFileAsync('icacls.exe', [path]);
  return /Mandatory Label\\[^\r\n]+/u.exec(stdout)?.[0] ?? null;
}

/** Windows only: gives a file one extended attribute through NtSetEaFile. */
async function windowsSetExtendedAttribute(path: string): Promise<void> {
  const script = [
    'Add-Type -TypeDefinition @"',
    'using System; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;',
    'public static class Ea {',
    '  [StructLayout(LayoutKind.Sequential)] public struct Io { public IntPtr Status; public IntPtr Information; }',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);',
    '  [DllImport("ntdll.dll")] public static extern int NtSetEaFile(SafeFileHandle h, out Io io, byte[] b, int l);',
    '}',
    '"@',
    '$h = [Ea]::CreateFileW($env:SPRINT_CODER_EA_PATH, 0x10, 7, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero)',
    '$name = [Text.Encoding]::ASCII.GetBytes("SPRINTCODER")',
    '$value = [Text.Encoding]::ASCII.GetBytes("kept")',
    '$buffer = New-Object byte[] (8 + $name.Length + 1 + $value.Length)',
    '$buffer[5] = $name.Length',
    '[BitConverter]::GetBytes([uint16]$value.Length).CopyTo($buffer, 6)',
    '$name.CopyTo($buffer, 8)',
    '$value.CopyTo($buffer, 9 + $name.Length)',
    '$io = New-Object Ea+Io',
    '$status = [Ea]::NtSetEaFile($h, [ref]$io, $buffer, $buffer.Length)',
    '$h.Close()',
    'if ($status -ne 0) { throw "NtSetEaFile failed: $status" }',
  ].join('\n');
  await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], {
    env: windowsPowerShellEnv({ SPRINT_CODER_EA_PATH: path }),
  });
}

const ACCESS_CONTROL_REFUSAL =
  'このファイルは独自のアクセス制御を持つため、Windows では削除できません';
const STREAMS_REFUSAL =
  'このファイルは追加のデータストリームを持つため、Windows では更新・削除できません';
const ACCESS_CONTROL_UPDATE_REFUSAL =
  'このファイルのアクセス制御は引き継げないため、Windows では更新できません';
const ACCESS_CONTROL_CHANGED_REFUSAL =
  'このファイルのアクセス制御が更新の途中で変わったため、Windows では更新できません';

/** Names the native boundary reserves for its own staged, parked or quarantined entries. */
async function reservedLeaves(directory: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.startsWith('.sprint-coder-'));
}

function directoryOwnership(digit: string): { markerLeafName: string; token: string } {
  const token = digit.repeat(64);
  return { markerLeafName: `.sprint-coder-mkdir-${token.slice(0, 32)}`, token };
}

/** The raw addon payload NativeSafeFs.applyIntentEffect sends for an `effect_pending` intent. */
function rawEffectInput(
  session: NativeSafeFsSession,
  intent: NativeMutationIntentSnapshot,
): Record<string, unknown> {
  const auxiliary = intent.temp ?? intent.tombstone;
  return {
    sessionId: session.id,
    intentId: intent.id,
    intentDigest: intent.intentDigest,
    recordDigest: intent.recordDigest,
    revision: intent.revision,
    kind: intent.kind,
    sourceSegments: intent.sourceSegments,
    destinationSegments: intent.destinationSegments,
    auxiliarySegments:
      auxiliary === null ? null : [...auxiliary.parentSegments, auxiliary.leafName],
    expectedSource: intent.expectedSource,
    expectedDestination: intent.expectedDestination,
    expectedAuxiliary: intent.temp === null ? { state: 'absent' } : intent.auxObservation,
  };
}

describe('NativeSafeFs authority boundary', () => {
  it('fails closed when the addon cannot be loaded', async () => {
    const boundary = loadNativeSafeFs({
      addonPath: '/definitely/missing/sprint-coder-native-safe-fs.node',
    });
    await expect(boundary.probe()).resolves.toMatchObject({ available: false });
    await expect(
      boundary.openSession({
        rootId: 'root-a',
        workspacePath: '/tmp',
        rootDev: '1',
        rootIno: '1',
        workspaceKey: 'a'.repeat(64),
        lockDirectoryPath: '/tmp',
        fence: '1',
      }),
    ).rejects.toMatchObject({ code: 'ADDON_UNAVAILABLE' } satisfies Partial<NativeSafeFsError>);
  });

  it('fails closed for malformed or corrupt addon artifacts', async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'sprint-coder-native-safe-fs-addon-')),
    );
    cleanup.push(root);
    const malformed = join(root, 'malformed.cjs');
    const corrupt = join(root, 'corrupt.node');
    await writeFile(
      malformed,
      [
        'module.exports = {',
        '  probe() { return { available: true }; },',
        '  openSession() { return Promise.resolve({}); },',
        '  invalidateWorkspace() {},',
        '  closeSession() { return Promise.resolve(); },',
        '};',
      ].join('\n'),
    );
    await writeFile(corrupt, 'not a native addon');
    await expect(loadNativeSafeFs({ addonPath: malformed }).probe()).resolves.toMatchObject({
      available: false,
    });
    await expect(
      loadNativeSafeFs({ addonPath: malformed }).openSession({
        rootId: 'root-a',
        workspacePath: '/tmp',
        rootDev: '1',
        rootIno: '1',
        workspaceKey: 'b'.repeat(64),
        lockDirectoryPath: '/tmp',
        fence: '1',
      }),
    ).rejects.toMatchObject({ code: 'ADDON_UNAVAILABLE' });
    await expect(loadNativeSafeFs({ addonPath: corrupt }).probe()).resolves.toMatchObject({
      available: false,
    });
  });

  describe.runIf(process.platform === 'win32')('Windows backend', () => {
    it('publishes the full mutation scope and workspace-probed directory ownership', async () => {
      const boundary = loadNativeSafeFs({ addonPath: nativeSafeFsAddonPath() });
      await expect(boundary.probe()).resolves.toMatchObject({
        available: true,
        capabilities: {
          mutation: true,
          mutationScope: 'full',
          directoryOwnership: 'workspace-probed',
        },
      });
      // Main publishes apply_patch and create_directory from exactly this mapping.
      expect(nativeWorkspaceEditSupport(await boundary.probe())).toEqual({
        supportsPatch: true,
        createDirectory: true,
      });
    });

    it('applies and cleans a journaled add through handle-relative Windows operations', async () => {
      const input = await fixture();
      const bytes = Buffer.from('windows added\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '821' });
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['added.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = await stageNativeIntent(boundary, session, intent, bytes);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

      const effect = await boundary.applyIntentEffect(session, intent);
      expect(effect).toEqual({
        source: intent.auxObservation,
        destination: { state: 'absent' },
        auxiliary: { state: 'absent' },
      });
      await expect(readFile(join(input.workspace, 'added.txt'))).resolves.toEqual(bytes);
      intent = transitionNativeMutationIntent(intent, {
        state: 'effect_observed',
        effectObservation: effect,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
      await expect(boundary.cleanupIntentAuxiliary(session, intent)).resolves.toEqual({
        state: 'absent',
      });
      await boundary.closeSession(session);
    });

    it('observes an intent sealed under an earlier session after a restart', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'restart.txt');
      await writeFile(sourcePath, 'restart before\n');
      const previous = await revision(sourcePath);
      const replacement = Buffer.from('restart after\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const first = await boundary.openSession({ ...input, fence: '845' });
      let intent = nativeIntent({
        session: first,
        kind: 'update',
        sourceSegments: ['restart.txt'],
        expectedSource: previous,
        artifactBytes: replacement,
      });
      intent = await stageNativeIntent(boundary, first, intent, replacement);
      await boundary.closeSession(first);
      const second = await boundary.openSession({ ...input, fence: '846' });
      const raw = require(nativeSafeFsAddonPath()) as {
        observeIntent(input: Record<string, unknown>): unknown;
      };

      expect(
        raw.observeIntent({
          sessionId: second.id,
          intentId: intent.id,
          intentDigest: intent.intentDigest,
          recordDigest: intent.recordDigest,
          revision: intent.revision,
          sourceSegments: intent.sourceSegments,
          destinationSegments: null,
          auxiliarySegments: [intent.temp!.leafName],
        }),
      ).toEqual({
        source: previous,
        destination: { state: 'absent' },
        auxiliary: intent.auxObservation,
      });
      await boundary.closeSession(second);
    });

    it('observes any digest of an intent id but binds stage and apply to the first one', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'bound.txt');
      await writeFile(sourcePath, 'bound before\n');
      const previous = await revision(sourcePath);
      const replacement = Buffer.from('bound after\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '847' });
      const sealed = (nonce: string) =>
        nativeIntent({
          session,
          kind: 'update',
          sourceSegments: ['bound.txt'],
          expectedSource: previous,
          artifactBytes: replacement,
          id: 'intent-bound',
          nonce,
        });
      const first = await stageNativeIntent(boundary, session, sealed('a'.repeat(32)), replacement);
      const other = sealed('b'.repeat(32));
      expect(other.intentDigest).not.toBe(first.intentDigest);

      // Observation is read-only, so a second digest for the same id is simply observed.
      await expect(boundary.observeIntent(session, other)).resolves.toMatchObject({
        source: previous,
        auxiliary: { state: 'absent' },
      });
      const pending = transitionNativeMutationIntent(other, { state: 'aux_pending' });
      await expect(
        boundary.stageIntentArtifact(session, pending, replacement),
      ).rejects.toMatchObject({ code: 'STALE_FENCE' } satisfies Partial<NativeSafeFsError>);
      const effectPending = transitionNativeMutationIntent(
        transitionNativeMutationIntent(pending, {
          state: 'aux_observed',
          auxObservation: first.auxObservation!,
        }),
        { state: 'effect_pending' },
      );
      await expect(boundary.applyIntentEffect(session, effectPending)).rejects.toMatchObject({
        code: 'STALE_FENCE',
      } satisfies Partial<NativeSafeFsError>);
      await expect(revision(sourcePath)).resolves.toEqual(previous);
      await expect(readFile(join(input.workspace, first.temp!.leafName))).resolves.toEqual(
        replacement,
      );
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([first.temp!.leafName]);
      await boundary.closeSession(session);
    });

    it('keeps an externally created destination and the staged artifact on collision', async () => {
      const input = await fixture();
      const bytes = Buffer.from('staged windows add\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '822' });
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['collision.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = await stageNativeIntent(boundary, session, intent, bytes);
      await writeFile(join(input.workspace, 'collision.txt'), 'external windows write\n');
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

      await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(join(input.workspace, 'collision.txt'), 'utf8')).resolves.toBe(
        'external windows write\n',
      );
      await expect(readFile(join(input.workspace, intent.temp!.leafName))).resolves.toEqual(bytes);
      await boundary.closeSession(session);
    });

    it('applies two journaled updates and keeps each displaced revision until cleanup', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'existing.txt');
      await writeFile(sourcePath, 'first windows bytes\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '825' });
      for (const [index, next] of ['second windows bytes\n', 'third windows bytes\n'].entries()) {
        const previous = await revision(sourcePath);
        const replacement = Buffer.from(next);
        let intent = nativeIntent({
          session,
          kind: 'update',
          sourceSegments: ['existing.txt'],
          expectedSource: previous,
          artifactBytes: replacement,
          id: `intent-update-${index}`,
          nonce: String(index).repeat(32),
        });
        intent = await stageNativeIntent(boundary, session, intent, replacement);
        intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

        const effect = await boundary.applyIntentEffect(session, intent);
        expect(effect).toEqual({
          source: intent.auxObservation,
          destination: { state: 'absent' },
          auxiliary: previous,
        });
        await expect(readFile(sourcePath)).resolves.toEqual(replacement);
        // Main's Node-derived revision of the new bytes is the one the native effect sealed.
        await expect(revision(sourcePath)).resolves.toEqual(intent.auxObservation);
        const auxiliaryPath = join(input.workspace, intent.temp!.leafName);
        await expect(revision(auxiliaryPath)).resolves.toEqual(previous);
        intent = transitionNativeMutationIntent(intent, {
          state: 'effect_observed',
          effectObservation: effect,
        });
        intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
        await expect(boundary.cleanupIntentAuxiliary(session, intent)).resolves.toEqual({
          state: 'absent',
        });
        await expect(readFile(auxiliaryPath)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await boundary.closeSession(session);
    });

    it('moves two journaled deletes to their exact tombstones and cleans them', async () => {
      const input = await fixture();
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '829' });
      for (const [index, name] of ['delete-a.txt', 'delete-b.txt'].entries()) {
        const sourcePath = join(input.workspace, name);
        await writeFile(sourcePath, `windows delete ${index}\n`);
        const previous = await revision(sourcePath);
        let intent = nativeIntent({
          session,
          kind: 'delete',
          sourceSegments: [name],
          expectedSource: previous,
          id: `intent-delete-${index}`,
          nonce: String(index + 2).repeat(32),
        });
        intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

        const effect = await boundary.applyIntentEffect(session, intent);
        expect(effect).toEqual({
          source: { state: 'absent' },
          destination: { state: 'absent' },
          auxiliary: previous,
        });
        await expect(readFile(sourcePath)).rejects.toMatchObject({ code: 'ENOENT' });
        const tombstonePath = join(input.workspace, intent.tombstone!.leafName);
        await expect(revision(tombstonePath)).resolves.toEqual(previous);
        intent = transitionNativeMutationIntent(intent, {
          state: 'effect_observed',
          effectObservation: effect,
        });
        intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
        await expect(boundary.cleanupIntentAuxiliary(session, intent)).resolves.toEqual({
          state: 'absent',
        });
        await expect(readFile(tombstonePath)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await boundary.closeSession(session);
    });

    it('renames within and across parents without replacing a destination', async () => {
      const input = await fixture();
      await mkdir(join(input.workspace, 'nested'));
      await writeFile(join(input.workspace, 'rename-a.txt'), 'windows rename bytes\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '831' });
      const moves: readonly (readonly [string[], string[]])[] = [
        [['rename-a.txt'], ['rename-b.txt']],
        [['rename-b.txt'], ['nested', 'rename-c.txt']],
      ];
      for (const [index, [from, to]] of moves.entries()) {
        const previous = await revision(join(input.workspace, ...from));
        let intent = nativeIntent({
          session,
          kind: 'rename',
          sourceSegments: from,
          destinationSegments: to,
          expectedSource: previous,
          id: `intent-rename-${index}`,
        });
        intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

        const effect = await boundary.applyIntentEffect(session, intent);
        expect(effect).toEqual({
          source: { state: 'absent' },
          destination: previous,
          auxiliary: { state: 'absent' },
        });
        await expect(readFile(join(input.workspace, ...from))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await expect(revision(join(input.workspace, ...to))).resolves.toEqual(previous);
      }
      await boundary.closeSession(session);
    });

    it('updates a read-only file and keeps the read-only mode on both revisions', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'read-only.txt');
      await writeFile(sourcePath, 'read-only before\n');
      await chmod(sourcePath, 0o444);
      const previous = await revision(sourcePath);
      expect(previous.mode).toBe(0o100444);
      const replacement = Buffer.from('read-only after\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '832' });
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['read-only.txt'],
        expectedSource: previous,
        artifactBytes: replacement,
      });
      intent = await stageNativeIntent(boundary, session, intent, replacement);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      try {
        const effect = await boundary.applyIntentEffect(session, intent);
        expect(effect.auxiliary).toEqual(previous);
        await expect(revision(sourcePath)).resolves.toEqual(intent.auxObservation);
        await expect(revision(sourcePath)).resolves.toMatchObject({ mode: 0o100444 });
        intent = transitionNativeMutationIntent(intent, {
          state: 'effect_observed',
          effectObservation: effect,
        });
        intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
        await expect(boundary.cleanupIntentAuxiliary(session, intent)).resolves.toEqual({
          state: 'absent',
        });
        await expect(readFile(sourcePath)).resolves.toEqual(replacement);
      } finally {
        await chmod(sourcePath, 0o666);
        await boundary.closeSession(session);
      }
    });

    it('stages and publishes an update under the access control of the revision it replaces', async () => {
      const input = await fixture();
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '848' });
      // An owner-only protected DACL, and one inherited from the Workspace like any user file.
      for (const [index, restrict] of [true, false].entries()) {
        const sourcePath = join(input.workspace, `acl-${index}.txt`);
        await writeFile(sourcePath, 'acl before\n');
        const { user, ...access } = await windowsParsedDacl(
          await windowsDacl(sourcePath, restrict ? 'owner-only' : undefined),
        );
        expect(user).toMatch(/^S-1-/);
        if (restrict)
          expect(access).toEqual({
            protected: true,
            // FA (FILE_ALL_ACCESS) for the current user alone, with no inheritance flags.
            entries: [
              { type: 'AccessAllowed', flags: 0, inherited: false, mask: 0x1f01ff, sid: user },
            ],
          });
        else expect(access.protected).toBe(false);
        const previous = await revision(sourcePath);
        const replacement = Buffer.from('acl after\n');
        let intent = nativeIntent({
          session,
          kind: 'update',
          sourceSegments: [`acl-${index}.txt`],
          expectedSource: previous,
          artifactBytes: replacement,
          id: `intent-acl-${index}`,
          nonce: String(index + 6).repeat(32),
        });
        intent = await stageNativeIntent(boundary, session, intent, replacement);
        const stagedPath = join(input.workspace, intent.temp!.leafName);
        // Entries are compared with their inherited flag, so inheritance carries over too.
        await expect(windowsAccess(stagedPath)).resolves.toEqual(access);
        intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

        const effect = await boundary.applyIntentEffect(session, intent);
        await expect(readFile(sourcePath)).resolves.toEqual(replacement);
        await expect(windowsAccess(sourcePath)).resolves.toEqual(access);
        intent = transitionNativeMutationIntent(intent, {
          state: 'effect_observed',
          effectObservation: effect,
        });
        intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
        await boundary.cleanupIntentAuxiliary(session, intent);
      }
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await boundary.closeSession(session);
    });

    it('refuses to delete a file whose own access control an undone delete could not restore', async () => {
      const input = await fixture();
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '851' });
      for (const [index, replace] of (['owner-only', 'null'] as const).entries()) {
        const sourcePath = join(input.workspace, `own-acl-${index}.txt`);
        await writeFile(sourcePath, 'own access control\n');
        const access = await windowsAccess(sourcePath, replace);
        const previous = await revision(sourcePath);
        let intent = nativeIntent({
          session,
          kind: 'delete',
          sourceSegments: [`own-acl-${index}.txt`],
          expectedSource: previous,
          id: `intent-own-acl-${index}`,
          nonce: String(index + 8).repeat(32),
        });
        intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

        await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual({
          allowed: false,
          reason: ACCESS_CONTROL_REFUSAL,
        });
        await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
          code: 'EFFECT_REFUSED',
          message: ACCESS_CONTROL_REFUSAL,
        } satisfies Partial<NativeSafeFsError>);
        await expect(revision(sourcePath)).resolves.toEqual(previous);
        await expect(windowsAccess(sourcePath)).resolves.toEqual(access);
      }
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await boundary.closeSession(session);
    });

    it.runIf(existsSync(nativeSafeFsTestAddonPath()))(
      'compares a deleted file owner with the owner a re-created file would get',
      async () => {
        const input = await fixture();
        const boundary = mutationBoundary(fixtureBoundary(input, nativeSafeFsTestAddonPath()));
        const session = await boundary.openSession({ ...input, fence: '852' });
        const { stdout } = await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
          ],
          { env: windowsPowerShellEnv() },
        );
        // BUILTIN\Administrators: what an elevated token gives every file it creates.
        const defaultOwners = [
          ['S-1-5-32-544', 'refused'],
          [stdout.trim(), 'deleted'],
        ] as const;
        for (const [index, [defaultOwner, outcome]] of defaultOwners.entries()) {
          const sourcePath = join(input.workspace, `owner-${index}.txt`);
          await writeFile(sourcePath, 'owned by the user\n');
          const previous = await revision(sourcePath);
          let intent = nativeIntent({
            session,
            kind: 'delete',
            sourceSegments: [`owner-${index}.txt`],
            expectedSource: previous,
            id: `intent-owner-${index}`,
            nonce: String(index + 4).repeat(32),
          });
          intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
          process.env['SPRINT_CODER_NATIVE_SAFE_FS_TOKEN_OWNER_SID'] = defaultOwner;
          try {
            if (outcome === 'refused') {
              await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
                code: 'EFFECT_REFUSED',
              } satisfies Partial<NativeSafeFsError>);
              await expect(revision(sourcePath)).resolves.toEqual(previous);
            } else {
              await expect(boundary.applyIntentEffect(session, intent)).resolves.toMatchObject({
                source: { state: 'absent' },
                auxiliary: previous,
              });
            }
          } finally {
            delete process.env['SPRINT_CODER_NATIVE_SAFE_FS_TOKEN_OWNER_SID'];
          }
        }
        await boundary.closeSession(session);
      },
    );

    it('refuses to publish an update whose source access control changed after staging', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'tightened.txt');
      await writeFile(sourcePath, 'tightened before\n');
      const previous = await revision(sourcePath);
      const replacement = Buffer.from('must not land\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '853' });
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['tightened.txt'],
        expectedSource: previous,
        artifactBytes: replacement,
      });
      intent = await stageNativeIntent(boundary, session, intent, replacement);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      const tightened = await windowsAccess(sourcePath, 'owner-only');

      await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
        code: 'EFFECT_REFUSED',
        message: ACCESS_CONTROL_CHANGED_REFUSAL,
      } satisfies Partial<NativeSafeFsError>);
      await expect(revision(sourcePath)).resolves.toEqual(previous);
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('tightened before\n');
      await expect(windowsAccess(sourcePath)).resolves.toEqual(tightened);
      await boundary.closeSession(session);
    });

    it('refuses to delete a file that kept entries inherited from a stricter directory', async () => {
      const input = await fixture();
      const strict = join(input.workspace, 'strict');
      await mkdir(strict);
      await windowsDacl(strict, 'D:P(A;OICI;FA;;;{user})');
      await writeFile(join(strict, 'moved.txt'), 'moved bytes\n');
      // A same-volume move keeps the descriptor, including what it inherited in `strict`.
      await rename(join(strict, 'moved.txt'), join(input.workspace, 'moved.txt'));
      await writeFile(join(input.workspace, 'native.txt'), 'native bytes\n');
      const movedAccess = await windowsAccess(join(input.workspace, 'moved.txt'));
      expect(movedAccess).not.toEqual(await windowsAccess(join(input.workspace, 'native.txt')));
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '854' });
      for (const [index, [name, allowed]] of (
        [
          ['moved.txt', false],
          ['native.txt', true],
        ] as const
      ).entries()) {
        const previous = await revision(join(input.workspace, name));
        let intent = nativeIntent({
          session,
          kind: 'delete',
          sourceSegments: [name],
          expectedSource: previous,
          id: `intent-inherited-${index}`,
          nonce: String(index + 2).repeat(32),
        });
        await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual(
          allowed ? { allowed: true } : { allowed: false, reason: ACCESS_CONTROL_REFUSAL },
        );
        intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
        if (allowed) {
          await expect(boundary.applyIntentEffect(session, intent)).resolves.toMatchObject({
            source: { state: 'absent' },
          });
        } else {
          await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
            code: 'EFFECT_REFUSED',
          } satisfies Partial<NativeSafeFsError>);
          await expect(revision(join(input.workspace, name))).resolves.toEqual(previous);
          await expect(windowsAccess(join(input.workspace, name))).resolves.toEqual(movedAccess);
        }
      }
      await boundary.closeSession(session);
    });

    it('refuses to update or delete a file with named streams and keeps them through a rename', async () => {
      const input = await fixture();
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '855' });
      // The owned directory's own ownership stream belongs to the directory, not to its files.
      const ownership = directoryOwnership('7');
      await boundary.createDirectory(session, ['owned'], ownership);
      const streams = ['metadata', 'Zone.Identifier'];
      const addStreams = async (name: string) => {
        for (const stream of streams)
          await writeFile(
            join(input.workspace, 'owned', `${name}:${stream}`),
            `${stream} of ${name}`,
          );
      };
      for (const name of ['update.txt', 'delete.txt', 'rename.txt'])
        await writeFile(join(input.workspace, 'owned', name), `${name} bytes\n`);
      const replacement = Buffer.from('must not land\n');
      let update = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['owned', 'update.txt'],
        expectedSource: await revision(join(input.workspace, 'owned', 'update.txt')),
        artifactBytes: replacement,
        id: 'intent-stream-update',
      });
      // Staged while it had none; the streams arrive before the effect.
      update = await stageNativeIntent(boundary, session, update, replacement);
      for (const name of ['update.txt', 'delete.txt', 'rename.txt']) await addStreams(name);
      let remove = nativeIntent({
        session,
        kind: 'delete',
        sourceSegments: ['owned', 'delete.txt'],
        expectedSource: await revision(join(input.workspace, 'owned', 'delete.txt')),
        id: 'intent-stream-delete',
        nonce: 'b'.repeat(32),
      });
      for (const intent of [update, remove])
        await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual({
          allowed: false,
          reason: STREAMS_REFUSAL,
        });
      // Staging refuses before writing, and the apply step refuses on its own, before anything moves.
      await expect(
        boundary.stageIntentArtifact(
          session,
          transitionNativeMutationIntent(
            nativeIntent({
              session,
              kind: 'update',
              sourceSegments: ['owned', 'update.txt'],
              expectedSource: await revision(join(input.workspace, 'owned', 'update.txt')),
              artifactBytes: replacement,
              id: 'intent-stream-update-late',
              nonce: 'c'.repeat(32),
            }),
            { state: 'aux_pending' },
          ),
          replacement,
        ),
      ).rejects.toMatchObject({
        code: 'EFFECT_REFUSED',
        message: STREAMS_REFUSAL,
      } satisfies Partial<NativeSafeFsError>);
      update = transitionNativeMutationIntent(update, { state: 'effect_pending' });
      remove = transitionNativeMutationIntent(remove, { state: 'effect_pending' });
      for (const intent of [update, remove])
        await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
          code: 'EFFECT_REFUSED',
          message: STREAMS_REFUSAL,
        } satisfies Partial<NativeSafeFsError>);
      const previous = await revision(join(input.workspace, 'owned', 'rename.txt'));
      let move = nativeIntent({
        session,
        kind: 'rename',
        sourceSegments: ['owned', 'rename.txt'],
        destinationSegments: ['owned', 'renamed.txt'],
        expectedSource: previous,
        id: 'intent-stream-rename',
      });
      move = transitionNativeMutationIntent(move, { state: 'effect_pending' });
      await expect(boundary.applyIntentEffect(session, move)).resolves.toMatchObject({
        destination: previous,
      });
      for (const [name, file] of [
        ['update.txt', 'update.txt'],
        ['delete.txt', 'delete.txt'],
        ['rename.txt', 'renamed.txt'],
      ] as const) {
        const path = join(input.workspace, 'owned', file);
        await expect(readFile(path, 'utf8')).resolves.toBe(`${name} bytes\n`);
        for (const stream of streams)
          await expect(readFile(`${path}:${stream}`, 'utf8')).resolves.toBe(`${stream} of ${name}`);
      }
      // A plain file in the same owned directory is not affected by the directory's stream.
      await writeFile(join(input.workspace, 'owned', 'plain.txt'), 'plain\n');
      await expect(
        boundary.preflightIntentEffect(
          session,
          nativeIntent({
            session,
            kind: 'delete',
            sourceSegments: ['owned', 'plain.txt'],
            expectedSource: await revision(join(input.workspace, 'owned', 'plain.txt')),
            id: 'intent-stream-plain',
          }),
        ),
      ).resolves.toEqual({ allowed: true });
      await boundary.closeSession(session);
    });

    it('refuses before staging an update whose inherited access control the parent would change', async () => {
      const input = await fixture();
      const strict = join(input.workspace, 'strict');
      await mkdir(strict);
      await windowsDacl(strict, 'D:P(A;OICI;FA;;;{user})');
      await writeFile(join(strict, 'moved.txt'), 'moved before\n');
      await rename(join(strict, 'moved.txt'), join(input.workspace, 'moved.txt'));
      const sourcePath = join(input.workspace, 'moved.txt');
      const movedAccess = await windowsAccess(sourcePath);
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '856' });
      const replacement = Buffer.from('must not be written\n');
      const intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['moved.txt'],
        expectedSource: await revision(sourcePath),
        artifactBytes: replacement,
      });

      await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual({
        allowed: false,
        reason: ACCESS_CONTROL_UPDATE_REFUSAL,
      });
      await expect(stageNativeIntent(boundary, session, intent, replacement)).rejects.toMatchObject(
        {
          code: 'EFFECT_REFUSED',
          message: ACCESS_CONTROL_UPDATE_REFUSAL,
        } satisfies Partial<NativeSafeFsError>,
      );
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('moved before\n');
      await expect(windowsAccess(sourcePath)).resolves.toEqual(movedAccess);
      await boundary.closeSession(session);
    });

    it('refuses to update or delete a file with an explicit integrity label or extended attributes', async () => {
      const input = await fixture();
      const labelled = join(input.workspace, 'labelled.txt');
      const attributed = join(input.workspace, 'attributed.txt');
      await writeFile(labelled, 'labelled\n');
      await writeFile(attributed, 'attributed\n');
      await execFileAsync('icacls.exe', [labelled, '/setintegritylevel', 'Medium']);
      await windowsSetExtendedAttribute(attributed);
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '857' });
      const cases = [
        [
          'labelled.txt',
          'このファイルは独自の整合性レベルを持つため、Windows では更新・削除できません',
        ],
        ['attributed.txt', 'このファイルは拡張属性を持つため、Windows では更新・削除できません'],
      ] as const;
      for (const [index, [name, reason]] of cases.entries()) {
        const previous = await revision(join(input.workspace, name));
        for (const kind of ['update', 'delete'] as const) {
          const intent = nativeIntent({
            session,
            kind,
            sourceSegments: [name],
            expectedSource: previous,
            ...(kind === 'update' ? { artifactBytes: Buffer.from('must not land\n') } : {}),
            id: `intent-attribute-${index}-${kind}`,
          });
          await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual({
            allowed: false,
            reason,
          });
          const pending = transitionNativeMutationIntent(
            intent,
            kind === 'update' ? { state: 'aux_pending' } : { state: 'effect_pending' },
          );
          await expect(
            kind === 'update'
              ? boundary.stageIntentArtifact(session, pending, Buffer.from('must not land\n'))
              : boundary.applyIntentEffect(session, pending),
          ).rejects.toMatchObject({ code: 'EFFECT_REFUSED', message: reason });
        }
        await expect(revision(join(input.workspace, name))).resolves.toEqual(previous);
      }
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await boundary.closeSession(session);
    });

    it('updates and deletes files that carry a resource attribute their folder passes down', async () => {
      // Windows marks Downloads, and with it everything created there, with "IMAGELOAD".
      const input = await fixture();
      await windowsResourceAttributes(input.workspace, 'S:(RA;OICI;;;;WD;("IMAGELOAD",TU,0x0,1))');
      const sourcePath = join(input.workspace, 'downloaded.js');
      await writeFile(sourcePath, 'before\n');
      const attributes = await windowsResourceAttributes(sourcePath);
      expect(attributes).toContain('"IMAGELOAD"');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '874' });
      const replacement = Buffer.from('after\n');
      let update = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['downloaded.js'],
        expectedSource: await revision(sourcePath),
        artifactBytes: replacement,
        id: 'intent-attribute-update',
      });
      await expect(boundary.preflightIntentEffect(session, update)).resolves.toEqual({
        allowed: true,
      });
      update = await stageNativeIntent(boundary, session, update, replacement);
      update = transitionNativeMutationIntent(update, { state: 'effect_pending' });
      const effectObservation = await boundary.applyIntentEffect(session, update);
      update = transitionNativeMutationIntent(update, {
        state: 'effect_observed',
        effectObservation,
      });
      update = transitionNativeMutationIntent(update, { state: 'cleanup_pending' });
      await boundary.cleanupIntentAuxiliary(session, update);
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('after\n');
      await expect(windowsResourceAttributes(sourcePath)).resolves.toBe(attributes);
      const removal = async (id: string) =>
        boundary.preflightIntentEffect(
          session,
          nativeIntent({
            session,
            kind: 'delete',
            sourceSegments: ['downloaded.js'],
            expectedSource: await revision(sourcePath),
            id,
          }),
        );
      await expect(removal('intent-attribute-delete')).resolves.toEqual({ allowed: true });
      const refused = {
        allowed: false,
        reason:
          'このファイルは追加のアクセス制御の設定を持つため、Windows では更新・削除できません',
      };
      // The folder no longer passes this value down, so a new copy would not get it back.
      await windowsResourceAttributes(input.workspace, 'S:(RA;OICI;;;;WD;("IMAGELOAD",TU,0x0,2))');
      await expect(removal('intent-attribute-moved')).resolves.toEqual(refused);
      // Nor is a value given to the file itself that the folder does not pass down.
      await windowsResourceAttributes(sourcePath, 'S:(RA;;;;;WD;("IMAGELOAD",TU,0x0,3))');
      await expect(removal('intent-attribute-own')).resolves.toEqual(refused);
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await boundary.closeSession(session);
    });

    it('refuses a file whose conditional entry would see an attribute it does not have', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'moved.js');
      await writeFile(sourcePath, 'before\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '875' });
      const preflight = async (kind: 'update' | 'delete', id: string) =>
        boundary.preflightIntentEffect(
          session,
          nativeIntent({
            session,
            kind,
            sourceSegments: ['moved.js'],
            expectedSource: await revision(sourcePath),
            ...(kind === 'update' ? { artifactBytes: Buffer.from('after\n') } : {}),
            id,
          }),
        );
      const refused = {
        allowed: false,
        reason:
          'このファイルは追加のアクセス制御の設定を持つため、Windows では更新・削除できません',
      };
      // Moved into a folder that marks its new files: the file itself has no mark.
      await windowsResourceAttributes(input.workspace, 'S:(RA;OICI;;;;WD;("IMAGELOAD",TU,0x0,1))');
      await expect(windowsResourceAttributes(sourcePath)).resolves.not.toContain('IMAGELOAD');
      await expect(preflight('update', 'intent-moved-plain')).resolves.toEqual({ allowed: true });
      // Everyone may read it once it has the mark, which the new copy would get.
      const grant = '(XA;;FR;;;WD;(@RESOURCE.IMAGELOAD == 1))';
      await windowsRawDacl(sourcePath, `D:P(A;;FA;;;{user})${grant}`);
      await expect(preflight('update', 'intent-moved-update')).resolves.toEqual(refused);
      await expect(preflight('delete', 'intent-moved-delete')).resolves.toEqual(refused);
      // With the same marks on both sides, the entry decides as it did.
      await windowsResourceAttributes(sourcePath, 'S:(RA;;;;;WD;("IMAGELOAD",TU,0x0,1))');
      await expect(preflight('update', 'intent-moved-same')).resolves.toEqual({ allowed: true });
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('before\n');
      await boundary.closeSession(session);
    });

    it('updates a file a sandboxed command created and keeps its Low label, but refuses to delete it', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'sandboxed.txt');
      await writeFile(sourcePath, 'sandboxed before\n');
      // What a file created inside the AppContainer carries.
      await execFileAsync('icacls.exe', [sourcePath, '/setintegritylevel', 'Low']);
      const label = await windowsLabel(sourcePath);
      expect(label).toMatch(/\(NW\)/u);
      const access = await windowsAccess(sourcePath);
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '871' });
      const replacement = Buffer.from('sandboxed after\n');
      let update = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['sandboxed.txt'],
        expectedSource: await revision(sourcePath),
        artifactBytes: replacement,
        id: 'intent-low-update',
      });
      await expect(boundary.preflightIntentEffect(session, update)).resolves.toEqual({
        allowed: true,
      });
      update = await stageNativeIntent(boundary, session, update, replacement);
      update = transitionNativeMutationIntent(update, { state: 'effect_pending' });
      const effectObservation = await boundary.applyIntentEffect(session, update);
      update = transitionNativeMutationIntent(update, {
        state: 'effect_observed',
        effectObservation,
      });
      update = transitionNativeMutationIntent(update, { state: 'cleanup_pending' });
      await boundary.cleanupIntentAuxiliary(session, update);
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('sandboxed after\n');
      await expect(windowsLabel(sourcePath)).resolves.toBe(label);
      await expect(windowsAccess(sourcePath)).resolves.toEqual(access);
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      // An undone delete creates the file anew and could not give the label back.
      await expect(
        boundary.preflightIntentEffect(
          session,
          nativeIntent({
            session,
            kind: 'delete',
            sourceSegments: ['sandboxed.txt'],
            expectedSource: await revision(sourcePath),
            id: 'intent-low-delete',
          }),
        ),
      ).resolves.toEqual({
        allowed: false,
        reason: 'このファイルは独自の整合性レベルを持つため、Windows では更新・削除できません',
      });
      await boundary.closeSession(session);
    });

    it('keeps the Low label where the folder gives the user Modify, not Full control', async () => {
      // What a folder made on a data drive (D:, say) passes down: no right to change a label later.
      const input = await fixture();
      const sourcePath = join(input.workspace, 'sandboxed.txt');
      await writeFile(sourcePath, 'before\n');
      await execFileAsync('icacls.exe', [sourcePath, '/setintegritylevel', 'Low']);
      await windowsRawDacl(input.workspace, 'D:PAI(A;OICI;FA;;;SY)(A;OICI;0x1301bf;;;AU)');
      await windowsRawDacl(sourcePath, 'D:AI(A;ID;FA;;;SY)(A;ID;0x1301bf;;;AU)');
      const label = await windowsLabel(sourcePath);
      expect(label).toMatch(/\(NW\)/u);
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '873' });
      const replacement = Buffer.from('after\n');
      const staged = await stageNativeIntent(
        boundary,
        session,
        nativeIntent({
          session,
          kind: 'update',
          sourceSegments: ['sandboxed.txt'],
          expectedSource: await revision(sourcePath),
          artifactBytes: replacement,
          id: 'intent-low-modify',
        }),
        replacement,
      );
      await boundary.applyIntentEffect(
        session,
        transitionNativeMutationIntent(staged, { state: 'effect_pending' }),
      );
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('after\n');
      await expect(windowsLabel(sourcePath)).resolves.toBe(label);
      await boundary.closeSession(session);
    });

    it('updates a file whose allow entries only differ in order from what its folder passes down', async () => {
      const input = await fixture();
      const cases = [
        // The order a folder's children had before another program rewrote the folder's own DACL.
        ['reordered.txt', 'D:AI(A;ID;0x1200a9;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;{user})', true],
        // More, less or repeated-but-different access is a real difference.
        ['wider.txt', 'D:AI(A;ID;FA;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;{user})', false],
        ['narrower.txt', 'D:AI(A;ID;FA;;;SY)(A;ID;FA;;;{user})', false],
        // Order decides what a deny entry means.
        [
          'deny.txt',
          'D:AI(A;ID;0x1200a9;;;BU)(D;ID;0x2;;;BG)(A;ID;FA;;;SY)(A;ID;FA;;;{user})',
          false,
        ],
      ] as const;
      for (const [name] of cases) await writeFile(join(input.workspace, name), 'before\n');
      await windowsRawDacl(
        input.workspace,
        'D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;{user})(A;OICI;0x1200a9;;;BU)',
      );
      for (const [name, sddl] of cases) await windowsRawDacl(join(input.workspace, name), sddl);
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '872' });
      const replacement = Buffer.from('after\n');
      for (const [index, [name, , allowed]] of cases.entries()) {
        const intent = nativeIntent({
          session,
          kind: 'update',
          sourceSegments: [name],
          expectedSource: await revision(join(input.workspace, name)),
          artifactBytes: replacement,
          id: `intent-order-${index}`,
          nonce: String(index + 1).repeat(32),
        });
        await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual(
          allowed ? { allowed: true } : { allowed: false, reason: ACCESS_CONTROL_UPDATE_REFUSAL },
        );
        if (!allowed) continue;
        const staged = await stageNativeIntent(boundary, session, intent, replacement);
        await boundary.applyIntentEffect(
          session,
          transitionNativeMutationIntent(staged, { state: 'effect_pending' }),
        );
        await expect(readFile(join(input.workspace, name), 'utf8')).resolves.toBe('after\n');
      }
      await boundary.closeSession(session);
    });

    it('refuses to delete a hidden file and keeps the hidden attribute through an update', async () => {
      const input = await fixture();
      const hiddenPath = join(input.workspace, 'hidden.txt');
      await writeFile(hiddenPath, 'hidden before\n');
      await execFileAsync('attrib.exe', ['+h', hiddenPath]);
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '858' });
      const previous = await revision(hiddenPath);
      await expect(
        boundary.preflightIntentEffect(
          session,
          nativeIntent({
            session,
            kind: 'delete',
            sourceSegments: ['hidden.txt'],
            expectedSource: previous,
            id: 'intent-hidden-delete',
          }),
        ),
      ).resolves.toEqual({
        allowed: false,
        reason: 'このファイルは隠しまたはシステム属性を持つため、Windows では削除できません',
      });
      const replacement = Buffer.from('hidden after\n');
      let update = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['hidden.txt'],
        expectedSource: previous,
        artifactBytes: replacement,
        id: 'intent-hidden-update',
      });
      await expect(boundary.preflightIntentEffect(session, update)).resolves.toEqual({
        allowed: true,
      });
      update = await stageNativeIntent(boundary, session, update, replacement);
      update = transitionNativeMutationIntent(update, { state: 'effect_pending' });
      await boundary.applyIntentEffect(session, update);
      await expect(readFile(hiddenPath)).resolves.toEqual(replacement);
      const { stdout } = await execFileAsync('attrib.exe', [hiddenPath]);
      expect(stdout.slice(0, stdout.indexOf(hiddenPath))).toContain('H');
      await boundary.closeSession(session);
    });

    it('refuses to remove an owned directory that holds a stream of its own, before and after quarantine', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const session = await boundary.openSession({ ...input, fence: '859' });
      const reason =
        'このフォルダは追加のデータストリームまたは拡張属性を持つため、Windows では削除できません';
      const ownership = directoryOwnership('6');
      const directoryPath = join(input.workspace, 'made');
      const created = await boundary.createDirectory(session, ['made'], ownership);
      await boundary.cleanupDirectoryOwnership(
        session,
        ['made'],
        created.identityDigest,
        ownership,
      );
      await writeFile(`${directoryPath}:metadata`, 'directory metadata');

      await expect(
        boundary.removeDirectory(session, ['made'], created.identityDigest),
      ).rejects.toMatchObject({ code: 'EFFECT_REFUSED', message: reason });
      await expect(readFile(`${directoryPath}:metadata`, 'utf8')).resolves.toBe(
        'directory metadata',
      );
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);

      // Written after the directory was quarantined: the cleanup refuses to delete it.
      const second = directoryOwnership('5');
      const other = await boundary.createDirectory(session, ['other'], second);
      await boundary.cleanupDirectoryOwnership(session, ['other'], other.identityDigest, second);
      await boundary.removeDirectory(session, ['other'], other.identityDigest);
      const quarantine = join(
        input.workspace,
        `.sprint-coder-rmdir-${other.identityDigest.slice(0, 32)}`,
      );
      await writeFile(`${quarantine}:metadata`, 'late metadata');
      await expect(
        boundary.cleanupDirectoryRemoval(session, ['other'], other.identityDigest),
      ).rejects.toMatchObject({ code: 'EFFECT_REFUSED', message: reason });
      await expect(readFile(`${quarantine}:metadata`, 'utf8')).resolves.toBe('late metadata');
      await boundary.closeSession(session);
    });

    it('keeps a tombstone or displaced revision that gained a stream before its cleanup', async () => {
      const input = await fixture();
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '860' });
      await writeFile(join(input.workspace, 'deleted.txt'), 'deleted bytes\n');
      await writeFile(join(input.workspace, 'updated.txt'), 'updated before\n');
      const replacement = Buffer.from('updated after\n');
      let remove = nativeIntent({
        session,
        kind: 'delete',
        sourceSegments: ['deleted.txt'],
        expectedSource: await revision(join(input.workspace, 'deleted.txt')),
        id: 'intent-late-stream-delete',
        nonce: 'd'.repeat(32),
      });
      let update = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['updated.txt'],
        expectedSource: await revision(join(input.workspace, 'updated.txt')),
        artifactBytes: replacement,
        id: 'intent-late-stream-update',
        nonce: 'e'.repeat(32),
      });
      remove = transitionNativeMutationIntent(remove, { state: 'effect_pending' });
      update = await stageNativeIntent(boundary, session, update, replacement);
      update = transitionNativeMutationIntent(update, { state: 'effect_pending' });
      for (let intent of [remove, update]) {
        const effect = await boundary.applyIntentEffect(session, intent);
        intent = transitionNativeMutationIntent(intent, {
          state: 'effect_observed',
          effectObservation: effect,
        });
        intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
        // The process stops here; the auxiliary gains a stream before the cleanup resumes.
        const auxiliary = join(input.workspace, (intent.tombstone ?? intent.temp)!.leafName);
        await writeFile(`${auxiliary}:metadata`, 'late metadata');
        await expect(boundary.cleanupIntentAuxiliary(session, intent)).rejects.toMatchObject({
          code: 'EFFECT_REFUSED',
          message: STREAMS_REFUSAL,
        } satisfies Partial<NativeSafeFsError>);
        await expect(readFile(`${auxiliary}:metadata`, 'utf8')).resolves.toBe('late metadata');
      }
      await boundary.closeSession(session);
    });

    it.runIf(existsSync(nativeSafeFsTestAddonPath()))(
      'resolves CREATOR OWNER to the staged owner when the default owner is another SID',
      async () => {
        const input = await fixture();
        const parent = join(input.workspace, 'creator');
        await mkdir(parent);
        await windowsDacl(parent, 'D:P(A;OICI;FA;;;{user})(A;OICIIO;FA;;;CO)');
        const sourcePath = join(parent, 'owned.txt');
        await writeFile(sourcePath, 'creator before\n');
        const boundary = mutationBoundary(fixtureBoundary(input, nativeSafeFsTestAddonPath()));
        const session = await boundary.openSession({ ...input, fence: '861' });
        const replacement = Buffer.from('creator after\n');
        let intent = nativeIntent({
          session,
          kind: 'update',
          sourceSegments: ['creator', 'owned.txt'],
          expectedSource: await revision(sourcePath),
          artifactBytes: replacement,
        });
        // An elevated token's default owner: the user-owned source keeps the user as its owner.
        process.env['SPRINT_CODER_NATIVE_SAFE_FS_TOKEN_OWNER_SID'] = 'S-1-5-32-544';
        try {
          await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual({
            allowed: true,
          });
          intent = await stageNativeIntent(boundary, session, intent, replacement);
          intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
          await boundary.applyIntentEffect(session, intent);
        } finally {
          delete process.env['SPRINT_CODER_NATIVE_SAFE_FS_TOKEN_OWNER_SID'];
        }
        await expect(readFile(sourcePath)).resolves.toEqual(replacement);
        await boundary.closeSession(session);
      },
    );

    it.runIf(existsSync(nativeSafeFsTestAddonPath()))(
      'treats a volume without named streams or extended attributes as having none',
      async () => {
        const input = await fixture();
        const sourcePath = join(input.workspace, 'plain-volume.txt');
        await writeFile(sourcePath, 'plain volume\n');
        await writeFile(`${sourcePath}:metadata`, 'only on NTFS');
        const boundary = mutationBoundary(fixtureBoundary(input, nativeSafeFsTestAddonPath()));
        const session = await boundary.openSession({ ...input, fence: '862' });
        const intent = nativeIntent({
          session,
          kind: 'delete',
          sourceSegments: ['plain-volume.txt'],
          expectedSource: await revision(sourcePath),
        });
        await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual({
          allowed: false,
          reason: STREAMS_REFUSAL,
        });
        // FILE_NAMED_STREAMS | FILE_SUPPORTS_EXTENDED_ATTRIBUTES cleared, as on FAT or exFAT.
        process.env['SPRINT_CODER_NATIVE_SAFE_FS_VOLUME_FLAGS_CLEAR'] = '840000';
        try {
          await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual({
            allowed: true,
          });
        } finally {
          delete process.env['SPRINT_CODER_NATIVE_SAFE_FS_VOLUME_FLAGS_CLEAR'];
        }
        await boundary.closeSession(session);
      },
    );

    it.runIf(existsSync(nativeSafeFsTestAddonPath()))(
      'treats a volume without persistent ACLs as having no integrity labels',
      async () => {
        const input = await fixture();
        const sourcePath = join(input.workspace, 'labelled-volume.txt');
        await writeFile(sourcePath, 'labelled volume\n');
        await execFileAsync('icacls.exe', [sourcePath, '/setintegritylevel', 'Low']);
        const boundary = mutationBoundary(fixtureBoundary(input, nativeSafeFsTestAddonPath()));
        const session = await boundary.openSession({ ...input, fence: '863' });
        const intent = nativeIntent({
          session,
          kind: 'delete',
          sourceSegments: ['labelled-volume.txt'],
          expectedSource: await revision(sourcePath),
        });
        await expect(boundary.preflightIntentEffect(session, intent)).resolves.toMatchObject({
          allowed: false,
        });
        // FILE_PERSISTENT_ACLS cleared, as on FAT or exFAT.
        process.env['SPRINT_CODER_NATIVE_SAFE_FS_VOLUME_FLAGS_CLEAR'] = '8';
        try {
          await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual({
            allowed: true,
          });
        } finally {
          delete process.env['SPRINT_CODER_NATIVE_SAFE_FS_VOLUME_FLAGS_CLEAR'];
        }
        await boundary.closeSession(session);
      },
    );

    it('refuses to stage an update whose source has a NULL DACL', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'null-dacl.txt');
      await writeFile(sourcePath, 'null dacl before\n');
      // A NULL DACL: full access for everyone, with no entries at all.
      await expect(windowsAccess(sourcePath, 'null')).resolves.toEqual({
        protected: false,
        entries: null,
      });
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '849' });
      const replacement = Buffer.from('must not be staged\n');
      const intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['null-dacl.txt'],
        expectedSource: await revision(sourcePath),
        artifactBytes: replacement,
      });

      await expect(boundary.preflightIntentEffect(session, intent)).resolves.toEqual({
        allowed: false,
        reason: ACCESS_CONTROL_UPDATE_REFUSAL,
      });
      await expect(stageNativeIntent(boundary, session, intent, replacement)).rejects.toMatchObject(
        {
          code: 'EFFECT_REFUSED',
          message: ACCESS_CONTROL_UPDATE_REFUSAL,
        } satisfies Partial<NativeSafeFsError>,
      );
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('null dacl before\n');
      await boundary.closeSession(session);
    });

    it.runIf(existsSync(nativeSafeFsTestAddonPath()))(
      'returns a directory that gained a child during its quarantine rename to its own name',
      async () => {
        const input = await fixture();
        const boundary = fixtureBoundary(input, nativeSafeFsTestAddonPath());
        const session = await boundary.openSession({ ...input, fence: '850' });
        const ownership = directoryOwnership('9');
        const directoryPath = join(input.workspace, 'raced');
        const created = await boundary.createDirectory(session, ['raced'], ownership);
        await boundary.cleanupDirectoryOwnership(
          session,
          ['raced'],
          created.identityDigest,
          ownership,
        );
        // The test build creates this child after the emptiness check, before the rename.
        process.env['SPRINT_CODER_NATIVE_SAFE_FS_RACE_QUARANTINE_CHILD'] = 'late.txt';
        try {
          await expect(
            boundary.removeDirectory(session, ['raced'], created.identityDigest),
          ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
        } finally {
          delete process.env['SPRINT_CODER_NATIVE_SAFE_FS_RACE_QUARANTINE_CHILD'];
        }
        await expect(readdir(directoryPath)).resolves.toEqual(['late.txt']);
        await expect(readFile(join(directoryPath, 'late.txt'), 'utf8')).resolves.toBe('raced');
        await expect(boundary.observeDirectory(session, ['raced'])).resolves.toEqual(created);
        await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
        await boundary.closeSession(session);
      },
    );

    it('rejects an externally modified or substituted update source and preserves both revisions', async () => {
      const input = await fixture();
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '833' });
      const drifts: readonly (readonly [string, (path: string) => Promise<void>])[] = [
        ['modified.txt', (path) => writeFile(path, 'external windows write\n')],
        // Same bytes under a new file identity is still a different file.
        [
          'substituted.txt',
          async (path) => {
            await rm(path);
            await writeFile(path, 'original windows bytes\n');
          },
        ],
      ];
      for (const [index, [name, drift]] of drifts.entries()) {
        const sourcePath = join(input.workspace, name);
        await writeFile(sourcePath, 'original windows bytes\n');
        const replacement = Buffer.from('replacement windows bytes\n');
        let intent = nativeIntent({
          session,
          kind: 'update',
          sourceSegments: [name],
          expectedSource: await revision(sourcePath),
          artifactBytes: replacement,
          id: `intent-drift-${index}`,
          nonce: String(index + 4).repeat(32),
        });
        intent = await stageNativeIntent(boundary, session, intent, replacement);
        intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
        await drift(sourcePath);
        const drifted = await revision(sourcePath);

        await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
          code: 'UNSAFE_PATH',
        } satisfies Partial<NativeSafeFsError>);
        await expect(revision(sourcePath)).resolves.toEqual(drifted);
        await expect(readFile(join(input.workspace, intent.temp!.leafName))).resolves.toEqual(
          replacement,
        );
      }
      await boundary.closeSession(session);
    });

    it('refuses a source that gained a second hard link without changing either name', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'linked.txt');
      const outsidePath = join(input.root, 'outside-link.txt');
      await writeFile(sourcePath, 'protected windows bytes\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '834' });
      const replacement = Buffer.from('must not land\n');
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['linked.txt'],
        expectedSource: await revision(sourcePath),
        artifactBytes: replacement,
      });
      intent = await stageNativeIntent(boundary, session, intent, replacement);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      await link(sourcePath, outsidePath);

      await expect(boundary.observeIntent(session, intent)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(outsidePath, 'utf8')).resolves.toBe('protected windows bytes\n');
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('protected windows bytes\n');
      await boundary.closeSession(session);
    });

    it('refuses a junction parent without touching the directory it points to', async () => {
      const input = await fixture();
      const outside = join(input.root, 'outside');
      await mkdir(outside);
      await writeFile(join(outside, 'target.txt'), 'outside windows bytes\n');
      const expectedSource = await revision(join(outside, 'target.txt'));
      const junction = join(input.workspace, 'linked');
      await symlink(outside, junction, 'junction');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '835' });
      try {
        let intent = nativeIntent({
          session,
          kind: 'delete',
          sourceSegments: ['linked', 'target.txt'],
          expectedSource,
        });
        intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
        await expect(boundary.observeIntent(session, intent)).rejects.toMatchObject({
          code: 'UNSAFE_PATH',
        } satisfies Partial<NativeSafeFsError>);
        await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
          code: 'UNSAFE_PATH',
        } satisfies Partial<NativeSafeFsError>);
        await expect(
          boundary.createDirectory(session, ['linked', 'made'], directoryOwnership('c')),
        ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
        await expect(revision(join(outside, 'target.txt'))).resolves.toEqual(expectedSource);
        await expect(readdir(outside)).resolves.toEqual(['target.txt']);
      } finally {
        await boundary.closeSession(session);
        // Remove only the link; the directory it points to belongs to the fixture root.
        await rmdir(junction);
      }
    });

    it('rejects rename and delete targets that appear after the intent was sealed', async () => {
      const input = await fixture();
      await writeFile(join(input.workspace, 'rename-src.txt'), 'rename windows bytes\n');
      await writeFile(join(input.workspace, 'delete-src.txt'), 'delete windows bytes\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '836' });
      let rename = nativeIntent({
        session,
        kind: 'rename',
        sourceSegments: ['rename-src.txt'],
        destinationSegments: ['rename-dst.txt'],
        expectedSource: await revision(join(input.workspace, 'rename-src.txt')),
      });
      rename = transitionNativeMutationIntent(rename, { state: 'effect_pending' });
      let remove = nativeIntent({
        session,
        kind: 'delete',
        sourceSegments: ['delete-src.txt'],
        expectedSource: await revision(join(input.workspace, 'delete-src.txt')),
      });
      remove = transitionNativeMutationIntent(remove, { state: 'effect_pending' });
      await writeFile(join(input.workspace, 'rename-dst.txt'), 'external windows write\n');
      await writeFile(join(input.workspace, remove.tombstone!.leafName), 'squatter bytes\n');

      for (const intent of [rename, remove])
        await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
          code: 'UNSAFE_PATH',
        } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(join(input.workspace, 'rename-src.txt'), 'utf8')).resolves.toBe(
        'rename windows bytes\n',
      );
      await expect(readFile(join(input.workspace, 'rename-dst.txt'), 'utf8')).resolves.toBe(
        'external windows write\n',
      );
      await expect(readFile(join(input.workspace, 'delete-src.txt'), 'utf8')).resolves.toBe(
        'delete windows bytes\n',
      );
      await expect(
        readFile(join(input.workspace, remove.tombstone!.leafName), 'utf8'),
      ).resolves.toBe('squatter bytes\n');
      await boundary.closeSession(session);
    });

    it('does not update a source another handle is writing', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'busy.txt');
      await writeFile(sourcePath, 'busy windows bytes\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '837' });
      const replacement = Buffer.from('must not land\n');
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['busy.txt'],
        expectedSource: await revision(sourcePath),
        artifactBytes: replacement,
      });
      intent = await stageNativeIntent(boundary, session, intent, replacement);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      const writer = await open(sourcePath, 'r+');
      try {
        await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
          code: 'UNSAFE_PATH',
        } satisfies Partial<NativeSafeFsError>);
      } finally {
        await writer.close();
      }
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('busy windows bytes\n');
      await boundary.closeSession(session);
    });

    it('never applies an effect or cleanup through an invalidated session', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'stale.txt');
      await writeFile(sourcePath, 'stale windows bytes\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '838' });
      const replacement = Buffer.from('must not land\n');
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['stale.txt'],
        expectedSource: await revision(sourcePath),
        artifactBytes: replacement,
      });
      intent = await stageNativeIntent(boundary, session, intent, replacement);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      const raw = require(nativeSafeFsAddonPath()) as {
        applyIntentEffect(input: Record<string, unknown>): unknown;
        createDirectory(input: Record<string, unknown>): unknown;
      };
      boundary.invalidateWorkspace(input.workspaceKey, '838');

      expect(() => raw.applyIntentEffect(rawEffectInput(session, intent))).toThrow(
        expect.objectContaining({ code: 'STALE_SESSION' }),
      );
      const ownership = directoryOwnership('b');
      expect(() =>
        raw.createDirectory({
          sessionId: session.id,
          pathSegments: ['stale-directory'],
          markerLeafName: ownership.markerLeafName,
          ownershipToken: ownership.token,
        }),
      ).toThrow(expect.objectContaining({ code: 'STALE_SESSION' }));
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('stale windows bytes\n');
      await expect(readFile(join(input.workspace, intent.temp!.leafName))).resolves.toEqual(
        replacement,
      );
      await expect(lstat(join(input.workspace, 'stale-directory'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('resumes an update interrupted after parking the previous revision', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'interrupted.txt');
      await writeFile(sourcePath, 'before interruption\n');
      const previous = await revision(sourcePath);
      const replacement = Buffer.from('after interruption\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '839' });
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['interrupted.txt'],
        expectedSource: previous,
        artifactBytes: replacement,
      });
      intent = await stageNativeIntent(boundary, session, intent, replacement);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      // A process that died after the first of the three renames.
      await rename(sourcePath, join(input.workspace, `.sprint-coder-swap-${'a'.repeat(32)}`));

      await expect(boundary.observeIntent(session, intent)).resolves.toEqual({
        source: previous,
        destination: { state: 'absent' },
        auxiliary: intent.auxObservation,
      });
      const effect = await boundary.applyIntentEffect(session, intent);
      expect(effect).toEqual({
        source: intent.auxObservation,
        destination: { state: 'absent' },
        auxiliary: previous,
      });
      intent = transitionNativeMutationIntent(intent, {
        state: 'effect_observed',
        effectObservation: effect,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
      await boundary.cleanupIntentAuxiliary(session, intent);
      await expect(readFile(sourcePath)).resolves.toEqual(replacement);
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await boundary.closeSession(session);
    });

    it('completes an update interrupted after publishing the staged artifact', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'published.txt');
      await writeFile(sourcePath, 'before publication\n');
      const previous = await revision(sourcePath);
      const replacement = Buffer.from('after publication\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '840' });
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['published.txt'],
        expectedSource: previous,
        artifactBytes: replacement,
      });
      intent = await stageNativeIntent(boundary, session, intent, replacement);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      // A process that died after the second rename: new bytes published, old ones parked.
      const swapPath = join(input.workspace, `.sprint-coder-swap-${'a'.repeat(32)}`);
      await rename(sourcePath, swapPath);
      await rename(join(input.workspace, intent.temp!.leafName), sourcePath);

      const observed = await boundary.observeIntent(session, intent);
      expect(observed).toEqual({
        source: intent.auxObservation,
        destination: { state: 'absent' },
        auxiliary: previous,
      });
      intent = transitionNativeMutationIntent(intent, {
        state: 'effect_observed',
        effectObservation: observed,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
      await expect(boundary.cleanupIntentAuxiliary(session, intent)).resolves.toEqual({
        state: 'absent',
      });
      await expect(readFile(sourcePath)).resolves.toEqual(replacement);
      await expect(readFile(swapPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await boundary.closeSession(session);
    });

    it('refuses an ambiguous swap name instead of resolving it to either revision', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'ambiguous.txt');
      await writeFile(sourcePath, 'ambiguous before\n');
      const replacement = Buffer.from('ambiguous after\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '841' });
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['ambiguous.txt'],
        expectedSource: await revision(sourcePath),
        artifactBytes: replacement,
      });
      intent = await stageNativeIntent(boundary, session, intent, replacement);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      const swapPath = join(input.workspace, `.sprint-coder-swap-${'a'.repeat(32)}`);
      await writeFile(swapPath, 'planted swap bytes\n');

      await expect(boundary.observeIntent(session, intent)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('ambiguous before\n');
      await expect(readFile(swapPath, 'utf8')).resolves.toBe('planted swap bytes\n');
      await expect(readFile(join(input.workspace, intent.temp!.leafName))).resolves.toEqual(
        replacement,
      );
      await boundary.closeSession(session);
    });

    it('creates, inspects, releases and removes an owned directory', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const session = await boundary.openSession({ ...input, fence: '842' });
      const ownership = directoryOwnership('d');
      const directoryPath = join(input.workspace, 'made');

      const created = await boundary.createDirectory(session, ['made'], ownership);
      expect(created).toEqual({
        state: 'present',
        identityDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      await expect(
        boundary.inspectDirectoryOwnership(session, ['made'], ownership),
      ).resolves.toEqual(created);
      await expect(readdir(directoryPath)).resolves.toEqual([ownership.markerLeafName]);
      await expect(boundary.observeDirectory(session, ['made'])).resolves.toEqual(created);
      await boundary.cleanupDirectoryOwnership(
        session,
        ['made'],
        created.identityDigest,
        ownership,
      );
      await expect(readdir(directoryPath)).resolves.toEqual([]);
      // The durable ownership proof outlives the visible marker.
      await expect(boundary.observeDirectory(session, ['made'])).resolves.toEqual(created);

      await boundary.removeDirectory(session, ['made'], created.identityDigest);
      await expect(lstat(directoryPath)).rejects.toMatchObject({ code: 'ENOENT' });
      await boundary.cleanupDirectoryRemoval(session, ['made'], created.identityDigest);
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await expect(boundary.observeDirectory(session, ['made'])).resolves.toEqual({
        state: 'absent',
      });
      await boundary.closeSession(session);
    });

    it('never claims or removes a directory it did not create', async () => {
      const input = await fixture();
      const existing = join(input.workspace, 'existing');
      await mkdir(existing);
      await writeFile(join(existing, 'keep.txt'), 'user windows bytes\n');
      const boundary = fixtureBoundary(input);
      const session = await boundary.openSession({ ...input, fence: '843' });
      const ownership = directoryOwnership('e');

      await expect(
        boundary.createDirectory(session, ['existing'], ownership),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await expect(
        boundary.inspectDirectoryOwnership(session, ['existing'], ownership),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      const observed = await boundary.observeDirectory(session, ['existing']);
      if (observed.state !== 'present') throw new Error('existing directory was not observed');
      await expect(
        boundary.removeDirectory(session, ['existing'], observed.identityDigest),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await expect(readdir(existing)).resolves.toEqual(['keep.txt']);
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await boundary.closeSession(session);
    });

    it('refuses a foreign token, a tampered marker and contents added after creation', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const session = await boundary.openSession({ ...input, fence: '844' });
      const ownership = directoryOwnership('f');
      const foreign = directoryOwnership('0');
      const directoryPath = join(input.workspace, 'made');
      const markerPath = join(directoryPath, ownership.markerLeafName);
      const created = await boundary.createDirectory(session, ['made'], ownership);

      await expect(
        boundary.inspectDirectoryOwnership(session, ['made'], foreign),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await expect(
        boundary.cleanupDirectoryOwnership(session, ['made'], created.identityDigest, foreign),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await writeFile(markerPath, '1'.repeat(64));
      await expect(
        boundary.inspectDirectoryOwnership(session, ['made'], ownership),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await expect(
        boundary.cleanupDirectoryOwnership(session, ['made'], created.identityDigest, ownership),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(markerPath, 'utf8')).resolves.toBe('1'.repeat(64));

      await writeFile(markerPath, ownership.token);
      await boundary.cleanupDirectoryOwnership(
        session,
        ['made'],
        created.identityDigest,
        ownership,
      );
      await writeFile(join(directoryPath, 'user.txt'), 'user windows bytes\n');
      await expect(
        boundary.removeDirectory(session, ['made'], created.identityDigest),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await rm(join(directoryPath, 'user.txt'));
      await expect(
        boundary.removeDirectory(session, ['made'], '2'.repeat(64)),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await expect(readdir(directoryPath)).resolves.toEqual([]);
      await expect(reservedLeaves(input.workspace)).resolves.toEqual([]);
      await boundary.closeSession(session);
    });

    it('rejects a non-reserved staged leaf in the raw native contract', async () => {
      const input = await fixture();
      const bytes = Buffer.from('must not become visible\n');
      const boundary = fixtureBoundary(input);
      const session = await boundary.openSession({ ...input, fence: '826' });
      const raw = require(nativeSafeFsAddonPath()) as {
        stageIntentArtifact(input: Record<string, unknown>, bytes: Buffer): unknown;
      };

      expect(() =>
        raw.stageIntentArtifact(
          {
            sessionId: session.id,
            intentId: 'forged-stage',
            intentDigest: '1'.repeat(64),
            recordDigest: '2'.repeat(64),
            revision: 1,
            kind: 'add',
            parentSegments: [],
            leafName: 'visible.txt',
            expectedContentHash: createHash('sha256').update(bytes).digest('hex'),
            expectedSize: bytes.byteLength,
            expectedMode: 0o100600,
          },
          bytes,
        ),
      ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
      await expect(readFile(join(input.workspace, 'visible.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await boundary.closeSession(session);
    });

    it('rejects a forged add shape before moving its staged artifact', async () => {
      const input = await fixture();
      const bytes = Buffer.from('shape-bound windows add\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '827' });
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['shape-target.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = await stageNativeIntent(boundary, session, intent, bytes);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      const raw = require(nativeSafeFsAddonPath()) as {
        applyIntentEffect(input: Record<string, unknown>): unknown;
      };

      expect(() =>
        raw.applyIntentEffect({
          sessionId: session.id,
          intentId: intent.id,
          intentDigest: intent.intentDigest,
          recordDigest: intent.recordDigest,
          revision: intent.revision,
          kind: 'add',
          sourceSegments: intent.sourceSegments,
          destinationSegments: ['forged-destination.txt'],
          auxiliarySegments: [...intent.temp!.parentSegments, intent.temp!.leafName],
          expectedSource: intent.expectedSource,
          expectedDestination: intent.expectedDestination,
          expectedAuxiliary: intent.auxObservation,
        }),
      ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
      await expect(readFile(join(input.workspace, 'shape-target.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(readFile(join(input.workspace, intent.temp!.leafName))).resolves.toEqual(bytes);
      await boundary.closeSession(session);
    });

    it('does not publish while another handle can write the staged artifact', async () => {
      const input = await fixture();
      const bytes = Buffer.from('exclusively verified windows add\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '828' });
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['exclusive-target.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = await stageNativeIntent(boundary, session, intent, bytes);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      const writer = await open(join(input.workspace, intent.temp!.leafName), 'r+');
      try {
        await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
          code: 'UNSAFE_PATH',
        } satisfies Partial<NativeSafeFsError>);
        await expect(readFile(join(input.workspace, 'exclusive-target.txt'))).rejects.toMatchObject(
          {
            code: 'ENOENT',
          },
        );
      } finally {
        await writer.close();
        await boundary.closeSession(session);
      }
    });

    it('holds one durable workspace lock and rejects stale fences after release', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const first = await boundary.openSession({ ...input, fence: '823' });
      await expect(boundary.openSession({ ...input, fence: '824' })).rejects.toMatchObject({
        code: 'LOCK_BUSY',
      } satisfies Partial<NativeSafeFsError>);
      await boundary.closeSession(first);
      await expect(boundary.openSession({ ...input, fence: '823' })).rejects.toMatchObject({
        code: 'STALE_FENCE',
      } satisfies Partial<NativeSafeFsError>);
      const second = await boundary.openSession({ ...input, fence: '824' });
      await boundary.closeSession(second);
    });

    it('does not roll the durable fence backward after synchronous invalidation', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const first = await boundary.openSession({ ...input, fence: '830' });
      await boundary.closeSession(first);
      boundary.invalidateWorkspace(input.workspaceKey, '840');

      await expect(boundary.openSession({ ...input, fence: '835' })).rejects.toMatchObject({
        code: 'STALE_FENCE',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(join(input.locks, `${input.workspaceKey}.lock`), 'utf8')).resolves.toBe(
        '830',
      );
    });

    it('durably invalidates and releases an active session at the same fence', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const active = await boundary.openSession({ ...input, fence: '860' });
      boundary.invalidateWorkspace(input.workspaceKey, '860');

      await expect(boundary.closeSession(active)).rejects.toMatchObject({
        code: 'STALE_SESSION',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(join(input.locks, `${input.workspaceKey}.lock`), 'utf8')).resolves.toBe(
        '860',
      );
      await expect(boundary.openSession({ ...input, fence: '860' })).rejects.toMatchObject({
        code: 'STALE_FENCE',
      } satisfies Partial<NativeSafeFsError>);
      const next = await boundary.openSession({ ...input, fence: '861' });
      await boundary.closeSession(next);
    });

    it('rejects a hardlink substituted durable lock without changing its other name', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const first = await boundary.openSession({ ...input, fence: '850' });
      await boundary.closeSession(first);
      const lockPath = join(input.locks, `${input.workspaceKey}.lock`);
      const protectedPath = join(input.root, 'protected.txt');
      await rm(lockPath);
      await writeFile(protectedPath, 'protected windows bytes\n');
      await link(protectedPath, lockPath);

      await expect(boundary.openSession({ ...input, fence: '851' })).rejects.toMatchObject({
        code: 'UNSAFE_LOCK',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(protectedPath, 'utf8')).resolves.toBe('protected windows bytes\n');
    });
  });

  describe('read-only verification session', () => {
    it.runIf(process.platform === 'win32')(
      'passes adversarial Windows native observer cases',
      async () => {
        const result = await execFileAsync(
          process.execPath,
          ['--test', join(__dirname, '../../native-safe-fs/sealed-observer.win.cases.mjs')],
          {
            env: { ...process.env, SPRINT_CODER_NATIVE_SAFE_FS_ADDON: nativeSafeFsAddonPath() },
            timeout: 15_000,
          },
        );
        expect(result.stdout).toContain('# fail 0');
        expect(result.stdout).toContain('# tests 11');
        // The explicit case-sensitive case requires Windows support and permission to enable it.
        expect(result.stdout).toMatch(/# pass (?:10|11)\b/);
      },
    );

    async function readSessionWorkspace(): Promise<{
      boundary: ReturnType<typeof loadNativeSafeFs>;
      root: string;
      open: () => ReturnType<ReturnType<typeof loadNativeSafeFs>['openReadSession']>;
    }> {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'native-safe-fs-read-session-')));
      cleanup.push(root);
      const lockDirectoryPath = await prepareNativeSafeFsLockDirectory(root);
      const boundary = loadNativeSafeFs({ addonPath: nativeSafeFsAddonPath(), lockDirectoryPath });
      const identity = await lstat(root, { bigint: true });
      return {
        boundary,
        root,
        open: () =>
          boundary.openReadSession({
            rootId: 'root-1',
            workspacePath: root,
            rootDev: String(identity.dev),
            rootIno: String(identity.ino),
            workspaceKey: 'a'.repeat(64),
          }),
      };
    }

    it('observes a sealed post-image, an absence, and a directory', async () => {
      const { boundary, root, open } = await readSessionWorkspace();
      await mkdir(join(root, 'nested'));
      await writeFile(join(root, 'nested', 'one-line.txt'), 'after');
      await mkdir(join(root, 'a-directory'));

      const session = open();
      try {
        expect(boundary.observeSealedPostImage(session, ['nested', 'one-line.txt'])).toEqual({
          kind: 'file',
          // sha256 of the raw bytes, which is exactly what the Edit Saga seals as its post hash.
          contentHash: createHash('sha256').update('after').digest('hex'),
          identityDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          size: 5,
        });
        expect(boundary.observeSealedPostImage(session, ['nested', 'gone.txt'])).toEqual({
          kind: 'absent',
        });
        expect(boundary.observeSealedPostImage(session, ['a-directory'])).toEqual({
          kind: 'directory',
        });
      } finally {
        boundary.closeReadSession(session);
      }
    });

    it('refuses an endpoint whose parent was replaced by a symlink', async () => {
      const { boundary, root, open } = await readSessionWorkspace();
      const decoy = join(root, 'decoy');
      await mkdir(decoy);
      await writeFile(join(decoy, 'one-line.txt'), 'after');
      await mkdir(join(root, 'nested'));
      await writeFile(join(root, 'nested', 'one-line.txt'), 'after');
      // Windows prevents the rename once the read session has pinned the root; install its
      // adversarial parent first. POSIX still exercises replacement after opening the session.
      if (process.platform === 'win32') {
        await rm(join(root, 'nested'), { recursive: true });
        await symlink(decoy, join(root, 'nested'), 'junction');
      }
      const session = open();
      try {
        if (process.platform !== 'win32') {
          await rm(join(root, 'nested'), { recursive: true });
          await symlink(decoy, join(root, 'nested'), 'dir');
        }
        // The bytes behind the link are identical; the openat chain never reaches them.
        expect(() => boundary.observeSealedPostImage(session, ['nested', 'one-line.txt'])).toThrow(
          expect.objectContaining({ code: 'UNSAFE_PATH' }),
        );
      } finally {
        boundary.closeReadSession(session);
      }
    });

    it('reports a non-regular endpoint as neither a file nor an absence', async () => {
      const { boundary, root, open } = await readSessionWorkspace();
      await writeFile(join(root, 'target.txt'), 'after');
      if (process.platform === 'win32')
        await link(join(root, 'target.txt'), join(root, 'link.txt'));
      else await symlink(join(root, 'target.txt'), join(root, 'link.txt'), 'file');

      const session = open();
      try {
        expect(boundary.observeSealedPostImage(session, ['link.txt'])).toEqual({ kind: 'other' });
      } finally {
        boundary.closeReadSession(session);
      }
    });

    it('refuses to open beside an exclusive mutation session and leaves its fence alone', async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'native-safe-fs-read-fence-')));
      cleanup.push(root);
      const lockRoot = await realpath(await mkdtemp(join(tmpdir(), 'native-safe-fs-read-locks-')));
      cleanup.push(lockRoot);
      const lockDirectory = await prepareNativeSafeFsLockDirectory(lockRoot);
      const boundary = loadNativeSafeFs({
        addonPath: nativeSafeFsAddonPath(),
        lockDirectoryPath: lockDirectory,
      });
      const identity = await lstat(root, { bigint: true });
      const workspaceKey = 'a'.repeat(64);
      const open = () =>
        boundary.openReadSession({
          rootId: 'root-1',
          workspacePath: root,
          rootDev: String(identity.dev),
          rootIno: String(identity.ino),
          workspaceKey,
        });
      const mutation = await boundary.openSession({
        rootId: 'root-1',
        workspacePath: root,
        rootDev: String(identity.dev),
        rootIno: String(identity.ino),
        workspaceKey,
        lockDirectoryPath: lockDirectory,
        fence: '1',
      });
      try {
        // Verification must never be able to elbow a live mutation aside.
        expect(open).toThrow(expect.objectContaining({ code: 'LOCK_BUSY' }));
      } finally {
        await boundary.closeSession(mutation);
      }

      // And it must not have consumed a fence generation: fence 2 is still the next one, which it
      // would not be if the read session had stored a fence of its own.
      const session = open();
      boundary.closeReadSession(session);
      const next = await boundary.openSession({
        rootId: 'root-1',
        workspacePath: root,
        rootDev: String(identity.dev),
        rootIno: String(identity.ino),
        workspaceKey,
        lockDirectoryPath: lockDirectory,
        fence: '2',
      });
      await boundary.closeSession(next);
    });
  });

  describe.skipIf(process.platform === 'win32')('POSIX backend', () => {
    it('canonicalizes a symlink-aliased userData path before binding the lock directory', async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'native-safe-fs-lock-canonical-')));
      cleanup.push(root);
      const userData = join(root, 'real-user-data');
      const alias = join(root, 'aliased-user-data');
      await mkdir(userData);
      await symlink(userData, alias, 'dir');

      const lockDirectory = await prepareNativeSafeFsLockDirectory(alias);

      expect(lockDirectory).toBe(await realpath(join(userData, 'native-safe-fs-locks')));
    });

    it('loads a N-API capability probe with the journaled mutation primitives enabled', async () => {
      const boundary = loadNativeSafeFs({ addonPath: nativeSafeFsAddonPath() });
      await expect(boundary.probe()).resolves.toMatchObject({
        available: true,
        apiVersion: 1,
        platform: process.platform,
        capabilities: {
          rootSession: true,
          workspaceLock: true,
          durableFence: true,
          synchronousInvalidation: true,
          mutation: true,
          mutationScope: 'full',
          directoryOwnership: 'workspace-probed',
        },
      });
    });

    it('pins the exact workspace root and monotonically fences later sessions', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const first = await boundary.openSession({ ...input, fence: '7' });
      expect(first).toMatchObject({ workspaceKey: input.workspaceKey, fence: '7' });
      await expect(boundary.openSession({ ...input, fence: '8' })).rejects.toMatchObject({
        code: 'LOCK_BUSY',
      } satisfies Partial<NativeSafeFsError>);
      await boundary.closeSession(first);
      await expect(boundary.openSession({ ...input, fence: '7' })).rejects.toMatchObject({
        code: 'STALE_FENCE',
      } satisfies Partial<NativeSafeFsError>);
      const second = await boundary.openSession({ ...input, fence: '8' });
      await boundary.closeSession(second);
    });

    it('invalidates the JavaScript session authority synchronously with the native fence', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const session = await boundary.openSession({ ...input, fence: '10' });
      boundary.assertSession(session);
      boundary.invalidateWorkspace(input.workspaceKey, '11');
      expect(() => boundary.assertSession(session)).toThrow(
        expect.objectContaining({ code: 'STALE_SESSION' }),
      );
      await expect(boundary.closeSession(session)).rejects.toMatchObject({ code: 'STALE_SESSION' });
    });

    it('queues root acquisition off the JavaScript call stack', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      let settled = false;
      const opening = boundary.openSession({ ...input, fence: '5' }).then((session) => {
        settled = true;
        return session;
      });
      expect(settled).toBe(false);
      const session = await opening;
      await boundary.closeSession(session);
    });

    it('rejects a lock directory that was not bound when the boundary loaded', async () => {
      const input = await fixture();
      const otherLocks = join(input.root, 'other-locks');
      await mkdir(otherLocks, { mode: 0o700 });
      const boundary = fixtureBoundary(input);
      await expect(
        boundary.openSession({ ...input, lockDirectoryPath: otherLocks, fence: '6' }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    });

    it('rejects root identity substitution and a symlink-selected root', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      await expect(
        boundary.openSession({ ...input, rootIno: '1', fence: '1' }),
      ).rejects.toMatchObject({
        code: 'ROOT_IDENTITY_CHANGED',
      } satisfies Partial<NativeSafeFsError>);
      const alias = join(input.root, 'workspace-alias');
      await symlink(input.workspace, alias);
      await expect(
        boundary.openSession({ ...input, workspacePath: alias, fence: '2' }),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
    });

    it('rejects symlink and hardlink substitution of the OS lock file', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const target = join(input.locks, 'target');
      await writeFile(target, 'lock');
      const lockPath = join(input.lockDirectoryPath, `${input.workspaceKey}.lock`);
      await symlink(target, lockPath);
      await expect(boundary.openSession({ ...input, fence: '1' })).rejects.toMatchObject({
        code: 'UNSAFE_LOCK',
      } satisfies Partial<NativeSafeFsError>);
      await rm(lockPath);
      await link(target, lockPath);
      await expect(boundary.openSession({ ...input, fence: '2' })).rejects.toMatchObject({
        code: 'UNSAFE_LOCK',
      } satisfies Partial<NativeSafeFsError>);
    });

    it('rejects a forged or already-closed session token', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const session = await boundary.openSession({ ...input, fence: '1' });
      expect(() => boundary.assertSession(session)).not.toThrow();
      expect(() => boundary.assertSession({ ...session, fence: '2' })).toThrow(
        expect.objectContaining({ code: 'STALE_SESSION' }),
      );
      expect(() => boundary.assertSession({ ...session, rootId: 'root-b' })).toThrow(
        expect.objectContaining({ code: 'STALE_SESSION' }),
      );
      await boundary.closeSession(session);
      expect(() => boundary.assertSession(session)).toThrow(
        expect.objectContaining({ code: 'STALE_SESSION' }),
      );
      await expect(boundary.closeSession(session)).rejects.toMatchObject({
        code: 'STALE_SESSION',
      } satisfies Partial<NativeSafeFsError>);
      await expect(
        boundary.closeSession({ ...session, id: 'forged-session-id' }),
      ).rejects.toMatchObject({ code: 'STALE_SESSION' } satisfies Partial<NativeSafeFsError>);
    });

    it('synchronously invalidates an active session and advances its fence', async () => {
      const input = await fixture();
      const boundary = fixtureBoundary(input);
      const session = await boundary.openSession({ ...input, fence: '10' });
      boundary.invalidateWorkspace(input.workspaceKey, '11');
      await expect(boundary.closeSession(session)).rejects.toMatchObject({
        code: 'STALE_SESSION',
      } satisfies Partial<NativeSafeFsError>);
      await expect(boundary.openSession({ ...input, fence: '11' })).rejects.toMatchObject({
        code: 'STALE_FENCE',
      } satisfies Partial<NativeSafeFsError>);
      const next = await boundary.openSession({ ...input, fence: '12' });
      await boundary.closeSession(next);
    });

    it('never rolls a durable fence backward on a lower invalidation', async () => {
      const input = await fixture();
      const addonPath = nativeSafeFsAddonPath();
      const boundary = fixtureBoundary(input, addonPath);
      const session = await boundary.openSession({ ...input, fence: '40' });
      boundary.invalidateWorkspace(input.workspaceKey, '5');
      expect(() => boundary.assertSession(session)).toThrow(
        expect.objectContaining({ code: 'STALE_SESSION' }),
      );
      await expect(boundary.closeSession(session)).rejects.toMatchObject({ code: 'STALE_SESSION' });
      await expect(childOpenOutcome(addonPath, { ...input, fence: '40' })).resolves.toBe(
        'STALE_FENCE',
      );
      await expect(childOpenOutcome(addonPath, { ...input, fence: '41' })).resolves.toBe('OPENED');
    });

    it('invalidates an opening session at the same fence', async () => {
      const input = await fixture();
      const addonPath = nativeSafeFsAddonPath();
      const boundary = fixtureBoundary(input, addonPath);
      const opening = boundary.openSession({ ...input, fence: '70' });
      boundary.invalidateWorkspace(input.workspaceKey, '70');
      await expect(opening).rejects.toMatchObject({ code: 'STALE_FENCE' });
      await expect(childOpenOutcome(addonPath, { ...input, fence: '70' })).resolves.toBe(
        'STALE_FENCE',
      );
      await expect(childOpenOutcome(addonPath, { ...input, fence: '71' })).resolves.toBe('OPENED');
    });

    it('excludes a second process while the workspace lock is held', async () => {
      const input = await fixture();
      const addonPath = nativeSafeFsAddonPath();
      const boundary = fixtureBoundary(input, addonPath);
      const session = await boundary.openSession({ ...input, fence: '20' });
      await expect(childOpenOutcome(addonPath, { ...input, fence: '21' })).resolves.toBe(
        'LOCK_BUSY',
      );
      await boundary.closeSession(session);
    });

    it('keeps exclusion when the durable lock leaf is unlinked and recreated', async () => {
      const input = await fixture();
      const addonPath = nativeSafeFsAddonPath();
      const boundary = fixtureBoundary(input, addonPath);
      const session = await boundary.openSession({ ...input, fence: '50' });
      const lockPath = join(input.lockDirectoryPath, `${input.workspaceKey}.lock`);
      await rm(lockPath);
      await writeFile(lockPath, '', { mode: 0o600 });
      await expect(childOpenOutcome(addonPath, { ...input, fence: '51' })).resolves.toBe(
        'LOCK_BUSY',
      );
      await boundary.closeSession(session);
    });

    it('rejects a durable fence from a fresh process after release', async () => {
      const input = await fixture();
      const addonPath = nativeSafeFsAddonPath();
      const boundary = fixtureBoundary(input, addonPath);
      const session = await boundary.openSession({ ...input, fence: '30' });
      await boundary.closeSession(session);
      await expect(childOpenOutcome(addonPath, { ...input, fence: '30' })).resolves.toBe(
        'STALE_FENCE',
      );
      await expect(childOpenOutcome(addonPath, { ...input, fence: '31' })).resolves.toBe('OPENED');
    });

    it('creates one directory relative to the pinned root without following symlinks', async () => {
      const input = await fixture();
      await mkdir(join(input.workspace, 'parent'));
      const outside = join(input.root, 'outside');
      await mkdir(outside);
      await symlink(outside, join(input.workspace, 'escape'));
      const boundary = fixtureBoundary(input);
      const session = await boundary.openSession({ ...input, fence: '32' });
      const ownershipToken = 'a'.repeat(64);
      const ownership = {
        markerLeafName: `.sprint-coder-mkdir-${ownershipToken.slice(0, 32)}`,
        token: ownershipToken,
      };

      await expect(boundary.observeDirectory(session, ['parent', 'child'])).resolves.toEqual({
        state: 'absent',
      });
      const created = await boundary.createDirectory(session, ['parent', 'child'], ownership);
      expect(created).toMatchObject({ state: 'present', identityDigest: expect.any(String) });
      expect((await lstat(join(input.workspace, 'parent', 'child'))).isDirectory()).toBe(true);
      await expect(boundary.observeDirectory(session, ['parent', 'child'])).resolves.toEqual(
        created,
      );
      await expect(
        boundary.inspectDirectoryOwnership(session, ['parent', 'child'], ownership),
      ).resolves.toEqual(created);
      const markerPath = join(input.workspace, 'parent', 'child', ownership.markerLeafName);
      await writeFile(markerPath, 'b'.repeat(64));
      await expect(
        boundary.inspectDirectoryOwnership(session, ['parent', 'child'], ownership),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await writeFile(markerPath, ownership.token);
      await expect(
        boundary.createDirectory(session, ['parent', 'child'], ownership),
      ).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(
        boundary.createDirectory(session, ['escape', 'child'], ownership),
      ).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(
        boundary.createDirectory(session, ['..', 'child'], ownership),
      ).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      } satisfies Partial<NativeSafeFsError>);
      await writeFile(join(input.workspace, 'parent', 'child', 'kept.txt'), 'kept');
      await expect(
        boundary.removeDirectory(session, ['parent', 'child'], created.identityDigest),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await rm(join(input.workspace, 'parent', 'child', 'kept.txt'));
      await expect(
        boundary.removeDirectory(session, ['parent', 'child'], '0'.repeat(64)),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await boundary.cleanupDirectoryOwnership(
        session,
        ['parent', 'child'],
        created.identityDigest,
        ownership,
      );
      await rmdir(join(input.workspace, 'parent', 'child'));
      await mkdir(join(input.workspace, 'parent', 'child'));
      await expect(
        boundary.removeDirectory(session, ['parent', 'child'], created.identityDigest),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      const replacement = await boundary.observeDirectory(session, ['parent', 'child']);
      expect(replacement.state).toBe('present');
      if (replacement.state !== 'present') {
        throw new Error('replacement directory was not observed');
      }
      expect(replacement.identityDigest).not.toBe(created.identityDigest);
      await expect(
        boundary.removeDirectory(session, ['parent', 'child'], replacement.identityDigest),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      await rmdir(join(input.workspace, 'parent', 'child'));
      await expect(boundary.observeDirectory(session, ['parent', 'child'])).resolves.toEqual({
        state: 'absent',
      });
      const detachedWorkspace = join(input.root, 'detached-workspace');
      await rename(input.workspace, detachedWorkspace);
      await mkdir(input.workspace);
      await mkdir(join(input.workspace, 'parent'));
      await expect(
        boundary.createDirectory(session, ['parent', 'detached-child'], ownership),
      ).rejects.toMatchObject({ code: 'UNSAFE_PATH' } satisfies Partial<NativeSafeFsError>);
      expect(existsSync(join(detachedWorkspace, 'parent', 'detached-child'))).toBe(false);
      expect(existsSync(join(input.workspace, 'parent', 'detached-child'))).toBe(false);
      await rm(input.workspace, { recursive: true });
      await rename(detachedWorkspace, input.workspace);
      await boundary.closeSession(session);
    });

    it
      .skipIf(!existsSync(nativeSafeFsTestAddonPath()))
      .each(['directory.after_stage', 'directory.after_publish'])(
      'resumes an owned mkdir after a subprocess crash at %s',
      async (point) => {
        const input = await fixture();
        await mkdir(join(input.workspace, 'parent'));
        const addonPath = nativeSafeFsTestAddonPath();
        const token = 'c'.repeat(64);
        const ownership = {
          markerLeafName: `.sprint-coder-mkdir-${token.slice(0, 32)}`,
          ownershipToken: token,
        };
        await expect(
          childDirectoryCrash({
            addonPath,
            session: { ...input, fence: '701' },
            method: 'createDirectory',
            payload: { pathSegments: ['parent', 'crash-child'], ...ownership },
            point,
          }),
        ).resolves.toBe(86);
        const boundary = fixtureBoundary(input, addonPath);
        const session = await boundary.openSession({ ...input, fence: '702' });
        const typedOwnership = { markerLeafName: ownership.markerLeafName, token };
        if (point === 'directory.after_stage')
          await expect(
            boundary.createDirectory(session, ['parent', 'crash-child'], typedOwnership),
          ).resolves.toMatchObject({ state: 'present' });
        await expect(
          boundary.inspectDirectoryOwnership(session, ['parent', 'crash-child'], typedOwnership),
        ).resolves.toMatchObject({ state: 'present' });
        await boundary.closeSession(session);
      },
    );

    it
      .skipIf(!existsSync(nativeSafeFsTestAddonPath()))
      .each(['directory.after_remove_stage', 'directory.after_remove_cleanup'])(
      'resumes an owned removal quarantine after a subprocess crash at %s',
      async (cleanupPoint) => {
        const input = await fixture();
        await mkdir(join(input.workspace, 'parent'));
        const addonPath = nativeSafeFsTestAddonPath();
        const boundary = fixtureBoundary(input, addonPath);
        const token = 'd'.repeat(64);
        const ownership = {
          markerLeafName: `.sprint-coder-mkdir-${token.slice(0, 32)}`,
          token,
        };
        let session = await boundary.openSession({ ...input, fence: '711' });
        const created = await boundary.createDirectory(
          session,
          ['parent', 'removed-after-crash'],
          ownership,
        );
        await boundary.cleanupDirectoryOwnership(
          session,
          ['parent', 'removed-after-crash'],
          created.identityDigest,
          ownership,
        );
        await boundary.closeSession(session);
        await expect(
          childDirectoryCrash({
            addonPath,
            session: { ...input, fence: '712' },
            method: 'removeDirectory',
            payload: {
              pathSegments: ['parent', 'removed-after-crash'],
              expectedIdentityDigest: created.identityDigest,
            },
            point: 'directory.after_quarantine',
          }),
        ).resolves.toBe(86);
        session = await boundary.openSession({ ...input, fence: '713' });
        await expect(
          boundary.removeDirectory(
            session,
            ['parent', 'removed-after-crash'],
            created.identityDigest,
          ),
        ).resolves.toBeUndefined();
        await boundary.closeSession(session);
        const privateQuarantine = join(
          input.root,
          `.sprint-coder-directory-quarantine-${input.workspaceKey.slice(0, 32)}`,
        );
        expect(existsSync(privateQuarantine)).toBe(true);
        await expect(
          childDirectoryCrash({
            addonPath,
            session: { ...input, fence: '714' },
            method: 'cleanupDirectoryRemoval',
            payload: {
              pathSegments: ['parent', 'removed-after-crash'],
              expectedIdentityDigest: created.identityDigest,
            },
            point: cleanupPoint,
          }),
        ).resolves.toBe(86);
        session = await boundary.openSession({ ...input, fence: '715' });
        await expect(
          boundary.cleanupDirectoryRemoval(
            session,
            ['parent', 'removed-after-crash'],
            created.identityDigest,
          ),
        ).resolves.toBeUndefined();
        await expect(
          boundary.cleanupDirectoryRemoval(
            session,
            ['parent', 'removed-after-crash'],
            created.identityDigest,
          ),
        ).resolves.toBeUndefined();
        await boundary.closeSession(session);
      },
    );

    it.skipIf(!existsSync(nativeSafeFsTestAddonPath()))(
      'refuses a private quarantine substitution at the final delete check',
      async () => {
        const input = await fixture();
        await mkdir(join(input.workspace, 'parent'));
        const addonPath = nativeSafeFsTestAddonPath();
        const boundary = fixtureBoundary(input, addonPath);
        const token = 'f'.repeat(64);
        const ownership = {
          markerLeafName: `.sprint-coder-mkdir-${token.slice(0, 32)}`,
          token,
        };
        const session = await boundary.openSession({ ...input, fence: '731' });
        const created = await boundary.createDirectory(
          session,
          ['parent', 'swap-delete'],
          ownership,
        );
        await boundary.cleanupDirectoryOwnership(
          session,
          ['parent', 'swap-delete'],
          created.identityDigest,
          ownership,
        );
        await boundary.removeDirectory(session, ['parent', 'swap-delete'], created.identityDigest);
        await boundary.closeSession(session);
        await expect(
          childDirectoryCleanupOutcome({
            addonPath,
            session: { ...input, fence: '732' },
            payload: {
              pathSegments: ['parent', 'swap-delete'],
              expectedIdentityDigest: created.identityDigest,
            },
            env: { SPRINT_CODER_NATIVE_SAFE_FS_SUBSTITUTE_PRIVATE_DELETE: '1' },
          }),
        ).resolves.toBe('UNSAFE_PATH');
        expect(existsSync(join(input.workspace, 'parent', 'swap-delete'))).toBe(false);
        const privateQuarantine = join(
          input.root,
          `.sprint-coder-directory-quarantine-${input.workspaceKey.slice(0, 32)}`,
        );
        const privateLeaf = `.sprint-coder-rmdir-delete-${created.identityDigest.slice(0, 32)}`;
        expect(existsSync(join(privateQuarantine, privateLeaf))).toBe(true);
        expect(existsSync(join(privateQuarantine, `${privateLeaf}-held`))).toBe(true);
      },
    );

    it.skipIf(!existsSync(nativeSafeFsTestAddonPath()) || !existsSync('/dev/shm'))(
      'cleans an owned directory when the app lock directory is on another filesystem',
      async () => {
        const input = await fixture();
        const crossFilesystemLocks = await mkdtemp('/dev/shm/sprint-coder-native-locks-');
        cleanup.push(crossFilesystemLocks);
        await chmod(crossFilesystemLocks, 0o700);
        const workspaceStats = await lstat(input.workspace, { bigint: true });
        const lockStats = await lstat(crossFilesystemLocks, { bigint: true });
        expect(lockStats.dev).not.toBe(workspaceStats.dev);
        const crossFilesystemInput = {
          ...input,
          locks: crossFilesystemLocks,
          lockDirectoryPath: crossFilesystemLocks,
        };
        await mkdir(join(input.workspace, 'parent'));
        const boundary = fixtureBoundary(crossFilesystemInput, nativeSafeFsTestAddonPath());
        const token = 'e'.repeat(64);
        const ownership = {
          markerLeafName: `.sprint-coder-mkdir-${token.slice(0, 32)}`,
          token,
        };
        const session = await boundary.openSession({ ...crossFilesystemInput, fence: '741' });
        const created = await boundary.createDirectory(
          session,
          ['parent', 'cross-filesystem-cleanup'],
          ownership,
        );
        await boundary.cleanupDirectoryOwnership(
          session,
          ['parent', 'cross-filesystem-cleanup'],
          created.identityDigest,
          ownership,
        );
        await boundary.removeDirectory(
          session,
          ['parent', 'cross-filesystem-cleanup'],
          created.identityDigest,
        );
        await expect(
          boundary.cleanupDirectoryRemoval(
            session,
            ['parent', 'cross-filesystem-cleanup'],
            created.identityDigest,
          ),
        ).resolves.toBeUndefined();
        expect(existsSync(join(input.workspace, 'parent', 'cross-filesystem-cleanup'))).toBe(false);
        await boundary.closeSession(session);
      },
    );

    it.skipIf(!existsSync(nativeSafeFsTestAddonPath()))(
      'refuses mkdir before any effect when the workspace authority parent is unavailable',
      async () => {
        const input = await fixture();
        await mkdir(join(input.workspace, 'parent'));
        await expect(
          childDirectoryOutcome({
            addonPath: nativeSafeFsTestAddonPath(),
            session: { ...input, fence: '751' },
            payload: {
              pathSegments: ['parent', 'unsupported-authority'],
              markerLeafName: `.sprint-coder-mkdir-${'a'.repeat(32)}`,
              ownershipToken: 'a'.repeat(64),
            },
            env: { SPRINT_CODER_NATIVE_SAFE_FS_AUTHORITY_UNAVAILABLE: '1' },
          }),
        ).resolves.toBe('UNSUPPORTED_PLATFORM');
        expect(existsSync(join(input.workspace, 'parent', 'unsupported-authority'))).toBe(false);
        expect(
          existsSync(
            join(input.workspace, 'parent', `.sprint-coder-mkdir-stage-${'a'.repeat(32)}`),
          ),
        ).toBe(false);
      },
    );

    it.skipIf(!existsSync(nativeSafeFsTestAddonPath()))(
      'refuses a mount-root mkdir without creating an authority or workspace artifact',
      async () => {
        const input = await fixture();
        await mkdir(join(input.workspace, 'parent'));
        await expect(
          childDirectoryOutcome({
            addonPath: nativeSafeFsTestAddonPath(),
            session: { ...input, fence: '752' },
            payload: {
              pathSegments: ['parent', 'mount-root-unsupported'],
              markerLeafName: `.sprint-coder-mkdir-${'b'.repeat(32)}`,
              ownershipToken: 'b'.repeat(64),
            },
            env: { SPRINT_CODER_NATIVE_SAFE_FS_AUTHORITY_CROSS_FILESYSTEM: '1' },
          }),
        ).resolves.toBe('UNSUPPORTED_PLATFORM');
        expect(
          existsSync(
            join(
              input.root,
              `.sprint-coder-directory-quarantine-${input.workspaceKey.slice(0, 32)}`,
            ),
          ),
        ).toBe(false);
        expect(existsSync(join(input.workspace, 'parent', 'mount-root-unsupported'))).toBe(false);
        expect(
          existsSync(
            join(input.workspace, 'parent', `.sprint-coder-mkdir-stage-${'b'.repeat(32)}`),
          ),
        ).toBe(false);
      },
    );

    it.skipIf(!existsSync(nativeSafeFsTestAddonPath()))(
      'reports unsupported workspace ownership metadata before publishing a directory',
      async () => {
        const input = await fixture();
        await mkdir(join(input.workspace, 'parent'));
        const token = 'e'.repeat(64);
        await expect(
          childDirectoryOutcome({
            addonPath: nativeSafeFsTestAddonPath(),
            session: { ...input, fence: '721' },
            payload: {
              pathSegments: ['parent', 'unsupported-owner'],
              markerLeafName: `.sprint-coder-mkdir-${token.slice(0, 32)}`,
              ownershipToken: token,
            },
            env: { SPRINT_CODER_NATIVE_SAFE_FS_XATTR_UNSUPPORTED: '1' },
          }),
        ).resolves.toBe('UNSUPPORTED_PLATFORM');
        expect(existsSync(join(input.workspace, 'parent', 'unsupported-owner'))).toBe(false);
        expect(
          existsSync(
            join(input.workspace, 'parent', `.sprint-coder-mkdir-stage-${token.slice(0, 32)}`),
          ),
        ).toBe(false);
      },
    );

    it('recovers the last checksummed fence after a partial append', async () => {
      const input = await fixture();
      const addonPath = nativeSafeFsAddonPath();
      const boundary = fixtureBoundary(input, addonPath);
      const session = await boundary.openSession({ ...input, fence: '60' });
      await boundary.closeSession(session);
      const lockPath = join(input.lockDirectoryPath, `${input.workspaceKey}.lock`);
      await appendFile(lockPath, 'v1 partial-record-without-newline');
      await expect(childOpenOutcome(addonPath, { ...input, fence: '60' })).resolves.toBe(
        'STALE_FENCE',
      );
      await expect(childOpenOutcome(addonPath, { ...input, fence: '61' })).resolves.toBe('OPENED');
    });

    it('observes source, destination, and journaled auxiliary paths from the pinned root', async () => {
      const input = await fixture();
      await mkdir(join(input.workspace, 'src'));
      await writeFile(join(input.workspace, 'src', 'before.txt'), 'before', { mode: 0o600 });
      const expectedSource = await revision(join(input.workspace, 'src', 'before.txt'));
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '80' });
      const intent = nativeIntent({
        session,
        kind: 'rename',
        sourceSegments: ['src', 'before.txt'],
        destinationSegments: ['src', 'after.txt'],
        expectedSource,
      });

      await expect(boundary.observeIntent(session, intent)).resolves.toEqual({
        source: expectedSource,
        destination: { state: 'absent' },
        auxiliary: { state: 'absent' },
      });
      await boundary.closeSession(session);
    });

    it('accepts only an exact digest-bound recovery execution on a newly fenced session', async () => {
      const input = await fixture();
      const boundary = mutationBoundary(fixtureBoundary(input));
      const originalSession = await boundary.openSession({ ...input, fence: '801' });
      const intent = nativeIntent({
        session: originalSession,
        kind: 'add',
        sourceSegments: ['recover.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: Buffer.from('recovered'),
      });
      await boundary.closeSession(originalSession);
      const recoverySession = await boundary.openSession({ ...input, fence: '802' });

      await expect(
        boundary.observeIntent(recoverySession, intent, {
          intentDigest: '0'.repeat(64),
          leaseFence: recoverySession.fence,
          nativeSessionId: recoverySession.id,
        }),
      ).rejects.toMatchObject({ code: 'STALE_SESSION' } satisfies Partial<NativeSafeFsError>);
      await expect(
        boundary.observeIntent(recoverySession, intent, {
          intentDigest: intent.intentDigest,
          leaseFence: recoverySession.fence,
          nativeSessionId: recoverySession.id,
        }),
      ).resolves.toEqual({
        source: { state: 'absent' },
        destination: { state: 'absent' },
        auxiliary: { state: 'absent' },
      });
      await boundary.closeSession(recoverySession);
    });

    it('rejects symlink, hardlink, and special-file observations without following them', async () => {
      const input = await fixture();
      await writeFile(join(input.workspace, 'target.txt'), 'target', { mode: 0o600 });
      const expectedSource = await revision(join(input.workspace, 'target.txt'));
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '81' });
      const unsafeLeaves = ['symlink.txt', 'hardlink.txt', 'fifo'];
      await symlink('target.txt', join(input.workspace, unsafeLeaves[0]!));
      await link(join(input.workspace, 'target.txt'), join(input.workspace, unsafeLeaves[1]!));
      await execFileAsync('mkfifo', [join(input.workspace, unsafeLeaves[2]!)]);

      for (const leaf of unsafeLeaves) {
        const intent = nativeIntent({
          session,
          kind: 'delete',
          sourceSegments: [leaf],
          expectedSource,
        });
        await expect(boundary.observeIntent(session, intent)).rejects.toMatchObject({
          code: 'UNSAFE_PATH',
        } satisfies Partial<NativeSafeFsError>);
      }
      await boundary.closeSession(session);
    });

    it('rejects unsafe segments and forged staged bytes inside the raw addon contract', async () => {
      const input = await fixture();
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '811' });
      const bytes = Buffer.from('sealed');
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['new.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'aux_pending' });
      const raw = require(nativeSafeFsAddonPath()) as Readonly<{
        observeIntent(input: Readonly<Record<string, unknown>>): Promise<unknown>;
        stageIntentArtifact(
          input: Readonly<Record<string, unknown>>,
          bytes: Buffer,
        ): Promise<unknown>;
        applyIntentEffect(input: Readonly<Record<string, unknown>>): Promise<unknown>;
        cleanupIntentAuxiliary(input: Readonly<Record<string, unknown>>): Promise<unknown>;
      }>;
      const journal = {
        sessionId: session.id,
        intentId: intent.id,
        intentDigest: intent.intentDigest,
        recordDigest: intent.recordDigest,
        revision: intent.revision,
      };
      expect(() =>
        raw.observeIntent({
          ...journal,
          sourceSegments: ['..'],
          destinationSegments: null,
          auxiliarySegments: null,
        }),
      ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
      expect(() =>
        raw.observeIntent({
          ...journal,
          revision: 1.5,
          sourceSegments: ['new.txt'],
          destinationSegments: null,
          auxiliarySegments: null,
        }),
      ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
      expect(() =>
        raw.stageIntentArtifact(
          {
            ...journal,
            parentSegments: null,
            leafName: intent.temp!.leafName,
            expectedContentHash: intent.temp!.expectedContentHash,
            expectedSize: intent.temp!.expectedSize,
            expectedMode: intent.temp!.expectedMode,
          },
          bytes,
        ),
      ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
      expect(() =>
        raw.stageIntentArtifact(
          {
            ...journal,
            parentSegments: [],
            leafName: 'not-a-journal-temp',
            expectedContentHash: intent.temp!.expectedContentHash,
            expectedSize: intent.temp!.expectedSize,
            expectedMode: intent.temp!.expectedMode,
          },
          bytes,
        ),
      ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
      expect(() =>
        raw.applyIntentEffect({
          ...journal,
          kind: 'rename',
          sourceSegments: ['new.txt'],
          destinationSegments: null,
          auxiliarySegments: [intent.temp!.leafName],
          expectedSource: { state: 'absent' },
          expectedDestination: { state: 'absent' },
          expectedAuxiliary: { state: 'absent' },
        }),
      ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
      expect(() =>
        raw.cleanupIntentAuxiliary({
          ...journal,
          auxiliarySegments: ['unowned-file.txt'],
          expectedAuxiliary: { state: 'absent' },
        }),
      ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
      await expect(
        raw.stageIntentArtifact(
          {
            ...journal,
            parentSegments: intent.temp!.parentSegments,
            leafName: intent.temp!.leafName,
            expectedContentHash: intent.temp!.expectedContentHash,
            expectedSize: intent.temp!.expectedSize,
            expectedMode: intent.temp!.expectedMode,
          },
          Buffer.from('forged'),
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      await expect(readFile(join(input.workspace, intent.temp!.leafName))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await boundary.closeSession(session);
    });

    it('rejects a workspace root namespace replacement instead of staging through the stale fd', async () => {
      const input = await fixture();
      const bytes = Buffer.from('must stay inside the selected workspace');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '812' });
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['new.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'aux_pending' });
      const movedWorkspace = join(input.root, 'moved-workspace');
      await rename(input.workspace, movedWorkspace);
      await mkdir(input.workspace);

      await expect(boundary.stageIntentArtifact(session, intent, bytes)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(join(movedWorkspace, intent.temp!.leafName))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(readFile(join(input.workspace, intent.temp!.leafName))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await boundary.closeSession(session);
    });

    it('stages only the sealed journal artifact asynchronously with exact bytes and mode', async () => {
      const input = await fixture();
      await mkdir(join(input.workspace, 'nested'));
      const bytes = Buffer.from('staged post-image\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '82' });
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['nested', 'new.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'aux_pending' });
      let settled = false;
      const staging = boundary.stageIntentArtifact(session, intent, bytes).then((value) => {
        settled = true;
        return value;
      });
      expect(settled).toBe(false);
      const observed = await staging;
      expect(observed).toEqual(
        await revision(join(input.workspace, 'nested', intent.temp!.leafName)),
      );
      expect(observed).toMatchObject({
        contentHash: intent.artifact!.contentHash,
        size: bytes.byteLength,
        mode: 0o100600,
        nlink: 1,
      });
      await expect(
        readFile(join(input.workspace, 'nested', intent.temp!.leafName)),
      ).resolves.toEqual(bytes);
      await boundary.closeSession(session);
    });

    it('applies and cleans a journaled add with kernel no-replace semantics', async () => {
      const input = await fixture();
      const bytes = Buffer.from('added\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '821' });
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['added.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = await stageNativeIntent(boundary, session, intent, bytes);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

      const effect = await boundary.applyIntentEffect(session, intent);
      expect(effect).toEqual({
        source: intent.auxObservation,
        destination: { state: 'absent' },
        auxiliary: { state: 'absent' },
      });
      expect(await readFile(join(input.workspace, 'added.txt'))).toEqual(bytes);
      intent = transitionNativeMutationIntent(intent, {
        state: 'effect_observed',
        effectObservation: effect,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
      await expect(boundary.cleanupIntentAuxiliary(session, intent)).resolves.toEqual({
        state: 'absent',
      });
      await boundary.closeSession(session);
    });

    it('atomically exchanges a journaled update and cleans only the displaced exact inode', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'updated.txt');
      await writeFile(sourcePath, 'before\n', { mode: 0o640 });
      const expectedSource = await revision(sourcePath);
      const bytes = Buffer.from('after\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '822' });
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['updated.txt'],
        expectedSource,
        artifactBytes: bytes,
      });
      intent = await stageNativeIntent(boundary, session, intent, bytes);
      const staged = intent.auxObservation!;
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

      const effect = await boundary.applyIntentEffect(session, intent);
      expect(effect).toEqual({
        source: staged,
        destination: { state: 'absent' },
        auxiliary: expectedSource,
      });
      expect(await readFile(sourcePath)).toEqual(bytes);
      expect(await readFile(join(input.workspace, intent.temp!.leafName))).toEqual(
        Buffer.from('before\n'),
      );
      intent = transitionNativeMutationIntent(intent, {
        state: 'effect_observed',
        effectObservation: effect,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
      await expect(boundary.cleanupIntentAuxiliary(session, intent)).resolves.toEqual({
        state: 'absent',
      });
      await expect(readFile(join(input.workspace, intent.temp!.leafName))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(boundary.cleanupIntentAuxiliary(session, intent)).resolves.toEqual({
        state: 'absent',
      });
      await boundary.closeSession(session);
    });

    it('moves a journaled delete to its exact tombstone and cleans it durably', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'deleted.txt');
      await writeFile(sourcePath, 'delete me\n', { mode: 0o600 });
      const expectedSource = await revision(sourcePath);
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '823' });
      let intent = nativeIntent({
        session,
        kind: 'delete',
        sourceSegments: ['deleted.txt'],
        expectedSource,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

      const effect = await boundary.applyIntentEffect(session, intent);
      expect(effect).toEqual({
        source: { state: 'absent' },
        destination: { state: 'absent' },
        auxiliary: expectedSource,
      });
      await expect(readFile(sourcePath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(join(input.workspace, intent.tombstone!.leafName))).toEqual(
        Buffer.from('delete me\n'),
      );
      intent = transitionNativeMutationIntent(intent, {
        state: 'effect_observed',
        effectObservation: effect,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
      await expect(boundary.cleanupIntentAuxiliary(session, intent)).resolves.toEqual({
        state: 'absent',
      });
      await boundary.closeSession(session);
    });

    it('moves a journaled rename across parents without replacing a destination', async () => {
      const input = await fixture();
      await mkdir(join(input.workspace, 'from'));
      await mkdir(join(input.workspace, 'to'));
      const sourcePath = join(input.workspace, 'from', 'source.txt');
      const destinationPath = join(input.workspace, 'to', 'destination.txt');
      await writeFile(sourcePath, 'rename me\n', { mode: 0o600 });
      const expectedSource = await revision(sourcePath);
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '824' });
      let intent = nativeIntent({
        session,
        kind: 'rename',
        sourceSegments: ['from', 'source.txt'],
        destinationSegments: ['to', 'destination.txt'],
        expectedSource,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });

      await expect(boundary.applyIntentEffect(session, intent)).resolves.toEqual({
        source: { state: 'absent' },
        destination: expectedSource,
        auxiliary: { state: 'absent' },
      });
      await expect(readFile(sourcePath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(destinationPath)).toEqual(Buffer.from('rename me\n'));
      await boundary.closeSession(session);
    });

    it('never replaces an external add target and keeps the staged artifact recoverable', async () => {
      const input = await fixture();
      const bytes = Buffer.from('managed\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '825' });
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['collision.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = await stageNativeIntent(boundary, session, intent, bytes);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      await writeFile(join(input.workspace, 'collision.txt'), 'external\n', { mode: 0o600 });

      await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(join(input.workspace, 'collision.txt'), 'utf8')).resolves.toBe(
        'external\n',
      );
      expect(await readFile(join(input.workspace, intent.temp!.leafName))).toEqual(bytes);
      await boundary.closeSession(session);
    });

    it('rejects an externally modified update source and preserves both revisions', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'modified-before-update.txt');
      await writeFile(sourcePath, 'journal preimage\n', { mode: 0o600 });
      const expectedSource = await revision(sourcePath);
      const bytes = Buffer.from('managed postimage\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '826' });
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['modified-before-update.txt'],
        expectedSource,
        artifactBytes: bytes,
      });
      intent = await stageNativeIntent(boundary, session, intent, bytes);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      await writeFile(sourcePath, 'external revision\n', { mode: 0o600 });

      await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('external revision\n');
      expect(await readFile(join(input.workspace, intent.temp!.leafName))).toEqual(bytes);
      await boundary.closeSession(session);
    });

    it('rejects a rename destination collision without moving either file', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'rename-source.txt');
      const destinationPath = join(input.workspace, 'rename-destination.txt');
      await writeFile(sourcePath, 'managed source\n', { mode: 0o600 });
      const expectedSource = await revision(sourcePath);
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '827' });
      let intent = nativeIntent({
        session,
        kind: 'rename',
        sourceSegments: ['rename-source.txt'],
        destinationSegments: ['rename-destination.txt'],
        expectedSource,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      await writeFile(destinationPath, 'external destination\n', { mode: 0o600 });

      await expect(boundary.applyIntentEffect(session, intent)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(sourcePath, 'utf8')).resolves.toBe('managed source\n');
      await expect(readFile(destinationPath, 'utf8')).resolves.toBe('external destination\n');
      await boundary.closeSession(session);
    });

    it('refuses to clean an auxiliary inode whose content changed after the effect', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'cleanup-content.txt');
      await writeFile(sourcePath, 'preimage\n', { mode: 0o600 });
      const expectedSource = await revision(sourcePath);
      const bytes = Buffer.from('postimage\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '828' });
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['cleanup-content.txt'],
        expectedSource,
        artifactBytes: bytes,
      });
      intent = await stageNativeIntent(boundary, session, intent, bytes);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      const effect = await boundary.applyIntentEffect(session, intent);
      intent = transitionNativeMutationIntent(intent, {
        state: 'effect_observed',
        effectObservation: effect,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
      const auxiliaryPath = join(input.workspace, intent.temp!.leafName);
      await appendFile(auxiliaryPath, 'external mutation\n');

      await expect(boundary.cleanupIntentAuxiliary(session, intent)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(auxiliaryPath, 'utf8')).resolves.toBe('preimage\nexternal mutation\n');
      await expect(readFile(sourcePath)).resolves.toEqual(bytes);
      await boundary.closeSession(session);
    });

    it('refuses to clean an auxiliary inode after an external hardlink is added', async () => {
      const input = await fixture();
      const sourcePath = join(input.workspace, 'cleanup-link.txt');
      await writeFile(sourcePath, 'preimage\n', { mode: 0o600 });
      const expectedSource = await revision(sourcePath);
      const bytes = Buffer.from('postimage\n');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '829' });
      let intent = nativeIntent({
        session,
        kind: 'update',
        sourceSegments: ['cleanup-link.txt'],
        expectedSource,
        artifactBytes: bytes,
      });
      intent = await stageNativeIntent(boundary, session, intent, bytes);
      intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
      const effect = await boundary.applyIntentEffect(session, intent);
      intent = transitionNativeMutationIntent(intent, {
        state: 'effect_observed',
        effectObservation: effect,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
      const auxiliaryPath = join(input.workspace, intent.temp!.leafName);
      const externalLinkPath = join(input.workspace, 'external-hardlink.txt');
      await link(auxiliaryPath, externalLinkPath);

      await expect(boundary.cleanupIntentAuxiliary(session, intent)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(auxiliaryPath, 'utf8')).resolves.toBe('preimage\n');
      await expect(readFile(externalLinkPath, 'utf8')).resolves.toBe('preimage\n');
      await boundary.closeSession(session);
    });

    it('fails closed on a staged-name collision and after synchronous session invalidation', async () => {
      const input = await fixture();
      const bytes = Buffer.from('post-image');
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '83' });
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['new.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'aux_pending' });
      const tempPath = join(input.workspace, intent.temp!.leafName);
      await writeFile(tempPath, 'external', { mode: 0o600 });
      await expect(boundary.stageIntentArtifact(session, intent, bytes)).rejects.toMatchObject({
        code: 'UNSAFE_PATH',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(tempPath, 'utf8')).resolves.toBe('external');

      await rm(tempPath);
      boundary.invalidateWorkspace(input.workspaceKey, '84');
      await expect(boundary.stageIntentArtifact(session, intent, bytes)).rejects.toMatchObject({
        code: 'STALE_SESSION',
      } satisfies Partial<NativeSafeFsError>);
      await expect(readFile(tempPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('never reports staging success after invalidation races a one-megabyte async stage', async () => {
      const input = await fixture();
      const bytes = Buffer.alloc(1024 * 1024, 0x5a);
      const boundary = mutationBoundary(fixtureBoundary(input));
      const session = await boundary.openSession({ ...input, fence: '85' });
      let intent = nativeIntent({
        session,
        kind: 'add',
        sourceSegments: ['large.txt'],
        expectedSource: { state: 'absent' },
        artifactBytes: bytes,
      });
      intent = transitionNativeMutationIntent(intent, { state: 'aux_pending' });
      const staging = boundary.stageIntentArtifact(session, intent, bytes);
      boundary.invalidateWorkspace(input.workspaceKey, '86');
      await expect(staging).rejects.toMatchObject({ code: 'STALE_SESSION' });
      const tempPath = join(input.workspace, intent.temp!.leafName);
      const stagedOrError = await readFile(tempPath).catch((error: unknown) => error);
      if (Buffer.isBuffer(stagedOrError)) expect(stagedOrError).toEqual(bytes);
      else expect(stagedOrError).toMatchObject({ code: 'ENOENT' });
    });

    describe.runIf(existsSync(nativeSafeFsTestAddonPath()))(
      'deterministic native platform gate',
      () => {
        it('keeps test control out of the production addon', () => {
          const production = require(nativeSafeFsAddonPath()) as Record<string, unknown>;
          const testing = require(nativeSafeFsTestAddonPath()) as Record<string, unknown>;
          expect(production).not.toHaveProperty('configureTestControl');
          expect(production).not.toHaveProperty('armTestControl');
          expect(production).not.toHaveProperty('releaseTestControl');
          expect(testing).toHaveProperty('configureTestControl');
        });

        it('fails an unsupported atomic primitive before mutation and preserves the staged artifact', async () => {
          const input = await fixture();
          const bytes = Buffer.from('managed artifact\n');
          const boundary = mutationBoundary(fixtureBoundary(input, nativeSafeFsTestAddonPath()));
          const session = await boundary.openSession({ ...input, fence: '901' });
          let intent = nativeIntent({
            session,
            kind: 'add',
            sourceSegments: ['unsupported.txt'],
            expectedSource: { state: 'absent' },
            artifactBytes: bytes,
          });
          intent = await stageNativeIntent(boundary, session, intent, bytes);
          intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
          const { control, token } = nativeTestControl();
          control.armTestControl({
            token,
            point: 'effect.before_kernel_call',
            failure: 'ENOSYS',
          });

          const applying = boundary.applyIntentEffect(session, intent);
          await waitForTestBarrier(control, token);
          control.releaseTestControl(token);
          await expect(applying).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' });
          await expect(readFile(join(input.workspace, 'unsupported.txt'))).rejects.toMatchObject({
            code: 'ENOENT',
          });
          await expect(readFile(join(input.workspace, intent.temp!.leafName))).resolves.toEqual(
            bytes,
          );
          await boundary.closeSession(session);
        });

        it('never reports success when directory durability fails after an atomic effect', async () => {
          const input = await fixture();
          const bytes = Buffer.from('durability unknown\n');
          const boundary = mutationBoundary(fixtureBoundary(input, nativeSafeFsTestAddonPath()));
          const session = await boundary.openSession({ ...input, fence: '902' });
          let intent = nativeIntent({
            session,
            kind: 'add',
            sourceSegments: ['fsync-fault.txt'],
            expectedSource: { state: 'absent' },
            artifactBytes: bytes,
          });
          intent = await stageNativeIntent(boundary, session, intent, bytes);
          intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
          const { control, token } = nativeTestControl();
          control.armTestControl({
            token,
            point: 'effect.before_fsync.source',
            failure: 'EIO',
          });

          const applying = boundary.applyIntentEffect(session, intent);
          await waitForTestBarrier(control, token);
          control.releaseTestControl(token);
          await expect(applying).rejects.toMatchObject({ code: 'NATIVE_FAILURE' });
          await expect(readFile(join(input.workspace, 'fsync-fault.txt'))).resolves.toEqual(bytes);
          await expect(
            readFile(join(input.workspace, intent.temp!.leafName)),
          ).rejects.toMatchObject({
            code: 'ENOENT',
          });
          await boundary.closeSession(session);
        });

        it('invalidates before the authority lock without executing the armed effect', async () => {
          const input = await fixture();
          const bytes = Buffer.from('must not publish\n');
          const boundary = mutationBoundary(fixtureBoundary(input, nativeSafeFsTestAddonPath()));
          const session = await boundary.openSession({ ...input, fence: '903' });
          let intent = nativeIntent({
            session,
            kind: 'add',
            sourceSegments: ['revoked.txt'],
            expectedSource: { state: 'absent' },
            artifactBytes: bytes,
          });
          intent = await stageNativeIntent(boundary, session, intent, bytes);
          intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
          const { control, token } = nativeTestControl();
          control.armTestControl({
            token,
            point: 'effect.before_authority_lock',
            failure: '',
          });

          const applying = boundary.applyIntentEffect(session, intent);
          await waitForTestBarrier(control, token);
          boundary.invalidateWorkspace(input.workspaceKey, '904');
          control.releaseTestControl(token);
          await expect(applying).rejects.toMatchObject({ code: 'STALE_SESSION' });
          await expect(readFile(join(input.workspace, 'revoked.txt'))).rejects.toMatchObject({
            code: 'ENOENT',
          });
          await expect(readFile(join(input.workspace, intent.temp!.leafName))).resolves.toEqual(
            bytes,
          );
        });

        it('revalidates a staged leaf after the last deterministic race barrier', async () => {
          const input = await fixture();
          const bytes = Buffer.from('sealed managed bytes\n');
          const boundary = mutationBoundary(fixtureBoundary(input, nativeSafeFsTestAddonPath()));
          const session = await boundary.openSession({ ...input, fence: '906' });
          let intent = nativeIntent({
            session,
            kind: 'add',
            sourceSegments: ['leaf-race.txt'],
            expectedSource: { state: 'absent' },
            artifactBytes: bytes,
          });
          intent = await stageNativeIntent(boundary, session, intent, bytes);
          intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
          const tempPath = join(input.workspace, intent.temp!.leafName);
          const retainedPath = join(input.workspace, 'retained-managed-artifact');
          const { control, token } = nativeTestControl();
          control.armTestControl({
            token,
            point: 'effect.before_kernel_call',
            failure: '',
          });

          const applying = boundary.applyIntentEffect(session, intent);
          await waitForTestBarrier(control, token);
          await rename(tempPath, retainedPath);
          await writeFile(tempPath, 'forged replacement\n', { mode: 0o600 });
          control.releaseTestControl(token);
          await expect(applying).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
          await expect(readFile(join(input.workspace, 'leaf-race.txt'))).rejects.toMatchObject({
            code: 'ENOENT',
          });
          await expect(readFile(retainedPath)).resolves.toEqual(bytes);
          await expect(readFile(tempPath, 'utf8')).resolves.toBe('forged replacement\n');
          await boundary.closeSession(session);
        });

        it('revalidates a moved parent and never mutates through a detached directory fd', async () => {
          const input = await fixture();
          await mkdir(join(input.workspace, 'nested'));
          const bytes = Buffer.from('must remain in selected workspace\n');
          const boundary = mutationBoundary(fixtureBoundary(input, nativeSafeFsTestAddonPath()));
          const session = await boundary.openSession({ ...input, fence: '907' });
          let intent = nativeIntent({
            session,
            kind: 'add',
            sourceSegments: ['nested', 'parent-race.txt'],
            expectedSource: { state: 'absent' },
            artifactBytes: bytes,
          });
          intent = await stageNativeIntent(boundary, session, intent, bytes);
          intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
          const detachedParent = join(input.root, 'detached-parent');
          const { control, token } = nativeTestControl();
          control.armTestControl({
            token,
            point: 'effect.before_kernel_call',
            failure: '',
          });

          const applying = boundary.applyIntentEffect(session, intent);
          await waitForTestBarrier(control, token);
          await rename(join(input.workspace, 'nested'), detachedParent);
          await mkdir(join(input.workspace, 'nested'));
          control.releaseTestControl(token);
          await expect(applying).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
          await expect(readFile(join(detachedParent, 'parent-race.txt'))).rejects.toMatchObject({
            code: 'ENOENT',
          });
          await expect(readFile(join(detachedParent, intent.temp!.leafName))).resolves.toEqual(
            bytes,
          );
          await expect(
            readFile(join(input.workspace, 'nested', 'parent-race.txt')),
          ).rejects.toMatchObject({ code: 'ENOENT' });
          await boundary.closeSession(session);
        });

        it('rehashes cleanup after a deterministic in-place mutation and preserves the auxiliary', async () => {
          const input = await fixture();
          const sourcePath = join(input.workspace, 'cleanup-race.txt');
          await writeFile(sourcePath, 'preimage\n', { mode: 0o600 });
          const expectedSource = await revision(sourcePath);
          const bytes = Buffer.from('postimage\n');
          const boundary = mutationBoundary(fixtureBoundary(input, nativeSafeFsTestAddonPath()));
          const session = await boundary.openSession({ ...input, fence: '905' });
          let intent = nativeIntent({
            session,
            kind: 'update',
            sourceSegments: ['cleanup-race.txt'],
            expectedSource,
            artifactBytes: bytes,
          });
          intent = await stageNativeIntent(boundary, session, intent, bytes);
          intent = transitionNativeMutationIntent(intent, { state: 'effect_pending' });
          const effect = await boundary.applyIntentEffect(session, intent);
          intent = transitionNativeMutationIntent(intent, {
            state: 'effect_observed',
            effectObservation: effect,
          });
          intent = transitionNativeMutationIntent(intent, { state: 'cleanup_pending' });
          const auxiliaryPath = join(input.workspace, intent.temp!.leafName);
          const { control, token } = nativeTestControl();
          control.armTestControl({
            token,
            point: 'cleanup.before_unlink',
            failure: '',
          });

          const cleaning = boundary.cleanupIntentAuxiliary(session, intent);
          await waitForTestBarrier(control, token);
          await appendFile(auxiliaryPath, 'external mutation\n');
          control.releaseTestControl(token);
          await expect(cleaning).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
          await expect(readFile(auxiliaryPath, 'utf8')).resolves.toBe(
            'preimage\nexternal mutation\n',
          );
          await boundary.closeSession(session);
        });
      },
    );

    it('loads the addon in the Electron runtime ABI', async () => {
      const electronExecutable = require('electron') as string;
      const source = [
        'const addon = require(process.argv[1]);',
        'process.stdout.write(JSON.stringify(addon.probe()));',
      ].join('\n');
      const result = await execFileAsync(
        electronExecutable,
        ['-e', source, nativeSafeFsAddonPath()],
        {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        },
      );
      expect(JSON.parse(result.stdout)).toMatchObject({ available: true, apiVersion: 1 });
    });
  });
});

describe('resolveNativeSafeFsAddonLocation (packaged addon path resolution)', () => {
  it('leaves the dev-relative path unchanged when not running from inside app.asar', () => {
    const dirname = join(process.cwd(), 'fixtures', 'apps', 'desktop', 'src', 'main');
    const location = resolveNativeSafeFsAddonLocation(dirname);
    expect(location).toEqual({
      addonPath: join(
        process.cwd(),
        'fixtures',
        'apps',
        'desktop',
        'native-safe-fs',
        'build',
        'Release',
        'sprint_coder_native_safe_fs.node',
      ),
      loadedFromUnpacked: false,
    });
  });

  it('redirects into the app.asar.unpacked sibling when the bundle runs from inside app.asar', () => {
    const dirname = join(
      process.cwd(),
      'Applications',
      'Sprint Coder.app',
      'Contents',
      'Resources',
      'app.asar',
      '.vite',
      'build',
    );
    const location = resolveNativeSafeFsAddonLocation(dirname);
    expect(location).toEqual({
      addonPath: join(
        process.cwd(),
        'Applications',
        'Sprint Coder.app',
        'Contents',
        'Resources',
        'app.asar.unpacked',
        'native-safe-fs',
        'build',
        'Release',
        'sprint_coder_native_safe_fs.node',
      ),
      loadedFromUnpacked: true,
    });
    expect(location.addonPath).not.toContain(`${sep}app.asar${sep}`);
  });

  it('resolves the same packaged layout regardless of install location', () => {
    const dirname = join(process.cwd(), 'opt', 'example', 'app.asar', '.vite', 'build');
    const location = resolveNativeSafeFsAddonLocation(dirname);
    expect(location.loadedFromUnpacked).toBe(true);
    expect(location.addonPath).toBe(
      join(
        process.cwd(),
        'opt',
        'example',
        'app.asar.unpacked',
        'native-safe-fs',
        'build',
        'Release',
        'sprint_coder_native_safe_fs.node',
      ),
    );
  });

  it('keeps nativeSafeFsAddonPath() and nativeSafeFsAddonLocation() consistent for the running module', () => {
    const location = nativeSafeFsAddonLocation();
    expect(location.addonPath).toBe(nativeSafeFsAddonPath());
    expect(location.loadedFromUnpacked).toBe(false);
  });
});
