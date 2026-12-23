import { limitTokens, teamLimitRule, type TeamLimitAmounts } from '@sprint-coder/domain';
import type { PersistenceClient } from './persistence';
import { secureLogger } from './secure-logger';
import { WORKER_USAGE_SAVE_INTERVAL_MS, type WorkerObservedUsage } from './worker-usage';

export const TEAM_EXECUTION_ESTIMATE = Object.freeze({
  costCents: 100,
  tokens: 20_000,
  timeMs: 60_000,
  toolCalls: 10,
});

export type TeamExecutionUsage = Readonly<
  Partial<Record<keyof typeof TEAM_EXECUTION_ESTIMATE, number>>
>;

export type TeamExecutionBudgetScope = Readonly<{
  purpose: string;
  /** 担当が使ったと分かった量（この実行の最初からの合計）。 */
  observe(usage: WorkerObservedUsage): void;
  /** ここまでの量。確定した後は、保存した方で数えるので `null`。 */
  live(): TeamLimitAmounts | null;
  /** AI の量が、まだ何も分からないか。 */
  unknown(): boolean;
  /** ここまでの量を今保存する。落ちても、次の起動でこの量に確定する。 */
  save(): void;
  settle(usage?: TeamExecutionUsage): void;
  /**
   * 実行が終わらなかった。分かった量があれば確定し、無ければ予約を戻す。担当の後始末の途中で呼ばれるので、
   * 例外は投げず、書けなければ後でもう一度書く。
   */
  release(): void;
}>;

type BudgetPersistence = Pick<
  PersistenceClient,
  'reserveTeamBudget' | 'settleTeamBudget' | 'releaseTeamBudget' | 'saveTeamBudgetUsage' | 'getTeam'
>;

const RELEASE_RETRY_LIMIT = 10;

/** One invocation owns one reservation set, even when a resumed invocation reuses its purpose. */
export function reserveTeamExecutionBudget(
  persistence: BudgetPersistence,
  input: { teamId: string; workerId: string; purpose: string; now(): string },
): TeamExecutionBudgetScope {
  const entries = Object.entries(TEAM_EXECUTION_ESTIMATE).map(([kind, amount]) => ({
    kind: kind as keyof typeof TEAM_EXECUTION_ESTIMATE,
    amount,
  }));
  const startedAt = input.now();
  const reservations = persistence.reserveTeamBudget({
    teamId: input.teamId,
    entries: [
      ...entries.map((entry) => ({ ...entry, scope: 'team' as const })),
      ...entries.map((entry) => ({ ...entry, scope: 'worker' as const, agentId: input.workerId })),
    ],
    purpose: input.purpose,
    now: startedAt,
  });
  const reservationIds = reservations.map(({ id }) => id);
  let state: 'reserved' | 'settled' | 'released' = 'reserved';
  let observed: WorkerObservedUsage | undefined;
  let timer: NodeJS.Timeout | undefined;

  // 途中で数え方が変わることがあるので、使う時に読む。前の数え方の Team は、前の量のまま確定する。
  const countsRealUsage = (): boolean =>
    teamLimitRule(persistence.getTeam(input.teamId).budget) === 2;
  const used = (usage?: TeamExecutionUsage): Required<TeamExecutionUsage> => {
    const provider = observed?.providerUsage;
    const cost = provider?.providerCost;
    return {
      tokens: provider === undefined ? 0 : (limitTokens(provider) ?? 0),
      toolCalls: observed?.toolCalls ?? usage?.toolCalls ?? 0,
      costCents: usage?.costCents ?? (cost?.currency === 'USD' ? Math.round(cost.amount * 100) : 0),
      timeMs: usage?.timeMs ?? Math.max(0, Date.parse(input.now()) - Date.parse(startedAt)),
    };
  };
  const perReservation = (usage: TeamExecutionUsage): Record<string, number> => {
    const amounts: Record<string, number> = {};
    for (const reservation of reservations) {
      const value = usage[reservation.kind as keyof TeamExecutionUsage];
      if (typeof value === 'number') amounts[reservation.id] = value;
    }
    return amounts;
  };
  const settle = (usage: TeamExecutionUsage): void => {
    // Persistence settles the entire set atomically; a rejected transaction leaves this scope usable.
    persistence.settleTeamBudget({
      reservationIds,
      actuals: perReservation(usage),
      now: input.now(),
    });
    state = 'settled';
    clearTimeout(timer);
  };
  const save = (): void => {
    if (state !== 'reserved' || observed === undefined) return;
    try {
      if (countsRealUsage()) persistence.saveTeamBudgetUsage(perReservation(used()));
    } catch (error) {
      // 保存できなくても担当は止めない。終わった時に確定する。
      secureLogger.warn('Team usage was not saved', {
        teamId: input.teamId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  };
  let releaseRetries = 0;
  const release = (): void => {
    if (state !== 'reserved') return;
    try {
      if (observed !== undefined && countsRealUsage()) {
        settle(used());
        return;
      }
      persistence.releaseTeamBudget({ reservationIds, now: input.now() });
      state = 'released';
      clearTimeout(timer);
    } catch (error) {
      secureLogger.warn('Team budget was not released', {
        teamId: input.teamId,
        error: error instanceof Error ? error.name : 'unknown',
      });
      clearTimeout(timer);
      // 残った予約は、次にアプリを起動した時に確定される。
      if ((releaseRetries += 1) > RELEASE_RETRY_LIMIT) return;
      timer = setTimeout(release, WORKER_USAGE_SAVE_INTERVAL_MS);
      timer.unref?.();
    }
  };

  return Object.freeze({
    purpose: input.purpose,
    observe(usage: WorkerObservedUsage): void {
      if (state !== 'reserved') return;
      observed = usage;
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        save();
      }, WORKER_USAGE_SAVE_INTERVAL_MS);
      timer.unref?.();
    },
    live: () => (state === 'reserved' ? used() : null),
    unknown: () => state === 'reserved' && observed?.providerUsage === undefined,
    save,
    settle(usage?: TeamExecutionUsage): void {
      if (state !== 'reserved') throw new Error(`Team execution budget is already ${state}`);
      settle(countsRealUsage() ? used(usage) : (usage ?? {}));
    },
    release,
  });
}
