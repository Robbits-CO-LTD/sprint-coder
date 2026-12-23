import { describe, expect, it } from 'vitest';
import { DEFAULT_TEAM_BUDGET_LIMITS } from './team-coordination';
import {
  baseTeamLimit,
  DEFAULT_TEAM_LIMITS,
  excludedTeamUsage,
  limitTokens,
  newTeamBudget,
  nextTeamLimit,
  parseTeamLimitStopReason,
  raisedTeamLimit,
  switchedTeamBudget,
  teamLimitKinds,
  teamLimitRule,
  teamLimitStopReason,
  teamLimitStopReasons,
  teamUsageCountedFrom,
} from './team-limits';

const unknown = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
};
const excluded = {
  at: '2026-12-23T00:00:00.000Z',
  team: { tokens: 9, toolCalls: 8, costCents: 7 },
  work: { one: { tokens: 3, toolCalls: 2, costCents: 1 } },
};

describe('Team の上限', () => {
  it('再利用された入力は 1/10 で数え、全部分からない時は 0 ではなく不明にする', () => {
    expect(
      limitTokens({
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 1_009,
        cacheWriteTokens: 5,
      }),
    ).toBe(225);
    expect(limitTokens(unknown)).toBeNull();
    // 一部だけ分かる時は、少なくともこれだけ。
    expect(limitTokens({ ...unknown, outputTokens: 7 })).toBe(7);
  });

  it('新しい Team の既定', () => {
    const budget = newTeamBudget();
    expect(teamLimitRule(budget)).toBe(2);
    expect(DEFAULT_TEAM_LIMITS).toEqual({
      work: { tokens: 20_000_000, toolCalls: 2_000, costCents: 5_000 },
      team: { tokens: 200_000_000, toolCalls: 20_000, costCents: 20_000 },
    });
    for (const scope of ['work', 'team'] as const)
      for (const kind of teamLimitKinds)
        expect(baseTeamLimit(budget, scope, kind, 1)).toBe(DEFAULT_TEAM_LIMITS[scope][kind]);
    // 人数で伸びるのは費用だけ。
    expect(baseTeamLimit(budget, 'team', 'tokens', 50)).toBe(200_000_000);
    expect(baseTeamLimit(budget, 'team', 'costCents', 50)).toBeGreaterThan(20_000);
  });

  it('印の無い Team は、前の数え方のまま', () => {
    expect(teamLimitRule({})).toBe(1);
    expect(teamLimitRule(DEFAULT_TEAM_BUDGET_LIMITS)).toBe(1);
    expect(teamLimitRule({ rule: '2' })).toBe(1);
  });

  it('切り替えても、利用者が変えた数字は変わらない', () => {
    const before = {
      ...DEFAULT_TEAM_BUDGET_LIMITS,
      team: { ...DEFAULT_TEAM_BUDGET_LIMITS.team, tokens: 123_456 },
      worker: { ...DEFAULT_TEAM_BUDGET_LIMITS.worker, toolCalls: 7 },
    };
    const after = switchedTeamBudget(before, excluded);
    expect(teamLimitRule(after)).toBe(2);
    expect(baseTeamLimit(after, 'team', 'tokens', 1)).toBe(123_456);
    expect(baseTeamLimit(after, 'team', 'toolCalls', 1)).toBe(20_000);
    expect(baseTeamLimit(after, 'work', 'toolCalls', 1)).toBe(7);
    expect(baseTeamLimit(after, 'work', 'tokens', 1)).toBe(20_000_000);
    // 古い版のアプリが読む場所は残る。
    expect(after['worker']).toEqual(before.worker);
    expect(teamUsageCountedFrom(after)).toBe(excluded.at);
    expect(excludedTeamUsage(after, null, 'tokens')).toBe(9);
    expect(excludedTeamUsage(after, 'one', 'toolCalls')).toBe(2);
    expect(excludedTeamUsage(after, 'two', 'toolCalls')).toBe(0);
  });

  it('上げる量は最初の上限と同じで、ふつうは 1 回分', () => {
    expect(nextTeamLimit(100, 100, 100)).toBe(200);
    expect(nextTeamLimit(100, 200, 205)).toBe(300);
    expect(nextTeamLimit(100, 100, 250)).toBe(300);
    const budget = {
      ...newTeamBudget(),
      raises: [
        { at: 'x', purpose: 'one', kind: 'tokens', from: 100, to: 200 },
        { at: 'x', purpose: 'one', kind: 'tokens', from: 200, to: 400 },
        { at: 'x', purpose: null, kind: 'tokens', from: 1, to: 11 },
      ],
    };
    expect(raisedTeamLimit(budget, 'one', 'tokens')).toBe(300);
    expect(raisedTeamLimit(budget, null, 'tokens')).toBe(10);
    expect(raisedTeamLimit(budget, 'two', 'tokens')).toBe(0);
  });

  it('止めた理由から、どの上限かが分かる', () => {
    const all = (['work', 'team'] as const).flatMap((scope) =>
      teamLimitKinds.map((kind) => ({ scope, kind })),
    );
    expect(all.map(({ scope, kind }) => teamLimitStopReason(scope, kind))).toEqual(
      teamLimitStopReasons.filter((reason) => reason !== 'repeated_operation'),
    );
    for (const one of all)
      expect(parseTeamLimitStopReason(teamLimitStopReason(one.scope, one.kind))).toEqual(one);
    expect(parseTeamLimitStopReason('repeated_operation')).toEqual({
      scope: 'work',
      kind: 'repeat',
    });
    expect(parseTeamLimitStopReason('user_canceled')).toBeNull();
    expect(parseTeamLimitStopReason(null)).toBeNull();
  });
});
