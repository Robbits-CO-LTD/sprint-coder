import {
  TEAM_AUTO_CONTINUE_REQUEST,
  isSameWorkContinuationRequest,
  type TurnFailureReason,
  TEAM_REPLACEMENT_NOTE,
} from '@sprint-coder/contracts';
import { teamCheckOf, type TeamCheck } from './team-check';
import type { useAppStore } from '../store/appStore';
import { abbreviateHomePathsIn } from './home-path';
import { shellLineOf } from '../store/command-projection';
import type { TurnRuntimeState } from '../store/task-turn-projection';
import type {
  ApprovalSummary,
  ChatMessage,
  CommandSummary,
  FileChange,
  GeneratedImage,
  TeamActivitySummary,
  TeamDetail,
  TeamExecutionSummary,
  TeamMessageSummary,
  WorkerSummary,
} from '../types/sprint-coder';
import {
  executionFiles,
  leaderFiles,
  loggedFiles,
  removedInLog,
  type ListedFiles,
  type StageFile,
  type UnnamedFiles,
} from './live-stage-files';
import {
  blockedExecutions,
  currentDirectWork,
  directWork,
  directWorkStatus,
  epoch,
  executionsOnStage,
  uniqueById,
} from './live-stage-records';
import { WORKER_ACTIVITY_LOG_LIMIT } from '../../worker-activity-log-limit';
import { normalizeWorkspaceDisplayRelativePath } from '../../workspace-display-path';
import { STAGE_LABEL, runningAnnouncement } from './stages';
import {
  executionWorkPhase,
  isTerminalExecutionState,
  latestExecutionForWorker,
} from './team-execution-display';
import { finalReportLine, workStepLabel, workerGlance, workerThread } from './worker-thread';

// The state the live stage draws, assembled from what the store already holds. Everything here is a
// recorded fact: a value no record carries is null, never an estimate, and there is deliberately no
// percentage and no expected finish time. All times are epoch milliseconds.
//
// The stage covers the latest piece of work, not the whole Task: the latest Turn, reaching back over
// earlier Turns only while Team work spans them (a follow-up sent while Workers are still running).

type AppState = ReturnType<typeof useAppStore.getState>;

/** The Leader's lane keeps this id when a solo Turn turns into a Team, so its lane does not jump. */
export const LEADER_LANE_ID = 'leader';

/**
 * What the Leader is said to be doing in the Turn the app began once the Workers' work was done.
 * That is all the record says of such a Turn: it was begun for the results the Workers left.
 */
export const FOLLOW_UP_TEXT = '担当の結果を受けて、続きを進めています';

/** What a job says while it is at work once more, until its Worker says something itself. */
export const AGAIN_TEXT = {
  automatic_retry: '自動でやり直しています',
  manual_resume: '続きから進めています',
} as const;

/** Whether the job was begun once more: by the app after a failure, or by a person from where it stopped. */
export function begunAgain(
  execution: Pick<TeamExecutionSummary, 'attemptStartReason'> | null | undefined,
): keyof typeof AGAIN_TEXT | null {
  const reason = execution?.attemptStartReason;
  return reason === 'automatic_retry' || reason === 'manual_resume' ? reason : null;
}

/** How much of a request Main puts in `instructionPreview`, the 「…」 of a longer one included. */
const PREVIEW_CHARS = 500;

function reportFailed(content: string): boolean {
  try {
    return (JSON.parse(content) as { status?: unknown }).status === 'failed';
  } catch {
    return false;
  }
}

/**
 * Whether what the Worker is said to be doing is still what it was asked. As a try begins the app
 * puts the request there, as the last paragraphs behind what it adds itself; the Worker's own
 * doing takes its place once it does something, and may well name the words of a short request.
 */
function saysTheRequest(activity: string | null, execution: TeamExecutionSummary | null): boolean {
  if (activity === null || execution === null) return false;
  const asked = execution.instructionPreview;
  if (asked.trim() === '') return false;
  const said = `\n\n${activity}`;
  // A long request is recorded here by its beginning only.
  return (
    said.endsWith(`\n\n${asked}`) ||
    (asked.length >= PREVIEW_CHARS &&
      asked.endsWith('…') &&
      said.includes(`\n\n${asked.slice(0, -1)}`))
  );
}

/**
 * The line of the report that closed the Worker's work: its newest message, the work-log steps
 * aside. Null when something was asked of it since, or it reported nothing.
 */
function lastReport(workerId: string, thread: ReturnType<typeof workerThread>): string | null {
  const newest = thread.filter((item) => item.kind === 'message').at(-1);
  return newest?.kind === 'message' && newest.message.sourceAgentId === workerId
    ? finalReportLine(newest.message.content)
    : null;
}

/**
 * What a Worker's lane says it is doing. A Worker at work again has said nothing yet in this try:
 * what stands there is the request itself, or its newest record is the report of the try before.
 * A failure reported then is not shown beside work that is going on now, where it reads as this
 * try having failed.
 */
function laneLine(
  worker: WorkerSummary,
  thread: ReturnType<typeof workerThread>,
  execution: TeamExecutionSummary | null,
  status: LiveStageLane['status'],
): string | null {
  // Work that is over says what was reported of it, not the last thing done on the way.
  if (status === 'completed' || status === 'failed' || status === 'stopped') {
    const report = lastReport(worker.id, thread);
    if (report !== null) return report;
  }
  const line = workerGlance(worker, thread, execution).line || null;
  const again = begunAgain(execution);
  if (
    again !== null &&
    status === 'running' &&
    worker.quietSinceMs === undefined &&
    saysTheRequest(worker.currentActivity, execution)
  )
    return AGAIN_TEXT[again];
  const newest = thread.at(-1);
  if (
    line === null ||
    status !== 'running' ||
    newest?.kind !== 'message' ||
    newest.message.sourceAgentId !== worker.id ||
    worker.currentActivity !== null ||
    worker.liveOutput.trim() !== '' ||
    worker.quietSinceMs !== undefined
  )
    return line;
  if (again === null && !reportFailed(newest.message.content)) return line;
  return again === null ? null : AGAIN_TEXT[again];
}

/**
 * `running` and `waiting` are work going on. `paused` is work that only moves again when a person
 * resumes it (after a restart of the app, or an integration that stopped): nothing is going on.
 */
export type LiveStagePhase =
  'idle' | 'running' | 'waiting' | 'paused' | 'completed' | 'failed' | 'stopped';
export type LiveStageLaneStatus = Exclude<LiveStagePhase, 'idle'>;

export type LiveStageMark = {
  kind:
    | 'assigned'
    | 'started'
    | 'waiting'
    | 'resumed'
    | 'steered'
    | 'reported'
    | 'finished'
    | 'stopped'
    | 'activity'
    | 'file'
    | 'check'
    | 'image';
  at: number;
  label: string | null;
  /** Whether a `finished` or `check` succeeded; null when it has no verdict. */
  ok: boolean | null;
};

export type LiveStageLane = {
  id: string;
  parentId: string | null;
  name: string;
  role: 'leader' | 'manager' | 'worker';
  provider: string | null;
  model: string | null;
  /** Null when no record says how the Leader's Turn stands. */
  status: LiveStageLaneStatus | null;
  /**
   * Set on a `completed` lane whose Worker answered that it did part of what it was asked: it has
   * ended, and is neither a failure nor the whole of the work.
   */
  partial?: true;
  /** On a `completed` lane, how many done criteria its Worker had no tool to check. */
  unverified?: number;
  /** 終わった担当の、最後の書き込みの仕事が誰まで確かめた物か。 */
  check?: TeamCheck;
  /**
   * Set on a `waiting` lane whose job cannot begin as the plan stands: a job it waits for, or one
   * further back, failed or was canceled (`blockedExecutions`). It waits for no turn of its own.
   */
  blocked?: true;
  /**
   * Set on a `failed` lane whose goal a Worker hired afterwards finished (`redoneWorkers`): `by`
   * is that Worker's lane. The lane stays `failed`: this only says its work is not left undone.
   */
  redone?: { by: string };
  /** May precede the stage's own start: a Worker resumed from earlier work. */
  startedAt: number | null;
  /** Null while unfinished, and also when it finished at an unrecorded time: read `status`. */
  endedAt: number | null;
  latest: string | null;
  /**
   * Since when the lane's live CLI has shown no new reaction, as Main reports it. Null while it
   * responds, and once the lane is no longer at work.
   */
  quietSince: number | null;
  marks: LiveStageMark[];
};

export type LiveStageArtifact = {
  /** Stable across rebuilds. For an image it ends in the id `images.read` takes. */
  id: string;
  kind: 'file' | 'check' | 'image';
  label: string;
  /** A lane id; null when the record does not say whose it is. */
  by: string | null;
  at: number | null;
  ok: boolean | null;
  /** A command's recorded exit code. Null for anything else, and for a command without one. */
  exitCode: number | null;
  /** Set on a file that was there before the work, and that the work removed. */
  deleted?: true;
  /**
   * Set on a Worker's file that the records say never reached the workspace: its job failed or was
   * canceled, and its separate copy was kept without being taken in.
   */
  unmerged?: true;
};

export type LiveStageApproval = {
  id: string;
  by: string | null;
  /** The Worker's role as Main recorded it, also when no single lane matches it. */
  requester: string | null;
  label: string;
  target: string;
  at: number | null;
  expiresAt: number | null;
};

export type LiveStageCounts = {
  /** Lanes per status, the Leader included. Their sum can be below `lanes` (unknown status). */
  lanes: number;
  running: number;
  waiting: number;
  paused: number;
  completed: number;
  failed: number;
  stopped: number;
  /** Assignments handed to Workers, and how many of them completed. 0 without a Team. */
  assignments: number;
  assignmentsCompleted: number;
  /**
   * The changed files, those only counted (`unnamedFiles`) included. A file that several lanes
   * changed counts once, and one that never reached the workspace (`unmerged`) not at all.
   */
  files: number;
  /** Set where counted files of one lane may be another's: `files` is then the certain least. */
  filesAtLeast?: true;
  /** Changed files left out of `files` because they never reached the workspace. */
  filesUnmerged?: number;
  checks: number;
  checksPassed: number;
  checksFailed: number;
  images: number;
  approvals: number;
};

export type LiveStage = {
  title: string | null;
  startedAt: number | null;
  endedAt: number | null;
  phase: LiveStagePhase;
  /**
   * Why the Leader's Turn failed, as the store recorded it. Null when it did not fail, and also
   * when it failed without a recorded reason: nothing else here is offered as the reason.
   */
  failureReason: TurnFailureReason | null;
  /**
   * Whether the Leader's failed Turn is a persistent-mode Turn that ended at its deadline, as its
   * history records it. The conversation says so in place of a failure.
   */
  deadlineReached: boolean;
  /**
   * Whether the Leader's Turn that is going on is the one the app began once the Workers' work was
   * done (`TEAM_AUTO_CONTINUE_REQUEST`): the Leader has their results before it and goes on from
   * them. False for a Turn a person asked for, and once the Turn is over.
   */
  followUp: boolean;
  lanes: LiveStageLane[];
  artifacts: LiveStageArtifact[];
  /** By lane, the changed files its record counts without naming. No artifact stands for them. */
  unnamedFiles: ({ by: string; unmerged?: true } & UnnamedFiles)[];
  approvals: LiveStageApproval[];
  counts: LiveStageCounts;
};

export type LiveStageInput = {
  title: string | null;
  turn: TurnRuntimeState | undefined;
  messages: readonly ChatMessage[];
  /** How a Turn ended when it did not succeed. */
  turnOutcomes: ReadonlyMap<string, 'canceled' | 'failed' | 'interrupted'>;
  /** The recorded reason of each failed Turn that has one. */
  turnFailures: Readonly<Record<string, TurnFailureReason>>;
  /**
   * The Turns whose persistent-mode history says they ended at their deadline
   * (`trustedPersistentOutcomes`). The store does not hold that history: the caller reads it.
   */
  deadlineTurns: ReadonlySet<string>;
  /** The Turn Main reports as silent, and since when. */
  quiet: { turnId: string; sinceMs: number } | undefined;
  commands: AppState['commandsByTask'][string];
  images: readonly GeneratedImage[];
  fileChanges: readonly { seq: number; turnId: string; changes: readonly FileChange[] }[];
  approvals: readonly ApprovalSummary[];
  team: TeamDetail | null;
};

type LiveStageStore = Pick<
  AppState,
  | 'tasks'
  | 'turnByTask'
  | 'messagesByTask'
  | 'turnOutcomesByTask'
  | 'interruptedTurnIdsByTask'
  | 'canceledTurnIdsByTask'
  | 'latestFailedTurnIdByTask'
  | 'turnFailuresByTask'
  | 'quietTurnByTask'
  | 'commandsByTask'
  | 'imagesByTask'
  | 'fileChangesByTask'
  | 'approvalsByTask'
  | 'teamByTask'
>;

const NO_FAILURES: Readonly<Record<string, TurnFailureReason>> = {};
const NO_TURNS: ReadonlySet<string> = new Set();

/** Builds a new object every time: memoize it on these fields rather than selecting it directly. */
export function liveStageInput(
  state: LiveStageStore,
  taskId: string,
  deadlineTurns: ReadonlySet<string> = NO_TURNS,
): LiveStageInput {
  const turnOutcomes = new Map<string, 'canceled' | 'failed' | 'interrupted'>();
  // Snapshots of an older Main carry only these lists; the recorded outcomes win.
  for (const id of state.canceledTurnIdsByTask[taskId] ?? []) turnOutcomes.set(id, 'canceled');
  for (const id of state.interruptedTurnIdsByTask[taskId] ?? [])
    turnOutcomes.set(id, 'interrupted');
  const failed = state.latestFailedTurnIdByTask[taskId];
  if (failed != null) turnOutcomes.set(failed, 'failed');
  for (const [id, outcome] of state.turnOutcomesByTask[taskId] ?? []) turnOutcomes.set(id, outcome);
  return {
    title: state.tasks.find(({ id }) => id === taskId)?.title ?? null,
    turn: state.turnByTask[taskId],
    messages: state.messagesByTask[taskId] ?? [],
    turnOutcomes,
    turnFailures: state.turnFailuresByTask[taskId] ?? NO_FAILURES,
    deadlineTurns,
    quiet: state.quietTurnByTask[taskId],
    commands: state.commandsByTask[taskId] ?? [],
    images: state.imagesByTask[taskId] ?? [],
    fileChanges: state.fileChangesByTask[taskId] ?? [],
    approvals: state.approvalsByTask[taskId] ?? [],
    team: state.teamByTask[taskId] ?? null,
  };
}

/**
 * `outline` leaves out what only the open stage shows — each lane's latest line and its marks —
 * and with them the reading of every Worker's thread and work log. The phase, the lanes'
 * statuses, the artifacts and the counts are the same either way.
 */
export function buildLiveStage(input: LiveStageInput, outline = false): LiveStage {
  const { team } = input;
  const executions = team === null ? [] : uniqueById(team.executions);
  const agents = team === null ? [] : uniqueById(team.workers);
  const turns = knownTurns(input);
  const latestTurn = turns.at(-1);
  const current =
    input.turn !== undefined && isLive(input.turn)
      ? (turns.find(({ id }) => id === input.turn?.turnId) ?? latestTurn)
      : latestTurn;
  const { parked, behind, blocked } = heldExecutions(team, executions);
  const requests = turns.filter(({ continues }) => !continues);
  const request =
    current === undefined ? undefined : requests.filter(({ at }) => at <= current.at).at(-1);
  const windowStart = stageWindowStart(
    (request ?? current)?.at ?? null,
    requests,
    // Work parked for a resume can be weeks old; it joins the stage without stretching it, and so
    // does what waits behind it.
    executions.filter(({ id, state }) => state !== 'waiting_resume' && !behind.has(id)),
    agents,
    blocked,
  );
  const inWindow = (at: number | null) =>
    windowStart === null || (at !== null && at >= windowStart);

  // Pending approvals first: they decide whether a lane is waiting.
  const workers = agents.filter(({ kind }) => kind === 'worker');
  const approvals = uniqueById(input.approvals)
    .filter(({ state }) => state === 'pending')
    .map((approval) => stageApproval(approval, workers));
  const waitingLanes = new Set(approvals.map(({ by }) => by));

  const executionsByWorker = groupBy(
    executionsOnStage(executions, windowStart, agents, blocked),
    ({ assigneeAgentId }) => assigneeAgentId,
  );
  const activitiesByWorker = groupBy(
    uniqueById(team?.activities ?? []),
    ({ subjectAgentId }) => subjectAgentId,
  );
  const messagesByWorker = new Map<string, TeamMessageSummary[]>();
  if (!outline)
    for (const message of team?.messages ?? [])
      for (const id of new Set([message.sourceAgentId, message.targetAgentId]))
        push(messagesByWorker, id, message);

  const directs = directWork(team, windowStart);
  const laneWorkers = workers.filter(
    (worker) =>
      executionsByWorker.has(worker.id) ||
      directs.has(worker.id) ||
      worker.state === 'busy' ||
      inWindow(epoch(worker.createdAt)),
  );
  const laneIds = new Set(laneWorkers.map(({ id }) => id));
  const built = laneWorkers.map((worker) => {
    const own = executionsByWorker.get(worker.id) ?? [];
    // What waits behind a parked step says how its Worker stands only when nothing else does.
    const execution =
      latestExecutionForWorker(
        own.filter(({ id, state }) => !isTerminalExecutionState(state) && !behind.has(id)),
        worker.id,
      ) ?? latestExecutionForWorker(own, worker.id);
    const direct = currentDirectWork(directs.get(worker.id), own);
    const stuck = direct === null && blocked.has(execution?.id ?? '');
    const standing =
      direct === null
        ? workerStatus(worker, execution, parked)
        : directWorkStatus(direct, worker.state);
    // Main's `done` can be of an earlier job: one that cannot begin is still left.
    const recorded = stuck && standing === 'completed' ? ('waiting' as const) : standing;
    const status =
      recorded === 'running' && waitingLanes.has(worker.id) ? ('waiting' as const) : recorded;
    const unverified = own.reduce(
      (total, { unverifiedCriteria }) => total + (unverifiedCriteria?.length ?? 0),
      0,
    );
    const activities = activitiesByWorker.get(worker.id) ?? [];
    const stoppedAt = workerStoppedAt(worker, activities);
    const startedAt = min([
      ...own.map((item) => epoch(item.startedAt)),
      ...(directs.get(worker.id) ?? []).map(({ request }) => epoch(request.createdAt)),
    ]);
    const lane: LiveStageLane = {
      id: worker.id,
      parentId:
        worker.parentAgentId === team?.team.leaderAgentId
          ? LEADER_LANE_ID
          : worker.parentAgentId !== null &&
              worker.parentAgentId !== worker.id &&
              laneIds.has(worker.parentAgentId)
            ? worker.parentAgentId
            : null,
      name: worker.role,
      role: worker.canDelegate ? 'manager' : 'worker',
      provider: worker.requestedProvider,
      model: worker.requestedModel,
      status,
      ...(status === 'completed' && direct?.answer?.status === 'partial' ? { partial: true } : {}),
      ...(status === 'completed' && unverified > 0 ? { unverified } : {}),
      ...(status === 'completed' && direct === null && execution && teamCheckOf(execution)
        ? { check: teamCheckOf(execution)! }
        : {}),
      ...(status === 'waiting' && stuck ? { blocked: true } : {}),
      startedAt,
      endedAt: !hasEnded(status)
        ? null
        : notBefore(
            // The stop can be much later than the work: re-forming a Team archives its old Workers.
            (direct === null
              ? max(own.map((item) => epoch(item.completedAt)))
              : epoch(direct.answer?.message.createdAt)) ??
              (recorded === 'stopped' ? stoppedAt : null),
            startedAt,
          ),
      latest: outline
        ? null
        : laneLine(
            worker,
            workerThread(messagesByWorker.get(worker.id) ?? [], worker.activityLog ?? []),
            execution,
            status,
          ),
      quietSince:
        (status === 'running' || status === 'waiting') && worker.quietSinceMs !== undefined
          ? worker.quietSinceMs
          : null,
      marks: outline
        ? []
        : orderedMarks(workerMarks(worker, own, activities, stoppedAt)).filter(({ at }) =>
            inWindow(at),
          ),
    };
    // Work that moves on by itself. A Worker merely standing by is waiting too, and so is one whose
    // step comes after a parked one, but neither is a reason to call the work unfinished.
    const unfinished =
      status === 'running' ||
      (!hasEnded(status) &&
        own.some(
          ({ id, state }) => !isTerminalExecutionState(state) && !parked.has(id) && !behind.has(id),
        ));
    return { lane, unfinished };
  });

  const leaderAgent = agents.find(({ kind }) => kind === 'leader');
  // A record of a Turn that is not known, such as a plan's own, is told by its own time.
  const turnStarts = new Map(turns.map(({ id, at }) => [id, at]));
  const isEarlier = (turnId: string, recordedAt: number | null) => {
    const at = turnStarts.get(turnId) ?? recordedAt;
    return windowStart !== null && at !== null && at < windowStart;
  };
  const { artifacts, unnamedFiles } = stageArtifacts(
    input,
    isEarlier,
    laneWorkers,
    executionsByWorker,
    inWindow,
  );
  const leaderStatus = current === undefined ? null : turnStatus(input, current.id, waitingLanes);
  const followUp =
    current?.wake === true &&
    input.turn !== undefined &&
    input.turn.turnId === current.id &&
    isLive(input.turn);
  const leaderStart = windowStart ?? current?.at ?? null;
  const leaderEnd =
    input.turn !== undefined && input.turn.turnId === current?.id && !isLive(input.turn)
      ? notBefore(epoch(input.turn.finishedAt), leaderStart)
      : null;
  const redone = redoneWorkers(
    laneWorkers,
    executionsByWorker,
    new Map(built.map(({ lane }) => [lane.id, lane])),
  );
  const lanes = built.map(({ lane }) => {
    const by = redone.get(lane.id);
    return by === undefined ? lane : { ...lane, redone: { by } };
  });
  if (current !== undefined || lanes.length > 0)
    lanes.unshift({
      id: LEADER_LANE_ID,
      parentId: null,
      name: 'Leader',
      role: 'leader',
      // A solo Turn's model is not on any record the Renderer holds, and the Composer's current
      // choice may already be the next Turn's.
      provider: leaderAgent?.requestedProvider ?? null,
      model: leaderAgent?.requestedModel ?? null,
      status: leaderStatus,
      startedAt: leaderStart,
      endedAt: leaderEnd,
      latest:
        !outline &&
        input.turn !== undefined &&
        input.turn.turnId === current?.id &&
        isLive(input.turn)
          ? // What the Turn was last doing is not what it does while its approval is open.
            leaderStatus === 'waiting'
            ? STAGE_LABEL.waiting_approval
            : followUp
              ? FOLLOW_UP_TEXT
              : runningAnnouncement(input.turn, input.commands)
          : null,
      quietSince:
        leaderStatus === 'running' && input.quiet?.turnId === current?.id
          ? (input.quiet?.sinceMs ?? null)
          : null,
      marks: outline
        ? []
        : orderedMarks(
            artifacts.flatMap(({ kind, by, at, label, ok }) =>
              by === LEADER_LANE_ID && at !== null ? [{ kind, at, label, ok }] : [],
            ),
          ),
    });

  const phase = stagePhase(
    leaderStatus,
    built.map(({ lane, unfinished }) => ({ status: lane.status, unfinished })),
    approvals.length > 0,
  );
  const startedAt = windowStart ?? min(lanes.map((lane) => lane.startedAt));
  const assignments = [...executionsByWorker.values()].flat();
  const laneCount = (status: LiveStageLaneStatus) =>
    lanes.filter((lane) => lane.status === status).length;
  const checks = artifacts.filter(({ kind }) => kind === 'check');
  return {
    title: input.title,
    startedAt,
    endedAt:
      phase === 'idle' || !hasEnded(phase)
        ? null
        : notBefore(stageEnd(leaderStatus, leaderEnd, lanes), startedAt),
    phase,
    failureReason:
      leaderStatus === 'failed' &&
      current !== undefined &&
      Object.hasOwn(input.turnFailures, current.id)
        ? (input.turnFailures[current.id] ?? null)
        : null,
    deadlineReached:
      leaderStatus === 'failed' && current !== undefined && input.deadlineTurns.has(current.id),
    followUp,
    lanes,
    artifacts,
    unnamedFiles,
    approvals,
    counts: {
      lanes: lanes.length,
      running: laneCount('running'),
      waiting: laneCount('waiting'),
      paused: laneCount('paused'),
      completed: laneCount('completed'),
      failed: laneCount('failed'),
      stopped: laneCount('stopped'),
      assignments: assignments.length,
      assignmentsCompleted: assignments.filter(({ state }) => state === 'completed').length,
      ...fileCounts(artifacts, unnamedFiles),
      checks: checks.length,
      checksPassed: checks.filter(({ ok }) => ok === true).length,
      checksFailed: checks.filter(({ ok }) => ok === false).length,
      images: artifacts.filter(({ kind }) => kind === 'image').length,
      approvals: approvals.length,
    },
  };
}

/**
 * `continues`: the Turn goes on with the same work, and asks for nothing new — the app began it by
 * itself, or a person resumed work that ended early (`isSameWorkContinuationRequest`). `wake`: of
 * those, the one the app begins once the Workers' work is done.
 */
type KnownTurn = { id: string; at: number; continues: boolean; wake: boolean };

/**
 * Every Turn a person asked for with a known start, oldest first. A Turn begins with the first
 * message it carries. The Turn Main opens for a plan (`ensureGraphMissionSessionTurn`) is not one:
 * a `system` message begins it, and it is recorded as completed however the work goes.
 */
function knownTurns({ messages, turn }: LiveStageInput): KnownTurn[] {
  const starts = new Map<string, number>();
  const continued = new Set<string>();
  const woken = new Set<string>();
  for (const { turnId, author, content, createdAt } of messages) {
    const at = epoch(createdAt);
    // The reply's row is written when it starts to stream, so it dates neither end of the Turn.
    if (turnId === null || author !== 'user' || at === null) continue;
    starts.set(turnId, Math.min(starts.get(turnId) ?? at, at));
    if (isSameWorkContinuationRequest(content)) continued.add(turnId);
    if (content === TEAM_AUTO_CONTINUE_REQUEST) woken.add(turnId);
  }
  const live = epoch(turn?.startedAt);
  if (turn !== undefined && live !== null) starts.set(turn.turnId, live);
  return [...starts]
    .map(([id, at]) => ({ id, at, continues: continued.has(id), wake: woken.has(id) }))
    .sort((a, b) => a.at - b.at);
}

/**
 * Where the stage begins: the request the current Turn answers, moved back to the Turn that assigned any work still
 * going on when the window opens, until nothing more overlaps. Null when no Turn is known.
 */
function stageWindowStart(
  currentStart: number | null,
  turns: readonly KnownTurn[],
  executions: readonly TeamExecutionSummary[],
  agents: readonly WorkerSummary[],
  blocked: ReadonlySet<string>,
): number | null {
  let start = currentStart;
  while (start !== null) {
    const open: number = start;
    const assigned = min(
      executionsOnStage(executions, open, agents, blocked).map(({ assignedAt }) =>
        epoch(assignedAt),
      ),
    );
    if (assigned === null || assigned >= open) break;
    start = turns.filter(({ at }) => at <= assigned).at(-1)?.at ?? assigned;
  }
  return start;
}

/**
 * The executions that do not move on by themselves: those `parked` until someone resumes them, and
 * those `behind` one, which the plan does not begin before it. A sequence waits as a whole; in a
 * graph only what depends on the parked step does, and a plan that does not tell holds nothing
 * back. `behind` are also the jobs behind one that failed or was canceled (`blockedExecutions`).
 */
function heldExecutions(
  team: TeamDetail | null,
  executions: readonly TeamExecutionSummary[],
): { parked: ReadonlySet<string>; behind: ReadonlySet<string>; blocked: ReadonlySet<string> } {
  const missions = team?.missions ?? [];
  // A step resumed by hand keeps its `waiting_resume` row until the scheduler admits it.
  const admitted = new Set(
    missions.flatMap(({ steps }) =>
      steps.flatMap((step) => (step.graph?.stepResumePending === true ? [step.executionId] : [])),
    ),
  );
  const blocked = new Set(blockedExecutions(team, executions).keys());
  const atTeamLimit = new Set(
    executions
      .filter(
        ({ id, state, queueReason }) =>
          state === 'queued' && queueReason === 'budget' && !blocked.has(id),
      )
      .map(({ id }) => id),
  );
  const parked = new Set(
    executions
      .filter(
        (execution) =>
          // Held by the Team's own limit: like a parked job, it waits for the person.
          atTeamLimit.has(execution.id) ||
          (execution.state === 'waiting_resume' &&
            executionWorkPhase(execution) === null &&
            !admitted.has(execution.id)),
      )
      .map(({ id }) => id),
  );
  const behind = new Set(blocked);
  const idle = new Set(
    executions
      .filter(
        (execution) =>
          execution.state !== 'running' &&
          !isTerminalExecutionState(execution.state) &&
          executionWorkPhase(execution) === null &&
          !parked.has(execution.id),
      )
      .map(({ id }) => id),
  );
  for (const mission of missions) {
    if (mission.mode === 'sequential') {
      const current = mission.steps.find(({ ordinal }) => ordinal === mission.currentStepOrdinal);
      const id = current?.executionId ?? '';
      // The Team's limit holds a sequence that still counts as running.
      if (!atTeamLimit.has(id) && (mission.state !== 'waiting_resume' || !parked.has(id))) continue;
      for (const { ordinal, executionId } of mission.steps)
        if (ordinal > mission.currentStepOrdinal && idle.has(executionId)) behind.add(executionId);
      continue;
    }
    // A plan has at most a dozen steps: go over them until no more are found.
    const held = new Set<string>();
    let found = -1;
    while (found !== held.size) {
      found = held.size;
      for (const { executionId, graph } of mission.steps) {
        if (graph === undefined) continue;
        const waits = idle.has(executionId) && (graph.dependsOn ?? []).some((key) => held.has(key));
        if (waits) behind.add(executionId);
        if (waits || parked.has(executionId)) held.add(graph.key);
      }
    }
  }
  // A job waiting for one that does not move on by itself does not either.
  for (let found = -1; found !== behind.size;) {
    found = behind.size;
    for (const { id, dependsOn } of executions)
      if (
        idle.has(id) &&
        dependsOn?.some(
          (wait) =>
            wait.kind !== 'order' &&
            wait.state === 'waiting' &&
            (parked.has(wait.executionId) || behind.has(wait.executionId)),
        )
      )
        behind.add(id);
  }
  return { parked, behind, blocked };
}

function isLive(turn: TurnRuntimeState): boolean {
  return turn.status === 'running' || turn.status === 'canceling';
}

function hasEnded(status: LiveStageLaneStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'stopped';
}

function turnStatus(
  { turn, turnOutcomes, messages }: LiveStageInput,
  turnId: string,
  waitingLanes: ReadonlySet<string | null>,
): LiveStageLaneStatus | null {
  if (turn?.turnId === turnId && isLive(turn))
    // A Worker's approval also puts the Turn in this stage; only the Leader's own stops the Leader.
    return waitingLanes.has(LEADER_LANE_ID) ||
      (turn.stage === 'waiting_approval' && waitingLanes.size === 0)
      ? 'waiting'
      : 'running';
  const outcome = turn?.turnId === turnId ? turn.status : turnOutcomes.get(turnId);
  if (outcome === 'failed' || outcome === 'completed') return outcome;
  if (outcome !== undefined) return 'stopped';
  return messages.some((message) => message.turnId === turnId && message.author === 'assistant')
    ? 'completed'
    : null;
}

function executionStatus(
  execution: TeamExecutionSummary,
  parked: ReadonlySet<string>,
): LiveStageLaneStatus {
  switch (execution.state) {
    case 'completed':
    case 'failed':
      return execution.state;
    case 'canceled':
      return 'stopped';
    default:
      if (execution.state === 'running' || executionWorkPhase(execution) !== null) return 'running';
      // Parked until a person resumes it. Once resumed it only waits for its turn.
      return parked.has(execution.id) ? 'paused' : 'waiting';
  }
}

function workerStatus(
  worker: WorkerSummary,
  execution: TeamExecutionSummary | null,
  parked: ReadonlySet<string>,
): LiveStageLaneStatus {
  if (worker.state === 'failed') return 'failed';
  if (worker.state === 'done') return 'completed';
  // A Worker dismissed after its work finished still finished it.
  if (worker.state === 'stopped')
    return execution !== null && isTerminalExecutionState(execution.state)
      ? executionStatus(execution, parked)
      : 'stopped';
  if (execution === null || isTerminalExecutionState(execution.state)) {
    if (worker.state === 'busy') return 'running';
    return execution === null ? 'waiting' : executionStatus(execution, parked);
  }
  return executionStatus(execution, parked);
}

/**
 * Whether two jobs were given in the same words. A preview that was cut short does not tell: the
 * words after the cut may differ.
 */
function sameInstruction(a: TeamExecutionSummary, b: TeamExecutionSummary): boolean {
  return (
    a.id === b.id ||
    (a.instructionPreview === b.instructionPreview && !a.instructionPreview.endsWith('…'))
  );
}

/**
 * The failed Workers whose work a later Worker finished, each with the Worker that finished it.
 *
 * Nothing on record names a replacement, so this reads only what the records do hold, and all of
 * it has to be there: the Worker did nothing but fail at the one job it had, at a recorded time;
 * after that time the one that had hired it hired another Worker with the same goal, word for word
 * but for a note on the replacement itself; the one that had given the failed job gave that Worker
 * a job after the failure, with leave to write if the failed job had it; and that job finished,
 * whole. A replacement that failed as well is followed to its own. One Worker stands for one
 * failure: two that failed at the same goal are not both made good by a single later one.
 * Anything less leaves the failure as it is: a goal that only resembles it, or is a part of it, is
 * not read.
 */
export function redoneWorkers(
  workers: readonly WorkerSummary[],
  executionsByWorker: ReadonlyMap<string, readonly TeamExecutionSummary[]>,
  standing: ReadonlyMap<string, Pick<LiveStageLane, 'status' | 'partial'>>,
): Map<string, string> {
  const goalOf = ({ objective }: WorkerSummary) =>
    objective?.trim().replace(TEAM_REPLACEMENT_NOTE, '').trim() ?? '';
  const failures = workers
    .flatMap((worker) => {
      if (standing.get(worker.id)?.status !== 'failed' || worker.parentAgentId === null) return [];
      const own = executionsByWorker.get(worker.id) ?? [];
      const job = latestExecutionForWorker(own, worker.id);
      const at = epoch(job?.completedAt ?? null);
      const goal = goalOf(worker);
      // Of a Worker that had other jobs too, the goal does not say which of them failed.
      const onlyThis = own.every(
        (one) => one.state === 'failed' && job !== null && sameInstruction(one, job),
      );
      return job === null || at === null || goal === '' || !onlyThis
        ? []
        : [{ worker, job, at, goal }];
    })
    .sort((a, b) => a.at - b.at);
  const taken = new Set<string>();
  const next = new Map<string, { id: string; finished: boolean }>();
  for (const { worker, job, at, goal } of failures) {
    let found: { id: string; hiredAt: number; finished: boolean } | null = null;
    for (const later of workers) {
      const hiredAt = epoch(later.createdAt);
      if (
        taken.has(later.id) ||
        later.id === worker.id ||
        later.parentAgentId !== worker.parentAgentId ||
        hiredAt === null ||
        hiredAt <= at ||
        (found !== null && found.hiredAt <= hiredAt) ||
        goalOf(later) !== goal
      )
        continue;
      const again = (executionsByWorker.get(later.id) ?? []).filter(
        ({ createdByAgentId, assignedAt, accessMode }) =>
          createdByAgentId === job.createdByAgentId &&
          (epoch(assignedAt) ?? 0) > at &&
          (job.accessMode === 'read-only' || accessMode === job.accessMode),
      );
      if (again.length === 0) continue;
      const lane = standing.get(later.id);
      found = {
        id: later.id,
        hiredAt,
        finished:
          lane?.status === 'completed' &&
          lane.partial !== true &&
          again.some(({ state }) => state === 'completed'),
      };
    }
    if (found === null) continue;
    taken.add(found.id);
    next.set(worker.id, found);
  }
  const redone = new Map<string, string>();
  for (const { worker } of failures) {
    let heir = next.get(worker.id);
    // Each was hired after the one before had failed, so this ends; the count is for bad records.
    for (let step = 0; heir !== undefined && !heir.finished && step < workers.length; step += 1)
      heir = next.get(heir.id);
    if (heir?.finished === true) redone.set(worker.id, heir.id);
  }
  return redone;
}

function stagePhase(
  leader: LiveStageLaneStatus | null,
  workers: readonly { status: LiveStageLaneStatus | null; unfinished: boolean }[],
  awaitingApproval: boolean,
): LiveStagePhase {
  if (leader === 'running' || workers.some(({ status }) => status === 'running')) return 'running';
  // However the Leader's Turn ended, work is still going on while a Worker has some left or an
  // approval is open: a Worker's approval belongs to its own Turn and outlives the Leader's.
  if (awaitingApproval || leader === 'waiting' || workers.some(({ unfinished }) => unfinished))
    return 'waiting';
  if (leader === 'failed' || leader === 'stopped') return leader;
  if (workers.some(({ status }) => status === 'paused')) return 'paused';
  if (leader !== null) return leader;
  for (const status of ['failed', 'completed', 'stopped'] as const)
    if (workers.some((worker) => worker.status === status)) return status;
  return 'idle';
}

/** Null when a part that ended has no recorded end: an earlier time would pass for the real one. */
function stageEnd(
  leaderStatus: LiveStageLaneStatus | null,
  leaderEnd: number | null,
  lanes: readonly LiveStageLane[],
): number | null {
  if (leaderStatus !== null && leaderEnd === null) return null;
  if (lanes.some(({ status, endedAt }) => status !== null && hasEnded(status) && endedAt === null))
    return null;
  return max([leaderEnd, ...lanes.map(({ endedAt }) => endedAt)]);
}

function workerStoppedAt(
  worker: WorkerSummary,
  activities: readonly TeamActivitySummary[],
): number | null {
  return (
    epoch(worker.lifecycle?.stoppedAt) ??
    max(
      activities
        .filter(({ type }) => type === 'worker_stopped')
        .map(({ recordedAt }) => epoch(recordedAt)),
    )
  );
}

type MarkCandidate = Omit<LiveStageMark, 'at'> & { at: number | null };

function workerMarks(
  worker: WorkerSummary,
  executions: readonly TeamExecutionSummary[],
  activities: readonly TeamActivitySummary[],
  stoppedAt: number | null,
): MarkCandidate[] {
  const mark = (
    kind: LiveStageMark['kind'],
    at: number | null,
    label: string | null = null,
    ok: boolean | null = null,
  ): MarkCandidate => ({ kind, at, label, ok });
  return [
    // Assignments, starts and ends come from the executions, which always arrive whole; the
    // activities are only the Team's newest and fill in what happened between.
    ...executions.flatMap((execution) => [
      mark('assigned', epoch(execution.assignedAt)),
      mark('started', epoch(execution.startedAt)),
      ...(isTerminalExecutionState(execution.state)
        ? [
            mark(
              'finished',
              epoch(execution.completedAt),
              null,
              execution.state === 'canceled' ? null : execution.state === 'completed',
            ),
          ]
        : []),
    ]),
    mark('resumed', epoch(worker.lifecycle?.lastResumedAt)),
    mark('stopped', stoppedAt),
    ...activities.flatMap((activity) => {
      const at = epoch(activity.recordedAt);
      if (activity.type === 'execution_waiting') return [mark('waiting', at)];
      if (activity.type === 'steered') return [mark('steered', at)];
      if (activity.type === 'worker_reported') return [mark('reported', at)];
      if (activity.type === 'attempt_started' && (activity.attemptOrdinal ?? 1) > 1)
        return [mark('resumed', at)];
      return [];
    }),
    ...(worker.activityLog ?? []).map(({ kind, label, at }) =>
      mark(kind === 'fileChange' ? 'file' : 'activity', epoch(at), workStepLabel(label)),
    ),
  ];
}

/** Dated marks in time order, each once. */
function orderedMarks(candidates: readonly MarkCandidate[]): LiveStageMark[] {
  const marks = new Map<string, LiveStageMark>();
  for (const { at, ...rest } of candidates)
    if (at !== null) marks.set(`${rest.kind}\u0000${at}\u0000${rest.label ?? ''}`, { ...rest, at });
  return [...marks.values()].sort((a, b) => a.at - b.at);
}

function stageArtifacts(
  input: LiveStageInput,
  isEarlier: (turnId: string, recordedAt: number | null) => boolean,
  workers: readonly WorkerSummary[],
  executionsByWorker: ReadonlyMap<string | null, TeamExecutionSummary[]>,
  inWindow: (at: number | null) => boolean,
): Pick<LiveStage, 'artifacts' | 'unnamedFiles'> {
  const files: LiveStageArtifact[] = [];
  const unnamedFiles: LiveStage['unnamedFiles'] = [];
  const addFile = (by: string, { key, label, deleted, at }: StageFile, unmerged = false) =>
    files.push({
      ...(unmerged ? { unmerged: true } : {}),
      id: stageFileId(by, key),
      kind: 'file',
      label,
      by,
      at,
      ok: null,
      exitCode: null,
      ...(deleted ? { deleted: true } : {}),
    });
  // Only the Leader's own edits are recorded here.
  for (const file of leaderFiles(
    input.fileChanges.filter(({ turnId }) => !isEarlier(turnId, null)),
  ))
    addFile(LEADER_LANE_ID, file);
  for (const worker of workers) {
    const own = executionsByWorker.get(worker.id) ?? [];
    const removed = removedInLog(worker, own);
    const listed = new Map<string, StageFile>();
    const collected: TeamExecutionSummary[] = [];
    const paths = new Set<string>();
    // By file, whether every job that lists it kept it out of the workspace.
    const keptOut = new Map<string, boolean>();
    const allKeptOut = own.length > 0 && own.every((job) => neverTakenIn(job));
    for (const execution of own) {
      const files = executionFiles(execution);
      if (files.length > 0) collected.push(execution);
      for (const { key, label, inRoot } of files) {
        listed.delete(key);
        const at = epoch(execution.completedAt);
        listed.set(key, { key, label, deleted: removed.has(inRoot), at });
        keptOut.set(key, (keptOut.get(key) ?? true) && neverTakenIn(execution, key));
        paths.add(logPath(inRoot));
      }
    }
    for (const file of listed.values()) addFile(worker.id, file, keptOut.get(file.key) === true);
    // Until a job's result is collected, the Worker's work log is the only record of its files.
    // Each job is read by its own record: the log speaks for the jobs that have no result yet.
    if (collected.length > 0 && collected.length === own.length) continue;
    const logged =
      collected.length === 0
        ? loggedFiles(worker, own, inWindow)
        : uncollectedFiles(worker, own, collected, { count: listed.size, paths }, inWindow);
    for (const file of logged.files) addFile(worker.id, file, allKeptOut);
    if (logged.unnamed.count > 0 || logged.unnamed.atLeast)
      unnamedFiles.push({
        by: worker.id,
        ...logged.unnamed,
        ...(allKeptOut ? { unmerged: true as const } : {}),
      });
  }

  // A Worker's command is recorded under the Leader's Turn without its name, so with Workers on
  // stage nobody can be credited.
  const commandOwner = workers.length === 0 ? LEADER_LANE_ID : null;
  const checks = new Map<string, LiveStageArtifact>();
  for (const { command } of input.commands) {
    const at = epoch(command.finishedAt);
    // A desktop operation proves nothing about the work, and a running command has no result yet.
    if (
      at === null ||
      command.desktopAction !== undefined ||
      isEarlier(command.turnId, epoch(command.createdAt) ?? at)
    )
      continue;
    const id = `check:${command.id}`;
    checks.set(id, {
      id,
      kind: 'check',
      label: commandLabel(command),
      by: commandOwner,
      at,
      ok:
        command.state === 'failed'
          ? false
          : command.state === 'exited' && command.exitCode !== null
            ? command.exitCode === 0
            : null,
      exitCode: command.exitCode,
    });
  }
  const images = uniqueById(input.images)
    .filter(({ turnId, createdAt }) => !isEarlier(turnId, epoch(createdAt)))
    .map((image): LiveStageArtifact => ({
      id: `image:${image.id}`,
      kind: 'image',
      label: '画像',
      by: LEADER_LANE_ID,
      at: epoch(image.createdAt),
      ok: null,
      exitCode: null,
    }));
  // Undated files lead, in the order they were changed; the rest follow in time order.
  return {
    artifacts: [...files, ...checks.values(), ...images].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)),
    unnamedFiles,
  };
}

/**
 * Whether the records say that what a job wrote never reached the workspace: it ended without
 * completing, and its separate copy is kept with nothing integrated. With `fileKey`, only the
 * repository of that file is asked. Anything the records do not say this of is not claimed.
 */
function neverTakenIn({ state, isolation }: TeamExecutionSummary, fileKey?: string): boolean {
  if (state !== 'failed' && state !== 'canceled') return false;
  const repositories = (isolation?.repositories ?? []).filter(
    ({ repoPath }) => fileKey === undefined || fileKey.startsWith(`${repoPath}:`),
  );
  return (
    repositories.length > 0 &&
    repositories.every(
      (repository) => repository.integratedHead === null && repository.state === 'quarantined',
    )
  );
}

/**
 * How many files a list names, each counted once however many lanes changed it. The same path
 * with and without its workspace folder is one file; in two named folders it is two.
 */
function distinctFiles(artifacts: readonly LiveStageArtifact[]): number {
  const folders = new Map<string, Set<string>>();
  for (const { label } of artifacts) {
    const cut = label.indexOf(' › ');
    const path = cut < 0 ? label : label.slice(cut + 3).replaceAll('››', '›');
    const key = logPath(path);
    const found = folders.get(key) ?? new Set<string>();
    if (cut >= 0) found.add(label.slice(0, cut));
    folders.set(key, found);
  }
  return [...folders.values()].reduce((sum, { size }) => sum + Math.max(1, size), 0);
}

/** The totals of the changed files, over all lanes. */
function fileCounts(
  artifacts: readonly LiveStageArtifact[],
  unnamedFiles: LiveStage['unnamedFiles'],
): Pick<LiveStageCounts, 'files' | 'filesAtLeast' | 'filesUnmerged'> {
  const all = artifacts.filter(({ kind }) => kind === 'file');
  const taken = all.filter(({ unmerged }) => unmerged !== true);
  const named = distinctFiles(taken);
  const counted = unnamedFiles.filter(({ unmerged }) => unmerged !== true);
  const sum = named + counted.reduce((total, { count }) => total + count, 0);
  // The files one lane only counts can be files another lane names or counts: what is certain is
  // the most any single lane accounts for, or all the names.
  const files = Math.max(
    named,
    ...counted.map(
      ({ by, count }) => count + distinctFiles(taken.filter((item) => item.by === by)),
    ),
  );
  const unmerged =
    distinctFiles(all) -
    named +
    unnamedFiles.reduce((total, item) => total + (item.unmerged ? item.count : 0), 0);
  return {
    files,
    ...(files < sum ? { filesAtLeast: true } : {}),
    ...(unmerged > 0 ? { filesUnmerged: unmerged } : {}),
  };
}

/** A path as the work log's steps are keyed by it. */
function logPath(path: string): string {
  return normalizeWorkspaceDisplayRelativePath(path, 'win32') ?? path;
}

/**
 * What the work log says of the jobs whose result is not collected, for a Worker that also has a
 * collected one. The log names no job, so a step is told by its time: whatever was logged while a
 * collected job ran is that job's, and its result already says it. A file the collected result
 * lists is not listed again. Where the records cannot tell the jobs apart, nothing is taken from
 * the log and the count says there may be more.
 */
function uncollectedFiles(
  worker: WorkerSummary,
  own: readonly TeamExecutionSummary[],
  collected: readonly TeamExecutionSummary[],
  listed: ListedFiles,
  inWindow: (at: number | null) => boolean,
): ReturnType<typeof loggedFiles> {
  const spans = collected.map(({ startedAt, completedAt }) => ({
    from: epoch(startedAt),
    to: epoch(completedAt),
  }));
  if (spans.some(({ from, to }) => from === null || to === null)) {
    const all = loggedFiles(worker, own, inWindow);
    const any = all.files.length > 0 || all.unnamed.count > 0 || all.unnamed.atLeast;
    return { files: [], unnamed: { count: 0, atLeast: any } };
  }
  const logged = loggedFiles(
    worker,
    own,
    (at) => inWindow(at) && at !== null && !spans.some(({ from, to }) => at >= from! && at <= to!),
    listed,
  );
  const files = logged.files.filter(({ key }) => !listed.paths.has(key));
  // Of several folders the same path can be two files: the one left out may be another file.
  const folders = new Set(
    own.flatMap(({ isolation }) => (isolation?.roots ?? []).map(({ rootId }) => rootId)),
  ).size;
  const sameName = files.length < logged.files.length && folders > 1;
  // Main keeps only the newest entries: once full, steps of these jobs may have left the log.
  const full =
    (worker.activityLog?.length ?? 0) >= WORKER_ACTIVITY_LOG_LIMIT &&
    own.some((job) => !collected.includes(job) && job.accessMode !== 'read-only');
  return {
    files,
    unnamed: {
      count: logged.unnamed.count,
      atLeast: logged.unnamed.atLeast || sameName || full,
    },
  };
}

export function stageFileId(laneId: string, key: string): string {
  return `file:${laneId}:${key}`;
}

const COMMAND_LABEL_CHARS = 160;

function commandLabel({ executable, argv }: CommandSummary): string {
  const line =
    shellLineOf(executable, argv) ??
    [executable.split(/[\\/]/u).at(-1) ?? executable, ...argv].join(' ');
  // The person's home folder is not shown: it names them. Shortened before the cut, so that the
  // cut cannot leave half of it behind.
  const text = abbreviateHomePathsIn(line.slice(0, COMMAND_LABEL_CHARS * 6))
    .slice(0, COMMAND_LABEL_CHARS * 2)
    .replace(/\s+/gu, ' ')
    .trim();
  return text.length > COMMAND_LABEL_CHARS ? `${text.slice(0, COMMAND_LABEL_CHARS - 1)}…` : text;
}

function stageApproval(
  approval: ApprovalSummary,
  workers: readonly WorkerSummary[],
): LiveStageApproval {
  const requester = approval.requester?.label ?? null;
  // The label is the Worker's role, cut with an ellipsis when long: it names a lane only when
  // exactly one Worker fits it.
  const cut = requester?.endsWith('…') ? requester.slice(0, -1) : null;
  const matches =
    requester === null
      ? []
      : workers.filter(
          ({ role, state }) =>
            state !== 'stopped' && (role === requester || (cut !== null && role.startsWith(cut))),
        );
  return {
    id: approval.id,
    by: requester === null ? LEADER_LANE_ID : matches.length === 1 ? matches[0]!.id : null,
    requester,
    label: approval.reason,
    target: approval.target,
    at: epoch(approval.createdAt),
    expiresAt: epoch(approval.expiresAt),
  };
}

function extreme(
  pick: (a: number, b: number) => number,
  values: readonly (number | null)[],
): number | null {
  return values.reduce<number | null>(
    (found, value) => (value === null ? found : found === null ? value : pick(found, value)),
    null,
  );
}
const min = (values: readonly (number | null)[]) => extreme(Math.min, values);
const max = (values: readonly (number | null)[]) => extreme(Math.max, values);

/** A clock set back between the two records must not give a negative length. */
function notBefore(end: number | null, start: number | null): number | null {
  return end === null || start === null ? end : Math.max(end, start);
}

function push<K, T>(groups: Map<K, T[]>, key: K, item: T): void {
  const group = groups.get(key);
  if (group === undefined) groups.set(key, [item]);
  else group.push(item);
}

function groupBy<K, T>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) push(groups, key(item), item);
  return groups;
}
