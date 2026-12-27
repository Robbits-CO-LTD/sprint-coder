// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { IPC_CHANNELS, type SprintCoderApi } from '@sprint-coder/contracts';

const bridge = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  pathForFile: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  ipcRenderer: bridge,
  webUtils: { getPathForFile: bridge.pathForFile },
}));

await import('./index');
const api: SprintCoderApi = bridge.expose.mock.calls[0]![1];

it('exposes only the result subscription and never accepts a renderer-dispatched file drop', () => {
  expect(Object.keys(api.attachments).filter((key) => /drop/i.test(key))).toEqual([
    'subscribeDrop',
  ]);
  const notify = vi.fn();
  const unsubscribe = api.attachments.subscribeDrop(notify);
  const editor = document.createElement('div');
  const textarea = document.createElement('textarea');
  editor.className = 'composer-editor';
  editor.dataset.imageDropTask = 'task-a';
  editor.dataset.imageDropSelection = 'selection-a';
  editor.append(textarea);
  document.body.append(editor);
  editor.addEventListener('drop', (event) => event.preventDefault());
  try {
    const activity = bridge.on.mock.calls.find(
      ([channel]) => channel === IPC_CHANNELS.desktopControlActivityEvent,
    );
    expect(activity).toBeDefined();
    activity?.[1]({}, { active: false, generation: 2 });
    bridge.pathForFile.mockReturnValue('/private/file.png');

    for (const type of ['dragenter', 'drop']) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const file = new File(['renderer bytes'], 'file.png');
      Object.defineProperty(event, 'dataTransfer', {
        value: { types: ['Files'], items: [], files: { length: 1, item: () => file } },
      });
      textarea.dispatchEvent(event);
    }

    expect(bridge.pathForFile).not.toHaveBeenCalled();
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
    editor.remove();
  }
});

it('binds every image read to the Task and validates bytes before returning them', async () => {
  const taskId = 'task-1';
  const imageId = 'a974a22d-34f8-45ae-9ab0-13fbfc990ce4';
  const reply = (value: unknown) =>
    bridge.invoke.mockImplementationOnce(
      async (_channel: string, envelope: { requestId: string }) => ({
        requestId: envelope.requestId,
        ok: true,
        value,
      }),
    );
  const bytes = { id: imageId, mimeType: 'image/png', base64: 'AAAA' };
  reply(bytes);
  await expect(api.images.readShown({ taskId, imageId })).resolves.toEqual(bytes);
  expect(bridge.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.imagesReadShown,
    expect.objectContaining({ taskId, payload: { taskId, imageId } }),
  );
  reply(bytes);
  await expect(api.attachments.readMessage({ taskId, attachmentId: imageId })).resolves.toEqual(
    bytes,
  );
  expect(bridge.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.attachmentsReadMessage,
    expect.objectContaining({ taskId, payload: { taskId, attachmentId: imageId } }),
  );
  const digest = 'a'.repeat(64);
  reply({ ...bytes, id: digest });
  await api.images.read(taskId, digest);
  expect(bridge.invoke).toHaveBeenLastCalledWith(
    IPC_CHANNELS.imagesRead,
    expect.objectContaining({ taskId, payload: { taskId, imageId: digest } }),
  );
  reply({ ...bytes, mimeType: 'image/svg+xml' });
  await expect(api.images.readShown({ taskId, imageId })).rejects.toBeDefined();
  bridge.invoke.mockReset();
});
