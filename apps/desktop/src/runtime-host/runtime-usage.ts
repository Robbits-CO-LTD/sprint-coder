import type { NormalizedProviderUsage } from '@sprint-coder/contracts';

// The CLIs' own token reports, brought to one meaning: `inputTokens` is the input that was not read
// from a cache, and a value the CLI did not give, or gave malformed, is null and never 0. Nothing
// here throws, since a usage report must never fail the Turn it describes. Only counts are read.

export type RuntimeTokenCounts = Readonly<
  Pick<
    NormalizedProviderUsage,
    'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'reasoningTokens'
  >
>;

const COUNT_KEYS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
] as const;

const UNKNOWN_COUNTS: RuntimeTokenCounts = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  reasoningTokens: null,
};

/** Claude's Messages `usage`, whose `input_tokens` already leaves the cached input out. */
export function claudeTokenCounts(raw: unknown): RuntimeTokenCounts {
  const usage = record(raw);
  return {
    inputTokens: count(usage['input_tokens']),
    outputTokens: count(usage['output_tokens']),
    cacheReadTokens: count(usage['cache_read_input_tokens']),
    cacheWriteTokens: count(usage['cache_creation_input_tokens']),
    reasoningTokens: count(record(usage['output_tokens_details'])['thinking_tokens']),
  };
}

/** The Turn's thread total of a Codex `thread/tokenUsage/updated`, or null for another thread. */
export function codexTokenCounts(rawParams: unknown, threadId: string | null) {
  const params = record(rawParams);
  if (threadId === null || params['threadId'] !== threadId) return null;
  const total = record(record(params['tokenUsage'])['total']);
  const cacheReadTokens = count(total['cachedInputTokens']);
  return {
    inputTokens: without(count(total['inputTokens']), cacheReadTokens),
    outputTokens: count(total['outputTokens']),
    cacheReadTokens,
    cacheWriteTokens: count(total['cacheWriteInputTokens']),
    reasoningTokens: count(total['reasoningOutputTokens']),
  } satisfies RuntimeTokenCounts;
}

/** `_meta.usage` of Grok's `session/prompt` result, whose `inputTokens` is the full prompt. */
export function grokTokenCounts(promptResult: unknown): RuntimeTokenCounts {
  const usage = record(record(record(promptResult)['_meta'])['usage']);
  const cacheReadTokens = count(usage['cachedReadTokens']);
  const cacheWriteTokens = count(usage['cacheCreationTokens']);
  return {
    inputTokens: without(
      without(count(usage['inputTokens']), cacheReadTokens),
      cacheWriteTokens ?? 0,
    ),
    outputTokens: count(usage['outputTokens']),
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: count(usage['reasoningTokens']),
  };
}

/** Two cumulative readings of the same thing: a lower or missing later value is not believed. */
export function laterTokenCounts(
  current: RuntimeTokenCounts,
  next: RuntimeTokenCounts,
): RuntimeTokenCounts {
  return combine(current, next, Math.max);
}

export function sumTokenCounts(all: Iterable<RuntimeTokenCounts>): RuntimeTokenCounts {
  let total = UNKNOWN_COUNTS;
  for (const counts of all) total = combine(total, counts, (left, right) => left + right);
  return total;
}

/** Turns a CLI's cumulative readings into usage events, one for each reading that adds something. */
export class RuntimeUsageMeter {
  private last = UNKNOWN_COUNTS;

  constructor(private readonly emit: (usage: NormalizedProviderUsage) => void) {}

  update(reading: RuntimeTokenCounts | null): void {
    if (reading === null) return;
    const next = laterTokenCounts(this.last, reading);
    // A CLI that has nothing to report may still send zeros; that is not a measured amount.
    if (COUNT_KEYS.every((key) => (next[key] ?? 0) === 0)) return;
    if (COUNT_KEYS.every((key) => next[key] === this.last[key])) return;
    this.last = next;
    this.emit({ ...next, providerCost: null, source: 'runtime_observed' });
  }
}

function combine(
  left: RuntimeTokenCounts,
  right: RuntimeTokenCounts,
  join: (left: number, right: number) => number,
): RuntimeTokenCounts {
  const field = (key: (typeof COUNT_KEYS)[number]): number | null => {
    const a = left[key];
    const b = right[key];
    return a === null ? b : b === null ? a : count(join(a, b));
  };
  return {
    inputTokens: field('inputTokens'),
    outputTokens: field('outputTokens'),
    cacheReadTokens: field('cacheReadTokens'),
    cacheWriteTokens: field('cacheWriteTokens'),
    reasoningTokens: field('reasoningTokens'),
  };
}

function without(total: number | null, part: number | null): number | null {
  return total === null || part === null ? null : count(total - part);
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}
