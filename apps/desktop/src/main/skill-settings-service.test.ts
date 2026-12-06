import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSkillDraftWithPublicError, SkillSettingsService } from './skill-settings-service';

const roots: string[] = [];

async function home(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'sprint-coder-skill-settings-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('rejects incompatible or conflicting Skill drafts before displaying them for review', async () => {
  const service = new SkillSettingsService({ homePath: await home() });
  const input = (extraFields: string, body: string) => ({
    kind: 'chat' as const,
    skillId: 'review-helper',
    files: [
      {
        path: 'SKILL.md',
        content: `---\nname: Review\ndescription: Review files\n${extraFields}---\n${body}`,
      },
    ],
  });
  await expect(service.createDraft(input('version: one\n', 'Review files.'))).rejects.toThrow(
    '先頭に未対応の項目',
  );
  await expect(service.createDraft(input('', 'Review @guide.md.'))).rejects.toThrow('ファイル参照');
  expect(await service.listDrafts()).toEqual([]);

  // Named arguments are supported today. Markdown examples do not require conversion.
  const valid = input(
    '',
    'Review $1. For TypeScript examples use `@types/node`.\n\n> @param sample',
  );
  const draft = await service.createDraft(valid);
  expect(await service.listDrafts()).toEqual([draft]);
  const installed = await service.installDraft(draft.id, draft.digest);
  expect(installed.ref.digest).toBe(draft.digest);
  await expect(service.createDraft(valid)).rejects.toMatchObject({ code: 'NAME_EXISTS' });
  expect(await service.listDrafts()).toEqual([]);
});

it('enforces the persisted draft limit before listing and across simultaneous creates', async () => {
  const root = await home();
  const service = new SkillSettingsService({ homePath: root });
  const input = {
    kind: 'chat' as const,
    skillId: 'review-helper',
    files: [
      { path: 'SKILL.md', content: '---\nname: Review\ndescription: Review files\n---\nReview.' },
    ],
  };
  for (let index = 0; index < 63; index++) await service.createDraft(input);

  const reopened = new SkillSettingsService({ homePath: root });
  const results = await Promise.allSettled([
    reopened.createDraft(input),
    reopened.createDraft(input),
  ]);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(results).toContainEqual({
    status: 'rejected',
    reason: expect.objectContaining({ code: 'PREVIEW_LIMIT' }),
  });

  const atLimit = new SkillSettingsService({ homePath: root });
  await expect(createSkillDraftWithPublicError(atLimit, input)).rejects.toMatchObject({
    code: 'PREVIEW_LIMIT',
    message: 'Skill Draft数の上限に達しました',
  });
  const drafts = await atLimit.listDrafts();
  expect(drafts).toHaveLength(64);
  await atLimit.discardDraft(drafts[0]!.id);
  await atLimit.createDraft(input);
  expect(await atLimit.listDrafts()).toHaveLength(64);
});

describe('approved Skill Draft installation', () => {
  const input = {
    kind: 'chat' as const,
    skillId: 'review-helper',
    files: [
      {
        path: 'SKILL.md',
        content: '---\nname: Review\ndescription: Review changes.\n---\nCheck the tests.',
      },
    ],
  };

  it('loads review metadata from the verified content and binds the destination Skill ID', async () => {
    const root = await home();
    const service = new SkillSettingsService({ homePath: root });
    const draft = await service.createDraft(input);
    const path = join(root, '.sprintcoder', 'skills', 'drafts', draft.id, 'draft.json');
    await writeFile(path, JSON.stringify({ ...draft, name: 'Replacement name' }));
    const shown = await service.loadDraftForInstall(draft.id, draft.digest);
    expect(shown).toMatchObject({
      id: draft.id,
      skillId: input.skillId,
      name: 'Review',
      digest: draft.digest,
    });
    await writeFile(path, JSON.stringify({ ...draft, skillId: 'different-skill' }));
    const stillApproved = vi.fn();
    await expect(
      service.installDraft(shown.id, shown.digest, stillApproved, shown.skillId),
    ).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    expect((await service.listCatalog()).items).toEqual([]);
  });

  it('checks the live authorization at the final catalog commit and leaves the Draft on refusal', async () => {
    const service = new SkillSettingsService({ homePath: await home() });
    const draft = await service.createDraft(input);
    const staleApproval = new Error('Expired synthetic approval');
    const beforeCommit = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw staleApproval;
      });

    await expect(
      service.installDraft(draft.id, draft.digest, beforeCommit, draft.skillId),
    ).rejects.toBe(staleApproval);
    expect(beforeCommit).toHaveBeenCalledTimes(3);
    expect(await service.listDrafts()).toEqual([draft]);
    expect((await service.listCatalog()).items).toEqual([]);
    await expect(service.installDraft(draft.id, draft.digest)).resolves.toMatchObject({
      ref: { skillId: draft.skillId, digest: draft.digest },
    });
  });

  it('serializes a manual discard with an approved install for the same persisted Draft', async () => {
    const root = await home();
    const service = new SkillSettingsService({ homePath: root });
    const draft = await service.createDraft(input);
    const manual = new SkillSettingsService({ homePath: root });
    const manualStore = await manual.getStore();
    const remove = manualStore.removeCreatedDraft.bind(manualStore);
    let signalEntered!: () => void;
    let releaseRemove!: () => void;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseRemove = resolve;
    });
    vi.spyOn(manualStore, 'removeCreatedDraft').mockImplementationOnce(async (draftId) => {
      signalEntered();
      await release;
      return remove(draftId);
    });
    const discard = manual.discardDraft(draft.id);
    await entered;
    const beforeCommit = vi.fn();
    const install = service.installDraft(draft.id, draft.digest, beforeCommit, draft.skillId);
    const rejected = expect(install).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      expect(beforeCommit).not.toHaveBeenCalled();
    } finally {
      releaseRemove();
    }
    await discard;
    await rejected;
    expect((await service.listCatalog()).items).toEqual([]);
  });
});

describe('local folder Skill import', () => {
  const skill = '---\nname: Review\ndescription: Review files\n---\nReview.';

  it.each([
    ['レビュー手順', 'review-helper', /^review-helper$/u],
    ['Review tools', 'レビュー手順', /^skill-[a-f0-9]{12}$/u],
  ] as const)(
    'accepts the selected folder %s under a portable Skill ID',
    async (directory, name, id) => {
      const root = await home();
      const folder = join(root, directory);
      await mkdir(folder);
      await writeFile(join(folder, 'SKILL.md'), skill.replace('name: Review', `name: ${name}`));
      await writeFile(join(folder, '参考資料.md'), 'Sample guidance');
      const service = new SkillSettingsService({ homePath: root });
      const draft = await service.importDraftFromFolder(folder);
      expect(draft.skillId).toMatch(id);
      expect(draft.name).toBe(name);
      expect(draft.files).toContainEqual({ path: '参考資料.md', content: 'Sample guidance' });
      expect((await service.listCatalog()).items).toEqual([]);

      const installed = await service.installDraft(draft.id, draft.digest);
      expect(installed.ref).toMatchObject({ skillId: draft.skillId, digest: draft.digest });
    },
  );

  it('reports a missing root Skill file before walking an unrelated folder', async () => {
    const root = await home();
    const folder = join(root, 'selected-folder');
    await mkdir(folder);
    await writeFile(join(folder, 'unrelated.txt'), Buffer.alloc(1024 * 1024 + 1));
    const service = new SkillSettingsService({ homePath: root });
    await expect(service.importDraftFromFolder(folder)).rejects.toThrow('SKILL.mdが見つかりません');
    expect(await service.listDrafts()).toEqual([]);
  });

  it('saves a reviewable snapshot and installs only its confirmed contents once', async () => {
    const root = await home();
    const folder = join(root, 'review');
    await mkdir(join(folder, 'references'), { recursive: true });
    await writeFile(join(folder, 'SKILL.md'), skill);
    await writeFile(join(folder, 'references', 'guide.md'), 'Original guide');
    await writeFile(join(root, 'outside.md'), 'Outside the selected folder');
    const service = new SkillSettingsService({ homePath: root });
    const draft = await service.importDraftFromFolder(folder);

    expect(draft.compatibility?.requiresConversion).toBe(false);
    expect(draft.files).toEqual([
      { path: 'references/guide.md', content: 'Original guide' },
      { path: 'SKILL.md', content: skill },
    ]);
    expect((await service.listCatalog()).items).toEqual([]);
    const reopened = new SkillSettingsService({ homePath: root });
    expect(await reopened.listDrafts()).toEqual([draft]);
    await expect(reopened.installDraft(draft.id, 'a'.repeat(64))).rejects.toMatchObject({
      code: 'SOURCE_CHANGED',
    });
    await writeFile(join(folder, 'references', 'guide.md'), 'Unconfirmed change');
    const installed = await reopened.installDraft(draft.id, draft.digest);
    expect(installed.ref.digest).toBe(draft.digest);
    expect(
      await readFile(
        join(root, '.sprintcoder', 'skills', 'created', 'review', 'references', 'guide.md'),
        'utf8',
      ),
    ).toBe('Original guide');
    expect((await reopened.listCatalog()).items).toHaveLength(1);
    await expect(reopened.installDraft(draft.id, draft.digest)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(reopened.importDraftFromFolder(folder)).rejects.toMatchObject({
      code: 'NAME_EXISTS',
    });
  });

  it('keeps a native Claude folder as a review-only draft that can be discarded', async () => {
    const root = await home();
    const folder = join(root, 'claude-review');
    await mkdir(folder);
    await writeFile(join(folder, 'guide.md'), 'Review guide');
    await writeFile(join(folder, 'SKILL.md'), `${skill}\nRead @guide.md.`);
    const service = new SkillSettingsService({ homePath: root });
    const draft = await service.importDraftFromFolder(folder);

    const reopened = new SkillSettingsService({ homePath: root });
    expect((await reopened.listDrafts())[0]?.compatibility).toMatchObject({
      requiresConversion: true,
      features: expect.arrayContaining(['claude:file-reference']),
      warnings: expect.arrayContaining([expect.stringContaining('@によるファイル参照')]),
    });
    await expect(reopened.installDraft(draft.id, draft.digest)).rejects.toMatchObject({
      code: 'INVALID_SKILL',
    });
    expect((await reopened.listCatalog()).items).toEqual([]);
    await reopened.discardDraft(draft.id);
    expect(await reopened.listDrafts()).toEqual([]);
  });

  it('rejects a missing manifest, an oversized file, credentials and links without creating drafts', async () => {
    const root = await home();
    const folder = join(root, 'review');
    await mkdir(folder);
    const service = new SkillSettingsService({ homePath: root });
    await expect(service.importDraftFromFolder(folder)).rejects.toMatchObject({
      code: 'INVALID_SKILL',
    });
    await writeFile(join(folder, 'SKILL.md'), skill);
    const reference = join(folder, 'guide.md');
    await writeFile(reference, Buffer.alloc(1024 * 1024 + 1, 'a'));
    await expect(service.importDraftFromFolder(folder)).rejects.toMatchObject({
      code: 'INVALID_SKILL',
    });
    await writeFile(
      reference,
      '-----BEGIN PRIVATE KEY-----\nsynthetic fixture\n-----END PRIVATE KEY-----',
    );
    await expect(service.importDraftFromFolder(folder)).rejects.toMatchObject({
      code: 'INVALID_SKILL',
    });
    await rm(reference);
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'outside.md'), 'Outside the selected folder');
    await symlink(
      outside,
      join(folder, 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await expect(service.importDraftFromFolder(folder)).rejects.toMatchObject({
      code: 'UNSAFE_SOURCE',
    });
    expect(await service.listDrafts()).toEqual([]);
  });

  it('refuses to install a stored draft whose file contents changed after review', async () => {
    const root = await home();
    const folder = join(root, 'review');
    await mkdir(folder);
    await writeFile(join(folder, 'SKILL.md'), skill);
    const service = new SkillSettingsService({ homePath: root });
    const draft = await service.importDraftFromFolder(folder);
    await writeFile(
      join(root, '.sprintcoder', 'skills', 'drafts', draft.id, 'draft.json'),
      JSON.stringify({ ...draft, files: [{ path: 'SKILL.md', content: `${skill}\nChanged.` }] }),
    );
    await expect(service.installDraft(draft.id, draft.digest)).rejects.toMatchObject({
      code: 'SOURCE_CHANGED',
    });
    expect((await service.listCatalog()).items).toEqual([]);
  });

  it('refuses to install through redirected draft storage or a linked file', async () => {
    const root = await home();
    const folder = join(root, 'review');
    await mkdir(folder);
    await writeFile(join(folder, 'SKILL.md'), skill);
    const service = new SkillSettingsService({ homePath: root });
    const draft = await service.importDraftFromFolder(folder);
    const draftsRoot = join(root, '.sprintcoder', 'skills', 'drafts');
    const outside = join(root, 'outside');
    await rename(draftsRoot, outside);
    await symlink(outside, draftsRoot, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(service.installDraft(draft.id, draft.digest)).rejects.toMatchObject({
      code: 'UNSAFE_SOURCE',
    });
    await rm(draftsRoot);
    await rename(outside, draftsRoot);
    const json = join(draftsRoot, draft.id, 'draft.json');
    const externalFile = join(root, 'external-draft.json');
    await rename(json, externalFile);
    await link(externalFile, json);
    await expect(service.installDraft(draft.id, draft.digest)).rejects.toMatchObject({
      code: 'UNSAFE_SOURCE',
    });
    expect((await service.listCatalog()).items).toEqual([]);
  });

  it('allows the same confirmed install to finish cleanup after an interrupted attempt', async () => {
    const root = await home();
    const folder = join(root, 'review');
    await mkdir(folder);
    await writeFile(join(folder, 'SKILL.md'), skill);
    const service = new SkillSettingsService({ homePath: root });
    const draft = await service.importDraftFromFolder(folder);
    const store = await service.getStore();
    const remove = vi
      .spyOn(store, 'removeCreatedDraft')
      .mockRejectedValueOnce(new Error('Temporary cleanup failure'));
    try {
      await expect(service.installDraft(draft.id, draft.digest)).rejects.toThrow(
        'Temporary cleanup failure',
      );
      expect((await service.listCatalog()).items).toHaveLength(1);
      expect(await service.listDrafts()).toEqual([draft]);
      await expect(service.installDraft(draft.id, draft.digest)).resolves.toMatchObject({
        ref: { digest: draft.digest },
      });
      expect(await service.listDrafts()).toEqual([]);
      expect((await service.listCatalog()).items).toHaveLength(1);
    } finally {
      remove.mockRestore();
    }
  });
});

describe('Skill activation source boundary', () => {
  it.each(['agents', 'claude', 'builtin'] as const)(
    'rejects activation changes for %s before opening or creating a Skill Store',
    async (source) => {
      const root = await home();
      const service = new SkillSettingsService({ homePath: root });
      await expect(
        service.setActivationPolicy(
          { source, skillId: 'legacy', digest: 'a'.repeat(64) },
          'auto-allowed',
        ),
      ).rejects.toMatchObject({ code: 'INVALID_SKILL' });
      await expect(lstat(join(root, '.sprintcoder'))).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );
});

describe('CLI Skill and Sprint Coder Skill selection', () => {
  it('loads flat and grouped OpenCode Skills without including sibling files', async () => {
    const root = await home();
    const dir = join(root, '.config', 'opencode', 'skills');
    await mkdir(join(dir, 'group', 'nested'), { recursive: true });
    for (const file of ['flat.md', 'group/nested/SKILL.md'])
      await writeFile(join(dir, file), '---\nname: Review\ndescription: Review\n---\nInstructions');
    const service = new SkillSettingsService({ homePath: root });
    const picks = (await service.listCatalog('opencode')).items.map(({ ref, kind }) => ({
      ref,
      kind,
    }));
    expect(picks.map(({ ref }) => ref.skillId).sort()).toEqual(['flat', 'nested']);
    expect(await service.resolveSelections(picks, undefined, 'opencode')).toHaveLength(2);
  });
  it.each([
    ['opencode', '.opencode'],
    ['antigravity', '.agents'],
    ['grok', '.grok'],
    ['cursor', '.cursor'],
  ] as const)('selects and pins both sources for %s', async (cli, directory) => {
    const root = await home();
    const workspace = join(root, 'workspace');
    const native = join(workspace, directory, 'skills', 'review');
    await mkdir(native, { recursive: true });
    const content = '---\nname: review\ndescription: Review a change\n---\n';
    await writeFile(join(native, 'SKILL.md'), content + 'CLI instructions');
    const service = new SkillSettingsService({ homePath: root });
    await service.installGithubSkill(
      'review',
      [{ path: 'SKILL.md', content: content + 'Sprint Coder instructions' }],
      () => {},
    );
    const catalog = await service.listCatalog(cli, [workspace]);
    const selections = catalog.items
      .filter(({ ref }) => ref.skillId === 'review')
      .map(({ ref, kind }) => ({ ref, kind }));
    expect(selections.map(({ ref }) => ref.source)).toEqual(['created', cli]);
    const result = await service.resolveSelections(selections, undefined, cli, [workspace]);
    expect(result.map(({ content }) => content)).toEqual([
      expect.stringContaining('Sprint Coder instructions'),
      expect.stringContaining('CLI instructions'),
    ]);
    await expect(
      service.resolveSelections(selections, undefined, 'provider', [workspace]),
    ).rejects.toMatchObject({ code: 'INVALID_SKILL' });
    await writeFile(join(native, 'SKILL.md'), content + 'changed');
    await expect(
      service.resolveSelections(selections, undefined, cli, [workspace]),
    ).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
  });
});
describe('GitHub Skill installation', () => {
  it('publishes an adapted sibling with its references, preserving the source and requiring no draft', async () => {
    const service = new SkillSettingsService({ homePath: await home() });
    const files = [
      {
        path: 'SKILL.md',
        content:
          '---\nname: example\ndescription: Example skill\n---\nRead [steps](references/steps.md).',
      },
      { path: 'references/steps.md', content: 'Use the selected workspace.' },
    ];
    const check = () => {};
    await service.installGithubSkill('example', files, check);
    const original = (await service.listCatalog()).items.find(
      (item) => item.ref.skillId === 'example',
    )!;
    const adapt = vi.fn(async () => 'Use the Sprint Coder workspace for the task.');
    expect(await service.deriveForSprintCoder('example', adapt, check)).toBe('sprintcoder-example');
    expect(adapt).toHaveBeenCalledWith(
      files[0]!.content,
      expect.arrayContaining(['references/steps.md']),
    );
    const items = (await service.listCatalog()).items;
    expect(items.find((item) => item.ref.skillId === 'example')?.ref).toEqual(original.ref);
    const sibling = items.find((item) => item.ref.skillId === 'sprintcoder-example')!;
    expect(sibling.enabled).toBe(true);
    const copy = await (
      await service.getStore()
    ).readCreatedSkillSource(sibling.ref.skillId, sibling.ref.digest);
    await expect(
      service.readSkillReference(sibling.ref, 'references/steps.md', 0),
    ).resolves.toMatchObject({ content: 'Use the selected workspace.', nextOffset: null });
    await expect(
      service.readSkillReference(sibling.ref, 'references/../../other.md', 0),
    ).rejects.toThrow();
    expect(copy.files).toContainEqual(files[1]);
    expect(copy.files.find((file) => file.path === 'SKILL.md')?.content).toContain(
      'Use the Sprint Coder workspace',
    );
    await expect(service.deriveForSprintCoder('example', adapt, check)).rejects.toThrow();
    expect(await service.listDrafts()).toHaveLength(0);
  });
  it('does not publish a package if the grant expires during staging', async () => {
    const root = await home();
    const service = new SkillSettingsService({ homePath: root });
    const files = [
      { path: 'SKILL.md', content: '---\nname: example\ndescription: example skill\n---\nExample' },
    ];
    let checks = 0;
    await expect(
      service.installGithubSkill('example', files, () => {
        if (++checks > 1) throw new Error('revoked');
      }),
    ).rejects.toThrow();
    await expect(
      lstat(join(root, '.sprintcoder', 'skills', 'created', 'example')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('installs the original GitHub package once and keeps an existing different version', async () => {
    const root = await home();
    const service = new SkillSettingsService({ homePath: root });
    const files = [
      {
        path: 'SKILL.md',
        content:
          '---\r\nname: example\r\ndescription: example skill\r\n---\r\nUse the exact text.\r\n',
      },
      { path: 'LICENSE.txt', content: 'License\r\n' },
      { path: 'references/manifest.json', content: '{"source":true}\n' },
    ];
    const check = () => {};
    await expect(service.installGithubSkill('example', files, check)).resolves.toBe('installed');
    expect(
      service.pinnedAutoCandidates('provider', true).map((item) => item.selection.ref.skillId),
    ).toContain('example');
    expect(
      service.pinnedAutoCandidates('provider').map((item) => item.selection.ref.skillId),
    ).not.toContain('example');
    const skillPath = join(root, '.sprintcoder', 'skills', 'created', 'example', 'SKILL.md');
    expect(await readFile(skillPath, 'utf8')).toBe(files[0]!.content);
    const installed = (await service.listCatalog()).items.find(
      (item) => item.ref.skillId === 'example',
    )!;
    const revisionRoot = join(
      root,
      '.sprintcoder',
      'skills',
      'revisions',
      'created',
      'example',
      installed.ref.digest,
    );
    expect(await readFile(join(revisionRoot, 'references', 'manifest.json'), 'utf8')).toBe(
      files[2]!.content,
    );
    await expect(service.installGithubSkill('example', files, check)).resolves.toBe('existing');
    await expect(
      service.installGithubSkill(
        'example',
        [{ ...files[0]!, content: files[0]!.content + 'changed' }],
        check,
      ),
    ).rejects.toThrow();
    expect(await readFile(skillPath, 'utf8')).toBe(files[0]!.content);
  });
});

describe.skipIf(process.platform === 'win32')('SkillSettingsService', () => {
  it('projects Claude metadata to portable Grok Skills for manual and automatic selection', async () => {
    const service = new SkillSettingsService({ homePath: await home() });
    const draft = await service.createDraft({
      kind: 'chat',
      skillId: 'portable-grok',
      files: [
        {
          path: 'SKILL.md',
          content:
            '---\nname: Grok review\ndescription: Review safely\nargument-hint: file\n---\nReview $ARGUMENTS.',
        },
      ],
    });
    const installed = await service.installDraft(draft.id, draft.digest);
    expect(installed.compatibility.runtimeSupport.grok).toBe('portable');
    const selected = await service.resolveSelections(
      [{ kind: 'chat', ref: installed.ref }],
      'main.ts',
      'grok',
    );
    expect(selected[0]?.content).toContain('Review main.ts.');
    expect(selected[0]?.content).not.toContain('argument-hint');
    await service.setActivationPolicy(installed.ref, 'auto-allowed');
    expect((await service.resolveAutoCandidates('grok'))[0]?.content).not.toContain(
      'argument-hint',
    );
    expect(service.pinnedAutoCandidates('grok')).toHaveLength(1);
    service.markContextCatalogUnavailable();
    expect(service.pinnedAutoCandidates('grok')).toEqual([]);
  });
  it('retries opening the store after a transient filesystem failure', async () => {
    const root = await home();
    const blocked = join(root, '.sprintcoder');
    await writeFile(blocked, 'temporary obstruction');
    const service = new SkillSettingsService({ homePath: root });
    await expect(service.listCatalog()).rejects.toThrow();
    await rm(blocked);
    await expect(service.listCatalog()).resolves.toMatchObject({ items: [] });
  });
  it('provides an explicit minimal catalog when the Skill Store is unavailable at startup', async () => {
    const service = new SkillSettingsService({ homePath: await home() });
    service.markContextCatalogUnavailable();

    const catalog = JSON.parse(service.contextCatalogForTurn([], false)) as {
      count: number;
      items: Array<{ id: string; enabled: boolean; availability: string }>;
    };
    expect(catalog.count).toBe(4);
    expect(catalog.items.map(({ id }) => id)).toEqual([
      'imagegen',
      'skill-creator',
      'sprint-coder-product',
      'sprint-coder-team',
    ]);
    expect(catalog.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ enabled: false, availability: 'invalid' }),
      ]),
    );
  });

  it('keeps an AI-produced Skill as a Draft until an exact digest is confirmed for install', async () => {
    const root = await home();
    const service = new SkillSettingsService({ homePath: root });
    const draft = await service.createDraft({
      kind: 'chat',
      skillId: 'review-helper',
      files: [
        {
          path: 'SKILL.md',
          content:
            '---\nname: Review Helper\ndescription: Review code safely\n---\n\n# Review\n\nInspect the requested files.',
        },
        {
          path: 'agents/openai.yaml',
          content: 'display_name: Review Helper\n',
        },
      ],
    });

    const reopened = new SkillSettingsService({ homePath: root });
    expect(await reopened.listDrafts()).toEqual([draft]);
    expect((await service.listCatalog()).items).toEqual([]);
    await expect(service.installDraft(draft.id, '0'.repeat(64))).rejects.toMatchObject({
      code: 'SOURCE_CHANGED',
    });

    const installed = await reopened.installDraft(draft.id, draft.digest);
    expect(installed).toMatchObject({
      kind: 'chat',
      ref: { source: 'created', skillId: 'review-helper', digest: draft.digest },
    });
    expect(await reopened.listDrafts()).toEqual([]);
    expect((await reopened.listCatalog()).items[0]).toMatchObject({
      ref: { source: 'created', skillId: 'review-helper' },
    });
    await reopened.setActivationPolicy(installed.ref, 'auto-allowed');
    expect(await reopened.resolveAutoCandidates('provider')).toEqual([
      expect.objectContaining({
        activationPolicy: 'auto-allowed',
        selection: { ref: installed.ref, kind: 'chat' },
      }),
    ]);
    await expect(
      reopened.setActivationPolicy({ ...installed.ref, digest: '0'.repeat(64) }, 'manual'),
    ).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await reopened.setActivationPolicy(installed.ref, 'manual');
    expect(await reopened.resolveAutoCandidates('provider')).toEqual([]);
  });

  it('rejects credentials and a Team Draft without a valid Blueprint', async () => {
    const root = await home();
    const service = new SkillSettingsService({ homePath: root });
    await expect(
      service.createDraft({
        kind: 'chat',
        skillId: 'unsafe',
        files: [
          {
            path: 'SKILL.md',
            content:
              '---\nname: Unsafe\ndescription: Unsafe draft\n---\nAuthorization: Bearer sprint-secret-token-value',
          },
        ],
      }),
    ).rejects.toThrow();
    await expect(
      service.createDraft({
        kind: 'team',
        skillId: 'missing-blueprint',
        files: [
          {
            path: 'SKILL.md',
            content: '---\nname: Team\ndescription: Team draft\n---\n',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'INVALID_SKILL' });
  });
});

describe('native CLI Skills', () => {
  it('discovers matching user and project packages alongside Sprint Coder Skills, and pins the chosen revision', async () => {
    const root = await home();
    const workspace = join(root, 'project');
    const service = new SkillSettingsService({ homePath: root });
    const add = async (base: string, config: string, id: string, marker: string) => {
      const dir = join(base, config, 'skills', id);
      await mkdir(join(dir, 'references'), { recursive: true });
      await writeFile(
        join(dir, 'SKILL.md'),
        `---\nname: ${id}\ndescription: test\n---\n${marker}\n`,
      );
      await writeFile(join(dir, 'references', 'sample.txt'), marker);
      return dir;
    };
    const draft = await service.createDraft({
      kind: 'chat',
      skillId: 'shared',
      files: [
        {
          path: 'SKILL.md',
          content: '---\nname: shared\ndescription: shared test\n---\nUse together.\n',
        },
      ],
    });
    const shared = await service.installDraft(draft.id, draft.digest);
    await add(root, '.agents', 'agents-home', 'USER');
    await add(root, '.codex', 'native-test', 'HOME');
    const projectDir = await add(workspace, '.agents', 'native-test', 'PROJECT');
    await add(root, '.claude', 'claude-home', 'CLAUDE');
    const codex = await service.listCatalog('codex', [workspace]);
    const claude = await service.listCatalog('claude', [workspace]);
    expect(codex.items.map((i) => i.ref.skillId)).toEqual(
      expect.arrayContaining(['shared', 'native-test', 'agents-home']),
    );
    expect(codex.items.some((i) => i.ref.source === 'claude')).toBe(false);
    expect(claude.items.map((i) => i.ref.skillId)).toEqual(
      expect.arrayContaining(['shared', 'claude-home']),
    );
    expect(claude.items.some((i) => i.ref.source === 'agents')).toBe(false);
    const nativeClaude = claude.items.find((i) => i.ref.source === 'claude')!;
    const claudePicks = await service.resolveSelections(
      [
        { kind: 'chat', ref: shared.ref },
        { kind: 'chat', ref: nativeClaude.ref },
      ],
      undefined,
      'claude',
      [workspace],
    );
    expect(claudePicks.map((s) => s.selection.ref.source)).toEqual(['created', 'claude']);
    expect(
      await readFile(join(claudePicks[1]!.packagePath, 'references', 'sample.txt'), 'utf8'),
    ).toBe('CLAUDE');
    const ref = codex.items.find((i) => i.ref.skillId === 'native-test')!.ref;
    const picks = [
      { kind: 'chat' as const, ref: shared.ref },
      { kind: 'chat' as const, ref },
    ];
    const resolved = await service.resolveSelections(picks, undefined, 'codex', [workspace]);
    expect(resolved[1]?.content).toContain('PROJECT');
    expect(basename(dirname(dirname(dirname(resolved[1]!.packagePath))))).toBe('revisions');
    expect(await readFile(join(resolved[1]!.packagePath, 'references', 'sample.txt'), 'utf8')).toBe(
      'PROJECT',
    );
    const catalog = JSON.parse(service.contextCatalogForTurn(picks, false, resolved));
    expect(catalog.items).toContainEqual(
      expect.objectContaining({ id: 'native-test', source: 'agents', selected: true }),
    );
    expect(catalog.items.some((i: { id: string }) => i.id === 'agents-home')).toBe(false);
    await expect(
      service.resolveSelections(picks, undefined, 'claude', [workspace]),
    ).rejects.toMatchObject({ code: 'INVALID_SKILL' });
    await expect(
      service.resolveSelections(picks, undefined, 'provider', [workspace]),
    ).rejects.toMatchObject({ code: 'INVALID_SKILL' });
    await writeFile(join(projectDir, 'references', 'sample.txt'), 'CHANGED');
    await expect(
      service.resolveSelections(picks, undefined, 'codex', [workspace]),
    ).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    expect(await readFile(join(resolved[1]!.packagePath, 'references', 'sample.txt'), 'utf8')).toBe(
      'PROJECT',
    );
  });
});
