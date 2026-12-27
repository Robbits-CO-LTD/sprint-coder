import type { GeneratedImage } from '../types/sprint-coder';
import { ConversationImage } from './ConversationImage';

export function GeneratedImageCard({ image }: { image: GeneratedImage }) {
  return (
    <figure className="genimg-card" data-testid="generated-image-card" data-image-id={image.id}>
      <ConversationImage
        source="generated"
        taskId={image.taskId}
        id={image.id}
        alt="生成された画像"
      />
      <figcaption className="genimg-caption">
        生成された画像 · {formatBytes(image.byteLength)}
      </figcaption>
    </figure>
  );
}

function formatBytes(bytes: number): string {
  return bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Shown when a Turn asked for an image and none arrived.
 *
 * The issue is explicit that this must not read as success: Codex has been reported to finish a turn
 * without ever calling the image tool, and the CLI does not distinguish that from "tool ran". Since
 * the only evidence of a real image is a file the app took custody of, absence is the signal.
 */
export function MissingGeneratedImageNotice() {
  return (
    <div className="genimg-missing" data-testid="generated-image-missing" role="note">
      画像生成を依頼しましたが、生成された画像を受け取れませんでした。Codexが画像ツールを呼ばずに応答した可能性があります。
    </div>
  );
}
