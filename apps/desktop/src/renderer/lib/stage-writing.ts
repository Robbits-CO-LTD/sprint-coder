import { useAppStore } from '../store/appStore';

// Whether the person is writing, for the one moment the live stage would come up by itself.
//
// The focus alone does not say so: the input takes it back after every message that is sent, which
// is just when Team work begins. What says so is text that is waiting, a composition in an IME, and
// a key pressed a moment ago.

export const COMPOSER = '[data-testid="composer-textarea"]';

/**
 * How long an input that was typed in and is empty again is left alone. Emptied by hand, it is
 * most often about to be written in another way, and a stage that came at once would come and go
 * under the person's fingers. After it, an empty input is an empty input.
 */
const PAUSE_MS = 3_000;

export function composerField(): HTMLTextAreaElement | null {
  return document.querySelector<HTMLTextAreaElement>(COMPOSER);
}

export type WritingWatch = {
  /** 0 when nobody is writing, the time left of a pause, or Infinity until something changes. */
  holdMs: () => number;
  /** Starts listening. `onChange` is called when a reason to hold may have ended. */
  start: () => () => void;
  onChange: (listener: () => void) => () => void;
};

export function watchWriting(taskId: string): WritingWatch {
  const listeners = new Set<() => void>();
  let composingIn: EventTarget | null = null;
  let typedAt = Number.NEGATIVE_INFINITY;

  const holdMs = () => {
    const state = useAppStore.getState();
    // The input is disabled while a message is on its way, and takes the focus back after it.
    if (state.sendingByTask[taskId] === true) return Infinity;
    const field = composerField();
    const active = document.activeElement;
    if (
      active !== field &&
      active instanceof HTMLElement &&
      active.matches('textarea, input, select, [contenteditable]:not([contenteditable="false"])')
    )
      return Infinity;
    // A field that went away mid-composition never tells of its end; it has no focus either.
    if (composingIn !== null && composingIn === active) return Infinity;
    if ((field?.value ?? '') !== '' || (state.draftByTask[taskId] ?? '') !== '') return Infinity;
    // A picture put in the input is a message begun.
    if (
      (state.draftAttachmentsByTask[taskId]?.length ?? 0) > 0 ||
      state.attachmentBusyByTask[taskId] === true ||
      state.attachmentDropByTask[taskId] !== undefined
    )
      return Infinity;
    return Math.max(0, typedAt + PAUSE_MS - Date.now());
  };

  const start = () => {
    const changed = () => listeners.forEach((listener) => listener());
    let settling: ReturnType<typeof setTimeout> | undefined;
    // The focus goes by way of the document from one field to the next: look once it has arrived.
    const settle = () => {
      clearTimeout(settling);
      settling = setTimeout(changed, 0);
    };
    const onInput = (event: Event) => {
      if (event.target === composerField()) typedAt = Date.now();
      settle();
    };
    const onCompositionStart = (event: Event) => {
      composingIn = event.target;
    };
    const onCompositionEnd = (event: Event) => {
      composingIn = null;
      onInput(event);
    };
    document.addEventListener('input', onInput, true);
    document.addEventListener('compositionstart', onCompositionStart, true);
    document.addEventListener('compositionend', onCompositionEnd, true);
    document.addEventListener('focusout', settle);
    const unsubscribe = useAppStore.subscribe((state, before) => {
      if (
        state.sendingByTask[taskId] !== before.sendingByTask[taskId] ||
        state.draftByTask[taskId] !== before.draftByTask[taskId] ||
        state.draftAttachmentsByTask[taskId] !== before.draftAttachmentsByTask[taskId] ||
        state.attachmentBusyByTask[taskId] !== before.attachmentBusyByTask[taskId] ||
        state.attachmentDropByTask[taskId] !== before.attachmentDropByTask[taskId]
      )
        settle();
    });
    return () => {
      clearTimeout(settling);
      unsubscribe();
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('compositionstart', onCompositionStart, true);
      document.removeEventListener('compositionend', onCompositionEnd, true);
      document.removeEventListener('focusout', settle);
    };
  };

  return {
    holdMs,
    start,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
