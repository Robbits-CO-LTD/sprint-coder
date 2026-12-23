import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from './appStore';

const taskId = 'task-cancel-recovery';

function activeTurn(turnId = 'turn-1') {
  return {
    turnId,
    stage: 'executing' as const,
    reachedStageIndex: 2,
    status: 'running' as const,
    startedAt: 1,
    streamingMessageId: null,
    streamingContent: 'partial answer',
    runtimeStarting: false,
  };
}

describe('cancelActiveTurn recovery', () => {
  let cancel: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    cancel = vi.fn();
    vi.stubGlobal('window', { sprintCoder: { turns: { cancel } } });
    useAppStore.setState({ turnByTask: { [taskId]: activeTurn() }, error: null });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('marks the turn canceling once and restores running when cancel fails', async () => {
    cancel.mockRejectedValueOnce(new Error('cancel IPC failed'));

    const first = useAppStore.getState().cancelActiveTurn(taskId);
    const second = useAppStore.getState().cancelActiveTurn(taskId);

    expect(useAppStore.getState().turnByTask[taskId]?.status).toBe('canceling');
    await Promise.all([first, second]);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({ taskId, turnId: 'turn-1' });
    expect(useAppStore.getState().turnByTask[taskId]?.status).toBe('running');
    expect(useAppStore.getState().error).toBe('cancel IPC failed');
  });

  it('does not overwrite a newer turn when an older cancel request fails', async () => {
    let rejectCancel!: (error: Error) => void;
    cancel.mockReturnValueOnce(
      new Promise<never>((_resolve, reject) => {
        rejectCancel = reject;
      }),
    );

    const request = useAppStore.getState().cancelActiveTurn(taskId);
    useAppStore.setState({ turnByTask: { [taskId]: activeTurn('turn-2') } });
    rejectCancel(new Error('late cancel failure'));
    await request;

    expect(useAppStore.getState().turnByTask[taskId]).toMatchObject({
      turnId: 'turn-2',
      status: 'running',
    });
  });
});

describe('stopAndSend shared cancellation state', () => {
  it('blocks the RunCard cancel path and restores running after replacement failure', async () => {
    let rejectReplace!: (error: Error) => void;
    const stopAndSend = vi.fn().mockReturnValue(
      new Promise<never>((_resolve, reject) => {
        rejectReplace = reject;
      }),
    );
    const cancel = vi.fn();
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { setDraft: vi.fn().mockResolvedValue(undefined) },
        skills: { setDraftSelection: vi.fn().mockResolvedValue(undefined) },
        turns: { stopAndSend, cancel },
      },
    });
    useAppStore.setState({
      turnByTask: { [taskId]: activeTurn() },
      draftByTask: { [taskId]: '割り込み' },
      skillSelectionByTask: {},
      error: null,
    });

    const replace = useAppStore.getState().stopAndSend(taskId, '割り込み');
    expect(useAppStore.getState().turnByTask[taskId]?.status).toBe('canceling');
    expect(await useAppStore.getState().cancelActiveTurn(taskId)).toBe(false);
    expect(cancel).not.toHaveBeenCalled();

    rejectReplace(new Error('stop-and-send failed'));
    expect(await replace).toEqual({ completed: false, draftRestored: true });
    expect(useAppStore.getState().turnByTask[taskId]?.status).toBe('running');
    vi.unstubAllGlobals();
  });
});

describe('stopAllTeamWorkers leader cancellation', () => {
  beforeEach(() => {
    useAppStore.setState({
      turnByTask: { [taskId]: activeTurn() },
      teamByTask: {},
      teamBusy: false,
      teamBusyByTask: {},
      teamStopping: {},
      error: null,
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('asks for the Leader Turn stop first and for the Team stop at the same time', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const detail = { team: { id: 'team-1' } };
    const stopAll = vi.fn().mockResolvedValue(detail);
    vi.stubGlobal('window', {
      sprintCoder: { turns: { cancel }, teams: { stopAll } },
    });

    await useAppStore.getState().stopAllTeamWorkers(taskId);

    expect(cancel).toHaveBeenCalledWith({
      taskId,
      turnId: 'turn-1',
      startNextQueued: false,
    });
    expect(stopAll).toHaveBeenCalledWith(taskId);
    expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(stopAll.mock.invocationCallOrder[0]!);
    expect(useAppStore.getState().teamByTask[taskId]).toBe(detail);
    expect(useAppStore.getState().teamBusy).toBe(false);
  });

  it('Leader を止められなくても担当は止め、失敗を知らせる', async () => {
    const cancel = vi.fn().mockRejectedValue(new Error('leader cancel failed'));
    const detail = { team: { id: 'team-1' } };
    const stopAll = vi.fn().mockResolvedValue(detail);
    vi.stubGlobal('window', {
      sprintCoder: { turns: { cancel }, teams: { stopAll } },
    });

    await useAppStore.getState().stopAllTeamWorkers(taskId);

    expect(stopAll).toHaveBeenCalledExactlyOnceWith(taskId);
    expect(useAppStore.getState().teamByTask[taskId]).toBe(detail);
    expect(useAppStore.getState().turnByTask[taskId]?.status).toBe('running');
    expect(useAppStore.getState().error).toBe('leader cancel failed');
    expect(useAppStore.getState().teamStopping).toEqual({});
  });

  it('担当を止められなくても Leader は止め、失敗を知らせる', async () => {
    useAppStore.setState({ selectedTaskId: taskId });
    const cancel = vi.fn().mockResolvedValue(undefined);
    const stopAll = vi.fn().mockRejectedValue(new Error('team stop failed'));
    vi.stubGlobal('window', {
      sprintCoder: { turns: { cancel }, teams: { stopAll } },
    });

    await useAppStore.getState().stopAllTeamWorkers(taskId);

    expect(cancel).toHaveBeenCalledOnce();
    expect(useAppStore.getState().turnByTask[taskId]?.status).toBe('canceling');
    expect(useAppStore.getState().error).toBe('team stop failed');
    expect(useAppStore.getState().teamStopping).toEqual({});
  });

  it('再開や 1 人の停止を待つ間も、ほかの担当・全部の停止を送る', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = () => vi.fn(() => gate);
    const stopWorker = vi.fn((_input: { agentId: string }) => gate);
    const stopAll = held();
    vi.stubGlobal('window', {
      sprintCoder: {
        turns: { cancel: vi.fn().mockResolvedValue(undefined) },
        teams: { resumeExecutionIntegration: held(), stopWorker, stopAll, get: held() },
      },
    });
    const store = useAppStore.getState();
    const all = [
      store.resumeTeamExecutionIntegration(taskId, 'execution-1'),
      store.stopTeamWorker(taskId, 'worker-1'),
      store.stopTeamWorker(taskId, 'worker-2'),
      store.stopAllTeamWorkers(taskId),
    ];
    expect(stopWorker.mock.calls.map(([input]) => input.agentId)).toEqual(['worker-1', 'worker-2']);
    expect(stopAll).toHaveBeenCalledOnce();
    expect(useAppStore.getState().teamStopping).toEqual({
      'worker-1': true,
      'worker-2': true,
      [taskId]: true,
    });
    release();
    await Promise.all(all);
    expect(useAppStore.getState().teamStopping).toEqual({});
  });

  // issue #962: a Team whose Leader has not hired anyone yet is stopped through the same path.
  describe('with no Workers hired yet', () => {
    const queued = [{ ordinal: 1, text: 'next request' }];

    beforeEach(() => {
      useAppStore.setState({
        selectedTaskId: taskId,
        teamByTask: {
          [taskId]: { team: { id: 'team-1', state: 'active' }, workers: [] } as never,
        },
        teamBusyByTask: {},
        queuedByTask: { [taskId]: queued },
      });
    });

    it('does not wait for the Leader cancel, sends one stop for repeated presses and leaves the queue alone', async () => {
      let resolveCancel!: () => void;
      const cancel = vi.fn().mockReturnValue(
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
      );
      const stopAll = vi.fn().mockResolvedValue({ team: { id: 'team-1' }, workers: [] });
      vi.stubGlobal('window', {
        sprintCoder: { turns: { cancel }, teams: { stopAll } },
      });

      const first = useAppStore.getState().stopAllTeamWorkers(taskId);
      const second = useAppStore.getState().stopAllTeamWorkers(taskId);
      expect(useAppStore.getState().turnByTask[taskId]?.status).toBe('canceling');
      expect(cancel).toHaveBeenCalledExactlyOnceWith({
        taskId,
        turnId: 'turn-1',
        startNextQueued: false,
      });
      expect(stopAll).toHaveBeenCalledOnce();

      resolveCancel();
      await Promise.all([first, second]);

      expect(stopAll).toHaveBeenCalledOnce();
      expect(useAppStore.getState().queuedByTask[taskId]).toBe(queued);
      expect(useAppStore.getState().error).toBeNull();
      expect(useAppStore.getState().teamStopping).toEqual({});
    });
  });
});
