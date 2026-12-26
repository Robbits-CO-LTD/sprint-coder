import type { TeamDetail, TeamExecutionSummary, TeamMissionSummary } from '../types/sprint-coder';
import { teamCheckOf, type TeamCheck } from './team-check';
import {
  AGAIN_TEXT,
  LEADER_LANE_ID,
  begunAgain,
  stageFileId,
  type LiveStage,
  type LiveStageArtifact,
  type LiveStageInput,
  type LiveStageLane,
} from './live-stage';
import { executionFiles, type UnnamedFiles } from './live-stage-files';
import {
  blockedExecutions,
  currentDirectWork,
  directWork,
  epoch,
  executionsOnStage,
  uniqueById,
  type BlockedBy,
  type DirectWork,
} from './live-stage-records';
import {
  executionWorkPhase,
  isTerminalExecutionState,
  latestExecutionForWorker,
  primaryExecutionWait,
  type TeamQueueReason,
} from './team-execution-display';
import { finalReportText } from './worker-thread';

// The live stage as a picture of how the work hangs together: who handed what to whom, what waits
// for what, and what came back. Like the stage itself it holds recorded facts only. Every line
// names the records it was drawn from, and a record that cannot be drawn is listed in `undrawn`
// rather than dropped in silence.
//
// Two halves: `buildStageGraph` reads the records, `layoutStageGraph` places the result. The
// placement depends only on what `StageGraph.key` covers, so a changed state never moves a node.

export const REQUEST_NODE_ID = 'request';

/** `jobs`: one node per execution. `workers`: one per Worker. `solo`: the AI and what it made. */
export type StageGraphMode = 'empty' | 'solo' | 'workers' | 'jobs';

/**
 * `queued` waits for its turn, `resume` waits for a person, `standby` is a Worker without work.
 * `resume` is not `failed`: a planned job whose attempt fails is parked until someone resumes it.
 */
export type StageNodeState =
  'running' | 'approval' | 'queued' | 'standby' | 'resume' | 'completed' | 'failed' | 'stopped';

export type StageNodeFiles = {
  total: number;
  /** The first few, for the node itself. */
  shown: string[];
  /** Read from the work log of a job whose result is not collected yet: there may be more. */
  partial: boolean;
  /** Those of `shown` that the work removed. */
  removed?: string[];
  /** Set where the record cannot tell the exact number: `total` is what is certain. */
  atLeast?: true;
};

/**
 * Which resume Main would accept for the job now. The first two are a planned graph's
 * (`graphs.resumeStep`, `graphs.resumeIntegration`), `mission` is a sequential plan's
 * (`teams.resumeMission`), and `execution-integration` a job's without a plan.
 */
export type StageResumeHow =
  'graph-step' | 'graph-integration' | 'mission' | 'execution-integration';
export type StageNodeResume = {
  /** Null when no resume can be asked for from here: offer no button. */
  how: StageResumeHow | null;
  executionId: string;
  missionId: string | null;
  stepKey: string | null;
  generation: number | null;
  /** A `graph-step` Main only resumes after a person has reviewed what the job left behind. */
  reviewRequired: boolean;
};

type MissionStep = TeamMissionSummary['steps'][number];
/** `same-worker`: its own Worker has another job to finish first. */
export type StageQueueReason =
  | TeamQueueReason
  | 'same-worker'
  | `exclusive:${NonNullable<TeamExecutionSummary['waitingForResource']>}`;
export type StageWaitReason = NonNullable<NonNullable<MissionStep['graph']>['waitReason']>;

export type StageGraphNode = {
  id: string;
  kind: 'request' | 'leader' | 'agent' | 'job' | 'artifact';
  /** One line of the record itself: a role, or the start of the instruction. Never a summary. */
  title: string;
  /** The whole recorded text behind the title; null when the title is all there is. */
  text: string | null;
  /** Whose node it is: a lane id. Null for the request, and for an unknown assignee. */
  laneId: string | null;
  /** The name of the Worker a job is assigned to. Null for every other node. */
  who: string | null;
  role: LiveStageLane['role'] | null;
  /** Null when no record says. A request and an artifact have none. */
  state: StageNodeState | null;
  /** Set on a `completed` node whose Worker answered that it did part of what it was asked. */
  partial?: true;
  /**
   * Set on a `failed` node whose work a Worker hired afterwards finished (`LiveStageLane.redone`):
   * that Worker's name. The node stays `failed`.
   */
  redoneBy?: string;
  /** Set on a `completed` node with a done criterion its Worker had no tool to check. */
  unverified?: true;
  /** Set on a `completed` node that wrote files: who has checked the result. */
  check?: TeamCheck;
  assignedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  /** What it is doing, or what it reported. Null where the record does not say which job it is. */
  line: string | null;
  quietSince: number | null;
  approvalIds: string[];
  files: StageNodeFiles | null;
  /** Why a planned job has not begun: as Main recorded it, or the order of a sequential plan. */
  waitReason: StageWaitReason | null;
  /** Why it waits for its turn. Null unless `state` is `queued`. */
  queueReason: StageQueueReason | null;
  /**
   * Set on a planned job that cannot begin as the plan stands: a job it waits for, or one further
   * back, ended this way without completing. The record may omit how it ended.
   */
  blockedBy: BlockedBy | 'unknown' | null;
  resume: StageNodeResume | null;
  executionIds: string[];
  artifact: LiveStageArtifact | null;
  /** Where it is placed from. It is not a line: a line needs a record of its own. */
  parentId: string | null;
  /** The nodes the agreed plan has it wait for. */
  afterIds: string[];
};

type NonEmpty<T> = readonly [T, ...T[]];
type EdgeBase = { id: string; from: string; to: string };
export type StageAssignedRecord =
  | { source: 'execution'; id: string; at: number | null }
  /** The Leader's message that asks a Worker directly, without a job (`team_send_to_worker`). */
  | { source: 'direct-message'; id: string; at: number | null }
  /** The user's own message, for the line from the request to the AI. */
  | { source: 'request-message'; id: string; at: number | null };
/** What the report itself says. Null when it does not say. */
export type StageReportStatus = 'succeeded' | 'failed' | 'partial' | null;
export type StageReportedRecord = {
  id: string;
  at: number | null;
  /** A failed job reports too, so a report alone is not good news. */
  status: StageReportStatus;
} & (
  | {
      source: 'team-message';
      executionId: string;
      executionState: TeamExecutionSummary['state'];
    }
  /** The answer to a direct request, which has no job. */
  | { source: 'direct-message' }
);
export type StageAfterRecord = {
  /** The execution of the step that waits. */
  id: string;
  missionId: string;
} &
  /** The agreed plan names what the step depends on. */
  (
    | { source: 'mission-step'; stepKey: string; dependsOn: string }
    /** The plan is sequential: each step begins when the one before it has completed. */
    | { source: 'mission-order'; ordinal: number; afterOrdinal: number }
  );
/** A job's own recorded dependency (`dependsOn`). `order` is a record only: it never waits. */
export type StageDependencyRecord = {
  id: string;
  source: 'dependency';
  dependsOn: string;
  waits: NonNullable<TeamExecutionSummary['dependsOn']>[number]['kind'];
  reason: string | null;
};
export type StageMadeRecord = { source: 'artifact'; id: string; at: number | null };

/** A line of any kind carries at least one record of exactly that kind. */
export type StageGraphEdge = EdgeBase &
  (
    | { kind: 'assigned'; records: NonEmpty<StageAssignedRecord> }
    | { kind: 'reported'; records: NonEmpty<StageReportedRecord> }
    | { kind: 'after'; records: NonEmpty<StageAfterRecord | StageDependencyRecord> }
    | { kind: 'made'; records: NonEmpty<StageMadeRecord> }
  );
export type StageGraphEdgeKind = StageGraphEdge['kind'];

/** A record of a line that has no place to be drawn. */
export type StageUndrawn = {
  kind: StageGraphEdgeKind;
  recordId: string;
  /**
   * `unknown-end`: one end is not on the stage. `several-jobs`: its agent holds several jobs and
   * the record does not say which. `self`: both ends are the same.
   */
  reason: 'unknown-end' | 'several-jobs' | 'self';
};

export type StageGraph = {
  mode: StageGraphMode;
  nodes: StageGraphNode[];
  edges: StageGraphEdge[];
  undrawn: StageUndrawn[];
  /** Approvals no single node can be credited with. They still have to be answerable. */
  unplacedApprovalIds: string[];
  /** Commands and images recorded without saying which Worker they belong to. */
  unplacedArtifactIds: string[];
  /** Same key, same placement: ids, kinds, parents and what waits for what. No states. */
  key: string;
};

export const GOES_ON_TEXT = '担当の結果を受けて、続きを始めます';

/**
 * The picture while the app is about to go on by itself after the Workers: the one that leads is
 * not shown as over, which would read as the whole work having stopped. It is at work, and says
 * what comes next. A Leader that waits for an approval, or is at work already, stays as it is.
 */
export function stageGraphGoingOn(graph: StageGraph): StageGraph {
  const leads = (item: StageGraphNode) =>
    item.kind === 'leader' &&
    (item.state === 'completed' || item.state === 'failed' || item.state === 'stopped');
  if (graph.mode === 'solo' || !graph.nodes.some(leads)) return graph;
  return {
    ...graph,
    nodes: graph.nodes.map((item) =>
      // Its time is not counted on from the Turn that is over: the Workers went on after that.
      leads(item)
        ? { ...item, state: 'running', startedAt: null, endedAt: null, line: GOES_ON_TEXT }
        : item,
    ),
  };
}

export type StageRequest = { id: string; text: string; at: number | null };

/** The message that opened the work on the stage. Null when none is recorded as doing so. */
export function stageRequest(
  { turn, messages }: Pick<LiveStageInput, 'turn' | 'messages'>,
  stage: LiveStage,
): StageRequest | null {
  const start = stage.startedAt;
  if (start === null) return null;
  // A live Turn starts at its own time, which may differ from its message's.
  const liveTurn = turn !== undefined && epoch(turn.startedAt) === start ? turn.turnId : null;
  const found =
    messages.find(
      ({ author, turnId }) => author === 'user' && liveTurn !== null && turnId === liveTurn,
    ) ??
    messages.find(
      ({ author, turnId, createdAt }) =>
        author === 'user' && turnId !== null && epoch(createdAt) === start,
    );
  return found === undefined
    ? null
    : { id: found.id, text: found.content, at: epoch(found.createdAt) };
}

export function buildStageGraph(
  stage: LiveStage,
  team: TeamDetail | null,
  request: StageRequest | null = null,
): StageGraph {
  const leader = stage.lanes.find(({ role }) => role === 'leader');
  const recorded = uniqueById(team?.executions ?? []);
  const blocked = blockedExecutions(team, recorded);
  // The Leader's lane begins where the stage does.
  const executions = executionsOnStage(
    recorded,
    leader?.startedAt ?? null,
    team?.workers ?? [],
    blocked,
  );
  const steps = missionSteps(team);
  const workerLanes = stage.lanes.filter(({ role }) => role !== 'leader');
  const mode: StageGraphMode =
    leader === undefined
      ? 'empty'
      : executions.some(
            ({ id, missionId, dependsOn }) =>
              missionId !== null || steps.has(id) || dependsOn !== undefined,
          )
        ? 'jobs'
        : workerLanes.length > 0
          ? 'workers'
          : 'solo';
  if (leader === undefined) return finish(mode, [], new Lines(), stage);

  const lines = new Lines();
  const nodes: StageGraphNode[] = [];
  if (request !== null) {
    nodes.push(
      node(REQUEST_NODE_ID, 'request', titleOf(request.text), {
        text: request.text,
        startedAt: request.at,
      }),
    );
    lines.add('assigned', REQUEST_NODE_ID, LEADER_LANE_ID, {
      source: 'request-message',
      id: request.id,
      at: request.at,
    });
  }
  nodes.push(laneNode(leader, stage, request === null ? null : REQUEST_NODE_ID));

  if (mode === 'solo') {
    for (const artifact of stage.artifacts) {
      if (artifact.by !== LEADER_LANE_ID) continue;
      nodes.push(
        node(artifact.id, 'artifact', artifact.label, {
          laneId: LEADER_LANE_ID,
          endedAt: artifact.at,
          artifact,
          parentId: LEADER_LANE_ID,
        }),
      );
      lines.add('made', LEADER_LANE_ID, artifact.id, {
        source: 'artifact',
        id: artifact.id,
        at: artifact.at,
      });
    }
    return finish(mode, nodes, lines, stage);
  }

  const leaderAgentId = team?.team.leaderAgentId ?? null;
  const laneIdOf = (agentId: string) => (agentId === leaderAgentId ? LEADER_LANE_ID : agentId);
  const byWorker = new Map<string, TeamExecutionSummary[]>();
  for (const execution of executions) {
    const own = byWorker.get(execution.assigneeAgentId);
    if (own === undefined) byWorker.set(execution.assigneeAgentId, [execution]);
    else own.push(execution);
  }
  const byId = new Map(executions.map((execution) => [execution.id, execution]));
  // In the Team's own order, whatever order the caller shows its lanes in.
  const workerOrder = new Map(team?.workers.map(({ id }, index) => [id, index]));
  const lanes = [...workerLanes].sort(
    (a, b) => (workerOrder.get(a.id) ?? 0) - (workerOrder.get(b.id) ?? 0),
  );
  const laneById = new Map(lanes.map((lane) => [lane.id, lane]));
  const stoppedWorkers = new Set(
    team?.workers.flatMap(({ id, state }) => (state === 'stopped' ? [id] : [])),
  );
  const stateOf = (execution: TeamExecutionSummary) =>
    executionState(
      execution,
      steps.get(execution.id)?.step,
      stoppedWorkers.has(execution.assigneeAgentId),
    );
  const reportLines = lastReports(team, byId);
  const directs = directWork(team, leader.startedAt);
  /**
   * How a Worker stands. An unfinished job speaks for it: nothing else can be asked of it meanwhile.
   * With none its lane does, which also knows what it was asked directly.
   */
  const workerState = (
    lane: LiveStageLane,
    latest: TeamExecutionSummary | null,
  ): StageNodeState | null =>
    latest !== null && !isTerminalExecutionState(latest.state) ? stateOf(latest) : laneState(lane);

  if (mode === 'workers')
    for (const lane of lanes) {
      const own = byWorker.get(lane.id) ?? [];
      const latest = latestExecutionForWorker(own, lane.id);
      const direct = directs.get(lane.id) ?? [];
      const last = direct.at(-1);
      const base = laneNode(lane, stage, lane.parentId);
      const state = withApproval(workerState(lane, latest), base.approvalIds);
      const current = currentDirectWork(direct, own);
      nodes.push({
        ...base,
        state,
        text:
          own.length + direct.length === 1
            ? (own[0]?.instructionPreview ?? last?.request.content ?? null)
            : null,
        assignedAt: epoch(current?.request.createdAt ?? latest?.assignedAt),
        line: partialLine(current) ?? base.line,
        ...(latest === null ? {} : stageWaitOf(latest, state)),
        resume: state === 'resume' && latest !== null ? resumeOf(latest, undefined) : null,
        executionIds: own.map(({ id }) => id),
      });
    }
  else {
    for (const execution of inPlanOrder(executions, steps)) {
      const own = byWorker.get(execution.assigneeAgentId) ?? [];
      const lane = laneById.get(execution.assigneeAgentId);
      nodes.push(
        jobNode(execution, steps.get(execution.id), lane, stage, {
          state: stateOf(execution),
          // The Worker's own records name no job, so they are told apart only by there being one.
          only: own.length === 1 && !directs.has(execution.assigneeAgentId),
          onlyRunning: own.filter((item) => stateOf(item) === 'running').length === 1,
          report: reportOfThisTry(execution, stateOf(execution), reportLines.get(execution.id)),
          blockedBy: blocked.get(execution.id) ?? null,
        }),
      );
    }
    for (const lane of lanes) {
      const own = byWorker.get(lane.id) ?? [];
      const last = directs.get(lane.id)?.at(-1);
      const latest = latestExecutionForWorker(own, lane.id);
      const base = laneNode(lane, stage, last === undefined ? lane.parentId : LEADER_LANE_ID);
      if (latest === null && last === undefined) {
        nodes.push(base);
        continue;
      }
      // A Worker with jobs has a node of its own only for what none of them accounts for.
      const free = latest === null || isTerminalExecutionState(latest.state);
      const beyond =
        free &&
        (lane.status === 'running' ||
          base.approvalIds.length > 0 ||
          (lane.status === 'failed' && latest?.state !== 'failed'));
      if (last === undefined && !beyond) continue;
      const answered = last?.answer ?? null;
      const approvalIds = free ? base.approvalIds : [];
      nodes.push({
        ...base,
        state: withApproval(
          answered !== null
            ? answered.status === 'failed'
              ? 'failed'
              : 'completed'
            : free
              ? workerState(lane, latest)
              : null,
          approvalIds,
        ),
        // The lane may speak of a later job: this node is the request's own.
        ...(answered?.status === 'partial' ? { partial: true } : {}),
        text: last?.request.content ?? null,
        assignedAt: epoch(last?.request.createdAt),
        startedAt: epoch(last?.request.createdAt),
        endedAt: epoch(answered?.message.createdAt),
        line:
          answered !== null
            ? (partialLine(last) ?? reportLine(answered.message.content))
            : free
              ? unlessInstruction(lane.latest, last?.request.content ?? '')
              : null,
        quietSince: free ? base.quietSince : null,
        approvalIds,
        // Its files are recorded with its jobs, and a direct request may not write.
        files: latest === null ? base.files : null,
      });
    }
  }

  const known = new Map(nodes.map((item) => [item.id, item]));
  /**
   * The node that stands for an agent as the giver of work or the receiver of a report. `at` is when
   * it gave the work: what it gave before it was asked directly cannot come from that request.
   */
  const agentEnd = (
    agentId: string,
    at: number | null,
  ): { id: string } | { reason: StageUndrawn['reason'] } => {
    const id = laneIdOf(agentId);
    const own = mode === 'jobs' ? (byWorker.get(agentId) ?? []) : [];
    if (own[0] === undefined) return known.has(id) ? { id } : { reason: 'unknown-end' };
    const asked = directs.get(agentId)?.[0];
    const askedAt = epoch(asked?.request.createdAt);
    const maybeDirect = asked !== undefined && (at === null || askedAt === null || at >= askedAt);
    return own.length > 1 || maybeDirect ? { reason: 'several-jobs' } : { id: jobId(own[0].id) };
  };
  const workerEnd = (execution: TeamExecutionSummary) =>
    mode === 'jobs' ? jobId(execution.id) : execution.assigneeAgentId;

  for (const execution of executions) {
    const from = agentEnd(execution.createdByAgentId, epoch(execution.assignedAt));
    const target = known.get(workerEnd(execution));
    if (!('id' in from) || target === undefined) {
      lines.skip('assigned', execution.id, 'id' in from ? 'unknown-end' : from.reason);
      continue;
    }
    if (
      lines.add('assigned', from.id, target.id, {
        source: 'execution',
        id: execution.id,
        at: epoch(execution.assignedAt),
      })
    )
      target.parentId ??= from.id;
  }
  for (const [workerId, items] of directs)
    for (const { request, answer } of items) {
      // The Leader asks and is answered; the Worker's node is its own, whichever the mode.
      const at = epoch(request.createdAt);
      if (known.has(workerId))
        lines.add('assigned', LEADER_LANE_ID, workerId, {
          source: 'direct-message',
          id: request.id,
          at,
        });
      else lines.skip('assigned', request.id, 'unknown-end');
      if (answer === null) continue;
      if (known.has(workerId))
        lines.add('reported', workerId, LEADER_LANE_ID, {
          source: 'direct-message',
          id: answer.message.id,
          at: epoch(answer.message.createdAt),
          status: answer.status,
        });
      else lines.skip('reported', answer.message.id, 'unknown-end');
    }
  // A Worker whose own parent holds one job hangs from that job; one with several stays unplaced.
  if (mode === 'jobs')
    for (const item of nodes)
      if (item.kind === 'agent' && item.parentId !== null && !known.has(item.parentId)) {
        const hired = team?.workers.find(({ id }) => id === item.id)?.createdAt;
        const end = agentEnd(item.parentId, epoch(hired));
        item.parentId = 'id' in end ? end.id : null;
      }

  for (const message of uniqueById(team?.messages ?? [])) {
    const execution = message.executionId === null ? undefined : byId.get(message.executionId);
    // The instruction itself is a message of the execution too: only the assignee reports.
    if (execution === undefined || message.sourceAgentId !== execution.assigneeAgentId) continue;
    const to = agentEnd(message.targetAgentId, epoch(execution.assignedAt));
    const from = workerEnd(execution);
    if (!('id' in to) || !known.has(from)) {
      lines.skip('reported', message.id, 'id' in to ? 'unknown-end' : to.reason);
      continue;
    }
    lines.add('reported', from, to.id, {
      source: 'team-message',
      id: message.id,
      at: epoch(message.createdAt),
      executionId: execution.id,
      executionState: execution.state,
      status: reportStatus(message.content),
    });
  }

  if (mode === 'jobs')
    for (const { mission, step } of steps.values()) {
      const target = known.get(jobId(step.executionId));
      if (target === undefined) continue;
      if (mission.mode === 'sequential' && step.ordinal > 1) {
        const afterOrdinal = step.ordinal - 1;
        const before = mission.steps.find(({ ordinal }) => ordinal === afterOrdinal);
        const from = before === undefined ? undefined : known.get(jobId(before.executionId));
        if (from === undefined) lines.skip('after', step.executionId, 'unknown-end');
        else if (
          lines.add('after', from.id, target.id, {
            source: 'mission-order',
            id: step.executionId,
            missionId: mission.id,
            ordinal: step.ordinal,
            afterOrdinal,
          })
        )
          target.afterIds.push(from.id);
        // Main queues a step only once the one before it has completed.
        if (target.state === 'queued' && before !== undefined && before.state !== 'completed')
          target.waitReason = 'dependencies';
        continue;
      }
      if (step.graph === undefined) continue;
      for (const key of new Set(step.graph.dependsOn ?? [])) {
        const before = mission.steps.find((item) => item.graph?.key === key);
        const from = before === undefined ? undefined : known.get(jobId(before.executionId));
        if (from === undefined) {
          lines.skip('after', step.executionId, 'unknown-end');
          continue;
        }
        if (
          lines.add('after', from.id, target.id, {
            source: 'mission-step',
            id: step.executionId,
            missionId: mission.id,
            stepKey: step.graph.key,
            dependsOn: key,
          })
        )
          target.afterIds.push(from.id);
      }
    }
  if (mode === 'jobs')
    for (const execution of executions) {
      const target = known.get(jobId(execution.id));
      if (target === undefined) continue;
      for (const { executionId, kind, reason } of execution.dependsOn ?? []) {
        const from = known.get(jobId(executionId));
        if (from === undefined) {
          lines.skip('after', execution.id, 'unknown-end');
          continue;
        }
        if (
          lines.add('after', from.id, target.id, {
            source: 'dependency',
            id: execution.id,
            dependsOn: executionId,
            waits: kind,
            reason,
          })
        )
          target.afterIds.push(from.id);
      }
    }
  return finish(mode, nodes, lines, stage);
}

/** Collects lines so that two records of the same line share it, and none exists without one. */
class Lines {
  readonly edges = new Map<string, StageGraphEdge>();
  readonly undrawn: StageUndrawn[] = [];

  add<K extends StageGraphEdgeKind>(
    kind: K,
    from: string,
    to: string,
    record: Extract<StageGraphEdge, { kind: K }>['records'][0],
  ): boolean {
    if (from === to) {
      this.skip(kind, record.id, 'self');
      return false;
    }
    const id = JSON.stringify([kind, from, to]);
    const records = [...(this.edges.get(id)?.records ?? []), record];
    this.edges.set(id, { id, kind, from, to, records } as unknown as StageGraphEdge);
    return true;
  }

  skip(kind: StageGraphEdgeKind, recordId: string, reason: StageUndrawn['reason']): void {
    this.undrawn.push({ kind, recordId, reason });
  }
}

function finish(
  mode: StageGraphMode,
  nodes: StageGraphNode[],
  lines: Lines,
  stage: LiveStage,
): StageGraph {
  const approvalIds = new Set(nodes.flatMap((item) => item.approvalIds));
  return {
    mode,
    nodes,
    edges: [...lines.edges.values()],
    undrawn: lines.undrawn,
    unplacedApprovalIds: stage.approvals.map(({ id }) => id).filter((id) => !approvalIds.has(id)),
    // With Workers on stage nothing says whose command or image it was, whatever lane it is under.
    unplacedArtifactIds:
      mode === 'solo' || mode === 'empty'
        ? []
        : stage.artifacts.filter(({ kind }) => kind !== 'file').map(({ id }) => id),
    key: JSON.stringify(
      nodes
        .map(({ id, kind, artifact, parentId, afterIds }) => [
          id,
          artifact?.kind ?? kind,
          parentId,
          [...afterIds].sort(),
        ])
        .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    ),
  };
}

const TITLE_CHARS = 120;
const LINE_CHARS = 160;
const SHOWN_FILES = 3;

function node(
  id: string,
  kind: StageGraphNode['kind'],
  title: string,
  rest: Partial<StageGraphNode>,
): StageGraphNode {
  return {
    id,
    kind,
    title,
    text: null,
    laneId: null,
    who: null,
    role: null,
    state: null,
    assignedAt: null,
    startedAt: null,
    endedAt: null,
    line: null,
    quietSince: null,
    approvalIds: [],
    files: null,
    waitReason: null,
    queueReason: null,
    blockedBy: null,
    resume: null,
    executionIds: [],
    artifact: null,
    parentId: null,
    afterIds: [],
    ...rest,
  };
}

function redoneBy(lane: LiveStageLane | undefined, stage: LiveStage): { redoneBy?: string } {
  const by = stage.lanes.find(({ id }) => id === lane?.redone?.by);
  return by === undefined ? {} : { redoneBy: by.name };
}

function laneNode(lane: LiveStageLane, stage: LiveStage, parentId: string | null): StageGraphNode {
  const approvalIds = stage.approvals.filter(({ by }) => by === lane.id).map(({ id }) => id);
  return node(lane.id, lane.role === 'leader' ? 'leader' : 'agent', lane.name, {
    laneId: lane.id,
    role: lane.role,
    state: withApproval(laneState(lane), approvalIds),
    ...(lane.partial === true ? { partial: true } : {}),
    ...redoneBy(lane, stage),
    ...(lane.unverified === undefined ? {} : { unverified: true }),
    ...(lane.check === undefined ? {} : { check: lane.check }),
    startedAt: lane.startedAt,
    endedAt: lane.endedAt,
    line: lane.latest,
    quietSince: lane.quietSince,
    approvalIds,
    files: laneFiles(stage, lane.id, lane.role !== 'leader' && lane.endedAt === null),
    parentId,
  });
}

function jobNode(
  execution: TeamExecutionSummary,
  planned: { mission: TeamMissionSummary; step: MissionStep } | undefined,
  lane: LiveStageLane | undefined,
  stage: LiveStage,
  known: {
    state: StageNodeState;
    only: boolean;
    onlyRunning: boolean;
    report: string | null;
    blockedBy: BlockedBy | null;
  },
): StageGraphNode {
  const text = planned?.step.objective ?? execution.instructionPreview;
  const current = known.state === 'running' && known.onlyRunning;
  const approvalIds = current
    ? stage.approvals.filter(({ by }) => by !== null && by === lane?.id).map(({ id }) => id)
    : [];
  // Named as the lane's own list names them: the same record says it on both.
  const gone = new Set(stage.artifacts.filter(({ deleted }) => deleted).map(({ id }) => id));
  const recorded = executionFiles(execution).map(({ key, label }) => ({
    label,
    deleted: gone.has(stageFileId(execution.assigneeAgentId, key)),
  }));
  return node(jobId(execution.id), 'job', titleOf(text), {
    text,
    laneId: lane?.id ?? null,
    who: lane?.name ?? null,
    role: lane?.role ?? null,
    state: withApproval(known.state, approvalIds),
    ...(known.state === 'failed' ? redoneBy(lane, stage) : {}),
    ...(execution.unverifiedCriteria === undefined ? {} : { unverified: true }),
    ...checkOf(execution),
    assignedAt: epoch(execution.assignedAt),
    startedAt: epoch(execution.startedAt),
    endedAt: isTerminalExecutionState(execution.state) ? epoch(execution.completedAt) : null,
    // While it is the Worker's only job, what the Worker does is what the job does. Until it
    // does something, the job says that it is at work again when it is.
    line:
      known.only && current
        ? (unlessInstruction(lane?.latest ?? null, text) ?? againLine(execution))
        : known.report,
    quietSince: current ? (lane?.quietSince ?? null) : null,
    approvalIds,
    files:
      recorded.length > 0
        ? filesOf(recorded, undefined, false)
        : known.only && lane !== undefined
          ? laneFiles(stage, lane.id, true)
          : null,
    waitReason: planned?.step.graph?.waitReason ?? null,
    ...stageWaitOf(execution, known.state, known.blockedBy),
    resume: known.state === 'resume' ? resumeOf(execution, planned) : null,
    executionIds: [execution.id],
  });
}

function checkOf(execution: Parameters<typeof teamCheckOf>[0]): { check?: TeamCheck } {
  const check = teamCheckOf(execution);
  return check === undefined ? {} : { check };
}

function jobId(executionId: string): string {
  return `job:${executionId}`;
}

function laneFiles(stage: LiveStage, laneId: string, partial: boolean): StageNodeFiles | null {
  return filesOf(
    stage.artifacts.filter(({ by, kind }) => by === laneId && kind === 'file'),
    stage.unnamedFiles.find(({ by }) => by === laneId),
    partial,
  );
}

function filesOf(
  files: readonly { label: string; deleted?: boolean | undefined }[],
  unnamed: UnnamedFiles | undefined,
  partial: boolean,
): StageNodeFiles | null {
  const total = files.length + (unnamed?.count ?? 0);
  if (total === 0) return null;
  const first = files.slice(0, SHOWN_FILES);
  const removed = first.filter(({ deleted }) => deleted === true).map(({ label }) => label);
  return {
    total,
    shown: first.map(({ label }) => label),
    partial,
    ...(removed.length > 0 ? { removed } : {}),
    ...(unnamed?.atLeast === true ? { atLeast: true } : {}),
  };
}

/** A planned job's first activity is its whole instruction, which the title already shows. */
function unlessInstruction(line: string | null, instruction: string): string | null {
  if (line === null) return null;
  const flat = (value: string) => value.replace(/\s+/gu, ' ').trim();
  const said = flat(line.replace(/…$/u, ''));
  return said === '' || flat(instruction).startsWith(said) ? null : line;
}

function titleOf(text: string): string {
  // Instructions run to 10,000 characters and this runs on every update: read only the start.
  const first =
    text
      .trimStart()
      .slice(0, TITLE_CHARS * 2)
      .split(/\r?\n/u)[0]
      ?.trim() ?? '';
  return first.length > TITLE_CHARS ? `${first.slice(0, TITLE_CHARS - 1)}…` : first;
}

function resumeOf(
  execution: TeamExecutionSummary,
  planned: { mission: TeamMissionSummary; step: MissionStep } | undefined,
): StageNodeResume {
  const graph = planned?.step.graph;
  return {
    how: resumeHow(execution, planned),
    executionId: execution.id,
    missionId: planned?.mission.id ?? execution.missionId,
    stepKey: graph?.key ?? null,
    generation: graph?.generation ?? null,
    reviewRequired: graph?.workspaceReviewRequired ?? false,
  };
}

/** The same conditions Main checks before it accepts each of them. */
function resumeHow(
  execution: TeamExecutionSummary,
  planned: { mission: TeamMissionSummary; step: MissionStep } | undefined,
): StageResumeHow | null {
  if (planned === undefined) {
    if (execution.missionId !== null) return null;
    const isolation = execution.isolation;
    return isolation?.phase === 'waiting_integration' ||
      (isolation?.phase === 'waiting_resume' && isolation.resumeKind === 'integration')
      ? 'execution-integration'
      : null;
  }
  const { mission, step } = planned;
  if (step.graph?.integrationResumeAvailable === true) return 'graph-integration';
  if (step.graph?.stepResumeAvailable === true) return 'graph-step';
  return mission.mode === 'sequential' &&
    mission.state === 'waiting_resume' &&
    step.ordinal === mission.currentStepOrdinal
    ? 'mission'
    : null;
}

function stageWaitOf(
  execution: TeamExecutionSummary,
  state: StageNodeState | null,
  blockedBy: BlockedBy | null = null,
): Partial<Pick<StageGraphNode, 'waitReason' | 'queueReason' | 'blockedBy'>> {
  if (state !== 'queued') return {};
  const wait = primaryExecutionWait(execution, blockedBy !== null);
  switch (wait.kind) {
    case 'blocked':
      return { blockedBy: blockedBy ?? 'unknown' };
    case 'dependencies':
      return { waitReason: 'dependencies' };
    case 'resource':
      return { queueReason: `exclusive:${wait.resource}` };
    case 'same-worker':
      return { queueReason: 'same-worker' };
    case 'queue':
      if (execution.state === 'waiting_rate_limit') return { queueReason: 'rate_limit' };
      if (execution.state === 'waiting_verification') return { queueReason: 'verification' };
      return { queueReason: wait.reason };
  }
}

/** An open approval waits for a person, however its node stood when it was asked for. */
function withApproval(
  state: StageNodeState | null,
  approvalIds: readonly string[],
): StageNodeState | null {
  return approvalIds.length > 0 ? 'approval' : state;
}

function laneState({ role, status }: LiveStageLane): StageNodeState | null {
  switch (status) {
    // The Leader only ever waits for an approval; a Worker without work is standing by.
    case 'waiting':
      return role === 'leader' ? 'approval' : 'standby';
    case 'paused':
      return 'resume';
    default:
      return status;
  }
}

/** Read from the execution alone: a Worker's own state may already speak of another job. */
function executionState(
  execution: TeamExecutionSummary,
  step: MissionStep | undefined,
  workerStopped: boolean,
): StageNodeState {
  if (execution.state === 'completed' || execution.state === 'failed') return execution.state;
  if (execution.state === 'canceled') return 'stopped';
  if (execution.state === 'waiting_resume') {
    if (executionWorkPhase(execution) !== null) return 'running';
    return step?.graph?.stepResumePending === true ? 'queued' : 'resume';
  }
  // An execution its stopped Worker never closed is over, whatever its row still says.
  if (workerStopped) return 'stopped';
  return execution.state === 'running' ? 'running' : 'queued';
}

function missionSteps(
  team: TeamDetail | null,
): Map<string, { mission: TeamMissionSummary; step: MissionStep }> {
  return new Map(
    (team?.missions ?? []).flatMap((mission) =>
      mission.steps.map((step) => [step.executionId, { mission, step }] as const),
    ),
  );
}

/** Plans in the order they were made, their steps in order, then whatever has no plan. */
function inPlanOrder(
  executions: readonly TeamExecutionSummary[],
  steps: ReturnType<typeof missionSteps>,
): TeamExecutionSummary[] {
  const order = new Map([...steps.keys()].map((id, index) => [id, index]));
  return [...executions].sort(
    (a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || 0,
  );
}

/** The newest report of each job, which its message ties to that job and no other. */
function lastReports(
  team: TeamDetail | null,
  executions: ReadonlyMap<string, TeamExecutionSummary>,
): Map<string, { line: string; failed: boolean }> {
  const newest = new Map<string, { seq: number; content: string }>();
  for (const { executionId, sourceAgentId, seq, content } of team?.messages ?? []) {
    if (executionId === null) continue;
    if (executions.get(executionId)?.assigneeAgentId !== sourceAgentId) continue;
    if (seq >= (newest.get(executionId)?.seq ?? 0)) newest.set(executionId, { seq, content });
  }
  return new Map(
    [...newest].flatMap(([id, { content }]) => {
      const line = reportLine(content);
      return line === null
        ? []
        : [[id, { line, failed: reportStatus(content) === 'failed' }] as const];
    }),
  );
}

/**
 * What a job says under its name from its last report. A job that is at work again, or waits to
 * be, has that report from its earlier try: what failed then is not said of the try that is going
 * on now. It says that it is at it again instead. Parked for a person, it still says why.
 */
function reportOfThisTry(
  execution: TeamExecutionSummary,
  state: StageNodeState,
  report: { line: string; failed: boolean } | undefined,
): string | null {
  if (state !== 'running' && state !== 'queued') return report?.line ?? null;
  const again = begunAgain(execution);
  if (
    report !== undefined &&
    !report.failed &&
    again === null &&
    execution.queueReason !== 'automatic_retry'
  )
    return report.line;
  return state === 'running' ? againLine(execution) : null;
}

function againLine(execution: TeamExecutionSummary): string | null {
  const again = begunAgain(execution);
  return again === null ? null : AGAIN_TEXT[again];
}

function reportLine(content: string): string | null {
  return titleOf(finalReportText(content)).slice(0, LINE_CHARS) || null;
}

/** What an answer that did part of the work reported, said to be that. Null for any other. */
function partialLine(work: DirectWork | null | undefined): string | null {
  if (work?.answer?.status !== 'partial') return null;
  const line = reportLine(work.answer.message.content);
  return line === null ? '一部まで' : `一部まで：${line}`;
}

function reportStatus(content: string): StageReportStatus {
  try {
    const { status } = JSON.parse(content) as { status?: unknown };
    return status === 'succeeded' || status === 'failed' || status === 'partial' ? status : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Placement: columns from left to right, each node to the right of whatever it came from.

/** Every size is in CSS pixels, and the view must draw a box at exactly the size it is given. */
export const STAGE_GRAPH_SIZE = {
  minWidth: 150,
  nodeWidth: 240,
  groupWidth: 460,
  minColumnGap: 32,
  maxColumnGap: 96,
  rowGap: 8,
  /** State, a title of two lines, the name, and one line of what it is doing. */
  full: 120,
  /** State and name, and a title of one line. */
  compact: 64,
  /** One line: the state's mark and the title. */
  line: 36,
  groupHead: 28,
  groupPadding: 12,
  /** One member's mark in a group, its own gap included. */
  dot: 26,
  /** One named member in a group. */
  groupRow: 26,
  /** The request and the Leader say less than a job: a title of three lines, or a name and a line. */
  head: 100,
  /**
   * With room to spare everything is drawn larger: the same lines as `full`, in larger type, and
   * two lines of what it is doing.
   */
  large: 180,
  largeHead: 120,
  /** Between the request and the Leader under it, with room for the line from one to the other. */
  pairGap: 26,
  largeMinWidth: 190,
  largeWidth: 290,
  largeColumnGap: 44,
  largeMaxColumnGap: 120,
  largeRowGap: 14,
} as const;

export type StageGraphBox = {
  id: string;
  /** One node, or the members of a group. */
  nodeIds: string[];
  /**
   * `large` is `full` with room to spare. `group` has a head and a mark per member; `group-line`
   * only a head.
   */
  form: 'large' | 'full' | 'compact' | 'line' | 'group' | 'group-line';
  /**
   * How many members a `group` has room to name, or a `group-line` under its line.
   * `stageGroupMembers` says which to name first.
   */
  rows: number;
  /** How many lines the title is given. 0 leaves it to the form. Only the request says. */
  titleLines: number;
  column: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type StageGraphLayout = {
  /** The graph's key and the size. While it is the same, so is the placement. */
  key: string;
  /** The room the picture takes. More than was given when it has to be moved to see it all. */
  width: number;
  height: number;
  scrollX: boolean;
  scrollY: boolean;
  boxes: StageGraphBox[];
  /** The box each node is in. */
  boxOf: ReadonlyMap<string, string>;
};

type Slot = { id: string; nodes: StageGraphNode[]; form: StageGraphBox['form'] };

/** Pass the previous layout: it is returned as is while nothing that moves a node has changed. */
export function layoutStageGraph(
  graph: StageGraph,
  size: { width: number; height: number },
  previous?: StageGraphLayout | null,
): StageGraphLayout {
  const room = { width: usable(size.width), height: usable(size.height) };
  const key = `${room.width}x${room.height}:${graph.key}`;
  if (previous?.key === key) return previous;
  const S = STAGE_GRAPH_SIZE;
  const goals = nodeGoals(graph.nodes);

  // What was made says its name and how it ended: it has nothing for the tall forms to hold.
  const madeOnly = (nodes: readonly StageGraphNode[]) =>
    nodes.every(({ kind }) => kind === 'artifact');
  // The request can stand above the Leader instead of before it: one column less to find room
  // for. Whether it does, and whether the larger boxes are drawn, follows from the room alone.
  const pairable =
    graph.nodes.some(({ kind }) => kind === 'request') &&
    graph.nodes.some(({ kind }) => kind === 'leader');
  const option = (paired: boolean) => {
    const found = nodeColumns(graph.nodes, paired);
    const between = Math.max(0, found.length - 1);
    const fitsDown = (form: 'large' | 'full') =>
      found.every((nodes, index) =>
        paired && index === 0
          ? 2 * (form === 'large' ? S.largeHead : S.head) + S.pairGap <= room.height
          : stackHeight(
              nodes.map((item) => (madeOnly(nodes) ? S.compact : ownHeight(item, form))),
              form === 'large' ? S.largeRowGap : S.rowGap,
            ) <= room.height,
      );
    return {
      paired,
      columns: found,
      large:
        found.length * S.largeMinWidth + between * S.largeColumnGap <= room.width &&
        fitsDown('large'),
      plain: found.length * S.minWidth + between * S.minColumnGap <= room.width,
      pairFits: !paired || 2 * S.head + S.pairGap <= room.height,
    };
  };
  const options = (pairable ? [false, true] : [false]).map(option);
  const chosen =
    options.find(({ large }) => large) ??
    options.find(({ plain, pairFits }) => plain && pairFits) ??
    // Nothing fits across: the fewer columns, the less there is to move the picture for.
    [...options].reverse().find(({ pairFits }) => pairFits) ??
    option(false);
  const { columns, paired } = chosen;
  const roomy = chosen.large;
  const gaps = Math.max(0, columns.length - 1);
  const rowGap = roomy ? S.largeRowGap : S.rowGap;
  const wide = roomy
    ? {
        min: S.largeMinWidth,
        node: S.largeWidth,
        gap: S.largeColumnGap,
        maxGap: S.largeMaxColumnGap,
      }
    : { min: S.minWidth, node: S.nodeWidth, gap: S.minColumnGap, maxGap: S.maxColumnGap };

  // Which columns have to be drawn together follows from the height alone, not from a head count.
  const plans = columns.map((nodes, index) => {
    const single = (form: 'large' | 'full' | 'compact' | 'line') =>
      nodes.map((item): Slot => ({ id: item.id, nodes: [item], form }));
    const made = madeOnly(nodes);
    if (paired && index === 0) return { slots: single(roomy ? 'large' : 'full'), grouped: false };
    if (roomy) return { slots: single(made ? 'compact' : 'large'), grouped: false };
    for (const form of made ? (['compact'] as const) : (['full', 'compact'] as const))
      if (stackHeight(nodes.map(() => S[form])) <= room.height)
        return { slots: single(form), grouped: false };
    const slots = groupedSlots(nodes, goals);
    return slots.some(({ nodes: members }) => members.length > 1)
      ? { slots, grouped: true }
      : { slots: single('line'), grouped: false };
  });

  const minimum = plans.length * wide.min + gaps * wide.gap;
  const growth = plans.map(({ grouped }) => (grouped ? S.groupWidth : wide.node) - wide.min);
  const wanted = growth.reduce((sum, value) => sum + value, 0);
  const share = wanted === 0 ? 0 : Math.min(1, Math.max(0, room.width - minimum) / wanted);
  const widths = growth.map((value) => wide.min + Math.floor(value * share));
  const filled = widths.reduce((sum, value) => sum + value, 0);
  const gap =
    gaps === 0
      ? 0
      : Math.min(wide.maxGap, Math.max(wide.gap, Math.floor((room.width - filled) / gaps)));
  const drawnWidth = filled + gap * gaps;

  const sized = plans.map(({ slots, grouped }, column) =>
    grouped
      ? fitGroups(slots, widths[column] ?? S.minWidth, room.height)
      : slots.map((slot) => {
          const only = slot.nodes[0];
          const request =
            only === undefined ? null : requestSize(only, slot.form, widths[column] ?? S.minWidth);
          return {
            slot,
            height: request?.height ?? (only === undefined ? S.line : ownHeight(only, slot.form)),
            rows: 0,
            titleLines: request?.lines ?? 0,
          };
        }),
  );
  const height = Math.max(
    room.height,
    ...sized.map((items) =>
      stackHeight(
        items.map((item) => item.height),
        rowGap,
      ),
    ),
  );

  const boxes: StageGraphBox[] = [];
  const boxOf = new Map<string, string>();
  const middle = new Map<string, number>();
  let x = Math.max(0, Math.floor((room.width - drawnWidth) / 2));
  sized.forEach((items, column) => {
    const width = widths[column] ?? S.minWidth;
    if (paired && column === 0) {
      // The Leader in the middle, where the work spreads out from; the request above it.
      const [first, second] = items;
      if (first !== undefined && second !== undefined) {
        let lower = Math.round(height / 2 - second.height / 2);
        let upper = lower - S.pairGap - first.height;
        if (upper < 0) {
          upper = 0;
          lower = first.height + S.pairGap;
        }
        [
          { item: first, y: upper },
          { item: second, y: lower },
        ].forEach(({ item, y }) => {
          const nodeIds = item.slot.nodes.map(({ id }) => id);
          boxes.push({
            id: item.slot.id,
            nodeIds,
            form: item.slot.form,
            rows: 0,
            titleLines: item.titleLines ?? 0,
            column,
            x,
            y,
            width,
            height: item.height,
          });
          for (const id of nodeIds) {
            boxOf.set(id, item.slot.id);
            middle.set(id, y + item.height / 2);
          }
        });
        x += width + gap;
        return;
      }
    }
    // Each box is drawn towards the middle of what it came from, so lines stay short and level.
    const wants = items.map(({ slot, height: own }, index) => {
      const from = slot.nodes
        .flatMap(({ parentId, afterIds }) => (afterIds.length > 0 ? afterIds : [parentId]))
        .flatMap((id) => (id === null ? [] : (middle.get(id) ?? [])));
      const center =
        from.length === 0 ? height / 2 : from.reduce((sum, value) => sum + value, 0) / from.length;
      return {
        slot,
        own,
        index,
        center,
        rows: items[index]?.rows ?? 0,
        titleLines: items[index]?.titleLines ?? 0,
      };
    });
    wants.sort((a, b) => a.center - b.center || a.index - b.index);
    const tops = placeColumn(wants, height, rowGap);
    wants.forEach(({ slot, own, rows, titleLines }, index) => {
      const y = tops[index] ?? 0;
      const nodeIds = slot.nodes.map(({ id }) => id);
      boxes.push({
        id: slot.id,
        nodeIds,
        form: slot.form,
        rows,
        titleLines,
        column,
        x,
        y,
        width: widths[column] ?? S.minWidth,
        height: own,
      });
      for (const id of nodeIds) {
        boxOf.set(id, slot.id);
        middle.set(id, y + own / 2);
      }
    });
    x += (widths[column] ?? S.minWidth) + gap;
  });
  return {
    key,
    width: Math.max(room.width, drawnWidth),
    height,
    scrollX: drawnWidth > room.width,
    scrollY: height > room.height,
    boxes,
    boxOf,
  };
}

/** A line between two boxes. Lines of one kind between the same two boxes are one. */
export type StageGraphWire = {
  id: string;
  kind: StageGraphEdgeKind;
  from: string;
  to: string;
  edges: NonEmpty<StageGraphEdge>;
  /** The columns between its ends: from 1 it has to find its way past other boxes. */
  passes: number;
};

/** The lines to draw for a layout. Cheap, and apart from the placement: a report moves nothing. */
export function stageGraphWires(graph: StageGraph, layout: StageGraphLayout): StageGraphWire[] {
  const columns = new Map(layout.boxes.map(({ id, column }) => [id, column]));
  const wires = new Map<string, StageGraphWire>();
  for (const edge of graph.edges) {
    const from = layout.boxOf.get(edge.from);
    const to = layout.boxOf.get(edge.to);
    // Inside one group there is nothing to draw between.
    if (from === undefined || to === undefined || from === to) continue;
    const id = JSON.stringify([edge.kind, from, to]);
    const wire = wires.get(id);
    wires.set(id, {
      id,
      kind: edge.kind,
      from,
      to,
      edges: wire === undefined ? [edge] : [...wire.edges, edge],
      passes: Math.max(0, Math.abs((columns.get(from) ?? 0) - (columns.get(to) ?? 0)) - 1),
    });
  }
  return [...wires.values()];
}

/** A group's members with those that need eyes first: the first `box.rows` are the ones to name. */
export function stageGroupMembers(graph: StageGraph, box: StageGraphBox): StageGraphNode[] {
  const members = new Set(box.nodeIds);
  return graph.nodes
    .filter(({ id }) => members.has(id))
    .map((item, index) => ({ item, index, rank: urgency(item) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item);
}

function urgency({
  state,
  partial,
  unverified,
  redoneBy: redone,
  quietSince,
}: StageGraphNode): number {
  if (state === 'approval') return 0;
  if (quietSince !== null) return 1;
  const order: (StageNodeState | null)[] = [
    'failed',
    'resume',
    'running',
    'queued',
    'standby',
    'stopped',
    null,
    'completed',
  ];
  // A failure made good by a later Worker asks for nobody's eyes first.
  const settled =
    (state === 'completed' && (partial ?? unverified) === true) ||
    (state === 'failed' && redone !== undefined);
  return 2 + order.indexOf(settled ? 'stopped' : state);
}

function usable(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function stackHeight(heights: readonly number[], gap: number = STAGE_GRAPH_SIZE.rowGap): number {
  return heights.reduce((sum, value) => sum + value, 0) + gap * Math.max(0, heights.length - 1);
}

/** The height of a box that holds one node. The request and the Leader need less than a job. */
function ownHeight({ kind }: StageGraphNode, form: StageGraphBox['form']): number {
  const S = STAGE_GRAPH_SIZE;
  const head = kind === 'request' || kind === 'leader';
  if (form === 'large') return head ? S.largeHead : S.large;
  if (form === 'full') return head ? S.head : S.full;
  return form === 'compact' ? S.compact : S.line;
}

/**
 * One column further right than everything it came from. A node on a circle of records, or whose
 * parent is not here, still gets a column: the link that closes the circle is passed over.
 */
function nodeColumns(nodes: readonly StageGraphNode[], paired = false): StageGraphNode[][] {
  const byId = new Map(nodes.map((item) => [item.id, item]));
  // `paired`: the request stands above the Leader, in the Leader's column.
  const leaderColumn = byId.has(REQUEST_NODE_ID) && !paired ? 1 : 0;
  const found = new Map<string, number>();
  const open = new Set<string>();
  const columnOf = (item: StageGraphNode): number => {
    const done = found.get(item.id);
    if (done !== undefined) return done;
    if (item.kind === 'request') return 0;
    if (item.kind === 'leader') return leaderColumn;
    open.add(item.id);
    let column = leaderColumn + 1;
    for (const id of [item.parentId, ...item.afterIds]) {
      const from = id === null ? undefined : byId.get(id);
      if (from !== undefined && !open.has(from.id)) column = Math.max(column, columnOf(from) + 1);
    }
    open.delete(item.id);
    found.set(item.id, column);
    return column;
  };
  const columns: StageGraphNode[][] = [];
  for (const item of nodes) (columns[columnOf(item)] ??= []).push(item);
  // A circle can leave a column without a node.
  return columns.filter((column) => column !== undefined);
}

/** What comes out of each node: the nodes placed from it or waiting for it. */
function nodeGoals(nodes: readonly StageGraphNode[]): Map<string, string[]> {
  const goals = new Map<string, string[]>();
  for (const { id, parentId, afterIds } of nodes)
    for (const from of new Set([parentId, ...afterIds])) {
      if (from === null) continue;
      const own = goals.get(from);
      if (own === undefined) goals.set(from, [id]);
      else own.push(id);
    }
  return goals;
}

/** Joins the nodes of a column that hang in the picture the same way: same sources, same goals. */
function groupedSlots(
  nodes: readonly StageGraphNode[],
  goals: ReadonlyMap<string, readonly string[]>,
): Slot[] {
  const groups = new Map<string, StageGraphNode[]>();
  for (const item of nodes) {
    const sources = [item.artifact?.kind ?? item.kind, item.parentId, [...item.afterIds].sort()];
    const signature = JSON.stringify([sources, goals.get(item.id) ?? []]);
    const group = groups.get(signature);
    if (group === undefined) groups.set(signature, [item]);
    else group.push(item);
  }
  return [...groups].map(([signature, members]) => ({
    id: members.length === 1 ? (members[0]?.id ?? signature) : `group:${signature}`,
    nodes: members,
    form: members.length === 1 ? 'compact' : 'group',
  }));
}

/**
 * Groups with marks when they fit, then the rest as lines, then groups as lines too. Height that
 * is left over names members: under the marks, or under the one line of a group without them.
 */
function fitGroups(
  slots: readonly Slot[],
  width: number,
  available: number,
): { slot: Slot; height: number; rows: number; titleLines?: number }[] {
  const S = STAGE_GRAPH_SIZE;
  const perRow = Math.max(1, Math.floor((width - S.groupPadding * 2) / S.dot));
  const attempt = (single: 'compact' | 'line', group: 'group' | 'group-line') =>
    slots.map((slot) => {
      const form = slot.nodes.length === 1 ? single : group;
      const height =
        form === 'group'
          ? S.groupHead + Math.ceil(slot.nodes.length / perRow) * S.dot + S.groupPadding
          : form === 'group-line'
            ? S.line
            : S[form];
      return { slot: { ...slot, form }, height, rows: 0 };
    });
  const total = (items: { height: number }[]) => stackHeight(items.map(({ height }) => height));
  const items =
    [attempt('compact', 'group'), attempt('line', 'group')].find(
      (candidate) => total(candidate) <= available,
    ) ?? attempt('line', 'group-line');
  // What is left over names members, one group after the other so that none is left out.
  let left = available - total(items);
  for (let given = true; given;) {
    given = false;
    for (const item of items)
      if (item.slot.form === 'group' && item.rows < item.slot.nodes.length && left >= S.groupRow) {
        item.rows += 1;
        item.height += S.groupRow;
        left -= S.groupRow;
        given = true;
      }
  }
  // Groups too many for their marks still name those to see first, in the height that is left:
  // a narrow window is not left with one line each and an empty picture under them. The first
  // name turns the line into a box with a head and a foot.
  const opened = S.groupHead + S.groupPadding - S.line;
  for (let given = true; given;) {
    given = false;
    for (const item of items) {
      if (item.slot.form !== 'group-line' || item.rows >= item.slot.nodes.length) continue;
      const cost = S.groupRow + (item.rows === 0 ? opened : 0);
      if (left < cost) continue;
      item.rows += 1;
      item.height += cost;
      left -= cost;
      given = true;
    }
  }
  return items;
}

/**
 * The request's box is as high as its text needs, up to three lines: the text never changes, so
 * neither does the height. Counted in the widths of the letters, not measured: the view cuts the
 * title at the same number of lines.
 */
function requestSize(
  { kind, title }: StageGraphNode,
  form: StageGraphBox['form'],
  width: number,
): { height: number; lines: number } | null {
  if (kind !== 'request' || (form !== 'large' && form !== 'full')) return null;
  const large = form === 'large';
  const letter = large ? 15.5 : 14;
  const inner = width - (large ? 32 : 28);
  let letters = 0;
  for (const character of title) letters += character.charCodeAt(0) < 0x2000 ? 0.6 : 1;
  const lines = Math.max(1, Math.min(3, Math.ceil((letters * letter * 1.06) / Math.max(1, inner))));
  return { lines, height: large ? 46 + lines * 21 : 38 + lines * 19 };
}

/** Tops for boxes already in order: as near to their centers as they get without touching. */
function placeColumn(
  items: readonly { own: number; center: number }[],
  height: number,
  gap: number = STAGE_GRAPH_SIZE.rowGap,
): number[] {
  // Boxes that came from the same place share its middle: they stand around it, not under it.
  const wanted: number[] = [];
  for (let start = 0; start < items.length;) {
    const center = items[start]?.center ?? 0;
    let end = start + 1;
    while (end < items.length && items[end]?.center === center) end += 1;
    const run = items.slice(start, end);
    let top = Math.round(
      center - (run.reduce((sum, { own }) => sum + own, 0) + gap * (run.length - 1)) / 2,
    );
    for (const { own } of run) {
      wanted.push(top);
      top += own + gap;
    }
    start = end;
  }
  const tops: number[] = [];
  let bottom = -gap;
  items.forEach(({ own }, index) => {
    const top = Math.max(bottom + gap, wanted[index] ?? 0);
    tops.push(top);
    bottom = top + own;
  });
  let limit = height;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const top = Math.min(tops[index] ?? 0, limit - (items[index]?.own ?? 0));
    tops[index] = top;
    limit = top - gap;
  }
  return tops;
}
