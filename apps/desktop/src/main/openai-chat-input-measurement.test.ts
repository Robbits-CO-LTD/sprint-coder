import { describe, expect, it } from 'vitest';
import { readChatInputMeasurement } from './openai-chat-input-measurement';

describe('Chat Completions input measurement', () => {
  const model = 'local';
  const usage = { prompt_tokens: 13603, effective_context_limit: 32768 };
  const read = (frame: Record<string, unknown>) => readChatInputMeasurement(frame, model);

  it('keeps only the measured input, explicit match and limit', () => {
    expect(read({ model, usage: { ...usage, completion_tokens: 170 }, choices: [{}] })).toEqual({
      inputTokens: 13603,
      modelMatches: true,
      effectiveLimit: 32768,
    });
    expect(read({ model, usage: { ...usage, prompt_tokens: 0 } })).toEqual({
      inputTokens: 0,
      modelMatches: true,
      effectiveLimit: 32768,
    });
  });

  it.each([undefined, null, '', 'other', 'LOCAL', 'local '])(
    'does not infer a model match for %s',
    (responseModel) => {
      expect(read({ model: responseModel, usage })).toEqual({
        inputTokens: 13603,
        modelMatches: false,
        effectiveLimit: null,
      });
    },
  );

  it('rejects a blank requested model even when echoed', () => {
    expect(readChatInputMeasurement({ model: ' ', usage }, ' ')).toEqual({
      inputTokens: 13603,
      modelMatches: false,
      effectiveLimit: null,
    });
  });

  it('never carries model, input or limit across frames', () => {
    const frames = [
      { model, usage },
      { model, usage: { prompt_tokens: 13603 } },
      { model, usage: { effective_context_limit: 32768, input_tokens: 13603 } },
      { usage },
      { model },
    ];
    expect(frames.map(read)).toEqual([
      { inputTokens: 13603, modelMatches: true, effectiveLimit: 32768 },
      { inputTokens: 13603, modelMatches: true, effectiveLimit: null },
      { inputTokens: null, modelMatches: true, effectiveLimit: null },
      { inputTokens: 13603, modelMatches: false, effectiveLimit: null },
      { inputTokens: null, modelMatches: true, effectiveLimit: null },
    ]);
  });

  it.each([undefined, null, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1'])(
    'rejects invalid input or limit %s independently',
    (value) => {
      expect(read({ model, usage: { ...usage, prompt_tokens: value } })).toEqual({
        inputTokens: null,
        modelMatches: true,
        effectiveLimit: null,
      });
      expect(read({ model, usage: { ...usage, effective_context_limit: value } })).toEqual({
        inputTokens: 13603,
        modelMatches: true,
        effectiveLimit: null,
      });
    },
  );

  it('rejects a zero limit', () => {
    expect(
      read({ model, usage: { ...usage, effective_context_limit: 0 } }).effectiveLimit,
    ).toBeNull();
  });
});
