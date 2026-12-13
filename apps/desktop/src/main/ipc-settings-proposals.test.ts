import { randomUUID } from 'node:crypto';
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

function settingsRouter() {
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
