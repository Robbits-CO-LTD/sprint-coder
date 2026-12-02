import type { CodexModelOption } from '@sprint-coder/contracts';

/** Returns an empty string to leave the CLI's default in place when no override applies. */
export function clampCodexEffort(
  stored: string,
  models: readonly CodexModelOption[],
  selectedModelId: string,
): string {
  if (stored === '' || selectedModelId === 'auto') return '';
  const model = models.find(({ id }) => id === selectedModelId);
  if (model?.efforts === undefined || model.efforts.length === 0) return '';
  if (model.efforts.some(({ id }) => id === stored)) return stored;
  return model.defaultEffort ?? '';
}
