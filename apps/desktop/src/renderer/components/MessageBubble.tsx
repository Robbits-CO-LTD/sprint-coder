import { parseGithubActionInput } from '../../github-issue-request';
import type { ReactNode } from 'react';
import type { ChatMessage } from '../types/sprint-coder';
import { Markdown, StandardPreBlock } from './Markdown';

type Props = {
  author: ChatMessage['author'];
  content: string;
  attachments?: ChatMessage['attachments'];
  isStreaming?: boolean;
  onUseIssueDraft?: (text: string) => void;
  rendered?: ReactNode;
};

export function MessageBubble({
  author,
  content,
  attachments = [],
  isStreaming = false,
  onUseIssueDraft,
  rendered,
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

  const issueDraft = isStreaming || !content ? null : issueDraftFromReply(content);
  return (
    <div
      className="msg msg-assistant"
      data-testid={isStreaming ? 'streaming-assistant-message' : 'assistant-message'}
    >
      <div className="bubble">
        {issueDraft !== null && issueDraft === content ? (
          <>
            <p>この下書きをコピーして送ると、投稿先と内容を確認して承認できます。</p>
            <StandardPreBlock>
              <code>{content}</code>
            </StandardPreBlock>
          </>
        ) : (
          (rendered ?? <Markdown content={content} isStreaming={isStreaming} />)
        )}
        {issueDraft !== null && onUseIssueDraft && (
          <button
            type="button"
            className="secondary-button"
            onClick={() => onUseIssueDraft(issueDraft)}
          >
            起票案を入力欄に入れる
          </button>
        )}
      </div>
    </div>
  );
}

export function OrderedReply({
  source,
  cards,
  finalSource,
  isStreaming,
  onUseIssueDraft,
}: {
  source: string;
  cards: { offset: number; element: ReactNode }[];
  finalSource: string;
  isStreaming: boolean;
  onUseIssueDraft?: (text: string) => void;
}) {
  const offsets = cards.map((card) => card.offset);
  const start = source.length - finalSource.length;
  const lastStart = offsets.at(-1) ?? 0;
  const draft =
    !isStreaming &&
    finalSource &&
    start >= lastStart &&
    (finalSource.match(/^[ \t]*タイトル[ \t]*[:：]/gmu)?.length ?? 0) === 1 &&
    issueDraftFromReply(finalSource)
      ? finalSource
      : '';
  // Only a genuine separate draft needs its own bubble inside a longer tail.
  if (draft && start > lastStart) offsets.push(start);
  const draftIndex = offsets.length;
  // A verbatim draft replaces only its own Markdown, never the generated
  // footnote list from earlier parts of the document.
  if (draft && !draft.includes('```')) offsets.push(source.length);
  return (
    <Markdown
      content={source}
      isStreaming={isStreaming}
      layout={{
        offsets,
        render(sections) {
          return sections.flatMap((section, i) => {
            const content = i === draftIndex ? draft : '';
            return [
              section && (
                <MessageBubble
                  key={'body-' + i}
                  author="assistant"
                  rendered={section}
                  content={content}
                  isStreaming={isStreaming}
                  {...(onUseIssueDraft && { onUseIssueDraft })}
                />
              ),
              cards[i]?.element,
            ];
          });
        },
      }}
    />
  );
}

function issueDraftFromReply(content: string): string | null {
  let candidate = content;
  if (content.includes('```')) {
    const blocks = content.split('```');
    if (blocks.length !== 3) return null;
    const fenced = /^(?:text|plaintext)?[ \t]*\r?\n([\s\S]*)\r?\n$/u.exec(blocks[1] ?? '');
    if (fenced?.[1] === undefined) return null;
    candidate = fenced[1];
  }
  const parsed = parseGithubActionInput(candidate);
  return parsed?.kind === 'create' && parsed.request.action === 'issue' ? candidate : null;
}

function formatAttachmentBytes(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`;
  if (byteLength < 1024 * 1024) return `${Math.ceil(byteLength / 1024)} KB`;
  return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
}
