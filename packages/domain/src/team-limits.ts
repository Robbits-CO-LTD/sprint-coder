import {
  DEFAULT_TEAM_BUDGET_LIMITS,
  effectiveBudgetCap,
  type TeamBudgetLimits,
} from './team-coordination';

/**
 * 使った量で止める上限（rule 2）。`budget_json` に `rule: 2` がある Team だけが使い、無い Team は
 * 前の数え方（`DEFAULT_TEAM_BUDGET_LIMITS`）のまま。時間は記録だけして、止める理由にしない。
 */
export const teamLimitKinds = ['tokens', 'toolCalls', 'costCents'] as const;
export type TeamLimitKind = (typeof teamLimitKinds)[number];
export type TeamLimitAmounts = Readonly<Record<TeamLimitKind, number>>;
export type TeamLimitScope = 'work' | 'team';

/** 新しい Team の上限。数字はここだけで決める。 */
export const DEFAULT_TEAM_LIMITS: Readonly<Record<TeamLimitScope, TeamLimitAmounts>> = {
  /** 作業 1 件（やり直し・再開・指示の変更を含む。計画では 1 工程）。 */
  work: { tokens: 20_000_000, toolCalls: 2_000, costCents: 5_000 },
  /** Team の合計。費用だけは、前と同じように同時の人数で伸びる。 */
  team: { tokens: 200_000_000, toolCalls: 20_000, costCents: 20_000 },
};

/** 同じ操作の繰り返しで止める回数。直近 `window` 回の道具で数え、上限を決めない Team でも効く。 */
export const TEAM_REPEAT_LIMIT = { window: 30, times: 8 } as const;

/** 再利用された入力は、新しい入力の 1/10 として数える。 */
const CACHE_READ_WEIGHT = 10;

/** 上限用の量。入力は、再利用分を除いた値で渡す。どれも分からなければ `null`（0 ではない）。 */
export function limitTokens(usage: {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}): number | null {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage;
  if ([inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].every((n) => n === null))
    return null;
  const total =
    (inputTokens ?? 0) +
    (cacheWriteTokens ?? 0) +
    (outputTokens ?? 0) +
    Math.floor((cacheReadTokens ?? 0) / CACHE_READ_WEIGHT);
  return Math.min(total, Number.MAX_SAFE_INTEGER);
}

/** 上限と、同じ操作の繰り返しで止めた試行の `terminal_reason`。 */
export const teamLimitStopReasons = [
  'limit_work_tokens',
  'limit_work_tool_calls',
  'limit_work_cost',
  'limit_team_tokens',
  'limit_team_tool_calls',
  'limit_team_cost',
  'repeated_operation',
] as const;
export type TeamLimitStopReason = (typeof teamLimitStopReasons)[number];
/** `repeat` は同じ操作の繰り返し。続けても上限は上げない。 */
export type TeamLimitStop = Readonly<{ scope: TeamLimitScope; kind: TeamLimitKind | 'repeat' }>;

const REASON_KIND: Readonly<Record<TeamLimitKind, string>> = {
  tokens: 'tokens',
  toolCalls: 'tool_calls',
  costCents: 'cost',
};

export function teamLimitStopReason(
  scope: TeamLimitScope,
  kind: TeamLimitKind,
): TeamLimitStopReason {
  return `limit_${scope}_${REASON_KIND[kind]}` as TeamLimitStopReason;
}

export function parseTeamLimitStopReason(reason: string | null | undefined): TeamLimitStop | null {
  if (reason === 'repeated_operation') return { scope: 'work', kind: 'repeat' };
  for (const scope of ['work', 'team'] as const)
    for (const kind of teamLimitKinds)
      if (teamLimitStopReason(scope, kind) === reason) return { scope, kind };
  return null;
}

/** 利用者が上げた記録。上げた量の合計は、この記録から出す。`purpose` が無ければ Team の合計。 */
export type TeamLimitRaise = Readonly<{
  at: string;
  purpose: string | null;
  kind: TeamLimitKind;
  from: number;
  to: number;
}>;

/** 数え方を変えた時などに、それまでに使っていて、数えないことにした量。 */
export type TeamLimitExclusion = Readonly<{
  at: string;
  team: TeamLimitAmounts;
  work: Readonly<Record<string, TeamLimitAmounts>>;
}>;

type BudgetJson = Readonly<Record<string, unknown>>;

function amountOf(value: unknown, kind: string, fallback: number): number {
  const amount = record(value)[kind];
  return typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0
    ? amount
    : fallback;
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

export function teamLimitRule(budget: BudgetJson): 1 | 2 {
  return budget['rule'] === 2 ? 2 : 1;
}

export function newTeamBudget(): Record<string, unknown> {
  return {
    rule: 2,
    team: {
      ...DEFAULT_TEAM_LIMITS.team,
      spawnSlots: DEFAULT_TEAM_BUDGET_LIMITS.team.spawnSlots,
    },
    work: { ...DEFAULT_TEAM_LIMITS.work },
  };
}

/** 最初の上限。上げた分は入らない。rule 1 の Team では、前の数え方の上限。 */
export function baseTeamLimit(
  budget: BudgetJson,
  scope: TeamLimitScope,
  kind: TeamLimitKind,
  teamConcurrency: number,
): number {
  const modern = teamLimitRule(budget) === 2;
  const legacyScope = scope === 'work' ? 'worker' : 'team';
  const stored = modern
    ? amountOf(budget[scope], kind, DEFAULT_TEAM_LIMITS[scope][kind])
    : amountOf(budget[legacyScope], kind, DEFAULT_TEAM_BUDGET_LIMITS[legacyScope][kind]);
  if (scope === 'work' || (modern && kind !== 'costCents')) return stored;
  return effectiveBudgetCap({
    scope: 'team',
    kind,
    storedCap: stored,
    teamConcurrency,
    appConcurrency: teamConcurrency,
  });
}

export function teamLimitRaises(budget: BudgetJson): readonly TeamLimitRaise[] {
  const raises = budget['raises'];
  return Array.isArray(raises) ? (raises as TeamLimitRaise[]) : [];
}

export function raisedTeamLimit(
  budget: BudgetJson,
  purpose: string | null,
  kind: TeamLimitKind,
): number {
  return teamLimitRaises(budget)
    .filter((raise) => raise.purpose === purpose && raise.kind === kind)
    .reduce((sum, { from, to }) => sum + (to - from), 0);
}

/** 使った量を超えるまで、最初の上限と同じ量を足す。ふつうは 1 回分。 */
export function nextTeamLimit(base: number, current: number, used: number): number {
  const step = Math.max(1, base);
  return current + step * Math.max(1, Math.floor((used - current) / step) + 1);
}

export function excludedTeamUsage(
  budget: BudgetJson,
  purpose: string | null,
  kind: TeamLimitKind,
): number {
  const excluded = record(budget['excluded']);
  return purpose === null
    ? amountOf(excluded['team'], kind, 0)
    : amountOf(record(excluded['work'])[purpose], kind, 0);
}

/** この時刻より前の作業は、量に数えていない。 */
export function teamUsageCountedFrom(budget: BudgetJson): string | null {
  const at = record(budget['excluded'])['at'];
  return typeof at === 'string' ? at : null;
}

/**
 * 前の数え方の Team を、使った量で止める形に変える。前の既定のままの数字は新しい既定に、利用者が
 * 変えた数字はそのままにする。前の `worker` は、古い版のアプリが読めるように残す。
 */
export function switchedTeamBudget(
  budget: BudgetJson,
  excluded: TeamLimitExclusion,
): Record<string, unknown> {
  const kept = (scope: TeamLimitScope): TeamLimitAmounts => {
    const legacyScope = scope === 'work' ? 'worker' : 'team';
    const defaults: TeamBudgetLimits = DEFAULT_TEAM_BUDGET_LIMITS[legacyScope];
    const pick = (kind: TeamLimitKind): number => {
      const stored = amountOf(budget[legacyScope], kind, defaults[kind]);
      return stored === defaults[kind] ? DEFAULT_TEAM_LIMITS[scope][kind] : stored;
    };
    return {
      tokens: pick('tokens'),
      toolCalls: pick('toolCalls'),
      costCents: pick('costCents'),
    };
  };
  return {
    ...budget,
    rule: 2,
    team: { ...record(budget['team']), ...kept('team') },
    work: kept('work'),
    excluded,
  };
}
