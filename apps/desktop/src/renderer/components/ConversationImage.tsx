import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ShownImage } from '../types/sprint-coder';

type ImageProps = {
  source: 'generated' | 'shown' | 'attachment';
  taskId: string;
  id: string;
  alt: string;
};

async function readImage(source: ImageProps['source'], taskId: string, id: string) {
  const api = window.sprintCoder;
  if (!api) throw new Error('Image API unavailable');
  const bytes =
    source === 'attachment'
      ? await api.attachments.readMessage({ taskId, attachmentId: id })
      : source === 'shown'
        ? await api.images.readShown({ taskId, imageId: id })
        : await api.images.read(taskId, id);
  if (bytes.id !== id) throw new Error('Image mismatch');
  return `data:${bytes.mimeType};base64,${bytes.base64}`;
}

// A Markdown slot may be reassigned while the response streams. Never reuse the previous pixels.
export function ConversationImage(props: ImageProps) {
  return <ImagePreview key={JSON.stringify([props.source, props.taskId, props.id])} {...props} />;
}

function ImagePreview({ source, taskId, id, alt }: ImageProps) {
  const [url, setUrl] = useState<string | null>();
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let cancelled = false;
    void readImage(source, taskId, id).then(
      (value) => {
        if (!cancelled) setUrl(value);
      },
      () => {
        if (!cancelled) setUrl(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [source, taskId, id]);

  if (!url)
    return (
      <span
        className="genimg-placeholder"
        data-testid={source === 'generated' ? 'generated-image-placeholder' : undefined}
      >
        {url === undefined
          ? '画像を読み込んでいます…'
          : source === 'attachment'
            ? '添付画像のデータが見つからないか、壊れています。'
            : '画像が見つからないか、壊れています。'}
      </span>
    );

  function open() {
    if (dialog.current && !dialog.current.open) {
      setExpanded(true);
      dialog.current.showModal();
    }
  }
  return (
    <>
      <button
        type="button"
        className="conversation-image"
        aria-label={`${alt}を拡大`}
        aria-haspopup="dialog"
        ref={trigger}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            open();
          }
        }}
      >
        <img
          className="genimg"
          data-testid={source === 'generated' ? 'generated-image' : undefined}
          src={url}
          alt={alt}
          onError={() => setUrl(null)}
        />
      </button>
      {createPortal(
        <dialog
          ref={dialog}
          className="conversation-image-dialog"
          aria-label="画像の拡大表示"
          onClose={() => {
            setExpanded(false);
            trigger.current?.focus({ preventScroll: true });
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              dialog.current?.close();
            }
          }}
        >
          <button
            type="button"
            className="secondary-button"
            onClick={() => dialog.current?.close()}
          >
            閉じる
          </button>
          {expanded && <img src={url} alt={alt} />}
        </dialog>,
        document.body,
      )}
    </>
  );
}

export function ShownImageCard({ image }: { image: ShownImage }) {
  const label = image.caption ? `AI の説明「${image.caption}」` : '作業フォルダーの画像';
  return (
    <span className="genimg-card shown-image" data-image-id={image.id}>
      <ConversationImage source="shown" taskId={image.taskId} id={image.id} alt={label} />
      <span className="genimg-caption">{label}</span>
    </span>
  );
}
