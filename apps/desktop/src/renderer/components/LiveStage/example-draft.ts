import { useAppStore } from '../../store/appStore';

/**
 * Puts an example from the start screen in the input of the Task it opened. Nothing is sent.
 *
 * The Task's stored draft may still be on its way. Whatever the person does in the meantime wins:
 * text already waiting, text written (or written and erased) during the read, and a move to
 * another Task all leave the input as it is. Says whether the example was put there.
 */
export async function offerExampleDraft(taskId: string, text: string): Promise<boolean> {
  const revision = () => useAppStore.getState().draftRevisionByTask[taskId] ?? 0;
  const before = revision();
  let stored = useAppStore.getState().draftByTask[taskId];
  if (stored === undefined) {
    try {
      stored = await window.sprintCoder?.tasks.getDraft?.(taskId);
    } catch {
      return false;
    }
  }
  // Read again after the wait: the store holds what the person has written since.
  const state = useAppStore.getState();
  if (state.selectedTaskId !== taskId || revision() !== before) return false;
  if ((state.draftByTask[taskId] ?? stored ?? '') !== '') return false;
  state.setDraft(taskId, text);
  return true;
}
