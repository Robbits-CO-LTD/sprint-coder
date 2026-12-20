import type { ModelReport } from './turn-model-comparison';
import { isDeepStrictEqual } from 'node:util';
import type { CanonicalProviderEvent } from '@sprint-coder/contracts';
import { ProviderStreamBudget, readBoundedServerSentJson } from './provider-stream-budget';

export async function* normalizeOpenAIResponsesStream(
  body: ReadableStream<Uint8Array>,
  providerId: string,
  requestedModel: string,
  options: Readonly<{ costTicksPerUsd?: number }> = {},
  budget = new ProviderStreamBudget(),
  report?: ModelReport,
): AsyncIterable<CanonicalProviderEvent> {
  const toolArguments = new Map<string, string>();
  let responseId: string | undefined;
  for await (const value of readBoundedServerSentJson(body, budget)) {
    const event = asRecord(value);
    if (event === null || typeof event.type !== 'string') continue;
    if (report) {
      // Missing IDs carry no evidence. Contradictory explicit IDs make the
      // model attribution ambiguous for this request, not the output itself.
      for (const id of [event.response_id, asRecord(event.response)?.id]) {
        if (typeof id !== 'string' || !id.trim()) continue;
        responseId ??= id;
        if (id !== responseId) report.invalidateReport();
      }
    }
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      budget.consumeOutput(event.delta);
      yield { type: 'output_delta', text: event.delta };
      continue;
    }
    if (event.type === 'response.reasoning_summary_text.delta' && typeof event.delta === 'string') {
      budget.consumeOutput(event.delta);
      yield { type: 'reasoning_delta', text: event.delta };
      continue;
    }
    if (
      event.type === 'response.function_call_arguments.delta' &&
      typeof event.delta === 'string'
    ) {
      const key = toolEventKey(event);
      if (key !== null) {
        budget.consumeToolArguments(key, event.delta);
        toolArguments.set(key, (toolArguments.get(key) ?? '') + event.delta);
      }
      continue;
    }
    if (event.type === 'response.output_item.done') {
      const item = asRecord(event.item);
      if (
        item?.type === 'function_call' &&
        typeof item.call_id === 'string' &&
        typeof item.name === 'string'
      ) {
        const key = toolEventKey(item) ?? toolEventKey(event) ?? item.call_id;
        const accumulated = toolArguments.get(key);
        budget.consumeToolCall();
        if (accumulated === undefined && typeof item.arguments === 'string')
          budget.consumeToolArguments(item.call_id, item.arguments);
        yield {
          type: 'tool_call',
          callId: item.call_id,
          name: item.name,
          input: parseToolArguments(accumulated ?? item.arguments),
        };
        toolArguments.delete(key);
      }
      continue;
    }
    if (
      report &&
      (event.type === 'response.created' ||
        event.type === 'response.in_progress' ||
        event.type === 'response.completed')
    )
      report.report(asRecord(event.response)?.model);
    if (event.type === 'response.completed') {
      const response = asRecord(event.response);
      const usage = asRecord(response?.usage);
      const inputDetails = asRecord(usage?.input_tokens_details);
      const outputDetails = asRecord(usage?.output_tokens_details);
      yield {
        type: 'resolution',
        resolution: {
          resolvedProvider: providerId,
          resolvedModel: report
            ? report.resolvedModel
            : typeof response?.model === 'string'
              ? response.model
              : requestedModel,
        },
      };
      yield {
        type: 'usage',
        usage: {
          inputTokens: integerOrNull(usage?.input_tokens),
          outputTokens: integerOrNull(usage?.output_tokens),
          cacheReadTokens: integerOrNull(inputDetails?.cached_tokens),
          cacheWriteTokens: null,
          reasoningTokens: integerOrNull(outputDetails?.reasoning_tokens),
          providerCost: providerCost(usage?.cost_in_usd_ticks, options.costTicksPerUsd),
          source: 'provider_api',
        },
      };
      yield {
        type: 'completed',
        stopReason: typeof response?.status === 'string' ? response.status : 'completed',
      };
      return;
    }
    if (
      event.type === 'response.failed' ||
      event.type === 'error' ||
      event.type === 'response.incomplete'
    ) {
      yield {
        type: 'error',
        error: {
          category: 'provider_unavailable',
          message: 'OpenAI response generation failed',
          retryable: true,
          retryAfterMs: null,
          providerCode: stringOrNull(event.code),
        },
      };
      return;
    }
  }
}

function toolEventKey(value: Record<string, unknown>): string | null {
  for (const candidate of [value.item_id, value.id, value.call_id, value.output_index])
    if (typeof candidate === 'string' || typeof candidate === 'number') return String(candidate);
  return null;
}

function parseToolArguments(
  value: unknown,
): Extract<CanonicalProviderEvent, { type: 'tool_call' }>['input'] {
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value) as Extract<CanonicalProviderEvent, { type: 'tool_call' }>['input'];
  } catch {
    return value;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function integerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 128) : null;
}

function providerCost(
  ticks: unknown,
  ticksPerUsd: number | undefined,
): { amount: number; currency: 'USD' } | null {
  if (
    ticksPerUsd === undefined ||
    !Number.isFinite(ticksPerUsd) ||
    ticksPerUsd <= 0 ||
    typeof ticks !== 'number' ||
    !Number.isFinite(ticks) ||
    ticks < 0
  )
    return null;
  return { amount: ticks / ticksPerUsd, currency: 'USD' };
}

type Item = Record<string, unknown>;

export class PersistentResponseError extends Error {
  constructor(
    readonly reason: 'denied' | 'deadline' | 'incomplete' | 'protocol' | 'disconnected' | 'failed',
  ) {
    super(reason);
  }
}

function requireFrame(valid: unknown): asserts valid {
  if (!valid) throw new PersistentResponseError('protocol');
}

// Only the terminal snapshot can authorize a tool. Earlier frames are evidence, never commands.
export async function readPersistentResponse(
  body: ReadableStream<Uint8Array>,
  budget: ProviderStreamBudget,
  model: string,
  seen: Set<string>,
  previousDeadline: number | undefined,
  progress: () => void,
  onCompleted: () => void,
) {
  let id: string | undefined;
  let sequence = -1;
  const added = new Map<number, string>();
  const done = new Map<number, Item>();
  for await (const value of readBoundedServerSentJson(body, budget)) {
    const event = asRecord(value);
    if (!event) continue;
    const response = asRecord(event.response);
    if (event.type === 'error' || event.type === 'response.failed')
      throw new PersistentResponseError('failed');
    if (event.type === 'response.incomplete')
      throw new PersistentResponseError(
        id &&
          response?.id === id &&
          asRecord(response.incomplete_details)?.reason === 'reasoning_deadline_exceeded'
          ? 'deadline'
          : 'incomplete',
      );
    if (event.type === 'response.created') {
      requireFrame(
        !id && typeof response?.id === 'string' && response.id && !seen.has(response.id),
      );
      id = response.id;
      seen.add(id);
      progress();
      continue;
    }
    if (event.type === 'response.output_item.added' && id) {
      const item = asRecord(event.item);
      requireFrame(event.response_id === undefined || event.response_id === id);
      if (typeof event.output_index === 'number' && typeof item?.id === 'string' && item.id) {
        requireFrame(!added.has(event.output_index));
        added.set(event.output_index, item.id);
      }
      continue;
    }
    if (
      event.type === 'response.output_text.delta' ||
      event.type === 'response.function_call_arguments.delta' ||
      event.type === 'response.reasoning_summary_text.delta'
    ) {
      if (
        id &&
        typeof event.output_index === 'number' &&
        typeof event.item_id === 'string' &&
        added.get(event.output_index) === event.item_id &&
        !done.has(event.output_index) &&
        (event.response_id === undefined || event.response_id === id) &&
        typeof event.delta === 'string' &&
        event.delta &&
        typeof event.sequence_number === 'number' &&
        event.sequence_number > sequence
      ) {
        sequence = event.sequence_number;
        progress();
      }
      continue;
    }
    if (event.type !== 'response.output_item.done' && event.type !== 'response.completed') continue;
    requireFrame(id && (event.response_id === undefined || event.response_id === id));
    if (event.type === 'response.output_item.done') {
      const index = event.output_index;
      const item = asRecord(event.item);
      requireFrame(typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && item);
      requireFrame(!done.has(index));
      done.set(index, item);
      if (
        typeof item.id === 'string' &&
        added.get(index) === item.id &&
        [
          'message',
          'function_call',
          'reasoning',
          'clock_call',
          'clock_call_output',
          'reasoning_deadline',
          'current_time_reminder',
        ].includes(String(item.type)) &&
        typeof event.sequence_number === 'number' &&
        event.sequence_number > sequence
      ) {
        sequence = event.sequence_number;
        progress();
      }
      continue;
    }
    requireFrame(
      response?.id === id &&
        response.status === 'completed' &&
        response.model === model &&
        Array.isArray(response.output) &&
        response.output.length > 0,
    );
    // The server finished even if local processing of this snapshot exceeds a quota.
    onCompleted();
    const output: unknown[] = response.output;
    let deadline = previousDeadline;
    const calls: { callId: string; name: string; arguments: string }[] = [];
    const clocks = new Set<string>();
    let text = '';
    for (const [index, raw] of output.entries()) {
      const item = asRecord(raw);
      requireFrame(item && typeof item.type === 'string');
      if (added.has(index)) {
        requireFrame(added.get(index) === item.id);
        added.delete(index);
      }
      const prior = done.get(index);
      if (prior) {
        requireFrame(isDeepStrictEqual(prior, item));
        done.delete(index);
      }
      if (item.type === 'reasoning_deadline') {
        requireFrame(
          item.reason === 'activated' &&
            typeof item.deadline === 'string' &&
            /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(item.deadline),
        );
        const utc = Date.parse(item.deadline);
        requireFrame(Number.isFinite(utc) && (deadline === undefined || deadline === utc));
        deadline = utc;
      } else if (item.type === 'reasoning') {
        requireFrame(typeof item.encrypted_content === 'string' && item.encrypted_content);
      } else if (item.type === 'message') {
        requireFrame(item.role === 'assistant' && Array.isArray(item.content));
        for (const part of item.content) {
          const content = asRecord(part);
          requireFrame(content?.type === 'output_text' && typeof content.text === 'string');
          budget.consumeOutput(content.text);
          if (item.phase === undefined || item.phase === null || item.phase === 'final_answer')
            text += content.text;
        }
      } else if (item.type === 'clock_call_output') {
        requireFrame(typeof item.call_id === 'string' && clocks.delete(item.call_id));
      } else if (item.type === 'clock_call' || item.type === 'function_call') {
        const key = item.call_id;
        requireFrame(typeof key === 'string' && key && !seen.has(key));
        seen.add(key);
        if (item.type === 'clock_call') clocks.add(key);
        else {
          requireFrame(
            typeof item.name === 'string' &&
              typeof item.arguments === 'string' &&
              (item.status === undefined || item.status === 'completed'),
          );
          budget.consumeToolCall();
          budget.consumeToolArguments(key, item.arguments);
          const args: unknown = JSON.parse(item.arguments);
          requireFrame(asRecord(args) && !Array.isArray(args));
          calls.push({ callId: key, name: item.name, arguments: item.arguments });
        }
      } else requireFrame(item.type === 'current_time_reminder');
    }
    requireFrame(
      deadline !== undefined &&
        added.size === 0 &&
        done.size === 0 &&
        clocks.size === 0 &&
        (calls.length || text),
    );
    const usage = asRecord(response.usage);
    return {
      output,
      deadline,
      calls,
      text,
      usage: usage
        ? {
            inputTokens: integerOrNull(usage.input_tokens),
            outputTokens: integerOrNull(usage.output_tokens),
            cacheReadTokens: integerOrNull(asRecord(usage.input_tokens_details)?.cached_tokens),
            cacheWriteTokens: null,
            reasoningTokens: integerOrNull(asRecord(usage.output_tokens_details)?.reasoning_tokens),
            providerCost: null,
            source: 'provider_api' as const,
          }
        : undefined,
    };
  }
  throw new PersistentResponseError('disconnected');
}
