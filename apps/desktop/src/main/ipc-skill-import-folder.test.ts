import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IPC_CHANNELS } from '@sprint-coder/contracts';
import { expect, it, vi } from 'vitest';
import { IpcRouter, TaskMailbox } from './ipc';
import { SkillSettingsService } from './skill-settings-service';
import { UpdateInstallMutationGate } from './update-install-mutation-gate';

const electron = vi.hoisted(() => ({ handle: vi.fn(), showOpenDialog: vi.fn() }));
vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: {},
  dialog: { showOpenDialog: electron.showOpenDialog },
  ipcMain: { handle: electron.handle, on: vi.fn() },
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

function skillImportRouter(homePath: string) {
  electron.handle.mockClear();
  electron.showOpenDialog.mockReset();
  const origin = 'http://localhost:5173';
  const window = { webContents: { id: 9, once: vi.fn() } };
  const router = Object.create(IpcRouter.prototype) as IpcRouter;
  Object.assign(router, {
    window,
    trustedRendererOrigin: origin,
    skillSettings: new SkillSettingsService({ homePath }),
    mailbox: new TaskMailbox(),
    updateInstallMutationGate: new UpdateInstallMutationGate(),
  });
  router.register();

  const frame = {
    url: `${origin}/`,
    get top() {
      return this;
    },
  };
  const sender = { sender: window.webContents, senderFrame: frame };
  const invoke = (channel: string) => {
    const registration = electron.handle.mock.calls.find(([name]) => name === channel);
    if (!registration) throw new Error(`Handler missing for ${channel}`);
    const callback = registration[1] as (event: unknown, raw: unknown) => Promise<unknown>;
    return callback(sender, { requestId: randomUUID(), operationId: randomUUID(), payload: {} });
  };
  return { invoke, window, router };
}

it.each([
  {
    outcome: 'portable',
    canceled: false,
    body: 'Review using the guide.',
    requiresConversion: false,
  },
  {
    outcome: 'Claude conversion',
    canceled: false,
    body: 'Review using @guide.md.',
    requiresConversion: true,
  },
  {
    outcome: 'canceled',
    canceled: true,
    body: 'Review using the guide.',
    requiresConversion: false,
  },
])(
  'handles a $outcome native selection through the real Skill import IPC',
  async ({ canceled, body, requiresConversion }) => {
    const root = await mkdtemp(join(tmpdir(), 'sprint-coder-skill-import-ipc-'));
    const homePath = join(root, 'home');
    const folder = join(root, 'review-guide');
    const manifest = `---\nname: Review Guide\ndescription: Review changes.\n---\n${body}`;
    try {
      await mkdir(homePath);
      await mkdir(folder);
      await writeFile(join(folder, 'SKILL.md'), manifest);
      await writeFile(join(folder, 'guide.md'), 'Check the tests.');
      const { invoke, window } = skillImportRouter(homePath);
      electron.showOpenDialog.mockResolvedValueOnce({ canceled, filePaths: [folder] });

      const result = await invoke(IPC_CHANNELS.skillsImportFolder);
      expect(electron.showOpenDialog).toHaveBeenCalledExactlyOnceWith(
        window,
        expect.objectContaining({
          properties: ['openDirectory'],
        }),
      );
      const reopened = new SkillSettingsService({ homePath });
      const { items } = await reopened.listCatalog();
      if (canceled || requiresConversion) {
        expect(items).toEqual([]);
        expect(result).toMatchObject(canceled ? { ok: true, value: null } : { ok: false });
      } else {
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          name: 'Review Guide',
          enabled: true,
          ref: { source: 'created', skillId: 'review-guide' },
        });
        expect(result).toMatchObject({ ok: true, value: { ref: items[0]!.ref } });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

function chatImportRouter(homePath: string, preset: 'ask' | 'auto' | 'full') {
  const { router } = skillImportRouter(homePath);
  const appendDelta = vi.fn();
  const finishAndAdvance = vi.fn();
  const revokedCapabilities: string[] = [];
  const startProviderTurn = vi.fn();
  Object.assign(router, {
    githubActions: new Map(),
    pendingPermissionChanges: new Set(),
    pendingTaskTitles: new Map(),
    canceledRuntimeTurns: new Set(),
    attachmentCapabilityByTurn: new Map(),
    persistence: {
      getActiveTurnId: () => 't',
      getPermissionPolicy: () => ({ preset, policyEpoch: 1, revokedCapabilities }),
      changeStage: vi.fn(),
      appendDelta,
      assistantMessageIdFor: () => null,
    },
    publish: vi.fn(),
    finishAndAdvance,
    startProviderTurn,
  });
  const run = (text: string) =>
    Reflect.apply(Reflect.get(router, 'startSelectedRuntime'), router, [
      { event: { taskId: 'task' }, turnId: 't', text },
      true,
    ]);
  return { run, appendDelta, finishAndAdvance, revokedCapabilities, startProviderTurn };
}

it.each(['ask', 'auto', 'full'] as const)(
  'handles a local import before AI dispatch and emits only the result under %s',
  async (preset) => {
    const homePath = await mkdtemp(join(tmpdir(), 'sc-local-chat-'));
    try {
      const folder = join(homePath, '.claude', 'skills', 'notes');
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, 'SKILL.md'),
        '---\nname: notes\ndescription: Read notes.\n---\nRead notes.',
      );
      const { run, appendDelta, finishAndAdvance, revokedCapabilities, startProviderTurn } =
        chatImportRouter(homePath, preset);
      await run('ClaudeCodeからSkillを取り込んで');
      expect(appendDelta).toHaveBeenCalledExactlyOnceWith(
        'task',
        't',
        expect.any(String),
        '取り込みました。',
      );
      expect(finishAndAdvance).toHaveBeenCalledExactlyOnceWith(
        'task',
        't',
        'completed',
        '取り込みました。',
      );
      expect(
        (await new SkillSettingsService({ homePath }).listCatalog()).items[0]?.ref.skillId,
      ).toBe('notes');
      const another = join(homePath, '.claude', 'skills', 'other');
      await mkdir(another);
      await writeFile(
        join(another, 'SKILL.md'),
        '---\nname: other\ndescription: Other.\n---\nOther.',
      );
      await writeFile(
        join(folder, 'SKILL.md'),
        '---\nname: notes\ndescription: Changed.\n---\nUpdated.',
      );
      await run('ClaudeCodeからSkillを取り込んで');
      expect(appendDelta).toHaveBeenLastCalledWith(
        'task',
        't',
        expect.any(String),
        '1件を取り込みました。1件は取り込めませんでした。',
      );
      await run('ClaudeCodeからSkillを取り込んで');
      expect(appendDelta).toHaveBeenLastCalledWith(
        'task',
        't',
        expect.any(String),
        '1件は登録済みです。1件は取り込めませんでした。',
      );
      expect(finishAndAdvance).toHaveBeenLastCalledWith('task', 't', 'failed');
      revokedCapabilities.push('skill.draft.write');
      await run('ClaudeCodeからSkillを取り込んで');
      expect(appendDelta).toHaveBeenLastCalledWith(
        'task',
        't',
        expect.any(String),
        '現在の権限ではSkillを取り込めません。',
      );
      expect(finishAndAdvance).toHaveBeenLastCalledWith('task', 't', 'failed');
      expect(electron.showOpenDialog).not.toHaveBeenCalled();
      expect(startProviderTurn).not.toHaveBeenCalled();
    } finally {
      await rm(homePath, { recursive: true, force: true });
    }
  },
);

it('handles purpose and multi-name chat imports offline, with no choice, shell, or provider turn', async () => {
  const homePath = await mkdtemp(join(tmpdir(), 'sc-purpose-'));
  try {
    const packages = [
      ['feature-implement', 'Build a feature.'],
      ['patch-helper', '機能を実装する。'],
      ['git-worktree', 'Prepare a git worktree.'],
      ['root-cause', 'Find the root cause of a bug.'],
      ['e2e-test', 'End-to-end test workflow.'],
      ['issue-flow', 'Issueの調査、計画、実装を進める。'],
      ['design', 'Create a visual design.'],
      ['slides', 'Make slides.'],
      ['other', 'Review a design.'],
      ['agent-teams-coding', 'Manage a team.'],
      ['desktop-e2e-test', 'Desktop automation.'],
    ] as const;
    for (const [id, description] of packages) {
      const folder = join(homePath, '.codex', 'skills', id);
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, 'SKILL.md'),
        `---\nname: ${id}\ndescription: ${description}\n---\nTest.`,
      );
    }
    const { run, appendDelta, finishAndAdvance, startProviderTurn } = chatImportRouter(
      homePath,
      'ask',
    );
    const ids = async () =>
      (await new SkillSettingsService({ homePath }).listCatalog()).items
        .map((i) => i.ref.skillId)
        .sort();
    await run('Codex から実装系スキルを導入してきて');
    expect(await ids()).toEqual(
      packages
        .slice(0, 6)
        .map(([name]) => name)
        .sort(),
    );
    await run('Codexからdesign、slidesのSkillを取り込んで');
    expect(await ids()).toEqual(
      packages
        .slice(0, 8)
        .map(([name]) => name)
        .sort(),
    );
    expect(appendDelta.mock.calls.map((call) => call[3])).toEqual([
      '取り込みました。',
      '取り込みました。',
    ]);
    expect(startProviderTurn).not.toHaveBeenCalled();
    expect(electron.showOpenDialog).not.toHaveBeenCalled();
    await run('Codexから映像系Skillを導入してきて');
    expect(finishAndAdvance).toHaveBeenLastCalledWith('task', 't', 'failed');
    expect(appendDelta.mock.calls.at(-1)?.[3]).toBe('用途に合うSkillが見つかりませんでした。');
    await run('Codexからdesign、missingのSkillを取り込んで');
    expect(finishAndAdvance).toHaveBeenLastCalledWith('task', 't', 'failed');
    expect(appendDelta.mock.calls.at(-1)?.[3]).not.toEqual('取り込みました。');
  } finally {
    await rm(homePath, { recursive: true, force: true });
  }
});
