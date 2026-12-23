import type { NormalizedProviderUsage } from '@sprint-coder/contracts';
import { secureLogger } from './secure-logger';
import type { PersistenceClient } from './persistence';
import type { WorkerActivityEvent } from './team-coordinator';

/** How long an observed amount may stay unsaved, and so what a crash can lose. */
export const WORKER_USAGE_SAVE_INTERVAL_MS = 30_000;

/**
 * What a Worker run was seen to use so far: cumulative for the one `execute` call that reports it.
 * A Team that is limited by what it used is judged by it (`TeamExecutionBudgetScope`). It is never a
 * sign of progress. A missing amount is unknown, never 0.
 */
export type WorkerObservedUsage = Omit<Extract<WorkerActivityEvent, { type: 'usage' }>, 'type'>;

export function mergeProviderUsage(
  current: NormalizedProviderUsage | undefined,
  next: NormalizedProviderUsage,
): NormalizedProviderUsage {
  if (current === undefined) return next;
  return {
    inputTokens: addNullable(current.inputTokens, next.inputTokens),
    outputTokens: addNullable(current.outputTokens, next.outputTokens),
    cacheReadTokens: addNullable(current.cacheReadTokens, next.cacheReadTokens),
    cacheWriteTokens: addNullable(current.cacheWriteTokens, next.cacheWriteTokens),
    reasoningTokens: addNullable(current.reasoningTokens, next.reasoningTokens),
    providerCost:
      current.providerCost !== null &&
      next.providerCost !== null &&
      current.providerCost.currency === next.providerCost.currency
        ? {
            amount: current.providerCost.amount + next.providerCost.amount,
            currency: current.providerCost.currency,
          }
        : (current.providerCost ?? next.providerCost),
    source:
      current.source === 'unknown'
        ? next.source
        : next.source === 'unknown' || current.source === next.source
          ? current.source
          : 'runtime_observed',
  };
}

/**
 * The one place that gives an API's amounts the meaning the CLIs' already have: input without what was
 * read back from the cache. Anthropic reports it that way; the others count cached input inside the
 * input. Gemini also leaves its thinking out of the output.
 */
export function providerUsageLikeCli(
  usage: NormalizedProviderUsage,
  providerId: string,
): NormalizedProviderUsage {
  if (providerId === 'anthropic') return usage;
  return {
    ...usage,
    inputTokens:
      usage.inputTokens === null
        ? null
        : Math.max(0, usage.inputTokens - (usage.cacheReadTokens ?? 0)),
    outputTokens:
      providerId === 'google' && usage.outputTokens !== null
        ? usage.outputTokens + (usage.reasoningTokens ?? 0)
        : usage.outputTokens,
  };
}

/** A sum too large to be exact is unknown: the record's schema refuses it, which fails the Worker. */
function addNullable(left: number | null, right: number | null): number | null {
  if (left === null && right === null) return null;
  const sum = (left ?? 0) + (right ?? 0);
  return Number.isSafeInteger(sum) ? sum : null;
}

/** Adds up the CLI Turns of one `execute` call, whose own totals each start again from nothing. */
export class WorkerUsageTally {
  private earlier: NormalizedProviderUsage | undefined;
  private turn: NormalizedProviderUsage | undefined;
  private toolCalls = 0;

  constructor(private readonly report: ((event: WorkerActivityEvent) => void) | undefined) {}

  turnStarted(): void {
    this.earlier = this.total();
    this.turn = undefined;
    this.send();
  }

  turnUsage(cumulative: NormalizedProviderUsage): void {
    this.turn = cumulative;
    this.send();
  }

  toolCall(): void {
    this.toolCalls += 1;
    this.send();
  }

  private total(): NormalizedProviderUsage | undefined {
    return this.turn === undefined ? this.earlier : mergeProviderUsage(this.earlier, this.turn);
  }

  private send(): void {
    const providerUsage = this.total();
    this.report?.({
      type: 'usage',
      toolCalls: this.toolCalls,
      ...(providerUsage === undefined ? {} : { providerUsage }),
    });
  }
}

/**
 * Saves what an Attempt used: at most once per interval while it runs, and once when it ends, so a
 * failed, stopped or crashed run keeps what was known. Main also saves when the app quits, where the
 * end of a run may come only after the database closed. An Attempt that waits out a rate limit runs
 * again under the same row, so its earlier amounts are added. Nothing here throws: a record that
 * cannot be kept must not fail the Worker.
 */
export class TeamAttemptUsageRecorder {
  private readonly earlier: Readonly<{
    providerUsage: NormalizedProviderUsage | null;
    toolCallCount: number | null;
  }>;
  private observed: WorkerObservedUsage | undefined;
  private timer: NodeJS.Timeout | undefined;
  private finished = false;

  constructor(
    private readonly persistence: Pick<
      PersistenceClient,
      'getTeamAttempt' | 'recordTeamAttemptUsage'
    >,
    private readonly attemptId: string,
  ) {
    let earlier: TeamAttemptUsageRecorder['earlier'] = { providerUsage: null, toolCallCount: null };
    try {
      earlier = persistence.getTeamAttempt(attemptId);
    } catch (error) {
      this.skipped(error);
    }
    this.earlier = earlier;
  }

  observe(usage: WorkerObservedUsage): void {
    if (this.finished) return;
    this.observed = usage;
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.save();
    }, WORKER_USAGE_SAVE_INTERVAL_MS);
    this.timer.unref?.();
  }

  /** The Attempt's tokens so far, or undefined while none were reported in this run. */
  providerUsage(): NormalizedProviderUsage | undefined {
    const observed = this.observed?.providerUsage;
    return observed === undefined
      ? undefined
      : mergeProviderUsage(this.earlier.providerUsage ?? undefined, observed);
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.timer);
    this.save();
  }

  /** Saves the amounts so far now; the run may go on. */
  save(): void {
    if (this.observed === undefined) return;
    try {
      this.persistence.recordTeamAttemptUsage(this.attemptId, {
        providerUsage: this.providerUsage() ?? null,
        toolCallCount: (this.earlier.toolCallCount ?? 0) + this.observed.toolCalls,
      });
    } catch (error) {
      this.skipped(error);
    }
  }

  private skipped(error: unknown): void {
    secureLogger.warn('Team attempt usage was not recorded', {
      attemptId: this.attemptId,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}
