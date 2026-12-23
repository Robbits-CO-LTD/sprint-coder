import { describe, expect, it } from 'vitest';
import {
  limitAmountText,
  limitStop,
  switchRuleLines,
  teamLimitHold,
  teamLimitNoticeText,
  usedAmountText,
  workLimitNoticeText,
  workLimitStops,
} from './team-limit-text';
import {
  LEGACY_LIMITS,
  WORK_LIMIT,
  amounts,
  executionLimit,
  limitExecution,
  limitTeam,
  stoppedAt,
  teamLimits,
} from '../components/TeamLimitNotice.fixture';

describe('上限の数字の書き方', () => {
  it('万と億で書き、端数は「約」を付けて切り捨てる', () => {
    expect(limitAmountText('tokens', 20_000_000)).toBe('2,000 万');
    expect(limitAmountText('tokens', 200_000_000)).toBe('2 億');
    expect(limitAmountText('tokens', 150_000_000)).toBe('1.5 億');
    expect(limitAmountText('tokens', 20_180_000)).toBe('2,018 万');
    expect(limitAmountText('tokens', 20_185_432)).toBe('約 2,018 万');
    expect(limitAmountText('tokens', 123_456_789)).toBe('約 1.2 億');
    expect(limitAmountText('tokens', 9_999)).toBe('9,999');
    expect(limitAmountText('toolCalls', 2_000)).toBe('2,000 回');
    expect(limitAmountText('costCents', 5_000)).toBe('$50');
    expect(limitAmountText('costCents', 1_234)).toBe('$12.34');
  });

  it('分からない量を 0 と書かない', () => {
    expect(usedAmountText('tokens', 0, true)).toBe('不明');
    expect(usedAmountText('tokens', 3_000_000, true)).toBe('少なくとも 300 万');
    expect(usedAmountText('tokens', 3_000_000, false)).toBe('300 万');
    expect(usedAmountText('toolCalls', 0, false)).toBe('0 回');
    expect(usedAmountText('costCents', 0, false)).toBe('記録なし');
  });
});

describe('止まった作業の文', () => {
  it('押す前に、上がる量を見せる', () => {
    const stopped = stoppedAt();
    const text = workLimitNoticeText(executionLimit({ stopped }), stopped);
    expect(text.heading).toBe('使う量の上限で止まりました');
    expect(text.body).toBe(
      'この作業は上限（2,000 万）に達しました。ここまでの変更は残っています。',
    );
    expect(text.preview).toBe('続けると、この作業の上限を 2,000 万から 4,000 万に上げます。');
    expect(text.action).toBe('上げて続ける');
  });

  it('道具の回数で止まった時は、その上限を言う', () => {
    const stopped = stoppedAt({ kind: 'toolCalls', raiseTo: amounts(20_000_000, 4_000, 5_000) });
    const text = workLimitNoticeText(executionLimit({ stopped }), stopped);
    expect(text.heading).toBe('道具を使う回数の上限で止まりました');
    expect(text.preview).toContain('道具を使う回数の上限を 2,000 回から 4,000 回に上げます');
  });

  it('もう上げてある時は、上げるとは言わない', () => {
    const stopped = stoppedAt({ raiseTo: WORK_LIMIT });
    const text = workLimitNoticeText(executionLimit({ stopped }), stopped);
    expect(text.action).toBe('続ける');
    expect(text.preview).toContain('上限を変えずに');
  });

  it('上限を決めない設定なら、上げてあるとは言わない', () => {
    const stopped = stoppedAt({ raiseTo: WORK_LIMIT });
    const texts = [
      workLimitNoticeText(executionLimit({ stopped }), stopped, false),
      teamLimitNoticeText(teamLimits({ bounded: false, stoppedExecutions: 1 }))!,
    ];
    for (const { preview, action } of texts) {
      expect(preview).toContain('今は上限を決めない設定なので、そのまま続けます。');
      expect(action).toBe('続ける');
    }
  });

  it('繰り返しで止まった時は、上限を上げない', () => {
    const stopped = stoppedAt({ kind: 'repeat', raiseTo: WORK_LIMIT });
    const text = workLimitNoticeText(executionLimit({ stopped }), stopped);
    expect(text.heading).toBe('同じ操作の繰り返しで止まりました');
    expect(text.preview).toBe('続けても、上限は変わりません。');
    expect(text.action).toBe('続ける');
  });

  it('再開待ちでない作業は、止まった作業として扱わない', () => {
    expect(limitStop(limitExecution())).not.toBeNull();
    expect(limitStop(limitExecution({ state: 'running' }))).toBeNull();
    expect(limitStop(limitExecution({ limit: executionLimit() }))).toBeNull();
    const total = limitExecution({
      id: 'exec-2',
      limit: executionLimit({ stopped: stoppedAt({ scope: 'team' }) }),
    });
    expect(workLimitStops(limitTeam([limitExecution(), total])).map(({ id }) => id)).toEqual([
      'exec-1',
    ]);
  });
});

describe('Team の合計の文', () => {
  it('届いていなければ何も出さない', () => {
    expect(teamLimitHold(teamLimits())).toBeNull();
    expect(teamLimitHold(undefined)).toBeNull();
    expect(teamLimitNoticeText(teamLimits())).toBeNull();
  });

  it('上がる量と、続く作業・始まる作業の数を見せる', () => {
    const text = teamLimitNoticeText(
      teamLimits({
        reached: {
          kinds: ['tokens'],
          raiseTo: amounts(400_000_000, 20_000, 20_000),
          waitingExecutions: 1,
        },
        stoppedExecutions: 2,
      }),
    );
    expect(text?.body).toContain('Team 全体の使う量が上限（2 億）に達しました');
    expect(text?.preview).toBe(
      '続けると、Team 全体の上限を 2 億から 4 億に上げます。止まっている作業 2 件を続け、順番待ちの作業 1 件を始めます。',
    );
    expect(text?.action).toBe('上げて続ける');
  });

  it('上げた後で再開できなかった作業は、上げずに続ける', () => {
    const text = teamLimitNoticeText(teamLimits({ stoppedExecutions: 1 }));
    expect(text?.action).toBe('続ける');
    expect(text?.preview).toContain('止まっている作業 1 件を続けます。');
  });

  it('前の数え方では、切り替えを案内し、新旧の数字を並べる', () => {
    const text = teamLimitNoticeText(LEGACY_LIMITS);
    expect(text?.action).toBe('新しい数え方に切り替える');
    expect(text?.body).toContain('時間の上限');
    expect(text?.preview).toContain('時間では止めず、使った量で止めます');
    expect(switchRuleLines(LEGACY_LIMITS)).toEqual({
      now: '担当の作業時間の合計が 375 分、担当 1 人が 15 分になると止まります。',
      next: '時間では止めません。Team 全体は使う量 2 億、道具を使う回数 20,000 回、作業 1 件は使う量 2,000 万、道具を使う回数 2,000 回で止めます。',
    });
    expect(switchRuleLines(teamLimits())).toBeNull();
  });
});
