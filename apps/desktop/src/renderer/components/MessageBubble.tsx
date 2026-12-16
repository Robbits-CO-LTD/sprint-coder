import { parseGithubActionInput } from '../../github-issue-request';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Element } from 'hast';
import type { ChatMessage } from '../types/sprint-coder';
import { Markdown } from './Markdown';

type Props = {
  author: ChatMessage['author'];
  content: string;
  attachments?: ChatMessage['attachments'];
  isStreaming?: boolean;
  onUseIssueDraft?: ((text: string) => void) | undefined;
  requireDraftAction?: boolean;
  isDraftCurrent?: (() => boolean) | undefined;
};

export function MessageBubble({
  author,
  content,
  attachments = [],
  isStreaming = false,
  onUseIssueDraft,
  requireDraftAction,
  isDraftCurrent,
}: Props) {
  if (author === 'system') {
    return (
      <div className="sys-notice" role="status">
        {content}
      </div>
    );
  }

  if (author === 'user') {
    // User content is always rendered as plain text — never passed through Markdown.
    return (
      <div className="msg msg-user" data-testid="user-message">
        <div className="bubble">{content}</div>
        {attachments.length > 0 && (
          <ul className="message-attachment-list" aria-label="この送信で参照した画像">
            {attachments.map((attachment) => (
              <li key={attachment.id} className="message-attachment-chip">
                <span className="message-attachment-name">{attachment.fileName}</span>
                <span className="message-attachment-meta">
                  {attachment.mimeType.replace('image/', '').toUpperCase()} ·{' '}
                  {formatAttachmentBytes(attachment.byteLength)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  if (!isStreaming && (!requireDraftAction || onUseIssueDraft)) {
    const draft = issueDraftFromReply(content);
    if (draft)
      return (
        <ReplyDocument
          source={content}
          cards={[]}
          start={0}
          draft={draft}
          isStreaming={false}
          onUseIssueDraft={onUseIssueDraft}
          isDraftCurrent={isDraftCurrent}
        />
      );
  }
  return (
    <AssistantBubble isStreaming={isStreaming}>
      <Markdown content={content} isStreaming={isStreaming} />
    </AssistantBubble>
  );
}

function AssistantBubble({ children, isStreaming }: { children: ReactNode; isStreaming: boolean }) {
  return (
    <div
      className="msg msg-assistant"
      data-testid={isStreaming ? 'streaming-assistant-message' : 'assistant-message'}
    >
      <div className="bubble">{children}</div>
    </div>
  );
}

type DraftActions = Pick<Props, 'onUseIssueDraft' | 'isDraftCurrent'>;
type ReplyProps = DraftActions & {
  source: string;
  cards: { offset: number; element: ReactNode }[];
  isStreaming: boolean;
};

export function OrderedReply({ finalSource, ...reply }: ReplyProps & { finalSource: string }) {
  const start = reply.source.length - finalSource.length;
  const draft =
    !reply.isStreaming &&
    finalSource &&
    reply.source.endsWith(finalSource) &&
    start >= (reply.cards.at(-1)?.offset ?? 0)
      ? issueDraftFromReply(finalSource)
      : null;
  return <ReplyDocument {...reply} start={start} draft={draft} />;
}

type Draft = { text: string; fenced: boolean };

function ReplyDocument({
  source,
  cards,
  isStreaming,
  start,
  draft,
  onUseIssueDraft,
  isDraftCurrent,
}: ReplyProps & { start: number; draft: Draft | null }) {
  const offsets = cards.map((card) => card.offset);
  if (draft && start > (offsets.at(-1) ?? 0)) offsets.push(start);
  const index = offsets.length;
  // Keep the generated document footer separate from the range that owns the actions.
  if (draft) offsets.push(source.length);
  return (
    <Markdown
      content={source}
      isStreaming={isStreaming}
      layout={{
        offsets,
        render(sections, crossed, blocks) {
          return sections.flatMap((section, i) => {
            const block = blocks[i];
            const match =
              i === index && draft && !crossed.has(start) && block?.type === 'element'
                ? resolveDraft(block, source, start, draft)
                : null;
            return [
              section && (
                <AssistantBubble key={'body-' + i} isStreaming={isStreaming}>
                  {match && !match.fenced ? (
                    <DraftBody key={match.text} text={match.text} isDraftCurrent={isDraftCurrent}>
                      {match.plain ? (
                        <pre>
                          <code>{match.text}</code>
                        </pre>
                      ) : (
                        section
                      )}
                    </DraftBody>
                  ) : (
                    section
                  )}
                  {match && onUseIssueDraft && (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        if (!isDraftCurrent || isDraftCurrent()) onUseIssueDraft(match.text);
                      }}
                    >
                      起票案を入力欄に入れる
                    </button>
                  )}
                </AssistantBubble>
              ),
              cards[i]?.element,
            ];
          });
        },
      }}
    />
  );
}

// Preserve the verbatim presentation only for plain paragraphs. A definition
// removed by remark leaves a source gap. Never print it beside its resolved use.
function isPlainDraft(block: Element, source: string, start: number) {
  let cursor = start;
  for (const paragraph of block.children) {
    if (paragraph.type !== 'element' || paragraph.tagName !== 'p') return false;
    const from = paragraph.position?.start.offset,
      to = paragraph.position?.end.offset;
    if (
      from === undefined ||
      to === undefined ||
      from < cursor ||
      source.slice(cursor, from).trim()
    )
      return false;
    for (const part of paragraph.children) {
      if (part.type === 'text') {
        if (
          !part.position ||
          source.slice(part.position.start.offset, part.position.end.offset) !== part.value
        )
          return false;
        continue;
      }
      if (
        part.type !== 'element' ||
        part.tagName !== 'a' ||
        !part.position ||
        source.slice(part.position.start.offset, part.position.end.offset) !== part.properties.href
      )
        return false;
    }
    cursor = to;
  }
  return !source.slice(cursor).trim();
}

// Check the candidate against this section of the parsed document. Code in
// quotes or lists is not a standalone draft. Its normal copy remains available.
function resolveDraft(block: Element, source: string, start: number, draft: Draft) {
  const code: Element[] = [];
  function visit(parent: Element) {
    for (const child of parent.children) {
      if (child.type !== 'element') continue;
      if (child.tagName === 'pre') code.push(child);
      else visit(child);
    }
  }
  visit(block);
  if (code.length > 1) return null;
  if (draft.fenced) {
    const pre = code[0];
    if (!pre || !block.children.includes(pre)) return null;
    const child = pre.children[0];
    const value = child?.type === 'element' ? child.children[0] : null;
    // The legacy extraction leaves the CR of a closing CRLF in the transfer.
    // Restore the LF before normalizing for comparison only.
    const expected = (draft.text + '\n').replaceAll('\r\n', '\n');
    if (value?.type !== 'text' || value.value.replaceAll('\r\n', '\n') !== expected) return null;
  }
  return { ...draft, plain: !draft.fenced && isPlainDraft(block, source, start) };
}

function DraftBody({
  text,
  isDraftCurrent,
  children,
}: { text: string; children: ReactNode } & Pick<Props, 'isDraftCurrent'>) {
  const [copied, setCopied] = useState(false);
  const attempt = useRef(0);
  useEffect(
    () => () => {
      attempt.current++;
    },
    [],
  );
  async function copy() {
    if (isDraftCurrent && !isDraftCurrent()) return;
    const id = ++attempt.current;
    setCopied(false);
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(text);
      if (id !== attempt.current || (isDraftCurrent && !isDraftCurrent())) return;
      setCopied(true);
      window.setTimeout(() => {
        if (id === attempt.current) setCopied(false);
      }, 1500);
    } catch {
      // A rejected clipboard write leaves the original visible for manual copying.
    }
  }
  return (
    <>
      <p>この下書きをコピーして送ると、投稿先と内容を確認して承認できます。</p>
      <div className="md-pre-wrap">
        <button type="button" className="md-copy-btn" onClick={() => void copy()}>
          {copied ? 'コピーしました' : 'コピー'}
        </button>
        {children}
      </div>
    </>
  );
}

function issueDraftFromReply(content: string): Draft | null {
  // A title line by itself can be an ordinary example in the body. A second
  // title/body pair, including one outside a proposed fence, is ambiguous.
  if (
    !content ||
    (content.match(/^[ \t]*タイトル[ \t]*[:：][^\n]+\n(?:[ \t]*\r?\n)*本文[ \t]*[:：]/gmu)
      ?.length ?? 0) !== 1
  )
    return null;
  let candidate = content;
  const blocks = content.split('```');
  if (blocks.length > 1) {
    if (blocks.length !== 3) return null;
    const fenced = /^(?:text|plaintext)?[ \t]*\r?\n([\s\S]*)\r?\n$/u.exec(blocks[1] ?? '');
    if (fenced?.[1] === undefined) return null;
    candidate = fenced[1];
  }
  const parsed = parseGithubActionInput(candidate);
  return parsed?.kind === 'create' && parsed.request.action === 'issue'
    ? { text: candidate, fenced: blocks.length > 1 }
    : null;
}

function formatAttachmentBytes(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 * 1024) return `${Math.ceil(byteLength / 1024)} KB`;
  return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
}
