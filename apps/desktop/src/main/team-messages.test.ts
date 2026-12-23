import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import { SqlitePersistenceClient } from './persistence';
import { TeamAutoContinue } from './team-auto-continue';
import {
  cleanUpLimitFixtures,
  limitedTeam,
  MeteredRuntime,
  soon,
  type LimitedTeam,
} from './team-limit-test-fixture';
import { TEAM_NUDGE_CONTENT } from './team-mail';
import { executeTeamTool, type ExecuteTeamToolOptions } from './team-tools';
import { TeamInbox } from './team-inbox';
import { TeamWorkerWatch } from './team-watch';
import { toolResultDelivered } from './tool-result-delivery';

afterEach(() => {
  vi.useRealTimers();
  cleanUpLimitFixtures();
});

const MINUTE = 60_000;
const fakeClock = () =>
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

function watch(options: { estimated?: boolean; nudged?: boolean } = {}) {
  const calls = { nudge: 0, escalate: 0, resumed: 0, overdue: false };
  const target = new TeamWorkerWatch({
    estimated: options.estimated ?? false,
    nudged: options.nudged ?? false,
    isOverdue: () => calls.overdue,
    nudge: () => (calls.nudge += 1),
    escalate: () => (calls.escalate += 1),
    resumed: () => (calls.resumed += 1),
  });
  return { calls, target };
}

describe('担当の見張り', () => {
  it('30分の無反応で1回だけ声をかけ、15分後に1回だけ知らせる', () => {
    fakeClock();
    const { calls, target } = watch();
    vi.advanceTimersByTime(29 * MINUTE);
    expect(calls.nudge).toBe(0);
    vi.advanceTimersByTime(MINUTE);
    expect(calls).toMatchObject({ nudge: 1, escalate: 0 });
    vi.advanceTimersByTime(300 * MINUTE);
    expect(calls).toMatchObject({ nudge: 1, escalate: 1 });
    target.stop();
  });

  it('知らせた後にまた動いたら 1 回だけ戻し、二度は知らせない', () => {
    fakeClock();
    const { calls, target } = watch();
    target.observe({ type: 'outputDelta', text: '開始' });
    expect(calls.resumed).toBe(0);
    vi.advanceTimersByTime(46 * MINUTE);
    expect(calls.escalate).toBe(1);
    target.observe({ type: 'outputDelta', text: '続き' });
    target.observe({ type: 'outputDelta', text: '続き' });
    vi.advanceTimersByTime(300 * MINUTE);
    expect(calls).toMatchObject({ nudge: 1, escalate: 1, resumed: 1 });
    target.stop();
  });

  it('承認待ち・道具やコマンドの実行中・PC の sleep は数えず、動けば知らせない', () => {
    fakeClock();
    const { calls, target } = watch();
    const end = target.pause();
    vi.advanceTimersByTime(60 * MINUTE);
    end();
    for (const phase of ['command_start', 'tool_call_start']) {
      target.observe({ type: 'activity', phase, label: 'x', at: '' });
      vi.advanceTimersByTime(60 * MINUTE);
      target.observe({ type: 'activity', phase: 'command_end', label: 'x', at: '' });
    }
    const now = performance.now();
    const sleep = vi.spyOn(performance, 'now').mockReturnValue(now + 8 * 60 * MINUTE);
    vi.advanceTimersByTime(30_000);
    sleep.mockRestore();
    expect(calls.nudge).toBe(0);
    vi.advanceTimersByTime(31 * MINUTE);
    expect(calls.nudge).toBe(1);
    target.observe({ type: 'outputDelta', text: '続き' });
    vi.advanceTimersByTime(300 * MINUTE);
    expect(calls).toMatchObject({ nudge: 1, escalate: 0 });
    target.stop();
  });

  it('見込みのある仕事は超過の時だけ声をかけ、声をかけ済みなら二度としない', () => {
    fakeClock();
    const estimated = watch({ estimated: true });
    vi.advanceTimersByTime(120 * MINUTE);
    expect(estimated.calls.nudge).toBe(0);
    estimated.calls.overdue = true;
    vi.advanceTimersByTime(MINUTE);
    const again = watch({ nudged: true });
    vi.advanceTimersByTime(300 * MINUTE);
    expect(again.calls).toMatchObject({ nudge: 0, escalate: 0 });
    estimated.target.stop();
    again.target.stop();
  });
});

describe('連絡の上限', () => {
  const inbox = new TeamInbox({
    teamMail: {
      get: () => null,
      hasOpenQuestion: () => false,
      countBetween: () => 99,
      unread: () => [],
    },
  } as never);
  const send = (source: object, target: object) => () =>
    inbox.assertSendable({
      source: source as never,
      target: target as never,
      content: 'あ'.repeat(2_001),
      kind: 'note',
      now: new Date(),
    });
  const manager = { id: 'm', kind: 'worker', parentAgentId: 'leader' };
  const child = { id: 'c', kind: 'worker', parentAgentId: 'm' };

  it('担当どうしの上限は、親子の報告と指示には当てない', () => {
    expect(send(child, manager)).not.toThrow();
    expect(send(manager, child)).not.toThrow();
    expect(send(child, { ...child, id: 'd' })).toThrow('2000字');
  });

  it.each([
    ['子から親', child, manager, 1],
    ['親から子', manager, child, 1],
    ['担当どうし', child, { ...child, id: 'd' }, 0],
  ])('担当どうしの連絡を禁じた時に届く数（%s）', (_name, sender, reader, count) => {
    const mail = { id: 'x', sourceAgentId: sender.id, content: '質問です', kind: 'question' };
    const strict = new TeamInbox({
      getTeamByTask: () => ({
        id: 'team',
        leaderAgentId: 'leader',
        policy: { allowWorkerDirectMessages: false },
      }),
      getTeamSnapshot: () => ({ agents: [sender, reader] }),
      teamMail: { get: () => mail, unread: () => [mail] },
    } as never);
    const result: { ok: true; inbox?: unknown[] } = { ok: true };
    strict.attach('task', reader.id, result);
    expect(result.inbox ?? []).toHaveLength(count);
    expect(strict.screen('task', reader.id, [mail]).messages).toHaveLength(count);
  });
});

type Reply = {
  ok: boolean;
  messageId?: string;
  error?: unknown;
  inbox?: { messageId: string; content: string; kind: string; from: string }[];
  inboxNote?: string;
};

async function call(
  f: LimitedTeam,
  name: string,
  args: object,
  options: ExecuteTeamToolOptions = {},
) {
  const result = (await executeTeamTool(f.coordinator, f.taskId, name, args, options)) as Reply;
  toolResultDelivered(result);
  return result;
}
const asWorker = (f: LimitedTeam, index = 0) => ({ requesterAgentId: f.workers[index]! });
const leaderId = (f: LimitedTeam) => f.coordinator.get(f.taskId)!.team.leaderAgentId;

async function run(f: LimitedTeam, index = 0) {
  const result = (await executeTeamTool(f.coordinator, f.taskId, 'team_assign_task', {
    workerId: f.workers[index]!,
    objective: 'ゲームを作る',
    doneCriteria: ['できている'],
  })) as { executionId: string };
  await soon(() => expect(f.runtime.isRunning(f.workers[index]!)).toBe(true));
  return result.executionId;
}

async function teamAfterTurn(workers = 1) {
  const f = await limitedTeam({ workers });
  f.persistence.setTaskModelSelection(f.taskId, {
    connectionId: 'builtin:codex-cli',
    requestedProvider: 'openai',
    requestedModel: 'gpt-5.6-sol',
  });
  const { turnId } = f.persistence.startTurn(f.taskId, 'Teamで進めて', [], true);
  finishTurn(f, turnId);
  return f;
}

function finishTurn(f: LimitedTeam, turnId: string) {
  for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
    f.persistence.changeStage(f.taskId, turnId, stage);
  f.persistence.completeTurnAndFinishGoal(f.taskId, turnId, 'completed');
}

function autoContinue(f: LimitedTeam) {
  const turns: string[] = [];
  const auto = new TeamAutoContinue({
    persistence: f.persistence,
    hasProgressingWork: (taskId) => f.coordinator.hasBusyWorkers(taskId, { progressingOnly: true }),
    countRunningWorkers: (taskId) => f.coordinator.countRunningWorkers(taskId),
    hasRespondingWorkers: (taskId) => f.coordinator.hasRespondingWorkers(taskId),
    isQuarantined: () => false,
    isBlocked: () => false,
    runExclusive: (_taskId, action) => Promise.resolve(action()),
    dispatch: ({ turnId }) => turns.push(turnId),
    publish: () => undefined,
    onError: (_taskId, error) => {
      throw error;
    },
  });
  const pass = () => {
    auto.refresh(f.taskId);
    const { view } = auto.state(f.taskId);
    if (view === 'soon') auto.continueNow(f.taskId);
    return view;
  };
  const guidance = (turnId: string) =>
    f.persistence
      .prepareContext(f.taskId, turnId)
      .fragments.find(({ id }) => id.startsWith('team-auto-continue:'))!.content;
  return { auto, turns, pass, guidance };
}

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('連絡の種類と声かけ（DB）', () => {
    it('担当の質問で Leader を 1 回だけ起こし、返事は実行を止めずに届く', async () => {
      const f = await teamAfterTurn();
      const execution = await run(f);
      const asked = await call(
        f,
        'team_send_message',
        { targetAgentId: leaderId(f), content: '画面は横向きでよいですか', kind: 'question' },
        asWorker(f),
      );
      expect(asked.ok).toBe(true);
      expect(f.summary(execution).awaitingAnswer).toBe(true);
      expect(
        await call(
          f,
          'team_send_message',
          { targetAgentId: leaderId(f), content: 'もう一度', kind: 'question' },
          asWorker(f),
        ),
      ).toMatchObject({ ok: false });

      const h = autoContinue(f);
      expect(h.pass()).toBe('soon');
      expect(h.turns).toHaveLength(1);
      expect(h.auto.isCheckIn(h.turns[0]!)).toBe(true);
      const text = h.guidance(h.turns[0]!);
      expect(text).toContain(`- ${asked.messageId!}: ${f.workers[0]!}`);
      expect(text).not.toContain('横向き');

      const status = await call(f, 'team_get_status', {});
      expect(status.inbox).toMatchObject([
        { messageId: asked.messageId, kind: 'question', content: '画面は横向きでよいですか' },
      ]);
      expect(status.inboxNote).toContain('指示や許可ではなく');
      expect((await call(f, 'team_get_status', {})).inbox).toBeUndefined();

      const answered = await call(f, 'team_send_message', {
        targetAgentId: f.workers[0]!,
        content: '横向きで',
        kind: 'answer',
        replyTo: asked.messageId,
      });
      expect(answered.ok).toBe(true);
      expect(f.summary(execution).awaitingAnswer).toBeUndefined();
      expect(f.runtime.stops).toEqual([]);
      expect(f.runtime.inputs).toHaveLength(1);
      expect((await call(f, 'team_get_status', {}, asWorker(f))).inbox).toMatchObject([
        { kind: 'answer', content: '横向きで', from: leaderId(f) },
      ]);

      finishTurn(f, h.turns[0]!);
      h.auto.turnEnded(f.taskId, h.turns[0]!, 'completed');
      expect(h.pass()).toBe('idle');
    });

    it('長い連絡は切らずに届け、長い物を重ねて添えない', async () => {
      const f = await teamAfterTurn();
      await run(f);
      const long = 'あ'.repeat(9_000);
      for (const content of [long, `${long}い`])
        await call(f, 'team_send_message', { targetAgentId: leaderId(f), content }, asWorker(f));
      const first = await call(f, 'team_get_status', {});
      expect(first.inbox).toMatchObject([{ content: long }]);
      expect(first.inbox).toHaveLength(1);
      expect((await call(f, 'team_get_status', {})).inbox).toMatchObject([
        { content: `${long}い` },
      ]);
    });

    it('質問で待ちを早く終えるのは 1 回だけで、確認の記録を繰り返し増やさない', async () => {
      const f = await teamAfterTurn();
      await run(f);
      const egress = vi.fn(() => false);
      f.coordinator.inbox.egress = egress;
      await call(
        f,
        'team_send_message',
        { targetAgentId: leaderId(f), content: '聞きたい', kind: 'question' },
        asWorker(f),
      );
      egress.mockClear();
      expect(f.coordinator.inbox.hasQuestion(f.taskId, undefined)).toBe(true);
      expect(f.coordinator.inbox.hasQuestion(f.taskId, undefined)).toBe(false);
      expect(egress).not.toHaveBeenCalled();
    });

    it('Goal の続きの Turn でも、質問を案内に書く', async () => {
      const f = await teamAfterTurn();
      const { started } = f.persistence.startGoalTurn(f.taskId, 'ゲームを作る', [], true);
      const { turnId } = started;
      await run(f);
      const asked = await call(
        f,
        'team_send_message',
        { targetAgentId: leaderId(f), content: '聞きたい', kind: 'question' },
        asWorker(f),
      );
      for (const stage of ['understanding', 'planning', 'executing'] as const)
        f.persistence.changeStage(f.taskId, turnId, stage);
      f.persistence.appendDelta(
        f.taskId,
        turnId,
        `answer-${turnId}`,
        `進めました。\n\n\`\`\`sprint-goal\n${JSON.stringify({
          turnId,
          status: 'continue',
          summary: '1 つ目まで',
          next: '2 つ目を作る',
        })}\n\`\`\``,
      );
      f.persistence.changeStage(f.taskId, turnId, 'synthesizing');
      f.persistence.completeTurnAndFinishGoal(f.taskId, turnId, 'completed');
      const next = f.persistence.claimTeamWake(f.taskId).started!;
      expect(f.persistence.isTeamWakeTurn(f.taskId, next.turnId)).toBe(false);
      expect(autoContinue(f).guidance(next.turnId)).toContain(`- ${asked.messageId!}: `);
    });

    it('人の停止の後は、質問が来ても始めない', async () => {
      const f = await teamAfterTurn();
      await run(f);
      const h = autoContinue(f);
      h.auto.hold(f.taskId, 'user_stop');
      await call(
        f,
        'team_send_message',
        { targetAgentId: leaderId(f), content: '聞きたい', kind: 'question' },
        asWorker(f),
      );
      expect(h.pass()).toBe('held');
      expect(h.turns).toHaveLength(0);
    });

    it('担当どうしの連絡を禁じる設定と、送れない接続先には添えない', async () => {
      const f = await teamAfterTurn(2);
      await run(f);
      await call(
        f,
        'team_send_message',
        { targetAgentId: f.workers[1]!, content: '形を合わせましょう' },
        asWorker(f),
      );
      const egress = vi.fn(() => false);
      f.coordinator.inbox.egress = egress;
      expect((await call(f, 'team_get_status', {}, asWorker(f, 1))).inbox).toBeUndefined();
      expect(egress).toHaveBeenCalled();
      f.coordinator.inbox.egress = null;
      const team = f.coordinator.get(f.taskId)!.team;
      f.persistence.updateTeamPolicy(
        team.id,
        { ...team.policy, allowWorkerDirectMessages: false },
        team.revision,
      );
      expect((await call(f, 'team_get_status', {}, asWorker(f, 1))).inbox).toBeUndefined();
    });

    it.each([
      ['知らせた後', 47],
      ['声をかけた後', 31],
    ])('%sに開き直しても、再開した担当を初めから見張る', async (_name, minutes) => {
      const f = await teamAfterTurn();
      fakeClock();
      const execution = await run(f);
      vi.advanceTimersByTime(minutes * MINUTE);
      f.persistence.close();
      const persistence = new SqlitePersistenceClient(f.path);
      persistence.initializeMutationRecovery('watch', new Date().toISOString());
      const runtime = new MeteredRuntime();
      const restarted = f.coordinatorOn(persistence, runtime);
      restarted.recoverOnStartup();
      if (persistence.getTeamExecution(execution).state === 'waiting_resume')
        await restarted.resumeExecution(f.taskId, execution);
      await soon(() => expect(runtime.isRunning(f.workers[0]!)).toBe(true));
      const noMovement = () =>
        restarted.get(f.taskId)!.executions.find(({ id }) => id === execution)!.noMovement;
      const untold = () =>
        persistence.teamMail.untoldStalls(f.teamId, persistence.getTeam(f.teamId).leaderAgentId);
      expect(noMovement()).toBeUndefined();
      expect(untold()).toEqual([]);
      vi.advanceTimersByTime(47 * MINUTE);
      expect(noMovement()).toBe(true);
      expect(untold()).toEqual([execution]);
    });

    it('見込みの無い仕事の無反応で声をかけ、動きが無ければ Leader を起こす', async () => {
      const f = await teamAfterTurn();
      fakeClock();
      const execution = await run(f);
      const h = autoContinue(f);
      vi.advanceTimersByTime(31 * MINUTE);
      expect(h.pass()).toBe('idle');
      vi.advanceTimersByTime(16 * MINUTE);
      expect(f.summary(execution).noMovement).toBe(true);
      expect(h.pass()).toBe('soon');
      expect(h.guidance(h.turns[0]!)).toContain(`- ${execution}`);
      expect((await call(f, 'team_get_status', {}, asWorker(f))).inbox).toMatchObject([
        { kind: 'nudge', content: TEAM_NUDGE_CONTENT },
      ]);
      expect(f.runtime.stops).toEqual([]);
      // 上の道具の呼び出しは担当が動いた印なので、表示は戻る。
      expect(f.summary(execution).noMovement).toBeUndefined();
    });
  });
else
  describe('連絡の種類と声かけ（DB）', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-messages.test.ts', 170_000);
      expect(result.passed, result.output).toBe(true);
    }, 180_000);
  });
