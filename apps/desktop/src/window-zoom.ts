import type { Input } from 'electron';
import type { ZoomAction } from '@sprint-coder/contracts';

export const MIN_ZOOM = 50;
export const MAX_ZOOM = 200;
export const ZOOM_STEP = 10;

export function isZoomPercent(value: unknown): value is number {
  return (
    typeof value === 'number' && value >= MIN_ZOOM && value <= MAX_ZOOM && value % ZOOM_STEP === 0
  );
}

export function zoomShortcut(
  input: Pick<
    Input,
    'type' | 'key' | 'code' | 'control' | 'meta' | 'alt' | 'shift' | 'isComposing'
  >,
  platform: NodeJS.Platform,
): ZoomAction | null {
  if (input.type !== 'keyDown' || input.isComposing || input.alt) return null;
  if (platform === 'darwin' ? !input.meta || input.control : !input.control || input.meta)
    return null;
  // The key beside Minus is Equal on US keyboards and can report ^ on JIS keyboards.
  if (
    input.key === '+' ||
    input.key === '=' ||
    input.code === 'Equal' ||
    input.code === 'NumpadAdd'
  )
    return 'in';
  if (input.shift) return null;
  if (input.key === '-' || input.code === 'NumpadSubtract') return 'out';
  if (input.key === '0') return 'reset';
  return null;
}
