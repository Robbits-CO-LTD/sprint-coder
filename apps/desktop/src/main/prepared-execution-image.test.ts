import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type * as nodeModule from 'node:module';
import type * as imageModule from './prepared-execution-image';
import { existsSync, linkSync, readFileSync } from 'node:fs';
import {
  appendFile,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  containsUnsafeElfLoaderPath,
  containsRelativeMachOLoaderPath,
  hasUnsafeWindowsDllImport,
  hasWindowsApiSetContract,
  prepareExecutionImage,
  linuxSandboxExecutionImage,
  sealExecutablePath,
  sealedExecutableIdentityDigest,
  windowsPythonVenvConfig,
} from './prepared-execution-image';
import * as desktopControlModule from './desktop-control';

const installation = vi.hoisted(() => ({
  protected: vi.fn((_path: string) => true),
  read: vi.fn((path: string, _allow: boolean) => readFileSync(path)),
  hold: vi.fn((path: string, _allow: boolean) => ({ id: path, bytes: readFileSync(path) })),
  close: vi.fn((_id: string) => undefined),
}));

describe.runIf(process.platform === 'win32')('protected Windows Git images', () => {
  let images: typeof imageModule;
  beforeAll(async () => {
    vi.resetModules();
    vi.doMock('node:module', async (importOriginal) => {
      const original = await importOriginal<typeof nodeModule>();
      return {
        ...original,
        createRequire: (file: string | URL) =>
          String(file).endsWith('prepared-execution-image-loader.cjs')
            ? () => ({
                getTrustedSystemDirectory: () => join(process.env['SystemRoot']!, 'System32'),
                isProtectedInstallationImage: installation.protected,
                readNoReparseImageFile: installation.read,
                holdPreparedExecutionImage: installation.hold,
                closePreparedExecutionImage: installation.close,
              })
            : original.createRequire(file),
      };
    });
    images = await import('./prepared-execution-image');
    return () => {
      vi.doUnmock('node:module');
      vi.resetModules();
    };
  });
  async function fixture() {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sc-protected-')));
    onTestFinished(async () => {
      await rm(root, { recursive: true, force: true });
    });
    const workspace = join(root, 'workspace');
    const main = join(root, 'cmd', 'git.exe');
    const dll = join(root, 'cmd', 'local.dll');
    const auxiliary = join(root, 'mingw64', 'bin', 'git.exe');
    const nested = join(dirname(auxiliary), 'nested.dll');
    const other = join(root, 'mingw32', 'bin', 'git.exe');
    for (const dir of [workspace, dirname(main), dirname(auxiliary), dirname(other)])
      await mkdir(dir, { recursive: true });
    await writeFile(main, peWithImport('local.dll'));
    await writeFile(dll, peWithImport('kernel32.dll'));
    await writeFile(auxiliary, peWithImport('local.dll'));
    await writeFile(join(dirname(auxiliary), 'local.dll'), peWithImport('nested.dll'));
    await writeFile(nested, peWithImport('kernel32.dll'));
    for (const spy of Object.values(installation)) spy.mockReset();
    const seal = () =>
      images.sealProtectedWindowsInstallationImage(main, [workspace], {
        allowMainHardlinks: false,
        includeGitAuxiliaries: true,
      });
    const sealed = (await seal())!;
    expect(sealed.allowSourceHardlinks).toBe(false);
    expect(sealed.auxiliaryExecutables?.map((image) => image.canonicalPath)).toEqual([auxiliary]);
    const prepare = () =>
      images.prepareExecutionImage(sealed, true, {
        windowsInstallationWorkspaceRoots: [workspace],
      });
    return { main, dll, auxiliary, nested, other, workspace, seal, prepare, images };
  }

  it.each([
    'new link',
    'same bytes',
    'parent reparse',
    'protection lost',
    'new DLL',
    'replaced DLL',
    'helper',
    'nested DLL',
    'added helper',
    'missing helper',
    'helper protection',
    'DLL protection',
  ] as const)('rejects a change after approval: %s', async (change) => {
    const { main, dll, auxiliary, nested, other, prepare } = await fixture();
    switch (change) {
      case 'new link':
        await link(main, main + '.link');
        break;
      case 'same bytes':
        await rename(main, main + '.old');
        await copyFile(main + '.old', main);
        break;
      case 'parent reparse': {
        const parent = dirname(main);
        await rename(parent, parent + '.old');
        await symlink(parent + '.old', parent, 'junction');
        break;
      }
      case 'protection lost':
        installation.protected.mockReturnValue(false);
        break;
      case 'new DLL':
        await writeFile(join(dirname(main), 'kernel32.dll'), peWithImport('user32.dll'));
        break;
      case 'replaced DLL':
        await writeFile(dll, peWithImport('user32.dll'));
        break;
      case 'helper':
        await writeFile(auxiliary, peWithImport('user32.dll'));
        break;
      case 'nested DLL':
        await writeFile(nested, peWithImport('user32.dll'));
        break;
      case 'added helper':
        await writeFile(other, peWithImport('user32.dll'));
        break;
      case 'missing helper':
        await rm(auxiliary);
        break;
      case 'helper protection':
        installation.protected.mockImplementation((path) => path !== auxiliary);
        break;
      case 'DLL protection':
        installation.protected.mockImplementation((path) => path !== nested);
        break;
    }
    await expect(prepare()).rejects.toThrow(
      /protection or identity changed|permitted regular file/u,
    );
    expect(installation.hold).not.toHaveBeenCalled();
  });

  it('holds both helper trees separately and releases each handle once', async () => {
    const { main, dll, auxiliary, nested, other, seal, workspace, images } = await fixture();
    await writeFile(other, peWithImport('kernel32.dll'));
    const prepared = await images.prepareExecutionImage((await seal())!, true, {
      windowsInstallationWorkspaceRoots: [workspace],
    });
    await prepared.close();
    await prepared.close();
    expect(installation.hold.mock.calls).toEqual([
      [main, false],
      [dll, true],
      [auxiliary, true],
      [join(dirname(auxiliary), 'local.dll'), true],
      [nested, true],
      [other, true],
    ]);
    expect(installation.read.mock.calls.filter(([path]) => path === main)).toEqual(
      Array(4).fill([main, false]),
    );
    expect(installation.close.mock.calls).toEqual(installation.hold.mock.calls.map(([id]) => [id]));
  });

  it('rechecks the link count after holding the wrapper and releases it on failure', async () => {
    const { main, prepare } = await fixture();
    installation.hold.mockImplementationOnce((path) => {
      linkSync(path, path + '.link');
      return { id: path, bytes: readFileSync(path) };
    });
    await expect(prepare()).rejects.toThrow('Executable identity changed');
    expect(installation.close).toHaveBeenCalledExactlyOnceWith(main);
  });

  it('releases partial holds when a nested helper dependency fails', async () => {
    const { nested, prepare } = await fixture();
    installation.hold.mockImplementation((path) => {
      if (path === nested) throw new Error('hold failed');
      return { id: path, bytes: readFileSync(path) };
    });
    await expect(prepare()).rejects.toThrow('hold failed');
    expect(installation.close.mock.calls.map(([id]) => id).sort()).toEqual(
      installation.hold.mock.calls
        .slice(0, -1)
        .map(([id]) => id)
        .sort(),
    );
  });

  it('requires a valid helper and propagates validation errors', async () => {
    const { auxiliary, seal } = await fixture();
    await rm(auxiliary);
    await expect(seal()).resolves.toBeUndefined();
    await writeFile(auxiliary, 'invalid');
    await expect(seal()).rejects.toThrow('invalid PE');
    installation.protected.mockImplementation(() => {
      throw new Error('inspection failed');
    });
    await expect(seal()).rejects.toThrow('inspection failed');
  });

  it('preserves the default multi-link identity and v1 digest without helpers', async () => {
    const { main, workspace, images } = await fixture();
    await link(main, main + '.link');
    await expect(
      images.sealProtectedWindowsInstallationImage(main, [workspace], {
        allowMainHardlinks: false,
      }),
    ).rejects.toThrow('permitted regular file');
    const legacy = (await images.sealProtectedWindowsInstallationImage(main, [workspace]))!;
    expect(legacy.allowSourceHardlinks).toBe(true);
    expect(legacy.auxiliaryExecutables).toBeUndefined();
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          'sealed-executable-identity-v1',
          main,
          legacy.dev,
          legacy.ino,
          legacy.size,
          legacy.mtimeNs,
          legacy.ctimeNs,
          legacy.mode,
          legacy.digest,
          null,
          null,
          legacy.dependencies!.map(sealedExecutableIdentityDigest),
          'protected-windows-installation',
        ]),
      )
      .digest('hex');
    expect(sealedExecutableIdentityDigest(legacy)).toBe(digest);
    const prepared = await images.prepareExecutionImage(legacy, true, {
      windowsInstallationWorkspaceRoots: [workspace],
    });
    await prepared.close();
    expect(installation.hold).toHaveBeenCalledWith(main, true);
  });
});

const identity = (digest: string) => ({
  canonicalPath: '/approved/image',
  dev: '1',
  ino: '2',
  size: 1,
  mtimeMs: 1,
  ctimeMs: 1,
  mtimeNs: '1000000',
  ctimeNs: '1000000',
  mode: 0o755,
  digest,
});

describe('Linux sandbox image mapping', () => {
  it('maps generated image paths and the Node pin without rewriting shebang options or caller arguments', () => {
    const node = '/proc/123/fd/7';
    const script = '/proc/123/fd/8';
    const callerArguments = [node, script, '--sealed-images', '--'];
    const image = linuxSandboxExecutionImage({
      launchPath: node,
      argvPrefix: [script, script],
      linuxSealedSources: [node, script],
      environment: { NODE_OPTIONS: 'constant-preload', SPRINT_CODER_PINNED_EXECUTABLE: node },
    });
    expect(image.launchPath).toBe('/dev/sprint-coder-execution/image-0');
    expect(image.argvPrefix).toEqual([script, '/dev/sprint-coder-execution/image-1']);
    expect([...image.argvPrefix, ...callerArguments].slice(2)).toEqual(callerArguments);
    expect(image.environment).toEqual({
      NODE_OPTIONS: 'constant-preload',
      SPRINT_CODER_PINNED_EXECUTABLE: image.launchPath,
    });
    expect(image.sandboxArguments).toEqual(['--sealed-images', JSON.stringify([node, script])]);
  });

  it('keeps the old invocation for trusted system images', () => {
    expect(linuxSandboxExecutionImage({ launchPath: '/bin/sh', argvPrefix: [] })).toEqual({
      launchPath: '/bin/sh',
      argvPrefix: [],
      environment: undefined,
      sandboxArguments: [],
    });
  });

  it('rejects more than an executable and its single interpreter or duplicate sources', () => {
    for (const sources of [
      ['a', 'b', 'c'],
      ['a', 'a'],
    ])
      expect(() =>
        linuxSandboxExecutionImage({
          launchPath: 'a',
          argvPrefix: [],
          linuxSealedSources: sources,
        }),
      ).toThrow('Invalid Linux sealed execution sources');
  });
});

describe('sealedExecutableIdentityDigest', () => {
  it('binds side-by-side dependency digests into the approved execution identity', () => {
    const base = identity('a'.repeat(64));
    expect(sealedExecutableIdentityDigest(base)).not.toBe(
      sealedExecutableIdentityDigest({
        ...base,
        dependencies: [{ ...identity('b'.repeat(64)), canonicalPath: '/approved/helper.dll' }],
      }),
    );
  });

  it('binds the PE import name separately from the dependency canonical basename', () => {
    const base = identity('a'.repeat(64));
    const dependency = { ...identity('b'.repeat(64)), canonicalPath: '/approved/bar.dll' };
    expect(
      sealedExecutableIdentityDigest({
        ...base,
        dependencies: [{ ...dependency, importName: 'foo.dll' }],
      }),
    ).not.toBe(
      sealedExecutableIdentityDigest({
        ...base,
        dependencies: [{ ...dependency, importName: 'bar.dll' }],
      }),
    );
  });
});

describe('containsRelativeMachOLoaderPath', () => {
  it.each(['@loader_path/libX.dylib', '@executable_path/../lib/libX.dylib', '@rpath/libX.dylib'])(
    'rejects Mach-O dependency token %s',
    (token) => {
      expect(containsRelativeMachOLoaderPath(Buffer.from(`Mach-O\0${token}\0`))).toBe(true);
    },
  );

  it('does not reject an absolute dependency path', () => {
    expect(containsRelativeMachOLoaderPath(Buffer.from('/usr/lib/libSystem.B.dylib'))).toBe(false);
  });
});

describe('hasUnsafeWindowsDllImport', () => {
  it('allows system DLL imports and rejects side-by-side DLL imports', () => {
    expect(hasUnsafeWindowsDllImport(peWithImport('KERNEL32.dll'))).toBe(false);
    expect(
      hasUnsafeWindowsDllImport(
        peWithImport('ext-ms-onecore-appmodel-staterepository-cache-l1-1-0.dll'),
      ),
    ).toBe(false);
    expect(hasUnsafeWindowsDllImport(peWithImport('wpaxholder.dll'))).toBe(false);
    expect(hasUnsafeWindowsDllImport(peWithImport('hvsifiletrust.dll'))).toBe(false);
    expect(hasUnsafeWindowsDllImport(peWithImport('winspool.drv'))).toBe(false);
    expect(hasUnsafeWindowsDllImport(peWithImport('python311.dll'))).toBe(true);
  });

  it('inspects delay-load imports instead of leaving them outside the pinned dependency set', () => {
    expect(hasUnsafeWindowsDllImport(peWithImport('KERNEL32.dll', true))).toBe(false);
    expect(hasUnsafeWindowsDllImport(peWithImport('payload.dll', true))).toBe(true);
  });

  it('fails closed for malformed images', () => {
    expect(hasUnsafeWindowsDllImport(Buffer.from('not a PE'))).toBe(true);
  });

  const windowsIt = process.platform === 'win32' ? it : it.skip;
  windowsIt('does not recurse through allowlisted imports of a System32 executable', async () => {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    expect(systemRoot).toBeDefined();

    const sealed = await sealExecutablePath(join(systemRoot!, 'System32', 'where.exe'), true);

    expect(sealed.dependencies).toEqual([]);
  });

  windowsIt('launches a System32 image from its protected original directory', async () => {
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    expect(systemRoot).toBeDefined();
    const sealed = await sealExecutablePath(join(systemRoot!, 'System32', 'where.exe'), true);
    const prepared = await prepareExecutionImage(sealed);
    try {
      expect(prepared.launchPath).toBe(await realpath(join(systemRoot!, 'System32', 'where.exe')));
      expect(dirname(prepared.launchPath).toLocaleLowerCase()).toBe(
        (await realpath(join(systemRoot!, 'System32'))).toLocaleLowerCase(),
      );
    } finally {
      await prepared.close();
    }
  });

  windowsIt(
    'still seals an allowlisted DLL deployed beside an application executable',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'sprint-coder-system-dll-'));
      try {
        const executable = join(directory, 'command.exe');
        const dependency = join(directory, 'vcruntime140.dll');
        await writeFile(executable, peWithImport('VCRUNTIME140.dll'));
        await writeFile(dependency, peWithImport('KERNEL32.dll'));

        const sealed = await sealExecutablePath(executable);

        expect(sealed.dependencies).toEqual([
          expect.objectContaining({
            canonicalPath: await realpath(dependency),
            importName: 'vcruntime140.dll',
          }),
        ]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  windowsIt('accepts only API-set contracts provided by the trusted OS schema', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sprint-coder-api-set-'));
    try {
      const executable = join(directory, 'command.exe');
      await writeFile(executable, peWithImport('API-MS-WIN-CORE-FILE-L1-1-0.DLL'));
      await expect(sealExecutablePath(executable)).resolves.toMatchObject({ dependencies: [] });

      await writeFile(executable, peWithImport('api-ms-evil-l1-1-0.dll'));
      await writeFile(join(directory, 'api-ms-evil-l1-1-0.dll'), peWithImport('KERNEL32.dll'));
      await expect(sealExecutablePath(executable)).rejects.toThrow(
        'Windows execution image dependency is unavailable',
      );

      await writeFile(executable, peWithImport('payload.dll'));
      await rm(join(directory, 'api-ms-evil-l1-1-0.dll'));
      await expect(sealExecutablePath(executable)).rejects.toThrow(
        'Windows execution image dependency is unavailable',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  windowsIt(
    'points a sealed CPython copy back at its installation and names only the library folders',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'sprint-coder-python-runtime-'));
      try {
        const home = join(directory, 'Python313');
        await mkdir(join(home, 'Lib'), { recursive: true });
        await mkdir(join(home, 'DLLs'));
        await writeFile(join(home, 'Lib', 'os.py'), '# landmark\n');
        await writeFile(join(home, 'python.exe'), peWithImport('python313.dll'));
        await writeFile(join(home, 'python313.dll'), peWithImport('KERNEL32.dll'));
        const canonicalHome = await realpath(home);

        const prepared = await prepareExecutionImage(
          await sealExecutablePath(join(home, 'python.exe')),
        );
        try {
          const imageDirectory = dirname(prepared.launchPath);
          expect(imageDirectory.toLowerCase()).not.toBe(canonicalHome.toLowerCase());
          expect(await readFile(join(imageDirectory, 'pyvenv.cfg'), 'utf8')).toBe(
            windowsPythonVenvConfig(canonicalHome),
          );
          // Never the installation folder itself: a grant there rewrites python.exe's ctime.
          expect(prepared.windowsRuntimeReadRoots).toEqual([
            join(canonicalHome, 'Lib'),
            join(canonicalHome, 'DLLs'),
          ]);
        } finally {
          await prepared.close();
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  windowsIt('leaves other executables and non-standard Python layouts unchanged', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sprint-coder-python-runtime-'));
    try {
      const python = join(directory, 'embedded');
      const tool = join(directory, 'tool');
      await mkdir(python);
      await mkdir(join(tool, 'Lib'), { recursive: true });
      // An embeddable layout has no Lib\os.py beside the executable.
      await writeFile(join(python, 'python.exe'), peWithImport('python313.dll'));
      await writeFile(join(python, 'python313.dll'), peWithImport('KERNEL32.dll'));
      await writeFile(join(tool, 'Lib', 'os.py'), '');
      await writeFile(join(tool, 'tool.exe'), peWithImport('vcruntime140.dll'));
      await writeFile(join(tool, 'vcruntime140.dll'), peWithImport('KERNEL32.dll'));

      for (const executable of [join(python, 'python.exe'), join(tool, 'tool.exe')]) {
        const prepared = await prepareExecutionImage(await sealExecutablePath(executable));
        try {
          expect(prepared.windowsRuntimeReadRoots).toBeUndefined();
          expect(existsSync(join(dirname(prepared.launchPath), 'pyvenv.cfg'))).toBe(false);
        } finally {
          await prepared.close();
        }
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  windowsIt('does not trust a System32 directory supplied through the environment', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sprint-coder-fake-system-root-'));
    const originalSystemRoot = process.env.SystemRoot;
    const originalWindir = process.env.WINDIR;
    try {
      const fakeSystem32 = join(directory, 'System32');
      await mkdir(fakeSystem32);
      const executable = join(fakeSystem32, 'command.exe');
      const dependency = join(fakeSystem32, 'vcruntime140.dll');
      await writeFile(executable, peWithImport('VCRUNTIME140.dll'));
      await writeFile(dependency, peWithImport('KERNEL32.dll'));
      process.env.SystemRoot = directory;
      process.env.WINDIR = directory;

      const sealed = await sealExecutablePath(executable);

      expect(sealed.dependencies).toEqual([
        expect.objectContaining({
          canonicalPath: await realpath(dependency),
          importName: 'vcruntime140.dll',
        }),
      ]);
    } finally {
      if (originalSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = originalSystemRoot;
      if (originalWindir === undefined) delete process.env.WINDIR;
      else process.env.WINDIR = originalWindir;
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('hasWindowsApiSetContract', () => {
  it('requires a matching OS schema contract at an equal or newer revision', () => {
    const schema = Buffer.from(
      'API-MS-WIN-CORE-FILE-L1-1-1\0ext-ms-onecore-cache-l1-2-3\0',
      'utf16le',
    );
    expect(hasWindowsApiSetContract(schema, 'api-ms-win-core-file-l1-1-0.dll')).toBe(true);
    expect(hasWindowsApiSetContract(schema, 'API-MS-WIN-CORE-FILE-L1-1-1.DLL')).toBe(true);
    expect(hasWindowsApiSetContract(schema, 'api-ms-win-core-file-l1-1-2.dll')).toBe(false);
    expect(hasWindowsApiSetContract(schema, 'api-ms-evil-l1-1-0.dll')).toBe(false);
    expect(hasWindowsApiSetContract(schema, 'api-ms-win-core.dll')).toBe(false);
    expect(hasWindowsApiSetContract(schema, 'api-ms-win-core-file-l1-1.dll')).toBe(false);
    expect(hasWindowsApiSetContract(schema, 'kernel32.dll')).toBe(false);
  });
});

function peWithImport(name: string, delay = false): Buffer {
  const bytes = Buffer.alloc(0x400);
  bytes.write('MZ');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.writeUInt32LE(0x0000_4550, 0x80);
  bytes.writeUInt16LE(1, 0x86);
  bytes.writeUInt16LE(0xf0, 0x94);
  const optional = 0x98;
  bytes.writeUInt16LE(0x20b, optional);
  if (delay) {
    bytes.writeUInt32LE(0x1080, optional + 112 + 13 * 8);
    bytes.writeUInt32LE(64, optional + 112 + 13 * 8 + 4);
  } else {
    bytes.writeUInt32LE(0x1000, optional + 120);
    bytes.writeUInt32LE(40, optional + 124);
  }
  const section = optional + 0xf0;
  bytes.writeUInt32LE(0x200, section + 8);
  bytes.writeUInt32LE(0x1000, section + 12);
  bytes.writeUInt32LE(0x200, section + 16);
  bytes.writeUInt32LE(0x200, section + 20);
  if (delay) {
    bytes.writeUInt32LE(1, 0x280);
    bytes.writeUInt32LE(0x10c0, 0x284);
    bytes.write(`${name}\0`, 0x2c0, 'ascii');
  } else {
    bytes.writeUInt32LE(0x1050, 0x20c);
    bytes.write(`${name}\0`, 0x250, 'ascii');
  }
  return bytes;
}

describe('containsUnsafeElfLoaderPath', () => {
  it.each(['$ORIGIN/lib', '${ORIGIN}/../lib', '/workspace/lib'])(
    'rejects ELF DT_RUNPATH %s',
    (path) => {
      expect(containsUnsafeElfLoaderPath(elfWithRunpath(path))).toBe(true);
    },
  );

  it('fails closed for malformed ELF data', () => {
    expect(containsUnsafeElfLoaderPath(Buffer.from('not an ELF'))).toBe(true);
  });

  it('allows an ELF image without RPATH or RUNPATH', () => {
    expect(containsUnsafeElfLoaderPath(elfWithRunpath())).toBe(false);
  });

  it('rejects PT_INTERP and DT_NEEDED even without a search path', () => {
    expect(containsUnsafeElfLoaderPath(elfWithRunpath(undefined, 'interpreter'))).toBe(true);
    expect(containsUnsafeElfLoaderPath(elfWithRunpath(undefined, 'needed'))).toBe(true);
  });
});

function elfWithRunpath(runpath?: string, dynamicInput?: 'interpreter' | 'needed'): Buffer {
  const bytes = Buffer.alloc(0x400);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(dynamicInput === 'interpreter' ? 3 : 2, 56);
  // PT_LOAD maps the complete file at virtual address 0x400000.
  bytes.writeUInt32LE(1, 64);
  bytes.writeBigUInt64LE(0n, 72);
  bytes.writeBigUInt64LE(0x40_0000n, 80);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 96);
  // PT_DYNAMIC lives at file offset 0x200.
  bytes.writeUInt32LE(2, 120);
  bytes.writeBigUInt64LE(0x200n, 128);
  bytes.writeBigUInt64LE(0x40_0200n, 136);
  bytes.writeBigUInt64LE(BigInt(runpath === undefined && dynamicInput !== 'needed' ? 48 : 64), 152);
  if (dynamicInput === 'interpreter') {
    bytes.writeUInt32LE(3, 176);
    bytes.writeBigUInt64LE(0x340n, 184);
    bytes.writeBigUInt64LE(0x40_0340n, 192);
    bytes.writeBigUInt64LE(16n, 208);
  }
  writeElfDynamic(bytes, 0x200, 5, 0x40_0300); // DT_STRTAB
  writeElfDynamic(bytes, 0x210, 10, 128); // DT_STRSZ
  let terminator = 0x220;
  if (dynamicInput === 'needed') {
    writeElfDynamic(bytes, 0x220, 1, 1); // DT_NEEDED
    bytes.write('\0libpayload.so\0', 0x300, 'utf8');
    terminator = 0x230;
  }
  if (runpath !== undefined) {
    writeElfDynamic(bytes, 0x220, 29, 1); // DT_RUNPATH
    bytes.write(`\0${runpath}\0`, 0x300, 'utf8');
    terminator = 0x230;
  }
  writeElfDynamic(bytes, terminator, 0, 0);
  return bytes;
}

function writeElfDynamic(bytes: Buffer, offset: number, tag: number, value: number): void {
  bytes.writeBigUInt64LE(BigInt(tag), offset);
  bytes.writeBigUInt64LE(BigInt(value), offset + 8);
}

describe('the shipped desktop-control executable on macOS', () => {
  // A native image outside any root-owned system folder, as the development build is: a copy of a
  // system tool, which has no relative loader path. It is only prepared here, never started.
  const nativeCopy = async (suffix = '') => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'sc-dc-image-')));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const executable = join(folder, 'sprint-coder-desktop-control');
    await copyFile('/bin/echo', executable);
    if (suffix !== '') await appendFile(executable, suffix);
    return { folder, executable, identity: await sealExecutablePath(executable) };
  };
  const roots = ['/Users/me/work'];

  it.runIf(process.platform === 'darwin')(
    'starts from its own path only when Main judges it the shipped, sealed file outside the roots',
    async () => {
      const { executable, identity } = await nativeCopy();
      const judge = vi.spyOn(desktopControlModule, 'runsOutsideCommandSandbox');
      onTestFinished(() => judge.mockRestore());
      judge.mockReturnValue(true);
      const image = await prepareExecutionImage(identity, true, {
        desktopControlWorkspaceRoots: roots,
      });
      try {
        expect(image.launchPath).toBe(executable);
        expect(image.argvPrefix).toEqual([]);
        expect(image.digest).toBe(identity.digest);
      } finally {
        await image.close();
      }
      // Judged on the canonical path, the digest of the bytes held, and the roots given.
      expect(judge).toHaveBeenCalledWith(executable, identity.digest, roots);

      // Not judged the shipped file (another path, other bytes, or inside a root): refused.
      judge.mockReturnValue(false);
      await expect(
        prepareExecutionImage(identity, true, { desktopControlWorkspaceRoots: roots }),
      ).rejects.toThrow('macOS cannot safely launch this mutable native execution image');
      // Without roots it is never asked, and the image is refused as before.
      judge.mockClear();
      judge.mockReturnValue(true);
      await expect(prepareExecutionImage(identity)).rejects.toThrow(
        'macOS cannot safely launch this mutable native execution image',
      );
      expect(judge).not.toHaveBeenCalled();
    },
  );

  it.runIf(process.platform === 'darwin')(
    'never lets an image with a relative loader path out, whatever the judgment',
    async () => {
      const { identity } = await nativeCopy('@rpath/libX.dylib');
      const judge = vi.spyOn(desktopControlModule, 'runsOutsideCommandSandbox');
      onTestFinished(() => judge.mockRestore());
      judge.mockReturnValue(true);
      await expect(
        prepareExecutionImage(identity, true, { desktopControlWorkspaceRoots: roots }),
      ).rejects.toThrow('macOS cannot safely launch this mutable native execution image');
      expect(judge).not.toHaveBeenCalled();
    },
  );

  it.runIf(process.platform === 'darwin')(
    'uses the real judgment: a file that is not the shipped build stays refused',
    async () => {
      const { identity } = await nativeCopy();
      await expect(
        prepareExecutionImage(identity, true, { desktopControlWorkspaceRoots: roots }),
      ).rejects.toThrow('macOS cannot safely launch this mutable native execution image');
    },
  );

  // The real build in this checkout (only read here): the same file Main resolves by default.
  const BUILD_FOLDER = ['apps', 'desktop', 'desktop-control', 'build', 'Release'];
  const REAL_BUILD = join(
    resolve(__dirname, '..', '..', '..', '..'),
    ...BUILD_FOLDER,
    'sprint-coder-desktop-control',
  );
  const realBuilt =
    process.platform === 'darwin' &&
    process.arch === 'arm64' &&
    existsSync(REAL_BUILD) &&
    existsSync(`${REAL_BUILD}.sha256`);

  it.runIf(realBuilt)(
    'starts the real sealed build from its own path when it lies outside the Workspace',
    async () => {
      const canonical = await realpath(REAL_BUILD);
      const identity = await sealExecutablePath(canonical);
      const workspace = await realpath(await mkdtemp(join(tmpdir(), 'sc-dc-workspace-')));
      onTestFinished(() => rm(workspace, { recursive: true, force: true }));
      const image = await prepareExecutionImage(identity, true, {
        desktopControlWorkspaceRoots: [workspace],
      });
      try {
        expect(image.launchPath).toBe(canonical);
        expect(image.argvPrefix).toEqual([]);
        expect(image.digest).toBe(identity.digest);
      } finally {
        await image.close();
      }
      // Inside a root of the Workspace, the same file is refused.
      await expect(
        prepareExecutionImage(identity, true, {
          desktopControlWorkspaceRoots: [dirname(canonical)],
        }),
      ).rejects.toThrow('macOS cannot safely launch this mutable native execution image');
    },
  );

  it.runIf(realBuilt)('refuses a copy of the real build at any other path', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'sc-dc-image-')));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const copy = join(folder, 'sprint-coder-desktop-control');
    await copyFile(REAL_BUILD, copy);
    await copyFile(`${REAL_BUILD}.sha256`, `${copy}.sha256`);
    await expect(
      prepareExecutionImage(await sealExecutablePath(copy), true, {
        desktopControlWorkspaceRoots: roots,
      }),
    ).rejects.toThrow('macOS cannot safely launch this mutable native execution image');
  });

  it.runIf(realBuilt)(
    'refuses the real build’s bytes when its seal does not match them',
    async () => {
      // A copy of the build at the place Main resolves under another repository root, judged by
      // the real rule with only that root changed. The build in this checkout is not touched.
      const root = await realpath(await mkdtemp(join(tmpdir(), 'sc-dc-repository-')));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      await mkdir(join(root, ...BUILD_FOLDER), { recursive: true });
      const copy = join(root, ...BUILD_FOLDER, 'sprint-coder-desktop-control');
      await copyFile(REAL_BUILD, copy);
      await copyFile(`${REAL_BUILD}.sha256`, `${copy}.sha256`);
      const real = desktopControlModule.runsOutsideCommandSandbox;
      const judge = vi.spyOn(desktopControlModule, 'runsOutsideCommandSandbox');
      onTestFinished(() => judge.mockRestore());
      judge.mockImplementation((executable, digest, workspaceRoots) =>
        real(executable, digest, workspaceRoots, { repositoryRoot: root }),
      );
      const identity = await sealExecutablePath(copy);
      // With its own seal, the copy there is the shipped file.
      const image = await prepareExecutionImage(identity, true, {
        desktopControlWorkspaceRoots: roots,
      });
      await image.close();
      expect(image.launchPath).toBe(copy);
      // A seal that names other bytes: refused.
      await writeFile(`${copy}.sha256`, `${'0'.repeat(64)}\n`);
      await expect(
        prepareExecutionImage(identity, true, { desktopControlWorkspaceRoots: roots }),
      ).rejects.toThrow('macOS cannot safely launch this mutable native execution image');
      expect(judge).toHaveBeenCalled();
    },
  );

  it.runIf(process.platform !== 'darwin')('is never asked off macOS', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'sc-dc-image-')));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const executable = join(folder, process.platform === 'win32' ? 'tool.exe' : 'tool');
    await copyFile(process.execPath, executable);
    const judge = vi.spyOn(desktopControlModule, 'runsOutsideCommandSandbox');
    onTestFinished(() => judge.mockRestore());
    judge.mockReturnValue(true);
    // Whether this host can prepare the copy at all does not matter: only that nothing asks.
    const image = await sealExecutablePath(executable)
      .then((sealed) =>
        prepareExecutionImage(sealed, true, { desktopControlWorkspaceRoots: roots }),
      )
      .catch(() => null);
    await image?.close();
    expect(judge).not.toHaveBeenCalled();
  });
});
