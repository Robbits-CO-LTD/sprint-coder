import { TEAM_REPLACEMENT_NOTE } from '@sprint-coder/contracts';

/** 仕事の依存。`order`（ただの順番）は記録と線だけで、開始を止めない。 */
export const TEAM_DEPENDENCY_KINDS = ['artifact', 'same-place', 'order'] as const;
export type TeamDependencyKind = (typeof TEAM_DEPENDENCY_KINDS)[number];
export const TEAM_DEPENDENCY_REASON_MAX = 200;
export const TEAM_DEPENDENCY_MAX = 12;

export type TeamDependencyInput = Readonly<{
  executionId: string;
  kind: TeamDependencyKind;
  reason?: string | undefined;
}>;
/** まとめて割り当てる時の指定。`assignment` は同じ依頼の中の位置（0 始まり）。 */
export type TeamDependencyRequest = Readonly<{
  executionId?: string | undefined;
  assignment?: number | undefined;
  kind: TeamDependencyKind;
  reason?: string | undefined;
}>;
export type TeamDependencyRecord = Readonly<{
  executionId: string;
  dependsOnId: string;
  kind: TeamDependencyKind;
  reason: string | null;
  /** 利用者が止めた仕事を待っていた。DB からは 0 か 1。 */
  stoppedByUser?: boolean | number;
}>;

type Execution = Readonly<{
  id: string;
  assigneeAgentId: string;
  createdByAgentId: string;
  accessMode: string;
  state: string;
  assignedAt: string;
  completedAt: string | null;
  instruction: Readonly<{ content: string }>;
}>;

export type TeamDependencyView = Readonly<{
  /** 今、実際に待っている仕事。失敗を引き継いだ後任があれば、後任の ID。 */
  executionId: string;
  kind: TeamDependencyKind;
  reason: string | null;
  state: 'done' | 'waiting' | 'blocked';
  /** `blocked` の時だけ。大元の仕事の終わり方。 */
  endedAs?: 'failed' | 'canceled';
  /** `blocked` で、待っていた仕事を利用者が止めた時だけ。頼み直さない。 */
  stoppedByUser?: true;
}>;

export class TeamDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamDependencyError';
  }
}

const ENDED = new Set(['completed', 'failed', 'canceled']);

/** 同じ失敗の後に見直して頼み直す時、指示の後ろに足す行の書き出し。 */
export const TEAM_REVISED_APPROACH_MARK = '前回から変えた点: ';
// 検査の指示（`---` 以下）の手前まで。
const REVISED_APPROACH = new RegExp(
  `\\n\\n${TEAM_REVISED_APPROACH_MARK}[\\s\\S]*?(?=\\n---\\n|$)`,
  'u',
);

// 見直した点を添えた頼み直しも、同じ仕事の後任と読む。そうしないと、2 回失敗した後は待ちが解けない。
const goalOf = (execution: Execution) =>
  execution.instruction.content
    .replace(REVISED_APPROACH, '')
    .trim()
    .replace(TEAM_REPLACEMENT_NOTE, '')
    .trim();

/**
 * 失敗・取り消しになった仕事を引き継いだ後任。進行画面の「やり直して完了」と同じく、記録にある物だけで
 * 読む: 後から同じ人が、同じ言葉（後任の断り書きを除く）と、前が書けたなら書ける権限で頼んだ仕事。
 * 待つ側を待っている仕事は、後任にすると互いに待って進まないので数えない。
 */
function successorOf(
  failed: Execution,
  waiterId: string,
  executions: readonly Execution[],
  waitsOnWaiter: (executionId: string) => boolean = () => false,
): Execution | null {
  const after = failed.completedAt;
  if (after === null) return null;
  const goal = goalOf(failed);
  const later = executions.filter(
    (other) =>
      other.id !== failed.id &&
      other.id !== waiterId &&
      other.createdByAgentId === failed.createdByAgentId &&
      other.assignedAt >= after &&
      (failed.accessMode === 'read-only' || other.accessMode === failed.accessMode) &&
      goalOf(other) === goal &&
      !waitsOnWaiter(other.id),
  );
  return (
    later.find(({ state }) => state === 'completed') ??
    later.find(({ state }) => !ENDED.has(state)) ??
    null
  );
}

/** 待つ側の ID ごとの、依存の今の状態。依存の無い仕事は入らない。 */
export function teamDependencyViews(
  executions: readonly Execution[],
  dependencies: readonly TeamDependencyRecord[],
): ReadonlyMap<string, readonly TeamDependencyView[]> {
  const byId = new Map(executions.map((execution) => [execution.id, execution]));
  const own = new Map<string, TeamDependencyRecord[]>();
  for (const record of dependencies) {
    const list = own.get(record.executionId);
    if (list === undefined) own.set(record.executionId, [record]);
    else list.push(record);
  }
  /** `from` が、「ただの順番」でない待ちをたどって `to` を待っているか。 */
  const waitsOn = (from: string, to: string): boolean => {
    const reached = new Set([from]);
    // Set は、回している間に足した物も順に回る。
    for (const id of reached)
      for (const { dependsOnId, kind } of own.get(id) ?? [])
        if (kind !== 'order') reached.add(dependsOnId);
    return reached.has(to);
  };
  const views = new Map<string, readonly TeamDependencyView[]>();
  const visiting = new Set<string>();
  const viewsOf = (waiterId: string): readonly TeamDependencyView[] => {
    const known = views.get(waiterId);
    if (known !== undefined) return known;
    if (visiting.has(waiterId)) return [];
    visiting.add(waiterId);
    const result = (own.get(waiterId) ?? []).map((record) => viewOf(record));
    visiting.delete(waiterId);
    views.set(waiterId, result);
    return result;
  };
  const viewOf = ({
    executionId: waiterId,
    dependsOnId,
    kind,
    reason,
    stoppedByUser,
  }: TeamDependencyRecord): TeamDependencyView => {
    // 後任の失敗で行き止まりになった物には、前の停止の印を当てない。
    const stopped = (targetId: string) =>
      stoppedByUser && targetId === dependsOnId ? { stoppedByUser: true as const } : {};
    let target = byId.get(dependsOnId);
    const base = { executionId: dependsOnId, kind, reason };
    if (target === undefined) return { ...base, state: 'blocked', endedAs: 'canceled' };
    if (kind === 'order') return { ...base, state: ENDED.has(target.state) ? 'done' : 'waiting' };
    const seen = new Set<string>();
    while (target.state === 'failed' || target.state === 'canceled') {
      seen.add(target.id);
      const next: Execution | null = successorOf(target, waiterId, executions, (id) =>
        waitsOn(id, waiterId),
      );
      if (next === null || seen.has(next.id))
        return {
          ...base,
          executionId: target.id,
          state: 'blocked',
          endedAs: target.state,
          ...stopped(target.id),
        };
      target = next;
    }
    if (target.state === 'completed') return { ...base, executionId: target.id, state: 'done' };
    // 手前の仕事がまだ始まっておらず、その先が行き止まりなら、ここも始められない。
    const upstream =
      target.state === 'assigned' || target.state === 'queued'
        ? viewsOf(target.id).find(({ state }) => state === 'blocked')
        : undefined;
    return upstream?.endedAs === undefined
      ? { ...base, executionId: target.id, state: 'waiting' }
      : {
          ...base,
          executionId: target.id,
          state: 'blocked',
          endedAs: upstream.endedAs,
          ...stopped(target.id),
        };
  };
  for (const waiterId of own.keys()) viewsOf(waiterId);
  return views;
}

/** 開始してよいか。「ただの順番」は止めない。 */
export function teamDependenciesMet(views: readonly TeamDependencyView[] | undefined): boolean {
  return (views ?? []).every(({ kind, state }) => kind === 'order' || state === 'done');
}

export function isTeamDependencyBlocked(views: readonly TeamDependencyView[] | undefined): boolean {
  return (views ?? []).some(({ state }) => state === 'blocked');
}

/**
 * 割り当ての時の確認。同じ Team に無い ID、自分や親の仕事に戻る待ち（互いに待って進まない）、失敗や
 * 取り消しで終わっていて後任もいない仕事は断る。
 */
export function checkTeamDependencies(
  dependencies: readonly TeamDependencyInput[],
  executions: readonly Execution[],
  ancestorAgentIds: ReadonlySet<string>,
  views: ReadonlyMap<string, readonly TeamDependencyView[]>,
  delegated?: (execution: Execution) => readonly string[],
): void {
  const byId = new Map(executions.map((execution) => [execution.id, execution]));
  const seen = new Set<string>();
  for (const { executionId, kind } of dependencies) {
    const target = byId.get(executionId);
    if (target === undefined)
      throw new TeamDependencyError(
        `dependsOn の仕事がこの Team にありません: ${executionId}。この Team の execution ID を指定してください。`,
      );
    if (seen.has(executionId))
      throw new TeamDependencyError(`dependsOn に同じ仕事が2回あります: ${executionId}`);
    seen.add(executionId);
    if (kind === 'order') continue;
    const first =
      target.state === 'failed' || target.state === 'canceled'
        ? successorOf(target, '', executions)
        : target;
    if (first === null)
      throw new TeamDependencyError(
        `dependsOn の仕事は失敗か取り消しで終わっています: ${executionId}。やり直した仕事の ID を指定してください。`,
      );
    if (ancestorAgentIds.size === 0) continue;
    // 記録済みの待ちは、開始判定と同じ後任をたどる。循環していても各仕事は一度だけ見る。
    const reached = new Set([first.id]);
    for (const id of reached) {
      const current = byId.get(id);
      if (current === undefined || ENDED.has(current.state)) continue;
      if (ancestorAgentIds.has(current.assigneeAgentId))
        throw new TeamDependencyError(
          `dependsOn の待ち先に、頼む側が今やっている仕事が含まれます（互いに待って進みません）: ${executionId}`,
        );
      for (const wait of views.get(id) ?? [])
        if (wait.kind !== 'order' && wait.state !== 'done') reached.add(wait.executionId);
      if (current.state === 'running')
        for (const child of delegated?.(current) ?? []) reached.add(child);
    }
  }
}

/**
 * まとめて割り当てる時の順番。同じ依頼の中を指すものは先に割り当てる。自分自身、範囲の外、循環は、
 * その要素（と、それを待つ要素）を理由つきで断る。
 */
export function planTeamAssignmentOrder(
  assignments: readonly Readonly<{ dependsOn?: readonly TeamDependencyRequest[] | undefined }>[],
): { order: readonly number[]; refused: ReadonlyMap<number, TeamDependencyError> } {
  const order: number[] = [];
  const refused = new Map<number, TeamDependencyError>();
  const state = new Map<number, 'visiting' | 'done'>();
  const visit = (index: number): void => {
    if (state.get(index) !== undefined) return;
    state.set(index, 'visiting');
    for (const { executionId, assignment } of assignments[index]?.dependsOn ?? []) {
      let problem: string | null = null;
      if ((executionId === undefined) === (assignment === undefined))
        problem = 'dependsOn は executionId か assignment のどちらか片方を指定してください。';
      else if (assignment === undefined) continue;
      else if (assignment === index) problem = '自分自身は待てません。';
      else if (assignments[assignment] === undefined)
        problem = `dependsOn の assignment ${String(assignment)} はこの依頼にありません。`;
      else {
        if (state.get(assignment) === 'visiting')
          problem = 'dependsOn が循環しています。どれかの待ちを外してください。';
        else {
          visit(assignment);
          if (refused.has(assignment))
            problem = `待つ相手（assignment ${String(assignment)}）を割り当てられません: ${refused.get(assignment)!.message}`;
        }
      }
      if (problem !== null) {
        refused.set(index, new TeamDependencyError(problem));
        break;
      }
    }
    state.set(index, 'done');
    order.push(index);
  };
  for (let index = 0; index < assignments.length; index += 1) visit(index);
  return { order: order.filter((index) => !refused.has(index)), refused };
}
