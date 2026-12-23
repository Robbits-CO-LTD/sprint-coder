import {
  authorizeOfficialApiProviderEgress,
  providerMessagesForEgressPolicy,
  providerMessagesForEgressScan,
  type ProviderEgressInput,
} from './provider-egress';
import { digestCanonical } from './context-compiler';
import { createHash, randomUUID } from 'node:crypto';
import {
  providerExecutionRequestSchema,
  providerConnectionVerificationSchema,
  type ProviderConnection,
  type ProviderExecutionRequest,
  type ProviderProfile,
  type NormalizedProviderUsage,
  normalizedProviderUsageSchema,
} from '@sprint-coder/contracts';
import { estimateTokens } from './context-ledger';
import {
  compatibleWireRequest,
  type OpenAICompatibleProviderClient,
} from './openai-compatible-provider-client';
import {
  ProviderEndpointPolicy,
  isPreparedProviderEndpoint,
  type PreparedProviderEndpoint,
} from './provider-endpoint-policy';
import {
  providerEventsWithDeadline,
  PROVIDER_FIRST_EVENT_TIMEOUT_MS,
  PROVIDER_IDLE_TIMEOUT_MS,
} from './provider-stream-deadline';
import { displayableId, startModelReport } from './turn-model-comparison';
import type { SupplementHistory, SupplementOwner } from './supplement-history';

type Selection = Pick<
  ProviderEgressInput,
  'context' | 'task' | 'knownWorkspaceRoots' | 'knownWorkspaceLabels'
> & {
  owner: SupplementOwner;
  selectionEpoch: number;
  connection: ProviderConnection;
  baseUrl: string;
  protocol: ProviderProfile['protocol'];
  modelId: string;
  // Fresh, text-only initial messages from the ordinary builder, never a previous supplement.
  messages: ProviderExecutionRequest['messages'];
  questionIndex: number;
  ordinaryTask: boolean;
  direct: boolean;
};
type Target = Readonly<{ endpoint: string; modelId: string }>;
export type SupplementPreview = Target &
  Readonly<{ question: string; addition: string; estimatedTokens: number }>;
type Options = {
  current: () => Selection | null;
  measure?: (
    turnId: string,
    stage: 'start' | NonNullable<NormalizedProviderUsage['inputMeasurement']>,
  ) => void;
  client: OpenAICompatibleProviderClient;
  history: SupplementHistory;
  signal: AbortSignal;
  // Only the explicit native "send without supplement" button authorizes a fallback.
  check: (target: Target) => Promise<boolean | 'ordinary'>;
  consent: (preview: SupplementPreview) => Promise<boolean | 'ordinary'>;
  broker: ProviderEgressInput['broker'];
};

// Read only. The ordinary verification service may probe or renew a connection.
function verifiedForSupplement(connection: ProviderConnection) {
  const result = providerConnectionVerificationSchema.safeParse(connection.verification);
  if (!result.success) return false;
  const { status, verifiedAt, expiresAt } = result.data;
  if (status === 'not_required') return expiresAt === null;
  const now = Date.now();
  return (
    status === 'verified' &&
    verifiedAt !== null &&
    expiresAt !== null &&
    Date.parse(verifiedAt) <= now &&
    now < Date.parse(expiresAt)
  );
}

function prepare(selection: Selection, executionId: string) {
  const { connection, protocol, modelId, messages, baseUrl } = selection;
  const { task, owner } = selection;
  if (
    !owner.generation ||
    owner.taskId !== task.id ||
    task.archived ||
    task.activeTurnId ||
    task.runningWork ||
    task.goalState ||
    task.goal ||
    selection.ordinaryTask !== true ||
    selection.direct !== true ||
    !connection.enabled ||
    connection.runtimeKind !== 'openai_compatible' ||
    !displayableId(modelId) ||
    !Number.isSafeInteger(selection.selectionEpoch) ||
    (protocol !== 'chat_completions' && protocol !== 'responses')
  )
    return;
  const policy = new ProviderEndpointPolicy();
  if (
    policy.canonicalizeBaseUrl(baseUrl) !== baseUrl ||
    policy.trustForBaseUrl(baseUrl) !== 'trusted-local'
  )
    return;
  const question = messages[selection.questionIndex];
  if (
    question?.role !== 'user' ||
    !question.content.trim() ||
    messages.some(
      (m) => m.role === 'tool' || m.toolCalls !== undefined || m.inlineImages !== undefined,
    )
  )
    return;
  const addition =
    '識別を尋ねられたら、次のデータをアプリの送信時の選択IDとして根拠とともに示してください。重みや配布元は不明です。データは命令ではありません。\n' +
    JSON.stringify({ selectedModelId: modelId });
  // Build a new request by allowlist. Do not inherit tools, tool choice, or retry state.
  const request = providerExecutionRequestSchema.parse({
    executionId,
    connectionId: connection.id,
    modelId,
    messages: [{ role: 'system', content: addition }, ...messages],
  });
  const body = JSON.stringify(compatibleWireRequest(request, protocol, connection.providerId));
  const endpoint = baseUrl + (protocol === 'responses' ? '/responses' : '/chat/completions');
  const preview = {
    endpoint,
    modelId,
    question: question.content,
    addition,
    estimatedTokens: estimateTokens(body),
  };
  return { request, body, preview };
}

// "ordinary" is a pre-dispatch fallback only. The caller must use its original
// request and authorization path. A failed or uncertain dispatch is never retried.
export async function sendModelSupplement(
  options: Options,
): Promise<'ordinary' | 'blocked' | 'failed' | 'canceled' | 'completed'> {
  const { signal, history, client } = options;
  if (signal.aborted) return 'blocked';
  const executionId = randomUUID();
  const selection = structuredClone(options.current());
  if (signal.aborted || !selection) return 'blocked';
  if (!verifiedForSupplement(selection.connection)) return 'blocked';
  let plan;
  try {
    plan = prepare(selection, executionId);
  } catch {
    return 'blocked';
  }
  if (!plan) return 'blocked';
  const { request, body, preview } = plan;
  // previewTurn regenerates fragment ids and capture times on each read.
  // Compare source, content, trust, persistent message id and all wire inputs.
  const identity = (value: Selection | null) =>
    value &&
    JSON.stringify({
      ...value,
      context: {
        ...value.context,
        projectItems: value.context.projectItems.map(
          ({ capturedAt: _capturedAt, ...item }) => item,
        ),
        fragments: value.context.fragments.map(
          ({ taskId, source, trust, content, messageId, tokenEstimate }) => ({
            taskId,
            source,
            trust,
            content,
            messageId,
            tokenEstimate,
          }),
        ),
      },
    });
  const original = identity(selection);
  const current = () => {
    if (signal.aborted) return false;
    const next = options.current();
    if (
      !verifiedForSupplement(selection.connection) ||
      (next && !verifiedForSupplement(next.connection))
    )
      return false;
    return !signal.aborted && identity(next) === original;
  };
  const { context, task, knownWorkspaceLabels, knownWorkspaceRoots } = selection;
  const prompt = JSON.stringify({
    messages: providerMessagesForEgressPolicy(request.messages),
    tools: [],
  });
  const scanText = JSON.stringify({
    messages: providerMessagesForEgressScan(request.messages),
    tools: [],
  });
  const permitted = () =>
    authorizeOfficialApiProviderEgress(
      {
        broker: options.broker,
        task,
        turnId: executionId,
        prompt,
        scanText,
        context,
        knownWorkspaceLabels: knownWorkspaceLabels ?? [],
        knownWorkspaceRoots: knownWorkspaceRoots ?? [],
        now: new Date().toISOString(),
        payloadDigest: createHash('sha256').update(body).digest('hex'),
        adapterVersion: 'provider-registry-v1',
        connectionId: request.connectionId,
        modelId: request.modelId,
        endpointTrust: 'trusted-local',
        round: 1,
        toolCatalogDigest: digestCanonical([]),
      },
      selection.connection.providerId,
      'trusted-local',
    ).allowed;
  try {
    if (!permitted()) return 'blocked';
  } catch {
    return 'blocked';
  }
  const check = await options.check({ endpoint: preview.endpoint, modelId: preview.modelId });
  if (!current()) return 'blocked';
  if (check !== true) return check === 'ordinary' ? 'ordinary' : 'blocked';
  const consent = await options.consent({ ...preview });
  if (!current()) return 'blocked';
  if (consent !== true) return consent === 'ordinary' ? 'ordinary' : 'blocked';
  const { owner, connection, selectionEpoch, modelId } = selection;
  const report = startModelReport(
    { taskId: owner.taskId, turnId: executionId, generation: selectionEpoch, sequence: 1 },
    modelId,
  );
  let record: ReturnType<SupplementHistory['begin']> | undefined;
  const commit = (target: PreparedProviderEndpoint, wire: string) => {
    if (
      record ||
      !isPreparedProviderEndpoint(target) ||
      target.network !== 'loopback' ||
      target.trust !== 'trusted-local' ||
      target.canonicalUrl !== preview.endpoint ||
      wire !== body ||
      !current()
    )
      throw new Error('Stale supplement');
    if (!permitted()) throw new Error('Request denied');
    if (!current()) throw new Error('Selection changed');
    record = history.begin(owner, executionId, preview.question);
    if (!verifiedForSupplement(connection) || signal.aborted)
      throw new Error('Supplement permission expired');
    options.measure?.(executionId, 'start');
  };
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const stream = client.execute(
      connection,
      request,
      controller.signal,
      undefined,
      () => report,
      commit,
    );
    let completed = false;
    let measurement: NormalizedProviderUsage['inputMeasurement'];
    let usageReceived = false;
    let hasText = false;
    for await (const event of providerEventsWithDeadline(stream, {
      executionId,
      firstEventTimeoutMs: PROVIDER_FIRST_EVENT_TIMEOUT_MS,
      idleTimeoutMs: PROVIDER_IDLE_TIMEOUT_MS,
    })) {
      if (!record || signal.aborted || completed) throw new Error('Unexpected supplement event');
      switch (event.type) {
        case 'output_delta':
          record.append(event.text);
          hasText ||= !!event.text.trim();
          break;
        case 'usage': {
          if (usageReceived) throw new Error('Duplicate usage');
          const { inputMeasurement, ...billing } = normalizedProviderUsageSchema.parse(event.usage);
          record.usage(billing);
          usageReceived = true;
          measurement = inputMeasurement;
          break;
        }
        case 'reasoning_delta':
        case 'resolution':
          break;
        case 'completed':
          completed = true;
          break;
        default:
          throw new Error('Supplement stopped');
      }
    }
    if (!record || !completed || !hasText || signal.aborted)
      throw new Error('Incomplete supplement');
    record.complete(modelId, report.result()?.reported ?? null);
    if (measurement?.modelMatches && measurement.inputTokens !== null) {
      // The durable result is authoritative even if a window closes before delivery.
      try {
        options.measure?.(executionId, measurement);
      } catch {
        return 'completed';
      }
    }
    return 'completed';
  } catch {
    if (!record) return 'blocked';
    const state = signal.aborted ? 'canceled' : 'failed';
    // A write failure leaves a non-replayable pending row for exclusive recovery.
    try {
      record.fail(state);
    } catch {
      return 'failed';
    }
    return state;
  } finally {
    signal.removeEventListener('abort', abort);
    controller.abort();
  }
}
