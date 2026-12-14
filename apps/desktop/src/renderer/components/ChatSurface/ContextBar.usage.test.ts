import { describe, expect, it } from 'vitest';
import { contextUsageView } from './ContextBar';

const estimate = {
  usedTokens: 4_000,
  hardCapTokens: 32_000,
  projectTokens: 0,
  fragments: [{ source: 'history' as const, tokens: 4_000 }],
};

describe('contextUsageView (issue #1644)', () => {
  it('shows the measured input against the model window when both are known', () => {
    const view = contextUsageView({
      ...estimate,
      lastRequest: { inputTokens: 13_603, contextWindow: 32_768 },
    });
    expect(view).toMatchObject({ pct: 41.5, measured: true, warning: false });
    expect(view.lines[0]).toContain('13,603');
    expect(view.lines[0]).toContain('32,768');
    expect(view.lines[0]).toContain('実測');
    expect(view.lines[1]).toContain('内部の管理上限 32,000');
  });

  it('warns once the measured input nears the window', () => {
    expect(
      contextUsageView({ ...estimate, lastRequest: { inputTokens: 8_093, contextWindow: 8_192 } }),
    ).toMatchObject({ pct: 98.8, measured: true, warning: true });
  });

  it('never shows the internal budget as the model limit', () => {
    const unknownWindow = contextUsageView({
      ...estimate,
      lastRequest: { inputTokens: 15_722, contextWindow: null },
    });
    expect(unknownWindow).toMatchObject({ pct: null, measured: false });
    expect(unknownWindow.lines.join('\n')).toContain('モデルの上限: 不明');

    const beforeSend = contextUsageView(estimate);
    expect(beforeSend).toMatchObject({ pct: 13, measured: false });
    expect(beforeSend.lines.join('\n')).toContain('ツール定義を含まない');
    expect(beforeSend.lines.join('\n')).toContain('モデルの上限: まだ送信していないため不明');
  });
});
