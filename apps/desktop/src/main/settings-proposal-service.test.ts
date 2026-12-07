import { settingsProposalViewSchema, type SettingsProposalDecision } from '@sprint-coder/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsProposalService, type PreparedSettingsChange } from './settings-proposal-service';

const taskId = 'task-fixture';
const turnId = 'turn-fixture';
const proposalInput = {
  taskId,
  turnId,
  action: 'add_reference_folder',
  initialTarget: 'Select a folder',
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

  it('shows the selected folder before approval and applies once for the current card', async () => {
    const apply = vi.fn(() => 'reference_added' as const);
    const select = vi.fn(async () => ({ target: 'fixture folder', details: 'Read only', apply }));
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
      target: 'fixture folder',
      details: 'Read only',
    });
    await service.decide({ ...initial, decision: 'approve' });
    const approval = decision('approve');
    await service.decide({ ...approval, taskId: 'different-task' });
    expect(apply).not.toHaveBeenCalled();

    await Promise.all([service.decide(approval), service.decide(approval)]);
    await expect(outcome).resolves.toBe('reference_added');
    expect(apply).toHaveBeenCalledOnce();
    expect(service.view(taskId)).toMatchObject({
      phase: 'finished',
      target: '',
      outcome: 'reference_added',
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
    const apply = vi.fn(() => 'reference_added' as const);
    const controller = new AbortController();
    const select = vi.fn(() => picker.promise);
    const outcome = service.offer({ ...proposalInput, select, signal: controller.signal });
    const selection = service.decide(decision('select'));
    expect(service.view(taskId)?.phase).toBe('picking');
    controller.abort();
    await expect(outcome).resolves.toBe('canceled');
    picker.resolve({ target: 'late folder', apply });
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
    const apply = vi.fn(() => 'reference_added' as const);
    const outcome = service.offer({
      ...proposalInput,
      isCurrent: () => current,
      prepared: { target: 'fixture folder', apply },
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
    const receipt = deferred<'reference_added'>();
    const apply = vi.fn<PreparedSettingsChange['apply']>(({ assertCurrent }) => {
      assertCurrent();
      return receipt.promise;
    });
    const offer = () =>
      service.offer({
        ...proposalInput,
        signal: controller.signal,
        prepared: { target: 'fixture folder', apply },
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

    receipt.resolve('reference_added');
    await applying;
    await expect(outcome).resolves.toBe('reference_added');
    expect(apply).toHaveBeenCalledOnce();
    expect(service.view(taskId)).toMatchObject({ phase: 'finished', outcome: 'reference_added' });
  });

  it('rejects a pre-commit apply after the current proposal is canceled', async () => {
    const controller = new AbortController();
    const ready = deferred<void>();
    const commit = vi.fn();
    const outcome = service.offer({
      ...proposalInput,
      signal: controller.signal,
      prepared: {
        target: 'fixture folder',
        apply: async ({ assertCurrent }) => {
          await ready.promise;
          assertCurrent();
          commit();
          return 'reference_added' as const;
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
});
