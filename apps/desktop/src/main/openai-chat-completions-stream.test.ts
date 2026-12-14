import { describe, expect, it } from 'vitest';
import {
  normalizeOpenAIChatCompletionsStream,
  safeReportedModel,
} from './openai-chat-completions-stream';

async function events(delta: object, finishReason = 'stop') {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const choice of [
        { delta, finish_reason: null },
        { delta: {}, finish_reason: finishReason },
      ])
        controller.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify({ choices: [choice] })}\n\n`),
        );
      controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  const result = [];
  for await (const event of normalizeOpenAIChatCompletionsStream(body, 'ollama', 'test-model'))
    result.push(event);
  return result;
}

describe('Chat Completions terminal responses', () => {
  it.each(['text', 'tool'])(
    'finishes an open transport after DONE (%s)',
    async (kind) => {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const delta =
            kind === 'text'
              ? { content: 'Done' }
              : {
                  tool_calls: [
                    { index: 0, id: 'call-1', function: { name: 'read_file', arguments: '{}' } },
                  ],
                };
          for (const value of [
            { choices: [{ delta, finish_reason: null }] },
            { choices: [{ delta: {}, finish_reason: kind === 'text' ? 'stop' : 'tool_calls' }] },
            { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } },
          ])
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        },
        cancel() {
          cancelled = true;
        },
      });
      const result = [];
      for await (const event of normalizeOpenAIChatCompletionsStream(body, 'ollama', 'test-model'))
        result.push(event);
      expect(result.filter((event) => event.type === 'completed')).toHaveLength(1);
      expect(result).toContainEqual(
        expect.objectContaining({
          type: 'usage',
          usage: expect.objectContaining({ inputTokens: 3, outputTokens: 2 }),
        }),
      );
      expect(cancelled).toBe(true);
      expect(body.locked).toBe(false);
    },
    500,
  );
  it.each([{}, { content: ' \n' }, { reasoning_content: 'Thinking only' }])(
    'does not report success for an empty final response',
    async (delta) => {
      const result = await events(delta);
      expect(result).toContainEqual({
        type: 'error',
        error: expect.objectContaining({ providerCode: 'empty_response' }),
      });
      expect(result.some((event) => event.type === 'completed')).toBe(false);
    },
  );

  it('accepts a tool-only round so the host can execute the call', async () => {
    const result = await events(
      {
        tool_calls: [
          {
            index: 0,
            id: 'call-1',
            function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
          },
        ],
      },
      'tool_calls',
    );
    expect(result).toContainEqual(
      expect.objectContaining({ type: 'tool_call', name: 'read_file' }),
    );
    expect(result.at(-1)).toEqual({ type: 'completed', stopReason: 'tool_calls' });
  });

  it('preserves an output-limit failure even when the provider returned no visible text', async () => {
    expect((await events({}, 'length')).at(-1)).toMatchObject({
      type: 'error',
      error: { providerCode: 'output_token_limit' },
    });
  });

  it('accepts a non-empty final response', async () => {
    expect((await events({ content: 'Done' })).at(-1)).toEqual({
      type: 'completed',
      stopReason: 'stop',
    });
  });
});

async function framesToEvents(frames: readonly object[]) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames)
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
      controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  const result = [];
  for await (const event of normalizeOpenAIChatCompletionsStream(body, 'localai', 'qwen4'))
    result.push(event);
  return result;
}

describe('local OpenAI-compatible servers (issues #1642 / #1647)', () => {
  it('keeps a tool call whose server sent no ID instead of dropping the whole reply', async () => {
    const result = await framesToEvents([
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { name: 'list_workspace', arguments: '{}' } }],
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    expect(result).toContainEqual({
      type: 'tool_call',
      callId: '',
      name: 'list_workspace',
      input: {},
    });
    expect(result.at(-1)).toEqual({ type: 'completed', stopReason: 'tool_calls' });
  });

  it.each([
    { reports: ['qwen4-q4'], expected: 'qwen4-q4' },
    { reports: ['qwen4-q4', undefined], expected: 'qwen4-q4' },
    { reports: [''], expected: 'qwen4' },
    { reports: ['   '], expected: 'qwen4' },
    { reports: ['x'.repeat(129)], expected: 'qwen4' },
    { reports: ['/models/Qwen4-30B-Q4_K_M.gguf'], expected: 'qwen4' },
    { reports: ['C:\\models\\qwen.gguf'], expected: 'qwen4' },
    { reports: [42], expected: 'qwen4' },
  ])('resolves the model from usable reports only ($reports)', async ({ reports, expected }) => {
    const result = await framesToEvents([
      ...reports.map((model) => ({
        ...(model === undefined ? {} : { model }),
        choices: [{ delta: { content: 'ok' }, finish_reason: null }],
      })),
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    expect(result).toContainEqual({
      type: 'resolution',
      resolution: { resolvedProvider: 'localai', resolvedModel: expected },
    });
  });

  it('accepts ordinary model IDs and aliases', () => {
    for (const model of ['qwen4', 'llama3.1:8b', 'Qwen/Qwen3-8B', 'x'.repeat(128)])
      expect(safeReportedModel(model)).toBe(model);
    for (const model of ['https://host/model', 'a b', '~/m', 'D:model'])
      expect(safeReportedModel(model)).toBeNull();
  });
});
