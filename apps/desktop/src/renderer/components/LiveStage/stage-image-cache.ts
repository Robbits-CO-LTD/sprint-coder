/**
 * The images the stage has read, kept so that a picture shown again is not read again.
 *
 * It holds whole images as text, so it is bounded by their total size, not by their number: past
 * the limit the image looked at longest ago goes first. An image larger than the whole limit is
 * not kept at all.
 */
export type StageImageCache = {
  get(id: string): string | undefined;
  set(id: string, dataUrl: string): void;
  /** The total length of what is held. */
  size(): number;
  clear(): void;
};

/** 24 million characters of data URL: about 18 MB of images. */
export const STAGE_IMAGE_CACHE_LIMIT = 24_000_000;

export function createStageImageCache(limit: number): StageImageCache {
  // In the order they were last used, the oldest first.
  const held = new Map<string, string>();
  let total = 0;
  const drop = (id: string) => {
    const dataUrl = held.get(id);
    if (dataUrl === undefined) return;
    held.delete(id);
    total -= dataUrl.length;
  };
  return {
    get(id) {
      const dataUrl = held.get(id);
      if (dataUrl === undefined) return undefined;
      held.delete(id);
      held.set(id, dataUrl);
      return dataUrl;
    },
    set(id, dataUrl) {
      drop(id);
      if (dataUrl.length > limit) return;
      held.set(id, dataUrl);
      total += dataUrl.length;
      for (const oldest of held.keys()) {
        if (total <= limit) break;
        drop(oldest);
      }
    },
    size: () => total,
    clear() {
      held.clear();
      total = 0;
    },
  };
}

export const stageImageCache = createStageImageCache(STAGE_IMAGE_CACHE_LIMIT);
