import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CanonicalProviderEvent,
  ProviderConnection,
  ProviderExecutionRequest,
} from '@sprint-coder/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXTERNAL_ACP_AGENTS } from './external-acp-profile';
import { ExternalAcpRuntime } from './external-acp-runtime';
import type * as ExternalAcpProfile from './external-acp-profile';
import type * as OwnedCliProcess from '../runtime-host/owned-cli-process';
import { terminateRuntimeProcessTree } from '../runtime-host/process-tree';
import { removeTreeWithoutFollowingLinksSync } from '../runtime-host/link-safe-tree-removal';

const modelId = 'opencode/test-free';
const neonModelId = 'gemini-4-neon';
const neonImageBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWMwq5oAAAIqAUHBh7nTAAAAAElFTkSuQmCC';
const scenario = vi.hoisted(() => ({ behavior: 'success', launches: 0 }));
vi.mock('./external-acp-profile', async (load) => {
  const original = await load<typeof ExternalAcpProfile>();
  return {
    ...original,
    resolveExternalAcpCli: () => ({ executable: process.execPath, prefix: [] }),
  };
});
vi.mock('../runtime-host/owned-cli-process', async (load) => {
  const original = await load<typeof OwnedCliProcess>();
  return {
    ...original,
    spawnOwnedCliProcess: (_path: string, _argv: string[], options: SpawnOptionsWithoutStdio) => {
      scenario.launches += 1;
      return spawn(process.execPath, ['-e', fixtureServer, scenario.behavior], options);
    },
    stopOwnedCliProcess: (child: ChildProcessWithoutNullStreams) =>
      process.platform === 'win32'
        ? new Promise<boolean>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
            child.once('exit', () => resolve(!scenario.behavior.endsWith('stop_unconfirmed')));
            child.kill();
          })
        : scenario.behavior.endsWith('stop_unconfirmed')
          ? terminateRuntimeProcessTree(child, process.env).then(() => false)
          : undefined,
  };
});

const fixtureServer = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const scenario = process.argv[1];
const neon = scenario.startsWith('neon-');
const model = neon ? ${JSON.stringify(neonModelId)} : 'opencode/test-free';
const defaultModel = neon ? 'gemini-default' : model;
let selectedModel = defaultModel;
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
const configOptions = () => [{ id: 'model', category: 'model', currentValue: selectedModel,
  options: [...new Set([defaultModel, model])].map(value => ({ value, name: neon ? value : 'Test Free' })) }];
const sessionId = 'fixture-session';
const output = (id, text) => send({ method: 'session/update', params: { sessionId: id,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
let promptId;
rl.on('line', line => {
  const request = JSON.parse(line);
  const reply = (result) => send({ id: request.id, result });
  switch (request.method) {
    case 'initialize':
      reply({ protocolVersion: 1, agentCapabilities:{promptCapabilities:scenario === 'neon-unknown' ? {} : {image:scenario === 'picture' || scenario === 'neon-picture' || scenario === 'neon-unconfirmed'}}, agentInfo: { name: neon ? 'Antigravity' : 'OpenCode',
        version: scenario === 'old_version' ? '1.9.0' : '2.2.5' } });
      break;
    case 'session/new':
      if (scenario === 'startup_stop_unconfirmed')
        send({ id: request.id, error: { code: -32603, message: 'session initialization failed' } });
      else reply({ sessionId, configOptions: configOptions() });
      break;
    case 'session/set_config_option':
      if (scenario !== 'neon-unconfirmed' && request.params.sessionId === sessionId &&
          request.params.configId === 'model' && request.params.value === model)
        selectedModel = model;
      reply({ configOptions: configOptions() });
      break;
    case 'session/prompt':
      if (scenario === 'picture' || neon) {
        const [text, image] = request.params.prompt;
        const expectedImage = neon ? ${JSON.stringify(neonImageBase64)} : 'QUJD';
        const exactImage = request.params.prompt.length === 2 && image?.type === 'image' &&
          image.mimeType === 'image/png' && image.data === expectedImage &&
          text.type === 'text' && !text.text.includes(expectedImage);
        output(sessionId, selectedModel === model && exactImage ? 'saw image block' : 'wrong model or image');
        reply({stopReason:'end_turn'}); break;
      }
      if (scenario.startsWith('tool-')) {
        const prompt = request.params.prompt[0].text;
        const marker = prompt.match(/^SPRINT_TOOL_[a-f0-9-]+$/m)?.[0];
        if (scenario === 'tool-draft-retry') {
          const continued = prompt.includes('"toolCallId":"approved-draft"') && prompt.includes('"content":"Please try again."');
          output(sessionId, continued ? 'Recovered from the previous Draft result.' : 'Missing retry context.');
        } else if (scenario === 'tool-draft-incomplete') {
          output(sessionId, marker + '\n' + JSON.stringify({name: 'skill_draft_create', input: {}}));
          reply({stopReason:'max_tokens'}); break;
        } else if (scenario === 'tool-result') {
          const hasResult = prompt.includes('The final tool message above is the actual result') && prompt.includes('native terminal, filesystem, built-in tools and subagents are disabled') && prompt.includes('"role":"tool"') && prompt.includes('"toolCallId":"call-1"');
          output(sessionId, hasResult ? 'used actual result' : 'missing result');
        } else {
          output(sessionId, marker.slice(0, 4));
          output(sessionId, marker.slice(4) + '\n' + JSON.stringify({name: scenario === 'tool-absent' ? 'absent' : 'team_get_status', input: {}}));
        }
        reply({stopReason:'end_turn'});
        break;
      }
      if (scenario === 'free_limit') {
        send({ id: request.id, error: { code: -32603, message: 'raw provider detail',
          data: { errorName: 'provider.free-limit' } } });
      } else if (scenario === 'pending' || scenario === 'stop_unconfirmed') {
        output(sessionId, 'started');
      } else {
        output('different-session', 'wrong');
        promptId = request.id;
        send({ id: 'permission', method: 'session/request_permission',
          params: { sessionId, options: [{ optionId: 'allow-always', kind: 'allow_always' }] } });
      }
      break;
    default:
      if (request.id === 'permission' && request.result?.outcome?.outcome === 'cancelled') {
        output(sessionId, 'expected');
        send({ id: promptId, result: { stopReason: 'end_turn' } });
      }
  }
});
`;

const id = 'external-acp-fixture';
const connection: ProviderConnection = {
  id: EXTERNAL_ACP_AGENTS[0].connectionId,
  providerId: 'opencode',
  displayName: 'OpenCode',
  runtimeKind: 'builtin_cli',
  enabled: true,
  secretReference: null,
  verification: { status: 'not_required', verifiedAt: null, expiresAt: null, message: null },
  rateLimit: {
    mode: 'bypass',
    maxConcurrentRequests: null,
    requestsPerMinute: null,
    tokensPerMinute: null,
    lastObservedRateLimitHeaders: null,
  },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('External ACP text chat', () => {
  const root = mkdtempSync(join(tmpdir(), 'sprint-acp-test-'));
  let runtime: ExternalAcpRuntime | undefined;
  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
    removeTreeWithoutFollowingLinksSync(root);
  });

  async function execute(
    behavior: string,
    onEvent?: (event: CanonicalProviderEvent) => void,
    request: Partial<ProviderExecutionRequest> = {},
  ) {
    scenario.behavior = behavior;
    const active = (runtime ??= new ExternalAcpRuntime(EXTERNAL_ACP_AGENTS[0], root));
    const output: CanonicalProviderEvent[] = [];
    const signal = AbortSignal.timeout(10_000);
    for await (const event of active.execute(
      connection,
      {
        executionId: id,
        connectionId: connection.id,
        modelId,
        messages: [{ role: 'user', content: 'fixture chat' }],
        ...request,
      },
      signal,
    )) {
      output.push(event);
      onEvent?.(event);
    }
    return output;
  }

  it('delivers the image as ACP content only when the current agent supports it', async () => {
    const request = {
      messages: [
        {
          role: 'user' as const,
          content: 'inspect',
          inlineImages: [{ mimeType: 'image/png' as const, base64: 'QUJD' }],
        },
      ],
    };
    expect(await execute('picture', undefined, request)).toContainEqual({
      type: 'output_delta',
      text: 'saw image block',
    });
    expect(await execute('success', undefined, request)).toMatchObject([
      { type: 'error', error: { providerCode: 'images_unsupported' } },
    ]);
  });

  it('checks and delivers an image to the selected Antigravity model', async () => {
    const agent = EXTERNAL_ACP_AGENTS.find(({ providerId }) => providerId === 'antigravity')!;
    const selectedConnection = {
      ...connection,
      id: agent.connectionId,
      providerId: agent.providerId,
    };
    const active = new ExternalAcpRuntime(agent, root);
    runtime = active;
    const capture = (model = neonModelId) =>
      active.captureImageInputCapability(selectedConnection, model, AbortSignal.timeout(10_000));
    async function sendImage(): Promise<CanonicalProviderEvent[]> {
      const events: CanonicalProviderEvent[] = [];
      for await (const event of active.execute(
        selectedConnection,
        {
          executionId: id,
          connectionId: selectedConnection.id,
          modelId: neonModelId,
          messages: [
            {
              role: 'user',
              content: 'Inspect the synthetic pixel',
              inlineImages: [{ mimeType: 'image/png', base64: neonImageBase64 }],
            },
          ],
        },
        AbortSignal.timeout(10_000),
      ))
        events.push(event);
      return events;
    }

    scenario.behavior = 'neon-picture';
    const supported = await capture();
    expect(supported.value).toBe(true);
    expect((await capture()).revision).toBe(supported.revision);
    expect((await capture('gemini-other')).value).toBeNull();
    const sent = await sendImage();
    expect(sent).toHaveLength(3);
    expect(sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'resolution',
          resolution: { resolvedProvider: 'antigravity', resolvedModel: neonModelId },
        }),
        { type: 'output_delta', text: 'saw image block' },
        expect.objectContaining({ type: 'completed', stopReason: 'end_turn' }),
      ]),
    );

    scenario.behavior = 'neon-no-picture';
    expect(await sendImage()).toMatchObject([
      { type: 'error', error: { providerCode: 'images_unsupported' } },
    ]);
    const unsupported = await capture();
    expect(unsupported.value).toBe(false);
    expect(unsupported.revision).not.toBe(supported.revision);

    scenario.behavior = 'neon-unknown';
    expect((await capture()).value).toBeNull();
    expect(await sendImage()).toMatchObject([
      {
        type: 'error',
        error: {
          category: 'invalid_request',
          providerCode: 'image_capability_unconfirmed',
          message: expect.stringContaining('再確認'),
        },
      },
    ]);

    scenario.behavior = 'neon-unconfirmed';
    expect(await sendImage()).toMatchObject([
      { type: 'error', error: { providerCode: 'model_not_confirmed' } },
    ]);
  }, 15_000);
  it('decodes a split managed call, rejects unoffered tools and returns the actual result to the model', async () => {
    const tools = [
      { name: 'team_get_status', description: 'Team status', inputSchema: { type: 'object' } },
    ];
    expect(await execute('tool-call', undefined, { tools })).toMatchObject([
      { type: 'resolution' },
      { type: 'tool_call', name: 'team_get_status', input: {} },
      { type: 'completed', stopReason: 'tool_calls' },
    ]);
    const rejected = await execute('tool-absent', undefined, { tools });
    expect(rejected.some((e) => e.type === 'tool_call')).toBe(false);
    expect(rejected.at(-1)).toMatchObject({
      type: 'error',
      error: { providerCode: 'invalid_tool_request' },
    });
    expect(
      (
        await execute('tool-result', undefined, {
          tools,
          messages: [
            {
              role: 'assistant',
              content: '',
              toolCalls: [{ callId: 'call-1', name: 'team_get_status', input: {} }],
            },
            {
              role: 'tool',
              toolCallId: 'call-1',
              toolName: 'team_get_status',
              content: 'actual status',
            },
          ],
        })
      )[0],
    ).toEqual({ type: 'output_delta', text: 'used actual result' });
  });
  it('discards a Draft call from an incomplete ACP response before a new execution continues', async () => {
    const draftTool = {
      name: 'skill_draft_create',
      description: 'Create a Skill Draft',
      inputSchema: { type: 'object' },
    };
    const messages: ProviderExecutionRequest['messages'] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ callId: 'approved-draft', name: draftTool.name, input: {} }],
      },
      {
        role: 'tool',
        toolCallId: 'approved-draft',
        toolName: draftTool.name,
        content: 'Draft created.',
      },
      { role: 'user', content: 'Summarize what happened.' },
    ];
    const failed = await execute('tool-draft-incomplete', undefined, {
      tools: [draftTool],
      messages,
    });
    expect(failed).toMatchObject([
      { type: 'error', error: { providerCode: 'incomplete_response', retryable: false } },
    ]);
    await expect(runtime?.cancel(id)).resolves.toBeUndefined();

    const retried = await execute('tool-draft-retry', undefined, {
      executionId: `${id}-manual-retry`,
      tools: [draftTool],
      messages: [...messages, { role: 'user', content: 'Please try again.' }],
    });
    expect(retried).toEqual([
      { type: 'output_delta', text: 'Recovered from the previous Draft result.' },
      { type: 'resolution', resolution: { resolvedProvider: 'opencode', resolvedModel: modelId } },
      { type: 'completed', stopReason: 'end_turn' },
    ]);
  });

  it('cancels reverse permission requests and discards frames from other sessions', async () => {
    expect(await execute('success')).toEqual([
      { type: 'output_delta', text: 'expected' },
      { type: 'resolution', resolution: { resolvedProvider: 'opencode', resolvedModel: modelId } },
      { type: 'completed', stopReason: 'end_turn' },
    ]);
  });

  it('reports free limits without returning raw provider errors or a completed turn', async () => {
    const events = await execute('free_limit');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'error',
      error: { category: 'rate_limited', providerCode: 'free_limit', retryable: false },
    });
    expect(JSON.stringify(events)).not.toContain('raw provider detail');
  });

  it('does not open a session on a CLI version without the required permissions', async () => {
    expect(await execute('old_version')).toMatchObject([
      { type: 'error', error: { providerCode: 'unsupported_cli_version' } },
    ]);
  });

  it('does not report cancellation success if CLI process exit cannot be confirmed', async () => {
    let stopped: Promise<unknown> | undefined;
    const events = await execute('stop_unconfirmed', (event) => {
      if (event.type === 'output_delta')
        stopped = runtime?.cancel(id).then(
          () => true,
          (error: unknown) => error,
        );
    });
    expect(await stopped).toMatchObject({ code: 'stop_unconfirmed' });
    await expect(runtime?.cancel(id)).rejects.toMatchObject({ code: 'stop_unconfirmed' });
    expect(events).toMatchObject([
      { type: 'output_delta', text: 'started' },
      { type: 'error', error: { providerCode: 'stop_unconfirmed' } },
    ]);
  });

  it('keeps a failed shutdown visible even when the session could not be initialized', async () => {
    expect(await execute('startup_stop_unconfirmed')).toMatchObject([
      { type: 'error', error: { providerCode: 'stop_unconfirmed' } },
    ]);
    await expect(runtime?.cancel(id)).rejects.toMatchObject({ code: 'stop_unconfirmed' });
  });

  it('keeps restart guidance for a new Turn and image check while ACP is quarantined', async () => {
    expect(await execute('startup_stop_unconfirmed')).toMatchObject([
      { type: 'error', error: { providerCode: 'stop_unconfirmed' } },
    ]);
    const launches = scenario.launches;
    expect(await execute('success', undefined, { executionId: 'manual-retry' })).toMatchObject([
      {
        type: 'error',
        error: {
          providerCode: 'runtime_quarantined',
          message: expect.stringContaining('アプリを再起動'),
          retryable: false,
        },
      },
    ]);
    await expect(
      runtime!.captureImageInputCapability(connection, modelId, AbortSignal.timeout(10_000)),
    ).rejects.toMatchObject({ code: 'runtime_quarantined' });
    await expect(runtime!.verify(connection, AbortSignal.timeout(10_000))).resolves.toMatchObject({
      status: 'unavailable',
      message: expect.stringContaining('アプリを再起動'),
    });
    expect(scenario.launches).toBe(launches);
  });

  it('stops an owned process and never marks the cancelled turn complete', async () => {
    let stopped: Promise<void> | undefined;
    const events = await execute('pending', (event) => {
      if (event.type === 'output_delta') stopped = runtime?.cancel(id);
    });
    await stopped;
    expect(events).toMatchObject([
      { type: 'output_delta', text: 'started' },
      { type: 'error', error: { category: 'canceled' } },
    ]);
  });
});
