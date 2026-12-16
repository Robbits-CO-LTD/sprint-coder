// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const stylesheet = document.createElement('style');
const editor = '.composer-editor';
const editorFocus = '.composer-editor:focus-within';
const disabledEditor = '.composer-editor:has(textarea:disabled)';

beforeAll(() => {
  stylesheet.textContent = readFileSync(join(__dirname, '../../index.css'), 'utf8');
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

function styleFor(selector: string, media?: string): CSSStyleDeclaration {
  const rules = Array.from(stylesheet.sheet!.cssRules);
  const scopedRules = media
    ? Array.from(
        rules.find(
          (rule): rule is CSSMediaRule =>
            rule instanceof CSSMediaRule && rule.media.mediaText === media,
        )!.cssRules,
      )
    : rules;
  const match = scopedRules.find(
    (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.selectorText === selector,
  );
  expect(match, selector).toBeDefined();
  return match!.style;
}

describe('Composer input boundary', () => {
  it('gives the empty editor a visible boundary before focus without adding a border to layout', () => {
    const style = styleFor(editor);
    expect(style.getPropertyValue('background')).toBe('var(--bg-app)');
    expect(style.getPropertyValue('box-shadow')).toBe('inset 0 0 0 1px var(--border-strong)');
    for (const property of ['border', 'margin', 'padding', 'min-height']) {
      expect(style.getPropertyValue(property), property).toBe('');
    }
  });

  it('shows editor focus at the input and leaves the panel focus for other controls', () => {
    expect(styleFor(editorFocus).getPropertyValue('box-shadow')).toContain('var(--focus-ring)');
    expect(
      styleFor(
        '.composer-panel:focus-within:not(:has(.composer-editor:focus-within))',
      ).getPropertyValue('box-shadow'),
    ).toContain('var(--hairline-active)');
    expect(styleFor(disabledEditor).getPropertyValue('box-shadow')).toBe('none');
  });

  it('keeps the keyboard focus outline in forced colors and preserves the drag outline', () => {
    const forcedColors = '(forced-colors: active)';
    expect(styleFor(editor, forcedColors).getPropertyValue('outline')).toContain('CanvasText');
    expect(styleFor(editorFocus, forcedColors).getPropertyValue('outline')).toContain('Highlight');
    expect(styleFor(disabledEditor, forcedColors).getPropertyValue('outline-color')).toBe(
      'GrayText',
    );
    expect(
      styleFor(
        '.composer-editor[data-image-drop-highlighted]:not([data-image-drop-rearm-required])',
      ).getPropertyValue('outline-offset'),
    ).toBe('4px');
  });

  it('keeps the input and its mirror full-width and bounded with the same text inset', () => {
    const input = styleFor('.composer-input');
    const shared = styleFor('.composer-editor .composer-input');
    const mirror = styleFor('.composer-input-mirror');
    expect(input.getPropertyValue('width')).toBe('100%');
    expect(input.getPropertyValue('max-height')).toBe('140px');
    expect(shared.getPropertyValue('box-sizing')).toBe('border-box');
    expect(shared.getPropertyValue('padding')).toBe('8px 12px');
    expect(shared.getPropertyValue('overflow-y')).toBe('auto');
    expect(shared.getPropertyValue('scrollbar-gutter')).toBe('stable');
    expect(mirror.getPropertyValue('inset')).toBe('0');
    expect(mirror.getPropertyValue('pointer-events')).toBe('none');
  });
});
