import { Buffer } from 'node:buffer';
import type { ProviderExecutionRequest, TaskSummary } from '@sprint-coder/contracts';
import type { PermissionEvaluation, PermissionRequest, ProviderEgress } from '@sprint-coder/domain';
import { digestCanonical } from './context-compiler';
import { joinParts, partsOf, type ContextFragment, type PreparedContext } from './context-ledger';
import type { PermissionBroker } from './permission-broker';
import {
  assessProviderEgressDisclosure,
  mapStrings,
  teamTextForEgressScan,
  textForEgressScan,
} from './provider-disclosure-classifier';
import { isCodeFile, type CredentialText } from './code-credential-values';

export type ProviderEgressDecision = Readonly<{
  allowed: boolean;
  evaluation: PermissionEvaluation;
  /**
   * The secret scan's reason codes (for example `ai-provider-token`), empty when the scan was
   * clean. Codes only: never the scanned bytes, so a denial can be explained without disclosing
   * what it withheld (issue #841).
   */
  disclosureReasons?: readonly string[];
}>;

/** What each secret-scan reason code found, in words a user can act on. Never the bytes. */
const DISCLOSURE_REASON_WORDS: Readonly<Record<string, string>> = {
  'uri-userinfo': 'ユーザー名やパスワードの入った URL',
  'webhook-url': 'Webhook の URL',
  'authorization-header': '認証の header（Authorization: Basic）',
  'service-token': 'サービスの token',
  'ai-provider-token': 'API key',
  'slack-token': 'Slack の token',
  'gitlab-token': 'GitLab の token',
  'known-secret-pattern': '鍵や token',
  'private-key': '秘密鍵',
  cookie: 'Cookie の値',
  'credential-field': 'パスワードや鍵の値（password= など）',
};

/**
 * The user-facing reason for a Provider send the secret scan stopped, or null when the scan did not
 * stop it (the caller keeps its own policy message). Built from reason codes only, so it never
 * repeats what was withheld (issue #841).
 *
 * The advice is a new Task on purpose: the request is already in this Task's conversation, and
 * every later Turn of the Task sends that conversation again, so a resend here is stopped again.
 */
export function describeProviderEgressDenial(
  disclosureReasons: readonly string[] | undefined,
): string | null {
  if (disclosureReasons === undefined || disclosureReasons.length === 0) return null;
  const found = [
    ...new Set(
      disclosureReasons
        .filter((code) => code !== 'credential-prone-filename')
        .map((code) => DISCLOSURE_REASON_WORDS[code] ?? '秘密の情報に見える文字列'),
    ),
  ];
  if (found.length === 0) found.push('秘密の情報に見える文字列');
  return `送る内容（依頼の文や、このタスクのこれまでの会話）に${found.join('・')}が入っているため、AI に送りませんでした。このタスクからは送れないままなので、その部分を外して、新しいタスクで依頼してください。`;
}

/** Tools whose text Main classified, and masked where needed, before the model received it. */
export const JUDGED_TEXT_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'read_external_file',
  'search_workspace',
]);
/** What these tools hand over was written by models: messages, reports, tasks, graphs and Skills. */
export const isModelTextTool = (toolName: string | undefined): boolean =>
  toolName !== undefined && /^(?:(?:team|graph)_|read_skill_reference$)/u.test(toolName);
const VERBATIM_TEXT = '\n\nUntrusted file content (verbatim except secret redaction):\n';

/**
 * Text of files Main already judged, with the way to read it: in a code file a word may be a name,
 * anywhere else it may be the value itself. The nearest object with a `path` around a text says which
 * it is. For a language whose words are judged only in the strict copy, its name is not enough: Main
 * says there that this is such a copy (`copiedAs`).
 */
export function mapFileText(
  value: unknown,
  map: (text: string, kind: CredentialText) => string,
  kind: CredentialText = 'plain',
): unknown {
  if (typeof value === 'string') return map(value, kind);
  if (Array.isArray(value)) return value.map((entry) => mapFileText(entry, map, kind));
  if (typeof value !== 'object' || value === null) return value;
  const own = 'path' in value && typeof value.path === 'string' ? kindOfFile(value) : kind;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, mapFileText(entry, map, own)]),
  );
}

export const kindOfFile = (
  file: Readonly<{ path?: unknown; copiedAs?: unknown }>,
): CredentialText =>
  isCodeFile(String(file.path)) || file.copiedAs === 'code' ? 'judged' : 'plain';

/** A tool result as the secret scan reads it: file text Main already judged is not guessed at again. */
export function toolResultForEgressScan(toolName: string | undefined, content: string): string {
  const judged = toolName !== undefined && JUDGED_TEXT_TOOLS.has(toolName);
  const verbatim = judged ? content.indexOf(VERBATIM_TEXT) : -1;
  const [json, text] =
    verbatim < 0
      ? [content]
      : [content.slice(0, verbatim), content.slice(verbatim + VERBATIM_TEXT.length)];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!judged)
      return JSON.stringify(
        mapStrings(parsed, (value) =>
          isModelTextTool(toolName)
            ? teamTextForEgressScan(value)
            : textForEgressScan(value, 'plain'),
        ),
      );
    // The header of a verbatim text names its file.
    const file = text === undefined ? parsed : { ...(parsed as { result: object }).result, text };
    return JSON.stringify(mapFileText(file, textForEgressScan));
  } catch {
    return textForEgressScan(content, 'plain');
  }
}

/** What the model wrote, as the secret scan reads it: its code is judged as code, not as fields. */
export function modelOutputForEgressScan(value: unknown): unknown {
  return mapStrings(value, (text) => textForEgressScan(text, 'model'));
}

/** The messages with Provider-owned transport values normalized. Their texts are the ones sent. */
export function providerMessagesForEgressPolicy(
  messages: ProviderExecutionRequest['messages'],
): readonly unknown[] {
  return messages.map((message) => ({
    ...message,
    ...(message.toolCallId === undefined ? {} : { toolCallId: 'provider-tool-call-id' }),
    ...(message.toolCalls === undefined
      ? {}
      : {
          toolCalls: message.toolCalls.map((toolCall) => ({
            ...toolCall,
            callId: 'provider-tool-call-id',
          })),
        }),
    ...(message.inlineImages === undefined
      ? {}
      : {
          inlineImages: message.inlineImages.map(({ mimeType }) => ({
            mimeType,
            bytes: 'redacted-image-bytes',
          })),
        }),
  }));
}

/** The same messages as the secret scan reads them (`ProviderEgressInput.scanText`). */
export function providerMessagesForEgressScan(
  messages: ProviderExecutionRequest['messages'],
): readonly unknown[] {
  return providerMessagesForEgressPolicy(
    messages.map((message) => ({
      ...message,
      ...(message.role === 'assistant'
        ? { content: textForEgressScan(message.content, 'model') }
        : {}),
      ...(message.role === 'tool'
        ? { content: toolResultForEgressScan(message.toolName, message.content) }
        : {}),
      ...(message.toolCalls === undefined
        ? {}
        : {
            toolCalls: message.toolCalls.map((toolCall) => ({
              ...toolCall,
              input: modelOutputForEgressScan(toolCall.input) as typeof toolCall.input,
            })),
          }),
    })),
  );
}

export type ProviderEgressInput = {
  broker: PermissionBroker;
  task: TaskSummary;
  turnId: string;
  prompt: string;
  /** `prompt` as the secret scan reads it, where that differs. The audit keeps the facts of `prompt`. */
  scanText?: string;
  /**
   * Exact canonical roots from Main's sealed Turn workspace. The secret scan once exempted them from
   * its entropy guess; with that guess gone from egress they are only bound into the audit record.
   */
  knownWorkspaceRoots?: readonly string[];
  /** The labels Main declared for those same roots (issue #849), bound into the audit likewise. */
  knownWorkspaceLabels?: readonly string[];
  context: PreparedContext;
  now: string;
  payloadDigest?: string;
  adapterVersion?: string;
  connectionId?: string;
  modelId?: string;
  endpointTrust?: 'trusted-local' | 'trusted-remote' | 'untrusted';
  round?: number;
  toolCatalogDigest?: string;
  attachmentManifestDigest?: string;
  attachmentByteCount?: number;
};

export function dispatchAfterCodexProviderEgress(
  input: ProviderEgressInput,
  dispatch: () => void,
): ProviderEgressDecision {
  const decision = authorizeCodexProviderEgress(input);
  if (decision.allowed) dispatch();
  return decision;
}

export function authorizeCodexProviderEgress(input: ProviderEgressInput): ProviderEgressDecision {
  return authorizeProviderEgress(
    input,
    'openai-codex',
    'codex',
    'codex_provider_egress',
    'trusted-remote',
  );
}

// Additive twin for the Claude CLI runtime (Slice 3.4): same gate shape and same generic
// 'provider.egress' capability, distinguished only by providerId/subjectId/audit reason so
// existing Codex audit trails and Capability policy grants are unaffected.
export function dispatchAfterClaudeProviderEgress(
  input: ProviderEgressInput,
  dispatch: () => void,
): ProviderEgressDecision {
  const decision = authorizeClaudeProviderEgress(input);
  if (decision.allowed) dispatch();
  return decision;
}

export function authorizeClaudeProviderEgress(input: ProviderEgressInput): ProviderEgressDecision {
  return authorizeProviderEgress(
    input,
    'anthropic-claude-code',
    'claude',
    'claude_provider_egress',
    'trusted-remote',
  );
}

export function dispatchAfterGrokProviderEgress(
  input: ProviderEgressInput,
  dispatch: () => void,
): ProviderEgressDecision {
  const decision = authorizeGrokProviderEgress(input);
  if (decision.allowed) dispatch();
  return decision;
}

export function authorizeGrokProviderEgress(input: ProviderEgressInput): ProviderEgressDecision {
  return authorizeProviderEgress(
    input,
    'xai-grok-cli',
    'grok',
    'grok_provider_egress',
    'trusted-remote',
  );
}

export function authorizeOfficialApiProviderEgress(
  input: ProviderEgressInput,
  providerId: string,
  providerTrust: Exclude<ProviderEgress, 'none'> = 'trusted-remote',
): ProviderEgressDecision {
  return authorizeProviderEgress(
    input,
    providerId,
    `official-api:${providerId}`,
    `${providerId}_official_api_egress`,
    providerTrust,
  );
}

/**
 * Identify the Workspace roots and labels the Turn declared, so the audit record keeps the same
 * shape it had while the secret scan exempted them (it no longer exempts anything). Normalized and
 * sorted: the same declaration spelled with either separator, in any order, is the same fact. Null
 * means nothing was declared. Labels (issue #849) join the digest whenever there are any; a
 * declaration of roots alone keeps the digest it always had.
 */
function knownRootsDigest(
  knownWorkspaceRoots: readonly string[] | undefined,
  knownWorkspaceLabels: readonly string[] | undefined,
): string | null {
  const normalized = [
    ...new Set(
      (knownWorkspaceRoots ?? [])
        .filter((root): root is string => typeof root === 'string' && root !== '')
        .map((root) => root.replaceAll('\\', '/').replace(/\/+$/u, '')),
    ),
  ].sort();
  const labels = [
    ...new Set(
      (knownWorkspaceLabels ?? []).filter(
        (label): label is string => typeof label === 'string' && label.trim() !== '',
      ),
    ),
  ].sort();
  if (labels.length > 0) return digestCanonical({ roots: normalized, labels });
  return normalized.length === 0 ? null : digestCanonical(normalized);
}

/**
 * What the secret scan reads. The model's own earlier texts come back in the context (its answers, a
 * summary, a background result), and code quoted there is judged as code: in their own fragments, and
 * in the prompt only where the payload carries the whole text as one JSON string, or as the `data`
 * of a background message. The user's words are scanned as they are, even where
 * they repeat an answer (`DB_PASSWORD=` filled in with a real value), and in the parts of a joined text.
 */
function contentForSecretScan({ prompt, scanText, context }: ProviderEgressInput): string {
  let scanned = scanText ?? prompt;
  const fragments = context.fragments.map((fragment) => {
    const { content } = fragment;
    const judged = fragmentForEgressScan(fragment);
    if (judged !== content)
      scanned = scanned
        .replaceAll(JSON.stringify(content), () => JSON.stringify(judged))
        .replaceAll(dataInMessage(content), () => dataInMessage(judged));
    return judged;
  });
  return [scanned, ...fragments, ...context.projectItems.map((item) => item.content)].join('\n');
}

/** A fragment as the secret scan reads it: each part by who wrote it. */
export function fragmentForEgressScan(fragment: ContextFragment): string {
  return joinParts(
    partsOf(fragment).map((part) =>
      part.trust === 'assistant'
        ? { ...part, content: textForEgressScan(part.content, 'model') }
        : part,
    ),
  );
}

/** `{"data":…}` inside a message, which is escaped once more in the request. */
const dataInMessage = (data: string): string =>
  JSON.stringify(JSON.stringify({ data })).slice(1, -1);

function authorizeProviderEgress(
  input: ProviderEgressInput,
  providerId: string,
  subjectRuntime: string,
  auditReason: string,
  providerTrust: Exclude<ProviderEgress, 'none'>,
): ProviderEgressDecision {
  const content = [
    input.prompt,
    ...input.context.fragments.map((fragment) => fragment.content),
    ...input.context.projectItems.map((item) => item.content),
  ].join('\n');
  const disclosure = assessProviderEgressDisclosure(contentForSecretScan(input));
  const secretScan =
    disclosure.classification === 'safe' ? ('clean' as const) : ('blocked' as const);
  const disclosureReasons = secretScan === 'clean' ? Object.freeze([]) : disclosure.reasons;
  const textByteCount = Buffer.byteLength(content, 'utf8');
  const attachmentManifestDigest = input.attachmentManifestDigest ?? null;
  const attachmentByteCount = input.attachmentByteCount ?? 0;
  if (
    !Number.isSafeInteger(attachmentByteCount) ||
    attachmentByteCount < 0 ||
    (attachmentManifestDigest === null) !== (attachmentByteCount === 0) ||
    (attachmentManifestDigest !== null && !/^[a-f0-9]{64}$/.test(attachmentManifestDigest))
  )
    throw new Error('Invalid provider attachment egress facts');
  const byteCount = textByteCount + attachmentByteCount;
  if (!Number.isSafeInteger(byteCount)) throw new Error('Provider egress byte count overflow');
  const provenanceTrust =
    input.context.fragments.some((fragment) => fragment.trust === 'assistant') ||
    input.context.projectItems.some((item) => item.authority === 'none')
      ? ('untrusted' as const)
      : input.context.fragments.every((fragment) => fragment.source === 'system') &&
          input.context.projectItems.length === 0
        ? ('system' as const)
        : ('user' as const);
  const fragmentKind = [
    'prompt',
    ...new Set(input.context.fragments.map((fragment) => fragment.source)),
    ...new Set(input.context.projectItems.map((item) => `project:${item.kind}`)),
  ]
    .sort()
    .join('+');
  const resource = {
    kind: 'provider' as const,
    providerId,
    fragmentKind,
    byteCount,
    providerTrust,
    dataResidency: providerTrust === 'trusted-local' ? 'local-device' : 'unspecified',
    provenanceTrust,
    secretScan,
    knownRootsDigest: knownRootsDigest(input.knownWorkspaceRoots, input.knownWorkspaceLabels),
    localOnlyTask:
      input.task.localOnly || input.context.projectItems.some((item) => item.localOnly),
    attachmentManifestDigest,
    attachmentByteCount,
  };
  const executionSpecDigest = digestCanonical({
    providerId,
    turnId: input.turnId,
    promptDigest: digestCanonical(input.prompt),
    context: input.context.fragments.map((fragment) => ({
      id: fragment.id,
      contentDigest: digestCanonical(fragment.content),
    })),
    projectItems: input.context.projectItems.map((item) => ({
      id: item.id,
      kind: item.kind,
      authority: item.authority,
      localOnly: item.localOnly,
      sealedDigest: item.sealedDigest,
    })),
    egressAudit: {
      payloadDigest: input.payloadDigest ?? digestCanonical(input.prompt),
      adapterVersion: input.adapterVersion ?? 'unknown',
      providerId,
      connectionId: input.connectionId ?? null,
      modelId: input.modelId ?? null,
      endpointTrust: input.endpointTrust ?? providerTrust,
      round: input.round ?? 1,
      toolCatalogDigest: input.toolCatalogDigest ?? digestCanonical([]),
      attachmentManifestDigest,
      attachmentByteCount,
    },
  });
  const requestBase = {
    taskId: input.task.id,
    subjectId: `runtime:${subjectRuntime}:${input.turnId}`,
    capability: 'provider.egress' as const,
    resource,
    operation: 'egress' as const,
    providerEgress: providerTrust,
    sandboxProfile: 'read-only' as const,
    executionSpecDigest,
    risk: 'high' as const,
  };
  const request: PermissionRequest = {
    ...requestBase,
    reviewerInputDigest: digestCanonical({ request: requestBase, source: 'main-provider-gate' }),
  };
  const resourceSet = {
    kind: 'provider-egress' as const,
    providerIds: [providerId],
    fragmentKinds: [fragmentKind],
    maxBytes: byteCount,
    allowedProviderTrust: [providerTrust],
    allowedResidencies: [providerTrust === 'trusted-local' ? 'local-device' : 'unspecified'],
    allowedProvenance: [provenanceTrust],
    requireSecretScanClean: true,
    allowLocalOnlyTaskRemote: false,
    attachmentManifestDigest,
    attachmentByteCount,
  };
  const ceiling = {
    entries: [
      {
        capability: 'provider.egress' as const,
        resourceSet,
        operations: ['egress' as const],
        expiresAt: new Date(Date.parse(input.now) + 60_000).toISOString(),
        providerEgress: [providerTrust],
        sandboxProfiles: ['read-only' as const],
      },
    ],
    maxWorkerDepth: 0,
    maxConcurrentWorkers: 0,
  };
  const basePolicy = {
    managedDeny: [],
    projectDeny: [],
    parentCeiling: ceiling,
    modeCeiling: ceiling,
    sandbox: { feasible: true, profile: 'read-only' as const },
    allowRules: [
      {
        capability: 'provider.egress' as const,
        resourceSet,
        operations: ['egress' as const],
        auditReason,
      },
    ],
  };
  const evaluationInput = {
    taskId: input.task.id,
    request,
    basePolicy,
    now: input.now,
  };
  const evaluation = input.broker.evaluate(evaluationInput);
  if (
    (evaluation.decision !== 'allow' && evaluation.decision !== 'allow_once') ||
    evaluation.permit === undefined
  )
    return Object.freeze({ allowed: false, evaluation, disclosureReasons });
  const revalidationInput = {
    ...evaluationInput,
    permit: evaluation.permit,
    now: input.now,
  };
  const revalidated = input.broker.revalidate(revalidationInput);
  const finalEvaluation: PermissionEvaluation = revalidated.valid
    ? evaluation
    : {
        decision: 'deny',
        reason: revalidated.reason,
        policyEpoch: evaluation.policyEpoch,
        evaluationTrace: [...evaluation.evaluationTrace, 'execution-revalidation'],
      };
  return Object.freeze({
    allowed: revalidated.valid,
    evaluation: finalEvaluation,
    disclosureReasons,
  });
}
