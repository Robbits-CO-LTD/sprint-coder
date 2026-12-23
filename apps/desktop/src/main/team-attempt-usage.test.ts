import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NormalizedProviderUsage } from '@sprint-coder/contracts';
import { DEFAULT_TEAM_BUDGET_LIMITS } from '@sprint-coder/domain';
import Database from 'better-sqlite3';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTestFileInElectron } from './electron-test-runtime';
import { SqlitePersistenceClient, type TeamAttemptRecord } from './persistence';
import { ProviderRateLimitedError } from './provider-rate-limit-retry';
import {
  TeamCoordinator,
  type TeamWorkerRuntime,
  type WorkerActivityEvent,
  type WorkerRuntimeResult,
} from './team-coordinator';
import { allCriteriaDone } from './team-worker-criteria';
import {
  mergeProviderUsage,
  TeamAttemptUsageRecorder,
  WORKER_USAGE_SAVE_INTERVAL_MS,
  type WorkerObservedUsage,
} from './worker-usage';

const cleanup: string[] = [];
const open = new Set<SqlitePersistenceClient>();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const persistence of open) persistence.close();
  open.clear();
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tokens(inputTokens: number, outputTokens = 1): NormalizedProviderUsage {
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    providerCost: null,
    source: 'runtime_observed',
  };
}
const observed = (toolCalls: number, providerUsage?: NormalizedProviderUsage) => ({
  toolCalls,
  ...(providerUsage === undefined ? {} : { providerUsage }),
});

describe('TeamAttemptUsageRecorder', () => {
  function recorder(earlier: Partial<TeamAttemptRecord> = {}) {
    const recordTeamAttemptUsage = vi.fn();
    const getTeamAttempt = vi.fn(
      () => ({ providerUsage: null, toolCallCount: null, ...earlier }) as TeamAttemptRecord,
    );
    return {
      recordTeamAttemptUsage,
      recorder: new TeamAttemptUsageRecorder({ getTeamAttempt, recordTeamAttemptUsage }, 'one'),
    };
  }

  it('saves once per interval however often a report arrives, and once at the end', () => {
    vi.useFakeTimers();
    const t = recorder();
    for (let second = 0; second < 90; second += 1) {
      t.recorder.observe(observed(second, tokens(second)));
      vi.advanceTimersByTime(1_000);
    }
    expect(WORKER_USAGE_SAVE_INTERVAL_MS).toBe(30_000);
    expect(t.recordTeamAttemptUsage.mock.calls.length).toBeLessThanOrEqual(3);
    // A Worker that goes silent has its last report saved without another one.
    vi.advanceTimersByTime(30_000);
    expect(t.recordTeamAttemptUsage).toHaveBeenLastCalledWith('one', {
      providerUsage: tokens(89),
      toolCallCount: 89,
    });
    const saved = t.recordTeamAttemptUsage.mock.calls.length;
    t.recorder.observe(observed(91, tokens(91)));
    t.recorder.finish();
    t.recorder.finish();
    t.recorder.observe(observed(92, tokens(92)));
    vi.advanceTimersByTime(120_000);
    expect(t.recordTeamAttemptUsage).toHaveBeenCalledTimes(saved + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('writes nothing when nothing was seen, and no tokens when only tools were', () => {
    const nothing = recorder();
    nothing.recorder.finish();
    expect(nothing.recordTeamAttemptUsage).not.toHaveBeenCalled();
    const tools = recorder();
    tools.recorder.observe(observed(3));
    tools.recorder.finish();
    expect(tools.recorder.providerUsage()).toBeUndefined();
    expect(tools.recordTeamAttemptUsage).toHaveBeenCalledWith('one', {
      providerUsage: null,
      toolCallCount: 3,
    });
  });

  it('never lets a record that cannot be read or saved fail the Worker', () => {
    const broken = () => {
      throw new Error('database is locked');
    };
    const recording = new TeamAttemptUsageRecorder(
      { getTeamAttempt: broken, recordTeamAttemptUsage: broken },
      'one',
    );
    recording.observe(observed(1, tokens(5)));
    expect(() => recording.finish()).not.toThrow();
    expect(recording.providerUsage()).toEqual(tokens(5));
  });
});

it('keeps an amount neither side knows unknown when adding', () => {
  expect(mergeProviderUsage(tokens(1), tokens(2))).toEqual(tokens(3, 2));
});

it('makes a sum too large to be exact unknown', () => {
  expect(mergeProviderUsage(tokens(Number.MAX_SAFE_INTEGER), tokens(5))).toEqual({
    ...tokens(0, 2),
    inputTokens: null,
  });
});

type Report = (usage: WorkerObservedUsage) => void;

/** Runs `script` for each call. It settles 2 tokens and 4 tool calls whatever was observed. */
class ReportingRuntime implements TeamWorkerRuntime {
  calls = 0;
  private abort: ((error: Error) => void) | undefined;
  constructor(
    private readonly script: (
      report: Report,
      call: number,
      stopped: Promise<never>,
    ) => Promise<void> | void,
  ) {}
  async start() {
    return { pid: null };
  }
  async stop() {
    this.abort?.(new Error('Worker execution stopped'));
  }
  async execute(input: Parameters<TeamWorkerRuntime['execute']>[0]): Promise<WorkerRuntimeResult> {
    this.calls += 1;
    const stopped = new Promise<never>((_resolve, reject) => {
      this.abort = reject;
    });
    stopped.catch(() => undefined);
    const report: Report = (usage) =>
      input.onEvent?.({ type: 'usage', ...usage } satisfies WorkerActivityEvent);
    await this.script(report, this.calls, stopped);
    return {
      claims: {
        deliveryId: input.envelope.deliveryId,
        sourceAgentId: input.envelope.sourceAgentId,
        targetAgentId: input.envelope.targetAgentId,
      },
      completion: {
        status: 'succeeded',
        summary: 'done',
        artifacts: [],
        verification: [],
        risks: [],
        criteria: allCriteriaDone(input.doneCriteria, 'done'),
      },
      usage: { costCents: 1, tokens: 2, timeMs: 3, toolCalls: 4 },
    };
  }
}

async function until(predicate: () => boolean): Promise<void> {
  await vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 10_000 });
}

async function started(
  runtime: ReportingRuntime,
  prepare?: (persistence: SqlitePersistenceClient, teamId: string, path: string) => void,
) {
  const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-attempt-usage-'));
  cleanup.push(directory);
  const path = join(directory, 'test.sqlite3');
  const persistence = new SqlitePersistenceClient(path);
  open.add(persistence);
  const task = persistence.createTask('Attempt usage');
  const coordinator = new TeamCoordinator(persistence, runtime);
  const worker = await coordinator.hireWorker({
    taskId: task.id,
    role: 'reader',
    objective: 'read',
    contextInheritancePolicy: 'none',
    writeCapable: false,
  });
  prepare?.(persistence, worker.teamId, path);
  const { executionId } = await coordinator.assignTask({
    taskId: task.id,
    targetAgentId: worker.id,
    content: 'read',
    doneCriteria: ['read'],
    accessMode: 'read-only',
  });
  return {
    path,
    persistence,
    coordinator,
    taskId: task.id,
    worker,
    executionId,
    state: () => persistence.getTeamExecution(executionId).state,
    recorded: () =>
      persistence
        .listTeamAttempts(executionId)
        .map(({ providerUsage, toolCallCount }) => [
          providerUsage?.inputTokens ?? null,
          toolCallCount,
        ]),
  };
}

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('usage kept with an Attempt', () => {
    it('settles what was really used, once per Attempt', async () => {
      const t = await started(
        new ReportingRuntime((report) => {
          report(observed(3, { ...tokens(600), cacheReadTokens: 1_009, cacheWriteTokens: 20 }));
        }),
      );
      await until(() => t.state() === 'completed');
      // 600 + 20 + 1 + 1,009 / 10
      const total = { costCents: 1, tokens: 721, timeMs: 3, toolCalls: 3 };
      expect(t.persistence.getTeamUsageTotals(t.worker.teamId)).toEqual(total);
      expect(t.persistence.getWorkerUsageTotals(t.worker.id)).toEqual(total);
    });

    it('judges a Team from before the change as before, until the user switches it', async () => {
      const settle = vi.spyOn(SqlitePersistenceClient.prototype, 'settleTeamBudget');
      // Far above every Team and Worker limit.
      const t = await started(
        new ReportingRuntime((report) => report(observed(50_000, tokens(900_000_000)))),
        (_persistence, teamId, path) => {
          const db = new Database(path);
          db.prepare('UPDATE teams SET budget_json = ? WHERE id = ?').run(
            JSON.stringify(DEFAULT_TEAM_BUDGET_LIMITS),
            teamId,
          );
          db.close();
        },
      );
      await until(() => t.state() === 'completed');
      expect(t.recorded()).toEqual([[900_000_000, 50_000]]);
      const settled = settle.mock.calls.flatMap(([{ actuals }]) =>
        actuals === undefined ? [] : [Object.values(actuals).sort()],
      );
      expect(settled.at(-1)).toEqual([1, 1, 2, 2, 3, 3, 4, 4]);
      const status = t.persistence.getTeamBudgetStatus(t.worker.teamId);
      for (const scope of ['team', 'worker'] as const)
        for (const [kind, committed] of [
          ['tokens', 2],
          ['toolCalls', 4],
        ] as const)
          expect(
            status.find((entry) => entry.scope === scope && entry.kind === kind),
          ).toMatchObject({ committed, reserved: 0 });
      const total = { costCents: 1, tokens: 2, timeMs: 3, toolCalls: 4 };
      expect(t.persistence.getTeamUsageTotals(t.worker.teamId)).toEqual(total);
      expect(t.persistence.getWorkerUsageTotals(t.worker.id)).toEqual(total);
      // The next work of the Team still starts.
      const next = await t.coordinator.hireWorker({
        taskId: t.taskId,
        role: 'next',
        objective: 'read',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const { executionId } = await t.coordinator.assignTask({
        taskId: t.taskId,
        targetAgentId: next.id,
        content: 'read',
        doneCriteria: ['read'],
        accessMode: 'read-only',
      });
      await until(() => t.persistence.getTeamExecution(executionId).state === 'completed');
    });

    it('leaves the amounts unknown when the Worker reported none', async () => {
      const t = await started(new ReportingRuntime(() => undefined));
      await until(() => t.state() === 'completed');
      expect(t.recorded()).toEqual([[null, null]]);
    });

    it('keeps each failed Attempt apart, with what it had used', async () => {
      const t = await started(
        new ReportingRuntime((report, call) => {
          report(observed(call, tokens(call * 10)));
          throw new Error('deliberate failure');
        }),
      );
      await until(() => t.state() === 'failed');
      const recorded = t.recorded();
      expect(recorded.length).toBeGreaterThan(0);
      expect(recorded).toEqual(recorded.map((_value, index) => [(index + 1) * 10, index + 1]));
    });

    it('keeps what a canceled Attempt had used', async () => {
      const t = await started(
        new ReportingRuntime(async (report, _call, stopped) => {
          report(observed(2, tokens(70)));
          await stopped;
        }),
      );
      await until(() => t.state() === 'running');
      await t.coordinator.cancelExecution(t.taskId, t.executionId);
      expect(t.state()).toBe('canceled');
      expect(t.recorded()).toEqual([[70, 2]]);
      expect(t.persistence.getTeamUsageTotals(t.worker.teamId)).toMatchObject({
        tokens: 71,
        toolCalls: 2,
      });
      expect(
        t.persistence.getTeamBudgetStatus(t.worker.teamId).every(({ reserved }) => reserved === 0),
      ).toBe(true);
    });

    it('adds the run after a rate limit to the same Attempt', async () => {
      const t = await started(
        new ReportingRuntime((report, call) => {
          report(observed(call, tokens(call * 10)));
          if (call === 1) throw new ProviderRateLimitedError('fixture rate limit', 0);
        }),
      );
      await until(() => t.state() === 'completed');
      expect(t.recorded()).toEqual([[30, 3]]);
    });

    it('finishes the Worker although its amounts add up to an impossible one', async () => {
      const t = await started(
        new ReportingRuntime((report, call) => {
          report(observed(1, tokens(call === 1 ? Number.MAX_SAFE_INTEGER : 5)));
          if (call === 1) throw new ProviderRateLimitedError('fixture rate limit', 0);
        }),
        (persistence, teamId) => {
          const { policy, revision } = persistence.getTeam(teamId);
          persistence.updateTeamPolicy(teamId, { ...policy, budgetMode: 'unlimited' }, revision);
        },
      );
      await until(() => ['completed', 'failed', 'waiting_resume'].includes(t.state()));
      expect(t.state()).toBe('completed');
      expect(t.recorded()).toEqual([[null, 2]]);
    });

    it('keeps what a Worker had used when the app quits before the Worker has ended', async () => {
      let send!: Report;
      const t = await started(
        new ReportingRuntime(async (report, _call, stopped) => {
          send = report;
          await stopped;
        }),
      );
      await until(() => t.state() === 'running' && send !== undefined);
      send(observed(1, tokens(4_242)));
      t.coordinator.saveRunningUsage();
      send(observed(2, tokens(5_000)));
      t.coordinator.saveRunningUsage();
      t.persistence.close();
      open.delete(t.persistence);
      const reopened = new SqlitePersistenceClient(t.path);
      open.add(reopened);
      reopened.recoverInterruptedTeamExecutions('2026-12-23T00:00:00.000Z');
      expect(reopened.listTeamAttempts(t.executionId)[0]).toMatchObject({
        state: 'interrupted',
        providerUsage: tokens(5_000),
        toolCallCount: 2,
      });
    });

    it('finishes the Worker although its usage cannot be saved', async () => {
      const save = vi
        .spyOn(SqlitePersistenceClient.prototype, 'recordTeamAttemptUsage')
        .mockImplementation(() => {
          throw new Error('database is locked');
        });
      const t = await started(new ReportingRuntime((report) => report(observed(1))));
      await until(() => t.state() === 'completed');
      expect(save).toHaveBeenCalled();
    });

    it('still has the last saved amount after the app goes away in the middle', async () => {
      let send!: Report;
      const t = await started(
        new ReportingRuntime(async (report, _call, stopped) => {
          send = report;
          await stopped;
        }),
      );
      await until(() => t.state() === 'running' && send !== undefined);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      send(observed(6, tokens(600)));
      expect(t.recorded()).toEqual([[null, null]]);
      vi.advanceTimersByTime(WORKER_USAGE_SAVE_INTERVAL_MS);
      vi.useRealTimers();
      // Opened again beside the dead run, as after a crash: nothing ended that run in order.
      const reopened = new SqlitePersistenceClient(t.path);
      open.add(reopened);
      reopened.recoverInterruptedTeamExecutions('2026-12-23T00:00:00.000Z');
      reopened.recoverTeamsOnStartup('2026-12-23T00:00:00.000Z');
      const attempt = reopened.listTeamAttempts(t.executionId)[0]!;
      expect(attempt.state).not.toBe('running');
      expect(attempt).toMatchObject({ providerUsage: tokens(600), toolCallCount: 6 });
    });

    it('opens a DB from before the count was kept, whose Attempts stay unknown', async () => {
      const t = await started(new ReportingRuntime((report) => report(observed(5, tokens(50)))));
      await until(() => t.state() === 'completed');
      t.persistence.close();
      open.delete(t.persistence);
      const old = new Database(t.path);
      old.exec(`ALTER TABLE team_attempts DROP COLUMN tool_call_count;
        DELETE FROM schema_migrations WHERE version = 118;`);
      old.close();
      const migrated = new SqlitePersistenceClient(t.path);
      open.add(migrated);
      const attempt = migrated.listTeamAttempts(t.executionId)[0]!;
      expect(attempt).toMatchObject({ providerUsage: tokens(50), toolCallCount: null });
      migrated.recordTeamAttemptUsage(attempt.id, { providerUsage: null, toolCallCount: 0 });
      expect(migrated.getTeamAttempt(attempt.id)).toMatchObject({
        providerUsage: tokens(50),
        toolCallCount: 0,
      });
    });
  });
else
  describe('usage kept with an Attempt, Electron ABI bridge', () => {
    it('runs the SQLite cases with Electron', async () => {
      const result = await runTestFileInElectron('src/main/team-attempt-usage.test.ts', 110_000);
      expect(result.passed, result.output).toBe(true);
    }, 120_000);
  });
