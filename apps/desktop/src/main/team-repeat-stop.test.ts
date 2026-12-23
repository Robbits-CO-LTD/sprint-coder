import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_TEAM_BUDGET_LIMITS } from '@sprint-coder/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import { TeamLimitToolRefusedError } from './team-coordinator';
import {
  cleanUpLimitFixtures,
  gitWorkspace,
  limitedTeam,
  soon,
  type LimitedTeam,
} from './team-limit-test-fixture';
import { executeTeamTool } from './team-tools';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanUpLimitFixtures();
});

const call = { name: 'read_file', input: { path: 'a.ts' } };
/** 担当が、同じファイルを同じ中身のまま `times` 回読む。 */
async function repeat(f: LimitedTeam, times = 8): Promise<void> {
  for (let turn = 0; turn < times; turn += 1)
    await f.coordinator.runWorkerTool(f.workers[0]!, async () => ({ content: 'same' }), call);
}
async function repeatedWork(f: LimitedTeam): Promise<string> {
  const id = await f.start();
  await repeat(f);
  await soon(() => expect(f.state(id)).toBe('waiting_resume'));
  await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(false));
  return id;
}
const press = (f: LimitedTeam, executionId: string, instruction?: string) =>
  f.coordinator.continuePastLimit({
    taskId: f.taskId,
    executionId,
    expectedRevision: f.revision(),
    ...(instruction === undefined ? {} : { instruction }),
  });

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('同じ操作の繰り返しで止まる', () => {
    it('8 回で止まり、変更は残り、上限を上げずに同じ場所で続く', async () => {
      const f = await limitedTeam({ workspace: gitWorkspace() });
      const id = await f.start();
      const place = f.runtime.inputs[0]!.workspacePath!;
      writeFileSync(join(place, 'half.txt'), '途中\n');
      await repeat(f, 7);
      expect(f.runtime.stops).toEqual([]);
      await repeat(f, 1);
      await soon(() => expect(f.state(id)).toBe('waiting_resume'));
      expect(f.reasons(id)).toEqual(['repeated_operation']);
      expect(f.reports()).toHaveLength(1);
      expect(f.reports()[0]!.content).toContain('同じ操作');
      expect(f.reports()[0]!.content).not.toContain('使う量');
      expect(f.detail().workers.find(({ id }) => id === f.workers[0])!.currentActivity).toContain(
        '同じ操作',
      );
      const before = f.summary(id).limit!;
      expect(before.stopped).toEqual({
        scope: 'work',
        kind: 'repeat',
        raiseTo: before.limit,
        blockedReason: null,
      });
      expect(f.persistence.getTeamExecutionIsolation(id)?.phase).not.toBe('quarantined');

      const results = await Promise.allSettled([press(f, id), press(f, id)]);
      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      expect(f.runtime.inputs).toHaveLength(2);
      expect(f.runtime.inputs[1]!.workspacePath).toBe(place);
      expect(f.runtime.inputs[1]!.content).toContain('別の進め方');
      expect(existsSync(join(place, 'half.txt'))).toBe(true);
      expect(f.summary(id).limit).toMatchObject({ limit: before.limit, stopped: null });
      expect(f.persistence.getTeam(f.teamId).budget['raises']).toBeUndefined();
      // 続きは、また 0 から数える。
      await repeat(f, 7);
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(f.state(id)).toBe('completed'));
    }, 130_000);

    it.each(['上限を決めない Team', '前の数え方の Team'])(
      '%sでも止まり、続けられる',
      async (kind) => {
        const old = kind === '前の数え方の Team';
        const f = await limitedTeam(old ? { budget: DEFAULT_TEAM_BUDGET_LIMITS } : {});
        if (!old) {
          const { policy } = f.persistence.getTeam(f.teamId);
          await f.coordinator.updatePolicy({
            taskId: f.taskId,
            policy: { ...policy, budgetMode: 'unlimited' },
            expectedRevision: f.revision(),
          });
        }
        const before = f.persistence.getTeam(f.teamId);
        const id = await repeatedWork(f);
        expect(f.reasons(id)).toEqual(['repeated_operation']);
        expect(f.summary(id).limit!.stopped).toMatchObject({ kind: 'repeat', blockedReason: null });
        await press(f, id);
        await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
        const after = f.persistence.getTeam(f.teamId);
        expect(after.budget).toEqual(before.budget);
        expect(after.policy).toEqual(before.policy);
        f.runtime.finish(f.workers[0]!);
        await soon(() => expect(f.state(id)).toBe('completed'));
      },
      70_000,
    );

    it('普通の流れでは止まらない', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      const worker = f.workers[0]!;
      for (let turn = 0; turn < 20; turn += 1) {
        await repeat(f, 2);
        await f.coordinator.runWorkerTool(
          worker,
          async () => ({ state: 'committed', sagaId: String(turn) }),
          { name: 'apply_patch', input: { path: 'a.ts' } },
        );
        await executeTeamTool(
          f.coordinator,
          f.taskId,
          'team_get_status',
          {},
          {
            requesterAgentId: worker,
          },
        );
      }
      for (let turn = 0; turn < 20; turn += 1)
        await executeTeamTool(
          f.coordinator,
          f.taskId,
          'team_get_status',
          {},
          {
            requesterAgentId: worker,
          },
        );
      expect(f.runtime.stops).toEqual([]);
      f.runtime.finish(worker);
      await soon(() => expect(f.state(id)).toBe('completed'));
    }, 70_000);

    it('ほかの道具の途中では切らず、次の道具は断り、上限の変更があっても止まる', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      const worker = f.workers[0]!;
      let finishTool!: () => void;
      const tool = f.coordinator.runWorkerTool(
        worker,
        () => new Promise<void>((resolve) => (finishTool = resolve)),
      );
      await repeat(f);
      const { policy } = f.persistence.getTeam(f.teamId);
      await f.coordinator.updatePolicy({
        taskId: f.taskId,
        policy: { ...policy, budgetMode: 'unlimited' },
        expectedRevision: f.revision(),
      });
      const refused = await repeat(f, 1).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(TeamLimitToolRefusedError);
      expect(String(refused)).toContain('同じ操作');
      expect(f.runtime.stops).toEqual([]);
      finishTool();
      await tool;
      await soon(() => expect(f.reasons(id)).toEqual(['repeated_operation']));
    }, 70_000);

    it('続けられるのは利用者だけ。止めた作業は動かない', async () => {
      const f = await limitedTeam();
      const id = await repeatedWork(f);
      const refused = await executeTeamTool(
        f.coordinator,
        f.taskId,
        'team_resume_execution',
        { executionId: id },
        { contextOwner: { type: 'turn', id: 'leader-turn' } },
      );
      expect(JSON.stringify(refused)).toContain('利用者が画面で「続ける」');
      await expect(f.coordinator.steerExecution(f.taskId, id, '別の事を')).rejects.toThrow();
      expect(f.state(id)).toBe('waiting_resume');
      await f.coordinator.endAtLimit(f.taskId, id);
      expect(f.state(id)).toBe('canceled');
      await expect(press(f, id, '別の作り方で')).rejects.toThrow();
      expect(f.runtime.inputs).toHaveLength(1);
    }, 70_000);

    it('止める途中の取り消しは、取り消しになる', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      let stopNow!: () => void;
      f.runtime.beforeStop = () => new Promise((resolve) => (stopNow = resolve));
      await repeat(f);
      await soon(() => expect(f.runtime.stops).toHaveLength(1));
      const canceled = f.coordinator.cancelExecution(f.taskId, id);
      await new Promise((resolve) => setTimeout(resolve, 50));
      stopNow();
      expect((await canceled).state).toBe('canceled');
      expect(f.reasons(id)).toEqual(['user_canceled']);
      expect(f.reports()).toEqual([]);
    }, 70_000);

    it('指示を変えて続けられる。Team の合計を上げる時は変えられない', async () => {
      const f = await limitedTeam();
      const id = await repeatedWork(f);
      const input = {
        taskId: f.taskId,
        expectedRevision: f.revision(),
        instruction: '別の作り方で',
      };
      await expect(
        f.coordinator.continuePastLimit({ ...input, executionId: null }),
      ).rejects.toThrow('作業 1 件');
      const results = await Promise.allSettled([
        f.coordinator.continuePastLimit({ ...input, executionId: id }),
        f.coordinator.continuePastLimit({ ...input, executionId: id }),
      ]);
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      expect(f.runtime.inputs[1]!.content).toContain('別の作り方で');
      expect(f.runtime.inputs[1]!.content).not.toContain('ゲームを作る');
      expect(f.summary(id).instructionRevision).toBe(2);
    }, 70_000);

    it('止まった時に量の上限にも届いていれば、上限の方を見せる', async () => {
      const f = await limitedTeam();
      const id = await f.start();
      f.runtime.beforeStop = async () => {
        f.runtime.use(f.workers[0]!, 1_200);
      };
      await repeat(f);
      await soon(() => expect(f.reasons(id)).toEqual(['repeated_operation']));
      expect(f.summary(id).limit!.stopped).toMatchObject({
        kind: 'tokens',
        raiseTo: { tokens: 2_000 },
      });
    }, 70_000);

    it('直接の依頼も止まり、理由が残る', async () => {
      const f = await limitedTeam();
      const sent = f.coordinator.sendToWorker({
        taskId: f.taskId,
        targetAgentId: f.workers[0]!,
        content: '見てほしい',
      });
      const failed = expect(sent).rejects.toThrow('同じ操作');
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      await repeat(f);
      await failed;
    }, 70_000);
  });
else
  describe('同じ操作の繰り返しで止まる Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-repeat-stop.test.ts', 290_000);
      expect(result.passed, result.output).toBe(true);
    }, 300_000);
  });
