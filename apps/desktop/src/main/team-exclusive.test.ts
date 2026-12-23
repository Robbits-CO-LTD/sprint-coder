import { afterEach, describe, expect, it, vi } from 'vitest';
import { teamExclusiveResourceSchema, teamResourceWaitText } from '@sprint-coder/contracts';
import { runTestFileInElectron } from './electron-test-runtime';
import { TeamExecutionScheduler, type TeamExecutionJob } from './team-execution-scheduler';
import { cleanUpLimitFixtures, limitedTeam, soon } from './team-limit-test-fixture';
import { teamStatusSummary } from './team-status';
import { executeTeamTool } from './team-tools';

afterEach(() => cleanUpLimitFixtures());

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** 終わらせる操作を持つ作業を頼む。 */
function harness(limit = 8) {
  const scheduler = new TeamExecutionScheduler(limit);
  const started: string[] = [];
  const finish = new Map<string, (error?: Error) => void>();
  const submit = (id: string, extra: Partial<TeamExecutionJob> = {}) =>
    scheduler.submit({
      executionId: id,
      workerId: `w-${id}`,
      teamId: 'team',
      teamLimit: 8,
      ...extra,
      run: () => {
        started.push(id);
        return new Promise<void>((resolve, reject) =>
          finish.set(id, (error) => (error === undefined ? resolve() : reject(error))),
        );
      },
    });
  return { scheduler, started, finish, submit };
}

describe('同じ資源を使う仕事の順番待ち', () => {
  it('同じ資源は 1 つずつ始め、違う資源と指定なしは並行で始める', async () => {
    const h = harness();
    const changed = vi.fn();
    h.submit('a', { exclusive: 'build' });
    h.submit('b', { exclusive: 'build', onResourceWaitChanged: changed });
    h.submit('c', { exclusive: 'device' });
    h.submit('d');
    h.submit('other', { exclusive: 'build', teamId: 'other' });
    await flush();
    expect(h.started).toEqual(['a', 'c', 'd', 'other']);
    expect(h.scheduler.waitingForResource('b')).toBe('build');
    expect(h.scheduler.waitingForResource('a')).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
    h.finish.get('a')!();
    await flush();
    expect(h.started).toContain('b');
    expect(h.scheduler.waitingForResource('b')).toBeNull();
    // 始まった事は実行の状態で伝わるので、ここでは知らせない。
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('失敗・始める前の取り消し・やり直しでも空く', async () => {
    const h = harness();
    h.submit('a', { exclusive: 'full-test' });
    h.submit('b', { exclusive: 'full-test' });
    h.submit('c', { exclusive: 'full-test' });
    await flush();
    // 始める前（準備中）の取り消し。
    expect(h.scheduler.cancelQueued('a')).toBe(true);
    h.finish.get('a')!(new Error('fixture'));
    await flush();
    expect(h.started).toEqual(['a', 'b']);
    // 利用制限の待ちで後からやり直す間は、ほかが使える。やり直しも同じ資源を使う。
    h.scheduler.requeueActive('b', {
      executionId: 'b',
      workerId: 'w-b',
      teamId: 'team',
      teamLimit: 8,
      run: () => {
        h.started.push('b2');
        return Promise.resolve();
      },
    });
    h.finish.get('b')!();
    await flush();
    expect(h.started).toEqual(['a', 'b', 'c']);
    expect(h.scheduler.waitingForResource('b')).toBe('full-test');
    h.finish.get('c')!();
    await flush();
    expect(h.started).toEqual(['a', 'b', 'c', 'b2']);
  });

  it('同時実行の枠が埋まっていても、待っている理由を知らせる', async () => {
    const h = harness(1);
    const changed = vi.fn();
    h.submit('a', { exclusive: 'build' });
    h.submit('b', { exclusive: 'build', onResourceWaitChanged: changed });
    await flush();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(h.scheduler.waitingForResource('b')).toBe('build');
  });

  it('資源を待つ仕事を、同じ担当の後の仕事が追い越さない', async () => {
    const h = harness();
    const workerWait = vi.fn();
    h.submit('a', { exclusive: 'build' });
    h.submit('first', { exclusive: 'build', workerId: 'w2' });
    h.submit('second', { workerId: 'w2', onWorkerWaitChanged: workerWait });
    h.submit('free');
    await flush();
    expect(h.started).toEqual(['a', 'free']);
    // 後の仕事は「同じ担当の前の仕事を待っている」と出る。
    expect(h.scheduler.snapshot().waitingWorkerExecutionIds).toEqual(['second']);
    expect(workerWait).toHaveBeenLastCalledWith(true);
    h.finish.get('a')!();
    await flush();
    expect(h.started).toEqual(['a', 'free', 'first']);
    h.finish.get('first')!();
    await flush();
    expect(h.started).toEqual(['a', 'free', 'first', 'second']);
  });

  it('資源を待つ前の仕事を取り消すと、後の仕事が始まる', async () => {
    const h = harness();
    h.submit('a', { exclusive: 'build' });
    h.submit('first', { exclusive: 'build', workerId: 'w2' });
    h.submit('second', { workerId: 'w2' });
    await flush();
    expect(h.scheduler.cancelQueued('first')).toBe(true);
    await flush();
    expect(h.started).toEqual(['a', 'second']);
  });

  it('決まった一覧だけを受け、平易な文で言う', () => {
    expect(teamExclusiveResourceSchema.options).toEqual([
      'full-test',
      'game-engine',
      'build',
      'device',
    ]);
    expect(teamResourceWaitText('build')).toBe('ほかの担当のビルドが終わるのを待っています');
  });
});

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('同じ資源を使う仕事の順番待ち（DB）', () => {
    const assign = (
      f: Awaited<ReturnType<typeof limitedTeam>>,
      worker: number,
      exclusive?: string,
    ) =>
      executeTeamTool(f.coordinator, f.taskId, 'team_assign_task', {
        workerId: f.workers[worker]!,
        objective: 'ビルドする',
        doneCriteria: ['できている'],
        ...(exclusive === undefined ? {} : { exclusive }),
      }) as Promise<{ ok: boolean; executionId: string }>;

    it('2 件目は待ち、理由が読め、1 件目を止めると自動で始まる', async () => {
      const f = await limitedTeam({ workers: 3 });
      const first = await assign(f, 0, 'build');
      const second = await assign(f, 1, 'build');
      const plain = await assign(f, 2);
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      expect(f.state(second.executionId)).toBe('queued');
      expect(f.state(plain.executionId)).toBe('running');
      expect(f.summary(second.executionId).waitingForResource).toBe('build');
      expect(f.summary(first.executionId)).not.toHaveProperty('waitingForResource');
      expect(f.summary(plain.executionId)).not.toHaveProperty('waitingForResource');
      expect(JSON.stringify(teamStatusSummary(f.detail()).team)).toContain(
        'ほかの担当のビルドが終わるのを待っています',
      );
      await f.coordinator.cancelExecution(f.taskId, first.executionId);
      await soon(() => expect(f.state(second.executionId)).toBe('running'));
      expect(f.summary(second.executionId)).not.toHaveProperty('waitingForResource');
    }, 70_000);

    it('Manager には付けられず、仕事を作らない', async () => {
      const f = await limitedTeam({ workers: 1 });
      const manager = await f.coordinator.hireWorker(
        {
          taskId: f.taskId,
          role: 'manager',
          objective: 'manage',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        },
        { maxDirectChildren: 2, maxDelegationLevels: 1, allowManagerChildren: false },
      );
      f.workers.push(manager.id);
      expect(await assign(f, 1, 'build')).toMatchObject({ ok: false });
      expect(f.persistence.listTeamExecutions(f.teamId)).toHaveLength(0);
    }, 70_000);

    it('一覧に無い値は断り、仕事を作らない', async () => {
      const f = await limitedTeam({ workers: 1 });
      await expect(assign(f, 0, 'everything')).rejects.toThrow();
      expect(f.persistence.listTeamExecutions(f.teamId)).toHaveLength(0);
    }, 70_000);
  });
else
  describe('同じ資源を使う仕事の順番待ち Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-exclusive.test.ts', 170_000);
      expect(result.passed, result.output).toBe(true);
    }, 180_000);
  });
