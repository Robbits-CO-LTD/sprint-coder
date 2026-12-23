// @vitest-environment jsdom
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { useAppStore } from '../../store/appStore';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ContextBar } from './ContextBar';

describe('ContextBar Project selection', () => {
  it('shows the Project picker without the legacy Workspace selector', () => {
    const html = renderToStaticMarkup(<ContextBar taskId="task-without-project" />);

    expect(html).toContain('プロジェクトを選択');
    expect(html).not.toContain('Workspace未選択');
    expect(html).not.toContain('Workspaceを選択');
  });

  it('does not show the file opener while the Task has no folder to open from', () => {
    const html = renderToStaticMarkup(<ContextBar taskId="task-without-project" />);

    expect(html).not.toContain('ファイルを開く');
    expect(html).not.toContain('open-file-button');
  });
});

it.each([true, false])(
  'separates the last input from the budget, effective limit %s',
  (effective) => {
    const taskId = 'fixture';
    const turnId = 'turn';
    const report = {
      source: 'strata_loaded' as const,
      observedAt: '2026-12-14T00:00:00.000Z',
      reportedLimit: 32768,
    };
    const completed = {
      type: 'complete' as const,
      taskId,
      turnId,
      sequence: 2,
      generation: 1,
      inputTokens: 13603,
      effectiveLimit: effective ? 32768 : null,
      report: effective ? null : report,
    };
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      useAppStore.setState({
        contextInput: {
          taskId,
          sendId: 'send',
          accepted: turnId,
          result: turnId,
          rounds: new Map([[turnId, { sequence: 2, generation: 1, completed }]]),
        },
        contextUsageByTask: {
          [taskId]: { usedTokens: 4187, hardCapTokens: 32000, projectTokens: 261, fragments: [] },
        },
      });
      flushSync(() => root.render(<ContextBar taskId={taskId} />));
      const button = host.querySelector<HTMLButtonElement>('.ctx-usage-wrap button');
      expect(button?.textContent).toContain('前回送った量 13,603トークン');
      flushSync(() => button?.click());
      const text = host.querySelector('.ctx-usage-popover')?.textContent;
      expect(text).toContain('4,187 / 32,000 トークン（14%）');
      expect(text).toContain('32,768トークン（41.5%）');
      if (effective) expect(text).toContain('一度に送れる上限 32,768');
      // 分からない値は出さない。
      expect(host.textContent).not.toMatch(/不明|内部予算|tokens/);
      if (!effective) {
        expect(text).toContain('参考');
        expect(text).toContain('取得日時');
      }
      flushSync(() => useAppStore.setState({ contextUsageByTask: {} }));
      expect(host.textContent).toContain('前回送った量 13,603トークン');
      flushSync(() => useAppStore.setState({ contextInput: null }));
      expect(host.textContent).not.toContain('41.5%');
    } finally {
      root.unmount();
      useAppStore.setState(useAppStore.getInitialState());
    }
  },
);
