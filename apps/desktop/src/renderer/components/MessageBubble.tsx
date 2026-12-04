import { parseGithubActionInput } from '../../github-issue-request';
import type { ChatMessage } from '../types/sprint-coder';
import { Markdown, StandardPreBlock } from './Markdown';

type Props = {
  author: ChatMessage['author'];
  content: string;
  attachments?: ChatMessage['attachments'];
  isStreaming?: boolean;
  onUseIssueDraft?: (text: string) => void;
};

export function MessageBubble({
  author,
  content,
  attachments = [],
  isStreaming = false,
  onUseIssueDraft,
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

  const issueDraft = isStreaming ? null : issueDraftFromReply(content);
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
          <Markdown content={content} isStreaming={isStreaming} />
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
