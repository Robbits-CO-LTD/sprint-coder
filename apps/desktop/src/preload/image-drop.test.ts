// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createImageDropCapture } from './image-drop';

type ImportDrop = Parameters<typeof createImageDropCapture>[1]['importDrop'];

function fixture() {
  const host = document.createElement('div');
  const editor = document.createElement('div');
  editor.className = 'composer-editor';
  editor.dataset.imageDropTask = 'task-a';
  editor.dataset.imageDropSelection = 'selection-a';
  const input = document.createElement('textarea');
  editor.append(input);
  host.append(editor);
  document.body.append(host);
  const pathForFile = vi.fn((file: File) =>
    file.name === 'memory' ? '' : `/fixtures/${file.name}`,
  );
  const importDrop = vi.fn<ImportDrop>().mockResolvedValue({
    taskId: 'task-a',
    added: 1,
    rejected: [],
  });
  const capture = createImageDropCapture(document, {
    pathForFile,
    importDrop,
    newOperationId: () => 'drop-operation',
  });
  const listener = vi.fn();
  const unsubscribe = capture.subscribe(listener);

  return { capture, host, editor, input, listener, unsubscribe, pathForFile, importDrop };
}

function drag(
  target: Node,
  options: {
    trusted?: boolean;
    handled?: boolean;
    relatedTarget?: Node;
    names?: string[];
    filePayload?: boolean;
  } = {},
): DragEvent {
  const files = (options.names ?? []).map((name) => new File(['fixture'], name));
  return {
    target,
    relatedTarget: options.relatedTarget ?? null,
    isTrusted: options.trusted ?? true,
    defaultPrevented: options.handled ?? true,
    dataTransfer: {
      types: options.filePayload === false ? ['text/plain'] : ['Files'],
      items: [],
      files: { length: files.length, item: (index: number) => files[index] ?? null },
    },
  } as unknown as DragEvent;
}

afterEach(() => document.body.replaceChildren());

describe('isolated image drop capture', () => {
  it('notifies start before importing files from one trusted, handled drop', async () => {
    const { capture, input, listener, importDrop } = fixture();
    capture.updateActivity({ active: false, generation: 7 });
    importDrop.mockImplementationOnce(async () => {
      expect(listener.mock.calls).toEqual([
        [{ phase: 'start', taskId: 'task-a', operationId: 'drop-operation' }],
      ]);
      return { taskId: 'task-a', added: 1, rejected: [] };
    });

    capture.dragenter(drag(input));
    const drop = drag(input, { names: ['image.png'] });
    capture.drop(drop);
    capture.drop(drop);
    await Promise.resolve();

    expect(importDrop).toHaveBeenCalledExactlyOnceWith(
      {
        taskId: 'task-a',
        selectionIdentity: 'selection-a',
        generation: 7,
        paths: ['/fixtures/image.png'],
      },
      'drop-operation',
    );
    expect(listener).toHaveBeenLastCalledWith({
      phase: 'result',
      taskId: 'task-a',
      operationId: 'drop-operation',
      added: 1,
      rejected: [],
    });
  });

  it('refuses untrusted, unhandled and text drops and waits for the initial Main activity', () => {
    const { capture, input, listener, pathForFile } = fixture();
    const localDrop = drag(input, { names: ['image.png'] });
    capture.dragenter(drag(input));
    capture.drop(localDrop);
    capture.updateActivity({ active: false, generation: 0 });

    capture.dragenter(drag(input, { trusted: false }));
    capture.drop(localDrop);
    capture.dragenter(drag(input));
    capture.drop(drag(input, { names: ['image.png'], trusted: false }));
    capture.drop(drag(input, { names: ['image.png'], handled: false }));
    capture.dragenter(drag(input, { filePayload: false }));
    capture.drop(localDrop);

    expect(listener).not.toHaveBeenCalled();
    expect(pathForFile).not.toHaveBeenCalled();
  });

  it('requires leaving the input before nested drag events can rearm after activity', async () => {
    const { capture, editor, input, importDrop } = fixture();
    capture.updateActivity({ active: false, generation: 3 });
    capture.dragenter(drag(input));
    capture.updateActivity({ active: true, generation: 4 });
    capture.updateActivity({ active: false, generation: 4 });
    capture.dragover(drag(input));
    capture.dragenter(drag(editor));
    capture.dragleave(drag(input, { relatedTarget: editor }));
    capture.drop(drag(input, { names: ['stale.png'] }));
    expect(importDrop).not.toHaveBeenCalled();

    capture.dragenter(drag(input));
    capture.dragleave(drag(input, { relatedTarget: document.body }));
    capture.dragenter(drag(input));
    capture.drop(drag(input, { names: ['fresh.png'] }));
    expect(importDrop).toHaveBeenCalledOnce();
    await Promise.resolve();
  });

  it.each(['task', 'selection', 'relocation'])(
    'rejects a gesture after a %s change even when the DOM is restored before the drop',
    (change) => {
      const { capture, host, editor, input, listener, pathForFile } = fixture();
      capture.updateActivity({ active: false, generation: 1 });
      capture.dragenter(drag(input));
      if (change === 'task') {
        editor.dataset.imageDropTask = 'task-b';
        editor.dataset.imageDropTask = 'task-a';
      } else if (change === 'selection') {
        editor.dataset.imageDropSelection = 'selection-b';
        editor.dataset.imageDropSelection = 'selection-a';
      } else {
        host.remove();
        document.body.append(host);
      }
      capture.dragenter(drag(editor));
      capture.drop(drag(input, { names: ['stale.png'] }));
      expect(listener).not.toHaveBeenCalled();
      expect(pathForFile).not.toHaveBeenCalled();
    },
  );

  it('invalidates on window blur and permits another gesture after a trusted drag ends', async () => {
    const { capture, input, importDrop } = fixture();
    capture.updateActivity({ active: false, generation: 1 });
    capture.dragenter(drag(input));
    capture.blur(drag(input));
    capture.dragend(drag(input, { trusted: false }));
    capture.dragenter(drag(input));
    capture.drop(drag(input, { names: ['stale.png'] }));
    expect(importDrop).not.toHaveBeenCalled();

    capture.dragenter(drag(input));
    capture.blur(drag(input));
    capture.dragend(drag(input));
    capture.dragenter(drag(input));
    capture.drop(drag(input, { names: ['fresh.png'] }));
    expect(importDrop).toHaveBeenCalledOnce();
    await Promise.resolve();
  });

  it('bounds native paths and reports both local rejections and Main results', async () => {
    const { capture, input, listener, importDrop, pathForFile } = fixture();
    importDrop.mockResolvedValueOnce({
      taskId: 'task-a',
      added: 1,
      rejected: ['別の画像は非対応の形式です。'],
      refreshCapability: true,
    });
    capture.updateActivity({ active: false, generation: 1 });
    capture.dragenter(drag(input));
    capture.drop(drag(input, { names: ['a.png', 'memory', 'a.png', 'b.png', 'excess.png'] }));
    await Promise.resolve();

    expect(pathForFile).toHaveBeenCalledTimes(4);
    expect(importDrop.mock.lastCall?.[0]).toMatchObject({
      paths: ['/fixtures/a.png', '/fixtures/b.png'],
    });
    expect(listener).toHaveBeenLastCalledWith({
      phase: 'result',
      taskId: 'task-a',
      operationId: 'drop-operation',
      added: 1,
      refreshCapability: true,
      rejected: [
        '端末に保存された画像ファイルをドロップしてください。',
        '同じファイルが複数選ばれています。',
        '一度に添付できる画像は最大4枚です。',
        '別の画像は非対応の形式です。',
      ],
    });
  });

  it('serializes imports by task and settles without forwarding exceptions or retrying', async () => {
    const { capture, input, listener, importDrop } = fixture();
    let fail!: (error: Error) => void;
    importDrop.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
    capture.updateActivity({ active: false, generation: 1 });
    capture.dragenter(drag(input));
    capture.drop(drag(input, { names: ['first.png'] }));
    capture.dragenter(drag(input));
    capture.drop(drag(input, { names: ['second.png'] }));

    fail(new Error('/private/path'));
    await Promise.resolve();
    expect(importDrop).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenLastCalledWith({
      phase: 'result',
      taskId: 'task-a',
      operationId: 'drop-operation',
      added: 0,
      rejected: ['画像を取り込めませんでした。画像を選び直してください。'],
    });
  });
});
