import { expect, it } from 'vitest';
import { isZoomPercent, zoomShortcut } from './window-zoom';

const base = {
  type: 'keyDown',
  code: 'Equal',
  key: '=',
  control: false,
  meta: true,
  alt: false,
  shift: false,
  isComposing: false,
};

it.each(['darwin', 'win32', 'linux'] as const)('maps the platform shortcuts on %s', (platform) => {
  const key = { ...base, control: platform !== 'darwin', meta: platform === 'darwin' };
  expect(zoomShortcut(key, platform)).toBe('in');
  expect(zoomShortcut({ ...key, key: '^', code: 'Equal' }, platform)).toBe('in');
  expect(zoomShortcut({ ...key, shift: true, key: '+' }, platform)).toBe('in');
  expect(zoomShortcut({ ...key, code: 'Minus', key: '-' }, platform)).toBe('out');
  expect(zoomShortcut({ ...key, code: 'Digit0', key: '0' }, platform)).toBe('reset');
  for (const change of [
    { isComposing: true },
    { type: 'keyUp' },
    { alt: true },
    { meta: false, control: false },
    { key: 'a', code: 'KeyA' },
    { meta: true, control: true },
  ])
    expect(zoomShortcut({ ...key, ...change }, platform)).toBeNull();
});
it('only accepts percentages on the supported scale', () => {
  for (const n of [50, 100, 150, 200]) expect(isZoomPercent(n)).toBe(true);
  for (const n of [0, 40, 55, 200.1, Infinity, NaN, '100', null, {}])
    expect(isZoomPercent(n)).toBe(false);
});
