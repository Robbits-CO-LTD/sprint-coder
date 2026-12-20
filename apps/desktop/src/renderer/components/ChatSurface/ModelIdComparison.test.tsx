// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ModelIdComparison } from './ModelIdComparison';

function render(selected: string | null, reported: string | null | undefined) {
  return renderToStaticMarkup(<ModelIdComparison selected={selected} reported={reported} />);
}

it('compares the two IDs exactly without asserting model identity', () => {
  const id = 'a'.repeat(128);
  const same = render(id, id);
  expect(same.split(id)).toHaveLength(3);
  expect(same).toContain('IDが一致');
  expect(same).toContain('素性は未確認');
  const different = render('qwen4', 'Qwen4');
  expect(different).toContain('送信時の選択 <bdi>qwen4</bdi>');
  expect(different).toContain('サーバー報告 <bdi>Qwen4</bdi>');
  expect(different).toContain('IDが異なります');
  expect(different).toContain('素性は未確認');
});

it.each([
  '',
  '  ',
  'a'.repeat(129),
  '../model',
  'C:\\model',
  'https://example.invalid',
  'sk-fixture',
  'ASIAfixture',
  'ghp-fixture',
  '<a>link</a>',
])('does not expose an invalid ID in either position (%#)', (value) => {
  expect(render(value, value)).toBe(render(null, null));
  expect(render(value, null)).toContain('照合できず');
  expect(render('qwen4', value)).toBe(render('qwen4', null));
});

it('clears the previous report on a missing report and hides legacy turns', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const show = (selected: string, reported: string | null | undefined) =>
    act(async () => root.render(<ModelIdComparison selected={selected} reported={reported} />));
  try {
    await show('first', 'alias-b');
    expect(container.textContent).toContain('alias-b');
    await show('second', null);
    expect(container.textContent).toContain('送信時の選択 second · サーバー報告 確認できず');
    expect(container.textContent).not.toMatch(/first|alias-b|IDが一致/u);
    await show('second', undefined);
    expect(container.innerHTML).toBe('');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
