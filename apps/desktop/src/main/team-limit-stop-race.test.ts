import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import {
  cleanUpLimitFixtures,
  gitWorkspace,
  limitedTeam,
  soon,
  type LimitedTeam,
} from './team-limit-test-fixture';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  cleanUpLimitFixtures();
});

const raiseTeam = (f: LimitedTeam) =>
  f.coordinator.continuePastLimit({
    taskId: f.taskId,
    executionId: null,
    expectedRevision: f.revision(),
  });
/** 終わらせるまで動き続ける道具を始める。 */
function longTool(f: LimitedTeam, worker: string): () => Promise<void> {
  let end!: () => void;
  const tool = f.coordinator.runWorkerTool(
    worker,
    () => new Promise<void>((resolve) => (end = resolve)),
  );
  return () => {
    end();
    return tool;
  };
}
const failOnce = (f: LimitedTeam, method: 'settleTeamBudget' | 'createTeamMessage') =>
  vi.spyOn(f.persistence, method).mockImplementationOnce(() => {
    throw new Error('SQLITE_FULL');
  });

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('上限の停止と重なる操作・失敗', () => {
    it('量の確定が 1 回失敗しても、再開待ちになり、続けられる', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      failOnce(f, 'settleTeamBudget');
      f.runtime.use(f.workers[0]!, 5_000);
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      expect(f.reports()).toHaveLength(1);
      expect(f.summary(id).limit!.stopped).toMatchObject({ kind: 'tokens', blockedReason: null });
    }, 70_000);

    it('止める前に担当が落ち、量の確定も失敗しても、取り消し・割り当て・全部止めるが返る', async () => {
      const f = await limitedTeam({ workers: 2 });
      const id = await f.start();
      const [worker, other] = f.workers;
      const endTool = longTool(f, worker!);
      f.runtime.use(worker!, 5_000);
      failOnce(f, 'settleTeamBudget');
      f.runtime.crash(worker!);
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      await endTool();
      expect((await f.coordinator.cancelExecution(f.taskId, id)).state).toBe('canceled');
      await f.start(1);
      await f.coordinator.stopAll(f.taskId);
      expect(f.runtime.isRunning(other!)).toBe(false);
    }, 70_000);

    it('停止の報告を保存できなくても、作業場所を隔離せず、続けられる', async () => {
      const f = await limitedTeam({ workspace: gitWorkspace() });
      const id = await f.start();
      failOnce(f, 'createTeamMessage');
      f.runtime.use(f.workers[0]!, 5_000);
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(false));
      expect(f.persistence.getTeamExecutionIsolation(id)?.phase).not.toBe('quarantined');
      expect(f.summary(id).limit!.stopped!.blockedReason).toBeNull();
    }, 130_000);

    it('止め損ねた取り消しは、後から上限に届いても取り消しのまま', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      f.runtime.beforeStop = () => Promise.reject(new Error('stop unconfirmed'));
      await expect(f.coordinator.cancelExecution(f.taskId, id)).rejects.toThrow();
      f.runtime.beforeStop = undefined;
      f.runtime.use(f.workers[0]!, 5_000);
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(false));
      await soon(() => expect(f.state(id)).toBe('canceled'));
      expect(f.reasons(id)).toEqual(['user_canceled']);
    }, 70_000);

    it('道具を断った担当は、合計を上げた後に止まり、同じ場所で自動で続く', async () => {
      const f = await limitedTeam({
        workers: 2,
        workspace: gitWorkspace(),
        team: { tokens: 1_500 },
        work: { tokens: 100_000 },
      });
      const id = await f.start(0);
      const other = await f.start(1);
      const [worker] = f.workers;
      const place = f.runtime.inputs.find((input) => input.worker.id === worker)!.workspacePath!;
      writeFileSync(join(place, 'half.txt'), '途中\n');
      const endTool = longTool(f, worker!);
      f.runtime.use(f.workers[1]!, 2_000);
      await soon(() => expect(f.state(other)).toBe('waiting_resume'));
      await expect(f.coordinator.runWorkerTool(worker!, async () => 1)).rejects.toThrow('上限');
      // 続くのは、止まった 1 件と、道具が終われば止まる 1 件。
      expect(f.detail().limits).toMatchObject({ stoppedExecutions: 2 });
      await raiseTeam(f);
      expect(f.detail().limits).toMatchObject({ reached: null, stoppedExecutions: 0 });
      await endTool();
      await soon(() => expect(f.runtime.inputs).toHaveLength(4));
      expect(f.reasons(id)[0]).toBe('limit_team_tokens');
      expect(existsSync(join(place, 'half.txt'))).toBe(true);
      expect(f.persistence.getTeamExecutionIsolation(id)?.phase).toBe('running');
      // 止まったままだと思わせる報告は、続ける 1 件の分は出さない。
      const told = f.detail().messages.filter(({ content }) => content.includes('上げて続ける'));
      expect(told.map(({ sourceAgentId }) => sourceAgentId)).toEqual([f.workers[1]]);
      await f.coordinator.stopAll(f.taskId);
    }, 130_000);

    it('止めている途中に合計を上げても、止まった後に全員が続く。先に止めれば続かない', async () => {
      for (const canceled of [false, true]) {
        const f = await limitedTeam({ workers: 2, team: { tokens: 1_500 } });
        const ids = [await f.start(0), await f.start(1)];
        const release: (() => void)[] = [];
        f.runtime.beforeStop = () => new Promise((resolve) => release.push(resolve));
        f.runtime.use(f.workers[0]!, 800);
        f.runtime.use(f.workers[1]!, 700);
        await soon(() => expect(release).toHaveLength(2));
        await raiseTeam(f);
        const stopping = canceled ? f.coordinator.cancelExecution(f.taskId, ids[0]!) : null;
        f.runtime.beforeStop = undefined;
        for (const go of release) go();
        await stopping;
        await soon(() => expect(f.runtime.inputs).toHaveLength(canceled ? 3 : 4));
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(f.runtime.inputs).toHaveLength(canceled ? 3 : 4);
        expect(ids.map(f.state)).toEqual([canceled ? 'canceled' : 'running', 'running']);
        await f.coordinator.stopAll(f.taskId);
      }
    }, 70_000);
  });
else
  describe('上限の停止と重なる操作・失敗 Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-limit-stop-race.test.ts', 290_000);
      expect(result.passed, result.output).toBe(true);
    }, 300_000);
  });
