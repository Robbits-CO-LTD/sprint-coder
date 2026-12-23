import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import {
  cleanUpLimitFixtures,
  gitWorkspace,
  limitedTeam,
  openLimitDatabase,
  soon,
  type LimitedTeam,
} from './team-limit-test-fixture';
import { executeTeamTool } from './team-tools';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanUpLimitFixtures();
});

/** 1 件の上限で止まった作業を作る。 */
async function stoppedWork(f: LimitedTeam, worker = 0): Promise<string> {
  const id = await f.start(worker);
  f.runtime.use(f.workers[worker]!, 1_200, 2);
  await soon(() => expect(f.state(id)).toBe('waiting_resume'));
  await soon(() => expect(f.runtime.isRunning(f.workers[worker]!)).toBe(false));
  return id;
}
const press = (f: LimitedTeam, executionId: string | null, expectedRevision = f.revision()) =>
  f.coordinator.continuePastLimit({ taskId: f.taskId, executionId, expectedRevision });

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('上げて続ける', () => {
    it('同じ作業場所で続き、書いた物が残り、二度押しでも 1 回だけ上がる', async () => {
      const f = await limitedTeam({ workspace: gitWorkspace() });
      const id = await f.start();
      const place = f.runtime.inputs[0]!.workspacePath!;
      writeFileSync(join(place, 'half.txt'), '途中\n');
      f.runtime.use(f.workers[0]!, 1_200);
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      expect(f.persistence.getTeamExecutionIsolation(id)?.phase).not.toBe('quarantined');

      const seen = f.revision();
      const results = await Promise.allSettled([press(f, id, seen), press(f, id, seen)]);
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      expect(f.runtime.inputs[1]!.workspacePath).toBe(place);
      expect(existsSync(join(place, 'half.txt'))).toBe(true);
      expect(f.summary(id).limit).toMatchObject({
        used: { tokens: 1_200 },
        limit: { tokens: 2_000 },
        stopped: null,
      });
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(f.state(id)).toBe('completed'));
      expect(
        f.persistence.listTeamAttempts(id).map(({ state, startReason }) => [state, startReason]),
      ).toEqual([
        ['interrupted', 'initial'],
        ['completed', 'manual_resume'],
      ]);
    }, 130_000);

    it('計画の工程も続き、残りの工程まで進む', async () => {
      const f = await limitedTeam();
      const mission = await f.coordinator.assignMission({
        taskId: f.taskId,
        objective: '全体',
        doneCriteria: ['終わる'],
        steps: ['一', '二'].map((objective) => ({
          workerId: f.workers[0]!,
          objective,
          doneCriteria: ['終わる'],
          access: 'read-only' as const,
        })),
      });
      const first = mission.steps[0]!.executionId;
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      f.runtime.use(f.workers[0]!, 1_000);
      await soon(() => expect(f.state(first)).toBe('waiting_resume'));
      expect(f.persistence.getTeamMission(mission.id).state).toBe('waiting_resume');
      expect(f.reports()).toHaveLength(1);
      await press(f, first);
      for (const count of [2, 3]) {
        await soon(() => expect(f.runtime.inputs).toHaveLength(count));
        await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
        f.runtime.finish(f.workers[0]!);
      }
      await soon(() => expect(f.persistence.getTeamMission(mission.id).state).toBe('completed'));
    }, 70_000);

    it('アプリを開き直しても勝手には動かず、上げれば続く。上げた直後に落ちても再開待ちのまま', async () => {
      const f = await limitedTeam();
      const id = await stoppedWork(f);
      f.close();
      const reopen = () => {
        const { persistence, close } = openLimitDatabase(f.path);
        persistence.recoverInterruptedTeamExecutions(new Date().toISOString());
        persistence.recoverTeamsOnStartup(new Date().toISOString());
        const coordinator = f.coordinatorOn(persistence, f.runtime);
        coordinator.recoverOnStartup();
        const limit = () =>
          coordinator.get(f.taskId)!.executions.find((execution) => execution.id === id)!.limit!;
        return { persistence, close, coordinator, limit };
      };
      const first = reopen();
      expect(first.persistence.getTeamExecution(id).state).toBe('waiting_resume');
      first.persistence.raiseTeamLimit({
        teamId: f.teamId,
        executionId: id,
        expectedRevision: first.persistence.getTeam(f.teamId).revision,
        live: new Map(),
        now: new Date().toISOString(),
      });
      first.close();
      const second = reopen();
      expect(second.persistence.getTeamExecution(id).state).toBe('waiting_resume');
      expect(second.limit()).toMatchObject({
        limit: { tokens: 2_000 },
        stopped: { scope: 'work' },
      });
      expect(f.runtime.inputs).toHaveLength(1);
      await second.coordinator.continuePastLimit({
        taskId: f.taskId,
        executionId: id,
        expectedRevision: second.persistence.getTeam(f.teamId).revision,
      });
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      // もう上がっているので、続けるだけ。
      expect(second.limit()).toMatchObject({ limit: { tokens: 2_000 }, stopped: null });
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(second.persistence.getTeamExecution(id).state).toBe('completed'));
    }, 70_000);

    it('利用者が止めた作業は、上げて続けるでは動かない', async () => {
      const f = await limitedTeam();
      const id = await stoppedWork(f);
      const seen = f.revision();
      await f.coordinator.endAtLimit(f.taskId, id);
      expect(f.state(id)).toBe('canceled');
      await expect(press(f, id, seen)).rejects.toThrow();
      await expect(press(f, id)).rejects.toThrow();
      await expect(f.coordinator.endAtLimit(f.taskId, id)).rejects.toThrow();
      await press(f, null);
      expect(f.runtime.inputs).toHaveLength(1);
      expect(f.persistence.getTeam(f.teamId).budget['raises']).toBeUndefined();
    }, 70_000);

    it('「全部止める」の後は動かない', async () => {
      const f = await limitedTeam();
      const id = await stoppedWork(f);
      await f.coordinator.stopAll(f.taskId);
      await expect(press(f, id)).rejects.toThrow();
      expect(f.state(id)).toBe('canceled');
      expect(f.runtime.inputs).toHaveLength(1);
    }, 70_000);

    it('隔離中・終わったと確かめられない作業は、理由を見せて動かさない', async () => {
      const f = await limitedTeam({ workspace: gitWorkspace() });
      const id = await stoppedWork(f);
      const runtime = Object.assign(f.runtime, { hasUnsettledWorker: (): boolean => true });
      expect(f.summary(id).limit!.stopped!.blockedReason).toContain('終わったことを');
      await expect(press(f, id)).rejects.toThrow('終わったことを');
      runtime.hasUnsettledWorker = () => false;
      const isolation = f.persistence.getTeamExecutionIsolation(id)!;
      vi.spyOn(f.persistence, 'getTeamExecutionIsolation').mockReturnValue({
        ...isolation,
        phase: 'quarantined',
      });
      expect(f.summary(id).limit!.stopped!.blockedReason).toContain('隔離中');
      await expect(press(f, id)).rejects.toThrow('隔離中');
      expect(f.persistence.getTeam(f.teamId).budget['raises']).toBeUndefined();
      expect(f.runtime.inputs).toHaveLength(1);
    }, 130_000);

    it('Leader の道具からは、再開も引き上げもできない', async () => {
      const f = await limitedTeam();
      const id = await stoppedWork(f);
      const before = f.persistence.getTeam(f.teamId);
      const turn = { contextOwner: { type: 'turn' as const, id: 'leader-turn' } };
      const refused = await executeTeamTool(
        f.coordinator,
        f.taskId,
        'team_resume_execution',
        { executionId: id },
        turn,
      );
      expect(JSON.stringify(refused)).toContain('利用者が画面で');
      await expect(
        f.coordinator.resumeExecution(f.taskId, id, null, 'workspace-write', turn.contextOwner),
      ).rejects.toThrow('利用者が画面で');
      expect(f.state(id)).toBe('waiting_resume');
      expect(f.persistence.getTeam(f.teamId)).toEqual(before);
      expect(f.runtime.inputs).toHaveLength(1);
      // 画面の「再開」も、上限が上がるまでは断る。
      await expect(f.coordinator.resumeExecution(f.taskId, id)).rejects.toThrow('上げて続ける');
    }, 70_000);

    it('合計の上限では全員が止まり、新しい作業は待ち、1 回の操作で全部続く', async () => {
      const f = await limitedTeam({ workers: 3, team: { tokens: 1_500 } });
      const first = await f.start(0);
      const second = await f.start(1);
      f.runtime.use(f.workers[0]!, 800);
      f.runtime.use(f.workers[1]!, 700);
      for (const id of [first, second]) {
        await soon(() => expect(f.state(id)).toBe('waiting_resume'));
        expect(f.reasons(id)).toEqual(['limit_team_tokens']);
      }
      expect(f.reports()).toHaveLength(2);
      const { executionId: third } = await f.coordinator.assignTask({
        taskId: f.taskId,
        targetAgentId: f.workers[2]!,
        content: '後から頼んだ仕事',
        doneCriteria: ['できている'],
      });
      await soon(() =>
        expect(f.summary(third)).toMatchObject({ state: 'queued', queueReason: 'budget' }),
      );
      expect(f.detail().limits).toMatchObject({
        reached: { kinds: ['tokens'], raiseTo: { tokens: 3_000 }, waitingExecutions: 1 },
        stoppedExecutions: 2,
      });
      // 1 件の側の操作では、合計の上限は上がらない。
      await expect(press(f, first)).rejects.toThrow();
      await press(f, null);
      await soon(() => expect(f.runtime.inputs).toHaveLength(5));
      expect(f.detail().limits).toMatchObject({
        reached: null,
        limit: { tokens: 3_000 },
        stoppedExecutions: 0,
      });
      await soon(() => expect(f.workers.every((id) => f.runtime.isRunning(id))).toBe(true));
      for (const worker of f.workers) f.runtime.finish(worker);
      for (const id of [first, second, third])
        await soon(() => expect(f.state(id)).toBe('completed'));
    }, 70_000);
  });
else
  describe('上げて続ける Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-limit-continue.test.ts', 290_000);
      expect(result.passed, result.output).toBe(true);
    }, 300_000);
  });
