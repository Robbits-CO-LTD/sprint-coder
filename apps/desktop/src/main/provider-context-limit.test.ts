import { describe, expect, it } from 'vitest';
import {
  classifyProviderContextOverflow,
  providerContextLimitMessage,
} from './provider-context-limit';

describe('classifyProviderContextOverflow (issue #1639)', () => {
  it.each([
    {
      name: 'llama.cpp server',
      body: JSON.stringify({
        error: {
          code: 400,
          message: 'the request exceeds the available context size, try increasing it',
          type: 'exceed_context_size_error',
          n_prompt_tokens: 15722,
          n_ctx: 8192,
        },
      }),
      expected: { inputTokens: 15722, contextWindow: 8192 },
    },
    {
      name: 'vLLM',
      body: JSON.stringify({
        message:
          "This model's maximum context length is 8192 tokens. However, you requested 16000 tokens (15722 in the messages, 278 in the completion).",
      }),
      expected: { inputTokens: 15722, contextWindow: 8192 },
    },
    {
      name: 'LM Studio',
      body: 'Trying to keep the first 15722 tokens when context the overflows. However, the model is loaded with context length of only 8192 tokens, which is not enough.',
      expected: { inputTokens: 15722, contextWindow: 8192 },
    },
    {
      name: 'OpenAI-style code',
      body: JSON.stringify({ error: { code: 'context_length_exceeded', message: 'too long' } }),
      expected: { inputTokens: null, contextWindow: null },
    },
  ])('recognizes $name and reads only its counts', ({ body, expected }) => {
    expect(classifyProviderContextOverflow(body)).toEqual(expected);
  });

  it.each([
    JSON.stringify({ error: { message: 'tools are not supported by this model' } }),
    JSON.stringify({ error: { message: 'invalid JSON in request' } }),
    // Another named error wins over context wording, and a cut JSON body is not guessed at.
    JSON.stringify({
      error: { code: 'tools_not_supported', message: 'request exceeds the context window' },
    }),
    JSON.stringify({ error: { code: 'context_length_exceeded' } }).slice(0, -1),
    '',
  ])('leaves a tool or unknown 400 unclassified (%s)', (body) => {
    expect(classifyProviderContextOverflow(body)).toBeNull();
  });

  it('tells the user what to do without the server text', () => {
    const message = providerContextLimitMessage({ inputTokens: 15722, contextWindow: 8192 });
    expect(message).toContain('15,722');
    expect(message).toContain('8,192');
    expect(message).toContain('ツールを外した再送はしていません');
    expect(providerContextLimitMessage(undefined)).not.toContain('tokens）');
  });
});
