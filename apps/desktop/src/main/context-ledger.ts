import { randomUUID } from 'node:crypto';
import type { ContextUsage, TurnEvent } from '@sprint-coder/contracts';
import { formatStateReminder, type LiveState } from './context-reminder';

export const CONTEXT_HARD_CAP_TOKENS = 32_000;
export const SPRINT_CODER_IDENTITY_PROMPT =
  'あなたはSprint Coder上で動作し、Sprint Coderの機能を通じて利用者の開発作業を支援するAIです。RuntimeやProviderの種類が変わっても、この製品上の役割は変わりません。';
const VISUAL_GUIDANCE = `
数の比較・推移・条件を変えて見る場合だけ、回答中に sprint-visual fenced code block を使えます。文章や表で足りる時は使いません。JSON例
{"type":"bar","props":{"title":"件数","labels":["月","火"],"series":[{"name":"完了","values":[2,5]}]}}
bar/line（unit,xLabel,yLabel任意）。複数はtype:stackのchildren配列に置きます。各propsはslider(id,label,min,max,value,step任意)、select(id,label,value,options:[{label,value}])、metric(label,value,unit任意)、comparison(cards:[{title,items:[{label,value}]}])、steps(items:文字列配列)、heading/text(text)。数値はmetricと系列で入力参照{ref:id}や計算{op,args}も可（+ - * / min maxは2項、roundは1項）。\n`;
export const CONTEXT_SYSTEM_PROMPT = `${SPRINT_CODER_IDENTITY_PROMPT}

現在の依頼を最優先し、実際に観測したツール結果だけを使って簡潔かつ正確に回答してください。3要素以上の関係、分岐、状態遷移、時系列を図にすると文章より明確になる場合だけ、Mermaid fenced code blockで小さな図を示してください。単純な事実や一段階の説明では図を使わないでください。${VISUAL_GUIDANCE}チームに関する依頼（メンバーの雇用、変更、役割分担、チーム内の会話や挨拶を含む）では、必ず組み込みSkill \`sprint-coder-team\` を使い、その実ツールの結果だけを報告してください。CodexやClaude自身のsubagent機能、外部Skill、別のMCPで代用してはいけません。Skillを利用できない場合は、架空のリーダーやメンバーを作らず、利用できないと伝えてください。実行していないツール、存在しないWorker、届いていない報告を作ってはいけません。`;
export const WORKER_SYSTEM_PROMPT = CONTEXT_SYSTEM_PROMPT.replace(VISUAL_GUIDANCE, '');

export type ContextSource = 'system' | 'history' | 'goal' | 'compaction' | 'background' | 'skill';
export type ContextTrust = 'system' | 'user' | 'assistant';

export type ContextFragment = {
  id: string;
  taskId: string;
  source: ContextSource;
  trust: ContextTrust;
  tokenEstimate: number;
  content: string;
  createdAt: string;
  messageId: string | null;
  /** Who wrote each part of a text joined from several. Whole here, where `content` was cut. */
  parts?: readonly ContextPart[];
};

/** `system` marks what Main put between the parts. */
export type ContextPart = Readonly<{ trust: ContextTrust; content: string }>;

export type LedgerMessage = {
  id: string;
  author: 'user' | 'assistant';
  content: string;
  createdAt: string;
  fragmentId: string | null;
  supersededByCompactionId: string | null;
};

export type ContextLedgerState = {
  goal: string | null;
  messages: LedgerMessage[];
  compactions: ContextFragment[];
  background: ContextFragment[];
};

export type PersistedFragment = Omit<ContextFragment, 'content'>;

export type ProjectContextItem = Readonly<{
  id: string;
  kind: 'instruction' | 'memory' | 'reference';
  authority: 'user' | 'none';
  localOnly: boolean;
  content: string;
  sealedDigest: string;
  sourceTaskId: string | null;
  sourceTurnId: string | null;
  sourceReferenceId: string | null;
  capturedAt: string;
}>;

export interface ContextLedgerStorage {
  loadContextLedgerState(taskId: string, turnId: string): ContextLedgerState;
  recordContextFragments(fragments: PersistedFragment[]): void;
  recordContextUsage(taskId: string, turnId: string, usage: ContextUsage): TurnEvent;
  recordContextCompaction(
    taskId: string,
    turnId: string,
    fragment: ContextFragment,
    supersededFragmentIds: string[],
  ): void;
}

export type PreparedContext = {
  fragments: ContextFragment[];
  projectItems: ProjectContextItem[];
  projectSnapshotDigest: string | null;
  usageEvents: TurnEvent[];
  compacted: boolean;
};

/**
 * Supplies the live state to restate after a compaction.
 *
 * A callback rather than a constructor value because the answer is only correct at the moment the
 * context is assembled — a snapshot taken when the ledger was built would be the stale reading the
 * reminder exists to prevent. Optional, so a caller with nothing live to report keeps today's
 * behaviour unchanged.
 */
export type LiveStateSource = (taskId: string, turnId: string) => LiveState;

export class ContextLedger {
  constructor(
    private readonly storage: ContextLedgerStorage,
    private readonly liveState: LiveStateSource | null = null,
  ) {}

  prepare(taskId: string, turnId: string, reservedTokens = 0): PreparedContext {
    const state = this.storage.loadContextLedgerState(taskId, turnId);
    const plan = planContext(taskId, state, reservedTokens, new Date().toISOString(), randomUUID);
    this.storage.recordContextFragments(plan.persisted);
    const usageEvents = [
      this.storage.recordContextUsage(taskId, turnId, aggregateContextUsage(plan.before)),
    ];
    if (plan.compaction !== null) {
      this.storage.recordContextCompaction(taskId, turnId, plan.compaction, plan.supersededIds);
    }
    const fragments = plan.finish(() => this.liveState?.(taskId, turnId) ?? null);
    if (plan.compaction !== null)
      usageEvents.push(
        this.storage.recordContextUsage(taskId, turnId, aggregateContextUsage(fragments)),
      );
    return {
      fragments,
      projectItems: [],
      projectSnapshotDigest: null,
      usageEvents,
      compacted: plan.compaction !== null,
    };
  }
}

export function previewLedger(
  taskId: string,
  state: ContextLedgerState,
  reservedTokens: number,
  live: () => LiveState,
): PreparedContext {
  let sequence = 0;
  const plan = planContext(taskId, state, reservedTokens, '', () => 'preview:' + sequence++);
  return {
    fragments: plan.finish(live),
    projectItems: [],
    projectSnapshotDigest: null,
    usageEvents: [],
    compacted: plan.compaction !== null,
  };
}

function planContext(
  taskId: string,
  state: ContextLedgerState,
  reservedTokens: number,
  now: string,
  nextId: () => string,
) {
  const persisted: PersistedFragment[] = [];
  const system = makeFragment(
    taskId,
    'system',
    'system',
    CONTEXT_SYSTEM_PROMPT,
    now,
    null,
    nextId(),
  );
  persisted.push(withoutContent(system));

  const goal =
    state.goal === null || state.goal.length === 0
      ? null
      : makeFragment(taskId, 'goal', 'user', state.goal, now, null, nextId());
  if (goal !== null) persisted.push(withoutContent(goal));

  const history = state.messages.map((message) => {
    const fragment: ContextFragment = {
      id: message.fragmentId ?? nextId(),
      taskId,
      source: 'history',
      trust: message.author,
      tokenEstimate: estimateTokens(message.content),
      content: message.content,
      createdAt: message.createdAt,
      messageId: message.id,
    };
    if (message.fragmentId === null) persisted.push(withoutContent(fragment));
    return { fragment, supersededByCompactionId: message.supersededByCompactionId };
  });
  const activeHistory = history
    .filter(({ supersededByCompactionId }) => supersededByCompactionId === null)
    .map(({ fragment }) => fragment);
  const before = [
    system,
    ...(goal === null ? [] : [goal]),
    ...activeHistory,
    ...state.compactions,
    ...state.background,
  ];
  const nonHistoryTokens = before
    .filter((fragment) => fragment.source !== 'history')
    .reduce((total, fragment) => total + fragment.tokenEstimate, 0);
  const historyBudget = Math.max(
    0,
    CONTEXT_HARD_CAP_TOKENS - Math.max(0, reservedTokens) - nonHistoryTokens,
  );
  const superseded = selectHistoryForCompaction(activeHistory, historyBudget);
  if (superseded.length === 0)
    return { persisted, before, compaction: null, supersededIds: [], finish: () => before };
  const parts = compactionParts(superseded);
  const compaction = {
    ...makeFragment(
      taskId,
      'compaction',
      lowestTrust(superseded),
      joinParts(parts),
      now,
      null,
      nextId(),
    ),
    parts,
  };
  const supersededIds = new Set(superseded.map((fragment) => fragment.id));
  // Read live state after recording the compaction on the send path.
  const finish = (live: () => LiveState | null) => {
    const current = live();
    const reminderContent = current === null ? null : formatStateReminder(current);
    const reminder =
      reminderContent === null
        ? null
        : makeFragment(taskId, 'background', 'assistant', reminderContent, now, null, nextId());
    const after = [
      system,
      ...(goal === null ? [] : [goal]),
      ...activeHistory.filter((fragment) => !supersededIds.has(fragment.id)),
      ...state.compactions,
      compaction,
      ...state.background,
      ...(reminder === null ? [] : [reminder]),
    ];
    return after;
  };
  return { before, persisted, compaction, supersededIds: [...supersededIds], finish };
}

export function estimateTokens(content: string): number {
  return Math.ceil(Array.from(content).length / 3);
}

export function selectHistoryForCompaction(
  history: readonly ContextFragment[],
  hardCapTokens = CONTEXT_HARD_CAP_TOKENS,
): ContextFragment[] {
  let remaining = history.reduce((total, fragment) => total + fragment.tokenEstimate, 0);
  if (remaining <= hardCapTokens * 0.8) return [];
  const superseded: ContextFragment[] = [];
  for (const fragment of history) {
    if (remaining <= hardCapTokens * 0.5) break;
    superseded.push(fragment);
    remaining -= fragment.tokenEstimate;
  }
  return superseded;
}

export function aggregateContextUsage(
  fragments: readonly Pick<ContextFragment, 'source' | 'tokenEstimate'>[],
  projectTokens = 0,
): ContextUsage {
  const tokensBySource = new Map<ContextSource, number>();
  for (const fragment of fragments)
    tokensBySource.set(
      fragment.source,
      (tokensBySource.get(fragment.source) ?? 0) + fragment.tokenEstimate,
    );
  const sources: ContextSource[] = [
    'system',
    'history',
    'goal',
    'compaction',
    'background',
    'skill',
  ];
  const aggregated = sources.flatMap((source) => {
    const tokens = tokensBySource.get(source);
    return tokens === undefined ? [] : [{ source, tokens }];
  });
  return {
    usedTokens: aggregated.reduce((total, fragment) => total + fragment.tokens, projectTokens),
    hardCapTokens: CONTEXT_HARD_CAP_TOKENS,
    projectTokens,
    fragments: aggregated,
  };
}

/** The text of a compaction: the start of each message it stands for, by its author. */
export function compactionParts(messages: readonly ContextPart[]): ContextPart[] {
  return messages.flatMap(({ trust, content }, index) => [
    ...(index === 0 ? [] : [{ trust: 'system' as const, content: '\n---\n' }]),
    { trust, content: Array.from(content).slice(0, 80).join('') },
  ]);
}

export const joinParts = (parts: readonly ContextPart[]): string =>
  parts.map(({ content }) => content).join('');

/** A fragment by author. A joined text whose authors are not known is read as the user's. */
export function partsOf({
  source,
  trust,
  content,
  parts,
}: Pick<ContextFragment, 'source' | 'trust' | 'content' | 'parts'>): readonly ContextPart[] {
  return parts ?? [{ trust: source === 'compaction' ? 'user' : trust, content }];
}

export function defaultContextUsage(): ContextUsage {
  return aggregateContextUsage([
    { source: 'system', tokenEstimate: estimateTokens(CONTEXT_SYSTEM_PROMPT) },
  ]);
}

function makeFragment(
  taskId: string,
  source: ContextSource,
  trust: ContextTrust,
  content: string,
  createdAt: string,
  messageId: string | null,
  id: string,
): ContextFragment {
  return {
    id,
    taskId,
    source,
    trust,
    tokenEstimate: estimateTokens(content),
    content,
    createdAt,
    messageId,
  };
}

function withoutContent(fragment: ContextFragment): PersistedFragment {
  const { content: _content, ...persisted } = fragment;
  return persisted;
}

function lowestTrust(fragments: readonly ContextFragment[]): ContextTrust {
  const rank: Record<ContextTrust, number> = { assistant: 0, user: 1, system: 2 };
  return fragments.reduce<ContextTrust>(
    (lowest, fragment) => (rank[fragment.trust] < rank[lowest] ? fragment.trust : lowest),
    'system',
  );
}
