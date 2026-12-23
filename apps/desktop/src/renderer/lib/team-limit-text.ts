import type {
  TeamDetail,
  TeamExecutionLimit,
  TeamLimitAmounts,
  TeamLimitKind,
  TeamLimits,
} from '@sprint-coder/contracts';
import type { TeamExecutionSummary } from '../types/sprint-coder';

// 上限で止まった作業の知らせと、ポリシーの画面の数字の文。進行画面・Team の一覧・Canvas が同じ文を使う。

export const TEAM_LIMIT_KINDS: readonly TeamLimitKind[] = ['tokens', 'toolCalls', 'costCents'];

export const TEAM_LIMIT_KIND_LABELS: Readonly<Record<TeamLimitKind, string>> = {
  tokens: '使う量',
  toolCalls: '道具を使う回数',
  costCents: '費用',
};

const MAN = 10_000;
const OKU = 100_000_000;

function grouped(value: number): string {
  return value.toLocaleString('ja-JP', { maximumFractionDigits: 1 });
}

/** 2,000 万、1.5 億、312 回、$50 のように書く。端数は切り捨てて「約」を付ける。 */
export function limitAmountText(kind: TeamLimitKind, amount: number): string {
  if (kind === 'toolCalls') return `${grouped(amount)} 回`;
  if (kind === 'costCents')
    return `$${(amount / 100).toLocaleString('en-US', {
      minimumFractionDigits: amount % 100 === 0 ? 0 : 2,
      maximumFractionDigits: 2,
    })}`;
  if (amount < MAN) return grouped(amount);
  // 億は小数 1 桁まで、万は整数で書く。
  const [word, grain, perUnit] = amount >= OKU ? ['億', OKU / 10, 10] : ['万', MAN, 1];
  const shown = Math.floor(amount / grain) / perUnit;
  return `${amount % grain === 0 ? '' : '約 '}${grouped(shown)} ${word}`;
}

/**
 * 使った量。分からない作業がある時は「少なくとも」を付け、何も分からない時は「不明」と書く。
 * 費用は料金が返る接続の分しか数えないので、0 を「記録なし」と書く。
 */
export function usedAmountText(kind: TeamLimitKind, amount: number, incomplete: boolean): string {
  if (kind === 'costCents' && amount === 0) return '記録なし';
  if (incomplete) return amount === 0 ? '不明' : `少なくとも ${limitAmountText(kind, amount)}`;
  return limitAmountText(kind, amount);
}

type Stopped = NonNullable<TeamExecutionLimit['stopped']>;

/** 上限で止まり、利用者を待っている作業。 */
export function limitStop(
  execution: Pick<TeamExecutionSummary, 'state' | 'limit'> | null | undefined,
): Stopped | null {
  return execution?.state === 'waiting_resume' ? (execution.limit?.stopped ?? null) : null;
}

export type LimitNoticeText = {
  heading: string;
  body: string;
  /** 押す前に見せる、押した後の変化。 */
  preview: string;
  /** 続けるボタンの文字。 */
  action: string;
};

const STOP_HEADINGS: Readonly<Record<TeamLimitKind, string>> = {
  tokens: '使う量の上限で止まりました',
  toolCalls: '道具を使う回数の上限で止まりました',
  costCents: '費用の上限で止まりました',
};

const CHANGES_KEPT = 'ここまでの変更は残っています。';

/** 上がる種類だけを「上限を 2,000 万から 4,000 万に」の形で並べる。上がらなければ `null`。 */
function raiseText(from: TeamLimitAmounts, to: TeamLimitAmounts): string | null {
  const parts = TEAM_LIMIT_KINDS.filter((kind) => to[kind] > from[kind]).map(
    (kind) =>
      `${kind === 'tokens' ? '' : `${TEAM_LIMIT_KIND_LABELS[kind]}の`}上限を ${limitAmountText(kind, from[kind])}から ${limitAmountText(kind, to[kind])}に`,
  );
  return parts.length === 0 ? null : parts.join('、');
}

/** 上限を変えなくても続けられる時の、その理由。 */
function alreadyRoomText(bounded: boolean): string {
  return bounded
    ? '上限には、もう余裕があります。上限を変えずに続けます。'
    : '今は上限を決めない設定なので、そのまま続けます。';
}

/** 作業 1 件の上限か、同じ操作の繰り返しで止まった作業の文。`scope` が `team` の時は下の関数を使う。 */
export function workLimitNoticeText(
  limit: TeamExecutionLimit,
  stopped: Stopped,
  bounded = true,
): LimitNoticeText {
  if (stopped.kind === 'repeat')
    return {
      heading: '同じ操作の繰り返しで止まりました',
      body: `同じ操作を何度も繰り返していたので、止めました。${CHANGES_KEPT}`,
      preview: '続けても、上限は変わりません。',
      action: '続ける',
    };
  const raise = raiseText(limit.limit, stopped.raiseTo);
  return {
    heading: STOP_HEADINGS[stopped.kind],
    body: `この作業は上限（${limitAmountText(stopped.kind, limit.limit[stopped.kind])}）に達しました。${CHANGES_KEPT}`,
    preview: raise === null ? alreadyRoomText(bounded) : `続けると、この作業の${raise}上げます。`,
    action: raise === null ? '続ける' : '上げて続ける',
  };
}

/** Team の合計の上限に届いている、またはその上限で止まった作業が残っている時。無ければ `null`。 */
export function teamLimitHold(limits: TeamLimits | undefined): {
  kinds: readonly TeamLimitKind[];
  raiseTo: TeamLimitAmounts | null;
  stopped: number;
  waiting: number;
} | null {
  if (limits === undefined || (limits.reached === null && limits.stoppedExecutions === 0))
    return null;
  return {
    kinds: limits.reached?.kinds ?? [],
    // 上げた後で再開に失敗した作業は、上限を変えずに続ける。前の数え方では上げられない。
    raiseTo: limits.reached === null ? limits.limit : limits.reached.raiseTo,
    stopped: limits.stoppedExecutions,
    waiting: limits.reached?.waitingExecutions ?? 0,
  };
}

function countsText(stopped: number, waiting: number): string {
  const parts = [
    stopped > 0 ? `止まっている作業 ${stopped} 件を続け` : '',
    waiting > 0 ? `順番待ちの作業 ${waiting} 件を始め` : '',
  ].filter((part) => part !== '');
  return parts.length === 0 ? '' : `${parts.join('、')}ます。`;
}

/** Team の合計の上限の文。前の数え方（`raiseTo` が無い）では、切り替えを案内する。 */
export function teamLimitNoticeText(limits: TeamLimits): LimitNoticeText | null {
  const hold = teamLimitHold(limits);
  if (hold === null) return null;
  const kind = hold.kinds[0];
  const reachedText =
    kind === undefined
      ? 'Team 全体の上限に達しました。'
      : `Team 全体の${TEAM_LIMIT_KIND_LABELS[kind]}が上限（${limitAmountText(kind, limits.limit[kind])}）に達しました。`;
  if (hold.raiseTo === null)
    return {
      heading: 'Team 全体の上限に達しました',
      body: `${kind === undefined ? 'Team 全体の時間の上限に達しました。' : reachedText}新しい作業は、順番待ちのまま始まりません。`,
      preview: '数え方が変わりました。時間では止めず、使った量で止めます。切り替えると続きます。',
      action: '新しい数え方に切り替える',
    };
  const raise = raiseText(limits.limit, hold.raiseTo);
  const counts = countsText(hold.stopped, hold.waiting);
  return {
    heading: 'Team 全体の上限で止まりました',
    body: `${reachedText}${CHANGES_KEPT}`,
    preview:
      raise === null
        ? `${alreadyRoomText(limits.bounded)}${counts}`
        : `続けると、Team 全体の${raise}上げます。${counts}`,
    action: raise === null ? '続ける' : '上げて続ける',
  };
}

/** 前の数え方と、切り替えた後の上限を並べた文。前の数え方の Team だけ。 */
export function switchRuleLines(limits: TeamLimits): { now: string; next: string } | null {
  const { switchTo } = limits;
  if (switchTo === null) return null;
  const minutes = (ms: number) => `${grouped(Math.floor(ms / 60_000))} 分`;
  const amounts = (amount: TeamLimitAmounts) =>
    `${TEAM_LIMIT_KIND_LABELS.tokens} ${limitAmountText('tokens', amount.tokens)}、${TEAM_LIMIT_KIND_LABELS.toolCalls} ${limitAmountText('toolCalls', amount.toolCalls)}`;
  return {
    now: `担当の作業時間の合計が ${minutes(switchTo.currentTimeMs)}、担当 1 人が ${minutes(switchTo.currentWorkTimeMs)}になると止まります。`,
    next: `時間では止めません。Team 全体は${amounts(switchTo.limit)}、作業 1 件は${amounts(switchTo.workLimit)}で止めます。`,
  };
}

/** 上限で止まり、作業 1 件ごとに続ける・終えるを選ぶ作業。合計で止まった作業は Team の知らせにまとめる。 */
export function workLimitStops(team: TeamDetail): TeamExecutionSummary[] {
  return team.executions.filter((execution) => limitStop(execution)?.scope === 'work');
}

/** 「ここで終える」と一緒に取り消される、順番の決まった計画の残りの工程の数。 */
export function laterStepCount(team: TeamDetail, execution: TeamExecutionSummary): number {
  const { missionStepCount: count, missionStepOrdinal: ordinal } = execution;
  return count === null || ordinal === null || isGraphStep(team, execution) ? 0 : count - ordinal;
}

/** 計画（グラフ）の工程か。指示は計画の画面で変える。 */
export function isGraphStep(team: TeamDetail, execution: TeamExecutionSummary): boolean {
  return (
    execution.missionId !== null &&
    team.missions.some(({ id, mode }) => id === execution.missionId && mode === 'graph')
  );
}
