// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { Markdown } from '../Markdown';

const loaded = vi.hoisted(() => ({ visual: vi.fn(), chart: vi.fn() }));
vi.mock('./Visual', async (original) => {
  loaded.visual();
  return original();
});
vi.mock('./VisualChart', () => {
  loaded.chart();
  return {
    default: () => {
      throw new Error('chart failed');
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('skips both lazy imports until completion and falls back as a whole when rendering a chart fails', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const caught = vi.fn();
  const root = createRoot(container, { onCaughtError: caught });
  const source = JSON.stringify({
    type: 'stack',
    children: [
      { type: 'heading', props: { text: '図' } },
      {
        type: 'bar',
        props: { title: '棒', labels: ['月'], series: [{ name: '数', values: [1] }] },
      },
    ],
  });
  const content = '前\n\n```sprint-visual\n' + source + '\n```\n\n後';
  try {
    for (const text of [content.slice(0, 36), content]) {
      await act(async () => root.render(<Markdown content={text} isStreaming />));
      await act(() => vi.dynamicImportSettled());
      expect(container.textContent).toContain('図を準備しています');
      expect(loaded.visual).not.toHaveBeenCalled();
      expect(loaded.chart).not.toHaveBeenCalled();
    }
    await act(async () => root.render(<Markdown content={content} />));
    await act(() => vi.dynamicImportSettled());
    await act(() => vi.dynamicImportSettled());
    expect(loaded.visual).toHaveBeenCalledOnce();
    expect(loaded.chart).toHaveBeenCalledOnce();
    expect(caught).toHaveBeenCalled();
    expect(container.querySelector('pre code')?.textContent).toBe(source + '\n');
    expect(container.querySelector('h3')).toBeNull();
    expect(container.textContent).toContain('図を表示できません');
    expect(container.textContent).toContain('前');
    expect(container.textContent).toContain('後');
  } finally {
    await act(async () => root.unmount());
  }
});
