import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const runner = resolve('sandbox-runner', 'build', 'Release', 'sprint-coder-sandbox-runner');
const CREDENTIAL_FILES = ['.pgpass', '.m2/settings.xml', '.m2/settings-security.xml'];

let root: string | null = null;
afterEach(async () => {
  if (root !== null) await rm(root, { recursive: true, force: true });
  root = null;
});

describe.runIf(process.platform === 'darwin')('credential files in the macOS sandbox', () => {
  it.each(['workspace-write', 'workspace-write-network'])(
    'refuses them where they are and where a link leads (%s)',
    async (mode) => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'sprint-coder-credential-files-')));
      const workspace = join(root, 'workspace');
      const plainHome = join(root, 'plain');
      const linkedHome = join(root, 'linked');
      const store = join(root, 'store');
      await mkdir(workspace);
      for (const file of [...CREDENTIAL_FILES, '.m2/other.xml']) {
        for (const home of [plainHome, linkedHome, store])
          await mkdir(dirname(join(home, file)), { recursive: true });
        await writeFile(join(plainHome, file), 'content');
        await writeFile(join(store, file), 'content');
        await symlink(join(store, file), join(linkedHome, file));
      }
      const read = (home: string, path: string) => {
        const args = ['--exec', mode, workspace, '--protected-home', home, '--', '/bin/cat', path];
        const result = spawnSync(runner, args, { encoding: 'utf8' });
        if (result.error !== undefined) throw result.error;
        return result.stdout;
      };
      for (const file of CREDENTIAL_FILES) {
        expect(read(plainHome, join(plainHome, file))).toBe('');
        expect(read(linkedHome, join(linkedHome, file))).toBe('');
        expect(read(linkedHome, join(store, file))).toBe('');
      }
      expect(read(plainHome, join(plainHome, '.m2/other.xml'))).toBe('content');
      expect(read(linkedHome, join(store, '.m2/other.xml'))).toBe('content');
    },
  );
});
