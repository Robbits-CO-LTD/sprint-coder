import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamDetail, TeamEvent } from '@sprint-coder/contracts';
import { diffTeamDetail } from '@sprint-coder/contracts';
import {
  fixtureWorker,
  largeTeamDetail,
} from '../../../../../packages/contracts/src/team-detail-fixture';
import { useAppStore } from './appStore';

const taskId = 'task-team-subscription';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('Team state subscription boundary', () => {
  beforeEach(() => {
    useAppStore.setState({
      selectedTaskId: null,
      loadingMessages: false,
      teamByTask: {},
      teamLoadFailedByTask: {},
      teamBusy: false,
      teamBusyByTask: {},
      teamViewOpen: false,
      error: null,
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('starts the Team subscription without waiting for a separate snapshot read', async () => {
    const teamRead = deferred<null>();
    const subscribe = vi.fn().mockReturnValue(vi.fn());
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: {
          get: vi.fn().mockReturnValue(teamRead.promise),
          subscribe,
        },
      },
    });

    const selection = useAppStore.getState().selectTask(taskId);

    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1));
    teamRead.resolve(null);
    await selection;
  });

  it('converges to the final update delivered after the subscription snapshot', async () => {
    let listener!: (event: TeamEvent) => void;
    const subscribe = vi.fn((_selectedTaskId: string, nextListener: (event: TeamEvent) => void) => {
      listener = nextListener;
      return vi.fn();
    });
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: { get: vi.fn(), subscribe },
      },
    });
    const snapshotDetail = { team: { id: 'snapshot' } } as unknown as TeamDetail;
    const finalDetail = { team: { id: 'final' } } as unknown as TeamDetail;

    await useAppStore.getState().selectTask(taskId);
    listener({ type: 'snapshot', seq: 0, detail: snapshotDetail });
    listener({ type: 'updated', seq: 1, detail: finalDetail });

    expect(useAppStore.getState().teamByTask[taskId]).toBe(finalDetail);
  });

  it('resyncs when an updated event skips the snapshot baseline sequence', async () => {
    let listener!: (event: TeamEvent) => void;
    const freshDetail = { team: { id: 'fresh' } } as unknown as TeamDetail;
    const getTeam = vi.fn().mockResolvedValue(freshDetail);
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: {
          get: getTeam,
          subscribe: vi.fn((_selectedTaskId: string, nextListener: (event: TeamEvent) => void) => {
            listener = nextListener;
            return vi.fn();
          }),
        },
      },
    });

    await useAppStore.getState().selectTask(taskId);
    listener({ type: 'snapshot', seq: 2, detail: null });
    listener({
      type: 'updated',
      seq: 4,
      detail: { team: { id: 'skipped' } } as unknown as TeamDetail,
    });
    await vi.waitFor(() => expect(useAppStore.getState().teamByTask[taskId]).toBe(freshDetail));

    expect(getTeam).toHaveBeenCalledWith(taskId);
  });

  it('does not reopen Team mode after a pending toggle finishes on an old Task', async () => {
    const read = deferred<TeamDetail>();
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: {
          get: vi.fn().mockReturnValue(read.promise),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
      },
    });
    useAppStore.setState({ selectedTaskId: taskId });
    const toggle = useAppStore.getState().toggleTeamView(taskId);
    await useAppStore.getState().selectTask('new-task');
    read.resolve({ team: { id: 'old-team' } } as unknown as TeamDetail);
    await toggle;
    expect(useAppStore.getState().teamViewOpen).toBe(false);
    expect(useAppStore.getState().teamByTask[taskId]).toBeUndefined();
  });

  it('does not apply an old subscription after leaving and reselecting the same Task', async () => {
    const listeners: Array<(event: TeamEvent) => void> = [];
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: {
          get: vi.fn(),
          subscribe: vi.fn((_id, listener: (event: TeamEvent) => void) => {
            listeners.push(listener);
            return vi.fn();
          }),
        },
      },
    });
    await useAppStore.getState().selectTask(taskId);
    await useAppStore.getState().selectTask('other');
    await useAppStore.getState().selectTask(taskId);
    const current = { team: { id: 'current' } } as unknown as TeamDetail;
    listeners[2]!({ type: 'snapshot', seq: 0, detail: current });
    listeners[0]!({
      type: 'snapshot',
      seq: 9,
      detail: { team: { id: 'old' } } as unknown as TeamDetail,
    });
    expect(useAppStore.getState().teamByTask[taskId]).toBe(current);
  });

  it('does not overwrite a newer event with a delayed sequence-gap read', async () => {
    const read = deferred<TeamDetail>();
    let listener!: (event: TeamEvent) => void;
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: {
          get: vi.fn().mockReturnValue(read.promise),
          subscribe: vi.fn((_id, next: (event: TeamEvent) => void) => {
            listener = next;
            return vi.fn();
          }),
        },
      },
    });
    await useAppStore.getState().selectTask(taskId);
    listener({ type: 'snapshot', seq: 0, detail: null });
    listener({ type: 'updated', seq: 2, detail: { team: { id: 'gap' } } as unknown as TeamDetail });
    const current = { team: { id: 'current' } } as unknown as TeamDetail;
    listener({ type: 'updated', seq: 3, detail: current });
    read.resolve({ team: { id: 'stale' } } as unknown as TeamDetail);
    await read.promise;
    expect(useAppStore.getState().teamByTask[taskId]).toBe(current);
  });

  it('reports a subscription failure only for its current selection and clears it on recovery', async () => {
    const listeners: Array<(event: TeamEvent) => void> = [];
    const failures: Array<() => void> = [];
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: {
          subscribe: vi.fn((_id, listener, onError) => {
            listeners.push(listener);
            failures.push(onError);
            return vi.fn();
          }),
        },
      },
    });
    await useAppStore.getState().selectTask(taskId);
    await useAppStore.getState().selectTask('other');
    await useAppStore.getState().selectTask(taskId);
    failures[0]!();
    expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(false);
    failures[2]!();
    expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(true);
    expect(useAppStore.getState().teamByTask[taskId]).toBeUndefined();
    listeners[2]!({ type: 'snapshot', seq: 0, detail: null });
    expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(false);
    expect(useAppStore.getState().teamByTask[taskId]).toBeNull();
  });

  it('asks for the updates again on request, and clears the failure only when one arrives', async () => {
    const listeners: Array<(event: TeamEvent) => void> = [];
    const failures: Array<() => void> = [];
    const unsubscribes: Array<ReturnType<typeof vi.fn>> = [];
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: {
          subscribe: vi.fn((_id, listener, onError) => {
            listeners.push(listener);
            failures.push(onError);
            const unsubscribe = vi.fn();
            unsubscribes.push(unsubscribe);
            return unsubscribe;
          }),
        },
      },
    });
    await useAppStore.getState().selectTask(taskId);
    const last = { team: { id: 'last' } } as unknown as TeamDetail;
    listeners[0]!({ type: 'snapshot', seq: 0, detail: last });
    failures[0]!();
    expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(true);

    useAppStore.getState().retryTeamUpdates(taskId);
    // One stream at a time, and the failure stays said until an update arrives.
    expect(listeners).toHaveLength(2);
    expect(unsubscribes[0]).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(true);
    expect(useAppStore.getState().teamByTask[taskId]).toBe(last);
    // The retry fails as well: still said.
    failures[1]!();
    expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(true);

    useAppStore.getState().retryTeamUpdates(taskId);
    const fresh = { team: { id: 'fresh' } } as unknown as TeamDetail;
    listeners[2]!({ type: 'snapshot', seq: 0, detail: fresh });
    expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(false);
    expect(useAppStore.getState().teamByTask[taskId]).toBe(fresh);

    // Another Task's stream is never opened from here.
    useAppStore.getState().retryTeamUpdates('other');
    expect(listeners).toHaveLength(3);
  });

  it('keeps a failed fallback read distinct from a successful null snapshot', async () => {
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: { get: vi.fn().mockRejectedValue(new Error('read failed')) },
      },
    });
    await useAppStore.getState().selectTask(taskId);
    expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(true);
    expect(useAppStore.getState().teamByTask[taskId]).toBeUndefined();
  });

  it('stays in Chat if promotion still returns no Team', async () => {
    const promote = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', {
      sprintCoder: {
        teams: {
          get: vi.fn().mockResolvedValue(null),
          promote,
        },
      },
    });
    useAppStore.setState({ selectedTaskId: taskId });
    await useAppStore.getState().toggleTeamView(taskId);
    expect(promote).toHaveBeenCalledExactlyOnceWith(taskId);
    expect(useAppStore.getState().teamViewOpen).toBe(false);
    expect(useAppStore.getState().teamBusy).toBe(false);
    expect(useAppStore.getState().error).toContain('Teamを取得できませんでした');
  });

  it('keeps an unfinished stop busy when returning to its Task and rejects a duplicate stop', async () => {
    const stopping = deferred<TeamDetail>();
    const stopAll = vi.fn().mockReturnValue(stopping.promise);
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: { stopAll, subscribe: vi.fn().mockReturnValue(vi.fn()) },
      },
    });
    useAppStore.setState({ selectedTaskId: taskId, turnByTask: {} });
    const stop = useAppStore.getState().stopAllTeamWorkers(taskId);
    await useAppStore.getState().selectTask('other');
    expect(useAppStore.getState().teamBusy).toBe(false);
    await useAppStore.getState().selectTask(taskId);
    const busyOnReturn = useAppStore.getState().teamBusy;
    const duplicate = useAppStore.getState().stopAllTeamWorkers(taskId);
    stopping.resolve({ team: { id: 'stopped' } } as unknown as TeamDetail);
    await Promise.all([stop, duplicate]);
    expect(busyOnReturn).toBe(true);
    expect(stopAll).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().teamBusy).toBe(false);
  });

  it('does not clear another Task toggle busy when an older stop finishes', async () => {
    const stopping = deferred<TeamDetail>();
    const reading = deferred<TeamDetail>();
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { messages: vi.fn().mockResolvedValue([]) },
        turns: {
          snapshot: vi.fn().mockResolvedValue(null),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
        teams: {
          stopAll: vi.fn().mockReturnValue(stopping.promise),
          get: vi.fn().mockReturnValue(reading.promise),
          subscribe: vi.fn().mockReturnValue(vi.fn()),
        },
      },
    });
    useAppStore.setState({ selectedTaskId: taskId, turnByTask: {} });
    const stop = useAppStore.getState().stopAllTeamWorkers(taskId);
    await useAppStore.getState().selectTask('other');
    const toggle = useAppStore.getState().toggleTeamView('other');
    stopping.resolve({ team: { id: 'stopped' } } as unknown as TeamDetail);
    await stop;
    const busyWhileReading = useAppStore.getState().teamBusy;
    reading.resolve({ team: { id: 'new-team' } } as unknown as TeamDetail);
    await toggle;
    expect(busyWhileReading).toBe(true);
    expect(useAppStore.getState().teamBusy).toBe(false);
    expect(useAppStore.getState().teamViewOpen).toBe(true);
  });

  describe('follow-ups from the post-merge review', () => {
    function stubTeamWindow(teams: Record<string, unknown>) {
      vi.stubGlobal('window', {
        sprintCoder: {
          tasks: { messages: vi.fn().mockResolvedValue([]) },
          turns: {
            snapshot: vi.fn().mockResolvedValue(null),
            subscribe: vi.fn().mockReturnValue(vi.fn()),
          },
          teams,
        },
      });
    }

    // A read whose settlement the test can wait for. The store attaches its own handlers to the
    // promise returned by `then` before the test can, and reactions run in registration order,
    // so `handled()` settles only after the store's then/catch handlers have run. That is a
    // positive synchronization point instead of a guess about microtask counts.
    function observableRead<T>() {
      let resolveRead!: (value: T) => void;
      let rejectRead!: (reason: Error) => void;
      const base = new Promise<T>((resolve, reject) => {
        resolveRead = resolve;
        rejectRead = reject;
      });
      let derived: Promise<unknown> | undefined;
      const read = {
        then: (onFulfilled: (value: T) => unknown) => {
          derived = base.then(onFulfilled);
          return derived;
        },
      };
      return {
        read,
        resolve: resolveRead,
        reject: rejectRead,
        handled: async () => {
          await vi.waitFor(() => expect(derived).toBeDefined());
          await derived!.then(
            () => undefined,
            () => undefined,
          );
        },
      };
    }

    it('re-establishes a failed subscription when the Team view is opened', async () => {
      const failures: Array<() => void> = [];
      const listeners: Array<(event: TeamEvent) => void> = [];
      const unsubscribe = vi.fn();
      const subscribe = vi.fn((_id, listener, onError) => {
        listeners.push(listener);
        failures.push(onError);
        return unsubscribe;
      });
      const detail = { team: { id: 'live' } } as unknown as TeamDetail;
      stubTeamWindow({ get: vi.fn().mockResolvedValue(detail), subscribe });
      await useAppStore.getState().selectTask(taskId);
      failures[0]!();
      expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(true);

      await useAppStore.getState().toggleTeamView(taskId);

      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().teamViewOpen).toBe(true);
      expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(false);
      failures[1]!();
      expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(true);
      const updated = { team: { id: 'updated' } } as unknown as TeamDetail;
      listeners[1]!({ type: 'snapshot', seq: 0, detail });
      listeners[1]!({ type: 'updated', seq: 1, detail: updated });
      expect(useAppStore.getState().teamByTask[taskId]).toBe(updated);
      expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(false);
    });

    it('does not re-subscribe when the subscription is healthy', async () => {
      const subscribe = vi.fn().mockReturnValue(vi.fn());
      stubTeamWindow({
        get: vi.fn().mockResolvedValue({ team: { id: 'live' } }),
        subscribe,
      });
      await useAppStore.getState().selectTask(taskId);
      await useAppStore.getState().toggleTeamView(taskId);
      expect(subscribe).toHaveBeenCalledTimes(1);
    });

    it('marks the Team failed when the sequence-gap read fails', async () => {
      let listener!: (event: TeamEvent) => void;
      stubTeamWindow({
        get: vi.fn().mockRejectedValue(new Error('gap read failed')),
        subscribe: vi.fn((_id, next: (event: TeamEvent) => void) => {
          listener = next;
          return vi.fn();
        }),
      });
      await useAppStore.getState().selectTask(taskId);
      listener({ type: 'snapshot', seq: 0, detail: null });
      listener({
        type: 'updated',
        seq: 2,
        detail: { team: { id: 'gap' } } as unknown as TeamDetail,
      });
      await vi.waitFor(() =>
        expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(true),
      );
    });

    it('drops the failure of a superseded sequence-gap read', async () => {
      const first = observableRead<TeamDetail>();
      const second = deferred<TeamDetail>();
      let listener!: (event: TeamEvent) => void;
      const get = vi.fn().mockReturnValueOnce(first.read).mockReturnValueOnce(second.promise);
      stubTeamWindow({
        get,
        subscribe: vi.fn((_id, next: (event: TeamEvent) => void) => {
          listener = next;
          return vi.fn();
        }),
      });
      await useAppStore.getState().selectTask(taskId);
      listener({ type: 'snapshot', seq: 0, detail: null });
      listener({
        type: 'updated',
        seq: 2,
        detail: { team: { id: 'gap-1' } } as unknown as TeamDetail,
      });
      // A second gap supersedes the first read; the first read's failure must not mark failure.
      listener({
        type: 'updated',
        seq: 4,
        detail: { team: { id: 'gap-2' } } as unknown as TeamDetail,
      });
      first.reject(new Error('stale gap read failed'));
      await first.handled();
      expect(get).toHaveBeenCalledTimes(2);
      expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(false);
      const fresh = { team: { id: 'fresh' } } as unknown as TeamDetail;
      second.resolve(fresh);
      await vi.waitFor(() => expect(useAppStore.getState().teamByTask[taskId]).toBe(fresh));
    });

    it('keeps an in-flight toggle when the same Task is re-selected by a Turn resync', async () => {
      const read = deferred<TeamDetail>();
      stubTeamWindow({
        get: vi.fn().mockReturnValue(read.promise),
        subscribe: vi.fn().mockReturnValue(vi.fn()),
      });
      useAppStore.setState({ selectedTaskId: taskId });
      const toggle = useAppStore.getState().toggleTeamView(taskId);
      await useAppStore.getState().selectTask(taskId);
      read.resolve({ team: { id: 'team' } } as unknown as TeamDetail);
      await toggle;
      expect(useAppStore.getState().teamViewOpen).toBe(true);
    });

    it.each([
      [
        'stopTeamWorker',
        'stopWorker',
        (id: string) => useAppStore.getState().stopTeamWorker(id, 'w'),
      ],
      [
        'resumeTeamMission',
        'resumeMission',
        (id: string) => useAppStore.getState().resumeTeamMission(id, 'm'),
      ],
      [
        'resumeTeamExecution',
        'resumeExecution',
        (id: string) => useAppStore.getState().resumeTeamExecution(id, 'e'),
      ],
      [
        'resumeTeamExecutionIntegration',
        'resumeExecutionIntegration',
        (id: string) => useAppStore.getState().resumeTeamExecutionIntegration(id, 'e'),
      ],
      [
        'stopAllTeamWorkers',
        'stopAll',
        (id: string) => useAppStore.getState().stopAllTeamWorkers(id),
      ],
    ])('%s does not show an old Task error on a newer Task', async (_name, method, run) => {
      let fail!: (reason: Error) => void;
      const pending = new Promise<TeamDetail>((_resolve, reject) => {
        fail = reject;
      });
      stubTeamWindow({
        [method]: vi.fn().mockReturnValue(pending),
        get: vi.fn().mockResolvedValue(null),
        subscribe: vi.fn().mockReturnValue(vi.fn()),
      });
      useAppStore.setState({ selectedTaskId: taskId, turnByTask: {} });
      const operation = run(taskId);
      await useAppStore.getState().selectTask('other');
      fail(new Error('old task failure'));
      await operation;
      expect(useAppStore.getState().error).toBeNull();
    });

    it('ignores reads from a stream disposed by a same-Task re-select', async () => {
      const staleOk = observableRead<TeamDetail>();
      const staleFail = observableRead<TeamDetail>();
      const listeners: Array<(event: TeamEvent) => void> = [];
      const get = vi.fn().mockReturnValueOnce(staleOk.read).mockReturnValueOnce(staleFail.read);
      stubTeamWindow({
        get,
        subscribe: vi.fn((_id, next: (event: TeamEvent) => void) => {
          listeners.push(next);
          return vi.fn();
        }),
      });
      await useAppStore.getState().selectTask(taskId);
      const gap = (seq: number) => ({
        type: 'updated' as const,
        seq,
        detail: { team: { id: `gap-${seq}` } } as unknown as TeamDetail,
      });
      listeners[0]!({ type: 'snapshot', seq: 0, detail: null });
      listeners[0]!(gap(2));
      await useAppStore.getState().selectTask(taskId); // Turn resync: same Task, new stream
      const current = { team: { id: 'current' } } as unknown as TeamDetail;
      listeners[1]!({ type: 'snapshot', seq: 0, detail: current });

      staleOk.resolve({ team: { id: 'stale' } } as unknown as TeamDetail);
      await staleOk.handled();
      expect(useAppStore.getState().teamByTask[taskId]).toBe(current);

      // A failing read of a disposed stream must not mark the new selection as failed.
      listeners[1]!(gap(2));
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      await useAppStore.getState().selectTask(taskId); // dispose the second stream as well
      staleFail.reject(new Error('late failure of a disposed stream'));
      await staleFail.handled();
      expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(false);
    });

    it('ignores reads of a toggle-created stream after a same-Task re-select disposes it', async () => {
      const stale = observableRead<TeamDetail>();
      const listeners: Array<(event: TeamEvent) => void> = [];
      const failures: Array<() => void> = [];
      const get = vi
        .fn()
        .mockResolvedValueOnce({ team: { id: 'toggle-read' } })
        .mockReturnValueOnce(stale.read);
      stubTeamWindow({
        get,
        subscribe: vi.fn((_id, next: (event: TeamEvent) => void, onError: () => void) => {
          listeners.push(next);
          failures.push(onError);
          return vi.fn();
        }),
      });
      await useAppStore.getState().selectTask(taskId);
      failures[0]!();
      await useAppStore.getState().toggleTeamView(taskId); // stream #2 is created by the toggle
      listeners[1]!({ type: 'snapshot', seq: 0, detail: null });
      listeners[1]!({
        type: 'updated',
        seq: 2,
        detail: { team: { id: 'gap' } } as unknown as TeamDetail,
      });
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      await useAppStore.getState().selectTask(taskId); // disposes stream #2
      failures[2]!(); // the new stream fails; this is the state that must stay visible
      stale.resolve({ team: { id: 'stale' } } as unknown as TeamDetail);
      await stale.handled();
      expect(useAppStore.getState().teamLoadFailedByTask[taskId]).toBe(true);
      expect(useAppStore.getState().teamByTask[taskId]).not.toEqual({ team: { id: 'stale' } });
    });

    it('does not leave the toggle-created stream attached when selectTask finishes later', async () => {
      const snapshot = deferred<null>();
      const unsubscribes: Array<ReturnType<typeof vi.fn>> = [];
      const subscribe = vi.fn(() => {
        const unsubscribe = vi.fn();
        unsubscribes.push(unsubscribe);
        return unsubscribe;
      });
      vi.stubGlobal('window', {
        sprintCoder: {
          tasks: { messages: vi.fn().mockResolvedValue([]) },
          turns: {
            snapshot: vi.fn().mockReturnValue(snapshot.promise),
            subscribe: vi.fn().mockReturnValue(vi.fn()),
          },
          teams: { get: vi.fn().mockResolvedValue({ team: { id: 'live' } }), subscribe },
        },
      });
      const selection = useAppStore.getState().selectTask(taskId);
      useAppStore.setState({ teamLoadFailedByTask: { [taskId]: true } });
      await useAppStore.getState().toggleTeamView(taskId);
      expect(subscribe).toHaveBeenCalledTimes(1); // the stream the toggle re-established
      snapshot.resolve(null);
      await selection;
      expect(subscribe).toHaveBeenCalledTimes(2); // selectTask's own stream replaces it
      expect(unsubscribes[0]).toHaveBeenCalledTimes(1);
      expect(unsubscribes[1]).not.toHaveBeenCalled();
    });

    it('drops a toggle that was in flight across A -> B -> A', async () => {
      const read = deferred<TeamDetail>();
      stubTeamWindow({
        get: vi.fn().mockReturnValue(read.promise),
        subscribe: vi.fn().mockReturnValue(vi.fn()),
      });
      useAppStore.setState({ selectedTaskId: taskId });
      const toggle = useAppStore.getState().toggleTeamView(taskId);
      await useAppStore.getState().selectTask('other');
      await useAppStore.getState().selectTask(taskId);
      read.resolve({ team: { id: 'old-visit' } } as unknown as TeamDetail);
      await toggle;
      expect(useAppStore.getState().teamViewOpen).toBe(false);
      expect(useAppStore.getState().teamByTask[taskId]).toBeUndefined();
    });

    it.each([
      [
        'stopTeamWorker',
        'stopWorker',
        (id: string) => useAppStore.getState().stopTeamWorker(id, 'w'),
      ],
      [
        'resumeTeamMission',
        'resumeMission',
        (id: string) => useAppStore.getState().resumeTeamMission(id, 'm'),
      ],
      [
        'resumeTeamExecution',
        'resumeExecution',
        (id: string) => useAppStore.getState().resumeTeamExecution(id, 'e'),
      ],
      [
        'resumeTeamExecutionIntegration',
        'resumeExecutionIntegration',
        (id: string) => useAppStore.getState().resumeTeamExecutionIntegration(id, 'e'),
      ],
      [
        'stopAllTeamWorkers',
        'stopAll',
        (id: string) => useAppStore.getState().stopAllTeamWorkers(id),
      ],
    ])('%s drops its error after A -> B -> A', async (_name, method, run) => {
      let fail!: (reason: Error) => void;
      const pending = new Promise<TeamDetail>((_resolve, reject) => {
        fail = reject;
      });
      stubTeamWindow({
        [method]: vi.fn().mockReturnValue(pending),
        get: vi.fn().mockResolvedValue(null),
        subscribe: vi.fn().mockReturnValue(vi.fn()),
      });
      useAppStore.setState({ selectedTaskId: taskId, turnByTask: {} });
      const operation = run(taskId);
      await useAppStore.getState().selectTask('other');
      await useAppStore.getState().selectTask(taskId);
      fail(new Error('error from the previous visit'));
      await operation;
      expect(useAppStore.getState().error).toBeNull();
    });

    it('still reports the error when the user stays on the Task', async () => {
      stubTeamWindow({
        stopWorker: vi.fn().mockRejectedValue(new Error('stay failure')),
        get: vi.fn(),
        subscribe: vi.fn().mockReturnValue(vi.fn()),
      });
      useAppStore.setState({ selectedTaskId: taskId, turnByTask: {} });
      await useAppStore.getState().stopTeamWorker(taskId, 'w');
      expect(useAppStore.getState().error).toContain('stay failure');
    });
  });

  describe('Team patches (issue #863)', () => {
    function stubTeams() {
      const listeners: Array<(event: TeamEvent) => void> = [];
      const unsubscribes: Array<ReturnType<typeof vi.fn>> = [];
      vi.stubGlobal('window', {
        sprintCoder: {
          tasks: { messages: vi.fn().mockResolvedValue([]) },
          turns: {
            snapshot: vi.fn().mockResolvedValue(null),
            subscribe: vi.fn().mockReturnValue(vi.fn()),
          },
          teams: {
            get: vi.fn(),
            subscribe: vi.fn((_id, listener: (event: TeamEvent) => void) => {
              listeners.push(listener);
              const unsubscribe = vi.fn();
              unsubscribes.push(unsubscribe);
              return unsubscribe;
            }),
          },
        },
      });
      return { listeners, unsubscribes };
    }

    it('applies patches to the detail it holds and keeps what did not change', async () => {
      const { listeners } = stubTeams();
      await useAppStore.getState().selectTask(taskId);
      const base = largeTeamDetail(4, 100);
      const next = structuredClone(base);
      next.workers[2]!.liveOutput += ' more';
      next.workers[3]!.state = 'done';
      listeners[0]!({ type: 'snapshot', seq: 0, detail: base });
      listeners[0]!({
        type: 'patched',
        seq: 1,
        teamId: base.team.id,
        patch: diffTeamDetail(base, next)!,
      });
      const held = useAppStore.getState().teamByTask[taskId]!;
      expect(held).toEqual(next);
      expect(held.messages).toBe(base.messages);
      expect(held.workers[1]).toBe(base.workers[1]);
    });

    it('subscribes again when a patch does not fit what it holds', async () => {
      const { listeners, unsubscribes } = stubTeams();
      await useAppStore.getState().selectTask(taskId);
      const base = largeTeamDetail(2, 10);
      const next = structuredClone(base);
      next.workers.push(fixtureWorker(7, ''));
      listeners[0]!({ type: 'snapshot', seq: 0, detail: { ...base, workers: [] } });
      listeners[0]!({
        type: 'patched',
        seq: 1,
        teamId: base.team.id,
        patch: diffTeamDetail(base, next)!,
      });
      // Nothing half-applied is shown, and a fresh snapshot is requested.
      expect(useAppStore.getState().teamByTask[taskId]).toEqual({ ...base, workers: [] });
      await vi.waitFor(() => expect(listeners).toHaveLength(2));
      expect(unsubscribes[0]).toHaveBeenCalledTimes(1);
      listeners[1]!({ type: 'snapshot', seq: 1, detail: next });
      expect(useAppStore.getState().teamByTask[taskId]).toEqual(next);
    });

    it('does not apply a patch onto a detail read to fill a sequence gap', async () => {
      const { listeners } = stubTeams();
      const base = largeTeamDetail(2, 10);
      vi.mocked(window.sprintCoder!.teams.get).mockResolvedValue(base as never);
      await useAppStore.getState().selectTask(taskId);
      listeners[0]!({ type: 'snapshot', seq: 0, detail: base });
      listeners[0]!({ type: 'updated', seq: 2, detail: base });
      const next = structuredClone(base);
      next.team.revision += 1;
      listeners[0]!({
        type: 'patched',
        seq: 3,
        teamId: base.team.id,
        patch: diffTeamDetail(base, next)!,
      });
      await vi.waitFor(() => expect(listeners).toHaveLength(2));
    });
  });
});
