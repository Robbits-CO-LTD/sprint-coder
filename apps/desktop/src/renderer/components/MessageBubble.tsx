import { parseGithubActionInput } from '../../github-issue-request';
import { TEAM_AUTO_CONTINUE_REQUEST } from '@sprint-coder/contracts';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Element } from 'hast';
import type { ChatMessage, ShownImage } from '../types/sprint-coder';
import { ConversationImage } from './ConversationImage';
import { Markdown } from './Markdown';

type Props = {
  taskId?: string;
  images?: readonly ShownImage[] | undefined;
  author: ChatMessage['author'];
  content: string;
  attachments?: ChatMessage['attachments'];
  isStreaming?: boolean;
  onUseIssueDraft?: ((text: string) => void) | undefined;
  requireDraftAction?: boolean;
  isDraftCurrent?: (() => boolean) | undefined;
};

export function MessageBubble({
  taskId,
  images,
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

  // アプリが始めた Turn の固定の発言。利用者が書いた物ではないので、吹き出しにしない。
  if (author === 'user' && content === TEAM_AUTO_CONTINUE_REQUEST && attachments.length === 0)
    return (
      <p className="sys-notice" role="note" data-testid="team-auto-continue-row">
        担当の作業に合わせて、自動で続けました
      </p>
    );

  if (author === 'user') {
    // User content is always rendered as plain text — never passed through Markdown.
    return (
      <div className="msg msg-user" data-testid="user-message">
        <div className="bubble">{content}</div>
        {attachments.length > 0 && (
          <ul className="message-attachment-list" aria-label="この送信で参照した画像">
            {attachments.map((attachment) => (
              <li key={attachment.id} className="message-attachment-chip">
                {taskId && (
                  <ConversationImage
                    source="attachment"
                    taskId={taskId}
                    id={attachment.id}
                    alt={`添付画像「${attachment.fileName}」`}
                  />
                )}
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

  if (!isStreaming) {
    const draft = issueDraftFromReply(content);
    if (draft)
      return (
        <ReplyDocument
          source={content}
          images={images}
          cards={[]}
          start={0}
          candidate={draft}
          allowDraft={!requireDraftAction || !!onUseIssueDraft}
          isStreaming={false}
          onUseIssueDraft={onUseIssueDraft}
          isDraftCurrent={isDraftCurrent}
        />
      );
  }
  return (
    <AssistantBubble isStreaming={isStreaming}>
      <Markdown content={content} isStreaming={isStreaming} images={images} />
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
  images?: readonly ShownImage[] | undefined;
  source: string;
  cards: { offset: number; element: ReactNode }[];
  isStreaming: boolean;
};

export function OrderedReply({
  finalSource,
  detachedAnswer,
  ...reply
}: ReplyProps & { finalSource: string; detachedAnswer?: string | undefined }) {
  const source =
    detachedAnswer === undefined ? reply.source : reply.source + '\n\n' + detachedAnswer;
  const answer = detachedAnswer ?? finalSource;
  const start = source.length - answer.length;
  // Cards in the discarded report sit exactly at the end of the retained text.
  const draft =
    !reply.isStreaming &&
    answer &&
    source.endsWith(answer) &&
    !reply.cards.some((card) => card.offset > start && card.offset < source.length)
      ? issueDraftFromReply(answer)
      : null;
  return (
    <ReplyDocument
      {...reply}
      source={source}
      start={start}
      candidate={draft}
      workEnd={detachedAnswer === undefined ? undefined : reply.source.length}
      // A separate block can also be a verified legacy answer. Timeline
      // withholds the action for summaries and unverified fallback rows.
      allowDraft={!!reply.onUseIssueDraft}
    />
  );
}

type Draft = { text: string; fenced: boolean; repository: string };

function ReplyDocument({
  source,
  images,
  cards,
  isStreaming,
  start,
  candidate,
  workEnd,
  allowDraft,
  onUseIssueDraft,
  isDraftCurrent,
}: ReplyProps & {
  start: number;
  candidate: Draft | null;
  allowDraft: boolean;
  workEnd?: number | undefined;
}) {
  // Draft actions disappear once the input is populated. The original
  // destination must remain legible even without those controls.
  const draft = allowDraft ? candidate : null;
  const slots = [...cards];
  let index = slots.length;
  if (draft) {
    while (index && slots[index - 1]!.offset > start) index--;
    if (start > (slots[index - 1]?.offset ?? 0)) {
      slots.splice(index, 0, { offset: start, element: null });
      index++;
    }
    // A trailing card already separates the proposal from the document footer.
    if (index === slots.length) slots.push({ offset: source.length, element: null });
  }
  const offsets = slots.map((slot) => slot.offset);
  // The parser already rejected non-identical link destinations. Locate only
  // the repository on the instruction line, never a reference in the body.
  const repoAt = candidate && !candidate.fenced ? candidate.text.indexOf(candidate.repository) : -1;
  return (
    <Markdown
      content={source}
      images={images}
      isStreaming={isStreaming}
      layout={{
        offsets,
        workEnd,
        ...(candidate && repoAt >= 0
          ? {
              repository: {
                start: start + repoAt,
                end: start + repoAt + candidate.repository.length,
              },
            }
          : {}),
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
                    <DraftBody
                      key={match.text}
                      text={match.text}
                      onUseIssueDraft={onUseIssueDraft}
                      isDraftCurrent={isDraftCurrent}
                    >
                      {match.plain ? null : section}
                    </DraftBody>
                  ) : (
                    section
                  )}
                  {match?.fenced && onUseIssueDraft && (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={(event) => {
                        const pres = event.currentTarget.parentElement?.querySelectorAll('pre');
                        const pre = pres?.length === 1 ? pres[0] : null;
                        const code = pre?.querySelectorAll('code');
                        if (
                          code?.length === 1 &&
                          code[0]?.parentElement === pre &&
                          code[0]?.textContent === pre?.textContent &&
                          pre?.textContent === match.displayCode &&
                          (!isDraftCurrent || isDraftCurrent())
                        )
                          onUseIssueDraft(match.text);
                      }}
                    >
                      起票案を入力欄に入れる
                    </button>
                  )}
                </AssistantBubble>
              ),
              slots[i]?.element,
            ];
          });
        },
      }}
    />
  );
}

// Plain paragraphs need no preview switch. A definition removed by remark
// leaves a source gap even when every remaining paragraph is plain.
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
  let displayCode: string | undefined;
  if (draft.fenced) {
    const pre = code[0];
    if (!pre || !block.children.includes(pre)) return null;
    const child = pre.children[0];
    const value = child?.type === 'element' ? child.children[0] : null;
    // Restore the LF consumed by extraction only for the parser comparison.
    const expected = (draft.text + '\n').replaceAll('\r\n', '\n');
    if (value?.type !== 'text' || value.value.replaceAll('\r\n', '\n') !== expected) return null;
    displayCode = value.value;
  }
  const plain = !draft.fenced && isPlainDraft(block, source, start);
  if (!draft.fenced && !plain) {
    // An indivisible construct crossing the target can still hide characters.
    // Do not authorize a draft on the strength of a later mention of the repo.
    const first = block.children.find((child) => child.type === 'element');
    if (!first || first.type !== 'element') return null;
    const visible = (node: Element): string =>
      node.children
        .map((child) =>
          child.type === 'text' ? child.value : child.type === 'element' ? visible(child) : '',
        )
        .join('');
    if (
      !visible(first)
        .trimStart()
        .replace(/^https:\/\/github\.com\//iu, '')
        .startsWith(draft.repository)
    )
      return null;
  }
  return { ...draft, plain, displayCode };
}

function DraftBody({
  text,
  isDraftCurrent,
  children,
  onUseIssueDraft,
}: { text: string; children: ReactNode } & DraftActions) {
  const [preview, setPreview] = useState(false);
  const original = useRef<HTMLElement>(null);
  const readable = () =>
    original.current?.textContent === text && (!isDraftCurrent || isDraftCurrent());
  const [copied, setCopied] = useState(false);
  const attempt = useRef(0);
  useEffect(
    () => () => {
      attempt.current++;
    },
    [],
  );
  async function copy() {
    if (!readable()) return;
    const id = ++attempt.current;
    setCopied(false);
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(text);
      if (id !== attempt.current || !readable()) return;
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
      {children && (
        <button
          type="button"
          className="secondary-button"
          onClick={() => {
            attempt.current++;
            setCopied(false);
            setPreview(!preview);
          }}
        >
          {preview ? '起票案の原文を表示' : 'プレビューを表示'}
        </button>
      )}
      {preview && children ? (
        children
      ) : (
        <>
          <p>送信先と内容を確認してください。フルアクセスでは個別の承認を省略します。</p>
          <div className="md-pre-wrap">
            <button type="button" className="md-copy-btn" onClick={() => void copy()}>
              {copied ? 'コピーしました' : 'コピー'}
            </button>
            <pre>
              <code ref={original}>{text}</code>
            </pre>
          </div>
          {onUseIssueDraft && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => {
                if (readable()) onUseIssueDraft(text);
              }}
            >
              起票案を入力欄に入れる
            </button>
          )}
        </>
      )}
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
    ? { text: candidate, fenced: blocks.length > 1, repository: parsed.request.repository }
    : null;
}

function formatAttachmentBytes(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 * 1024) return `${Math.ceil(byteLength / 1024)} KB`;
  return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
}
