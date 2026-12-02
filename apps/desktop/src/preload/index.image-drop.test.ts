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
