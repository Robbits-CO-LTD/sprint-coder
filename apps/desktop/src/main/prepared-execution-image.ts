import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, win32 } from 'node:path';
import { runsOutsideCommandSandbox } from './desktop-control';
import { isBundledMacNode } from './macos-bundled-node';
import { nativeSafeFsAddonPath } from './native-safe-fs';

export type SealedExecutableIdentity = Readonly<{
  canonicalPath: string;
  dev: string;
  ino: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  mtimeNs: string;
  ctimeNs: string;
  mode: number;
  digest: string;
  allowSourceHardlinks?: boolean;
  protectedWindowsInstallation?: true;
  auxiliaryExecutables?: readonly SealedExecutableIdentity[];
  importName?: string;
  interpreter?: SealedExecutableIdentity;
  dependencies?: readonly SealedExecutableIdentity[];
}>;

export type PreparedExecutionImage = Readonly<{
  launchPath: string;
  argvPrefix: readonly string[];
  descriptors: readonly number[];
  digest: string;
  identity: string;
  environment?: Readonly<Record<string, string>>;
  linuxSealedSources?: readonly string[];
  /**
   * Windows only: folders of the approved interpreter installation that the sealed copy reads its
   * standard library from. The sandbox may read them for this command only.
   */
  windowsRuntimeReadRoots?: readonly string[];
  close(): Promise<void>;
}>;

export function linuxSandboxExecutionImage(
  image: Pick<
    PreparedExecutionImage,
    'launchPath' | 'argvPrefix' | 'environment' | 'linuxSealedSources'
  >,
) {
  const sources = image.linuxSealedSources ?? [];
  if (sources.length > 2 || new Set(sources).size !== sources.length)
    throw new Error('Invalid Linux sealed execution sources');
  const targets = new Map(
    sources.map((source, index) => [source, `/dev/sprint-coder-execution/image-${index}`]),
  );
  const argvPrefix = [...image.argvPrefix];
  // The final prefix element is the generated script argument. Shebang options and caller argv
  // are not paths owned by this mapper, even if their text happens to equal a sealed source.
  const scriptIndex = argvPrefix.length - 1;
  if (scriptIndex >= 0)
    argvPrefix[scriptIndex] = targets.get(argvPrefix[scriptIndex]!) ?? argvPrefix[scriptIndex]!;
  const pinned = image.environment?.['SPRINT_CODER_PINNED_EXECUTABLE'];
  return {
    launchPath: targets.get(image.launchPath) ?? image.launchPath,
    argvPrefix,
    environment:
      pinned === undefined
        ? image.environment
        : {
            ...image.environment,
            SPRINT_CODER_PINNED_EXECUTABLE: targets.get(pinned) ?? pinned,
          },
    sandboxArguments: sources.length === 0 ? [] : ['--sealed-images', JSON.stringify(sources)],
  };
}

export function sealedExecutableIdentityDigest(identity: SealedExecutableIdentity): string {
  return sha256(
    Buffer.from(
      JSON.stringify([
        'sealed-executable-identity-v1',
        identity.canonicalPath,
        identity.dev,
        identity.ino,
        identity.size,
        identity.mtimeNs,
        identity.ctimeNs,
        identity.mode,
        identity.digest,
        identity.importName ?? null,
        identity.interpreter === undefined
          ? null
          : sealedExecutableIdentityDigest(identity.interpreter),
        (identity.dependencies ?? []).map(sealedExecutableIdentityDigest).sort(),
        ...(identity.protectedWindowsInstallation ? ['protected-windows-installation'] : []),
        ...(identity.auxiliaryExecutables === undefined
          ? []
          : [
              'auxiliary-executables',
              identity.auxiliaryExecutables.map(sealedExecutableIdentityDigest),
            ]),
      ]),
      'utf8',
    ),
  );
}

type WindowsExecutionAddon = Readonly<{
  getTrustedSystemDirectory(): string;
  isProtectedInstallationImage?(path: string): boolean;
  readNoReparseImageFile(path: string, allowHardlinks?: boolean): Buffer;
  holdPreparedExecutionImage(
    path: string,
    allowHardlinks?: boolean,
  ): Readonly<{ id: string; bytes: Buffer }>;
  closePreparedExecutionImage(id: string): void;
}>;
type PosixExecutionAddon = Readonly<{
  prepareSealedExecutionImage(bytes: Buffer, mode: number): Readonly<{ id: string; fd: number }>;
  closeSealedExecutionImage(id: string): void;
}>;

const MAX_EXECUTION_IMAGE_BYTES = 512 * 1024 * 1024;

async function removePreparedExecutionDirectory(directory: string): Promise<void> {
  await rm(directory, {
    recursive: true,
    force: true,
    // Windows can retain an executable image handle briefly after the native holder closes it.
    maxRetries: process.platform === 'win32' ? 5 : 0,
    retryDelay: 50,
  });
}

export type PrepareExecutionImageOptions = Readonly<{
  /**
   * The Turn's Workspace roots, given only for a sandboxed run that may be desktop control. On
   * macOS they let the shipped desktop-control executable start from its own path; see
   * `bundledMacDesktopControl`.
   */
  desktopControlWorkspaceRoots?: readonly string[];
  /** Main's bound Workspace roots for the bundled Node path in ordinary sandboxed commands. */
  sandboxedWorkspaceRoots?: readonly string[];
  windowsInstallationWorkspaceRoots?: readonly string[];
}>;

export async function prepareExecutionImage(
  expected: SealedExecutableIdentity,
  allowScript = true,
  options: PrepareExecutionImageOptions = {},
): Promise<PreparedExecutionImage> {
  const installationRoots = expected.protectedWindowsInstallation
    ? options.windowsInstallationWorkspaceRoots
    : undefined;
  if (expected.protectedWindowsInstallation) {
    // Recheck the import graph so a newly installed local DLL cannot replace a system import.
    const current =
      installationRoots === undefined
        ? undefined
        : await sealProtectedWindowsInstallationImage(expected.canonicalPath, installationRoots, {
            allowMainHardlinks: expected.allowSourceHardlinks === true,
            includeGitAuxiliaries: expected.auxiliaryExecutables !== undefined,
          });
    if (
      current === undefined ||
      current.allowSourceHardlinks !== expected.allowSourceHardlinks ||
      sealedExecutableIdentityDigest(current) !== sealedExecutableIdentityDigest(expected)
    )
      throw new Error('Windows installation image protection or identity changed');
  }
  const trustedWindowsPath =
    process.platform === 'win32' &&
    (installationRoots !== undefined || (await isWindowsSystem32Image(expected.canonicalPath)));
  const directory = await mkdtemp(join(tmpdir(), 'sprint-coder-execution-'));
  await chmod(directory, 0o700);
  const imageDirectory = join(directory, 'bin');
  await mkdir(imageDirectory, { mode: 0o700 });
  const destination = join(
    imageDirectory,
    `image-${randomUUID()}${extname(expected.canonicalPath)}`,
  );
  let held: FileHandle | undefined;
  let windowsId: string | undefined;
  const windowsDependencyIds: string[] = [];
  let sealedId: string | undefined;
  let sealedDescriptor: number | undefined;
  let interpreter: PreparedExecutionImage | undefined;
  try {
    const sourceBytes =
      process.platform === 'win32'
        ? await readExpectedWindowsImage(expected, 'approved executable')
        : await readStablePosixImage(expected);
    assertDigestAndSize(sourceBytes, expected);
    if (!trustedWindowsPath) {
      await writeFile(destination, sourceBytes, { flag: 'wx', mode: expected.mode & 0o777 });
      await chmod(destination, expected.mode & 0o777);
    }
    let heldBytes: Buffer;
    if (process.platform === 'win32') {
      const prepared = windowsAddon().holdPreparedExecutionImage(
        trustedWindowsPath ? expected.canonicalPath : destination,
        trustedWindowsPath && expected.allowSourceHardlinks === true,
      );
      windowsId = prepared.id;
      heldBytes = prepared.bytes;
      if (installationRoots !== undefined)
        assertExpectedStats(await stat(expected.canonicalPath, { bigint: true }), expected);
    } else if (process.platform === 'linux') {
      const sealed = posixAddon().prepareSealedExecutionImage(sourceBytes, expected.mode & 0o777);
      sealedId = sealed.id;
      sealedDescriptor = sealed.fd;
      heldBytes = sourceBytes;
    } else {
      const noFollow = constants.O_NOFOLLOW;
      if (noFollow === undefined) throw new Error('O_NOFOLLOW is unavailable');
      held = await open(destination, constants.O_RDONLY | noFollow);
      const linked = await held.stat({ bigint: true });
      if (!linked.isFile() || linked.nlink !== 1n) throw new Error('Prepared image is not unique');
      const verifier = await open(destination, constants.O_RDONLY | noFollow);
      try {
        // Remove the pathname before the final verification. The interpreter receives only the
        // already-open descriptor, so another same-uid process cannot reopen and mutate it after
        // the approved bytes have been checked.
        await rm(destination);
        const pinnedBefore = await held.stat({ bigint: true });
        const verifiedBefore = await verifier.stat({ bigint: true });
        heldBytes = await verifier.readFile();
        const verifiedAfter = await verifier.stat({ bigint: true });
        if (
          !sameUnlinkedStats(pinnedBefore, verifiedBefore) ||
          !sameUnlinkedStats(verifiedBefore, verifiedAfter)
        )
          throw new Error('Prepared image changed while pinned');
      } finally {
        await verifier.close();
      }
    }
    assertDigestAndSize(heldBytes, expected);
    let windowsRuntimeReadRoots: readonly string[] | undefined;
    if (process.platform === 'win32' && (!trustedWindowsPath || installationRoots !== undefined)) {
      windowsDependencyIds.push(
        ...(await prepareWindowsSideBySideImages(
          installationRoots === undefined ? imageDirectory : dirname(expected.canonicalPath),
          expected.dependencies ?? [],
          installationRoots !== undefined,
        )),
      );
      if (installationRoots !== undefined) {
        for (const auxiliary of expected.auxiliaryExecutables ?? []) {
          const bytes = await readExpectedWindowsImage(auxiliary, 'Git auxiliary executable');
          const prepared = windowsAddon().holdPreparedExecutionImage(
            auxiliary.canonicalPath,
            auxiliary.allowSourceHardlinks === true,
          );
          windowsDependencyIds.push(prepared.id);
          if (!prepared.bytes.equals(bytes))
            throw new Error('Git auxiliary executable changed while pinned');
          assertExpectedStats(await stat(auxiliary.canonicalPath, { bigint: true }), auxiliary);
          windowsDependencyIds.push(
            ...(await prepareWindowsSideBySideImages(
              dirname(auxiliary.canonicalPath),
              auxiliary.dependencies ?? [],
              true,
            )),
          );
        }
      }
    }
    if (process.platform === 'win32' && !trustedWindowsPath)
      windowsRuntimeReadRoots = await prepareWindowsPythonRuntime(imageDirectory, expected);
    const digest = sha256(heldBytes);
    const shebang =
      process.platform === 'win32' || (expected.mode & 0o111) === 0
        ? undefined
        : parseShebang(heldBytes);
    const hasRelativeMachOLoaderPath = containsRelativeMachOLoaderPath(heldBytes);
    const bundledNode =
      process.platform === 'darwin' &&
      process.getuid?.() !== 0 &&
      shebang === undefined &&
      !hasRelativeMachOLoaderPath &&
      options.sandboxedWorkspaceRoots !== undefined &&
      (await isBundledMacNode(expected.canonicalPath, digest, options.sandboxedWorkspaceRoots));
    // The signature is checked by pathname. Recheck the sealed identity after that check,
    // before passing the bundled path to the sandbox runner.
    if (bundledNode) assertDigestAndSize(await readStablePosixImage(expected), expected);
    const trustedMacPath =
      process.platform === 'darwin' &&
      process.getuid?.() !== 0 &&
      (bundledNode ||
        (await isRootOwnedSystemExecutable(expected.canonicalPath)) ||
        (shebang === undefined &&
          !hasRelativeMachOLoaderPath &&
          bundledMacDesktopControl(expected, digest, options.desktopControlWorkspaceRoots)));
    const trustedLinuxPath =
      process.platform === 'linux' &&
      process.getuid?.() !== 0 &&
      (await isRootOwnedNonWritableExecutable(expected.canonicalPath));
    // Linux exposes the sealed memfd through the Main process so descendants that reuse
    // process.execPath still resolve an immutable image. macOS has no equivalent and only permits
    // root-owned system images, the sandboxed bundled Node, the shipped desktop-control executable, or
    // descriptor-fed scripts below.
    const descriptor = process.platform === 'linux' ? undefined : held?.fd;
    const baseLaunchPath = trustedWindowsPath
      ? expected.canonicalPath
      : process.platform === 'linux'
        ? trustedLinuxPath
          ? expected.canonicalPath
          : `/proc/${process.pid}/fd/${sealedDescriptor}`
        : trustedMacPath
          ? expected.canonicalPath
          : destination;
    const baseDescriptors = descriptor === undefined ? [] : [descriptor];
    const hasRelativeElfLoaderPath = containsUnsafeElfLoaderPath(heldBytes);
    const trustedElfRuntime =
      process.platform !== 'linux' || trustedLinuxPath
        ? true
        : await hasTrustedSystemElfRuntime(heldBytes);
    if (
      process.platform === 'darwin' &&
      shebang === undefined &&
      (!trustedMacPath || hasRelativeMachOLoaderPath)
    )
      throw new Error('macOS cannot safely launch this mutable native execution image');
    if (
      process.platform === 'linux' &&
      shebang === undefined &&
      !trustedLinuxPath &&
      hasRelativeElfLoaderPath &&
      !trustedElfRuntime
    )
      throw new Error('Linux cannot safely launch a mutable dynamically loaded image');
    if (shebang !== undefined && !allowScript)
      throw new Error('Nested shebang interpreters are unsupported');
    if ((shebang === undefined) !== (expected.interpreter === undefined))
      throw new Error('Shebang interpreter identity changed');
    interpreter =
      shebang === undefined ? undefined : await prepareExecutionImage(expected.interpreter!, false);
    const scriptArgument =
      shebang === undefined
        ? undefined
        : process.platform === 'linux'
          ? baseLaunchPath
          : `/dev/fd/${6 + interpreter!.descriptors.length}`;
    const descriptors =
      interpreter === undefined
        ? baseDescriptors
        : [...interpreter.descriptors, ...(descriptor === undefined ? [] : [descriptor])];
    const canonicalInterpreter = expected.interpreter?.canonicalPath;
    const shellScript =
      canonicalInterpreter !== undefined &&
      ['sh', 'bash', 'zsh'].includes(basename(canonicalInterpreter));
    let environment: Readonly<Record<string, string>> | undefined = interpreter?.environment;
    if (
      process.platform === 'linux' &&
      !trustedLinuxPath &&
      ['node', 'nodejs'].includes(basename(expected.canonicalPath).toLowerCase())
    ) {
      environment = Object.freeze({
        // A file-backed preload is deliberately avoided here: Node realpaths `--require`
        // targets and turns a sealed memfd into an unusable `/memfd:... (deleted)` path.
        // The constant data URL contains no executable bytes from the approved image and
        // keeps descendant Node launches pinned to the Main-owned sealed descriptor.
        NODE_OPTIONS:
          '--import=data:text/javascript,process.execPath%3Dprocess.env.SPRINT_CODER_PINNED_EXECUTABLE',
        SPRINT_CODER_PINNED_EXECUTABLE: baseLaunchPath,
      });
    }
    return Object.freeze({
      launchPath: interpreter?.launchPath ?? baseLaunchPath,
      argvPrefix:
        interpreter === undefined
          ? Object.freeze([])
          : shellScript
            ? Object.freeze([
                ...shebang!.arguments,
                '-c',
                'sprint_coder_script=$1; shift; . "$sprint_coder_script"',
                expected.canonicalPath,
                scriptArgument!,
              ])
            : Object.freeze([...shebang!.arguments, scriptArgument!]),
      descriptors: Object.freeze(descriptors),
      ...(process.platform === 'linux'
        ? {
            linuxSealedSources: Object.freeze([
              ...(interpreter?.linuxSealedSources ?? []),
              ...(trustedLinuxPath ? [] : [baseLaunchPath]),
            ]),
          }
        : {}),
      digest,
      identity: sha256(
        Buffer.from(
          JSON.stringify([
            'prepared-execution-image-v2',
            digest,
            heldBytes.byteLength,
            interpreter?.identity ?? null,
          ]),
          'utf8',
        ),
      ),
      ...(environment === undefined ? {} : { environment }),
      ...(windowsRuntimeReadRoots === undefined ? {} : { windowsRuntimeReadRoots }),
      async close(): Promise<void> {
        try {
          await interpreter?.close();
        } finally {
          try {
            if (windowsId !== undefined) {
              windowsAddon().closePreparedExecutionImage(windowsId);
              windowsId = undefined;
            }
            for (const id of windowsDependencyIds.splice(0))
              windowsAddon().closePreparedExecutionImage(id);
            if (sealedId !== undefined) {
              posixAddon().closeSealedExecutionImage(sealedId);
              sealedId = undefined;
            }
            if (held !== undefined) {
              await held.close();
              held = undefined;
            }
          } finally {
            await removePreparedExecutionDirectory(directory);
          }
        }
      },
    });
  } catch (error) {
    await interpreter?.close().catch(() => undefined);
    if (windowsId !== undefined) windowsAddon().closePreparedExecutionImage(windowsId);
    for (const id of windowsDependencyIds.splice(0)) windowsAddon().closePreparedExecutionImage(id);
    if (sealedId !== undefined) posixAddon().closeSealedExecutionImage(sealedId);
    await held?.close().catch(() => undefined);
    await removePreparedExecutionDirectory(directory);
    throw error;
  }
}

/**
 * Whether, on macOS, the image is the desktop-control executable shipped with Sprint Coder, which
 * then starts from its own path, as a root-owned system executable does: its canonical path is the
 * one Main resolved itself (`resolveDesktopControlCommand`), the digest of the bytes held here is
 * the one sealed in its `.sha256` manifest, and it lies outside every root of the Turn's Workspace
 * (all three in `runsOutsideCommandSandbox`). The caller gives only the roots, never the verdict;
 * without them nothing qualifies. Every other mutable native image stays refused below.
 *
 * As for the sandbox runner, the file is checked and then started by path, so the same user could
 * still replace it in between; that window is accepted.
 */
function bundledMacDesktopControl(
  expected: SealedExecutableIdentity,
  digest: string,
  workspaceRoots: readonly string[] | undefined,
): boolean {
  return (
    process.platform === 'darwin' &&
    workspaceRoots !== undefined &&
    expected.interpreter === undefined &&
    runsOutsideCommandSandbox(expected.canonicalPath, digest, workspaceRoots)
  );
}

export function containsRelativeMachOLoaderPath(bytes: Buffer): boolean {
  return ['@loader_path/', '@executable_path/', '@rpath/'].some((token) =>
    bytes.includes(Buffer.from(token, 'utf8')),
  );
}

export function containsUnsafeElfLoaderPath(bytes: Buffer): boolean {
  const dynamic = parseElfDynamicInputs(bytes);
  return (
    dynamic === null ||
    dynamic.interpreter !== undefined ||
    dynamic.neededDependencies.length > 0 ||
    dynamic.searchPaths.length > 0
  );
}

/** Parse DT_RPATH/DT_RUNPATH through PT_DYNAMIC. Any malformed ELF fails closed. */
function parseElfDynamicInputs(bytes: Buffer): Readonly<{
  searchPaths: readonly string[];
  interpreter?: string;
  neededDependencies: readonly string[];
}> | null {
  if (
    bytes.length < 64 ||
    bytes[0] !== 0x7f ||
    bytes[1] !== 0x45 ||
    bytes[2] !== 0x4c ||
    bytes[3] !== 0x46 ||
    bytes[5] !== 1
  )
    return null;
  const elfClass = bytes[4];
  if (elfClass !== 1 && elfClass !== 2) return null;
  const is64 = elfClass === 2;
  const readWord = (offset: number): number | null => {
    if (offset < 0 || offset > bytes.length - (is64 ? 8 : 4)) return null;
    const value = is64 ? bytes.readBigUInt64LE(offset) : BigInt(bytes.readUInt32LE(offset));
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  };
  const phoff = readWord(is64 ? 32 : 28);
  if (phoff === null) return null;
  const phentsize = bytes.readUInt16LE(is64 ? 54 : 42);
  const phnum = bytes.readUInt16LE(is64 ? 56 : 44);
  if (phentsize < (is64 ? 56 : 32) || phnum > 4096) return null;
  const loads: Array<{ offset: number; vaddr: number; filesz: number }> = [];
  let dynamic: { offset: number; size: number } | undefined;
  let interpreter: string | undefined;
  for (let index = 0; index < phnum; index += 1) {
    const header = phoff + index * phentsize;
    if (header < 0 || header > bytes.length - phentsize) return null;
    const type = bytes.readUInt32LE(header);
    const offset = readWord(header + (is64 ? 8 : 4));
    const vaddr = readWord(header + (is64 ? 16 : 8));
    const filesz = readWord(header + (is64 ? 32 : 16));
    if (offset === null || vaddr === null || filesz === null || offset + filesz > bytes.length)
      return null;
    if (type === 1) loads.push({ offset, vaddr, filesz });
    if (type === 2) dynamic = { offset, size: filesz };
    if (type === 3) {
      if (filesz < 2 || filesz > 4096) return null;
      const end = bytes.indexOf(0, offset);
      if (end < offset || end >= offset + filesz) return null;
      interpreter = bytes.subarray(offset, end).toString('utf8');
    }
  }
  if (dynamic === undefined)
    return Object.freeze({
      searchPaths: Object.freeze([]),
      ...(interpreter === undefined ? {} : { interpreter }),
      neededDependencies: Object.freeze([]),
    });
  const entrySize = is64 ? 16 : 8;
  let stringTableAddress: number | undefined;
  let stringTableSize: number | undefined;
  const searchOffsets: number[] = [];
  const neededOffsets: number[] = [];
  let terminated = false;
  for (
    let offset = dynamic.offset;
    offset + entrySize <= dynamic.offset + dynamic.size;
    offset += entrySize
  ) {
    const tag = readWord(offset);
    const value = readWord(offset + (is64 ? 8 : 4));
    if (tag === null || value === null) return null;
    if (tag === 0) {
      terminated = true;
      break;
    }
    if (tag === 5) stringTableAddress = value;
    else if (tag === 10) stringTableSize = value;
    else if (tag === 1) neededOffsets.push(value);
    else if (tag === 15 || tag === 29) searchOffsets.push(value);
  }
  if (!terminated) return null;
  if (searchOffsets.length === 0 && neededOffsets.length === 0)
    return Object.freeze({
      searchPaths: Object.freeze([]),
      ...(interpreter === undefined ? {} : { interpreter }),
      neededDependencies: Object.freeze([]),
    });
  if (stringTableAddress === undefined || stringTableSize === undefined) return null;
  const mapping = loads.find(
    (load) =>
      stringTableAddress! >= load.vaddr &&
      stringTableAddress! - load.vaddr <= load.filesz &&
      stringTableSize! <= load.filesz - (stringTableAddress! - load.vaddr),
  );
  if (mapping === undefined) return null;
  const stringTable = mapping.offset + (stringTableAddress - mapping.vaddr);
  const paths: string[] = [];
  const readString = (relativeOffset: number): string | null => {
    if (relativeOffset >= stringTableSize) return null;
    const start = stringTable + relativeOffset;
    const endLimit = stringTable + stringTableSize;
    const end = bytes.indexOf(0, start);
    return end < start || end >= endLimit ? null : bytes.subarray(start, end).toString('utf8');
  };
  for (const relativeOffset of searchOffsets) {
    const value = readString(relativeOffset);
    if (value === null) return null;
    if (value.length > 0) paths.push(value);
  }
  const neededDependencies: string[] = [];
  for (const relativeOffset of neededOffsets) {
    const value = readString(relativeOffset);
    if (value === null || value.length === 0) return null;
    neededDependencies.push(value);
  }
  return Object.freeze({
    searchPaths: Object.freeze(paths),
    ...(interpreter === undefined ? {} : { interpreter }),
    neededDependencies: Object.freeze(neededDependencies),
  });
}

async function hasTrustedSystemElfRuntime(bytes: Buffer): Promise<boolean> {
  const dynamic = parseElfDynamicInputs(bytes);
  if (dynamic === null || dynamic.searchPaths.length > 0) return false;
  if (dynamic.interpreter !== undefined) {
    if (
      !dynamic.interpreter.startsWith('/') ||
      !(await isRootOwnedNonWritableExecutable(dynamic.interpreter))
    )
      return false;
  }
  const directories = [
    '/lib',
    '/lib64',
    '/usr/lib',
    '/usr/lib64',
    '/lib/x86_64-linux-gnu',
    '/usr/lib/x86_64-linux-gnu',
    '/lib/aarch64-linux-gnu',
    '/usr/lib/aarch64-linux-gnu',
  ];
  for (const name of dynamic.neededDependencies) {
    if (basename(name) !== name || !/^[A-Za-z0-9_.+-]{1,255}$/u.test(name)) return false;
    let trusted = false;
    for (const directory of directories) {
      const candidate = join(directory, name);
      if (await isRootOwnedNonWritableExecutable(candidate)) {
        trusted = true;
        break;
      }
    }
    if (!trusted) return false;
  }
  return true;
}

const WINDOWS_SYSTEM_DLL =
  /^(?:(?:(?:api|ext)-ms-[a-z0-9-]+-l\d+-\d+-\d+|(?:advapi32|avrt|bcrypt|cfgmgr32|combase|comctl32|comdlg32|crypt32|cryptbase|cryptnet|cryptui|d3d11|d3d12|dbgcore|dbghelp|dcomp|dhcpcsvc|dhcpcsvc6|dnsapi|dsound|dwmapi|dwrite|dxgi|gdi32|hid|hvsifiletrust|iertutil|imm32|iphlpapi|kernel32|kernelbase|mf|mfplat|mfreadwrite|msacm32|msvcp140|msvcrt|msvfw32|mswsock|ncrypt|netapi32|normaliz|ntasn1|ntdll|ole32|oleacc|oleaut32|powrprof|profapi|propsys|psapi|rpcrt4|sechost|secur32|setupapi|shcore|shell32|shlwapi|srvcli|ucrtbase|urlmon|user32|userenv|usp10|uxtheme|vcruntime140(?:_1)?|version|winhttp|wininet|winmm|wintrust|wlanapi|wldp|wpaxholder|ws2_32|wtsapi32))\.dll|winspool\.drv)$/iu;

const WINDOWS_API_SET_CONTRACT = /^((?:api|ext)-ms-[a-z0-9-]+-l\d+-\d+-)(\d+)\.dll$/iu;

export function hasWindowsApiSetContract(schema: Buffer, name: string): boolean {
  const match = WINDOWS_API_SET_CONTRACT.exec(name);
  if (match === null) return false;
  const prefix = match[1]!;
  const requestedRevision = Number(match[2]);
  const schemaText = schema.toString('utf16le');
  const available = new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(\\d+)`, 'giu');
  for (const candidate of schemaText.matchAll(available)) {
    if (Number(candidate[1]) >= requestedRevision) return true;
  }
  return false;
}

export function hasUnsafeWindowsDllImport(bytes: Buffer): boolean {
  const imports = parsePeImports(bytes);
  return imports === null || imports.some((name) => !WINDOWS_SYSTEM_DLL.test(name));
}

async function prepareWindowsSideBySideImages(
  imageDirectory: string,
  dependencies: readonly SealedExecutableIdentity[],
  holdInPlace: boolean,
): Promise<readonly string[]> {
  const queue = [...dependencies];
  const copied = new Set<string>();
  const heldIds: string[] = [];
  let totalBytes = 0;
  try {
    while (queue.length > 0) {
      const dependency = queue.shift()!;
      const name = (dependency.importName ?? basename(dependency.canonicalPath)).toLowerCase();
      if (copied.has(name)) continue;
      if (basename(name) !== name || !/^[a-z0-9_.-]+\.(?:dll|drv)$/iu.test(name))
        throw new Error('Windows execution image has an unsafe DLL dependency name');
      if (copied.size >= 512)
        throw new Error('Windows execution image exceeds the side-by-side DLL limit');
      const destination = join(imageDirectory, name);
      if (holdInPlace && (await realpath(destination)) !== dependency.canonicalPath)
        throw new Error('Windows installation dependency is no longer protected');
      const bytes = await readExpectedWindowsImage(dependency, `side-by-side dependency ${name}`);
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_EXECUTION_IMAGE_BYTES)
        throw new Error('Windows execution image dependencies exceed the size limit');
      if (!holdInPlace) await writeFile(destination, bytes, { flag: 'wx' });
      const prepared = windowsAddon().holdPreparedExecutionImage(
        destination,
        holdInPlace && dependency.allowSourceHardlinks === true,
      );
      heldIds.push(prepared.id);
      if (!prepared.bytes.equals(bytes))
        throw new Error('Windows side-by-side execution image changed while pinned');
      if (holdInPlace) assertExpectedStats(await stat(destination, { bigint: true }), dependency);
      copied.add(name);
      queue.push(...(dependency.dependencies ?? []));
    }
    return Object.freeze(heldIds);
  } catch (error) {
    for (const id of heldIds) windowsAddon().closePreparedExecutionImage(id);
    throw error;
  }
}

const WINDOWS_PYTHON_RUNTIME_DLL = /^python3\d{1,2}\.dll$/u;

/**
 * CPython locates its standard library from the folder of the running executable. The sealed copy
 * runs from a fresh folder that has only the executable and its DLLs, so `import encodings` fails
 * and every script exits 1 while `--version` still works. Point the copy back at the approved
 * installation the way a venv does (`pyvenv.cfg`, honored under `-I` as well), and return the
 * installation's library folders for the sandbox to read.
 *
 * Only `Lib` and `DLLs` are returned, never the installation folder itself: an inheritable grant
 * there would rewrite the security descriptor, and so the ctime, of the approved `python.exe` and
 * fail the sealed identity of a concurrent command (two Team Workers). The library is read in place
 * like any other file the command opens; only the executable and its DLLs are sealed copies.
 * An embeddable distribution (`._pth`, `pythonXY.zip` beside the executable) is not supported here.
 */
async function prepareWindowsPythonRuntime(
  imageDirectory: string,
  expected: SealedExecutableIdentity,
): Promise<readonly string[] | undefined> {
  const runtime = (expected.dependencies ?? []).some((dependency) =>
    WINDOWS_PYTHON_RUNTIME_DLL.test(
      (dependency.importName ?? basename(dependency.canonicalPath)).toLowerCase(),
    ),
  );
  if (!runtime) return undefined;
  const home = dirname(expected.canonicalPath);
  // The landmark CPython itself searches for. Without it this is not a standard installation.
  if (!(await isRegularFile(join(home, 'Lib', 'os.py')))) return undefined;
  await writeFile(join(imageDirectory, 'pyvenv.cfg'), windowsPythonVenvConfig(home), {
    flag: 'wx',
  });
  const roots = [join(home, 'Lib')];
  if (await isDirectory(join(home, 'DLLs'))) roots.push(join(home, 'DLLs'));
  return Object.freeze(roots);
}

export function windowsPythonVenvConfig(home: string): string {
  return `home = ${win32.normalize(home)}\r\ninclude-system-site-packages = true\r\n`;
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function parsePeImports(bytes: Buffer): readonly string[] | null {
  if (bytes.length < 0x100 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return null;
  const pe = bytes.readUInt32LE(0x3c);
  if (pe > bytes.length - 24 || bytes.readUInt32LE(pe) !== 0x0000_4550) return null;
  const sectionCount = bytes.readUInt16LE(pe + 6);
  const optionalSize = bytes.readUInt16LE(pe + 20);
  const optional = pe + 24;
  if (optionalSize < 112 || optional > bytes.length - optionalSize) return null;
  const magic = bytes.readUInt16LE(optional);
  const directory = optional + (magic === 0x20b ? 112 : magic === 0x10b ? 96 : -1);
  if (directory < optional || directory + 14 * 8 > optional + optionalSize) return null;
  const importRva = bytes.readUInt32LE(directory + 8);
  const importSize = bytes.readUInt32LE(directory + 12);
  const delayRva = bytes.readUInt32LE(directory + 13 * 8);
  const delaySize = bytes.readUInt32LE(directory + 13 * 8 + 4);
  const sections = optional + optionalSize;
  const rvaToOffset = (rva: number): number | null => {
    for (let index = 0; index < sectionCount; index += 1) {
      const section = sections + index * 40;
      if (section > bytes.length - 40) return null;
      const virtualSize = bytes.readUInt32LE(section + 8);
      const virtualAddress = bytes.readUInt32LE(section + 12);
      const rawSize = bytes.readUInt32LE(section + 16);
      const rawAddress = bytes.readUInt32LE(section + 20);
      const span = Math.max(virtualSize, rawSize);
      if (rva >= virtualAddress && rva - virtualAddress < span) {
        const offset = rawAddress + (rva - virtualAddress);
        return offset < bytes.length ? offset : null;
      }
    }
    return null;
  };
  const imports: string[] = [];
  const parseTable = (
    rva: number,
    size: number,
    stride: number,
    nameField: number,
    delay: boolean,
  ): boolean => {
    if (rva === 0 && size === 0) return true;
    if (rva === 0 || size < stride || size > 1024 * stride) return false;
    const table = rvaToOffset(rva);
    if (table === null) return false;
    for (let offset = table; offset + stride <= bytes.length; offset += stride) {
      const nameRva = bytes.readUInt32LE(offset + nameField);
      if (bytes.subarray(offset, offset + stride).every((value) => value === 0)) return true;
      // Delay descriptors with grAttrs bit 0 clear contain process VAs, which cannot be mapped
      // safely without loading the image. Fail closed instead of guessing.
      if (delay && (bytes.readUInt32LE(offset) & 1) === 0) return false;
      const nameOffset = rvaToOffset(nameRva);
      if (nameOffset === null) return false;
      const end = bytes.indexOf(0, nameOffset);
      if (end < 0 || end - nameOffset > 260) return false;
      imports.push(bytes.subarray(nameOffset, end).toString('ascii').toLowerCase());
      if (imports.length > 1024) return false;
    }
    return false;
  };
  if (
    !parseTable(importRva, importSize, 20, 12, false) ||
    !parseTable(delayRva, delaySize, 32, 4, true)
  ) {
    return null;
  }
  return Object.freeze(imports);
}

function parseShebang(
  bytes: Buffer,
): Readonly<{ path: string; arguments: readonly string[] }> | undefined {
  if (bytes[0] !== 0x23 || bytes[1] !== 0x21) return undefined;
  const newline = bytes.indexOf(0x0a, 2);
  if (newline < 0 || newline > 4096) throw new Error('Invalid shebang');
  const line = bytes.subarray(2, newline).toString('utf8').trim();
  const fields = line.split(/\s+/u);
  const path = fields.shift();
  if (
    path === undefined ||
    !path.startsWith('/') ||
    path.split('/').at(-1) === 'env' ||
    fields.length > 0
  )
    throw new Error('Unsupported shebang interpreter');
  return Object.freeze({ path, arguments: Object.freeze(fields) });
}

export async function sealExecutablePath(
  path: string,
  allowHardlinks = false,
  allowScript = true,
): Promise<SealedExecutableIdentity> {
  return sealExecutablePathInternal(path, allowHardlinks, allowScript, new Set());
}

class UnprotectedWindowsInstallationError extends Error {}

export async function sealProtectedWindowsInstallationImage(
  path: string,
  workspaceRoots: readonly string[],
  options: Readonly<{ allowMainHardlinks?: boolean; includeGitAuxiliaries?: boolean }> = {},
): Promise<SealedExecutableIdentity | undefined> {
  const allowMainHardlinks = options.allowMainHardlinks ?? true;
  const strict = !allowMainHardlinks || options.includeGitAuxiliaries === true;
  if (!(await isProtectedWindowsInstallationImage(path, workspaceRoots, strict))) return undefined;
  try {
    const sealed = await sealExecutablePathInternal(
      path,
      allowMainHardlinks,
      false,
      new Set(),
      workspaceRoots,
      strict,
    );
    if (!options.includeGitAuxiliaries)
      return Object.freeze({ ...sealed, protectedWindowsInstallation: true });

    // 承認後に別のアーキテクチャの実行ファイルが追加された場合も検出する。
    const auxiliaryExecutables: SealedExecutableIdentity[] = [];
    for (const arch of ['mingw64', 'mingw32']) {
      const auxiliary = join(dirname(dirname(path)), arch, 'bin', 'git.exe');
      let entry;
      try {
        entry = await lstat(auxiliary);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue;
        throw error;
      }
      if (
        !entry.isFile() ||
        entry.isSymbolicLink() ||
        !(await isProtectedWindowsInstallationImage(auxiliary, workspaceRoots, true))
      )
        throw new UnprotectedWindowsInstallationError();
      auxiliaryExecutables.push(
        await sealExecutablePathInternal(auxiliary, true, false, new Set(), workspaceRoots, true),
      );
    }
    if (auxiliaryExecutables.length === 0) return undefined;
    return Object.freeze({
      ...sealed,
      protectedWindowsInstallation: true,
      auxiliaryExecutables: Object.freeze(auxiliaryExecutables),
    });
  } catch (error) {
    if (error instanceof UnprotectedWindowsInstallationError) return undefined;
    throw error;
  }
}

async function isProtectedWindowsInstallationImage(
  path: string,
  workspaceRoots: readonly string[],
  strict: boolean,
): Promise<boolean> {
  if (process.platform !== 'win32' || workspaceRoots.length === 0) return false;
  try {
    if (windowsAddon().isProtectedInstallationImage?.(path) !== true) return false;
    for (const root of workspaceRoots) {
      for (const spelling of [root, await realpath(root)]) {
        const child = win32.relative(spelling, path);
        if (
          child === '' ||
          (!win32.isAbsolute(child) && child !== '..' && !child.startsWith('..\\'))
        )
          return false;
      }
    }
    return true;
  } catch (error) {
    if (strict) throw error;
    return false;
  }
}

async function sealExecutablePathInternal(
  path: string,
  allowHardlinks: boolean,
  allowScript: boolean,
  seen: Set<string>,
  installationRoots?: readonly string[],
  strict = false,
): Promise<SealedExecutableIdentity> {
  const canonicalPath = await realpath(path);
  if (canonicalPath.split('/').at(-1) === 'env')
    throw new Error('Dynamic shebang interpreters are unsupported');
  if (process.platform === 'win32') {
    if (installationRoots !== undefined && path.toLowerCase() !== canonicalPath.toLowerCase())
      throw new UnprotectedWindowsInstallationError();
    const key = canonicalPath.toLowerCase();
    if (seen.has(key)) throw new Error('Windows execution image has a cyclic DLL dependency');
    seen.add(key);
    const before = await stat(canonicalPath, { bigint: true });
    if (!before.isFile() || (before.nlink !== 1n && !allowHardlinks))
      throw new Error('Executable is not a permitted regular file');
    assertReadableImageSize(before);
    const bytes = readWindowsImage(canonicalPath, allowHardlinks, 'approval executable');
    const after = await stat(canonicalPath, { bigint: true });
    if (!sameIdentityStats(before, after, allowHardlinks))
      throw new Error('Executable changed while sealing approval');
    const imports = parsePeImports(bytes);
    if (imports === null) throw new Error('Windows execution image has an invalid PE import table');
    const imageIsInSystem32 = await isWindowsSystem32Image(canonicalPath);
    const dependencies: SealedExecutableIdentity[] = [];
    let apiSetSchema: Buffer | undefined;
    for (const name of imports) {
      if (basename(name) !== name || !/^[a-z0-9_.-]+\.(?:dll|drv)$/iu.test(name))
        throw new Error(`Windows execution image has an unsafe DLL import name: ${name}`);
      if (imageIsInSystem32 && WINDOWS_SYSTEM_DLL.test(name)) continue;
      if (WINDOWS_API_SET_CONTRACT.test(name)) {
        const systemDirectory = await windowsSystem32Directory();
        if (systemDirectory === undefined)
          throw new Error(`Windows execution image dependency is unavailable: ${name}`);
        apiSetSchema ??= readWindowsImage(
          join(systemDirectory, 'apisetschema.dll'),
          true,
          'Windows API-set schema',
        );
        if (!hasWindowsApiSetContract(apiSetSchema, name))
          throw new Error(`Windows execution image dependency is unavailable: ${name}`);
        // API-set contracts are virtual loader names. Never let a Workspace-local file shadow one.
        continue;
      }
      const dependencyPath = join(dirname(canonicalPath), name);
      let localDependency = true;
      try {
        // A dangling local reparse point is still a loader candidate if its target later appears.
        await (installationRoots === undefined ? stat(dependencyPath) : lstat(dependencyPath));
      } catch (error) {
        if (
          installationRoots !== undefined &&
          !(error instanceof Error && 'code' in error && error.code === 'ENOENT')
        ) {
          if (strict) throw error;
          throw new UnprotectedWindowsInstallationError();
        }
        localDependency = false;
      }
      if (!localDependency) {
        if (!(await isWindowsSystem32Dependency(name)))
          throw new Error(`Windows execution image dependency is unavailable: ${name}`);
        continue;
      }
      if (
        installationRoots !== undefined &&
        !(await isProtectedWindowsInstallationImage(dependencyPath, installationRoots, strict))
      )
        throw new UnprotectedWindowsInstallationError();
      const dependencyCanonicalPath = await realpath(dependencyPath);
      if (seen.has(dependencyCanonicalPath.toLowerCase())) continue;
      const dependency = await sealExecutablePathInternal(
        installationRoots === undefined ? dependencyCanonicalPath : dependencyPath,
        true,
        false,
        seen,
        installationRoots,
        strict,
      );
      dependencies.push(Object.freeze({ ...dependency, importName: name.toLowerCase() }));
    }
    return sealedIdentity(canonicalPath, before, bytes, allowHardlinks, undefined, dependencies);
  }
  const noFollow = constants.O_NOFOLLOW;
  if (noFollow === undefined) throw new Error('O_NOFOLLOW is unavailable');
  const source = await open(canonicalPath, constants.O_RDONLY | noFollow);
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || (before.nlink !== 1n && !allowHardlinks))
      throw new Error('Shebang interpreter is not a unique regular file');
    assertReadableImageSize(before);
    const bytes = await source.readFile();
    const after = await source.stat({ bigint: true });
    if (!sameIdentityStats(before, after, allowHardlinks))
      throw new Error('Shebang interpreter changed');
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_EXECUTION_IMAGE_BYTES)
      throw new Error('Shebang interpreter exceeds the size limit');
    const shebang = !allowScript ? undefined : parseShebang(bytes);
    const interpreter =
      shebang === undefined
        ? undefined
        : await sealExecutablePathInternal(shebang.path, false, false, seen);
    return sealedIdentity(canonicalPath, before, bytes, allowHardlinks, interpreter);
  } finally {
    await source.close();
  }
}

async function isWindowsSystem32Dependency(name: string): Promise<boolean> {
  const systemDirectory = await windowsSystem32Directory();
  if (systemDirectory === undefined) return false;
  try {
    const dependency = await realpath(join(systemDirectory, name));
    if (dirname(dependency).toLowerCase() !== systemDirectory.toLowerCase()) return false;
    return (await stat(dependency, { bigint: true })).isFile();
  } catch {
    return false;
  }
}

async function isWindowsSystem32Image(path: string): Promise<boolean> {
  const systemDirectory = await windowsSystem32Directory();
  return (
    systemDirectory !== undefined && dirname(path).toLowerCase() === systemDirectory.toLowerCase()
  );
}

async function windowsSystem32Directory(): Promise<string | undefined> {
  try {
    return await realpath(getTrustedWindowsSystemDirectory());
  } catch {
    return undefined;
  }
}

export function getTrustedWindowsSystemDirectory(): string {
  if (process.platform !== 'win32')
    throw new Error('Trusted System32 is only available on Windows');
  return windowsAddon().getTrustedSystemDirectory();
}

/**
 * Opens a file so that nobody can write, rename or delete it until this process ends, and returns
 * the bytes read through that handle.
 */
export function holdWindowsImage(path: string): Readonly<{ bytes: Buffer; release: () => void }> {
  const { id, bytes } = windowsAddon().holdPreparedExecutionImage(path);
  return { bytes, release: () => windowsAddon().closePreparedExecutionImage(id) };
}

function readWindowsImage(path: string, allowHardlinks: boolean, label: string): Buffer {
  try {
    return windowsAddon().readNoReparseImageFile(path, allowHardlinks);
  } catch (error) {
    throw new Error(`${label} failed native identity validation: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sealedIdentity(
  canonicalPath: string,
  stats: BigIntStats,
  bytes: Buffer,
  allowHardlinks: boolean,
  interpreter?: SealedExecutableIdentity,
  dependencies?: readonly SealedExecutableIdentity[],
): SealedExecutableIdentity {
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_EXECUTION_IMAGE_BYTES)
    throw new Error('Executable exceeds the size limit');
  return Object.freeze({
    canonicalPath,
    dev: String(stats.dev),
    ino: String(stats.ino),
    size: Number(stats.size),
    mtimeMs: Number(stats.mtimeNs) / 1_000_000,
    ctimeMs: Number(stats.ctimeNs) / 1_000_000,
    mtimeNs: String(stats.mtimeNs),
    ctimeNs: String(stats.ctimeNs),
    mode: Number(stats.mode),
    digest: sha256(bytes),
    allowSourceHardlinks: allowHardlinks,
    ...(interpreter === undefined ? {} : { interpreter }),
    ...(dependencies === undefined ? {} : { dependencies: Object.freeze([...dependencies]) }),
  });
}

async function readExpectedWindowsImage(
  expected: SealedExecutableIdentity,
  label: string,
): Promise<Buffer> {
  const before = await stat(expected.canonicalPath, { bigint: true });
  assertExpectedStats(before, expected);
  const bytes = readWindowsImage(
    expected.canonicalPath,
    expected.allowSourceHardlinks === true,
    label,
  );
  const after = await stat(expected.canonicalPath, { bigint: true });
  if (!sameIdentityStats(before, after, expected.allowSourceHardlinks === true))
    throw new Error(`${label} changed while validating`);
  assertDigestAndSize(bytes, expected);
  return bytes;
}

export async function isRootOwnedSystemExecutable(path: string): Promise<boolean> {
  if (process.getuid?.() === 0) return false;
  const systemPrefixes = ['/bin/', '/sbin/', '/usr/bin/', '/usr/sbin/', '/System/'];
  if (!systemPrefixes.some((prefix) => path.startsWith(prefix))) return false;
  let current = path;
  for (;;) {
    try {
      const stats = await stat(current, { bigint: true });
      if (stats.uid !== 0n || (stats.mode & 0o22n) !== 0n) return false;
    } catch {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

async function isRootOwnedNonWritableExecutable(path: string): Promise<boolean> {
  if (process.getuid?.() === 0) return false;
  let current = path;
  for (;;) {
    try {
      const stats = await stat(current, { bigint: true });
      if (stats.uid !== 0n || (stats.mode & 0o22n) !== 0n) return false;
    } catch {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

async function readStablePosixImage(expected: SealedExecutableIdentity): Promise<Buffer> {
  const noFollow = constants.O_NOFOLLOW;
  if (noFollow === undefined) throw new Error('O_NOFOLLOW is unavailable');
  const source = await open(expected.canonicalPath, constants.O_RDONLY | noFollow);
  try {
    const before = await source.stat({ bigint: true });
    assertExpectedStats(before, expected);
    assertReadableImageSize(before);
    const bytes = await source.readFile();
    const after = await source.stat({ bigint: true });
    if (!sameIdentityStats(before, after, expected.allowSourceHardlinks === true))
      throw new Error('Executable changed while pinned');
    return bytes;
  } finally {
    await source.close();
  }
}

function assertReadableImageSize(stats: BigIntStats): void {
  if (stats.size < 1n || stats.size > BigInt(MAX_EXECUTION_IMAGE_BYTES))
    throw new Error('Executable exceeds the size limit');
}

function assertExpectedStats(stats: BigIntStats, expected: SealedExecutableIdentity): void {
  if (
    !stats.isFile() ||
    (stats.nlink !== 1n && expected.allowSourceHardlinks !== true) ||
    String(stats.dev) !== expected.dev ||
    String(stats.ino) !== expected.ino ||
    Number(stats.size) !== expected.size ||
    String(stats.mtimeNs) !== expected.mtimeNs ||
    String(stats.ctimeNs) !== expected.ctimeNs ||
    Number(stats.mode) !== expected.mode
  )
    throw new Error('Executable identity changed');
}

function sameUnlinkedStats(first: BigIntStats, second: BigIntStats): boolean {
  return (
    first.isFile() &&
    second.isFile() &&
    first.dev === second.dev &&
    first.ino === second.ino &&
    first.size === second.size &&
    first.mtimeNs === second.mtimeNs &&
    first.ctimeNs === second.ctimeNs &&
    first.mode === second.mode &&
    first.nlink === 0n &&
    second.nlink === 0n
  );
}

function sameIdentityStats(
  first: BigIntStats,
  second: BigIntStats,
  allowHardlinks: boolean,
): boolean {
  return (
    first.dev === second.dev &&
    first.ino === second.ino &&
    first.size === second.size &&
    first.mtimeNs === second.mtimeNs &&
    first.ctimeNs === second.ctimeNs &&
    first.mode === second.mode &&
    first.nlink === second.nlink &&
    (allowHardlinks || second.nlink === 1n)
  );
}

function assertDigestAndSize(bytes: Buffer, expected: SealedExecutableIdentity): void {
  if (
    bytes.byteLength < 1 ||
    bytes.byteLength > MAX_EXECUTION_IMAGE_BYTES ||
    bytes.byteLength !== expected.size ||
    sha256(bytes) !== expected.digest
  )
    throw new Error('Executable bytes changed');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

let loadedWindowsAddon: WindowsExecutionAddon | undefined;
function windowsAddon(): WindowsExecutionAddon {
  if (loadedWindowsAddon !== undefined) return loadedWindowsAddon;
  const require = createRequire(join(__dirname, 'prepared-execution-image-loader.cjs'));
  const candidate = require(nativeSafeFsAddonPath()) as Partial<WindowsExecutionAddon>;
  if (
    typeof candidate.getTrustedSystemDirectory !== 'function' ||
    typeof candidate.readNoReparseImageFile !== 'function' ||
    typeof candidate.holdPreparedExecutionImage !== 'function' ||
    typeof candidate.closePreparedExecutionImage !== 'function'
  )
    throw new Error('Prepared execution native boundary is unavailable');
  loadedWindowsAddon = candidate as WindowsExecutionAddon;
  return loadedWindowsAddon;
}

let loadedPosixAddon: PosixExecutionAddon | undefined;
function posixAddon(): PosixExecutionAddon {
  if (loadedPosixAddon !== undefined) return loadedPosixAddon;
  const require = createRequire(join(__dirname, 'prepared-execution-image-loader.cjs'));
  const candidate = require(nativeSafeFsAddonPath()) as Partial<PosixExecutionAddon>;
  if (
    typeof candidate.prepareSealedExecutionImage !== 'function' ||
    typeof candidate.closeSealedExecutionImage !== 'function'
  )
    throw new Error('Sealed execution image native boundary is unavailable');
  loadedPosixAddon = candidate as PosixExecutionAddon;
  return loadedPosixAddon;
}
