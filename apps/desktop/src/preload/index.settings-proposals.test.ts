// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import {
  IPC_CHANNELS,
  type SettingsProposalView,
  type SprintCoderApi,
} from '@sprint-coder/contracts';

const bridge = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  ipcRenderer: bridge,
}));
await import('./index');
const api: SprintCoderApi = bridge.expose.mock.calls[0]![1];
const proposal: SettingsProposalView = {
  id: 'proposal-1',
  taskId: 'task-1',
  turnId: 'turn-1',
  revision: 1,
  action: 'check_github_login',
  phase: 'approval',
  target: 'github.com',
};

beforeEach(() => bridge.invoke.mockReset());

it('reads the current proposal for the specified task and rejects extra reply fields', async () => {
  bridge.invoke.mockImplementationOnce(
    async (_channel: string, envelope: { requestId: string }) => ({
      ok: true,
      requestId: envelope.requestId,
      value: proposal,
    }),
  );
  await expect(api.settingsProposals.get('task-1')).resolves.toEqual(proposal);
  expect(bridge.invoke).toHaveBeenCalledWith(
    IPC_CHANNELS.settingsProposalsGet,
    expect.objectContaining({ taskId: 'task-1', payload: { taskId: 'task-1' } }),
  );
  bridge.invoke.mockImplementationOnce(
    async (_channel: string, envelope: { requestId: string }) => ({
      ok: true,
      requestId: envelope.requestId,
      value: { ...proposal, rawOutput: 'synthetic-private-output' },
    }),
  );
  await expect(api.settingsProposals.get('task-1')).rejects.toThrow();
});

it('submits only the user decision with its task, proposal and revision', async () => {
  const decision = {
    id: 'proposal-1',
    taskId: 'task-1',
    revision: 1,
    decision: 'approve',
  } as const;
  bridge.invoke.mockImplementationOnce(
    async (_channel: string, envelope: { requestId: string }) => ({
      ok: true,
      requestId: envelope.requestId,
      value: undefined,
    }),
  );
  await expect(api.settingsProposals.decide(decision)).resolves.toBeUndefined();
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith(
    IPC_CHANNELS.settingsProposalsDecide,
    expect.objectContaining({ taskId: 'task-1', payload: decision }),
  );
  const untrusted = { ...decision, files: [] };
  await expect(api.settingsProposals.decide(untrusted)).rejects.toThrow();
  expect(bridge.invoke).toHaveBeenCalledOnce();
});

it('drops malformed updates and cleans up exactly its own event listener', () => {
  const listener = vi.fn();
  const unsubscribe = api.settingsProposals.subscribe(listener);
  const [channel, receive] = bridge.on.mock.lastCall!;
  expect(channel).toBe(IPC_CHANNELS.settingsProposalsUpdated);
  receive({}, { ...proposal, revision: 0 });
  receive({}, { ...proposal, rawOutput: 'synthetic-private-output' });
  receive({ frame: 'never forwarded' }, proposal);
  expect(listener).toHaveBeenCalledExactlyOnceWith(proposal);
  unsubscribe();
  expect(bridge.removeListener).toHaveBeenCalledExactlyOnceWith(channel, receive);
});

it('passes through Main-issued Skill choices and previews and sends the chosen opaque ID', async () => {
  const choice = { id: 'choice-1', label: 'Imported Skill' };
  const selection: SettingsProposalView = {
    ...proposal,
    action: 'install_skill_draft',
    phase: 'selection',
    target: '',
    choices: [choice],
  };
  const preview: SettingsProposalView = {
    ...proposal,
    action: 'install_skill_draft',
    revision: 2,
    target: choice.label,
    files: [{ path: 'SKILL.md', content: '<p>literal draft text</p>' }],
  };
  bridge.invoke
    .mockImplementationOnce(async (_channel: string, envelope: { requestId: string }) => ({
      ok: true,
      requestId: envelope.requestId,
      value: selection,
    }))
    .mockImplementationOnce(async (_channel: string, envelope: { requestId: string }) => ({
      ok: true,
      requestId: envelope.requestId,
      value: undefined,
    }));

  await expect(api.settingsProposals.get('task-1')).resolves.toEqual(selection);
  const input = {
    id: 'proposal-1',
    taskId: 'task-1',
    revision: 1,
    decision: 'select',
    choiceId: choice.id,
  } as const;
  await expect(api.settingsProposals.decide(input)).resolves.toBeUndefined();
  expect(bridge.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.settingsProposalsDecide,
    expect.objectContaining({ payload: input }),
  );

  const listener = vi.fn();
  const unsubscribe = api.settingsProposals.subscribe(listener);
  const [, receive] = bridge.on.mock.lastCall!;
  receive({}, preview);
  receive({}, { ...preview, files: [{ path: '/private/path', content: 'invalid path' }] });
  expect(listener).toHaveBeenCalledExactlyOnceWith(preview);
  unsubscribe();
});
