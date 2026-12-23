import {
  discoverWorkspaceRules,
  workspaceRuleProviderMessages,
  type WorkspaceRuleReadPolicy,
} from './prompt-context';
import { randomUUID } from 'node:crypto';
import {
  formatProviderToolResult,
  providerWorkspaceToolFailure,
  sendable,
  sendableContext,
  sendableModelRound,
} from './provider-tool-result';
import { scannedTeamText, sendableTeamText } from './provider-disclosure-classifier';
import { isExternalAcpConnection } from './external-acp-profile';
import { assertNotRetiredManagedLocal } from './retired-managed-local';
import type {
  ExecutionResolution,
  NormalizedProviderUsage,
  ProviderConnection,
  ProviderExecutionRequest,
  ProviderMessageToolCall,
  ProviderTool,
} from '@sprint-coder/contracts';
import type { TeamEnvelope } from '@sprint-coder/domain';
import { builtinRuntimeForModelSelection } from './connection-identity';
import { ProviderRateLimitedError } from './provider-rate-limit-retry';
import { acquireProviderModelLease, type ProviderRegistry } from './provider-runtime';
import type { ProviderModelLease } from './ollama-model-lifecycle';
import type { ProviderVerificationService } from './provider-verification';
import {
  WorkerEgressDeniedError,
  type TeamExecutionAccess,
  type TeamRuntimeConversationItem,
  type TeamWorkerRuntime,
  type WorkerActivityEvent,
  type WorkerRuntimeResult,
} from './team-coordinator';
import type { AgentRecord } from './persistence';
import type { ContextFragment, PreparedContext } from './context-ledger';
import type { RuntimeWorkspaceSet } from '../runtime-host/protocol';
import { projectContextProviderMessages } from './project-context-delivery';
import {
  applyWorkerContextInheritance,
  canonicalWorkspaceRoots,
  reserveTeamWorkerContext,
  WORKER_CANNOT_WRITE_NOTICE,
  WORKSPACE_WRITE_TOOL_NAMES,
  isCommittedManagedWrite,
  managedResultChanges,
  workerWriteCheckedCompletion,
  workerWriteFailure,
  workspaceRootLabels,
  type TeamWorkerEgressVerdict,
  type WorkerWriteObservation,
} from './team-worker-runtime';
import { onlyWaitedForTeam } from './team-tools';
import { ToolAuthorizationDeniedError, type ApprovalWaitObserver } from './tool-broker';
import { removeSealedGuidancePrefix } from '../runtime-host/execution-payload';
import { ToolImageBridge } from './tool-image-bridge';
import {
  matchesScreenshotPicture,
  isScreenshotToolResult,
  SCREENSHOT_PICTURE_ATTACHED,
  type ScreenshotPicture,
} from './desktop-control-screenshot';
import { ProviderStreamBudget } from './provider-stream-budget';
import {
  fragmentForEgressScan,
  providerMessagesForEgressPolicy,
  providerMessagesForEgressScan,
} from './provider-egress';
import { readWorkerCriteriaReport, workerCriteriaPrompt } from './team-worker-criteria';

export type ProviderTeamWorkerRuntimeDeps = Readonly<{
  fallback: TeamWorkerRuntime;
  verification: ProviderVerificationService;
  registry: ProviderRegistry;
  getConnection(connectionId: string): ProviderConnection;
  authorizeEgress(input: {
    worker: AgentRecord;
    executionId: string;
    connection: ProviderConnection;
    prompt: string;
    /** `prompt` as the secret scan reads it (`ProviderEgressInput.scanText`). */
    scanText: string;
    attachment?: { manifestDigest: string; byteCount: number };
    context: PreparedContext;
    knownWorkspaceRoots: readonly string[];
    /** The labels Main declared for those roots (issue #849). */
    knownWorkspaceLabels: readonly string[];
  }): boolean | TeamWorkerEgressVerdict;
  workspaceRuleReadPolicy?: (taskId: string, turnId?: string) => WorkspaceRuleReadPolicy;
  contextFor?: (worker: AgentRecord, executionId?: string) => PreparedContext;
  managerGuidance: string | ((worker: AgentRecord) => string);
  managerTools: readonly ProviderTool[];
  workerGuidance: string;
  workerTools: readonly ProviderTool[];
  onCliStopUnconfirmed?(taskId: string): void;
  openCliWorkspace?(
    input: Parameters<TeamWorkerRuntime['execute']>[0],
    turnId: string,
  ): Promise<{
    tools: ProviderTool[];
    writable: boolean;
    desktopGuidance?: string;
    invoke(
      call: ProviderMessageToolCall,
      signal: AbortSignal,
      onPicture?: (picture: ScreenshotPicture) => void,
    ): Promise<unknown>;
    approveScreenshot?(
      picture: ScreenshotPicture,
      signal: AbortSignal,
    ): Promise<(() => boolean) | null>;
    close(): void;
  }>;
  executeManagerTool(input: {
    worker: AgentRecord;
    name: string;
    input: unknown;
    signal: AbortSignal;
    reportCursor: {
      read(): number;
      advance(seq: number): void;
    };
    modelCatalogAudit: {
      wasQueried(): boolean;
      markQueried(): void;
    };
    executionId?: string;
  }): Promise<unknown>;
}>;

type ActiveProviderWorker = {
  executionId: string;
  connection: ProviderConnection;
  controller: AbortController;
  workerExecutionId: string;
  taskId: string;
};

const MAX_PROVIDER_MANAGER_ROUNDS = 32;

function emptyPreparedContext(): PreparedContext {
  return {
    fragments: [],
    projectItems: [],
    projectSnapshotDigest: null,
    usageEvents: [],
    compacted: false,
  };
}

export class ProviderAwareTeamWorkerRuntime implements TeamWorkerRuntime {
  private readonly unconfirmed = new Map<string, string>();
  private readonly active = new Map<string, ActiveProviderWorker>();
  private readonly executions = new Map<
    string,
    { controller: AbortController; settled: Promise<void> }
  >();

  constructor(private readonly deps: ProviderTeamWorkerRuntimeDeps) {}

  async start(worker: AgentRecord): Promise<{ pid?: number | null }> {
    assertNotRetiredManagedLocal(
      worker.modelSelection.connectionId,
      worker.modelSelection.requestedProvider,
    );
    return worker.modelSelection.connectionId === null ||
      builtinRuntimeForModelSelection(worker.modelSelection) !== null
      ? this.deps.fallback.start(worker)
      : Promise.resolve({ pid: null });
  }

  async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    contentParts?: readonly string[];
    accessMode?: TeamExecutionAccess;
    executionId?: string;
    workspacePath?: string | null;
    workspaceSet?: RuntimeWorkspaceSet;
    priorConversation?: readonly TeamRuntimeConversationItem[];
    doneCriteria?: readonly string[];
    onEvent?: (event: WorkerActivityEvent) => void;
    onApprovalWait?: ApprovalWaitObserver;
    signal?: AbortSignal;
  }): Promise<WorkerRuntimeResult> {
    assertNotRetiredManagedLocal(
      input.worker.modelSelection.connectionId,
      input.worker.modelSelection.requestedProvider,
    );
    if (
      input.worker.modelSelection.connectionId === null ||
      builtinRuntimeForModelSelection(input.worker.modelSelection) !== null
    )
      return this.deps.fallback.execute(input);
    if (this.unconfirmed.has(input.worker.id)) throw new Error('CLIの停止を確認できませんでした。');
    if (this.executions.has(input.worker.id)) throw new Error('Worker execution is already active');
    const controller = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const execution = { controller, settled };
    this.executions.set(input.worker.id, execution);
    try {
      return await this.executeProvider({
        ...input,
        signal:
          input.signal === undefined
            ? controller.signal
            : AbortSignal.any([input.signal, controller.signal]),
      });
    } finally {
      if (this.executions.get(input.worker.id) === execution)
        this.executions.delete(input.worker.id);
      settle();
    }
  }

  private async executeProvider(
    input: Parameters<TeamWorkerRuntime['execute']>[0],
  ): Promise<WorkerRuntimeResult> {
    input.signal?.throwIfAborted();
    const connectionId = input.worker.modelSelection.connectionId;
    const modelId = input.worker.modelSelection.requestedModel;
    if (connectionId === null || modelId === null)
      throw new Error('Provider Worker model selection is incomplete');
    const externalCli = isExternalAcpConnection(connectionId);
    const connection = externalCli
      ? this.deps.getConnection(connectionId)
      : await this.deps.verification.requireVerifiedForExecution(connectionId);
    if (!connection.enabled) throw new Error('Worker connection is disabled');
    input.signal?.throwIfAborted();
    if (connection.providerId !== input.worker.modelSelection.requestedProvider)
      throw new Error('Provider Worker Connection does not match its requested Provider');
    const executionId = input.executionId ?? input.envelope.deliveryId;
    const inheritedContext = reserveTeamWorkerContext(
      applyWorkerContextInheritance(
        input.worker,
        sendableContext(
          this.deps.contextFor?.(input.worker, input.executionId) ?? emptyPreparedContext(),
        ),
      ),
    );
    if (input.worker.writeCapable && (!externalCli || !this.deps.openCliWorkspace))
      throw new Error(
        'External API Worker cannot write to the workspace; select a built-in CLI Connection',
      );
    const promptWith = (teamText: (text: string) => string): string =>
      workerPrompt(
        input.worker,
        input.contentParts ?? [input.content],
        input.priorConversation,
        input.doneCriteria,
        input.accessMode === 'workspace-write' && !externalCli,
        externalCli,
        teamText,
      );
    const prompt = promptWith(sendableTeamText);
    const scannedPrompt = promptWith(scannedTeamText);
    const promptMessage = { role: 'user' as const, content: prompt };
    const inheritedMessage = (fragment: ContextFragment, content: string) => ({
      role:
        fragment.source === 'system'
          ? ('system' as const)
          : fragment.source === 'background'
            ? ('user' as const)
            : fragment.trust === 'assistant'
              ? ('assistant' as const)
              : ('user' as const),
      content:
        fragment.source === 'background'
          ? `[継承コンテキスト:untrusted-background]\n${JSON.stringify({ data: content })}`
          : `[継承コンテキスト:${fragment.source}]\n${content}`,
    });
    const inheritedMessages = inheritedContext.fragments.map((fragment) =>
      inheritedMessage(fragment, fragment.content),
    );
    /** The texts above as the secret scan reads them, by the message they are sent in. */
    const scannedMessages = new Map<
      unknown,
      { role: 'system' | 'user' | 'assistant'; content: string }
    >([
      [promptMessage, { ...promptMessage, content: scannedPrompt }],
      ...inheritedContext.fragments.map(
        (fragment, index) =>
          [
            inheritedMessages[index],
            inheritedMessage(fragment, fragmentForEgressScan(fragment)),
          ] as const,
      ),
    ]);

    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort(input.signal?.reason);
    if (input.signal?.aborted === true) abortFromCaller();
    else input.signal?.addEventListener('abort', abortFromCaller, { once: true });
    const workerExecutionId = input.executionId ?? input.envelope.messageId;
    const activeWorker = { connection, controller, workerExecutionId, taskId: input.worker.taskId };
    this.active.set(input.worker.id, { executionId, ...activeWorker });
    const startedAt = Date.now();
    const output: string[] = [];
    let resolution: ExecutionResolution | undefined;
    let providerUsage: NormalizedProviderUsage | undefined;
    let reasoningActive = false;
    let providerCallCount = 0;
    let toolCallCount = 0;
    let finished = false;
    // The output of the round that ended without a tool call: the Worker's final answer.
    let finalRound: readonly string[] = [];
    let reportCursorValue = 0;
    let modelCatalogQueried = false;
    const writes: WorkerWriteObservation = { committed: 0, denied: 0 };
    const heartbeat = setInterval(
      () => input.onEvent?.({ type: 'heartbeat', at: new Date().toISOString() }),
      15_000,
    );
    heartbeat.unref();
    const availableTools = [
      ...(input.worker.canDelegate ? this.deps.managerTools : this.deps.workerTools),
    ];
    const webSearch =
      connection.providerId === 'openrouter' ||
      connection.providerId === 'orcarouter' ||
      connection.providerId === 'xai';
    const toolGuidance = input.worker.canDelegate
      ? typeof this.deps.managerGuidance === 'function'
        ? this.deps.managerGuidance(input.worker)
        : this.deps.managerGuidance
      : this.deps.workerGuidance;
    const effectiveToolGuidance = removeSealedGuidancePrefix(
      toolGuidance,
      inheritedContext.fragments.map((fragment) => ({
        id: fragment.id,
        source: fragment.source,
        trust: fragment.trust,
        authority: fragment.source === 'system' ? 'system' : 'none',
        content: fragment.content,
      })),
    );
    const reportCursor = {
      read: () => reportCursorValue,
      advance: (seq: number) => {
        reportCursorValue = Math.max(reportCursorValue, seq);
      },
    };
    const modelCatalogAudit = {
      wasQueried: () => modelCatalogQueried,
      markQueried: () => {
        modelCatalogQueried = true;
      },
    };
    const messages: ProviderExecutionRequest['messages'] = [
      ...(availableTools.length > 0 && effectiveToolGuidance !== ''
        ? [{ role: 'system' as const, content: effectiveToolGuidance }]
        : []),
      ...projectContextProviderMessages(inheritedContext.projectItems),
      ...inheritedMessages,
      promptMessage,
    ];
    input.onEvent?.({ type: 'accepted', at: new Date().toISOString() });
    input.onEvent?.({
      type: 'activity',
      phase: 'executing',
      label: 'Providerで依頼を処理中',
      at: new Date().toISOString(),
    });
    let modelLease: ProviderModelLease | undefined;
    let workspace:
      | Awaited<ReturnType<NonNullable<ProviderTeamWorkerRuntimeDeps['openCliWorkspace']>>>
      | undefined;
    try {
      controller.signal.throwIfAborted();
      const workspaceTurnId = externalCli && this.deps.openCliWorkspace ? randomUUID() : undefined;
      if (workspaceTurnId !== undefined && this.deps.openCliWorkspace) {
        workspace = await this.deps.openCliWorkspace(input, workspaceTurnId);
        availableTools.push(...workspace.tools);
        if (workspace.desktopGuidance)
          messages.unshift({ role: 'system', content: workspace.desktopGuidance });
        if (input.accessMode === 'workspace-write' && !workspace.writable)
          messages.unshift({ role: 'system', content: WORKER_CANNOT_WRITE_NOTICE });
      }
      if (input.workspaceSet !== undefined) {
        const workspaceRules = await discoverWorkspaceRules(
          input.workspaceSet,
          this.deps.workspaceRuleReadPolicy?.(input.worker.taskId, workspaceTurnId),
        );
        controller.signal.throwIfAborted();
        const firstNonSystem = messages.findIndex(({ role }) => role !== 'system');
        messages.splice(firstNonSystem, 0, ...workspaceRuleProviderMessages(workspaceRules));
      }
      const runtime = this.deps.registry.resolve(connection);
      const streamBudget = new ProviderStreamBudget();
      const imageBridge = new ToolImageBridge();
      let screenshotGrant: (() => boolean) | null = null;
      // 動いている配下を待っただけの回は、上限に数えない。
      let waitingRounds = 0;
      while (providerCallCount - waitingRounds < MAX_PROVIDER_MANAGER_ROUNDS) {
        controller.signal.throwIfAborted();
        providerCallCount += 1;
        const dispatch = imageBridge.consumeForNextDispatch({
          baseMessages: messages,
          directImages: [],
        });
        const payloadText = (sent: readonly unknown[]): string =>
          JSON.stringify(externalCli ? { messages: sent, tools: availableTools } : sent);
        const sentMessages = externalCli ? dispatch.messages : messages;
        const egress = this.deps.authorizeEgress({
          ...(dispatch.hasToolImage ? { attachment: dispatch.audit } : {}),
          worker: input.worker,
          executionId,
          connection,
          prompt: payloadText(providerMessagesForEgressPolicy(sentMessages)),
          scanText: payloadText(
            providerMessagesForEgressScan(
              sentMessages.map((message) => scannedMessages.get(message) ?? message),
            ),
          ),
          context: inheritedContext,
          // Same declaration the CLI Worker makes: the Workspace roots plus the isolation
          // worktree Main generated, so naming that directory is not read as an opaque secret.
          knownWorkspaceRoots: canonicalWorkspaceRoots([
            ...(input.workspaceSet?.roots.map((root) => root.path) ?? []),
            input.workspacePath,
          ]),
          knownWorkspaceLabels: workspaceRootLabels(input.workspaceSet?.roots),
        });
        // As on the CLI Worker path (issue #841): only an explicit `true` allows, and a denial
        // names the gate's reason codes — never the withheld bytes — so the step can say why it
        // stopped and the coordinator does not retry the same payload into the same denial.
        const verdict: TeamWorkerEgressVerdict =
          typeof egress === 'boolean' ? { allowed: egress } : egress;
        if (verdict.allowed !== true)
          throw new WorkerEgressDeniedError(
            'provider',
            verdict.reason ?? null,
            verdict.disclosureReasons ?? [],
          );
        if (modelLease === undefined)
          modelLease = await acquireProviderModelLease(
            runtime,
            connection,
            modelId,
            controller.signal,
          );
        else await modelLease.prepare(controller.signal);
        controller.signal.throwIfAborted();
        if (dispatch.hasToolImage && !screenshotGrant?.())
          throw new Error('画像の送信先が変わったため、Workerを停止しました。');
        screenshotGrant = null;
        const providerExecutionId = providerCallExecutionId(executionId, providerCallCount);
        this.active.set(input.worker.id, {
          executionId: providerExecutionId,
          ...activeWorker,
        });
        const roundOutput: string[] = [];
        const roundToolCalls: ProviderMessageToolCall[] = [];
        let completed = false;
        for await (const event of runtime.execute(
          connection,
          {
            executionId: providerExecutionId,
            connectionId,
            modelId,
            messages: dispatch.messages,
            ...(availableTools.length > 0 ? { tools: [...availableTools] } : {}),
            ...(webSearch ? { webSearch: true } : {}),
          },
          controller.signal,
          streamBudget,
        )) {
          if (
            externalCli &&
            event.type === 'error' &&
            event.error.providerCode === 'stop_unconfirmed'
          )
            this.markUnconfirmed(input.worker.id, workerExecutionId, input.worker.taskId);
          controller.signal.throwIfAborted();
          if (event.type === 'output_delta') {
            output.push(event.text);
            roundOutput.push(event.text);
            input.onEvent?.({ type: 'outputDelta', text: event.text });
          } else if (event.type === 'reasoning_delta') {
            if (!reasoningActive) {
              reasoningActive = true;
              input.onEvent?.({ type: 'reasoningPresence', active: true });
            }
          } else if (event.type === 'resolution') resolution = event.resolution;
          else if (event.type === 'usage')
            providerUsage = mergeProviderUsage(providerUsage, event.usage);
          else if (event.type === 'error') {
            if (event.error.category === 'rate_limited')
              throw new ProviderRateLimitedError(event.error.message, event.error.retryAfterMs);
            throw new Error(event.error.message);
          } else if (event.type === 'tool_call') {
            if (!availableTools.some((tool) => tool.name === event.name))
              throw new Error(`External API Agent requested unauthorized Team tool: ${event.name}`);
            if (roundToolCalls.some((toolCall) => toolCall.callId === event.callId))
              throw new Error(`External API Agent repeated tool call ID: ${event.callId}`);
            roundToolCalls.push({
              callId: event.callId,
              name: event.name,
              input: event.input,
            });
          } else if (event.type === 'completed') {
            completed = true;
            break;
          }
        }
        controller.signal.throwIfAborted();
        if (!completed) throw new Error('Provider Worker stream ended without completion');
        if (reasoningActive) {
          input.onEvent?.({ type: 'reasoningPresence', active: false });
          reasoningActive = false;
        }
        if (roundToolCalls.length === 0) {
          finished = true;
          finalRound = roundOutput;
          break;
        }

        messages.push({
          role: 'assistant',
          ...sendableModelRound(roundOutput.join(''), roundToolCalls),
        });
        const roundResults: { name: string; result: unknown }[] = [];
        for (const toolCall of roundToolCalls) {
          controller.signal.throwIfAborted();
          toolCallCount += 1;
          input.onEvent?.({
            type: 'activity',
            phase: 'executing',
            label: `${input.worker.canDelegate ? 'Manager' : 'Worker'}が${toolCall.name}を実行中`,
            at: new Date().toISOString(),
          });
          let toolResult: string;
          if (workspace?.tools.some((tool) => tool.name === toolCall.name)) {
            try {
              let picture: ScreenshotPicture | undefined;
              let result = await workspace.invoke(toolCall, controller.signal, (taken) => {
                picture = taken;
              });
              if (
                picture &&
                !screenshotGrant &&
                matchesScreenshotPicture(result, picture) &&
                isScreenshotToolResult(result) &&
                !inheritedContext.projectItems.some((item) => item.localOnly)
              ) {
                screenshotGrant =
                  (await workspace.approveScreenshot?.(picture, controller.signal)) ?? null;
                if (screenshotGrant) {
                  imageBridge.acceptScreenshot(toolCall.callId, picture);
                  result = { ...result, picture: SCREENSHOT_PICTURE_ATTACHED };
                }
              }
              if (isCommittedManagedWrite(result)) writes.committed++;
              const changes = managedResultChanges(result);
              if (changes.length) input.onEvent?.({ type: 'fileChange', changes });
              toolResult = formatProviderToolResult(
                connection.providerId,
                toolCall.name,
                result,
                input.workspaceSet?.roots.map(({ path }) => path),
              );
            } catch (error) {
              controller.signal.throwIfAborted();
              if (
                error instanceof ToolAuthorizationDeniedError &&
                WORKSPACE_WRITE_TOOL_NAMES.has(toolCall.name)
              )
                writes.denied++;
              toolResult = providerWorkspaceToolFailure(error);
            }
          } else {
            // Team の道具は、Team の順番待ちの中で長く待つことがある。止められたら結果を待たずに終わる。
            // 待つと、停止と道具が互いの終わりを待ち、停止が返らない。
            const result = await untilAborted(
              this.deps.executeManagerTool({
                worker: input.worker,
                name: toolCall.name,
                input: toolCall.input,
                signal: controller.signal,
                reportCursor,
                modelCatalogAudit,
                ...(input.executionId === undefined ? {} : { executionId: input.executionId }),
              }),
              controller.signal,
            );
            roundResults.push({ name: toolCall.name, result });
            toolResult = sendable(toolCall.name, JSON.stringify(result ?? null));
          }
          input.onEvent?.({
            type: 'activity',
            phase: 'executing',
            label: `${toolCall.name}の実行完了`,
            at: new Date().toISOString(),
          });
          streamBudget.consumeToolResult(toolResult);
          messages.push({
            role: 'tool',
            content: toolResult,
            toolCallId: toolCall.callId,
            toolName: toolCall.name,
          });
        }
        if (roundResults.length === roundToolCalls.length && onlyWaitedForTeam(roundResults))
          waitingRounds += 1;
      }
      if (!finished)
        throw new Error(
          `External API Manager exceeded ${MAX_PROVIDER_MANAGER_ROUNDS} provider rounds`,
        );
      input.onEvent?.({ type: 'completed' });
      // The per-criterion report is read from the final answer only: a report written in an
      // earlier round, before a tool call whose result the Worker then acted on, is not its final
      // word. The summary still carries every round's text, as it always has.
      const report = readWorkerCriteriaReport(finalRound.join(''), input.doneCriteria, {
        precedingText: output.slice(0, output.length - finalRound.length).join(''),
      });
      const summary = report.summary;
      const writeFailure = workerWriteFailure({
        accessMode: input.accessMode,
        writeCapable: externalCli && input.worker.writeCapable,
        workspacePath:
          input.workspaceSet?.roots.find(
            ({ rootId }) => rootId === input.workspaceSet?.primaryRootId,
          )?.path ?? null,
        writeScope: workspace?.writable ? 'workspace-write' : 'read-only',
        writes,
        readOnlyCause:
          'このWorkerに渡されたツールに書き込み用のものが無かったため、読み取り専用で実行されました。ファイルは変更されていません。',
      });
      return {
        claims: {
          deliveryId: input.envelope.deliveryId,
          sourceAgentId: input.envelope.sourceAgentId,
          targetAgentId: input.envelope.targetAgentId,
        },
        completion: workerWriteCheckedCompletion({
          runtimeVerification: {
            name: `worker-runtime:${connection.providerId}:${externalCli ? 'cli' : 'official-api'}`,
            outcome: 'pass',
          },
          report,
          writes,
          writeFailure,
        }),
        usage: {
          costCents: costCents(providerUsage),
          tokens: tokenCount(providerUsage, prompt, summary),
          timeMs: Date.now() - startedAt,
          toolCalls: toolCallCount,
        },
        ...(resolution === undefined ? {} : { resolution }),
        ...(providerUsage === undefined ? {} : { providerUsage }),
      };
    } finally {
      try {
        await modelLease?.release();
      } finally {
        workspace?.close();
        clearInterval(heartbeat);
        input.signal?.removeEventListener('abort', abortFromCaller);
        if (reasoningActive) input.onEvent?.({ type: 'reasoningPresence', active: false });
        if (this.active.get(input.worker.id)?.controller === controller)
          this.active.delete(input.worker.id);
      }
    }
  }

  async stop(agentId: string): Promise<void> {
    const execution = this.executions.get(agentId);
    if (this.unconfirmed.has(agentId)) throw new Error('CLIの停止を確認できませんでした。');
    if (execution === undefined) return this.deps.fallback.stop(agentId);
    execution.controller.abort();
    const active = this.active.get(agentId);
    try {
      if (active !== undefined)
        await this.deps.registry.resolve(active.connection).cancel(active.executionId);
    } catch (error) {
      if (active && isExternalAcpConnection(active.connection.id))
        this.markUnconfirmed(agentId, active.workerExecutionId, active.taskId);
      throw error;
    } finally {
      // Cancellation is a request. A tool or stream may still be unwinding after it returns.
      await execution.settled;
    }
  }

  private markUnconfirmed(agentId: string, executionId: string, taskId: string) {
    this.unconfirmed.set(agentId, executionId);
    this.deps.onCliStopUnconfirmed?.(taskId);
  }

  hasUnsettledTurn(agentId: string, executionId: string): boolean {
    return (
      this.unconfirmed.get(agentId) === executionId ||
      this.deps.fallback.hasUnsettledTurn?.(agentId, executionId) === true
    );
  }

  hasUnsettledWorker(agentId: string): boolean {
    return (
      this.unconfirmed.has(agentId) || this.deps.fallback.hasUnsettledWorker?.(agentId) === true
    );
  }

  dispose(): void {
    for (const execution of this.executions.values()) execution.controller.abort();
    for (const active of this.active.values()) active.controller.abort();
    this.active.clear();
    const disposable = this.deps.fallback as TeamWorkerRuntime & { dispose?: () => void };
    disposable.dispose?.();
  }
}

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason as Error);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

function providerCallExecutionId(executionId: string, ordinal: number): string {
  const suffix = `:provider-call:${ordinal}`;
  return `${executionId.slice(0, 256 - suffix.length)}${suffix}`;
}

function mergeProviderUsage(
  current: NormalizedProviderUsage | undefined,
  next: NormalizedProviderUsage,
): NormalizedProviderUsage {
  if (current === undefined) return next;
  return {
    inputTokens: addNullable(current.inputTokens, next.inputTokens),
    outputTokens: addNullable(current.outputTokens, next.outputTokens),
    cacheReadTokens: addNullable(current.cacheReadTokens, next.cacheReadTokens),
    cacheWriteTokens: addNullable(current.cacheWriteTokens, next.cacheWriteTokens),
    reasoningTokens: addNullable(current.reasoningTokens, next.reasoningTokens),
    providerCost:
      current.providerCost !== null &&
      next.providerCost !== null &&
      current.providerCost.currency === next.providerCost.currency
        ? {
            amount: current.providerCost.amount + next.providerCost.amount,
            currency: current.providerCost.currency,
          }
        : (current.providerCost ?? next.providerCost),
    source:
      current.source === 'unknown'
        ? next.source
        : next.source === 'unknown' || current.source === next.source
          ? current.source
          : 'runtime_observed',
  };
}

function addNullable(left: number | null, right: number | null): number | null {
  return left === null && right === null ? null : (left ?? 0) + (right ?? 0);
}

function workerPrompt(
  worker: AgentRecord,
  contentParts: readonly string[],
  priorConversation: readonly TeamRuntimeConversationItem[] | undefined,
  doneCriteria: readonly string[] | undefined,
  writeRequested: boolean,
  externalCli: boolean,
  teamText: (text: string) => string,
): string {
  return [
    `あなたはチームの「${worker.role}」担当Workerです。`,
    `あなたのAgent ID: ${worker.id}`,
    `親Agent ID: ${worker.parentAgentId ?? 'Leader'}`,
    worker.objective === null ? '' : `目的: ${teamText(worker.objective)}`,
    `Context継承: ${worker.contextInheritancePolicy}`,
    externalCli
      ? 'Workspaceの操作はこの実行に渡されたSprint Coderのツールを使います。'
      : 'Workspace書き込み: 公式API Workerでは利用不可',
    writeRequested ? WORKER_CANNOT_WRITE_NOTICE : '',
    '以下の依頼を実行し、結果を日本語で簡潔に報告してください。',
    formatPriorTeamConversation(priorConversation, teamText),
    '',
    `依頼: ${contentParts.map(teamText).join('\n\n')}`,
    workerCriteriaPrompt(doneCriteria ?? [], teamText),
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function formatPriorTeamConversation(
  conversation: readonly TeamRuntimeConversationItem[] | undefined,
  teamText: (text: string) => string,
): string {
  if (conversation === undefined || conversation.length === 0) return '';
  return [
    '以下は、このAgent自身が以前に受送信したTeam会話です。',
    '現在の依頼を最優先し、過去の成果は参照資料としてそのまま利用してください。',
    'この内容を取得し直すためにTeamツールを呼ぶ必要はありません。',
    ...conversation.map(
      (item) =>
        `[${item.direction === 'received' ? '受信' : '送信'} / ${item.role}]\n${teamText(item.content)}`,
    ),
  ].join('\n\n');
}

function costCents(usage: NormalizedProviderUsage | undefined): number {
  const cost = usage?.providerCost;
  return cost?.currency === 'USD' ? Math.round(cost.amount * 100) : 0;
}

function tokenCount(
  usage: NormalizedProviderUsage | undefined,
  prompt: string,
  summary: string,
): number {
  if (usage !== undefined && usage.inputTokens !== null && usage.outputTokens !== null)
    return usage.inputTokens + usage.outputTokens;
  return Math.max(1, Math.ceil((prompt.length + summary.length) / 4));
}
