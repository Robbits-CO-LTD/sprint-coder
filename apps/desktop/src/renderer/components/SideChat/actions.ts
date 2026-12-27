import type { SideChatView } from '@sprint-coder/contracts';
import { useAppStore } from '../../store/appStore';
import { isMacPlatform } from '../../lib/sidebar-preference';

export const shortcut = isMacPlatform() ? '⌘;' : 'Ctrl+;';

export function setSideDraft(taskId: string, text: string) {
  useAppStore.setState((s) => ({
    sideChatDraftByTask: { ...s.sideChatDraftByTask, [taskId]: text },
  }));
}
export function setQuote(taskId: string, quote?: string) {
  useAppStore.setState((s) => ({
    sideChatQuoteByTask: { ...s.sideChatQuoteByTask, [taskId]: quote },
  }));
}
export function receiveSideChat(view: SideChatView) {
  useAppStore.setState((s) => {
    if (
      (s.sideChatViewByTask[view.taskId]?.revision ?? -1) >= view.revision ||
      s.tasks.some((t) => t.id === view.taskId && t.archived)
    )
      return s;
    return { sideChatViewByTask: { ...s.sideChatViewByTask, [view.taskId]: view } };
  });
}
export function openSideChat() {
  useAppStore.setState({ sideChatOpen: true });
  document.querySelector<HTMLTextAreaElement>('.side-chat-input')?.focus();
}
export function closeSideChat() {
  useAppStore.setState({ sideChatOpen: false });
  document.querySelector<HTMLTextAreaElement>('[data-testid="composer-textarea"]')?.focus();
}
export function toggleSideChat() {
  if (useAppStore.getState().sideChatOpen) closeSideChat();
  else openSideChat();
}
export function sideChatShortcut(event: KeyboardEvent) {
  if (event.key !== ';' && event.code !== 'Semicolon') return;
  if (
    event.repeat ||
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.shiftKey ||
    event.altKey
  )
    return;
  if (isMacPlatform() ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
  if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
  event.preventDefault();
  toggleSideChat();
}

const sending = new Set<string>();
export async function askSideChat(
  taskId: string,
  text: string,
  quote?: string,
): Promise<string | null> {
  const api = window.sprintCoder?.sideChat;
  if (!api) return 'サイドチャットを利用できません。';
  if (!text.trim() || text.trim().length > 20000) return '質問は1〜20,000文字で入力してください。';
  if (sending.has(taskId) || useAppStore.getState().sideChatViewByTask[taskId]?.running)
    return '回答中です。回答を待つか停止してください。';
  // The picker already shows the new model while Main still holds the previous connection.
  if (useAppStore.getState().modelSelectionPendingByTask[taskId])
    return 'モデルを切り替えています。終わってからもう一度送ってください。';
  sending.add(taskId);
  try {
    receiveSideChat(await api.send({ taskId, text, ...(quote ? { quote } : {}) }));
    return null;
  } catch {
    return '質問を送信できませんでした。回答中の場合は停止してからお試しください。';
  } finally {
    sending.delete(taskId);
  }
}

export async function runSideCommand(taskId: string, draft: string, question: string) {
  openSideChat();
  const error = question ? await askSideChat(taskId, question) : null;
  const state = useAppStore.getState();
  if (error) state.showToast(error);
  else if (state.draftByTask[taskId] === draft) state.setDraft(taskId, '');
}

export type AdviceRoute = 'start' | 'queue' | 'stop';
export async function sendAdvice(taskId: string, text: string, route: AdviceRoute) {
  const state = useAppStore.getState();
  const body = 'サイドチャットからの助言:\n' + text.trim();
  if (route === 'start')
    return state.startTurn(taskId, body, [], [], undefined, false, false, 'advice');
  const sent =
    route === 'queue'
      ? await state.queueMessage(taskId, body, [], 'advice')
      : (await state.stopAndSend(taskId, body, [], 'advice')).completed;
  return sent
    ? null
    : (useAppStore.getState().error ?? 'メインの状態を確認して、もう一度お試しください。');
}
