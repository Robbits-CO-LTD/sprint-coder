import { settingsProposalViewSchema, type SettingsProposalDecision } from '@sprint-coder/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsProposalService, type PreparedSettingsChange } from './settings-proposal-service';

const taskId = 'task-fixture';
const turnId = 'turn-fixture';
const proposalInput = {
  taskId,
  turnId,
  action: 'check_github_login',
  initialTarget: 'Select a target',
  isCurrent: () => true,
} as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('SettingsProposalService', () => {
  const publish = vi.fn((view: unknown) => settingsProposalViewSchema.parse(view));
  let service: SettingsProposalService;

  beforeEach(() => {
    vi.useFakeTimers();
    publish.mockClear();
    service = new SettingsProposalService(publish);
  });

  afterEach(() => {
    service.dispose();
    vi.useRealTimers();
  });

  function decision(kind: SettingsProposalDecision['decision']): SettingsProposalDecision {
    const current = service.view(taskId);
    if (current === null) throw new Error('Expected a proposal');
    return { taskId, id: current.id, revision: current.revision, decision: kind };
  }

  it('shows the selected target before approval and applies once for the current card', async () => {
    const apply = vi.fn(() => 'github_login_present' as const);
    const select = vi.fn(async () => ({ target: 'github.com', details: 'Read only', apply }));
    const outcome = service.offer({ ...proposalInput, select });
    expect(select).not.toHaveBeenCalled();
    const initial = decision('select');
    await service.decide({ ...initial, decision: 'approve' });
    await service.decide({ ...initial, taskId: 'different-task' });
    expect(select).not.toHaveBeenCalled();

    await service.decide(initial);
    await service.decide(initial);
    expect(select).toHaveBeenCalledOnce();
    expect(service.view(taskId)).toMatchObject({
      phase: 'approval',
      target: 'github.com',
      details: 'Read only',
    });
    await service.decide({ ...initial, decision: 'approve' });
    const approval = decision('approve');
    await service.decide({ ...approval, taskId: 'different-task' });
    expect(apply).not.toHaveBeenCalled();

    await Promise.all([service.decide(approval), service.decide(approval)]);
    await expect(outcome).resolves.toBe('github_login_present');
    expect(apply).toHaveBeenCalledOnce();
    expect(service.view(taskId)).toMatchObject({
      phase: 'finished',
      target: '',
      outcome: 'github_login_present',
    });
    expect(service.view(taskId)).not.toHaveProperty('details');
    await service.decide(decision('approve'));
    expect(apply).toHaveBeenCalledOnce();
    expect(
      publish.mock.calls.map(([view]) => settingsProposalViewSchema.parse(view).phase),
    ).toEqual(['selection', 'picking', 'approval', 'applying', 'finished']);
  });

  it('ignores a picker result arriving after the owning Turn aborts', async () => {
    const picker = deferred<PreparedSettingsChange>();
    const apply = vi.fn(() => 'github_login_present' as const);
    const controller = new AbortController();
    const select = vi.fn(() => picker.promise);
    const outcome = service.offer({ ...proposalInput, select, signal: controller.signal });
    const selection = service.decide(decision('select'));
    expect(service.view(taskId)?.phase).toBe('picking');
    controller.abort();
    await expect(outcome).resolves.toBe('canceled');
    picker.resolve({ target: 'late draft', apply });
    await selection;
    expect(service.view(taskId)).toMatchObject({
      phase: 'finished',
      outcome: 'canceled',
      target: '',
    });
    expect(
      publish.mock.calls.map(([view]) => settingsProposalViewSchema.parse(view).phase),
    ).toEqual(['selection', 'picking', 'finished']);
    expect(apply).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'expired', expected: 'expired' },
    { reason: 'declined', expected: 'declined' },
    { reason: 'changed', expected: 'stale' },
  ] as const)('does not apply an approval that is $reason', async ({ reason, expected }) => {
    let current = true;
    const apply = vi.fn(() => 'github_login_present' as const);
    const outcome = service.offer({
      ...proposalInput,
      isCurrent: () => current,
      prepared: { target: 'github.com', apply },
    });
    const approval = decision('approve');
    if (reason === 'expired') await vi.advanceTimersByTimeAsync(180_000);
    else if (reason === 'declined') await service.decide({ ...approval, decision: 'decline' });
    else current = false;
    await service.decide(approval);
    await expect(outcome).resolves.toBe(expected);
    expect(apply).not.toHaveBeenCalled();
    expect(service.view(taskId)).toMatchObject({ phase: 'finished', outcome: expected });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(service.view(taskId)).toBeNull();
  });

  it('keeps an in-flight apply single and reports its committed result after cancellation', async () => {
    const controller = new AbortController();
    const receipt = deferred<'github_login_present'>();
    const apply = vi.fn<PreparedSettingsChange['apply']>(({ assertCurrent }) => {
      assertCurrent();
      return receipt.promise;
    });
    const offer = () =>
      service.offer({
        ...proposalInput,
        signal: controller.signal,
        prepared: { target: 'github.com', apply },
      });
    const outcome = offer();
    const approval = decision('approve');
    const applying = service.decide(approval);
    expect(service.view(taskId)?.phase).toBe('applying');
    await expect(offer()).resolves.toBe('busy');
    await service.decide(approval);
    await service.decide(decision('decline'));
    controller.abort();
    expect(apply.mock.calls[0]?.[0].signal.aborted).toBe(true);
    expect(service.view(taskId)?.phase).toBe('applying');

    receipt.resolve('github_login_present');
    await applying;
    await expect(outcome).resolves.toBe('github_login_present');
    expect(apply).toHaveBeenCalledOnce();
    expect(service.view(taskId)).toMatchObject({
      phase: 'finished',
      outcome: 'github_login_present',
    });
  });

  it('rejects a pre-commit apply after the current proposal is canceled', async () => {
    const controller = new AbortController();
    const ready = deferred<void>();
    const commit = vi.fn();
    const outcome = service.offer({
      ...proposalInput,
      signal: controller.signal,
      prepared: {
        target: 'github.com',
        apply: async ({ assertCurrent }) => {
          await ready.promise;
          assertCurrent();
          commit();
          return 'github_login_present' as const;
        },
      },
    });
    const applying = service.decide(decision('approve'));
    controller.abort();
    ready.resolve(undefined);
    await applying;
    await expect(outcome).resolves.toBe('stale');
    expect(commit).not.toHaveBeenCalled();
  });

  describe('finished results', () => {
    async function finishedProposal() {
      const cleared = vi.fn();
      service.dispose();
      service = new SettingsProposalService(publish, cleared);
      const outcome = service.offer({
        ...proposalInput,
        prepared: { target: 'github.com', apply: () => 'github_login_present' },
      });
      await service.decide(decision('approve'));
      await expect(outcome).resolves.toBe('github_login_present');
      const view = service.view(taskId)!;
      expect(view.phase).toBe('finished');
      return { cleared, view };
    }

    it('closes only the exact revision the user saw and tells the window', async () => {
      const { cleared, view } = await finishedProposal();
      service.dismiss({ taskId, id: view.id, revision: view.revision - 1 });
      service.dismiss({ taskId, id: 'other-proposal', revision: view.revision });
      service.dismiss({ taskId: 'other-task', id: view.id, revision: view.revision });
      expect(service.view(taskId)).toEqual(view);
      expect(cleared).not.toHaveBeenCalled();

      service.dismiss({ taskId, id: view.id, revision: view.revision });
      expect(service.view(taskId)).toBeNull();
      expect(cleared).toHaveBeenCalledExactlyOnceWith({ taskId, id: view.id });
    });

    it('tells the window when a kept result expires', async () => {
      const { cleared, view } = await finishedProposal();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(service.view(taskId)).toBeNull();
      expect(cleared).toHaveBeenCalledExactlyOnceWith({ taskId, id: view.id });
    });

    it('clears the previous result when the next Turn starts but leaves an open proposal', async () => {
      const { cleared, view } = await finishedProposal();
      service.clearFinished(taskId);
      expect(service.view(taskId)).toBeNull();
      expect(cleared).toHaveBeenCalledExactlyOnceWith({ taskId, id: view.id });

      void service.offer({ ...proposalInput, select: async () => null });
      const open = service.view(taskId)!;
      service.clearFinished(taskId);
      expect(service.view(taskId)).toEqual(open);
      expect(cleared).toHaveBeenCalledOnce();
    });
  });
});
