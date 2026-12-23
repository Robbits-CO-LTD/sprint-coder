import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionAdmissionController } from './connection-admission';
import { runTestFileInElectron } from './electron-test-runtime';
import { SqlitePersistenceClient } from './persistence';
import {
  LOCAL_PROVIDER_TEST_SELECTION,
  localProviderTestConnection,
} from './provider-connection-test-fixture';
import {
  DeterministicTeamWorkerRuntime,
  TeamCoordinator,
  TeamStopWaitingError,
} from './team-coordinator';
import { TeamExecutionScheduler } from './team-execution-scheduler';
import { ProviderRateLimitedError } from './provider-rate-limit-retry';
import { MainProviderRegistry } from './provider-runtime';
import { ProviderAwareTeamWorkerRuntime } from './provider-team-worker-runtime';
import { executeTeamTool, onlyWaitedForTeam } from './team-tools';
import { allCriteriaDone } from './team-worker-criteria';
import { WorkerWorktreeManager } from './worker-worktree';

const runsWithElectronAbi = process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1';
const cleanup: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of cleanup.splice(0))
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows では Git がしばらくファイルを離さないことがある。
    }
});

function temporary(name: string): string {
  // CI の一時フォルダーは短縮名やリンクのことがある。アプリが記録する実際の名前に揃える。
  const directory = realpathSync.native(
    mkdtempSync(join(tmpdir(), `sprint-coder-dead-ends-${name}-`)),
  );
  cleanup.push(directory);
  return directory;
}

type ExecuteInput = Parameters<DeterministicTeamWorkerRuntime['execute']>[0];

/** 書き込みの担当。作業場所にファイルを書き、`release` されるまで動き続ける。 */
class HeldWriter extends DeterministicTeamWorkerRuntime {
  readonly inputs: ExecuteInput[] = [];
  readonly pending = new Map<string, { resolve(): void; reject(error: Error): void }>();
  file = 'before.txt';

  override async execute(input: ExecuteInput) {
    this.inputs.push(input);
    if (input.workspacePath) writeFileSync(join(input.workspacePath, this.file), 'work\n');
    await new Promise<void>((resolve, reject) =>
      this.pending.set(input.worker.id, { resolve, reject }),
    );
    return {
      claims: {
        deliveryId: input.envelope.deliveryId,
        sourceAgentId: input.envelope.sourceAgentId,
        targetAgentId: input.envelope.targetAgentId,
      },
      completion: {
        status: 'succeeded' as const,
        summary: '終わりました',
        artifacts: [],
        verification: [{ name: 'fixture', outcome: 'pass' as const }],
        risks: [],
        criteria: allCriteriaDone(input.doneCriteria, '確かめた'),
      },
      usage: { costCents: 0, tokens: 1, timeMs: 1, toolCalls: 1 },
    };
  }

  override async stop(agentId: string): Promise<void> {
    this.pending.get(agentId)?.reject(new Error('stopped'));
    this.pending.delete(agentId);
  }
}

function git(workspace: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    ['-C', workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { encoding: 'utf8' },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function coordinatorFor(
  persistence: SqlitePersistenceClient,
  runtime: DeterministicTeamWorkerRuntime,
  worktreesRoot?: string,
  scheduler?: TeamExecutionScheduler,
): TeamCoordinator {
  return new TeamCoordinator(
    persistence,
    runtime,
    undefined,
    undefined,
    undefined,
    scheduler,
    undefined,
    undefined,
    worktreesRoot === undefined ? undefined : new WorkerWorktreeManager({ worktreesRoot }),
  );
}

/** 書き込みの担当が途中まで書いた所で、アプリが落ちて開き直された。 */
async function interruptedWriter() {
  const home = temporary('home');
  writeFileSync(join(home, '.gitconfig'), '[core]\n autocrlf = false\n');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
  const databasePath = join(temporary('db'), 'test.sqlite3');
  const workspace = temporary('workspace');
  const worktreesRoot = temporary('worktrees');
  expect(spawnSync('git', ['init', '-q', workspace]).status).toBe(0);
  writeFileSync(join(workspace, 'README.md'), 'base\n');
  git(workspace, 'add', 'README.md');
  git(workspace, 'commit', '-q', '-m', 'base');
  const before = new SqlitePersistenceClient(databasePath);
  const task = before.createTask('書き込みの途中で落ちる');
  before.setWorkspace(task.id, workspace);
  const first = new HeldWriter();
  const coordinator = coordinatorFor(before, first, worktreesRoot);
  const writer = await coordinator.hireWorker({
    taskId: task.id,
    role: 'writer',
    objective: 'write',
    contextInheritancePolicy: 'none',
    writeCapable: true,
  });
  const { executionId } = await coordinator.assignTask({
    taskId: task.id,
    targetAgentId: writer.id,
    content: 'ゲームの得点を作る',
    doneCriteria: ['ファイルがある'],
    accessMode: 'workspace-write',
  });
  await vi.waitFor(() => expect(first.inputs).toHaveLength(1), 15_000);
  before.close();

  const persistence = new SqlitePersistenceClient(databasePath);
  persistence.initializeMutationRecovery('dead-ends', new Date().toISOString());
  const runtime = new HeldWriter();
  runtime.file = 'after.txt';
  const restarted = coordinatorFor(persistence, runtime, worktreesRoot);
  restarted.recoverOnStartup();
  expect(persistence.getTeamExecution(executionId).state).toBe('waiting_resume');
  return {
    persistence,
    coordinator: restarted,
    runtime,
    taskId: task.id,
    workerId: writer.id,
    executionId,
    databasePath,
    worktreesRoot,
    workspace,
    worktree: persistence.getTeamExecutionIsolation(executionId)!.repositories[0]!.worktreePath,
  };
}

const dispatched = (runtime: HeldWriter, count = 1) =>
  vi.waitFor(() => expect(runtime.inputs).toHaveLength(count), 15_000);

if (runsWithElectronAbi)
  describe('Team の行き止まり（DB）', () => {
    it('再起動で中断した書き込みの担当を、同じ作業場所で続きから再開できる', async () => {
      const f = await interruptedWriter();
      await f.coordinator.resumeExecution(f.taskId, f.executionId);
      await dispatched(f.runtime);
      const [input] = f.runtime.inputs;
      expect(input!.workspacePath).toBe(f.worktree);
      expect(existsSync(join(f.worktree, 'before.txt'))).toBe(true);
      expect(input!.content).toContain('ゲームの得点を作る');
      expect(input!.content).toContain('まず今の状態を見て');
      expect(input!.content).toContain('取り消せない操作');
      f.runtime.pending.get(f.workerId)!.resolve();
      await vi.waitFor(
        () => expect(f.persistence.getTeamExecution(f.executionId).state).toBe('completed'),
        15_000,
      );
      expect(readFileSync(join(f.workspace, 'before.txt'), 'utf8')).toBe('work\n');
      expect(existsSync(join(f.workspace, 'after.txt'))).toBe(true);
      expect(
        f.persistence
          .listTeamAttempts(f.executionId)
          .map(({ state, startReason }) => [state, startReason]),
      ).toEqual([
        ['interrupted', 'initial'],
        ['completed', 'manual_resume'],
      ]);
      f.persistence.close();
    }, 60_000);

    it('二重に押しても、担当は 1 回しか始まらない', async () => {
      const f = await interruptedWriter();
      const results = await Promise.allSettled([
        f.coordinator.resumeExecution(f.taskId, f.executionId),
        f.coordinator.resumeExecution(f.taskId, f.executionId),
      ]);
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      await dispatched(f.runtime);
      await expect(f.coordinator.resumeExecution(f.taskId, f.executionId)).rejects.toThrow();
      expect(f.runtime.inputs).toHaveLength(1);
      await f.coordinator.stopAll(f.taskId);
      f.persistence.close();
    }, 60_000);

    it.each(['停止が先', '再開が先'])(
      '再開と「全部止める」が重なったら、停止が勝つ（%s）',
      async (order) => {
        const f = await interruptedWriter();
        const resume = () => f.coordinator.resumeExecution(f.taskId, f.executionId);
        const stop = () => f.coordinator.stopAll(f.taskId);
        const [first, second] = order === '停止が先' ? [stop, resume] : [resume, stop];
        await Promise.allSettled([first(), second()]);
        await vi.waitFor(
          () => expect(f.persistence.getTeamExecution(f.executionId).state).toBe('canceled'),
          15_000,
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(f.persistence.getTeamExecution(f.executionId).state).toBe('canceled');
        await expect(resume()).rejects.toThrow();
        expect(existsSync(join(f.worktree, 'before.txt'))).toBe(true);
        f.persistence.close();
      },
      60_000,
    );

    it('作業場所が無くなっている・別の物に入れ替わっている時は、動かさずに理由を返す', async () => {
      const f = await interruptedWriter();
      const moved = `${f.worktree}-moved`;
      renameSync(f.worktree, moved);
      await expect(f.coordinator.resumeExecution(f.taskId, f.executionId)).rejects.toThrow(
        '作業場所',
      );
      expect(f.persistence.getTeamExecution(f.executionId).state).toBe('waiting_resume');
      // 同じ場所に別のフォルダーがあっても、そこでは動かさない。
      mkdirSync(f.worktree);
      await expect(f.coordinator.resumeExecution(f.taskId, f.executionId)).rejects.toThrow(
        '作業場所',
      );
      rmSync(f.worktree, { recursive: true });
      expect(f.runtime.inputs).toEqual([]);
      // 元に戻せば、再開できる。
      renameSync(moved, f.worktree);
      await f.coordinator.resumeExecution(f.taskId, f.executionId);
      await dispatched(f.runtime);
      await f.coordinator.stopAll(f.taskId);
      f.persistence.close();
    }, 60_000);

    it('隔離中の作業場所の担当は、再開しない', async () => {
      const f = await interruptedWriter();
      f.persistence.updateTeamExecutionIsolation({
        executionId: f.executionId,
        phase: 'quarantined',
        resumeKind: null,
        reason: 'test',
        now: new Date().toISOString(),
      });
      await expect(f.coordinator.resumeExecution(f.taskId, f.executionId)).rejects.toThrow('隔離');
      expect(f.runtime.inputs).toEqual([]);
      f.persistence.close();
    }, 60_000);

    it('前の担当のプロセスが残っているかもしれない時は、再開しない', async () => {
      const f = await interruptedWriter();
      Object.assign(f.runtime, { hasUnsettledWorker: () => true });
      await expect(f.coordinator.resumeExecution(f.taskId, f.executionId)).rejects.toThrow(
        '終わった',
      );
      expect(f.persistence.getTeamExecution(f.executionId).state).toBe('waiting_resume');
      f.persistence.close();
    }, 60_000);

    it('再起動で休止した Team は、雇って割り当てると動き出す', async () => {
      const databasePath = join(temporary('db'), 'test.sqlite3');
      const before = new SqlitePersistenceClient(databasePath);
      const task = before.createTask('休止');
      await coordinatorFor(before, new DeterministicTeamWorkerRuntime()).hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'read',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      before.close();
      const persistence = new SqlitePersistenceClient(databasePath);
      const coordinator = coordinatorFor(persistence, new DeterministicTeamWorkerRuntime());
      coordinator.recoverOnStartup();
      expect(persistence.getTeamByTask(task.id)!.state).toBe('paused');
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader 2',
        objective: 'read',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const { executionId } = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'read',
        doneCriteria: ['read'],
      });
      await vi.waitFor(() =>
        expect(persistence.getTeamExecution(executionId).state).toBe('completed'),
      );
      persistence.close();
    });

    it('雇っている途中で「全部止める」が押されたら、休止の Team も動かさない', async () => {
      const databasePath = join(temporary('db'), 'test.sqlite3');
      const persistence = new SqlitePersistenceClient(databasePath);
      const task = persistence.createTask('休止と停止');
      const runtime = new DeterministicTeamWorkerRuntime();
      const coordinator = coordinatorFor(persistence, runtime);
      const hire = (role: string) =>
        coordinator.hireWorker({
          taskId: task.id,
          role,
          objective: 'read',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
      await hire('reader');
      coordinator.recoverOnStartup();
      expect(persistence.getTeamByTask(task.id)!.state).toBe('paused');
      await Promise.allSettled([hire('reader 2'), coordinator.stopAll(task.id)]);
      expect(persistence.getTeamByTask(task.id)!.state).toBe('completed');
      const agents = persistence
        .getTeamSnapshot(persistence.getTeamByTask(task.id)!.id)
        .agents.filter(({ kind }) => kind === 'worker');
      expect(agents.every(({ state }) => state === 'stopped')).toBe(true);
      persistence.close();
    });

    it('接続の上限が足りずに始められない時は、理由の報告が Leader に 1 回だけ届く', async () => {
      const persistence = new SqlitePersistenceClient(join(temporary('db'), 'test.sqlite3'));
      const connection = localProviderTestConnection();
      connection.rateLimit = { ...connection.rateLimit, mode: 'auto', tokensPerMinute: 19_999 };
      persistence.createProviderConnection(connection);
      const task = persistence.createTask('容量不足');
      const coordinator = coordinatorFor(
        persistence,
        new DeterministicTeamWorkerRuntime(),
        undefined,
        new TeamExecutionScheduler(1, new ConnectionAdmissionController()),
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'read',
        contextInheritancePolicy: 'none',
        writeCapable: false,
        modelSelection: LOCAL_PROVIDER_TEST_SELECTION,
      });
      const { executionId } = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'read',
        doneCriteria: ['read'],
      });
      await vi.waitFor(() =>
        expect(persistence.getTeamExecution(executionId).state).toBe('failed'),
      );
      const reports = coordinator.listWorkerReports(task.id, 0);
      expect(reports).toHaveLength(1);
      expect(JSON.stringify(reports)).toContain('1分あたりに使える量');
      const snapshot = persistence.getTeamSnapshot(worker.teamId!);
      const agent = snapshot.agents.find(({ id }) => id === worker.id)!;
      expect(agent.state).toBe('failed');
      expect(agent.currentActivity).toContain('1分あたりに使える量');
      expect(snapshot.team.state).toBe('failed');
      persistence.close();
    });

    /** Team の道具の回数を、残り `left` 回まで使った事にする。 */
    const spendTeamBudget = (
      persistence: SqlitePersistenceClient,
      teamId: string,
      left: number,
    ) => {
      const status = persistence
        .getTeamBudgetStatus(teamId)
        .find(({ scope, kind }) => scope === 'team' && kind === 'toolCalls')!;
      const reserved = persistence.reserveTeamBudget({
        teamId,
        entries: [{ scope: 'team', kind: 'toolCalls', amount: status.cap - left }],
        purpose: 'earlier work',
        now: new Date().toISOString(),
      });
      persistence.settleTeamBudget({
        reservationIds: reserved.map(({ id }) => id),
        now: new Date().toISOString(),
      });
    };
    const allowUnlimited = (persistence: SqlitePersistenceClient, teamId: string) => {
      const { policy, revision } = persistence.getTeam(teamId);
      persistence.updateTeamPolicy(teamId, { ...policy, budgetMode: 'unlimited' }, revision);
    };
    /** 1 工程ごとに道具を 45 回使う担当。1 人で 2 工程を続ける。 */
    const twoSteps = async (
      beforeSecond?: (p: SqlitePersistenceClient, teamId: string) => void,
    ) => {
      const persistence = new SqlitePersistenceClient(join(temporary('db'), 'test.sqlite3'));
      const task = persistence.createTask('長い計画');
      const started: string[] = [];
      let teamId = '';
      class Heavy extends DeterministicTeamWorkerRuntime {
        override async execute(input: ExecuteInput) {
          started.push(input.content);
          const result = await super.execute(input);
          if (started.length === 1) beforeSecond?.(persistence, teamId);
          return { ...result, usage: { costCents: 0, tokens: 1, timeMs: 1, toolCalls: 45 } };
        }
      }
      const coordinator = coordinatorFor(persistence, new Heavy());
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'read',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      teamId = worker.teamId!;
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: '全体',
        doneCriteria: ['終わる'],
        steps: ['一', '二'].map((objective) => ({
          workerId: worker.id,
          objective,
          doneCriteria: ['終わる'],
          access: 'read-only' as const,
        })),
      });
      const state = () => persistence.getTeamMission(mission.id).state;
      return { persistence, coordinator, taskId: task.id, teamId, mission, started, state };
    };

    it('同じ担当が長い工程を続けても、前の工程で使った分では止まらない', async () => {
      const f = await twoSteps();
      await vi.waitFor(() => expect(f.state()).toBe('completed'), 10_000);
      expect(f.started).toHaveLength(2);
      f.persistence.close();
    }, 30_000);

    const waitsForLimit = (f: Awaited<ReturnType<typeof twoSteps>>) =>
      vi.waitFor(
        () =>
          expect(f.coordinator.get(f.taskId)!.executions.map((e) => e.queueReason)).toContain(
            'budget',
          ),
        10_000,
      );

    it('計画の途中で Team の上限に達したら、次の工程は失敗せずに待ち、上限を上げれば続く', async () => {
      // 1 工程目が使った 45 回と合わせると、上限に届く。
      const f = await twoSteps((persistence, teamId) => spendTeamBudget(persistence, teamId, 11));
      await waitsForLimit(f);
      expect(f.started).toHaveLength(1);
      expect(f.coordinator.listWorkerReports(f.taskId, 0)).toHaveLength(1);
      expect(f.coordinator.hasBusyWorkers(f.taskId, { progressingOnly: true })).toBe(false);
      expect(
        await executeTeamTool(
          f.coordinator,
          f.taskId,
          'team_wait_reports',
          {},
          {
            longPoll: true,
            waitReportsCursor: { read: () => 1_000, advance: () => undefined },
          },
        ),
      ).toMatchObject({ reports: [], limitNotice: expect.stringContaining('上限') });
      const { team, limits } = f.coordinator.get(f.taskId)!;
      expect(limits!.reached).toMatchObject({
        kinds: ['toolCalls'],
        raiseTo: { toolCalls: 40_000 },
        waitingExecutions: 1,
      });
      await f.coordinator.continuePastLimit({
        taskId: f.taskId,
        executionId: null,
        expectedRevision: team.revision,
      });
      await vi.waitFor(() => expect(f.state()).toBe('completed'), 10_000);
      expect(f.started).toHaveLength(2);
      f.persistence.close();
    }, 30_000);

    it('上限で待っている計画も、「全部止める」が返って止まる', async () => {
      const f = await twoSteps((persistence, teamId) => spendTeamBudget(persistence, teamId, 11));
      await waitsForLimit(f);
      await f.coordinator.stopAll(f.taskId);
      expect(f.state()).toBe('canceled');
      f.persistence.close();
    }, 30_000);

    it('動かしている処理が無いのに「実行中」と記録された作業も、「全部止める」で止まる', async () => {
      const f = await interruptedWriter();
      const now = () => new Date().toISOString();
      f.persistence.transitionTeamExecution({
        executionId: f.executionId,
        to: 'queued',
        now: now(),
        queueReason: 'recovery',
      });
      f.persistence.transitionTeamExecution({
        executionId: f.executionId,
        to: 'running',
        now: now(),
      });
      const attempt = f.persistence.createTeamAttempt(f.executionId, now());
      f.persistence.transitionTeamAttempt({ attemptId: attempt.id, to: 'running', now: now() });
      await f.coordinator.stopAll(f.taskId);
      expect(f.persistence.getTeamExecution(f.executionId).state).toBe('canceled');
      expect(f.persistence.getTeamAttempt(attempt.id).state).toBe('canceled');
      expect(f.persistence.getTeamExecutionIsolation(f.executionId)?.phase).toBe('quarantined');
      f.persistence.close();
    }, 60_000);

    it('使う量が残っていない時の再開は断り、作業は再開待ちのまま残る', async () => {
      const f = await interruptedWriter();
      const teamId = f.persistence.getTeamByTask(f.taskId)!.id;
      spendTeamBudget(f.persistence, teamId, 0);
      await expect(f.coordinator.resumeExecution(f.taskId, f.executionId)).rejects.toThrow(
        '使う量の上限',
      );
      expect(f.persistence.getTeamExecution(f.executionId).state).toBe('waiting_resume');
      expect(f.persistence.getTeamExecutionIsolation(f.executionId)?.phase).not.toBe('quarantined');
      allowUnlimited(f.persistence, teamId);
      await f.coordinator.resumeExecution(f.taskId, f.executionId);
      await dispatched(f.runtime);
      await f.coordinator.stopAll(f.taskId);
      f.persistence.close();
    }, 60_000);

    it('再開した作業が担当へ渡る前に止まったら、隔離せず再開待ちに戻る', async () => {
      const f = await interruptedWriter();
      const resume = f.persistence.prepareTeamExecutionResume.bind(f.persistence);
      let seal: { mockRestore(): void } | undefined;
      // 確認の後、担当が始まるまでの間に状況が変わる。
      vi.spyOn(f.persistence, 'prepareTeamExecutionResume').mockImplementationOnce((input) => {
        seal = vi.spyOn(f.persistence, 'sealTeamExecutionContext').mockImplementationOnce(() => {
          throw new Error('temporarily unavailable');
        });
        return resume(input);
      });
      await f.coordinator.resumeExecution(f.taskId, f.executionId);
      await vi.waitFor(() =>
        expect(f.persistence.getTeamExecution(f.executionId).state).toBe('waiting_resume'),
      );
      expect(f.runtime.inputs).toEqual([]);
      expect(f.persistence.getTeamExecutionIsolation(f.executionId)?.phase).not.toBe('quarantined');
      const reports = f.coordinator.listWorkerReports(f.taskId, 0);
      expect(reports).toHaveLength(1);
      expect(reports[0]!.content).toContain('再開待ち');
      seal?.mockRestore();
      await f.coordinator.resumeExecution(f.taskId, f.executionId);
      await dispatched(f.runtime);
      await f.coordinator.stopAll(f.taskId);
      f.persistence.close();
    }, 60_000);

    it('再開した作業が始まる前に Team の上限に届いたら、順番待ちのまま残り、上限を外せば続く', async () => {
      const f = await interruptedWriter();
      const resume = f.persistence.prepareTeamExecutionResume.bind(f.persistence);
      const { id: teamId, policy } = f.persistence.getTeamByTask(f.taskId)!;
      vi.spyOn(f.persistence, 'prepareTeamExecutionResume').mockImplementationOnce((input) => {
        spendTeamBudget(f.persistence, teamId, 0);
        return resume(input);
      });
      await f.coordinator.resumeExecution(f.taskId, f.executionId);
      const summary = () => f.coordinator.get(f.taskId)!.executions[0]!;
      await vi.waitFor(() =>
        expect(summary()).toMatchObject({ state: 'queued', queueReason: 'budget' }),
      );
      expect(f.runtime.inputs).toEqual([]);
      expect(f.persistence.getTeamExecutionIsolation(f.executionId)?.phase).not.toBe('quarantined');
      await f.coordinator.updatePolicy({
        taskId: f.taskId,
        policy: { ...policy, budgetMode: 'unlimited' },
        expectedRevision: f.persistence.getTeam(teamId).revision,
      });
      await dispatched(f.runtime);
      await f.coordinator.stopAll(f.taskId);
      f.persistence.close();
    }, 60_000);

    it('止めている途中でアプリが閉じた作業は、開き直した後に再開できない', async () => {
      const f = await interruptedWriter();
      await f.coordinator.resumeExecution(f.taskId, f.executionId);
      await dispatched(f.runtime);
      vi.spyOn(f.runtime, 'stop').mockRejectedValue(new Error('stop unconfirmed'));
      await expect(f.coordinator.stopWorker(f.taskId, f.workerId)).rejects.toThrow();
      // 止まったと確かめられていないので、まだ「実行中」。終わった理由も出さない。
      expect(f.persistence.getTeamExecution(f.executionId).state).toBe('running');
      expect(f.persistence.listTeamAttempts(f.executionId).at(-1)!.terminalReason).toBeNull();

      f.persistence.recoverInterruptedTeamExecutions(new Date().toISOString());
      const runtime = new HeldWriter();
      const restarted = coordinatorFor(f.persistence, runtime);
      restarted.recoverOnStartup();
      expect(f.persistence.getTeamExecution(f.executionId).state).toBe('canceled');
      expect(f.persistence.getTeamExecutionIsolation(f.executionId)?.phase).toBe('quarantined');
      expect(existsSync(join(f.worktree, 'before.txt'))).toBe(true);
      await expect(restarted.resumeExecution(f.taskId, f.executionId)).rejects.toThrow(
        '止められて',
      );
      expect(runtime.inputs).toEqual([]);
      f.persistence.close();
    }, 60_000);

    describe('停止は 1 つの規則で効く', () => {
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

      /** Leader の道具を、`turnId` の返事から呼ぶ。 */
      const leaderTool = (
        f: { coordinator: TeamCoordinator; taskId: string },
        turnId: string,
        tool: string,
        input: object,
      ) =>
        executeTeamTool(f.coordinator, f.taskId, tool, input, {
          modelSelectionRequired: false,
          contextOwner: { type: 'turn', id: turnId },
        });

      /** 読み取りの担当を `count` 人雇った Team。 */
      const readers = async (count: number, scheduler?: TeamExecutionScheduler) => {
        const path = join(temporary('db'), 'test.sqlite3');
        const persistence = new SqlitePersistenceClient(path);
        const task = persistence.createTask('停止');
        const runtime = new HeldWriter();
        const coordinator = coordinatorFor(persistence, runtime, undefined, scheduler);
        const workers: string[] = [];
        for (let index = 0; index < count; index += 1)
          workers.push(
            (
              await coordinator.hireWorker({
                taskId: task.id,
                role: `reader-${String(index)}`,
                objective: 'x',
                contextInheritancePolicy: 'none',
                writeCapable: false,
              })
            ).id,
          );
        const teamId = persistence.getTeamByTask(task.id)!.id;
        const assign = async (index: number, content: string) =>
          (
            await coordinator.assignTask({
              taskId: task.id,
              targetAgentId: workers[index]!,
              content,
              doneCriteria: ['終わる'],
            })
          ).executionId;
        const state = (executionId: string) => persistence.getTeamExecution(executionId).state;
        return {
          path,
          persistence,
          coordinator,
          runtime,
          taskId: task.id,
          teamId,
          workers,
          assign,
          state,
        };
      };

      /** 変更の取り込みを、`release` されるまで止める。 */
      const holdIntegration = (coordinator: TeamCoordinator) => {
        const names = ['queueIsolationIntegration', 'queueMissionWorktreeIntegration'] as const;
        const target = coordinator as unknown as Record<
          (typeof names)[number],
          (input: unknown) => Promise<unknown>
        >;
        let release!: () => void;
        let reach!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const reached = new Promise<void>((resolve) => (reach = resolve));
        for (const name of names) {
          const original = target[name].bind(coordinator);
          target[name] = async (input) => {
            reach();
            await gate;
            return original(input);
          };
        }
        return { reached, release };
      };

      /** 書き込みの 2 工程の計画。1 工程目の担当が動いている。 */
      const writingPlan = async (sameWorker: boolean) => {
        const base = await interruptedWriter();
        await base.coordinator.stopAll(base.taskId);
        const { persistence, workspace, databasePath } = base;
        const task = persistence.createTask('書き込みの計画');
        persistence.setWorkspace(task.id, workspace);
        const runtime = new HeldWriter();
        const coordinator = coordinatorFor(persistence, runtime, temporary('worktrees'));
        const hire = async (role: string) =>
          (
            await coordinator.hireWorker({
              taskId: task.id,
              role,
              objective: 'x',
              contextInheritancePolicy: 'none',
              writeCapable: true,
            })
          ).id;
        const first = await hire('first');
        const second = sameWorker ? first : await hire('second');
        const mission = await coordinator.assignMission({
          taskId: task.id,
          objective: '計画',
          doneCriteria: ['終わる'],
          steps: [first, second].map((workerId, index) => ({
            workerId,
            objective: `工程${String(index + 1)}`,
            doneCriteria: ['終わる'],
            access: 'workspace-write' as const,
          })),
        });
        await dispatched(runtime);
        return {
          persistence,
          coordinator,
          runtime,
          databasePath,
          taskId: task.id,
          first,
          second,
          missionId: mission.id,
          mission: () => persistence.getTeamMission(mission.id).state,
          steps: () =>
            persistence
              .getTeamMission(mission.id)
              .steps.map(({ executionId }) => persistence.getTeamExecution(executionId).state),
          landed: () => existsSync(join(workspace, 'before.txt')),
        };
      };

      /** `writingPlan` の 1 工程目の報告が届き、変更を取り込んでいる所。 */
      const integratingPlan = async (sameWorker: boolean) => {
        const f = await writingPlan(sameWorker);
        const { reached, release } = holdIntegration(f.coordinator);
        f.runtime.pending.get(f.first)!.resolve();
        await reached;
        return { ...f, release };
      };

      it.each([
        ['全部止める', '同じ担当'],
        ['全部止める', '別の担当'],
        ['担当を止める', '同じ担当'],
        ['担当を止める', '別の担当'],
      ])(
        '取り込み中に「%s」と、その分だけ終えて、残りの工程（%s）は始めない',
        async (how, who) => {
          const f = await integratingPlan(who === '同じ担当');
          let returned = false;
          const stop = (
            how === '全部止める'
              ? f.coordinator.stopAll(f.taskId)
              : f.coordinator.stopWorker(f.taskId, f.first)
          ).then(() => (returned = true));
          stop.catch(() => undefined);
          // 何も待たずに、残りの工程が取り消される。
          expect(f.steps()).toEqual(['running', 'canceled']);
          await pause(300);
          expect(returned).toBe(false);
          f.release();
          await stop;
          expect(f.landed()).toBe(true);
          expect(f.steps()).toEqual(['completed', 'canceled']);
          expect(f.mission()).toBe('canceled');
          await pause(300);
          expect(f.runtime.inputs).toHaveLength(1);
          const reports = f.coordinator.listWorkerReports(f.taskId, 0);
          expect(reports).toHaveLength(1);
          expect(reports[0]!.content).toContain('"status":"succeeded"');
          f.persistence.close();
        },
        60_000,
      );

      it('2 工程目の担当だけを止めても、別の担当の 1 工程目は終わり、計画は閉じる', async () => {
        const f = await integratingPlan(false);
        await f.coordinator.stopWorker(f.taskId, f.second);
        expect(f.steps()).toEqual(['running', 'canceled']);
        f.release();
        await vi.waitFor(() => expect(f.mission()).toBe('canceled'), 15_000);
        expect(f.steps()).toEqual(['completed', 'canceled']);
        expect(f.landed()).toBe(true);
        await f.coordinator.stopAll(f.taskId);
        f.persistence.close();
      }, 60_000);

      it('取り込みが終わらない時は、いつまでも待たずに理由を返す', async () => {
        const f = await integratingPlan(true);
        const base = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
        const stop = f.coordinator.stopAll(f.taskId);
        stop.catch(() => undefined);
        await pause(300);
        clock.mockReturnValue(base + 61_000);
        await expect(stop).rejects.toThrow('取り込んでいる途中');
        clock.mockRestore();
        // もう一度止めれば、取り込みの後に止まる。
        const again = f.coordinator.stopAll(f.taskId);
        f.release();
        await again;
        expect(f.steps()).toEqual(['completed', 'canceled']);
        expect(f.runtime.inputs).toHaveLength(1);
        f.persistence.close();
      }, 60_000);

      /** `count` 人の担当が動き、並びの先頭から `finalizing` 人は、終わった仕事を取り込んでいる所。 */
      const finalizingReaders = async (count: number, finalizing: number) => {
        const f = await readers(count);
        const works = await Promise.all(f.workers.map((_, index) => f.assign(index, '調べる')));
        await dispatched(f.runtime, count);
        const target = f.coordinator as unknown as {
          requireWorkspaceWrite(...args: unknown[]): Promise<unknown>;
        };
        const original = target.requireWorkspaceWrite.bind(f.coordinator);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let reached = 0;
        target.requireWorkspaceWrite = async (...args) => {
          reached += 1;
          await gate;
          return original(...args);
        };
        const order = f.persistence
          .getTeamSnapshot(f.teamId)
          .agents.filter(({ kind }) => kind === 'worker')
          .map(({ id }) => id);
        for (const id of order.slice(0, finalizing)) f.runtime.pending.get(id)!.resolve();
        await vi.waitFor(() => expect(reached).toBe(finalizing));
        return { ...f, works, order, release };
      };

      it('取り込み中の担当を待つ間も、動いているほかの担当はすぐ止まり、「全部止める」は最後まで終わる', async () => {
        const f = await finalizingReaders(3, 1);
        const stopped = vi.spyOn(f.runtime, 'stop');
        const stop = f.coordinator.stopAll(f.taskId);
        stop.catch(() => undefined);
        await pause(300);
        expect(stopped.mock.calls.map(([id]) => id).sort()).toEqual(f.order.slice(1).sort());
        expect(f.works.map(f.state).sort()).toEqual(['canceled', 'canceled', 'running']);
        f.release();
        await stop;
        expect(f.works.map(f.state).sort()).toEqual(['canceled', 'canceled', 'completed']);
        // 待つ間に自分で終わった担当は「終わった」のまま。
        const agents = f.persistence.getTeamSnapshot(f.teamId).agents;
        expect(f.order.map((id) => agents.find((agent) => agent.id === id)!.state)).toEqual([
          'done',
          'stopped',
          'stopped',
        ]);
        expect(f.persistence.getTeam(f.teamId).state).toBe('completed');
        f.persistence.close();
      }, 30_000);

      it('取り込み中の担当が何人いても、待つのは全体で 1 回分で、理由の文もそのまま返す', async () => {
        const f = await finalizingReaders(2, 2);
        const base = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
        const stop = f.coordinator.stopAll(f.taskId);
        stop.catch(() => undefined);
        await pause(300);
        clock.mockReturnValue(base + 61_000);
        await expect(stop).rejects.toBeInstanceOf(TeamStopWaitingError);
        clock.mockRestore();
        f.release();
        await f.coordinator.stopAll(f.taskId);
        expect(f.works.map(f.state)).toEqual(['completed', 'completed']);
        f.persistence.close();
      }, 30_000);

      it('取り消しを保存できなくても、待ち行列の作業は後から始まらない', async () => {
        const f = await readers(2, new TeamExecutionScheduler(1));
        const running = await f.assign(0, 'A');
        await dispatched(f.runtime);
        const queued = await f.assign(1, 'B');
        const record = vi
          .spyOn(f.persistence, 'cancelQueuedTeamExecution')
          .mockImplementation(() => {
            throw new Error('disk full');
          });
        await expect(f.coordinator.stopWorker(f.taskId, f.workers[1]!)).rejects.toThrow(
          'disk full',
        );
        f.runtime.pending.get(f.workers[0]!)!.resolve();
        await vi.waitFor(() => expect(f.state(running)).toBe('completed'));
        await pause(300);
        expect(f.runtime.inputs).toHaveLength(1);
        record.mockRestore();
        await f.coordinator.stopWorker(f.taskId, f.workers[1]!);
        expect(f.state(queued)).toBe('canceled');
        f.persistence.close();
      }, 30_000);

      it.each(['開いたまま', '開き直し'])(
        '取り込み中に止めた担当の結果は、失わずに取り込む（%s）',
        async (how) => {
          const f = await interruptedWriter();
          await f.coordinator.resumeExecution(f.taskId, f.executionId);
          await dispatched(f.runtime);
          const held = holdIntegration(f.coordinator);
          f.runtime.pending.get(f.workerId)!.resolve();
          await held.reached;
          const stop = f.coordinator.stopAll(f.taskId);
          stop.catch(() => undefined);
          let { persistence } = f;
          if (how === '開いたまま') {
            held.release();
            await stop;
          } else {
            await pause(100);
            persistence.close();
            persistence = new SqlitePersistenceClient(f.databasePath);
            persistence.initializeMutationRecovery('reopen', new Date().toISOString());
            const restarted = coordinatorFor(persistence, new HeldWriter(), f.worktreesRoot);
            const again = holdIntegration(restarted);
            restarted.recoverOnStartup();
            await again.reached;
            // 開き直したアプリが取り込み直す間に、もう一度止める。
            const secondStop = restarted.stopAll(f.taskId);
            again.release();
            await secondStop;
          }
          expect(persistence.getTeamExecution(f.executionId).state).toBe('completed');
          expect(existsSync(join(f.workspace, 'before.txt'))).toBe(true);
          persistence.close();
        },
        60_000,
      );

      it('止め終わる前にアプリが閉じたら、待ち行列や再試行待ちの作業も、開き直した後に始まらない', async () => {
        const f = await readers(3, new TeamExecutionScheduler(1));
        const limited = await f.assign(0, 'A');
        await dispatched(f.runtime);
        f.runtime.pending.get(f.workers[0]!)!.reject(new ProviderRateLimitedError('429', 30_000));
        await vi.waitFor(() => expect(f.state(limited)).toBe('waiting_rate_limit'));
        const running = await f.assign(1, 'B');
        await dispatched(f.runtime, 2);
        const queued = await f.assign(2, 'C');
        vi.spyOn(f.runtime, 'stop').mockReturnValue(new Promise(() => undefined));
        void f.coordinator.stopAll(f.taskId).catch(() => undefined);
        await pause(50);
        f.persistence.close();

        const reopened = new SqlitePersistenceClient(f.path);
        reopened.initializeMutationRecovery('reopen', new Date().toISOString());
        const runtime = new HeldWriter();
        coordinatorFor(reopened, runtime).recoverOnStartup();
        await pause(300);
        expect(runtime.inputs).toEqual([]);
        expect([limited, running, queued].map((id) => reopened.getTeamExecution(id).state)).toEqual(
          ['canceled', 'canceled', 'canceled'],
        );
        reopened.close();
      }, 30_000);

      /** 書き込みの担当の取り込みが止まって再開待ちになり、読み取りの担当が 1 人動いている。 */
      const blockedIntegration = async () => {
        const f = await interruptedWriter();
        await f.coordinator.resumeExecution(f.taskId, f.executionId);
        await dispatched(f.runtime);
        // 利用者の作業フォルダーに同じ名前の別の変更があると、取り込みは人の判断を待つ。
        writeFileSync(join(f.workspace, 'before.txt'), '利用者の変更\n');
        f.runtime.pending.get(f.workerId)!.resolve();
        const state = (executionId: string) => f.persistence.getTeamExecution(executionId).state;
        await vi.waitFor(() => expect(state(f.executionId)).toBe('waiting_resume'), 15_000);
        rmSync(join(f.workspace, 'before.txt'));
        const readers: { workerId: string; executionId: string }[] = [];
        for (const role of ['reader-1', 'reader-2']) {
          const { id } = await f.coordinator.hireWorker({
            taskId: f.taskId,
            role,
            objective: 'x',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          });
          const { executionId } = await f.coordinator.assignTask({
            taskId: f.taskId,
            targetAgentId: id,
            content: '調べる',
            doneCriteria: ['終わる'],
          });
          readers.push({ workerId: id, executionId });
        }
        await dispatched(f.runtime, 3);
        return { ...f, state, readers };
      };

      it('取り込み直しが順番を占めていても、動いている担当はすぐ止まり、待つのは押した時から 60 秒まで', async () => {
        const f = await blockedIntegration();
        const [first, second] = f.readers;
        const held = holdIntegration(f.coordinator);
        const resumed = f.coordinator.resumeExecutionIntegration(f.taskId, f.executionId);
        await held.reached;
        // 1 人だけ止める時も、順番を待たない。
        await f.coordinator.stopWorker(f.taskId, first!.workerId);
        expect([first, second].map((work) => f.state(work!.executionId))).toEqual([
          'canceled',
          'running',
        ]);
        const base = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
        const stop = f.coordinator.stopAll(f.taskId);
        stop.catch(() => undefined);
        await vi.waitFor(() => expect(f.state(second!.executionId)).toBe('canceled'));
        clock.mockReturnValue(base + 61_000);
        await expect(stop).rejects.toBeInstanceOf(TeamStopWaitingError);
        clock.mockRestore();
        // 取り込みの結果は失わず、もう一度止めれば最後まで終わる。
        held.release();
        await resumed;
        await f.coordinator.stopAll(f.taskId);
        expect(f.state(f.executionId)).toBe('completed');
        expect(existsSync(join(f.workspace, 'before.txt'))).toBe(true);
        expect(f.persistence.getTeamByTask(f.taskId)!.state).toBe('completed');
        f.persistence.close();
      }, 60_000);

      it('1 人の停止が取り込みを待つ間も、ほかの担当の停止と「全部止める」はすぐ効く', async () => {
        const f = await finalizingReaders(3, 1);
        const work = (index: number) => f.works[f.workers.indexOf(f.order[index]!)]!;
        const waiting = f.coordinator.stopWorker(f.taskId, f.order[0]!);
        await f.coordinator.stopWorker(f.taskId, f.order[1]!);
        expect(f.state(work(1))).toBe('canceled');
        expect(f.state(work(2))).toBe('running');
        const all = f.coordinator.stopAll(f.taskId);
        await vi.waitFor(() => expect(f.state(work(2))).toBe('canceled'));
        expect(f.state(work(0))).toBe('running');
        f.release();
        await Promise.all([waiting, all]);
        expect(f.state(work(0))).toBe('completed');
        expect(f.persistence.getTeam(f.teamId).state).toBe('completed');
        f.persistence.close();
      }, 30_000);

      it('止まったと分からない担当がいても、停止は 60 秒で返り、ほかの担当と次の依頼を塞がない', async () => {
        const f = await readers(3);
        const works = [await f.assign(0, 'A'), await f.assign(1, 'B')];
        await dispatched(f.runtime, 2);
        const stopRuntime = f.runtime.stop.bind(f.runtime);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        vi.spyOn(f.runtime, 'stop').mockImplementation(async (id) => {
          if (id === f.workers[0]) await gate;
          return stopRuntime(id);
        });
        const base = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
        const all = f.coordinator.stopAll(f.taskId);
        const one = f.coordinator.stopWorker(f.taskId, f.workers[0]!);
        all.catch(() => undefined);
        one.catch(() => undefined);
        await vi.waitFor(() => expect(works.map(f.state)).toEqual(['running', 'canceled']));
        clock.mockReturnValue(base + 61_000);
        await expect(all).rejects.toMatchObject({ reason: 'unconfirmed' });
        await expect(one).rejects.toMatchObject({ reason: 'unconfirmed' });
        clock.mockRestore();
        const next = await f.coordinator.hireWorker({
          taskId: f.taskId,
          role: 'next',
          objective: 'x',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
        expect(next.state).toBe('ready');
        // もう一度止めて、担当が終われば、最後まで止まる。
        const again = f.coordinator.stopAll(f.taskId);
        release();
        await again;
        expect(works.map(f.state)).toEqual(['canceled', 'canceled']);
        expect(f.persistence.getTeam(f.teamId).state).toBe('completed');
        f.persistence.close();
      }, 30_000);

      it.each(['全部止める', '担当を止める'])(
        '止めている担当が道具で新しい作業を頼んだら、待たせずに断る（%s）',
        async (how) => {
          const f = await readers(1);
          await f.assign(0, 'A');
          await dispatched(f.runtime);
          const stopRuntime = f.runtime.stop.bind(f.runtime);
          let refused: unknown;
          // API の Manager と同じく、担当は、使っている道具が返るまで終わらない。
          vi.spyOn(f.runtime, 'stop').mockImplementationOnce(async (id) => {
            refused = await f.coordinator
              .hireWorkerAs(
                {
                  taskId: f.taskId,
                  role: 'child',
                  objective: 'x',
                  contextInheritancePolicy: 'none',
                  writeCapable: false,
                },
                id,
              )
              .catch((error: Error) => error.name);
            return stopRuntime(id);
          });
          await (how === '全部止める'
            ? f.coordinator.stopAll(f.taskId)
            : f.coordinator.stopWorker(f.taskId, f.workers[0]!));
          expect(refused).toBe('TeamWorkStoppedError');
          f.persistence.close();
        },
        10_000,
      );

      it.each([
        ['画面', 'Leader の返事の後'],
        ['画面', 'Leader の返事の途中'],
        ['Leader の道具', 'Leader の返事の途中'],
      ])(
        '開き直した直後の取り込みの順番を待つ間に止めても、終わった担当の成果を捨てない（%s・%s）',
        async (who, when) => {
          const f = await blockedIntegration();
          const turn =
            when === 'Leader の返事の途中'
              ? f.persistence.startTurn(f.taskId, 'Teamで進めて', [], true)
              : null;
          const isolation = f.persistence.getTeamExecutionIsolation.bind(f.persistence);
          // 先に並んだ、別の担当の取り込みの代わり。
          let release!: () => void;
          const ahead = (
            f.coordinator as unknown as {
              enqueue(taskId: string, action: () => Promise<void>): Promise<void>;
            }
          ).enqueue(f.taskId, () => new Promise<void>((resolve) => (release = resolve)));
          const resumed =
            who === '画面'
              ? f.coordinator.resumeExecutionIntegration(f.taskId, f.executionId)
              : leaderTool(f, turn!.turnId, 'team_resume_execution', {
                  executionId: f.executionId,
                });
          const stop = f.coordinator.stopAll(f.taskId);
          await vi.waitFor(() =>
            expect(f.readers.map((work) => f.state(work.executionId))).toEqual([
              'canceled',
              'canceled',
            ]),
          );
          release();
          await Promise.all([ahead, resumed, stop]);
          expect(f.state(f.executionId)).toBe('completed');
          expect(isolation(f.executionId)?.phase).toBe('completed');
          expect(existsSync(join(f.workspace, 'before.txt'))).toBe(true);
          f.persistence.close();
        },
        60_000,
      );

      it.each(['割り当て', 'まとめた割り当て', '計画', '再開', '取り込みの再開'])(
        '順番待ちが空でも、始める前の確認の間に Leader を止めたら、%sは始まらない',
        async (what) => {
          const f =
            what === '取り込みの再開' ? await blockedIntegration() : await interruptedWriter();
          if (what !== '再開' && what !== '取り込みの再開')
            await f.coordinator.cancelExecution(f.taskId, f.executionId);
          const { turnId } = f.persistence.startTurn(f.taskId, 'Teamで進めて', [], true);
          const before = f.persistence.listTeamExecutions(
            f.persistence.getTeamByTask(f.taskId)!.id,
          );
          const started = f.runtime.inputs.length;
          // 確認が始まった所で止める。確認の中身は本物のまま。
          let stopped = false;
          const stopThen =
            <T>(check: () => Promise<T>) =>
            async () => {
              await pause(1);
              f.persistence.cancelTurnAndFinishGoal(f.taskId, turnId);
              f.coordinator.revokePendingHires(f.taskId, turnId);
              stopped = true;
              return check();
            };
          const target = f.coordinator as unknown as {
            requireWorkspaceWriteEligibility(): Promise<unknown>;
            verifyWorkspace?: () => Promise<void>;
          };
          if (what === '再開' || what === '取り込みの再開')
            target.verifyWorkspace = stopThen(() => Promise.resolve());
          else {
            const eligibility = f.coordinator['requireWorkspaceWriteEligibility'].bind(
              f.coordinator,
            );
            target.requireWorkspaceWriteEligibility = stopThen(() => eligibility(f.taskId));
          }
          const step = {
            workerId: f.workerId,
            objective: '書く',
            doneCriteria: ['終わる'],
            access: 'workspace-write',
          };
          const [tool, input] = {
            割り当て: ['team_assign_task', step],
            まとめた割り当て: ['team_assign_tasks', { assignments: [step] }],
            計画: [
              'team_assign_mission',
              { objective: '計画', doneCriteria: ['終わる'], steps: [step, step] },
            ],
            再開: ['team_resume_execution', { executionId: f.executionId }],
            取り込みの再開: ['team_resume_execution', { executionId: f.executionId }],
          }[what] as [string, object];
          const result = (await leaderTool(f, turnId, tool, input)) as {
            error?: string;
            results?: { error?: string }[];
          };
          expect(stopped).toBe(true);
          expect((result.results?.[0] ?? result).error).toBe('TeamWorkStoppedError');
          await pause(300);
          expect(f.runtime.inputs).toHaveLength(started);
          // 作業は増えず、状態も変わらない。再開と取り込みは、後からもう一度頼める。
          expect(
            f.persistence.listTeamExecutions(before[0]!.teamId).map(({ id, state }) => [id, state]),
          ).toEqual(before.map(({ id, state }) => [id, state]));
          await f.coordinator.stopAll(f.taskId);
          f.persistence.close();
        },
        60_000,
      );

      it('担当を止めた後、記録の順番だけが来ない時は、止めたことを伝える', async () => {
        const f = await readers(1);
        const work = await f.assign(0, 'A');
        await dispatched(f.runtime);
        let release!: () => void;
        void (
          f.coordinator as unknown as {
            enqueue(taskId: string, action: () => Promise<void>): Promise<void>;
          }
        ).enqueue(f.taskId, () => new Promise<void>((resolve) => (release = resolve)));
        const base = Date.now();
        const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
        const stop = f.coordinator.stopAll(f.taskId);
        stop.catch(() => undefined);
        await vi.waitFor(() => expect(f.state(work)).toBe('canceled'));
        clock.mockReturnValue(base + 61_000);
        await expect(stop).rejects.toThrow('担当は止めました');
        clock.mockRestore();
        release();
        await vi.waitFor(() => expect(f.persistence.getTeam(f.teamId).state).toBe('completed'));
        f.persistence.close();
      }, 30_000);

      it('同じ担当の停止が重なっても、どちらも止め終わってから返る', async () => {
        const f = await readers(1);
        const work = await f.assign(0, 'A');
        await dispatched(f.runtime);
        await Promise.all([
          f.coordinator.stopWorker(f.taskId, f.workers[0]!),
          f.coordinator.stopAll(f.taskId),
          f.coordinator.stopAll(f.taskId),
        ]);
        expect(f.state(work)).toBe('canceled');
        expect(f.persistence.getTeam(f.teamId).state).toBe('completed');
        f.persistence.close();
      }, 30_000);

      it('方針の変更で止めている途中に押しても、続きを始めずに止まる', async () => {
        const f = await readers(1);
        const work = await f.assign(0, 'A');
        await dispatched(f.runtime);
        const stopRuntime = f.runtime.stop.bind(f.runtime);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        vi.spyOn(f.runtime, 'stop').mockImplementationOnce(async (id) => {
          await gate;
          return stopRuntime(id);
        });
        const steered = f.coordinator.steerExecution(f.taskId, work, '別の方針で');
        await pause(50);
        const stop = f.coordinator.stopAll(f.taskId);
        release();
        await stop;
        expect(await steered).toMatchObject({ state: 'canceled' });
        expect(f.state(work)).toBe('canceled');
        expect(f.runtime.inputs).toHaveLength(1);
        f.persistence.close();
      }, 30_000);

      it.each(['Leader の返事の途中', '返事の後'])(
        '押した時に順番を待っていた割り当ては始まらず、止めた返事からは新しく始められない（%s）',
        async (when) => {
          const f = await readers(2);
          const turn =
            when === '返事の後'
              ? null
              : f.persistence.startTurn(f.taskId, 'Teamで進めて', [], true);
          const running = await f.assign(0, 'A');
          await dispatched(f.runtime);
          const ahead = f.assign(1, 'B').then(f.state, (error: Error) => error.name);
          const stop = f.coordinator.stopAll(f.taskId);
          const hire = async () => {
            const turnId = f.persistence.getActiveTurnId(f.taskId);
            const input = {
              role: 'late',
              objective: 'x',
              contextInheritancePolicy: 'none' as const,
              writeCapable: false,
            };
            if (turnId === null)
              return (await f.coordinator.hireWorker({ taskId: f.taskId, ...input })).state;
            const hired = (await leaderTool(f, turnId, 'team_hire_worker', {
              ...input,
              agentKind: 'worker',
            })) as { state?: string; error?: string };
            return hired.state ?? hired.error;
          };
          // 止めている途中に来た依頼も、止め終わってから扱う。
          const late = hire();
          await stop;
          expect(f.state(running)).toBe('canceled');
          expect(
            f.persistence.listTeamExecutions(f.teamId).map(({ state }) => state),
          ).not.toContain('queued');
          await ahead;
          await pause(100);
          expect(f.runtime.inputs).toHaveLength(1);
          if (turn !== null) {
            expect([await late, await hire()]).toEqual([
              'TeamWorkStoppedError',
              'TeamWorkStoppedError',
            ]);
            f.persistence.cancelTurnAndFinishGoal(f.taskId, turn.turnId);
            f.persistence.startTurn(f.taskId, '新しく進めて', [], true);
          } else expect(await late).toBe('ready');
          expect(await hire()).toBe('ready');
          f.persistence.close();
        },
        30_000,
      );

      it('工程の後片付けの間に止めたら、取り消した次の工程を予約しない', async () => {
        const f = await writingPlan(false);
        const target = f.coordinator as unknown as {
          cleanupIntegratedMissionWorktree(...args: unknown[]): Promise<unknown>;
          executionScheduler: TeamExecutionScheduler;
        };
        const cleanup = target.cleanupIntegratedMissionWorktree.bind(f.coordinator);
        let stop: Promise<unknown> | undefined;
        target.cleanupIntegratedMissionWorktree = async (...args) => {
          stop ??= f.coordinator.stopWorker(f.taskId, f.second);
          await stop;
          return cleanup(...args);
        };
        const requeue = vi.spyOn(target.executionScheduler, 'requeueActive');
        f.runtime.pending.get(f.first)!.resolve();
        await vi.waitFor(() => expect(f.steps()).toEqual(['completed', 'canceled']), 15_000);
        await vi.waitFor(
          () => expect(target.executionScheduler.snapshot().activeCount).toBe(0),
          15_000,
        );
        expect(requeue).not.toHaveBeenCalled();
        expect(f.runtime.inputs).toHaveLength(1);
        f.persistence.close();
      }, 60_000);

      it('反映の後・完了の記録の前に止めて閉じても、その工程は完了として残り、次の工程は始まらない', async () => {
        const f = await writingPlan(false);
        const target = f.coordinator as unknown as {
          queueMissionWorktreeIntegration(input: unknown): Promise<unknown>;
        };
        const integrate = target.queueMissionWorktreeIntegration.bind(f.coordinator);
        let integrated = false;
        target.queueMissionWorktreeIntegration = async (input) => {
          await integrate(input);
          integrated = true;
          return new Promise(() => undefined);
        };
        f.runtime.pending.get(f.first)!.resolve();
        await vi.waitFor(() => expect(integrated).toBe(true), 15_000);
        void f.coordinator.stopAll(f.taskId).catch(() => undefined);
        expect(f.steps()).toEqual(['running', 'canceled']);
        f.persistence.close();

        const reopened = new SqlitePersistenceClient(f.databasePath);
        reopened.initializeMutationRecovery('reopen', new Date().toISOString());
        const runtime = new HeldWriter();
        coordinatorFor(reopened, runtime).recoverOnStartup();
        await pause(300);
        const mission = reopened.getTeamMission(f.missionId);
        expect(
          mission.steps.map(({ executionId }) => reopened.getTeamExecution(executionId).state),
        ).toEqual(['completed', 'canceled']);
        expect(mission.state).toBe('canceled');
        expect(mission.steps[0]!.checkpoint?.changedFiles).toEqual(['before.txt']);
        expect(f.landed()).toBe(true);
        expect(runtime.inputs).toEqual([]);
        reopened.close();
      }, 60_000);

      it.each(['全部止める', '担当を止める'])(
        '停止を確かめられなかった担当は、失敗してもやり直さず、次の工程も始めない（%s）',
        async (how) => {
          const f = await readers(2);
          const mission = await f.coordinator.assignMission({
            taskId: f.taskId,
            objective: '計画',
            doneCriteria: ['終わる'],
            steps: f.workers.map((workerId) => ({
              workerId,
              objective: '調べる',
              doneCriteria: ['終わる'],
              access: 'read-only' as const,
            })),
          });
          await dispatched(f.runtime);
          vi.spyOn(f.runtime, 'stop').mockRejectedValue(new Error('stop unconfirmed'));
          await expect(
            how === '全部止める'
              ? f.coordinator.stopAll(f.taskId)
              : f.coordinator.stopWorker(f.taskId, f.workers[0]!),
          ).rejects.toThrow('stop unconfirmed');
          f.runtime.pending.get(f.workers[0]!)!.reject(new Error('crash'));
          await pause(500);
          expect(f.runtime.inputs).toHaveLength(1);
          expect(mission.steps.map(({ executionId }) => f.state(executionId))).toEqual([
            'canceled',
            'canceled',
          ]);
          expect(f.persistence.getTeamMission(mission.id).state).toBe('canceled');
          f.persistence.close();
        },
        30_000,
      );

      it('停止の印を保存できなくても担当は止め、次の停止も効く', async () => {
        const f = await readers(2);
        const works = [await f.assign(0, 'A'), await f.assign(1, 'B')];
        await dispatched(f.runtime, 2);
        const mark = vi.spyOn(f.persistence, 'requestTeamAttemptStop').mockImplementation(() => {
          throw new Error('disk full');
        });
        await f.coordinator.stopAll(f.taskId).catch(() => undefined);
        expect(works.map(f.state)).toEqual(['canceled', 'canceled']);
        mark.mockRestore();
        await f.coordinator.stopAll(f.taskId);
        expect(f.persistence.getTeam(f.teamId).state).toBe('completed');
        f.persistence.close();
      }, 30_000);

      it('再開待ちになった直後に計画を再開しても、待ち行列に残ったままにならない', async () => {
        const f = await writingPlan(true);
        // 担当の処理が片付く前に、再開待ちだけが先に見える。
        let resumed: Promise<unknown> | undefined;
        const transition = f.persistence.transitionTeamMission.bind(f.persistence);
        vi.spyOn(f.persistence, 'transitionTeamMission').mockImplementation((id, to, now) => {
          const next = transition(id, to, now);
          if (to === 'waiting_resume')
            resumed ??= f.coordinator.resumeMission(f.taskId, id).catch((error: unknown) => error);
          return next;
        });
        f.runtime.pending.get(f.first)!.reject(new Error('crash'));
        await vi.waitFor(() => expect(resumed).toBeDefined());
        expect(await resumed).toMatchObject({ id: f.missionId });
        // 前の処理が片付いた後に、待ち行列の作業が動く。
        await vi.waitFor(() => expect(f.steps()[0]).not.toBe('queued'), 15_000);
        await f.coordinator.stopAll(f.taskId);
        f.persistence.close();
      }, 60_000);

      it('再開した作業を取り消すと、再開で作った依頼も残らない', async () => {
        const f = await interruptedWriter();
        const { executionScheduler } = f.coordinator as unknown as {
          executionScheduler: { pump(): void };
        };
        vi.spyOn(executionScheduler, 'pump').mockImplementation(() => undefined);
        await f.coordinator.resumeExecution(f.taskId, f.executionId);
        await f.coordinator.stopAll(f.taskId);
        const dispatch = f.persistence.getTeamExecutionDispatch(f.executionId);
        expect(f.persistence.getTeamTask(dispatch.teamTaskId).status).toBe('canceled');
        expect(f.persistence.getTeamDelivery(dispatch.messageId)?.state).toBe('failed');
        f.persistence.close();
      }, 60_000);
    });

    describe('API の Manager の待ち', () => {
      /** 本物の TeamCoordinator で、`team_wait_reports` だけを `rounds` 回呼ぶ Manager を動かす。 */
      const manager = async (
        child: 'なし' | '再開待ち' | '席の空き待ち' | '動いている',
        rounds: number,
      ) => {
        const persistence = new SqlitePersistenceClient(join(temporary('db'), 'test.sqlite3'));
        const connection = localProviderTestConnection();
        persistence.createProviderConnection(connection);
        const task = persistence.createTask('Manager');
        const fallback = new HeldWriter();
        let managerId = '';
        let calls = 0;
        const common = {
          taskId: task.id,
          objective: 'x',
          contextInheritancePolicy: 'none' as const,
          writeCapable: false,
        };
        const registry = new MainProviderRegistry();
        registry.register({
          runtimeKind: connection.runtimeKind,
          providerId: 'localai',
          runtime: {
            verify: vi.fn(),
            listModels: vi.fn(),
            cancel: vi.fn(),
            async *execute() {
              calls += 1;
              if (calls === 1 && child !== 'なし') {
                const hired = await coordinator.hireWorkerAs(
                  {
                    ...common,
                    role: 'child',
                    // 受け継ぐと、この Manager の偽の Provider が子の分まで受け取る。
                    ...(child === '動いている'
                      ? {
                          modelSelection: {
                            connectionId: 'builtin:codex-cli',
                            requestedProvider: 'openai',
                            requestedModel: 'gpt-5.6-sol',
                          },
                        }
                      : {}),
                  },
                  managerId,
                );
                if (child === '再開待ち') {
                  const execution = persistence.createTeamExecution({
                    teamId: hired.teamId!,
                    assigneeAgentId: hired.id,
                    createdByAgentId: managerId,
                    instruction: 'x',
                    accessMode: 'read-only',
                    now: new Date().toISOString(),
                  });
                  persistence.transitionTeamExecution({
                    executionId: execution.id,
                    to: 'waiting_resume',
                    now: new Date().toISOString(),
                  });
                } else {
                  await coordinator.assignTaskAs(
                    { taskId: task.id, targetAgentId: hired.id, content: 'x', doneCriteria: ['x'] },
                    managerId,
                  );
                  if (child === '動いている') await dispatched(fallback);
                }
              }
              if (calls <= rounds) {
                const callId = `wait-${String(calls)}`;
                yield { type: 'tool_call', callId, name: 'team_wait_reports', input: {} };
                yield { type: 'completed', stopReason: 'tool_calls' };
                return;
              }
              yield { type: 'output_delta', text: 'まとめました' };
              yield { type: 'completed', stopReason: 'completed' };
            },
          },
        } as never);
        const runtime = new ProviderAwareTeamWorkerRuntime({
          fallback,
          verification: { requireVerifiedForExecution: async () => connection },
          registry,
          getConnection: () => connection,
          authorizeEgress: () => true,
          contextFor: () => ({
            projectItems: [],
            projectSnapshotDigest: null,
            fragments: [],
            usageEvents: [],
            compacted: false,
          }),
          managerGuidance: '',
          managerTools: [
            { name: 'team_wait_reports', description: 'wait', inputSchema: { type: 'object' } },
          ],
          workerGuidance: '',
          workerTools: [],
          executeManagerTool: ({
            worker,
            name,
            input,
            signal,
            reportCursor,
          }: Parameters<
            NonNullable<
              ConstructorParameters<typeof ProviderAwareTeamWorkerRuntime>[0]['executeManagerTool']
            >
          >[0]) =>
            executeTeamTool(coordinator, worker.taskId, name as never, input, {
              signal,
              requesterAgentId: worker.id,
              longPoll: true,
              waitReportsCursor: reportCursor,
              longPollTimeoutMs: 10,
              longPollIntervalMs: 5,
            }),
        } as unknown as ConstructorParameters<typeof ProviderAwareTeamWorkerRuntime>[0]);
        const coordinator: TeamCoordinator = coordinatorFor(
          persistence,
          runtime as unknown as DeterministicTeamWorkerRuntime,
          undefined,
          new TeamExecutionScheduler(child === '席の空き待ち' ? 1 : 10),
        );
        const hired = await coordinator.hireWorker(
          { ...common, role: 'manager', modelSelection: LOCAL_PROVIDER_TEST_SELECTION },
          { maxDirectChildren: 3, maxDelegationLevels: 3, allowManagerChildren: true } as never,
        );
        managerId = hired.id;
        const { executionId } = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: hired.id,
          content: 'manage',
          doneCriteria: ['x'],
        });
        // やり直しを数えないよう、1 回目の試行の終わりで見る。
        await vi.waitFor(
          () =>
            expect(['completed', 'failed']).toContain(
              persistence.listTeamAttempts(executionId)[0]?.state,
            ),
          { timeout: 20_000, interval: 5 },
        );
        const first = persistence.listTeamAttempts(executionId)[0]!.state;
        const count = calls;
        await coordinator.stopAll(task.id).catch(() => undefined);
        persistence.close();
        return { first, count };
      };

      it.each(['なし', '再開待ち', '席の空き待ち'] as const)(
        '待つ相手が進まなければ、上限で終わる（配下: %s）',
        async (child) => {
          const { first, count } = await manager(child, 150);
          expect(first).toBe('failed');
          expect(count).toBeLessThanOrEqual(64);
        },
        30_000,
      );

      it('動いている配下を待つ間は、上限を使い切らない', async () => {
        const { first, count } = await manager('動いている', 40);
        expect(count).toBe(41);
        expect(first).toBe('completed');
      }, 30_000);
    });

    it('反応の無い担当しかいない時の Leader の待ちは、回数に数える', async () => {
      const persistence = new SqlitePersistenceClient(join(temporary('db'), 'test.sqlite3'));
      const task = persistence.createTask('無反応');
      const runtime = new HeldWriter();
      const coordinator = coordinatorFor(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'read',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'read',
        doneCriteria: ['read'],
      });
      await dispatched(runtime);
      const exempt = async () =>
        onlyWaitedForTeam([
          {
            name: 'team_wait_reports',
            result: await executeTeamTool(
              coordinator,
              task.id,
              'team_wait_reports',
              {},
              {
                longPoll: true,
                longPollTimeoutMs: 5,
                longPollIntervalMs: 5,
              },
            ),
          },
        ]);
      expect(await exempt()).toBe(true);
      runtime.inputs[0]!.onEvent!({ type: 'quiet', sinceMs: Date.now() - 180_000 } as never);
      expect(await exempt()).toBe(false);
      await coordinator.stopAll(task.id);
      persistence.close();
    });
  });
else
  describe('Team の行き止まり Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-dead-ends.test.ts', 290_000);
      expect(result.passed, result.output).toBe(true);
    }, 300_000);
  });
