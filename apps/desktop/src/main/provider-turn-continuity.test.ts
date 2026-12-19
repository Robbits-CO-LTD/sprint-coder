import { describe, expect, it } from 'vitest';
import type { ProviderSafeFailureCause } from './provider-failure-diagnostic';
import { providerTurnFailureNotice, uniqueProviderToolCallId } from './provider-turn-continuity';

const streamFailure: ProviderSafeFailureCause = {
  failureStage: 'stream_error',
  category: 'provider_unavailable',
  retryable: false,
  providerCode: null,
  modelPreparation: 'completed',
};

describe('Provider Turn continuity', () => {
  it('keeps unique provider IDs and replaces blank or reused IDs', () => {
    const seen = new Set(['call_0']);
    expect(uniqueProviderToolCallId('call_1', seen)).toBe('call_1');
    const blank = uniqueProviderToolCallId('  ', seen);
    const repeated = uniqueProviderToolCallId('call_0', new Set([...seen, blank]));
    expect(blank).toMatch(/^call_[0-9a-f]{24}$/u);
    expect(repeated).toMatch(/^call_[0-9a-f]{24}$/u);
    expect(new Set([...seen, blank, repeated]).size).toBe(3);
  });

  it('explains that completed tools do not mean the requested answer was completed', () => {
    const notice = providerTurnFailureNotice({
      cause: streamFailure,
      userMessage: undefined,
      completedToolResults: 1,
    });
    expect(notice).toContain('操作（1件）は終了しました');
    expect(notice).toContain('回答は完了していません');
    expect(notice).toContain('原因は特定できていません');
    expect(notice).not.toContain('private/path');
  });

  it('does not add an unsolicited notice when no tool completed', () => {
    expect(
      providerTurnFailureNotice({
        cause: streamFailure,
        userMessage: undefined,
        completedToolResults: 0,
      }),
    ).toBeUndefined();
  });
});
