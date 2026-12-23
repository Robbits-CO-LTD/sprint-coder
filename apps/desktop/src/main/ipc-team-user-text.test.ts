import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS, publicErrorSchema } from '@sprint-coder/contracts';
import { IpcRouter, TaskMailbox, toPublicError } from './ipc';
import { UpdateInstallMutationGate } from './update-install-mutation-gate';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: {},
  dialog: {},
  ipcMain: { on: vi.fn() },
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

type Handler = (input: Record<string, unknown>, event: unknown, envelope: unknown) => unknown;

/** The handlers as Main registers them. Every Worker, CLI or API, starts behind the coordinator. */
function router() {
  const subject = Object.create(IpcRouter.prototype) as { register(): void };
  const handlers = new Map<string, Handler>();
  const sendToWorker = vi.fn(async (input: unknown) => input);
  const hireWorker = vi.fn(async (input: unknown) => input);
  Object.assign(subject, {
    handle: (channel: string, _input: unknown, _output: unknown, handler: Handler) =>
      handlers.set(channel, handler),
    mailbox: new TaskMailbox(),
    pendingPermissionChanges: new Set<string>(),
    updateInstallMutationGate: new UpdateInstallMutationGate(),
    window: { webContents: { once: vi.fn() } },
    teamCoordinator: { sendToWorker, hireWorker },
  });
  subject.register();
  const call = (channel: string, input: Record<string, unknown>): Promise<unknown> => {
    const payload = { taskId: 'task-1', ...input };
    return Promise.resolve(
      handlers.get(channel)!(payload, {}, { operationId: 'op-1', taskId: 'task-1', payload }),
    );
  };
  return { call, sendToWorker, hireWorker };
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('the text was not refused');
    },
    (error: unknown) => publicErrorSchema.parse(toPublicError(error)),
  );

describe('what the user writes to a Worker', () => {
  it.each([
    ['DB_PASSWORD=changeme で試す', '依頼 の1行目の「DB_PASSWORD=[REDACTED]」'],
    ['接続を直す\n\npassword: string を足す', '依頼 の3行目の「password: [REDACTED]」'],
    ['curl https://admin:changeme@db.internal/ を試す', '依頼 の1行目'],
    ['Cookie: session=changeme12', '依頼'],
    ['{"token":12345678901}', '依頼'],
    ['{"password":123}', '依頼'],
  ])('is refused before the Worker starts, and names the place: %s', async (content, place) => {
    const { call, sendToWorker } = router();
    const error = await failure(call(IPC_CHANNELS.teamsSend, { targetAgentId: 'w', content }));
    expect(sendToWorker).not.toHaveBeenCalled();
    expect(error).toMatchObject({ code: 'INVALID_REQUEST', retryable: false });
    expect(error.userMessage).toContain(place);
    expect(error.userMessage).toContain('書き直して');
    expect(error.userMessage).not.toContain('changeme');
  });

  it('keeps the whole advice, however many places there are', async () => {
    const { call } = router();
    const content = Array.from(
      { length: 40 },
      (_, at) => `${'LONG_NAME_'.repeat(5)}${at}_PASSWORD=changeme`,
    ).join('\n');
    const error = await failure(call(IPC_CHANNELS.teamsSend, { targetAgentId: 'w', content }));
    expect(error.userMessage).toMatch(/書き直してから、もう一度送ってください。$/u);
    expect(error.userMessage).toContain('ほか');
  });

  it.each(['role', 'objective'])('is refused in the %s of a Worker as well', async (field) => {
    const { call, hireWorker } = router();
    const error = await failure(
      call(IPC_CHANNELS.teamsHireWorker, {
        role: '調査',
        objective: '調べる',
        [field]: 'DB_PASSWORD=changeme',
      }),
    );
    expect(hireWorker).not.toHaveBeenCalled();
    expect(error.userMessage).toContain(field === 'role' ? '役割' : '目的');
  });

  it('goes on unchanged where it holds no value', async () => {
    const { call, sendToWorker, hireWorker } = router();
    const content = 'ログインの password の検査を直す\r\n- 失敗の試験も足す\n';
    await call(IPC_CHANNELS.teamsSend, { targetAgentId: 'w', content });
    expect(sendToWorker).toHaveBeenCalledWith({ taskId: 'task-1', targetAgentId: 'w', content });
    await call(IPC_CHANNELS.teamsHireWorker, { role: '調査', objective: content });
    expect(hireWorker).toHaveBeenCalledOnce();
  });
});
