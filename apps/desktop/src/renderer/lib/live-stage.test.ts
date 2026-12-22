import { describe, expect, it } from 'vitest';
import type {
  ApprovalSummary,
  ChatMessage,
  CommandSummary,
  TeamActivitySummary,
  TeamDetail,
  TeamExecutionSummary,
  WorkerSummary,
} from '../types/sprint-coder';
import type { TurnRuntimeState } from '../store/task-turn-projection';
import { buildLiveStage, liveStageInput, LEADER_LANE_ID, type LiveStageInput } from './live-stage';

const base = Date.UTC(2026, 9, 20, 1, 0, 0);
const ms = (minute: number) => base + minute * 60_000;
const iso = (minute: number) => new Date(ms(minute)).toISOString();

const input = (overrides: Partial<LiveStageInput> = {}): LiveStageInput => ({
  title: '集計ツール',
  turn: undefined,
  messages: [],
  turnOutcomes: new Map(),
  turnFailures: {},
  deadlineTurns: new Set(),
  quiet: undefined,
  commands: [],
  images: [],
  fileChanges: [],
  approvals: [],
  team: null,
  ...overrides,
});
const turn = (overrides: Partial<TurnRuntimeState> = {}): TurnRuntimeState => ({
  turnId: 'turn-1',
  stage: 'executing',
  runtimeStarting: false,
  reachedStageIndex: 2,
  status: 'running',
  startedAt: ms(0),
  streamingMessageId: null,
  streamingContent: '',
  ...overrides,
});
const message = (
  turnId: string,
  minute: number,
  author: ChatMessage['author'] = 'user',
): ChatMessage => ({
  id: `${turnId}-${author}-${minute}`,
  taskId: 'task',
  turnId,
  author,
  content: 'text',
  attachments: [],
  createdAt: iso(minute),
});
const command = (id: string, overrides: Partial<CommandSummary> = {}) => ({
  command: {
    id,
    taskId: 'task',
    turnId: 'turn-1',
    callId: id,
    specDigest: 'd',
    executable: 'C:\\node\\npm.cmd',
    argv: ['test'],
    cwd: 'C:\\w',
    envDelta: {},
    purpose: 'p',
    risk: 'low',
    state: 'exited',
    pid: 1,
    exitCode: 0,
    signal: null,
    outputBytes: 0,
    truncated: false,
    createdAt: iso(1),
    startedAt: iso(1),
    finishedAt: iso(2),
    ...overrides,
  } satisfies CommandSummary,
  tail: { lines: [], lastOutputSeq: 0 },
});
const approval = (id: string, requester?: string): ApprovalSummary =>
  ({
    id,
    taskId: 'task',
    turnId: 'turn-1',
    state: 'pending',
    reason: '部品を入れます',
    target: 'npm install',
    createdAt: iso(3),
    expiresAt: iso(8),
    ...(requester === undefined ? {} : { requester: { label: requester } }),
  }) as ApprovalSummary;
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
  workerId: string,
  overrides: Partial<TeamExecutionSummary> = {},
): TeamExecutionSummary => ({
  id: `execution-${workerId}`,
  teamId: 'team',
  assigneeAgentId: workerId,
  createdByAgentId: 'lead',
  accessMode: 'read-only',
  state: 'running',
  instructionPreview: 'do it',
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
const done = (minute: number): Partial<TeamExecutionSummary> => ({
  state: 'completed',
  completedAt: iso(minute),
});
const activity = (
  seq: number,
  type: TeamActivitySummary['type'],
  subjectAgentId: string,
  minute: number,
  overrides: Partial<TeamActivitySummary> = {},
): TeamActivitySummary => ({
  id: `activity-${seq}`,
  teamId: 'team',
  seq,
  type,
  actorAgentId: null,
  actorRole: null,
  subjectAgentId,
  subjectRole: null,
  executionId: null,
  attemptId: null,
  status: null,
  queueReason: null,
  attemptOrdinal: null,
  terminalReason: null,
  connectionId: null,
  requestedProvider: null,
  requestedModel: null,
  modelSelectionReason: null,
  recordedAt: iso(minute),
  ...overrides,
});
const team = (
  workers: WorkerSummary[],
  executions: TeamExecutionSummary[],
  activities: TeamActivitySummary[] = [],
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
  activities,
  budgets: [],
});
const lane = (stage: ReturnType<typeof buildLiveStage>, id: string) =>
  stage.lanes.find((item) => item.id === id);

describe('buildLiveStage without a Team', () => {
  it('is idle with nothing on it before the first Turn', () => {
    const stage = buildLiveStage(input({ title: null }));
    expect(stage).toMatchObject({
      title: null,
      phase: 'idle',
      startedAt: null,
      endedAt: null,
      lanes: [],
      artifacts: [],
      approvals: [],
    });
  });

  it('shows one running lane with what it made, and no model it cannot vouch for', () => {
    const stage = buildLiveStage(
      input({
        turn: turn(),
        messages: [message('turn-1', 0)],
        commands: [
          command('ok'),
          command('bad', { exitCode: 1, finishedAt: iso(4) }),
          command('cut', { state: 'canceled', exitCode: null, finishedAt: iso(5) }),
          command('now', { state: 'running', exitCode: null, finishedAt: null }),
        ],
        fileChanges: [
          {
            seq: 2,
            turnId: 'turn-1',
            changes: [{ rootId: 'r', rootLabel: 'R', path: 'tmp.ts', kind: 'delete' }],
          },
          {
            seq: 1,
            turnId: 'turn-1',
            changes: [
              { rootId: 'r', rootLabel: 'R', path: 'a.ts', kind: 'add' },
              { rootId: 'r', rootLabel: 'R', path: 'a.ts', kind: 'update' },
              { rootId: 'r', rootLabel: 'R', path: 'tmp.ts', kind: 'add' },
            ],
          },
        ],
        images: [
          {
            id: 'img',
            taskId: 'task',
            turnId: 'turn-1',
            mimeType: 'image/png',
            byteLength: 1,
            createdAt: iso(3),
          },
        ],
      }),
    );
    expect(stage).toMatchObject({ phase: 'running', startedAt: ms(0), endedAt: null });
    expect(stage.lanes).toHaveLength(1);
    expect(stage.lanes[0]).toMatchObject({
      id: LEADER_LANE_ID,
      status: 'running',
      provider: null,
      model: null,
      latest: expect.any(String),
    });
    expect(stage.artifacts.map(({ kind, label, at, ok }) => [kind, label, at, ok])).toEqual([
      ['file', 'a.ts', null, null],
      ['check', 'npm.cmd test', ms(2), true],
      ['image', '画像', ms(3), null],
      ['check', 'npm.cmd test', ms(4), false],
      ['check', 'npm.cmd test', ms(5), null],
    ]);
    expect(stage.artifacts.every(({ by }) => by === LEADER_LANE_ID)).toBe(true);
    expect(stage.counts).toMatchObject({
      lanes: 1,
      files: 1,
      checks: 3,
      checksPassed: 1,
      checksFailed: 1,
      images: 1,
      assignments: 0,
    });
  });

  it('waits while its own approval is pending, and drops settled ones', () => {
    const stage = buildLiveStage(
      input({
        turn: turn({ stage: 'waiting_approval' }),
        approvals: [approval('a'), { ...approval('b'), state: 'resolved' }],
      }),
    );
    expect(stage.phase).toBe('waiting');
    expect(stage.approvals).toEqual([
      {
        id: 'a',
        by: LEADER_LANE_ID,
        requester: null,
        label: '部品を入れます',
        target: 'npm install',
        at: ms(3),
        expiresAt: ms(8),
      },
    ]);
  });

  it.each([
    ['completed', 'completed'],
    ['failed', 'failed'],
    ['canceled', 'stopped'],
    ['interrupted', 'stopped'],
  ] as const)('ends as recorded: %s is %s', (status, phase) => {
    const stage = buildLiveStage(input({ turn: turn({ status, finishedAt: ms(9) }) }));
    expect(stage).toMatchObject({ phase, startedAt: ms(0), endedAt: ms(9) });
    expect(stage.lanes[0]?.latest).toBeNull();
  });

  it('restores a finished Turn without inventing when it ended', () => {
    const messages = [message('turn-1', 0), message('turn-1', 1, 'assistant')];
    expect(buildLiveStage(input({ messages }))).toMatchObject({
      phase: 'completed',
      startedAt: ms(0),
      endedAt: null,
    });
    expect(
      buildLiveStage(input({ messages, turnOutcomes: new Map([['turn-1', 'failed']]) })).phase,
    ).toBe('failed');
  });

  it('covers only the latest Turn, dated by its first message', () => {
    const stage = buildLiveStage(
      input({
        messages: [
          message('turn-1', 0),
          message('turn-1', 1, 'assistant'),
          message('turn-2', 12),
          message('turn-2', 10),
        ],
        turn: turn({ turnId: 'turn-2', startedAt: ms(10) }),
        commands: [command('old'), command('new', { turnId: 'turn-2', finishedAt: iso(11) })],
      }),
    );
    expect(stage.startedAt).toBe(ms(10));
    expect(stage.artifacts.map(({ id }) => id)).toEqual(['check:new']);
  });

  it('never gives a negative length when the clock was set back', () => {
    const stage = buildLiveStage(
      input({ turn: turn({ status: 'completed', finishedAt: ms(-5) }) }),
    );
    expect(stage).toMatchObject({ startedAt: ms(0), endedAt: ms(0) });
  });
});

describe('buildLiveStage with a Team', () => {
  it('keeps every start and end of 100 Workers when no activity reaches it', () => {
    const ids = Array.from({ length: 100 }, (_, index) => `w${index}`);
    const stage = buildLiveStage(
      input({
        turn: turn({ status: 'completed', finishedAt: ms(300) }),
        team: team(
          ids.map((id) => worker(id, { state: 'done' })),
          ids.map((id, index) => execution(id, { ...done(index + 10), startedAt: iso(index + 2) })),
        ),
      }),
    );
    expect(stage.lanes).toHaveLength(101);
    ids.forEach((id, index) =>
      expect(lane(stage, id)).toMatchObject({
        parentId: LEADER_LANE_ID,
        status: 'completed',
        startedAt: ms(index + 2),
        endedAt: ms(index + 10),
      }),
    );
    expect(stage).toMatchObject({ phase: 'completed', endedAt: ms(300) });
    expect(stage.counts).toMatchObject({
      lanes: 101,
      completed: 101,
      assignments: 100,
      assignmentsCompleted: 100,
    });
  });

  it('carries names, models and the tree, and drops a parent it does not show', () => {
    const stage = buildLiveStage(
      input({
        turn: turn(),
        team: team(
          [
            worker('m', { canDelegate: true }),
            worker('c', { parentAgentId: 'm', requestedModel: null }),
            worker('x', { parentAgentId: 'gone' }),
          ],
          [execution('m'), execution('c'), execution('x')],
        ),
      }),
    );
    expect(stage.lanes.map(({ id, parentId, role }) => [id, parentId, role])).toEqual([
      ['leader', null, 'leader'],
      ['m', 'leader', 'manager'],
      ['c', 'm', 'worker'],
      ['x', null, 'worker'],
    ]);
    expect(lane(stage, 'm')).toMatchObject({
      name: '担当 m',
      provider: 'openai',
      model: 'gpt-5.6-terra',
    });
    expect(lane(stage, 'c')?.model).toBeNull();
  });

  it('lets one Worker wait for its approval while the others keep the stage running', () => {
    const stage = buildLiveStage(
      input({
        turn: turn({ stage: 'waiting_approval' }),
        approvals: [approval('a', '担当 w1')],
        team: team([worker('w1'), worker('w2')], [execution('w1'), execution('w2')]),
      }),
    );
    expect(stage.phase).toBe('running');
    expect(stage.lanes.map(({ status }) => status)).toEqual(['running', 'waiting', 'running']);
    expect(stage.approvals[0]).toMatchObject({ by: 'w1', requester: '担当 w1' });
  });

  it('names nobody when an approval fits two Workers', () => {
    const twins = [worker('w1', { role: '調査' }), worker('w2', { role: '調査' })];
    const stage = buildLiveStage(
      input({
        turn: turn(),
        approvals: [approval('a', '調査')],
        team: team(twins, [execution('w1'), execution('w2')]),
      }),
    );
    expect(stage.approvals[0]).toMatchObject({ by: null, requester: '調査' });
  });

  it('shows a resumed Worker as running from its first start, with the resume marked once', () => {
    const resumed = activity(9, 'attempt_started', 'w', 20, { attemptOrdinal: 2 });
    const stage = buildLiveStage(
      input({
        turn: turn(),
        team: team(
          [worker('w', { lifecycle: { lastResumedAt: iso(20), stoppedAt: null } })],
          [execution('w', { completedAt: iso(15) })],
          [resumed, resumed, activity(3, 'execution_waiting', 'w', 12)],
        ),
      }),
    );
    expect(lane(stage, 'w')).toMatchObject({ status: 'running', startedAt: ms(2), endedAt: null });
    expect(lane(stage, 'w')?.marks.map(({ kind, at }) => [kind, at])).toEqual([
      ['assigned', ms(1)],
      ['started', ms(2)],
      ['waiting', ms(12)],
      ['resumed', ms(20)],
    ]);
  });

  it('tells finished work from a dismissal, and never guesses an unrecorded stop', () => {
    const lifecycle = { lastResumedAt: null, stoppedAt: iso(30) };
    const stage = buildLiveStage(
      input({
        turn: turn(),
        team: team(
          [
            worker('archived', { state: 'stopped', lifecycle }),
            worker('dismissed', { state: 'stopped', lifecycle }),
            worker('lost', { state: 'stopped' }),
          ],
          [execution('archived', done(10)), execution('dismissed'), execution('lost')],
        ),
      }),
    );
    expect(lane(stage, 'archived')).toMatchObject({ status: 'completed', endedAt: ms(10) });
    expect(lane(stage, 'dismissed')).toMatchObject({ status: 'stopped', endedAt: ms(30) });
    expect(lane(stage, 'lost')).toMatchObject({ status: 'stopped', endedAt: null });
  });

  it('keeps finished siblings when a follow-up arrives while a Worker still runs', () => {
    const messages = [message('turn-0', -60), message('turn-1', 0), message('turn-2', 20)];
    const detail = (last: Partial<TeamExecutionSummary>) =>
      team(
        [worker('old', { state: 'done', createdAt: iso(-59) }), worker('a'), worker('b')],
        [
          execution('old', { ...done(-30), assignedAt: iso(-59), startedAt: iso(-58) }),
          execution('a', done(5)),
          execution('b', { assignedAt: iso(6), startedAt: iso(7), ...last }),
        ],
      );
    for (const last of [{}, done(25)]) {
      const stage = buildLiveStage(
        input({
          messages,
          turn: turn({ turnId: 'turn-2', startedAt: ms(20) }),
          team: detail(last),
        }),
      );
      expect(stage.startedAt).toBe(ms(0));
      expect(stage.lanes.map(({ id }) => id)).toEqual(['leader', 'a', 'b']);
    }
    const next = buildLiveStage(
      input({
        messages: [...messages, message('turn-3', 40)],
        turn: turn({ turnId: 'turn-3', startedAt: ms(40) }),
        team: team([worker('a', { state: 'done' })], [execution('a', done(5))]),
      }),
    );
    expect(next.lanes.map(({ id }) => id)).toEqual(['leader']);
  });

  it('stays unfinished after the Leader ends while work waits, but not for an idle Worker', () => {
    const finished = turn({ status: 'completed', finishedAt: ms(9) });
    const queued = execution('w', { state: 'queued', startedAt: null });
    const idle = worker('w', { state: 'ready' });
    expect(buildLiveStage(input({ turn: finished, team: team([idle], [queued]) }))).toMatchObject({
      phase: 'waiting',
      endedAt: null,
    });
    expect(buildLiveStage(input({ turn: finished, team: team([idle], []) })).phase).toBe(
      'completed',
    );
    expect(
      buildLiveStage(input({ turn: finished, team: team([worker('w')], [execution('w')]) })).phase,
    ).toBe('running');
  });

  it('keeps an open approval answerable however the Leader ended', () => {
    // A Worker's approval belongs to its own Turn, so it outlives a Leader that failed or stopped.
    const waiting = team([worker('w1')], [execution('w1')]);
    for (const [outcome, status] of [
      ['failed', 'failed'],
      ['canceled', 'stopped'],
    ] as const) {
      const stage = buildLiveStage(
        input({
          turn: turn({ status: outcome, finishedAt: ms(9) }),
          approvals: [approval('a', '担当 w1')],
          team: waiting,
        }),
      );
      expect(stage).toMatchObject({ phase: 'waiting', endedAt: null });
      expect(stage.approvals).toHaveLength(1);
      expect(lane(stage, LEADER_LANE_ID)?.status).toBe(status);
      expect(lane(stage, 'w1')?.status).toBe('waiting');
    }
    // Also when the approval names no lane on stage, and when the Worker left only queued work.
    expect(
      buildLiveStage(
        input({
          turn: turn({ status: 'failed', finishedAt: ms(9) }),
          approvals: [approval('a', '別の担当')],
          team: team([worker('w1', { state: 'done' })], [execution('w1', done(5))]),
        }),
      ).phase,
    ).toBe('waiting');
    expect(
      buildLiveStage(
        input({
          turn: turn({ status: 'failed', finishedAt: ms(9) }),
          team: team([worker('w1', { state: 'ready' })], [execution('w1', { state: 'queued' })]),
        }),
      ).phase,
    ).toBe('waiting');
    // With nothing left open, the Leader's own end is the stage's.
    expect(
      buildLiveStage(
        input({
          turn: turn({ status: 'failed', finishedAt: ms(9) }),
          team: team([worker('w1', { state: 'done' })], [execution('w1', done(5))]),
        }),
      ).phase,
    ).toBe('failed');
  });

  it('counts the Workers that fell short when the Leader ends well', () => {
    const lost = { state: 'failed', completedAt: iso(6) } as const;
    const stage = buildLiveStage(
      input({
        turn: turn({ status: 'completed', finishedAt: ms(9) }),
        team: team(
          [worker('w1', { state: 'failed' }), worker('w2', { state: 'failed' })],
          [execution('w1', lost), execution('w2', lost)],
        ),
      }),
    );
    expect(stage.phase).toBe('completed');
    expect(stage.counts).toMatchObject({ failed: 2, completed: 1, assignmentsCompleted: 0 });
    expect(lane(stage, 'w1')?.status).toBe('failed');
  });

  it('calls work parked for a resume paused, not going on', () => {
    const finished = turn({ status: 'completed', finishedAt: ms(9) });
    const parked = execution('w', { state: 'waiting_resume' });
    const idle = worker('w', { state: 'ready' });
    const stage = buildLiveStage(input({ turn: finished, team: team([idle], [parked]) }));
    expect(stage).toMatchObject({ phase: 'paused', endedAt: null });
    expect(lane(stage, 'w')).toMatchObject({ status: 'paused', endedAt: null });
    expect(stage.counts).toMatchObject({ paused: 1, waiting: 0, running: 0 });
    // A Worker that still appears busy is parked all the same: its execution is the record.
    expect(
      buildLiveStage(input({ turn: finished, team: team([worker('w')], [parked]) })).phase,
    ).toBe('paused');
    // The Leader's own failure or stop is the bigger news; the parked Worker stays on its lane.
    const failed = buildLiveStage(
      input({ turn: turn({ status: 'failed', finishedAt: ms(9) }), team: team([idle], [parked]) }),
    );
    expect(failed.phase).toBe('failed');
    expect(lane(failed, 'w')?.status).toBe('paused');
    // An integration going on is work, and so is a step a person has already resumed.
    const integrating = execution('w', {
      state: 'waiting_resume',
      isolation: { phase: 'integrating' } as TeamExecutionSummary['isolation'],
    });
    expect(buildLiveStage(input({ turn: finished, team: team([idle], [integrating]) })).phase).toBe(
      'running',
    );
    const resumed: TeamDetail = {
      ...team([idle], [parked]),
      missions: [
        { steps: [{ executionId: parked.id, graph: { stepResumePending: true } }] },
      ] as unknown as TeamDetail['missions'],
    };
    expect(buildLiveStage(input({ turn: finished, team: resumed })).phase).toBe('waiting');
  });

  it('credits a Worker with its files, and nobody with a command that has no name on it', () => {
    const logged = worker('log', {
      activityLog: [
        { kind: 'fileChange', label: '作成 src/a.ts ほか2件', at: iso(4) },
        { kind: 'fileChange', label: '削除 src/b.ts', at: iso(5) },
        { kind: 'activity', label: 'Workerが read_fileを実行中', at: iso(3) },
      ],
    });
    const collected = execution('git', {
      ...done(8),
      worktree: {
        path: 'C:\\t',
        baseHead: 'a'.repeat(40),
        state: 'integrated',
        workerHead: null,
        integratedHead: null,
        changedFiles: ['src/c.ts'],
        reason: null,
      },
    });
    const stage = buildLiveStage(
      input({
        turn: turn(),
        commands: [command('c')],
        team: team([logged, worker('git', { state: 'ready' })], [execution('log'), collected]),
      }),
    );
    expect(stage.artifacts.map(({ label, by, at }) => [label, by, at])).toEqual([
      ['npm.cmd test', null, ms(2)],
      ['src/a.ts ほか2件', 'log', ms(4)],
      ['src/c.ts', 'git', ms(8)],
    ]);
    expect(lane(stage, 'log')?.latest).toBe('削除 src/b.ts');
  });

  it('tolerates duplicate rows, reversed clocks and unreadable times', () => {
    const reversed = execution('w', { ...done(1), startedAt: iso(5) });
    const stage = buildLiveStage(
      input({
        turn: turn({ startedAt: Number.NaN }),
        messages: [{ ...message('turn-1', 0), createdAt: 'broken' }],
        team: team(
          [worker('w', { state: 'done' }), worker('w', { state: 'done' })],
          [reversed, reversed],
        ),
      }),
    );
    expect(stage.lanes).toHaveLength(2);
    expect(lane(stage, 'w')).toMatchObject({ startedAt: ms(5), endedAt: ms(5) });
    expect(stage.counts.assignments).toBe(1);
    expect(JSON.parse(JSON.stringify(stage))).toEqual(stage);
  });
});

describe('liveStageInput', () => {
  it('reads one Task and prefers recorded outcomes over the older lists', () => {
    const state = {
      tasks: [{ id: 'task', title: '題' }],
      turnByTask: {},
      messagesByTask: { task: [message('turn-1', 0)], other: [message('turn-9', 0)] },
      turnOutcomesByTask: { task: new Map([['turn-1', 'failed']]) },
      interruptedTurnIdsByTask: { task: ['turn-1'] },
      canceledTurnIdsByTask: {},
      latestFailedTurnIdByTask: {},
      turnFailuresByTask: { task: { 'turn-1': 'cli_missing' }, other: { 'turn-9': 'api_timeout' } },
      quietTurnByTask: {},
      commandsByTask: {},
      imagesByTask: {},
      fileChangesByTask: {},
      approvalsByTask: {},
      teamByTask: { task: undefined },
    } as unknown as Parameters<typeof liveStageInput>[0];
    const read = liveStageInput(state, 'task');
    expect(read).toMatchObject({ title: '題', team: null });
    expect(buildLiveStage(read)).toMatchObject({
      phase: 'failed',
      startedAt: ms(0),
      failureReason: 'cli_missing',
    });
  });
});

describe('what the stage says about a failure, a silence and a command', () => {
  it('gives a failed Turn its recorded reason, and no reason when none is recorded', () => {
    const failed = input({
      turn: turn({ status: 'failed', finishedAt: ms(9) }),
      messages: [message('turn-1', 0)],
      // A command that ended in an error is not the reason: only the record of the Turn is.
      commands: [command('bad', { exitCode: 2, finishedAt: iso(8) })],
    });
    expect(buildLiveStage(failed)).toMatchObject({ phase: 'failed', failureReason: null });
    expect(
      buildLiveStage({ ...failed, turnFailures: { 'turn-1': 'api_timeout', old: 'cli_failed' } })
        .failureReason,
    ).toBe('api_timeout');
    // Another Turn's reason, and a reason on a Turn that did not fail, are not this stage's.
    expect(buildLiveStage({ ...failed, turnFailures: { old: 'cli_failed' } }).failureReason).toBe(
      null,
    );
    expect(
      buildLiveStage(
        input({
          turn: turn(),
          messages: [message('turn-1', 0)],
          turnFailures: { 'turn-1': 'cli_failed' },
        }),
      ).failureReason,
    ).toBe(null);
  });

  it('says a persistent-mode Turn ended at its deadline only for the failed Turn on stage', () => {
    const failed = input({
      turn: turn({ status: 'failed', finishedAt: ms(9) }),
      messages: [message('turn-1', 0)],
    });
    expect(buildLiveStage(failed).deadlineReached).toBe(false);
    expect(buildLiveStage({ ...failed, deadlineTurns: new Set(['turn-1']) })).toMatchObject({
      phase: 'failed',
      deadlineReached: true,
    });
    // Another Turn's deadline is not this one's, and a Turn still at work has not reached its own.
    expect(buildLiveStage({ ...failed, deadlineTurns: new Set(['old']) }).deadlineReached).toBe(
      false,
    );
    expect(
      buildLiveStage(
        input({
          turn: turn(),
          messages: [message('turn-1', 0)],
          deadlineTurns: new Set(['turn-1']),
        }),
      ).deadlineReached,
    ).toBe(false);
    // The store holds no such history: the caller hands it in.
    const state = {
      tasks: [],
      turnByTask: { task: turn({ status: 'failed', finishedAt: ms(9) }) },
      messagesByTask: { task: [message('turn-1', 0)] },
      turnOutcomesByTask: {},
      interruptedTurnIdsByTask: {},
      canceledTurnIdsByTask: {},
      latestFailedTurnIdByTask: {},
      turnFailuresByTask: {},
      quietTurnByTask: {},
      commandsByTask: {},
      imagesByTask: {},
      fileChangesByTask: {},
      approvalsByTask: {},
      teamByTask: {},
    } as unknown as Parameters<typeof liveStageInput>[0];
    expect(buildLiveStage(liveStageInput(state, 'task')).deadlineReached).toBe(false);
    expect(buildLiveStage(liveStageInput(state, 'task', new Set(['turn-1']))).deadlineReached).toBe(
      true,
    );
  });

  it('keeps the exit code of a command as its record has it', () => {
    const stage = buildLiveStage(
      input({
        turn: turn(),
        messages: [message('turn-1', 0)],
        commands: [
          command('ok'),
          command('bad', { exitCode: 3, finishedAt: iso(4) }),
          command('lost', { state: 'failed', exitCode: null, finishedAt: iso(5) }),
        ],
      }),
    );
    expect(stage.artifacts.map(({ ok, exitCode }) => [ok, exitCode])).toEqual([
      [true, 0],
      [false, 3],
      [false, null],
    ]);
  });

  it('marks the silent lanes: the Leader from the Turn, a Worker from its own record', () => {
    const silent = input({
      turn: turn(),
      messages: [message('turn-1', 0)],
      quiet: { turnId: 'turn-1', sinceMs: ms(6) },
      team: team(
        [
          worker('a', { quietSinceMs: ms(4) }),
          worker('b'),
          worker('c', { state: 'done', quietSinceMs: ms(3) }),
        ],
        [execution('a'), execution('b'), execution('c', done(5))],
      ),
    });
    const stage = buildLiveStage(silent);
    expect(lane(stage, LEADER_LANE_ID)?.quietSince).toBe(ms(6));
    expect(lane(stage, 'a')?.quietSince).toBe(ms(4));
    expect(lane(stage, 'b')?.quietSince).toBe(null);
    // A lane that is no longer at work is not silent, whatever its row still carries.
    expect(lane(stage, 'c')?.quietSince).toBe(null);
    // The silence of another Turn is not this one's.
    expect(
      lane(
        buildLiveStage({ ...silent, quiet: { turnId: 'turn-0', sinceMs: ms(6) } }),
        LEADER_LANE_ID,
      )?.quietSince,
    ).toBe(null);
  });

  it('gives the outline the same phase, statuses, artifacts and counts as the full stage', () => {
    const full = input({
      turn: turn(),
      messages: [message('turn-1', 0)],
      commands: [command('ok'), command('bad', { exitCode: 1, finishedAt: iso(4) })],
      approvals: [approval('approval-1', '担当 a')],
      quiet: { turnId: 'turn-1', sinceMs: ms(6) },
      team: team(
        [
          worker('a', {
            activityLog: [{ kind: 'fileChange', label: '作成 src/a.ts', at: iso(4) }],
          }),
          worker('b', { state: 'done' }),
        ],
        [execution('a'), execution('b', done(5))],
        [activity(1, 'worker_reported', 'b', 5)],
      ),
    });
    const stage = buildLiveStage(full);
    const outline = buildLiveStage(full, true);
    expect(outline).toMatchObject({
      phase: stage.phase,
      startedAt: stage.startedAt,
      endedAt: stage.endedAt,
      counts: stage.counts,
      artifacts: stage.artifacts,
      approvals: stage.approvals,
    });
    expect(outline.lanes.map(({ id, status, quietSince }) => [id, status, quietSince])).toEqual(
      stage.lanes.map(({ id, status, quietSince }) => [id, status, quietSince]),
    );
    // What only the open stage shows is left unread.
    expect(stage.lanes.some(({ marks, latest }) => marks.length > 0 || latest !== null)).toBe(true);
    expect(outline.lanes.every(({ marks, latest }) => marks.length === 0 && latest === null)).toBe(
      true,
    );
  });
});
