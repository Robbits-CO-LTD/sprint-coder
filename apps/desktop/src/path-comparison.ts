import { realpathSync } from 'node:fs';
import { normalize, posix, resolve, win32 } from 'node:path';

export function pathComparisonKey(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = platform === 'win32' ? win32.normalize(path) : normalize(path);
  return platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
}

export function pathsEquivalent(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return pathComparisonKey(left, platform) === pathComparisonKey(right, platform);
}

export function canonicalizeExistingPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

const DATA_VOLUME_ALIAS = '/System/Volumes/Data';

/**
 * macOS exposes the user volume a second time under `/System/Volumes/Data`, and `realpath` keeps
 * that spelling. Folding it back to the plain path lets place and rule checks see the same
 * `/Users/...` they were written for. Other platforms and other `/System` paths are unchanged.
 */
export function foldDataVolumeAlias(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'darwin') return path;
  // A macOS path whatever host runs this, so not the host's own normalize.
  const normalized = posix.normalize(path);
  if (normalized === DATA_VOLUME_ALIAS) return '/';
  return normalized.startsWith(`${DATA_VOLUME_ALIAS}/`)
    ? normalized.slice(DATA_VOLUME_ALIAS.length)
    : path;
}
