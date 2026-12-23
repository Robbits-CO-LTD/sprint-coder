import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { AUTO_SYSTEM_READ_AUDIT_REASON } from '@sprint-coder/domain';
import { foldDataVolumeAlias } from '../path-comparison';
import {
  externalPermissionResourceFromGuard,
  isIssuedPathGuard,
  isSprintCoderStatePath,
  type PathGuard,
} from './path-guard';

/** The reason Main's allow for such a read carries, which the policy engine looks for. */
export const AUTO_SYSTEM_READ = AUTO_SYSTEM_READ_AUDIT_REASON;

/**
 * The part of the `os-protected` places that Auto reads and lists without a card: the operating
 * system's own files and the installed tools, which hold nothing of the person's.
 *
 * It is a list of what is open, so a place nobody thought of keeps its card. Left out on purpose,
 * because apps and administrators keep passwords, keys and records there beside harmless files:
 * - `C:\ProgramData`: app data for all users (service passwords, SSH host keys, sign-in state).
 *   Only Chocolatey's and Scoop's program folders in it are tools;
 * - macOS `/etc`, and `/Library` apart from the folders below (Keychains, Application Support,
 *   Preferences, Logs, LaunchDaemons with their environment);
 * - in `C:\Windows`: setup answers (`Panther`, `System32\Sysprep`), the registry files
 *   (`System32\config`), service profiles, logs, dumps, scheduled tasks, `Temp`, IIS settings.
 *
 * Only a read is ever judged here. Linux has no such list: nothing changes there.
 */
type SharedPlace = Readonly<{
  root: string;
  /** Folders open with everything below them. Undefined: all of them. */
  folders?: readonly string[];
  /** Whether the files directly in the root are open too, not just their names. */
  files?: boolean;
}>;

const WINDOWS_FOLDERS = [
  'Cursors',
  'Fonts',
  'Globalization',
  'Help',
  'IME',
  'Media',
  'Microsoft.NET',
  'PolicyDefinitions',
  'Resources',
  'SystemApps',
  'SystemResources',
  'Web',
  'WinSxS',
  'assembly',
  'schemas',
];
const SYSTEM32_FOLDERS = [
  'Dism',
  'OpenSSH',
  'WindowsPowerShell',
  'downlevel',
  'drivers',
  'en-US',
  'ja-JP',
  'wbem',
];
const MAC_LIBRARY_FOLDERS = [
  'Apple',
  'Audio',
  'ColorSync',
  'Desktop Pictures',
  'Developer',
  'Documentation',
  'Filesystems',
  'Fonts',
  'Frameworks',
  'Input Methods',
  'Java',
  'Perl',
  'Python',
  'QuickLook',
  'Ruby',
  'Screen Savers',
  'TeX',
];
const MAC_SYSTEM_FOLDERS = [
  'Applications',
  'Cryptexes',
  'Developer',
  'DriverKit',
  'Library',
  'iOSSupport',
];

/** A folder or file named for what it keeps secret, anywhere below an open place. */
const SECRET_NAME =
  /passw(?:or)?d|passphrase|pgpass|パスワード|暗証番号|credential|secret|(?:api|access|private|signing|encryption)[-_. ]?keys?|(?:^|[^a-z])(?:tokens?|keys?|keystores?|keychains?|vaults?|private|gcloud)(?:$|[^a-z])/;
const SECRET_FILE =
  /\.(?:ovpn|kdbx?|rdp|jks|keystore|ppk|gpg|pgp|p8|p12|pfx|pem|key|psk|rdg)$|^(?:auth|login|pass|psk|pwd)(?:[-_ ]\w+)?(?:\.(?:csv|dat|json|txt|xml|ya?ml))?$|^(?:auto)?unattend.*\.xml$|^sysprep\.(?:inf|xml)$|^(?:web|machine|applicationhost)\.config$/;
/**
 * Folders where a program keeps settings and records of its use beside itself (`Steam\config`,
 * `OpenVPN\config`, `PostgreSQL\16\data`). Judged near the top only: deeper down these are ordinary
 * names inside a program's own files.
 */
const APP_DATA_FOLDER =
  /^(?:appdata|application (?:data|support)|backups?|caches?|conf|config(?:s|uration)?|config[-_.]\w+|cookies|data|databases?|db|etc|logs?|mail|profiles?|saves?|sessions?|storage|te?mp|user ?data|users|var)$/;
/**
 * A settings file or a record a person or a server writes beside the program (`my.ini`,
 * `appsettings.json`): it may hold a password the content check does not know (`Pwd=`, a bare line).
 * Near the top only, too.
 */
const APP_DATA_FILE =
  /\.(?:bak|cfg|cnf|conf|config|dump|ini|log|reg|sql|toml)$|^appsettings.*\.json$|^filezilla server.*\.xml$|^[\da-f-]{36}\.json$/;
const APP_DATA_DEPTH = 4;

export type SharedPlaceHost = Readonly<{
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  /** Throws when the path cannot be resolved. */
  realpath: (path: string) => string;
}>;

function sharedPlaces(host: SharedPlaceHost): readonly SharedPlace[] {
  if (host.platform === 'darwin')
    return [
      { root: '/Library', folders: MAC_LIBRARY_FOLDERS },
      { root: '/System', folders: MAC_SYSTEM_FOLDERS },
    ];
  if (host.platform !== 'win32') return [];
  const drive = /^[a-z]:$/i.exec(host.env['SystemDrive'] ?? 'C:')?.[0];
  if (drive === undefined) return [];
  // The variables may name another drive, never another kind of folder.
  const programFiles = [
    `${drive}\\Program Files`,
    `${drive}\\Program Files (x86)`,
    host.env['ProgramFiles'],
    host.env['ProgramW6432'],
    host.env['ProgramFiles(x86)'],
  ].filter(
    (root): root is string =>
      root !== undefined && /^[a-z]:\\program files(?: \(x86\))?$/i.test(root),
  );
  const windows = `${drive}\\Windows`;
  return [
    ...programFiles.map((root) => ({ root, files: true })),
    { root: windows, folders: WINDOWS_FOLDERS },
    ...['System32', 'SysWOW64'].map((name) => ({
      root: `${windows}\\${name}`,
      folders: SYSTEM32_FOLDERS,
      files: true,
    })),
    ...['chocolatey\\bin', 'chocolatey\\lib', 'scoop\\apps', 'scoop\\shims'].map((name) => ({
      root: `${drive}\\ProgramData\\${name}`,
      files: true,
    })),
  ];
}

/**
 * Whether a path, already resolved to its real place, is in an open system place. Compared with the
 * real folder only: a place that is itself a link to elsewhere, a spelling that was not resolved
 * (8.3 name, stream, UNC or device path) and a link that leads out are all outside.
 */
export function isSharedSystemPath(
  resolvedPath: string,
  target: Readonly<{ kind: 'file' | 'directory'; mode: number }>,
  host: SharedPlaceHost,
): boolean {
  const isWindows = host.platform === 'win32';
  const { sep, isAbsolute, normalize } = isWindows ? win32 : posix;
  const key = (path: string) => (isWindows ? path.toLowerCase() : path);
  const path = foldDataVolumeAlias(resolvedPath, host.platform);
  if (!isAbsolute(path) || normalize(path) !== path) return false;
  // The person's own folder is never a system place, wherever an account puts it.
  if (key(path) === key(host.home) || key(path).startsWith(key(host.home) + sep)) return false;
  // On macOS what other accounts may not read is somebody's.
  if (!isWindows && (target.mode & 0o004) === 0) return false;
  return sharedPlaces(host).some(({ root, folders, files }) => {
    if (key(path) !== key(root) && !key(path).startsWith(key(root) + sep)) return false;
    try {
      if (key(host.realpath(root)) !== key(root)) return false;
    } catch {
      return false;
    }
    const parts = path
      .slice(root.length + 1)
      .split(sep)
      .filter(Boolean);
    if (parts.length === 0) return target.kind === 'directory';
    const isDirectFile = parts.length === 1 && target.kind === 'file';
    if (isDirectFile ? files !== true : folders !== undefined && !isNamed(folders, parts[0]!))
      return false;
    return parts.every((part, index) => {
      const name = part.toLowerCase();
      const isFile = index === parts.length - 1 && target.kind === 'file';
      return !(
        (isWindows && (/~\d|:/.test(name) || /[. ]$/.test(name))) ||
        (name.startsWith('.') && name !== '.bin') ||
        SECRET_NAME.test(name) ||
        SECRET_FILE.test(name) ||
        (index < APP_DATA_DEPTH && (isFile ? APP_DATA_FILE : APP_DATA_FOLDER).test(name))
      );
    });
  });
}

function isNamed(folders: readonly string[], name: string): boolean {
  return folders.some((folder) => folder.toLowerCase() === name.toLowerCase());
}

/**
 * Whether Auto may read what this guard was issued for without a card. A credential, a key, app
 * data and Sprint Coder's own state have classifications of their own and never get here.
 */
export function isSharedSystemRead(guard: PathGuard): boolean {
  const target = guard.targetIdentity;
  return (
    isIssuedPathGuard(guard) &&
    guard.operation === 'read' &&
    (target?.kind === 'file' || target?.kind === 'directory') &&
    !isSprintCoderStatePath(guard.resolvedPath) &&
    externalPermissionResourceFromGuard(guard).classification === 'os-protected' &&
    isSharedSystemPath(
      guard.resolvedPath,
      { kind: target.kind, mode: target.mode },
      {
        platform: process.platform,
        env: process.env,
        home: homedir(),
        realpath: (path) => realpathSync.native(path),
      },
    )
  );
}
