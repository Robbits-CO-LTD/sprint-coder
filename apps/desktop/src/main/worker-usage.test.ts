import type { NormalizedProviderUsage } from '@sprint-coder/contracts';
import { limitTokens } from '@sprint-coder/domain';
import { describe, expect, it } from 'vitest';
import { providerUsageLikeCli } from './worker-usage';

const usage = (amounts: Partial<NormalizedProviderUsage>): NormalizedProviderUsage => ({
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
  providerCost: null,
  source: 'provider_api',
  ...amounts,
});

describe('providerUsageLikeCli', () => {
  // 新しい入力 100、再利用 900、出力 10 を、それぞれの接続先の書き方で。
  it.each([
    ['anthropic', { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900 }],
    ['openai', { inputTokens: 1_000, outputTokens: 10, cacheReadTokens: 900, reasoningTokens: 4 }],
    ['openrouter', { inputTokens: 1_000, outputTokens: 10, cacheReadTokens: 900 }],
    ['xai', { inputTokens: 1_000, outputTokens: 10, cacheReadTokens: 900 }],
    ['google', { inputTokens: 1_000, outputTokens: 6, cacheReadTokens: 900, reasoningTokens: 4 }],
  ])('同じ量なら、どの接続先でも同じ上限用の量になる（%s）', (providerId, amounts) => {
    expect(limitTokens(providerUsageLikeCli(usage(amounts), providerId))).toBe(200);
  });

  it('不明な量は不明のまま、マイナスにもしない', () => {
    expect(providerUsageLikeCli(usage({ cacheReadTokens: 5 }), 'openai').inputTokens).toBeNull();
    expect(
      providerUsageLikeCli(usage({ inputTokens: 3, cacheReadTokens: 5 }), 'openai').inputTokens,
    ).toBe(0);
    expect(limitTokens(providerUsageLikeCli(usage({}), 'google'))).toBeNull();
  });
});
