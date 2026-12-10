import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IPC_CHANNELS,
  settingsProposalViewSchema,
  type SettingsProposalDecision,
  type SettingsProposalInput,
  type SettingsProposalOutcome,
} from '@sprint-coder/contracts';
import { expect, it, vi } from 'vitest';
import type * as GithubIssueModule from './github-issue';
import { GithubCliNotFoundError } from './github-issue';
import { IpcRouter, TaskMailbox } from './ipc';
import { SettingsProposalService } from './settings-proposal-service';
import { SkillSettingsService } from './skill-settings-service';
import { SkillStoreError } from './skill-store';
import { UpdateInstallMutationGate } from './update-install-mutation-gate';

const { handle, readToken } = vi.hoisted(() => ({
  handle: vi.fn(),
  readToken: vi.fn<() => Promise<string>>(),
}));
vi.mock('./github-issue', async (importOriginal) => {
  const actual = await importOriginal<typeof GithubIssueModule>();
  return {
    ...actual,
    githubLocalLoginStatus: (signal: AbortSignal) =>
      actual.githubLocalLoginStatus(signal, readToken),
  };
});
vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: {},
  dialog: {},
  ipcMain: { handle, on: vi.fn() },
  MessageChannelMain: class {},
  BrowserWindow: class {},
  nativeImage: {},
  shell: {},
  utilityProcess: {},
  session: {},
  safeStorage: {},
  screen: {},
  globalShortcut: {},
}));

const owner = 'task-owner';
const other = 'task-other';

function settingsRouter(
  skillSettings?: SkillSettingsService,
  receipt?: { draftId: string; digest: string; skillId: string },
) {
  handle.mockClear();
  const publish = vi.fn();
  const settingsProposals = new SettingsProposalService(publish);
  const origin = 'http://localhost:5173';
  const window = { webContents: { id: 9, once: vi.fn() } };
  const router = Object.create(IpcRouter.prototype) as IpcRouter;
  const canceledRuntimeTurns = new Set<string>();
  const synthesizingTurns = new Set<string>();
  Object.assign(router, {
    window,
    trustedRendererOrigin: origin,
    settingsProposals,
    skillSettings,
    pendingPermissionChanges: new Set(),
    managedWorkerCall: new Map(),
    canceledRuntimeTurns,
    mailbox: new TaskMailbox(),
    updateInstallMutationGate: new UpdateInstallMutationGate(),
    persistence: {
      getTask: () => ({ projectId: null, archived: false, localOnly: false }),
      listProjects: () => [],
      getActiveTurnId: (taskId: string) => `turn-${taskId}`,
      isTurnAwaitingSettingsProposal: (taskId: string, turnId: string) =>
        turnId === `turn-${taskId}` && !synthesizingTurns.has(turnId),
      getPermissionPolicy: () => ({ policyEpoch: 7 }),
      getTaskSkillDraftReceipt: (taskId: string, draftId: string) =>
        taskId === owner && receipt?.draftId === draftId ? receipt : null,
    },
  });
  router.register();

  const frame = {
    url: `${origin}/`,
    get top() {
      return this;
    },
  };
  const sender = { sender: window.webContents, senderFrame: frame };
  const invoke = (channel: string, payload: { taskId: string }) => {
    const registration = handle.mock.calls.find(([name]) => name === channel);
    if (!registration) throw new Error(`Handler missing for ${channel}`);
    const handler = registration[1] as (
      event: unknown,
      raw: unknown,
    ) => Promise<{ ok: boolean; value: unknown }>;
    return handler(sender, {
      requestId: randomUUID(),
      operationId: randomUUID(),
      taskId: payload.taskId,
      payload,
    });
  };
  const propose = Reflect.get(IpcRouter.prototype, 'proposeSettingsChange') as (
    this: IpcRouter,
    input: SettingsProposalInput,
    context: { taskId: string; turnId: string; policyEpoch: number },
    control: { callId: string },
  ) => Promise<SettingsProposalOutcome>;
  return {
    propose: (taskId: string, input: SettingsProposalInput) =>
      propose.call(
        router,
        input,
        { taskId, turnId: `turn-${taskId}`, policyEpoch: 7 },
        { callId: randomUUID() },
      ),
    async view(taskId: string) {
      const response = await invoke(IPC_CHANNELS.settingsProposalsGet, { taskId });
      expect(response.ok).toBe(true);
      return settingsProposalViewSchema.nullable().parse(response.value);
    },
    decide(
      taskId: string,
      id: string,
      revision: number,
      decision: SettingsProposalDecision['decision'],
      choiceId?: string,
    ) {
      const payload = {
        taskId,
        id,
        revision,
        decision,
        ...(choiceId === undefined ? {} : { choiceId }),
      };
      return invoke(IPC_CHANNELS.settingsProposalsDecide, payload);
    },
    startRuntimeStop(taskId: string) {
      canceledRuntimeTurns.add(`turn-${taskId}`);
    },
    startSynthesis(taskId: string) {
      synthesizingTurns.add(`turn-${taskId}`);
    },
    publish,
    dispose: () => settingsProposals.dispose(),
  };
}

it.each(['github_login_present', 'github_cli_missing', 'github_login_unavailable'] as const)(
  'checks local GitHub status after approval and publishes only %s',
  async (expected) => {
    const privateValue = 'synthetic_token_visible_only_inside_Main';
    readToken.mockReset();
    if (expected === 'github_login_present') readToken.mockResolvedValue(privateValue);
    else
      readToken.mockRejectedValue(
        expected === 'github_cli_missing' ? new GithubCliNotFoundError() : new Error(privateValue),
      );
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const router = settingsRouter();
    try {
      const declined = router.propose(owner, { action: 'check_github_login' });
      const first = (await router.view(owner))!;
      expect(first).toMatchObject({ phase: 'approval', target: 'github.com' });
      expect(readToken).not.toHaveBeenCalled();
      expect(await router.decide(owner, first.id, first.revision, 'decline')).toMatchObject({
        ok: true,
      });
      await expect(declined).resolves.toBe('declined');
      expect(readToken).not.toHaveBeenCalled();

      const approved = router.propose(owner, { action: 'check_github_login' });
      const next = (await router.view(owner))!;
      expect(readToken).not.toHaveBeenCalled();
      expect(await router.decide(owner, next.id, next.revision, 'approve')).toMatchObject({
        ok: true,
      });
      await expect(approved).resolves.toBe(expected);
      const finished = await router.view(owner);
      expect(finished).toMatchObject({ phase: 'finished', outcome: expected, target: '' });
      expect(readToken).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
      expect(JSON.stringify([finished, router.publish.mock.calls])).not.toContain(privateValue);
    } finally {
      router.dispose();
      vi.unstubAllGlobals();
    }
  },
);

it('rejects decisions from another Task and installs the visible Draft once after approval', async () => {
  const homePath = await mkdtemp(join(tmpdir(), 'sprint-coder-settings-proposal-'));
  const service = new SkillSettingsService({ homePath });
  try {
    const draft = await service.createDraft({
      kind: 'chat',
      skillId: 'review-helper',
      files: [
        {
          path: 'SKILL.md',
          content:
            '---\nname: Review helper\ndescription: Inspect \u202echanges.\n---\nCheck the tests.',
        },
      ],
    });
    const router = settingsRouter(service, {
      draftId: draft.id,
      digest: draft.digest,
      skillId: draft.skillId,
    });
    const install = vi.spyOn(service, 'installDraft');
    try {
      const proposal = { action: 'install_skill_draft', draftId: draft.id } as const;
      const outcome = router.propose(owner, proposal);
      const card = await vi.waitFor(async () => {
        const result = await router.view(owner);
        expect(result).toMatchObject({
          phase: 'approval',
          target: 'Review helper (review-helper)',
          details: 'Inspect \\u{202e}changes.',
        });
        return result!;
      });
      await router.decide(other, card.id, card.revision, 'approve');
      expect(await router.view(owner)).toEqual(card);
      expect(install).not.toHaveBeenCalled();
      expect((await service.listCatalog()).items).toEqual([]);

      const approvals = await Promise.all([
        router.decide(owner, card.id, card.revision, 'approve'),
        router.decide(owner, card.id, card.revision, 'approve'),
      ]);
      expect(approvals.every(({ ok }) => ok)).toBe(true);
      await expect(outcome).resolves.toBe('skill_installed');
      expect(install).toHaveBeenCalledExactlyOnceWith(
        draft.id,
        draft.digest,
        expect.any(Function),
        draft.skillId,
      );
      expect(await router.view(owner)).toMatchObject({
        phase: 'finished',
        outcome: 'skill_installed',
      });
      expect(await service.listDrafts()).toEqual([]);
      expect((await service.listCatalog()).items).toMatchObject([
        { ref: { skillId: draft.skillId, digest: draft.digest } },
      ]);
    } finally {
      router.dispose();
    }
  } finally {
    await rm(homePath, { recursive: true, force: true });
  }
});

it('requires explicit Draft selection and a separate approval when the model names another Task’s Draft', async () => {
  const homePath = await mkdtemp(join(tmpdir(), 'sprint-coder-settings-draft-choice-'));
  const service = new SkillSettingsService({ homePath });
  try {
    const create = (skillId: string, name: string, content: string) =>
      service.createDraft({
        kind: 'chat',
        skillId,
        files: [
          {
            path: 'SKILL.md',
            content: `---\nname: ${name}\ndescription: Review the files.\n---\n${content}`,
          },
        ],
      });
    const namedByModel = await create('model-named', 'Model named', 'Review the tests.');
    const chosenByUser = await create('user-chosen', 'User selected', 'Review the release notes.');
    const legacyFolder = join(homePath, 'legacy-review');
    await mkdir(legacyFolder);
    await writeFile(
      join(legacyFolder, 'SKILL.md'),
      '---\nname: Legacy Review\ndescription: Review from Claude Code.\n---\nReview using @guide.md.',
    );
    await writeFile(join(legacyFolder, 'guide.md'), 'Review the release notes.');
    const legacyDraft = await service.importDraftFromFolder(legacyFolder);
    expect(legacyDraft.compatibility?.requiresConversion).toBe(true);
    const router = settingsRouter(service, {
      draftId: namedByModel.id,
      digest: namedByModel.digest,
      skillId: namedByModel.skillId,
    });
    const install = vi.spyOn(service, 'installDraft');
    try {
      const pending = router.propose(other, {
        action: 'install_skill_draft',
        draftId: namedByModel.id,
      });
      const selection = await vi.waitFor(async () => {
        const view = await router.view(other);
        expect(view).toMatchObject({ phase: 'selection', choices: expect.any(Array) });
        return view!;
      });
      expect(selection.files).toBeUndefined();
      expect(selection.choices?.map(({ id }) => id)).not.toContain(namedByModel.id);
      const choice = selection.choices?.find(({ label }) => label.includes('User selected'));
      expect(choice).toBeDefined();
      const legacyChoice = selection.choices?.find(({ label }) => label.includes('Legacy Review'));
      expect(legacyChoice).toMatchObject({ requiresConversion: true });
      await router.decide(other, selection.id, selection.revision, 'approve');
      await router.decide(other, selection.id, selection.revision, 'select', namedByModel.id);
      await router.decide(other, selection.id, selection.revision, 'select', legacyChoice!.id);
      expect(await router.view(other)).toEqual(selection);
      expect(install).not.toHaveBeenCalled();

      expect(
        await router.decide(other, selection.id, selection.revision, 'select', choice!.id),
      ).toMatchObject({ ok: true });
      const approval = (await router.view(other))!;
      expect(approval).toMatchObject({
        phase: 'approval',
        target: expect.stringContaining('user-chosen'),
        files: chosenByUser.files,
      });
      expect(approval.revision).toBeGreaterThan(selection.revision);
      await router.decide(other, selection.id, selection.revision, 'approve');
      expect(install).not.toHaveBeenCalled();
      expect((await service.listCatalog()).items).toEqual([]);

      expect(await router.decide(other, approval.id, approval.revision, 'approve')).toMatchObject({
        ok: true,
      });
      await expect(pending).resolves.toBe('skill_installed');
      expect(install).toHaveBeenCalledExactlyOnceWith(
        chosenByUser.id,
        chosenByUser.digest,
        expect.any(Function),
        chosenByUser.skillId,
      );
      const remaining = await service.listDrafts();
      expect(remaining).toHaveLength(2);
      expect(remaining).toEqual(expect.arrayContaining([namedByModel, legacyDraft]));
    } finally {
      router.dispose();
    }
  } finally {
    await rm(homePath, { recursive: true, force: true });
  }
});

it('reports a definite name conflict if a different version of the imported Skill is installed during review', async () => {
  const homePath = await mkdtemp(join(tmpdir(), 'sprint-coder-settings-draft-conflict-'));
  const service = new SkillSettingsService({ homePath });
  const folder = join(homePath, 'review-helper');
  const manifest = '---\nname: Review Helper\ndescription: Review changes.\n---\n';
  try {
    await mkdir(folder);
    await writeFile(join(folder, 'SKILL.md'), manifest + 'Review the tests.');
    const imported = await service.importDraftFromFolder(folder);
    const router = settingsRouter(service);
    try {
      const pending = router.propose(owner, { action: 'install_skill_draft' });
      const selection = await vi.waitFor(async () => {
        const view = await router.view(owner);
        expect(view).toMatchObject({ phase: 'selection' });
        return view!;
      });
      expect(selection.choices).toHaveLength(1);
      await router.decide(
        owner,
        selection.id,
        selection.revision,
        'select',
        selection.choices![0]!.id,
      );
      const approval = (await router.view(owner))!;
      expect(approval).toMatchObject({ phase: 'approval', files: imported.files });
      const competing = await service.createDraft({
        kind: imported.kind,
        skillId: imported.skillId,
        files: [{ path: 'SKILL.md', content: manifest + 'Review the release notes.' }],
      });
      expect(competing.digest).not.toBe(imported.digest);
      await service.installDraft(competing.id, competing.digest);

      expect(await router.decide(owner, approval.id, approval.revision, 'approve')).toMatchObject({
        ok: true,
      });
      await expect(pending).resolves.toBe('skill_name_conflict');
      const finished = await router.view(owner);
      expect(finished).toMatchObject({
        phase: 'finished',
        outcome: 'skill_name_conflict',
        target: '',
      });
      expect(finished?.files).toBeUndefined();
      expect(finished?.details).toBeUndefined();
      expect(await service.listDrafts()).toEqual([imported]);
      expect((await service.listCatalog()).items.map(({ ref }) => ref)).toEqual([
        expect.objectContaining({ skillId: competing.skillId, digest: competing.digest }),
      ]);
    } finally {
      router.dispose();
    }
  } finally {
    await rm(homePath, { recursive: true, force: true });
  }
});

it('ends a Skill proposal as stale when its selected Draft was removed before review', async () => {
  const homePath = await mkdtemp(join(tmpdir(), 'sprint-coder-settings-draft-selection-'));
  const service = new SkillSettingsService({ homePath });
  try {
    const draft = await service.createDraft({
      kind: 'chat',
      skillId: 'review-helper',
      files: [
        {
          path: 'SKILL.md',
          content: '---\nname: Review Helper\ndescription: Review changes.\n---\nReview the tests.',
        },
      ],
    });
    const router = settingsRouter(service);
    try {
      const pending = router.propose(owner, { action: 'install_skill_draft' });
      const selection = await vi.waitFor(async () => {
        const view = await router.view(owner);
        expect(view).toMatchObject({ phase: 'selection' });
        return view!;
      });
      expect(selection.choices).toHaveLength(1);
      await service.discardDraft(draft.id);
      const install = vi.spyOn(service, 'installDraft');

      expect(
        await router.decide(
          owner,
          selection.id,
          selection.revision,
          'select',
          selection.choices![0]!.id,
        ),
      ).toMatchObject({ ok: true });

      await expect(pending).resolves.toBe('stale');
      const finished = await router.view(owner);
      expect(finished).toMatchObject({ phase: 'finished', outcome: 'stale', target: '' });
      expect(finished?.files).toBeUndefined();
      expect(router.publish).not.toHaveBeenCalledWith(
        expect.objectContaining({ phase: 'approval' }),
      );
      expect(install).not.toHaveBeenCalled();
      expect((await service.listCatalog()).items).toEqual([]);
    } finally {
      router.dispose();
    }
  } finally {
    await rm(homePath, { recursive: true, force: true });
  }
});

it.each([
  'discarded',
  'new digest',
  'stored digest mismatch',
  'during final read before publication',
  'after publication',
] as const)('classifies a reviewed Skill Draft change: %s', async (change) => {
  const homePath = await mkdtemp(join(tmpdir(), 'sprint-coder-settings-draft-stale-'));
  const service = new SkillSettingsService({ homePath });
  const files = (instructions: string) => [
    {
      path: 'SKILL.md',
      content: `---\nname: Reviewed helper\ndescription: Review changes.\n---\n${instructions}`,
    },
  ];
  try {
    const draft = await service.createDraft({
      kind: 'chat',
      skillId: 'reviewed-helper',
      files: files('Review the tests.'),
    });
    const router = settingsRouter(service, {
      draftId: draft.id,
      digest: draft.digest,
      skillId: draft.skillId,
    });
    try {
      const pending = router.propose(owner, { action: 'install_skill_draft', draftId: draft.id });
      const card = await vi.waitFor(async () => {
        const view = await router.view(owner);
        expect(view).toMatchObject({ phase: 'approval', files: draft.files });
        return view!;
      });
      const store = await service.getStore();
      const changeStoredFiles = () =>
        writeFile(
          join(homePath, '.sprintcoder', 'skills', 'drafts', draft.id, 'draft.json'),
          JSON.stringify({ ...draft, files: files('Review the release notes.') }),
        );
      if (change === 'discarded') {
        await service.discardDraft(draft.id);
      } else if (change === 'new digest') {
        const replacement = await service.createDraft({
          kind: draft.kind,
          skillId: draft.skillId,
          files: files('Review the release notes.'),
        });
        expect(replacement.digest).not.toBe(draft.digest);
        await service.discardDraft(draft.id);
        await service.discardDraft(replacement.id);
        await store.saveCreatedDraft({ ...replacement, id: draft.id });
      } else if (change === 'stored digest mismatch') {
        await changeStoredFiles();
      } else if (change === 'during final read before publication') {
        const installCreatedSkill = store.installCreatedSkill.bind(store);
        let checks = 0;
        vi.spyOn(store, 'installCreatedSkill').mockImplementationOnce(
          (skillId, skillFiles, verify) =>
            installCreatedSkill(skillId, skillFiles, async () => {
              checks += 1;
              if (checks === 2) await changeStoredFiles();
              await verify?.();
            }),
        );
      } else {
        // Draft cleanup runs only after installCreatedSkill has published the Skill.
        vi.spyOn(store, 'removeCreatedDraft').mockRejectedValueOnce(
          new SkillStoreError('SOURCE_CHANGED', 'private cleanup details'),
        );
      }
      expect(await router.decide(owner, card.id, card.revision, 'approve')).toMatchObject({
        ok: true,
      });
      const outcome = change === 'after publication' ? 'unknown' : 'stale';
      await expect(pending).resolves.toBe(outcome);
      expect(await router.view(owner)).toMatchObject({ phase: 'finished', outcome, target: '' });
      const installed = (await service.listCatalog()).items.map(({ ref }) => ref);
      expect(installed).toEqual(
        change === 'after publication'
          ? [expect.objectContaining({ skillId: draft.skillId, digest: draft.digest })]
          : [],
      );
    } finally {
      router.dispose();
    }
  } finally {
    await rm(homePath, { recursive: true, force: true });
  }
});

it.each(['runtime stop', 'synthesis'] as const)(
  'refuses to install after %s has started while the old Turn is still active in persistence',
  async (transition) => {
    const homePath = await mkdtemp(join(tmpdir(), 'sprint-coder-settings-stopping-turn-'));
    const service = new SkillSettingsService({ homePath });
    try {
      const draft = await service.createDraft({
        kind: 'chat',
        skillId: 'stopped-review',
        files: [
          {
            path: 'SKILL.md',
            content:
              '---\nname: Stopped review\ndescription: Review changes.\n---\nCheck the tests.',
          },
        ],
      });
      const router = settingsRouter(service, {
        draftId: draft.id,
        digest: draft.digest,
        skillId: draft.skillId,
      });
      const install = vi.spyOn(service, 'installDraft');
      try {
        const pending = router.propose(owner, { action: 'install_skill_draft', draftId: draft.id });
        const card = await vi.waitFor(async () => {
          const view = await router.view(owner);
          expect(view).toMatchObject({ phase: 'approval' });
          return view!;
        });
        if (transition === 'runtime stop') router.startRuntimeStop(owner);
        else router.startSynthesis(owner);
        await router.decide(owner, card.id, card.revision, 'approve');
        await expect(pending).resolves.toBe('stale');
        expect(install).not.toHaveBeenCalled();
        expect(await service.listDrafts()).toEqual([draft]);
        expect((await service.listCatalog()).items).toEqual([]);
      } finally {
        router.dispose();
      }
    } finally {
      await rm(homePath, { recursive: true, force: true });
    }
  },
);

it('clears the finished result through dispatchStarted for directly started Turns', () => {
  // Sent, sent-after-Stop and next-Goal Turns start through dispatchStarted, so the clear lives
  // there rather than in the turnsStart handler alone.
  const clearFinished = vi.fn();
  const router = Object.create(IpcRouter.prototype) as IpcRouter;
  Object.assign(router, { settingsProposals: { clearFinished } });
  const dispatchStarted = Reflect.get(IpcRouter.prototype, 'dispatchStarted') as (
    this: IpcRouter,
    started: unknown,
  ) => void;
  // The rest of the start work needs a full router; only the clear, which runs first, matters here.
  expect(() =>
    dispatchStarted.call(router, { turnId: 'turn-queued', event: { taskId: owner } }),
  ).toThrow();
  expect(clearFinished).toHaveBeenCalledExactlyOnceWith(owner);
});

it('clears the finished result when a queued message starts the next Turn', () => {
  const clearFinished = vi.fn();
  const router = Object.create(IpcRouter.prototype) as IpcRouter;
  Object.assign(router, { settingsProposals: { clearFinished } });
  const dispatchQueueTransition = Reflect.get(IpcRouter.prototype, 'dispatchQueueTransition') as (
    this: IpcRouter,
    transition: unknown,
  ) => void;
  expect(() =>
    dispatchQueueTransition.call(router, {
      started: { turnId: 'turn-queued', event: { taskId: owner } },
    }),
  ).toThrow();
  expect(clearFinished).toHaveBeenCalledExactlyOnceWith(owner);
});

it('forgets a finished result when the window closes it and tells the window which one', async () => {
  const cleared = vi.fn();
  const service = new SettingsProposalService(vi.fn(), cleared);
  const outcome = service.offer({
    taskId: owner,
    turnId: `turn-${owner}`,
    action: 'check_github_login',
    initialTarget: 'github.com',
    isCurrent: () => true,
    prepared: { target: 'github.com', apply: () => 'github_login_present' },
  });
  const pending = service.view(owner)!;
  await service.decide({
    taskId: owner,
    id: pending.id,
    revision: pending.revision,
    decision: 'approve',
  });
  await expect(outcome).resolves.toBe('github_login_present');
  const finished = service.view(owner)!;
  service.dismiss({ taskId: owner, id: finished.id, revision: finished.revision });
  expect(service.view(owner)).toBeNull();
  expect(cleared).toHaveBeenCalledExactlyOnceWith({ taskId: owner, id: finished.id });
  service.dispose();
});
