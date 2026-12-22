import { utilityProcess, type UtilityProcess } from 'electron';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexModelOption, PublicError, RuntimeWriteScope } from '@sprint-coder/contracts';
import type { ToolCatalogSnapshot } from '@sprint-coder/domain';
import type { PreparedContext } from './context-ledger';
import {
  serializeCliExecutionPayload,
  type SerializedExecutionPayload,
} from '../runtime-host/execution-payload';
import {
  RUNTIME_PROTOCOL_VERSION,
  isRuntimeToMainEnvelope,
  type MainToRuntimeEnvelope,
  type RuntimeCanonicalEvent,
  type RuntimeContextFragment,
  type RuntimeFailureDiagnostic,
  type RuntimeKind,
  type RuntimeProtocolFailureReasonCode,
  type RuntimeImageAttachmentManifestEntry,
  type RuntimePreparedImageAttachments,
  type RuntimeProcessIdentity,
  type RuntimeToolRequest,
  type RuntimeProjectContextItem,
  type ResolvedCliCommand,
  type RuntimeSkillInput,
  type RuntimeTeamMcpOption,
  type RuntimeWorkspaceSet,
  RUNTIME_MAX_TOTAL_MS,
  runtimeToolResultFits,
  runtimeWorkspaceSetFromLegacyPath,
} from '../runtime-host/protocol';
import {
  GROK_HOST_HELLO_TIMEOUT_MS,
  RUNTIME_HOST_HELLO_TIMEOUT_MS,
} from '../runtime-host/probe-budget';
import {
  IMAGE_ATTACHMENT_CAPABILITY_MAX_AGE_MS,
  runtimeCapabilityCatalogRevision,
  type ImageAttachmentRuntimeCurrent,
  type ImageAttachmentRuntimeSnapshot,
} from './image-attachment-capability';
import {
  RUNTIME_START_ACCEPTANCE_TIMEOUT_MS,
  RuntimeStartAcceptanceDeadline,
} from './runtime-start-acceptance-deadline';
import { compilePromptGuidance, injectPromptGuidance, type PromptAgent } from './prompt-context';
import { secureLogger } from './secure-logger';
import { clampCodexEffort, persistentAvailable } from './codex-effort';
import { toolResultDelivered } from './tool-result-delivery';
import { runtimeStopConfirmationTimeoutMs } from '../runtime-host/stop-budget';

type ActiveTurn = {
  awaitingPersistent: boolean;
  persistentAccepted?: boolean;
  taskId: string;
  operationId: string;
  lastSeq: number;
  contextFragmentIds: string[];
  projectItemIds: string[];
  projectSnapshotDigest: string | null;
  payloadDigest: string;
  toolCatalogDigest: string;
  startAcceptanceDeadline: RuntimeStartAcceptanceDeadline;
  startFailed: boolean;
  teamMcpEnabled: boolean;
  teamRuntimeProcessBound: boolean;
  toolControllers: Map<string, AbortController>;
  hostTools: number;
};
export type RuntimeStopReceipt = Readonly<{
  turnId: string;
  forced: boolean;
  stoppedAt: string;
  persistentStop?: Readonly<{ taskId: string; operationId: string }>;
}>;
type CancelWaiter = {
  taskId: string;
  operationId: string;
  resolve(receipt: RuntimeStopReceipt): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
};
type ExitWaiter = {
  resolve(): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
};
type ImagePrepareWaiter = {
  taskId: string;
  turnId: string;
  selectionIdentity: string;
  manifestDigest: string;
  decodedByteLength: number;
  resolve(value: RuntimePreparedImageAttachments): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
};
type ImagePreparationPhase = {
  taskId: string;
  turnId: string;
  operationId: string;
  state: 'preparing' | 'prepared';
  receipt?: RuntimePreparedImageAttachments;
};
type EventHandler = (taskId: string, turnId: string, event: RuntimeCanonicalEvent) => void;
type FailureHandler = (
  taskId: string,
  turnId: string,
  error: PublicError,
  diagnostic?: RuntimeFailureDiagnostic,
) => void;
type PrepareContext = (taskId: string, turnId: string) => PreparedContext;
type ContextAccepted = (
  taskId: string,
  turnId: string,
  fragmentIds: readonly string[],
  projectItemIds: readonly string[],
  projectSnapshotDigest: string | null,
  payloadDigest: string,
) => void;
type ToolRequestHandler = (
  taskId: string,
  turnId: string,
  request: RuntimeToolRequest,
  signal: AbortSignal,
) => Promise<unknown>;
export type RuntimeCapabilityReport = {
  // Present only when the runtime host answered its CLI detection request.
  cliNotDetected?: true;
  available: boolean;
  readiness: 'ready' | 'authentication_required' | 'unavailable';
  models: readonly CodexModelOption[];
  cli?: ResolvedCliCommand;
};
type RuntimeCapabilityState = Readonly<{
  report: RuntimeCapabilityReport;
  runtimeInstanceId: string;
  readinessRevision: number;
  catalogRevision: string;
  observedAtMs: number;
}>;

// Set once at startup, before the first chat, title or Team host is created.
let codexCommands: string[] = [];
export function configureCodexCommands(bundled: string, updated?: string): void {
  codexCommands = ['--bundled-codex', bundled, ...(updated ? ['--updated-codex', updated] : [])];
}

export class RuntimeHostClient {
  private process: UtilityProcess | null = null;
  private runtimeInstanceId = '';
  private spawnReady: Promise<void> = Promise.resolve();
  private resolveProbe: ((report: RuntimeCapabilityReport) => void) | null = null;
  private expectedProbeOperationId: string | null = null;
  private probeResult: Promise<RuntimeCapabilityReport> = Promise.resolve({
    available: false,
    readiness: 'unavailable',
    models: [],
  });
  private readonly active = new Map<string, ActiveTurn>();
  private readonly cancelWaiters = new Map<string, CancelWaiter>();
  private readonly exitWaiters = new Map<string, ExitWaiter>();
  private readonly recentExits = new Map<string, NodeJS.Timeout>();
  private readonly imagePrepareWaiters = new Map<string, ImagePrepareWaiter>();
  private readonly preparedImageReceipts = new WeakSet<object>();
  private readonly consumedImageReceipts = new WeakSet<object>();
  private readonly invalidImageReceipts = new WeakSet<object>();
  private readonly imagePreparationByTurn = new Map<string, ImagePreparationPhase>();
  private capabilityState: RuntimeCapabilityState = {
    report: { available: false, readiness: 'unavailable', models: [] },
    runtimeInstanceId: '',
    readinessRevision: 0,
    catalogRevision: runtimeCapabilityCatalogRevision([]),
    observedAtMs: 0,
  };
  private disposed = false;
  private quarantined = false;

  constructor(
    private readonly onEvent: EventHandler,
    private readonly onFailure: FailureHandler,
    private readonly prepareContext?: PrepareContext,
    private readonly onContextAccepted?: ContextAccepted,
    private readonly kind: RuntimeKind = 'codex',
    private readonly codexIsolationRoot = join(tmpdir(), 'sprint-coder-codex-isolated-tests'),
    private readonly bindTeamRuntimeProcess?: (
      taskId: string,
      turnId: string,
      identity: RuntimeProcessIdentity,
    ) => boolean,
    private readonly onToolRequest?: ToolRequestHandler,
  ) {
    this.launch();
  }

  persistentRevision(): string | undefined {
    const { report, runtimeInstanceId, readinessRevision } = this.capabilityState;
    if (
      this.kind !== 'codex' ||
      this.disposed ||
      this.quarantined ||
      this.resolveProbe !== null ||
      !report.available ||
      report.readiness !== 'ready' ||
      !persistentAvailable(report.models, 'gpt-6.3-astra')
    )
      return undefined;
    return runtimeInstanceId + ':' + readinessRevision;
  }

  async probe(): Promise<RuntimeCapabilityReport> {
    if (this.quarantined) return this.capabilityState.report;
    if (this.process === null && !this.disposed) this.launch();
    return this.probeResult;
  }

  async captureImageAttachmentCapability(): Promise<ImageAttachmentRuntimeSnapshot> {
    await this.probe();
    if (
      this.capabilityState.observedAtMs > 0 &&
      Date.now() - this.capabilityState.observedAtMs > IMAGE_ATTACHMENT_CAPABILITY_MAX_AGE_MS
    )
      await this.refreshCapabilityProbe();
    const state = this.capabilityState;
    return Object.freeze({
      runtimeKind: this.kind,
      available: state.report.available,
      readiness: state.report.readiness,
      runtimeInstanceId: state.runtimeInstanceId,
      readinessRevision: state.readinessRevision,
      catalogRevision: state.catalogRevision,
      modelIds: Object.freeze(state.report.models.map(({ id }) => id)),
      capturedAtMs: state.observedAtMs,
    });
  }

  currentImageAttachmentCapability(): ImageAttachmentRuntimeCurrent {
    const state = this.capabilityState;
    return Object.freeze({
      runtimeKind: this.kind,
      runtimeInstanceId: state.runtimeInstanceId,
      readinessRevision: state.readinessRevision,
      catalogRevision: state.catalogRevision,
    });
  }

  start(
    taskId: string,
    turnId: string,
    input: string,
    workspaceInput: RuntimeWorkspaceSet | string | null,
    model: string,
    toolCatalogSnapshot: ToolCatalogSnapshot,
    preparedContext?: PreparedContext,
    teamMcp?: RuntimeTeamMcpOption,
    // Claude or Codex reasoning effort, depending on the runtime kind.
    effort?: string,
    // How much this Turn may write (issue #37). Decided by the caller from the Task's Access preset
    // and whether a Workspace exists — never defaulted to anything permissive here.
    writeScope?: RuntimeWriteScope,
    skills: readonly RuntimeSkillInput[] = [],
    serializedPayload?: SerializedExecutionPayload,
    preparedImages?: RuntimePreparedImageAttachments,
    promptAgent?: PromptAgent,
    persistentRevision?: string,
    persistentTimeoutMs?: number,
  ): boolean {
    if (this.quarantined) {
      this.onFailure(taskId, turnId, this.unavailableError());
      return false;
    }
    const prepared = preparedContext ?? this.prepareContext?.(taskId, turnId);
    const workspace =
      typeof workspaceInput === 'string' || workspaceInput === null
        ? runtimeWorkspaceSetFromLegacyPath(workspaceInput)
        : workspaceInput;
    const rawContextFragments = (prepared?.fragments ?? []).map(toRuntimeContextFragment);
    // Main may hand us already-sealed payload bytes after its provider-egress gate. In that case
    // the canonical guidance is already inside those bytes and must not be sampled a second time.
    // Compatibility callers without sealed bytes keep synchronous dispatch and use root rules only.
    const contextFragments =
      serializedPayload === undefined
        ? injectPromptGuidance(
            rawContextFragments,
            compilePromptGuidance({
              workspace,
              toolCatalog: toolCatalogSnapshot,
              ...(writeScope === undefined ? {} : { writeScope }),
              ...(promptAgent === undefined ? {} : { agent: promptAgent }),
              skills,
              teamMcpEnabled: teamMcp !== undefined,
            }),
          )
        : rawContextFragments;
    const projectItems = (prepared?.projectItems ?? []).map(toRuntimeProjectContextItem);
    const projectSnapshotDigest = prepared?.projectSnapshotDigest ?? null;
    const payload =
      serializedPayload ??
      serializeCliExecutionPayload({
        kind: this.kind,
        request: input,
        contextFragments,
        projectItems,
        ...(teamMcp === undefined ? {} : { teamGuidance: teamMcp.guidance }),
        skills,
      });
    if (preparedImages === undefined && this.imagePreparationByTurn.has(turnId)) {
      this.onFailure(taskId, turnId, this.imageProtocolError());
      return false;
    }
    if (this.disposed) {
      this.onFailure(taskId, turnId, this.unavailableError());
      return false;
    }
    if (this.process === null) this.launch();
    if (this.process === null) {
      this.onFailure(taskId, turnId, this.unavailableError());
      return false;
    }
    if (
      preparedImages !== undefined &&
      (!this.preparedImageReceipts.has(preparedImages) ||
        this.consumedImageReceipts.has(preparedImages) ||
        this.invalidImageReceipts.has(preparedImages) ||
        preparedImages.runtimeInstanceId !== this.runtimeInstanceId ||
        preparedImages.taskId !== taskId ||
        preparedImages.turnId !== turnId ||
        this.imagePreparationByTurn.get(turnId)?.receipt !== preparedImages)
    ) {
      this.onFailure(taskId, turnId, this.imageProtocolError());
      return false;
    }
    const models = this.capabilityState.report.models;
    if (
      persistentRevision !== undefined &&
      (persistentRevision !== this.persistentRevision() || !persistentAvailable(models, model))
    )
      throw new Error('Stale persistent selection');
    if (
      persistentTimeoutMs !== undefined &&
      (persistentRevision === undefined ||
        !Number.isSafeInteger(persistentTimeoutMs) ||
        persistentTimeoutMs <= 0)
    )
      throw new Error('Invalid persistent timeout');
    const resolvedEffort =
      persistentRevision !== undefined
        ? 'persistent'
        : this.kind === 'codex'
          ? clampCodexEffort(effort ?? '', models, model) || undefined
          : effort;
    if (
      this.kind === 'codex' &&
      !resolvedEffort &&
      model !== 'auto' &&
      models.some((m) => m.id === model && m.defaultEffort === 'persistent')
    )
      throw new Error('No safe ordinary Codex effort');
    const operationId = preparedImages?.operationId ?? randomUUID();
    if (preparedImages !== undefined) {
      this.consumedImageReceipts.add(preparedImages);
      this.imagePreparationByTurn.delete(turnId);
    }
    const startAcceptanceDeadline = new RuntimeStartAcceptanceDeadline(
      RUNTIME_START_ACCEPTANCE_TIMEOUT_MS,
      () => this.failUnacknowledgedStart(taskId, turnId, operationId),
    );
    this.active.set(turnId, {
      awaitingPersistent: persistentRevision !== undefined,
      taskId,
      operationId,
      lastSeq: 0,
      contextFragmentIds: contextFragments.map((fragment) => fragment.id),
      projectItemIds: projectItems.map((item) => item.id),
      projectSnapshotDigest,
      payloadDigest: payload.digest,
      toolCatalogDigest: toolCatalogSnapshot.digest,
      startAcceptanceDeadline,
      startFailed: false,
      teamMcpEnabled: teamMcp !== undefined,
      teamRuntimeProcessBound: false,
      toolControllers: new Map(),
      hostTools: 0,
    });
    startAcceptanceDeadline.start();

    const startPayload = {
      ...this.base(taskId, turnId, operationId, 1),
      input,
      workspace,
      model,
      contextFragments,
      projectItems,
      projectSnapshotDigest,
      payload: Buffer.from(payload.bytes).toString('utf8'),
      payloadDigest: payload.digest,
      skills: [...skills],
      toolCatalogSnapshot,
      // Runtime adapters need the complete sealed guidance. Claude places it in its system prompt;
      // serializeCliExecutionPayload only removes the duplicate from the user payload.
      ...(teamMcp === undefined ? {} : { teamMcp }),
      ...(persistentTimeoutMs === undefined
        ? {}
        : { persistentTotalMs: Math.min(persistentTimeoutMs, RUNTIME_MAX_TOTAL_MS) }),
      ...(resolvedEffort === undefined ? {} : { effort: resolvedEffort }),
      ...(writeScope === undefined ? {} : { writeScope }),
    };
    this.post(
      preparedImages === undefined
        ? { ...startPayload, type: 'start' }
        : {
            ...startPayload,
            type: 'commit_images',
            selectionIdentity: preparedImages.selectionIdentity,
            manifestDigest: preparedImages.manifestDigest,
          },
    );
    return true;
  }

  /**
   * Tells the Turn's adapter that Main runs a tool its CLI called through the MCP bridge, which the
   * adapter cannot see. Returns the function that ends it, or undefined when the Turn is not here.
   */
  hostToolStarted(turnId: string): (() => void) | undefined {
    const active = this.active.get(turnId);
    if (active === undefined) return undefined;
    const change = (by: 1 | -1): void => {
      const before = active.hostTools;
      active.hostTools += by;
      if (this.active.get(turnId) !== active || (before > 0 && active.hostTools > 0)) return;
      this.post({
        ...this.base(active.taskId, turnId, active.operationId, active.lastSeq + 1),
        type: 'host_tools',
        running: active.hostTools > 0,
      });
    };
    change(1);
    return () => change(-1);
  }

  prepareImageAttachments(input: {
    taskId: string;
    turnId: string;
    selectionIdentity: string;
    manifest: readonly RuntimeImageAttachmentManifestEntry[];
    paths: readonly string[];
    manifestDigest: string;
  }): Promise<RuntimePreparedImageAttachments> {
    if (this.disposed || this.quarantined || this.kind !== 'codex')
      return Promise.reject(new Error('Image attachment Runtime is unavailable'));
    if (this.process === null) this.launch();
    if (this.process === null)
      return Promise.reject(new Error('Image attachment Runtime is unavailable'));
    if (this.imagePreparationByTurn.has(input.turnId))
      return Promise.reject(new Error('Image attachment Runtime prepare is already active'));
    const operationId = randomUUID();
    const decodedByteLength = input.manifest.reduce((total, entry) => total + entry.byteLength, 0);
    return new Promise<RuntimePreparedImageAttachments>((resolve, reject) => {
      const timer = setTimeout(() => {
        const waiter = this.imagePrepareWaiters.get(operationId);
        if (waiter === undefined) return;
        this.imagePrepareWaiters.delete(operationId);
        const phase = this.imagePreparationByTurn.get(input.turnId);
        if (phase?.operationId === operationId) {
          this.post({
            ...this.base(input.taskId, input.turnId, operationId, 2),
            type: 'cancel',
          });
          this.invalidateImagePreparationPhase(phase);
        }
        reject(new Error('Image attachment Runtime prepare timed out'));
      }, 20_000);
      this.imagePreparationByTurn.set(input.turnId, {
        taskId: input.taskId,
        turnId: input.turnId,
        operationId,
        state: 'preparing',
      });
      this.imagePrepareWaiters.set(operationId, {
        taskId: input.taskId,
        turnId: input.turnId,
        selectionIdentity: input.selectionIdentity,
        manifestDigest: input.manifestDigest,
        decodedByteLength,
        resolve,
        reject,
        timer,
      });
      this.post({
        ...this.base(input.taskId, input.turnId, operationId, 1),
        type: 'prepare_images',
        selectionIdentity: input.selectionIdentity,
        manifest: input.manifest.map((entry) => ({ ...entry })),
        paths: [...input.paths],
        manifestDigest: input.manifestDigest,
      });
    });
  }

  cancel(taskId: string, turnId: string): Promise<RuntimeStopReceipt> {
    if (this.quarantined)
      return Promise.reject(new Error('Runtime process tree stop could not be confirmed'));
    const existing = this.cancelWaiters.get(turnId);
    if (existing !== undefined) {
      if (existing.taskId !== taskId)
        return Promise.reject(new Error('Runtime stop Task identity mismatch'));
      return this.joinCancelWaiter(existing);
    }
    const imagePhase = this.imagePreparationByTurn.get(turnId);
    if (imagePhase !== undefined) {
      const waiter = this.imagePrepareWaiters.get(imagePhase.operationId);
      if (waiter !== undefined) {
        clearTimeout(waiter.timer);
        this.imagePrepareWaiters.delete(imagePhase.operationId);
        waiter.reject(new Error('Image attachment Runtime prepare was canceled'));
      }
      this.invalidateImagePreparationPhase(imagePhase);
      this.post({
        ...this.base(taskId, turnId, imagePhase.operationId, 2),
        type: 'cancel',
      });
      return this.waitForCancelConfirmation(taskId, turnId, imagePhase.operationId);
    }
    const active = this.active.get(turnId);
    if (active === undefined)
      return Promise.resolve({
        turnId,
        forced: false,
        stoppedAt: new Date().toISOString(),
      });
    active.startAcceptanceDeadline.stop();
    for (const controller of active.toolControllers.values()) controller.abort();
    this.post({
      ...this.base(taskId, turnId, active.operationId, active.lastSeq + 1),
      type: 'cancel',
    });
    return this.waitForCancelConfirmation(taskId, turnId, active.operationId);
  }

  private joinCancelWaiter(existing: CancelWaiter): Promise<RuntimeStopReceipt> {
    return new Promise<RuntimeStopReceipt>((resolve, reject) => {
      const originalResolve = existing.resolve;
      const originalReject = existing.reject;
      existing.resolve = (receipt) => {
        originalResolve(receipt);
        resolve(receipt);
      };
      existing.reject = (error) => {
        originalReject(error);
        reject(error);
      };
    });
  }

  private waitForCancelConfirmation(
    taskId: string,
    turnId: string,
    operationId: string,
  ): Promise<RuntimeStopReceipt> {
    return new Promise<RuntimeStopReceipt>((resolve, reject) => {
      const timeoutMs = runtimeStopConfirmationTimeoutMs(this.kind);
      const timer = setTimeout(() => {
        const current = this.cancelWaiters.get(turnId);
        if (current === undefined) return;
        this.restartHostAfterUnconfirmedStop(
          new Error(`Runtime stop was not confirmed within ${timeoutMs / 1_000} seconds`),
        );
      }, timeoutMs);
      this.cancelWaiters.set(turnId, { taskId, operationId, resolve, reject, timer });
    });
  }

  /** Wait until the adapter confirms that the CLI process tree for this turn has exited. */
  waitForTurnExit(turnId: string, timeoutMs = 30_000): Promise<void> {
    const recent = this.recentExits.get(turnId);
    if (recent !== undefined) {
      clearTimeout(recent);
      this.recentExits.delete(turnId);
      return Promise.resolve();
    }
    const existing = this.exitWaiters.get(turnId);
    if (existing !== undefined)
      return Promise.reject(new Error(`Already waiting for runtime exit: ${turnId}`));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.exitWaiters.delete(turnId);
        reject(new Error('Runtime process tree exit was not confirmed within 30 seconds'));
      }, timeoutMs);
      this.exitWaiters.set(turnId, { resolve, reject, timer });
    });
  }

  dispose(): void {
    this.disposed = true;
    this.invalidateCapabilityState();
    const unavailable = { available: false, readiness: 'unavailable' as const, models: [] };
    this.resolveProbe?.(unavailable);
    this.resolveProbe = null;
    this.expectedProbeOperationId = null;
    for (const active of this.active.values()) {
      active.startAcceptanceDeadline.stop();
      for (const controller of active.toolControllers.values()) controller.abort();
    }
    this.active.clear();
    for (const waiter of this.cancelWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Runtime Host was disposed before process stop confirmation'));
    }
    this.cancelWaiters.clear();
    this.rejectExitWaiters(new Error('Runtime Host was disposed before process exit confirmation'));
    for (const timer of this.recentExits.values()) clearTimeout(timer);
    this.recentExits.clear();
    this.rejectAllImagePrepareWaiters(new Error('Runtime Host was disposed'));
    this.invalidateAllImagePreparationPhases();
    this.process?.kill();
    this.process = null;
  }

  private launch(): void {
    if (this.quarantined) return;
    this.runtimeInstanceId = randomUUID();
    const instanceId = this.runtimeInstanceId;
    this.invalidateCapabilityState(instanceId);
    this.probeResult = new Promise<RuntimeCapabilityReport>((resolve) => {
      this.resolveProbe = resolve;
      this.expectedProbeOperationId = 'hello';
      setTimeout(
        () => {
          if (this.resolveProbe === resolve) {
            this.resolveProbe = null;
            this.expectedProbeOperationId = null;
            const report = { available: false, readiness: 'unavailable' as const, models: [] };
            this.recordCapabilityState(instanceId, report);
            resolve(report);
          }
        },
        this.kind === 'grok' ? GROK_HOST_HELLO_TIMEOUT_MS : RUNTIME_HOST_HELLO_TIMEOUT_MS,
      );
    });
    let child: UtilityProcess;
    try {
      child = utilityProcess.fork(
        join(__dirname, 'runtime-host.js'),
        [
          '--runtime-instance-id',
          instanceId,
          '--runtime-kind',
          this.kind,
          '--codex-isolation-root',
          this.codexIsolationRoot,
          ...(this.kind === 'codex' ? codexCommands : []),
        ],
        {
          serviceName:
            this.kind === 'claude'
              ? 'Sprint Coder Runtime Host (Claude)'
              : this.kind === 'grok'
                ? 'Sprint Coder Runtime Host (Grok)'
                : 'Sprint Coder Runtime Host',
          stdio: 'ignore',
        },
      );
    } catch {
      const report = { available: false, readiness: 'unavailable' as const, models: [] };
      this.recordCapabilityState(instanceId, report);
      this.resolveProbe?.(report);
      this.resolveProbe = null;
      this.expectedProbeOperationId = null;
      this.process = null;
      return;
    }
    this.process = child;
    this.spawnReady = new Promise<void>((resolve) =>
      child.once('spawn', () => {
        child.postMessage({ ...this.base('', '', 'hello', 1), type: 'hello' });
        resolve();
      }),
    );
    child.on('message', (message: unknown) => this.receive(instanceId, message));
    child.on('exit', () => this.handleExit(instanceId));
  }

  private receive(instanceId: string, raw: unknown): void {
    if (
      this.disposed ||
      this.quarantined ||
      instanceId !== this.runtimeInstanceId ||
      !isRuntimeToMainEnvelope(raw) ||
      raw.runtimeInstanceId !== this.runtimeInstanceId
    )
      return;
    // Stop uncertainty belongs to the host, even if cancellation or an earlier failure has
    // already terminalized the Turn. Publish the barrier before notifying Main's failure path.
    if (raw.type === 'error' && raw.error.code === 'RUNTIME_STOP_UNCONFIRMED') {
      const active = this.active.get(raw.turnId);
      if (
        active !== undefined &&
        (active.taskId !== raw.taskId || active.operationId !== raw.operationId)
      )
        return;
      const failures = [...this.active.entries()];
      this.quarantined = true;
      this.invalidateCapabilityState();
      this.resolveProbe?.(this.capabilityState.report);
      this.resolveProbe = null;
      this.expectedProbeOperationId = null;
      this.probeResult = Promise.resolve(this.capabilityState.report);
      for (const turn of this.active.values()) {
        turn.startFailed = true;
        turn.startAcceptanceDeadline.stop();
        for (const controller of turn.toolControllers.values()) controller.abort();
      }
      const error = new Error('Runtime process tree stop could not be confirmed');
      for (const waiter of this.cancelWaiters.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
      this.cancelWaiters.clear();
      this.rejectExitWaiters(error);
      this.rejectAllImagePrepareWaiters(error);
      this.invalidateAllImagePreparationPhases();
      for (const [turnId, turn] of failures) {
        if (turnId === raw.turnId) continue;
        this.onFailure(turn.taskId, turnId, raw.error);
      }
      this.onFailure(raw.taskId, raw.turnId, raw.error, raw.diagnostic);
      return;
    }
    if (raw.type === 'hello') {
      if (this.resolveProbe === null || raw.operationId !== this.expectedProbeOperationId) return;
      const detected =
        this.kind === 'claude'
          ? {
              available: raw.claudeAvailable,
              readiness: raw.claudeReadiness,
              models: raw.claudeModels,
              ...(raw.claudeCli === undefined ? {} : { cli: raw.claudeCli }),
            }
          : this.kind === 'grok'
            ? {
                available: raw.grokAvailable ?? false,
                readiness: raw.grokReadiness ?? 'unavailable',
                models: raw.grokModels ?? [],
                ...(raw.grokCli === undefined ? {} : { cli: raw.grokCli }),
              }
            : {
                available: raw.codexAvailable,
                readiness: raw.codexReadiness,
                models: raw.codexModels,
                ...(raw.codexCli === undefined ? {} : { cli: raw.codexCli }),
              };
      const report: RuntimeCapabilityReport =
        !detected.available &&
        detected.readiness === 'unavailable' &&
        (this.kind !== 'grok' || raw.grokAvailable === false)
          ? { ...detected, cliNotDetected: true }
          : detected;
      this.recordCapabilityState(instanceId, report);
      // The probe CLI answered but its exit was not confirmed (issue #581). The answer stands;
      // the Runtime Host keeps that probe's isolation until it can confirm the stop.
      if (this.kind === 'grok' && raw.grokProbeStopUnconfirmed === true)
        secureLogger.warn(
          'Grok CLI capability probe exit was not confirmed',
          { readiness: report.readiness },
          { event: 'runtime.probe.stop_unconfirmed', runtime: 'grok', status: report.readiness },
        );
      this.resolveProbe?.(report);
      this.resolveProbe = null;
      this.expectedProbeOperationId = null;
      return;
    }
    // An adapter error may have already removed the active turn, but its later exit envelope is
    // still the process-tree confirmation awaited by Team cleanup.
    if (raw.type === 'exit') this.markTurnExited(raw.turnId);
    if (raw.type === 'images_prepared' || raw.type === 'images_prepare_failed') {
      const waiter = this.imagePrepareWaiters.get(raw.operationId);
      const phase = this.imagePreparationByTurn.get(raw.turnId);
      if (waiter === undefined) {
        if (raw.type === 'images_prepare_failed' && phase?.operationId === raw.operationId)
          this.invalidateImagePreparationPhase(phase);
        return;
      }
      clearTimeout(waiter.timer);
      this.imagePrepareWaiters.delete(raw.operationId);
      if (raw.type === 'images_prepare_failed') {
        if (phase?.operationId === raw.operationId) this.invalidateImagePreparationPhase(phase);
        waiter.reject(new Error(raw.error.userMessage));
        return;
      }
      if (
        raw.taskId !== waiter.taskId ||
        raw.turnId !== waiter.turnId ||
        raw.selectionIdentity !== waiter.selectionIdentity ||
        raw.manifestDigest !== waiter.manifestDigest ||
        raw.decodedByteLength !== waiter.decodedByteLength
      ) {
        this.post({
          ...this.base(waiter.taskId, waiter.turnId, raw.operationId, 2),
          type: 'cancel',
        });
        if (phase?.operationId === raw.operationId) this.invalidateImagePreparationPhase(phase);
        waiter.reject(new Error('Image attachment Runtime prepare response mismatch'));
        return;
      }
      const receipt = Object.freeze({
        runtimeInstanceId: raw.runtimeInstanceId,
        taskId: raw.taskId,
        turnId: raw.turnId,
        operationId: raw.operationId,
        selectionIdentity: raw.selectionIdentity,
        manifestDigest: raw.manifestDigest,
        decodedByteLength: raw.decodedByteLength,
      });
      this.preparedImageReceipts.add(receipt);
      if (phase?.operationId !== raw.operationId) {
        this.post({
          ...this.base(waiter.taskId, waiter.turnId, raw.operationId, 2),
          type: 'cancel',
        });
        this.invalidImageReceipts.add(receipt);
        waiter.reject(new Error('Image attachment Runtime prepare phase mismatch'));
        return;
      }
      phase.state = 'prepared';
      phase.receipt = receipt;
      waiter.resolve(receipt);
      return;
    }
    if (raw.type === 'stopped') {
      const waiter = this.cancelWaiters.get(raw.turnId);
      if (
        waiter !== undefined &&
        waiter.taskId === raw.taskId &&
        waiter.operationId === raw.operationId
      ) {
        // This fast path also handles image preparation and bypasses normal sequence checks.
        // Only attach evidence for a fresh stop of the accepted, still active CLI operation.
        const current = this.active.get(raw.turnId);
        const confirmed =
          this.kind === 'codex' &&
          current?.persistentAccepted === true &&
          !current.startFailed &&
          current.taskId === raw.taskId &&
          current.operationId === raw.operationId &&
          raw.seq > current.lastSeq;
        this.finishCancel(raw.turnId, raw.forced, confirmed);
        return;
      }
    }
    const active = this.active.get(raw.turnId);
    if (
      active === undefined ||
      active.taskId !== raw.taskId ||
      active.operationId !== raw.operationId ||
      raw.seq <= active.lastSeq
    )
      return;
    active.lastSeq = raw.seq;
    if (active.startFailed && raw.type !== 'stopped' && raw.type !== 'error' && raw.type !== 'exit')
      return;
    if (raw.type === 'runtime_process') {
      if (
        !active.teamMcpEnabled ||
        this.bindTeamRuntimeProcess?.(raw.taskId, raw.turnId, raw.processIdentity) !== true
      ) {
        active.startFailed = true;
        active.startAcceptanceDeadline.stop();
        void this.cancel(raw.taskId, raw.turnId).catch(() => undefined);
        this.onFailure(raw.taskId, raw.turnId, {
          code: 'RUNTIME_PROTOCOL_ERROR',
          userMessage: 'Team runtimeのprocess identityを確認できません。',
          retryable: false,
        });
      } else active.teamRuntimeProcessBound = true;
    } else if (raw.type === 'tool_request') {
      if (
        raw.request.catalogDigest !== active.toolCatalogDigest ||
        this.onToolRequest === undefined
      ) {
        this.post({
          ...this.base(raw.taskId, raw.turnId, raw.operationId, raw.seq + 1),
          type: 'tool_result',
          callId: raw.request.callId,
          success: false,
          output: { code: 'TOOL_PROTOCOL_ERROR', message: 'Tool request was not accepted.' },
        });
        return;
      }
      const controller = new AbortController();
      if (active.toolControllers.has(raw.request.callId)) return;
      active.toolControllers.set(raw.request.callId, controller);
      void this.onToolRequest(raw.taskId, raw.turnId, raw.request, controller.signal)
        .then((output) => {
          if (this.active.get(raw.turnId) !== active) return;
          // The runtime drops a larger result unread, and the call would wait for its whole
          // deadline; it is told the result was too large instead.
          const fits = runtimeToolResultFits(output);
          this.post({
            ...this.base(raw.taskId, raw.turnId, raw.operationId, raw.seq + 1),
            type: 'tool_result',
            callId: raw.request.callId,
            success: fits,
            output: fits
              ? output
              : {
                  code: 'TOOL_RESULT_TOO_LARGE',
                  message: 'The tool result was too large to return.',
                },
          });
          if (fits) toolResultDelivered(output);
        })
        .catch((error: unknown) => {
          if (this.active.get(raw.turnId) !== active) return;
          this.post({
            ...this.base(raw.taskId, raw.turnId, raw.operationId, raw.seq + 1),
            type: 'tool_result',
            callId: raw.request.callId,
            success: false,
            output: {
              code: 'TOOL_EXECUTION_FAILED',
              message: error instanceof Error ? error.message.slice(0, 2_000) : 'Tool failed.',
            },
          });
        })
        .finally(() => active.toolControllers.delete(raw.request.callId));
    } else if (raw.type === 'tool_cancel') {
      active.toolControllers
        .get(raw.callId)
        ?.abort(new Error('Runtime canceled managed tool call'));
    } else if (raw.type === 'event') {
      if (raw.event.type === 'persistent_accepted') {
        if (!active.awaitingPersistent || this.cancelWaiters.has(raw.turnId)) return;
        active.awaitingPersistent = false;
        active.persistentAccepted = true;
      }
      if (raw.event.type === 'completed') {
        active.awaitingPersistent = false;
        active.persistentAccepted = false;
      }
      this.onEvent(raw.taskId, raw.turnId, raw.event);
    } else if (raw.type === 'started') {
      if (active.teamMcpEnabled && !active.teamRuntimeProcessBound) {
        active.startFailed = true;
        active.startAcceptanceDeadline.stop();
        void this.cancel(raw.taskId, raw.turnId).catch(() => undefined);
        this.onFailure(raw.taskId, raw.turnId, {
          code: 'RUNTIME_PROTOCOL_ERROR',
          userMessage: 'Team runtimeのprocess identity受理前に実行が開始されました。',
          retryable: false,
        });
        return;
      }
      active.startAcceptanceDeadline.accept();
      if (
        !sameIds(active.contextFragmentIds, raw.acceptedContextFragmentIds) ||
        !sameIds(active.projectItemIds, raw.acceptedProjectItemIds) ||
        active.projectSnapshotDigest !== raw.acceptedProjectSnapshotDigest ||
        active.payloadDigest !== raw.acceptedPayloadDigest
      ) {
        active.persistentAccepted = false; // Protocol cleanup is not an explicit Stop.
        void this.cancel(raw.taskId, raw.turnId).catch(() => undefined);
        this.onFailure(raw.taskId, raw.turnId, {
          code: 'RUNTIME_PROTOCOL_ERROR',
          userMessage: 'Runtime Hostのcontext受理応答が一致しません。',
          retryable: false,
        });
        return;
      }
      try {
        this.onContextAccepted?.(
          raw.taskId,
          raw.turnId,
          raw.acceptedContextFragmentIds,
          raw.acceptedProjectItemIds,
          raw.acceptedProjectSnapshotDigest,
          raw.acceptedPayloadDigest,
        );
      } catch {
        active.persistentAccepted = false; // Failure cleanup cannot confirm an explicit Stop.
        void this.cancel(raw.taskId, raw.turnId).catch(() => undefined);
        this.onFailure(raw.taskId, raw.turnId, {
          code: 'RUNTIME_FAILED',
          userMessage: 'Runtime contextの受理記録に失敗しました。',
          retryable: true,
        });
      }
    } else if (raw.type === 'stopped') {
      this.finishCancel(raw.turnId, raw.forced);
    } else if (raw.type === 'error') {
      active.startAcceptanceDeadline.stop();
      for (const controller of active.toolControllers.values()) controller.abort();
      const alreadyFailed = active.startFailed;
      if (this.kind !== 'grok' && raw.rejection === undefined) {
        // An error describes the Turn, not the process tree. Retain ownership until stopped/exit.
        active.startFailed = true;
        void this.cancel(raw.taskId, raw.turnId).catch(() => undefined);
      } else this.active.delete(raw.turnId);
      if (!alreadyFailed)
        this.onFailure(
          raw.taskId,
          raw.turnId,
          raw.error,
          raw.diagnostic ??
            (raw.rejection === undefined
              ? undefined
              : runtimeStartFailureDiagnostic(
                  this.kind,
                  raw.rejection.reasonCode,
                  0,
                  active.teamMcpEnabled,
                )),
        );
    } else if (raw.type === 'exit') {
      active.startAcceptanceDeadline.stop();
      if (raw.canceled) {
        // Codex emits a canceled exit only after confirmed process cleanup. It can
        // precede stopped. Active identity and sequence were checked above.
        const waiter = this.cancelWaiters.get(raw.turnId);
        const confirmed =
          this.kind === 'codex' &&
          active.persistentAccepted === true &&
          !active.startFailed &&
          waiter?.taskId === raw.taskId &&
          waiter.operationId === raw.operationId;
        this.finishCancel(raw.turnId, false, confirmed);
      } else {
        this.active.delete(raw.turnId);
        if (raw.code !== 0 && !active.startFailed)
          this.onFailure(raw.taskId, raw.turnId, {
            code: 'RUNTIME_FAILED',
            userMessage:
              this.kind === 'claude'
                ? 'Claude runtimeが異常終了しました。'
                : this.kind === 'grok'
                  ? 'Grok runtimeが異常終了しました。'
                  : 'Codex runtimeが異常終了しました。',
            retryable: true,
          });
      }
    }
  }

  private finishCancel(turnId: string, forced: boolean, confirmedPersistent = false): void {
    this.active.get(turnId)?.startAcceptanceDeadline.stop();
    this.active.delete(turnId);
    const waiter = this.cancelWaiters.get(turnId);
    if (waiter === undefined) return;
    clearTimeout(waiter.timer);
    this.cancelWaiters.delete(turnId);
    if (forced) {
      const error = new Error('Runtime process tree stop could not be confirmed');
      waiter.reject(error);
      this.restartHostAfterUnconfirmedStop(error);
      return;
    }
    waiter.resolve({
      turnId,
      forced: false,
      stoppedAt: new Date().toISOString(),
      ...(confirmedPersistent
        ? { persistentStop: { taskId: waiter.taskId, operationId: waiter.operationId } }
        : {}),
    });
  }

  private handleExit(instanceId: string): void {
    if (instanceId !== this.runtimeInstanceId) return;
    const report = { available: false, readiness: 'unavailable' as const, models: [] };
    this.recordCapabilityState(instanceId, report);
    this.resolveProbe?.(report);
    this.resolveProbe = null;
    this.expectedProbeOperationId = null;
    this.process = null;
    this.rejectAllImagePrepareWaiters(new Error('Runtime Host exited during image prepare'));
    this.invalidateAllImagePreparationPhases();
    const failures = [...this.active.entries()];
    for (const active of this.active.values()) {
      active.startAcceptanceDeadline.stop();
      for (const controller of active.toolControllers.values()) controller.abort();
    }
    this.active.clear();
    for (const [turnId, waiter] of this.cancelWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Runtime Host exited before stop confirmation'));
      this.cancelWaiters.delete(turnId);
    }
    this.rejectExitWaiters(new Error('Runtime Host exited before process exit confirmation'));
    for (const [turnId, active] of failures)
      if (!active.startFailed)
        this.onFailure(active.taskId, turnId, {
          code: 'RUNTIME_FAILED',
          userMessage: 'Runtime Hostが終了しました。',
          retryable: true,
        });
  }

  private markTurnExited(turnId: string): void {
    const waiter = this.exitWaiters.get(turnId);
    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
      this.exitWaiters.delete(turnId);
      waiter.resolve();
      return;
    }
    const timer = setTimeout(() => this.recentExits.delete(turnId), 60_000);
    timer.unref();
    this.recentExits.set(turnId, timer);
  }

  private rejectExitWaiters(error: Error): void {
    for (const waiter of this.exitWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.exitWaiters.clear();
  }

  private recordCapabilityState(runtimeInstanceId: string, report: RuntimeCapabilityReport): void {
    this.capabilityState = Object.freeze({
      report: Object.freeze({ ...report, models: Object.freeze([...report.models]) }),
      runtimeInstanceId,
      readinessRevision: this.capabilityState.readinessRevision + 1,
      catalogRevision: runtimeCapabilityCatalogRevision(report.models),
      observedAtMs: Date.now(),
    });
  }

  private invalidateCapabilityState(runtimeInstanceId = this.runtimeInstanceId): void {
    this.recordCapabilityState(runtimeInstanceId, {
      available: false,
      readiness: 'unavailable',
      models: [],
    });
  }

  /** Re-sends hello so the Runtime Host detects its CLI again without an app restart. Joins a
   * probe already in flight, and stays unavailable while this host is quarantined. */
  refreshCapabilityProbe(): Promise<RuntimeCapabilityReport> {
    if (this.disposed || this.quarantined)
      return Promise.resolve({ available: false, readiness: 'unavailable', models: [] });
    if (this.process === null) return this.probe();
    if (this.resolveProbe !== null) return this.probeResult;
    const instanceId = this.runtimeInstanceId;
    const operationId = `capability-refresh:${randomUUID()}`;
    this.probeResult = new Promise<RuntimeCapabilityReport>((resolve) => {
      this.resolveProbe = resolve;
      this.expectedProbeOperationId = operationId;
      setTimeout(
        () => {
          if (this.resolveProbe !== resolve) return;
          this.resolveProbe = null;
          this.expectedProbeOperationId = null;
          const report = { available: false, readiness: 'unavailable' as const, models: [] };
          this.recordCapabilityState(instanceId, report);
          resolve(report);
        },
        this.kind === 'grok' ? GROK_HOST_HELLO_TIMEOUT_MS : RUNTIME_HOST_HELLO_TIMEOUT_MS,
      );
    });
    this.post({ ...this.base('', '', operationId, 1), type: 'hello' });
    return this.probeResult;
  }

  private restartHostAfterUnconfirmedStop(error: Error): void {
    const child = this.process;
    this.process = null;
    this.rejectAllImagePrepareWaiters(error);
    this.invalidateAllImagePreparationPhases();
    if (this.resolveProbe !== null) {
      const report = { available: false, readiness: 'unavailable' as const, models: [] };
      this.recordCapabilityState(this.runtimeInstanceId, report);
      this.resolveProbe(report);
      this.resolveProbe = null;
      this.expectedProbeOperationId = null;
    }
    const failures = [...this.active.entries()];
    for (const active of this.active.values()) {
      active.startAcceptanceDeadline.stop();
      for (const controller of active.toolControllers.values()) controller.abort();
    }
    this.active.clear();
    for (const [turnId, waiter] of this.cancelWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
      this.cancelWaiters.delete(turnId);
    }
    child?.kill();
    for (const [turnId, active] of failures)
      if (!active.startFailed)
        this.onFailure(active.taskId, turnId, {
          code: 'RUNTIME_FAILED',
          userMessage: '停止を確認できなかったためRuntime Hostを再起動しました。',
          retryable: true,
        });
    if (!this.disposed) this.launch();
  }

  private failUnacknowledgedStart(taskId: string, turnId: string, operationId: string): void {
    const active = this.active.get(turnId);
    if (active === undefined || active.operationId !== operationId) return;
    active.startFailed = true;
    // Reuse the normal stop receipt watchdog. If the host discarded `start`, it still answers this
    // valid cancel; if the host itself is wedged, cancel() restarts it after its bounded timeout so an
    // already-spawned CLI process cannot become untracked.
    void this.cancel(taskId, turnId).catch(() => undefined);
    this.onFailure(
      taskId,
      turnId,
      {
        code: 'RUNTIME_PROTOCOL_ERROR',
        userMessage:
          'Runtime HostがTurnの開始を15秒以内に受理しませんでした。アプリを再起動してから再試行してください。',
        retryable: true,
      },
      runtimeStartFailureDiagnostic(
        this.kind,
        'runtime_start_timeout',
        RUNTIME_START_ACCEPTANCE_TIMEOUT_MS,
        active.teamMcpEnabled,
      ),
    );
  }

  private post(message: MainToRuntimeEnvelope): void {
    const child = this.process;
    void this.spawnReady.then(() => {
      if (this.quarantined) return;
      if (child !== null && child === this.process) child.postMessage(message);
    });
  }

  private base(
    taskId: string,
    turnId: string,
    operationId: string,
    seq: number,
  ): Omit<MainToRuntimeEnvelope, 'type'> {
    return {
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      runtimeInstanceId: this.runtimeInstanceId,
      taskId,
      turnId,
      seq,
      operationId,
    };
  }

  private unavailableError(): PublicError {
    return {
      code: 'RUNTIME_UNAVAILABLE',
      userMessage:
        this.kind === 'claude'
          ? 'Claude runtimeを利用できません。'
          : this.kind === 'grok'
            ? 'Grok runtimeを利用できません。'
            : 'Codex runtimeを利用できません。',
      retryable: false,
    };
  }

  private imageProtocolError(): PublicError {
    return {
      code: 'RUNTIME_PROTOCOL_ERROR',
      userMessage: '画像添付のRuntime準備情報が一致しません。',
      retryable: true,
    };
  }

  private rejectAllImagePrepareWaiters(error: Error): void {
    for (const waiter of this.imagePrepareWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.imagePrepareWaiters.clear();
  }

  private invalidateImagePreparationPhase(phase: ImagePreparationPhase): void {
    if (phase.receipt !== undefined) this.invalidImageReceipts.add(phase.receipt);
    if (this.imagePreparationByTurn.get(phase.turnId) === phase)
      this.imagePreparationByTurn.delete(phase.turnId);
  }

  private invalidateAllImagePreparationPhases(): void {
    for (const phase of this.imagePreparationByTurn.values())
      if (phase.receipt !== undefined) this.invalidImageReceipts.add(phase.receipt);
    this.imagePreparationByTurn.clear();
  }
}

function runtimeStartFailureDiagnostic(
  runtimeKind: RuntimeKind,
  reasonCode: RuntimeProtocolFailureReasonCode,
  elapsedMs: number,
  teamMcpEnabled: boolean,
): RuntimeFailureDiagnostic {
  return {
    version: 1,
    diagnosticId: randomUUID(),
    runtimeKind,
    failureStage: 'protocol_error',
    elapsedMs,
    appVersion: 'unknown',
    cliVersion: null,
    teamMcp: {
      enabled: teamMcpEnabled,
      status: teamMcpEnabled ? 'configured' : 'not_configured',
    },
    lastRecognizedNotification: null,
    lastReceivedNotification: null,
    unsupportedNotificationCount: 0,
    stderrObserved: false,
    stderrTruncated: false,
    recordedAt: new Date().toISOString(),
    reasonCode,
  };
}

export function toRuntimeContextFragment(
  fragment: PreparedContext['fragments'][number],
): RuntimeContextFragment {
  const authority =
    fragment.source === 'system'
      ? 'system'
      : fragment.source === 'goal' ||
          (fragment.source === 'skill' && fragment.trust === 'user') ||
          (fragment.source === 'history' && fragment.trust === 'user')
        ? 'user'
        : 'none';
  return {
    id: fragment.id,
    source: fragment.source,
    trust: fragment.trust,
    authority,
    content: fragment.content,
  };
}

function toRuntimeProjectContextItem(
  item: PreparedContext['projectItems'][number],
): RuntimeProjectContextItem {
  return {
    id: item.id,
    kind: item.kind,
    authority: item.authority,
    localOnly: item.localOnly,
    sealedDigest: item.sealedDigest,
    content: item.content,
  };
}

function sameIds(expected: readonly string[], actual: readonly string[]): boolean {
  return expected.length === actual.length && expected.every((id, index) => id === actual[index]);
}
