import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageBubble } from './MessageBubble';

describe('MessageBubble image attachment history', () => {
  it('renders accepted metadata in requested order without image bytes', () => {
    const html = renderToStaticMarkup(
      <MessageBubble
        author="user"
        content="この画像を確認して"
        attachments={[
          {
            id: 'second',
            fileName: 'second.webp',
            mimeType: 'image/webp',
            byteLength: 1_572_864,
            createdAt: '2026-08-05T00:00:01.000Z',
          },
          {
            id: 'first',
            fileName: 'first.png',
            mimeType: 'image/png',
            byteLength: 100,
            createdAt: '2026-08-05T00:00:00.000Z',
          },
        ]}
      />,
    );

    expect(html).toContain('aria-label="この送信で参照した画像"');
    expect(html.indexOf('second.webp')).toBeLessThan(html.indexOf('first.png'));
    expect(html).toContain('WEBP · 1.5 MB');
    expect(html).toContain('PNG · 100 B');
    expect(html).not.toContain('<img');
  });

  it('does not render attachment history for a plain message', () => {
    const html = renderToStaticMarkup(<MessageBubble author="user" content="plain" />);
    expect(html).not.toContain('message-attachment-list');
  });
});

it('offers the exact unfenced issue draft for copying only after the assistant finishes', () => {
  const content =
    'https://github.com/team/repo に Issue を起票して\n\nタイトル: 配色ボタン\n\n本文: 色が変わりません。';
  const html = renderToStaticMarkup(<MessageBubble author="assistant" content={content} />);
  expect(html).toContain('承認');
  expect(html).toContain('コピー');
  expect(html).toContain(content);
  const fenced = ['この文面を送ってください。', '```text', content, '```'].join('\n');
  const renderDraft = (text: string) =>
    renderToStaticMarkup(
      <MessageBubble author="assistant" content={text} onUseIssueDraft={() => {}} />,
    );
  expect(renderDraft(content)).toContain('起票案を入力欄に入れる');
  expect(renderDraft(fenced)).toContain('起票案を入力欄に入れる');
  expect(renderDraft(fenced + '\n' + fenced)).not.toContain('起票案を入力欄に入れる');
  for (const props of [{ author: 'user' }, { author: 'assistant', isStreaming: true }] as const)
    expect(renderToStaticMarkup(<MessageBubble {...props} content={content} />)).not.toContain(
      'md-copy-btn',
    );
});
