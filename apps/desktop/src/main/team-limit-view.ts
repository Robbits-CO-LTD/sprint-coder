import {
  baseTeamLimit,
  excludedTeamUsage,
  raisedTeamLimit,
  teamLimitKinds,
  teamLimitRule,
  type TeamLimitAmounts,
  type TeamLimitKind,
} from '@sprint-coder/domain';

/** 1 つの Team の上限と、終わった分の量。`settled` の鍵は、予約の `purpose`（作業 1 件ごとに同じ）。 */
export type TeamLimitRecord = Readonly<{
  budget: Readonly<Record<string, unknown>>;
  bounded: boolean;
  concurrency: number;
  settled: ReadonlyMap<string, TeamLimitAmounts>;
}>;

/**
 * Team の合計の上限のために、新しい作業を始められない理由。`estimate` は、動いている作業の見積りで埋まって
 * いるだけで、それが終われば始められる（前の数え方だけ）。
 */
export type TeamLimitHold = 'reached' | 'estimate' | null;

export type TeamLimitLevel = Readonly<{ base: number; limit: number; used: number }>;

export const NO_TEAM_USAGE: TeamLimitAmounts = { tokens: 0, toolCalls: 0, costCents: 0 };

export function teamExecutionPurpose(executionId: string): string {
  return `team-execution:${executionId}`;
}

export function addTeamUsage(left: TeamLimitAmounts, right: TeamLimitAmounts): TeamLimitAmounts {
  return {
    tokens: left.tokens + right.tokens,
    toolCalls: left.toolCalls + right.toolCalls,
    costCents: left.costCents + right.costCents,
  };
}

export function perTeamLimitKind(amount: (kind: TeamLimitKind) => number): TeamLimitAmounts {
  return {
    tokens: amount('tokens'),
    toolCalls: amount('toolCalls'),
    costCents: amount('costCents'),
  };
}

/** 保存した量に、動いている担当の `live` を足して、上限と比べる。どの判定も、ここの数字だけを使う。 */
export class TeamLimitView {
  readonly rule: 1 | 2;
  /** 使った量で止める Team か。前の数え方の Team と、上限を決めない Team は、途中では止めない。 */
  readonly enforced: boolean;
  private readonly total: TeamLimitAmounts;

  constructor(
    readonly record: TeamLimitRecord,
    private readonly live: ReadonlyMap<string, TeamLimitAmounts> = new Map(),
  ) {
    this.rule = teamLimitRule(record.budget);
    this.enforced = this.rule === 2 && record.bounded;
    this.total = [...record.settled.values(), ...live.values()].reduce(addTeamUsage, NO_TEAM_USAGE);
  }

  /** `purpose` が `null` なら Team の合計。 */
  level(purpose: string | null, kind: TeamLimitKind): TeamLimitLevel {
    const { budget, concurrency } = this.record;
    const base = baseTeamLimit(budget, purpose === null ? 'team' : 'work', kind, concurrency);
    return {
      base,
      limit: base + raisedTeamLimit(budget, purpose, kind),
      used: Math.max(0, this.usedBy(purpose)[kind] - excludedTeamUsage(budget, purpose, kind)),
    };
  }

  /** 差し引く前の、これまでの全部の量。 */
  usedBy(purpose: string | null): TeamLimitAmounts {
    return purpose === null
      ? this.total
      : addTeamUsage(
          this.record.settled.get(purpose) ?? NO_TEAM_USAGE,
          this.live.get(purpose) ?? NO_TEAM_USAGE,
        );
  }

  over(purpose: string | null): readonly TeamLimitKind[] {
    return teamLimitKinds.filter((kind) => {
      const { limit, used } = this.level(purpose, kind);
      return used >= limit;
    });
  }

  /** 今、上限で止める種類。無ければ `null`。 */
  reached(purpose: string | null): TeamLimitKind | null {
    return this.enforced ? (this.over(purpose)[0] ?? null) : null;
  }
}
