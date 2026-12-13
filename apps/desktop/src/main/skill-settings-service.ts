import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { stringify } from 'yaml';
import {
  skillInstallInputSchema,
  type SkillActivationPolicy,
  type SkillCatalog,
  type SkillCatalogItem,
  type SkillCompatibilityReport,
  type SkillInstallInput,
  type SkillRef,
  type TurnSkillSelection,
} from '@sprint-coder/contracts';
import {
  BUILTIN_SKILL_IDS,
  MAX_EXECUTABLE_SKILL_CHARACTERS,
  SkillStore,
  SkillStoreError,
  type CreatedSkillFile,
  type ResolvedSkillPackage,
  type SkillCatalogSnapshotEntry,
  type SelectableSkill,
} from './skill-store';
import { buildSkillCatalogContext, SkillCatalogContextError } from './skill-catalog-context';
import { analyzeSkillPackage, createPortableSkillFile } from './skill-compatibility';
import { expandSkillArguments } from '../runtime-host/skill-arguments';
import { clipPublicMessage, formatZodIssues } from './zod-issue-message';
import type { LocalSkillRequest } from '../local-skill-request';
import { SKILL_CONFLICT_REASONS } from '../skill-feedback';

type SkillRuntime = 'codex' | 'claude' | 'grok' | 'provider';
export type SkillCli = Exclude<SkillRef['source'], 'builtin' | 'created' | 'agents'> | 'codex';
function nativeSkillSource(cli: SkillCli | 'provider') {
  return cli === 'codex' ? 'agents' : cli === 'provider' ? null : cli;
}
function compatibilityRuntime(cli: SkillCli | 'provider'): SkillRuntime {
  return cli === 'claude' || cli === 'codex' || cli === 'grok' ? cli : 'provider';
}

export type ResolvedTurnSkill = Readonly<{
  selection: TurnSkillSelection;
  name: string;
  description: string;
  content: string;
  packagePath: string;
  activationPolicy: SkillActivationPolicy;
  compatibility: SkillCatalogItem['compatibility'];
}>;

// Match only the package identity and the stated purpose, never instructions or examples in the body.
function matchesLocalSkillPurpose(
  purpose: string,
  skill: Pick<SelectableSkill, 'skillId' | 'name' | 'description'>,
): boolean {
  const identity = (skill.skillId + ' ' + skill.name).toLowerCase();
  const summary = skill.description.split(/[。\n]|トリガー/u, 1)[0] ?? '';
  if (/^(?:実装|開発|コーディング|implementation|coding)$/iu.test(purpose)) {
    // Coding workflows include isolating changes, investigating failures and exercising the result.
    return (
      /\b(?:implement(?:ation)?|worktree|root[-_ ]cause)\b/iu.test(identity) ||
      /(?:^|\s)(?:coding|e2e[-_ ]test)\b/iu.test(identity) ||
      /(?:単一実装|実装(?:する|を進め|を行|し(?:て|ます)|・検証.*実行)|コード(?:修正|を変更|を実装)|\bimplement(?:s|ing)?\s+(?:code|features?)\b)/iu.test(
        summary,
      )
    );
  }
  return (identity + ' ' + summary.toLowerCase()).includes(purpose.toLowerCase());
}

export class SkillSettingsService {
  private store: Promise<SkillStore> | null = null;
  private contextCatalogEntries: readonly SkillCatalogSnapshotEntry[] = [];
  private autoCandidatesByRuntime: Readonly<
    Record<'codex' | 'claude' | 'grok' | 'provider', readonly ResolvedTurnSkill[]>
  > = { codex: [], claude: [], grok: [], provider: [] };
  private activationPolicyMutation: Promise<void> = Promise.resolve();
  private fullAccessCandidatesByRuntime: Readonly<
    Record<SkillRuntime, readonly ResolvedTurnSkill[]>
  > = { codex: [], claude: [], grok: [], provider: [] };

  constructor(
    private readonly input: {
      homePath: string;
      codexHome?: string | undefined;
      claudeHome?: string | undefined;
    },
  ) {}

  async removeCreated(skillId: string, digest: string): Promise<void> {
    await (await this.getStore()).removeCreated(skillId, digest);
    await this.refreshContextCatalog();
  }

  async setCreatedEnabled(skillId: string, digest: string, enabled: boolean): Promise<void> {
    await (await this.getStore()).setCreatedEnabled(skillId, digest, enabled);
    await this.refreshContextCatalog();
  }

  async exportCreated(
    skillId: string,
    digest: string,
    destinationParent: string,
    format: 'original' | 'portable' = 'original',
  ): Promise<string> {
    return (await this.getStore()).exportCreated(skillId, digest, destinationParent, format);
  }

  private nativeRoots(runtime: SkillCli, workspaceRoots: readonly string[]): string[] {
    const home = this.input.homePath;
    if (runtime !== 'codex' && runtime !== 'claude') {
      const roots = {
        opencode: {
          project: ['.opencode', '.agents', '.claude'],
          user: [join(home, '.config', 'opencode'), join(home, '.agents'), join(home, '.claude')],
        },
        antigravity: {
          project: ['.agents', '.agent'],
          user: [
            join(home, '.gemini', 'config'),
            join(home, '.gemini', 'antigravity-cli'),
            join(home, '.gemini', 'antigravity'),
          ],
        },
        cursor: {
          project: ['.cursor', '.agents', '.claude'],
          user: [join(home, '.cursor'), join(home, '.agents'), join(home, '.claude')],
        },
        grok: {
          project: ['.grok', '.agents', '.claude'],
          user: [join(home, '.grok'), join(home, '.agents'), join(home, '.claude')],
        },
      }[runtime];
      return [
        ...workspaceRoots.flatMap((root) => roots.project.map((dir) => join(root, dir, 'skills'))),
        ...roots.user.map((root) => join(root, 'skills')),
      ];
    }
    return runtime === 'claude'
      ? [
          ...workspaceRoots.map((root) => join(root, '.claude', 'skills')),
          join(this.input.claudeHome ?? join(home, '.claude'), 'skills'),
        ]
      : [
          ...workspaceRoots.flatMap((root) => [
            join(root, '.agents', 'skills'),
            join(root, '.codex', 'skills'),
          ]),
          join(home, '.agents', 'skills'),
          join(this.input.codexHome ?? join(home, '.codex'), 'skills'),
        ];
  }

  async listCatalog(
    runtime?: SkillCli | 'provider',
    workspaceRoots: readonly string[] = [],
  ): Promise<SkillCatalog> {
    const store = await this.getStore();
    const selectable = await store.listSelectable();
    if (runtime && runtime !== 'provider') {
      for (const candidate of await store.nativeCandidates(
        runtime === 'claude' ? 'claude' : 'agents',
        this.nativeRoots(runtime, workspaceRoots),
        runtime === 'opencode',
      )) {
        try {
          selectable.push(
            await store.readNative(candidate, undefined, runtime === 'codex' ? 'agents' : runtime),
          );
        } catch (error) {
          if (!(error instanceof SkillStoreError) && !(error instanceof Error && 'code' in error))
            throw error;
        }
      }
    }
    const items = selectable.map(toCatalogItem);
    const revision = createHash('sha256').update(JSON.stringify(items)).digest('hex');
    await this.refreshContextCatalog();
    return { revision, items };
  }

  async refreshContextCatalog(): Promise<void> {
    const store = await this.getStore();
    const selectable = await store.listSelectable();
    const entries = await store.listCatalogSnapshotEntries();
    const approved = selectable.filter(
      (item) => item.enabled && item.activationPolicy === 'auto-allowed',
    );
    if (approved.length > 32)
      throw new SkillSettingsError('INVALID_SKILL', '自動選択候補は最大32件です');
    const additional = selectable.filter(
      (item) => item.enabled && item.kind === 'chat' && item.activationPolicy === 'manual',
    );
    const resolved = await Promise.all(
      [...approved, ...additional].map((item) =>
        store
          .resolveSelectable(item.source, item.skillId, item.digest)
          .then((skill) => ({
            selection: {
              kind: skill.kind,
              ref: { source: skill.source, skillId: skill.skillId, digest: skill.digest },
            },
            name: skill.name,
            description: skill.description,
            content: skill.content,
            packagePath: skill.packagePath,
            activationPolicy: skill.activationPolicy,
            compatibility: skill.compatibility,
          }))
          .catch((error: unknown) => {
            // An unusable manual package must not prevent other Skills from being listed or used.
            if (item.activationPolicy === 'manual' && error instanceof SkillStoreError) return null;
            throw error;
          }),
      ),
    );
    const forRuntime = (runtime: SkillRuntime) =>
      resolved
        .filter((skill) => skill !== null)
        .filter(({ compatibility }) => compatibility.runtimeSupport[runtime] !== 'blocked')
        .slice(0, 32)
        .map((skill) => projectResolvedSkillForRuntime(skill, runtime));
    const byRuntime = {
      codex: forRuntime('codex'),
      claude: forRuntime('claude'),
      grok: forRuntime('grok'),
      provider: forRuntime('provider'),
    };
    this.contextCatalogEntries = entries;
    this.fullAccessCandidatesByRuntime = byRuntime;
    const approvedFor = (runtime: SkillRuntime) =>
      byRuntime[runtime].filter((item) => item.activationPolicy === 'auto-allowed');
    this.autoCandidatesByRuntime = {
      codex: approvedFor('codex'),
      claude: approvedFor('claude'),
      grok: approvedFor('grok'),
      provider: approvedFor('provider'),
    };
  }

  markContextCatalogUnavailable(): void {
    this.autoCandidatesByRuntime = { codex: [], claude: [], grok: [], provider: [] };
    this.fullAccessCandidatesByRuntime = this.autoCandidatesByRuntime;
    this.contextCatalogEntries = BUILTIN_SKILL_IDS.map((skillId) => ({
      source: 'builtin' as const,
      skillId,
      kind: null,
      digest: null,
      name: skillId,
      description: '',
      enabled: false,
      activationPolicy: 'manual' as const,
      compatibility: {
        profile: 'portable' as const,
        runtimeSupport: {
          codex: 'full' as const,
          claude: 'full' as const,
          grok: 'full' as const,
          provider: 'full' as const,
        },
        features: [],
        requestedTools: [],
        warnings: [],
        blockers: [],
        requiresConversion: false,
        nativeModeConsentRequired: false,
      },
      availability: 'invalid' as const,
    }));
  }

  contextCatalogForTurn(
    selections: readonly TurnSkillSelection[],
    includeBuiltinTeamSkill: boolean,
    skills: readonly {
      selection: TurnSkillSelection;
      name: string;
      description: string;
      compatibility?: SkillCompatibilityReport | undefined;
    }[] = [],
    autoCandidates: readonly TurnSkillSelection[] = [],
  ): string {
    if (this.contextCatalogEntries.length === 0)
      throw new SkillSettingsError('NOT_FOUND', 'SkillカタログをTurn開始前に取得できません');
    const effectiveSelections = [...selections];
    if (includeBuiltinTeamSkill) {
      const team = this.contextCatalogEntries.find(
        ({ source, skillId, digest }) =>
          source === 'builtin' && skillId === 'sprint-coder-team' && digest !== null,
      );
      if (team !== undefined && team.digest !== null)
        effectiveSelections.push({
          kind: 'team',
          ref: { source: 'builtin', skillId: team.skillId, digest: team.digest },
        });
    }
    try {
      const nativeEntries: SkillCatalogSnapshotEntry[] = skills.flatMap((skill) => {
        const { source, skillId, digest } = skill.selection.ref;
        if (source === 'builtin' || source === 'created' || !skill.compatibility) return [];
        return [
          {
            source,
            skillId,
            digest,
            kind: skill.selection.kind,
            name: skill.name,
            description: skill.description,
            enabled: true,
            activationPolicy: 'manual',
            availability: 'available',
            compatibility: skill.compatibility,
          },
        ];
      });
      return buildSkillCatalogContext(
        [...this.contextCatalogEntries, ...nativeEntries],
        effectiveSelections,
        autoCandidates,
      );
    } catch (error) {
      if (error instanceof SkillCatalogContextError)
        throw new SkillSettingsError(
          'INVALID_SKILL',
          `Skillカタログの識別情報がTurn上限を超えています（${error.itemCount}件）`,
        );
      throw error;
    }
  }

  async readSkillReference(ref: SkillRef, path: string, offset: number) {
    if (
      ref.source !== 'created' ||
      !path.startsWith('references/') ||
      !path.endsWith('.md') ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      throw new SkillSettingsError(
        'INVALID_SKILL',
        'Skillの参照パスまたは読み取り位置が無効です。',
      );
    const snapshot = await (await this.getStore()).readCreatedSkillSource(ref.skillId, ref.digest);
    // Select by exact package membership. Never resolve a model-supplied path on disk.
    const file = snapshot.files.find((item) => item.path === path);
    if (!file || offset > file.content.length)
      throw new SkillSettingsError(
        'NOT_FOUND',
        '指定された参照資料または読み取り位置が見つかりません。',
      );
    const content = file.content.slice(offset, offset + 12000);
    const end = offset + content.length;
    return {
      skillId: ref.skillId,
      path,
      content,
      nextOffset: end < file.content.length ? end : null,
    };
  }

  async deriveForSprintCoder(
    sourceId: string,
    adapt: (manifest: string, paths: string[]) => Promise<string | null>,
    checkPermission: () => void,
  ): Promise<string> {
    const store = await this.getStore();
    const source = (await store.listSelectable()).find(
      (item) =>
        item.source === 'created' &&
        item.skillId === sourceId &&
        item.enabled &&
        item.kind === 'chat',
    );
    if (!source)
      throw new SkillSettingsError('NOT_FOUND', '指定した有効なChat Skillが見つかりません。');
    const targetId = 'sprintcoder-' + source.skillId;
    await store.assertCreatedSkillNameAvailable(targetId);
    const snapshot = await store.readCreatedSkillSource(source.skillId, source.digest);
    const manifest = snapshot.files.find((file) => file.path === 'SKILL.md')!;
    const metadata = analyzeSkillPackage(Buffer.from(manifest.content));
    checkPermission();
    const output = await adapt(
      manifest.content,
      snapshot.files.map((file) => file.path),
    );
    checkPermission();
    const instructions = output?.trim();
    if (!instructions || instructions.length >= 8192)
      throw new SkillSettingsError(
        'INVALID_SKILL',
        'モデルから派生Skillの完全な手順を取得できませんでした。',
      );
    const frontmatter = {
      ...metadata.frontmatter,
      name: targetId,
      description: 'Sprint Coder向け。' + metadata.description,
    };
    const content = [
      '---',
      stringify(frontmatter, { lineWidth: 0 }).trimEnd(),
      '---',
      '',
      '# ' + targetId,
      '',
      instructions,
      '',
      '## 元Skillの手順',
      '',
      metadata.body.trimStart(),
    ].join('\n');
    if (content.length > MAX_EXECUTABLE_SKILL_CHARACTERS)
      throw new SkillSettingsError(
        'INVALID_SKILL',
        '派生Skillの定義が実行可能な長さを超えています。',
      );
    const files = snapshot.files.map((file) =>
      file.path === 'SKILL.md' ? { path: file.path, content } : file,
    );
    const validation = store.validateCreatedSkill(targetId, files);
    if (validation.compatibility.requiresConversion)
      throw new SkillSettingsError('INVALID_SKILL', '派生SkillをChat Skillとして読み込めません。');
    const installed = await store.installCreatedSkill(targetId, files, async () => {
      await store.resolveSelectable('created', source.skillId, source.digest);
      checkPermission();
    });
    await this.refreshContextCatalog();
    await store.resolveSelectable('created', targetId, installed.digest);
    return targetId;
  }

  async acceptsGithubSkillPackage(skillId: string, files: readonly CreatedSkillFile[]) {
    const store = await this.getStore();
    try {
      const validated = store.validateCreatedSkill(skillId, files);
      return validated.kind === 'chat' && !validated.compatibility.requiresConversion;
    } catch (error) {
      if (
        error instanceof SkillStoreError &&
        (error.code === 'INVALID_SKILL' || error.code === 'UNSAFE_SOURCE')
      )
        return false;
      throw error;
    }
  }

  async installGithubSkill(
    skillId: string,
    files: readonly CreatedSkillFile[],
    beforeCommit: () => void,
  ) {
    const store = await this.getStore();
    const validation = store.validateCreatedSkill(skillId, files);
    if (validation.kind !== 'chat' || validation.compatibility.requiresConversion)
      throw new SkillSettingsError(
        'INVALID_SKILL',
        'このSkillは原文のままChat Skillとして使用できません。',
      );
    beforeCommit();
    const current = (await store.listSelectable()).find(
      (item) => item.source === 'created' && item.skillId === skillId,
    );
    if (current && current.digest === validation.digest) {
      if (!current.enabled)
        throw new SkillSettingsError(
          'INVALID_SKILL',
          '同じSkillは登録済みで、設定で無効になっています。',
        );
      return 'existing' as const;
    }
    await store.installCreatedSkill(skillId, files, beforeCommit);
    await this.refreshContextCatalog();
    return 'installed' as const;
  }

  async importLocalSkills(request: LocalSkillRequest, checkPermission: () => void) {
    checkPermission();
    const store = await this.getStore();
    // A repository must not shadow a user-installed Skill when copying it into the global catalog.
    const candidates = await store.nativeCandidates(
      request.cli === 'claude' ? 'claude' : 'agents',
      this.nativeRoots(request.cli, []),
    );
    const purpose = 'purpose' in request ? request.purpose : undefined;
    const requested =
      'skillIds' in request
        ? request.skillIds
        : 'skillId' in request && request.skillId !== null
          ? [request.skillId]
          : null;
    const targets =
      requested === null
        ? candidates
        : candidates.filter(({ skillId }) => requested.includes(skillId));
    const missing = requested === null ? 0 : requested.length - targets.length;
    if (!targets.length)
      throw new SkillSettingsError('NOT_FOUND', '取り込めるSkillが見つかりませんでした。');
    const existing = new Map(
      (await store.listSelectable())
        .filter((item) => item.source === 'created')
        .map((item) => [item.skillId, item]),
    );
    let added = 0;
    let skipped = missing;
    let unchanged = 0;
    try {
      for (const candidate of targets) {
        checkPermission();
        let matched = purpose === undefined;
        try {
          const { skillId, files } = await store.readNativeImport(candidate);
          const validation = store.validateCreatedSkill(skillId, files);
          if (purpose !== undefined && !matchesLocalSkillPurpose(purpose, validation)) continue;
          matched = true;
          if (
            validation.compatibility.requiresConversion ||
            files.some(
              (file) =>
                file.path === 'SKILL.md' && file.content.length > MAX_EXECUTABLE_SKILL_CHARACTERS,
            )
          )
            throw new SkillSettingsError('INVALID_SKILL', 'このSkillはそのまま取り込めません。');
          const current = existing.get(skillId);
          if (current?.digest === validation.digest && current.enabled) {
            unchanged++;
            continue;
          }
          if (current)
            throw new SkillSettingsError(
              'CONFLICT',
              '同名のSkillがあるため、上書きしませんでした。',
            );
          checkPermission();
          await store.installCreatedSkill(skillId, files, checkPermission);
          added++;
        } catch (error) {
          checkPermission();
          if (
            requested?.length === 1 ||
            !(error instanceof SkillStoreError || error instanceof SkillSettingsError)
          )
            throw error;
          if (matched) skipped++;
        }
      }
    } finally {
      if (added > 0) await this.refreshContextCatalog();
    }
    if (added + skipped + unchanged === 0)
      throw new SkillSettingsError('NOT_FOUND', '用途に合うSkillが見つかりませんでした。');
    return { added, skipped, existing: unchanged };
  }

  async installSkill(
    input: SkillInstallInput,
    beforeCommit?: () => void,
  ): Promise<SkillCatalogItem> {
    const store = await this.getStore();
    const validation = store.validateCreatedSkill(input.skillId, input.files);
    if (validation.kind !== input.kind)
      throw new SkillSettingsError(
        'INVALID_SKILL',
        input.kind === 'team'
          ? 'Team Skillにはteam/blueprint.jsonが必要です'
          : 'Chat SkillへTeam Blueprintを含めることはできません',
      );
    assertSkillCompatibility(validation.compatibility);
    return this.publishSkill(store, input.skillId, input.files, beforeCommit);
  }

  async importFolder(folder: string): Promise<SkillCatalogItem> {
    const store = await this.getStore();
    const { skillId, files } = await store.readSelectedSkillSource(folder);
    assertSkillCompatibility(store.validateCreatedSkill(skillId, files).compatibility);
    return this.publishSkill(store, skillId, files);
  }

  private async publishSkill(
    store: SkillStore,
    skillId: string,
    files: readonly CreatedSkillFile[],
    beforeCommit?: () => void,
  ): Promise<SkillCatalogItem> {
    const installed = await store.installCreatedSkill(skillId, files, beforeCommit);
    await this.refreshContextCatalog();
    return toCatalogItem(installed);
  }

  async resolveSelections(
    selections: readonly TurnSkillSelection[],
    defaultArguments?: string,
    cli: SkillCli | 'provider' = 'provider',
    workspaceRoots: readonly string[] = [],
  ): Promise<ResolvedTurnSkill[]> {
    const runtime = compatibilityRuntime(cli);
    const resolved = await Promise.all(
      selections.map(async (selection) => {
        const store = await this.getStore();
        const { source, skillId, digest } = selection.ref;
        let item: ResolvedSkillPackage;
        if (source !== 'builtin' && source !== 'created') {
          if (cli === 'provider' || source !== nativeSkillSource(cli))
            throw new SkillSettingsError(
              'INVALID_SKILL',
              '選択したモデルのCLIではこのSkillを使用できません',
            );
          const candidates = await store.nativeCandidates(
            source === 'claude' ? 'claude' : 'agents',
            this.nativeRoots(cli, workspaceRoots),
            cli === 'opencode',
          );
          const candidate = candidates.find((entry) => entry.skillId === skillId);
          if (!candidate)
            throw new SkillSettingsError('SOURCE_CHANGED', '選択したCLI Skillが見つかりません');
          item = await store.readNative(candidate, digest, source);
        } else {
          item = await store.resolveSelectable(source, skillId, digest);
        }
        if (item.kind !== selection.kind)
          throw new SkillSettingsError('SOURCE_CHANGED', 'Skillの種類が変更されました');
        if (runtime === 'grok' && item.compatibility.runtimeSupport.grok === 'blocked')
          throw new SkillSettingsError(
            'INVALID_SKILL',
            '選択したRuntimeではこのSkillを使用できません',
          );
        const selectionWithArguments = {
          ...selection,
          ...((selection.arguments ?? defaultArguments) === undefined
            ? {}
            : { arguments: (selection.arguments ?? defaultArguments)!.slice(0, 8_000) }),
        };
        const portableContent =
          item.compatibility.runtimeSupport[runtime] === 'portable'
            ? createPortableSkillFile(Buffer.from(item.content, 'utf8')).toString('utf8')
            : item.content;
        return {
          selection: selectionWithArguments,
          name: item.name,
          description: item.description,
          content: expandSkillArguments(portableContent, selectionWithArguments.arguments),
          packagePath: item.packagePath,
          activationPolicy: item.activationPolicy,
          compatibility: item.compatibility,
        };
      }),
    );
    return resolved;
  }

  async resolveAutoCandidates(
    runtime: 'codex' | 'claude' | 'grok' | 'provider',
  ): Promise<ResolvedTurnSkill[]> {
    await this.refreshContextCatalog();
    return [...this.autoCandidatesByRuntime[runtime]];
  }

  pinnedAutoCandidates(runtime: SkillRuntime, fullAccess = false): ResolvedTurnSkill[] {
    if (fullAccess)
      return this.fullAccessCandidatesByRuntime[runtime].map((item) => ({
        ...item,
        activationPolicy: 'auto-allowed',
      }));
    return [...this.autoCandidatesByRuntime[runtime]];
  }

  async setActivationPolicy(ref: SkillRef, policy: SkillActivationPolicy): Promise<void> {
    if (ref.source !== 'created')
      throw new SkillSettingsError('INVALID_SKILL', '作成済みSkillのみ自動選択を変更できます');
    const operation = this.activationPolicyMutation.then(async () => {
      await (
        await this.getStore()
      ).setActivationPolicy(ref.source, ref.skillId, ref.digest, policy);
      await this.refreshContextCatalog();
    });
    this.activationPolicyMutation = operation.catch(() => undefined);
    await operation;
  }

  // Opening a store cleans orphaned staging directories. All live operations share this handle.
  async getStore(): Promise<SkillStore> {
    this.store ??= SkillStore.open({
      rootPath: join(this.input.homePath, '.sprintcoder', 'skills'),
    }).catch((error: unknown) => {
      this.store = null;
      throw error;
    });
    return this.store;
  }
}

function toCatalogItem(item: SelectableSkill): SkillCatalogItem {
  return {
    ref: {
      skillId: item.skillId,
      source: item.source,
      digest: item.digest,
    },
    kind: item.kind,
    name: item.name,
    description: item.description,
    enabled: item.enabled,
    activationPolicy: item.activationPolicy,
    compatibility: item.compatibility,
    removable: item.removable,
    exportable: item.exportable,
  };
}

function assertSkillCompatibility(compatibility: SkillCompatibilityReport): void {
  if (!compatibility.requiresConversion) return;
  let message =
    'SkillをPortable版に直してください。利用するモデルの専用機能を共通の手順に置き換えてください。';
  if (compatibility.blockers.some((blocker) => blocker.startsWith('未対応のfrontmatter field:')))
    message =
      'SKILL.mdの先頭に未対応の項目があります。versionやauthorなどはmetadataに入れてください。';
  else if (compatibility.features.includes('claude:dynamic-command'))
    message = 'SKILL.mdの動的なコマンド指定を、通常の手順に書き換えてください。';
  else if (compatibility.features.includes('claude:file-reference'))
    message = 'SKILL.mdの@によるファイル参照を、ファイルを読む通常の手順に書き換えてください。';
  throw new SkillSettingsError('INVALID_SKILL', message);
}

export class SkillSettingsError extends Error {
  constructor(
    readonly code:
      | 'NOT_FOUND'
      | 'INVALID_SKILL'
      | 'PREVIEW_EXPIRED'
      | 'PREVIEW_LIMIT'
      | 'SOURCE_CHANGED'
      | 'FORBIDDEN'
      | 'CONFLICT',
    message: string,
  ) {
    super(message);
    this.name = 'SkillSettingsError';
  }
}

export function skillSettingsPublicError(error: unknown): SkillSettingsError {
  if (error instanceof SkillSettingsError) return error;
  if (error instanceof SkillStoreError) {
    if (error.code === 'SOURCE_CHANGED')
      return new SkillSettingsError('SOURCE_CHANGED', '確認後にSkillが変更されました。');
    if (error.code === 'NOT_FOUND')
      return new SkillSettingsError('NOT_FOUND', 'Skillが見つかりません。');
    if (error.code === 'UNSAFE_SOURCE')
      return new SkillSettingsError('FORBIDDEN', 'Skillの保存場所に安全にアクセスできません。');
    if (error.code === 'NAME_EXISTS')
      return new SkillSettingsError('CONFLICT', SKILL_CONFLICT_REASONS.nameExists);
    if (error.code === 'AUTO_SELECTION_LIMIT')
      return new SkillSettingsError('CONFLICT', SKILL_CONFLICT_REASONS.autoSelectionLimit);
    if (error.code === 'EXPORT_EXISTS')
      return new SkillSettingsError('CONFLICT', SKILL_CONFLICT_REASONS.exportExists);
    if (error.code === 'CONFLICT')
      return new SkillSettingsError(
        'CONFLICT',
        '現在の状態ではSkillの操作を完了できませんでした。',
      );
    if (error.code === 'INVALID_SKILL' && error.publicDetail !== undefined)
      return new SkillSettingsError('INVALID_SKILL', clipPublicMessage(error.publicDetail));
    return new SkillSettingsError('INVALID_SKILL', 'Skillを安全に読み込めません');
  }
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === 'EACCES' || code === 'EPERM')
    return new SkillSettingsError('FORBIDDEN', 'Skillを操作する権限がありません。');
  return new SkillSettingsError('INVALID_SKILL', 'Skillの読み込みに失敗しました');
}

export async function installSkillWithPublicError(
  service: Pick<SkillSettingsService, 'installSkill'>,
  input: unknown,
  beforeCommit?: () => void,
): Promise<SkillCatalogItem> {
  try {
    return await service.installSkill(skillInstallInputSchema.parse(input), beforeCommit);
  } catch (error) {
    if (error instanceof z.ZodError)
      throw new SkillSettingsError('INVALID_SKILL', formatZodIssues(error));
    throw skillSettingsPublicError(error);
  }
}

function projectResolvedSkillForRuntime(
  skill: ResolvedTurnSkill,
  runtime: 'codex' | 'claude' | 'grok' | 'provider',
): ResolvedTurnSkill {
  if (skill.compatibility.runtimeSupport[runtime] !== 'portable') return skill;
  return {
    ...skill,
    content: createPortableSkillFile(Buffer.from(skill.content, 'utf8')).toString('utf8'),
  };
}
