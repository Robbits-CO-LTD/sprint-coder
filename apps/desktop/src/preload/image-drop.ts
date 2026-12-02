import {
  IMAGE_ATTACHMENT_MAX_COUNT,
  type DesktopControlActivity,
  type ImageAttachmentDropEvent,
} from '@sprint-coder/contracts';

type DropBinding = {
  taskId: string;
  selectionIdentity: string;
  generation: number;
};

type DropResult = Extract<ImageAttachmentDropEvent, { phase: 'result' }>;
type DropListener = (event: ImageAttachmentDropEvent) => void;

const EDITOR_SELECTOR = '.composer-editor';
const TASK_ATTRIBUTE = 'data-image-drop-task';
const SELECTION_ATTRIBUTE = 'data-image-drop-selection';
const REARM_REQUIRED_ATTRIBUTE = 'data-image-drop-rearm-required';
const INVALID_FILE = '端末に保存された画像ファイルをドロップしてください。';
const IMPORT_FAILED = '画像を取り込めませんでした。画像を選び直してください。';

function editorFor(target: EventTarget | null): Element | null {
  return target instanceof Element ? target.closest(EDITOR_SELECTOR) : null;
}

function carriesFiles(transfer: DataTransfer | null): boolean {
  return (
    transfer !== null &&
    (transfer.types.includes('Files') ||
      Array.from(transfer.items).some(({ kind }) => kind === 'file'))
  );
}

/** The caller observes native events in the isolated world after the window's capture guard. */
export function createImageDropCapture(
  document: Document,
  {
    pathForFile,
    newOperationId,
    importDrop,
  }: {
    pathForFile: (file: File) => string;
    newOperationId: () => string;
    importDrop: (
      input: DropBinding & { paths: string[] },
      operationId: string,
    ) => Promise<Pick<DropResult, 'taskId' | 'added' | 'rejected' | 'refreshCapability'>>;
  },
) {
  let activity: DesktopControlActivity | undefined;
  let gesture: {
    editor: Element;
    active: { ancestry: Set<Node>; binding: DropBinding } | null;
  } | null = null;
  let rearmRequiredEditor: Element | null = null;
  const pendingTasks = new Set<string>();
  const listeners = new Set<DropListener>();

  function invalidate(): void {
    // A nested dragenter can still follow (for example, over a replacement Composer after a
    // Task switch). Keep the invalidated gesture until an actual exit or drop.
    if (gesture === null) return;
    gesture.active = null;
    observer.disconnect();
  }

  function checkMutations(records: MutationRecord[]): void {
    const current = gesture;
    const active = current?.active;
    if (
      current !== null &&
      active != null &&
      records.some((record) =>
        record.type === 'attributes'
          ? record.target === current.editor
          : Array.from(record.removedNodes).some((node) => active.ancestry.has(node)),
      )
    )
      invalidate();
  }

  const observer = new MutationObserver(checkMutations);

  function showRearmRequired(editor: Element | null): void {
    if (rearmRequiredEditor === editor) return;
    rearmRequiredEditor?.removeAttribute(REARM_REQUIRED_ATTRIBUTE);
    rearmRequiredEditor = editor;
    rearmRequiredEditor?.setAttribute(REARM_REQUIRED_ATTRIBUTE, '');
  }

  function clear(): void {
    gesture = null;
    observer.disconnect();
    showRearmRequired(null);
  }

  function publish(event: ImageAttachmentDropEvent): void {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // A renderer listener cannot prevent the private operation from settling.
      }
    }
  }

  async function settle(
    binding: DropBinding,
    operationId: string,
    paths: string[],
    rejected: string[],
  ): Promise<void> {
    const { taskId } = binding;
    let added = 0;
    let refreshCapability: boolean | undefined;
    try {
      if (paths.length > 0) {
        const result = await importDrop({ ...binding, paths }, operationId);
        if (result.taskId !== taskId) throw new Error('Image drop response task mismatch');
        added = result.added;
        refreshCapability = result.refreshCapability;
        rejected.push(...result.rejected);
      }
    } catch {
      // IPC/decoder exceptions can include paths. Only a fixed, public message crosses the bridge.
      rejected.push(IMPORT_FAILED);
    } finally {
      pendingTasks.delete(taskId);
      publish({
        phase: 'result',
        taskId,
        operationId,
        added,
        rejected,
        ...(refreshCapability === undefined ? {} : { refreshCapability }),
      });
    }
  }

  function checkTarget(target: EventTarget | null): void {
    if (gesture === null) return;
    const editor = editorFor(target);
    if (editor === null) {
      clear();
      return;
    }
    if (editor !== gesture.editor) invalidate();
    // A replacement Composer has no state from the old gesture. This DOM marker only informs
    // its highlight and retry text; it is never consulted when granting a file read.
    showRearmRequired(gesture.active === null ? editor : null);
  }

  return {
    updateActivity(next: DesktopControlActivity): void {
      if (next.active || next.generation !== activity?.generation) invalidate();
      activity = next;
    },

    subscribe(listener: DropListener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    dragenter(event: DragEvent): void {
      if (!event.isTrusted || !carriesFiles(event.dataTransfer)) return;
      checkTarget(event.target);
      if (gesture !== null || activity === undefined || activity.active) return;
      const editor = editorFor(event.target);
      const taskId = editor?.getAttribute(TASK_ATTRIBUTE);
      const selectionIdentity = editor?.getAttribute(SELECTION_ATTRIBUTE);
      if (editor === null || !taskId) return;
      if (!selectionIdentity || pendingTasks.has(taskId)) {
        // The current hover cannot obtain a binding by waiting for the editor to become ready.
        gesture = { editor, active: null };
        showRearmRequired(editor);
        return;
      }

      // The editor itself may survive while SurfaceLayer physically reparents its portal host.
      const ancestry = new Set<Node>();
      for (let node: Element | null = editor; node !== null; node = node.parentElement)
        ancestry.add(node);
      gesture = {
        editor,
        active: {
          ancestry,
          binding: { taskId, selectionIdentity, generation: activity.generation },
        },
      };
      observer.observe(document, {
        subtree: true,
        childList: true,
        attributeFilter: [TASK_ATTRIBUTE, SELECTION_ATTRIBUTE],
      });
    },

    dragover(event: DragEvent): void {
      if (event.isTrusted) checkTarget(event.target);
    },

    dragleave(event: DragEvent): void {
      if (!event.isTrusted || gesture === null) return;
      const editor = editorFor(event.target);
      if (editor === null || (editor !== gesture.editor && editor !== rearmRequiredEditor)) return;
      // Chromium can omit relatedTarget on an external drag. Hit-test the new pointer position so
      // moving among descendants does not reset the binding or permit an invalidated one to rearm.
      checkTarget(event.relatedTarget ?? document.elementFromPoint(event.clientX, event.clientY));
    },

    dragend(event: DragEvent): void {
      if (event.isTrusted) clear();
    },

    blur(event: Event): void {
      if (event.isTrusted) invalidate();
    },

    drop(event: DragEvent): void {
      if (!event.isTrusted) return;
      checkMutations(observer.takeRecords());
      const captured = gesture;
      clear();
      if (
        !event.defaultPrevented ||
        captured === null ||
        captured.active === null ||
        activity === undefined ||
        activity.active ||
        activity.generation !== captured.active.binding.generation
      )
        return;
      const {
        editor,
        active: { binding },
      } = captured;
      if (
        !editor.isConnected ||
        editorFor(event.target) !== editor ||
        editor.getAttribute(TASK_ATTRIBUTE) !== binding.taskId ||
        editor.getAttribute(SELECTION_ATTRIBUTE) !== binding.selectionIdentity ||
        pendingTasks.has(binding.taskId)
      )
        return;
      const files = event.dataTransfer?.files;
      if (!files?.length) return;

      // Read from the native drop only, synchronously while the drag data store is accessible.
      const paths = new Set<string>();
      const rejected: string[] = [];
      for (let index = 0; index < Math.min(files.length, IMAGE_ATTACHMENT_MAX_COUNT); index++) {
        try {
          const file = files.item(index);
          const path = file === null ? '' : pathForFile(file);
          if (path === '') rejected.push(INVALID_FILE);
          else if (paths.has(path)) rejected.push('同じファイルが複数選ばれています。');
          else paths.add(path);
        } catch {
          rejected.push(INVALID_FILE);
        }
      }
      if (files.length > IMAGE_ATTACHMENT_MAX_COUNT)
        rejected.push(`一度に添付できる画像は最大${IMAGE_ATTACHMENT_MAX_COUNT}枚です。`);

      const operationId = newOperationId();
      pendingTasks.add(binding.taskId);
      publish({ phase: 'start', taskId: binding.taskId, operationId });
      void settle(binding, operationId, [...paths], rejected);
    },
  };
}
