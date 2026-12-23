import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { getTrustedWindowsSystemDirectory, holdWindowsImage } from './prepared-execution-image';
import { secureLogger } from './secure-logger';

/**
 * Node.js for shell lines inside the Windows sandbox.
 *
 * An AppContainer reads a program folder only when its access list names "all application
 * packages". `C:\Program Files` does, but the Node.js installer replaces the list of its own folder
 * and leaves that entry out, and nothing under the home has it. `node`, `npm` and `npx` are then
 * "not found" although PATH names them. Changing the person's folder is not ours to do, so Sprint
 * Coder keeps a readable copy in its own data folder and adds it to the end of the command's PATH.
 * A Node the sandbox can read still comes first there.
 *
 * Only the fixed set of files below is copied: the program, npm, Corepack and their `.cmd`
 * starters. They are public, and hold nothing of the person's. Sandboxed commands may read the copy
 * and not write it. Its bytes are compared with the source once per app start, and `node.exe` stays
 * open against changes from then on.
 */
const LAUNCHERS = /^(?:npm|npx|corepack|pnpm|pnpx|yarn|yarnpkg)(?:\.cmd)?$/iu;
const PACKAGES = ['npm', 'corepack'];
const MAX_FILES = 20_000;
const ALL_APPLICATION_PACKAGES = '*S-1-15-2-1';

type Source = Readonly<{ files: ReadonlyMap<string, string>; digest: string }>;

let toolsRoot: string | undefined;
const prepared = new Map<string, Promise<string | null>>();
const held: (() => void)[] = [];
/** Copies handed out since the app started. Another Node's preparation must leave them alone. */
const inUse = new Set<string>();
/** One preparation at a time: they share the folder and clear old copies out of it. */
let queue: Promise<unknown> = Promise.resolve();

/** Where the copy is kept. Until Main names a folder, sandboxed commands get none. */
export function configureWindowsSandboxTools(root: string | undefined): void {
  toolsRoot = root;
  prepared.clear();
  inUse.clear();
  for (const release of held.splice(0)) release();
}

/**
 * The folder to add to a sandboxed command's PATH, or null when none is needed or available.
 * `node` is the person's own Node.js as Main resolved it outside the Workspace.
 */
export async function windowsSandboxToolsDirectory(node: string | null): Promise<string | null> {
  const root = toolsRoot;
  if (process.platform !== 'win32' || root === undefined) return null;
  const key = node ?? '';
  let pending = prepared.get(key);
  if (pending === undefined) {
    const turn = queue.then(() => prepare(root, node));
    pending = turn.catch((error: unknown) => {
      secureLogger.warn(
        'Node.js could not be prepared for the command sandbox',
        { reason: error instanceof Error ? error.message : String(error) },
        { event: 'command_sandbox_tools_unavailable' },
      );
      return null;
    });
    queue = pending;
    prepared.set(key, pending);
  }
  return pending;
}

async function prepare(root: string, node: string | null): Promise<string | null> {
  if (node !== null && (await readableInSandbox(node))) return null;
  const source = (node && (await installation(await realpath(node)))) || bundledNode();
  if (source === null) return null;
  const { files, digest } = await inventory(source);
  if (files.size === 0) return null;
  await mkdir(root, { recursive: true });
  const name = `node-${digest.slice(0, 16)}`;
  const entries = await readdir(root);
  let directory: string | undefined;
  for (const entry of entries) {
    if (entry !== name && !entry.startsWith(`${name}-`)) {
      // An older copy, or one left half made.
      if (inUse.has(join(root, entry))) continue;
      await rm(join(root, entry), { recursive: true, force: true }).catch(() => undefined);
      continue;
    }
    const matches = await inventory(join(root, entry)).then(
      (copy) => copy.digest === digest,
      () => false,
    );
    if (matches && directory === undefined) directory = join(root, entry);
    else if (!inUse.has(join(root, entry)))
      await rm(join(root, entry), { recursive: true, force: true }).catch(() => undefined);
  }
  if (directory === undefined) {
    const temporary = join(root, `tmp-${randomUUID()}`);
    await mkdir(temporary);
    await grantSandboxRead(temporary);
    await copy(source, temporary, files);
    directory = join(root, entries.includes(name) ? `${name}-${randomUUID().slice(0, 8)}` : name);
    await rename(temporary, directory);
  } else if (!(await readableInSandbox(join(directory, 'node.exe')))) {
    await grantSandboxRead(directory);
  }
  const image = holdWindowsImage(join(directory, 'node.exe'));
  if (sha256(image.bytes) !== files.get('node.exe')) {
    image.release();
    throw new Error('The copied Node.js changed');
  }
  held.push(image.release);
  inUse.add(directory);
  return directory;
}

/** The folder of a standard installation. A version manager's stand-in has no npm beside it. */
async function installation(node: string): Promise<string | null> {
  const directory = dirname(node);
  return (await isFile(node)) &&
    win32.basename(node).toLowerCase() === 'node.exe' &&
    (await isFile(join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js')))
    ? directory
    : null;
}

/** The Node.js shipped with Sprint Coder. It has no npm. */
function bundledNode(): string | null {
  return __dirname.includes('app.asar') && process.resourcesPath ? process.resourcesPath : null;
}

/** The files to copy, by relative path, with the digest of each. Links are never followed. */
async function inventory(directory: string): Promise<Source> {
  const paths: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true }))
    if (entry.isFile() && (entry.name.toLowerCase() === 'node.exe' || LAUNCHERS.test(entry.name)))
      paths.push(entry.name.toLowerCase());
  const visit = async (relative: string): Promise<void> => {
    const entries = await readdir(join(directory, relative), { withFileTypes: true });
    for (const entry of entries) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile()) paths.push(child);
      if (paths.length > MAX_FILES) throw new Error('The Node.js installation has too many files');
    }
  };
  if (paths.includes('npm.cmd'))
    for (const name of PACKAGES) {
      const path = `node_modules/${name}`;
      const stats = await lstat(join(directory, path)).catch(() => undefined);
      if (stats?.isDirectory()) await visit(path);
    }
  const files = new Map<string, string>();
  await eachOf(paths, async (path) => {
    files.set(path, sha256(await readFile(join(directory, path))));
  });
  const manifest = [...files].sort(([a], [b]) => (a < b ? -1 : 1));
  return { files, digest: sha256(Buffer.from(JSON.stringify(manifest))) };
}

async function copy(
  source: string,
  destination: string,
  files: ReadonlyMap<string, string>,
): Promise<void> {
  const folders = new Set([...files.keys()].map((path) => dirname(path)));
  for (const folder of folders) await mkdir(join(destination, folder), { recursive: true });
  await eachOf([...files], async ([path, digest]) => {
    const bytes = await readFile(join(source, path));
    if (sha256(bytes) !== digest) throw new Error('The Node.js installation changed while copied');
    await writeFile(join(destination, path), bytes, { flag: 'wx' });
  });
}

async function eachOf<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      for (const item of queue) await work(item);
    }),
  );
}

async function isFile(path: string): Promise<boolean> {
  return lstat(path).then(
    (stats) => stats.isFile(),
    () => false,
  );
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function icacls(args: readonly string[]): Promise<{ stdout: string }> {
  return promisify(execFile)(win32.join(getTrustedWindowsSystemDirectory(), 'icacls.exe'), args, {
    windowsHide: true,
    timeout: 60_000,
    encoding: 'latin1',
  });
}

/** icacls repeats the file name only when the access list has the entry, in every language. */
async function readableInSandbox(executable: string): Promise<boolean> {
  const { stdout } = await icacls([executable, '/findsid', ALL_APPLICATION_PACKAGES]);
  return stdout.toLowerCase().includes('node.exe');
}

/** Only for Sprint Coder's own copy, which is empty at this point: its files inherit the entry. */
async function grantSandboxRead(directory: string): Promise<void> {
  await icacls([directory, '/grant', `${ALL_APPLICATION_PACKAGES}:(OI)(CI)RX`, '/Q']);
}
