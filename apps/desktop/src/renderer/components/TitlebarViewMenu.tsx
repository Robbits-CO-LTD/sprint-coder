import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { ZoomAction } from '@sprint-coder/contracts';
import { MAX_ZOOM, MIN_ZOOM } from '../../window-zoom';
import { changeZoom, useZoomPercent } from '../lib/window-zoom';

type ViewItem = { action: ZoomAction; label: string; keys: string; disabled: boolean };

/**
 * The 表示 menu at the window's top left (issue #1636): zoom in, zoom out and back to 100%, with the
 * current percentage on its button. It goes through the same `changeZoom` as the keyboard shortcuts
 * and the settings, so the three always show the same percentage, within the same bounds, saved in
 * the same place. Zooming in or out leaves the menu open, so one can press again.
 */
export function TitlebarViewMenu({ platform }: { platform: string }) {
  const percent = useZoomPercent();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const menuId = useId();
  const key = platform === 'darwin' ? '⌘' : 'Ctrl';
  const items: ViewItem[] = [
    { action: 'in', label: '拡大', keys: `${key} ＋`, disabled: percent >= MAX_ZOOM },
    { action: 'out', label: '縮小', keys: `${key} −`, disabled: percent <= MIN_ZOOM },
    { action: 'reset', label: '100% に戻す', keys: `${key} 0`, disabled: percent === 100 },
  ];

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: Event): void => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);

  const focusItem = (index: number): void => {
    const count = itemRefs.current.length;
    itemRefs.current[((index % count) + count) % count]?.focus();
  };

  const openMenu = (focusIndex: number): void => {
    setOpen(true);
    requestAnimationFrame(() => focusItem(focusIndex));
  };

  const closeMenu = (returnFocus: boolean): void => {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  };

  const onButtonKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      openMenu(event.key === 'ArrowDown' ? 0 : items.length - 1);
    }
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = itemRefs.current.findIndex((item) => item === document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusItem(index + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusItem(event.key === 'Home' ? 0 : items.length - 1);
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  return (
    <div className="titlebar-view" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="titlebar-view-button"
        data-testid="titlebar-view-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`表示（倍率 ${percent}%）`}
        title="表示の拡大・縮小"
        onClick={() => (open ? closeMenu(false) : openMenu(0))}
        onKeyDown={onButtonKeyDown}
      >
        表示
        <span className="titlebar-view-percent" aria-hidden="true">
          {percent}%
        </span>
      </button>
      {open && (
        <div
          id={menuId}
          className="titlebar-view-menu"
          role="menu"
          aria-label="表示"
          data-testid="titlebar-view-menu"
          onKeyDown={onMenuKeyDown}
        >
          <div className="titlebar-view-current" role="presentation">
            現在の倍率 <output aria-live="polite">{percent}%</output>
          </div>
          {items.map((item, index) => (
            <button
              key={item.action}
              ref={(element) => {
                itemRefs.current[index] = element;
              }}
              type="button"
              role="menuitem"
              className="titlebar-view-item"
              data-zoom-action={item.action}
              // aria-disabled, not disabled: an item at its bound stays in the arrow-key order.
              aria-disabled={item.disabled || undefined}
              onClick={() => {
                if (item.disabled) return;
                changeZoom(item.action);
                if (item.action === 'reset') closeMenu(true);
              }}
            >
              <span>{item.label}</span>
              <kbd>{item.keys}</kbd>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
