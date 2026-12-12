import { createHash, verify } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { extract } from 'tar';
import { bundledCodexVersion, codexExecutable, codexTarget } from '../codex-package';
import { removeTreeWithoutFollowingLinksSync } from '../runtime-host/link-safe-tree-removal';

const registry = 'https://registry.npmjs.org/@openai/codex';
const maxArchiveBytes = 256 * 1024 * 1024;
const stable = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u;
// https://registry.npmjs.org/-/npm/v1/keys — rotate only with a reviewed app update.
const npmSigningKey = {
  key: Buffer.from(
    'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==',
    'base64',
  ),
  format: 'der',
  type: 'spki',
} as const;

function newer(a: string, b: string): number {
  const [x = 0, y = 0, z = 0] = a.split('.').map(Number);
  const [i = 0, j = 0, k = 0] = b.split('.').map(Number);
  return x - i || y - j || z - k;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function signedCodexIntegrity(version: string, dist: unknown): string {
  if (
    !stable.test(version) ||
    !record(dist) ||
    typeof dist.integrity !== 'string' ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(dist.integrity) ||
    !Array.isArray(dist.signatures)
  )
    throw new Error('Invalid Codex distribution');
  const message = Buffer.from(`@openai/codex@${version}-${codexTarget().suffix}:${dist.integrity}`);
  for (const signature of dist.signatures) {
    if (
      record(signature) &&
      typeof signature.sig === 'string' &&
      verify('sha256', message, npmSigningKey, Buffer.from(signature.sig, 'base64'))
    )
      return dist.integrity;
  }
  throw new Error('Unverified Codex distribution');
}

async function* download(url: string, limit: number, request: typeof fetch) {
  const response = await request(url, {
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(limit === maxArchiveBytes ? 180_000 : 10_000),
  });
  if (!response.ok || !response.body) throw new Error('Codex download unavailable');
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new Error('Codex download exceeds limit');
    yield chunk;
  }
}

async function metadata(tag: string, request: typeof fetch): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of download(registry + '/' + tag, 64 * 1024, request)) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function cacheDirectory(userData: string) {
  const root = join(userData, 'codex-cli', codexTarget().suffix);
  for (const path of [join(userData, 'codex-cli'), root]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) throw new Error('Invalid Codex cache');
  }
  return root;
}

// One writer per profile, guarded by Electron's single-instance lock. Never replace a running CLI.
export async function stageCodexUpdate(userData: string, current: string, request = fetch) {
  const latest = await metadata('latest', request);
  if (!record(latest) || typeof latest.version !== 'string' || !stable.test(latest.version))
    throw new Error('Invalid Codex release');
  const version = latest.version;
  if (newer(version, current) <= 0) return false;
  const tag = version + '-' + codexTarget().suffix;
  const release = await metadata(tag, request);
  if (!record(release)) throw new Error('Missing Codex release');
  const integrity = signedCodexIntegrity(version, release.dist);
  const root = await cacheDirectory(userData);
  const stage = await mkdtemp(join(root, 'pending-'));
  try {
    const hash = createHash('sha512');
    const url = registry + '/-/codex-' + tag + '.tgz';
    await pipeline(
      download(url, maxArchiveBytes, request),
      async function* (input) {
        for await (const chunk of input) {
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(join(stage, 'package.tgz'), { flags: 'wx', mode: 0o600 }),
    );
    if ('sha512-' + hash.digest('base64') !== integrity) throw new Error('Codex checksum mismatch');
    await writeFile(join(stage, 'dist.json'), JSON.stringify(release.dist), { flag: 'wx' });
    await rename(stage, join(root, version));
    return true;
  } catch (error) {
    removeTreeWithoutFollowingLinksSync(stage);
    throw error;
  }
}

// Never execute a previously unpacked user-writable tree. Verify the same bytes we expand
// into a fresh per-session directory, once for all Runtime Hosts in this app instance.
async function unpack(root: string, version: string) {
  const directory = join(root, version);
  const archive = join(directory, 'package.tgz');
  const info = join(directory, 'dist.json');
  for (const [path, limit] of [
    [archive, maxArchiveBytes],
    [info, 64 * 1024],
  ] as const) {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.size > limit) throw new Error('Invalid Codex cache file');
  }
  const integrity = signedCodexIntegrity(version, JSON.parse(await readFile(info, 'utf8')));
  const bytes = await readFile(archive);
  if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== integrity)
    throw new Error('Corrupt cached Codex package');
  const session = await mkdtemp(join(root, 'session-'));
  const prefix = 'package/vendor/' + codexTarget().triple + '/';
  try {
    await new Promise<void>((resolve, reject) => {
      const output = extract({
        cwd: session,
        strip: 2,
        strict: true,
        noMtime: true,
        filter: (name, entry) =>
          'type' in entry &&
          entry.type === 'File' &&
          name.startsWith(prefix) &&
          name
            .split('/')
            .every((part) => /^[A-Za-z0-9._+-]+$/u.test(part) && part !== '.' && part !== '..'),
      });
      output.once('error', reject);
      output.once('close', resolve);
      output.end(bytes);
    });
    const executable = codexExecutable(session);
    if (!(await lstat(executable)).isFile()) throw new Error('Missing Codex CLI');
    return executable;
  } catch (error) {
    removeTreeWithoutFollowingLinksSync(session);
    throw error;
  }
}

export async function loadCodexUpdate(userData: string, baseline = bundledCodexVersion) {
  const root = await cacheDirectory(userData);
  const versions: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (stable.test(entry.name) && newer(entry.name, baseline) > 0) versions.push(entry.name);
    else if (stable.test(entry.name) || /^(?:session|pending)-[a-zA-Z0-9]{6}$/u.test(entry.name))
      removeTreeWithoutFollowingLinksSync(join(root, entry.name));
  }
  versions.sort((a, b) => newer(b, a));
  for (const [index, version] of versions.entries()) {
    let executable: string;
    try {
      executable = await unpack(root, version);
    } catch {
      removeTreeWithoutFollowingLinksSync(join(root, version));
      continue;
    }
    for (const old of versions.slice(index + 2))
      removeTreeWithoutFollowingLinksSync(join(root, old));
    return { version, executable };
  }
  return null;
}
