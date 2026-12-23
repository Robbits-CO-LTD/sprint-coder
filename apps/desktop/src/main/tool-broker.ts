import {
  type ToolCatalogSnapshot,
  type ToolExecutionContext,
  type ToolId,
  type ToolImplementation,
  type ToolExecutionControl,
  type ToolRegistry,
  type ToolCatalogEntry,
  type ToolResourceClaim,
  describeToolSchemaMismatches,
  toolValueMatchesSchema,
} from '@sprint-coder/domain';
import { secureLogger } from './secure-logger';

export type BackgroundToolCompletionState = 'succeeded' | 'failed' | 'canceled';
type MainToolExecutionControl = ToolExecutionControl &
  Readonly<{
    onBackgroundCompletion?: (completion: Promise<BackgroundToolCompletionState>) => void;
    checkProjectSettings?: () => boolean;
  }>;
type MainToolImplementation = Omit<ToolImplementation, 'execute'> &
  Readonly<{
    execute: (
      input: unknown,
      context: ToolExecutionContext,
      control: MainToolExecutionControl,
    ) => Promise<unknown> | unknown;
  }>;

export type ToolDispatchRequest = {
  taskId: string;
  turnId: string;
  callId: string;
  providerName: string;
  input: unknown;
  signal?: AbortSignal;
  /** Handed to authorization as `ToolAuthorizationControl.onApprovalWait`. */
  onApprovalWait?: ApprovalWaitObserver;
  /** Host-owned runtime identity; separates delivery order without changing Turn authority. */
  resultOrderScope?: object;
  /** Display only. Never part of authorization, the audit facts or the Tool input. */
  onProgress?: (
    state: 'requested' | 'starting' | 'running' | 'finished',
    kind: ToolCatalogEntry['kind'],
  ) => void;
};

/**
 * Host-only (issue #573). Called when a call starts waiting on the user's Approval Card; the
 * function it returns is called once that wait ends, however it ends. A Team Worker's watchdog
 * stops its idle clock in between, since that time is the user's, not the Worker's.
 */
export type ApprovalWaitObserver = () => () => void;

type ToolDispatchResultConsumer = (result: unknown) => Promise<unknown> | unknown;

export type ToolAuthorizationRequest = Readonly<{
  context: ToolExecutionContext;
  callId: string;
  entry: ToolCatalogEntry;
  input: unknown;
}>;
/**
 * Host-only control for one authorization. It is kept apart from the request on purpose: the
 * request is what approval facts, digests and audit records are built from, and an AbortSignal has
 * no place in any of them.
 */
export type ToolAuthorizationControl = Readonly<{
  signal?: AbortSignal;
  onApprovalWait?: ApprovalWaitObserver;
}>;
export type ToolAuthorizationDecision = Readonly<{
  decision: 'allow' | 'deny' | 'approval_required';
  reason: string;
  beforeExecute?: () => boolean;
  /** Idempotent check of mutable project rules after the approval card or resource queue. */
  checkProjectSettings?: () => boolean;
  approvalDecision?: 'allow_once' | 'allow_task' | 'deny';
  userInputSelection?: number;
  /** See `ToolExecutionControl.desktopControlExpectedWindowOwner`. */
  desktopControlExpectedWindowOwner?: string;
  /** See `ToolExecutionControl.desktopControlAuthority`. */
  desktopControlAuthority?: 'access_preset_full';
  /** See `ToolExecutionControl.desktopControlAuthorityValid`. */
  desktopControlAuthorityValid?: () => boolean;
  /** See `ToolExecutionControl.commandAuthority`. */
  commandAuthority?: 'auto_review';
  /** See `ToolExecutionControl.commandAuthorityValid`. */
  commandAuthorityValid?: () => boolean;
  /** Names of Git settings that appeared during the work, told with the refusal they caused. */
  newGitSettings?: readonly string[];
}>;
export type ToolAuthorizer = (
  request: ToolAuthorizationRequest,
  control?: ToolAuthorizationControl,
) => Promise<ToolAuthorizationDecision> | ToolAuthorizationDecision;

export const managedToolCallStates = [
  'requested',
  'prepared',
  'awaiting_approval',
  'queued',
  'running',
  'backgrounded',
  'succeeded',
  'failed',
  'denied',
  'canceled',
] as const;
export type ManagedToolCallState = (typeof managedToolCallStates)[number];
export type ManagedToolLifecycleEvent = Readonly<{
  taskId: string;
  turnId: string;
  callId: string;
  ordinal: number;
  providerName: string;
  catalogDigest: string;
  state: ManagedToolCallState;
  occurredAt: string;
}>;

export class ToolAuthorizationDeniedError extends Error {
  constructor(readonly authorization: ToolAuthorizationDecision) {
    super(
      `Tool authorization ${authorization.decision}: ${describeToolDenial(authorization.reason, authorization.newGitSettings)}`,
    );
    this.name = 'ToolAuthorizationDeniedError';
  }
}

/** The card (or question) was closed by the clock because the person did not answer in time. */
export const APPROVAL_UNANSWERED = 'approval_unanswered';
export const USER_CHOICE_UNANSWERED = 'user_choice_unanswered';

const NOT_ANSWERED =
  "The call was NOT run. It waited on the user's approval card, and the card was withdrawn before the user answered: the Turn ended, or the call was canceled, while it still waited. The user neither allowed nor refused it. Do not report it as run or as failed; say it was not run because no approval was given, and ask again if it is still needed.";

const REVIEW_FAILED =
  'AI の審査ができませんでした。サンドボックスの中で続けるか、別の作業を進めてください。';
/** 自動モードの断り。止まる理由ではなく、次にどう進むかを作業中の AI へ伝える。 */
const AUTO_DENIALS: Readonly<Record<string, string>> = {
  command_redirect_publish:
    '利用者の発言の中に、この公開や送信を頼む言葉を確かめられませんでした。手元で済む所まで進め、最後の報告に書いてください。利用者に頼むつもりがあるなら、「はい」ではなく「push して」「example.com に送って」のように、操作と送り先を書いてもらってください。',
  command_redirect_destination:
    '利用者が決めた送信先だと確かめられませんでした。作業の途中で増えたか変わった送信先は、次の依頼でも、利用者が名前を書くまで使えません。変えたのなら元に戻してください。新しい送信先が要るなら、「owner/repo に push して」のように書いてもらうよう、最後の報告で利用者に伝えてください。GitHub に新しいリポジトリを作ってから push する時は、gh repo create owner/name の形で作ってください。gh なら、--repo owner/repo で利用者のリポジトリを指せば、途中で足した remote は関係しません。',
  command_redirect_destructive:
    '作業フォルダーの外を消す操作や、取り消せない操作で、利用者がそれを頼んだ事を確かめられませんでした。消さずに済む方法で進めてください。',
  command_redirect_system_setting:
    'OS や利用者全体の設定を変える操作です。作業フォルダー内の設定で済ませてください。',
  command_redirect_credential: '認証情報に触れる操作です。値を使わない方法で進めてください。',
  command_redirect_unclear:
    '何が起きるか確かめられません。中身を 1 つずつの普通のコマンドに分けてください。ファイルや Git の設定を書き換えるコマンドと、それを使うコマンドも分けてください。作業の途中で増えた Git の設定や hook が、別のプログラムを動かすか送信先を変え得る時も断るので、足したのなら元に戻してください。場所は変数に入れず、cd か git -C に直接書いてください。動かすプログラムの場所も変数に入れず、名前かフルパスを直に書いてください。撮影などの繰り返しは、式や入れ子の配列を使わず、短く分けて書いてください。git push は、送信先と枝も書いてください（git push origin 枝の名前）。作業フォルダーの中の実行ファイルは、python -m や cargo run のような形で動かしてください。',
  command_redirect_not_needed: 'サンドボックスの中か、作業フォルダーへの出力でやり直してください。',
  command_review_stale:
    '審査の後に、依頼かファイルが変わりました。必要ならもう一度出してください。',
  command_review_stopped:
    '利用者が次に何か言うまで、外での実行をもう求めないでください。残りを進め、できなかった事を最後に書いてください。',
  reviewer_timeout: REVIEW_FAILED,
  reviewer_model_failure: REVIEW_FAILED,
  reviewer_schema_failure: REVIEW_FAILED,
  protected_read_use_command:
    'この場所は専用の道具では読めません。必要なら exec_command に escalate:true を付けて、読むだけのコマンドを出してください。AI が審査します。コマンドを使えない担当は、必要な事を報告に書いてください。',
  stdin_escalated_unavailable:
    'サンドボックスの外で動くコマンドへは入力を送れません。入力待ちにならない引数でやり直してください。',
};

/**
 * What the agent reads for a denial whose reason code alone is easy to mistake (issue #1285): a card
 * withdrawn unanswered reads as neither a refusal nor a failure. The code stays first, so anything
 * matching on it still does; any other reason is passed on as it is.
 */
export function describeToolDenial(reason: string, newGitSettings: readonly string[] = []): string {
  const explanation =
    reason === APPROVAL_UNANSWERED
      ? '実行していません。利用者の返事が時間内にありませんでした。同じ許可をもう一度求めず、残りの作業を進め、最後の報告に『できなかった事』として書いてください。'
      : reason === USER_CHOICE_UNANSWERED
        ? '利用者の返事がありませんでした。最も無難で後から変えられる選択で進め、何を選んだかを最後に報告してください。公開・削除・お金に関わる選択なら、選ばずに残りを進めてください。'
        : reason === 'approval_canceled' ||
            reason === 'turn_ended' ||
            reason === 'turn_finished' ||
            reason === 'turn_canceled'
          ? NOT_ANSWERED
          : reason === 'approval_deny'
            ? 'The call was NOT run: the user denied it on its approval card. 同じ操作を繰り返さず、別の方法か残りの作業を進めてください。'
            : reason === 'policy_epoch_changed'
              ? 'The call was NOT run: the permission settings changed while it waited for approval. Ask again if it is still needed.'
              : Object.hasOwn(AUTO_DENIALS, reason)
                ? `実行していません。${AUTO_DENIALS[reason]}`
                : null;
  if (explanation === null) return reason;
  // A name comes from a file: only what a plain name is made of goes along.
  const names = newGitSettings
    .slice(0, 5)
    .map((name) => name.replace(/[^\w./-]/gu, '_').slice(0, 80));
  const settings =
    names.length === 0
      ? ''
      : `途中で増えた Git の設定: ${names.join('、')}。利用者が自分で入れた物なら、「${names[0]} は私が入れた」のように、次の依頼に名前を書いてもらってください。`;
  return `${reason}. ${explanation}${settings}`;
}

/**
 * A model's tool input failed the pinned input schema (issue #870). The message is built only
 * from the value-free hint of `describeToolSchemaMismatches`, so callers may hand it to the model.
 */
export class ToolInputSchemaMismatchError extends Error {
  readonly code = 'INVALID_TOOL_INPUT';
  constructor(readonly hint: string) {
    super(`Tool input does not match the pinned schema: ${hint}`);
    this.name = 'ToolInputSchemaMismatchError';
  }
}

type BoundTurn = {
  context: ToolExecutionContext;
  snapshot: ToolCatalogSnapshot;
  implementations: ReadonlyMap<ToolId, MainToolImplementation>;
  claimedCallIds: Set<string>;
  gate: ToolResourceGate;
  resultGate: OrderedToolResultGate;
  scopedResultGates: WeakMap<object, OrderedToolResultGate>;
  nextOrdinal: number;
};

export class ToolBroker {
  private readonly implementations = new Map<ToolId, MainToolImplementation>();
  private readonly turns = new Map<string, BoundTurn>();

  constructor(
    private readonly registry: ToolRegistry,
    private readonly getCurrentPolicyEpoch: (taskId: string) => number,
    private readonly authorize: ToolAuthorizer,
    private readonly lifecycle?: (event: ManagedToolLifecycleEvent) => void,
  ) {}

  registerImplementation(implementation: MainToolImplementation): void {
    const definition = this.registry.get(implementation.toolId);
    if (definition === undefined) throw new Error('Cannot implement an unregistered ToolId');
    if (definition.implementationKind !== implementation.implementationKind)
      throw new Error('Tool implementation kind does not match its definition');
    if (implementation.implementationKind === 'mcp-gateway')
      throw new Error('MCP Gateway implementations are reserved for Public Beta');
    if (this.implementations.has(implementation.toolId))
      throw new Error(`Duplicate ToolImplementation: ${implementation.toolId}`);
    this.implementations.set(implementation.toolId, Object.freeze({ ...implementation }));
  }

  previewCatalog(
    context: Pick<ToolExecutionContext, 'workspaceId'>,
    providerId: string,
    availableToolIds?: readonly ToolId[],
  ): ToolCatalogSnapshot {
    return this.registry.createSnapshot({
      providerId,
      workspaceId: context.workspaceId,
      availableToolIds: (availableToolIds ?? [...this.implementations.keys()]).filter((toolId) =>
        this.implementations.has(toolId),
      ),
    });
  }

  startTurn(
    context: ToolExecutionContext,
    providerId: string,
    availableToolIds?: readonly ToolId[],
    initialOrdinal = 0,
  ): ToolCatalogSnapshot {
    validateContext(context);
    if (
      !Number.isSafeInteger(initialOrdinal) ||
      initialOrdinal < 0 ||
      initialOrdinal >= Number.MAX_SAFE_INTEGER
    )
      throw new Error('Invalid initial managed tool ordinal');
    if (this.getCurrentPolicyEpoch(context.taskId) !== context.policyEpoch)
      throw new Error('Cannot bind a Tool catalog to a stale policy epoch');
    const key = turnKey(context.taskId, context.turnId);
    if (this.turns.has(key)) throw new Error('ToolCatalogSnapshot is already bound to this Turn');
    const snapshot = this.previewCatalog(context, providerId, availableToolIds);
    const implementations = new Map<ToolId, MainToolImplementation>();
    for (const entry of snapshot.entries) {
      const implementation = this.implementations.get(entry.toolId);
      if (implementation === undefined)
        throw new Error('Snapshot selected a ToolId without an implementation');
      implementations.set(entry.toolId, implementation);
    }
    this.turns.set(key, {
      context: Object.freeze({ ...context }),
      snapshot,
      implementations,
      claimedCallIds: new Set(),
      gate: new ToolResourceGate(8),
      resultGate: new OrderedToolResultGate(),
      scopedResultGates: new WeakMap(),
      nextOrdinal: initialOrdinal,
    });
    return snapshot;
  }

  getTurnSnapshot(taskId: string, turnId: string): ToolCatalogSnapshot | undefined {
    return this.turns.get(turnKey(taskId, turnId))?.snapshot;
  }

  refreshTaskPolicyEpoch(taskId: string): void {
    const policyEpoch = this.getCurrentPolicyEpoch(taskId);
    for (const [key, bound] of this.turns) {
      if (bound.context.taskId !== taskId || bound.context.policyEpoch === policyEpoch) continue;
      // Only future dispatches use the new policy. Replacing the binding leaves pending
      // authorizations/queued calls attached to the old one, so they still fail revalidation.
      // Keep the pinned catalog, gates, claimed IDs and audit ordinal across this boundary.
      this.turns.set(key, {
        ...bound,
        context: Object.freeze({ ...bound.context, policyEpoch }),
      });
    }
  }

  finishTurn(taskId: string, turnId: string): void {
    this.turns.delete(turnKey(taskId, turnId));
  }

  async dispose(): Promise<void> {
    await Promise.all(
      [...this.implementations.values()].map(async (implementation) => implementation.dispose?.()),
    );
    this.turns.clear();
  }

  async dispatch(
    request: ToolDispatchRequest,
    resultConsumer?: ToolDispatchResultConsumer,
  ): Promise<unknown> {
    if (request.callId.length === 0 || request.callId.length > 128)
      throw new Error('Invalid tool call id');
    const bound = this.turns.get(turnKey(request.taskId, request.turnId));
    if (bound === undefined) throw new Error('No ToolCatalogSnapshot is bound to this Turn');
    if (bound.claimedCallIds.has(request.callId)) throw new Error('Duplicate tool call id');
    bound.claimedCallIds.add(request.callId);
    const ordinal = ++bound.nextOrdinal;
    let resultGate = bound.resultGate;
    if (request.resultOrderScope !== undefined) {
      const scoped = bound.scopedResultGates.get(request.resultOrderScope);
      resultGate = scoped ?? new OrderedToolResultGate();
      if (scoped === undefined) bound.scopedResultGates.set(request.resultOrderScope, resultGate);
    }
    // A parent tool can await a Worker. The Worker's result must not await that parent's result,
    // while audit ordinals and resource arbitration still belong to the shared parent Turn.
    const resultOrdinal = resultGate.reserve();
    let terminal = false;
    let requestedRecorded = false;
    let resultGateStarted = false;
    let backgroundCompletion: Promise<BackgroundToolCompletionState> | undefined;
    let backgroundCompletionState: BackgroundToolCompletionState | undefined;
    let backgrounded = false;
    let backgroundCompletionRecorded = false;
    let progressKind: ToolCatalogEntry['kind'] | undefined;
    const report = (state: Parameters<NonNullable<ToolDispatchRequest['onProgress']>>[0]) => {
      if (progressKind === undefined) return;
      const kind = progressKind;
      if (state === 'finished') progressKind = undefined;
      try {
        request.onProgress?.(state, kind);
      } catch {
        // A display failure must not change authorization, execution or result delivery.
      }
    };
    const transition = (state: ManagedToolCallState): void => {
      this.lifecycle?.({
        taskId: request.taskId,
        turnId: request.turnId,
        callId: request.callId,
        ordinal,
        providerName: request.providerName,
        catalogDigest: bound.snapshot.digest,
        state,
        occurredAt: new Date().toISOString(),
      });
      if (state === 'succeeded' || state === 'failed' || state === 'denied' || state === 'canceled')
        terminal = true;
    };
    const completeBackground = (state: BackgroundToolCompletionState): void => {
      if (terminal || backgroundCompletionRecorded) return;
      // 監査書込みの失敗時に終端を再試行しないよう、書込み前に通知を消費する。
      backgroundCompletionRecorded = true;
      transition(state);
    };
    const logBackgroundFailure = (status: string): void =>
      secureLogger.error(
        'Managed background tool completion failed',
        { callId: request.callId },
        {
          event: 'managed_tool.background_completion_failed',
          taskId: request.taskId,
          turnId: request.turnId,
          provider: request.providerName,
          status,
        },
      );
    const observeBackgroundCompletion = (
      completion: Promise<BackgroundToolCompletionState>,
    ): void => {
      if (backgroundCompletion !== undefined) {
        void completion.catch(() => undefined);
        return;
      }
      backgroundCompletion = completion;
      void completion
        .then(
          (state) => {
            backgroundCompletionState = state;
            if (backgrounded) completeBackground(state);
          },
          () => {
            backgroundCompletionState = 'failed';
            logBackgroundFailure('completion_rejected');
            if (backgrounded) completeBackground('failed');
          },
        )
        .catch(() => logBackgroundFailure('audit_failed'));
    };
    try {
      transition('requested');
      requestedRecorded = true;
      if (this.getCurrentPolicyEpoch(request.taskId) !== bound.context.policyEpoch)
        throw new Error('Tool dispatch rejected because the policy epoch changed');
      const entry = bound.snapshot.entries.find(
        ({ providerName }) => providerName === request.providerName,
      );
      if (entry === undefined) throw new Error('Tool name is not present in the Turn catalog');
      const definition = this.registry.get(entry.toolId);
      if (
        definition === undefined ||
        definition.version !== entry.version ||
        definition.schemaDigest !== entry.schemaDigest
      )
        throw new Error('Pinned ToolDefinition no longer matches the Turn catalog');
      const implementation = bound.implementations.get(entry.toolId);
      if (implementation === undefined) throw new Error('Pinned ToolImplementation is unavailable');
      if (implementation.implementationKind !== entry.implementationKind)
        throw new Error('Pinned ToolImplementation kind mismatch');
      const runtimeInput = cloneAndFreeze(request.input);
      // Say where and how the input differs, never what it holds, so the model can correct the call
      // instead of repeating it (issue #870). The hint is built from the schema and the input's shape.
      if (!toolValueMatchesSchema(entry.inputSchema, runtimeInput))
        throw new ToolInputSchemaMismatchError(
          describeToolSchemaMismatches(entry.inputSchema, runtimeInput),
        );
      const pinnedInput =
        implementation.prepare === undefined
          ? runtimeInput
          : await implementation.prepare(runtimeInput, bound.context, { callId: request.callId });
      if (!isDeeplyFrozen(pinnedInput))
        throw new Error('Tool implementation returned a mutable prepared input');
      transition('prepared');
      progressKind = entry.kind;
      report('requested');
      transition('awaiting_approval');
      let authorization: ToolAuthorizationDecision;
      try {
        // The signal goes along so a call abandoned while its Approval Card is open withdraws that
        // card instead of leaving the Turn waiting on it (issue #572). The wait observer lets the
        // caller tell that wait on the user apart from its own lack of progress (issue #573).
        authorization = await this.authorize(
          {
            context: bound.context,
            callId: request.callId,
            entry,
            input: pinnedInput,
          },
          request.signal === undefined && request.onApprovalWait === undefined
            ? undefined
            : {
                ...(request.signal === undefined ? {} : { signal: request.signal }),
                ...(request.onApprovalWait === undefined
                  ? {}
                  : { onApprovalWait: request.onApprovalWait }),
              },
        );
      } catch (error) {
        await implementation.authorizationDenied?.(pinnedInput, bound.context);
        throw error;
      }
      if (authorization.decision !== 'allow') {
        await implementation.authorizationDenied?.(pinnedInput, bound.context);
        transition('denied');
        throw new ToolAuthorizationDeniedError(authorization);
      }
      if (this.turns.get(turnKey(request.taskId, request.turnId)) !== bound) {
        await implementation.authorizationDenied?.(pinnedInput, bound.context);
        throw new Error('Tool dispatch rejected because the Turn ended during authorization');
      }
      if (this.getCurrentPolicyEpoch(request.taskId) !== bound.context.policyEpoch) {
        await implementation.authorizationDenied?.(pinnedInput, bound.context);
        throw new Error('Tool dispatch rejected because the policy epoch changed');
      }
      let executionValid: boolean | undefined;
      try {
        executionValid = authorization.beforeExecute?.();
      } catch (error) {
        await implementation.authorizationDenied?.(pinnedInput, bound.context);
        throw error;
      }
      if (executionValid === false) {
        await implementation.authorizationDenied?.(pinnedInput, bound.context);
        throw new ToolAuthorizationDeniedError({
          decision: 'deny',
          reason: 'execution_revalidation_failed',
        });
      }
      if (request.signal?.aborted) {
        await implementation.authorizationDenied?.(pinnedInput, bound.context);
        throw request.signal.reason instanceof Error
          ? request.signal.reason
          : new Error('Tool dispatch was canceled before execution');
      }
      transition('queued');
      report('starting');
      const claims = normalizeResourceClaims(
        implementation.resourceClaims?.(pinnedInput, bound.context) ?? [
          {
            key: `workspace:${bound.context.workspaceId ?? bound.context.taskId}`,
            mode: entry.parallelism === 'parallel' ? 'read' : 'write',
          },
        ],
      );
      const release = await bound.gate.acquire(claims, request.signal);
      let output: unknown;
      try {
        if (
          this.turns.get(turnKey(request.taskId, request.turnId)) !== bound ||
          this.getCurrentPolicyEpoch(request.taskId) !== bound.context.policyEpoch
        )
          throw new Error('Tool dispatch rejected while waiting for its resource claim');
        if (authorization.checkProjectSettings?.() === false) {
          await implementation.authorizationDenied?.(pinnedInput, bound.context);
          transition('denied');
          throw new ToolAuthorizationDeniedError({
            decision: 'deny',
            reason: 'project_settings_changed',
          });
        }
        transition('running');
        report('running');
        output = await implementation.execute(pinnedInput, bound.context, {
          callId: request.callId,
          ...(authorization.checkProjectSettings === undefined
            ? {}
            : { checkProjectSettings: authorization.checkProjectSettings }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
          ...(authorization.approvalDecision === undefined
            ? {}
            : { authorizationDecision: authorization.approvalDecision }),
          ...(authorization.userInputSelection === undefined
            ? {}
            : { userInputSelection: authorization.userInputSelection }),
          ...(authorization.desktopControlExpectedWindowOwner === undefined
            ? {}
            : {
                desktopControlExpectedWindowOwner: authorization.desktopControlExpectedWindowOwner,
              }),
          ...(authorization.desktopControlAuthority === undefined
            ? {}
            : {
                desktopControlAuthority: authorization.desktopControlAuthority,
                // Without a check of its own, the allow cannot be judged again: never valid.
                desktopControlAuthorityValid:
                  authorization.desktopControlAuthorityValid ?? (() => false),
              }),
          ...(authorization.commandAuthority === undefined
            ? {}
            : { commandAuthority: authorization.commandAuthority }),
          // Of a command the review sent to the person's card too.
          ...(authorization.commandAuthorityValid === undefined
            ? {}
            : { commandAuthorityValid: authorization.commandAuthorityValid }),
          ...(entry.supportsBackground
            ? { onBackgroundCompletion: observeBackgroundCompletion }
            : {}),
        });
      } finally {
        release();
        report('finished');
      }
      // A protected read can outlive its authorization. Check the same binding
      // before handing bytes to a consumer and after any ordered delivery wait.
      const checkReadAuthority = () => {
        if (definition.sideEffect !== 'read') return;
        const external = definition.requiredCapabilities.includes('filesystem.external.read');
        if (!external && !definition.requiredCapabilities.includes('workspace.read')) return;
        if (request.signal?.aborted) throw abortError(request.signal);
        if (
          this.turns.get(turnKey(request.taskId, request.turnId)) !== bound ||
          this.getCurrentPolicyEpoch(request.taskId) !== bound.context.policyEpoch
        )
          throw new Error(
            external ? 'External read authority expired' : 'Workspace read authority expired',
          );
      };
      checkReadAuthority();
      if (resultConsumer !== undefined) {
        if (request.signal?.aborted) throw abortError(request.signal);
        output = await resultConsumer(output);
      }
      if (!toolValueMatchesSchema(definition.outputSchema, output))
        throw new Error('Tool output does not match the pinned schema');
      if (Buffer.byteLength(JSON.stringify(output), 'utf8') > entry.maxOutputBytes)
        throw new Error('Tool output exceeded the pinned output limit');
      if (resultConsumer !== undefined) {
        resultGateStarted = true;
        await resultGate.complete(resultOrdinal);
        checkReadAuthority();
        if (request.signal?.aborted) throw abortError(request.signal);
      }
      if (
        entry.supportsBackground &&
        typeof output === 'object' &&
        output !== null &&
        (output as Record<string, unknown>)['state'] === 'running' &&
        typeof (output as Record<string, unknown>)['sessionId'] === 'string'
      ) {
        transition('backgrounded');
        backgrounded = true;
        if (backgroundCompletionState !== undefined) completeBackground(backgroundCompletionState);
      } else if (backgroundCompletion !== undefined) {
        // 結果がBrokerへ届く前にセッションが終了した場合も、実際の完了結果を使う。
        completeBackground(await backgroundCompletion.catch(() => 'failed' as const));
      } else transition('succeeded');
      return output;
    } catch (error) {
      if (!terminal && requestedRecorded && !backgroundCompletionRecorded)
        transition(request.signal?.aborted ? 'canceled' : 'failed');
      throw error;
    } finally {
      report('finished');
      if (!resultGateStarted) await resultGate.complete(resultOrdinal);
    }
  }
}

type GateWaiter = {
  claims: readonly ToolResourceClaim[];
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  abort?: () => void;
};

class ToolResourceGate {
  private readers = 0;
  private readonly active = new Map<string, { readers: number; writer: boolean }>();
  private readonly queue: GateWaiter[] = [];

  constructor(private readonly maxReaders: number) {
    if (!Number.isInteger(maxReaders) || maxReaders < 1)
      throw new Error('Tool resource gate requires a positive reader bound');
  }

  acquire(claims: readonly ToolResourceClaim[], signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      const waiter: GateWaiter = {
        claims,
        resolve,
        reject,
        ...(signal === undefined ? {} : { signal }),
      };
      if (signal !== undefined) {
        waiter.abort = () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(abortError(signal));
        };
        signal.addEventListener('abort', waiter.abort, { once: true });
      }
      this.queue.push(waiter);
      this.drain();
    });
  }

  private drain(): void {
    while (this.queue.length > 0) {
      const waiter = this.queue[0]!;
      if (!this.canAcquire(waiter.claims)) return;
      this.queue.shift();
      this.detach(waiter);
      this.activate(waiter.claims);
      waiter.resolve(this.releaseOnce(waiter.claims));
    }
  }

  private canAcquire(claims: readonly ToolResourceClaim[]): boolean {
    if (claims.some(({ mode }) => mode === 'read') && this.readers >= this.maxReaders) return false;
    return claims.every((claim) => {
      const state = this.active.get(claim.key);
      if (state === undefined) return true;
      return claim.mode === 'read' ? !state.writer : !state.writer && state.readers === 0;
    });
  }

  private activate(claims: readonly ToolResourceClaim[]): void {
    if (claims.some(({ mode }) => mode === 'read')) this.readers += 1;
    for (const claim of claims) {
      const state = this.active.get(claim.key) ?? { readers: 0, writer: false };
      if (claim.mode === 'read') state.readers += 1;
      else state.writer = true;
      this.active.set(claim.key, state);
    }
  }

  private releaseOnce(claims: readonly ToolResourceClaim[]): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (claims.some(({ mode }) => mode === 'read')) this.readers = Math.max(0, this.readers - 1);
      for (const claim of claims) {
        const state = this.active.get(claim.key);
        if (state === undefined) continue;
        if (claim.mode === 'read') state.readers = Math.max(0, state.readers - 1);
        else state.writer = false;
        if (state.readers === 0 && !state.writer) this.active.delete(claim.key);
      }
      this.drain();
    };
  }

  private detach(waiter: GateWaiter): void {
    if (waiter.signal !== undefined && waiter.abort !== undefined)
      waiter.signal.removeEventListener('abort', waiter.abort);
  }
}

function normalizeResourceClaims(
  claims: readonly ToolResourceClaim[],
): readonly ToolResourceClaim[] {
  if (claims.length < 1 || claims.length > 32) throw new Error('Invalid tool resource claims');
  const byKey = new Map<string, 'read' | 'write'>();
  for (const claim of claims) {
    if (
      typeof claim.key !== 'string' ||
      claim.key.length < 1 ||
      claim.key.length > 4_096 ||
      (claim.mode !== 'read' && claim.mode !== 'write')
    )
      throw new Error('Invalid tool resource claim');
    const existing = byKey.get(claim.key);
    byKey.set(claim.key, claim.mode === 'write' || existing === 'write' ? 'write' : 'read');
  }
  return Object.freeze(
    [...byKey]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, mode]) => Object.freeze({ key, mode })),
  );
}

class OrderedToolResultGate {
  private issuedOrdinal = 0;
  private nextOrdinal = 1;
  private readonly completed = new Map<number, () => void>();
  private drainScheduled = false;

  reserve(): number {
    return ++this.issuedOrdinal;
  }

  complete(ordinal: number): Promise<void> {
    if (!Number.isInteger(ordinal) || ordinal < this.nextOrdinal)
      return Promise.reject(new Error('Managed tool result ordinal is invalid'));
    if (this.completed.has(ordinal))
      return Promise.reject(new Error('Managed tool result ordinal completed twice'));
    return new Promise((resolve) => {
      this.completed.set(ordinal, resolve);
      this.scheduleDrain();
    });
  }

  private scheduleDrain(): void {
    if (this.drainScheduled || !this.completed.has(this.nextOrdinal)) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      const resolve = this.completed.get(this.nextOrdinal);
      if (resolve === undefined) return;
      this.completed.delete(this.nextOrdinal);
      this.nextOrdinal += 1;
      resolve();
      this.scheduleDrain();
    });
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Tool dispatch was canceled');
}

function isDeeplyFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(isDeeplyFrozen);
}

function cloneAndFreeze<T>(value: T): T {
  const cloned = structuredClone(value);
  const freeze = (candidate: unknown): void => {
    if (typeof candidate !== 'object' || candidate === null || Object.isFrozen(candidate)) return;
    for (const nested of Object.values(candidate)) freeze(nested);
    Object.freeze(candidate);
  };
  freeze(cloned);
  return cloned;
}

function turnKey(taskId: string, turnId: string): string {
  return JSON.stringify([taskId, turnId]);
}

function validateContext(context: ToolExecutionContext): void {
  if (
    context.taskId.length === 0 ||
    context.turnId.length === 0 ||
    (context.workspaceId !== null && context.workspaceId.length === 0) ||
    !Number.isInteger(context.policyEpoch) ||
    context.policyEpoch < 0
  )
    throw new Error('Invalid Tool execution context');
}
