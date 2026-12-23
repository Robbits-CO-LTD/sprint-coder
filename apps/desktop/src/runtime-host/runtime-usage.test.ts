import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NormalizedProviderUsage } from '@sprint-coder/contracts';
import { describe, expect, it } from 'vitest';
import { ClaudeJsonlNormalizer, ClaudeRateLimitError } from './claude-normalizer';
import {
  codexTokenCounts,
  grokTokenCounts,
  RuntimeUsageMeter,
  type RuntimeTokenCounts,
} from './runtime-usage';

const UNKNOWN: RuntimeTokenCounts = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
};

function claude() {
  const seen: NormalizedProviderUsage[] = [];
  const normalizer = new ClaudeJsonlNormalizer(undefined, (usage) => seen.push(usage));
  return { seen, push: (value: unknown) => normalizer.push(JSON.stringify(value)) };
}
const start = (id: string, usage: unknown) => ({
  type: 'stream_event',
  event: { type: 'message_start', message: { id, usage } },
});
const delta = (usage: unknown) => ({
  type: 'stream_event',
  event: { type: 'message_delta', delta: {}, usage },
});
const assistant = (id: string, usage: unknown) => ({
  type: 'assistant',
  message: { id, content: [], usage },
});

describe('Claude usage', () => {
  it('reads the fixture stream without putting usage among its events', () => {
    const { seen, push } = claude();
    const events = readFileSync(join(__dirname, 'fixtures/claude-normal.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .flatMap((line) => push(JSON.parse(line)));
    expect(events.some(({ type }) => type === 'usage')).toBe(false);
    // The message_delta, the assistant line and the result all say the same amount.
    expect(seen).toEqual([
      {
        ...UNKNOWN,
        inputTokens: 2,
        outputTokens: 4,
        providerCost: null,
        source: 'runtime_observed',
      },
    ]);
  });

  it('counts one message once and adds up the messages, then takes the result total', () => {
    const { seen, push } = claude();
    push(start('m1', { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 1 }));
    // Each finished content block repeats the message with the usage it began with.
    push(assistant('m1', { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 1 }));
    push(assistant('m1', { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 1 }));
    push(delta({ output_tokens: 30 }));
    push(assistant('m1', { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 1 }));
    expect(seen.at(-1)).toMatchObject({ inputTokens: 10, cacheReadTokens: 100, outputTokens: 30 });
    push(start('m2', { input_tokens: 5, cache_read_input_tokens: 110, output_tokens: 1 }));
    push(delta({ output_tokens: 7 }));
    expect(seen.at(-1)).toMatchObject({ inputTokens: 15, cacheReadTokens: 210, outputTokens: 37 });
    push({
      type: 'result',
      is_error: false,
      usage: {
        input_tokens: 15,
        cache_read_input_tokens: 210,
        cache_creation_input_tokens: 3,
        output_tokens: 40,
      },
    });
    expect(seen.at(-1)).toMatchObject({
      inputTokens: 15,
      cacheReadTokens: 210,
      cacheWriteTokens: 3,
      outputTokens: 40,
    });
  });

  it('reports the usage of a failed result before the failure is thrown', () => {
    const { seen, push } = claude();
    expect(() =>
      push({
        type: 'result',
        is_error: true,
        api_error_status: 429,
        result: 'limit',
        usage: { input_tokens: 8, output_tokens: 2 },
      }),
    ).toThrow(ClaudeRateLimitError);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ inputTokens: 8, outputTokens: 2, cacheReadTokens: null });
  });

  it('keeps what was seen when the result says zero, and takes zeros alone as unknown', () => {
    const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
    const interrupted = claude();
    interrupted.push(start('m1', { input_tokens: 9, output_tokens: 1 }));
    interrupted.push({ type: 'result', is_error: false, usage: zero });
    expect(interrupted.seen.at(-1)).toMatchObject({ inputTokens: 9, outputTokens: 1 });

    const nothing = claude();
    nothing.push({ type: 'result', is_error: false, usage: zero });
    expect(nothing.seen).toEqual([]);
  });

  it.each([
    undefined,
    null,
    'many',
    [],
    { input_tokens: -1, output_tokens: 1.5 },
    { input_tokens: '12', output_tokens: null },
  ])('completes the Turn and reports nothing for the usage %j', (usage) => {
    const { seen, push } = claude();
    push(start('m1', usage));
    push(delta(usage));
    push(assistant('m1', usage));
    expect(push({ type: 'result', is_error: false, usage }).at(-1)).toEqual({ type: 'completed' });
    expect(seen).toEqual([]);
  });
});

describe('Codex usage', () => {
  const params = (total: unknown, threadId = 'thread') => ({
    threadId,
    turnId: 'turn',
    tokenUsage: { total, last: { inputTokens: 1 }, modelContextWindow: null },
  });

  it('takes the thread total and tells the cached input apart', () => {
    expect(
      codexTokenCounts(
        params({
          totalTokens: 130,
          inputTokens: 100,
          cachedInputTokens: 80,
          cacheWriteInputTokens: 0,
          outputTokens: 30,
          reasoningOutputTokens: 12,
        }),
        'thread',
      ),
    ).toEqual({
      inputTokens: 20,
      outputTokens: 30,
      cacheReadTokens: 80,
      cacheWriteTokens: 0,
      reasoningTokens: 12,
    });
  });

  it('ignores another thread and never guesses the new input', () => {
    expect(codexTokenCounts(params({ inputTokens: 1 }, 'other'), 'thread')).toBeNull();
    expect(codexTokenCounts(params({ inputTokens: 1 }), null)).toBeNull();
    expect(codexTokenCounts(params({ inputTokens: 5, cachedInputTokens: 6 }), 'thread')).toEqual({
      ...UNKNOWN,
      cacheReadTokens: 6,
    });
    expect(codexTokenCounts(params({ inputTokens: 5 }), 'thread')).toEqual(UNKNOWN);
    for (const broken of [undefined, null, 'x', { threadId: 'thread' }])
      expect(codexTokenCounts(broken, 'thread') ?? UNKNOWN).toEqual(UNKNOWN);
  });
});

describe('Grok usage', () => {
  it('takes both cached parts out of the full prompt', () => {
    expect(
      grokTokenCounts({
        _meta: {
          usage: {
            inputTokens: 48_210,
            cachedReadTokens: 41_000,
            cacheCreationTokens: 10,
            outputTokens: 1_893,
            reasoningTokens: 412,
          },
        },
      }),
    ).toEqual({
      inputTokens: 7_200,
      outputTokens: 1_893,
      cacheReadTokens: 41_000,
      cacheWriteTokens: 10,
      reasoningTokens: 412,
    });
  });

  it.each([null, {}, { _meta: null }, { _meta: { usage: 3 } }, { _meta: { usage: {} } }])(
    'finds nothing in %j',
    (result) => expect(grokTokenCounts(result)).toEqual(UNKNOWN),
  );
});

describe('RuntimeUsageMeter', () => {
  it('never adds up cumulative readings, nor believes one that fell', () => {
    const seen: NormalizedProviderUsage[] = [];
    const meter = new RuntimeUsageMeter((usage) => seen.push(usage));
    meter.update({ ...UNKNOWN, inputTokens: 10, outputTokens: 1 });
    meter.update({ ...UNKNOWN, inputTokens: 25, outputTokens: 4 });
    meter.update({ ...UNKNOWN, inputTokens: 25, outputTokens: 4 });
    meter.update({ ...UNKNOWN, inputTokens: 1, outputTokens: 5 });
    meter.update(UNKNOWN);
    meter.update(null);
    expect(seen.map(({ inputTokens, outputTokens }) => [inputTokens, outputTokens])).toEqual([
      [10, 1],
      [25, 4],
      [25, 5],
    ]);
  });
});
