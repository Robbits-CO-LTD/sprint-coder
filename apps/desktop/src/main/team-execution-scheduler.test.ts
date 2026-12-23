import { afterEach, describe, expect, it, vi } from 'vitest';
import { TEAM_GLOBAL_EXECUTION_LIMIT, TeamExecutionScheduler } from './team-execution-scheduler';
import { ConnectionAdmissionController } from './connection-admission';
import type { ProviderConnection } from '@sprint-coder/contracts';

type Deferred = Readonly<{
  promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
}>;

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

async function settleScheduler(): Promise<void> {
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  await new Promise<void>((resolve) => queueMicrotask(resolve));
}

const providerConnection = (
  id: string,
  runtimeKind: ProviderConnection['runtimeKind'],
  maxConcurrentRequests: number | null,
): ProviderConnection => ({
  id,
  providerId: id.split(':')[0]!,
  runtimeKind,
  displayName: id,
  enabled: true,
  secretReference: null,
  verification: {
    status: runtimeKind === 'builtin_cli' ? 'not_required' : 'verified',
    verifiedAt: null,
    expiresAt: null,
    message: null,
  },
  rateLimit: {
    mode: runtimeKind === 'builtin_cli' ? 'bypass' : 'auto',
    maxConcurrentRequests,
    requestsPerMinute: null,
    tokensPerMinute: null,
    lastObservedRateLimitHeaders: null,
  },
  createdAt: '2026-07-28T00:00:00.000Z',
  updatedAt: '2026-07-28T00:00:00.000Z',
});

describe('TeamExecutionScheduler', () => {
  it('rejects impossible queued jobs before readiness and timing without blocking another job', async () => {
    const admission = new ConnectionAdmissionController();
    const connection = providerConnection('openai:primary', 'official_api', 1);
    connection.rateLimit.tokensPerMinute = 19_999;
    const scheduler = new TeamExecutionScheduler(1, admission);
    scheduler.configureConnection(connection);
    const rejected = vi.fn(() => {
      scheduler.notifyReadinessChanged();
      throw new Error('fixture callback failure');
    });
    const readiness = vi.fn(() => false);
    const blockedRun = vi.fn(async () => {});
    const starts = vi.fn(async () => {});
    scheduler.submit({
      executionId: 'impossible',
      workerId: 'worker',
      teamId: 'team',
      teamLimit: 1,
      connection: {
        connectionId: connection.id,
        queueOrdinal: 1,
        queuedAt: connection.createdAt,
        estimatedTokens: 20_000,
      },
      notBeforeMs: Date.now() + 1_000_000,
      isReady: readiness,
      onConnectionRejected: rejected,
      run: blockedRun,
    });
    scheduler.submit({
      executionId: 'possible',
      workerId: 'worker',
      teamId: 'team',
      teamLimit: 1,
      connection: {
        connectionId: connection.id,
        queueOrdinal: 2,
        queuedAt: connection.createdAt,
        estimatedTokens: 1,
      },
      run: starts,
    });
    await settleScheduler();
    expect(rejected).toHaveBeenCalledExactlyOnceWith('tokens_per_minute_capacity');
    expect(readiness).not.toHaveBeenCalled();
    expect(blockedRun).not.toHaveBeenCalled();
    expect(starts).toHaveBeenCalledOnce();
    scheduler.notifyReadinessChanged();
    await settleScheduler();
    expect(rejected).toHaveBeenCalledOnce();
    expect(scheduler.snapshot().queuedExecutionIds).toEqual([]);
  });

  it('revalidates queued replacements on reconfiguration while retaining the active run', async () => {
    const admission = new ConnectionAdmissionController();
    const connection = providerConnection('openai:primary', 'official_api', 1);
    connection.rateLimit.tokensPerMinute = 20_000;
    const scheduler = new TeamExecutionScheduler(1, admission);
    scheduler.configureConnection(connection);
    const active = deferred();
    const rejected = vi.fn();
    const job = {
      executionId: 'execution',
      workerId: 'worker',
      teamId: 'team',
      teamLimit: 1,
      connection: {
        connectionId: connection.id,
        queueOrdinal: 1,
        queuedAt: connection.createdAt,
        estimatedTokens: 20_000,
      },
      run: () => active.promise,
    };
    scheduler.submit(job);
    await settleScheduler();
    expect(
      scheduler.requeueActive(job.executionId, { ...job, onConnectionRejected: rejected }),
    ).toBe(true);
    scheduler.configureConnection({
      ...connection,
      rateLimit: { ...connection.rateLimit, tokensPerMinute: 19_999 },
    });
    await settleScheduler();
    expect(rejected).toHaveBeenCalledOnce();
    expect(scheduler.snapshot().activeExecutionIds).toEqual(['execution']);
    active.resolve();
    await settleScheduler();
    expect(scheduler.snapshot().queuedExecutionIds).toEqual([]);
    expect(rejected).toHaveBeenCalledOnce();
  });

  it('excludes blocked graph candidates before slots and Connection admission, waking on state change', async () => {
    const admission = new ConnectionAdmissionController(() =>
      Date.parse('2026-07-28T00:00:01.000Z'),
    );
    admission.configure(providerConnection('openai:primary', 'official_api', 1));
    const select = vi.spyOn(admission, 'selectNext');
    const admit = vi.spyOn(admission, 'admit');
    const scheduler = new TeamExecutionScheduler(1, admission);
    let ready = false;
    const blocked = deferred();
    const independent = deferred();
    const starts: string[] = [];
    for (const [index, executionId] of ['blocked', 'independent'].entries())
      scheduler.submit({
        executionId,
        workerId: executionId,
        teamId: 'team',
        teamLimit: 1,
        isReady: () => executionId === 'independent' || ready,
        connection: {
          connectionId: 'openai:primary',
          queueOrdinal: index + 1,
          queuedAt: '2026-07-28T00:00:00.000Z',
          estimatedTokens: 1,
        },
        run: async () => {
          starts.push(executionId);
          await (executionId === 'blocked' ? blocked.promise : independent.promise);
        },
      });
    await settleScheduler();
    expect(starts).toEqual(['independent']);
    expect(
      select.mock.calls.flatMap(([candidates]) => candidates.map(({ executionId }) => executionId)),
    ).not.toContain('blocked');
    independent.resolve();
    await settleScheduler();
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, queuedExecutionIds: ['blocked'] });
    expect(admit).toHaveBeenCalledTimes(1);
    const selectsBefore = select.mock.calls.length;
    await settleScheduler();
    expect(select).toHaveBeenCalledTimes(selectsBefore);
    ready = true;
    scheduler.notifyReadinessChanged();
    await settleScheduler();
    expect(starts).toEqual(['independent', 'blocked']);
    blocked.resolve();
    await settleScheduler();
    expect(scheduler.snapshot().activeCount).toBe(0);
  });

  it('allows an invalid readiness candidate to be removed without skipping independent work', async () => {
    const scheduler = new TeamExecutionScheduler(2);
    const error = new Error('Graph generation changed');
    const errors: unknown[] = [];
    scheduler.submit({
      executionId: 'invalid',
      workerId: 'a',
      teamId: 'team',
      teamLimit: 2,
      isReady: () => {
        throw error;
      },
      onReadinessError: (error) => {
        errors.push(error);
        scheduler.cancelQueued('invalid');
      },
      run: vi.fn(),
    });
    const run = vi.fn(async () => undefined);
    scheduler.submit({
      executionId: 'independent',
      workerId: 'b',
      teamId: 'team',
      teamLimit: 2,
      run,
    });
    await settleScheduler();
    expect(errors).toEqual([error]);
    expect(run).toHaveBeenCalledOnce();
    expect(scheduler.snapshot().queuedExecutionIds).toEqual([]);
  });

  it('準備の失敗を記録できなくても、例外を外へ漏らさず、ほかの作業を始める', async () => {
    const scheduler = new TeamExecutionScheduler(2);
    const uncaught: unknown[] = [];
    const listeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (error) => uncaught.push(error));
    try {
      scheduler.submit({
        executionId: 'invalid',
        workerId: 'a',
        teamId: 'team',
        teamLimit: 2,
        isReady: () => {
          throw new Error('Graph generation changed');
        },
        onReadinessError: () => {
          throw new Error('Invalid transition');
        },
        run: vi.fn(),
      });
      const run = vi.fn(async () => undefined);
      scheduler.submit({
        executionId: 'independent',
        workerId: 'b',
        teamId: 'team',
        teamLimit: 2,
        run,
      });
      await settleScheduler();
      await new Promise((resolve) => setImmediate(resolve));
      expect(uncaught).toEqual([]);
      expect(run).toHaveBeenCalledOnce();
      // 準備のできない作業を、いつまでも試し続けない。
      expect(scheduler.snapshot().queuedExecutionIds).toEqual([]);
    } finally {
      process.removeAllListeners('uncaughtException');
      for (const listener of listeners) process.on('uncaughtException', listener);
    }
  });

  it('止めている間の作業は始めず、止め終わったら始める', async () => {
    const scheduler = new TeamExecutionScheduler(2);
    const held = new Set(['a']);
    scheduler.holdWhile((job) => held.has(job.workerId));
    const runs: string[] = [];
    for (const workerId of ['a', 'b'])
      scheduler.submit({
        executionId: workerId,
        workerId,
        teamId: 'team',
        teamLimit: 2,
        run: async () => void runs.push(workerId),
      });
    await settleScheduler();
    expect(runs).toEqual(['b']);
    held.clear();
    scheduler.notifyReadinessChanged();
    await settleScheduler();
    expect(runs).toEqual(['b', 'a']);
  });

  it('holds a Worker through preflight cancellation until its run settles while unrelated work proceeds', async () => {
    const scheduler = new TeamExecutionScheduler(4);
    const first = deferred();
    const next = deferred();
    const other = deferred();
    const started: string[] = [];
    const changes: boolean[] = [];
    scheduler.submit({
      executionId: 'a1',
      workerId: 'a',
      teamId: 'team',
      teamLimit: 4,
      run: async () => {
        started.push('a1');
        await first.promise;
      },
    });
    scheduler.submit({
      executionId: 'a2',
      workerId: 'a',
      teamId: 'team',
      teamLimit: 4,
      onWorkerWaitChanged: (waiting) => changes.push(waiting),
      run: async () => {
        started.push('a2');
        await next.promise;
      },
    });
    scheduler.submit({
      executionId: 'a3',
      workerId: 'a',
      teamId: 'team',
      teamLimit: 4,
      run: async () => {
        started.push('a3');
      },
    });
    scheduler.submit({
      executionId: 'b',
      workerId: 'b',
      teamId: 'team',
      teamLimit: 4,
      run: async () => {
        started.push('b');
        await other.promise;
      },
    });
    await settleScheduler();
    expect(started).toEqual(['a1', 'b']);
    expect(scheduler.snapshot()).toMatchObject({
      activeCount: 2,
      waitingWorkerExecutionIds: ['a2', 'a3'],
    });
    expect(scheduler.cancelQueued('a1')).toBe(true);
    other.resolve();
    await settleScheduler();
    expect(started).toEqual(['a1', 'b']);
    expect(scheduler.snapshot().activeCount).toBe(1);
    expect(scheduler.cancelQueued('a3')).toBe(true);
    first.resolve();
    await settleScheduler();
    expect(started).toEqual(['a1', 'b', 'a2']);
    expect(changes).toEqual([true, false]);
    next.resolve();
    await settleScheduler();
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, waitingWorkerExecutionIds: [] });
  });

  it('excludes Worker waiters before Connection admission and refuses owner changes on retry', async () => {
    const admission = new ConnectionAdmissionController(() =>
      Date.parse('2026-07-28T00:00:01.000Z'),
    );
    admission.configure(providerConnection('openai:primary', 'official_api', 2));
    const admit = vi.spyOn(admission, 'admit');
    const scheduler = new TeamExecutionScheduler(4, admission);
    const gates = [deferred(), deferred(), deferred()];
    const jobs = ['a1', 'a2', 'b'].map((executionId, index) => ({
      executionId,
      workerId: index < 2 ? 'a' : 'b',
      teamId: 'team',
      teamLimit: 4,
      connection: {
        connectionId: 'openai:primary',
        queueOrdinal: index + 1,
        queuedAt: '2026-07-28T00:00:00.000Z',
        estimatedTokens: 1,
      },
      run: () => gates[index]!.promise,
    }));
    for (const job of jobs) scheduler.submit(job);
    await settleScheduler();
    expect(admit.mock.calls.map(([candidate]) => candidate.executionId)).toEqual(['a1', 'b']);
    expect(() => scheduler.requeueActive('a1', { ...jobs[0]!, workerId: 'b' })).toThrow(
      'Worker and Team',
    );
    expect(() => scheduler.requeueActive('a1', { ...jobs[0]!, teamId: 'foreign' })).toThrow(
      'Worker and Team',
    );
    gates[0]!.resolve();
    await settleScheduler();
    expect(admit.mock.calls.map(([candidate]) => candidate.executionId)).toEqual(['a1', 'b', 'a2']);
    gates[1]!.resolve();
    gates[2]!.resolve();
    await settleScheduler();
  });

  it('keeps global slots available when one external Connection is saturated', async () => {
    const admission = new ConnectionAdmissionController(() =>
      Date.parse('2026-07-28T00:00:01.000Z'),
    );
    for (const connection of [
      providerConnection('openai:primary', 'official_api', 1),
      providerConnection('anthropic:primary', 'official_api', 1),
      providerConnection('builtin:claude-cli', 'builtin_cli', null),
    ])
      admission.configure(connection);
    const scheduler = new TeamExecutionScheduler(4, admission);
    const gates = [deferred(), deferred(), deferred(), deferred()];
    const started: string[] = [];
    const waiting: string[] = [];
    for (const [index, connectionId] of [
      'openai:primary',
      'openai:primary',
      'anthropic:primary',
      'builtin:claude-cli',
    ].entries())
      scheduler.submit({
        executionId: `execution-${index + 1}`,
        workerId: `execution-${index + 1}`,
        teamId: `team-${index + 1}`,
        teamLimit: 8,
        connection: {
          connectionId,
          queueOrdinal: index + 1,
          queuedAt: '2026-07-28T00:00:00.000Z',
          estimatedTokens: 10,
        },
        onConnectionWait: (reason) => waiting.push(reason),
        run: async () => {
          started.push(`execution-${index + 1}`);
          await gates[index]!.promise;
        },
      });

    await settleScheduler();
    expect(started).toEqual(['execution-1', 'execution-3', 'execution-4']);
    expect(waiting).toContain('connection_concurrency');
    gates[0]!.resolve();
    await settleScheduler();
    expect(started).toEqual(['execution-1', 'execution-3', 'execution-4', 'execution-2']);
    for (const gate of gates.slice(1)) gate.resolve();
    await settleScheduler();
  });

  it('runs at most fifty jobs by default and leaves queued jobs outside the active count', async () => {
    expect(TEAM_GLOBAL_EXECUTION_LIMIT).toBe(50);
    const scheduler = new TeamExecutionScheduler();
    const gates = Array.from({ length: 52 }, deferred);
    let active = 0;
    let maximum = 0;
    for (let index = 0; index < gates.length; index += 1) {
      const gate = gates[index]!;
      scheduler.submit({
        executionId: `execution-${index}`,
        workerId: `execution-${index}`,
        teamId: 'team-1',
        teamLimit: TEAM_GLOBAL_EXECUTION_LIMIT,
        run: async () => {
          active += 1;
          maximum = Math.max(maximum, active);
          await gate.promise;
          active -= 1;
        },
      });
    }

    await settleScheduler();
    expect(maximum).toBe(50);
    expect(scheduler.snapshot()).toMatchObject({
      activeCount: 50,
      queuedExecutionIds: ['execution-50', 'execution-51'],
    });
    for (const gate of gates) gate.resolve();
    await settleScheduler();
    await settleScheduler();
    expect(scheduler.snapshot().activeCount).toBe(0);
  });

  it('reads the global limit from a setting on every admission pass, without a restart', async () => {
    let setting = 2;
    const scheduler = new TeamExecutionScheduler(() => setting);
    const gates = Array.from({ length: 6 }, deferred);
    for (let index = 0; index < gates.length; index += 1)
      scheduler.submit({
        executionId: `execution-${index}`,
        workerId: `worker-${index}`,
        teamId: 'team-1',
        teamLimit: 100,
        run: () => gates[index]!.promise,
      });
    await settleScheduler();
    expect(scheduler.snapshot().activeCount).toBe(2);

    // Raised: queued work starts as soon as Main is told, with nothing finishing first.
    setting = 4;
    scheduler.notifyLimitChanged();
    await settleScheduler();
    expect(scheduler.snapshot().activeCount).toBe(4);

    // Lowered: nothing running is stopped, and no new work starts until the count drops below it.
    setting = 1;
    scheduler.notifyLimitChanged();
    await settleScheduler();
    expect(scheduler.snapshot().activeCount).toBe(4);
    for (const gate of gates.slice(0, 3)) gate.resolve();
    await settleScheduler();
    await settleScheduler();
    expect(scheduler.snapshot()).toMatchObject({
      activeCount: 1,
      queuedExecutionIds: ['execution-4', 'execution-5'],
    });

    // Raised again: the two still waiting start.
    setting = 100;
    scheduler.notifyLimitChanged();
    await settleScheduler();
    expect(scheduler.snapshot().activeCount).toBe(3);
    for (const gate of gates) gate.resolve();
    await settleScheduler();
    await settleScheduler();
  });

  it('falls back to the default when the setting cannot be read', () => {
    expect(new TeamExecutionScheduler(() => Number.NaN).currentGlobalLimit()).toBe(50);
    expect(
      new TeamExecutionScheduler(() => {
        throw new Error('database closed');
      }).currentGlobalLimit(),
    ).toBe(50);
    expect(() => new TeamExecutionScheduler(0)).toThrow();
  });

  it('reads each Team limit on every pass, so a policy change reaches queued jobs', async () => {
    let teamLimit = 1;
    const scheduler = new TeamExecutionScheduler(100);
    scheduler.readTeamLimitsFrom(() => teamLimit);
    const gates = Array.from({ length: 5 }, deferred);
    for (let index = 0; index < gates.length; index += 1)
      scheduler.submit({
        executionId: `execution-${index}`,
        workerId: `worker-${index}`,
        teamId: 'team-1',
        // What the job was submitted with is superseded by the reader.
        teamLimit: 3,
        run: () => gates[index]!.promise,
      });
    await settleScheduler();
    expect(scheduler.snapshot().activeCount).toBe(1);

    teamLimit = 3;
    scheduler.notifyLimitChanged();
    await settleScheduler();
    expect(scheduler.snapshot().activeCount).toBe(3);

    teamLimit = 1;
    scheduler.notifyLimitChanged();
    for (const gate of gates.slice(0, 3)) gate.resolve();
    await settleScheduler();
    await settleScheduler();
    expect(scheduler.snapshot()).toMatchObject({
      activeCount: 1,
      queuedExecutionIds: ['execution-4'],
    });
    for (const gate of gates) gate.resolve();
    await settleScheduler();
    await settleScheduler();
  });

  it('paces by the clock it is given, not wall time (issue #854)', async () => {
    let nowMs = 1_000_000;
    const scheduler = new TeamExecutionScheduler(
      10,
      undefined,
      { limit: 1, windowMs: 60_000 },
      () => nowMs,
    );
    const started: string[] = [];
    const paced = (executionId: string) => ({
      executionId,
      workerId: `worker-${executionId}`,
      teamId: 'team-1',
      teamLimit: 10,
      paceKey: 'team-1',
      run: async () => void started.push(executionId),
    });
    scheduler.submit(paced('first'));
    scheduler.submit(paced('second'));
    await settleScheduler();
    expect(started).toEqual(['first']);
    // However long the run takes in wall time, the window has not passed on this clock.
    scheduler.notifyReadinessChanged();
    await settleScheduler();
    expect(started).toEqual(['first']);
    nowMs += 60_000;
    scheduler.notifyReadinessChanged();
    await settleScheduler();
    expect(started).toEqual(['first', 'second']);
  });

  describe('with fake timers', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('spends a pace slot only when a job starts, never for one canceled while queued', async () => {
      vi.useFakeTimers();
      const scheduler = new TeamExecutionScheduler(10, undefined, { limit: 1, windowMs: 60_000 });
      const started: string[] = [];
      const paced = (executionId: string) => ({
        executionId,
        workerId: `worker-${executionId}`,
        teamId: 'team-1',
        teamLimit: 10,
        paceKey: 'team-1',
        run: async () => void started.push(executionId),
      });
      scheduler.submit(paced('canceled'));
      expect(scheduler.cancelQueued('canceled')).toBe(true);
      scheduler.submit(paced('first'));
      await settleScheduler();
      expect(started).toEqual(['first']);
      // The window's one slot went to the job that started, so the next one waits it out.
      scheduler.submit(paced('second'));
      await settleScheduler();
      expect(started).toEqual(['first']);
      await vi.advanceTimersByTimeAsync(60_001);
      await settleScheduler();
      expect(started).toEqual(['first', 'second']);
    });

    it('replaces a long retry timer when a shorter wait arrives', async () => {
      vi.useFakeTimers();
      const scheduler = new TeamExecutionScheduler(10);
      const started: string[] = [];
      scheduler.submit({
        executionId: 'later',
        workerId: 'worker-later',
        teamId: 'team-1',
        teamLimit: 10,
        notBeforeMs: Date.now() + 60_000,
        run: async () => void started.push('later'),
      });
      await settleScheduler();
      scheduler.submit({
        executionId: 'soon',
        workerId: 'worker-soon',
        teamId: 'team-1',
        teamLimit: 10,
        notBeforeMs: Date.now() + 1_000,
        run: async () => void started.push('soon'),
      });
      await settleScheduler();
      await vi.advanceTimersByTimeAsync(1_001);
      await settleScheduler();
      expect(started).toEqual(['soon']);
      await vi.advanceTimersByTimeAsync(60_000);
      await settleScheduler();
      expect(started).toEqual(['soon', 'later']);
    });

    it('starts at most 100 paced assignments a minute even after they waited for slots (issue #854)', async () => {
      vi.useFakeTimers();
      let globalLimit = 1;
      const scheduler = new TeamExecutionScheduler(() => globalLimit);
      const blocker = deferred();
      scheduler.submit({
        executionId: 'other-team',
        workerId: 'other-worker',
        teamId: 'team-other',
        teamLimit: 1,
        run: () => blocker.promise,
      });
      await settleScheduler();
      const startedAt: number[] = [];
      for (let index = 0; index <= 100; index += 1)
        scheduler.submit({
          executionId: `assignment-${index}`,
          workerId: `worker-${index}`,
          teamId: 'team-1',
          teamLimit: 100,
          paceKey: 'team-1',
          run: async () => void startedAt.push(Date.now()),
        });
      // The other Team holds the only slot for longer than one pace window.
      await vi.advanceTimersByTimeAsync(70_000);
      expect(startedAt).toHaveLength(0);

      const freedAt = Date.now();
      globalLimit = 200;
      blocker.resolve();
      for (let step = 0; step < 10; step += 1) await settleScheduler();
      // Accepted long ago, but the pace counts starts: 100 now, the 101st waits its turn.
      expect(startedAt).toHaveLength(100);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(startedAt).toHaveLength(100);
      await vi.advanceTimersByTimeAsync(1_100);
      await settleScheduler();
      expect(startedAt).toHaveLength(101);
      expect(startedAt.at(-1)! - freedAt).toBeGreaterThanOrEqual(60_000);
      expect(scheduler.snapshot().queuedExecutionIds).toEqual([]);
    });
  });

  it('runs at most eight jobs when configured for eight', async () => {
    const scheduler = new TeamExecutionScheduler(8);
    const gates = Array.from({ length: 10 }, deferred);
    let active = 0;
    let maximum = 0;
    for (let index = 0; index < gates.length; index += 1) {
      const gate = gates[index]!;
      scheduler.submit({
        executionId: `execution-${index}`,
        workerId: `execution-${index}`,
        teamId: 'team-1',
        teamLimit: TEAM_GLOBAL_EXECUTION_LIMIT,
        run: async () => {
          active += 1;
          maximum = Math.max(maximum, active);
          await gate.promise;
          active -= 1;
        },
      });
    }

    await settleScheduler();
    expect(maximum).toBe(8);
    expect(scheduler.snapshot()).toMatchObject({
      activeCount: 8,
      queuedExecutionIds: ['execution-8', 'execution-9'],
    });

    gates[0]!.resolve();
    gates[1]!.resolve();
    await settleScheduler();
    expect(scheduler.snapshot()).toMatchObject({
      activeCount: 8,
      queuedExecutionIds: [],
    });
    for (const gate of gates.slice(2)) gate.resolve();
    await settleScheduler();
    expect(scheduler.snapshot().activeCount).toBe(0);
  });

  it('honors each Team limit without blocking an admissible job from another Team', async () => {
    const scheduler = new TeamExecutionScheduler();
    const teamAFirst = deferred();
    const teamASecond = deferred();
    const teamB = deferred();
    const started: string[] = [];
    for (const [executionId, teamId, gate] of [
      ['a-1', 'team-a', teamAFirst],
      ['a-2', 'team-a', teamASecond],
      ['b-1', 'team-b', teamB],
    ] as const)
      scheduler.submit({
        executionId,
        workerId: executionId,
        teamId,
        teamLimit: 1,
        run: async () => {
          started.push(executionId);
          await gate.promise;
        },
      });

    await settleScheduler();
    expect(started).toEqual(['a-1', 'b-1']);
    expect(scheduler.snapshot().queuedExecutionIds).toEqual(['a-2']);

    teamAFirst.resolve();
    await settleScheduler();
    expect(started).toEqual(['a-1', 'b-1', 'a-2']);
    teamASecond.resolve();
    teamB.resolve();
    await settleScheduler();
  });

  it('keeps FIFO order among jobs that become admissible together', async () => {
    const scheduler = new TeamExecutionScheduler(1);
    const gates = [deferred(), deferred(), deferred()];
    const started: string[] = [];
    for (let index = 0; index < gates.length; index += 1) {
      const gate = gates[index]!;
      scheduler.submit({
        executionId: `execution-${index}`,
        workerId: `execution-${index}`,
        teamId: 'team-1',
        teamLimit: 8,
        run: async () => {
          started.push(`execution-${index}`);
          await gate.promise;
        },
      });
    }

    await settleScheduler();
    expect(started).toEqual(['execution-0']);
    gates[0]!.resolve();
    await settleScheduler();
    expect(started).toEqual(['execution-0', 'execution-1']);
    gates[1]!.resolve();
    await settleScheduler();
    expect(started).toEqual(['execution-0', 'execution-1', 'execution-2']);
    gates[2]!.resolve();
    await settleScheduler();
  });

  it('releases a slot after a rejected job', async () => {
    const scheduler = new TeamExecutionScheduler(1);
    const second = deferred();
    const started: string[] = [];
    scheduler.submit({
      executionId: 'failed',
      workerId: 'failed',
      teamId: 'team-1',
      teamLimit: 8,
      run: async () => {
        started.push('failed');
        throw new Error('runtime failed');
      },
    });
    scheduler.submit({
      executionId: 'next',
      workerId: 'next',
      teamId: 'team-1',
      teamLimit: 8,
      run: async () => {
        started.push('next');
        await second.promise;
      },
    });

    await settleScheduler();
    expect(started).toEqual(['failed', 'next']);
    expect(scheduler.snapshot().activeCount).toBe(1);
    second.resolve();
    await settleScheduler();
    expect(scheduler.snapshot().activeCount).toBe(0);
  });

  it('removes a queued job without consuming a slot or disturbing FIFO', async () => {
    const scheduler = new TeamExecutionScheduler(1);
    const first = deferred();
    const third = deferred();
    const started: string[] = [];
    for (const [executionId, gate] of [
      ['first', first],
      ['canceled', deferred()],
      ['third', third],
    ] as const)
      scheduler.submit({
        executionId,
        workerId: executionId,
        teamId: 'team-1',
        teamLimit: 8,
        run: async () => {
          started.push(executionId);
          await gate.promise;
        },
      });

    await settleScheduler();
    expect(scheduler.cancelQueued('canceled')).toBe(true);
    expect(scheduler.cancelQueued('canceled')).toBe(false);
    expect(scheduler.snapshot().queuedExecutionIds).toEqual(['third']);
    first.resolve();
    await settleScheduler();
    expect(started).toEqual(['first', 'third']);
    third.resolve();
    await settleScheduler();
  });

  it('records cancellation while an admitted job is still active', async () => {
    const scheduler = new TeamExecutionScheduler(1);
    const preflight = deferred();
    scheduler.submit({
      executionId: 'preflight',
      workerId: 'preflight',
      teamId: 'team-1',
      teamLimit: 1,
      run: () => preflight.promise,
    });

    await settleScheduler();
    expect(scheduler.snapshot().activeExecutionIds).toEqual(['preflight']);
    expect(scheduler.cancelQueued('preflight')).toBe(true);
    expect(scheduler.isCancellationRequested('preflight')).toBe(true);

    preflight.resolve();
    await settleScheduler();
    expect(scheduler.isCancellationRequested('preflight')).toBe(false);
  });

  it('does not treat an active job as preflight after dispatch closes the fence', async () => {
    const scheduler = new TeamExecutionScheduler(1);
    const running = deferred();
    scheduler.submit({
      executionId: 'running',
      workerId: 'running',
      teamId: 'team-1',
      teamLimit: 1,
      run: () => running.promise,
    });

    await settleScheduler();
    expect(scheduler.tryFinishPreflight('running')).toBe(true);
    expect(scheduler.cancelQueued('running')).toBe(false);
    expect(scheduler.isCancellationRequested('running')).toBe(false);

    running.resolve();
    await settleScheduler();
  });

  it('cannot claim dispatch after preflight cancellation is recorded', async () => {
    const scheduler = new TeamExecutionScheduler(1);
    const preflight = deferred();
    scheduler.submit({
      executionId: 'canceled-preflight',
      workerId: 'canceled-preflight',
      teamId: 'team-1',
      teamLimit: 1,
      run: () => preflight.promise,
    });

    await settleScheduler();
    expect(scheduler.cancelQueued('canceled-preflight')).toBe(true);
    expect(scheduler.tryFinishPreflight('canceled-preflight')).toBe(false);
    preflight.resolve();
    await settleScheduler();
  });

  it('requeues an active execution only after its current run releases the slot', async () => {
    const scheduler = new TeamExecutionScheduler(1);
    const first = deferred();
    const resumed = deferred();
    const started: string[] = [];
    scheduler.submit({
      executionId: 'execution-1',
      workerId: 'execution-1',
      teamId: 'team-1',
      teamLimit: 8,
      run: async () => {
        started.push('first-attempt');
        await first.promise;
      },
    });
    await settleScheduler();
    expect(
      scheduler.requeueActive('execution-1', {
        executionId: 'execution-1',
        workerId: 'execution-1',
        teamId: 'team-1',
        teamLimit: 8,
        run: async () => {
          started.push('resumed-attempt');
          await resumed.promise;
        },
      }),
    ).toBe(true);
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 1, queuedExecutionIds: [] });

    first.resolve();
    await settleScheduler();
    expect(started).toEqual(['first-attempt', 'resumed-attempt']);
    expect(scheduler.snapshot().activeCount).toBe(1);
    resumed.resolve();
    await settleScheduler();
  });

  it('cancels a replacement that is waiting for the active run to release', async () => {
    const scheduler = new TeamExecutionScheduler(1);
    const first = deferred();
    const started: string[] = [];
    scheduler.submit({
      executionId: 'execution-1',
      workerId: 'execution-1',
      teamId: 'team-1',
      teamLimit: 8,
      run: async () => {
        started.push('first-attempt');
        await first.promise;
      },
    });
    await settleScheduler();
    expect(
      scheduler.requeueActive('execution-1', {
        executionId: 'execution-1',
        workerId: 'execution-1',
        teamId: 'team-1',
        teamLimit: 8,
        run: async () => {
          started.push('must-not-restart');
        },
      }),
    ).toBe(true);

    expect(scheduler.cancelQueued('execution-1')).toBe(true);
    first.resolve();
    await settleScheduler();
    expect(started).toEqual(['first-attempt']);
    expect(scheduler.snapshot()).toMatchObject({ activeCount: 0, queuedExecutionIds: [] });
  });
});
