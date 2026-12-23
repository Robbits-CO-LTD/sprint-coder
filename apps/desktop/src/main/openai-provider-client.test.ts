import { createHash } from 'node:crypto';
import { taskSummarySchema } from '@sprint-coder/contracts';
import { expandAccessPreset } from '@sprint-coder/domain';
import { MainProviderRegistry } from './provider-runtime';
import { ProviderStreamBudget } from './provider-stream-budget';
import { PermissionBroker } from './permission-broker';
import * as egress from './provider-egress';
import { formatProviderToolResult } from './provider-tool-result';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderConnection } from '@sprint-coder/contracts';
import { OpenAIProviderClient, openAICompatibleResponseRequest } from './openai-provider-client';

const connection: ProviderConnection = {
  id: 'openai:primary',
  providerId: 'openai',
  runtimeKind: 'official_api',
  displayName: 'OpenAI API',
  enabled: true,
  secretReference: 'provider-secret:00000000-0000-4000-8000-000000000001',
  verification: {
    status: 'unverified',
    verifiedAt: null,
    expiresAt: null,
    message: null,
  },
  rateLimit: {
    mode: 'auto',
    maxConcurrentRequests: 2,
    requestsPerMinute: null,
    tokensPerMinute: null,
    lastObservedRateLimitHeaders: null,
  },
  createdAt: '2026-07-28T00:00:00.000Z',
  updatedAt: '2026-07-28T00:00:00.000Z',
};

describe('OpenAIProviderClient', () => {
  it('does not start a request for a pre-aborted execution', async () => {
    const providerFetch = vi.fn();
    const client = new OpenAIProviderClient(() => ({ apiKey: 'valid-key' }), providerFetch);
    const controller = new AbortController();
    controller.abort();
    const events = [];

    for await (const event of client.execute(
      connection,
      {
        executionId: 'execution-pre-aborted',
        connectionId: connection.id,
        modelId: 'gpt-5.2',
        messages: [{ role: 'user', content: 'hello' }],
      },
      controller.signal,
    ))
      events.push(event);

    expect(providerFetch).not.toHaveBeenCalled();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'error',
        error: expect.objectContaining({ category: 'canceled' }),
      }),
    );
  });

  it('verifies with the free model-list endpoint and Main-only credential headers', async () => {
    const providerFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer test-openai-key');
      expect(headers.get('OpenAI-Organization')).toBe('org_test');
      expect(headers.get('OpenAI-Project')).toBe('proj_test');
      return Response.json({ object: 'list', data: [] });
    });
    const client = new OpenAIProviderClient(
      () => ({
        apiKey: 'test-openai-key',
        organizationId: 'org_test',
        projectId: 'proj_test',
      }),
      providerFetch,
      () => new Date('2026-07-28T01:00:00.000Z'),
    );

    await expect(client.verify(connection, new AbortController().signal)).resolves.toEqual({
      status: 'verified',
      verifiedAt: '2026-07-28T01:00:00.000Z',
      expiresAt: '2026-07-29T01:00:00.000Z',
      message: null,
    });
  });

  it.each([401, 403])('classifies HTTP %s as invalid credentials', async (status) => {
    const client = new OpenAIProviderClient(
      () => ({ apiKey: 'rejected-key' }),
      async () => new Response(null, { status }),
      () => new Date('2026-07-28T01:00:00.000Z'),
    );

    await expect(client.verify(connection, new AbortController().signal)).resolves.toMatchObject({
      status: 'invalid_credentials',
      message: 'OpenAI API credentials were rejected',
    });
  });

  it('keeps temporary provider errors distinct from invalid credentials', async () => {
    const client = new OpenAIProviderClient(
      () => ({ apiKey: 'valid-key' }),
      async () => new Response(null, { status: 429 }),
    );

    await expect(client.verify(connection, new AbortController().signal)).resolves.toMatchObject({
      status: 'unavailable',
      message: 'OpenAI API is temporarily unavailable',
    });
  });

  it('maps discovered identity while leaving unpublished capabilities unknown', async () => {
    const client = new OpenAIProviderClient(
      () => ({ apiKey: 'valid-key' }),
      async () =>
        Response.json({
          object: 'list',
          data: [
            { id: 'gpt-5.2', object: 'model', created: 1, owned_by: 'openai' },
            { id: 'custom-model', object: 'model', created: 2, owned_by: 'customer' },
          ],
        }),
      () => new Date('2026-07-28T02:00:00.000Z'),
    );

    const models = await client.listModels(connection, new AbortController().signal);
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      connectionId: 'openai:primary',
      providerId: 'openai',
      modelId: 'gpt-5.2',
      displayName: 'gpt-5.2',
      available: true,
      availabilityCheckedAt: '2026-07-28T02:00:00.000Z',
      toolCalling: { value: null, source: 'unknown' },
      reasoning: { value: null, source: 'unknown' },
    });
  });

  it('sends a streaming Responses request with tools and structured output', async () => {
    const providerFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.openai.com/v1/responses');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({
        model: 'gpt-5.2',
        stream: true,
        store: false,
        input: [
          { role: 'system', content: 'Be concise' },
          { role: 'user', content: 'Weather?' },
          { type: 'function_call_output', call_id: 'call_previous', output: 'sunny' },
        ],
        tools: [
          {
            type: 'function',
            name: 'lookup',
            description: 'Look up weather',
            parameters: { type: 'object' },
            strict: true,
          },
        ],
        text: {
          format: {
            type: 'json_schema',
            name: 'answer',
            schema: { type: 'object' },
            strict: true,
          },
        },
      });
      return new Response(
        'data: {"type":"response.output_text.delta","delta":"sunny"}\n\n' +
          'data: {"type":"response.completed","response":{"status":"completed","model":"gpt-5.2","usage":{"input_tokens":2,"output_tokens":1}}}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    });
    const client = new OpenAIProviderClient(() => ({ apiKey: 'valid-key' }), providerFetch);
    const events = [];
    for await (const event of client.execute(
      connection,
      {
        executionId: 'execution-1',
        connectionId: connection.id,
        modelId: 'gpt-5.2',
        messages: [
          { role: 'system', content: 'Be concise' },
          { role: 'user', content: 'Weather?' },
          { role: 'tool', content: 'sunny', toolCallId: 'call_previous' },
        ],
        tools: [
          {
            name: 'lookup',
            description: 'Look up weather',
            inputSchema: { type: 'object' },
          },
        ],
        structuredOutput: {
          name: 'answer',
          schema: { type: 'object' },
          strict: true,
        },
      },
      new AbortController().signal,
    ))
      events.push(event);
    expect(events.at(0)).toEqual({ type: 'output_delta', text: 'sunny' });
    expect(events.at(-1)).toEqual({ type: 'completed', stopReason: 'completed' });
  });

  it.each([
    ['2', 2_000],
    ['', null],
    [' ', null],
  ] as const)(
    'normalizes Retry-After %j without misclassifying credentials',
    async (header, retryAfterMs) => {
      const client = new OpenAIProviderClient(
        () => ({ apiKey: 'valid-key' }),
        async () => new Response(null, { status: 429, headers: { 'Retry-After': header } }),
        () => new Date('2026-07-28T01:00:00.000Z'),
      );
      const events = [];
      for await (const event of client.execute(
        connection,
        {
          executionId: 'execution-429',
          connectionId: connection.id,
          modelId: 'gpt-5.2',
          messages: [{ role: 'user', content: 'hello' }],
        },
        new AbortController().signal,
      ))
        events.push(event);
      expect(events).toEqual([
        {
          type: 'rate_limit',
          retryAfterMs,
          observedAt: '2026-07-28T01:00:00.000Z',
        },
        {
          type: 'error',
          error: {
            category: 'rate_limited',
            message: 'OpenAI API rate limit reached',
            retryable: true,
            retryAfterMs,
            providerCode: 'http_429',
          },
        },
      ]);
    },
  );

  it('cancels the in-flight HTTP stream by execution ID', async () => {
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const client = new OpenAIProviderClient(
      () => ({ apiKey: 'valid-key' }),
      async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          notifyStarted?.();
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    );
    const execution = client.execute(
      connection,
      {
        executionId: 'execution-cancel',
        connectionId: connection.id,
        modelId: 'gpt-5.2',
        messages: [{ role: 'user', content: 'hello' }],
      },
      new AbortController().signal,
    );
    const iterator = execution[Symbol.asyncIterator]();
    const pending = iterator.next();
    await started;
    await client.cancel('execution-cancel');

    await expect(pending).resolves.toEqual({
      done: false,
      value: {
        type: 'error',
        error: {
          category: 'canceled',
          message: 'OpenAI execution was canceled',
          retryable: false,
          retryAfterMs: null,
          providerCode: null,
        },
      },
    });
  });
});

describe('openAICompatibleResponseRequest', () => {
  it('preserves assistant function calls and their outputs across provider rounds', () => {
    expect(
      openAICompatibleResponseRequest({
        executionId: 'execution-tool-history',
        connectionId: connection.id,
        modelId: 'gpt-5.2',
        messages: [
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ callId: 'call-1', name: 'lookup', input: { q: 'value' } }],
          },
          {
            role: 'tool',
            content: '{"ok":true}',
            toolCallId: 'call-1',
            toolName: 'lookup',
          },
        ],
      }),
    ).toMatchObject({
      input: [
        {
          type: 'function_call',
          call_id: 'call-1',
          name: 'lookup',
          arguments: '{"q":"value"}',
        },
        {
          type: 'function_call_output',
          call_id: 'call-1',
          output: '{"ok":true}',
        },
      ],
    });
  });
});

describe('official persistent turn (synthetic HTTP only)', () => {
  const modelId = 'gpt-6.3-astra';
  const executionId = 'persistent-1';
  const connectionId = connection.id;
  const request = {
    executionId,
    connectionId,
    modelId,
    messages: [{ role: 'user' as const, content: 'hello' }],
    tools: [{ name: 'lookup', description: 'Look up weather', inputSchema: { type: 'object' } }],
  };
  const deadline = {
    type: 'reasoning_deadline',
    reason: 'activated',
    deadline: '2099-01-01T00:00:00Z',
  };
  const message = {
    type: 'message',
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'output_text', text: 'yes' }],
  };
  const fn = (call_id: string) => ({
    type: 'function_call',
    name: 'lookup',
    arguments: '{}',
    call_id,
  });
  const created = (id: string) => ({ type: 'response.created', response: { id } });
  const frames = (...events: unknown[]) =>
    new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
  const complete = (id: string, ...output: unknown[]) =>
    frames(created(id), {
      type: 'response.completed',
      response: { id, model: modelId, status: 'completed', output },
    });
  function setup(
    fetcher: () => Promise<Response>,
    credential = async () => ({ apiKey: 'synthetic' }),
  ) {
    const post = vi.fn((_url: unknown, _init?: RequestInit) => fetcher());
    const client = new OpenAIProviderClient(credential, post);
    const stop = new AbortController();
    const registry = new MainProviderRegistry();
    registry.register({ runtimeKind: 'official_api', providerId: 'openai', runtime: client });
    const runtime = registry.resolve(connection);
    if (!(runtime instanceof OpenAIProviderClient)) throw new Error('missing official client');
    const turnStartedAt = Date.now();
    const budget = new ProviderStreamBudget(turnStartedAt);
    const audit = vi.fn();
    const persistence = {
      getPermissionPolicy: () => ({
        preset: 'auto',
        policyEpoch: 1,
        expandedPolicy: expandAccessPreset('auto'),
        revokedCapabilities: [],
      }),
      listPermissionGrants: () => [],
      recordPermissionAudit: vi.fn(),
      commitPermissionEvaluation: audit,
    };
    const broker = new PermissionBroker(
      persistence as unknown as ConstructorParameters<typeof PermissionBroker>[0],
    );
    const task = taskSummarySchema.parse({
      id: 'task-1',
      title: 'test',
      pinned: false,
      archived: false,
      goal: null,
      workspacePath: null,
      localOnly: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const context: egress.ProviderEgressInput['context'] = {
      fragments: [],
      projectItems: [],
      projectSnapshotDigest: null,
      usageEvents: [],
      compacted: false,
    };
    const turn = {
      turnStartedAt,
      taskId: task.id,
      turnId: 'turn-1',
      broker,
      persistence: {
        getTask: () => task,
        getActiveTurnId: vi.fn(() => 'turn-1'),
        getProviderConnection: vi.fn(() => connection),
      },
      context,
      executionId,
      connectionId,
      modelId,
      mode: 'direct',
      confirmed: true,
      catalog: [{ connectionId, providerId: 'openai', modelId, available: true }],
      authorize: vi.fn(() => true),
      runTool: vi.fn(async () => 'result'),
    } as const;
    const run = () => runtime.executePersistent(connection, request, turn, stop.signal, budget);
    return { client, run, stop, post, turn, task, audit, budget };
  }
  it('replays exact items and only executed results over three calls', async () => {
    const first = [
      deadline,
      { type: 'current_time_reminder', current_time: '2026-01-01T00:00:00Z' },
      { type: 'reasoning', encrypted_content: 'opaque' },
      { ...message, phase: 'commentary' },
      { type: 'clock_call', call_id: 'clock' },
      { type: 'clock_call_output', call_id: 'clock' },
      fn('a'),
      fn('b'),
    ];
    const second = [fn('c')];
    const replies = [
      complete('1', ...first),
      complete('2', ...second),
      complete('3', deadline, message),
    ];
    const { run, post, turn } = setup(async () => replies.shift()!);
    expect(await run()).toEqual({
      status: 'completed',
      text: 'yes',
      deadline: Date.parse(deadline.deadline),
    });
    expect(turn.runTool).toHaveBeenCalledTimes(3);
    const ordinary = openAICompatibleResponseRequest(request);
    const payload = {
      ...ordinary,
      tools: [
        ...(ordinary.tools as object[]).map((tool) => ({ ...tool, strict: false })),
        { type: 'clock' },
      ],
      reasoning: { experimental: { persistent: { deadline: '24h' } } },
      include: ['reasoning.encrypted_content'],
    };
    const result = (call_id: string) => ({
      type: 'function_call_output',
      call_id,
      output: 'result',
    });
    const input = [...(ordinary.input as unknown[]), ...first, result('a'), result('b')];
    expect(
      post.mock.calls.map(([url, init]) => {
        expect(url).toBe('https://api.openai.com/v1/responses');
        expect(init?.method).toBe('POST');
        return JSON.parse(String(init?.body)) as unknown;
      }),
    ).toEqual([
      payload,
      { ...payload, input },
      { ...payload, input: [...input, ...second, result('c')] },
    ]);
    // One additional grant check after the first audit, never a second audit.
    expect(turn.authorize).toHaveBeenCalledTimes(7);
    expect(turn.runTool).toHaveBeenNthCalledWith(
      1,
      { callId: 'a', name: 'lookup', input: {} },
      expect.any(AbortSignal),
    );
  });
  it('stops while credentials are pending before fetch', async () => {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const { client, run, post } = setup(
      async () => complete('1', deadline, message),
      async () => {
        await gate;
        return { apiKey: 'synthetic' };
      },
    );
    const pending = run();
    await client.cancel(executionId);
    resume();
    expect(await pending).toEqual({ status: 'stopped', serverStopConfirmed: false });
    expect(post).not.toHaveBeenCalled();
  });
  it('requires consent and live authorization', async () => {
    const { run, turn, post } = setup(async () => complete('1', deadline, message));
    turn.authorize.mockReturnValue(false);
    expect(await run()).toMatchObject({ status: 'denied' });
    expect(post).not.toHaveBeenCalled();
  });
  it('does not post after stop during a tool', async () => {
    const { run, turn, post, stop } = setup(async () => complete('1', deadline, fn('a')));
    turn.runTool.mockImplementation(async () => {
      stop.abort();
      return 'late';
    });
    expect(await run()).toMatchObject({ status: 'stopped' });
    expect(post).toHaveBeenCalledTimes(1);
  });
  it.each([
    [
      'disconnected',
      () =>
        frames(created('1'), { type: 'response.output_item.done', output_index: 0, item: fn('a') }),
    ],
    [
      'deadline',
      () =>
        frames(created('1'), {
          type: 'response.incomplete',
          response: { id: '1', incomplete_details: { reason: 'reasoning_deadline_exceeded' } },
        }),
    ],
    ['http', () => new Response('opaque', { status: 400 })],
    ['protocol', () => complete('1', fn('a'))],
    ['protocol', () => complete('1', deadline, fn('a'), fn('a'))],
    [
      'protocol',
      () => complete('1', deadline, { ...deadline, deadline: '2099-02-01T00:00:00Z' }, fn('a')),
    ],
    [
      'protocol',
      () =>
        frames(created('1'), {
          type: 'response.completed',
          response: { model: modelId, id: '2', status: 'completed', output: [deadline, fn('a')] },
        }),
    ],
  ] as const)('stops without retry on %s', async (status, reply) => {
    const { run, post, turn } = setup(async () => reply());
    expect(await run()).toMatchObject({ status });
    expect(post).toHaveBeenCalledTimes(1);
    expect(turn.runTool).not.toHaveBeenCalled();
  });
  it('accepts a late final answer but blocks late tools', async () => {
    const past = { ...deadline, deadline: '2000-01-01T00:00:00Z' };
    expect(await setup(async () => complete('1', past, message)).run()).toMatchObject({
      status: 'completed',
    });
    const { run, turn } = setup(async () => complete('1', past, fn('a')));
    expect(await run()).toMatchObject({ status: 'deadline' });
    expect(turn.runTool).not.toHaveBeenCalled();
  });
  it('never sends round 33', async () => {
    let round = 0;
    const { run, post } = setup(async () => complete('r' + ++round, deadline, fn('c' + round)));
    expect(await run()).toEqual({ status: 'round_limit' });
    expect(post).toHaveBeenCalledTimes(32);
  });
  it('cannot reuse the same consent after completion', async () => {
    const { run, post } = setup(async () => complete('1', deadline, message));
    expect(await run()).toMatchObject({ status: 'completed' });
    expect(await run()).toMatchObject({ status: 'unsupported' });
    expect(post).toHaveBeenCalledTimes(1);
  });
  it('rejects changed final arguments without calling tools', async () => {
    const { run, turn } = setup(async () =>
      frames(
        created('1'),
        { type: 'response.output_item.done', output_index: 1, item: fn('a') },
        {
          type: 'response.completed',
          response: {
            id: '1',
            status: 'completed',
            model: modelId,
            output: [deadline, { ...fn('a'), arguments: '{"x":1}' }],
          },
        },
      ),
    );
    expect(await run()).toMatchObject({ status: 'protocol' });
    expect(turn.runTool).not.toHaveBeenCalled();
  });
  it('rejects a switched catalog before the next request', async () => {
    const { run, turn, post } = setup(async () => complete('1', deadline, fn('a')));
    turn.runTool.mockImplementation(async () => {
      Object.assign(turn.catalog[0], { available: false });
      return 'late';
    });
    expect(await run()).toMatchObject({ status: 'denied' });
    expect(post).toHaveBeenCalledTimes(1);
  });
  it('keeps null-phase answers in order without mixing in commentary', async () => {
    const answer = { ...message, phase: null };
    const comment = { ...message, phase: 'commentary' };
    const last = { ...message, content: [{ type: 'output_text', text: '!' }] };
    expect(await setup(async () => complete('1', deadline, answer)).run()).toMatchObject({
      status: 'completed',
      text: 'yes',
    });
    expect(
      await setup(async () => complete('1', deadline, answer, comment, last)).run(),
    ).toMatchObject({
      status: 'completed',
      text: 'yes!',
    });
  });
  it('keeps commentary out of the final answer and rejects commentary alone', async () => {
    const comment = {
      ...message,
      phase: 'commentary',
      content: [{ type: 'output_text', text: 'working' }],
    };
    expect(await setup(async () => complete('1', deadline, comment, message)).run()).toMatchObject({
      status: 'completed',
      text: 'yes',
    });
    expect((await setup(async () => complete('1', deadline, comment)).run()).status).not.toBe(
      'completed',
    );
  });
  it.each([900001, 1800001])('checks local budget after a delayed result %i', async (delay) => {
    vi.useFakeTimers();
    try {
      const replies = [complete('1', deadline, fn('a')), complete('2', message)];
      const { run, turn, post } = setup(async () => replies.shift()!);
      turn.runTool.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + delay);
        return 'late';
      });
      expect(await run()).toMatchObject({ status: delay < 1800000 ? 'completed' : 'budget' });
      expect(post).toHaveBeenCalledTimes(delay < 1800000 ? 2 : 1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('rejects copied consent after stop', async () => {
    const { client, stop, run, turn, post } = setup(async () => complete('1', deadline, message));
    stop.abort();
    expect(await run()).toMatchObject({ status: 'stopped' });
    expect(
      await client.executePersistent(
        connection,
        request,
        { ...turn },
        new AbortController().signal,
        new ProviderStreamBudget(),
      ),
    ).toMatchObject({ status: 'unsupported' });
    expect(post).not.toHaveBeenCalled();
  });
  it('blocks historic tool IDs before any local effect', async () => {
    const { client, turn, post, stop } = setup(async () => complete('1', deadline, fn('a')));
    const result = await client.executePersistent(
      connection,
      {
        ...request,
        messages: [
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ callId: 'a', name: 'lookup', input: {} }],
          },
          { role: 'tool', content: 'result', toolCallId: 'a', toolName: 'lookup' },
          ...request.messages,
        ],
      },
      turn,
      stop.signal,
      new ProviderStreamBudget(),
    );
    expect(turn.runTool).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('protocol');
  });
  it('consumes consent once per Main turn signal even if a new callback is supplied', async () => {
    const { client, run, turn, post, stop, budget } = setup(async () =>
      complete('1', deadline, message),
    );
    expect((await run()).status).toBe('completed');
    expect(
      (
        await client.executePersistent(
          connection,
          request,
          { ...turn, authorize: () => true },
          stop.signal,
          budget,
        )
      ).status,
    ).toBe('unsupported');
    expect(post).toHaveBeenCalledTimes(1);
  });
  it('audits the exact outgoing bytes and rechecks the live task on the next round', async () => {
    const gate = vi.spyOn(egress, 'authorizeOfficialApiProviderEgress');
    try {
      const { run, turn, post, task, audit } = setup(async () => complete('1', deadline, fn('a')));
      turn.runTool.mockImplementation(async () => {
        task.localOnly = true;
        return 'new result';
      });
      expect((await run()).status).toBe('denied');
      expect(post).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledTimes(2);
      expect(gate).toHaveBeenCalledTimes(2);
      for (const [i, [facts, provider]] of gate.mock.calls.entries()) {
        expect(provider).toBe('openai');
        expect(facts.round).toBe(i + 1);
        expect(facts.payloadDigest).toBe(createHash('sha256').update(facts.prompt).digest('hex'));
        if (i === 0) expect(facts.prompt).toBe(post.mock.calls[0]?.[1]?.body);
        else expect(facts.prompt).toContain('new result');
      }
      expect(JSON.stringify(audit.mock.calls)).not.toContain('new result');
    } finally {
      gate.mockRestore();
    }
  });
  it('carries a masked file into the next round', async () => {
    let round = 0;
    const { run, turn, post } = setup(async () =>
      (round += 1) === 1 ? complete('1', deadline, fn('a')) : complete('2', deadline, message),
    );
    turn.runTool.mockImplementation(async () =>
      JSON.stringify({ ok: true, result: { content: 'password = [REDACTED];\nnext' } }),
    );
    expect((await run()).status).toBe('completed');
    expect(post).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['plain text', 'password = hunter2secret'],
    ['text in JSON', JSON.stringify({ result: { stdout: 'a\npassword = hunter2secret\nb' } })],
    ['code', 'const user = "bob";\nconst password = "hunter2secret";\nlogin(user, password);'],
    ['a value beside a type', 'password: string;\npassword = hunter2secret\n'],
    [
      'a block in JSON',
      JSON.stringify({ result: { content: 'token: string\npassword: |-\n  hunter2secret\n' } }),
    ],
  ])('never posts a value a tool or the model gave as %s', async (_label, text) => {
    const { run, turn, post } = setup(async () => complete('1', deadline, fn('a')));
    turn.runTool.mockResolvedValue(text);
    expect((await run()).status).toBe('denied');
    expect(turn.runTool).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledTimes(1);
    const said = { ...message, phase: 'commentary', content: [{ type: 'output_text', text }] };
    const model = setup(async () => complete('1', deadline, said, fn('a')));
    expect((await model.run()).status).toBe('denied');
    expect(model.post).toHaveBeenCalledTimes(1);
    for (const calls of [post.mock.calls, model.post.mock.calls])
      expect(JSON.stringify(calls)).not.toContain('hunter2secret');
  });
  it.each([
    ['a field', { password: 'hunter2secret' }],
    ['a line', { stdout: 'a\npassword = hunter2secret\nb' }],
    ['a value on the next line', { stdout: 'password:\n  hunter2secret\nregion: tokyo' }],
    ['code', { stdout: 'const password = "hunter2secret";\nlogin(user, password);' }],
    ['JSON in text', { stdout: '{"password":"hunter2secret","user":"bob"}' }],
  ])('masks %s of a result as Main hands it over, and goes on', async (_label, result) => {
    let round = 0;
    const { run, turn, post } = setup(async () =>
      (round += 1) === 1 ? complete('1', deadline, fn('a')) : complete('2', deadline, message),
    );
    turn.runTool.mockResolvedValue(formatProviderToolResult('openai', 'lookup', result));
    expect((await run()).status).toBe('completed');
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(post.mock.calls)).not.toContain('hunter2secret');
    expect(JSON.stringify(post.mock.calls)).toContain('[REDACTED]');
  });
  it('audits the sent body, not the copy the secret scan reads', async () => {
    const gate = vi.spyOn(egress, 'authorizeOfficialApiProviderEgress');
    try {
      let round = 0;
      const { run, turn, post } = setup(async () =>
        (round += 1) === 1 ? complete('1', deadline, fn('a')) : complete('2', deadline, message),
      );
      turn.runTool.mockImplementation(async () =>
        JSON.stringify({ ok: true, result: { path: 'a.ts', content: 'password = [REDACTED];' } }),
      );
      expect((await run()).status).toBe('completed');
      for (const [index, [facts]] of gate.mock.calls.entries()) {
        expect(facts.prompt).toBe(post.mock.calls[index]?.[1]?.body);
        expect(JSON.parse(facts.scanText!).model).toBe(JSON.parse(facts.prompt).model);
      }
    } finally {
      gate.mockRestore();
    }
  });
  it('preserves elapsed turn budget before entering the official client', async () => {
    const { client, turn, stop, post } = setup(async () => complete('1', deadline, message));
    const oldBudget = new ProviderStreamBudget(Date.now() - 1800001);
    expect(
      (await client.executePersistent(connection, request, turn, stop.signal, oldBudget)).status,
    ).toBe('budget');
    expect(post).not.toHaveBeenCalled();
  });
  it('validates all arguments before dispatching the first tool', async () => {
    const tool = request.tools[0]!;
    const {
      client,
      turn: checked,
      stop,
      budget,
      post: sent,
    } = setup(async () =>
      complete('1', deadline, fn('a'), { ...fn('b'), arguments: '{"value":2}' }),
    );
    const response = await client.executePersistent(
      connection,
      {
        ...request,
        tools: [
          { ...tool, inputSchema: { type: 'object', properties: { value: { type: 'string' } } } },
        ],
      },
      checked,
      stop.signal,
      budget,
    );
    expect(checked.runTool).not.toHaveBeenCalled();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(response.status).toBe('denied');
  });
  it('rejects a changed official connection after credential resolution', async () => {
    const { turn, run, post } = setup(async () => complete('1', deadline, message));
    turn.persistence.getProviderConnection.mockReturnValue({ ...connection, enabled: false });
    expect((await run()).status).toBe('denied');
    expect(post).not.toHaveBeenCalled();
  });
  it('will not run a tool for a replaced turn', async () => {
    const { turn, run, post } = setup(async () => {
      turn.persistence.getActiveTurnId.mockReturnValue('other');
      return complete('1', deadline, fn('a'));
    });
    expect((await run()).status).toBe('denied');
    expect(turn.runTool).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });
  it.each(['http', 'tool'])('aborts pending %s at the original turn cutoff', async (phase) => {
    vi.useFakeTimers();
    try {
      const started = Date.now() - 1799000;
      const { client, turn, post, stop } = setup(async () =>
        phase === 'http' ? new Promise<Response>(() => {}) : complete('1', deadline, fn('a')),
      );
      turn.runTool.mockImplementation(() => new Promise<string>(() => {}));
      const pending = client.executePersistent(
        connection,
        request,
        { ...turn, turnStartedAt: started },
        stop.signal,
        new ProviderStreamBudget(started),
      );
      await vi.advanceTimersByTimeAsync(999);
      expect(post).toHaveBeenCalledTimes(1);
      expect(turn.runTool).toHaveBeenCalledTimes(phase === 'tool' ? 1 : 0);
      await vi.advanceTimersByTimeAsync(1);
      expect(await Promise.race([pending, Promise.resolve('still waiting')])).toMatchObject({
        status: 'budget',
      });
      expect(post.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('blocks inline images without a verified attachment binding before egress', async () => {
    const { client, turn, stop, budget, post, audit } = setup(async () =>
      complete('1', deadline, message),
    );
    const result = await client.executePersistent(
      connection,
      {
        ...request,
        messages: [
          {
            role: 'user',
            content: 'image',
            inlineImages: [{ mimeType: 'image/png', base64: 'YQ==' }],
          },
        ],
      },
      turn,
      stop.signal,
      budget,
    );
    expect(result.status).toBe('denied');
    expect(post).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
  it('distinguishes a late tool-result rejection from a generic HTTP 400', async () => {
    vi.useFakeTimers();
    try {
      const cutoff = Date.now() + 1000;
      let round = 0;
      const { run, post } = setup(async () => {
        if (++round === 1)
          return complete('r1', { ...deadline, deadline: new Date(cutoff).toISOString() }, fn('a'));
        vi.setSystemTime(cutoff + 1);
        return new Response(null, { status: 400 });
      });
      expect((await run()).status).toBe('late_rejection');
      expect(post).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['first_event', 'idle'])('bounds %s even if transport ignores abort', async (phase) => {
    vi.useFakeTimers();
    try {
      const { run, post } = setup(
        async () =>
          new Response(
            new ReadableStream({
              start(c) {
                if (phase === 'idle')
                  c.enqueue(
                    new TextEncoder().encode('data: ' + JSON.stringify(created('1')) + '\n\n'),
                  );
              },
            }),
          ),
      );
      const pending = run();
      await vi.advanceTimersByTimeAsync(phase === 'idle' ? 90000 : 45000);
      expect(await pending).toMatchObject({ status: phase });
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
