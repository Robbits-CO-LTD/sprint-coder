import { afterEach, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EffectiveWorkspaceSet } from '@sprint-coder/contracts';
import type { RuntimeCanonicalEvent } from '../runtime-host/protocol';
import { IpcRouter } from './ipc';
import { TurnStreamingResources } from './turn-streaming-resources';
import { watchWorkspace } from './workspace-watcher';
import { readWorkspaceTextFile } from './workspace-file';
import type * as WorkspaceWatcherModule from './workspace-watcher';
import type * as WorkspaceFileModule from './workspace-file';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: {},
  dialog: {},
  ipcMain: {},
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
vi.mock('./workspace-watcher', async (importOriginal) => ({
  ...(await importOriginal<typeof WorkspaceWatcherModule>()),
  watchWorkspace: vi.fn(),
}));
vi.mock('./workspace-file', async (importOriginal) => ({
  ...(await importOriginal<typeof WorkspaceFileModule>()),
  readWorkspaceTextFile: vi.fn(() => 'current preview'),
}));

type Router = {
  pushReasoning(taskId: string, turnId: string, text: string): void;
  startWorkspaceWatch(taskId: string, turnId: string, workspace: EffectiveWorkspaceSet): void;
  handleRuntimeEvent(
    kind: 'codex',
    taskId: string,
    turnId: string,
    event: RuntimeCanonicalEvent,
  ): void;
};

const resourcesToDispose: TurnStreamingResources[] = [];
function fixture() {
  const emit = vi.fn();
  const resources = new TurnStreamingResources(emit);
  resourcesToDispose.push(resources);
  const router = Object.create(IpcRouter.prototype) as Router;
  const pushFileEdit = vi.fn();
  Object.assign(router, {
    turnStreamingResources: resources,
    mailbox: { run: (_task: string, action: () => unknown) => Promise.resolve(action()) },
    canceledRuntimeTurns: new Set(),
    turnRuntimes: new Map([['turn', 'codex']]),
    pushFileEdit,
  });
  return { resources, router, emit, pushFileEdit };
}

afterEach(() => {
  for (const resources of resourcesToDispose.splice(0)) resources.dispose();
  vi.clearAllMocks();
  vi.useRealTimers();
});

it('uses get-only reasoning for the Mock sink and late CLI events even while runtime ownership remains', async () => {
  vi.useFakeTimers();
  const { resources, router, emit } = fixture();
  // MockRuntimeAdapter's reasoning callback delegates directly to this same router method.
  const mockSink = (text: string) => router.pushReasoning('task', 'turn', text);
  mockSink('not started\n');
  expect(resources.size).toBe(0);
  resources.begin('task', 'turn');
  mockSink('safe before close\n');
  resources.release('turn');
  mockSink('late Mock input\n');
  router.handleRuntimeEvent('codex', 'task', 'turn', {
    type: 'reasoning',
    text: 'late CLI input\n',
  });
  await Promise.resolve();
  expect(emit).toHaveBeenCalledExactlyOnceWith('task', 'turn', {
    text: 'safe before close\n',
    truncated: false,
  });
  expect(resources.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels the unanswered cards before a CLI Turn that ended moves to synthesizing (issue #1170)', async () => {
  const { router } = fixture();
  const order: string[] = [];
  const handleRuntimeFailure = vi.fn();
  Object.assign(router, {
    approvalCoordinator: {
      cancelUnansweredForTurn: vi.fn((taskId: string, turnId: string) =>
        order.push(`cancel:${taskId}:${turnId}`),
      ),
    },
    persistence: {
      changeStage: vi.fn((_taskId: string, _turnId: string, stage: string) => {
        order.push(`stage:${stage}`);
        return { type: 'stage.changed', stage };
      }),
    },
    publish: vi.fn(),
    handleRuntimeFailure,
  });

  router.handleRuntimeEvent('codex', 'task', 'turn', { type: 'stage', stage: 'executing' });
  router.handleRuntimeEvent('codex', 'task', 'turn', { type: 'stage', stage: 'synthesizing' });
  await vi.waitFor(() => expect(order).toHaveLength(3));

  // Only the end of the Turn withdraws cards, and it does so before the stage is persisted.
  expect(order).toEqual(['stage:executing', 'cancel:task:turn', 'stage:synthesizing']);
  expect(handleRuntimeFailure).not.toHaveBeenCalled();
});

it('goes on with a CLI Turn that reports its usage', async () => {
  const { router } = fixture();
  const changeStage = vi.fn(() => ({ type: 'stage.changed' }));
  const handleRuntimeFailure = vi.fn();
  const publish = vi.fn();
  Object.assign(router, {
    turnApprovals: { cancelTurn: vi.fn() },
    persistence: { changeStage },
    publish,
    handleRuntimeFailure,
  });
  router.handleRuntimeEvent('codex', 'task', 'turn', {
    type: 'usage',
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      providerCost: null,
      source: 'runtime_observed',
    },
  });
  router.handleRuntimeEvent('codex', 'task', 'turn', { type: 'stage', stage: 'executing' });
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  // An event with no branch of its own is taken for the end of the Turn.
  expect(changeStage).toHaveBeenCalledExactlyOnceWith('task', 'turn', 'executing');
  expect(handleRuntimeFailure).not.toHaveBeenCalled();
});

it('checks captured watcher-group validity before reading files after replace, release or dispose', () => {
  const { resources, router, pushFileEdit } = fixture();
  const callbacks: Array<(path: string) => void> = [];
  const stops: ReturnType<typeof vi.fn>[] = [];
  vi.mocked(watchWorkspace).mockImplementation((_path, callback) => {
    callbacks.push(callback);
    const stop = vi.fn();
    stops.push(stop);
    return { stop };
  });
  const workspace: EffectiveWorkspaceSet = {
    source: 'task',
    projectId: null,
    primaryRootId: 'root',
    digest: 'workspace',
    roots: [
      {
        rootId: 'root',
        role: 'primary',
        label: 'root',
        status: 'available',
        path: join(tmpdir(), 'stream-preview'),
      },
    ],
  };
  router.startWorkspaceWatch('task', 'turn', workspace);
  expect(watchWorkspace).not.toHaveBeenCalled();
  resources.begin('task', 'turn');
  router.startWorkspaceWatch('task', 'turn', workspace);
  callbacks[0]!('file.txt');
  expect(readWorkspaceTextFile).toHaveBeenCalledTimes(1);
  expect(pushFileEdit).toHaveBeenCalledTimes(1);
  router.startWorkspaceWatch('task', 'turn', workspace);
  callbacks[0]!('stale.txt');
  expect(readWorkspaceTextFile).toHaveBeenCalledTimes(1);
  expect(stops[0]).toHaveBeenCalledTimes(1);
  resources.release('turn');
  callbacks[1]!('released.txt');
  expect(readWorkspaceTextFile).toHaveBeenCalledTimes(1);
  resources.begin('task', 'turn');
  router.startWorkspaceWatch('task', 'turn', workspace);
  callbacks[1]!('old-generation.txt');
  resources.dispose();
  callbacks[2]!('disposed.txt');
  router.startWorkspaceWatch('task', 'turn', workspace);
  expect(watchWorkspace).toHaveBeenCalledTimes(3);
  expect(readWorkspaceTextFile).toHaveBeenCalledTimes(1);
  expect(pushFileEdit).toHaveBeenCalledTimes(1);
  expect(stops.every((stop) => stop.mock.calls.length === 1)).toBe(true);
  expect(resources.size).toBe(0);
});
