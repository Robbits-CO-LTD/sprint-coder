import { teamResourceWaitText } from '@sprint-coder/contracts';
import type { TeamExecutionSummary } from '../types/sprint-coder';

// Display facts for the persisted Team execution row that backs a Worker card (Core C1b).
//
// Values come from durable execution fields plus Main's live Worker-admission projection
// (see types/sprint-coder.d.ts and TeamDetail.executions). Nothing is inferred from
// `WorkerSummary.state`, from the requested model name, or from the mere absence of a value: an
// unknown fact gets its own explicit wording rather than an empty string, a 0, or a `false`.

export type TeamExecutionState = TeamExecutionSummary['state'];
export type TeamQueueReason = NonNullable<TeamExecutionSummary['queueReason']>;

export const EXECUTION_STATE_LABELS: Readonly<Record<TeamExecutionState, string>> = {
  assigned: '割り当て済み',
  queued: '順番待ち',
  waiting_verification: '接続確認待ち',
  waiting_rate_limit: 'レート制限待ち',
  running: '作業中',
  waiting_resume: '再開待ち',
  completed: '完了',
  failed: '失敗',
  canceled: 'キャンセル済み',
};

export const QUEUE_REASON_LABELS: Readonly<Record<TeamQueueReason, string>> = {
  global_concurrency: 'Team全体の同時実行上限',
  connection_concurrency: '接続先の同時実行上限',
  verification: '接続の再確認',
  rate_limit: '接続先の利用制限',
  budget: 'Team全体の上限に達したため待機',
  recovery: '再起動から復元',
  automatic_retry: '安全な自動再試行',
};

/** `queueReason: null` is a real backend state (waiting without a recorded cause), not missing
 * data — it gets its own wording instead of a blank. */
export const UNKNOWN_QUEUE_REASON_LABEL = '実行枠を待っています';

export const BUILTIN_CONNECTION_LABELS: Readonly<Record<string, string>> = {
  'builtin:claude-cli': 'Claude CLI',
  'builtin:codex-cli': 'Codex CLI',
  'builtin:grok-cli': 'Grok CLI',
};

export const UNKNOWN_CONNECTION_LABEL = '接続先不明';
export const EMPTY_INSTRUCTION_LABEL = '指示プレビューなし';
export const UNKNOWN_STATE_LABEL = '状態不明';

/** `TeamExecutionSummary.accessMode` のTeam画面向け日本語表示（issue #551）。安全設定（Taskの
 * Access preset）は画面が知らない情報なので、確認のされ方（ask/auto/full）はここでは出さない —
 * それは割り当て結果（team_assign_task/team_assign_mission）の writeScopeNote の役目。 */
export const WRITE_SCOPE_LABELS: Readonly<Record<TeamExecutionSummary['accessMode'], string>> = {
  'read-only': '読み取り専用（依頼どおり）',
  'workspace-write': '作業フォルダーへ書き込み（別の作業場所で変更し、完了後に統合）',
};

export function writeScopeLabel(accessMode: TeamExecutionSummary['accessMode']): string {
  return WRITE_SCOPE_LABELS[accessMode];
}

/**
 * Main が team_executions/team_attempts の terminal_reason に書く値の日本語ラベル（issue #551、
 * #584）。出どころ（file:line、apps/desktop/src/main 配下）:
 *  - 'heartbeat_timeout' / 'idle_timeout' / 'hard_timeout': team-coordinator.ts の
 *    WorkerRuntimeControlErrorCode（172-178行）。runScheduledExecution の監視タイマーが
 *    expire(code, message) で送出し（6270, 6278, 6284行）、失敗経路で error.code がそのまま
 *    terminalReason になる（3695-3706行）。
 *  - 'runtime_failure': 上と同じ失敗経路のデフォルト（3695-3706行、3951行）で、
 *    WorkerRuntimeControlError でも ProviderRateLimitedError でもない実行時エラー全般。
 *  - 'user_canceled': ユーザーからの通常キャンセル（handleRequestedInterruption、4015行、
 *    control.kind !== 'steer' のとき）。
 *  - 'stop_unconfirmed': WorkerRuntimeControlErrorCode の1値（178行）。プロセス終了を確認できずに
 *    強制停止したとき。既存の訳（強制停止）をそのまま維持する。
 *  - 'worker_reported_failure': team-coordinator.ts 3506-3510行。書き込みを頼まれた実行で、
 *    completion.value.verification に Main の 'worker-write-not-attempted' 検証（issue #550の
 *    requireWorkspaceWrite、4600行台）が無いまま失敗した通常完了経路 — Worker自身が failed を
 *    返した場合と、judgeWorkerCompletion/confirmWorkerReport（team-worker-criteria.ts）が
 *    Worker自身の完了条件報告（未達・欠落）をそのまま反映した場合の両方を含む。
 *  - 'workspace_write_unverified': team-coordinator.ts 3506-3510行。同じ経路のうち、
 *    requireWorkspaceWrite が作業場所の変更なしを確かめて 'succeeded' を 'failed' へ差し替えた
 *    場合（issue #584）。Worker は完了条件を満たしたと報告しても、Mainの検証で上書きされる。
 *  - 'rate_limited': team-coordinator.ts 3701行。ProviderRateLimitedError による失敗。
 *  - 'egress_denied': team-coordinator.ts の同じ失敗経路。Main の送信可否検査（秘密情報スキャンを
 *    含む）が Worker への送信を拒否した WorkerEgressDeniedError（issue #841）。検出した理由コードは
 *    Team 診断ログ（team.attempt.egress_denied）に残る。
 *  - 'steered': team-coordinator.ts 4015行。修正指示（team_steer_execution）による中断。
 *  - 'app_restart': persistence.ts 12389/12471行。アプリ再起動からの復元時に未確定のまま終了扱い
 *    にした実行の起点。
 * Graph Mission の中断（persistence.ts の interruptGraphStep、team-coordinator.ts 1500行が投げた
 * Errorを1649行のcatchが受けてreasonにする）は呼び出し元のエラーメッセージをそのまま terminalReason
 * にするため固定値ではなく、辞書に無い値として下のフォールバック（コードのまま表示）に落ちる —
 * 'workspace_write_unverified' を新設した今も、この経路は自由記述のままで挙動を変えていない。
 */
export const TERMINAL_REASON_LABELS: Readonly<Record<string, string>> = {
  heartbeat_timeout: '担当の応答が途絶えたため停止',
  idle_timeout: '進捗が止まったため停止',
  hard_timeout: '実行時間の上限に到達',
  runtime_failure: '実行時エラー',
  user_canceled: '利用者がキャンセル',
  stop_unconfirmed: '強制停止',
  worker_reported_failure: '担当が失敗を報告',
  workspace_write_unverified: '書き込みを確認できず失敗',
  rate_limited: 'レート制限で停止',
  egress_denied: '送信前の検査で送信を止めた',
  steered: '修正指示により中断',
  app_restart: 'アプリ再起動で中断',
  resume_requested: '再開を頼んだ後、始まる前に中断',
  superseded_by_resume: '再開で新しい実行に置き換え',
  // 上限と、同じ操作の繰り返し（packages/domain/src/team-limits.ts の teamLimitStopReasons）。
  limit_work_tokens: '使う量の上限で停止',
  limit_work_tool_calls: '道具を使う回数の上限で停止',
  limit_work_cost: '費用の上限で停止',
  limit_team_tokens: 'Team全体の使う量の上限で停止',
  limit_team_tool_calls: 'Team全体の道具を使う回数の上限で停止',
  limit_team_cost: 'Team全体の費用の上限で停止',
  repeated_operation: '同じ操作の繰り返しで停止',
};

/** 辞書に無い値（未知のコードや Graph Mission の自由記述の理由）はコードのまま表示する。 */
export function terminalReasonLabel(reason: string): string {
  return TERMINAL_REASON_LABELS[reason] ?? reason;
}
export const ATTEMPT_START_REASON_LABELS = {
  initial: '通常開始',
  automatic_retry: '自動再試行',
  manual_resume: '手動再開',
  steer: '修正指示から再開',
  app_restart: 'アプリ再起動から復元',
} as const;

/** States in which the execution is holding a queue slot rather than running. Waiting-specific
 * facts (reason / waiting-since / queue position) are only meaningful for these. */
const WAITING_STATES: ReadonlySet<string> = new Set<TeamExecutionState>([
  'queued',
  'waiting_verification',
  'waiting_rate_limit',
  'waiting_resume',
]);

const TERMINAL_STATES: ReadonlySet<string> = new Set<TeamExecutionState>([
  'completed',
  'failed',
  'canceled',
]);

export function isWaitingExecutionState(state: string): boolean {
  return WAITING_STATES.has(state);
}

export function isTerminalExecutionState(state: string): boolean {
  return TERMINAL_STATES.has(state);
}

export const WORK_PHASE_LABELS = {
  working: '作業中',
  waiting_integration: '統合待ち',
  integrating: '統合中',
  integration_unknown: '統合処理中',
} as const;
export type WorkerWorkPhase = keyof typeof WORK_PHASE_LABELS;

/** Presentation only: a running execution can have finished its AI work and be awaiting Git. */
export function executionWorkPhase(execution: TeamExecutionSummary | null): WorkerWorkPhase | null {
  if (execution === null || isTerminalExecutionState(execution.state)) return null;
  const isolation = execution.isolation ?? null;
  // Resume keeps waiting_resume until completion; startup rewrites interrupted integrating
  // isolations to waiting_resume, so this phase still proves a live Git integration.
  if (
    isolation?.phase === 'integrating' &&
    (execution.state === 'running' || execution.state === 'waiting_resume')
  )
    return 'integrating';
  if (execution.state !== 'running') return null;
  if (isolation?.phase === 'waiting_integration') return 'waiting_integration';
  if (isolation === null && execution.worktree?.state === 'ready') return 'integration_unknown';
  if (
    isolation?.phase === 'completed' ||
    isolation?.phase === 'quarantined' ||
    isolation?.phase === 'waiting_resume'
  )
    return null;
  return 'working';
}

export function workerWorkPhase(
  worker: Readonly<{ state: string }>,
  execution: TeamExecutionSummary | null,
): WorkerWorkPhase | null {
  if (worker.state === 'stopped' || worker.state === 'done' || worker.state === 'failed')
    return null;
  return execution === null || isTerminalExecutionState(execution.state)
    ? worker.state === 'busy'
      ? 'working'
      : null
    : executionWorkPhase(execution);
}

/** 担当の状態の呼び名。保存する値は英語のままで、画面に出す時だけ言い換える。 */
const WORKER_STATE_LABELS: Readonly<Record<string, string>> = {
  invited: '準備中',
  spawning: '準備中',
  ready: '待機中',
  busy: '処理中',
  waiting: '待機中',
  done: '完了',
  failed: '失敗',
  stopped: '停止済み',
};

const TEAM_STATE_LABELS: Readonly<Record<string, string>> = {
  draft: '準備中',
  forming: '編成中',
  active: '進行中',
  paused: '一時停止',
  winding_down: '終了処理中',
  completed: '完了',
  failed: '失敗',
};

export function teamStateLabel(state: string): string {
  return TEAM_STATE_LABELS[state] ?? UNKNOWN_STATE_LABEL;
}

export function workerStatusLabel(
  worker: Readonly<{ state: string }>,
  execution: TeamExecutionSummary | null,
): string {
  const phase = workerWorkPhase(worker, execution);
  if (
    phase === null &&
    execution !== null &&
    isWaitingExecutionState(execution.state) &&
    !['stopped', 'done', 'failed'].includes(worker.state)
  )
    return describeExecution(execution).stateLabel;
  return phase === null
    ? (WORKER_STATE_LABELS[worker.state] ?? UNKNOWN_STATE_LABEL)
    : WORK_PHASE_LABELS[phase];
}

export function executionStateLabel(state: string): string {
  return EXECUTION_STATE_LABELS[state as TeamExecutionState] ?? UNKNOWN_STATE_LABEL;
}

export function queueReasonLabel(reason: string | null | undefined): string {
  if (reason == null) return UNKNOWN_QUEUE_REASON_LABEL;
  return QUEUE_REASON_LABELS[reason as TeamQueueReason] ?? reason;
}

/** Built-in runtimes get their product name; anything else is a user-created Connection whose
 * display name this contract does not carry, so the id itself is shown verbatim. */
export function connectionLabel(connectionId: string | null | undefined): string {
  if (connectionId == null || connectionId === '') return UNKNOWN_CONNECTION_LABEL;
  return BUILTIN_CONNECTION_LABELS[connectionId] ?? connectionId;
}

export function instructionLabel(preview: string | null | undefined): string {
  if (preview == null || preview.trim() === '') return EMPTY_INSTRUCTION_LABEL;
  return preview;
}

/** ISO timestamps sort correctly as strings, but only when both parse; fall back to lexicographic
 * order so a malformed value can never make the comparison non-deterministic. */
function compareTimestamps(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Prefer the running execution, then unfinished work, then completed history. Within a tier,
 * the newest updatedAt wins; ties resolve to the later array position. Returns null when
 * the Worker has no persisted execution at all — callers keep their existing display in that case
 * rather than inventing one.
 */
export function latestExecutionForWorker(
  executions: readonly TeamExecutionSummary[] | null | undefined,
  workerId: string,
): TeamExecutionSummary | null {
  if (executions == null) return null;
  let latest: TeamExecutionSummary | null = null;
  const priority = (execution: TeamExecutionSummary) =>
    execution.state === 'running' || executionWorkPhase(execution) === 'integrating'
      ? 2
      : isTerminalExecutionState(execution.state)
        ? 0
        : 1;
  for (const execution of executions) {
    if (execution.assigneeAgentId !== workerId) continue;
    if (
      latest === null ||
      priority(execution) > priority(latest) ||
      (priority(execution) === priority(latest) &&
        compareTimestamps(execution.updatedAt, latest.updatedAt) >= 0)
    ) {
      latest = execution;
    }
  }
  return latest;
}

/** Local wall-clock `HH:MM`, matching the Worker card footer's existing `更新 HH:MM`. An
 * unparseable timestamp is echoed back rather than rendered blank. */
export function formatClockTime(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export type TeamExecutionDisplay = {
  state: string;
  stateLabel: string;
  isWaiting: boolean;
  isTerminal: boolean;
  /** Queue cause wording — present only while waiting. */
  waitReasonLabel: string | null;
  /** When the wait started: `queuedAt` when recorded, otherwise the assignment time. */
  waitingSinceIso: string | null;
  waitingSinceLabel: string | null;
  /** `queueOrdinal` is rendered whenever it is a number — 0 is a position, not "unknown". */
  queueOrdinalLabel: string | null;
  connectionLabel: string;
  instructionLabel: string;
  progressLabel: string | null;
  attemptReasonLabel: string | null;
  terminalReasonLabel: string | null;
  /** `execution.accessMode` の日本語表示（issue #551）。安全設定は画面が知らないので、確認の
   * され方はここに出ない。 */
  writeScopeLabel: string;
  /** Single-sentence announcement for the polite live region. */
  ariaSummary: string;
};

export function describeExecution(execution: TeamExecutionSummary): TeamExecutionDisplay {
  const phase = executionWorkPhase(execution);
  const isWaiting = phase === null && isWaitingExecutionState(execution.state);
  const workerWaiting =
    isWaiting && execution.state !== 'waiting_resume' && execution.waitingForWorker === true;
  const stateLabel =
    phase !== null
      ? WORK_PHASE_LABELS[phase]
      : workerWaiting
        ? '担当の終了待ち'
        : (execution.unverifiedCriteria?.length ?? 0) > 0
          ? '完了（未確認あり）'
          : executionStateLabel(execution.state);
  const connection = connectionLabel(execution.connectionId);
  const instruction = instructionLabel(execution.instructionPreview);

  const waitingSinceIso = isWaiting ? (execution.queuedAt ?? execution.assignedAt) : null;
  const waitingSinceLabel = waitingSinceIso === null ? null : formatClockTime(waitingSinceIso);
  const waitReasonLabel = isWaiting
    ? execution.state === 'waiting_resume'
      ? execution.limit?.stopped == null
        ? '既存変更を確認してから再開'
        : execution.limit.stopped.kind === 'repeat'
          ? '同じ操作の繰り返しで停止'
          : '上限に達して停止'
      : executionWaitText(execution)
    : null;
  const queueOrdinalLabel =
    isWaiting && typeof execution.queueOrdinal === 'number'
      ? `待機順 ${execution.queueOrdinal}`
      : null;

  const parts = [`実行状態 ${stateLabel}`];
  if (waitReasonLabel !== null) parts.push(`理由 ${waitReasonLabel}`);
  if (waitingSinceLabel !== null) parts.push(`待機開始 ${waitingSinceLabel}`);
  if (queueOrdinalLabel !== null) parts.push(queueOrdinalLabel);
  parts.push(`接続先 ${connection}`);
  const progressLabel =
    execution.lastProgressAt === null ? null : formatClockTime(execution.lastProgressAt);
  const attemptReasonLabel =
    execution.attemptStartReason === null
      ? null
      : (ATTEMPT_START_REASON_LABELS[execution.attemptStartReason] ?? execution.attemptStartReason);
  const terminalReasonText =
    execution.terminalReason === null ? null : terminalReasonLabel(execution.terminalReason);

  return {
    state: execution.state,
    stateLabel,
    isWaiting,
    isTerminal: isTerminalExecutionState(execution.state),
    waitReasonLabel,
    waitingSinceIso,
    waitingSinceLabel,
    queueOrdinalLabel,
    connectionLabel: connection,
    instructionLabel: instruction,
    progressLabel,
    attemptReasonLabel,
    terminalReasonLabel: terminalReasonText,
    writeScopeLabel: writeScopeLabel(execution.accessMode),
    ariaSummary: parts.join('、'),
  };
}

type ExecutionWait =
  | { kind: 'blocked' | 'dependencies' | 'same-worker' }
  | { kind: 'resource'; resource: NonNullable<TeamExecutionSummary['waitingForResource']> }
  | { kind: 'queue'; reason: TeamExecutionSummary['queueReason'] };

export const BLOCKED_DEPENDENCY_TEXT = '前の仕事が失敗か取り消しのため、始められません';

/** 一覧と進行グラフで、人が手を打つ待ち（行き止まり、次に上限）を先に出す。 */
export function primaryExecutionWait(
  execution: TeamExecutionSummary,
  blocked = false,
): ExecutionWait {
  const waits =
    execution.state === 'queued' || execution.state === 'assigned'
      ? execution.dependsOn?.filter(({ kind }) => kind !== 'order')
      : undefined;
  if (blocked || waits?.some(({ state }) => state === 'blocked')) return { kind: 'blocked' };
  if (execution.queueReason === 'budget') return { kind: 'queue', reason: 'budget' };
  if (waits?.some(({ state }) => state === 'waiting')) return { kind: 'dependencies' };
  if (execution.waitingForResource !== undefined)
    return { kind: 'resource', resource: execution.waitingForResource };
  if (execution.waitingForWorker === true) return { kind: 'same-worker' };
  return { kind: 'queue', reason: execution.queueReason };
}

function executionWaitText(execution: TeamExecutionSummary): string {
  const wait = primaryExecutionWait(execution);
  switch (wait.kind) {
    case 'blocked':
      return BLOCKED_DEPENDENCY_TEXT;
    case 'dependencies':
      return '前の仕事が終わるのを待っています';
    case 'resource':
      return teamResourceWaitText(wait.resource);
    case 'same-worker':
      return '同じ担当の先行実行が終了するまで待機';
    case 'queue':
      return queueReasonLabel(wait.reason);
  }
}

/** 動いている仕事が見込みを過ぎた時の知らせ。待ち時間を除いて Main が決め、画面では数えない。 */
export function overdueText(execution: TeamExecutionSummary | null): string | null {
  return execution?.overdue === true
    ? `見込みより長くかかっています（見込み ${String(execution.expectedMinutes)}分）`
    : null;
}

export function repeatedFailureText(execution: TeamExecutionSummary | null): string | null {
  return execution?.repeatedFailure === undefined
    ? null
    : `同じ所で${execution.repeatedFailure}回失敗しています`;
}

const STOPPED_REASON_MAX_CHARS = 60;

/**
 * 失敗して止まった、または再開待ちの実行に添える短い理由（issue #842）。Team内訳やGraphの工程で
 * 「待機中」「再開待ち」だけが出て、なぜ止まったのかが分からなかった。Main が記録した最新 attempt の
 * terminalReason を使い、既知のコードは日本語ラベルに、自由記述（Graph Mission の中断理由など）は
 * 1行に畳んで絶対パスを伏せ、短く切って返す。止まっていない実行と、理由の記録が無い実行は null。
 */
export function stoppedExecutionReason(
  execution: Pick<TeamExecutionSummary, 'state' | 'terminalReason'> | null | undefined,
): string | null {
  if (execution == null) return null;
  if (execution.state !== 'waiting_resume' && execution.state !== 'failed') return null;
  const reason = execution.terminalReason;
  if (reason == null || reason.trim() === '') return null;
  const known = TERMINAL_REASON_LABELS[reason];
  if (known !== undefined) return known;
  const text = reason
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    // A path can contain spaces, brackets and quotes (`C:\Users\Jane Doe\…`, `C:\Program Files (x86)\…`,
    // `C:\Users\O'Brien\…`), so no character can tell where it ends: everything from its start to the
    // end of the line is hidden. The words after it are lost, never a part of the path.
    .replace(/(?<![\w.])(?:[A-Za-z]:[\\/]|\\\\|\/)[^\n]*/gu, '…')
    .replace(/\s+/gu, ' ')
    .trim();
  if (text === '') return null;
  const chars = Array.from(text);
  return chars.length > STOPPED_REASON_MAX_CHARS
    ? `${chars.slice(0, STOPPED_REASON_MAX_CHARS - 1).join('')}…`
    : text;
}
