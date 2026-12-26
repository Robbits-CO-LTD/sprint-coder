import {
  GOAL_AUTO_CONTINUE_REQUEST,
  RESUME_TURN_REQUEST,
  TEAM_AUTO_CONTINUE_REQUEST,
} from '@sprint-coder/contracts';
import { describe, expect, it } from 'vitest';
import type {
  ApprovalSummary,
  ChatMessage,
  TeamDetail,
  TeamExecutionSummary,
  TeamMessageSummary,
  TeamMissionSummary,
  WorkerSummary,
} from '../types/sprint-coder';
import type { TurnRuntimeState } from '../store/task-turn-projection';
import { buildLiveStage, LEADER_LANE_ID, type LiveStageInput } from './live-stage';
import { describeExecution } from './team-execution-display';
import {
  buildStageGraph,
  layoutStageGraph,
  REQUEST_NODE_ID,
  STAGE_GRAPH_SIZE,
  GOES_ON_TEXT,
  stageGraphGoingOn,
  stageGraphWires,
  stageGroupMembers,
  stageRequest,
  type StageGraph,
  type StageGraphLayout,
} from './live-stage-graph';

const base = Date.UTC(2026, 9, 20, 1, 0, 0);
const ms = (minute: number) => base + minute * 60_000;
const iso = (minute: number) => new Date(ms(minute)).toISOString();

const turn: TurnRuntimeState = {
  turnId: 'turn-1',
  stage: 'executing',
  runtimeStarting: false,
  reachedStageIndex: 2,
  status: 'running',
  startedAt: ms(0),
  streamingMessageId: null,
  streamingContent: '',
};
const ask: ChatMessage = {
  id: 'ask-1',
  taskId: 'task',
  turnId: 'turn-1',
  author: 'user',
  content: '経費の集計を作ってください\n一覧と出力も',
  attachments: [],
  createdAt: iso(-0.01),
};
const worker = (id: string, overrides: Partial<WorkerSummary> = {}): WorkerSummary => ({
  id,
  teamId: 'team',
  threadId: `thread-${id}`,
  taskId: 'task',
  kind: 'worker',
  role: `担当 ${id}`,
  state: 'busy',
  objective: null,
  writeCapable: true,
  currentActivity: null,
  engine: 'codex',
  connectionId: 'builtin:codex-cli',
  requestedProvider: 'openai',
  requestedModel: 'gpt-5.6-terra',
  parentAgentId: 'lead',
  depth: 1,
  canDelegate: false,
  managerPolicy: null,
  liveOutput: '',
  reasoningActive: false,
  usage: { costCents: 0, tokens: 0, timeMs: 0, toolCalls: 0 },
  createdAt: iso(1),
  updatedAt: iso(1),
  ...overrides,
});
const execution = (
  id: string,
  workerId: string,
  overrides: Partial<TeamExecutionSummary> = {},
): TeamExecutionSummary => ({
  id,
  teamId: 'team',
  assigneeAgentId: workerId,
  createdByAgentId: 'lead',
  accessMode: 'read-only',
  state: 'running',
  instructionPreview: `${id} をしてください`,
  instructionRevision: 1,
  queueOrdinal: null,
  queueReason: null,
  connectionId: null,
  requestedModel: null,
  attemptStartReason: 'initial',
  lastProgressAt: null,
  terminalReason: null,
  missionId: null,
  missionStepOrdinal: null,
  missionStepCount: null,
  worktree: null,
  isolation: null,
  assignedAt: iso(1),
  queuedAt: iso(1),
  startedAt: iso(2),
  completedAt: null,
  updatedAt: iso(2),
  ...overrides,
});
const report = (
  seq: number,
  from: string,
  executionId: string | null,
  to = 'lead',
  summary = '終わりました',
): TeamMessageSummary => ({
  id: `message-${seq}`,
  teamId: 'team',
  sourceAgentId: from,
  targetAgentId: to,
  sourceKind: 'worker',
  targetKind: to === 'lead' ? 'leader' : 'worker',
  seq,
  state: 'delivered',
  content: JSON.stringify({ status: 'completed', summary }),
  executionId,
  attemptId: null,
  deliveryState: null,
  attempt: 1,
  createdAt: iso(5 + seq),
  updatedAt: iso(5 + seq),
});
/** A message without an execution: what the Leader asks directly, or what comes back. */
const loose = (
  seq: number,
  from: string,
  to: string,
  content: string,
  minute = 5 + seq,
): TeamMessageSummary => ({
  ...report(seq, from, null, to),
  sourceKind: from === 'lead' ? 'leader' : 'worker',
  content,
  createdAt: iso(minute),
});
const completion = (status: 'succeeded' | 'failed' | 'partial', summary: string) =>
  JSON.stringify({ status, summary, artifacts: [], verification: [], risks: [] });
type StepGraph = NonNullable<TeamMissionSummary['steps'][number]['graph']>;
/** A plan whose steps are `executions`, waiting for each other as `after` says. */
const mission = (
  executions: TeamExecutionSummary[],
  after: Record<string, string[]> | null,
  overrides: Record<string, Partial<StepGraph>> = {},
  objective = (id: string) => `${id} の指示`,
): TeamMissionSummary => ({
  mode: 'graph',
  id: 'mission',
  teamId: 'team',
  createdByAgentId: 'lead',
  state: 'running',
  objective: '全体',
  doneCriteria: ['できている'],
  currentStepOrdinal: 1,
  steps: executions.map((item, index) => ({
    graph: {
      key: item.id,
      nodeId: item.id,
      ...(after === null ? {} : { dependsOn: after[item.id] ?? [] }),
      generation: 1,
      resourceState: null,
      waitReason: null,
      integrationResumeAvailable: false,
      stepResumeAvailable: false,
      stepResumePending: false,
      ...overrides[item.id],
    },
    ordinal: index + 1,
    executionId: item.id,
    workerId: item.assigneeAgentId,
    objective: objective(item.id),
    doneCriteria: ['できている'],
    access: 'read-only',
    state: item.state,
    checkpoint: null,
    worktree: null,
  })),
  createdAt: iso(1),
  updatedAt: iso(1),
  completedAt: null,
});
const team = (
  workers: WorkerSummary[],
  executions: TeamExecutionSummary[],
  rest: Partial<TeamDetail> = {},
): TeamDetail => ({
  team: {
    id: 'team',
    taskId: 'task',
    state: 'active',
    leaderAgentId: 'lead',
    budget: {},
    policy: {
      maxAgentDepth: 4,
      maxConcurrentExecutions: 50,
      allowWorkerDirectMessages: true,
      budgetMode: 'bounded',
    },
    revision: 1,
    createdAt: iso(0),
    updatedAt: iso(0),
  },
  workers: [
    worker('lead', { kind: 'leader', role: 'leader', state: 'ready', parentAgentId: null }),
    ...workers,
  ],
  messages: [],
  executions,
  missions: [],
  activities: [],
  budgets: [],
  ...rest,
});
const graphOf = (detail: TeamDetail | null, overrides: Partial<LiveStageInput> = {}) => {
  const input: LiveStageInput = {
    title: '集計ツール',
    turn,
    messages: [ask],
    turnOutcomes: new Map(),
    turnFailures: {},
    deadlineTurns: new Set(),
    quiet: undefined,
    commands: [],
    images: [],
    fileChanges: [],
    approvals: [],
    team: detail,
    ...overrides,
  };
  const stage = buildLiveStage(input);
  return buildStageGraph(stage, detail, stageRequest(input, stage));
};
const approval = (id: string, requester: string): ApprovalSummary =>
  ({
    id,
    taskId: 'task',
    turnId: 'turn-1',
    state: 'pending',
    reason: '部品を入れます',
    target: 'npm install',
    createdAt: iso(3),
    expiresAt: iso(8),
    requester: { label: requester },
  }) as ApprovalSummary;
const lines = (graph: StageGraph, kind: string) =>
  graph.edges.filter((edge) => edge.kind === kind).map(({ from, to }) => `${from}>${to}`);
const at = (graph: StageGraph, id: string) => graph.nodes.find((item) => item.id === id)!;
const range = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

/** The room the picture gets inside a window, less its head, its foot and its margins. */
const ROOMS = {
  '916x756': { width: 916 - 48, height: 756 - 236 },
  '1440x900': { width: 1440 - 48, height: 900 - 236 },
};

/** Measured, not looked at: no two boxes touch, none leaves the picture, and each node has one. */
function check(graph: StageGraph, layout: StageGraphLayout): void {
  for (const box of layout.boxes) {
    expect(Object.values(box).every((value) => !Number.isNaN(value))).toBe(true);
    expect(box.width).toBeGreaterThanOrEqual(150);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(layout.width);
    expect(box.y + box.height).toBeLessThanOrEqual(layout.height);
    // A group is as tall as what it says it holds.
    if (box.form === 'group') {
      const perRow = Math.floor((box.width - 24) / STAGE_GRAPH_SIZE.dot);
      const marks = Math.ceil(box.nodeIds.length / perRow) * STAGE_GRAPH_SIZE.dot;
      expect(box.height).toBe(28 + 12 + marks + box.rows * STAGE_GRAPH_SIZE.groupRow);
      expect(box.rows).toBeLessThanOrEqual(box.nodeIds.length);
    }
  }
  layout.boxes.forEach((a, index) => {
    for (const b of layout.boxes.slice(index + 1)) {
      const apartX = Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width);
      const apartY = Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height);
      expect(Math.max(apartX, apartY), `${a.id} / ${b.id}`).toBeGreaterThanOrEqual(8);
    }
  });
  const placed = layout.boxes.flatMap(({ nodeIds }) => nodeIds);
  expect([...placed].sort()).toEqual(graph.nodes.map(({ id }) => id).sort());
  expect(layout.boxOf.size).toBe(graph.nodes.length);
}
const boxIn = (layout: StageGraphLayout, nodeId: string) =>
  layout.boxes.find(({ nodeIds }) => nodeIds.includes(nodeId))!;

/** Workers under managers, `managers` of them; 0 puts everyone right under the Leader. */
const crowd = (managers: number) => {
  const heads = range(managers).map((index) =>
    worker(`m${index}`, { canDelegate: true, createdAt: iso(1) }),
  );
  const members = range(100 - managers).map((index) =>
    worker(`w${index}`, managers === 0 ? {} : { parentAgentId: `m${(index % managers) + 1}` }),
  );
  return team(
    [...heads, ...members],
    [...heads, ...members].map((item) =>
      execution(`e-${item.id}`, item.id, { createdByAgentId: item.parentAgentId! }),
    ),
  );
};
const chain = (count: number) => {
  const ids = range(count).map((index) => `s${index}`);
  const executions = ids.map((id, index) =>
    execution(id, `w-${id}`, {
      missionId: 'mission',
      ...(index === 0 ? {} : { state: 'queued', startedAt: null }),
    }),
  );
  const after = Object.fromEntries(ids.map((id, index) => [id, index === 0 ? [] : [`s${index}`]]));
  return { executions, workers: ids.map((id) => worker(`w-${id}`, { state: 'ready' })), after };
};

describe('buildStageGraph', () => {
  it('is empty before any work, and still has a placement', () => {
    const graph = graphOf(null, { turn: undefined, messages: [] });
    expect(graph).toMatchObject({ mode: 'empty', nodes: [], edges: [] });
    expect(layoutStageGraph(graph, ROOMS['916x756']).boxes).toEqual([]);
  });

  it('shows a solo Turn as the request, the AI and what it made', () => {
    const graph = graphOf(null, {
      fileChanges: [
        {
          seq: 1,
          turnId: 'turn-1',
          changes: [
            { rootId: 'r', rootLabel: 'R', path: 'a.ts', kind: 'add' },
          ] as unknown as LiveStageInput['fileChanges'][number]['changes'],
        },
      ],
    });
    expect(graph.mode).toBe('solo');
    expect(lines(graph, 'assigned')).toEqual([`${REQUEST_NODE_ID}>${LEADER_LANE_ID}`]);
    expect(lines(graph, 'made')).toEqual([`${LEADER_LANE_ID}>file:leader:r:a.ts`]);
    expect(graph.edges[0]?.records).toEqual([
      { source: 'request-message', id: 'ask-1', at: ms(-0.01) },
    ]);
    expect(at(graph, REQUEST_NODE_ID)).toMatchObject({ title: '経費の集計を作ってください' });
    // Nothing is drawn ahead of what came back.
    expect(graphOf(null).nodes.map(({ id }) => id)).toEqual([REQUEST_NODE_ID, LEADER_LANE_ID]);
  });

  it('leaves the request out when no message is recorded as opening the work', () => {
    const graph = graphOf(null, { messages: [] });
    expect(graph.nodes.map(({ id }) => id)).toEqual([LEADER_LANE_ID]);
    expect(graph.edges).toEqual([]);
  });

  it('makes Workers the nodes without a plan, and gives every line its records', () => {
    const detail = team(
      [worker('a', { canDelegate: true }), worker('b', { parentAgentId: 'a' }), worker('idle')],
      [
        execution('e1', 'a'),
        execution('e2', 'b', { createdByAgentId: 'a', state: 'completed', completedAt: iso(5) }),
        execution('e3', 'b', { createdByAgentId: 'a' }),
      ],
      {
        messages: [
          { ...report(1, 'lead', 'e1', 'a'), sourceKind: 'leader' },
          report(2, 'b', 'e2', 'a'),
          // Workers talking to each other is no report.
          report(3, 'b', null, 'idle'),
        ],
      },
    );
    const graph = graphOf(detail);
    expect(graph.mode).toBe('workers');
    expect(lines(graph, 'assigned')).toEqual(['request>leader', 'leader>a', 'a>b']);
    expect(graph.edges.find(({ to }) => to === 'b')?.records.map(({ id }) => id)).toEqual([
      'e2',
      'e3',
    ]);
    expect(lines(graph, 'reported')).toEqual(['b>a']);
    expect(lines(graph, 'after')).toEqual([]);
    // Hired but never given work: on the stage, without a line.
    expect(graph.edges.some(({ from, to }) => from === 'idle' || to === 'idle')).toBe(false);
    for (const { records } of graph.edges) expect(records.length).toBeGreaterThan(0);
  });

  it('makes jobs the nodes under a plan, named by its instruction and its Worker', () => {
    const { executions, workers, after } = chain(3);
    const graph = graphOf(
      team(workers, executions, {
        missions: [mission(executions, after, { s2: { waitReason: 'dependencies' } })],
      }),
    );
    expect(graph.mode).toBe('jobs');
    expect(at(graph, 'job:s2')).toMatchObject({
      title: 's2 の指示',
      who: '担当 w-s2',
      state: 'queued',
      waitReason: 'dependencies',
      assignedAt: ms(1),
      startedAt: null,
    });
    expect(lines(graph, 'after')).toEqual(['job:s1>job:s2', 'job:s2>job:s3']);
    expect(graph.edges.find(({ kind }) => kind === 'after')?.records).toEqual([
      { source: 'mission-step', id: 's2', missionId: 'mission', stepKey: 's2', dependsOn: 's1' },
    ]);
  });

  it('draws what a job waits for from its own record, and waits for no plain order', () => {
    const { executions, workers } = chain(3);
    const [first, second, third] = executions.map((item) => ({ ...item, missionId: null }));
    const wait = (kind: 'artifact' | 'order') => ({
      executionId: 's1',
      kind,
      reason: null,
      state: 'waiting' as const,
    });
    const graph = graphOf(
      team(workers, [
        first!,
        { ...second!, dependsOn: [wait('artifact')] },
        { ...third!, dependsOn: [wait('order')] },
      ]),
    );
    expect(graph.mode).toBe('jobs');
    expect(lines(graph, 'after')).toEqual(['job:s1>job:s2', 'job:s1>job:s3']);
    expect(at(graph, 'job:s2').waitReason).toBe('dependencies');
    expect(at(graph, 'job:s3').waitReason).toBeNull();
  });

  it('chooses the same main wait as the Team list without dropping the dependency line', () => {
    const { executions, workers } = chain(2);
    const before = { executionId: 's1', kind: 'artifact', reason: null, state: 'waiting' } as const;
    const busy = { waitingForResource: 'build', waitingForWorker: true } as const;
    const compare = (overrides: Partial<TeamExecutionSummary>, label: string) => {
      const job = { ...executions[1]!, ...overrides };
      const graph = graphOf(team(workers, [executions[0]!, job]));
      expect(describeExecution(job).waitReasonLabel).toContain(label);
      expect(lines(graph, 'after')).toEqual(['job:s1>job:s2']);
      return at(graph, 'job:s2');
    };
    const limited = { ...busy, queueReason: 'budget' } as const;
    const blocked = { ...before, state: 'blocked', endedAs: 'failed' } as const;
    expect(compare({ ...limited, dependsOn: [blocked] }, '始められません').blockedBy).toBe(
      'failed',
    );
    const unrecorded = { ...before, state: 'blocked' } as const;
    expect(compare({ ...limited, dependsOn: [unrecorded] }, '始められません').blockedBy).toBe(
      'unknown',
    );
    expect(compare({ ...limited, dependsOn: [before] }, '上限')).toMatchObject({
      blockedBy: null,
      waitReason: null,
      queueReason: 'budget',
    });
    expect(compare({ ...busy, dependsOn: [before] }, '前の仕事').waitReason).toBe('dependencies');
    const order = { ...before, kind: 'order' } as const;
    expect(compare({ ...busy, dependsOn: [order] }, 'ビルド')).toMatchObject({
      waitReason: null,
      queueReason: 'exclusive:build',
    });
    expect(compare({ waitingForWorker: true, dependsOn: [order] }, '同じ担当').queueReason).toBe(
      'same-worker',
    );
    expect(compare({ dependsOn: [order] }, '実行枠').queueReason).toBeNull();
  });

  it('draws no order between jobs when the plan does not carry it', () => {
    const { executions, workers } = chain(3);
    const plan = mission(executions, null);
    const graph = graphOf(team(workers, executions, { missions: [plan] }));
    expect(lines(graph, 'after')).toEqual([]);
    // Nor when an older Main does not say what kind of plan it is.
    const { mode: _mode, ...unnamed } = plan;
    expect(lines(graphOf(team(workers, executions, { missions: [unnamed] })), 'after')).toEqual([]);
  });

  /** A plan whose steps carry nothing but their order. */
  const inOrder = (
    executions: TeamExecutionSummary[],
    rest: Partial<TeamMissionSummary> = {},
  ): TeamMissionSummary => {
    const plan = mission(executions, null);
    return {
      ...plan,
      mode: 'sequential',
      steps: plan.steps.map(({ graph: _graph, ...step }) => step),
      ...rest,
    };
  };

  it('draws a sequential plan one after the other, on the record of its order', () => {
    const { executions, workers } = chain(12);
    const waiting = executions.map((item, index) =>
      index === 0 ? item : { ...item, state: 'assigned' as const },
    );
    const plan = inOrder(waiting);
    // The order is the ordinals', not that of the list.
    plan.steps.reverse();
    const graph = graphOf(team(workers, waiting, { missions: [plan] }));
    expect(new Set(lines(graph, 'after'))).toEqual(
      new Set(range(11).map((index) => `job:s${index}>job:s${index + 1}`)),
    );
    expect(
      graph.edges.find(({ kind, to }) => kind === 'after' && to === 'job:s2')?.records,
    ).toEqual([
      { source: 'mission-order', id: 's2', missionId: 'mission', ordinal: 2, afterOrdinal: 1 },
    ]);
    expect(at(graph, 'job:s1')).toMatchObject({ state: 'running', waitReason: null });
    expect(at(graph, 'job:s2')).toMatchObject({ state: 'queued', waitReason: 'dependencies' });
    const layout = layoutStageGraph(graph, ROOMS['1440x900']);
    check(graph, layout);
    expect(layout.boxes).toHaveLength(14);
  });

  describe('a job behind one that ended without completing', () => {
    const ended = (state: 'failed' | 'canceled') => {
      const { executions, workers, after } = chain(4);
      return {
        workers,
        after,
        executions: executions.map((item, index) =>
          index === 0 ? { ...item, state, completedAt: iso(6) } : item,
        ),
      };
    };
    const waits = { waitReason: 'dependencies' } as const;

    it.each(['failed', 'canceled'] as const)(
      'says it cannot begin after a job that %s, and so for all behind it',
      (state) => {
        const { executions, workers, after } = ended(state);
        const plan = mission(executions, after, { s2: waits, s3: waits, s4: waits });
        const graph = graphOf(team(workers, executions, { missions: [plan] }));
        expect(at(graph, 'job:s1').blockedBy).toBeNull();
        for (const id of ['job:s2', 'job:s3', 'job:s4'])
          expect(at(graph, id)).toMatchObject({ state: 'queued', blockedBy: state });
        // A sequence says the same by its order.
        const sequence = graphOf(team(workers, executions, { missions: [inOrder(executions)] }));
        expect(at(sequence, 'job:s3')).toMatchObject({ state: 'queued', blockedBy: state });
      },
    );

    it('is drawn with the request it belongs to, and not with the next one', () => {
      const { executions, workers, after } = ended('canceled');
      const next = (content: string, extra: TeamExecutionSummary[] = []) =>
        graphOf(
          team(workers, [...executions, ...extra], { missions: [mission(executions, after)] }),
          {
            turn: { ...turn, turnId: 'turn-2', startedAt: ms(20) },
            messages: [ask, { ...ask, id: 'next', turnId: 'turn-2', content, createdAt: iso(20) }],
          },
        );
      expect(next('別の依頼').nodes.map(({ id }) => id)).toEqual(['request', 'leader']);
      // A Worker of that plan at work on this request is drawn with this work alone.
      const fresh = execution('new', 'w-s2', { assignedAt: iso(21), startedAt: iso(22) });
      const reused = next('別の依頼', [fresh]);
      expect(reused.nodes.map(({ id }) => id)).toEqual(['request', 'leader', 'w-s2']);
      expect(at(reused, 'w-s2')).toMatchObject({ state: 'running', executionIds: ['new'] });
      const same = next(TEAM_AUTO_CONTINUE_REQUEST);
      expect(at(same, 'job:s4')).toMatchObject({ state: 'queued', blockedBy: 'canceled' });
    });

    it('says so only where the records are certain of it', () => {
      const { executions, workers, after } = ended('failed');
      // A plan that does not carry what waits for what says nothing.
      const untold = graphOf(
        team(workers, executions, { missions: [mission(executions, null, { s2: waits })] }),
      );
      expect(at(untold, 'job:s2').blockedBy).toBeNull();
      // A job that waits for something else is not held up by the failure.
      const apart = graphOf(
        team(workers, executions, { missions: [mission(executions, { ...after, s2: [] })] }),
      );
      expect(at(apart, 'job:s2').blockedBy).toBeNull();
      // One that completed, or is only parked for a resume, holds nothing up for good.
      for (const first of [
        { state: 'completed', completedAt: iso(6) },
        { state: 'waiting_resume' },
      ] as const) {
        const jobs = executions.map((item, index) => (index === 0 ? { ...item, ...first } : item));
        const graph = graphOf(team(workers, jobs, { missions: [mission(jobs, after)] }));
        expect(at(graph, 'job:s2').blockedBy).toBeNull();
      }
      // A job that has begun is not said to be unable to begin.
      const begun = executions.map((item, index) =>
        index === 1 ? { ...item, state: 'running' as const, startedAt: iso(3) } : item,
      );
      const running = graphOf(team(workers, begun, { missions: [mission(begun, after)] }));
      expect(at(running, 'job:s2')).toMatchObject({ state: 'running', blockedBy: null });
    });
  });

  it.each([
    ['the app goes on after the Workers', TEAM_AUTO_CONTINUE_REQUEST],
    ['the app goes on towards a Goal', GOAL_AUTO_CONTINUE_REQUEST],
    ['a person resumes work that ended early', RESUME_TURN_REQUEST],
  ])('keeps the request that opened the work when %s', (_name, content) => {
    const next: ChatMessage = {
      ...ask,
      id: 'next',
      turnId: 'turn-2',
      content,
      createdAt: iso(20),
    };
    const done = execution('e', 'a', { state: 'completed', completedAt: iso(5) });
    const graph = graphOf(team([worker('a', { state: 'done' })], [done]), {
      turn: { ...turn, turnId: 'turn-2', startedAt: ms(20) },
      messages: [ask, next],
    });
    expect(at(graph, REQUEST_NODE_ID)).toMatchObject({ text: ask.content });
    expect(graph.nodes.map(({ id }) => id)).toEqual(['request', 'leader', 'a']);
  });

  it('lists the order it cannot draw when the step before is not there', () => {
    const { executions, workers } = chain(3);
    const plan = inOrder(executions);
    plan.steps.splice(1, 1);
    const graph = graphOf(team(workers, executions, { missions: [plan] }));
    expect(lines(graph, 'after')).toEqual([]);
    expect(graph.undrawn).toEqual([{ kind: 'after', recordId: 's3', reason: 'unknown-end' }]);
  });

  it('keeps what a Worker says and changes out of its jobs when it holds two', () => {
    const jobs = (second: Partial<TeamExecutionSummary>) => [
      execution('one', 'a', {
        missionId: 'mission',
        state: 'completed',
        completedAt: iso(4),
        worktree: {
          path: 'C:\\w',
          baseHead: 'a'.repeat(40),
          state: 'integrated',
          workerHead: null,
          integratedHead: null,
          changedFiles: ['one.ts'],
          reason: null,
        },
      }),
      execution('two', 'a', { missionId: 'mission', startedAt: iso(5), ...second }),
    ];
    const workers = [
      worker('a', {
        currentActivity: '編集 two.ts',
        activityLog: [
          { kind: 'fileChange', label: '編集 two.ts', at: iso(6) },
        ] as unknown as NonNullable<WorkerSummary['activityLog']>,
      }),
    ];
    const build = (executions: TeamExecutionSummary[]) =>
      graphOf(
        team(workers, executions, {
          missions: [mission(executions, { two: ['one'] })],
          messages: [report(1, 'a', 'one', 'lead', '一つ目が終わりました')],
        }),
        { approvals: [approval('ok?', '担当 a')] },
      );
    const graph = build(jobs({}));
    expect(at(graph, 'job:one')).toMatchObject({
      state: 'completed',
      line: '一つ目が終わりました',
      files: { total: 1, shown: ['one.ts'], partial: false },
      approvalIds: [],
    });
    expect(at(graph, 'job:two')).toMatchObject({
      state: 'approval',
      line: null,
      files: null,
      approvalIds: ['ok?'],
    });
    expect(graph.unplacedApprovalIds).toEqual([]);
    // With nothing of it running, nobody can say which job the approval is for.
    expect(build(jobs({ state: 'queued', startedAt: null })).unplacedApprovalIds).toEqual(['ok?']);
    // The only job of a Worker does get them.
    const alone = [jobs({})[1]!];
    expect(at(build(alone), 'job:two')).toMatchObject({
      line: '編集 two.ts',
      files: { total: 1, shown: ['two.ts'], partial: true },
    });
  });

  it('does not repeat the instruction as what a job is doing', () => {
    const executions = [execution('one', 'a', { missionId: 'mission' })];
    const long = `指示の始まり\n${'とても長い指示。'.repeat(400)}`;
    const graph = graphOf(
      team([worker('a', { currentActivity: long })], executions, {
        missions: [mission(executions, {}, {}, () => long)],
      }),
    );
    expect(at(graph, 'job:one')).toMatchObject({ title: '指示の始まり', text: long, line: null });
  });

  it('tells a job parked for a person from one that failed, whatever its Worker says', () => {
    const executions = [
      execution('parked', 'a', { missionId: 'mission', state: 'waiting_resume' }),
      execution('again', 'b', { missionId: 'mission', state: 'waiting_resume' }),
      execution('failed', 'c', { missionId: 'mission', state: 'failed', completedAt: iso(5) }),
    ];
    const graph = graphOf(
      team(
        [worker('a', { state: 'failed' }), worker('b', { state: 'stopped' }), worker('c')],
        executions,
        {
          missions: [
            mission(
              executions,
              {},
              { parked: { stepResumeAvailable: true }, again: { stepResumePending: true } },
            ),
          ],
          messages: [report(1, 'c', 'failed')],
        },
      ),
    );
    expect(at(graph, 'job:parked')).toMatchObject({
      state: 'resume',
      resume: {
        how: 'graph-step',
        executionId: 'parked',
        missionId: 'mission',
        stepKey: 'parked',
        generation: 1,
        reviewRequired: false,
      },
    });
    expect(at(graph, 'job:again')).toMatchObject({ state: 'queued', resume: null });
    expect(at(graph, 'job:failed')).toMatchObject({ state: 'failed', resume: null });
    // A failed job reports too: the line says so itself.
    expect(graph.edges.find(({ kind }) => kind === 'reported')?.records).toEqual([
      {
        source: 'team-message',
        id: 'message-1',
        at: ms(6),
        executionId: 'failed',
        executionState: 'failed',
        // This one's own words are not among the three a report ends with.
        status: null,
      },
    ]);
    // Without a plan the Worker is the node, and still speaks for its execution.
    const plain = graphOf(
      team(
        [worker('a', { state: 'failed' })],
        [execution('parked', 'a', { state: 'waiting_resume' })],
      ),
    );
    // Nobody can resume it from here: it has no plan, and no integration that stopped.
    expect(at(plain, 'a')).toMatchObject({ state: 'resume', resume: { how: null } });
  });

  it('says which resume Main would accept, and none when it would accept none', () => {
    const how = (
      overrides: Partial<TeamExecutionSummary>,
      missions: (item: TeamExecutionSummary) => TeamMissionSummary[],
    ) => {
      const item = execution('one', 'a', { state: 'waiting_resume', ...overrides });
      const other = execution('two', 'b', { state: 'assigned', startedAt: null });
      const graph = graphOf(
        team([worker('a', { state: 'waiting' }), worker('b', { state: 'ready' })], [item, other], {
          missions: missions(item),
        }),
      );
      return (graph.nodes.find(({ id }) => id === 'job:one') ?? at(graph, 'a')).resume?.how;
    };
    const two = execution('two', 'b', { state: 'assigned', startedAt: null });
    const planned = { missionId: 'mission' };
    expect(
      how(planned, (one) => [
        mission([one, two], {}, { one: { integrationResumeAvailable: true } }),
      ]),
    ).toBe('graph-integration');
    expect(how(planned, (one) => [mission([one, two], {})])).toBeNull();
    expect(how(planned, (one) => [inOrder([one, two], { state: 'waiting_resume' })])).toBe(
      'mission',
    );
    expect(how(planned, (one) => [inOrder([one, two], { state: 'running' })])).toBeNull();
    expect(
      how(planned, (one) => [
        inOrder([one, two], { state: 'waiting_resume', currentStepOrdinal: 2 }),
      ]),
    ).toBeNull();
    const isolation = {
      phase: 'waiting_resume',
      resumeKind: 'integration',
      repositories: [],
      roots: [],
    };
    expect(
      how({ isolation: isolation as unknown as TeamExecutionSummary['isolation'] }, () => []),
    ).toBe('execution-integration');
    expect(
      how(
        {
          isolation: {
            ...isolation,
            resumeKind: 'worker',
          } as unknown as TeamExecutionSummary['isolation'],
        },
        () => [],
      ),
    ).toBeNull();
  });

  it('says why a job waits for its turn, and nothing once it does not', () => {
    const reason = (overrides: Partial<TeamExecutionSummary>) =>
      at(graphOf(team([worker('a', { state: 'waiting' })], [execution('e', 'a', overrides)])), 'a')
        .queueReason;
    const queued = { state: 'queued', startedAt: null } as const;
    expect(reason({ ...queued, queueReason: 'budget' })).toBe('budget');
    expect(reason({ ...queued, queueReason: 'budget', waitingForWorker: true })).toBe('budget');
    expect(reason({ ...queued, waitingForWorker: true })).toBe('same-worker');
    expect(reason({ state: 'waiting_rate_limit' })).toBe('rate_limit');
    expect(reason({ state: 'waiting_verification' })).toBe('verification');
    expect(reason({ state: 'running', queueReason: 'budget' })).toBeNull();
    expect(reason({ ...queued, waitingForResource: 'build' })).toBe('exclusive:build');
    expect(reason(queued)).toBeNull();
  });

  describe('what the Leader asks a Worker directly', () => {
    const done = { state: 'completed', completedAt: iso(4) } as const;
    const asked = loose(1, 'lead', 'a', '結果を一行で教えてください', 6);

    it.each([
      ['busy', 'running'],
      ['failed', 'failed'],
      ['done', 'completed'],
      // Stopped before it answered: that its job ended well is not how this ended.
      ['stopped', 'stopped'],
    ] as const)('shows a Worker that is %s after its job as %s', (state, expected) => {
      const graph = graphOf(
        team(
          [worker('a', { state, currentActivity: 'まとめています' })],
          [execution('e', 'a', done)],
          { messages: [asked] },
        ),
      );
      expect(at(graph, 'a')).toMatchObject({
        state: expected,
        endedAt: null,
        assignedAt: ms(6),
        text: null,
      });
      expect(graph.edges.find(({ to }) => to === 'a')?.records).toEqual([
        { source: 'execution', id: 'e', at: ms(1) },
        { source: 'direct-message', id: 'message-1', at: ms(6) },
      ]);
    });

    it('shows an approval whatever its Worker did before', () => {
      const ended = [execution('e', 'a', done)];
      const approvals = [approval('ok?', '担当 a')];
      for (const state of ['busy', 'done', 'failed'] as const) {
        const graph = graphOf(team([worker('a', { state })], ended), { approvals });
        expect(at(graph, 'a')).toMatchObject({ state: 'approval', approvalIds: ['ok?'] });
        expect(graph.unplacedApprovalIds).toEqual([]);
      }
    });

    it('gives it a node of its own beside the jobs of a plan', () => {
      const ended = [execution('one', 'a', { missionId: 'mission', ...done })];
      const build = (
        state: WorkerSummary['state'],
        messages: TeamMessageSummary[],
        overrides: Partial<LiveStageInput> = {},
      ) =>
        graphOf(
          team([worker('a', { state, currentActivity: 'まとめています' })], ended, {
            missions: [mission(ended, {})],
            messages,
          }),
          overrides,
        );
      // Its job accounts for all of it: no second node.
      expect(build('done', []).nodes.some(({ id }) => id === 'a')).toBe(false);

      const running = build('busy', [asked]);
      expect(at(running, 'job:one').state).toBe('completed');
      expect(at(running, 'a')).toMatchObject({
        kind: 'agent',
        state: 'running',
        text: '結果を一行で教えてください',
        line: 'まとめています',
        startedAt: ms(6),
        endedAt: null,
      });
      expect(lines(running, 'assigned')).toContain('leader>a');

      const answer = loose(2, 'a', 'lead', completion('failed', '読めませんでした'), 9);
      const failed = build('failed', [asked, answer]);
      expect(at(failed, 'a')).toMatchObject({
        state: 'failed',
        line: '読めませんでした',
        endedAt: ms(9),
      });
      expect(failed.edges.find(({ kind }) => kind === 'reported')).toMatchObject({
        from: 'a',
        to: LEADER_LANE_ID,
        records: [{ source: 'direct-message', id: 'message-2', at: ms(9), status: 'failed' }],
      });
      // An answer moves nothing.
      expect(failed.key).toBe(running.key);

      // Without the message on record, how the Worker stands is still not hidden.
      expect(at(build('busy', []), 'a').state).toBe('running');
      expect(at(build('failed', []), 'a').state).toBe('failed');
      const waiting = build('done', [], { approvals: [approval('ok?', '担当 a')] });
      expect(at(waiting, 'a')).toMatchObject({ state: 'approval', approvalIds: ['ok?'] });
      expect(waiting.unplacedApprovalIds).toEqual([]);
      for (const graph of [running, failed, waiting])
        for (const room of Object.values(ROOMS)) check(graph, layoutStageGraph(graph, room));
    });

    it.each(['workers', 'jobs'] as const)(
      'does not call an answer that did part of it a failure: %s',
      (mode) => {
        const ended = [
          execution('one', 'a', { missionId: mode === 'jobs' ? 'mission' : null, ...done }),
        ];
        const graph = graphOf(
          team([worker('a', { state: 'failed' })], ended, {
            missions: mode === 'jobs' ? [mission(ended, {})] : [],
            messages: [asked, loose(2, 'a', 'lead', completion('partial', '半分できました'), 9)],
          }),
        );
        expect(graph.mode).toBe(mode);
        expect(at(graph, 'a')).toMatchObject({
          state: 'completed',
          partial: true,
          line: '一部まで：半分できました',
          endedAt: ms(9),
        });
        expect(graph.edges.find(({ kind }) => kind === 'reported')?.records).toMatchObject([
          { source: 'direct-message', status: 'partial' },
        ]);
      },
    );

    it.each([
      ['done', 'succeeded', 'completed'],
      ['failed', 'failed', 'failed'],
    ] as const)('keeps a Worker hired before the present work: %s', (state, status, expected) => {
      const graph = graphOf(
        team([worker('a', { state, createdAt: iso(-60) })], [], {
          messages: [asked, loose(2, 'a', 'lead', completion(status, '読みました'), 9)],
        }),
      );
      expect(at(graph, 'a')).toMatchObject({
        state: expected,
        startedAt: ms(6),
        endedAt: ms(9),
        line: '読みました',
      });
      expect(lines(graph, 'assigned')).toContain('leader>a');
      expect(lines(graph, 'reported')).toEqual(['a>leader']);
    });

    it('does not show a failed job twice', () => {
      const ended = [
        execution('one', 'a', { missionId: 'mission', state: 'failed', completedAt: iso(4) }),
      ];
      const graph = graphOf(
        team([worker('a', { state: 'failed' })], ended, { missions: [mission(ended, {})] }),
      );
      expect(graph.nodes.map(({ id }) => id)).toEqual(['request', 'leader', 'job:one']);
    });

    it('takes no other message for a request or an answer', () => {
      const graph = graphOf(
        team([worker('a'), worker('b')], [execution('e', 'a'), execution('f', 'b')], {
          messages: [
            loose(1, 'a', 'b', '見てください'),
            loose(2, 'a', 'lead', '途中です'),
            loose(3, 'a', 'lead', completion('succeeded', '頼まれていません')),
            loose(4, 'lead', 'b', '教えてください'),
            loose(5, 'b', 'lead', '{"status":"succeeded"}'),
            loose(6, 'b', 'lead', completion('partial', '半分できました')),
          ],
        }),
      );
      expect(lines(graph, 'reported')).toEqual(['b>leader']);
      expect(graph.edges.find(({ kind }) => kind === 'reported')?.records).toEqual([
        { source: 'direct-message', id: 'message-6', at: ms(11), status: 'partial' },
      ]);
      expect(graph.undrawn).toEqual([]);
    });

    it('leaves out what was asked and answered before the present work', () => {
      const messages = [
        loose(1, 'lead', 'a', '前の質問', -30),
        loose(2, 'a', 'lead', completion('succeeded', '前の答え'), -20),
      ];
      const graph = graphOf(team([worker('a')], [execution('e', 'a')], { messages }));
      expect(lines(graph, 'reported')).toEqual([]);
      expect(graph.edges.find(({ to }) => to === 'a')?.records).toHaveLength(1);
    });

    it('credits what a Worker handed out before it was asked to its job', () => {
      const ended = [
        execution('boss-job', 'boss', { missionId: 'mission', ...done }),
        execution('sub', 'a', { createdByAgentId: 'boss', assignedAt: iso(3) }),
      ];
      const build = (minute: number) =>
        graphOf(
          team(
            [
              worker('boss', { state: 'busy', canDelegate: true }),
              worker('a', { parentAgentId: 'boss' }),
            ],
            ended,
            {
              missions: [mission(ended.slice(0, 1), {})],
              messages: [loose(1, 'lead', 'boss', '教えてください', minute)],
            },
          ),
        );
      expect(lines(build(6), 'assigned')).toContain('job:boss-job>job:sub');
      // Asked before: either could have handed it out, and no record says which.
      expect(build(2).undrawn).toEqual([
        { kind: 'assigned', recordId: 'sub', reason: 'several-jobs' },
      ]);
    });
  });

  it('draws every recorded report, and lists what it cannot draw', () => {
    const executions = [
      execution('m1', 'boss', { missionId: 'mission' }),
      execution('m2', 'boss', { missionId: 'mission', state: 'queued', startedAt: null }),
      execution('sub', 'a', { createdByAgentId: 'boss', state: 'completed', completedAt: iso(5) }),
      execution('ghost', 'b', { createdByAgentId: 'nobody' }),
    ];
    const graph = graphOf(
      team(
        [
          worker('boss', { canDelegate: true }),
          worker('a', { parentAgentId: 'boss' }),
          worker('b'),
        ],
        executions,
        {
          missions: [mission(executions.slice(0, 2), { m2: ['m1', 'gone', 'm2'] })],
          messages: [
            report(1, 'a', 'sub', 'boss'),
            report(2, 'boss', 'm1'),
            report(3, 'b', 'ghost'),
          ],
        },
      ),
    );
    expect(lines(graph, 'reported')).toEqual(['job:m1>leader', 'job:ghost>leader']);
    expect(graph.undrawn).toEqual([
      { kind: 'assigned', recordId: 'sub', reason: 'several-jobs' },
      { kind: 'assigned', recordId: 'ghost', reason: 'unknown-end' },
      { kind: 'reported', recordId: 'message-1', reason: 'several-jobs' },
      { kind: 'after', recordId: 'm2', reason: 'unknown-end' },
      { kind: 'after', recordId: 'm2', reason: 'self' },
    ]);
    for (const room of Object.values(ROOMS)) check(graph, layoutStageGraph(graph, room));
  });

  it('covers the present work only', () => {
    const old = execution('old', 'a', {
      missionId: 'before',
      state: 'completed',
      assignedAt: iso(-60),
      completedAt: iso(-30),
    });
    const detail = team(
      [worker('a', { createdAt: iso(-60) }), worker('b')],
      [old, execution('new', 'b')],
      { missions: [{ ...mission([old], {}), id: 'before' }], messages: [report(1, 'a', 'old')] },
    );
    const graph = graphOf({
      ...detail,
      workers: detail.workers.map((item) => (item.id === 'a' ? { ...item, state: 'ready' } : item)),
    });
    expect(graph.mode).toBe('workers');
    expect(graph.nodes.map(({ id }) => id)).toEqual(['request', 'leader', 'b']);
    expect(lines(graph, 'reported')).toEqual([]);
  });
});

describe('the changed files on the picture', () => {
  const work = (labels: string[], execute: Partial<TeamExecutionSummary> = {}) => {
    const executions = [execution('one', 'a', { missionId: 'mission', ...execute })];
    const workers = [
      worker('a', {
        activityLog: labels.map((label, index) => ({
          kind: 'fileChange' as const,
          label,
          at: iso(3 + index),
        })),
      }),
    ];
    return at(
      graphOf(team(workers, executions, { missions: [mission(executions, { one: [] })] })),
      'job:one',
    )?.files;
  };

  it('says which file is gone, on the AI alone and on a job', () => {
    const graph = graphOf(null, {
      fileChanges: [
        {
          seq: 1,
          turnId: 'turn-1',
          changes: [{ rootId: 'r', rootLabel: 'R', path: 'old.ts', kind: 'delete' }],
        },
      ],
    });
    expect(at(graph, 'file:leader:r:old.ts')?.artifact).toMatchObject({
      label: 'R › old.ts',
      deleted: true,
    });
    expect(work(['編集 a.ts', '削除 old.ts'])).toEqual({
      total: 2,
      shown: ['a.ts', 'old.ts'],
      removed: ['old.ts'],
      partial: true,
    });
  });

  it('counts on a job what the log only counts, and never more than is certain', () => {
    expect(work(['作成 a.ts ほか2件', '編集 a.ts'])).toEqual({
      total: 3,
      shown: ['a.ts'],
      partial: true,
    });
    expect(work(['作成 a.ts ほか2件', '編集 b.ts'])).toMatchObject({ total: 3, atLeast: true });
  });

  it('keeps the same name in two folders as two files of a job', () => {
    const repository = (ordinal: number) => ({
      ordinal,
      repoPath: `C:\\repo${ordinal}`,
      changedFiles: ['src/index.ts'],
    });
    const root = (ordinal: number, rootLabel: string) => ({
      rootId: rootLabel,
      rootLabel,
      repositoryOrdinal: ordinal,
      sourcePath: `C:\\repo${ordinal}`,
    });
    const files = work([], {
      state: 'completed',
      completedAt: iso(9),
      isolation: {
        phase: 'completed',
        repositories: [repository(1), repository(2)],
        roots: [root(1, 'web'), root(2, 'api')],
      } as unknown as TeamExecutionSummary['isolation'],
    });
    expect(files).toEqual({
      total: 2,
      shown: ['web [01] › src/index.ts', 'api [02] › src/index.ts'],
      partial: false,
    });
  });
});

describe('layoutStageGraph', () => {
  it.each(Object.entries(ROOMS))('keeps a straight run of 12 readable in %s', (_name, room) => {
    const { executions, workers, after } = chain(12);
    const long = '長い指示。'.repeat(1500);
    const graph = graphOf(
      team(workers, executions, { missions: [mission(executions, after, {}, () => long)] }),
    );
    const layout = layoutStageGraph(graph, room);
    check(graph, layout);
    // Twelve jobs side by side do not fit: the picture is moved, not squeezed.
    expect(layout.boxes).toHaveLength(14);
    expect(layout).toMatchObject({ scrollX: true, scrollY: false, height: room.height });
    // The request stands over the Leader when the columns do not fit: one column fewer to move by.
    expect(boxIn(layout, 'request')).toMatchObject({ column: 0, x: boxIn(layout, 'leader').x });
    expect(boxIn(layout, 'request').y + boxIn(layout, 'request').height).toBeLessThan(
      boxIn(layout, 'leader').y,
    );
    expect(layout.width).toBe(13 * 150 + 12 * 32);
    expect(new Set(layout.boxes.map(({ column }) => column)).size).toBe(13);
    expect(at(graph, 'job:s1').title.length).toBeLessThanOrEqual(120);
  });

  it.each(Object.entries(ROOMS))('fits 10 right under the Leader in %s', (_name, room) => {
    const workers = range(10).map((index) => worker(`w${index}`));
    const graph = graphOf(
      team(
        workers,
        workers.map(({ id }) => execution(`e-${id}`, id)),
      ),
    );
    const layout = layoutStageGraph(graph, room);
    check(graph, layout);
    expect(layout).toMatchObject({ scrollX: false, scrollY: false });
    const box = boxIn(layout, 'w1');
    // Joined because the height ran out, and there is still room to name each of them.
    expect(box).toMatchObject({ form: 'group', rows: 10 });
    expect(stageGraphWires(graph, layout)).toHaveLength(2);
  });

  it.each(Object.entries(ROOMS))('joins what one AI made by its kind in %s', (_name, room) => {
    const files = range(60).map((index) => ({
      rootId: 'r',
      rootLabel: 'R',
      path: `f${index}.ts`,
      kind: 'add',
    }));
    const images = range(3).map((index) => ({
      id: `i${index}`,
      turnId: 'turn-1',
      createdAt: iso(4),
    }));
    const graph = graphOf(null, {
      fileChanges: [
        { seq: 1, turnId: 'turn-1', changes: files },
      ] as unknown as LiveStageInput['fileChanges'],
      images: images as unknown as LiveStageInput['images'],
    });
    const layout = layoutStageGraph(graph, room);
    check(graph, layout);
    expect(layout).toMatchObject({ scrollX: false, scrollY: false });
    expect(layout.boxes.map(({ nodeIds }) => nodeIds.length)).toEqual([1, 1, 60, 3]);
  });

  it('joins by the height there is, not by how many there are', () => {
    const workers = range(10).map((index) => worker(`w${index}`));
    const graph = graphOf(
      team(
        workers,
        workers.map(({ id }) => execution(`e-${id}`, id)),
      ),
    );
    const forms = [2400, 1400, 800, 500, 60, 20].map(
      (height) => boxIn(layoutStageGraph(graph, { width: 1000, height }), 'w1').form,
    );
    expect(forms).toEqual(['large', 'full', 'compact', 'group', 'group-line', 'group-line']);
  });

  it('draws larger boxes only with room for every column, and gives the request and the Leader less', () => {
    const workers = range(3).map((index) => worker(`w${index}`));
    const graph = graphOf(
      team(
        workers,
        workers.map(({ id }) => execution(`e-${id}`, id)),
      ),
    );
    const roomy = layoutStageGraph(graph, { width: 1000, height: 600 });
    expect(boxIn(roomy, 'w1')).toMatchObject({ form: 'large', height: STAGE_GRAPH_SIZE.large });
    expect(boxIn(roomy, 'leader')).toMatchObject({
      form: 'large',
      height: STAGE_GRAPH_SIZE.largeHead,
    });
    expect(boxIn(roomy, 'w1').width).toBeGreaterThanOrEqual(STAGE_GRAPH_SIZE.largeMinWidth);
    // Too narrow for the larger boxes: the usual ones, at the usual distances.
    const narrow = layoutStageGraph(graph, { width: 400, height: 600 });
    expect(boxIn(narrow, 'w1')).toMatchObject({ form: 'full', height: STAGE_GRAPH_SIZE.full });
    expect(boxIn(narrow, 'leader').height).toBe(STAGE_GRAPH_SIZE.head);
    // The request is as high as its text needs, and says how many lines that is.
    expect(boxIn(roomy, 'request').titleLines).toBeGreaterThanOrEqual(1);
    expect(boxIn(roomy, 'request').height).toBe(46 + boxIn(roomy, 'request').titleLines * 21);
    expect(boxIn(roomy, 'w1').titleLines).toBe(0);
    // Too low: likewise.
    expect(boxIn(layoutStageGraph(graph, { width: 1000, height: 420 }), 'w1').form).toBe('full');
  });

  it.each(
    [0, 5, 10].flatMap((managers) =>
      Object.entries(ROOMS).map(([name, room]) => [managers, name, room] as const),
    ),
  )('fits 100 Workers with %i managers in %s', (managers, _name, room) => {
    const graph = graphOf(crowd(managers));
    expect(graph.nodes).toHaveLength(102);
    const layout = layoutStageGraph(graph, room);
    check(graph, layout);
    expect(layout).toMatchObject({ scrollX: false, scrollY: false });
    expect(layout.boxes).toHaveLength(2 + Math.max(1, managers * 2));
  });

  it.each(Object.entries(ROOMS))('places a Team four deep in %s', (_name, room) => {
    const workers = ['lead', 'd1', 'd2', 'd3'].map((parentAgentId, index) =>
      worker(`d${index + 1}`, { parentAgentId, depth: index + 1, canDelegate: index < 3 }),
    );
    const graph = graphOf(
      team(
        workers,
        workers.map((item) =>
          execution(`e-${item.id}`, item.id, { createdByAgentId: item.parentAgentId! }),
        ),
      ),
    );
    const layout = layoutStageGraph(graph, room);
    check(graph, layout);
    // Six columns do not fit the smaller room: there the request stands over the Leader, which
    // leaves five.
    const paired = room.width < 6 * 150 + 5 * 32;
    expect(boxIn(layout, 'request').column).toBe(0);
    expect(boxIn(layout, 'leader').column).toBe(paired ? 0 : 1);
    expect(['d1', 'd2', 'd3', 'd4'].map((id) => boxIn(layout, id).column)).toEqual(
      paired ? [1, 2, 3, 4] : [2, 3, 4, 5],
    );
    expect(layout.scrollX).toBe(paired && room.width < 5 * 150 + 4 * 32);
  });

  it('survives circles and parents that are not there', () => {
    const { executions, workers } = chain(4);
    const circle = graphOf(
      team(workers, executions, {
        missions: [mission(executions, { s1: ['s3'], s2: ['s1'], s3: ['s2'], s4: ['none'] })],
      }),
    );
    expect(lines(circle, 'after')).toHaveLength(3);
    const parents = graphOf(
      team(
        [
          worker('a', { parentAgentId: 'b' }),
          worker('b', { parentAgentId: 'a' }),
          worker('lost', { parentAgentId: 'gone' }),
          worker('self', { parentAgentId: 'self' }),
        ],
        [
          execution('e1', 'a', { createdByAgentId: 'b' }),
          execution('e2', 'b', { createdByAgentId: 'a' }),
          execution('e3', 'lost', { createdByAgentId: 'gone' }),
          execution('e4', 'self', { createdByAgentId: 'self' }),
        ],
      ),
    );
    expect(parents.undrawn).toEqual([
      { kind: 'assigned', recordId: 'e3', reason: 'unknown-end' },
      { kind: 'assigned', recordId: 'e4', reason: 'self' },
    ]);
    for (const graph of [circle, parents])
      for (const room of [...Object.values(ROOMS), { width: 0, height: Number.NaN }])
        check(graph, layoutStageGraph(graph, room));
  });

  it('keeps the placement while only states and reports change', () => {
    const before = crowd(5);
    const graph = graphOf(before);
    const layout = layoutStageGraph(graph, ROOMS['1440x900']);
    const after: TeamDetail = {
      ...before,
      executions: before.executions.map((item) =>
        item.id === 'e-w1' ? { ...item, state: 'completed', completedAt: iso(9) } : item,
      ),
      messages: [report(1, 'w1', 'e-w1', 'm2')],
    };
    const next = graphOf(after);
    expect(next.key).toBe(graph.key);
    expect(layoutStageGraph(next, ROOMS['1440x900'], layout)).toBe(layout);
    expect(layoutStageGraph(next, ROOMS['916x756'], layout)).not.toBe(layout);
    expect(stageGraphWires(next, layout)).toHaveLength(stageGraphWires(graph, layout).length + 1);
    const grown = { ...before, workers: [...before.workers, worker('new')] };
    expect(graphOf(grown).key).not.toBe(graph.key);
  });

  it('names those that need eyes first in a group', () => {
    const detail = crowd(0);
    const graph = graphOf(
      {
        ...detail,
        workers: detail.workers.map((item) =>
          item.id === 'w70'
            ? { ...item, quietSinceMs: ms(1) }
            : item.id === 'w80'
              ? { ...item, state: 'failed' }
              : item.id === 'w1'
                ? { ...item, state: 'done' }
                : item,
        ),
        executions: detail.executions.map((item) =>
          item.id === 'e-w80'
            ? { ...item, state: 'failed', completedAt: iso(4) }
            : item.id === 'e-w1'
              ? { ...item, state: 'completed', completedAt: iso(4) }
              : item,
        ),
      },
      { approvals: [approval('ok?', '担当 w90')] },
    );
    const layout = layoutStageGraph(graph, ROOMS['916x756']);
    const members = stageGroupMembers(graph, boxIn(layout, 'w1')).map(({ id }) => id);
    expect(members.slice(0, 4)).toEqual(['w90', 'w70', 'w80', 'w2']);
    expect(members.at(-1)).toBe('w1');
  });
});

describe('what a first look must not get wrong', () => {
  it('names members under the line of a group too many for its marks, in the height left', () => {
    const graph = graphOf(crowd(5));
    // Narrow: the marks of 19 members do not fit five times over, the room under the lines is free.
    const layout = layoutStageGraph(graph, { width: 664, height: 620 });
    const groups = layout.boxes.filter(({ form }) => form === 'group-line');
    expect(groups).toHaveLength(5);
    for (const box of groups) {
      expect(box.rows).toBeGreaterThan(0);
      expect(box.height).toBe(28 + 12 + box.rows * STAGE_GRAPH_SIZE.groupRow);
    }
    check(graph, layout);
    // With no height to spare the line stays a line.
    const low = layoutStageGraph(graph, { width: 664, height: 240 });
    for (const box of low.boxes.filter(({ form }) => form === 'group-line'))
      expect(box).toMatchObject({ rows: 0, height: STAGE_GRAPH_SIZE.line });
  });

  it('says a job cannot begin behind one whose stopped Worker left it open', () => {
    const { executions, workers, after } = chain(3);
    const stopped = workers.map((item) =>
      item.id === 'w-s1' ? { ...item, state: 'stopped' as const } : item,
    );
    const graph = graphOf(team(stopped, executions, { missions: [mission(executions, after)] }));
    expect(at(graph, 'job:s1').state).toBe('stopped');
    for (const id of ['job:s2', 'job:s3'])
      expect(at(graph, id)).toMatchObject({ state: 'queued', blockedBy: 'canceled' });
  });

  it('does not say the failure of the try before on a job that is at work again', () => {
    const failed = {
      ...report(1, 'a', 'one'),
      content: completion('failed', '試験が失敗しました'),
    };
    const jobs = (first: Partial<TeamExecutionSummary>) => [
      execution('one', 'a', first),
      execution('two', 'a', { state: 'queued', startedAt: null }),
    ];
    const lineOf = (
      first: Partial<TeamExecutionSummary>,
      planned: boolean,
      state: WorkerSummary['state'] = 'busy',
    ) => {
      const all = planned
        ? jobs(first).map((item) => ({ ...item, missionId: 'mission' }))
        : [execution('one', 'a', first)];
      const graph = graphOf(
        team([worker('a', { state })], all, {
          messages: [failed],
          missions: planned ? [mission(all, { one: [], two: ['one'] })] : [],
        }),
      );
      return at(graph, planned ? 'job:one' : 'a').line;
    };
    // Under a plan the job says it; without one the Worker's own box does.
    for (const planned of [true, false]) {
      expect(lineOf({ attemptStartReason: 'automatic_retry' }, planned)).toBe(
        '自動でやり直しています',
      );
      expect(lineOf({ attemptStartReason: 'manual_resume' }, planned)).toBe('続きから進めています');
      expect(lineOf({}, planned)).toBeNull();
      // Over, it says how it ended.
      expect(lineOf({ state: 'failed', completedAt: iso(9) }, planned, 'failed')).toBe(
        '試験が失敗しました',
      );
    }
  });

  it('says a job is at work again while its Worker still shows only what it was asked', () => {
    // As the try begins the app puts the request itself where the Worker's doing is said.
    const asked = '前の担当が途中まで進めた所で中断しました。\n\none をしてください';
    const lineOf = (
      reason: TeamExecutionSummary['attemptStartReason'],
      currentActivity: string | null,
      planned: boolean,
      preview?: string,
    ) => {
      // One job for the Worker, which is how a plan usually gives them out.
      const all = [
        execution('one', 'a', {
          attemptStartReason: reason,
          ...(planned ? { missionId: 'mission' } : {}),
          ...(preview === undefined ? {} : { instructionPreview: preview }),
        }),
      ];
      const graph = graphOf(
        team([worker('a', { currentActivity })], all, {
          missions: planned ? [mission(all, { one: [] })] : [],
        }),
      );
      return at(graph, planned ? 'job:one' : 'a').line;
    };
    // Under a plan the request is the step's own words; without one it follows what the app adds.
    expect(lineOf('manual_resume', 'one の指示', true)).toBe('続きから進めています');
    expect(lineOf('automatic_retry', 'one の指示', true)).toBe('自動でやり直しています');
    expect(lineOf('manual_resume', asked, false)).toBe('続きから進めています');
    expect(lineOf('automatic_retry', 'one をしてください', false)).toBe('自動でやり直しています');
    // A long request is recorded by its beginning.
    const long = 'あ'.repeat(700);
    expect(
      lineOf('manual_resume', `中断しました。\n\n${long}`, false, `${long.slice(0, 499)}…`),
    ).toBe('続きから進めています');
    // What the Worker does itself takes its place.
    for (const planned of [true, false]) {
      expect(lineOf('manual_resume', '依頼を受理', planned)).toBe('依頼を受理');
      expect(lineOf('automatic_retry', '編集 src/a.ts', planned)).toBe('編集 src/a.ts');
    }
    // Also when that has the words of the request in it.
    for (const said of ['確認: one をしてください', 'one をしてください、を読んでいます'])
      expect(lineOf('manual_resume', said, false)).toBe(said);
    // A first try says nothing of the kind.
    expect(lineOf('initial', 'one の指示', true)).toBeNull();
    expect(lineOf('initial', 'one をしてください', false)).not.toBe('続きから進めています');
  });

  it('shows the one that leads at work while the app is about to go on by itself', () => {
    const done = execution('one', 'a', { state: 'completed', completedAt: iso(6) });
    const graph = graphOf(team([worker('a', { state: 'done' })], [done]), {
      turn: { ...turn, status: 'completed', finishedAt: ms(8) },
    });
    expect(at(graph, LEADER_LANE_ID).state).toBe('completed');
    const going = stageGraphGoingOn(graph);
    // Its time is not counted on from the Turn that is over: the Workers' time is not its own.
    expect(at(going, LEADER_LANE_ID)).toMatchObject({
      state: 'running',
      startedAt: null,
      endedAt: null,
      line: GOES_ON_TEXT,
    });
    expect(going.key).toBe(graph.key);
    // At work already, nothing is changed.
    const live = graphOf(team([worker('a')], [execution('one', 'a')]));
    expect(stageGraphGoingOn(live)).toBe(live);
  });
});

describe('a failed job a later Worker did over', () => {
  const goal = 'ボスの動きを boss.js に実装する';
  const detail = team(
    [
      worker('a', { role: 'ボス戦担当', state: 'failed', objective: goal }),
      worker('b', {
        role: 'ボス戦担当（後任）',
        state: 'done',
        objective: goal,
        createdAt: iso(6),
      }),
    ],
    [
      execution('first', 'a', { state: 'failed', completedAt: iso(5) }),
      execution('again', 'b', { state: 'completed', assignedAt: iso(7), completedAt: iso(12) }),
    ],
  );

  it('keeps the failure on its box and says who finished the work', () => {
    const graph = graphOf(detail);
    const failed = graph.nodes.filter(({ state }) => state === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ laneId: 'a', redoneBy: 'ボス戦担当（後任）' });
    expect(graph.nodes.filter(({ redoneBy }) => redoneBy !== undefined)).toHaveLength(1);
  });

  it('says nothing of the kind while nobody has finished it', () => {
    const graph = graphOf({
      ...detail,
      workers: detail.workers.map((item) => (item.id === 'b' ? { ...item, state: 'busy' } : item)),
      executions: detail.executions.map((item) =>
        item.id === 'again' ? { ...item, state: 'running', completedAt: null } : item,
      ),
    });
    expect(graph.nodes.some(({ redoneBy }) => redoneBy !== undefined)).toBe(false);
  });
});
