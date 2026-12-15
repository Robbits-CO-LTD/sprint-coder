import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  skillCompatibilityReportSchema,
  teamBlueprintSchema,
  type SkillActivationPolicy,
  type SkillCompatibilityReport,
} from '@sprint-coder/contracts';
import {
  analyzeSkillPackage,
  createPortableSkillFile,
  portableSkillCompatibility,
  SkillMetadataError,
} from './skill-compatibility';
import { secureWindowsPath, secureWindowsPaths } from './windows-acl';
import { formatBlueprintJsonSyntaxError, formatZodIssues } from './zod-issue-message';
import {
  assertStableDirectoryIdentity,
  assertStableSingleLinkFile,
  UnsafeFileSnapshotError,
} from './stable-file-snapshot';

const MAX_FILES = 256;
export const MAX_EXECUTABLE_SKILL_CHARACTERS = 40_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 8;
const SKILL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const BUILTIN_SKILL_IDS: readonly string[] = Object.freeze([
  'sprint-coder-team',
  'sprint-coder-product',
  'skill-creator',
  'imagegen',
]);
const RESERVED_NAMES = new Set([
  'sprint-coder-team',
  'sprint-coder-product',
  'skill-creator',
  'import-skill',
  'imagegen',
  'team',
  'team-hub',
]);
const WINDOWS_RESERVED_BASENAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const SECRET_FILE_NAMES = new Set([
  '.env',
  '.env.local',
  'credentials.json',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'id_rsa',
]);

export type SkillProvider = 'claude' | 'agents';
export type { SkillSource } from '@sprint-coder/contracts';
import type { SkillSource } from '@sprint-coder/contracts';
export type SkillKind = 'chat' | 'team';
export type SkillCandidate = Readonly<{
  openCodeFormat?: 'directory' | 'markdown';
  provider: SkillProvider;
  sourceRoot: string;
  sourcePath: string;
  skillId: string;
  valid: boolean;
  problems: readonly string[];
}>;
export type SkillImportPreview = Readonly<{
  candidate: SkillCandidate;
  name: string;
  description: string;
  digest: string;
  files: readonly string[];
  warnings: readonly string[];
  compatibility: SkillCompatibilityReport;
}>;
export type ImportedSkill = Readonly<{
  status: 'imported' | 'already-imported';
  path: string;
  manifest: SkillManifest;
}>;
export type ImportedSkillSummary = Readonly<{
  provider: SkillProvider;
  skillId: string;
  manifest: SkillManifest;
}>;
export type SkillManifest = Readonly<{
  version: 2;
  source: SkillProvider;
  importedAt: string;
  digest: string;
  name: string;
  description: string;
  activationPolicy: SkillActivationPolicy;
  compatibility: SkillCompatibilityReport;
  enabled: boolean;
}>;
export type SelectableSkill = Readonly<{
  source: SkillSource;
  skillId: string;
  kind: SkillKind;
  digest: string;
  name: string;
  description: string;
  enabled: boolean;
  activationPolicy: SkillActivationPolicy;
  compatibility: SkillCompatibilityReport;
  removable: boolean;
  exportable: boolean;
}>;
export type SkillCatalogSnapshotEntry = Readonly<{
  source: SkillSource;
  skillId: string;
  kind: SkillKind | null;
  digest: string | null;
  name: string;
  description: string;
  enabled: boolean;
  activationPolicy: SkillActivationPolicy;
  compatibility: SkillCompatibilityReport;
  availability: 'available' | 'disabled' | 'invalid';
}>;
export type ResolvedSkillPackage = SelectableSkill &
  Readonly<{
    content: string;
    packagePath: string;
  }>;
export type CreatedSkillFile = Readonly<{ path: string; content: string }>;
export type CreatedSkillValidation = Readonly<{
  skillId: string;
  name: string;
  description: string;
  kind: SkillKind;
  digest: string;
  files: readonly string[];
  compatibility: SkillCompatibilityReport;
}>;
export type SkillRepairSource = Readonly<{
  skillId: string;
  digest: string;
  files: readonly CreatedSkillFile[];
  warnings: readonly string[];
}>;

type Snapshot = {
  name: string;
  description: string;
  digest: string;
  files: { path: string; bytes: Buffer }[];
  warnings: string[];
  compatibility: SkillCompatibilityReport;
};

export class SkillStoreError extends Error {
  constructor(
    readonly code:
      | 'UNAVAILABLE'
      | 'INVALID_SKILL'
      | 'UNSAFE_SOURCE'
      | 'SOURCE_CHANGED'
      | 'CONFLICT'
      | 'NOT_FOUND'
      | 'NAME_EXISTS'
      | 'AUTO_SELECTION_LIMIT'
      | 'EXPORT_EXISTS',
    message: string,
    readonly preserveContestedPath = false,
    readonly publicDetail?: string,
  ) {
    super(message);
    this.name = 'SkillStoreError';
  }
}

function shouldPreserveContestedPath(error: unknown): boolean {
  return error instanceof SkillStoreError && error.preserveContestedPath;
}

const issuedCandidates = new WeakSet<object>();
const issuedPreviews = new WeakSet<object>();

export class SkillStore {
  private constructor(private readonly rootPath: string) {}

  static async open(input: { rootPath: string }): Promise<SkillStore> {
    await mkdir(input.rootPath, { recursive: true, mode: 0o700 });
    const rootItem = await lstat(input.rootPath);
    if (!rootItem.isDirectory() || rootItem.isSymbolicLink())
      throw new SkillStoreError('UNSAFE_SOURCE', 'Skill store path must be a real directory');
    const rootPath = await realpath(input.rootPath);
    await ensurePrivateDirectories([
      rootPath,
      join(rootPath, 'builtin'),
      join(rootPath, 'created'),
      join(rootPath, 'revisions'),
    ]);
    await removeOwnedStagingDirectories(rootPath);
    return new SkillStore(rootPath);
  }

  async scanSources(input: {
    claudePath?: string;
    agentsPath?: string;
  }): Promise<SkillCandidate[]> {
    const candidates: SkillCandidate[] = [];
    for (const [provider, sourceRoot] of [
      ['claude', input.claudePath] as const,
      ['agents', input.agentsPath] as const,
    ]) {
      if (sourceRoot === undefined) continue;
      let root: string;
      try {
        root = await realpath(sourceRoot);
        if (!(await lstat(root)).isDirectory()) continue;
      } catch {
        continue;
      }
      const entries = (await readdir(root)).sort().slice(0, MAX_FILES + 1);
      for (const skillId of entries) {
        const problems: string[] = [];
        const sourcePath = join(root, skillId);
        if (!SKILL_ID.test(skillId) || !isWindowsSafePathSegment(skillId))
          problems.push('Skill folder name is invalid on Windows');
        try {
          const item = await lstat(sourcePath);
          if (!item.isDirectory() || item.isSymbolicLink())
            problems.push('Skill candidate must be a real directory');
        } catch {
          problems.push('Skill candidate is unavailable');
        }
        if (RESERVED_NAMES.has(skillId.toLowerCase()))
          problems.push('Skill name conflicts with a reserved capability');
        const candidate = Object.freeze({
          provider,
          sourceRoot: root,
          sourcePath,
          skillId,
          valid: problems.length === 0,
          problems: Object.freeze(problems),
        });
        issuedCandidates.add(candidate);
        candidates.push(candidate);
      }
    }
    return candidates;
  }

  async readRepairSource(candidate: SkillCandidate): Promise<SkillRepairSource> {
    return this.readTextSource(candidate, 700 * 1024);
  }

  async readNativeImport(candidate: SkillCandidate): Promise<SkillRepairSource> {
    return this.readTextSource(candidate, MAX_TOTAL_BYTES);
  }

  async readSelectedSkillSource(folder: string): Promise<SkillRepairSource> {
    const before = await lstat(folder, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink())
      throw new SkillStoreError('UNSAFE_SOURCE', 'Skill source must be a real directory');
    const sourcePath = await realpath(folder);
    const canonical = await lstat(sourcePath, { bigint: true });
    if (!canonical.isDirectory() || canonical.isSymbolicLink())
      throw new SkillStoreError('UNSAFE_SOURCE', 'Skill source must be a real directory');
    assertSkillDirectoryIdentity(before, canonical);
    const folderName = basename(sourcePath);
    if (folderName === '' || RESERVED_NAMES.has(folderName.toLowerCase()))
      throw new SkillStoreError('INVALID_SKILL', 'Skill folder is invalid');
    const manifestStat = await lstat(join(sourcePath, 'SKILL.md')).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    });
    if (manifestStat === null)
      throw invalidCreatedSkill('選んだフォルダーにSKILL.mdが見つかりません。');
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink())
      throw new SkillStoreError('UNSAFE_SOURCE', 'Skill manifest must be a real file');
    const candidate: SkillCandidate = Object.freeze({
      provider: 'agents',
      sourceRoot: dirname(sourcePath),
      sourcePath,
      skillId: folderName,
      valid: true,
      problems: Object.freeze([]),
    });
    issuedCandidates.add(candidate);
    const snapshot = await this.readTextSource(candidate, MAX_TOTAL_BYTES, canonical);
    const after = await lstat(folder, { bigint: true });
    if (!after.isDirectory() || after.isSymbolicLink())
      throw new SkillStoreError('SOURCE_CHANGED', 'Skill source changed identity');
    assertSkillDirectoryIdentity(before, after);
    const skillFile = snapshot.files.find(({ path }) => path === 'SKILL.md');
    if (skillFile === undefined)
      throw invalidCreatedSkill('選んだフォルダーにSKILL.mdが見つかりません。');
    if (isCreatedSkillId(folderName)) return snapshot;
    // Folder names are filesystem labels. Only the installed Skill ID must be portable.
    const { name } = analyzeSkill(Buffer.from(skillFile.content, 'utf8'));
    return {
      ...snapshot,
      skillId: isCreatedSkillId(name) ? name : `skill-${snapshot.digest.slice(0, 12)}`,
    };
  }

  private async readTextSource(
    candidate: SkillCandidate,
    maxTotalBytes: number,
    expectedDirectory?: { dev: bigint; ino: bigint },
  ): Promise<SkillRepairSource> {
    if (!issuedCandidates.has(candidate) || !candidate.valid)
      throw new SkillStoreError('INVALID_SKILL', 'Skill candidate is invalid or was not scanned');
    const snapshot = await readRawSnapshot(candidate, expectedDirectory);
    const files: CreatedSkillFile[] = [];
    let totalBytes = 0;
    for (const file of snapshot.files) {
      const content = file.bytes.toString('utf8');
      if (!Buffer.from(content, 'utf8').equals(file.bytes))
        throw new SkillStoreError('INVALID_SKILL', `Skill file must be UTF-8: ${file.path}`);
      if (containsSkillCredential(content))
        throw new SkillStoreError('INVALID_SKILL', `認証情報を含む可能性があります: ${file.path}`);
      totalBytes += file.bytes.byteLength;
      if (totalBytes > maxTotalBytes)
        throw invalidCreatedSkill(
          `Skillのファイルの合計を${maxTotalBytes / 1024} KiB以下にしてください。`,
        );
      files.push({ path: file.path, content });
    }
    return {
      skillId: candidate.skillId,
      digest: snapshot.digest,
      files,
      warnings: snapshot.warnings,
    };
  }

  async listImported(): Promise<ImportedSkillSummary[]> {
    const imported: ImportedSkillSummary[] = [];
    for (const provider of ['claude', 'agents'] as const) {
      const providerRoot = join(this.rootPath, 'imported', provider);
      for (const skillId of (await readdir(providerRoot)).sort()) {
        if (!SKILL_ID.test(skillId) || skillId.startsWith('.')) continue;
        const manifest = await readExistingManifest(join(providerRoot, skillId));
        if (manifest !== null) imported.push({ provider, skillId, manifest });
      }
    }
    return imported;
  }

  async installBuiltin(skillId: string, content: string, digest: string): Promise<void> {
    if (!BUILTIN_SKILL_IDS.includes(skillId) || !/^[a-f0-9]{64}$/.test(digest))
      throw new SkillStoreError('INVALID_SKILL', 'Builtin skill identity is invalid');
    const builtinRoot = join(this.rootPath, 'builtin');
    const destination = join(builtinRoot, skillId);
    const currentManifest = await readBuiltinManifest(destination);
    if (currentManifest?.digest === digest) return;
    const staging = join(builtinRoot, `.staging-${randomUUID()}`);
    const backup = join(builtinRoot, `.backup-${randomUUID()}`);
    try {
      await mkdir(staging, { recursive: true, mode: 0o700 });
      const skillPath = join(staging, 'SKILL.md');
      const manifestPath = join(staging, 'manifest.json');
      await writeExclusive(skillPath, Buffer.from(content, 'utf8'), false);
      await writeExclusive(
        manifestPath,
        Buffer.from(
          `${JSON.stringify(
            {
              version: 1,
              source: 'builtin',
              digest,
              name: skillId,
              activationMode: 'system',
              replaceable: false,
            },
            null,
            2,
          )}\n`,
          'utf8',
        ),
        false,
      );
      if (process.platform === 'win32')
        await secureWindowsPaths([
          { path: staging, kind: 'directory' },
          { path: skillPath, kind: 'file' },
          { path: manifestPath, kind: 'file' },
        ]);
      await syncDirectoryTree(staging);
      await this.ensureRevisionFromDirectory('builtin', skillId, digest, staging);
      if (currentManifest !== null) await rename(destination, backup);
      await rename(staging, destination);
      await syncDirectory(builtinRoot);
      await rm(backup, { recursive: true, force: true });
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if (await pathExists(backup)) await rename(backup, destination).catch(() => undefined);
      throw error;
    }
  }

  async readCreatedSkillSource(skillId: string, digest: string) {
    await this.resolveSelectable('created', skillId, digest);
    const snapshot = await this.readSelectedSkillSource(this.currentPath('created', skillId));
    if (snapshot.digest !== digest)
      throw new SkillStoreError('SOURCE_CHANGED', 'Skill changed while reading its files');
    return snapshot;
  }

  async assertCreatedSkillNameAvailable(skillId: string): Promise<void> {
    assertSkillId(skillId);
    if (await pathExists(join(this.rootPath, 'created', skillId)))
      throw new SkillStoreError('NAME_EXISTS', 'A created Skill with this name already exists');
  }

  async installCreatedSkill(
    skillId: string,
    files: readonly CreatedSkillFile[],
    beforeCommit?: () => void | Promise<void>,
  ): Promise<SelectableSkill> {
    const validated = this.validateCreatedSkill(skillId, files);
    await this.assertCreatedSkillNameAvailable(skillId);

    const createdRoot = join(this.rootPath, 'created');
    const destination = join(createdRoot, skillId);
    const staging = join(createdRoot, `.staging-${randomUUID()}`);
    let commitCheckFailed = false;
    const checkCommit = async () => {
      try {
        await beforeCommit?.();
      } catch (error) {
        commitCheckFailed = true;
        throw error;
      }
    };
    try {
      await ensurePrivateDirectory(staging);
      await writeCreatedSkillFiles(staging, files);
      await syncDirectoryTree(staging);
      if (beforeCommit !== undefined) await checkCommit();
      await this.ensureRevisionFromDirectory('created', skillId, validated.digest, staging);
      if (beforeCommit !== undefined) await checkCommit();
      await rename(staging, destination);
      await syncDirectory(createdRoot);
      const installed = await this.readSelectableAt('created', skillId, true);
      if (installed === null)
        throw new SkillStoreError('CONFLICT', 'Created Skill could not be read after install');
      return installed;
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if (commitCheckFailed || error instanceof SkillStoreError) throw error;
      throw new SkillStoreError('INVALID_SKILL', 'Skillの検証に失敗しました');
    }
  }

  /**
   * Replaces a created Skill with a complete new package (issue #1637). The version replaced must
   * still be `expectedDigest` at the swap; its on/off and auto-selection settings, read right before
   * the swap, travel to the new version. A journal written before the old folder is moved aside
   * lets `open` finish or undo a swap a crash interrupted, so the Skill is never left missing.
   */
  async replaceCreatedSkill(
    skillId: string,
    expectedDigest: string,
    files: readonly CreatedSkillFile[],
    beforeCommit?: () => void | Promise<void>,
  ): Promise<SelectableSkill> {
    const validated = this.validateCreatedSkill(skillId, files);
    const createdRoot = join(this.rootPath, 'created');
    const destination = join(createdRoot, skillId);
    const current = await this.readSelectableAt('created', skillId, true);
    if (current === null) throw new SkillStoreError('NOT_FOUND', 'Created Skill does not exist');
    if (current.digest !== expectedDigest)
      throw new SkillStoreError('SOURCE_CHANGED', 'Created Skill changed before update');
    const enabledNow = async () => !(await pathExists(join(destination, '.disabled')));
    if (validated.digest === expectedDigest) return { ...current, enabled: await enabledNow() };

    const id = randomUUID();
    const staging = join(createdRoot, `.staging-${id}`);
    const backup = join(createdRoot, `.backup-${id}`);
    const journal = join(createdRoot, `.replace-${id}.json`);
    let commitCheckFailed = false;
    let movedAside = false;
    const checkCommit = async () => {
      try {
        await beforeCommit?.();
      } catch (error) {
        commitCheckFailed = true;
        throw error;
      }
    };
    try {
      await ensurePrivateDirectory(staging);
      await writeCreatedSkillFiles(staging, files);
      await syncDirectoryTree(staging);
      await checkCommit();
      await this.ensureRevisionFromDirectory('created', skillId, validated.digest, staging);
      if ((await digestDirectory(destination)) !== expectedDigest)
        throw new SkillStoreError('SOURCE_CHANGED', 'Created Skill changed before update');
      await checkCommit();
      // The settings are read as late as possible, so a change made while staging is kept.
      for (const marker of ['.disabled', '.auto-allowed'] as const) {
        const bytes = await readFile(join(destination, marker)).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        });
        if (bytes !== null) await writeExclusive(join(staging, marker), bytes);
      }
      await syncDirectory(staging);
      await writeExclusive(
        journal,
        Buffer.from(
          `${JSON.stringify({ version: 1, skillId, backup: `.backup-${id}` }, null, 2)}\n`,
          'utf8',
        ),
      );
      await syncDirectory(createdRoot);
      // Last check right before the swap: a Stop pressed while the settings and journal were being
      // written still keeps the current Skill.
      await checkCommit();
      await rename(destination, backup);
      movedAside = true;
      await rename(staging, destination);
      movedAside = false;
      await syncDirectory(createdRoot);
      await rm(backup, { recursive: true, force: true });
      await rm(journal, { force: true });
      await syncDirectory(createdRoot);
      const updated = await this.readSelectableAt('created', skillId, await enabledNow());
      if (updated === null)
        throw new SkillStoreError('CONFLICT', 'Created Skill could not be read after update');
      return updated;
    } catch (error) {
      if (movedAside && !(await pathExists(destination)))
        await rename(backup, destination).catch(() => undefined);
      if (await pathExists(destination)) await rm(journal, { force: true }).catch(() => undefined);
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if (commitCheckFailed || error instanceof SkillStoreError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
        throw new SkillStoreError(
          'CONFLICT',
          'Created Skill is in use and could not be replaced',
          false,
          'Skillのファイルが使用中のため更新できませんでした。少し待ってからもう一度反映してください。',
        );
      throw new SkillStoreError('CONFLICT', 'Created Skill update could not be committed');
    }
  }

  validateCreatedSkill(
    skillId: string,
    files: readonly CreatedSkillFile[],
  ): CreatedSkillValidation {
    assertSkillId(skillId);
    if (RESERVED_NAMES.has(skillId.toLowerCase()))
      throw invalidCreatedSkill('予約済みの名前と重複するため、別のskillIdを指定してください。');
    if (files.length === 0 || files.length > MAX_FILES)
      throw invalidCreatedSkill(`filesは1件以上${MAX_FILES}件以下にしてください。`);
    const canonical = files.map((file, index) => {
      let path: string;
      try {
        path = normalizeSkillFilePath(file.path);
      } catch {
        throw invalidCreatedSkill(
          `files[${index}].pathを、親フォルダーを参照しない相対パスに直してください。`,
        );
      }
      return { path, bytes: Buffer.from(file.content, 'utf8'), content: file.content, index };
    });
    const seen = new Set<string>();
    let totalBytes = 0;
    for (const file of canonical) {
      const comparisonKey = file.path.toLocaleLowerCase('en-US');
      if (seen.has(comparisonKey))
        throw invalidCreatedSkill(
          `files[${file.index}].pathが重複しています。別のファイル名にしてください。`,
        );
      seen.add(comparisonKey);
      if (file.bytes.byteLength > MAX_FILE_BYTES)
        throw invalidCreatedSkill(`files[${file.index}].contentは1 MiB以下にしてください。`);
      totalBytes += file.bytes.byteLength;
      if (totalBytes > MAX_TOTAL_BYTES)
        throw invalidCreatedSkill('Skillのファイルの合計を8 MiB以下にしてください。');
      if (containsSkillCredential(file.content))
        throw invalidCreatedSkill(
          `files[${file.index}].contentに認証情報の可能性がある行があります。実値を削除してください。`,
        );
    }
    const skillFile = canonical.find(({ path }) => path === 'SKILL.md');
    if (skillFile === undefined) throw invalidCreatedSkill('filesにSKILL.mdを含めてください。');
    const { name, description, compatibility } = analyzeSkill(skillFile.bytes, canonical);
    const blueprint = canonical.find(({ path }) => path === 'team/blueprint.json');
    if (blueprint !== undefined) {
      let parsedBlueprint: unknown;
      try {
        parsedBlueprint = JSON.parse(blueprint.content);
      } catch (error) {
        if (error instanceof SyntaxError)
          throw new SkillStoreError(
            'INVALID_SKILL',
            'Team Blueprint JSON is invalid',
            false,
            formatBlueprintJsonSyntaxError(error),
          );
        throw error;
      }
      try {
        teamBlueprintSchema.parse(parsedBlueprint);
      } catch (error) {
        if (error instanceof z.ZodError)
          throw new SkillStoreError(
            'INVALID_SKILL',
            'Team Blueprint schema is invalid',
            false,
            formatZodIssues(error),
          );
        throw error;
      }
    }
    canonical.sort((left, right) => left.path.localeCompare(right.path));
    const digest = createHash('sha256');
    for (const file of canonical)
      digest.update(file.path).update('\0').update(file.bytes).update('\0');
    return {
      skillId,
      name,
      description,
      kind: blueprint === undefined ? 'chat' : 'team',
      digest: digest.digest('hex'),
      files: canonical.map(({ path }) => path),
      compatibility,
    };
  }

  async previewImport(candidate: SkillCandidate): Promise<SkillImportPreview> {
    if (!issuedCandidates.has(candidate) || !candidate.valid)
      throw new SkillStoreError('INVALID_SKILL', 'Skill candidate is invalid or was not scanned');
    const snapshot = await readSnapshot(candidate);
    const preview = Object.freeze({
      candidate,
      name: snapshot.name,
      description: snapshot.description,
      digest: snapshot.digest,
      files: Object.freeze(snapshot.files.map((file) => file.path)),
      warnings: Object.freeze(snapshot.warnings),
      compatibility: snapshot.compatibility,
    });
    issuedPreviews.add(preview);
    return preview;
  }

  async importSkill(preview: SkillImportPreview): Promise<ImportedSkill> {
    if (!issuedPreviews.has(preview))
      throw new SkillStoreError('INVALID_SKILL', 'Import preview was not issued by this process');
    const snapshot = await readSnapshot(preview.candidate);
    if (
      snapshot.digest !== preview.digest ||
      snapshot.name !== preview.name ||
      snapshot.description !== preview.description
    )
      throw new SkillStoreError('SOURCE_CHANGED', 'Skill source changed after preview');

    const providerRoot = join(this.rootPath, 'imported', preview.candidate.provider);
    const destination = join(providerRoot, preview.candidate.skillId);
    const existing = await readExistingManifest(destination);
    if (existing !== null) {
      if (existing.digest === snapshot.digest)
        return { status: 'already-imported', path: destination, manifest: existing };
      throw new SkillStoreError('CONFLICT', 'A different skill with this name is already imported');
    }

    const staging = join(providerRoot, `.staging-${randomUUID()}`);
    const manifest: SkillManifest = {
      version: 2,
      source: preview.candidate.provider,
      importedAt: new Date().toISOString(),
      digest: snapshot.digest,
      name: snapshot.name,
      description: snapshot.description,
      activationPolicy: 'manual',
      compatibility: snapshot.compatibility,
      enabled: true,
    };
    try {
      await ensurePrivateDirectory(staging);
      for (const file of snapshot.files) {
        const target = safeChild(staging, file.path);
        await ensurePrivateDirectory(dirname(target));
        await writeExclusive(target, file.bytes);
      }
      await writeExclusive(
        join(staging, 'manifest.json'),
        Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
      );
      await syncDirectoryTree(staging);
      await this.ensureRevisionFromDirectory(
        preview.candidate.provider,
        preview.candidate.skillId,
        snapshot.digest,
        staging,
      );
      try {
        await rename(staging, destination);
      } catch (error) {
        const raced = await readExistingManifest(destination);
        if (raced?.digest === snapshot.digest)
          return { status: 'already-imported', path: destination, manifest: raced };
        throw error;
      }
      await syncDirectory(providerRoot);
      return { status: 'imported', path: destination, manifest };
    } catch (error) {
      if (!shouldPreserveContestedPath(error))
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if (error instanceof SkillStoreError) throw error;
      throw new SkillStoreError('CONFLICT', 'Skill import could not be committed atomically');
    }
  }

  async updateSkill(preview: SkillImportPreview): Promise<ImportedSkill> {
    if (!issuedPreviews.has(preview))
      throw new SkillStoreError('INVALID_SKILL', 'Import preview was not issued by this process');
    const snapshot = await readSnapshot(preview.candidate);
    if (snapshot.digest !== preview.digest)
      throw new SkillStoreError('SOURCE_CHANGED', 'Skill source changed after preview');
    const providerRoot = join(this.rootPath, 'imported', preview.candidate.provider);
    const destination = join(providerRoot, preview.candidate.skillId);
    const existing = await readExistingManifest(destination);
    if (existing === null) throw new SkillStoreError('CONFLICT', 'Imported skill does not exist');
    if (existing.digest === snapshot.digest)
      return { status: 'already-imported', path: destination, manifest: existing };

    const staging = join(providerRoot, `.staging-${randomUUID()}`);
    const backup = join(providerRoot, `.backup-${randomUUID()}`);
    const manifest: SkillManifest = {
      version: 2,
      source: preview.candidate.provider,
      importedAt: new Date().toISOString(),
      digest: snapshot.digest,
      name: snapshot.name,
      description: snapshot.description,
      activationPolicy: 'manual',
      compatibility: snapshot.compatibility,
      enabled: existing.enabled,
    };
    try {
      await materializeSkill(staging, snapshot.files, manifest);
      await this.ensureRevisionFromDirectory(
        preview.candidate.provider,
        preview.candidate.skillId,
        snapshot.digest,
        staging,
      );
      await rename(destination, backup);
      try {
        await rename(staging, destination);
      } catch (error) {
        await rename(backup, destination).catch(() => undefined);
        throw error;
      }
      await syncDirectory(providerRoot);
      await rm(backup, { recursive: true, force: true });
      await syncDirectory(providerRoot);
      return { status: 'imported', path: destination, manifest };
    } catch (error) {
      if (!shouldPreserveContestedPath(error))
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if (error instanceof SkillStoreError) throw error;
      throw new SkillStoreError('CONFLICT', 'Skill update could not be committed atomically');
    }
  }

  async setEnabled(provider: SkillProvider, skillId: string, enabled: boolean): Promise<void> {
    assertSkillId(skillId);
    const providerRoot = join(this.rootPath, 'imported', provider);
    const destination = join(providerRoot, skillId);
    const manifest = await readExistingManifest(destination);
    if (manifest === null) throw new SkillStoreError('CONFLICT', 'Imported skill does not exist');
    const temporary = join(destination, `.manifest-${randomUUID()}.tmp`);
    await writeExclusive(
      temporary,
      Buffer.from(`${JSON.stringify({ ...manifest, enabled }, null, 2)}\n`, 'utf8'),
    );
    await rename(temporary, join(destination, 'manifest.json'));
    await syncDirectory(destination);
  }

  async removeImported(provider: SkillProvider, skillId: string): Promise<void> {
    assertSkillId(skillId);
    const providerRoot = join(this.rootPath, 'imported', provider);
    const destination = join(providerRoot, skillId);
    if ((await readExistingManifest(destination)) === null)
      throw new SkillStoreError('CONFLICT', 'Imported skill does not exist');
    const trash = join(providerRoot, `.trash-${randomUUID()}`);
    await rename(destination, trash);
    await syncDirectory(providerRoot);
    await rm(trash, { recursive: true, force: true });
    await syncDirectory(providerRoot);
  }

  async removeCreated(skillId: string, expectedDigest: string): Promise<void> {
    assertSkillId(skillId);
    const current = await this.readSelectableAt('created', skillId, true);
    if (current === null) throw new SkillStoreError('NOT_FOUND', 'Created Skill does not exist');
    if (current.digest !== expectedDigest)
      throw new SkillStoreError('SOURCE_CHANGED', 'Created Skill changed before removal');
    const createdRoot = join(this.rootPath, 'created');
    const destination = join(createdRoot, skillId);
    const trash = join(createdRoot, `.trash-${randomUUID()}`);
    await rename(destination, trash);
    await syncDirectory(createdRoot);
    await rm(trash, { recursive: true, force: true });
    await syncDirectory(createdRoot);
  }

  async setCreatedEnabled(
    skillId: string,
    expectedDigest: string,
    enabled: boolean,
  ): Promise<void> {
    assertSkillId(skillId);
    const current = await this.readSelectableAt('created', skillId, true);
    if (current === null) throw new SkillStoreError('NOT_FOUND', 'Created Skill does not exist');
    if (current.digest !== expectedDigest)
      throw new SkillStoreError('SOURCE_CHANGED', 'Created Skill changed before update');
    const marker = join(this.currentPath('created', skillId), '.disabled');
    if (enabled) await rm(marker, { force: true });
    else if (!(await pathExists(marker)))
      await writeExclusive(marker, Buffer.from('disabled\n', 'utf8'));
    await syncDirectory(this.currentPath('created', skillId));
  }

  async setActivationPolicy(
    source: SkillSource,
    skillId: string,
    expectedDigest: string,
    activationPolicy: SkillActivationPolicy,
  ): Promise<void> {
    if (source === 'builtin')
      throw new SkillStoreError('INVALID_SKILL', 'Builtin Skill activation policy is fixed');
    assertSkillId(skillId);
    const current = await this.readSelectableAt(source, skillId, true);
    if (current === null) throw new SkillStoreError('NOT_FOUND', 'Skill does not exist');
    if (current.digest !== expectedDigest)
      throw new SkillStoreError('SOURCE_CHANGED', 'Skill changed before activation update');
    if (activationPolicy === 'auto-allowed') {
      const autoCount = (await this.listSelectable()).filter(
        (item) =>
          item.activationPolicy === 'auto-allowed' &&
          !(item.source === source && item.skillId === skillId && item.digest === expectedDigest),
      ).length;
      if (autoCount >= 32)
        throw new SkillStoreError('AUTO_SELECTION_LIMIT', 'Too many Skills allow auto-selection');
    }
    const destination = this.currentPath(source, skillId);
    if (source === 'created') {
      const marker = join(destination, '.auto-allowed');
      if (activationPolicy === 'manual') await rm(marker, { force: true });
      else if (!(await pathExists(marker)))
        await writeExclusive(marker, Buffer.from('auto-allowed\n', 'utf8'));
      await syncDirectory(destination);
      return;
    }
    const manifest = await readExistingManifest(destination);
    if (manifest === null) throw new SkillStoreError('CONFLICT', 'Imported Skill is unavailable');
    const temporary = join(destination, `.manifest-${randomUUID()}.tmp`);
    await writeExclusive(
      temporary,
      Buffer.from(`${JSON.stringify({ ...manifest, activationPolicy }, null, 2)}\n`, 'utf8'),
    );
    await rename(temporary, join(destination, 'manifest.json'));
    await syncDirectory(destination);
  }

  async exportCreated(
    skillId: string,
    expectedDigest: string,
    destinationParent: string,
    format: 'original' | 'portable' = 'original',
  ): Promise<string> {
    assertSkillId(skillId);
    const current = await this.readSelectableAt('created', skillId, true);
    if (current === null) throw new SkillStoreError('NOT_FOUND', 'Created Skill does not exist');
    if (current.digest !== expectedDigest)
      throw new SkillStoreError('SOURCE_CHANGED', 'Created Skill changed before export');
    const parent = await realpath(destinationParent);
    const parentItem = await lstat(parent);
    if (!parentItem.isDirectory() || parentItem.isSymbolicLink())
      throw new SkillStoreError('UNSAFE_SOURCE', 'Export destination is unsafe');
    const destination = join(parent, format === 'portable' ? `${skillId}-portable` : skillId);
    if (await pathExists(destination))
      throw new SkillStoreError('EXPORT_EXISTS', 'Export destination already exists');
    await copySafeDirectory(this.currentPath('created', skillId), destination, {
      omit: new Set([
        'manifest.json',
        'revision.json',
        '.disabled',
        '.auto-allowed',
        ...(format === 'portable' ? ['agents/openai.yaml', 'openai.yaml'] : []),
      ]),
      secureDestination: false,
    });
    if (format === 'portable') {
      const skillPath = join(destination, 'SKILL.md');
      const portable = createPortableSkillFile(await readFile(skillPath));
      await rm(skillPath);
      await writeExclusive(skillPath, portable, false);
    }
    await syncDirectoryTree(destination);
    await syncDirectory(parent);
    return destination;
  }

  async listSelectable(): Promise<SelectableSkill[]> {
    const items: SelectableSkill[] = [];
    for (const skillId of ['sprint-coder-product', 'skill-creator'] as const) {
      const builtin = await this.readSelectableAt('builtin', skillId, true);
      if (builtin !== null) items.push(builtin);
    }
    const createdRoot = join(this.rootPath, 'created');
    for (const directory of await readdir(createdRoot, { withFileTypes: true })) {
      if (!directory.isDirectory() || !SKILL_ID.test(directory.name)) continue;
      try {
        const item = await this.readSelectableAt(
          'created',
          directory.name,
          !(await pathExists(join(createdRoot, directory.name, '.disabled'))),
        );
        if (item !== null) items.push(item);
      } catch (error) {
        // A malformed folder placed directly in the store must not hide the other Skills.
        if (
          !(error instanceof SkillStoreError) ||
          (error.code !== 'INVALID_SKILL' &&
            error.code !== 'UNSAFE_SOURCE' &&
            error.code !== 'CONFLICT')
        )
          throw error;
      }
    }
    return items.sort(
      (left, right) =>
        left.kind.localeCompare(right.kind) ||
        left.name.localeCompare(right.name) ||
        left.source.localeCompare(right.source),
    );
  }

  async listCatalogSnapshotEntries(): Promise<SkillCatalogSnapshotEntry[]> {
    const entries: SkillCatalogSnapshotEntry[] = [];
    const capture = async (
      source: SkillSource,
      skillId: string,
      enabled: boolean,
    ): Promise<void> => {
      try {
        const item = await this.readSelectableAt(source, skillId, enabled);
        if (item === null) throw new Error('Skill identity is incomplete');
        entries.push({
          source,
          skillId,
          kind: item.kind,
          digest: item.digest,
          name: item.name,
          description: item.description,
          enabled: item.enabled,
          activationPolicy: item.activationPolicy,
          compatibility: item.compatibility,
          availability: item.enabled ? 'available' : 'disabled',
        });
      } catch {
        entries.push({
          source,
          skillId,
          kind: null,
          digest: null,
          name: skillId,
          description: '',
          enabled: false,
          activationPolicy: 'manual',
          compatibility: portableSkillCompatibility(),
          availability: 'invalid',
        });
      }
    };
    for (const skillId of BUILTIN_SKILL_IDS) await capture('builtin', skillId, true);
    const createdRoot = join(this.rootPath, 'created');
    for (const skillId of (await readdir(createdRoot)).sort()) {
      if (!SKILL_ID.test(skillId) || skillId.startsWith('.')) continue;
      const enabled = !(await pathExists(join(createdRoot, skillId, '.disabled')).catch(
        () => true,
      ));
      await capture('created', skillId, enabled);
    }
    return entries;
  }

  /** User and workspace discovery stay outside the CLI's ambient configuration.
   * Only files in a user-selected, digest-checked package enter the Turn. */
  async nativeCandidates(
    source: SkillProvider,
    roots: readonly string[],
    openCode = false,
  ): Promise<SkillCandidate[]> {
    const found = new Map<string, SkillCandidate>();
    for (const root of new Set(roots)) {
      // Do not follow a workspace's .claude/.agents directory outside the selected tree.
      // The workspace itself may have a canonical alias (e.g. /tmp on macOS).
      // Its skill directory and configuration directory must be real directories.
      const directory = await lstat(root).catch(() => null);
      const config = await lstat(dirname(root)).catch(() => null);
      if (!directory?.isDirectory() || !config?.isDirectory()) continue;
      const base = await realpath(dirname(dirname(root))).catch(() => null);
      if (!base) continue;
      const canonical = join(base, basename(dirname(root)), basename(root));
      if (openCode) {
        for (const entry of await discoverOpenCodeSkills(canonical))
          if (!found.has(entry.skillId)) found.set(entry.skillId, entry);
        continue;
      }
      const entries = await this.scanSources(
        source === 'claude' ? { claudePath: canonical } : { agentsPath: canonical },
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EPERM') return [];
        throw error;
      });
      for (const entry of entries) {
        if (entry.sourceRoot === canonical && entry.valid && !found.has(entry.skillId))
          found.set(entry.skillId, entry);
      }
    }
    return [...found.values()];
  }

  async readNative(
    candidate: SkillCandidate,
    expectedDigest?: string,
    source: Exclude<SkillSource, 'builtin' | 'created'> = candidate.provider,
  ): Promise<ResolvedSkillPackage> {
    if (!issuedCandidates.has(candidate) || !candidate.valid)
      throw new SkillStoreError('INVALID_SKILL', 'Invalid native Skill candidate');
    const snapshot = await readSnapshot(candidate);
    if (expectedDigest !== undefined && expectedDigest !== snapshot.digest)
      throw new SkillStoreError('SOURCE_CHANGED', 'Native Skill changed after selection');
    const file = snapshot.files.find((item) => item.path === 'SKILL.md')!;
    const content = file.bytes.toString('utf8');
    if (
      content.length > MAX_EXECUTABLE_SKILL_CHARACTERS ||
      snapshot.files.some((item) => containsSkillCredential(item.bytes.toString('utf8')))
    )
      throw new SkillStoreError('INVALID_SKILL', 'Native Skill is not eligible for dispatch');
    const runtime =
      source === 'agents'
        ? 'codex'
        : source === 'grok' || source === 'claude'
          ? source
          : 'provider';
    const support = snapshot.compatibility.runtimeSupport[runtime];
    if (
      runtime === 'codex' &&
      (!SKILL_ID.test(snapshot.name) || !isWindowsSafePathSegment(snapshot.name))
    )
      throw new SkillStoreError('INVALID_SKILL', 'Codex Skill name is not a CLI identifier');
    const runtimeName = runtime === 'codex' ? snapshot.name : candidate.skillId;
    const packagePath = this.revisionPath(source, runtimeName, snapshot.digest);
    if (expectedDigest !== undefined) {
      if (support === 'blocked')
        throw new SkillStoreError('INVALID_SKILL', 'Incompatible native Skill');
      const parent = dirname(packagePath);
      await ensurePrivateDirectory(parent);
      if (!(await pathExists(packagePath))) {
        const staging = join(parent, `.staging-${randomUUID()}`);
        try {
          await writePackageFiles(staging, snapshot.files);
          try {
            await rename(staging, packagePath);
          } catch (error) {
            if (!(await pathExists(packagePath))) throw error;
          }
          await syncDirectory(parent);
        } finally {
          await rm(staging, { recursive: true, force: true });
        }
      }
    }
    return {
      source,
      skillId: candidate.skillId,
      kind: 'chat',
      digest: snapshot.digest,
      name: snapshot.name,
      description: snapshot.description,
      enabled: support !== 'blocked',
      activationPolicy: 'manual',
      removable: false,
      exportable: false,
      packagePath,
      content,
      compatibility: {
        ...snapshot.compatibility,
        runtimeSupport: {
          codex: 'blocked',
          claude: 'blocked',
          provider: 'blocked',
          grok: 'blocked',
          [runtime]: support,
        },
      },
    };
  }

  async resolveSelectable(
    source: SkillSource,
    skillId: string,
    digest: string,
  ): Promise<ResolvedSkillPackage> {
    if (source !== 'builtin' && source !== 'created')
      throw new SkillStoreError('INVALID_SKILL', '外部由来Skillは利用できません');
    if (skillId === 'import-skill')
      throw new SkillStoreError('INVALID_SKILL', '廃止済みの予約Skill IDです');
    assertSkillIdForSource(source, skillId);
    if (!/^[a-f0-9]{64}$/.test(digest))
      throw new SkillStoreError('INVALID_SKILL', 'Skill digest is invalid');
    const enabled =
      source === 'builtin'
        ? true
        : source === 'created'
          ? !(await pathExists(join(this.currentPath(source, skillId), '.disabled')))
          : ((await readExistingManifest(this.currentPath(source, skillId)))?.enabled ?? false);
    const current = await this.readSelectableAt(source, skillId, enabled);
    if (current === null || !current.enabled)
      throw new SkillStoreError('INVALID_SKILL', 'Skill is disabled or unavailable');
    if (current.digest !== digest)
      throw new SkillStoreError('SOURCE_CHANGED', 'Skill changed after it was selected');
    const packagePath = this.revisionPath(source, skillId, digest);
    await this.ensureRevisionFromDirectory(
      source,
      skillId,
      digest,
      this.currentPath(source, skillId),
    );
    let content = await readFile(join(packagePath, 'SKILL.md'), 'utf8');
    if (content.length > MAX_EXECUTABLE_SKILL_CHARACTERS)
      throw new SkillStoreError('INVALID_SKILL', 'SKILL.md is too large to execute');
    if (current.kind === 'team') {
      const blueprintText = await readFile(join(packagePath, 'team', 'blueprint.json'), 'utf8');
      const blueprint = teamBlueprintSchema.parse(JSON.parse(blueprintText));
      content = `${content}\n\n## Pinned Team Blueprint\n\n\`\`\`json\n${JSON.stringify(
        blueprint,
        null,
        2,
      )}\n\`\`\`\n`;
      if (content.length > 80_000)
        throw new SkillStoreError('INVALID_SKILL', 'Team Skill context is too large to execute');
    }
    return { ...current, content, packagePath };
  }

  private async readSelectableAt(
    source: SkillSource,
    skillId: string,
    enabled: boolean,
  ): Promise<SelectableSkill | null> {
    const path = this.currentPath(source, skillId);
    try {
      assertSkillIdForSource(source, skillId);
      const item = await lstat(path);
      if (!item.isDirectory() || item.isSymbolicLink())
        throw new SkillStoreError('CONFLICT', 'Skill destination is unsafe');
      const packageFiles = await readCompatibilityFiles(path);
      const skillBytes = await readFile(join(path, 'SKILL.md'));
      const { name, description, compatibility } = analyzeSkill(skillBytes, packageFiles);
      const manifest =
        source === 'claude' || source === 'agents' ? await readExistingManifest(path) : null;
      if (
        manifest !== null &&
        (manifest.name !== name ||
          manifest.description !== description ||
          JSON.stringify(manifest.compatibility) !== JSON.stringify(compatibility))
      )
        throw new SkillStoreError('SOURCE_CHANGED', 'Managed Skill metadata changed identity');
      const digest =
        source === 'builtin'
          ? (await readBuiltinManifest(path))?.digest
          : source === 'created'
            ? await digestDirectory(path)
            : manifest?.digest;
      if (digest === null || digest === undefined) return null;
      const kind = (await pathExists(join(path, 'team', 'blueprint.json'))) ? 'team' : 'chat';
      await this.ensureRevisionFromDirectory(source, skillId, digest, path);
      return {
        source,
        skillId,
        kind,
        digest,
        name,
        description,
        enabled,
        activationPolicy:
          source === 'builtin'
            ? 'manual'
            : source === 'created'
              ? (await pathExists(join(path, '.auto-allowed')))
                ? 'auto-allowed'
                : 'manual'
              : (manifest?.activationPolicy ?? 'manual'),
        compatibility,
        removable: source !== 'builtin',
        exportable: source === 'created',
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private currentPath(source: SkillSource, skillId: string): string {
    if (source === 'builtin' || source === 'created') return join(this.rootPath, source, skillId);
    return join(this.rootPath, 'imported', source, skillId);
  }

  private revisionPath(source: SkillSource, skillId: string, digest: string): string {
    return join(this.rootPath, 'revisions', source, skillId, digest);
  }

  private async ensureRevisionFromDirectory(
    source: SkillSource,
    skillId: string,
    digest: string,
    sourcePath: string,
  ): Promise<void> {
    const skillRoot = join(this.rootPath, 'revisions', source, skillId);
    await ensurePrivateDirectory(skillRoot);
    const destination = this.revisionPath(source, skillId, digest);
    if (await pathExists(destination)) return;
    const staging = join(skillRoot, `.staging-${randomUUID()}`);
    let preserveContestedPath = false;
    try {
      await copySafeDirectory(sourcePath, staging, {
        omit: new Set(['manifest.json', '.disabled', '.auto-allowed']),
      });
      await writeExclusive(
        join(staging, 'revision.json'),
        Buffer.from(
          `${JSON.stringify({ version: 1, source, skillId, digest }, null, 2)}\n`,
          'utf8',
        ),
      );
      await syncDirectoryTree(staging);
      try {
        await rename(staging, destination);
      } catch (error) {
        if (!(await pathExists(destination))) throw error;
      }
      await syncDirectory(skillRoot);
    } catch (error) {
      preserveContestedPath = shouldPreserveContestedPath(error);
      throw error;
    } finally {
      if (!preserveContestedPath)
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function materializeSkill(
  staging: string,
  files: { path: string; bytes: Buffer }[],
  manifest: SkillManifest,
): Promise<void> {
  await writePackageFiles(staging, [
    ...files,
    {
      path: 'manifest.json',
      bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
    },
  ]);
}

async function writePackageFiles(
  staging: string,
  files: readonly { path: string; bytes: Buffer }[],
): Promise<void> {
  const aclPaths: { path: string; kind: 'directory' | 'file' }[] = [];
  await mkdir(staging, { recursive: true, mode: 0o700 });
  aclPaths.push({ path: staging, kind: 'directory' });
  for (const file of files) {
    const target = safeChild(staging, file.path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    aclPaths.push({ path: dirname(target), kind: 'directory' });
    await writeExclusive(target, file.bytes, false);
    aclPaths.push({ path: target, kind: 'file' });
  }
  if (process.platform === 'win32') await secureWindowsPaths(aclPaths);
  await syncDirectoryTree(staging);
}

async function discoverOpenCodeSkills(root: string): Promise<SkillCandidate[]> {
  const found: SkillCandidate[] = [];
  let inspected = 0;
  async function visit(dir: string, depth: number) {
    if (depth > 6 || inspected >= MAX_FILES || (await realpath(dir).catch(() => null)) !== dir)
      return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++inspected > MAX_FILES) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink())
        continue;
      const path = join(dir, entry.name);
      const flat = depth === 0 && entry.isFile() && entry.name.endsWith('.md');
      if (!flat) {
        if (!entry.isDirectory()) continue;
        if (!(await lstat(join(path, 'SKILL.md')).catch(() => null))?.isFile()) {
          await visit(path, depth + 1);
          continue;
        }
      }
      const skillId = flat ? entry.name.slice(0, -3) : entry.name;
      if (
        !SKILL_ID.test(skillId) ||
        !isWindowsSafePathSegment(skillId) ||
        RESERVED_NAMES.has(skillId.toLowerCase())
      )
        continue;
      const candidate: SkillCandidate = Object.freeze({
        provider: 'agents',
        sourceRoot: root,
        sourcePath: path,
        skillId,
        valid: true,
        problems: [],
        openCodeFormat: flat ? 'markdown' : 'directory',
      });
      issuedCandidates.add(candidate);
      found.push(candidate);
    }
  }
  await visit(root, 0);
  return found;
}

async function readSnapshot(candidate: SkillCandidate): Promise<Snapshot> {
  const snapshot = await readRawSnapshot(candidate);
  const skillFile = snapshot.files.find((file) => file.path === 'SKILL.md');
  if (skillFile === undefined) throw new SkillStoreError('INVALID_SKILL', 'SKILL.md is required');
  const { name, description, compatibility } = analyzeSkill(skillFile.bytes, snapshot.files);
  if (RESERVED_NAMES.has(candidate.skillId.toLowerCase()) || RESERVED_NAMES.has(name.toLowerCase()))
    throw new SkillStoreError('INVALID_SKILL', 'Skill name conflicts with a reserved capability');
  return { ...snapshot, name, description, compatibility };
}

async function readRawSnapshot(
  candidate: SkillCandidate,
  expectedDirectory?: { dev: bigint; ino: bigint },
): Promise<Omit<Snapshot, 'name' | 'description' | 'compatibility'>> {
  const canonicalRoot = await realpath(candidate.sourceRoot).catch(() => '');
  const canonicalSource = await realpath(candidate.sourcePath).catch(() => '');
  if (
    canonicalRoot !== candidate.sourceRoot ||
    canonicalSource === '' ||
    canonicalSource !== candidate.sourcePath ||
    (candidate.openCodeFormat
      ? !canonicalSource.startsWith(canonicalRoot + sep)
      : dirname(canonicalSource) !== canonicalRoot) ||
    basename(canonicalSource) !==
      (candidate.openCodeFormat === 'markdown' ? candidate.skillId + '.md' : candidate.skillId)
  )
    throw new SkillStoreError('UNSAFE_SOURCE', 'Skill source escaped or changed identity');
  const sourceStats = await lstat(canonicalSource, { bigint: true });
  const flat = candidate.openCodeFormat === 'markdown';
  if ((flat ? !sourceStats.isFile() : !sourceStats.isDirectory()) || sourceStats.isSymbolicLink())
    throw new SkillStoreError('UNSAFE_SOURCE', 'Skill source must be a real directory');
  if (expectedDirectory !== undefined) assertSkillDirectoryIdentity(expectedDirectory, sourceStats);

  const files: { path: string; bytes: Buffer }[] = [];
  const warnings: string[] = [];
  let totalBytes = 0;
  if (flat) await readOne(canonicalSource, 'SKILL.md');
  else await walk(canonicalSource, '', 0);
  files.sort((left, right) => left.path.localeCompare(right.path));
  const digest = createHash('sha256');
  for (const file of files) {
    digest.update(file.path).update('\0').update(file.bytes).update('\0');
  }
  return { digest: digest.digest('hex'), files, warnings };

  async function walk(directory: string, relativeDirectory: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH)
      throw new SkillStoreError('INVALID_SKILL', 'Skill directory nesting is too deep');
    const directoryBefore = await lstat(directory, { bigint: true });
    if (!directoryBefore.isDirectory() || directoryBefore.isSymbolicLink())
      throw new SkillStoreError('UNSAFE_SOURCE', 'Skill directory changed identity');
    if (depth === 0 && expectedDirectory !== undefined)
      assertSkillDirectoryIdentity(expectedDirectory, directoryBefore);
    for (const name of (await readdir(directory)).sort()) {
      const relativePath = relativeDirectory === '' ? name : `${relativeDirectory}/${name}`;
      if (name.startsWith('.') || SECRET_FILE_NAMES.has(name.toLowerCase())) {
        warnings.push(`Excluded ${relativePath}`);
        continue;
      }
      const absolutePath = safeChild(canonicalSource, relativePath);
      const before = await lstat(absolutePath, { bigint: true });
      if (before.isSymbolicLink() || (!before.isDirectory() && !before.isFile()))
        throw new SkillStoreError('UNSAFE_SOURCE', `Unsupported file type: ${relativePath}`);
      if (before.isDirectory()) {
        await walk(absolutePath, relativePath, depth + 1);
        continue;
      }
      await readOne(absolutePath, relativePath);
    }
    const directoryAfter = await lstat(directory, { bigint: true });
    try {
      assertStableDirectoryIdentity(directoryBefore, directoryBefore, directoryAfter);
    } catch {
      throw new SkillStoreError('SOURCE_CHANGED', 'Skill directory changed identity');
    }
  }
  async function readOne(absolutePath: string, relativePath: string) {
    const before = await lstat(absolutePath, { bigint: true });
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      (await realpath(absolutePath)) !== absolutePath
    )
      throw new SkillStoreError('UNSAFE_SOURCE', 'Skill file identity changed');
    if (files.length >= MAX_FILES)
      throw new SkillStoreError('INVALID_SKILL', 'Skill contains too many files');
    if (before.size > BigInt(MAX_FILE_BYTES))
      throw new SkillStoreError('INVALID_SKILL', `Skill file is too large: ${relativePath}`);
    const handle = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes: Buffer;
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        opened.dev !== before.dev ||
        opened.ino !== before.ino ||
        opened.size > BigInt(MAX_FILE_BYTES)
      )
        throw new SkillStoreError('SOURCE_CHANGED', `Skill file changed: ${relativePath}`);
      bytes = await handle.readFile();
      const after = await handle.stat({ bigint: true });
      const pathAfter = await lstat(absolutePath, { bigint: true });
      try {
        assertStableSingleLinkFile(before, opened, after, pathAfter, bytes);
      } catch (error) {
        if (!(error instanceof UnsafeFileSnapshotError)) throw error;
        throw new SkillStoreError('SOURCE_CHANGED', `Skill file changed: ${relativePath}`);
      }
    } finally {
      await handle.close();
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_BYTES)
      throw new SkillStoreError('INVALID_SKILL', 'Skill exceeds the total size limit');
    files.push({ path: relativePath, bytes });
  }
}

function assertSkillDirectoryIdentity(
  expected: { dev: bigint; ino: bigint },
  observed: { dev: bigint; ino: bigint },
): void {
  try {
    assertStableDirectoryIdentity(expected, expected, observed);
  } catch {
    throw new SkillStoreError('SOURCE_CHANGED', 'Skill source changed identity');
  }
}

function analyzeSkill(
  bytes: Buffer,
  files: readonly { path: string; bytes?: Buffer; content?: string }[] = [],
) {
  try {
    return analyzeSkillPackage(bytes, files);
  } catch (error) {
    if (error instanceof SkillMetadataError) throw invalidCreatedSkill(error.message);
    throw new SkillStoreError(
      'INVALID_SKILL',
      error instanceof Error ? error.message : 'Skill compatibility analysis failed',
    );
  }
}

function invalidCreatedSkill(detail: string): SkillStoreError {
  return new SkillStoreError('INVALID_SKILL', detail, false, detail);
}

async function readCompatibilityFiles(
  packagePath: string,
): Promise<readonly { path: string; bytes?: Buffer }[]> {
  const files: { path: string; bytes?: Buffer }[] = [];
  await walk(packagePath, '', 0);
  return files;

  async function walk(directory: string, relativeDirectory: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH)
      throw new SkillStoreError('INVALID_SKILL', 'Skill compatibility scan is too deep');
    for (const name of (await readdir(directory)).sort()) {
      if (
        name.startsWith('.') ||
        (depth === 0 && (name === 'manifest.json' || name === 'revision.json'))
      )
        continue;
      const relativePath = relativeDirectory === '' ? name : relativeDirectory + '/' + name;
      const absolutePath = safeChild(packagePath, relativePath);
      const item = await lstat(absolutePath);
      if (item.isSymbolicLink() || (!item.isDirectory() && !item.isFile()))
        throw new SkillStoreError('UNSAFE_SOURCE', `Unsafe managed Skill file: ${relativePath}`);
      if (item.isDirectory()) {
        await walk(absolutePath, relativePath, depth + 1);
        continue;
      }
      if (files.length >= MAX_FILES)
        throw new SkillStoreError('INVALID_SKILL', 'Skill compatibility scan has too many files');
      files.push({
        path: relativePath,
        ...(relativePath === 'agents/openai.yaml' ? { bytes: await readFile(absolutePath) } : {}),
      });
    }
  }
}

/** A Skill file path in the form the store keeps it (`./a\b` → `a/b`); throws when unsafe. */
export function canonicalSkillFilePath(path: string): string {
  try {
    return normalizeSkillFilePath(path);
  } catch {
    throw new SkillStoreError(
      'INVALID_SKILL',
      'Skill file path is invalid',
      false,
      `${path} を、親フォルダーを参照しない相対パスに直してください。`,
    );
  }
}

function normalizeSkillFilePath(path: string): string {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\/+/, '');
  const parts = normalized.split('/');
  if (
    normalized === '' ||
    normalized.startsWith('/') ||
    parts.some((part) => part === '' || part === '.' || part === '..') ||
    parts.length > MAX_DEPTH + 1 ||
    parts.some(
      (part) =>
        part.startsWith('.') ||
        SECRET_FILE_NAMES.has(part.toLowerCase()) ||
        !isWindowsSafePathSegment(part),
    )
  )
    throw new SkillStoreError('UNSAFE_SOURCE', 'Skillのファイルパスが安全ではありません');
  return normalized;
}

export function containsSkillCredential(content: string): boolean {
  // A PowerShell assignment that only reads a named environment variable has no embedded value.
  const assignments = content.replace(
    /^[ \t]*\$\w+[ \t]*=[ \t]*\[(?:System\.)?Environment\]::GetEnvironmentVariable\([ \t]*(['"])[a-z_][\w]*\1(?:,[ \t]*(['"])(?:Process|User|Machine)\2)?[ \t]*\)[ \t]*;?[ \t]*\r?$/gimu,
    '',
  );
  if (
    /["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|client[_-]?secret|private[_-]?key|secret[_-]?key)["']?\s*[:=]\s*["']?[^\s"']{8,}/iu.test(
      assignments,
    )
  )
    return true;
  for (const [, scheme, value] of content.matchAll(
    /\bAuthorization\s*:\s*(Bearer|Basic)\s+(\S+)/giu,
  )) {
    const variable = value?.replace(/["'`]$/u, '') ?? '';
    // Allow only a bare environment variable reference in a Bearer example.
    if (scheme?.toLowerCase() !== 'bearer' || !/^\$(?:[a-z_]\w*|\{[a-z_]\w*\})$/iu.test(variable))
      return true;
  }
  return [
    /\bCookie\s*:\s*[^\r\n]{8,}/iu,
    /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/u,
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/u,
    /\bAIza[A-Za-z0-9_-]{35}\b/u,
    /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis):\/\/[^\s/:@]+:[^\s/@]+@/iu,
    /\bsk-[A-Za-z0-9_-]{16,}\b/u,
  ].some((pattern) => pattern.test(content));
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  await ensurePrivateDirectories([path]);
}

async function ensurePrivateDirectories(paths: readonly string[]): Promise<void> {
  const unique = [...new Set(paths)];
  for (const path of unique) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const item = await lstat(path);
    if (!item.isDirectory() || item.isSymbolicLink())
      throw new SkillStoreError('UNSAFE_SOURCE', 'Skill store path must be a real directory');
  }
  if (process.platform === 'win32') {
    try {
      await secureWindowsPaths(unique.map((path) => ({ path, kind: 'directory' as const })));
    } catch {
      throw new SkillStoreError('UNSAFE_SOURCE', 'Skill store directory ACL is unsafe');
    }
  } else for (const path of unique) await chmod(path, 0o700);
}

/** Writes a created Skill's files into a fresh staging folder, each file exactly once. */
async function writeCreatedSkillFiles(
  staging: string,
  files: readonly CreatedSkillFile[],
): Promise<void> {
  const paths = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    const path = normalizeSkillFilePath(file.path);
    if (paths.has(path))
      throw new SkillStoreError('INVALID_SKILL', `Duplicate Skill file: ${path}`);
    paths.add(path);
    const bytes = Buffer.from(file.content, 'utf8');
    if (bytes.byteLength > MAX_FILE_BYTES)
      throw new SkillStoreError('INVALID_SKILL', `Skill file is too large: ${path}`);
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_BYTES)
      throw new SkillStoreError('INVALID_SKILL', 'Skill exceeds the total size limit');
    if (containsSkillCredential(file.content))
      throw new SkillStoreError('INVALID_SKILL', `認証情報を含む可能性があります: ${path}`);
    const target = safeChild(staging, path);
    await ensurePrivateDirectory(dirname(target));
    await writeExclusive(target, bytes);
  }
  if (!paths.has('SKILL.md')) throw new SkillStoreError('INVALID_SKILL', 'SKILL.md is required');
  if (paths.has('team/blueprint.json')) {
    const raw = files.find(
      ({ path }) => normalizeSkillFilePath(path) === 'team/blueprint.json',
    )!.content;
    teamBlueprintSchema.parse(JSON.parse(raw));
  }
}

/**
 * Finishes or undoes a created Skill replacement a crash interrupted (issue #1637). The journal is
 * written before the old folder is moved aside: with the new folder in place the old copy is
 * removed, without it the old copy goes back. A journal that cannot be read is left alone, with
 * whatever it points at, rather than guessed at.
 */
async function recoverCreatedSkillReplacements(rootPath: string): Promise<void> {
  const createdRoot = join(rootPath, 'created');
  for (const name of await readdir(createdRoot)) {
    if (!/^\.replace-[0-9a-f-]{36}\.json$/.test(name)) continue;
    const journal = join(createdRoot, name);
    let record: { skillId?: unknown; backup?: unknown };
    try {
      record = JSON.parse(await readFile(journal, 'utf8')) as typeof record;
    } catch {
      continue;
    }
    const { skillId, backup } = record;
    if (
      typeof skillId !== 'string' ||
      !SKILL_ID.test(skillId) ||
      typeof backup !== 'string' ||
      !/^\.backup-[0-9a-f-]{36}$/.test(backup)
    )
      continue;
    const destination = join(createdRoot, skillId);
    const backupPath = join(createdRoot, backup);
    const backupItem = await lstat(backupPath).catch(() => null);
    if (backupItem !== null && (!backupItem.isDirectory() || backupItem.isSymbolicLink())) continue;
    if (backupItem !== null) {
      if (await pathExists(destination)) await rm(backupPath, { recursive: true, force: true });
      else await rename(backupPath, destination);
    }
    await rm(journal, { force: true });
    await syncDirectory(createdRoot);
  }
}

async function removeOwnedStagingDirectories(rootPath: string): Promise<void> {
  await recoverCreatedSkillReplacements(rootPath);
  const createdRoot = join(rootPath, 'created');
  for (const name of await readdir(createdRoot)) {
    if (!/^\.(?:staging|trash)-[0-9a-f-]{36}$/.test(name)) continue;
    const target = join(createdRoot, name);
    const item = await lstat(target);
    if (item.isDirectory() && !item.isSymbolicLink())
      await rm(target, { recursive: true, force: true });
  }
  const revisionsRoot = join(rootPath, 'revisions');
  for (const source of await readdir(revisionsRoot)) {
    const sourceRoot = join(revisionsRoot, source);
    const sourceItem = await lstat(sourceRoot);
    if (!sourceItem.isDirectory() || sourceItem.isSymbolicLink()) continue;
    for (const skillId of await readdir(sourceRoot)) {
      const skillRoot = join(sourceRoot, skillId);
      const skillItem = await lstat(skillRoot);
      if (!skillItem.isDirectory() || skillItem.isSymbolicLink()) continue;
      for (const name of await readdir(skillRoot)) {
        if (!/^\.staging-[0-9a-f-]{36}$/.test(name)) continue;
        const target = join(skillRoot, name);
        const item = await lstat(target);
        if (item.isDirectory() && !item.isSymbolicLink())
          await rm(target, { recursive: true, force: true });
      }
    }
  }
}

async function writeExclusive(
  path: string,
  bytes: Buffer,
  secureDestination = true,
): Promise<void> {
  const parentPath = dirname(path);
  const parentBefore = await lstat(parentPath, { bigint: true });
  const parentHandle =
    process.platform === 'win32'
      ? undefined
      : await open(parentPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let created = false;
  try {
    const handle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    created = true;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (parentHandle !== undefined) {
      const opened = await parentHandle.stat({ bigint: true });
      const pathAfter = await lstat(parentPath, { bigint: true });
      assertStableDirectoryIdentity(parentBefore, opened, pathAfter);
    }
    await assertMaterializedSingleLinkFile(path, bytes);
    if (process.platform === 'win32' && secureDestination) {
      try {
        await secureWindowsPath(path, 'file');
      } catch {
        throw new SkillStoreError('UNSAFE_SOURCE', 'Skill store file ACL is unsafe');
      }
    } else await chmod(path, 0o600);
    if (parentHandle !== undefined) {
      const opened = await parentHandle.stat({ bigint: true });
      const pathAfter = await lstat(parentPath, { bigint: true });
      assertStableDirectoryIdentity(parentBefore, opened, pathAfter);
    }
    await assertMaterializedSingleLinkFile(path, bytes);
  } catch (error) {
    if (error instanceof SkillStoreError)
      throw created && !error.preserveContestedPath
        ? new SkillStoreError(error.code, error.message, true, error.publicDetail)
        : error;
    throw new SkillStoreError('SOURCE_CHANGED', 'Skill destination changed identity', created);
  } finally {
    await parentHandle?.close();
  }
}

async function readExistingManifest(path: string): Promise<SkillManifest | null> {
  try {
    const item = await lstat(path);
    if (!item.isDirectory() || item.isSymbolicLink())
      throw new SkillStoreError('CONFLICT', 'Import destination is not a safe directory');
    const parsed: unknown = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'));
    const normalized = await normalizeManifest(path, parsed);
    if (normalized === null)
      throw new SkillStoreError('CONFLICT', 'Existing skill manifest is invalid');
    return normalized;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readBuiltinManifest(path: string): Promise<{ digest: string } | null> {
  try {
    const item = await lstat(path);
    if (!item.isDirectory() || item.isSymbolicLink())
      throw new SkillStoreError('CONFLICT', 'Builtin skill destination is unsafe');
    const parsed: unknown = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('digest' in parsed) ||
      typeof parsed.digest !== 'string'
    )
      throw new SkillStoreError('CONFLICT', 'Builtin skill manifest is invalid');
    return { digest: parsed.digest };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function normalizeManifest(path: string, value: unknown): Promise<SkillManifest | null> {
  if (typeof value !== 'object' || value === null) return null;
  const item = value as Record<string, unknown>;
  const commonValid =
    (item.source === 'claude' || item.source === 'agents') &&
    typeof item.importedAt === 'string' &&
    typeof item.digest === 'string' &&
    /^[a-f0-9]{64}$/.test(item.digest) &&
    typeof item.name === 'string' &&
    typeof item.description === 'string' &&
    (item.enabled === undefined || typeof item.enabled === 'boolean');
  if (!commonValid) return null;
  const source = item.source as SkillProvider;
  const importedAt = item.importedAt as string;
  const digest = item.digest as string;
  const name = item.name as string;
  const description = item.description as string;
  const enabled = (item.enabled ?? true) as boolean;
  if (
    item.version === 2 &&
    (item.activationPolicy === 'manual' || item.activationPolicy === 'auto-allowed')
  ) {
    const compatibility = skillCompatibilityReportSchema.safeParse(item.compatibility);
    if (!compatibility.success) return null;
    return {
      version: 2,
      source,
      importedAt,
      digest,
      name,
      description,
      activationPolicy: item.activationPolicy,
      compatibility: compatibility.data,
      enabled,
    };
  }
  if (item.version !== 1 || item.activationMode !== 'manual') return null;
  const skillBytes = await readFile(join(path, 'SKILL.md'));
  const compatibility = analyzeSkill(skillBytes, await readCompatibilityFiles(path)).compatibility;
  const migrated: SkillManifest = {
    version: 2,
    source,
    importedAt,
    digest,
    name,
    description,
    activationPolicy: 'manual',
    compatibility,
    enabled,
  };
  const temporary = join(path, `.manifest-migration-${randomUUID()}.tmp`);
  await writeExclusive(temporary, Buffer.from(`${JSON.stringify(migrated, null, 2)}\n`, 'utf8'));
  await rename(temporary, join(path, 'manifest.json'));
  await syncDirectory(path);
  return migrated;
}

function assertSkillId(skillId: string): void {
  if (!isCreatedSkillId(skillId)) throw new SkillStoreError('INVALID_SKILL', 'Skill id is invalid');
}

function isCreatedSkillId(skillId: string): boolean {
  return (
    SKILL_ID.test(skillId) &&
    isWindowsSafePathSegment(skillId) &&
    !RESERVED_NAMES.has(skillId.toLowerCase())
  );
}

function assertSkillIdForSource(source: SkillSource, skillId: string): void {
  if (!SKILL_ID.test(skillId) || !isWindowsSafePathSegment(skillId))
    throw new SkillStoreError('INVALID_SKILL', 'Skill id is invalid');
  if (source === 'builtin') {
    if (!BUILTIN_SKILL_IDS.includes(skillId))
      throw new SkillStoreError('INVALID_SKILL', 'Builtin Skill id is invalid');
    return;
  }
  if (RESERVED_NAMES.has(skillId.toLowerCase()))
    throw new SkillStoreError('INVALID_SKILL', 'Skill id is reserved');
}

export function isWindowsSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    !/[<>:"/\\|?*]/u.test(segment) &&
    ![...segment].some((character) => character.charCodeAt(0) <= 0x1f) &&
    !/[ .]$/u.test(segment) &&
    !WINDOWS_RESERVED_BASENAMES.test(segment)
  );
}

function safeChild(root: string, child: string): string {
  const resolvedRoot = resolve(root);
  const target = resolve(resolvedRoot, child);
  const relativePath = relative(resolvedRoot, target);
  if (
    relativePath === '' ||
    relativePath === '..' ||
    relativePath.startsWith(`..${sep}`) ||
    resolve(relativePath) === relativePath
  )
    throw new SkillStoreError('UNSAFE_SOURCE', 'Skill path escapes its root');
  return target;
}

async function digestDirectory(root: string): Promise<string> {
  const entries: { path: string; bytes: Buffer }[] = [];
  await collect(root, '', 0);
  const digest = createHash('sha256');
  for (const entry of entries.sort((left, right) => left.path.localeCompare(right.path)))
    digest.update(entry.path).update('\0').update(entry.bytes).update('\0');
  return digest.digest('hex');

  async function collect(
    directory: string,
    relativeDirectory: string,
    depth: number,
  ): Promise<void> {
    if (depth > MAX_DEPTH)
      throw new SkillStoreError('INVALID_SKILL', 'Skill directory nesting is too deep');
    for (const name of (await readdir(directory)).sort()) {
      if (
        name.startsWith('.') ||
        (depth === 0 && (name === 'manifest.json' || name === 'revision.json'))
      )
        continue;
      const relativePath = relativeDirectory === '' ? name : relativeDirectory + '/' + name;
      const absolutePath = safeChild(root, relativePath);
      const item = await lstat(absolutePath);
      if (item.isSymbolicLink() || (!item.isDirectory() && !item.isFile()))
        throw new SkillStoreError('UNSAFE_SOURCE', `Unsupported file type: ${relativePath}`);
      if (item.isDirectory()) {
        await collect(absolutePath, relativePath, depth + 1);
        continue;
      }
      if (entries.length >= MAX_FILES || item.size > MAX_FILE_BYTES)
        throw new SkillStoreError('INVALID_SKILL', 'Skill revision exceeds its limits');
      entries.push({ path: relativePath, bytes: await readFile(absolutePath) });
    }
  }
}

async function copySafeDirectory(
  sourceRoot: string,
  destinationRoot: string,
  options: { omit: ReadonlySet<string>; secureDestination?: boolean },
): Promise<void> {
  const secureDestination = options.secureDestination !== false;
  const aclPaths: { path: string; kind: 'directory' | 'file' }[] = [];
  await mkdir(destinationRoot, { recursive: true, mode: 0o700 });
  if (secureDestination) aclPaths.push({ path: destinationRoot, kind: 'directory' });
  let files = 0;
  let totalBytes = 0;
  await copy(sourceRoot, destinationRoot, '', 0);
  if (process.platform === 'win32' && secureDestination) await secureWindowsPaths(aclPaths);

  async function copy(
    sourceDirectory: string,
    destinationDirectory: string,
    relativeDirectory: string,
    depth: number,
  ): Promise<void> {
    if (depth > MAX_DEPTH)
      throw new SkillStoreError('INVALID_SKILL', 'Skill directory nesting is too deep');
    const sourceDirectoryBefore = await lstat(sourceDirectory, { bigint: true });
    const destinationDirectoryBefore = await lstat(destinationDirectory, { bigint: true });
    if (
      !sourceDirectoryBefore.isDirectory() ||
      sourceDirectoryBefore.isSymbolicLink() ||
      !destinationDirectoryBefore.isDirectory() ||
      destinationDirectoryBefore.isSymbolicLink()
    )
      throw new SkillStoreError('UNSAFE_SOURCE', 'Skill directory changed identity');
    for (const name of (await readdir(sourceDirectory)).sort()) {
      const relativePath = relativeDirectory === '' ? name : relativeDirectory + '/' + name;
      if (name.startsWith('.') || options.omit.has(relativePath)) continue;
      const sourcePath = safeChild(sourceRoot, relativePath);
      const destinationPath = safeChild(destinationRoot, relativePath);
      const before = await lstat(sourcePath, { bigint: true });
      if (before.isSymbolicLink() || (!before.isDirectory() && !before.isFile()))
        throw new SkillStoreError('UNSAFE_SOURCE', `Unsupported file type: ${relativePath}`);
      if (before.isDirectory()) {
        await mkdir(destinationPath, { recursive: true, mode: 0o700 });
        if (secureDestination) aclPaths.push({ path: destinationPath, kind: 'directory' });
        await copy(sourcePath, destinationPath, relativePath, depth + 1);
        continue;
      }
      files += 1;
      totalBytes += Number(before.size);
      if (files > MAX_FILES || before.size > BigInt(MAX_FILE_BYTES) || totalBytes > MAX_TOTAL_BYTES)
        throw new SkillStoreError('INVALID_SKILL', 'Skill revision exceeds its limits');
      const handle = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await handle.stat({ bigint: true });
        if (
          !opened.isFile() ||
          opened.nlink !== 1n ||
          opened.dev !== before.dev ||
          opened.ino !== before.ino ||
          opened.size > BigInt(MAX_FILE_BYTES)
        )
          throw new SkillStoreError('SOURCE_CHANGED', `Skill file changed: ${relativePath}`);
        const bytes = await handle.readFile();
        const after = await handle.stat({ bigint: true });
        const pathAfter = await lstat(sourcePath, { bigint: true });
        try {
          assertStableSingleLinkFile(before, opened, after, pathAfter, bytes);
        } catch (error) {
          if (!(error instanceof UnsafeFileSnapshotError)) throw error;
          throw new SkillStoreError('SOURCE_CHANGED', `Skill file changed: ${relativePath}`);
        }
        await writeExclusive(destinationPath, bytes, false);
        if (secureDestination) aclPaths.push({ path: destinationPath, kind: 'file' });
      } finally {
        await handle.close();
      }
    }
    const sourceDirectoryAfter = await lstat(sourceDirectory, { bigint: true });
    const destinationDirectoryAfter = await lstat(destinationDirectory, { bigint: true });
    try {
      assertStableDirectoryIdentity(
        sourceDirectoryBefore,
        sourceDirectoryBefore,
        sourceDirectoryAfter,
      );
      assertStableDirectoryIdentity(
        destinationDirectoryBefore,
        destinationDirectoryBefore,
        destinationDirectoryAfter,
      );
    } catch {
      throw new SkillStoreError('SOURCE_CHANGED', 'Skill directory changed identity');
    }
  }
}

async function assertMaterializedSingleLinkFile(path: string, expected: Buffer): Promise<void> {
  const before = await lstat(path, { bigint: true });
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat({ bigint: true });
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    const pathAfter = await lstat(path, { bigint: true });
    assertStableSingleLinkFile(before, opened, after, pathAfter, bytes);
    if (!bytes.equals(expected))
      throw new SkillStoreError('SOURCE_CHANGED', 'Materialized Skill file changed');
  } catch (error) {
    if (error instanceof SkillStoreError) throw error;
    throw new SkillStoreError('SOURCE_CHANGED', 'Materialized Skill file changed');
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(path, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectoryTree(root: string): Promise<void> {
  const directories = [root];
  for (let index = 0; index < directories.length; index += 1) {
    const directory = directories[index]!;
    for (const name of await readdir(directory)) {
      const path = join(directory, name);
      if ((await stat(path)).isDirectory()) directories.push(path);
    }
  }
  for (const directory of directories.reverse()) await syncDirectory(directory);
}
