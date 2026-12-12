import { describe, expect, it } from 'vitest';
import { foldDataVolumeAlias, pathComparisonKey, pathsEquivalent } from './path-comparison';

describe('path comparison', () => {
  it('folds Windows drive, separator, and tail casing into one identity', () => {
    const canonical = 'C:\\Users\\Alice\\Repo\\Src\\App.ts';
    const variant = 'c:/users/alice/repo/src/app.ts';

    expect(pathComparisonKey(canonical, 'win32')).toBe(pathComparisonKey(variant, 'win32'));
    expect(pathsEquivalent(canonical, variant, 'win32')).toBe(true);
  });

  it('preserves case-sensitive path identities on POSIX platforms', () => {
    expect(pathsEquivalent('/workspace/Src/App.ts', '/workspace/src/app.ts', 'linux')).toBe(false);
  });
});

describe('foldDataVolumeAlias', () => {
  it('folds the macOS Data volume spelling back to the plain path', () => {
    expect(foldDataVolumeAlias('/System/Volumes/Data/Users/a/.ssh/config', 'darwin')).toBe(
      '/Users/a/.ssh/config',
    );
    expect(foldDataVolumeAlias('/System/Volumes/Data', 'darwin')).toBe('/');
  });

  it('leaves other paths and other platforms unchanged', () => {
    expect(foldDataVolumeAlias('/System/Library/x', 'darwin')).toBe('/System/Library/x');
    expect(foldDataVolumeAlias('/System/Volumes/DataX/a', 'darwin')).toBe(
      '/System/Volumes/DataX/a',
    );
    expect(foldDataVolumeAlias('/System/Volumes/Data/a', 'linux')).toBe('/System/Volumes/Data/a');
  });
});
