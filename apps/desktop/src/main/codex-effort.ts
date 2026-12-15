import type { CodexModelOption } from '@sprint-coder/contracts';

/** Returns an empty string to leave the CLI's default in place when no override applies. */
export function clampCodexEffort(
  stored: string,
  models: readonly CodexModelOption[],
  selectedModelId: string,
): string {
  if (selectedModelId === 'auto') return '';
  const model = models.find(({ id }) => id === selectedModelId);
  if (model?.efforts === undefined || model.efforts.length === 0) return '';
  const ordinary = model.efforts.filter(({ id }) => id !== 'persistent');
  if (ordinary.some(({ id }) => id === stored)) return stored;
  if (model.defaultEffort === 'persistent') return ordinary[0]?.id ?? '';
  return stored === '' || stored === 'persistent' ? '' : (model.defaultEffort ?? '');
}

export function persistentAvailable(models: readonly CodexModelOption[], model: string): boolean {
  return (
    model === 'gpt-6.3-astra' &&
    models.find(({ id }) => id === model)?.efforts?.some(({ id }) => id === 'persistent') === true
  );
}
