import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import { TeamLimitToolRefusedError } from './team-coordinator';
import {
  cleanUpLimitFixtures,
  limitedTeam,
  openLimitDatabase,
  soon,
} from './team-limit-test-fixture';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  cleanUpLimitFixtures();
});

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('使った量の上限で止まる', () => {
    it('1 件が 5 時間かかっても、時間では止まらない', async () => {
      const f = await limitedTeam();
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T00:00:00.000Z') });
      const first = await f.start();
      f.runtime.use(f.workers[0]!, 100, 1);
      vi.setSystemTime(new Date('2026-12-23T05:00:00.000Z'));
      f.runtime.use(f.workers[0]!, 200, 2);
      expect(f.runtime.stops).toEqual([]);
      f.runtime.finish(f.workers[0]!, 'failed');
      await soon(() => expect(f.state(first)).toBe('failed'));
      // かかった時間は記録に残る。
      const { tokens, timeMs } = f.persistence.getTeamUsageTotals(f.teamId);
      expect(tokens).toBe(200);
      expect(timeMs).toBeGreaterThanOrEqual(5 * 60 * 60 * 1_000);
      expect(f.detail().limits).toMatchObject({ reached: null, used: { tokens: 200 } });
    }, 70_000);

    it('同じ担当の次の工程は 0 から数える', async () => {
      const f = await limitedTeam();
      const mission = await f.coordinator.assignMission({
        taskId: f.taskId,
        objective: '全体',
        doneCriteria: ['終わる'],
        steps: ['一', '二', '三'].map((objective) => ({
          workerId: f.workers[0]!,
          objective,
          doneCriteria: ['終わる'],
          access: 'read-only' as const,
        })),
      });
      for (let step = 1; step <= 3; step += 1) {
        await soon(() => expect(f.runtime.inputs).toHaveLength(step));
        await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
        f.runtime.use(f.workers[0]!, 900, 9);
        f.runtime.finish(f.workers[0]!);
      }
      await soon(() => expect(f.persistence.getTeamMission(mission.id).state).toBe('completed'));
      expect(f.runtime.stops).toEqual([]);
      expect(f.detail().limits!.used).toMatchObject({ tokens: 2_700, toolCalls: 27 });
    }, 70_000);

    it('指示の変更と再開は、同じ 1 件の続きから数える', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      const [worker] = f.workers;
      f.runtime.use(worker!, 600);
      await f.coordinator.steerExecution(f.taskId, id, '別の作り方で');
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      expect(f.summary(id).limit).toMatchObject({ used: { tokens: 600 }, stopped: null });
      f.runtime.use(worker!, 300);
      expect(f.summary(id).limit!.used.tokens).toBe(900);
      f.runtime.use(worker!, 400);
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      expect(f.reasons(id)).toEqual(['steered', 'limit_work_tokens']);
      expect(f.summary(id).limit).toMatchObject({
        used: { tokens: 1_000 },
        limit: { tokens: 1_000 },
        stopped: { scope: 'work', kind: 'tokens', raiseTo: { tokens: 2_000 }, blockedReason: null },
      });
    }, 70_000);

    it('道具の実行中に超えたら、終わってから止まり、次の道具は始まらない', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      const worker = f.workers[0]!;
      let finishTool!: () => void;
      const tool = f.coordinator.runWorkerTool(
        worker,
        () => new Promise<string>((resolve) => (finishTool = () => resolve('書けた'))),
      );
      f.runtime.use(worker, 5_000, 1);
      const next = vi.fn(async () => 'x');
      await expect(f.coordinator.runWorkerTool(worker, next)).rejects.toThrow(
        TeamLimitToolRefusedError,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(f.runtime.stops).toEqual([]);
      expect(f.state(id)).toBe('running');
      finishTool();
      expect(await tool).toBe('書けた');
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      expect(next).not.toHaveBeenCalled();
      expect(f.runtime.stops).toEqual([worker]);
      expect(f.persistence.listTeamAttempts(id)).toMatchObject([
        { state: 'interrupted', terminalReason: 'limit_work_tokens' },
      ]);
      const reports = f.reports();
      expect(reports).toHaveLength(1);
      expect(reports[0]!.content).toContain('上げて続ける');
      expect(f.detail().workers[0]).toMatchObject({ state: 'ready' });
      expect(f.coordinator.hasUnfinishedTeamWork(f.taskId, { progressingOnly: true })).toBe(false);
    }, 70_000);

    it('量の分からない担当は、道具の回数で止まる', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      f.runtime.use(f.workers[0]!, null, 9);
      expect(f.summary(id).limit).toMatchObject({ incomplete: true, stopped: null });
      f.runtime.use(f.workers[0]!, null, 10);
      await soon(() => expect(f.reasons(id)).toEqual(['limit_work_tool_calls']));
      expect(f.detail().limits!.incomplete).toBe(true);
    }, 70_000);

    it('止める前に担当が終えていれば、その結果をそのまま使う', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      f.runtime.use(f.workers[0]!, 5_000);
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(f.state(id)).toBe('completed'));
      expect(f.detail().limits!.used.tokens).toBe(5_000);
    }, 70_000);

    it('道具を断られた担当が「終わった」と言っても、続きを残す', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      const worker = f.workers[0]!;
      let finishTool!: () => void;
      const tool = f.coordinator.runWorkerTool(
        worker,
        () => new Promise<void>((resolve) => (finishTool = resolve)),
      );
      f.runtime.use(worker, 5_000);
      await expect(f.coordinator.runWorkerTool(worker, async () => 1)).rejects.toThrow();
      f.runtime.finish(worker);
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      finishTool();
      await tool;
      expect(f.reasons(id)).toEqual(['limit_work_tokens']);
      expect(f.reports()).toHaveLength(1);
    }, 70_000);

    it('上限の処理の途中で取り消したら、取り消しになる', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      let stopNow!: () => void;
      f.runtime.beforeStop = () => new Promise((resolve) => (stopNow = resolve));
      f.runtime.use(f.workers[0]!, 5_000);
      await soon(() => expect(f.runtime.stops).toHaveLength(1));
      const canceled = f.coordinator.cancelExecution(f.taskId, id);
      await new Promise((resolve) => setTimeout(resolve, 50));
      stopNow();
      expect((await canceled).state).toBe('canceled');
      expect(f.state(id)).toBe('canceled');
      expect(f.reasons(id)).toEqual(['user_canceled']);
      expect(f.reports()).toEqual([]);
    }, 70_000);

    it('止まったことを確かめられない時は「実行中」のまま、次の知らせでもう一度止める', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      f.runtime.beforeStop = async () => {
        throw new Error('stop unconfirmed');
      };
      f.runtime.use(f.workers[0]!, 5_000);
      await soon(() => expect(f.runtime.stops).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(f.state(id)).toBe('running');
      expect(f.summary(id).limit!.stopped).toBeNull();
      f.runtime.beforeStop = undefined;
      f.runtime.use(f.workers[0]!, 5_100);
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      expect(f.reasons(id)).toEqual(['limit_work_tokens']);
    }, 70_000);

    it('失敗した後と、開き直した後も、使った分が残る', async () => {
      const f = await limitedTeam({ workers: 2 });
      const failed = await f.start(0);
      f.runtime.use(f.workers[0]!, 300, 3);
      f.runtime.finish(f.workers[0]!, 'failed');
      await soon(() => expect(f.state(failed)).toBe('failed'));
      expect(f.detail().limits!.used).toMatchObject({ tokens: 300, toolCalls: 3 });
      const cut = await f.start(1);
      f.runtime.use(f.workers[1]!, 400, 4);
      f.coordinator.saveRunningUsage();
      f.close();

      const { persistence } = openLimitDatabase(f.path);
      persistence.recoverInterruptedTeamExecutions(new Date().toISOString());
      persistence.recoverTeamsOnStartup(new Date().toISOString());
      const reopened = f.coordinatorOn(persistence, f.runtime);
      const detail = reopened.get(f.taskId)!;
      expect(detail.limits!.used).toMatchObject({ tokens: 700, toolCalls: 7 });
      expect(detail.executions.find(({ id }) => id === cut)!.limit!.used.tokens).toBe(400);
      expect(
        persistence.getTeamBudgetStatus(f.teamId).every(({ reserved }) => reserved === 0),
      ).toBe(true);
    }, 70_000);

    it('直接の依頼も止まり、理由が残る', async () => {
      const f = await limitedTeam();
      const sent = f.coordinator.sendToWorker({
        taskId: f.taskId,
        targetAgentId: f.workers[0]!,
        content: '見てほしい',
      });
      const failed = expect(sent).rejects.toThrow('使う量の上限');
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      f.runtime.use(f.workers[0]!, 5_000);
      await failed;
      expect(f.runtime.stops.length).toBeGreaterThan(0);
      expect(f.detail().limits!.used.tokens).toBe(5_000);
    }, 70_000);
  });
else
  describe('使った量の上限で止まる Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-limit-stop.test.ts', 290_000);
      expect(result.passed, result.output).toBe(true);
    }, 300_000);
  });
