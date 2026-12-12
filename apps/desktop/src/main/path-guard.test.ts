import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  link,
  mkdtemp,
  mkdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { realpathSync, statSync } from 'node:fs';
import { basename, join, parse, resolve, sep } from 'node:path';
import {
  PathGuardError,
  canonicalizeResourcePath,
  createPathGuard,
  openGuardedExistingFile,
  protectedWorkspaceRootClassification,
  protectedWorkspaceRootLocationUnknown,
  revalidatePathGuard,
  setProtectedRootRealpathForTesting,
  externalPermissionResourceFromGuard,
  workspacePermissionResourceFromGuard,
  workspaceMutationBinding,
} from './path-guard';
import { pathComparisonKey } from '../path-comparison';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture() {
  // Windows temp lives under AppData, which is deliberately classified as app-private. The CI
  // checkout is the ordinary path there; POSIX uses the system temp because local worktrees may
  // themselves live under ~/.codex and carry the same protected classification.
  const fixtureBase = process.platform === 'win32' ? process.cwd() : tmpdir();
  const root = await mkdtemp(join(fixtureBase, '.sprint-coder-path-guard-'));
  temporaryRoots.push(root);
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  await mkdir(join(workspace, 'src'), { recursive: true });
  await mkdir(outside);
  await writeFile(join(workspace, 'src', 'safe.txt'), 'safe');
  await writeFile(join(outside, 'secret.txt'), 'secret');
  return { root, workspace, outside };
}

describe('path guard', () => {
  it.each(['src/\uD800.txt', 'src/\uDC00.txt'])(
    'rejects unpaired surrogate path %s before UTF-8 conversion',
    async (targetPath) => {
      const { workspace } = await fixture();
      await expect(
        canonicalizeResourcePath({ workspacePath: workspace, targetPath, operation: 'write' }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' });
    },
  );
  it('preserves valid supplementary Unicode path characters', async () => {
    const { workspace } = await fixture();
    await writeFile(join(workspace, 'src/😀.txt'), 'valid');
    await expect(
      canonicalizeResourcePath({
        workspacePath: workspace,
        targetPath: 'src/😀.txt',
        operation: 'read',
      }),
    ).resolves.toMatchObject({ targetIdentity: { kind: 'file' } });
  });
  it.skipIf(process.platform !== 'win32')(
    'canonicalizes an available Windows 8.3 alias',
    async ({ skip }) => {
      // The checkout volume on Windows CI disables short-name allocation. Probe
      // an owned fixture on the OS temp volume; this test only canonicalizes paths,
      // so it does not need the ordinary-workspace permission classification.
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-8dot3-'));
      temporaryRoots.push(workspace);
      await mkdir(join(workspace, 'src'));
      const name = 'LongFilenameForCanonicalIdentity.txt';
      const longPath = join(workspace, 'src', name);
      await writeFile(longPath, 'original');
      // GetShortPathNameW can return the original long name when the volume has no
      // short names. Only that supported outcome is skipped; API errors fail the test.
      // https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getshortpathnamew
      const shortPath = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class CanonicalAliasProbe {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern uint GetShortPathNameW(string path, StringBuilder result, uint size);
}
'@
$buffer = New-Object System.Text.StringBuilder 32768
$size = [CanonicalAliasProbe]::GetShortPathNameW($env:SC_ALIAS_TEST_PATH, $buffer, 32768)
if ($size -eq 0 -or $size -ge 32768) { throw 'GetShortPathNameW failed' }
[Console]::Write($buffer.ToString())
`,
        ],
        {
          env: { ...process.env, SC_ALIAS_TEST_PATH: longPath },
          encoding: 'utf8',
          timeout: 15000,
          maxBuffer: 65536,
        },
      ).trim();
      const shortName = basename(shortPath);
      if (shortName.toLowerCase() === name.toLowerCase())
        return skip('The fixture volume did not allocate an 8.3 filename');
      expect(shortName).toMatch(/^[^.]{1,8}\.[^.]{1,3}$/u);
      const original = await canonicalizeResourcePath({
        workspacePath: workspace,
        targetPath: `src/${name}`,
        operation: 'read',
      });
      const alternate = await canonicalizeResourcePath({
        workspacePath: workspace,
        targetPath: `src/${shortName}`,
        operation: 'read',
      });
      expect(basename(original.resolvedPath)).toBe(name);
      expect(alternate.resolvedPath).toBe(original.resolvedPath);
      expect(alternate.targetIdentity).toEqual(original.targetIdentity);
    },
    20000,
  );

  it('canonicalizes existing case aliases to the actual directory entry spelling', async ({
    skip,
  }) => {
    const { workspace } = await fixture();
    await writeFile(join(workspace, 'src', 'README.md'), 'original');
    const alias = await stat(join(workspace, 'src', 'readme.md')).catch(() => null);
    if (!alias) return skip('The fixture filesystem is case-sensitive');
    const original = await canonicalizeResourcePath({
      workspacePath: workspace,
      targetPath: 'src/README.md',
      operation: 'read',
    });
    const alternate = await canonicalizeResourcePath({
      workspacePath: workspace,
      targetPath: 'src/readme.md',
      operation: 'read',
    });
    expect(
      original.resolvedPath.endsWith(`${process.platform === 'win32' ? '\\' : '/'}README.md`),
    ).toBe(true);
    expect(alternate.resolvedPath).toBe(original.resolvedPath);
    expect(alternate.targetIdentity).toEqual(original.targetIdentity);
  });

  it('canonicalizes a workspace-relative path to a stable identity', async () => {
    const { workspace } = await fixture();
    const identity = await canonicalizeResourcePath({
      workspacePath: workspace,
      targetPath: 'src/safe.txt',
      operation: 'read',
    });

    expect(identity.resolvedPath).toBe(await realpath(join(workspace, 'src', 'safe.txt')));
    expect(identity.targetIdentity).toMatchObject({ kind: 'file' });
    expect(identity.chain.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects relative traversal even when normalization would return inside the workspace', async () => {
    const { workspace } = await fixture();

    await expect(
      canonicalizeResourcePath({
        workspacePath: workspace,
        targetPath: 'src/../src/safe.txt',
        operation: 'read',
      }),
    ).rejects.toMatchObject({ code: 'RELATIVE_TRAVERSAL' } satisfies Partial<PathGuardError>);
  });

  it('rejects a symlink that escapes the canonical workspace', async () => {
    const { workspace, outside } = await fixture();
    await symlink(
      outside,
      join(workspace, 'escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await expect(
      canonicalizeResourcePath({
        workspacePath: workspace,
        targetPath: 'escape/secret.txt',
        operation: 'read',
      }),
    ).rejects.toMatchObject({ code: 'PATH_ESCAPE' } satisfies Partial<PathGuardError>);
  });

  it('allows a missing write target only when its existing parent is inside the workspace', async () => {
    const { workspace } = await fixture();
    const identity = await canonicalizeResourcePath({
      workspacePath: workspace,
      targetPath: 'src/new.txt',
      operation: 'write',
    });

    expect(identity.resolvedPath).toBe(join(await realpath(join(workspace, 'src')), 'new.txt'));
    expect(identity.targetIdentity).toBeNull();
    expect(identity.parentIdentity.kind).toBe('directory');
  });

  it('detects target replacement between approval and execution', async () => {
    const { workspace } = await fixture();
    const target = join(workspace, 'src', 'safe.txt');
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: target,
      operation: 'read',
    });
    await rm(target);
    await writeFile(target, 'replacement');

    await expect(revalidatePathGuard(guard)).rejects.toMatchObject({
      code: 'IDENTITY_CHANGED',
    } satisfies Partial<PathGuardError>);
  });

  it('detects a parent directory swapped for an escaping symlink before a write', async () => {
    const { workspace, outside } = await fixture();
    const guardedParent = join(workspace, 'src');
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: 'src/new.txt',
      operation: 'write',
    });
    await rename(guardedParent, join(workspace, 'src-original'));
    await symlink(outside, guardedParent, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(revalidatePathGuard(guard)).rejects.toBeInstanceOf(PathGuardError);
  });

  it.skipIf(process.platform === 'win32')(
    'ignores unrelated siblings of an aliased Workspace path but still rejects real substitutions',
    async () => {
      // macOS tmpdir() is /var/..., a symlinked alias of /private/var/.... An absolute target
      // through such an alias used to snapshot the alias' parent (the shared tmpdir) into the
      // chain, so any unrelated mkdir/rm there failed revalidation with IDENTITY_CHANGED.
      const { root, workspace, outside } = await fixture();
      const alias = join(root, 'workspace-alias');
      await symlink(workspace, alias, 'dir');
      const guard = await createPathGuard({
        workspacePath: workspace,
        targetPath: join(alias, 'src', 'safe.txt'),
        operation: 'read',
      });
      expect(guard.chain.map((entry) => entry.lexicalPath)).toEqual([
        join(alias, 'src'),
        join(alias, 'src', 'safe.txt'),
      ]);

      await mkdir(join(root, 'unrelated-sibling'));
      await writeFile(join(root, 'unrelated-file.txt'), 'noise');
      await expect(revalidatePathGuard(guard)).resolves.toMatchObject({
        resolvedPath: guard.resolvedPath,
      });

      const target = join(workspace, 'src', 'safe.txt');
      await rename(target, join(workspace, 'src', 'original.txt'));
      await writeFile(target, 'safe');
      await expect(revalidatePathGuard(guard)).rejects.toMatchObject({ code: 'IDENTITY_CHANGED' });

      const repointed = await createPathGuard({
        workspacePath: workspace,
        targetPath: join(alias, 'src', 'safe.txt'),
        operation: 'read',
      });
      await mkdir(join(outside, 'src'));
      await writeFile(join(outside, 'src', 'safe.txt'), 'safe');
      await rm(alias);
      await symlink(outside, alias, 'dir');
      await expect(revalidatePathGuard(repointed)).rejects.toBeInstanceOf(PathGuardError);
    },
  );

  it('binds execution to the approved inode through an open file handle', async () => {
    const { workspace } = await fixture();
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: 'src/safe.txt',
      operation: 'read',
    });

    const handle = await openGuardedExistingFile(guard, 'read');
    try {
      expect(await handle.readFile('utf8')).toBe('safe');
    } finally {
      await handle.close();
    }
  });

  it('rejects a replacement that wins the race before the guarded open', async () => {
    const { workspace } = await fixture();
    const target = join(workspace, 'src', 'safe.txt');
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: 'src/safe.txt',
      operation: 'read',
    });
    await rename(target, join(workspace, 'src', 'approved.txt'));
    await writeFile(target, 'attacker replacement');

    await expect(openGuardedExistingFile(guard, 'read')).rejects.toMatchObject({
      code: 'IDENTITY_CHANGED',
    } satisfies Partial<PathGuardError>);
  });

  it('fails closed for new-file writes without a native handle-relative boundary', async () => {
    const { workspace } = await fixture();
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: 'src/new.txt',
      operation: 'write',
    });

    await expect(openGuardedExistingFile(guard, 'write')).rejects.toMatchObject({
      code: 'UNSUPPORTED_RACE_SAFE_OPERATION',
    } satisfies Partial<PathGuardError>);
  });

  it('denies writes through multiply-linked files', async () => {
    const { workspace, outside } = await fixture();
    const outsideTarget = join(outside, 'linked-secret.txt');
    await writeFile(outsideTarget, 'linked');
    await link(outsideTarget, join(workspace, 'src', 'linked.txt'));
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: 'src/linked.txt',
      operation: 'write',
    });

    await expect(openGuardedExistingFile(guard, 'write')).rejects.toMatchObject({
      code: 'UNSUPPORTED_RACE_SAFE_OPERATION',
    } satisfies Partial<PathGuardError>);
  });

  it('never lets a read approval open a writable handle', async () => {
    const { workspace } = await fixture();
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: 'src/safe.txt',
      operation: 'read',
    });

    await expect(openGuardedExistingFile(guard, 'write')).rejects.toMatchObject({
      code: 'UNSUPPORTED_RACE_SAFE_OPERATION',
    } satisfies Partial<PathGuardError>);
  });

  it.runIf(process.platform === 'darwin')(
    'keeps a credential folder refused when read through the macOS Data volume alias',
    async () => {
      const { root } = await fixture();
      const home = await realpath(root);
      await mkdir(join(home, '.ssh'));
      await writeFile(join(home, '.ssh', 'config'), 'Host *');
      const originalHome = process.env['HOME'];
      process.env['HOME'] = home;
      try {
        const aliased = `/System/Volumes/Data${join(home, '.ssh', 'config')}`;
        const guard = await createPathGuard({
          workspacePath: parse(home).root,
          targetPath: aliased,
          operation: 'read',
        });
        expect(externalPermissionResourceFromGuard(guard).classification).toBe('credential');
      } finally {
        if (originalHome === undefined) delete process.env['HOME'];
        else process.env['HOME'] = originalHome;
      }
    },
  );

  it.runIf(process.platform === 'darwin')(
    'keeps a credential folder linked to the macOS Data volume alias refused',
    async () => {
      const { root } = await fixture();
      const home = await realpath(root);
      const store = join(home, 'aws-store');
      await mkdir(store);
      await writeFile(join(store, 'config'), '[default]');
      await symlink(`/System/Volumes/Data${store}`, join(home, '.aws'));
      const originalHome = process.env['HOME'];
      process.env['HOME'] = home;
      try {
        for (const targetPath of [
          join(home, '.aws', 'config'),
          join(store, 'config'),
          `/System/Volumes/Data${join(store, 'config')}`,
        ]) {
          const guard = await createPathGuard({
            workspacePath: parse(home).root,
            targetPath,
            operation: 'read',
          });
          expect(externalPermissionResourceFromGuard(guard).classification).toBe('credential');
        }
      } finally {
        if (originalHome === undefined) delete process.env['HOME'];
        else process.env['HOME'] = originalHome;
      }
    },
  );

  it('derives protected classification and workspace identity from the guard', async () => {
    const { workspace } = await fixture();
    await mkdir(join(workspace, '.git'));
    await writeFile(join(workspace, '.git', 'config'), 'protected');
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: '.git/config',
      operation: 'read',
    });

    const resource = workspacePermissionResourceFromGuard(guard);
    expect(resource.classification).toBe('app-private');
    expect(resource.workspaceId).toMatch(/^[a-f0-9]{64}$/);
    expect(resource.identityDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each(['read', 'write'] as const)(
    'protects browser logins from %s in app data',
    async (operation) => {
      const { workspace } = await fixture();
      const profile = join(
        workspace,
        'Library',
        'Application Support',
        'Firefox',
        'Profiles',
        'default',
      );
      await mkdir(profile, { recursive: true });
      await writeFile(join(profile, 'logins.json'), '{}');
      const guard = await createPathGuard({
        workspacePath: workspace,
        targetPath: 'Library/Application Support/Firefox/Profiles/default/logins.json',
        operation,
      });
      expect(workspacePermissionResourceFromGuard(guard).classification).toBe('credential');
    },
  );

  it.each(['sitemanager.xml', 'recentservers.xml'])(
    'protects FileZilla %s inside and outside the Workspace',
    async (name) => {
      const { workspace } = await fixture();
      const folder = join(workspace, 'AppData', 'Roaming', 'FileZilla');
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, name), '<example/>');
      const guard = await createPathGuard({
        workspacePath: folder,
        targetPath: name,
        operation: 'read',
      });
      expect(workspacePermissionResourceFromGuard(guard).classification).toBe('credential');
      expect(externalPermissionResourceFromGuard(guard).classification).toBe('credential');
    },
  );

  it('classifies common credential directories independently of the file extension', async () => {
    const { workspace } = await fixture();
    await mkdir(join(workspace, '.config', 'gcloud'), { recursive: true });
    await writeFile(
      join(workspace, '.config', 'gcloud', 'application_default_credentials.json'),
      '{}',
    );
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: '.config/gcloud/application_default_credentials.json',
      operation: 'read',
    });
    expect(workspacePermissionResourceFromGuard(guard).classification).toBe('credential');
  });

  it('inherits a protected classification when the sensitive directory is the Workspace root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sprint-coder-sensitive-root-'));
    temporaryRoots.push(root);
    const credentialRoot = join(root, '.ssh');
    await mkdir(credentialRoot);
    await writeFile(join(credentialRoot, 'config'), 'Host example');
    const guard = await createPathGuard({
      workspacePath: credentialRoot,
      targetPath: 'config',
      operation: 'read',
    });
    expect(workspacePermissionResourceFromGuard(guard).classification).toBe('credential');
  });

  // Issue #828: a parent folder's name said nothing about the files inside the Workspace, yet
  // `…/windows/my-app`, `…/gcloud/my-app` and `…/Library/Application Support/my-app` were protected.
  it.each([
    ['windows'],
    ['Program Files'],
    ['gcloud'],
    ['.ssh'],
    [join('Library', 'Application Support')],
  ])('keeps an ordinary project below an ancestor named %s as Workspace scope', async (segment) => {
    const { root } = await fixture();
    const workspace = join(root, segment, 'my-app');
    await mkdir(join(workspace, 'src'), { recursive: true });
    await writeFile(join(workspace, 'src', 'a.ts'), 'x');
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: 'src/a.ts',
      operation: 'write',
    });
    expect(workspacePermissionResourceFromGuard(guard).classification).toBe('workspace');
    expect(protectedWorkspaceRootClassification(guard.workspacePath)).toBeNull();
  });

  it('still protects a Workspace inside the real home credential and app-support folders', async () => {
    const { root } = await fixture();
    const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
    const previousHome = process.env[homeVariable];
    process.env[homeVariable] = root;
    try {
      const cases = [
        [join(root, '.config', 'gcloud', 'configurations'), 'credential'],
        [join(root, '.ssh', 'keys'), 'credential'],
        [join(root, 'Library', 'Application Support', 'SomeApp'), 'app-private'],
      ] as const;
      for (const [workspace, expected] of cases) {
        await mkdir(workspace, { recursive: true });
        await writeFile(join(workspace, 'plain.txt'), 'x');
        const guard = await createPathGuard({
          workspacePath: workspace,
          targetPath: 'plain.txt',
          operation: 'read',
        });
        expect(workspacePermissionResourceFromGuard(guard).classification).toBe(expected);
        expect(protectedWorkspaceRootClassification(guard.workspacePath)).toBe(expected);
      }
    } finally {
      if (previousHome === undefined) delete process.env[homeVariable];
      else process.env[homeVariable] = previousHome;
    }
  });

  // A protected root that is itself a link (`~/.aws -> /mnt/profile/aws-store`) has to be compared
  // in its resolved form too, since the guarded path is always the resolved one.
  it('protects a Project inside a home credential folder that is a link to another place', async () => {
    const { root } = await fixture();
    const home = join(root, 'home');
    const store = join(root, 'profile', 'aws-store');
    await mkdir(home, { recursive: true });
    await mkdir(join(store, 'sso', 'cache'), { recursive: true });
    await writeFile(join(store, 'sso', 'cache', '0123abcd.json'), '{}');
    await symlink(store, join(home, '.aws'), process.platform === 'win32' ? 'junction' : 'dir');
    const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
    const previousHome = process.env[homeVariable];
    process.env[homeVariable] = home;
    try {
      const guard = await createPathGuard({
        workspacePath: join(home, '.aws', 'sso', 'cache'),
        targetPath: '0123abcd.json',
        operation: 'read',
      });
      expect(workspacePermissionResourceFromGuard(guard).classification).toBe('credential');
      expect(protectedWorkspaceRootClassification(guard.workspacePath)).toBe('credential');
    } finally {
      if (previousHome === undefined) delete process.env[homeVariable];
      else process.env[homeVariable] = previousHome;
    }
  });

  it('protects a Project inside a home app-support folder that is a link to another place', async () => {
    const { root } = await fixture();
    const home = join(root, 'home');
    const store = join(root, 'profile', 'app-support-store');
    await mkdir(join(home, 'Library'), { recursive: true });
    await mkdir(join(store, 'SomeApp'), { recursive: true });
    await writeFile(join(store, 'SomeApp', 'state.json'), '{}');
    await symlink(
      store,
      join(home, 'Library', 'Application Support'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
    const previousHome = process.env[homeVariable];
    process.env[homeVariable] = home;
    try {
      const guard = await createPathGuard({
        workspacePath: join(home, 'Library', 'Application Support', 'SomeApp'),
        targetPath: 'state.json',
        operation: 'read',
      });
      expect(workspacePermissionResourceFromGuard(guard).classification).toBe('app-private');
      expect(protectedWorkspaceRootClassification(guard.workspacePath)).toBe('app-private');
    } finally {
      if (previousHome === undefined) delete process.env[homeVariable];
      else process.env[homeVariable] = previousHome;
    }
  });

  it('protects a Project that is a link into a home credential or app-support folder', async () => {
    const { root } = await fixture();
    const home = join(root, 'home');
    const cases = [
      [join(home, '.aws', 'sso'), 'credential'],
      [join(home, 'Library', 'Application Support', 'SomeApp'), 'app-private'],
    ] as const;
    const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
    const previousHome = process.env[homeVariable];
    process.env[homeVariable] = home;
    try {
      for (const [index, [target, expected]] of cases.entries()) {
        await mkdir(target, { recursive: true });
        await writeFile(join(target, 'plain.txt'), 'x');
        const link = join(root, `project-link-${index}`);
        await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
        const guard = await createPathGuard({
          workspacePath: link,
          targetPath: 'plain.txt',
          operation: 'read',
        });
        expect(workspacePermissionResourceFromGuard(guard).classification).toBe(expected);
        expect(protectedWorkspaceRootClassification(guard.workspacePath)).toBe(expected);
      }
    } finally {
      if (previousHome === undefined) delete process.env[homeVariable];
      else process.env[homeVariable] = previousHome;
    }
  });

  // Issue #835: when a protected root exists but its real location cannot be read, comparing it
  // only as written left a Project given by its real path classified as an ordinary Workspace.
  describe('protected roots whose real location cannot be read', () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';

    async function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
      const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
      const previousHome = process.env[homeVariable];
      process.env[homeVariable] = home;
      try {
        return await run();
      } finally {
        if (previousHome === undefined) delete process.env[homeVariable];
        else process.env[homeVariable] = previousHome;
      }
    }

    async function classify(workspacePath: string): Promise<string> {
      const guard = await createPathGuard({ workspacePath, targetPath: '.', operation: 'read' });
      return workspacePermissionResourceFromGuard(guard).classification;
    }

    function realpathFailingBelow(roots: readonly string[]): (path: string) => string {
      const keys = roots.map((root) => pathComparisonKey(resolve(root)));
      return (path) => {
        const key = pathComparisonKey(resolve(path));
        if (keys.some((root) => key === root || key.startsWith(`${root}${sep}`)))
          throw Object.assign(new Error(`EACCES: permission denied, realpath '${path}'`), {
            code: 'EACCES',
          });
        return realpathSync.native(path);
      };
    }

    afterEach(() => setProtectedRootRealpathForTesting(null));

    it.runIf(process.platform === 'win32').each([['directly'], ['through another junction']])(
      'protects a Project given by its real path when the credential folder link target (named %s) is unreadable',
      async (shape) => {
        const { root, workspace: unrelated } = await fixture();
        const home = join(root, 'home');
        const store = join(root, 'profile', 'aws-store');
        await mkdir(home, { recursive: true });
        await mkdir(join(store, 'sso', 'cache'), { recursive: true });
        let linkTarget = store;
        if (shape !== 'directly') {
          await symlink(join(root, 'profile'), join(root, 'profile-alias'), 'junction');
          linkTarget = join(root, 'profile-alias', 'aws-store');
        }
        await symlink(linkTarget, join(home, '.aws'), 'junction');
        const project = await realpath(join(store, 'sso', 'cache'));
        const user = process.env['USERNAME'];
        if (user === undefined) throw new Error('USERNAME is not set');
        // Deny the store folder itself (not inherited): the link no longer resolves, while the
        // folders inside it still do, since Windows lets a process pass through a folder it cannot open.
        execFileSync('icacls', [store, '/deny', `${user}:(F)`], { stdio: 'ignore' });
        try {
          await withHome(home, async () => {
            expect(await classify(project)).toBe('credential');
            expect(protectedWorkspaceRootClassification(project)).toBe('credential');
            expect(await classify(unrelated)).toBe('workspace');
          });
        } finally {
          execFileSync('icacls', [store, '/remove:d', user], { stdio: 'ignore' });
        }
      },
    );

    // Issue #838 follow-up: when the link target can be neither canonicalized nor stat'd and is
    // named through another junction, neither its whole path nor its identity matches the Project
    // given by its real path. The target's name in its parent directory (identified by device and
    // inode) still does, while a folder of that name in another place stays an ordinary Workspace.
    it.runIf(process.platform === 'win32')(
      'protects a Project below an unreadable credential link target named through another junction',
      async () => {
        const { root, workspace: unrelated } = await fixture();
        const home = join(root, 'home');
        const profile = join(root, 'profile');
        const store = join(profile, 'aws-store');
        await mkdir(home, { recursive: true });
        await mkdir(join(store, 'sso', 'cache'), { recursive: true });
        await symlink(profile, join(root, 'profile-alias'), 'junction');
        await symlink(join(root, 'profile-alias', 'aws-store'), join(home, '.aws'), 'junction');
        const project = await realpath(join(store, 'sso', 'cache'));
        const namedLikeTarget = join(root, 'elsewhere', 'aws-store', 'project');
        await mkdir(namedLikeTarget, { recursive: true });
        const user = process.env['USERNAME'];
        if (user === undefined) throw new Error('USERNAME is not set');
        // Deny the store folder itself and listing its parent (neither inherited): the store can
        // be neither resolved nor stat'd, while the folders inside it and its parent still can.
        execFileSync('icacls', [store, '/deny', `${user}:(F)`], { stdio: 'ignore' });
        execFileSync('icacls', [profile, '/deny', `${user}:(RD)`], { stdio: 'ignore' });
        try {
          expect(() => statSync(store)).toThrow();
          await withHome(home, async () => {
            expect(await classify(project)).toBe('credential');
            expect(protectedWorkspaceRootClassification(project)).toBe('credential');
            expect(protectedWorkspaceRootLocationUnknown(project)).toBe(false);
            expect(await classify(namedLikeTarget)).toBe('workspace');
            expect(protectedWorkspaceRootClassification(namedLikeTarget)).toBeNull();
            expect(await classify(unrelated)).toBe('workspace');
          });
        } finally {
          execFileSync('icacls', [profile, '/remove:d', user], { stdio: 'ignore' });
          execFileSync('icacls', [store, '/remove:d', user], { stdio: 'ignore' });
        }
      },
    );

    it('protects a Project given by its real path when the link target cannot be canonicalized', async () => {
      const { root, workspace: unrelated } = await fixture();
      const home = join(root, 'home');
      const store = join(root, 'profile', 'aws-store');
      await mkdir(home, { recursive: true });
      await mkdir(join(store, 'sso', 'cache'), { recursive: true });
      await symlink(store, join(home, '.aws'), linkType);
      const project = await realpath(join(store, 'sso', 'cache'));
      setProtectedRootRealpathForTesting(realpathFailingBelow([join(home, '.aws'), store]));
      await withHome(home, async () => {
        expect(await classify(project)).toBe('credential');
        expect(protectedWorkspaceRootClassification(project)).toBe('credential');
        // Located by its link target as a whole path: not a guess by name.
        expect(protectedWorkspaceRootLocationUnknown(project)).toBe(false);
        expect(await classify(unrelated)).toBe('workspace');
      });
    });

    it('protects a Project given by its real path when only the identity of the root is known', async () => {
      const { root, workspace: unrelated } = await fixture();
      const home = join(root, 'home');
      const profile = join(root, 'profile');
      const profileAlias = join(root, 'profile-alias');
      await mkdir(home, { recursive: true });
      await mkdir(join(profile, 'aws-store', 'sso', 'cache'), { recursive: true });
      await symlink(profile, profileAlias, linkType);
      await symlink(join(profileAlias, 'aws-store'), join(home, '.aws'), linkType);
      const project = await realpath(join(profile, 'aws-store', 'sso', 'cache'));
      // Neither the root, the place its link names, nor that place's parent can be canonicalized,
      // and the link names the place through another link, so no path comparison can match.
      setProtectedRootRealpathForTesting(realpathFailingBelow([home, profileAlias]));
      await withHome(home, async () => {
        expect(await classify(project)).toBe('credential');
        expect(protectedWorkspaceRootClassification(project)).toBe('credential');
        expect(await classify(unrelated)).toBe('workspace');
      });
    });

    it('protects a folder of the same name when a protected root is a link loop', async () => {
      const { root, workspace: unrelated } = await fixture();
      const home = join(root, 'home');
      const credentialRoot = join(home, '.aws');
      const loopBack = join(home, '.aws-loop');
      await mkdir(credentialRoot, { recursive: true });
      // `.aws-loop -> .aws`, then `.aws` itself replaced by a link back to `.aws-loop`.
      await symlink(credentialRoot, loopBack, linkType);
      await rmdir(credentialRoot);
      await symlink(loopBack, credentialRoot, linkType);
      const lookalike = join(root, 'elsewhere', '.aws', 'project');
      await mkdir(lookalike, { recursive: true });
      await withHome(home, async () => {
        expect(await classify(lookalike)).toBe('credential');
        expect(protectedWorkspaceRootLocationUnknown(lookalike)).toBe(true);
        expect(await classify(unrelated)).toBe('workspace');
        expect(protectedWorkspaceRootLocationUnknown(unrelated)).toBe(false);
      });
    });

    // Issue #838: the name of a place a link on the way leads to (`config`) is not the name of a
    // protected folder, so an unrelated Workspace with a folder of that name stays ordinary.
    it('does not protect an unrelated folder named like a link target when nothing can be read', async () => {
      const { root } = await fixture();
      const home = join(root, 'home');
      const sync = join(root, 'sync');
      const config = join(sync, 'config');
      const configLoop = join(sync, 'config-loop');
      await mkdir(home, { recursive: true });
      await mkdir(config, { recursive: true });
      // `~/.aws -> sync/config`, and `config` itself a link loop through `config-loop`.
      await symlink(config, configLoop, linkType);
      await rmdir(config);
      await symlink(configLoop, config, linkType);
      await symlink(config, join(home, '.aws'), linkType);
      const project = join(root, 'projects', 'app');
      await mkdir(join(project, 'config'), { recursive: true });
      await writeFile(join(project, 'config', 'settings.json'), '{}');
      const namedLikeTarget = join(root, 'elsewhere', 'config', 'project');
      await mkdir(namedLikeTarget, { recursive: true });
      const lookalike = join(root, 'elsewhere', '.aws', 'project');
      await mkdir(lookalike, { recursive: true });
      await withHome(home, async () => {
        expect(await classify(namedLikeTarget)).toBe('workspace');
        expect(protectedWorkspaceRootClassification(namedLikeTarget)).toBeNull();
        const guard = await createPathGuard({
          workspacePath: project,
          targetPath: join('config', 'settings.json'),
          operation: 'write',
        });
        expect(workspacePermissionResourceFromGuard(guard).classification).toBe('workspace');
        // The protected folder's own name is still the fail-closed guess.
        expect(await classify(lookalike)).toBe('credential');
      });
    });
  });

  it.runIf(process.platform === 'win32')(
    'protects a Project below a Windows program folder that is a junction',
    async () => {
      const { root } = await fixture();
      const realData = join(root, 'machine-store');
      const programData = join(root, 'machine-data');
      await mkdir(join(realData, 'Vendor', 'app'), { recursive: true });
      await symlink(realData, programData, 'junction');
      const previous = process.env['ProgramData'];
      process.env['ProgramData'] = programData;
      try {
        const guard = await createPathGuard({
          workspacePath: join(programData, 'Vendor', 'app'),
          targetPath: '.',
          operation: 'read',
        });
        expect(workspacePermissionResourceFromGuard(guard).classification).toBe('os-protected');
      } finally {
        if (previous === undefined) delete process.env['ProgramData'];
        else process.env['ProgramData'] = previous;
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'compares Windows program folders with the real roots from the environment',
    async () => {
      const { root } = await fixture();
      const programData = join(root, 'machine-data');
      const workspace = join(programData, 'Vendor', 'app');
      await mkdir(workspace, { recursive: true });
      const previous = process.env['ProgramData'];
      process.env['ProgramData'] = programData;
      try {
        const guard = await createPathGuard({
          workspacePath: workspace,
          targetPath: '.',
          operation: 'read',
        });
        expect(workspacePermissionResourceFromGuard(guard).classification).toBe('os-protected');
      } finally {
        if (previous === undefined) delete process.env['ProgramData'];
        else process.env['ProgramData'] = previous;
      }
    },
  );

  // Issue #830: a folder under AppData (such as %TEMP%) is refused for every operation, so adding
  // it as a Project folder has to be flagged up front.
  it.runIf(process.platform === 'win32')(
    'reports an AppData folder such as the temp directory as a protected Workspace root',
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-appdata-root-'));
      temporaryRoots.push(workspace);
      expect(protectedWorkspaceRootClassification(await realpath(workspace))).toBe('app-private');
    },
  );

  it('classifies an ordinary canonical Workspace write as Workspace policy scope', async () => {
    const { workspace } = await fixture();
    const guard = await createPathGuard({
      workspacePath: workspace,
      targetPath: 'src/safe.txt',
      operation: 'write',
    });
    expect(workspacePermissionResourceFromGuard(guard).classification).toBe('workspace');
  });

  it.runIf(process.platform === 'win32')(
    'keeps the home-directory permission gate across drive-letter casing',
    async () => {
      const home = homedir();
      const first = home[0]!;
      const variant = `${first === first.toLowerCase() ? first.toUpperCase() : first.toLowerCase()}${home.slice(1)}`;
      const guard = await createPathGuard({
        workspacePath: variant,
        targetPath: '.',
        operation: 'read',
      });
      expect(workspacePermissionResourceFromGuard(guard).classification).toBe('unclassified');
    },
  );

  it('does not treat an OS root selected as a Workspace as ordinary Workspace content', async () => {
    const windowsDirectory = process.env['WINDIR'];
    const workspacePath =
      process.platform === 'win32'
        ? parse(windowsDirectory ?? process.cwd()).root
        : parse(process.cwd()).root;
    const targetPath =
      process.platform === 'win32'
        ? join(windowsDirectory ?? workspacePath, 'System32', 'drivers', 'etc', 'hosts')
        : '/etc/hosts';
    const guard = await createPathGuard({
      workspacePath,
      targetPath,
      operation: 'read',
    });
    expect(workspacePermissionResourceFromGuard(guard).classification).toBe('os-protected');
  });

  it('classifies platform system roots as protected when selected through a broad Workspace', async () => {
    if (process.platform === 'win32') {
      const windowsRoot = process.env['WINDIR'];
      if (windowsRoot === undefined) return;
      const guard = await createPathGuard({
        workspacePath: windowsRoot,
        targetPath: join(windowsRoot, 'System32'),
        operation: 'read',
      });
      expect(workspacePermissionResourceFromGuard(guard).classification).toBe('os-protected');
      return;
    }
    const guard = await createPathGuard({
      workspacePath: '/',
      targetPath: '/dev/null',
      operation: 'read',
    });
    expect(workspacePermissionResourceFromGuard(guard).classification).toBe('os-protected');
  });

  it.skipIf(process.platform === 'win32')(
    'rejects directories and contained file symlinks at the regular-file handle boundary',
    async () => {
      const { workspace } = await fixture();
      const directoryGuard = await createPathGuard({
        workspacePath: workspace,
        targetPath: 'src',
        operation: 'read',
      });
      await symlink('safe.txt', join(workspace, 'src', 'inside-link'));
      const symlinkGuard = await createPathGuard({
        workspacePath: workspace,
        targetPath: 'src/inside-link',
        operation: 'read',
      });

      await expect(openGuardedExistingFile(directoryGuard, 'read')).rejects.toMatchObject({
        code: 'SPECIAL_FILE',
      } satisfies Partial<PathGuardError>);
      await expect(openGuardedExistingFile(symlinkGuard, 'read')).rejects.toMatchObject({
        code: 'SPECIAL_FILE',
      } satisfies Partial<PathGuardError>);
    },
  );

  it('binds canonical workspace aliases to one root identity and mutation scope', async () => {
    const { root, workspace } = await fixture();
    const alias = `${workspace}-alias`;
    await symlink(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir');

    const direct = await workspaceMutationBinding(workspace);
    const throughAlias = await workspaceMutationBinding(alias);
    if (process.platform === 'win32') {
      const first = workspace[0]!;
      const caseVariant = `${first === first.toLowerCase() ? first.toUpperCase() : first.toLowerCase()}${workspace.slice(1)}`;
      expect(await workspaceMutationBinding(caseVariant)).toEqual(direct);
    }
    await writeFile(join(workspace, 'new-file.txt'), 'changes directory metadata');
    const afterContentChange = await workspaceMutationBinding(workspace);
    const renamed = join(root, 'renamed-workspace');
    await rename(workspace, renamed);
    const afterRename = await workspaceMutationBinding(renamed);

    expect(throughAlias).toEqual(direct);
    expect(afterContentChange.workspaceKey).toBe(direct.workspaceKey);
    expect(afterRename.workspaceKey).toBe(direct.workspaceKey);
    expect(afterRename.rootIdentityDigest).toBe(direct.rootIdentityDigest);
    expect(direct.workspaceKey).toMatch(/^[a-f0-9]{64}$/);
    expect(direct.rootIdentityDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects a different directory inode recreated at an approved root path', async () => {
    const { workspace } = await fixture();
    const binding = await workspaceMutationBinding(workspace);
    await rename(workspace, `${workspace}-original`);
    await mkdir(join(workspace, 'src'), { recursive: true });
    await writeFile(join(workspace, 'src', 'safe.txt'), 'replacement');

    await expect(
      createPathGuard({
        rootId: 'root-a',
        workspacePath: workspace,
        expectedRootIdentityDigest: binding.rootIdentityDigest,
        targetPath: 'src/safe.txt',
        operation: 'read',
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_CHANGED' });
  });

  // Adversarial fixtures (Phase 7 hardening, IMPLEMENTATION_PLAN §10.4): percent-encoded
  // traversal, backslash traversal, NUL bytes, overlong paths, and exact workspace-root
  // boundary cases that a naive prefix check (rather than node:path `relative()`) would get
  // wrong.
  describe('adversarial path fixtures', () => {
    it('treats a percent-encoded ".." as a literal, non-existent filename rather than decoding it', async () => {
      const { workspace } = await fixture();

      // canonicalizeResourcePath never URL-decodes a path; "%2e%2e%2f" is just a filename that
      // does not exist, not a traversal. It must fail as PATH_NOT_FOUND, never resolve outside
      // the Workspace.
      await expect(
        canonicalizeResourcePath({
          workspacePath: workspace,
          targetPath: '%2e%2e%2fsrc%2fsafe.txt',
          operation: 'read',
        }),
      ).rejects.toMatchObject({ code: 'PATH_NOT_FOUND' } satisfies Partial<PathGuardError>);
    });

    it('rejects a decoded-looking ".." segment placed literally after percent-encoding is stripped upstream', async () => {
      const { workspace } = await fixture();

      // Defense in depth: even if some upstream layer were to decode "%2e%2e" into "..", the
      // resulting relative traversal is still caught by the ordinary traversal check.
      await expect(
        canonicalizeResourcePath({
          workspacePath: workspace,
          targetPath: '../outside/secret.txt',
          operation: 'read',
        }),
      ).rejects.toMatchObject({ code: 'RELATIVE_TRAVERSAL' } satisfies Partial<PathGuardError>);
    });

    it('rejects backslash-delimited traversal even on a platform where backslash is not a separator', async () => {
      const { workspace } = await fixture();

      await expect(
        canonicalizeResourcePath({
          workspacePath: workspace,
          targetPath: 'src\\..\\..\\outside\\secret.txt',
          operation: 'read',
        }),
      ).rejects.toMatchObject({ code: 'RELATIVE_TRAVERSAL' } satisfies Partial<PathGuardError>);
    });

    it('rejects a mixed slash/backslash traversal segment', async () => {
      const { workspace } = await fixture();

      await expect(
        canonicalizeResourcePath({
          workspacePath: workspace,
          targetPath: 'src/..\\../outside/secret.txt',
          operation: 'read',
        }),
      ).rejects.toMatchObject({ code: 'RELATIVE_TRAVERSAL' } satisfies Partial<PathGuardError>);
    });

    it('rejects a NUL byte embedded in the target path', async () => {
      const { workspace } = await fixture();

      await expect(
        canonicalizeResourcePath({
          workspacePath: workspace,
          targetPath: 'src/safe.txt\0.png',
          operation: 'read',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' } satisfies Partial<PathGuardError>);
    });

    it('rejects an empty target path', async () => {
      const { workspace } = await fixture();

      await expect(
        canonicalizeResourcePath({ workspacePath: workspace, targetPath: '', operation: 'read' }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' } satisfies Partial<PathGuardError>);
    });

    it('rejects a path with a single segment far longer than any real filesystem allows, as a typed error rather than an uncaught ENAMETOOLONG', async () => {
      const { workspace } = await fixture();
      const overlongSegment = 'a'.repeat(300);

      await expect(
        canonicalizeResourcePath({
          workspacePath: workspace,
          targetPath: `src/${overlongSegment}`,
          operation: 'read',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' } satisfies Partial<PathGuardError>);
    });

    it('rejects a total path far longer than any real filesystem PATH_MAX', async () => {
      const { workspace } = await fixture();
      const manySegments = Array.from({ length: 2_000 }, () => 'seg').join('/');

      await expect(
        canonicalizeResourcePath({
          workspacePath: workspace,
          targetPath: manySegments,
          operation: 'read',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_PATH' } satisfies Partial<PathGuardError>);
    });

    it('rejects an absolute sibling directory that merely shares the Workspace path as a text prefix', async () => {
      const { root, workspace } = await fixture();
      // A naive `candidate.startsWith(workspacePath)` check would be fooled by this: the
      // sibling directory's absolute path literally starts with the workspace's own path
      // string, but it is not the same directory and must not be treated as contained.
      const siblingWithSharedPrefix = `${workspace}-sibling`;
      await mkdir(siblingWithSharedPrefix);
      await writeFile(join(siblingWithSharedPrefix, 'secret.txt'), 'secret');

      await expect(
        canonicalizeResourcePath({
          workspacePath: workspace,
          targetPath: join(siblingWithSharedPrefix, 'secret.txt'),
          operation: 'read',
        }),
      ).rejects.toMatchObject({ code: 'PATH_ESCAPE' } satisfies Partial<PathGuardError>);
      await rm(siblingWithSharedPrefix, { recursive: true, force: true });
      void root;
    });

    it('allows the exact Workspace root itself as a target (the zero-length relative boundary)', async () => {
      const { workspace } = await fixture();

      const identity = await canonicalizeResourcePath({
        workspacePath: workspace,
        targetPath: workspace,
        operation: 'read',
      });

      expect(identity.resolvedPath).toBe(await realpath(workspace));
      expect(identity.targetIdentity).toMatchObject({ kind: 'directory' });
    });

    it('rejects the Workspace parent directory itself, exactly at the boundary', async () => {
      const { root, workspace } = await fixture();

      await expect(
        canonicalizeResourcePath({ workspacePath: workspace, targetPath: root, operation: 'read' }),
      ).rejects.toMatchObject({ code: 'PATH_ESCAPE' } satisfies Partial<PathGuardError>);
    });
  });
});
