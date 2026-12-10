import { randomUUID } from 'node:crypto';
import type {
  SettingsProposalChoice,
  SettingsProposalCleared,
  SettingsProposalDismiss,
  SettingsProposalDecision,
  SettingsProposalInput,
  SettingsProposalOutcome,
  SettingsProposalView,
  SkillDraftFile,
} from '@sprint-coder/contracts';

type ProposalControl = Readonly<{
  signal: AbortSignal;
  assertCurrent: () => void;
}>;

export type PreparedSettingsChange = Readonly<{
  target: string;
  details?: string;
  files?: readonly SkillDraftFile[];
  apply: (control: ProposalControl) => Promise<SettingsProposalOutcome> | SettingsProposalOutcome;
}>;

type ProposalRequest = Readonly<{
  taskId: string;
  turnId: string;
  action: SettingsProposalInput['action'];
  initialTarget: string;
  projectLabel?: string;
  signal?: AbortSignal;
  isCurrent: () => boolean;
}> &
  (
    | { prepared: PreparedSettingsChange }
    | {
        choices?: readonly SettingsProposalChoice[];
        select: (
          control: ProposalControl,
          choiceId?: string,
        ) => Promise<PreparedSettingsChange | null>;
      }
  );

type ActiveProposal = {
  request: ProposalRequest;
  view: SettingsProposalView;
  prepared: PreparedSettingsChange | null;
  deadline: number;
  signal: AbortController;
  expire: NodeJS.Timeout;
  removeAbort: () => void;
  resolve: (outcome: SettingsProposalOutcome) => void;
};

const proposalLifetimeMs = 180_000;
const retainedResultMs = 180_000;

export class SettingsProposalStaleError extends Error {}

export class SettingsProposalService {
  private readonly active = new Map<string, ActiveProposal>();
  private readonly finished = new Map<
    string,
    { view: SettingsProposalView; timer: NodeJS.Timeout }
  >();

  constructor(
    private readonly publish: (view: SettingsProposalView) => void,
    private readonly cleared: (cleared: SettingsProposalCleared) => void = () => undefined,
  ) {}

  /** The user closed a finished result. Only the exact revision they saw is removed. */
  dismiss(input: SettingsProposalDismiss): void {
    const result = this.finished.get(input.taskId)?.view;
    if (result?.id !== input.id || result.revision !== input.revision) return;
    this.clearResult(input.taskId);
  }

  /** A new Turn makes the previous result old news; an open proposal is left alone. */
  clearFinished(taskId: string): void {
    this.clearResult(taskId);
  }

  view(taskId: string): SettingsProposalView | null {
    return this.active.get(taskId)?.view ?? this.finished.get(taskId)?.view ?? null;
  }

  offer(request: ProposalRequest): Promise<SettingsProposalOutcome> {
    if (!request.isCurrent() || request.signal?.aborted) return Promise.resolve('stale');
    if (this.active.has(request.taskId)) return Promise.resolve('busy');
    this.clearResult(request.taskId);
    return new Promise((resolve) => {
      const cancel = () => this.cancel(request.taskId, request.turnId);
      const proposal: ActiveProposal = {
        request,
        view: {
          id: randomUUID(),
          taskId: request.taskId,
          turnId: request.turnId,
          action: request.action,
          revision: 1,
          phase: 'prepared' in request ? 'approval' : 'selection',
          target: 'prepared' in request ? request.prepared.target : request.initialTarget,
          ...(request.projectLabel === undefined ? {} : { projectLabel: request.projectLabel }),
          ...('prepared' in request && request.prepared.details !== undefined
            ? { details: request.prepared.details }
            : {}),
          ...('prepared' in request && request.prepared.files !== undefined
            ? { files: [...request.prepared.files] }
            : {}),
          ...('select' in request && request.choices !== undefined
            ? { choices: [...request.choices] }
            : {}),
        },
        prepared: 'prepared' in request ? request.prepared : null,
        deadline: Date.now() + proposalLifetimeMs,
        signal: new AbortController(),
        expire: setTimeout(() => this.endWaiting(request.taskId, 'expired'), proposalLifetimeMs),
        removeAbort: () => request.signal?.removeEventListener('abort', cancel),
        resolve,
      };
      proposal.expire.unref();
      this.active.set(request.taskId, proposal);
      request.signal?.addEventListener('abort', cancel, { once: true });
      this.publish(proposal.view);
    });
  }

  async decide(command: SettingsProposalDecision): Promise<void> {
    const proposal = this.active.get(command.taskId);
    if (!proposal || proposal.view.id !== command.id || proposal.view.revision !== command.revision)
      return;
    if (proposal.view.phase === 'applying') return;
    if (command.decision !== 'select' && command.choiceId !== undefined) return;
    if (!this.isCurrent(proposal)) {
      this.endWaiting(command.taskId, 'stale');
      return;
    }
    if (command.decision === 'decline') {
      this.endWaiting(command.taskId, 'declined');
    } else if (command.decision === 'select' && proposal.view.phase === 'selection') {
      const choices = proposal.view.choices;
      if (
        choices === undefined
          ? command.choiceId !== undefined
          : !choices.some(
              ({ id, requiresConversion }) => id === command.choiceId && !requiresConversion,
            )
      )
        return;
      await this.pick(proposal, command.choiceId);
    } else if (command.decision === 'approve' && proposal.view.phase === 'approval') {
      await this.apply(proposal);
    }
  }

  cancel(taskId: string, turnId: string): void {
    if (this.active.get(taskId)?.view.turnId === turnId) this.endWaiting(taskId, 'canceled');
  }

  dispose(): void {
    for (const taskId of this.active.keys()) this.endWaiting(taskId, 'canceled');
    for (const taskId of this.finished.keys()) this.clearResult(taskId, false);
  }

  private isCurrent(proposal: ActiveProposal): boolean {
    return (
      this.active.get(proposal.view.taskId) === proposal &&
      !proposal.signal.signal.aborted &&
      Date.now() < proposal.deadline &&
      proposal.request.isCurrent()
    );
  }

  private control(proposal: ActiveProposal): ProposalControl {
    return {
      signal: proposal.signal.signal,
      assertCurrent: () => {
        if (!this.isCurrent(proposal)) throw new SettingsProposalStaleError();
      },
    };
  }

  private async pick(proposal: ActiveProposal, choiceId?: string): Promise<void> {
    if (!('select' in proposal.request)) return;
    this.update(proposal, { phase: 'picking' });
    const control = this.control(proposal);
    try {
      const prepared = await proposal.request.select(control, choiceId);
      control.assertCurrent();
      if (prepared === null) {
        this.finish(proposal, 'canceled');
        return;
      }
      proposal.prepared = prepared;
      const { choices: _choices, ...selectedView } = proposal.view;
      proposal.view = selectedView;
      this.update(proposal, {
        phase: 'approval',
        target: prepared.target,
        ...(prepared.details === undefined ? {} : { details: prepared.details }),
        ...(prepared.files === undefined ? {} : { files: [...prepared.files] }),
      });
    } catch (error) {
      this.finish(proposal, error instanceof SettingsProposalStaleError ? 'stale' : 'failed');
    }
  }

  private async apply(proposal: ActiveProposal): Promise<void> {
    if (proposal.prepared === null) return;
    this.update(proposal, { phase: 'applying' });
    const control = this.control(proposal);
    try {
      control.assertCurrent();
      this.finish(proposal, await proposal.prepared.apply(control));
    } catch (error) {
      this.finish(proposal, error instanceof SettingsProposalStaleError ? 'stale' : 'unknown');
    }
  }

  private endWaiting(taskId: string, outcome: SettingsProposalOutcome): void {
    const proposal = this.active.get(taskId);
    if (!proposal) return;
    proposal.signal.abort();
    if (proposal.view.phase !== 'applying') this.finish(proposal, outcome);
  }

  private update(proposal: ActiveProposal, fields: Partial<SettingsProposalView>): void {
    proposal.view = { ...proposal.view, ...fields, revision: proposal.view.revision + 1 };
    this.publish(proposal.view);
  }

  private finish(proposal: ActiveProposal, outcome: SettingsProposalOutcome): void {
    const { taskId } = proposal.view;
    if (this.active.get(taskId) !== proposal) return;
    this.active.delete(taskId);
    clearTimeout(proposal.expire);
    proposal.removeAbort();
    const timer = setTimeout(() => this.clearResult(taskId), retainedResultMs);
    timer.unref();
    const { details: _details, choices: _choices, files: _files, ...publicView } = proposal.view;
    const view: SettingsProposalView = {
      ...publicView,
      phase: 'finished',
      revision: proposal.view.revision + 1,
      target: '',
      outcome,
    };
    this.finished.set(taskId, { view, timer });
    proposal.resolve(outcome);
    this.publish(view);
  }

  private clearResult(taskId: string, notify = true): void {
    const previous = this.finished.get(taskId);
    if (!previous) return;
    clearTimeout(previous.timer);
    this.finished.delete(taskId);
    if (notify) this.cleared({ taskId, id: previous.view.id });
  }
}
