import type { PersistenceClient } from './persistence';
import { createHash } from 'node:crypto';
import { toolValueMatchesSchema } from '@sprint-coder/domain';
import { digestCanonical } from './context-compiler';
import {
  authorizeOfficialApiProviderEgress,
  modelOutputForEgressScan,
  toolResultForEgressScan,
  type ProviderEgressInput,
} from './provider-egress';
import {
  fetchWithProviderEndpointPolicy,
  ProviderEndpointPolicy,
  secureProviderFetch,
} from './provider-endpoint-policy';
import {
  providerExecutionRequestSchema,
  providerMessageToolCallSchema,
  type ProviderMessageToolCall,
  type CanonicalProviderEvent,
  type NormalizedProviderError,
  type NormalizedProviderUsage,
  type ProviderConnection,
  type ProviderExecutionRequest,
  type ProviderModel,
} from '@sprint-coder/contracts';
import type { ProviderRuntime, ProviderVerificationResult } from './provider-runtime';
import {
  PROVIDER_FIRST_EVENT_TIMEOUT_MS,
  PROVIDER_IDLE_TIMEOUT_MS,
} from './provider-stream-deadline';
import {
  readPersistentResponse,
  PersistentResponseError,
  normalizeOpenAIResponsesStream,
} from './openai-responses-stream';
import {
  PROVIDER_STREAM_LIMITS,
  ProviderQuotaExceededError,
  ProviderStreamBudget,
} from './provider-stream-budget';

const OPENAI_API_BASE_URL = 'https://api.openai.com/v1';
const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1_000;

export type OpenAICredential = Readonly<{
  apiKey: string;
  organizationId?: string;
  projectId?: string;
}>;

export type OpenAICredentialResolver = (
  connection: ProviderConnection,
) => OpenAICredential | Promise<OpenAICredential>;

export function serializeOpenAICredential(credential: OpenAICredential): string {
  if (credential.apiKey.trim().length === 0) throw new Error('OpenAI API key is missing');
  return JSON.stringify(credential);
}

export function parseOpenAICredential(value: string): OpenAICredential {
  const parsed: unknown = JSON.parse(value);
  if (parsed === null || typeof parsed !== 'object')
    throw new Error('OpenAI credential is invalid');
  const record = parsed as Record<string, unknown>;
  if (typeof record.apiKey !== 'string' || record.apiKey.trim().length === 0)
    throw new Error('OpenAI API key is missing');
  if (record.organizationId !== undefined && typeof record.organizationId !== 'string')
    throw new Error('OpenAI organization ID is invalid');
  if (record.projectId !== undefined && typeof record.projectId !== 'string')
    throw new Error('OpenAI project ID is invalid');
  return {
    apiKey: record.apiKey,
    ...(typeof record.organizationId === 'string' ? { organizationId: record.organizationId } : {}),
    ...(typeof record.projectId === 'string' ? { projectId: record.projectId } : {}),
  };
}

export type ProviderFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

type OpenAIModelList = Readonly<{
  object: 'list';
  data: readonly Readonly<{
    id: string;
    object: 'model';
  }>[];
}>;

type PersistentTurn = Pick<
  ProviderEgressInput,
  'broker' | 'context' | 'knownWorkspaceRoots' | 'knownWorkspaceLabels' | 'turnId'
> & {
  // The same Main timestamp supplied to the shared ProviderStreamBudget constructor.
  readonly turnStartedAt: number;
  readonly taskId: string;
  readonly persistence: Pick<
    PersistenceClient,
    'getTask' | 'getActiveTurnId' | 'getProviderConnection'
  >;
  readonly executionId: string;
  readonly connectionId: string;
  readonly modelId: 'gpt-6.3-astra';
  readonly mode: 'direct';
  readonly confirmed: true;
  readonly catalog: readonly Pick<
    ProviderModel,
    'connectionId' | 'providerId' | 'modelId' | 'available'
  >[];
  // Main rechecks live consent without receiving any private replay items.
  authorize(): boolean;
  onRound?(deadline: number, usage: NormalizedProviderUsage | undefined): void;
  runTool(call: Readonly<ProviderMessageToolCall>, signal: AbortSignal): Promise<string>;
};

// Main issues a fresh authorization closure for exactly one direct turn, even across clients.
const consumedSignals = new WeakSet<AbortSignal>();
const consumedGrants = new WeakSet<PersistentTurn['authorize']>();

export class OpenAIProviderClient implements ProviderRuntime {
  private readonly executions = new Map<string, AbortController>();

  constructor(
    private readonly resolveCredential: OpenAICredentialResolver,
    private readonly providerFetch: ProviderFetch = secureProviderFetch,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async verify(
    connection: ProviderConnection,
    signal: AbortSignal,
  ): Promise<ProviderVerificationResult> {
    const checkedAt = this.now();
    try {
      await this.fetchModels(connection, signal);
      return {
        status: 'verified',
        verifiedAt: checkedAt.toISOString(),
        expiresAt: new Date(checkedAt.getTime() + VERIFICATION_TTL_MS).toISOString(),
        message: null,
      };
    } catch (error) {
      if (error instanceof OpenAIHttpError)
        return {
          status:
            error.status === 401 || error.status === 403 ? 'invalid_credentials' : 'unavailable',
          verifiedAt: checkedAt.toISOString(),
          expiresAt: checkedAt.toISOString(),
          message:
            error.status === 401 || error.status === 403
              ? 'OpenAI API credentials were rejected'
              : 'OpenAI API is temporarily unavailable',
        };
      if (signal.aborted) throw error;
      return {
        status: 'unavailable',
        verifiedAt: checkedAt.toISOString(),
        expiresAt: checkedAt.toISOString(),
        message: 'OpenAI API could not be reached',
      };
    }
  }

  async listModels(
    connection: ProviderConnection,
    signal: AbortSignal,
  ): Promise<readonly ProviderModel[]> {
    const response = await this.fetchModels(connection, signal);
    const checkedAt = this.now().toISOString();
    const unknown = { value: null, source: 'unknown' } as const;
    return response.data
      .filter((model) => model.object === 'model' && model.id.length > 0 && model.id.length <= 256)
      .map((model) => ({
        connectionId: connection.id,
        providerId: connection.providerId,
        modelId: model.id,
        displayName: model.id,
        available: true,
        availabilityCheckedAt: checkedAt,
        contextWindow: unknown,
        maxOutputTokens: unknown,
        toolCalling: unknown,
        structuredOutput: unknown,
        multimodalInput: unknown,
        reasoning: unknown,
      }));
  }

  async *execute(
    connection: ProviderConnection,
    request: ProviderExecutionRequest,
    signal: AbortSignal,
    budget = new ProviderStreamBudget(),
  ): AsyncIterable<CanonicalProviderEvent> {
    assertOpenAIConnection(connection);
    const parsed = providerExecutionRequestSchema.parse(request);
    if (parsed.connectionId !== connection.id)
      throw new Error('Execution Connection does not match the OpenAI API Connection');
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abort, { once: true });
    this.executions.set(parsed.executionId, controller);
    try {
      controller.signal.throwIfAborted();
      const response = await this.authenticatedFetch(connection, '/responses', controller.signal, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(openAICompatibleResponseRequest(parsed)),
      });
      if (!response.ok) {
        const retryAfterMs = retryAfter(response.headers.get('retry-after'), this.now());
        if (response.status === 429)
          yield { type: 'rate_limit', retryAfterMs, observedAt: this.now().toISOString() };
        yield { type: 'error', error: normalizeHttpError(response.status, retryAfterMs) };
        return;
      }
      if (response.body === null) {
        yield {
          type: 'error',
          error: {
            category: 'provider_unavailable',
            message: 'OpenAI API returned an empty stream',
            retryable: true,
            retryAfterMs: null,
            providerCode: null,
          },
        };
        return;
      }
      yield* normalizeOpenAIResponsesStream(
        response.body,
        connection.providerId,
        parsed.modelId,
        {},
        budget.beginCall(),
      );
    } catch (error) {
      if (error instanceof ProviderQuotaExceededError) {
        controller.abort();
        throw error;
      }
      yield {
        type: 'error',
        error: {
          category: controller.signal.aborted ? 'canceled' : 'network',
          message: controller.signal.aborted
            ? 'OpenAI execution was canceled'
            : 'OpenAI API could not be reached',
          retryable: !controller.signal.aborted,
          retryAfterMs: null,
          providerCode: null,
        },
      };
    } finally {
      signal.removeEventListener('abort', abort);
      if (this.executions.get(parsed.executionId) === controller)
        this.executions.delete(parsed.executionId);
    }
  }

  // Deliberately separate from ProviderRuntime.execute and its normal retry policy.
  async executePersistent(
    connection: ProviderConnection,
    request: ProviderExecutionRequest,
    turn: PersistentTurn,
    signal: AbortSignal,
    budget: ProviderStreamBudget,
  ) {
    const parsed = providerExecutionRequestSchema.safeParse(request);
    if (!parsed.success) return { status: 'invalid_request' } as const;
    const { executionId, modelId, connectionId } = parsed.data;
    if (parsed.data.messages.some((m) => m.inlineImages?.length))
      return { status: 'denied' } as const;
    const { authorize, taskId, turnId, persistence } = turn;
    const binding = digestCanonical(connection);
    const currentTask = () => {
      try {
        if (
          persistence.getActiveTurnId(taskId) !== turnId ||
          binding !== digestCanonical(persistence.getProviderConnection(connectionId)) ||
          binding !== digestCanonical(connection) ||
          authorize() !== true
        )
          return null;
        const task = persistence.getTask(taskId);
        return task.id === taskId ? task : null;
      } catch {
        return null;
      }
    };
    const eligible = () =>
      typeof authorize === 'function' &&
      turn.authorize === authorize &&
      turn.turnId === turnId &&
      turn.taskId === taskId &&
      connection.enabled &&
      connection.runtimeKind === 'official_api' &&
      connection.providerId === 'openai' &&
      connection.id === connectionId &&
      turn.mode === 'direct' &&
      turn.confirmed === true &&
      turn.executionId === executionId &&
      turn.connectionId === connectionId &&
      modelId === 'gpt-6.3-astra' &&
      turn.modelId === modelId &&
      turn.catalog.some(
        (m) =>
          m.available &&
          m.connectionId === connectionId &&
          m.providerId === 'openai' &&
          m.modelId === modelId,
      );
    if (
      !eligible() ||
      consumedSignals.has(signal) ||
      consumedGrants.has(authorize) ||
      this.executions.has(executionId)
    )
      return { status: 'unsupported' } as const;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    this.executions.set(executionId, controller);
    consumedGrants.add(authorize);
    consumedSignals.add(signal);
    const seen = new Set<string>();
    for (const message of parsed.data.messages) {
      if (message.toolCallId) seen.add(message.toolCallId);
      for (const previous of message.toolCalls ?? []) seen.add(previous.callId);
    }
    // Workspace schemas have optional properties. Keep their original local validation
    // and opt out of Responses strict normalization for this path only.
    const payload = openAICompatibleResponseRequest(parsed.data, false);
    const input = payload.input as unknown[];
    /** How the secret scan reads the items added below; every other item is scanned as it is. */
    const scanned = new Map<unknown, unknown>();
    const tools = [...((payload.tools as unknown[] | undefined) ?? []), { type: 'clock' }];
    let deadline: number | undefined;
    let wait: ReturnType<typeof setTimeout> | undefined;
    let call: ReturnType<typeof setTimeout> | undefined;
    let awaitingResponse = false;
    const termination: { reason: 'first_event' | 'idle' | 'budget' | 'stopped' } = {
      reason: 'stopped',
    };
    const timeout = (phase: 'first_event' | 'idle' | 'budget') => {
      if (!controller.signal.aborted) {
        termination.reason = phase;
        abort();
      }
    };
    const turnCutoff = turn.turnStartedAt + PROVIDER_STREAM_LIMITS.turnDurationMs;
    const remaining = turnCutoff - Date.now();
    const total = setTimeout(() => timeout('budget'), Math.max(0, remaining));
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('aborted')), {
        once: true,
      });
    });
    void stopped.catch(() => undefined);
    const check = (duringCall = true) => {
      controller.signal.throwIfAborted();
      if (duringCall) budget.assertTime();
      if (
        !Number.isSafeInteger(turnCutoff) ||
        remaining > PROVIDER_STREAM_LIMITS.turnDurationMs ||
        Date.now() >= turnCutoff
      )
        throw new ProviderQuotaExceededError('turn_duration');
      if (deadline !== undefined && this.now().getTime() >= deadline)
        throw new PersistentResponseError('deadline');
    };
    try {
      for (let round = 1; round <= 32; round++) {
        budget.beginCall();
        check();
        const body = JSON.stringify({
          ...payload,
          tools,
          reasoning: { experimental: { persistent: { deadline: '24h' } } },
          include: ['reasoning.encrypted_content'],
        });
        call = setTimeout(() => timeout('budget'), PROVIDER_STREAM_LIMITS.callDurationMs);
        wait = setTimeout(() => timeout('first_event'), PROVIDER_FIRST_EVENT_TIMEOUT_MS);
        const response = await Promise.race([
          stopped,
          this.authenticatedFetch(
            connection,
            '/responses',
            controller.signal,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body,
            },
            () => {
              check();
              const task = currentTask();
              if (
                !task ||
                !eligible() ||
                !authorizeOfficialApiProviderEgress(
                  {
                    broker: turn.broker,
                    task,
                    turnId,
                    context: turn.context,
                    ...(turn.knownWorkspaceRoots
                      ? { knownWorkspaceRoots: turn.knownWorkspaceRoots }
                      : {}),
                    ...(turn.knownWorkspaceLabels
                      ? { knownWorkspaceLabels: turn.knownWorkspaceLabels }
                      : {}),
                    prompt: body,
                    scanText: JSON.stringify({
                      ...(JSON.parse(body) as object),
                      input: input.map((item) => scanned.get(item) ?? item),
                    }),
                    now: this.now().toISOString(),
                    payloadDigest: createHash('sha256').update(body).digest('hex'),
                    adapterVersion: 'openai-responses-persistent-v1',
                    connectionId,
                    modelId,
                    endpointTrust: 'trusted-remote',
                    round,
                    toolCatalogDigest: digestCanonical(tools),
                  },
                  'openai',
                  'trusted-remote',
                ).allowed ||
                !eligible()
              )
                throw new PersistentResponseError('denied');
              // The synchronous egress audit can itself outlast the initial grant.
              if (round === 1 && authorize() !== true) throw new PersistentResponseError('denied');
              check();
              awaitingResponse = true;
            },
            () => {
              check();
              if (!eligible() || !currentTask()) throw new PersistentResponseError('denied');
            },
          ),
        ]);
        controller.signal.throwIfAborted();
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          if (
            response.status === 400 &&
            round > 1 &&
            deadline !== undefined &&
            this.now().getTime() >= deadline
          )
            return { status: 'late_rejection' } as const;
          return { status: 'http', code: response.status } as const;
        }
        if (!response.body) return { status: 'disconnected' } as const;
        const result = await Promise.race([
          stopped,
          readPersistentResponse(
            response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
              signal: controller.signal,
            }),
            budget,
            modelId,
            seen,
            deadline,
            () => {
              if (controller.signal.aborted) return;
              clearTimeout(wait);
              wait = setTimeout(() => timeout('idle'), PROVIDER_IDLE_TIMEOUT_MS);
            },
            () => {
              awaitingResponse = false;
            },
          ),
        ]);
        clearTimeout(wait);
        clearTimeout(call);
        controller.signal.throwIfAborted();
        budget.assertTime();
        if (Date.now() >= turnCutoff) throw new ProviderQuotaExceededError('turn_duration');
        deadline = result.deadline;
        turn.onRound?.(deadline, result.usage);
        controller.signal.throwIfAborted();
        if (!result.calls.length)
          return { status: 'completed', text: result.text, deadline } as const;
        if (round === 32) return { status: 'round_limit' } as const;
        const calls: ProviderMessageToolCall[] = [];
        for (const call of result.calls) {
          const definition = parsed.data.tools?.find((t) => t.name === call.name);
          const tool = providerMessageToolCallSchema.safeParse({
            callId: call.callId,
            name: call.name,
            input: JSON.parse(call.arguments) as unknown,
          });
          if (
            !definition ||
            !tool.success ||
            !toolValueMatchesSchema(definition.inputSchema as never, tool.data.input)
          )
            return { status: 'denied' } as const;
          calls.push(tool.data);
        }
        for (const item of result.output) {
          input.push(item);
          scanned.set(item, modelItemForEgressScan(item));
        }
        for (const tool of calls) {
          // The response is complete. Tool approval still consumes the turn budget.
          check(false);
          if (!eligible() || !currentTask()) return { status: 'denied' } as const;
          check(false);
          const output = await Promise.race([
            stopped,
            turn.runTool(Object.freeze(tool), controller.signal),
          ]);
          check(false);
          if (typeof output !== 'string') return { status: 'incomplete' } as const;
          budget.consumeToolResult(output);
          const item = { type: 'function_call_output', call_id: tool.callId, output };
          input.push(item);
          scanned.set(item, { ...item, output: toolResultForEgressScan(tool.name, output) });
        }
      }
      return { status: 'round_limit' } as const;
    } catch (error) {
      if (controller.signal.aborted && termination.reason !== 'budget')
        return { status: termination.reason, serverStopConfirmed: false } as const;
      if (controller.signal.aborted || error instanceof ProviderQuotaExceededError)
        return awaitingResponse
          ? ({ status: 'budget', serverStopConfirmed: false } as const)
          : ({ status: 'budget' } as const);
      return {
        status: error instanceof PersistentResponseError ? error.reason : 'disconnected',
      } as const;
    } finally {
      clearTimeout(wait);
      clearTimeout(call);
      clearTimeout(total);
      signal.removeEventListener('abort', abort);
      if (this.executions.get(executionId) === controller) this.executions.delete(executionId);
      abort();
    }
  }

  async cancel(executionId: string): Promise<void> {
    this.executions.get(executionId)?.abort();
  }

  private async fetchModels(
    connection: ProviderConnection,
    signal: AbortSignal,
  ): Promise<OpenAIModelList> {
    assertOpenAIConnection(connection);
    const response = await this.authenticatedFetch(connection, '/models', signal, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new OpenAIHttpError(response.status);
    const value: unknown = await response.json();
    if (!isOpenAIModelList(value)) throw new Error('OpenAI model catalog response is invalid');
    return value;
  }

  private async authenticatedFetch(
    connection: ProviderConnection,
    path: string,
    signal: AbortSignal,
    init: RequestInit,
    beforeSend?: () => void,
    beforeLookup?: () => void,
  ): Promise<Response> {
    const credential = await this.resolveCredential(connection);
    if (credential.apiKey.trim().length === 0) throw new Error('OpenAI API key is missing');
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${credential.apiKey}`);
    if (credential.organizationId !== undefined)
      headers.set('OpenAI-Organization', credential.organizationId);
    if (credential.projectId !== undefined) headers.set('OpenAI-Project', credential.projectId);
    const url = `${OPENAI_API_BASE_URL}${path}`;
    const request = { ...init, headers, signal };
    if (beforeSend && this.providerFetch === secureProviderFetch) {
      // DNS may outlive a grant. Audit the exact payload once, just before transport.
      beforeLookup?.();
      return fetchWithProviderEndpointPolicy(
        new ProviderEndpointPolicy(),
        url,
        request,
        undefined,
        beforeSend,
      );
    }
    beforeSend?.();
    return this.providerFetch(url, request);
  }
}

class OpenAIHttpError extends Error {
  constructor(readonly status: number) {
    super(`OpenAI API request failed with HTTP ${status}`);
  }
}

function assertOpenAIConnection(connection: ProviderConnection): void {
  if (connection.runtimeKind !== 'official_api' || connection.providerId !== 'openai')
    throw new Error('OpenAI Provider client requires an official OpenAI API Connection');
}

function isOpenAIModelList(value: unknown): value is OpenAIModelList {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.object !== 'list' || !Array.isArray(record.data)) return false;
  return record.data.every(
    (item) =>
      item !== null &&
      typeof item === 'object' &&
      (item as Record<string, unknown>).object === 'model' &&
      typeof (item as Record<string, unknown>).id === 'string',
  );
}

export function openAICompatibleResponseRequest(
  request: ProviderExecutionRequest,
  strictTools = true,
): Record<string, unknown> {
  const input: Record<string, unknown>[] = [];
  for (const message of request.messages) {
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.toolCallId,
        output: message.content,
      });
      continue;
    }
    if (message.content !== '' || (message.toolCalls?.length ?? 0) === 0)
      input.push({
        role: message.role,
        content:
          message.inlineImages === undefined || message.inlineImages.length === 0
            ? message.content
            : [
                { type: 'input_text', text: message.content },
                ...message.inlineImages.map((image) => ({
                  type: 'input_image',
                  image_url: `data:${image.mimeType};base64,${image.base64}`,
                })),
              ],
      });
    for (const toolCall of message.toolCalls ?? [])
      input.push({
        type: 'function_call',
        call_id: toolCall.callId,
        name: toolCall.name,
        arguments: JSON.stringify(toolCall.input),
      });
  }
  return {
    model: request.modelId,
    stream: true,
    store: false,
    input,
    ...(request.tools === undefined
      ? {}
      : {
          tools: request.tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
            strict: strictTools,
          })),
        }),
    ...(request.structuredOutput === undefined
      ? {}
      : {
          text: {
            format: {
              type: 'json_schema',
              name: request.structuredOutput.name,
              schema: request.structuredOutput.schema,
              strict: request.structuredOutput.strict,
            },
          },
        }),
  };
}

function normalizeHttpError(status: number, retryAfterMs: number | null): NormalizedProviderError {
  if (status === 401 || status === 403)
    return {
      category: 'credentials',
      message: 'OpenAI API credentials were rejected',
      retryable: false,
      retryAfterMs: null,
      providerCode: `http_${status}`,
    };
  if (status === 404)
    return {
      category: 'not_found',
      message: 'The requested OpenAI model or resource was not found',
      retryable: false,
      retryAfterMs: null,
      providerCode: 'http_404',
    };
  if (status === 429)
    return {
      category: 'rate_limited',
      message: 'OpenAI API rate limit reached',
      retryable: true,
      retryAfterMs,
      providerCode: 'http_429',
    };
  if (status === 408)
    return {
      category: 'timeout',
      message: 'OpenAI API request timed out',
      retryable: true,
      retryAfterMs: null,
      providerCode: 'http_408',
    };
  return {
    category: status >= 500 ? 'provider_unavailable' : 'invalid_request',
    message:
      status >= 500 ? 'OpenAI API is temporarily unavailable' : 'OpenAI API rejected the request',
    retryable: status >= 500,
    retryAfterMs: null,
    providerCode: `http_${status}`,
  };
}

function retryAfter(value: string | null, now: Date): number | null {
  if (value === null || value.trim() === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now.getTime()) : null;
}

/** A model item as the secret scan reads it: its text, and its tool arguments, which are JSON. */
function modelItemForEgressScan(item: unknown): unknown {
  if (typeof item !== 'object' || item === null) return item;
  const input = (item as Record<string, unknown>)['arguments'];
  if (typeof input !== 'string') return modelOutputForEgressScan(item);
  try {
    return {
      ...item,
      arguments: JSON.stringify(modelOutputForEgressScan(JSON.parse(input))),
    };
  } catch {
    return item;
  }
}
