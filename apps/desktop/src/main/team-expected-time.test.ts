import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import { TeamAutoContinue } from './team-auto-continue';
import { ExpectedTimeClock } from './team-expected-time';
import {
  cleanUpLimitFixtures,
  limitedTeam,
  soon,
  type LimitedTeam,
} from './team-limit-test-fixture';
import { executeTeamTool } from './team-tools';

afterEach(() => {
  vi.useRealTimers();
  cleanUpLimitFixtures();
});

const MINUTE = 60_000;
const fakeClock = () =>
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

describe('見込みの時間の数え方', () => {
  it('承認待ちの間は数えず、PC が眠っていた間も数えない', () => {
    fakeClock();
    let worked = 0;
    const clock = new ExpectedTimeClock((ms) => (worked += ms));
    vi.advanceTimersByTime(5 * MINUTE);
    const end = clock.pause();
    const endOther = clock.pause();
    vi.advanceTimersByTime(60 * MINUTE);
    end();
    end();
    vi.advanceTimersByTime(MINUTE);
    expect(worked).toBe(5 * MINUTE);
    endOther();
    vi.advanceTimersByTime(MINUTE);
    expect(worked).toBe(6 * MINUTE);
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + 8 * 60 * MINUTE);
    clock.stop();
    expect(worked).toBe(6 * MINUTE);
  });
});

/** 担当に見込みつきの仕事を頼み、動き出すまで待つ。 */
async function assign(f: LimitedTeam, worker = 0, expectedMinutes: number | null = 40) {
  const result = (await executeTeamTool(f.coordinator, f.taskId, 'team_assign_task', {
    workerId: f.workers[worker]!,
    objective: 'ゲームを作る',
    doneCriteria: ['できている'],
    ...(expectedMinutes === null ? {} : { expectedMinutes }),
  })) as { executionId: string };
  await soon(() => expect(f.runtime.isRunning(f.workers[worker]!)).toBe(true));
  return result.executionId;
}

/** 利用者の発言で始まり、終わった Turn のある Team。 */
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
  /** 待ちの 10 秒を飛ばして、始められるなら始める。 */
  const pass = () => {
    auto.refresh(f.taskId);
    const { view } = auto.state(f.taskId);
    if (view === 'soon') auto.continueNow(f.taskId);
    return view;
  };
  return { auto, turns, pass };
}

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('見込みを過ぎた仕事（DB）', () => {
    it('過ぎたら画面に出し、Leader を 1 回だけ起こす。担当は止めない', async () => {
      const f = await teamAfterTurn(2);
      fakeClock();
      const id = await assign(f);
      const other = await assign(f, 1, null);
      const h = autoContinue(f);
      vi.advanceTimersByTime(39 * MINUTE);
      expect(f.summary(id)).toMatchObject({ expectedMinutes: 40 });
      expect(f.summary(id).overdue).toBeUndefined();
      expect(h.pass()).toBe('idle');
      vi.advanceTimersByTime(2 * MINUTE);
      expect(f.summary(id).overdue).toBe(true);
      expect(f.summary(other)).not.toHaveProperty('expectedMinutes');
      expect(f.summary(other).overdue).toBeUndefined();

      expect(h.pass()).toBe('soon');
      expect(h.turns).toHaveLength(1);
      expect(h.auto.isCheckIn(h.turns[0]!)).toBe(true);
      const guidance = f.persistence
        .prepareContext(f.taskId, h.turns[0]!)
        .fragments.find(({ id: fragment }) => fragment.startsWith('team-auto-continue:'))!.content;
      expect(guidance).toContain('見込みより長くかかっている作業: 1件');
      expect(guidance).toContain(`- ${id}: 見込み 40分`);
      expect(guidance).not.toContain('ゲームを作る');

      finishTurn(f, h.turns[0]!);
      h.auto.turnEnded(f.taskId, h.turns[0]!, 'completed');
      expect(h.auto.isCheckIn(h.turns[0]!)).toBe(false);
      // 声かけの後に動きがあれば、長いままでも 2 回目は起こさない。
      for (const { onEvent } of f.runtime.inputs)
        onEvent?.({ type: 'outputDelta', text: '続けています' });
      vi.advanceTimersByTime(300 * MINUTE);
      expect(h.pass()).toBe('idle');
      // 指示を変えてやり直しても、同じ仕事では 2 回目は無い。
      await f.coordinator.steerExecution(f.taskId, id, '別の作り方で');
      await soon(() => expect(f.runtime.inputs).toHaveLength(3));
      vi.advanceTimersByTime(300 * MINUTE);
      expect(h.pass()).toBe('idle');
      expect(h.turns).toHaveLength(1);
      expect(f.state(id)).toBe('running');
      h.auto.dispose();
    }, 70_000);

    it('承認待ちは数えず、待ちが終わったら続きから数える', async () => {
      const f = await teamAfterTurn();
      fakeClock();
      const id = await assign(f, 0, 10);
      vi.advanceTimersByTime(8 * MINUTE);
      const end = f.runtime.inputs[0]!.onApprovalWait!();
      vi.advanceTimersByTime(120 * MINUTE);
      expect(f.summary(id).overdue).toBeUndefined();
      end();
      vi.advanceTimersByTime(MINUTE);
      expect(f.summary(id).overdue).toBeUndefined();
      vi.advanceTimersByTime(2 * MINUTE);
      expect(f.summary(id).overdue).toBe(true);
    }, 70_000);

    it('Leader が待っている間に知らせたら、後で起こさない', async () => {
      const f = await teamAfterTurn();
      fakeClock();
      const id = await assign(f, 0, 1);
      vi.advanceTimersByTime(3 * MINUTE);
      const wait = () => executeTeamTool(f.coordinator, f.taskId, 'team_wait_reports', {});
      expect(await wait()).toMatchObject({
        reports: [],
        overdueWork: [{ executionId: id, workerId: f.workers[0], expectedMinutes: 1 }],
      });
      expect(await wait()).not.toHaveProperty('overdueWork');
      expect(autoContinue(f).pass()).toBe('idle');
    }, 70_000);

    it('ほかの担当の報告と一緒に、過ぎた仕事も 1 回だけ知らせる', async () => {
      const f = await teamAfterTurn(2);
      fakeClock();
      const late = await assign(f, 0, 1);
      const done = await assign(f, 1, null);
      vi.advanceTimersByTime(3 * MINUTE);
      f.runtime.finish(f.workers[1]!);
      await soon(() => expect(f.state(done)).toBe('completed'));
      let seq = 0;
      const wait = () =>
        executeTeamTool(
          f.coordinator,
          f.taskId,
          'team_wait_reports',
          {},
          { waitReportsCursor: { read: () => seq, advance: (next) => (seq = next) } },
        );
      const first = (await wait()) as { reports: unknown[]; overdueWork: unknown[] };
      expect(first.reports).toHaveLength(1);
      expect(first.overdueWork).toMatchObject([{ executionId: late, expectedMinutes: 1 }]);
      expect(await wait()).not.toHaveProperty('overdueWork');
      expect(f.persistence.getTeamAutoContinueStatus(f.taskId).overdue).toBeUndefined();
    }, 70_000);

    it('終わった仕事・止めた Team・設定が「切」・利用者の停止の後では起こさない', async () => {
      const f = await teamAfterTurn(2);
      fakeClock();
      const id = await assign(f, 0, 1);
      vi.advanceTimersByTime(3 * MINUTE);
      const status = () => f.persistence.getTeamAutoContinueStatus(f.taskId);
      expect(status()).toMatchObject({ state: 'ready', overdue: true });
      f.persistence.setTeamAutoContinueEnabled(false);
      expect(status().state).toBe('idle');
      f.persistence.setTeamAutoContinueEnabled(true);
      const h = autoContinue(f);
      h.auto.hold(f.taskId, 'user_stop');
      expect(h.pass()).toBe('held');
      f.persistence.releaseTeamAutoContinue(f.taskId);
      f.persistence.transitionTeamState(f.teamId, 'paused');
      expect(status().overdue).toBeUndefined();
      f.persistence.transitionTeamState(f.teamId, 'active');
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(f.state(id)).toBe('completed'));
      expect(status().overdue).toBeUndefined();
      expect(f.summary(id).overdue).toBeUndefined();
      expect(h.turns).toEqual([]);
      h.auto.dispose();
    }, 70_000);

    it('動いた時間と、知らせた事は、開き直しても残る', async () => {
      const f = await teamAfterTurn();
      fakeClock();
      const id = await assign(f, 0, 10);
      vi.advanceTimersByTime(6 * MINUTE);
      const { persistence } = f;
      const now = new Date().toISOString();
      expect(persistence.addTeamExecutionWorkedTime(id, 3 * MINUTE, now)).toBe(false);
      expect(persistence.addTeamExecutionWorkedTime(id, 2 * MINUTE, now)).toBe(true);
      expect(persistence.addTeamExecutionWorkedTime(id, 2 * MINUTE, now)).toBe(false);
      const leader = persistence.getTeam(f.teamId).leaderAgentId;
      expect(persistence.takeOverdueTeamExecutions(f.teamId, leader, now)).toHaveLength(1);
      expect(persistence.takeOverdueTeamExecutions(f.teamId, leader, now)).toEqual([]);
    }, 70_000);
  });
else
  describe('見込みを過ぎた仕事 Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-expected-time.test.ts', 170_000);
      expect(result.passed, result.output).toBe(true);
    }, 180_000);
  });
