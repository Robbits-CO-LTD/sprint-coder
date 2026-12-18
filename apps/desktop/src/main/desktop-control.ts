import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import {
  DESKTOP_CONTROL_MAC_HELPER,
  desktopControlExecutableName,
  desktopControlPackaged,
  desktopControlSupported,
} from './desktop-control-build';
import {
  DESKTOP_CONTROL_MAC_URL_BROWSERS,
  DESKTOP_CONTROL_URL_BROWSERS,
  desktopControlLaunchUrl,
  desktopControlMacUrlBrowser,
  desktopControlMacUrlBrowserById,
  desktopControlUrlBrowser,
} from './desktop-control-launch-url';
import { startMenuShortcuts, type StartMenuShortcut } from './desktop-control-start-menu';
import { applyWindowsAcl } from './native-file-publication';
import { queryNativeProcessIdentity } from './native-process-identity';
import { secureLogger } from './secure-logger';

/**
 * Sprint Coder's desktop control is the desktop-control executable that ships with the app: one
 * native CLI built from the source in this repository, sealed by the SHA-256 its build (and, in
 * a package, the signing step) wrote to the `.sha256` manifest beside it (see
 * `desktop-control-build.ts`). The agent runs it through its ordinary shell tool, so the command
 * approval and Stop that already cover every shell command cover it too.
 *
 * Only the shipped copy is used: the packaged app's resources, or, in a development run, the
 * build output in the repository. No environment variable or PATH lookup can point it
 * elsewhere. A file whose bytes are not the sealed ones is not the desktop-control executable,
 * and then the guidance is left out entirely. Windows x64 and Apple silicon macOS (whose package
 * does not ship it yet, so only a development run has it there); elsewhere this is always `null`.
 */
export type DesktopControlLookup = Readonly<{
  platform?: NodeJS.Platform;
  arch?: string;
  /** Whether this is the packaged app; otherwise a development run from the repository. */
  packaged?: boolean;
  resourcesPath?: string;
  /** The repository root whose desktop-control build output is used in a development run. */
  repositoryRoot?: string;
  /** SHA-256 (hex) of the file's current bytes, or `null` when it is not a readable file. */
  contentDigest?: (path: string) => string | null;
  /** The SHA-256 (hex) sealed in the file's `.sha256` manifest, or `null` when there is none. */
  sealedDigest?: (path: string) => string | null;
  realpath?: (path: string) => string;
  /** The Start menu's shortcuts for `launch <name>`, or `null` when they are not read. */
  startMenuShortcuts?: () => readonly StartMenuShortcut[] | null;
  /** Whether the path is an existing regular file. */
  isFile?: (path: string) => boolean;
  /** The environment the paths of shortcuts and the system folders are read with. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Sprint Coder's own executable, which `launch` refuses (`process.execPath` by default). */
  ownExecutable?: string;
  /**
   * macOS: the folders `launch <name>` looks the app up in (`MAC_APPLICATION_FOLDERS` and the
   * user's own Applications folder by default).
   */
  macApplicationFolders?: readonly string[];
  /** macOS: the `CFBundleIdentifier` of an app bundle, or `null` when it cannot be read. */
  bundleIdentifier?: (bundle: string) => string | null;
  /**
   * macOS: the paths of the app bundles with this bundle id (Spotlight by default), or `null` when
   * they cannot be read. Only a hint: each path is still checked against the folders and its own
   * `CFBundleIdentifier`.
   */
  bundlesWithIdentifier?: (id: string) => readonly string[] | null;
}>;

/**
 * Where the shipped file should be: `null` where desktop control is not built, and `''` in a
 * packaged app whose resources folder is unknown.
 */
function shippedCandidate(lookup: DesktopControlLookup): Readonly<{
  path: string;
  packaged: boolean;
}> | null {
  const platform = lookup.platform ?? process.platform;
  const arch = lookup.arch ?? process.arch;
  if (!desktopControlSupported(platform, arch)) return null;
  const paths = platform === 'win32' ? win32 : posix;
  const name = desktopControlExecutableName(platform);
  const packaged = lookup.packaged ?? __dirname.includes('app.asar');
  if (packaged) {
    // Not shipped in this platform's package yet: off, and not reported as missing.
    if (!desktopControlPackaged(platform, arch)) return null;
    const resources = lookup.resourcesPath ?? process.resourcesPath;
    if (typeof resources !== 'string' || !paths.isAbsolute(resources))
      return { path: '', packaged };
    return { path: paths.join(resources, name), packaged };
  }
  // `.vite/build` (the built main) and `src/main` (tests) are both four levels below the root.
  const root = lookup.repositoryRoot ?? resolve(__dirname, '..', '..', '..', '..');
  return { path: paths.join(root, ...DEVELOPMENT_BUILD_FOLDER, name), packaged };
}

/** The build output in the repository that a development run uses. */
const DEVELOPMENT_BUILD_FOLDER = ['apps', 'desktop', 'desktop-control', 'build', 'Release'];

/** The shipped file and the digest it is sealed with, when its bytes are the sealed ones. */
function shippedDesktopControl(
  lookup: DesktopControlLookup,
): Readonly<{ path: string; digest: string }> | null {
  const candidate = shippedCandidate(lookup)?.path ?? '';
  if (candidate === '') return null;
  const digest = (lookup.sealedDigest ?? sealedFileDigest)(candidate);
  if (digest === null || !SHA256.test(digest)) return null;
  return (lookup.contentDigest ?? cachedFileDigest)(candidate) === digest
    ? { path: candidate, digest }
    : null;
}

const SHA256 = /^[a-f0-9]{64}$/u;

/**
 * Why desktop control is off on a platform it is built for, for the startup log, or `null` when it
 * is on or not built for this platform at all. A development run is told how to build it; a
 * packaged app only why, since its copy comes with the app. Names no full path: the file is named
 * by where it lives.
 */
export function desktopControlUnavailableReason(lookup: DesktopControlLookup = {}): string | null {
  const candidate = shippedCandidate(lookup);
  if (candidate === null || shippedDesktopControl(lookup) !== null) return null;
  const platform = lookup.platform ?? process.platform;
  const name = desktopControlExecutableName(platform);
  const where = candidate.packaged
    ? platform === 'win32'
      ? `resources\\${name}`
      : `Contents/Resources/${name}`
    : [...DEVELOPMENT_BUILD_FOLDER, name].join('/');
  let reason: string;
  if (candidate.path === '') reason = "the app's resources folder is unknown";
  else {
    const sealed = (lookup.sealedDigest ?? sealedFileDigest)(candidate.path);
    const content = (lookup.contentDigest ?? cachedFileDigest)(candidate.path);
    if (content === null && sealed === null)
      reason = candidate.packaged
        ? `${where} and its .sha256 manifest are missing`
        : `the executable has not been built (${where} and its .sha256 manifest are missing)`;
    else if (content === null) reason = `${where} is missing or unreadable`;
    else if (sealed === null) reason = `the .sha256 manifest beside ${where} is missing`;
    else if (!SHA256.test(sealed))
      reason = `the .sha256 manifest beside ${where} does not hold a SHA-256 digest`;
    else reason = `the bytes of ${where} do not match the SHA-256 in its .sha256 manifest`;
  }
  return candidate.packaged
    ? `Desktop control is off: ${reason}.`
    : `Desktop control is off: ${reason}. Run \`npm run build:desktop-control\` at the repository root, then restart.`;
}

/**
 * Logs once at startup why desktop control is off, where it is built (see
 * `desktopControlUnavailableReason`); otherwise logs nothing.
 */
export function reportDesktopControlAvailability(
  lookup: DesktopControlLookup = {},
  warn: (message: string) => void = (message) =>
    secureLogger.warn(message, undefined, { event: 'system.desktop_control.unavailable' }),
): void {
  const reason = desktopControlUnavailableReason(lookup);
  if (reason !== null) warn(reason);
}

export function resolveDesktopControlCommand(lookup: DesktopControlLookup = {}): string | null {
  return shippedDesktopControl(lookup)?.path ?? null;
}

/**
 * Whether a sealed executable is the shipped desktop-control executable: its content digest (the
 * bytes that were sealed, or that are about to start) equals the shipped file's sealed digest, and
 * it is the shipped file. The path alone never qualifies, so a file that only resolves to the
 * shipped location cannot borrow its trust.
 */
export function isDesktopControlExecutable(
  executable: string,
  contentDigest: string | null,
  lookup: DesktopControlLookup = {},
): boolean {
  const shipped = shippedDesktopControl(lookup);
  if (shipped === null || contentDigest !== shipped.digest) return false;
  return comparisonKey(executable, lookup) === comparisonKey(shipped.path, lookup);
}

/**
 * Whether a recorded command ran the shipped desktop-control binary, for the timeline only: its
 * path is the shipped file, whose bytes are checked against the pin. A recorded command keeps no
 * content digest, so this decides nothing about running; the run itself was judged on its bytes.
 */
export function isShippedDesktopControlPath(
  executable: string,
  lookup: DesktopControlLookup = {},
): boolean {
  const native = resolveDesktopControlCommand(lookup);
  return native !== null && comparisonKey(executable, lookup) === comparisonKey(native, lookup);
}

/**
 * Whether one approved command may run outside the command sandbox: only the shipped
 * desktop-control binary (see `isDesktopControlExecutable`), judged on the digest of the image
 * about to start, and only when it does not live inside any root of the Turn's Workspace. Desktop
 * control cannot work in the sandbox, which hides other apps' windows and processes and the
 * binary's own settings folder in the user's home.
 */
export function runsOutsideCommandSandbox(
  executable: string,
  contentDigest: string | null,
  workspaceRoots: readonly string[],
  lookup: DesktopControlLookup = {},
): boolean {
  return (
    isDesktopControlExecutable(executable, contentDigest, lookup) &&
    outsideWorkspaceRoots(executable, workspaceRoots, lookup)
  );
}

/**
 * The environment of a desktop-control run outside the sandbox. Its PATH keeps only the absolute
 * folders outside every root of the Turn's Workspace, so a bare `launch` name never resolves to a
 * file the agent wrote in the Workspace. Relative, root-relative, UNC and empty entries are
 * dropped as well, since what they name depends on where they are read. An entry with a `"`
 * anywhere is dropped without being read, since quoting is read differently by different users of
 * PATH. The PATH is rebuilt from the normalized folders that were judged, not from the original
 * text, and every variable named PATH in any letter case is filtered. Other variables, the
 * approved ExecutionSpec and the approval card stay as they are.
 */
export function desktopControlEnvironment(
  environment: Readonly<Record<string, string>>,
  workspaceRoots: readonly string[],
  lookup: DesktopControlLookup = {},
  expectedWindowOwner?: string,
  cursorRenderer?: DesktopControlCursorRenderer,
  session?: DesktopControlSessionVariables,
  refusedWindowOwner?: string,
): Readonly<Record<string, string>> {
  const windows = (lookup.platform ?? process.platform) === 'win32';
  const paths = windows ? win32 : posix;
  const separator = windows ? ';' : ':';
  // The run always gets the folder the approval card reads its snapshots from, whether that is
  // Sprint Coder's own or the binary's default, and never one the caller chose in any letter case:
  // otherwise a refmap the agent wrote elsewhere could name a different part on the card than the
  // one the run operates. The binary finds its default from HOME or USERPROFILE, which the caller
  // may also set, so the default is passed explicitly too.
  // The owner a window id must still belong to is set by Main alone, for a run allowed by an
  // app-wide Task grant (`expectedWindowOwner`); one the caller chose, in any letter case, is
  // always dropped.
  // The cursor renderer's image and host are set by Main alone too (`cursorRenderer`).
  // So are the session and agent id of a run in Main's own session (`session`); without one, those
  // variables are left exactly as they were.
  // The process whose windows no operation may act on (`refusedWindowOwner`, Sprint Coder's own
  // Main, which the runner always gives) is set by Main alone too: one the caller chose, in any
  // letter case, is always dropped, so it can be neither removed nor replaced.
  const owned = [
    DESKTOP_CONTROL_STATE_VARIABLE,
    DESKTOP_CONTROL_EXPECTED_WINDOW_OWNER_VARIABLE,
    DESKTOP_CONTROL_REFUSED_WINDOW_OWNER_VARIABLE,
    DESKTOP_CONTROL_RENDERER_IMAGE_VARIABLE,
    DESKTOP_CONTROL_HOST_PID_VARIABLE,
    ...(session === undefined
      ? []
      : [
          DESKTOP_CONTROL_SESSION_VARIABLE,
          DESKTOP_CONTROL_AGENT_ID_VARIABLE,
          // An inherited interaction lease would let a run skip the turn the agents take.
          DESKTOP_CONTROL_INTERACTION_LEASE_VARIABLE,
        ]),
  ];
  // The macOS clipboard helper's variables (its path above all) are never passed: under its Sprint
  // Coder name the executable ignores them too, and finds the sealed helper beside itself.
  const filtered = Object.entries(environment).filter(([key]) => {
    const name = windows ? key.toUpperCase() : key;
    return !owned.includes(name) && !name.toUpperCase().startsWith(DESKTOP_CONTROL_HELPER_PREFIX);
  });
  filtered.push([DESKTOP_CONTROL_STATE_VARIABLE, desktopControlStateFolder()]);
  if (expectedWindowOwner !== undefined)
    filtered.push([DESKTOP_CONTROL_EXPECTED_WINDOW_OWNER_VARIABLE, expectedWindowOwner]);
  if (refusedWindowOwner !== undefined)
    filtered.push([DESKTOP_CONTROL_REFUSED_WINDOW_OWNER_VARIABLE, refusedWindowOwner]);
  if (cursorRenderer !== undefined) {
    filtered.push([DESKTOP_CONTROL_RENDERER_IMAGE_VARIABLE, cursorRenderer.image]);
    filtered.push([DESKTOP_CONTROL_HOST_PID_VARIABLE, String(cursorRenderer.hostPid)]);
  }
  if (session !== undefined) {
    filtered.push([DESKTOP_CONTROL_SESSION_VARIABLE, session.id]);
    filtered.push([DESKTOP_CONTROL_AGENT_ID_VARIABLE, session.agentId]);
  }
  return Object.fromEntries(
    filtered.map(([key, value]) => {
      if ((windows ? key.toUpperCase() : key) !== 'PATH') return [key, value];
      const seen = new Set<string>();
      const kept: string[] = [];
      for (const entry of value.split(separator)) {
        const trimmed = entry.trim();
        if (trimmed.includes('"') || trimmed.includes('\0')) continue;
        if (!(windows ? /^[a-z]:[\\/]/iu.test(trimmed) : posix.isAbsolute(trimmed))) continue;
        const normalized = paths.normalize(trimmed);
        const minimum = windows ? 3 : 1;
        const folder =
          normalized.length > minimum
            ? normalized.replace(windows ? /[\\/]+$/u : /\/+$/u, '')
            : normalized;
        const identity = windows ? folder.toLowerCase() : folder;
        if (seen.has(identity) || !outsideWorkspaceRoots(folder, workspaceRoots, lookup)) continue;
        seen.add(identity);
        kept.push(folder);
      }
      return [key, kept.join(separator)];
    }),
  );
}

/**
 * The prefix of the variables the macOS clipboard helper reads and the executable reads to find it
 * (`crates/macos/src/input/clipboard/clipboard_helper_identity.rs`), in any letter case.
 */
const DESKTOP_CONTROL_HELPER_PREFIX = 'AGENT_DESKTOP_MACOS_HELPER_';

/** The variable the desktop-control binary 1.2.0 reads its state folder from (an absolute path). */
const DESKTOP_CONTROL_STATE_VARIABLE = 'AGENT_DESKTOP_HOME';
/**
 * The variable the shipped desktop-control executable reads the expected owner of a window id
 * from (`src/dispatch/window_owner.rs`), as `<pid>:<process instance>`. With it, every command that
 * names a window id fails before reading or doing anything unless that window belongs to exactly
 * that process instance right now.
 */
export const DESKTOP_CONTROL_EXPECTED_WINDOW_OWNER_VARIABLE =
  'SPRINT_CODER_DESKTOP_EXPECTED_WINDOW_OWNER';

/**
 * The variables the shipped executable reads when it starts the cursor overlay's renderer
 * (`crates/windows/src/system/cursor_overlay/renderer_image.rs` and `host_watch.rs`; on macOS
 * `crates/macos/src/system/cursor_overlay/host_watch.rs`). On Windows a run starts from a private
 * copy of the executable that is deleted when it returns, and the owned Job ends every member
 * running that copy (`releaseOwnedJob`), so the renderer is started from the approved executable
 * instead, only when its bytes equal the copy's. It is outside what the release ends, stays drawn
 * between runs, and ends on `session end` and `cursor-overlay disable`, and by itself when the
 * process named by the host variable (Sprint Coder's Main) exits. On Windows a Stop of the run that
 * started it ends it with the rest of that run's Job. On macOS the shipped file runs from its own
 * path, so only the host variable is read (the image variable is ignored there), and the renderer
 * runs in a process group of its own, which a Stop of the run does not end: it ends on the session's
 * end, its agent's `cursor-overlay retire`, or Main's exit.
 */
export const DESKTOP_CONTROL_RENDERER_IMAGE_VARIABLE = 'SPRINT_CODER_DESKTOP_CONTROL_IMAGE';
export const DESKTOP_CONTROL_HOST_PID_VARIABLE = 'SPRINT_CODER_DESKTOP_HOST_PID';

export type DesktopControlCursorRenderer = Readonly<{
  /** The approved desktop-control executable (not the private copy the run starts from). */
  image: string;
  /** The process whose exit ends the renderer. */
  hostPid: number;
}>;

/**
 * The variables the executable reads the session and the agent id of a run from (`--session` and
 * `--agent-id` win over them, which is why those options are refused while Main sets these; see
 * `desktopControlScopeOptionRefusal`). Set by Main alone, for a run in the multi-agent session it
 * keeps for the Task (`desktop-control-session.ts`).
 */
export const DESKTOP_CONTROL_SESSION_VARIABLE = 'AGENT_DESKTOP_SESSION';
export const DESKTOP_CONTROL_AGENT_ID_VARIABLE = 'AGENT_DESKTOP_AGENT_ID';
/**
 * The variable naming an interaction lease handle the run inherits instead of taking the lease
 * itself (`crates/windows/src/system/interaction_lease`). Never passed by Main, so a run in Main's
 * session never has one the caller chose.
 */
export const DESKTOP_CONTROL_INTERACTION_LEASE_VARIABLE = 'AGENT_DESKTOP_INTERACTION_LEASE_HANDLE';

export type DesktopControlSessionVariables = Readonly<{
  /** The session Main started (`session start` printed it). */
  id: string;
  /** Whose cursor the run moves. */
  agentId: string;
}>;

/**
 * The variable the shipped executable reads the process from whose windows no operation may act on
 * (`crates/windows/src/system/own_window.rs`), as `<pid>` or `<pid>:<process instance>`. Main
 * gives its own process for every run it starts: the windows of Sprint Coder (its approval cards,
 * the access chip, the Team's cards) are the person's, whatever permission or approval the run
 * had. Before acting on a window, a part, or the pointer or keys, the executable reads who owns
 * what it is about to act on at that moment, and refuses without sending anything when it is that
 * process. Reading (lists, snapshots, screenshots) is not refused.
 */
export const DESKTOP_CONTROL_REFUSED_WINDOW_OWNER_VARIABLE =
  'SPRINT_CODER_DESKTOP_REFUSED_WINDOW_OWNER';

/**
 * That variable's value for a process: with its process instance (`windows-proc-v1:<seconds>:<rest>`,
 * from the creation time in `win32:<FILETIME ticks>`, the form `native-process-identity` reads)
 * when it is known, so a pid reused after Sprint Coder ended is not refused; the pid alone
 * otherwise, which refuses every window of that pid. `null` for a pid that cannot be one.
 */
export function desktopControlRefusedWindowOwner(
  pid: number,
  startIdentity: string | null,
): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffff_ffff) return null;
  const ticks = /^win32:([1-9][0-9]{0,19})$/u.exec(startIdentity ?? '')?.[1];
  if (ticks === undefined || BigInt(ticks) > 0xffff_ffff_ffff_ffffn) return String(pid);
  const value = BigInt(ticks);
  return `${pid}:windows-proc-v1:${value / 10_000_000n}:${value % 10_000_000n}`;
}

let ownWindowOwner: string | undefined;

/** Sprint Coder's own Main (whose process owns its windows) as that variable's value. */
export function desktopControlOwnWindowOwner(platform: NodeJS.Platform = process.platform): string {
  // macOS: the bare pid, so no detail of the instance's form can turn the refusal off; Main is the
  // live ancestor of every run it starts, so its pid cannot be reused meanwhile.
  if (platform === 'darwin') return String(process.pid);
  ownWindowOwner ??=
    desktopControlRefusedWindowOwner(
      process.pid,
      queryNativeProcessIdentity(process.pid)?.startIdentity ?? null,
    ) ?? String(process.pid);
  return ownWindowOwner;
}

/** That variable's value for a process, or `null` when it cannot be written in that form. */
export function desktopControlExpectedWindowOwner(owner: {
  pid: number;
  instance: string;
}): string | null {
  return Number.isSafeInteger(owner.pid) &&
    owner.pid > 0 &&
    owner.pid <= 0xffff_ffff &&
    /^[A-Za-z0-9:._-]{1,128}$/u.test(owner.instance)
    ? `${owner.pid}:${owner.instance}`
    : null;
}
let configuredStateRoot: string | null = null;

/**
 * Sets the folder, under Sprint Coder's own data, where every desktop-control run outside the
 * sandbox keeps its snapshots. The approval card reads the names of the parts a ref points at from
 * there (`desktop-control-display.ts`). Called once at startup; until then, and in tests, runs on
 * Windows keep the binary's default folder in the user's home and the card reads that one. On
 * macOS no run starts without this folder (`CommandRunner.run`): the folder must be a real
 * directory (not a link) the user owns, and is made 0700 on every start; otherwise it is not used.
 *
 * The binary refuses a state folder whose DACL grants anyone but the user, SYSTEM and
 * Administrators any access, even read (checked on 1.2.0). A folder under a drive root inherits
 * Authenticated Users and Users, so the folder is made private on every start, which also repairs
 * one an earlier version left inheriting. When that cannot be done, the folder is not used at all
 * and runs are pointed at the default folder of `desktopControlStateFolder`, the one the card then
 * reads, so the run and the card never read different folders.
 */
export function configureDesktopControlStateRoot(
  root: string | null,
  makePrivate: (folder: string) => void = process.platform === 'win32'
    ? (folder) => applyWindowsAcl(folder, 'directory', 'secure')
    : makePosixFolderPrivate,
): void {
  configuredStateRoot = null;
  // Desktop control runs on Windows and macOS only, the places its folder can be checked here.
  if (root === null) return;
  const windows = process.platform === 'win32';
  if (!windows && process.platform !== 'darwin') return;
  const paths = windows ? win32 : posix;
  if (!paths.isAbsolute(root)) return;
  const folder = paths.normalize(root);
  try {
    mkdirSync(folder, { recursive: true, ...(windows ? {} : { mode: 0o700 }) });
    makePrivate(folder);
  } catch {
    if (!windows)
      secureLogger.warn(
        'Desktop control is off: its state folder could not be made private.',
        undefined,
        {
          event: 'system.desktop_control.unavailable',
        },
      );
    return;
  }
  configuredStateRoot = folder;
}

/**
 * Makes a POSIX folder private to the user, or throws: it must be a directory itself (not a
 * symlink) owned by the user, and is left with mode 0700, checked again after the change.
 */
export function makePosixFolderPrivate(folder: string): void {
  const check = (privateOnly: boolean) => {
    // `lstat`, so a symlink is never a directory here.
    const stats = lstatSync(folder);
    if (!stats.isDirectory() || stats.uid !== process.getuid?.())
      throw new Error('The state folder is not a directory the user owns');
    if (privateOnly && (stats.mode & 0o077) !== 0)
      throw new Error('The state folder is not private');
  };
  check(false);
  chmodSync(folder, 0o700);
  check(true);
}

/** The configured state folder, or `null` for the binary's default. */
export function desktopControlStateRoot(): string | null {
  return configuredStateRoot;
}

/**
 * The folder a desktop-control run outside the sandbox keeps its state in, and the one its approval
 * card reads: the configured one, or else Sprint Coder's own inherited variable (an absolute path
 * with a drive letter), then the binary's folder in the home. `desktopControlEnvironment` passes
 * this to every run, so the run never looks anywhere else. On macOS no run starts unless the folder
 * was configured (`CommandRunner.run`), so a run there never falls back to the home.
 */
export function desktopControlStateFolder(): string {
  if (configuredStateRoot !== null) return configuredStateRoot;
  const inherited = process.env[DESKTOP_CONTROL_STATE_VARIABLE];
  if (inherited !== undefined && /^[a-z]:[\\/]/iu.test(inherited))
    return win32.normalize(inherited);
  return join(homedir(), '.agent-desktop');
}

function comparisonKey(path: string, lookup: DesktopControlLookup): string {
  const platform = lookup.platform ?? process.platform;
  const normalized = (platform === 'win32' ? win32 : posix).normalize(
    (lookup.realpath ?? canonicalPath)(path),
  );
  return platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
}

/**
 * Whether a path lies outside every root, read in each of the forms it may take: as written, and
 * as the file system resolves it (symlinks, junctions and short names). A path that does not exist
 * yet is resolved through its nearest existing folder, so a file under a root reached through a
 * link (a macOS `/var` temp folder, a worktree behind a junction) reads as inside it, as it will
 * once written. A root is read in both forms too. Inside in any form means inside, so a link can
 * only make a path read as inside, never as outside.
 */
export function outsideWorkspaceRoots(
  path: string,
  workspaceRoots: readonly string[],
  lookup: DesktopControlLookup = {},
): boolean {
  const paths = (lookup.platform ?? process.platform) === 'win32' ? win32 : posix;
  const targets = pathForms(path, lookup);
  return workspaceRoots.every((root) =>
    pathForms(root, lookup).every((base) =>
      targets.every((target) => {
        const inside = paths.relative(base, target);
        return (
          inside !== '' &&
          (inside === '..' || inside.startsWith(`..${paths.sep}`) || paths.isAbsolute(inside))
        );
      }),
    ),
  );
}

/** A path as written and as resolved (through its nearest existing folder), as comparison keys. */
function pathForms(path: string, lookup: DesktopControlLookup): string[] {
  const platform = lookup.platform ?? process.platform;
  const paths = platform === 'win32' ? win32 : posix;
  const key = (value: string) => {
    const normalized = paths.normalize(value);
    return platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
  };
  // `resolvedPath` resolves the path itself when it exists, as `comparisonKey` does, and never
  // throws.
  return [...new Set([key(path), key(resolvedPath(path, lookup))])];
}

/**
 * The path the file system resolves this one to, through its nearest existing folder when the path
 * itself does not exist (the rest is appended as written); the path as written when nothing on it
 * resolves.
 */
function resolvedPath(path: string, lookup: DesktopControlLookup): string {
  const paths = (lookup.platform ?? process.platform) === 'win32' ? win32 : posix;
  const realpath = lookup.realpath ?? ((value: string) => realpathSync.native(value));
  const rest: string[] = [];
  let current = path;
  for (let depth = 0; depth < 256; depth += 1) {
    try {
      const real = realpath(current);
      return rest.length === 0 ? real : paths.join(real, ...rest.reverse());
    } catch {
      const parent = paths.dirname(current);
      if (parent === current) return path;
      rest.push(paths.basename(current));
      current = parent;
    }
  }
  return path;
}

// The arguments are what the agent chose. The safety boundary is the Task's access preset: under
// ask and auto the person allows every desktop-control run that reads or operates the desktop on
// its own approval card (only the closed list in `desktopControlArgvIsInert` runs without one), and
// under Full access the person chose, by choosing the preset, to let every such run go without a
// card (the owner's decision of 2026-11-15). Nothing here makes operating the desktop safe, since
// keystrokes reach whatever window has focus. This check only drops the plainly dangerous forms,
// under every preset and before any card: an option or command it does not know, a file path to
// read or write, the clipboard's contents, a long-lived server (`mcp`), a launch that passes
// arguments, environment or a working directory to the app, keys or text sent without naming the
// window or part they go to (they would reach whatever is in front), and — as a convenience, never
// a boundary — launching a terminal, shell, script host or settings tool by name.
const GLOBAL_OPTIONS =
  '--session= --agent-id= -w= --wait-for= --wait-for-gone= --wait-timeout= -v --verbose --headed';
const HELP_OPTIONS = new Set(['-h', '--help', '-V', '--version']);
const REFUSED_OPTIONS = new Set(
  [
    '--trace --trace-strict --screenshot --debug --screenshots --cdp --image --file-url',
    '--pointer-image --out --stdin --env --cwd --arg --force --guide --request',
  ]
    .join(' ')
    .split(' '),
);
const REFUSED_COMMANDS = new Set(['mcp', 'open-system-surface', 'clipboard-get', 'trace']);
const REF = '--timeout-ms=';
const WINDOW = '--app= --window-id=';
const BUTTONS = '--xy= --button= --modifiers=';
// Every option of the desktop-control binary 1.2.0 (`<command> --help`) except the refused ones
// above. `=` marks an option that takes a value. Commands with subcommands are listed as `command sub`.
const COMMAND_OPTIONS: Readonly<Record<string, string>> = {
  snapshot: `${WINDOW} --max-depth= --include-bounds -i --interactive-only --compact --skeleton --surface= --root= ${REF} --force-electron-a11y`,
  find: `${WINDOW} --role= --name= --value= --text= --description= --native-id= --exact --root= --surface= --state= ${REF} --count --first --last --nth= --limit=`,
  screenshot: `${WINDOW} --screen=`,
  get: '--property=',
  is: '--property=',
  click: REF,
  'double-click': REF,
  'triple-click': REF,
  'right-click': REF,
  type: `${REF} --interval-ms=`,
  'set-value': REF,
  clear: REF,
  focus: REF,
  select: REF,
  toggle: REF,
  check: REF,
  uncheck: REF,
  expand: REF,
  collapse: REF,
  scroll: `--direction= --amount= ${REF}`,
  'scroll-to': REF,
  press: WINDOW,
  'key-down': '',
  'key-up': '',
  hover: `--xy= --duration= ${REF}`,
  drag: `--from= --from-xy= --to= --to-xy= --duration= --drop-delay= ${REF} --wait-for-scope=`,
  'mouse-move': '--xy=',
  'mouse-click': `${BUTTONS} --count=`,
  'mouse-down': BUTTONS,
  'mouse-up': BUTTONS,
  'mouse-wheel': '--x= --y= --dy= --dx= --modifiers=',
  // `--url` is Sprint Coder's own (`launchUrlRefusal`).
  launch: '--timeout= --no-attach --activate --url=',
  'close-app': '',
  'list-windows': `--app= ${REF}`,
  'list-displays': '',
  'list-apps': `--app= ${REF}`,
  'focus-window': `${WINDOW} --title=`,
  'resize-window': `${WINDOW} --width= --height=`,
  'move-window': `${WINDOW} --x= --y=`,
  minimize: WINDOW,
  maximize: WINDOW,
  restore: WINDOW,
  'list-surfaces': '--app=',
  'list-notifications': '--app= --text= --limit=',
  'dismiss-notification': '--app= --expected-app= --expected-title=',
  'dismiss-all-notifications': '--app=',
  'notification-action': '--expected-app= --expected-title=',
  'clipboard-set': '',
  'clipboard-clear': '',
  wait: `--element= --window= --text= --menu --menu-closed --notification --event= --window-id= --predicate= --value= --action= --count= --timeout= --app=`,
  status: '',
  permissions: '',
  version: '',
  batch: '--stop-on-error --timeout-ms=',
  help: '',
  'skills list': '',
  'skills get': '--full',
  'skills path': '',
  'skills help': '',
  'session start': '--name= --no-trace --cursor --multi-agent',
  'session end': '',
  'session list': '',
  'session gc': '--older-than= --ended',
  'session help': '',
  'cursor-overlay enable':
    '--multi-agent --label= --max-words= --fill= --rim= --accent= --size= --no-ripple --no-highlight --hotspot= --pointer-hotspot= --travel-ms= --bow= --overshoot= --tremor= --dwell-ms= --motion-seed= --linger-ms=',
  'cursor-overlay disable': '',
  // Main's own runs only (`MAIN_ONLY_COMMANDS`); the agent and session are Main's variables.
  'cursor-overlay retire': '',
  'cursor-overlay help': '',
};
const WITH_SUBCOMMANDS = new Set(['skills', 'session', 'cursor-overlay']);
// In a batch, the same refusals by argument name (the binary rejects unknown names itself).
const REFUSED_BATCH_KEYS = new Set(
  [...REFUSED_OPTIONS, '--path'].map((option) => option.slice(2).replace(/-/gu, '')),
);
const BATCH_LAUNCH_KEYS = new Set(['app', 'timeout', 'no_attach', 'activate', 'url']);
const REFUSED_LAUNCH_NAMES = new Set(
  [
    'cmd powershell powershellise pwsh wt windowsterminal conhost openconsole bash sh zsh fish',
    'dash ksh csh tcsh nu wsl wslg gitbash mintty terminal iterm iterm2 gnometerminal konsole',
    'xterm alacritty kitty wezterm weztermgui hyper tabby warp ghostty foot terminator tilix',
    'xfce4terminal mateterminal lxterminal regedit regedt32 taskmgr mmc systemsettings',
    'systempreferences control gpedit secpol wscript cscript mshta rundll32 regsvr32 msiexec',
    'python python3 pythonw py node perl ruby osascript scripteditor',
  ]
    .join(' ')
    .split(' '),
);
// Scripts, shortcuts and console snap-ins start a shell or something else entirely.
const REFUSED_LAUNCH_EXTENSIONS = new Set(
  [
    '.bat .cmd .ps1 .psm1 .psd1 .vbs .vbe .js .jse .wsf .wsh .hta .msc .cpl .reg .sh .bash .zsh',
    '.command .scpt .applescript .py .pl .rb .lnk .url .scf .inf .msi .appref-ms',
  ]
    .join(' ')
    .split(' '),
);

type ParsedOptions = Readonly<{ values: ReadonlySet<string>; flags: ReadonlySet<string> }>;

function parseOptions(spec: string): ParsedOptions {
  const tokens = `${GLOBAL_OPTIONS} ${spec}`.split(' ').filter((token) => token !== '');
  return {
    values: new Set(
      tokens.filter((token) => token.endsWith('=')).map((token) => token.slice(0, -1)),
    ),
    flags: new Set(tokens.filter((token) => !token.endsWith('='))),
  };
}

/** How the arguments read: the command, and which options and positionals came with it. */
type ReadArgv = Readonly<{
  /** `skills get` for a command with subcommands, or `skills` alone; `undefined` for none. */
  command: string | undefined;
  /** Set once the command (and subcommand, if it has them) is complete. */
  key: string | undefined;
  /** The help and version options given, by name. */
  help: readonly string[];
  /** Whether any option shared by every command (`--session`, `--headed`, `-w` …) was given. */
  global: boolean;
  separated: boolean;
  positionals: readonly string[];
  /** Where each positional sits in the argv. */
  positionalIndexes: readonly number[];
  /** Every option given, by name, with its value (`''` for a flag); a repeated one keeps the last. */
  options: ReadonlyMap<string, string>;
  /** How many times each option was given, by name. */
  counts: ReadonlyMap<string, number>;
  /** Where the value of each option that takes one sits in the argv (its own token for `--x=v`). */
  valueIndexes: ReadonlyMap<string, number>;
}>;

const GLOBAL_OPTION_NAMES = new Set(
  GLOBAL_OPTIONS.split(' ').map((token) => (token.endsWith('=') ? token.slice(0, -1) : token)),
);

/** The arguments as the desktop-control binary reads them, or why they are refused. */
function readDesktopControlArgv(argv: readonly string[]): ReadArgv | string {
  let command: string | undefined;
  let key: string | undefined;
  let options = parseOptions('');
  const help: string[] = [];
  let global = false;
  let separated = false;
  const positionals: string[] = [];
  const positionalIndexes: number[] = [];
  const given = new Map<string, string>();
  const counts = new Map<string, number>();
  const valueIndexes = new Map<string, number>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (separated) {
      positionals.push(token);
      positionalIndexes.push(index);
      continue;
    }
    if (token === '--') {
      if (key === undefined) return refusal('-- の位置を判定できない');
      separated = true;
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      const name = optionName(token);
      if (REFUSED_OPTIONS.has(name)) return refusal(`${name} は使えない`);
      if (GLOBAL_OPTION_NAMES.has(name)) global = true;
      counts.set(name, (counts.get(name) ?? 0) + 1);
      if (HELP_OPTIONS.has(name) && name === token) help.push(name);
      else if (options.values.has(name)) {
        if (!token.includes('=') && (index += 1) >= argv.length)
          return refusal(`${name} に値が無い`);
        given.set(name, token.includes('=') ? token.slice(name.length + 1) : argv[index]!);
        valueIndexes.set(name, index);
        continue;
      } else if (!options.flags.has(token))
        return refusal(
          `${token} を判定できない（${key ?? command ?? 'デスクトップ操作'} で使える option だけにする）`,
        );
      given.set(name, '');
      continue;
    }
    if (command === undefined) {
      command = token;
      if (REFUSED_COMMANDS.has(command)) return refusal(`${command} は使えない`);
      if (WITH_SUBCOMMANDS.has(command)) continue;
    } else if (key === undefined) {
      if (COMMAND_OPTIONS[`${command} ${token}`] === undefined)
        return refusal(`${command} ${token} を判定できない`);
      command = `${command} ${token}`;
    } else {
      positionals.push(token);
      positionalIndexes.push(index);
      continue;
    }
    key = command;
    const spec = COMMAND_OPTIONS[key];
    if (spec === undefined) return refusal(`${key} を判定できない`);
    options = parseOptions(spec);
  }
  return {
    command,
    key,
    help,
    global,
    separated,
    positionals,
    positionalIndexes,
    options: given,
    counts,
    valueIndexes,
  };
}

// Commands that only print what is compiled into the binary or its own state, and touch no other
// app, window or file: checked on the desktop-control binary 1.2.0. `status` reports permissions,
// platform, version, its state folder and the last snapshot's id and ref count, never a window's
// title or content. `skills` alone lists the skills.
const INERT_COMMANDS = new Set([
  'skills',
  'skills list',
  'skills get',
  'skills path',
  'skills help',
  'status',
  'version',
  'permissions',
  'help',
]);
// The skills `skills get` prints on the desktop-control binary 1.2.0, by each name it accepts (the
// alias and the full name of `skills list`), with the references each carries. The binary prints
// only text compiled into it (`crates/core/src/commands/skills.rs`), never a file on disk, and
// answers any other reference with an error; that answer is not relied on here: only these exact
// names, in lower case, keep no card. `platform` is the guide of the OS the binary was built for:
// the Windows one here, and the macOS one on macOS (`desktopControlSkillReferences`). Tested against
// the guides in `desktop-control/skills`.
const DESKTOP_REFERENCES = [
  'commands-observation',
  'commands-interaction',
  'commands-system',
  'workflows',
];
const WINDOWS_REFERENCES = [
  'permissions-and-elevation',
  'chromium-and-electron',
  'troubleshooting',
  'shell-and-overlay',
];
const MACOS_REFERENCES = ['troubleshooting'];
const LINUX_REFERENCES = [
  'bus-and-permissions',
  'display-servers-and-input',
  'windows-and-lifecycle',
  'capture-and-clipboard',
  'shell-tray-and-notifications',
  'troubleshooting',
];
const FFI_REFERENCES = ['build-and-link', 'error-handling', 'ownership', 'threading'];
export const DESKTOP_CONTROL_SKILL_REFERENCES: ReadonlyMap<string, readonly string[]> = new Map([
  ['desktop', DESKTOP_REFERENCES],
  ['desktop-control', DESKTOP_REFERENCES],
  ['platform', WINDOWS_REFERENCES],
  ['windows', WINDOWS_REFERENCES],
  ['desktop-control-windows', WINDOWS_REFERENCES],
  ['macos', MACOS_REFERENCES],
  ['desktop-control-macos', MACOS_REFERENCES],
  ['linux', LINUX_REFERENCES],
  ['desktop-control-linux', LINUX_REFERENCES],
  ['ffi', FFI_REFERENCES],
  ['desktop-control-ffi', FFI_REFERENCES],
]);

/** The references of a skill `skills get` prints on this platform, or `undefined` for none. */
export function desktopControlSkillReferences(
  name: string,
  platform: NodeJS.Platform = process.platform,
): readonly string[] | undefined {
  if (name === 'platform' && platform === 'darwin') return MACOS_REFERENCES;
  return DESKTOP_CONTROL_SKILL_REFERENCES.get(name);
}

/**
 * Whether `skills get` names a known skill, and at most one of its references either as its name
 * (`workflows`) or as its path in the guide (`references/workflows.md`), with no option beside a
 * reference (`--full` alone, for the whole guide, is one).
 */
function inertSkillRead(
  positionals: readonly string[],
  options: ReadonlyMap<string, string>,
  platform: NodeJS.Platform,
): boolean {
  if (positionals.length === 0) return true;
  const references = desktopControlSkillReferences(positionals[0]!, platform);
  if (references === undefined || positionals.length > 2) return false;
  const reference = positionals[1];
  if (reference === undefined) return true;
  return (
    options.size === 0 &&
    references.some((name) => reference === name || reference === `references/${name}.md`)
  );
}

/** Whether the positionals of an inert command are ones it is known to only print for. */
function inertPositionals(command: string, positionals: readonly string[]): boolean {
  if (positionals.length === 0) return true;
  if (command !== 'help' || positionals.length > 2) return false;
  // `help <command>` or `help <command> <subcommand>`, named as the commands above are.
  const [name, sub] = positionals as [string, string | undefined];
  if (sub === undefined) return COMMAND_OPTIONS[name] !== undefined || WITH_SUBCOMMANDS.has(name);
  return WITH_SUBCOMMANDS.has(name) && COMMAND_OPTIONS[`${name} ${sub}`] !== undefined;
}

/**
 * Whether these arguments, which are never refused, only print the bundled guides, the version,
 * help or the binary's own status, touching no other app, window or file. Such a run needs no
 * approval card. Any option shared by every command (`--headed`, `--session`, `-w` …) keeps the
 * card, and so does every other command, `batch` included.
 */
export function desktopControlArgvIsInert(
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const read = readDesktopControlArgv(argv);
  if (typeof read === 'string' || read.global || read.separated) return false;
  if (read.help.length > 0) {
    // Top-level help or version alone, or `<command> --help` with nothing else.
    if (read.command === undefined) return read.positionals.length === 0;
    return (
      !read.command.startsWith('batch') &&
      read.positionals.length === 0 &&
      argv.length === read.command.split(' ').length + read.help.length &&
      read.help.every((name) => name === '-h' || name === '--help')
    );
  }
  return (
    read.command !== undefined &&
    INERT_COMMANDS.has(read.command) &&
    (read.command === 'skills get'
      ? // Only the exact names of the bundled guides and their references.
        inertSkillRead(read.positionals, read.options, platform)
      : // No path separator, dot, colon, space, control character or leading dash in any of them.
        read.positionals.every((token) => /^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(token)) &&
        inertPositionals(read.command, read.positionals))
  );
}

/**
 * How a desktop-control run meets the person's own use of the desktop, judged on the sealed argv.
 * `inert` prints only what the binary carries (see `desktopControlArgvIsInert`); `read` only reads
 * the screen; `background` operates an app through its accessibility interface without taking the
 * foreground, the cursor or the keyboard; `foreground` uses one of those, or, on Windows, may close
 * an app the person has open. Anything not known to be weaker is `foreground`.
 */
export type DesktopControlMode = 'inert' | 'read' | 'background' | 'foreground';

const MODE_STRENGTH: Readonly<Record<DesktopControlMode, number>> = {
  inert: 0,
  read: 1,
  background: 2,
  foreground: 3,
};

// Checked on the desktop-control binary 1.2.0 (`--help` and its Windows guide): ref actions are
// semantic accessibility calls without `--headed`, except type, focus and the multi- and
// right-clicks, which are physical or take focus; `press` goes to the foreground queue; and
// `focus-window`, `restore`, `maximize` and `launch --activate` bring a window to the front. Every
// command of `COMMAND_OPTIONS` is listed here, and the table is tested to stay complete. The table
// is the Windows one; `commandMode` lists what differs on macOS (`MAC_COMMAND_MODES`).
const COMMAND_MODES: Readonly<Record<string, Exclude<DesktopControlMode, 'inert'>>> = {
  snapshot: 'read',
  find: 'read',
  screenshot: 'read',
  get: 'read',
  is: 'read',
  'list-windows': 'read',
  'list-displays': 'read',
  'list-apps': 'read',
  'list-surfaces': 'read',
  'list-notifications': 'read',
  wait: 'read',
  status: 'read',
  permissions: 'read',
  version: 'read',
  help: 'read',
  'skills list': 'read',
  'skills get': 'read',
  'skills path': 'read',
  'skills help': 'read',
  'session list': 'read',
  'session help': 'read',
  'cursor-overlay help': 'read',
  click: 'background',
  'set-value': 'background',
  clear: 'background',
  select: 'background',
  toggle: 'background',
  check: 'background',
  uncheck: 'background',
  expand: 'background',
  collapse: 'background',
  scroll: 'background',
  'scroll-to': 'background',
  launch: 'background',
  minimize: 'background',
  'move-window': 'background',
  'resize-window': 'background',
  'clipboard-set': 'background',
  'clipboard-clear': 'background',
  'dismiss-notification': 'background',
  'dismiss-all-notifications': 'background',
  'notification-action': 'background',
  'session start': 'background',
  'session end': 'background',
  'session gc': 'background',
  'cursor-overlay enable': 'background',
  'cursor-overlay disable': 'background',
  // As `cursor-overlay disable`: it ends a cursor's renderer. Never the agent's (`MAIN_ONLY_COMMANDS`).
  'cursor-overlay retire': 'background',
  // `batch` takes the strongest mode of its entries (`desktopControlArgvMode`).
  batch: 'background',
  'double-click': 'foreground',
  'triple-click': 'foreground',
  'right-click': 'foreground',
  type: 'foreground',
  focus: 'foreground',
  press: 'foreground',
  'key-down': 'foreground',
  'key-up': 'foreground',
  hover: 'foreground',
  drag: 'foreground',
  'mouse-move': 'foreground',
  'mouse-click': 'foreground',
  'mouse-down': 'foreground',
  'mouse-up': 'foreground',
  'mouse-wheel': 'foreground',
  'focus-window': 'foreground',
  maximize: 'foreground',
  restore: 'foreground',
  'close-app': 'foreground',
};

// macOS: `close-app` only asks the app to quit (`NSRunningApplication terminate`). Measured on
// macOS 27, the app is not activated and no mouse or keyboard is used; an app holding the quit for
// its confirmation sheet orders that window in front of every inactive window (usually just behind
// the one in use, but on top when the active app has no window on screen), and the run ends with
// `TIMEOUT` while the app stays open (`--force` is refused before the run, `REFUSED_OPTIONS`).
const MAC_COMMAND_MODES: Readonly<Record<string, Exclude<DesktopControlMode, 'inert'>>> = {
  'close-app': 'background',
};

/** The commands the mode table leaves out (none), for its completeness test. */
export function desktopControlCommandsWithoutMode(): string[] {
  return Object.keys(COMMAND_OPTIONS).filter((command) => !Object.hasOwn(COMMAND_MODES, command));
}

/**
 * How this run meets the person's use of the desktop (see `DesktopControlMode`). Any `--headed`
 * run is `foreground`, and so is anything this cannot read, including a batch whose JSON it cannot
 * read. A batch is as strong as its strongest entry.
 */
export function desktopControlArgvMode(
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
): DesktopControlMode {
  if (desktopControlArgvIsInert(argv)) return 'inert';
  const read = readDesktopControlArgv(argv);
  if (typeof read === 'string' || argv.some((token) => optionName(token) === '--headed'))
    return 'foreground';
  // Help or version with a shared option prints and exits like the inert form.
  if (read.help.length > 0 || read.command === undefined) return 'read';
  const command = read.command;
  if (command === 'launch')
    return argv.some((token) => optionName(token) === '--activate') ? 'foreground' : 'background';
  if (command === 'batch') return batchMode(read.positionals, platform);
  return commandMode(command, platform);
}

function batchMode(positionals: readonly string[], platform: NodeJS.Platform): DesktopControlMode {
  const entries = readBatchEntries(positionals);
  if (entries === null || entries.length === 0) return 'foreground';
  let strongest: DesktopControlMode = 'read';
  for (const { command, args } of entries) {
    const mode = desktopControlBatchEntryMode(command, args, platform);
    if (MODE_STRENGTH[mode] > MODE_STRENGTH[strongest]) strongest = mode;
  }
  return strongest;
}

/** The mode of one batch entry on its own; a `--headed` batch makes every entry `foreground`. */
export function desktopControlBatchEntryMode(
  command: string,
  args: Readonly<Record<string, unknown>>,
  platform: NodeJS.Platform = process.platform,
): Exclude<DesktopControlMode, 'inert'> {
  if (command === 'launch')
    return args['activate'] === undefined || args['activate'] === false
      ? 'background'
      : 'foreground';
  if (command === 'batch' || WITH_SUBCOMMANDS.has(command)) return 'foreground';
  return commandMode(command, platform);
}

function commandMode(
  command: string,
  platform: NodeJS.Platform,
): Exclude<DesktopControlMode, 'inert'> {
  if (platform === 'darwin' && Object.hasOwn(MAC_COMMAND_MODES, command))
    return MAC_COMMAND_MODES[command]!;
  return Object.hasOwn(COMMAND_MODES, command) ? COMMAND_MODES[command]! : 'foreground';
}

/**
 * Whether an entry of a batch argument carries a field besides `command` and `args`: the executable
 * reads `session` there (it runs that entry in another session) and refuses anything else.
 */
function batchEntriesHaveScope(positionals: readonly string[]): boolean {
  if (positionals.length !== 1) return false;
  try {
    const entries: unknown = JSON.parse(positionals[0]!);
    return (
      Array.isArray(entries) &&
      entries.some(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          Object.keys(entry as object).some((key) => key !== 'command' && key !== 'args'),
      )
    );
  } catch {
    return false;
  }
}

/** The entries of a batch argument, or `null` when they are not the shape `batch` takes. */
export function readBatchEntries(
  positionals: readonly string[],
): { command: string; args: Readonly<Record<string, unknown>> }[] | null {
  if (positionals.length !== 1) return null;
  let entries: unknown;
  try {
    entries = JSON.parse(positionals[0]!);
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  const read: { command: string; args: Readonly<Record<string, unknown>> }[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const { command, args } = entry as Record<string, unknown>;
    if (typeof command !== 'string') return null;
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args)))
      return null;
    read.push({ command, args: (args ?? {}) as Record<string, unknown> });
  }
  return read;
}

/**
 * The arguments as the desktop-control binary reads them, for the approval card's description.
 * `null` when they are refused.
 */
export function readDesktopControlCommand(argv: readonly string[]): {
  command: string | undefined;
  positionals: readonly string[];
  /** Option values by name, in the order given (`--app=x` and `--app x` both read as `x`). */
  options: ReadonlyMap<string, string>;
  /** Whether help or the version was asked for, which only prints and exits. */
  help: boolean;
} | null {
  const read = readDesktopControlArgv(argv);
  if (typeof read === 'string') return null;
  return {
    command: read.command,
    positionals: read.positionals,
    options: read.options,
    help: read.help.length > 0,
  };
}

/** Why the desktop-control binary must not run with these arguments, or `null` when it may. */
export function desktopControlArgvRefusal(
  argv: readonly string[],
  workspaceRoots: readonly string[],
  lookup: DesktopControlLookup = {},
): string | null {
  const read = readDesktopControlArgv(argv);
  if (typeof read === 'string') return read;
  const { key, positionals } = read;
  // Help and version print and exit without acting.
  if (read.help.length > 0 || key === undefined) return null;
  const platform = lookup.platform ?? process.platform;
  if (platform === 'darwin' && MAC_HELPER_COMMANDS.has(key)) {
    const helper = macClipboardHelperRefusal(key, lookup);
    if (helper !== null) return helper;
  }
  if (key === 'screenshot' && positionals.length > 0)
    return refusal('screenshot の保存先は指定できない');
  if (key === 'launch') {
    if (positionals.length !== 1)
      return refusal('launch に渡せるのはアプリ名か Workspace の外の絶対パス 1 つだけ');
    if ((read.counts.get('--url') ?? 0) > 1) return refusal('launch の --url は 1 つだけ');
    return (
      launchTargetRefusal(positionals[0]!, workspaceRoots, lookup) ??
      launchUrlRefusal(positionals[0]!, read.options.get('--url'), platform)
    );
  }
  if (key === 'batch')
    return positionals.length === 1
      ? batchRefusal(positionals[0]!, workspaceRoots, lookup, read.options.has('--stop-on-error'))
      : refusal('batch には JSON の配列を 1 つだけ渡す');
  const keyTarget = keyTargetRefusal(key, (name) =>
    name === ''
      ? (positionals[0] ?? '').trim() !== ''
      : (read.options.get(name) ?? '').trim() !== '',
  );
  if (keyTarget !== null) return keyTarget;
  return pointChoiceRefusal(
    key,
    Object.hasOwn(POINT_CHOICES, key) ? POINT_CHOICES[key]! : [],
    (name) => (name === '' ? positionals.length > 0 : read.options.has(name)),
  );
}

/**
 * Why a run Main places in its own session must not run with these arguments, or `null`: an
 * argv `--session` or `--agent-id` would win over the variables Main sets, so the run would leave
 * Main's session (and the snapshots its card reads), or move another agent's cursor. Refused with
 * a reason rather than removed, so the card's argv stays the argv that runs.
 */
export function desktopControlScopeOptionRefusal(argv: readonly string[]): string | null {
  const read = readDesktopControlArgv(argv);
  if (typeof read === 'string') return null;
  const given = ['--session', '--agent-id'].filter((name) => read.options.has(name));
  if (given.length > 0)
    return refusal(
      `${given.join(' と ')} は付けない（Sprint Coder が、この Task の操作の記録とカーソルを自分で入れる）`,
    );
  // A batch entry's own `session` reads and writes another session's records, the same as
  // `--session` for the whole run.
  if (read.command === 'batch' && batchEntriesHaveScope(read.positionals))
    return refusal(
      'batch の項目に session を付けない（Sprint Coder が、この Task の操作の記録とカーソルを自分で入れる）',
    );
  return null;
}

// The options only Main's own runs give (how long the Task's cursors stay drawn).
const MAIN_ONLY_OPTIONS = ['--linger-ms'];
// The commands only Main's own runs run: taking down a finished Worker's cursor
// (`retireDesktopControlWorkerCursor`), which no agent has a reason to do to another's.
const MAIN_ONLY_COMMANDS = new Set(['cursor-overlay retire']);

/**
 * Why an argv the agent chose may not run because it gives an option, or runs a command, only
 * Main's own runs give, or `null`. Main's own runs are judged by `desktopControlArgvRefusal` alone,
 * so this is what keeps them Main's: with the Team's cursors off, no run carries them, as before
 * they existed. A Main-only command is refused with its help too, so no agent is shown it.
 */
export function desktopControlMainOnlyOptionRefusal(argv: readonly string[]): string | null {
  const read = readDesktopControlArgv(argv);
  if (typeof read === 'string') return null;
  if (read.key !== undefined && MAIN_ONLY_COMMANDS.has(read.key))
    return refusal(`${read.key} は使えない（Sprint Coder だけが使う）`);
  const given = MAIN_ONLY_OPTIONS.filter((name) => read.options.has(name));
  return given.length > 0 ? refusal(`${given.join(' と ')} は付けない`) : null;
}

// The commands that start, end or reclaim sessions or switch the cursors, which Main keeps for the
// Task while it places runs in its own session.
const SESSION_MANAGEMENT_COMMANDS = new Set([
  'session start',
  'session end',
  'session gc',
  'cursor-overlay enable',
  'cursor-overlay disable',
  'cursor-overlay retire',
]);

/**
 * `desktopControlScopeOptionRefusal`, and for an argv the agent chose while Main keeps a session
 * for the Task, why it may not start, end or reclaim sessions or switch the cursors itself: ending
 * Main's session would stop every later run of the Task, and switching the cursors off stops every
 * agent's. `null` when it may run.
 */
export function desktopControlSessionArgvRefusal(argv: readonly string[]): string | null {
  const scoped = desktopControlScopeOptionRefusal(argv);
  if (scoped !== null) return scoped;
  const read = readDesktopControlArgv(argv);
  if (typeof read === 'string' || read.help.length > 0 || read.key === undefined) return null;
  return SESSION_MANAGEMENT_COMMANDS.has(read.key)
    ? refusal(`${read.key} は使えない（操作の記録とカーソルは Sprint Coder が管理している）`)
    : null;
}

// Commands of the desktop-control binary 1.2.0 that take one point either as a part or as
// coordinates (`<command> --help`): the part's option (`''` for the first positional, the ref)
// and the coordinates' option. Given both, which one the binary uses is up to the binary, and the
// card names only the part, so that is refused. In a batch, the same by argument name.
const POINT_CHOICES: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  hover: [['', '--xy']],
  drag: [
    ['--from', '--from-xy'],
    ['--to', '--to-xy'],
  ],
};
const BATCH_POINT_CHOICES: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  hover: [['ref_id', 'xy']],
  drag: [
    ['from', 'from_xy'],
    ['to', 'to_xy'],
  ],
};

// Commands of the desktop-control binary 1.2.0 that send keys or text, and the options that name
// where they go (`''` for the first positional, the ref; `<command> --help`). Without one, the
// keys reach whichever window is in front, which may be the one the person is using, so that is
// refused. `key-down` and `key-up` take no target at all. In a batch, the same by argument name.
const KEY_TARGETS: Readonly<Record<string, readonly string[]>> = {
  press: ['--window-id', '--app'],
  type: [''],
  'key-down': [],
  'key-up': [],
};
const BATCH_KEY_TARGETS: Readonly<Record<string, readonly string[]>> = {
  press: ['window_id', 'app'],
  type: ['ref_id'],
  'key-down': [],
  'key-up': [],
};

function keyTargetRefusal(
  label: string,
  given: (name: string) => boolean,
  batch = false,
): string | null {
  if (!Object.hasOwn(KEY_TARGETS, label)) return null;
  const targets = (batch ? BATCH_KEY_TARGETS : KEY_TARGETS)[label]!;
  if (targets.some((name) => given(name))) return null;
  const command = batch ? `batch の中の ${label}` : label;
  const press = batch ? 'window_id か app' : '--window-id か --app';
  if (targets.length === 0)
    return refusal(
      `${command} は対象の窓を指定できない（キーはいちばん手前の窓に届くため、代わりに press を ${press} と使う）`,
    );
  if (label === 'type')
    return refusal(
      `${command} の対象の部品が無い（文字はいちばん手前の窓に届くため、snapshot で得た ref で対象の部品を指定する）`,
    );
  return refusal(
    `${command} の対象の窓が無い（キーはいちばん手前の窓に届くため、${press} で対象の窓を指定する）`,
  );
}

function pointChoiceRefusal(
  label: string,
  choices: readonly (readonly [string, string])[],
  given: (name: string) => boolean,
): string | null {
  for (const [part, coordinates] of choices)
    if (given(part) && given(coordinates))
      return refusal(
        `${label} の ${part === '' ? 'ref' : part} と ${coordinates} は同時に指定できない（部品の指定と座標の指定は、どちらか片方だけにする）`,
      );
  return null;
}

function refusal(reason: string): string {
  return `デスクトップ操作の実行を拒否した: ${reason}。`;
}

// On macOS the executable writes and clears the clipboard through a helper executable of its own
// (`DESKTOP_CONTROL_MAC_HELPER`), so these run only while that helper is sealed beside it.
const MAC_HELPER_COMMANDS = new Set(['clipboard-set', 'clipboard-clear']);

/**
 * Why a macOS clipboard write may not run, or `null` when the helper lies beside the shipped
 * executable (the folder the executable, started from its own path, looks in under its Sprint Coder
 * name) and its bytes match its `.sha256` manifest. Judged on the cached digest like the executable
 * itself (`shippedDesktopControl`). Before starting the helper the executable checks only how the
 * file is held (a regular single-link file of this user, its permissions, ACLs and folders), never
 * its bytes again, so a same-user swap of both the helper and its seal between the card and the run
 * is not caught. Only these two commands are refused: everything else stays as it was.
 */
function macClipboardHelperRefusal(what: string, lookup: DesktopControlLookup): string | null {
  const shipped = shippedDesktopControl(lookup);
  const packaged = shippedCandidate(lookup)?.packaged ?? false;
  const where = packaged
    ? `Contents/Resources/${DESKTOP_CONTROL_MAC_HELPER}`
    : [...DEVELOPMENT_BUILD_FOLDER, DESKTOP_CONTROL_MAC_HELPER].join('/');
  const unusable = (reason: string) =>
    refusal(
      `${what} は使えない: macOS でクリップボードに書く実行ファイル（${where}）${reason}${packaged ? '' : '。リポジトリの root で `npm run build:desktop-control` を実行してから、Sprint Coder を起動し直す'}`,
    );
  if (shipped === null) return unusable('の隣のデスクトップ操作の実行ファイルを確かめられない');
  const helper = posix.join(posix.dirname(shipped.path), DESKTOP_CONTROL_MAC_HELPER);
  const content = (lookup.contentDigest ?? cachedFileDigest)(helper);
  const sealed = (lookup.sealedDigest ?? sealedFileDigest)(helper);
  if (content === null) return unusable('が無いか、読めない');
  if (sealed === null || !SHA256.test(sealed)) return unusable('の .sha256 の封印が無い');
  if (content !== sealed) return unusable('の中身が .sha256 の封印と一致しない');
  return null;
}

function optionName(token: string): string {
  const equals = token.indexOf('=');
  return equals < 0 ? token : token.slice(0, equals);
}

function launchTargetRefusal(
  target: string,
  workspaceRoots: readonly string[],
  lookup: DesktopControlLookup,
): string | null {
  const platform = lookup.platform ?? process.platform;
  const paths = platform === 'win32' ? win32 : posix;
  const app = target.trim();
  if (app === '') return refusal('launch の対象が空');
  if (/^[a-z][a-z0-9+.-]+:/iu.test(app) && !/^[a-z]:[\\/]/iu.test(app))
    return refusal(`launch で URI（${app}）は開けない`);
  if (platform === 'darwin') return macLaunchNameRefusal(app, lookup);
  if (/[\\/]/u.test(app)) {
    if (!paths.isAbsolute(app) || app.startsWith('\\\\') || app.startsWith('//'))
      return refusal('launch のパスは Workspace の外の絶対パスだけ');
    if (!outsideWorkspaceRoots(app, workspaceRoots, lookup))
      return refusal('launch で Workspace の中の実行ファイルは起動できない');
  }
  const base = app.split(/[\\/]/u).pop() ?? '';
  // Starting Sprint Coder again brings its window to the front (one instance runs at a time), so
  // it is refused whatever was allowed: by the same file (letter case, links) or by its name.
  const own = lookup.ownExecutable ?? process.execPath;
  const ownBase = paths.basename(own);
  if (
    (platform === 'win32'
      ? base.toLocaleLowerCase('en-US') === ownBase.toLocaleLowerCase('en-US')
      : base === ownBase) ||
    (/[\\/]/u.test(app) && comparisonKey(app, lookup) === comparisonKey(own, lookup))
  )
    return refusal('launch で Sprint Coder 自身は起動できない（Sprint Coder の窓は操作できない）');
  // A convenience for an obvious mistake, not a boundary: the card is.
  if (desktopControlNamesTool(base))
    return refusal(`${base} は起動できない（端末・shell・設定の道具）`);
  return null;
}

/**
 * Why `launch <app> --url <url>` may not run, or `null` (also `null` without `--url`): only a known
 * browser (`desktopControlUrlBrowser`, on macOS `desktopControlMacUrlBrowser`) and an http or https
 * URL Main can seal in its canonical form (`desktopControlLaunchUrl`). The executable takes nothing
 * else with it, and checks both again. On macOS the bundles the name resolves to are judged by
 * their bundle id too, where they are looked up (`macLaunchBundleRefusal`).
 */
function launchUrlRefusal(
  app: string,
  url: string | undefined,
  platform: NodeJS.Platform,
): string | null {
  if (url === undefined) return null;
  if (platform === 'darwin' && desktopControlMacUrlBrowser(app) === null)
    return refusal(
      `launch の --url は、知っているブラウザー（${DESKTOP_CONTROL_MAC_URL_BROWSERS.map((browser) => `${browser.name}〔${browser.bundleId}〕`).join('・')}）にだけ、その名前か bundle ID で付けられる（Safari には付けられない）`,
    );
  if (platform !== 'darwin' && !desktopControlUrlBrowser(app))
    return refusal(
      `launch の --url は、知っているブラウザー（${DESKTOP_CONTROL_URL_BROWSERS.join('・')}）にだけ付けられる`,
    );
  const read = desktopControlLaunchUrl(url);
  return 'refusal' in read ? refusal(read.refusal) : null;
}

/**
 * Whether an app or file name (no folder) names a terminal, shell, script host or settings tool,
 * the kind `launch` refuses by name. Also used to keep such an app out of an app-wide Task grant.
 */
export function desktopControlNamesTool(base: string): boolean {
  const lower = base.toLowerCase();
  const extension = /\.[a-z0-9-]+$/u.exec(lower)?.[0] ?? '';
  const stem = ['.exe', '.com', '.app'].includes(extension)
    ? lower.slice(0, -extension.length)
    : lower;
  const names = [stem, ...stem.split('.')].map((name) => name.replace(/[^a-z0-9]/gu, ''));
  return (
    REFUSED_LAUNCH_EXTENSIONS.has(extension) || names.some((name) => REFUSED_LAUNCH_NAMES.has(name))
  );
}

function batchRefusal(
  json: string,
  workspaceRoots: readonly string[],
  lookup: DesktopControlLookup,
  stopOnError: boolean,
): string | null {
  let entries: unknown;
  try {
    entries = JSON.parse(json);
  } catch {
    return refusal('batch の JSON を読めない');
  }
  if (!Array.isArray(entries)) return refusal('batch の JSON は配列にする');
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      return refusal('batch の形を判定できない');
    const { command, args, ...extra } = entry as Record<string, unknown>;
    if (Object.keys(extra).length > 0 || typeof command !== 'string')
      return refusal('batch の形を判定できない');
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args)))
      return refusal('batch の args を判定できない');
    if (REFUSED_COMMANDS.has(command) || command === 'batch')
      return refusal(`batch の中の ${command} は使えない`);
    if (COMMAND_OPTIONS[command] === undefined || WITH_SUBCOMMANDS.has(command))
      return refusal(`batch の中の ${command} を判定できない`);
    // Main makes a screenshot's picture fit for the model only from a run of its own
    // (`desktop-control-screenshot.ts`); inside a batch it would reach the model as cut text.
    if (command === 'screenshot')
      return refusal(
        'batch の中の screenshot は使えない。screenshot は batch に入れず、それだけで実行する',
      );
    const fields = (args ?? {}) as Record<string, unknown>;
    const platform = lookup.platform ?? process.platform;
    if (platform === 'darwin' && MAC_HELPER_COMMANDS.has(command)) {
      const helper = macClipboardHelperRefusal(`batch の中の ${command}`, lookup);
      if (helper !== null) return helper;
      // The executable may still refuse the helper after the card (its owner, mode or folders,
      // which Main does not check), and a batch goes on to the next entry by default: a paste
      // after a refused write would then paste what the user had on the clipboard before.
      if (!stopOnError)
        return refusal(
          `batch の中の ${command} は、--stop-on-error を付けた batch でだけ使える（macOS では、書き込みが失敗しても batch が次の操作へ進み、貼り付けが前のクリップボードの中身を貼り得るため）。batch に --stop-on-error を付けて出し直す`,
        );
    }
    if (command === 'launch') {
      const unknown = Object.keys(fields).find((name) => !BATCH_LAUNCH_KEYS.has(name));
      if (unknown !== undefined) return refusal(`batch の中の launch の ${unknown} は使えない`);
      if (typeof fields['app'] !== 'string')
        return refusal('batch の launch の app を判定できない');
      if (fields['url'] !== undefined && typeof fields['url'] !== 'string')
        return refusal('batch の launch の url を判定できない');
      const reason =
        launchTargetRefusal(fields['app'], workspaceRoots, lookup) ??
        launchUrlRefusal(fields['app'], fields['url'], platform);
      if (reason !== null) return reason;
    }
    const keyRefusal = refusedBatchKey(fields);
    if (keyRefusal !== null) return keyRefusal;
    // Compared without letter case or separators, as the refused names are.
    const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/gu, '');
    const keys = new Set(Object.keys(fields).map(plain));
    const pointRefusal = pointChoiceRefusal(
      `batch の中の ${command}`,
      Object.hasOwn(BATCH_POINT_CHOICES, command) ? BATCH_POINT_CHOICES[command]! : [],
      (name) => keys.has(plain(name)),
    );
    if (pointRefusal !== null) return pointRefusal;
    const keyTarget = keyTargetRefusal(
      command,
      (name) => typeof fields[name] === 'string' && fields[name].trim() !== '',
      true,
    );
    if (keyTarget !== null) return keyTarget;
  }
  return null;
}

/**
 * `launch <name>` with the name looked up in the Start menu, for arguments
 * `desktopControlArgvRefusal` accepts. The desktop-control binary starts a bare name only from
 * the Windows system folders, so a name it would not find there is replaced by the absolute path
 * of the one `.exe` the Start menu's shortcuts of that name point to, before any card exists: the
 * card shows that path and the run starts it, never the name. In a batch, each `launch` the same.
 *
 * `null` when nothing is replaced (an absolute path, a name in the system folders, no Start menu
 * read, or not Windows), the replaced arguments, or why the name is refused: no shortcut of that
 * name (with similar names to try), shortcuts to different executables, or a target that the
 * checks of an absolute path refuse. Only a shortcut without arguments to an existing `.exe` at an
 * absolute path counts, so a shortcut cannot pass what `--arg` may not.
 *
 * A `--url` (`url` in a batch) is replaced by its canonical form the same way, on any platform
 * (`desktopControlLaunchUrl`), so the card shows and the browser gets that exact string.
 *
 * On macOS the name is not replaced: it is only looked up and judged (`macLaunchBundlesRefusal`,
 * with `--url` only when every bundle it may name is a known browser's by its bundle id), and only a
 * `--url` is replaced by its canonical form.
 */
export function desktopControlLaunchByName(
  argv: readonly string[],
  workspaceRoots: readonly string[],
  lookup: DesktopControlLookup = {},
): { argv: readonly string[] } | { refusal: string } | null {
  const platform = lookup.platform ?? process.platform;
  if (platform === 'darwin') {
    const bundles = macLaunchBundlesRefusal(argv, lookup);
    if (bundles !== null) return bundles;
  }
  const byName = platform === 'win32';
  const read = readDesktopControlArgv(argv);
  if (typeof read === 'string' || read.help.length > 0 || read.positionals.length !== 1)
    return null;
  const index = read.positionalIndexes[0]!;
  if (read.key === 'launch') {
    const found = byName ? launchNameTarget(read.positionals[0]!, workspaceRoots, lookup) : null;
    if (found !== null && 'refusal' in found) return found;
    const url = canonicalLaunchUrl(read.options.get('--url'));
    if (url !== undefined && typeof url !== 'string') return url;
    const urlIndex = read.valueIndexes.get('--url');
    const urlToken =
      url === undefined || urlIndex === undefined
        ? undefined
        : argv[urlIndex]!.startsWith('--url=')
          ? `--url=${url}`
          : url;
    if (found === null && (urlToken === undefined || urlToken === argv[urlIndex!])) return null;
    return {
      argv: argv.map((token, at) =>
        at === index && found !== null ? found.path : at === urlIndex ? (urlToken ?? token) : token,
      ),
    };
  }
  if (read.key !== 'batch') return null;
  const entries = readBatchEntries(read.positionals);
  if (entries === null) return null;
  let replaced = false;
  const next: { command: string; args: Readonly<Record<string, unknown>> }[] = [];
  for (const entry of entries) {
    const app = entry.args['app'];
    if (entry.command !== 'launch' || typeof app !== 'string') {
      next.push(entry);
      continue;
    }
    const found = byName ? launchNameTarget(app, workspaceRoots, lookup) : null;
    if (found !== null && 'refusal' in found) return found;
    const given = entry.args['url'];
    const url = canonicalLaunchUrl(typeof given === 'string' ? given : undefined);
    if (url !== undefined && typeof url !== 'string') return url;
    if (found === null && (url === undefined || url === given)) {
      next.push(entry);
      continue;
    }
    replaced = true;
    next.push({
      ...entry,
      args: {
        ...entry.args,
        ...(found === null ? {} : { app: found.path }),
        ...(url === undefined ? {} : { url }),
      },
    });
  }
  if (!replaced) return null;
  const json = JSON.stringify(next);
  return { argv: argv.map((token, at) => (at === index ? json : token)) };
}

/**
 * The standard places of apps on macOS, which the desktop-control executable also limits `launch`
 * to (it refuses an app it resolves elsewhere), with the Utilities folders inside them. The user's
 * own `~/Applications` is added when it is read.
 */
const MAC_APPLICATION_FOLDERS = [
  '/Applications',
  '/Applications/Utilities',
  '/System/Applications',
  '/System/Applications/Utilities',
  '/System/Library/CoreServices',
  '/System/Cryptexes/App/System/Applications',
];

// Apps `launch` refuses on macOS besides `desktopControlNamesTool`, by the bundle's file name
// without `.app` (lower case, letters and digits only) and by bundle id (lower case): terminals,
// script hosts, the settings, the keychain and password managers, the installer, Activity Monitor
// (as Task Manager on Windows). The same kinds as on Windows; a convenience, never a boundary (the
// card is).
const MAC_REFUSED_APP_NAMES = new Set(
  [
    'terminal iterm iterm2 ghostty warp alacritty kitty wezterm hyper tabby',
    'scripteditor automator shortcuts systemsettings systempreferences',
    'keychainaccess passwords 1password 1password7 installer activitymonitor',
  ]
    .join(' ')
    .split(' '),
);
const MAC_REFUSED_BUNDLE_IDS = new Set(
  [
    'com.apple.terminal com.googlecode.iterm2 com.mitchellh.ghostty dev.warp.warp-stable',
    'com.apple.scripteditor2 com.apple.automator com.apple.shortcuts com.apple.systempreferences',
    'com.apple.keychainaccess com.apple.passwords com.1password.1password',
    'com.agilebits.onepassword7 com.apple.installer com.apple.activitymonitor',
  ]
    .join(' ')
    .split(' '),
);

/**
 * Whether a macOS app, by its bundle's file name (`Terminal.app` or `Terminal`) or its bundle id,
 * is one `launch` refuses: a terminal, shell, script host, the settings, the keychain or a
 * password manager, the installer, or Activity Monitor. Also used to keep such an app out of an app-wide Task grant.
 */
export function desktopControlMacNamesTool(name: string): boolean {
  const lower = name.trim().toLowerCase();
  const stem = lower.endsWith('.app') ? lower.slice(0, -'.app'.length) : lower;
  return (
    desktopControlNamesTool(name) ||
    MAC_REFUSED_APP_NAMES.has(stem.replace(/[^a-z0-9]/gu, '')) ||
    MAC_REFUSED_BUNDLE_IDS.has(stem)
  );
}

/** The outermost `.app` bundle a path lies in, or `null` when it is in none. */
export function macAppBundleOf(path: string): string | null {
  const parts = posix.normalize(path).split('/');
  const at = parts.findIndex((part) => part.toLowerCase().endsWith('.app'));
  return at < 0 ? null : parts.slice(0, at + 1).join('/');
}

/** Whether a macOS app named by its bundle's file name, or a bundle, is Sprint Coder itself. */
function macNamesSprintCoder(name: string, lookup: DesktopControlLookup, bundle?: string): boolean {
  const stem = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .replace(/\.app$/u, '');
  const own = lookup.ownExecutable ?? process.execPath;
  // Packaged, `Sprint Coder.app`; in a development run, the Electron app that runs it.
  const ownBundle = macAppBundleOf(own);
  const names = new Set(['sprint coder', stem(posix.basename(own))]);
  if (ownBundle !== null) names.add(stem(posix.basename(ownBundle)));
  if (names.has(stem(name))) return true;
  return (
    bundle !== undefined &&
    ownBundle !== null &&
    comparisonKey(bundle, lookup).toLowerCase() === comparisonKey(ownBundle, lookup).toLowerCase()
  );
}

/** Why `launch <name>` on macOS may not run, judged on the name alone, or `null`. */
function macLaunchNameRefusal(app: string, lookup: DesktopControlLookup): string | null {
  if (/[\\/]/u.test(app))
    return refusal(
      'macOS の launch には、アプリの名前（TextEdit など、.app を除いた名前）か bundle ID（com.apple.TextEdit など）だけを渡す。パスは渡せない',
    );
  if (macNamesSprintCoder(app, lookup))
    return refusal('launch で Sprint Coder 自身は起動できない（Sprint Coder の窓は操作できない）');
  if (desktopControlMacNamesTool(app))
    return refusal(`${app} は起動できない（端末・shell・設定・パスワードの道具）`);
  return null;
}

const MAC_BUNDLE_ID = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u;

/**
 * Why the `launch` of these arguments (each `launch` of a batch too) may not run on macOS, or
 * `null`. The name is looked up among the apps in the standard places (`MAC_APPLICATION_FOLDERS`),
 * by the bundle's file name without letter case, or by bundle id when no file name matches (the
 * candidates from Spotlight, each confirmed by its Info.plist; none without the index). Every
 * bundle it may name is judged by its file name and bundle id, never by the shown name, which
 * follows the person's language: one refused kind refuses the run. The arguments stay as given;
 * the executable resolves the name again and refuses an app outside those places itself.
 */
function macLaunchBundlesRefusal(
  argv: readonly string[],
  lookup: DesktopControlLookup,
): { refusal: string } | null {
  const read = readDesktopControlArgv(argv);
  if (typeof read === 'string' || read.help.length > 0 || read.positionals.length !== 1)
    return null;
  const launches =
    read.key === 'launch'
      ? [{ app: read.positionals[0]!, url: read.options.has('--url') }]
      : read.key === 'batch'
        ? (readBatchEntries(read.positionals) ?? []).flatMap(({ command, args }) =>
            command === 'launch' && typeof args['app'] === 'string'
              ? [{ app: args['app'], url: args['url'] !== undefined }]
              : [],
          )
        : [];
  for (const { app, url } of launches) {
    const reason = macLaunchBundleRefusal(app.trim(), lookup, url ? app : undefined);
    if (reason !== null) return { refusal: reason };
  }
  return null;
}

/**
 * `urlApp`: the name as given for a launch with `--url`, whose browser (`desktopControlMacUrlBrowser`)
 * every bundle found must be by its bundle id, so the switch passed fits the app that starts.
 */
function macLaunchBundleRefusal(
  app: string,
  lookup: DesktopControlLookup,
  urlApp?: string,
): string | null {
  const byName = macLaunchNameRefusal(app, lookup);
  if (byName !== null || app === '') return byName;
  const folders = lookup.macApplicationFolders ?? [
    ...MAC_APPLICATION_FOLDERS,
    posix.join(homedir(), 'Applications'),
  ];
  const identifier = lookup.bundleIdentifier ?? cachedBundleIdentifier;
  const bundles = folders.flatMap((folder) => {
    try {
      return readdirSync(folder)
        .filter((entry) => entry.toLowerCase().endsWith('.app'))
        .map((entry) => posix.join(folder, entry));
    } catch {
      return [];
    }
  });
  const wanted = app.toLowerCase().replace(/\.app$/u, '');
  let found = bundles.filter((bundle) => posix.basename(bundle).toLowerCase() === `${wanted}.app`);
  const byId = found.length === 0 && MAC_BUNDLE_ID.test(app);
  if (byId) {
    // By bundle id: Spotlight names the candidates (one process, not one `plutil` per bundle in
    // the folders); only those among the bundles above count, each confirmed by its own Info.plist,
    // so a stale index cannot make another bundle pass for this one.
    const listed = new Set(bundles);
    const hinted = (lookup.bundlesWithIdentifier ?? spotlightBundlesWithIdentifier)(app) ?? [];
    found = [...new Set(hinted)].filter(
      (bundle) => listed.has(bundle) && identifier(bundle)?.toLowerCase() === app.toLowerCase(),
    );
  }
  if (found.length === 0)
    return refusal(
      byId
        ? `「${app}」という bundle ID のアプリが、macOS の標準のアプリの場所（/Applications・/System/Applications・~/Applications など）に見つからない（bundle ID は Spotlight の索引で引くため、索引が使えないと見つからない）。そこにある .app の名前（.app を除いた名前。TextEdit など）で launch する`
        : `「${app}」というアプリが、macOS の標準のアプリの場所（/Applications・/System/Applications・~/Applications など）に見つからない。そこにある .app の名前（.app を除いた名前。TextEdit など）で launch する`,
    );
  for (const bundle of found) {
    const file = posix.basename(bundle);
    if (macNamesSprintCoder(file, lookup, bundle))
      return refusal(
        'launch で Sprint Coder 自身は起動できない（Sprint Coder の窓は操作できない）',
      );
    const id = identifier(bundle);
    if (desktopControlMacNamesTool(file) || (id !== null && desktopControlMacNamesTool(id)))
      return refusal(`${app} は起動できない（端末・shell・設定・パスワードの道具）`);
    if (
      urlApp !== undefined &&
      (desktopControlMacUrlBrowser(urlApp) === null ||
        desktopControlMacUrlBrowserById(id) !== desktopControlMacUrlBrowser(urlApp))
    )
      return refusal(
        `launch の --url: 「${app}」で見つかった ${file} は、bundle ID（${id ?? '読めない'}）が知っているブラウザーのものでないため、URL を付けて起動できない`,
      );
  }
  return null;
}

/**
 * The paths Spotlight gives for app bundles with this bundle id (letter case ignored), or `null`
 * when it cannot be asked (an id outside `MAC_BUNDLE_ID`, no index, an error or the time limit).
 * The id has only letters, digits, `-` and `.`, so it cannot end the quoted value or add a
 * wildcard; `mdfind` gets the query as one argument, without a shell.
 */
function spotlightBundlesWithIdentifier(id: string): readonly string[] | null {
  if (!MAC_BUNDLE_ID.test(id)) return null;
  try {
    return execFileSync('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == "${id}"c`], {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter((line) => line.startsWith('/') && line.toLowerCase().endsWith('.app'));
  } catch {
    return null;
  }
}

// Read with `plutil`, since many bundles keep a binary Info.plist; kept per file version.
const bundleIdentifierCache = new Map<string, Readonly<{ version: string; id: string | null }>>();

/** The `CFBundleIdentifier` of a macOS app bundle, or `null` when it cannot be read. */
export function cachedBundleIdentifier(bundle: string): string | null {
  const plist = posix.join(bundle, 'Contents', 'Info.plist');
  try {
    const stats = statSync(plist, { bigint: true });
    if (!stats.isFile()) return null;
    const version = [stats.dev, stats.ino, stats.size, stats.mtimeNs].join(':');
    const cached = bundleIdentifierCache.get(plist);
    if (cached?.version === version) return cached.id;
    const output = execFileSync(
      '/usr/bin/plutil',
      ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist],
      { encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const id = MAC_BUNDLE_ID.test(output) ? output : null;
    bundleIdentifierCache.set(plist, { version, id });
    return id;
  } catch {
    return null;
  }
}

/** The canonical form of a `--url`, `undefined` without one, or why it is refused. */
function canonicalLaunchUrl(url: string | undefined): string | { refusal: string } | undefined {
  if (url === undefined) return undefined;
  const read = desktopControlLaunchUrl(url);
  return 'url' in read ? read.url : { refusal: refusal(read.refusal) };
}

/** Up to how many similar names or executables a refusal lists. */
const LAUNCH_NAME_LIST_MAX = 5;

function launchNameTarget(
  name: string,
  workspaceRoots: readonly string[],
  lookup: DesktopControlLookup,
): { path: string } | { refusal: string } | null {
  // A path is judged as it is; a drive-relative `C:x` is refused by the binary.
  if (/[\\/]/u.test(name) || /^[a-z]:/iu.test(name) || name.trim() === '') return null;
  const environment = lookup.environment ?? process.env;
  const isFile = lookup.isFile ?? regularFile;
  if (inSystemFolders(name, environment, isFile)) return null;
  const shortcuts = (lookup.startMenuShortcuts ?? (() => startMenuShortcuts(environment)))();
  if (shortcuts === null) return null;
  const wanted = name.trim().toLowerCase();
  const matching = shortcuts.filter((shortcut) => shortcut.name.trim().toLowerCase() === wanted);
  const targets = new Map<string, string>();
  for (const shortcut of matching) {
    const path = shortcutExecutable(shortcut, environment, isFile);
    if (path !== null) targets.set(comparisonKey(path, lookup), path);
  }
  const shown = name.trim();
  if (targets.size === 1) {
    const path = [...targets.values()][0]!;
    const reason = launchTargetRefusal(path, workspaceRoots, lookup);
    return reason === null ? { path } : { refusal: reason };
  }
  if (targets.size > 1)
    return {
      refusal: refusal(
        `スタートメニューの「${shown}」が違う実行ファイルを指している（${[...targets.values()].slice(0, LAUNCH_NAME_LIST_MAX).join('、')}）。起動するものの絶対パスで launch する`,
      ),
    };
  if (matching.length > 0)
    return {
      refusal: refusal(
        `スタートメニューの「${shown}」は、引数の無い .exe へのショートカットではないので使えない。実行ファイルの絶対パスで launch する`,
      ),
    };
  const similar = similarLaunchNames(
    wanted,
    shortcuts,
    workspaceRoots,
    lookup,
    environment,
    isFile,
  );
  return {
    refusal: refusal(
      similar.length > 0
        ? `「${shown}」という名前のアプリが、Windows の標準のフォルダーにもスタートメニューにも無い（スタートメニューにある似た名前: ${similar.join('、')}）。そのどれかの名前か、実行ファイルの絶対パスで launch する`
        : `「${shown}」という名前のアプリが、Windows の標準のフォルダーにもスタートメニューにも無い（似た名前も無い）。実行ファイルの絶対パスで launch する`,
    ),
  };
}

/** Whether the binary finds this bare name in the system folders (as its `resolve_executable`). */
function inSystemFolders(
  name: string,
  environment: Readonly<Record<string, string | undefined>>,
  isFile: (path: string) => boolean,
): boolean {
  const root =
    environmentValue(environment, 'SystemRoot') ?? environmentValue(environment, 'WINDIR');
  if (root === undefined || !/^[a-z]:[\\/]/iu.test(root)) return false;
  const file = win32.extname(name) === '' ? `${name}.exe` : name;
  return [win32.join(root, 'System32', file), win32.join(root, file)].some((path) => isFile(path));
}

/** The absolute path of the `.exe` a shortcut without arguments points to, or `null`. */
function shortcutExecutable(
  shortcut: StartMenuShortcut,
  environment: Readonly<Record<string, string | undefined>>,
  isFile: (path: string) => boolean,
): string | null {
  if (shortcut.args.trim() !== '') return null;
  let unknown = false;
  const expanded = shortcut.target.trim().replace(/%([^%]+)%/gu, (_, variable: string) => {
    const value = environmentValue(environment, variable);
    if (value === undefined) unknown = true;
    return value ?? '';
  });
  if (unknown || expanded.includes('%') || /[\p{Cc}"]/u.test(expanded)) return null;
  if (!/^[a-z]:[\\/]/iu.test(expanded)) return null;
  const path = win32.normalize(expanded);
  if (win32.extname(path).toLowerCase() !== '.exe' || !isFile(path)) return null;
  return path;
}

/** The names of usable Start menu shortcuts that look like the name asked for, closest first. */
function similarLaunchNames(
  wanted: string,
  shortcuts: readonly StartMenuShortcut[],
  workspaceRoots: readonly string[],
  lookup: DesktopControlLookup,
  environment: Readonly<Record<string, string | undefined>>,
  isFile: (path: string) => boolean,
): string[] {
  // Only a name that would launch one executable is offered.
  const scored = new Map<string, { name: string; score: number; targets: Set<string> }>();
  for (const shortcut of shortcuts) {
    const name = shortcut.name.trim().replace(/\p{Cc}/gu, '');
    const lower = name.toLowerCase();
    if (name === '' || name.length > 80) continue;
    const distance = editDistance(wanted, lower);
    const contains = lower.includes(wanted) || wanted.includes(lower);
    if (!contains && distance > Math.max(2, Math.floor(wanted.length / 3))) continue;
    const path = shortcutExecutable(shortcut, environment, isFile);
    if (path === null || launchTargetRefusal(path, workspaceRoots, lookup) !== null) continue;
    const entry = scored.get(lower) ?? {
      name,
      score: contains ? distance - 1_000 : distance,
      targets: new Set<string>(),
    };
    entry.targets.add(comparisonKey(path, lookup));
    scored.set(lower, entry);
  }
  return [...scored.values()]
    .filter(({ targets }) => targets.size === 1)
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, LAUNCH_NAME_LIST_MAX)
    .map(({ name }) => name);
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1)
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    previous = current;
  }
  return previous[b.length]!;
}

/** A variable by name in any letter case, as Windows reads them. */
function environmentValue(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const exact = environment[name];
  if (exact !== undefined) return exact;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(environment))
    if (key.toLowerCase() === lower && value !== undefined) return value;
  return undefined;
}

function regularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function refusedBatchKey(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const reason = refusedBatchKey(item);
      if (reason !== null) return reason;
    }
  } else if (typeof value === 'object' && value !== null)
    for (const [key, item] of Object.entries(value)) {
      if (REFUSED_BATCH_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/gu, '')))
        return refusal(`batch の中の ${key} は使えない`);
      const reason = refusedBatchKey(item);
      if (reason !== null) return reason;
    }
  return null;
}

// Hashing the ~4 MB binary on every lookup would be slow, so the digest is kept per file version.
// This only decides whether to offer desktop control; the run itself is judged on the digest of
// the sealed image that starts (CommandRunner.run).
const digestCache = new Map<string, Readonly<{ version: string; digest: string }>>();

function cachedFileDigest(path: string): string | null {
  try {
    const stats = statSync(path, { bigint: true });
    if (!stats.isFile()) return null;
    const version = [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':');
    const cached = digestCache.get(path);
    if (cached?.version === version) return cached.digest;
    const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
    digestCache.set(path, { version, digest });
    return digest;
  } catch {
    return null;
  }
}

function sealedFileDigest(path: string): string | null {
  try {
    const manifest = `${path}.sha256`;
    if (!statSync(manifest).isFile()) return null;
    return readFileSync(manifest, 'utf8').trim();
  } catch {
    return null;
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** Whether this sealed argv runs `screenshot` itself (not its help). */
export function isDesktopControlScreenshot(argv: readonly string[]): boolean {
  const read = readDesktopControlCommand(argv);
  return read !== null && !read.help && read.command === 'screenshot';
}
