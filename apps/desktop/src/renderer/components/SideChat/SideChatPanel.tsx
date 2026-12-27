import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAppStore } from '../../store/appStore';
import { Markdown } from '../Markdown';
import {
  askSideChat,
  closeSideChat,
  receiveSideChat,
  sendAdvice,
  setQuote,
  setSideDraft,
  shortcut,
  type AdviceRoute,
} from './actions';
import './side-chat.css';

const examples = ['今なにをしている？', 'この進め方に危ない点はない？', 'ここまでを3行でまとめて'];

function selectedAnswer(button: HTMLButtonElement, text: string) {
  const body = button.closest('article')?.querySelector('.side-answer');
  const selection = window.getSelection();
  return selection && body?.contains(selection.anchorNode) && body.contains(selection.focusNode)
    ? selection.toString().trim() || text
    : text;
}

export function SideChatPanel({ taskId }: { taskId: string }) {
  const view = useAppStore((s) => s.sideChatViewByTask[taskId]);
  const draft = useAppStore((s) => s.sideChatDraftByTask[taskId] ?? '');
  const quote = useAppStore((s) => s.sideChatQuoteByTask[taskId]);
  const status = useAppStore((s) => s.turnByTask[taskId]?.status);
  const busy = status === 'running' || status === 'canceling';
  const input = useRef<HTMLTextAreaElement>(null);
  const confirmation = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const composing = useRef(false);
  const locked = useRef(false);
  // The question draft an advice was written in; it is spent once that advice is sent.
  const adviceDraft = useRef<string | null>(null);
  const [pending, setPending] = useState(false);
  const [advice, setAdvice] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    input.current?.focus();
    const api = window.sprintCoder?.sideChat;
    if (!api) return;
    void api
      .get(taskId)
      .then(receiveSideChat)
      .catch(() => setError('会話を読み込めませんでした。'));
  }, [taskId]);
  useLayoutEffect(() => {
    if (log.current && follow.current) log.current.scrollTop = log.current.scrollHeight;
  }, [view]);
  const confirming = advice !== null;
  useEffect(() => {
    if (confirming) confirmation.current?.focus();
    else input.current?.focus();
  }, [confirming]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3500);
    return () => clearTimeout(timer);
  }, [notice]);

  async function ask(text: string, sourceQuote?: string, fromDraft = false) {
    if (asking || view?.running) return;
    setAsking(true);
    setError('');
    follow.current = true;
    const failure = await askSideChat(taskId, text, sourceQuote);
    setAsking(false);
    if (failure) {
      setError(failure);
      return;
    }
    const state = useAppStore.getState();
    if (fromDraft && state.sideChatDraftByTask[taskId] === text) setSideDraft(taskId, '');
    if (fromDraft && state.sideChatQuoteByTask[taskId] === sourceQuote) setQuote(taskId);
    input.current?.focus();
  }
  async function stop() {
    try {
      await window.sprintCoder?.sideChat.cancel(taskId);
    } catch {
      setError('回答を停止できませんでした。');
    }
  }
  async function clear() {
    try {
      const api = window.sprintCoder?.sideChat;
      if (!api) return;
      receiveSideChat(await api.clear(taskId));
      setQuote(taskId);
      setAdvice(null);
      setError('');
      follow.current = true;
      input.current?.focus();
    } catch {
      setError('会話を消去できませんでした。');
    }
  }
  function editAdvice(text: string, sourceDraft: string | null = null) {
    adviceDraft.current = sourceDraft;
    setError('');
    setNotice('');
    setAdvice(text);
    confirmation.current?.focus();
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice('コピーしました');
    } catch {
      setError('コピーできませんでした。');
    }
  }
  async function confirm(route: AdviceRoute) {
    if (locked.current || !advice?.trim()) return;
    locked.current = true;
    setPending(true);
    setError('');
    try {
      const reason = await sendAdvice(taskId, advice, route);
      if (reason) {
        setError(reason);
        return;
      }
      const sent = adviceDraft.current;
      if (sent !== null && useAppStore.getState().sideChatDraftByTask[taskId] === sent)
        setSideDraft(taskId, '');
      setAdvice(null);
      setNotice(route === 'queue' ? '今の作業のあとに伝わります' : 'メインに送りました');
    } catch {
      setError('助言を送信できませんでした。');
    } finally {
      locked.current = false;
      setPending(false);
    }
  }
  return (
    <aside
      className="side-chat"
      data-testid="side-chat-panel"
      aria-label="サイドチャット"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || composing.current) return;
        event.preventDefault();
        event.stopPropagation();
        if (pending) return;
        if (advice !== null) setAdvice(null);
        else if (view?.running) void stop();
        else closeSideChat();
      }}
    >
      <header>
        <div>
          <h2>サイドチャット</h2>
          <small>メインは{status === 'canceling' ? '停止中' : busy ? '作業中' : '待機中'}</small>
        </div>
        <button
          type="button"
          disabled={!view?.messages.length || pending}
          onClick={() => void clear()}
        >
          消去
        </button>
        <button type="button" title={'閉じる（' + shortcut + '）'} onClick={closeSideChat}>
          閉じる
        </button>
      </header>
      <div
        className="side-log"
        ref={log}
        tabIndex={0}
        role="region"
        aria-label="サイドチャットの会話"
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
        }}
      >
        {!view && !error && <p>読み込み中…</p>}
        {view?.messages.length === 0 && (
          <div className="side-empty">
            <p>メインの会話を読みながら、別の相談ができます。</p>
            {examples.map((text) => (
              <button type="button" key={text} disabled={asking} onClick={() => void ask(text)}>
                {text}
              </button>
            ))}
          </div>
        )}
        {view?.messages.map((m, index) => {
          const previous = view.messages[index - 1];
          return (
            <article key={m.id} className={'side-' + m.role}>
              <small>
                {m.role === 'user' ? 'あなた' : 'サイドチャット'}
                {m.state === 'streaming'
                  ? ' · 回答中…'
                  : m.state === 'canceled'
                    ? ' · 停止しました'
                    : ''}
              </small>
              {m.quote && <blockquote>{m.quote}</blockquote>}
              <div className="side-answer markdown">
                <Markdown content={m.text} isStreaming={m.state === 'streaming'} />
              </div>
              {m.role === 'assistant' && m.text && (
                <div className="side-buttons">
                  <button
                    type="button"
                    disabled={pending}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => editAdvice(selectedAnswer(e.currentTarget, m.text))}
                  >
                    メインに伝える
                  </button>
                  <button type="button" onClick={() => void copy(m.text)}>
                    コピー
                  </button>
                </div>
              )}
              {m.state === 'failed' && (
                <>
                  <p role="alert">{m.error}</p>
                  {previous?.role === 'user' && (
                    <button
                      type="button"
                      disabled={view.running || asking}
                      onClick={() => void ask(previous.text, previous.quote ?? undefined)}
                    >
                      もう一度聞く
                    </button>
                  )}
                </>
              )}
            </article>
          );
        })}
      </div>
      <footer>
        {notice && <div role="status">{notice}</div>}
        {error && <div role="alert">{error}</div>}
        {advice !== null ? (
          <>
            <label>
              サイドチャットからの助言:
              <textarea
                ref={confirmation}
                rows={5}
                value={advice}
                disabled={pending}
                onChange={(e) => setAdvice(e.target.value)}
              />
            </label>
            <div className="side-buttons">
              <button
                type="button"
                className="side-primary"
                disabled={pending || !advice.trim()}
                onClick={() => void confirm(busy ? 'queue' : 'start')}
              >
                {busy ? '今の作業のあとに伝える' : 'メインに送る'}
              </button>
              {busy && (
                <button
                  type="button"
                  disabled={pending || !advice.trim() || status === 'canceling'}
                  onClick={() => void confirm('stop')}
                >
                  作業を止めて今すぐ伝える
                </button>
              )}
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  setAdvice(null);
                  setError('');
                }}
              >
                戻る
              </button>
            </div>
          </>
        ) : (
          <>
            {quote && (
              <div className="side-quote">
                <blockquote>{quote}</blockquote>
                <button type="button" onClick={() => setQuote(taskId)}>
                  引用を外す
                </button>
              </div>
            )}
            <textarea
              className="side-chat-input"
              ref={input}
              rows={3}
              placeholder="別の質問をする"
              aria-label="サイドチャットの質問"
              value={draft}
              onChange={(e) => setSideDraft(taskId, e.target.value)}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={() => {
                composing.current = false;
              }}
              onKeyDown={(event) => {
                if (
                  event.key !== 'Enter' ||
                  event.shiftKey ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229 ||
                  composing.current
                )
                  return;
                event.preventDefault();
                if (draft.trim()) void ask(draft, quote, true);
              }}
            />
            <div className="side-buttons">
              <button
                type="button"
                disabled={!draft.trim()}
                onClick={() => editAdvice(draft, draft)}
              >
                メインに伝える
              </button>
              {view?.running ? (
                <button type="button" className="side-primary" onClick={() => void stop()}>
                  停止
                </button>
              ) : (
                <button
                  type="button"
                  className="side-primary"
                  disabled={!draft.trim() || asking || !view}
                  onClick={() => void ask(draft, quote, true)}
                >
                  送信
                </button>
              )}
            </div>
          </>
        )}
      </footer>
    </aside>
  );
}
