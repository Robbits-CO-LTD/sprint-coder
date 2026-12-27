import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import { SqlitePersistenceClient } from './persistence';
import { TeamAutoContinue } from './team-auto-continue';
import { teamDependencyViews } from './team-dependencies';
import { TeamExecutionScheduler, type TeamExecutionJob } from './team-execution-scheduler';
import { repeatedFailureFor, repeatedlyFailedExecutionIds, type TeamTry } from './team-failure';
import {
  cleanUpLimitFixtures,
  limitedTeam,
  openLimitDatabase,
  soon,
  type LimitedTeam,
} from './team-limit-test-fixture';
import { executeTeamTool } from './team-tools';
import { TeamWorkerWatch } from './team-watch';

afterEach(() => {
  vi.useRealTimers();
  cleanUpLimitFixtures();
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const MINUTE = 60_000;

describe('待ちが重なる仕事', () => {
  it('前の仕事を待つ間は資源待ちにせず、同じ担当の後の仕事も止めない', async () => {
    const scheduler = new TeamExecutionScheduler(8);
    const started: string[] = [];
    let ready = false;
    const submit = (id: string, extra: Partial<TeamExecutionJob> = {}) =>
      scheduler.submit({
        executionId: id,
        workerId: `w-${id}`,
        teamId: 'team',
        teamLimit: 8,
        ...extra,
        run: () => {
          started.push(id);
          return new Promise<void>(() => undefined);
        },
      });
    submit('holder', { exclusive: 'build' });
    submit('waiter', { workerId: 'w', exclusive: 'build', isReady: () => ready });
    submit('later', { workerId: 'w' });
    await flush();
    expect(started).toEqual(['holder', 'later']);
    expect(scheduler.waitingForResource('waiter')).toBeNull();
    ready = true;
    scheduler.notifyReadinessChanged();
    await flush();
    expect(scheduler.waitingForResource('waiter')).toBe('build');
  });

  it('Leader への質問の返事を待つ時間は、30 分までしか無反応から外さない', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    let asking = true;
    const nudge = vi.fn();
    const watch = new TeamWorkerWatch({
      estimated: false,
      nudged: false,
      isOverdue: () => false,
      isAwaitingAnswer: () => asking,
      nudge,
      escalate: vi.fn(),
      resumed: vi.fn(),
    });
    vi.advanceTimersByTime(59 * MINUTE);
    expect(nudge).not.toHaveBeenCalled();
    // 答えが来ないまま固まった担当も、放っておかない。
    vi.advanceTimersByTime(2 * MINUTE);
    expect(nudge).toHaveBeenCalledTimes(1);
    asking = false;
    watch.stop();
  });
});

const attempt = (id: string, over: Partial<TeamTry> = {}): TeamTry => ({
  executionId: id,
  workerId: 'w',
  instruction: '画面を作る',
  doneCriteria: ['できている'],
  unmetCriteria: ['できている'],
  succeeded: false,
  countable: true,
  summary: id,
  changedFiles: [],
  reportedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

describe('検査と依存は、同じ失敗の通算と食い違わない', () => {
  const candidate = { instruction: '画面を作る', doneCriteria: ['できている'] };

  it('検査の仕事の失敗は数えず、検査の成功で通算を消さない', () => {
    const review = { review: true };
    expect(repeatedFailureFor([attempt('a'), attempt('r', review)], [], candidate)).toBeNull();
    const tries = [
      attempt('a'),
      attempt('b'),
      attempt('r', { ...review, succeeded: true, unmetCriteria: [] }),
    ];
    expect(repeatedFailureFor(tries, [], candidate)?.failures).toHaveLength(2);
    expect([...repeatedlyFailedExecutionIds(tries, [])]).toEqual([['b', 2]]);
  });

  it('見直した点を添えて頼み直した仕事も後任になり、待ちが解ける', () => {
    const execution = (id: string, content: string, state: string, at: string) => ({
      id,
      assigneeAgentId: id,
      createdByAgentId: 'leader',
      accessMode: 'read-only',
      state,
      assignedAt: at,
      completedAt: state === 'queued' ? null : at,
      instruction: { content },
    });
    const views = teamDependencyViews(
      [
        execution('first', '絵を作る', 'failed', '1'),
        execution('waiter', '画面を作る', 'queued', '1'),
        execution('retry', '絵を作る\n\n前回から変えた点: 小さく分ける', 'completed', '2'),
      ],
      [{ executionId: 'waiter', dependsOnId: 'first', kind: 'artifact', reason: null }],
    );
    expect(views.get('waiter')).toMatchObject([{ executionId: 'retry', state: 'done' }]);
  });
});

/** 119 以降の版が足した物。 */
const ADDED_TABLES = [
  'shown_images',
  'team_execution_dependencies',
  'team_execution_reviews',
  'team_worker_continuations',
  'team_repeat_refusals',
];
const ADDED_COLUMNS = {
  team_messages: ['reply_to_id', 'kind', 'origin', 'read_at', 'told_at'],
  team_executions: ['nudged_at', 'stalled_at', 'stalled_told_at', 'exclusive_resource'],
};

function schemaOf(path: string) {
  const db = new Database(path, { readonly: true });
  const tables = [...ADDED_TABLES, ...Object.keys(ADDED_COLUMNS)];
  const schema = {
    versions: db
      .prepare('SELECT version, checksum FROM schema_migrations WHERE version >= 119')
      .all(),
    tables: tables.map((table) => ({
      table,
      columns: db.prepare(`PRAGMA table_info(${table})`).all(),
      foreignKeys: db.prepare(`PRAGMA foreign_key_list(${table})`).all(),
    })),
  };
  db.close();
  return schema;
}

type Assigned = { ok: boolean; executionId: string };

async function assign(f: LimitedTeam, worker: number, extra: object = {}) {
  return (await executeTeamTool(f.coordinator, f.taskId, 'team_assign_task', {
    workerId: f.workers[worker]!,
    objective: `仕事${String(worker)}`,
    doneCriteria: ['できている'],
    ...extra,
  })) as Assigned;
}

async function teamAfterTurn(workers: number) {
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

const askLeader = (f: LimitedTeam, worker: number) =>
  executeTeamTool(
    f.coordinator,
    f.taskId,
    'team_send_message',
    {
      targetAgentId: f.persistence.getTeam(f.teamId).leaderAgentId,
      content: '色はどうしますか',
      kind: 'question',
    },
    { requesterAgentId: f.workers[worker]! },
  );

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('合流した Team の機能（DB）', () => {
    it('119 の DB から更新しても、新しい DB と同じ形になる', () => {
      const fresh = openLimitDatabase();
      fresh.close();
      const old = openLimitDatabase();
      old.persistence.createTask('古い仕事');
      old.close();
      const db = new Database(old.path);
      db.exec('DROP INDEX turn_events_accepted_task_idx');
      for (const table of ADDED_TABLES) db.exec(`DROP TABLE ${table}`);
      for (const [table, columns] of Object.entries(ADDED_COLUMNS))
        for (const column of columns) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      db.exec('DELETE FROM schema_migrations WHERE version >= 120');
      db.close();
      const upgraded = new SqlitePersistenceClient(old.path);
      expect(upgraded.listTasks()).toHaveLength(1);
      upgraded.close();
      const expected = schemaOf(fresh.path);
      expect(expected.versions).toHaveLength(7);
      expect(schemaOf(old.path)).toEqual(expected);
    });

    it('行き止まりの待ちと担当の質問が重なっても、Leader を起こすのは 1 回', async () => {
      const f = await teamAfterTurn(3);
      const first = await assign(f, 0);
      const waiter = await assign(f, 1, {
        dependsOn: [{ executionId: first.executionId, kind: 'artifact' }],
      });
      await assign(f, 2);
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      await askLeader(f, 2);
      await f.coordinator.cancelExecution(f.taskId, first.executionId);
      await soon(() => expect(f.state(first.executionId)).toBe('canceled'));
      const h = autoContinue(f);
      h.auto.continueNow(f.taskId);
      expect(h.turns).toHaveLength(1);
      const guidance = f.persistence
        .prepareContext(f.taskId, h.turns[0]!)
        .fragments.find(({ id }) => id.startsWith('team-auto-continue:'))!.content;
      expect(guidance).toContain(`- ${waiter.executionId}: 待っていた`);
      expect(guidance).toContain('担当からの答えの無い質問: 1件');
      finishTurn(f, h.turns[0]!);
      h.auto.turnEnded(f.taskId, h.turns[0]!, 'completed');
      expect(f.persistence.getTeamAutoContinueStatus(f.taskId).state).toBe('idle');
      expect(h.turns).toHaveLength(1);
      h.auto.dispose();
    }, 70_000);

    it('利用者が止めた仕事を待つ作業は、後で起きた Turn でも頼み直しを案内しない', async () => {
      const f = await teamAfterTurn(3);
      const first = await assign(f, 0);
      const waiter = await assign(f, 1, {
        dependsOn: [{ executionId: first.executionId, kind: 'artifact' }],
      });
      await assign(f, 2);
      await soon(() => expect(f.runtime.inputs).toHaveLength(2));
      await f.coordinator.stopWorker(f.taskId, f.workers[0]!, { byUser: true });
      await soon(() => expect(f.state(first.executionId)).toBe('canceled'));
      await askLeader(f, 2);
      const h = autoContinue(f);
      h.auto.continueNow(f.taskId);
      expect(h.turns).toHaveLength(1);
      const guidance = f.persistence
        .prepareContext(f.taskId, h.turns[0]!)
        .fragments.find(({ id }) => id.startsWith('team-auto-continue:'))!.content;
      expect(guidance).toContain(
        `- ${waiter.executionId}: 待っていた ${first.executionId} が canceled（利用者が止めた作業。頼み直さない）`,
      );
      expect(guidance).not.toContain('頼み直すと、終わり次第始まる');
      const status = (await executeTeamTool(f.coordinator, f.taskId, 'team_get_status', {})) as {
        team: { next: string[] };
      };
      expect(status.team.next.join('\n')).toContain('利用者が止めた作業を待つ作業が1件');
      expect(status.team.next.join('\n')).not.toContain('頼み直す（');
      h.auto.dispose();
    }, 70_000);

    it('利用者の停止は、質問・前の仕事・資源のどの待ちにも効く', async () => {
      const f = await teamAfterTurn(3);
      const holder = await assign(f, 0, { exclusive: 'build' });
      const resource = await assign(f, 1, { exclusive: 'build' });
      const dependency = await assign(f, 2, {
        exclusive: 'build',
        dependsOn: [{ executionId: holder.executionId, kind: 'artifact' }],
      });
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      expect(f.summary(resource.executionId).waitingForResource).toBe('build');
      // 前の仕事を待つ間は、資源待ちとは出さない。
      expect(f.summary(dependency.executionId).waitingForResource).toBeUndefined();
      await askLeader(f, 0);
      expect(f.summary(holder.executionId).awaitingAnswer).toBe(true);
      for (const worker of [2, 1, 0])
        await f.coordinator.stopWorker(f.taskId, f.workers[worker]!, { byUser: true });
      for (const { executionId } of [holder, resource, dependency])
        await soon(() => expect(f.state(executionId)).toBe('canceled'));
      expect(f.runtime.inputs).toHaveLength(1);
      expect(f.summary(holder.executionId).awaitingAnswer).toBeUndefined();
      const h = autoContinue(f);
      h.auto.continueNow(f.taskId);
      expect(h.turns).toHaveLength(0);
      h.auto.dispose();
    }, 70_000);

    it('検査の仕事は、保存した記録でも通算に入らない', async () => {
      const f = await teamAfterTurn(1);
      const execution = await assign(f, 0);
      await soon(() => expect(f.runtime.isRunning(f.workers[0]!)).toBe(true));
      f.runtime.finish(f.workers[0]!, 'failed');
      await soon(() => expect(f.state(execution.executionId)).toBe('failed'));
      expect(f.persistence.listTeamTries(f.teamId)).toMatchObject([{ review: false }]);
    }, 70_000);
  });
else
  describe('合流した Team の機能 Electron ABI bridge', () => {
    it('SQLite の試験を Electron で動かす', async () => {
      const result = await runTestFileInElectron('src/main/team-combined.test.ts', 170_000);
      expect(result.passed, result.output).toBe(true);
    }, 180_000);
  });
