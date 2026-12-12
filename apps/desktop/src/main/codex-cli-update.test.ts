import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexTarget } from '../codex-package';
import { removeTreeWithoutFollowingLinksSync } from '../runtime-host/link-safe-tree-removal';
import { loadCodexUpdate, signedCodexIntegrity, stageCodexUpdate } from './codex-cli-update';

// Public npm signature for @openai/codex@0.177.3-win32-x64.
const dist = {
  integrity:
    'sha512-g/Z110M+NO7JN0xbQlGmR5WnTWIDSmzReURfSeJ6T7SW96DLQfvYF4GWL8Bh6asHrnAIlUYHugz44W9AFswIfg==',
  signatures: [
    {
      sig: 'MEUCIQCIeOhIXkp3/BDlv7Ojqu7Rp/+wAazvSEJNeo9YEaz0bgIgb8QLyWeP2uvoUE2UXsfZ0QQO6fyTnAwZR8mSbdSwJJs=',
    },
    {
      sig: 'MEQCIGwm75py/NW7f9i/GeYx+sIHhyAsYSa0LjFbIpuSRWhaAiAW+O1WaEj89Ou0SMWyMIYnAMDJlTM7CTobiVAe40XkMQ==',
    },
  ],
};
let root: string | undefined;
afterEach(() => {
  if (root) removeTreeWithoutFollowingLinksSync(root);
  root = undefined;
});

describe('app-owned Codex CLI', () => {
  it('maps each package to its native executable layout', () => {
    expect(codexTarget('win32', 'x64').triple).toBe('x86_64-pc-windows-msvc');
    expect(codexTarget('darwin', 'arm64').triple).toBe('aarch64-apple-darwin');
    expect(codexTarget('linux', 'x64').triple).toBe('x86_64-unknown-linux-musl');
    expect(() => codexTarget('win32', 'ia32')).toThrow();
  });

  it('binds the signature to the platform, stable version and checksum', () => {
    if (codexTarget().suffix === 'win32-x64')
      expect(signedCodexIntegrity('0.177.3', dist)).toBe(dist.integrity);
    else expect(() => signedCodexIntegrity('0.177.3', dist)).toThrow();
    expect(() => signedCodexIntegrity('0.177.4', dist)).toThrow();
    expect(() =>
      signedCodexIntegrity('0.177.3', { ...dist, integrity: dist.integrity.replace('g/', 'i/') }),
    ).toThrow();
    expect(() => signedCodexIntegrity('0.177.3', { ...dist, signatures: [] })).toThrow();
  });

  it('skips downgrades and rejects prereleases without fetching a binary', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ version: '0.99.9' }))
      .mockResolvedValueOnce(Response.json({ version: '0.181.0-alpha.1' }));
    await expect(stageCodexUpdate('unused', '0.177.3', request)).resolves.toBe(false);
    await expect(stageCodexUpdate('unused', '0.177.3', request)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not publish a truncated or incorrectly signed update or touch the previous version', async () => {
    root = await mkdtemp(join(tmpdir(), 'codex-cli-update-'));
    const cache = join(root, 'codex-cli', codexTarget().suffix);
    await mkdir(join(cache, '0.177.1'), { recursive: true });
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ version: '0.177.3' }))
      .mockResolvedValueOnce(Response.json({ dist }))
      .mockResolvedValueOnce(new Response('broken'));
    await expect(stageCodexUpdate(root, '0.177.1', request)).rejects.toThrow(/checksum|Unverified/);
    expect(await readdir(cache)).toEqual(['0.177.1']);
    expect(request).toHaveBeenCalledWith(
      'https://registry.npmjs.org/@openai/codex/latest',
      expect.objectContaining({ credentials: 'omit', redirect: 'error' }),
    );
  });

  it('rechecks cached bytes and discards stale sessions without following them as commands', async () => {
    root = await mkdtemp(join(tmpdir(), 'codex-cli-update-'));
    const cache = join(root, 'codex-cli', codexTarget().suffix);
    const version = join(cache, '0.177.3');
    await mkdir(version, { recursive: true });
    await mkdir(join(cache, 'session-abcdef'));
    await mkdir(join(cache, 'unrelated'));
    await writeFile(join(version, 'package.tgz'), 'corrupt');
    await writeFile(join(version, 'dist.json'), JSON.stringify(dist));
    expect(await loadCodexUpdate(root, '0.177.1')).toBeNull();
    expect(await readdir(cache)).toEqual(['unrelated']);
  });
});
