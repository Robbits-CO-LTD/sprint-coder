import { teamResourceWaitText, type TeamDetail } from '@sprint-coder/contracts';

/**
 * `team_get_status` の返し。Team の記録（`TeamDetail`）は、担当の出力や全部の報告を含んで大きく、
 * そのままでは AI が読めない（Claude Code は約 25,000 tokens を超える結果をファイルに逃がし、囲いの中
 * からはそのファイルを読めない）。ふだんは要点だけを返し、詳しい中身は担当と種類を選んで取ってもらう。
 */
export const TEAM_STATUS_SECTIONS = ['overview', 'output', 'messages'] as const;
export type TeamStatusSection = (typeof TEAM_STATUS_SECTIONS)[number];

/** 返しの JSON の長さの上限（文字）。日本語だけでも、上の大きさに収まる。 */
export const TEAM_STATUS_MAX_CHARS = 16_000;

type Worker = TeamDetail['workers'][number];
type Execution = TeamDetail['executions'][number];

const ENDED_EXECUTIONS: ReadonlySet<Execution['state']> = new Set([
  'completed',
  'failed',
  'canceled',
]);
const ENDED_WORKERS: ReadonlySet<Worker['state']> = new Set(['done', 'failed', 'stopped']);

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/u, '')}…`;
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(-max).replace(/^[\uDC00-\uDFFF]/u, '')}`;
}

/** 値が無い項目は書かない。 */
function present<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined),
  ) as Partial<T>;
}

/** 上限に収まる、いちばん詳しい形。`levels` は詳しい順で、最後の形は大きくても返す。 */
function fitting<T>(levels: readonly (() => T)[]): T {
  for (const level of levels.slice(0, -1)) {
    const value = level();
    if (JSON.stringify(value).length <= TEAM_STATUS_MAX_CHARS) return value;
  }
  return levels.at(-1)!();
}

function newestFirst(executions: readonly Execution[]): Execution[] {
  return [...executions].sort((left, right) => right.assignedAt.localeCompare(left.assignedAt));
}

/** 担当が自分の作業について出した報告。新しい順。配下への依頼も execution を持つので、担当で見分ける。 */
function reportsOf(detail: TeamDetail, workerId: string) {
  const own = new Set(
    detail.executions
      .filter(({ assigneeAgentId }) => assigneeAgentId === workerId)
      .map(({ id }) => id),
  );
  return detail.messages
    .filter(
      ({ sourceAgentId, executionId }) =>
        sourceAgentId === workerId && executionId !== null && own.has(executionId),
    )
    .sort((left, right) => right.seq - left.seq);
}

function reportGist(message: TeamDetail['messages'][number], max: number) {
  let status: unknown;
  let text = message.content;
  try {
    const parsed = JSON.parse(message.content) as { status?: unknown; summary?: unknown };
    status = parsed.status;
    if (typeof parsed.summary === 'string') text = parsed.summary;
  } catch {
    // 決まった形ではない報告は、本文をそのまま要旨にする。
  }
  return present({
    executionId: message.executionId,
    status: typeof status === 'string' ? status : undefined,
    summary: clip(text, max),
  });
}

const CHECK_WORDS = {
  report_only: '担当の報告だけ',
  passed: '別の担当が確認済み',
  needs_fix: '直す所がある',
  outdated: '前の版の検査（今の版は担当の報告だけ）',
} as const;

/** 書き終えた仕事が、誰まで確かめた物か。 */
function checkOf({ accessMode, state, review }: Execution) {
  if (accessMode !== 'workspace-write' || state !== 'completed') return {};
  return {
    check: CHECK_WORDS[review?.result ?? 'report_only'],
    checkNote: review?.result === 'needs_fix' ? clip(review.note, 160) : undefined,
  };
}

function executionGist(execution: Execution) {
  const { isolation, limit } = execution;
  return present({
    id: execution.id,
    state: execution.state,
    access: execution.accessMode,
    queueReason: execution.queueReason,
    waitingFor:
      execution.waitingForResource === undefined
        ? undefined
        : teamResourceWaitText(execution.waitingForResource),
    waitingForWorker: execution.waitingForWorker === true ? true : undefined,
    workerQueueDepth: execution.workerQueueDepth || undefined,
    terminalReason: execution.terminalReason,
    missionId: execution.missionId,
    missionStep: execution.missionStepOrdinal,
    integration:
      isolation === null || ['running', 'completed'].includes(isolation.phase)
        ? undefined
        : isolation.phase,
    stoppedByLimit: limit?.stopped?.kind,
    awaitingAnswer: execution.awaitingAnswer,
    noMovement: execution.noMovement,
    // 始まっていない仕事だけ、何を待っているかを出す。
    waitsFor:
      execution.state === 'assigned' || execution.state === 'queued'
        ? execution.dependsOn?.filter(({ kind, state }) => kind !== 'order' && state !== 'done')
        : undefined,
    ...checkOf(execution),
    repeatedFailure:
      execution.repeatedFailure === undefined
        ? undefined
        : `同じ所で${execution.repeatedFailure}回失敗`,
  });
}

function countStates(executions: readonly Execution[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { state } of executions) counts[state] = (counts[state] ?? 0) + 1;
  return counts;
}

/** 見ている Agent が次にすべき事。自分が頼んだ作業だけを見る。 */
function nextSteps(detail: TeamDetail, viewerId: string): string[] {
  const latest = new Map<string, Execution>();
  const own = detail.executions.filter(
    ({ createdByAgentId, assigneeAgentId }) =>
      createdByAgentId === viewerId && assigneeAgentId !== viewerId,
  );
  for (const execution of newestFirst(own))
    if (!latest.has(execution.assigneeAgentId)) latest.set(execution.assigneeAgentId, execution);
  const open = own.filter(({ state }) => !ENDED_EXECUTIONS.has(state));
  const waiting = open.filter(({ state }) => state === 'waiting_resume');
  const held = waiting.filter(({ limit }) => limit?.stopped != null).length;
  const stuck = open.filter(
    ({ state, dependsOn }) =>
      (state === 'assigned' || state === 'queued') &&
      dependsOn?.some((wait) => wait.state === 'blocked'),
  );
  const blocked = stuck.length;
  const failedDependencies = stuck.filter(({ dependsOn }) =>
    dependsOn?.some((wait) => wait.state === 'blocked' && !wait.stoppedByUser),
  ).length;
  const stoppedByUser = stuck.filter(({ dependsOn }) =>
    dependsOn?.some((wait) => wait.stoppedByUser === true),
  ).length;
  const working = open.length - waiting.length - blocked;
  const failed = [...latest.values()].filter(({ state }) => state === 'failed').length;
  const needsFix = own.filter(({ review }) => review?.result === 'needs_fix').length;
  const idle = detail.workers.filter(
    ({ id, parentAgentId, state }) =>
      parentAgentId === viewerId && !ENDED_WORKERS.has(state) && !latest.has(id),
  ).length;
  const steps = [
    detail.limits?.reached == null
      ? null
      : 'Teamの使う量が上限に届いた。利用者が画面で「上げて続ける」を押すまで、新しい作業は始まらない。',
    held > 0
      ? `上限か同じ操作の繰り返しで止まった作業が${held}件。割り当て直さず、画面で続けられることを利用者に伝える。`
      : null,
    waiting.length > held
      ? `再開待ちが${waiting.length - held}件。途中の成果を確かめ、team_resume_execution（Missionはteam_resume_mission）で続ける。`
      : null,
    needsFix > 0
      ? `別の担当の検査で直す所があるとされた作業が${needsFix}件。内容を確かめ、直すか理由を伝える。`
      : null,
    failed > 0 ? `最後の作業が失敗した担当が${failed}人。報告で理由を確かめる。` : null,
    stoppedByUser > 0
      ? `利用者が止めた作業を待つ作業が${stoppedByUser}件。利用者が頼むまで、頼み直さない。`
      : null,
    failedDependencies > 0
      ? `前の仕事が失敗か取り消しで始められない作業が${failedDependencies}件。前の仕事を同じ指示で頼み直す（同じ失敗で断られたらrevisedApproachを添える）か、取り消して割り当て直す。`
      : null,
    own.some(({ repeatedFailure }) => repeatedFailure !== undefined)
      ? '同じ所で2回以上失敗した作業がある。同じ中身で割り当て直さず、前提・やり方・分け方を見直す。'
      : null,
    idle > 0 ? `まだ作業の無い担当が${idle}人。割り当てるか、停止する。` : null,
    working > 0
      ? `動いているか順番待ちの作業が${working}件。team_wait_reportsで報告を待つ。`
      : null,
  ].filter((step) => step !== null);
  if (steps.length > 0) return steps;
  return [
    own.length === 0
      ? '割り当てた作業はまだ無い。'
      : '残っている作業は無い。報告を確かめて、結果をまとめる。',
  ];
}

export type TeamStatusSummary = Readonly<{
  /** この要点に出していない、Leader 宛ての報告のうち最後の番号。無ければ 0。 */
  unseenReportSeq: number;
  /** 報告を出さずに失敗した作業が、全部この要点に出ているか。 */
  showsSilentFailures: boolean;
  team: object;
}>;

export function teamStatusSummary(
  detail: TeamDetail,
  requesterAgentId?: string,
): TeamStatusSummary {
  const viewerId = requesterAgentId ?? detail.team.leaderAgentId;
  const viewer = detail.workers.find(({ id }) => id === viewerId);
  const directs = viewer === undefined || viewer.kind === 'leader' || viewer.canDelegate;
  const build = (textMax: number, listed: number, ended: boolean): TeamStatusSummary => {
    const workers = detail.workers.filter(({ state }) => ended || !ENDED_WORKERS.has(state));
    const omitted = detail.workers.length - workers.length;
    const shownIds = new Set<string>();
    let unseenReportSeq = 0;
    let showsSilentFailures = true;
    for (const worker of detail.workers) {
      const isListed = workers.includes(worker);
      const reports = reportsOf(detail, worker.id);
      const unseen = reports
        .slice(isListed && textMax > 0 ? 1 : 0)
        .find(({ targetAgentId }) => targetAgentId === detail.team.leaderAgentId);
      unseenReportSeq = Math.max(unseenReportSeq, unseen?.seq ?? 0);
      const executions = newestFirst(
        detail.executions.filter(({ assigneeAgentId }) => assigneeAgentId === worker.id),
      );
      for (const [index, { id, state }] of executions.entries())
        if (isListed && (index < listed || !ENDED_EXECUTIONS.has(state))) shownIds.add(id);
        else if (state === 'failed' && !reports.some(({ executionId }) => executionId === id))
          showsSilentFailures = false;
    }
    return {
      unseenReportSeq,
      showsSilentFailures,
      team: {
        id: detail.team.id,
        state: detail.team.state,
        leaderAgentId: detail.team.leaderAgentId,
        ...(directs ? { next: nextSteps(detail, viewerId) } : {}),
        workers: workers.map((worker) => {
          const executions = newestFirst(
            detail.executions.filter(({ assigneeAgentId }) => assigneeAgentId === worker.id),
          );
          const shown = executions.filter(({ id }) => shownIds.has(id));
          const earlier = executions.filter(({ id }) => !shownIds.has(id));
          const [report] = reportsOf(detail, worker.id);
          return present({
            id: worker.id,
            role: clip(worker.role, 100),
            kind: worker.kind,
            state: worker.state,
            parentAgentId: worker.parentAgentId,
            canDelegate: worker.canDelegate && worker.kind !== 'leader' ? true : undefined,
            model: worker.requestedModel,
            quietSince:
              worker.quietSinceMs === undefined
                ? undefined
                : new Date(worker.quietSinceMs).toISOString(),
            currentActivity:
              worker.currentActivity === null || ENDED_WORKERS.has(worker.state) || textMax === 0
                ? undefined
                : clip(worker.currentActivity, textMax),
            executions: shown.length === 0 ? undefined : shown.map(executionGist),
            earlierExecutions: earlier.length === 0 ? undefined : countStates(earlier),
            lastReport:
              report === undefined || textMax === 0 ? undefined : reportGist(report, textMax),
          });
        }),
        ...(omitted === 0 ? {} : { omittedEndedWorkers: omitted }),
        ...(detail.missions.length === 0
          ? {}
          : {
              missions: detail.missions.map((mission) => ({
                id: mission.id,
                state: mission.state,
                step: `${mission.currentStepOrdinal}/${mission.steps.length}`,
              })),
            }),
      },
    };
  };
  return fitting([
    () => build(400, 3, true),
    () => build(160, 1, true),
    () => build(60, 1, true),
    () => build(0, 1, true),
    () => build(0, 1, false),
  ]);
}

/** 担当 1 人の詳しい中身。見えない担当なら `null`。 */
export function teamWorkerStatus(
  detail: TeamDetail,
  workerId: string,
  section: TeamStatusSection,
): object | null {
  const worker = detail.workers.find(({ id }) => id === workerId);
  if (worker === undefined) return null;
  const base = { id: worker.id, role: clip(worker.role, 100), state: worker.state };
  if (section === 'output')
    return fitting(
      [12_000, 6_000, 2_000].map((max) => () => ({
        ...base,
        currentActivity: worker.currentActivity,
        liveOutput: tail(worker.liveOutput, max),
      })),
    );
  if (section === 'messages') {
    const messages = detail.messages
      .filter(
        ({ sourceAgentId, targetAgentId }) =>
          sourceAgentId === workerId || targetAgentId === workerId,
      )
      .sort((left, right) => right.seq - left.seq);
    return fitting(
      [
        [10, 12_000],
        [4, 4_000],
        [2, 4_000],
        [1, 6_000],
      ].map(([count, max]) => () => ({
        ...base,
        messages: messages.slice(0, count).map((message) => ({
          seq: message.seq,
          from: message.sourceAgentId,
          to: message.targetAgentId,
          executionId: message.executionId,
          content: clip(message.content, max!),
        })),
        olderMessages: Math.max(0, messages.length - count!),
      })),
    );
  }
  const executions = newestFirst(
    detail.executions.filter(({ assigneeAgentId }) => assigneeAgentId === workerId),
  );
  const [report] = reportsOf(detail, workerId);
  return fitting(
    [
      [5, 20, 4_000, 50],
      [2, 10, 2_000, 20],
      [1, 5, 1_000, 5],
    ].map(([listed, steps, textMax, files]) => () => ({
      ...base,
      objective: worker.objective === null ? null : clip(worker.objective, 500),
      writeCapable: worker.writeCapable,
      usage: worker.usage,
      currentActivity: worker.currentActivity,
      activityLog: (worker.activityLog ?? [])
        .slice(-steps!)
        .map(({ at, label }) => `${at} ${clip(label, 200)}`),
      executions: executions.slice(0, listed).map((execution) => ({
        ...executionGist(execution),
        instruction: execution.instructionPreview,
        assignedAt: execution.assignedAt,
        completedAt: execution.completedAt,
        ...(execution.isolation === null
          ? {}
          : {
              isolation: {
                phase: execution.isolation.phase,
                reason: execution.isolation.reason,
                changedFiles: execution.isolation.repositories
                  .flatMap(({ changedFiles }) => changedFiles)
                  .slice(0, files)
                  .map((path) => clip(path, 300)),
              },
            }),
      })),
      olderExecutions: Math.max(0, executions.length - listed!),
      ...(report === undefined ? {} : { lastReport: reportGist(report, textMax!) }),
    })),
  );
}
