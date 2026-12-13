import { useSyncExternalStore } from 'react';
import type { ZoomAction } from '@sprint-coder/contracts';
import { isZoomPercent, MAX_ZOOM, MIN_ZOOM, ZOOM_STEP } from '../../window-zoom';

const storageKey = 'sprint-coder:zoom-percent';
const listeners = new Set<() => void>();
let percent = 100;

export function initializeZoom() {
  const zoom = window.sprintCoder?.zoom;
  if (!zoom) return;
  try {
    const saved = Number(window.localStorage.getItem(storageKey));
    percent = isZoomPercent(saved) ? saved : 100;
  } catch {
    // Storage may be unavailable. Zoom still works for this session.
  }
  zoom.setPercent(percent);
  return zoom.onShortcut(changeZoom);
}

export function changeZoom(action: ZoomAction): void {
  const next =
    action === 'reset'
      ? 100
      : Math.max(
          MIN_ZOOM,
          Math.min(MAX_ZOOM, percent + (action === 'in' ? ZOOM_STEP : -ZOOM_STEP)),
        );
  if (next === percent) return;
  window.sprintCoder?.zoom?.setPercent(next);
  percent = next;
  try {
    window.localStorage.setItem(storageKey, String(percent));
  } catch {
    // Keep the current zoom even if the preference cannot be saved.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useZoomPercent() {
  return useSyncExternalStore(
    subscribe,
    () => percent,
    () => 100,
  );
}
