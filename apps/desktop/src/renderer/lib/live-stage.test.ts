import {
  GOAL_AUTO_CONTINUE_REQUEST,
  RESUME_TURN_REQUEST,
  TEAM_AUTO_CONTINUE_REQUEST,
} from '@sprint-coder/contracts';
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
import {
  buildLiveStage,
  FOLLOW_UP_TEXT,
  liveStageInput,
  LEADER_LANE_ID,
  redoneWorkers,
  type LiveStageInput,
} from './live-stage';
import {
  redoneText,
  shortfallText,
  stageRedone,
  stageShortfall,
  stageSkyLight,
} from './live-stage-view';
import { finalReportText } from './worker-thread';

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
      ['file', 'R › a.ts', null, null],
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

  it('keeps the whole work when the app has the Leader go on, until the user asks again', () => {
    const wake = (turnId: string, minute: number) => ({
      ...message(turnId, minute),
      content: TEAM_AUTO_CONTINUE_REQUEST,
    });
    const detail = team(
      [worker('old', { state: 'done', createdAt: iso(-59) }), worker('a', { state: 'done' })],
      [
        execution('old', { ...done(-30), assignedAt: iso(-59), startedAt: iso(-58) }),
        execution('a', done(5)),
      ],
    );
    const messages = [message('turn-0', -60), message('turn-1', 0), wake('turn-2', 10)];
    const live = turn({ turnId: 'turn-3', startedAt: ms(20) });
    const going = buildLiveStage(
      input({
        messages: [...messages, wake('turn-3', 20)],
        turn: live,
        commands: [command('c')],
        team: detail,
      }),
    );
    expect(going.startedAt).toBe(ms(0));
    expect(going.phase).toBe('running');
    expect(going.lanes.map(({ id }) => id)).toEqual(['leader', 'a']);
    expect(going.artifacts).toHaveLength(1);
    const ended = buildLiveStage(
      input({
        messages: [...messages, wake('turn-3', 20)],
        turnOutcomes: new Map([['turn-3', 'failed']]),
        team: detail,
      }),
    );
    expect(ended.phase).toBe('failed');
    expect(ended.lanes.map(({ id }) => id)).toEqual(['leader', 'a']);
    const asked = buildLiveStage(
      input({ messages: [...messages, message('turn-3', 20)], turn: live, team: detail }),
    );
    expect(asked.lanes.map(({ id }) => id)).toEqual(['leader']);
  });

  it.each([
    ['a continuation towards a Goal', GOAL_AUTO_CONTINUE_REQUEST],
    ['a resume of work that ended early', RESUME_TURN_REQUEST],
  ])('goes on with the same work at %s', (_name, content) => {
    const detail = team([worker('a', { state: 'done' })], [execution('a', done(5))]);
    const messages = [
      message('turn-0', -60),
      message('turn-1', 0),
      { ...message('turn-2', 20), content },
    ];
    const live = turn({ turnId: 'turn-2', startedAt: ms(20) });
    const going = buildLiveStage(input({ messages, turn: live, team: detail }));
    // The Worker that finished stays, and the work still begins where it was asked for.
    expect(going.startedAt).toBe(ms(0));
    expect(going.lanes.map(({ id }) => id)).toEqual(['leader', 'a']);
    expect(lane(going, 'a')?.status).toBe('completed');
    // Only the app's own Turn after the Workers' work is said to be going over their results.
    expect(going.followUp).toBe(false);
    // The same words with more added are a person's new request.
    const asked = buildLiveStage(
      input({
        messages: [
          ...messages.slice(0, 2),
          { ...message('turn-2', 20), content: `${content}\n色も` },
        ],
        turn: live,
        team: detail,
      }),
    );
    expect(asked.startedAt).toBe(ms(20));
    expect(asked.lanes.map(({ id }) => id)).toEqual(['leader']);
  });

  it('says the Leader goes over the results only in the live Turn the app began for that', () => {
    const wake = { ...message('turn-2', 20), content: TEAM_AUTO_CONTINUE_REQUEST };
    const detail = team([worker('a', { state: 'done' })], [execution('a', done(5))]);
    const messages = [message('turn-1', 0), wake];
    const live = turn({ turnId: 'turn-2', startedAt: ms(20) });
    const going = buildLiveStage(input({ messages, turn: live, team: detail }));
    expect(going.followUp).toBe(true);
    // Its own box says so, in place of a word that fits any Turn.
    expect(lane(going, LEADER_LANE_ID)?.latest).toBe(FOLLOW_UP_TEXT);
    expect(FOLLOW_UP_TEXT).toBe('担当の結果を受けて、続きを進めています');
    // An approval of its own still comes first: it waits for the person.
    expect(
      lane(
        buildLiveStage(input({ messages, turn: live, team: detail, approvals: [approval('a')] })),
        LEADER_LANE_ID,
      )?.latest,
    ).toBe('承認を待っています');
    // Over, it is no longer going on; and a Turn a person asked for never is one.
    expect(
      buildLiveStage(
        input({
          messages,
          turn: { ...live, status: 'completed', finishedAt: ms(22) },
          team: detail,
        }),
      ).followUp,
    ).toBe(false);
    expect(
      buildLiveStage(input({ messages: [message('turn-1', 0)], turn: turn(), team: detail }))
        .followUp,
    ).toBe(false);
  });

  it('does not say a Leader that waits for an approval is working', () => {
    const stage = buildLiveStage(
      input({
        // The Turn's own stage has not caught up with the approval that is open.
        turn: turn({ stage: 'executing' }),
        messages: [message('turn-1', 0)],
        approvals: [approval('a')],
        team: team([worker('w')], [execution('w')]),
      }),
    );
    expect(lane(stage, LEADER_LANE_ID)).toMatchObject({
      status: 'waiting',
      latest: '承認を待っています',
    });
  });

  describe('a planned job behind one that ended without completing', () => {
    const finished = turn({ status: 'completed', finishedAt: ms(9) });
    const idle = { state: 'queued', startedAt: null } as const;
    const plan = (
      mode: 'graph' | 'sequential',
      first: Partial<TeamExecutionSummary>,
      after: Record<string, string[]> = { b: ['execution-a'], c: ['b'] },
    ): TeamDetail => {
      const jobs = [
        execution('a', first),
        execution('b', { ...idle, id: 'b' }),
        execution('c', { ...idle, id: 'c' }),
      ];
      return {
        ...team(
          [
            worker('a', { state: first.state === 'failed' ? 'failed' : 'ready' }),
            worker('b', { state: 'ready' }),
            worker('c', { state: 'ready' }),
          ],
          jobs,
        ),
        missions: [
          {
            id: 'mission',
            mode,
            state: 'running',
            currentStepOrdinal: 1,
            steps: jobs.map((job, index) => ({
              executionId: job.id,
              workerId: job.assigneeAgentId,
              ordinal: index + 1,
              state: job.state,
              ...(mode === 'graph'
                ? {
                    graph: {
                      key: job.id,
                      dependsOn: after[job.id] ?? [],
                      stepResumePending: false,
                    },
                  }
                : {}),
            })),
          },
        ] as unknown as TeamDetail['missions'],
      };
    };
    const failed = { state: 'failed', completedAt: iso(6) } as const;
    const canceled = { state: 'canceled', completedAt: iso(6) } as const;

    it.each([
      ['graph', failed],
      ['graph', canceled],
      ['sequential', failed],
      ['sequential', canceled],
    ] as const)('is not work going on: a %s plan begins nothing behind it (%o)', (mode, end) => {
      const stage = buildLiveStage(input({ turn: finished, team: plan(mode, end) }));
      // Not `waiting`: nothing here moves on by itself. The Leader's end is how the work stands,
      // and the Worker that fell short is counted.
      expect(stage.phase).toBe('completed');
      expect(lane(stage, 'b')).toMatchObject({ status: 'waiting', endedAt: null, blocked: true });
      expect(lane(stage, 'c')).toMatchObject({ status: 'waiting', endedAt: null, blocked: true });
      expect(lane(stage, 'a')?.status).toBe(end.state === 'failed' ? 'failed' : 'stopped');
      expect(lane(stage, 'a')?.blocked).toBeUndefined();
    });

    it.each([
      ['its own earlier step', 'a', failed],
      ['its own earlier step', 'a', canceled],
      ["another Worker's step, done over by that Worker", 'b', failed],
      ["another Worker's step, done over by that Worker", 'b', canceled],
    ] as const)('is not complete work behind %s (%s, %o)', (_name, owner, end) => {
      const detail = plan('graph', end, { b: ['execution-a'] });
      const second = { ...detail.executions[1]!, assigneeAgentId: owner };
      const redone =
        owner === 'b' ? [execution('a', { ...done(8), id: 'again', updatedAt: iso(8) })] : [];
      const stage = buildLiveStage(
        input({
          turn: finished,
          team: {
            ...detail,
            // Main puts a Worker whose step was canceled back to waiting: nobody has failed.
            workers: detail.workers
              .filter(({ id }) => id === 'lead' || id === 'a' || id === owner)
              .map((item) => (item.id === 'lead' ? item : { ...item, state: 'waiting' })),
            executions: [detail.executions[0]!, second, ...redone],
            missions: detail.missions.map((mission) => ({
              ...mission,
              steps: mission.steps.slice(0, 2),
            })),
          },
        }),
      );
      expect(stage.phase).toBe('completed');
      expect(stageShortfall(stage)).toMatchObject({ failed: 0, stopped: 0, blocked: 1 });
      expect(shortfallText(stageShortfall(stage)!)).toBe('始められなかった担当 1');
      expect(stageSkyLight(stage)).toMatchObject({ sun: 0 });
      expect(stageSkyLight(stage).light).toBeLessThan(1);
    });

    it.each([
      ['graph', failed],
      ['graph', canceled],
      ['sequential', canceled],
    ] as const)('leaves the next request alone: a %s plan of an earlier one (%o)', (mode, end) => {
      const detail = plan(mode, end);
      const messages = [message('turn-1', 0), message('turn-2', 20)];
      const next = turn({
        turnId: 'turn-2',
        startedAt: ms(20),
        status: 'completed',
        finishedAt: ms(30),
      });
      const stage = buildLiveStage(input({ messages, turn: next, team: detail }));
      expect(stage).toMatchObject({ phase: 'completed', startedAt: ms(20) });
      expect(stage.lanes.map(({ id }) => id)).toEqual(['leader']);
      expect(stage.counts.assignments).toBe(0);
      expect(stageShortfall(stage)).toBeNull();
      // A Worker of that plan with work of this request is judged by this work alone.
      const reused = buildLiveStage(
        input({
          messages,
          turn: next,
          team: {
            ...detail,
            executions: [
              ...detail.executions,
              execution('b', { ...done(25), id: 'new', assignedAt: iso(21), startedAt: iso(22) }),
            ],
          },
        }),
      );
      expect(reused.lanes.map(({ id }) => id)).toEqual(['leader', 'b']);
      expect(lane(reused, 'b')).toMatchObject({ status: 'completed', startedAt: ms(22) });
      expect(stageShortfall(reused)).toBeNull();
    });

    it.each([TEAM_AUTO_CONTINUE_REQUEST, GOAL_AUTO_CONTINUE_REQUEST, RESUME_TURN_REQUEST])(
      'is still part of the work when it goes on: %s',
      (content) => {
        const stage = buildLiveStage(
          input({
            messages: [message('turn-1', 0), { ...message('turn-2', 20), content }],
            turn: turn({
              turnId: 'turn-2',
              startedAt: ms(20),
              status: 'completed',
              finishedAt: ms(30),
            }),
            team: plan('graph', canceled),
          }),
        );
        expect(stage.startedAt).toBe(ms(0));
        expect(stageShortfall(stage)).toMatchObject({ stopped: 1, blocked: 2 });
      },
    );

    it('is still part of the work while another job of its plan goes on into the next request', () => {
      const detail = plan('graph', canceled, { b: ['execution-a'] });
      const stage = buildLiveStage(
        input({
          messages: [message('turn-1', 0), message('turn-2', 20)],
          turn: turn({ turnId: 'turn-2', startedAt: ms(20) }),
          team: {
            ...detail,
            executions: detail.executions.map((item) =>
              item.id === 'c' ? { ...item, state: 'running', startedAt: iso(3) } : item,
            ),
          },
        }),
      );
      expect(stage.startedAt).toBe(ms(0));
      expect(stage.lanes.map(({ id }) => id)).toEqual(['leader', 'a', 'b', 'c']);
      expect(lane(stage, 'b')?.blocked).toBe(true);
      expect(lane(stage, 'c')?.status).toBe('running');
    });

    it('does not count a Worker as finished that still has a job it cannot begin', () => {
      const detail = plan('graph', failed);
      const stage = buildLiveStage(
        input({
          turn: finished,
          team: {
            ...detail,
            workers: detail.workers.map((item) =>
              item.id === 'b' ? { ...item, state: 'done' } : item,
            ),
            executions: [...detail.executions, execution('b', { ...done(4), id: 'earlier' })],
          },
        }),
      );
      expect(lane(stage, 'b')).toMatchObject({ status: 'waiting', endedAt: null, blocked: true });
      expect(stageShortfall(stage)).toMatchObject({ failed: 1, blocked: 2 });
    });

    it('still waits for what the plan can begin', () => {
      // The one before it completed, or it waits for nothing that ended badly.
      expect(buildLiveStage(input({ turn: finished, team: plan('graph', done(6)) })).phase).toBe(
        'waiting',
      );
      expect(
        buildLiveStage(input({ turn: finished, team: plan('graph', failed, { c: ['b'] }) })).phase,
      ).toBe('waiting');
      for (const first of [done(6), { state: 'waiting_resume' } as const]) {
        const stage = buildLiveStage(input({ turn: finished, team: plan('graph', first) }));
        expect(lane(stage, 'b')?.blocked).toBeUndefined();
      }
      // A job that is only parked can be resumed: that is said as a pause, not as an end.
      expect(
        buildLiveStage(input({ turn: finished, team: plan('graph', { state: 'waiting_resume' }) }))
          .phase,
      ).toBe('paused');
    });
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

  it('calls work held by the limit of the whole Team paused, but not work waiting for its turn', () => {
    const finished = turn({ status: 'completed', finishedAt: ms(9) });
    const phase = (queueReason: TeamExecutionSummary['queueReason']) =>
      buildLiveStage(
        input({
          turn: finished,
          team: team(
            [worker('w', { state: 'ready' })],
            [execution('w', { state: 'queued', queueReason })],
          ),
        }),
      ).phase;
    expect(phase('budget')).toBe('paused');
    expect(phase(null)).toBe('waiting');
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
      isolation: {
        phase: 'integrating',
        repositories: [],
        roots: [],
      } as unknown as TeamExecutionSummary['isolation'],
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

  describe('work behind a step that is parked for a person', () => {
    const finished = turn({ status: 'completed', finishedAt: ms(9) });
    const parked = execution('a', { state: 'waiting_resume' });
    const next = execution('b', { state: 'assigned', queuedAt: null, startedAt: null });
    const workers = [worker('a', { state: 'waiting' }), worker('b', { state: 'ready' })];
    type Step = { execution: TeamExecutionSummary; dependsOn?: string[]; pending?: boolean };
    const planned = (
      mode: 'sequential' | 'graph',
      steps: Step[],
      extra: { workers?: WorkerSummary[]; executions?: TeamExecutionSummary[] } = {},
      state = mode === 'sequential' ? 'waiting_resume' : 'running',
    ): TeamDetail => ({
      ...team(extra.workers ?? workers, [
        ...steps.map((step) => step.execution),
        ...(extra.executions ?? []),
      ]),
      missions: [
        {
          id: 'mission',
          mode,
          state,
          currentStepOrdinal: 1,
          steps: steps.map(({ execution: item, dependsOn, pending }, index) => ({
            executionId: item.id,
            workerId: item.assigneeAgentId,
            ordinal: index + 1,
            state: item.state,
            ...(mode === 'graph'
              ? { graph: { key: item.id, dependsOn, stepResumePending: pending ?? false } }
              : {}),
          })),
        },
      ] as unknown as TeamDetail['missions'],
    });
    const phaseOf = (detail: TeamDetail) =>
      buildLiveStage(input({ turn: finished, team: detail })).phase;

    it('is not going on: nothing after the parked step of a sequence can begin', () => {
      const stage = buildLiveStage(
        input({
          turn: finished,
          team: planned('sequential', [{ execution: parked }, { execution: next }]),
        }),
      );
      expect(stage).toMatchObject({ phase: 'paused', endedAt: null });
      expect(lane(stage, 'b')).toMatchObject({ status: 'waiting', endedAt: null });
      // Resumed: the sequence moves by itself again.
      expect(
        phaseOf(planned('sequential', [{ execution: parked }, { execution: next }], {}, 'running')),
      ).toBe('waiting');
    });

    it('is paused when the limit of the whole Team holds a sequence that still runs', () => {
      const held = execution('a', { state: 'queued', queueReason: 'budget', startedAt: null });
      const steps = [{ execution: held }, { execution: next }];
      expect(phaseOf(planned('sequential', steps, {}, 'running'))).toBe('paused');
    });

    it('is paused also when one Worker holds the parked step and a later one', () => {
      const later = execution('a', {
        ...next,
        id: 'later',
        assigneeAgentId: 'a',
        updatedAt: iso(8),
      });
      const stage = buildLiveStage(
        input({
          turn: finished,
          team: planned('sequential', [{ execution: parked }, { execution: later }], {
            workers: [workers[0]!],
          }),
        }),
      );
      expect(stage.phase).toBe('paused');
      expect(lane(stage, 'a')?.status).toBe('paused');
    });

    it('follows what each step of a graph waits for, and no more', () => {
      const last = { ...next, id: 'last', assigneeAgentId: 'c', state: 'queued' as const };
      const three = [...workers, worker('c', { state: 'ready' })];
      const graph = (after: string[] | undefined, pending = false) =>
        planned(
          'graph',
          [
            { execution: parked, pending },
            { execution: next, dependsOn: [parked.id] },
            { execution: last, ...(after === undefined ? {} : { dependsOn: after }) },
          ],
          { workers: three },
        );
      expect(phaseOf(graph([next.id]))).toBe('paused');
      // A step that waits for none of it can still begin, and so can one whose plan is not told.
      expect(phaseOf(graph([]))).toBe('waiting');
      expect(phaseOf(graph(undefined))).toBe('waiting');
      expect(phaseOf(graph([next.id], true))).toBe('waiting');
    });

    it('does not hide other work that goes on', () => {
      const steps = [{ execution: parked }, { execution: next }];
      const other = (state: TeamExecutionSummary['state'], id = 'c') =>
        planned('sequential', steps, {
          workers: id === 'c' ? [...workers, worker('c', { state: 'ready' })] : workers,
          executions: [execution(id, { id: 'other', state })],
        });
      expect(phaseOf(other('running'))).toBe('running');
      expect(phaseOf(other('queued'))).toBe('waiting');
      // Also when the Worker it is handed to holds a step behind the parked one.
      expect(phaseOf(other('queued', 'b'))).toBe('waiting');
    });

    it('joins the stage without stretching it', () => {
      const stage = buildLiveStage(
        input({
          turn: turn({ turnId: 'turn-2', startedAt: ms(60) }),
          messages: [message('turn-1', 0), message('turn-2', 60)],
          team: planned('sequential', [{ execution: parked }, { execution: next }]),
        }),
      );
      expect(stage.startedAt).toBe(ms(60));
      expect(stage.lanes.map(({ id }) => id)).toEqual(['leader', 'a', 'b']);
    });
  });

  describe('what the Leader asked a Worker directly', () => {
    const finished = turn({ status: 'completed', finishedAt: ms(9) });
    const direct = (seq: number, from: string, to: string, content: string, minute: number) =>
      ({
        id: `direct-${seq}`,
        teamId: 'team',
        sourceAgentId: from,
        targetAgentId: to,
        sourceKind: from === 'lead' ? 'leader' : 'worker',
        targetKind: to === 'lead' ? 'leader' : 'worker',
        seq,
        state: 'delivered',
        content,
        executionId: null,
        attemptId: null,
        deliveryState: null,
        attempt: 1,
        createdAt: iso(minute),
        updatedAt: iso(minute),
      }) satisfies TeamDetail['messages'][number];
    const answer = (status: string, minute: number) =>
      direct(
        2,
        'w',
        'lead',
        JSON.stringify({
          status,
          summary: '読みました',
          artifacts: [],
          verification: [],
          risks: [],
        }),
        minute,
      );
    const asked = direct(1, 'lead', 'w', '教えてください', 3);
    const build = (
      state: WorkerSummary['state'],
      messages: TeamDetail['messages'],
      executions: TeamExecutionSummary[] = [],
      overrides: Partial<WorkerSummary> = {},
    ) =>
      buildLiveStage(
        input({
          turn: finished,
          team: {
            ...team([worker('w', { state, createdAt: iso(-60), ...overrides })], executions),
            messages,
          },
        }),
      );

    it.each([
      ['done', 'succeeded', 'completed'],
      ['failed', 'failed', 'failed'],
      // Dismissed after it answered: it still answered.
      ['stopped', 'succeeded', 'completed'],
    ] as const)('keeps a Worker hired earlier: %s after %s is %s', (state, status, expected) => {
      const stage = build(state, [asked, answer(status, 12)]);
      expect(lane(stage, 'w')).toMatchObject({
        status: expected,
        startedAt: ms(3),
        endedAt: ms(12),
      });
      expect(stage.counts[expected]).toBe(expected === 'completed' ? 2 : 1);
      // The Worker outlived the Leader's Turn, and its answer is on record.
      expect(stage).toMatchObject({ phase: 'completed', endedAt: ms(12) });
    });

    it('keeps a Worker that failed without an answer, or answers in a later Turn', () => {
      expect(lane(build('failed', [asked]), 'w')).toMatchObject({
        status: 'failed',
        endedAt: null,
      });
      const early = direct(1, 'lead', 'w', '教えてください', -5);
      expect(lane(build('done', [early, answer('succeeded', 4)]), 'w')?.status).toBe('completed');
      // Asked and answered before the present work: none of its business.
      expect(lane(build('done', [early, answer('succeeded', -2)]), 'w')).toBeUndefined();
    });

    it('tells an answer that did part of it from a failure and from a whole one', () => {
      // Main keeps no more than done or failed for the Worker; the answer itself says which.
      const stage = build('failed', [asked, answer('partial', 12)]);
      expect(lane(stage, 'w')).toMatchObject({ status: 'completed', partial: true });
      expect(stage.counts.failed).toBe(0);
      expect(lane(build('done', [asked, answer('succeeded', 12)]), 'w')).not.toHaveProperty(
        'partial',
      );
    });

    it('lets a job handed out after the answer speak for the Worker', () => {
      const later = execution('w', {
        assignedAt: iso(14),
        startedAt: iso(15),
        state: 'failed',
        completedAt: iso(20),
      });
      const stage = build('failed', [asked, answer('partial', 12)], [later]);
      expect(lane(stage, 'w')).toMatchObject({ status: 'failed', endedAt: ms(20) });
      expect(lane(stage, 'w')).not.toHaveProperty('partial');
    });

    it('gives no end to work whose end is not on record', () => {
      // No execution and no answer: the Leader's earlier end would pass for the whole work's.
      const lost = buildLiveStage(
        input({ turn: finished, team: team([worker('w', { state: 'done' })], []) }),
      );
      expect(lost).toMatchObject({ phase: 'completed', endedAt: null });
      expect(lane(lost, LEADER_LANE_ID)?.endedAt).toBe(ms(9));
      // The end of the job before it is not the end of an unanswered request.
      const before = execution('w', { ...done(2), startedAt: iso(1) });
      const open = build('failed', [asked], [before]);
      expect(lane(open, 'w')).toMatchObject({ status: 'failed', endedAt: null });
      expect(open.endedAt).toBeNull();
      const lifecycle = { lastResumedAt: null, stoppedAt: iso(11) };
      expect(build('stopped', [asked], [before], { lifecycle })).toMatchObject({
        endedAt: ms(11),
      });
      // A Worker that merely stands by has no end to wait for.
      expect(build('ready', [], [], { createdAt: iso(1) }).endedAt).toBe(ms(9));
    });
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
      ['src/a.ts', 'log', ms(4)],
      ['src/b.ts', 'log', ms(5)],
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

describe('the changed files', () => {
  type Change = LiveStageInput['fileChanges'][number]['changes'][number];
  const change = (path: string, kind: Change['kind'], root = 'R'): Change => ({
    rootId: root,
    rootLabel: root,
    path,
    kind,
  });
  const solo = (...steps: Change[][]) =>
    buildLiveStage(
      input({
        turn: turn(),
        fileChanges: steps.map((changes, seq) => ({ seq, turnId: 'turn-1', changes })),
      }),
    );
  const named = (stage: ReturnType<typeof buildLiveStage>) =>
    stage.artifacts
      .filter(({ kind }) => kind === 'file')
      .map(({ label, deleted }) => (deleted ? `削除 ${label}` : label));
  const isolation = (
    roots: { label: string; sourcePath: string; ordinal: number }[],
    changed: Record<number, string[]>,
  ) =>
    ({
      phase: 'completed',
      resumeKind: null,
      repositories: Object.entries(changed).map(([ordinal, changedFiles]) => ({
        ordinal: Number(ordinal),
        repoPath: `C:\\repo${ordinal}`,
        worktreePath: `C:\\t${ordinal}`,
        baseHead: 'a'.repeat(40),
        workerHead: null,
        integratedHead: null,
        state: 'integrated',
        changedFiles,
      })),
      roots: roots.map(({ label, sourcePath, ordinal }, index) => ({
        rootId: `root-${index}`,
        rootLabel: label,
        role: index === 0 ? 'primary' : 'secondary',
        repositoryOrdinal: ordinal,
        sourcePath,
        isolatedPath: 'C:\\t',
        identity: 'i',
        mutationKey: 'm',
        isolatedIdentity: null,
        isolatedMutationKey: null,
      })),
      reason: null,
    }) as unknown as TeamExecutionSummary['isolation'];
  const log = (...labels: string[]) => ({
    activityLog: labels.map((label, index) => ({
      kind: 'fileChange' as const,
      label,
      at: iso(3 + index),
    })),
  });
  const byWorker = (
    labels: string[],
    execute: Partial<TeamExecutionSummary> = {},
  ): ReturnType<typeof buildLiveStage> =>
    buildLiveStage(
      input({
        turn: turn(),
        team: team([worker('w', log(...labels))], [execution('w', execute)]),
      }),
    );

  it('counts the removal of a file that was there before, as the conversation does', () => {
    const stage = solo([change('old.ts', 'delete')]);
    expect(named(stage)).toEqual(['削除 R › old.ts']);
    expect(stage.counts.files).toBe(1);
    // Changed first, then removed: one file, gone.
    expect(named(solo([change('old.ts', 'update')], [change('old.ts', 'delete')]))).toEqual([
      '削除 R › old.ts',
    ]);
    // Removed and written again: it is there.
    expect(named(solo([change('old.ts', 'delete')], [change('old.ts', 'add')]))).toEqual([
      'R › old.ts',
    ]);
    // ... and removed after all.
    expect(
      named(
        solo([change('old.ts', 'delete')], [change('old.ts', 'add')], [change('old.ts', 'delete')]),
      ),
    ).toEqual(['削除 R › old.ts']);
  });

  it('has nothing to tell of a file this work both made and removed', () => {
    const made = [change('tmp.ts', 'add'), change('tmp.ts', 'update')];
    expect(named(solo(made, [change('tmp.ts', 'delete')]))).toEqual([]);
    expect(named(solo(made, [change('tmp.ts', 'delete')], [change('tmp.ts', 'add')]))).toEqual([
      'R › tmp.ts',
    ]);
    expect(byWorker(['作成 tmp.ts', '編集 tmp.ts', '削除 tmp.ts'])).toMatchObject({
      artifacts: [],
      unnamedFiles: [],
      counts: { files: 0 },
    });
  });

  it('tells apart the same name in two folders, and only there keeps both', () => {
    expect(
      named(solo([change('src/index.ts', 'update', 'web'), change('src/index.ts', 'add', 'api')])),
    ).toEqual(['web › src/index.ts', 'api › src/index.ts']);
    const roots = [
      { label: 'app', sourcePath: 'C:\\repo1\\packages\\web', ordinal: 1 },
      { label: 'app', sourcePath: 'C:\\repo2', ordinal: 2 },
    ];
    const collected = byWorker([], {
      ...done(8),
      isolation: isolation(roots, { 1: ['packages/web/a.ts', 'README.md'], 2: ['a.ts'] }),
    });
    // Two folders of one name are numbered, as Main numbers them for the conversation.
    expect(named(collected)).toEqual(['app [01] › a.ts', 'README.md', 'app [02] › a.ts']);
    // The log of a Worker with one folder can only mean that one.
    const one = isolation([roots[1]!], { 2: [] });
    expect(named(byWorker(['編集 a.ts'], { isolation: one }))).toEqual(['app › a.ts']);
    // With two, the same name twice can be two files: neither is said to be gone.
    const two = byWorker(['作成 a.ts', '削除 a.ts'], { isolation: isolation(roots, { 1: [] }) });
    expect(named(two)).toEqual(['a.ts']);
    expect(two.unnamedFiles).toEqual([{ by: 'w', count: 0, atLeast: true }]);
  });

  it('says which file of a collected result is gone, where the log says so for certain', () => {
    const result = (labels: string[]) =>
      named(
        byWorker(labels, {
          ...done(8),
          isolation: isolation([{ label: 'app', sourcePath: 'C:\\repo1', ordinal: 1 }], {
            1: ['a.ts', 'old.ts'],
          }),
        }),
      );
    expect(result(['編集 a.ts', '削除 old.ts'])).toEqual(['app › a.ts', '削除 app › old.ts']);
    expect(result(['削除 old.ts', '作成 old.ts'])).toEqual(['app › a.ts', 'app › old.ts']);
    // A later step may have written it again without naming it.
    expect(result(['削除 old.ts', '編集 a.ts ほか1件'])).toEqual(['app › a.ts', 'app › old.ts']);
  });

  it('counts once a file the Leader and a Worker changed in one of several folders', () => {
    const roots = [
      { label: 'web', sourcePath: 'C:\\repo1', ordinal: 1 },
      { label: 'api', sourcePath: 'C:\\repo2', ordinal: 2 },
    ];
    const stage = buildLiveStage(
      input({
        turn: turn(),
        // Main numbers the Leader's folder labels the same way when there are several.
        fileChanges: [
          { seq: 1, turnId: 'turn-1', changes: [change('src/app.ts', 'update', 'web [01]')] },
        ],
        team: team(
          [worker('w')],
          [execution('w', { ...done(8), isolation: isolation(roots, { 1: ['src/app.ts'] }) })],
        ),
      }),
    );
    expect(stage.counts.files).toBe(1);
  });

  it('names the first file of a step once, and counts the rest without inventing names', () => {
    const one = byWorker(['作成 a.ts ほか2件']);
    expect(named(one)).toEqual(['a.ts']);
    expect(one.unnamedFiles).toEqual([{ by: 'w', count: 2, atLeast: false }]);
    expect(one.counts.files).toBe(3);

    const again = byWorker(['作成 a.ts ほか2件', '編集 a.ts']);
    expect(named(again)).toEqual(['a.ts']);
    expect(again.counts.files).toBe(3);

    // b.ts may be one of the two: three is certain, four is possible.
    const more = byWorker(['作成 a.ts ほか2件', '編集 b.ts']);
    expect(named(more)).toEqual(['a.ts', 'b.ts']);
    expect(more.unnamedFiles).toEqual([{ by: 'w', count: 1, atLeast: true }]);
    expect(more.counts.files).toBe(3);

    // Two counted steps can count the same files: only the names are certain.
    const twice = byWorker(['作成 a.ts ほか2件', '編集 b.ts ほか1件']);
    expect(twice.unnamedFiles).toEqual([{ by: 'w', count: 0, atLeast: true }]);
    expect(twice.counts.files).toBe(2);

    // A name that only looks like a count keeps it.
    expect(named(byWorker(['編集 a ほか2件.ts']))).toEqual(['a ほか2件.ts']);
    // Nothing the log does not name is made up once the result is there.
    const collected = byWorker(['作成 a.ts ほか2件'], {
      ...done(8),
      isolation: isolation([{ label: 'app', sourcePath: 'C:\\repo1', ordinal: 1 }], {
        1: ['a.ts', 'b.ts', 'c.ts'],
      }),
    });
    expect(collected).toMatchObject({ unnamedFiles: [], counts: { files: 3 } });
  });

  describe('a Worker with a collected job and one that is not collected yet', () => {
    const app = [{ label: 'app', sourcePath: 'C:\\repo1', ordinal: 1 }];
    const first = (changed: string[], overrides: Partial<TeamExecutionSummary> = {}) =>
      execution('w', {
        id: 'first',
        accessMode: 'workspace-write',
        ...done(8),
        isolation: isolation(app, { 1: changed }),
        ...overrides,
      });
    const second = (overrides: Partial<TeamExecutionSummary> = {}) =>
      execution('w', {
        id: 'second',
        accessMode: 'workspace-write',
        assignedAt: iso(9),
        queuedAt: iso(9),
        startedAt: iso(10),
        updatedAt: iso(10),
        ...overrides,
      });
    const changedAt = (minute: number, label: string) => ({
      kind: 'fileChange' as const,
      label,
      at: iso(minute),
    });
    const both = (
      activityLog: NonNullable<WorkerSummary['activityLog']>,
      jobs: TeamExecutionSummary[],
    ) => buildLiveStage(input({ turn: turn(), team: team([worker('w', { activityLog })], jobs) }));

    it('reads each job by its own record, and shows the files of both', () => {
      const stage = both(
        [changedAt(4, '編集 a.ts'), changedAt(5, '作成 b.ts'), changedAt(12, '作成 c.ts')],
        [first(['a.ts', 'b.ts']), second()],
      );
      expect(named(stage)).toEqual(['app › a.ts', 'app › b.ts', 'app › c.ts']);
      expect(stage).toMatchObject({ unnamedFiles: [], counts: { files: 3 } });
      expect(stage.artifacts.every(({ by }) => by === 'w')).toBe(true);
    });

    it('keeps out of what arrived what only the log of a stopped, set aside job tells', () => {
      const empty = isolation(app, { 1: [] })!;
      const setAside = {
        ...empty,
        phase: 'quarantined',
        repositories: empty.repositories.map((repository) => ({
          ...repository,
          state: 'quarantined' as const,
        })),
      } as TeamExecutionSummary['isolation'];
      const stage = both(
        [changedAt(4, '編集 a.ts'), changedAt(12, '作成 c.ts ほか2件')],
        [first(['a.ts']), second({ state: 'canceled', completedAt: iso(13), isolation: setAside })],
      );
      expect(stage.artifacts.map(({ label, unmerged }) => [label, unmerged === true])).toEqual([
        ['app › a.ts', false],
        ['app › c.ts', true],
      ]);
      expect(stage.unnamedFiles).toEqual([{ by: 'w', count: 1, atLeast: true, unmerged: true }]);
      expect(stage.counts).toMatchObject({ files: 1, filesUnmerged: 2 });
    });

    it('does not list a file twice that both jobs changed', () => {
      const stage = both(
        [changedAt(4, '編集 a.ts'), changedAt(12, '編集 a.ts'), changedAt(13, '作成 c.ts')],
        [first(['a.ts']), second()],
      );
      expect(named(stage)).toEqual(['app › a.ts', 'app › c.ts']);
      expect(stage.counts.files).toBe(2);
    });

    it('does not count a collected file again that a later step may have changed unnamed', () => {
      const count = (label: string, listed = ['a.ts', 'b.ts']) => {
        const { counts, unnamedFiles } = both([changedAt(12, label)], [first(listed), second()]);
        return [counts.files, unnamedFiles];
      };
      // The one it does not name can be b.ts: two are certain, three are possible.
      expect(count('編集 a.ts ほか1件')).toEqual([2, [{ by: 'w', count: 0, atLeast: true }]]);
      expect(count('作成 c.ts ほか1件')).toEqual([3, [{ by: 'w', count: 0, atLeast: true }]]);
      // Four at once are two more than the two there are, at the least.
      expect(count('編集 a.ts ほか3件')).toEqual([4, [{ by: 'w', count: 2, atLeast: true }]]);
      // The only collected file is the one it names: the other one is certain, and is all.
      expect(count('編集 a.ts ほか1件', ['a.ts'])).toEqual([
        2,
        [{ by: 'w', count: 1, atLeast: false }],
      ]);
    });

    it('takes the same name in two folders for the two files it can be', () => {
      const two = [...app, { label: 'lib', sourcePath: 'C:\\repo2', ordinal: 2 }];
      const stage = both(
        [changedAt(12, '編集 a.ts ほか1件')],
        [first([], { isolation: isolation(two, { 1: ['a.ts'], 2: ['a.ts'] }) }), second()],
      );
      expect(stage.counts.files).toBe(2);
      expect(stage.unnamedFiles).toEqual([{ by: 'w', count: 0, atLeast: true }]);
    });

    it('keeps the counts of the job that is not collected, and only those', () => {
      // The first job's own step counted two more: its collected result names them all.
      const stage = both(
        [changedAt(4, '編集 a.ts ほか2件'), changedAt(12, '作成 d.ts ほか5件')],
        [first(['a.ts', 'b.ts', 'c.ts']), second()],
      );
      expect(named(stage)).toEqual(['app › a.ts', 'app › b.ts', 'app › c.ts', 'app › d.ts']);
      // Of the five more, three can be the collected ones.
      expect(stage.unnamedFiles).toEqual([{ by: 'w', count: 2, atLeast: true }]);
      expect(stage.counts.files).toBe(6);
    });

    it('says there may be more where the records cannot tell the jobs apart', () => {
      const more = [{ by: 'w', count: 0, atLeast: true }];
      // The collected job has no recorded start: which job a step of the log belongs to is unknown.
      const undated = both(
        [changedAt(4, '編集 a.ts'), changedAt(12, '作成 c.ts')],
        [first(['a.ts'], { startedAt: null }), second()],
      );
      expect(named(undated)).toEqual(['app › a.ts']);
      expect(undated.unnamedFiles).toEqual(more);
      // The log is full: steps of the job that is not collected may have left it.
      const full = both(
        [
          ...Array.from({ length: 29 }, (_, index) => ({
            kind: 'activity' as const,
            label: `src/${index}.ts を読む`,
            at: iso(10 + index / 100),
          })),
          changedAt(12, '作成 c.ts'),
        ],
        [first(['a.ts']), second()],
      );
      expect(named(full)).toEqual(['app › a.ts', 'app › c.ts']);
      expect(full.unnamedFiles).toEqual(more);
      // With two folders the same path can be two files: it is not listed twice, nor ruled out.
      const two = [...app, { label: 'lib', sourcePath: 'C:\\repo2', ordinal: 2 }];
      const folders = both(
        [changedAt(12, '編集 a.ts')],
        [first([], { isolation: isolation(two, { 1: ['a.ts'], 2: [] }) }), second()],
      );
      expect(named(folders)).toEqual(['app [01] › a.ts']);
      expect(folders.unnamedFiles).toEqual(more);
    });

    it('adds nothing when every job is collected, as before', () => {
      const stage = both(
        [changedAt(4, '編集 a.ts'), changedAt(12, '作成 zzz.ts')],
        [first(['a.ts']), second({ ...done(14), isolation: isolation(app, { 1: ['c.ts'] }) })],
      );
      expect(named(stage)).toEqual(['app › a.ts', 'app › c.ts']);
      expect(stage.unnamedFiles).toEqual([]);
    });
  });

  it('says there may be more files once the log has let go of its first entries', () => {
    const steps = (count: number, label = (index: number) => `src/${index}.ts を読む`) =>
      Array.from({ length: count }, (_, index) => ({
        kind: 'activity' as const,
        label: label(index),
        at: iso(3 + index / 10),
      }));
    const stage = (
      activityLog: NonNullable<WorkerSummary['activityLog']>,
      accessMode: TeamExecutionSummary['accessMode'],
    ) =>
      buildLiveStage(
        input({
          turn: turn(),
          team: team([worker('w', { activityLog })], [execution('w', { accessMode })]),
        }),
      );
    const more = [{ by: 'w', count: 0, atLeast: true }];
    // Main keeps the newest 30: the files changed before them are not on it any more.
    expect(stage(steps(30), 'workspace-write').unnamedFiles).toEqual(more);
    expect(stage(steps(29), 'workspace-write').unnamedFiles).toEqual([]);
    // One that may not write has changed nothing, however long it read.
    expect(stage(steps(30), 'read-only').unnamedFiles).toEqual([]);
    // Whether a file it removed was there before is not on record any more either.
    const removed = stage(
      [...steps(29), { kind: 'fileChange', label: '削除 tmp.ts', at: iso(7) }],
      'workspace-write',
    );
    expect(named(removed)).toEqual([]);
    expect(removed.unnamedFiles).toEqual(more);
  });
});

describe('the Turn Main opens for a plan', () => {
  // `ensureGraphMissionSessionTurn` / `ensureSequentialMissionSessionTurn`: a Turn of its own, begun
  // by a `system` message, that carries what the Workers of the plan run.
  const session = (minute: number, id = 'mission') =>
    message(`graph-mission:${id}`, minute, 'system');
  const asked = [message('turn-1', 0), message('turn-1', 1, 'assistant')];
  const steps = (last: Partial<TeamExecutionSummary>) =>
    team(
      [worker('a', { state: 'done' }), worker('b', { state: 'stopped' })],
      [execution('a', done(9)), execution('b', { ...last, completedAt: iso(10) })],
    );

  it.each(['canceled', 'failed', 'interrupted'] as const)(
    'does not turn work that ended as %s into finished work once the Task is opened again',
    (outcome) => {
      const ended = {
        team: steps({ state: 'canceled' }),
        turnOutcomes: new Map([['turn-1', outcome]]),
      };
      const before = buildLiveStage(input({ ...ended, messages: asked }));
      const reopened = buildLiveStage(input({ ...ended, messages: [...asked, session(2)] }));
      expect(before.phase).toBe(outcome === 'failed' ? 'failed' : 'stopped');
      expect(reopened).toEqual(before);
    },
  );

  it('does not turn a finished Leader into a failed one either', () => {
    const work = { team: steps({ state: 'failed' }) };
    const before = buildLiveStage(input({ ...work, messages: asked }));
    expect(before.phase).toBe('completed');
    expect(buildLiveStage(input({ ...work, messages: [...asked, session(2)] }))).toEqual(before);
  });

  it('leaves what an earlier plan ran and drew out of the next request', () => {
    const ran = (id: string, turnId: string, minute: number) =>
      command(id, { turnId, createdAt: iso(minute), finishedAt: iso(minute + 0.5) });
    const drew = (id: string, turnId: string, minute: number) =>
      ({ id, turnId, createdAt: iso(minute) }) as LiveStageInput['images'][number];
    const records = {
      commands: [
        ran('old', 'graph-mission:old', 3),
        ran('now', 'graph-mission:new', 23),
        ran('own', 'turn-2', 21),
      ],
      images: [drew('old', 'graph-mission:old', 4), drew('now', 'graph-mission:new', 24)],
    };
    const expected = ['check:own', 'check:now', 'image:now'];
    const ids = (messages: ChatMessage[], live?: TurnRuntimeState) =>
      buildLiveStage(input({ ...records, messages, turn: live })).artifacts.map(({ id }) => id);
    // While it runs the session's message has not reached the conversation; reopened, it has.
    expect(
      ids([...asked, message('turn-2', 20)], turn({ turnId: 'turn-2', startedAt: ms(20) })),
    ).toEqual(expected);
    expect(ids([...asked, session(2, 'old'), message('turn-2', 20), session(22, 'new')])).toEqual(
      expected,
    );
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

// As the records of 2026-12-23 had it: a Worker failed, the Leader hired another for the same
// goal and gave it the job again, and that one finished.
describe('a failed Worker whose goal a later Worker finished', () => {
  const goal = 'ボスの動きを boss.js に実装する';
  const failed = (overrides: Partial<WorkerSummary> = {}) =>
    worker('a', { role: 'ボス戦担当', state: 'failed', objective: goal, ...overrides });
  const failure = execution('a', { state: 'failed', completedAt: iso(5) });
  const heir = (overrides: Partial<WorkerSummary> = {}) =>
    worker('b', {
      role: 'ボス戦担当（後任）',
      state: 'done',
      objective: `${goal}（前任の失敗による交代）`,
      createdAt: iso(6),
      ...overrides,
    });
  const again = (overrides: Partial<TeamExecutionSummary> = {}) =>
    execution('b', { assignedAt: iso(7), startedAt: iso(7), ...done(12), ...overrides });
  const other = worker('c', { state: 'done' });
  const otherJob = execution('c', done(9));
  const build = (workers: WorkerSummary[], executions: TeamExecutionSummary[]) =>
    buildLiveStage(
      input({
        turn: turn({ status: 'completed', finishedAt: ms(14) }),
        messages: [message('turn-1', 0)],
        team: team(workers, executions),
      }),
    );

  it('says whose work it became, and no longer counts the failure as work left', () => {
    const stage = build([failed(), heir(), other], [failure, again(), otherJob]);
    expect(lane(stage, 'a')).toMatchObject({ status: 'failed', redone: { by: 'b' } });
    expect(lane(stage, 'b')?.redone).toBeUndefined();
    expect(stage.phase).toBe('completed');
    // The failure stays on record, under its own words.
    expect(stage.counts.failed).toBe(1);
    expect(stageShortfall(stage)).toBeNull();
    expect(stageRedone(stage).map(({ lane: { id }, by }) => [id, by?.id])).toEqual([['a', 'b']]);
    expect(redoneText(stageRedone(stage))).toBe('失敗 1（やり直して完了）');
    // Two pieces of work, both finished: the Worker that was replaced is not a third.
    expect(stageSkyLight(stage)).toEqual({ light: 1, sun: 1, finished: { done: 2, total: 2 } });
  });

  it('takes the same goal word for word as well', () => {
    const stage = build([failed(), heir({ objective: ` ${goal} ` })], [failure, again()]);
    expect(lane(stage, 'a')?.redone).toEqual({ by: 'b' });
  });

  it.each([
    '（後任）',
    '（前任の失敗によるやり直し）',
    ' (replacement for the failed worker)',
    '(retry)',
  ])('reads the note %s as one on the replacement only', (note) => {
    const stage = build([failed(), heir({ objective: `${goal}${note}` })], [failure, again()]);
    expect(lane(stage, 'a')?.redone).toEqual({ by: 'b' });
  });

  it.each<[string, WorkerSummary[], TeamExecutionSummary[]]>([
    [
      'the later Worker has not finished',
      [failed(), heir({ state: 'busy' })],
      [failure, again({ state: 'running', completedAt: null })],
    ],
    [
      'the later Worker failed too',
      [failed(), heir({ state: 'failed' })],
      [failure, again({ state: 'failed' })],
    ],
    [
      'its goal is another one',
      [failed(), heir({ objective: '効果音を付ける' })],
      [failure, again()],
    ],
    [
      'its goal only resembles it',
      [failed(), heir({ objective: 'ボスの動きを boss2.js に実装する' })],
      [failure, again()],
    ],
    [
      // The rest of the failed goal was never given to anybody.
      'its goal is only a part of it',
      [failed({ objective: `${goal}。音も付ける` }), heir({ objective: goal })],
      [failure, again()],
    ],
    [
      'its goal adds words that do not speak of a replacement',
      [failed(), heir({ objective: `${goal}（当たり判定は除く）` })],
      [failure, again()],
    ],
    [
      'its note on the replacement also narrows the job',
      [failed(), heir({ objective: `${goal}（後任は当たり判定を除く）` })],
      [failure, again()],
    ],
    [
      // Cut at 500 characters: the two jobs may differ after that.
      'the failed Worker had two jobs whose previews are cut short',
      [failed(), heir()],
      [
        { ...failure, id: 'a-0', instructionPreview: `${'あ'.repeat(499)}…` },
        { ...failure, instructionPreview: `${'あ'.repeat(499)}…` },
        again(),
      ],
    ],
    [
      'it only looked at what was to be written',
      [failed(), heir()],
      [{ ...failure, accessMode: 'workspace-write' }, again({ accessMode: 'read-only' })],
    ],
    [
      'the job it was given after the failure did not finish',
      [failed(), heir()],
      [failure, again({ state: 'canceled' }), again({ id: 'b-2', createdByAgentId: 'c' })],
    ],
    [
      'the failed job came after another one of the same Worker',
      [failed(), heir()],
      [
        execution('a', { id: 'a-0', ...done(3) }),
        { ...failure, assignedAt: iso(4), updatedAt: iso(5) },
        again(),
      ],
    ],
    [
      'no goal is on record',
      [failed({ objective: null }), heir({ objective: null })],
      [failure, again()],
    ],
    [
      'it was hired before the failure',
      [failed(), heir({ createdAt: iso(3) })],
      [failure, again()],
    ],
    [
      'another one hired it',
      [failed(), heir({ parentAgentId: 'c' }), other],
      [failure, again(), otherJob],
    ],
    [
      'another one gave it the job',
      [failed(), heir(), other],
      [failure, again({ createdByAgentId: 'c' }), otherJob],
    ],
    [
      'its job was given before the failure',
      [failed(), heir()],
      [failure, again({ assignedAt: iso(4) })],
    ],
    [
      'the failure has no recorded time',
      [failed(), heir()],
      [{ ...failure, completedAt: null }, again()],
    ],
  ])('keeps the failure as it is when %s', (_, workers, executions) => {
    const stage = build(workers, executions);
    expect(lane(stage, 'a')).toMatchObject({ status: 'failed' });
    expect(lane(stage, 'a')?.redone).toBeUndefined();
    expect(stageShortfall(stage)?.failed).toBeGreaterThanOrEqual(1);
    expect(stageRedone(stage)).toEqual([]);
    expect(stageSkyLight(stage).sun).toBe(0);
    expect(stageSkyLight(stage).finished?.total).toBe(workers.length);
  });

  it('lets one finished Worker stand for one failure, not for every one with the same goal', () => {
    const twin = worker('t', { role: 'ボス戦担当 2', state: 'failed', objective: goal });
    const stage = build(
      [failed(), twin, heir()],
      [failure, execution('t', { state: 'failed', completedAt: iso(5) }), again()],
    );
    expect(stageRedone(stage)).toHaveLength(1);
    expect(stageShortfall(stage)?.failed).toBe(1);
    expect(stageSkyLight(stage)).toMatchObject({ sun: 0, finished: { done: 1, total: 2 } });
  });

  it('does not call the work done over when the later Worker did a part of it', () => {
    const stage = build([failed(), heir()], [failure, again()]);
    const whole = lane(stage, 'b')!;
    expect(whole.partial).toBeUndefined();
    expect(
      redoneWorkers(
        [failed(), heir()],
        new Map([
          ['a', [failure]],
          ['b', [again()]],
        ]),
        new Map([
          ['a', { status: 'failed' }],
          ['b', { status: 'completed', partial: true }],
        ]),
      ).size,
    ).toBe(0);
  });

  it('follows a second replacement to the one that finished', () => {
    const third = worker('d', { state: 'done', objective: goal, createdAt: iso(14) });
    const stage = build(
      [failed(), heir({ state: 'failed' }), third],
      [
        failure,
        again({ state: 'failed', completedAt: iso(12) }),
        execution('d', { assignedAt: iso(15), ...done(20) }),
      ],
    );
    expect(lane(stage, 'a')?.redone).toEqual({ by: 'd' });
    expect(lane(stage, 'b')?.redone).toEqual({ by: 'd' });
    expect(redoneText(stageRedone(stage))).toBe('失敗 2（やり直して完了）');
    expect(stageSkyLight(stage).finished).toEqual({ done: 1, total: 1 });
  });

  it('still says what else fell short', () => {
    const stage = build(
      [failed(), heir(), worker('c', { state: 'failed' })],
      [failure, again(), execution('c', { state: 'failed', completedAt: iso(9) })],
    );
    expect(shortfallText(stageShortfall(stage)!)).toBe('失敗した担当 1');
    expect(redoneText(stageRedone(stage))).toBe('失敗 1（やり直して完了）');
    expect(stageSkyLight(stage)).toMatchObject({ sun: 0, finished: { done: 1, total: 2 } });
  });
});

describe('what the stage says of finished work', () => {
  const copy = (changedFiles: string[], taken: boolean) =>
    ({
      phase: taken ? 'completed' : 'quarantined',
      resumeKind: null,
      roots: [],
      repositories: [
        {
          ordinal: 1,
          repoPath: 'C:\\repo',
          worktreePath: 'C:\\wt',
          baseHead: 'a'.repeat(40),
          workerHead: null,
          integratedHead: taken ? 'b'.repeat(40) : null,
          state: taken ? 'cleaned' : 'quarantined',
          changedFiles,
        },
      ],
    }) as unknown as TeamExecutionSummary['isolation'];
  const team = (
    executions: TeamExecutionSummary[],
    workers: WorkerSummary[],
    messages: TeamDetail['messages'] = [],
  ) =>
    ({
      team: { id: 'team', leaderAgentId: 'lead' },
      workers,
      executions,
      messages,
      activities: [],
      missions: [],
    }) as unknown as TeamDetail;
  const stageOf = (detail: TeamDetail, extra: Partial<LiveStageInput> = {}) =>
    buildLiveStage(input({ messages: [message('turn-1', 0)], team: detail, ...extra }));

  it('counts a file that several lanes changed once, with and without its folder', () => {
    const stage = stageOf(
      team(
        [
          execution('a', { ...done(5), isolation: copy(['js/render.js', 'a.js'], true) }),
          execution('b', { ...done(9), isolation: copy(['js/render.js'], true) }),
        ],
        [worker('a', { state: 'done' }), worker('b', { state: 'done' })],
      ),
      {
        fileChanges: [
          {
            seq: 1,
            turnId: 'turn-1',
            changes: [{ rootId: 'r', rootLabel: 'game', path: 'js/render.js', kind: 'update' }],
          },
        ] as unknown as LiveStageInput['fileChanges'],
      },
    );
    // Each lane still lists what it changed.
    expect(stage.artifacts.filter(({ kind }) => kind === 'file')).toHaveLength(4);
    expect(stage.counts.files).toBe(2);
    expect(stage.counts.filesAtLeast).toBeUndefined();
  });

  it('leaves out a file the records say never reached the workspace', () => {
    const stage = stageOf(
      team(
        [
          execution('a', {
            state: 'failed',
            completedAt: iso(5),
            isolation: copy(['boss.js', 'old.js'], false),
          }),
          execution('b', { ...done(9), isolation: copy(['boss.js'], true) }),
        ],
        [worker('a', { state: 'failed' }), worker('b', { state: 'done' })],
      ),
    );
    expect(stage.counts.files).toBe(1);
    expect(stage.counts.filesUnmerged).toBe(1);
    expect(stage.artifacts.filter(({ unmerged }) => unmerged).map(({ label }) => label)).toEqual([
      'boss.js',
      'old.js',
    ]);
  });

  const report = (seq: number, source: string, content: string) =>
    ({
      id: `message-${seq}`,
      seq,
      sourceAgentId: source,
      targetAgentId: source === 'lead' ? 'a' : 'lead',
      executionId: 'execution-a',
      content,
      createdAt: iso(5),
    }) as unknown as TeamDetail['messages'][number];

  it('says of an ended Worker its report, not what it said it was about to do', () => {
    const summary =
      'ファイルを作成したので、読み戻して確認します。\n\n今、主人公の描画を差し替えます。\n\nrender.js を差し替えました。';
    const stage = stageOf(
      team(
        [execution('a', done(5))],
        [
          worker('a', {
            state: 'done',
            activityLog: [{ kind: 'tool', label: 'read', at: iso(6) }] as never,
          }),
        ],
        [report(1, 'a', JSON.stringify({ status: 'succeeded', summary }))],
      ),
    );
    expect(stage.lanes.find(({ id }) => id === 'a')?.latest).toBe('render.js を差し替えました。');
  });

  it('keeps a report whose first paragraph tells what the work now does', () => {
    const tail = 'render.js を差し替えました。';
    const said = (first: string) =>
      finalReportText(JSON.stringify({ status: 'succeeded', summary: `${first}\n\n${tail}` }));
    for (const first of [
      '保存を押すと値が更新されます。',
      '次回の起動から設定が反映されます。',
      '起動時にこの設定が読み込まれます。',
      '起動時にこの設定を読み込みます。',
    ])
      expect(said(first)).toBe(`${first}\n\n${tail}`);
    for (const first of [
      '読み戻して確認します。',
      'まず構成を調べます。',
      '続けてテストを実行していきます。',
      '修正を始めます。',
    ])
      expect(said(first)).toBe(tail);
  });

  it('shortens the home folder in a command, whichever way it is written', () => {
    const label = (argv: string[]) =>
      buildLiveStage(
        input({
          messages: [message('turn-1', 0)],
          commands: [command('c', { executable: 'node', argv })],
        }),
      ).artifacts[0]!.label;
    expect(label(['C:\\Users\\someone\\a.js', '--out=C:/Users/someone/b'])).toBe(
      'node ~\\a.js --out=~/b',
    );
    expect(label(['/c/Users/someone/a', '/home/someone/b', 'https://x.test/home/page'])).toBe(
      'node ~/a ~/b https://x.test/home/page',
    );
    expect(label(['"C:\\Users\\Some One\\a.js"'])).toBe('node "~\\a.js"');
  });
});
