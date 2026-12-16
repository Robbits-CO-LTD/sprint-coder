import { describe, expect, it } from 'vitest';
import { contextPreviewInputSchema, contextPreviewResultSchema } from '@sprint-coder/contracts';
import { CONTEXT_SYSTEM_PROMPT, estimateTokens, previewLedger } from './context-ledger';
import { estimateInitialRequest, previewBudget } from './context-preview';

const input = contextPreviewInputSchema.parse({
  taskId: 'task',
  connectionId: 'local',
  modelId: 'model',
  generation: 1,
  text: '合成入力',
  skills: [],
  attachmentIds: [],
  contextLimit: 8192,
  outputLimit: null,
  separateReservation: null,
  desiredOutput: 100,
});

describe('pre-send estimate', () => {
  it.each([
    [8093, 8192, 99],
    [15722, 8192, -7530],
    [15722, 32768, 17046],
  ] as const)(
    'evaluates %i against %i without clipping signed remaining tokens',
    (tokens, contextLimit, remaining) => {
      expect(previewBudget({ ...input, contextLimit }, tokens, false)).toMatchObject({
        remaining,
        availableOutput: remaining < 0 ? null : remaining,
        inputExceeded: remaining < 0,
        insufficientContext: remaining === 99,
      });
    },
  );

  it('subtracts a separate reservation once, never the desired output', () => {
    const explicit = { ...input, outputLimit: 150, separateReservation: 92 };
    expect(previewBudget(explicit, 8000, false)).toMatchObject({
      remaining: 100,
      availableOutput: 100,
      insufficientContext: false,
      outputSource: 'user',
      reservationSource: 'user',
    });
    expect(
      previewBudget({ ...explicit, desiredOutput: 101 }, 8000, false).insufficientContext,
    ).toBe(true);
    expect(previewBudget({ ...explicit, separateReservation: null }, 8000, false)).toMatchObject({
      availableOutput: 150,
      remaining: 192,
      reservationSource: 'unknown',
    });
    expect(previewBudget({ ...input, outputLimit: 99 }, 100, false)).toMatchObject({
      insufficientOutputLimit: true,
      insufficientContext: false,
      availableOutput: 99,
    });
  });

  it('does not infer a window from a known output limit or vice versa', () => {
    const unknown = { ...input, contextLimit: null };
    expect(previewBudget({ ...unknown, outputLimit: 99 }, 8093, false)).toMatchObject({
      remaining: null,
      availableOutput: null,
      insufficientOutputLimit: true,
      contextSource: 'unknown',
      outputSource: 'user',
    });
    expect(previewBudget(unknown, 8093, false)).toMatchObject({
      insufficientContext: false,
      insufficientOutputLimit: false,
      outputSource: 'unknown',
    });
  });

  it('holds context warnings across a background-dependent compaction boundary', () => {
    const messages = [9300, 4700, 9900].map((size, index) => ({
      id: String(index),
      author: 'user' as const,
      content: 'a'.repeat(3 * size),
      createdAt: '',
      fragmentId: null,
      supersededByCompactionId: null,
    }));
    const project = (tokens: number) =>
      previewLedger(
        'task',
        {
          goal: null,
          messages,
          compactions: [],
          background:
            tokens === 0
              ? []
              : [
                  {
                    id: 'bg',
                    taskId: 'task',
                    source: 'background',
                    trust: 'assistant',
                    createdAt: '',
                    content: 'b'.repeat(tokens * 3),
                    tokenEstimate: tokens,
                    messageId: null,
                  },
                ],
        },
        2000 - estimateTokens(CONTEXT_SYSTEM_PROMPT),
        () => ({}),
      );
    const before = project(0);
    const after = project(500);
    expect(before.compacted).toBe(false);
    expect(after.compacted).toBe(true);
    const retained = (size: number) =>
      project(size)
        .fragments.filter((f) => f.source === 'history')
        .map((f) => f.messageId);
    expect(retained(500)).toEqual(['1', '2']);
    expect(retained(1000)).toEqual(['2']);
    const total = (result: typeof before) =>
      result.fragments.reduce((n, f) => n + f.tokenEstimate, 0);
    const explicit = { ...input, contextLimit: 20000, outputLimit: 99 };
    expect(previewBudget(explicit, total(before), false).inputExceeded).toBe(true);
    expect(previewBudget(explicit, total(after), false).inputExceeded).toBe(false);
    expect(previewBudget(explicit, total(before), true)).toMatchObject({
      remaining: null,
      availableOutput: null,
      inputExceeded: false,
      insufficientContext: false,
      insufficientOutputLimit: true,
    });
  });

  it('counts converted definitions and only returns estimates and correlation data', () => {
    const messages = [{ role: 'user' as const, content: input.text }];
    const tool = { name: 'example', description: 'fixture only', inputSchema: { type: 'object' } };
    const result = estimateInitialRequest(input, 'localai', messages, [tool], ['text'], []);
    expect(contextPreviewResultSchema.parse(result)).toEqual(result);
    expect(result.breakdown.tools).toBe(
      estimateTokens(
        JSON.stringify([
          {
            type: 'function',
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.inputSchema,
            },
          },
        ]),
      ),
    );
    expect(result.missing).toEqual(['template']);
    expect(result.remaining).not.toBeNull();
    expect(JSON.stringify(result)).not.toContain(input.text);
    expect(JSON.stringify(result)).not.toContain(tool.description);
  });
});
