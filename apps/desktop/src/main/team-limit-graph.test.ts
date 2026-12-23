import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import { nextGraphDocument } from './graph-document';
import { graphMissionContextDigest, graphMissionContextFor } from './graph-mission-review';
import { loadNativeSafeFs, prepareNativeSafeFsLockDirectory } from './native-safe-fs';
import {
  cleanUpLimitFixtures,
  gitWorkspace,
  limitedTeam,
  soon,
  type LimitedTeam,
} from './team-limit-test-fixture';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanUpLimitFixtures();
});

/** 残った変更を確かめるための、本物の読み取り。 */
async function observeWorkspaces(f: LimitedTeam): Promise<void> {
  const native = loadNativeSafeFs({
    lockDirectoryPath: await prepareNativeSafeFsLockDirectory(dirname(f.path)),
  });
  f.persistence.setSealedPostImageObserver((binding) => {
    const identity = lstatSync(binding.workspacePath, { bigint: true });
    const session = native.openReadSession({
      ...binding,
      rootDev: String(identity.dev),
      rootIno: String(identity.ino),
    });
    return {
      rootIdentityDigest: session.rootIdentityDigest,
      observe: (segments) => native.observeSealedPostImage(session, segments),
      close: () => native.closeReadSession(session),
    };
  });
}

/** 2 つ目の工程が 1 つ目を待つ、グラフの計画を始める。 */
async function startGraph(
  f: LimitedTeam,
  access: 'read-only' | 'workspace-write',
  independent = false,
) {
  const keys = ['a', 'b'];
  const document = nextGraphDocument(
    f.taskId,
    {
      schema_version: 2,
      diagram_type: 'workflow',
      meta: { title: '全体' },
      lanes: [{ id: 'work', label: '作業' }],
      nodes: keys.map((id, col) => ({ id, col, lane: 'work', label: id, type: 'backend' })),
      edges: independent ? [] : [{ id: 'ab', from: 'a', to: 'b' }],
    } as never,
    null,
    [],
    [],
    {
      mode: 'graph',
      objective: '全体',
      doneCriteria: ['終わる'],
      steps: keys.map((key, index) => ({
        key,
        nodeId: key,
        workerId: f.workers[index]!,
        objective: '工程',
        doneCriteria: ['終わる'],
        access,
        dependsOn: independent || index === 0 ? [] : ['a'],
        writeClaims: [],
        resourceClaims: [],
      })),
    } as never,
  );
  f.persistence.saveGraphDocument(document, 0);
  const context = graphMissionContextFor(f.persistence, f.taskId);
  const mission = await f.coordinator.startGraphMission(f.taskId, () =>
    Promise.resolve({
      taskId: f.taskId,
      graphId: document.id,
      renderRevision: 1,
      semanticRevision: document.semanticRevision,
      semanticDigest: document.semanticDigest,
      workspaceDigest: context.workspace.digest,
      policyEpoch: context.policyEpoch,
      contextDigest: graphMissionContextDigest(context, new Set(f.workers)),
      consentId: randomUUID(),
      now: new Date().toISOString(),
    } as never),
  );
  await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
  return { mission, first: mission.steps[0]!.executionId, second: mission.steps[1]!.executionId };
}

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('グラフの計画と上限', () => {
    it('書き込みの工程が 1 件の上限で止まり、同じ作業場所で続いて、次の工程まで進む', async () => {
      const f = await limitedTeam({ workers: 2, workspace: gitWorkspace(), project: true });
      await observeWorkspaces(f);
      const { mission, first } = await startGraph(f, 'workspace-write');
      const place = f.runtime.inputs[0]!.workspacePath!;
      writeFileSync(join(place, 'half.txt'), '途中\n');
      f.runtime.use(f.workers[0]!, 1_000);
      await soon(() => expect(f.state(first)).toBe('waiting_resume'));
      expect(f.persistence.listTeamAttempts(first)).toMatchObject([
        { state: 'interrupted', terminalReason: 'limit_work_tokens' },
      ]);
      expect(f.persistence.getTeamExecutionIsolation(first)?.phase).not.toBe('quarantined');
      expect(f.reports()).toHaveLength(1);
      await soon(() => expect(f.summary(first).limit!.stopped?.blockedReason).toBeNull());
      const revision = f.revision();
      const press = () =>
        f.coordinator.continuePastLimit({
          taskId: f.taskId,
          executionId: first,
          expectedRevision: revision,
        });
      const results = await Promise.allSettled([press(), press()]);
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      expect(f.runtime.inputs[1]!.workspacePath).toBe(place);
      expect(existsSync(join(place, 'half.txt'))).toBe(true);
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(f.runtime.isRunning(f.workers[1]!)).toBe(true));
      writeFileSync(join(f.runtime.inputs[2]!.workspacePath!, 'next.txt'), '次\n');
      f.runtime.finish(f.workers[1]!);
      await soon(() => expect(f.persistence.getTeamMission(mission.id).state).toBe('completed'));
    }, 130_000);

    it('同じ操作の繰り返しで止まった工程も、上限を上げずに続く。指示は計画の画面で変える', async () => {
      const f = await limitedTeam({ workers: 2 });
      const { first } = await startGraph(f, 'read-only');
      for (let turn = 0; turn < 8; turn += 1)
        await f.coordinator.runWorkerTool(f.workers[0]!, async () => 'same', {
          name: 'read_file',
          input: { path: 'a.ts' },
        });
      await soon(() => expect(f.summary(first).limit!.stopped).toMatchObject({ kind: 'repeat' }));
      expect(f.reasons(first)).toEqual(['repeated_operation']);
      const input = { taskId: f.taskId, executionId: first, expectedRevision: f.revision() };
      await expect(
        f.coordinator.continuePastLimit({ ...input, instruction: '別の作り方で' }),
      ).rejects.toThrow('計画の画面');
      await f.coordinator.continuePastLimit(input);
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      expect(f.persistence.getTeam(f.teamId).budget['raises']).toBeUndefined();
      await f.coordinator.stopAll(f.taskId);
    }, 60_000);

    it('隔離中の工程は、上限だけを上げ、残った変更を確かめるまで動かさない', async () => {
      const f = await limitedTeam({ workers: 2, workspace: gitWorkspace(), project: true });
      await observeWorkspaces(f);
      const { mission, first } = await startGraph(f, 'workspace-write');
      const runtime = Object.assign(f.runtime, { hasUnsettledTurn: (): boolean => true });
      f.runtime.use(f.workers[0]!, 1_000);
      await soon(() => expect(f.state(first)).toBe('waiting_resume'));
      expect(f.persistence.getTeamExecutionIsolation(first)?.phase).toBe('quarantined');
      const press = () =>
        f.coordinator.continuePastLimit({
          taskId: f.taskId,
          executionId: first,
          expectedRevision: f.revision(),
        });
      await expect(press()).rejects.toThrow('終わったことを');
      expect(f.summary(first).limit!.limit.tokens).toBe(1_000);
      runtime.hasUnsettledTurn = () => false;
      await expect(press()).rejects.toThrow('残っている変更を確かめて');
      expect(f.summary(first).limit!.limit.tokens).toBe(2_000);
      expect(f.runtime.inputs).toHaveLength(1);
      const { digest } = await f.coordinator.reviewGraphPreservedWorkspace(
        f.taskId,
        mission.id,
        'a',
      );
      await f.coordinator.resumeGraphStep(f.taskId, mission.id, 'a', digest);
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      await f.coordinator.stopAll(f.taskId);
    }, 130_000);

    it('合計の上限では、次の工程が順番待ちのまま残り、上げれば始まる', async () => {
      const f = await limitedTeam({ workers: 2, team: { tokens: 500 } });
      const { first, second } = await startGraph(f, 'read-only');
      f.runtime.use(f.workers[0]!, 600);
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(f.state(first)).toBe('completed'));
      await soon(() => expect(f.summary(second).queueReason).toBe('budget'));
      expect(f.runtime.inputs).toHaveLength(1);
      await f.coordinator.continuePastLimit({
        taskId: f.taskId,
        executionId: null,
        expectedRevision: f.revision(),
      });
      await soon(() => expect(f.runtime.isRunning(f.workers[1]!)).toBe(true));
      f.runtime.finish(f.workers[1]!);
      await soon(() => expect(f.state(second)).toBe('completed'));
    }, 60_000);

    it('工程を止めている途中に合計を上げても、止まった後に続く', async () => {
      const f = await limitedTeam({ workers: 2, team: { tokens: 500 } });
      const { first } = await startGraph(f, 'read-only');
      let release: (() => void) | undefined;
      f.runtime.beforeStop = () => new Promise((resolve) => (release = resolve));
      f.runtime.use(f.workers[0]!, 600);
      await soon(() => expect(release).toBeDefined());
      await f.coordinator.continuePastLimit({
        taskId: f.taskId,
        executionId: null,
        expectedRevision: f.revision(),
      });
      f.runtime.beforeStop = undefined;
      release!();
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      expect(f.reasons(first)[0]).toBe('limit_team_tokens');
      f.runtime.finish(f.workers[0]!);
      await soon(() => expect(f.state(first)).toBe('completed'));
      await f.coordinator.stopAll(f.taskId);
    }, 60_000);

    it('上限で止まった工程を「ここで終える」と、取り消しになり、もう動かない', async () => {
      const f = await limitedTeam({ workers: 2 });
      const { first } = await startGraph(f, 'read-only');
      f.runtime.use(f.workers[0]!, 1_000);
      await soon(() => expect(f.state(first)).toBe('waiting_resume'));
      await soon(() => expect(f.summary(first).limit!.stopped).not.toBeNull());
      await f.coordinator.endAtLimit(f.taskId, first);
      expect(f.state(first)).toBe('canceled');
      await expect(
        f.coordinator.continuePastLimit({
          taskId: f.taskId,
          executionId: first,
          expectedRevision: f.revision(),
        }),
      ).rejects.toThrow();
      expect(f.runtime.inputs).toHaveLength(1);
    }, 60_000);

    it.each(['ここで終える', '担当を止める'])(
      '担当の終わりを確かめられない間に「%s」と、合計を上げても動かない',
      async (how) => {
        const f = await limitedTeam({ workers: 2, team: { tokens: 500 } });
        const { mission, first } = await startGraph(f, 'read-only');
        const runtime = Object.assign(f.runtime, { hasUnsettledTurn: (): boolean => true });
        f.runtime.use(f.workers[0]!, 600);
        await soon(() => expect(f.state(first)).toBe('waiting_resume'));
        await (how === 'ここで終える'
          ? f.coordinator.endAtLimit(f.taskId, first)
          : f.coordinator.stopWorker(f.taskId, f.workers[0]!).catch(() => undefined));
        expect(f.reasons(first)).toEqual(['user_canceled']);
        expect(f.detail().limits!.stoppedExecutions).toBe(0);
        runtime.hasUnsettledTurn = () => false;
        await f.coordinator.continuePastLimit({
          taskId: f.taskId,
          executionId: null,
          expectedRevision: f.revision(),
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(f.runtime.inputs).toHaveLength(1);
        expect(f.state(first)).not.toBe('running');
        // 利用者が計画の画面で再開すれば動き、開き直しても「止めた」とは扱わない。
        await f.coordinator.resumeGraphStep(f.taskId, mission.id, 'a');
        expect(f.reasons(first)[0]).toBe('resume_requested');
        expect(f.persistence.listStopRequestedTeamExecutions()).toEqual([]);
        await soon(() => expect(f.runtime.inputs).toHaveLength(2));
        await f.coordinator.stopAll(f.taskId);
      },
      60_000,
    );

    it('「上げて続ける」で 1 件目を続けている間に「ここで終える」を押した工程は動かない', async () => {
      const f = await limitedTeam({ workers: 2, team: { tokens: 500 } });
      await startGraph(f, 'read-only', true);
      // 続ける順番は一覧の順。同じ時刻に作った工程の並びは決まっていないので、実際の順番を読む。
      const [ahead, behind] = f.persistence.listTeamExecutions(f.teamId);
      const { id: earlier, assigneeAgentId: earlierWorker } = ahead!;
      const { id: later, assigneeAgentId: laterWorker } = behind!;
      await soon(() => expect(f.workers.every((id) => f.runtime.isRunning(id))).toBe(true));
      const unsettled = new Set(f.workers);
      Object.assign(f.runtime, { hasUnsettledTurn: (id: string) => unsettled.has(id) });
      f.runtime.use(earlierWorker, 600);
      await soon(() =>
        expect([f.state(earlier), f.state(later)]).toEqual(['waiting_resume', 'waiting_resume']),
      );
      unsettled.delete(earlierWorker);
      let ending: Promise<unknown> | undefined;
      let laterStops = 0;
      // 1 回目の停止では終わりを確かめられず、次の停止で確かめられる。
      f.runtime.beforeStop = async (id) => {
        if (id === earlierWorker) ending ??= f.coordinator.endAtLimit(f.taskId, later);
        else if ((laterStops += 1) === 2) unsettled.delete(id);
        await new Promise((resolve) => setTimeout(resolve, 100));
      };
      await f.coordinator.continuePastLimit({
        taskId: f.taskId,
        executionId: null,
        expectedRevision: f.revision(),
      });
      expect(ending).toBeDefined();
      await ending;
      await soon(() => expect(f.runtime.isRunning(earlierWorker)).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(f.reasons(later)).toEqual(['user_canceled']);
      expect(f.runtime.inputs.filter(({ worker }) => worker.id === laterWorker)).toHaveLength(1);
      f.runtime.beforeStop = undefined;
      unsettled.clear();
      await f.coordinator.stopAll(f.taskId);
    }, 60_000);
  });
else
  describe('グラフの計画と上限 Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-limit-graph.test.ts', 290_000);
      expect(result.passed, result.output).toBe(true);
    }, 300_000);
  });
