import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import { SqlitePersistenceClient } from './persistence';
import { TeamAutoContinue } from './team-auto-continue';
import {
  checkTeamDependencies,
  planTeamAssignmentOrder,
  teamDependenciesMet,
  teamDependencyViews,
} from './team-dependencies';
import { TeamExecutionScheduler } from './team-execution-scheduler';
import {
  cleanUpLimitFixtures,
  limitedTeam,
  MeteredRuntime,
  soon,
  type LimitedTeam,
} from './team-limit-test-fixture';
import { executeTeamTool } from './team-tools';

afterEach(() => cleanUpLimitFixtures());

const execution = (
  id: string,
  state: string,
  assignedAt = '2026-01-01T00:00:00.000Z',
  objective = '絵を作る',
) => ({
  id,
  state,
  assigneeAgentId: `worker-${id}`,
  createdByAgentId: 'leader',
  accessMode: 'read-only',
  assignedAt,
  completedAt: ['completed', 'failed', 'canceled'].includes(state)
    ? '2026-01-02T00:00:00.000Z'
    : null,
  instruction: { content: objective },
});
const on = (executionId: string, dependsOnId: string, kind: 'artifact' | 'order' = 'artifact') => ({
  executionId,
  dependsOnId,
  kind,
  reason: null,
});

describe('仕事の依存の判定', () => {
  it('親へ戻る待ちだけを断り、循環、完了済みの仕事、ただの順番で誤って断らない', () => {
    const list = [
      execution('parent', 'running'),
      execution('a', 'queued'),
      execution('b', 'queued'),
      execution('done', 'completed'),
    ];
    const check = (waits: ReturnType<typeof on>[]) =>
      checkTeamDependencies(
        [{ executionId: 'a', kind: 'same-place' }],
        list,
        new Set(['worker-manager', 'worker-parent']),
        teamDependencyViews(list, waits),
      );
    const cycle = [on('a', 'b'), on('b', 'a')];
    expect(() => check([...cycle, on('b', 'parent')])).toThrow('互いに待って進みません');
    expect(() =>
      check([...cycle, on('b', 'parent', 'order'), on('a', 'done'), on('done', 'parent')]),
    ).not.toThrow();
  });

  it.each(['failed', 'canceled'])('直接・間接の待ちを %s の後任で判定する', (state) => {
    const list = [
      execution('old', state),
      execution('waiter', 'queued'),
      execution('next', 'running', '2026-01-03T00:00:00.000Z'),
    ];
    const check = (executionId: string) =>
      checkTeamDependencies(
        [{ executionId, kind: 'artifact' }],
        list,
        new Set(['worker-next']),
        teamDependencyViews(list, [on('waiter', 'old')]),
      );
    expect(() => check('old')).toThrow('互いに待って進みません');
    expect(() => check('waiter')).toThrow('互いに待って進みません');
    list.push(execution('done', 'completed', '2026-01-04T00:00:00.000Z'));
    expect(() => check('waiter')).not.toThrow();
  });

  it('ただの順番は止めず、ほかは完了まで待つ', () => {
    const views = teamDependencyViews(
      [execution('a', 'running'), execution('b', 'queued'), execution('c', 'queued')],
      [on('b', 'a'), on('c', 'a', 'order')],
    );
    expect(teamDependenciesMet(views.get('b'))).toBe(false);
    expect(teamDependenciesMet(views.get('c'))).toBe(true);
  });

  it('失敗は先の仕事まで行き止まりになり、後任が終えれば解ける', () => {
    const list = [execution('a', 'failed'), execution('b', 'queued'), execution('c', 'queued')];
    const waits = [on('b', 'a'), on('c', 'b')];
    const blocked = teamDependencyViews(list, waits);
    expect(blocked.get('b')).toMatchObject([{ state: 'blocked', endedAs: 'failed' }]);
    expect(blocked.get('c')).toMatchObject([{ state: 'blocked', endedAs: 'failed' }]);
    const later = '2026-01-03T00:00:00.000Z';
    const running = execution('d', 'running', later, '絵を作る（後任）');
    expect(teamDependencyViews([...list, running], waits).get('b')).toMatchObject([
      { executionId: 'd', state: 'waiting' },
    ]);
    const done = execution('d', 'completed', later);
    expect(teamDependencyViews([...list, done], waits).get('b')).toMatchObject([
      { executionId: 'd', state: 'done' },
    ]);
    const other = execution('e', 'completed', later, '音を作る');
    expect(teamDependencyViews([...list, other], waits).get('b')).toMatchObject([
      { state: 'blocked' },
    ]);
  });

  it('後任が待つ側に依存する時は後任にせず、行き止まりにする', () => {
    const later = '2026-01-03T00:00:00.000Z';
    const views = teamDependencyViews(
      [execution('f', 'failed'), execution('w', 'queued'), execution('s', 'queued', later)],
      [on('w', 'f'), on('s', 'w')],
    );
    expect(views.get('w')).toMatchObject([{ executionId: 'f', state: 'blocked' }]);
    expect(views.get('s')).toMatchObject([{ state: 'blocked' }]);
  });

  it('同じ依頼の中の循環と自分自身は断り、順番は相手が先になる', () => {
    const wait = (assignment: number) =>
      ({ dependsOn: [{ assignment, kind: 'artifact' }] }) as const;
    expect(planTeamAssignmentOrder([wait(1), {}]).order).toEqual([1, 0]);
    const cycle = planTeamAssignmentOrder([wait(1), wait(0), {}]);
    expect(cycle.order).toEqual([2]);
    expect(cycle.refused.get(1)?.message).toContain('循環');
    expect(planTeamAssignmentOrder([wait(0)]).refused.get(0)?.message).toContain('自分自身');
    expect(planTeamAssignmentOrder([wait(3)]).refused.has(0)).toBe(true);
  });
});

type Result = { results: { ok: boolean; executionId?: string; message?: string }[] };

async function assignBoth(f: LimitedTeam, kind = 'artifact') {
  const result = (await executeTeamTool(f.coordinator, f.taskId, 'team_assign_tasks', {
    assignments: [
      {
        workerId: f.workers[1]!,
        objective: '画面を作る',
        doneCriteria: ['できている'],
        dependsOn: [{ assignment: 1, kind, reason: '絵を使う' }],
      },
      { workerId: f.workers[0]!, objective: '絵を作る', doneCriteria: ['できている'] },
    ],
  })) as Result;
  return { waiter: result.results[0]!.executionId!, first: result.results[1]!.executionId! };
}

async function waitForTwo(f: LimitedTeam, reverse = false) {
  const assign = async (worker: number, content: string, ids: string[] = []) =>
    (
      await f.coordinator.assignTask({
        taskId: f.taskId,
        targetAgentId: f.workers[worker]!,
        content,
        doneCriteria: ['できている'],
        dependsOn: ids.map((executionId) => ({ executionId, kind: 'artifact' })),
      })
    ).executionId;
  const a = await assign(0, '絵を作る');
  const b = await assign(1, '音を作る');
  const waiter = await assign(2, 'まとめる', reverse ? [b, a] : [a, b]);
  await soon(() => expect(f.runtime.inputs).toHaveLength(2));
  return { a, b, waiter };
}

async function teamAfterTurn(workers = 2) {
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
  return { auto, turns };
}

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('仕事の依存（DB）', () => {
    it.each(['直接', '別の Manager の部下経由'])(
      '自分の完了を待つ相手は単発でも一括でも断る（%s）',
      async (route) => {
        const f = await teamAfterTurn(1);
        const hire = (role: string, parent?: string) =>
          f.coordinator.hireWorkerAs(
            {
              taskId: f.taskId,
              role,
              objective: 'work',
              contextInheritancePolicy: 'none',
              writeCapable: false,
            },
            parent ?? f.persistence.getTeam(f.teamId).leaderAgentId,
            parent === undefined
              ? { maxDirectChildren: 1, maxDelegationLevels: 1, allowManagerChildren: false }
              : null,
          );
        const assign = (targetAgentId: string) => ({
          targetAgentId,
          content: 'work',
          doneCriteria: ['done'],
        });
        const manager = await hire('Manager');
        const child = await hire('child', manager.id);
        const current = await f.coordinator.assignTask({ taskId: f.taskId, ...assign(manager.id) });
        await soon(() => expect(f.runtime.isRunning(manager.id)).toBe(true));
        const dependsOn = [{ executionId: current.executionId, kind: 'artifact' }] as const;
        const other = route === '直接' ? null : await hire('other');
        const target = await f.coordinator.assignTask({
          taskId: f.taskId,
          ...assign(other?.id ?? f.workers[0]!),
          ...(other === null ? { dependsOn } : {}),
        });
        if (other !== null) {
          await soon(() => expect(f.runtime.isRunning(other.id)).toBe(true));
          const helper = await hire('helper', other.id);
          await f.coordinator.assignTaskAs(
            { taskId: f.taskId, ...assign(helper.id), dependsOn },
            other.id,
          );
        }
        const request = {
          ...assign(child.id),
          dependsOn: [{ executionId: target.executionId, kind: 'same-place' }] as const,
        };
        await expect(
          f.coordinator.assignTaskAs({ taskId: f.taskId, ...request }, manager.id),
        ).rejects.toThrow('互いに待って進みません');
        const results = await f.coordinator.assignTasks(f.taskId, [request], manager.id);
        expect(results).toMatchObject([
          { ok: false, error: { message: expect.stringContaining('互いに待って進みません') } },
        ]);
        expect(
          f.persistence
            .listTeamExecutions(f.teamId)
            .some(({ assigneeAgentId }) => assigneeAgentId === child.id),
        ).toBe(false);
      },
      70_000,
    );

    it('前の仕事が終わるまで始めず、終わったら自動で始まる', async () => {
      const f = await teamAfterTurn();
      const { waiter, first } = await assignBoth(f);
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      expect(f.runtime.inputs).toHaveLength(1);
      expect(f.state(waiter)).toBe('queued');
      expect(f.summary(waiter).dependsOn).toEqual([
        { executionId: first, kind: 'artifact', reason: '絵を使う', state: 'waiting' },
      ]);
      const status = await executeTeamTool(f.coordinator, f.taskId, 'team_get_status', {});
      expect(JSON.stringify(status)).toContain('waitsFor');
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(f.runtime.isRunning(f.workers[1]!)).toBe(true));
      expect(f.runtime.inputs).toHaveLength(2);
      f.runtime.finish(f.workers[1]!);
      await soon(() => expect(f.state(waiter)).toBe('completed'));
    }, 70_000);

    it('ただの順番は待たずに並んで始まる', async () => {
      const f = await teamAfterTurn();
      await assignBoth(f, 'order');
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
    }, 70_000);

    it('無い ID と自分自身は、分かる文で断る', async () => {
      const f = await teamAfterTurn();
      const assign = (dependsOn: unknown) =>
        executeTeamTool(f.coordinator, f.taskId, 'team_assign_task', {
          workerId: f.workers[0]!,
          objective: '作る',
          doneCriteria: ['できている'],
          dependsOn,
        });
      expect(await assign([{ executionId: 'nothing', kind: 'artifact' }])).toMatchObject({
        ok: false,
        error: 'TeamDependencyError',
        message: expect.stringContaining('この Team にありません') as string,
      });
      expect(await assign([{ assignment: 0, kind: 'artifact' }])).toMatchObject({
        ok: false,
        message: expect.stringContaining('自分自身') as string,
      });
      expect(f.persistence.listTeamExecutions(f.teamId)).toHaveLength(0);
    }, 70_000);

    it('前の仕事が取り消されたら Leader を 1 回だけ起こし、理由を渡す', async () => {
      const f = await teamAfterTurn();
      const { waiter, first } = await assignBoth(f);
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      await f.coordinator.cancelExecution(f.taskId, first);
      await soon(() => expect(f.state(first)).toBe('canceled'));
      expect(f.coordinator.hasBusyWorkers(f.taskId, { progressingOnly: true })).toBe(false);
      expect(f.state(waiter)).toBe('queued');
      expect(f.summary(waiter).dependsOn).toMatchObject([
        { state: 'blocked', endedAs: 'canceled' },
      ]);
      const h = autoContinue(f);
      h.auto.continueNow(f.taskId);
      expect(h.turns).toHaveLength(1);
      const guidance = f.persistence
        .prepareContext(f.taskId, h.turns[0]!)
        .fragments.find(({ id }) => id.startsWith('team-auto-continue:'))!.content;
      expect(guidance).toContain(`- ${waiter}: 待っていた ${first} が canceled`);
      finishTurn(f, h.turns[0]!);
      h.auto.turnEnded(f.taskId, h.turns[0]!, 'completed');
      expect(f.persistence.getTeamAutoContinueStatus(f.taskId).state).toBe('idle');
      expect(f.runtime.inputs).toHaveLength(1);

      // 開き直しても待ちは残り、始まらず、もう一度は起こさない。
      expect(f.persistence.getTeamDependencyViews(f.teamId).get(waiter)).toMatchObject([
        { state: 'blocked' },
      ]);
      h.auto.dispose();
    }, 70_000);

    it.each([
      ['AB', '停止先行'],
      ['BA', '停止先行'],
      ['AB', '失敗先行'],
      ['BA', '失敗先行'],
    ])(
      '利用者の停止と通常失敗を区別し、一度だけ知らせる（%s、%s）',
      async (order, timing) => {
        const f = await teamAfterTurn(3);
        const { a, b, waiter } = await waitForTwo(f, order === 'BA');
        const fail = async () => {
          f.runtime.finish(f.workers[1]!, 'failed');
          await soon(() => expect(f.state(b)).toBe('failed'));
        };
        if (timing === '失敗先行') await fail();
        await f.coordinator.stopWorker(f.taskId, f.workers[0]!, { byUser: true });
        await soon(() => expect(f.state(a)).toBe('canceled'));
        if (timing === '停止先行') {
          expect(f.persistence.getTeamAutoContinueStatus(f.taskId).state).toBe('idle');
          await fail();
        }
        const h = autoContinue(f);
        h.auto.continueNow(f.taskId);
        expect(h.turns).toHaveLength(1);
        const guidance = f.persistence
          .prepareContext(f.taskId, h.turns[0]!)
          .fragments.find(({ id }) => id.startsWith('team-auto-continue:'))!.content;
        expect(guidance).toContain(
          `- ${waiter}: 待っていた ${b} が failed（利用者が止めた ${a} は頼み直さない）`,
        );
        // Leader が結果を読んだ形にする。残る起こす理由は、始められない仕事だけになる。
        f.persistence.markLeaderHandledTeamOutcomes(
          f.taskId,
          f.persistence.getLatestTeamSeqs(f.taskId),
        );
        finishTurn(f, h.turns[0]!);
        h.auto.turnEnded(f.taskId, h.turns[0]!, 'completed');
        h.auto.dispose();
        f.close();
        const reopened = new SqlitePersistenceClient(f.path);
        try {
          const waits = reopened.getTeamDependencyViews(f.teamId).get(waiter)!;
          expect(waits.filter((wait) => wait.stoppedByUser)).toMatchObject([{ executionId: a }]);
          expect(waits.find((wait) => wait.executionId === b)?.endedAs).toBe('failed');
          expect(reopened.getTeamAutoContinueStatus(f.taskId).state).toBe('idle');
        } finally {
          reopened.close();
        }
      },
      70_000,
    );

    it('同時に止めた二つの仕事を待つ行には両方とも印を付ける', async () => {
      const f = await teamAfterTurn(3);
      const { a, b, waiter } = await waitForTwo(f);
      f.persistence.silenceTeamDependencyWaiters(f.teamId, [a, b], new Date().toISOString());
      for (const id of [a, b]) await f.coordinator.cancelExecution(f.taskId, id);
      await soon(() =>
        expect(f.summary(waiter).dependsOn).toMatchObject([
          { executionId: a, stoppedByUser: true },
          { executionId: b, stoppedByUser: true },
        ]),
      );
      expect(f.persistence.getTeamAutoContinueStatus(f.taskId).state).toBe('idle');
    }, 70_000);

    it.each(['artifact', 'chain'])(
      '人が担当を止めた後は、待つ仕事があっても Leader を起こさない（%s）',
      async (shape) => {
        const f = await teamAfterTurn(3);
        const { waiter, first } = await assignBoth(f);
        if (shape === 'chain')
          await executeTeamTool(f.coordinator, f.taskId, 'team_assign_task', {
            workerId: f.workers[2]!,
            objective: '確かめる',
            doneCriteria: ['できている'],
            dependsOn: [{ executionId: waiter, kind: 'artifact' }],
          });
        await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
        await f.coordinator.stopWorker(f.taskId, f.workers[0]!, { byUser: true });
        await soon(() => expect(f.state(first)).toBe('canceled'));
        expect(f.summary(waiter).dependsOn).toMatchObject([{ state: 'blocked' }]);
        expect(f.persistence.getTeamAutoContinueStatus(f.taskId).state).toBe('idle');
        expect(f.runtime.inputs).toHaveLength(1);
      },
      70_000,
    );

    it('Manager が頼んだ仕事が始められなくなった時も Leader を起こす', async () => {
      const f = await teamAfterTurn(1);
      const hire = (role: string, parent: string, delegation?: object) =>
        f.coordinator.hireWorkerAs(
          {
            taskId: f.taskId,
            role,
            objective: 'work',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          },
          parent,
          delegation as never,
        );
      const manager = await hire('Manager', f.persistence.getTeam(f.teamId).leaderAgentId, {
        maxDirectChildren: 2,
        maxDelegationLevels: 1,
        allowManagerChildren: false,
      });
      const child = async (role: string, dependsOn?: string) => {
        const worker = await hire(role, manager.id);
        const { executionId } = await f.coordinator.assignTaskAs(
          {
            taskId: f.taskId,
            targetAgentId: worker.id,
            content: role,
            doneCriteria: ['できている'],
            ...(dependsOn === undefined
              ? {}
              : { dependsOn: [{ executionId: dependsOn, kind: 'artifact' as const }] }),
          },
          manager.id,
        );
        return { workerId: worker.id, executionId };
      };
      const first = await child('a');
      const waiter = await child('b', first.executionId);
      await soon(() => expect(f.runtime.isRunning(first.workerId)).toBe(true));
      f.runtime.finish(first.workerId, 'failed');
      await soon(() => expect(f.state(first.executionId)).toBe('failed'));
      const h = autoContinue(f);
      h.auto.continueNow(f.taskId);
      expect(h.turns).toHaveLength(1);
      const guidance = f.persistence
        .prepareContext(f.taskId, h.turns[0]!)
        .fragments.find(({ id }) => id.startsWith('team-auto-continue:'))!.content;
      expect(guidance).toContain(`- ${waiter.executionId}: 待っていた ${first.executionId}`);
      h.auto.dispose();
    }, 70_000);

    it('依存のある Team でも、状態が変わらなければ画面の更新で予約を回し直さない', async () => {
      const f = await teamAfterTurn();
      await assignBoth(f);
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      // 接続の空きを待つ Graph の工程は、予約を回すたびに画面を更新する。回し直すと止まらなくなる。
      const emit = () =>
        (f.coordinator as unknown as { emit(taskId: string, teamId: string): void }).emit(
          f.taskId,
          f.teamId,
        );
      emit();
      const notify = vi.spyOn(TeamExecutionScheduler.prototype, 'notifyReadinessChanged');
      emit();
      emit();
      expect(notify).not.toHaveBeenCalled();
      notify.mockRestore();
    }, 70_000);

    it('失敗した仕事を同じ指示で頼み直すと、終わり次第 1 回だけ始まる', async () => {
      const f = await teamAfterTurn(3);
      const { waiter, first } = await assignBoth(f);
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      f.runtime.finish(f.workers[0]!, 'failed');
      await soon(() => expect(f.state(first)).toBe('failed'));
      expect(f.summary(waiter).dependsOn).toMatchObject([{ state: 'blocked', endedAs: 'failed' }]);
      expect(f.runtime.inputs).toHaveLength(1);
      await executeTeamTool(f.coordinator, f.taskId, 'team_assign_task', {
        workerId: f.workers[2]!,
        objective: '絵を作る（後任）',
        doneCriteria: ['できている'],
      });
      await soon(() => expect(f.runtime.isRunning(f.workers[2]!)).toBe(true));
      expect(f.state(waiter)).toBe('queued');
      f.runtime.finish(f.workers[2]!);
      await soon(() => expect(f.runtime.isRunning(f.workers[1]!)).toBe(true));
      expect(f.runtime.inputs).toHaveLength(3);
    }, 70_000);

    it('開き直した後も待ちが続き、前の仕事が終わるまで始まらない', async () => {
      const f = await teamAfterTurn();
      const { waiter, first } = await assignBoth(f);
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      f.persistence.close();
      const persistence = new SqlitePersistenceClient(f.path);
      persistence.initializeMutationRecovery('dependencies', new Date().toISOString());
      const runtime = new MeteredRuntime();
      const restarted = f.coordinatorOn(persistence, runtime);
      restarted.recoverOnStartup();
      const state = (id: string) => persistence.getTeamExecution(id).state;
      expect(state(waiter)).toBe('queued');
      expect(persistence.getTeamDependencyViews(f.teamId).get(waiter)).toMatchObject([
        { executionId: first, state: 'waiting' },
      ]);
      if (state(first) === 'waiting_resume') await restarted.resumeExecution(f.taskId, first);
      await soon(() => expect(runtime.isRunning(f.workers[0]!)).toBe(true));
      expect(runtime.inputs).toHaveLength(1);
      runtime.finish(f.workers[0]!);
      await soon(() => expect(state(first)).toBe('completed'));
      await soon(() => expect(runtime.isRunning(f.workers[1]!)).toBe(true));
      expect(runtime.inputs.filter(({ worker }) => worker.id === f.workers[1])).toHaveLength(1);
    }, 70_000);
  });
else
  describe('仕事の依存 Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-dependencies.test.ts', 170_000);
      expect(result.passed, result.output).toBe(true);
    }, 180_000);
  });
