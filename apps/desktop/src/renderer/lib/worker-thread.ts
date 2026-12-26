import type {
  TeamExecutionSummary,
  TeamMessageSummary,
  WorkerActivityEntry,
  WorkerSummary,
} from '../types/sprint-coder';
import {
  executionWorkPhase,
  isWaitingExecutionState,
  workerStatusLabel,
  workerWorkPhase,
} from './team-execution-display';

// A Worker card reads as a read-only conversation, in the manner of a T3 Code / Codex thread: the
// Leader's request, then the Worker's steps (tool calls, file edits), then its report back. These
// helpers turn the Worker's messages and work log into that one ordered thread.

export type WorkerThreadItem =
  | { kind: 'message'; message: TeamMessageSummary }
  | { kind: 'step'; step: WorkerActivityEntry; index: number };

/**
 * Messages and work-log steps merged by time, oldest first. On a tie the message goes first: the
 * request that started the work is recorded in the same instant as its first step.
 */
export function workerThread(
  messages: readonly TeamMessageSummary[],
  steps: readonly WorkerActivityEntry[],
): WorkerThreadItem[] {
  const items: { item: WorkerThreadItem; at: number; order: number }[] = [];
  messages.forEach((message, order) =>
    items.push({ item: { kind: 'message', message }, at: Date.parse(message.createdAt), order }),
  );
  steps.forEach((step, index) =>
    items.push({
      item: { kind: 'step', step, index },
      at: Date.parse(step.at),
      order: messages.length + index,
    }),
  );
  return items
    .sort((a, b) => {
      const at = (Number.isNaN(a.at) ? 0 : a.at) - (Number.isNaN(b.at) ? 0 : b.at);
      if (at !== 0) return at;
      if (a.item.kind !== b.item.kind) return a.item.kind === 'message' ? -1 : 1;
      return a.order - b.order;
    })
    .map(({ item }) => item);
}

/**
 * A work-log label as a step name. Runtime labels are phrased as live status (`Workerが
 * read_fileを実行中`); in a log of finished steps the tool name alone says it.
 */
const TOOL_CALL_LABEL = /^(?:Worker|Manager)が(.+)を実行中$/;
const CLI_TOOL_CALL =
  /^(?:Claude|Codex|managed|Grok) tool call (?:started|finished)(?: \(([^()\s]*)\))?$/;
const CLI_COMMAND = /^(?:Claude|Codex|managed|Grok) command (?:started|finished)$/;

export function workStepLabel(label: string): string {
  const call = CLI_TOOL_CALL.exec(label);
  if (call || label === 'Grok host tool call') {
    return call?.[1]?.replace(/^mcp__.+?__(?=.)/, '') || 'ツールを実行';
  }
  if (CLI_COMMAND.test(label)) return 'コマンドを実行';
  return TOOL_CALL_LABEL.exec(label)?.[1] ?? label;
}

export type WorkStepIcon = 'edit' | 'read' | 'search' | 'tool' | 'status';

export function workStepIcon(step: WorkerActivityEntry): WorkStepIcon {
  if (step.kind === 'fileChange') return 'edit';
  // A runtime stage (依頼を処理中, 方針を組み立て中…) is a status, not a tool the Worker ran.
  if (!TOOL_CALL_LABEL.test(step.label) && step.label.endsWith('中')) return 'status';
  const label = workStepLabel(step.label).toLowerCase();
  if (/(search|grep|glob|find|検索)/.test(label)) return 'search';
  if (/(read|list|view|cat|読)/.test(label)) return 'read';
  return 'tool';
}

/**
 * Whether the execution has something the user must see without opening the details: a resume it
 * is waiting for, a wait that explains why the Worker is idle, a failure, an isolation alert, or a
 * done criterion nobody has checked.
 */
export function executionNeedsAttention(execution: TeamExecutionSummary | null): boolean {
  if (execution === null) return false;
  if ((execution.unverifiedCriteria?.length ?? 0) > 0) return true;
  const isolation = execution.isolation ?? null;
  if (isolation !== null) {
    if (isolation.reason !== null) return true;
    if (isolation.phase === 'waiting_integration' || isolation.phase === 'quarantined') return true;
  }
  return (
    (execution.state === 'waiting_resume' && executionWorkPhase(execution) !== 'integrating') ||
    execution.state === 'waiting_rate_limit' ||
    execution.state === 'waiting_verification' ||
    execution.state === 'queued' ||
    execution.state === 'failed'
  );
}

/**
 * Worker report messages are structured envelopes; unwrap `{summary}` when present (see
 * demo/index.html's `results` map) and fall back to the raw content otherwise.
 */
export function workerReportText(content: string): string {
  try {
    const parsed = JSON.parse(content) as { summary?: unknown };
    return typeof parsed.summary === 'string' ? parsed.summary : content;
  } catch {
    return content;
  }
}

/**
 * A paragraph that only says what is about to be done (「読み戻して確認します。」). A CLI Worker's
 * summary holds everything it wrote, so these can stand before the report itself. Only the
 * writer's own active forms count: 「反映されます」 says what the work now does.
 */
const INTERIM_JA =
  /(?:(?:確認|作成|修正|調査|追加|実行|実装|検証|整理|反映|更新|着手|テスト)(?:し|いたし|を(?:始め|進め|行い)|に(?:入り|移り|取り掛かり))|(?:して|読んで|調べて|見て|書いて|直して|試して)(?:いき|おき|み)|調べ|読み(?:込み|直し|返し)?|見(?:直し)?|書き(?:直し|換え|足し)?|(?:作り)?直し|差し替え|進め|始め|取り掛かり|試し)(?:ます|ましょう)[。：:…]*$/u;
/** A sentence about when something happens describes behaviour, not the writer's next step. */
const BEHAVIOUR_JA = /(?:すると|押すと|すれば|次回|以降|毎回|自動で|自動的に|(?:時|とき|たび)に)/u;
const INTERIM_EN = /^(?:I['’]ll|I will|Let me|Now,? (?:I|let)|Next,)\b/iu;
/** What did not come off, or is asked of the reader, is never taken for narration. */
const TO_KEEP_JA = /(?:ません|なかった|失敗|エラー|できず|未|必要|ください)/u;
const TO_KEEP_EN =
  /\b(?:you|your|need(?:s|ed)?|require[sd]?|must|not|cannot|fail(?:s|ed|ure)?|errors?|unable|blocked)\b|n['’]t\b/iu;
/** Where one sentence ends and the next begins. */
const SENTENCE_END = /(?<=[。！？])|(?<=[.!?])\s+/u;

/**
 * The report a Worker's completion carries, without the narration of work still to come that
 * leads it. When every paragraph is narration, the last one. A failure keeps its first words,
 * which say what went wrong.
 */
export function finalReportText(content: string): string {
  const text = workerReportText(content);
  let status: unknown;
  try {
    status = (JSON.parse(content) as { status?: unknown }).status;
  } catch {
    return text;
  }
  if (status !== 'succeeded' && status !== 'partial') return text;
  const paragraphs = text
    .split(/\r?\n\s*\r?\n/u)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const narration = (sentence: string): boolean =>
    INTERIM_EN.test(sentence)
      ? !TO_KEEP_EN.test(sentence) && !TO_KEEP_JA.test(sentence)
      : INTERIM_JA.test(sentence) && !BEHAVIOUR_JA.test(sentence) && !TO_KEEP_JA.test(sentence);
  // A paragraph goes only when all of it is narration: a result written beside it would be lost.
  const interim = (part: string): boolean =>
    !part.includes('\n') &&
    part
      .split(SENTENCE_END)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence !== '')
      .every(narration);
  const start = paragraphs.findIndex((part) => !interim(part));
  return start < 0 ? (paragraphs.at(-1) ?? '') : paragraphs.slice(start).join('\n\n');
}

/** The first line of that report as plain text. Null when the message is not a report. */
export function finalReportLine(content: string): string | null {
  try {
    if (typeof (JSON.parse(content) as { summary?: unknown }).summary !== 'string') return null;
  } catch {
    return null;
  }
  return firstMarkdownLine(finalReportText(content)) || null;
}

export type WorkerGlance = { state: string; line: string };

type GlanceWorker = Pick<
  WorkerSummary,
  'id' | 'state' | 'reasoningActive' | 'quietSinceMs' | 'currentActivity' | 'liveOutput'
>;

const GLANCE_LINE_CHARS = 160;

/** Unwraps paired emphasis the way Markdown renders it, and nothing else: `test_utils.py`,
 * `snake_case` and `a * b` are not emphasis, so their characters stay. */
function withoutEmphasis(text: string): string {
  return text
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1')
    .replace(/(^|\W)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, '$1$2')
    .replace(/(^|[^*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?!\*)/g, '$1$2')
    .replace(/(^|\W)_(?=[^\s_])(.+?)(?<=[^\s_])_(?!\w)/g, '$1$2');
}

function glanceLine(line: string): string {
  return line.length > GLANCE_LINE_CHARS ? `${line.slice(0, GLANCE_LINE_CHARS)}…` : line;
}

/** How much of one line the glance reads. It runs on every render of every card and messages have
 * no length limit, so a line is cut to this before anything scans it — the emphasis patterns in
 * particular can take time quadratic in the length of what they are given. */
const GLANCE_SCAN_CHARS = GLANCE_LINE_CHARS * 2;

/** One line of `text` from `start` up to `end`, cut to the scan limit and trimmed. */
function scannedLine(text: string, start: number, end: number): string {
  return text.slice(start, Math.min(end, start + GLANCE_SCAN_CHARS)).trim();
}

/** The first `count` non-empty lines, reading only as far into `text` as they reach. */
function leadingLines(text: string, count: number): string[] {
  const lines: string[] = [];
  let start = 0;
  while (lines.length < count) {
    const newline = text.indexOf('\n', start);
    const line = scannedLine(text, start, newline === -1 ? text.length : newline);
    if (line !== '') lines.push(line);
    if (newline === -1) break;
    start = newline + 1;
  }
  return lines;
}

/** The last non-empty line of the Worker's streaming text, as written: the card shows that text
 * raw (`.w-stream`), not as Markdown, so nothing in it is markup to remove. Read from the end. */
function lastStreamLine(text: string): string {
  let end = text.length;
  while (end > 0) {
    const start = text.lastIndexOf('\n', end - 1) + 1;
    const line = scannedLine(text, start, end);
    if (line !== '') return glanceLine(line);
    end = start - 1;
  }
  return '';
}

/** The first non-empty line of a Markdown message as plain prose: without block markers,
 * code-span backticks or emphasis. A code span's contents are kept verbatim, and so is a message
 * that opens with a code fence: its first line is code, shown as written. */
function firstMarkdownLine(text: string): string {
  const lines = leadingLines(text, 2);
  const picked = lines[0] ?? '';
  const fence = /^(?:`{3,}|~{3,})/;
  if (fence.test(picked)) {
    const code = lines[1] ?? '';
    return fence.test(code) ? '' : glanceLine(code);
  }
  return glanceLine(
    picked
      .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
      .split(/(`[^`]+`)/)
      .map((part, index) => (index % 2 === 1 ? part.slice(1, -1) : withoutEmphasis(part)))
      .join('')
      .trim(),
  );
}

function glanceState(worker: GlanceWorker): string {
  switch (worker.state) {
    case 'busy':
      return worker.reasoningActive ? '思考中' : '作業中';
    case 'invited':
    case 'spawning':
      return '準備中';
    case 'ready':
    case 'waiting':
      return '待機中';
    case 'done':
      return '完了';
    case 'failed':
      return '失敗';
    case 'stopped':
      return '停止済み';
  }
}

/**
 * What a zoomed-out Worker card shows in place of its thread (FR-CAN-04): the state in words and
 * the newest thing the Worker did or said, so a far view of the Team reads as who is doing what
 * rather than as a grid of empty cards. A busy Worker's current step or streaming text wins over
 * the thread, since that is what it is doing now.
 */
export function workerGlance(
  worker: GlanceWorker,
  thread: readonly WorkerThreadItem[],
  execution: TeamExecutionSummary | null = null,
): WorkerGlance {
  const phase = workerWorkPhase(worker, execution);
  if (
    execution !== null &&
    !['done', 'failed', 'stopped'].includes(worker.state) &&
    phase !== 'working' &&
    (phase !== null || worker.state === 'busy' || isWaitingExecutionState(execution.state))
  ) {
    return { state: workerStatusLabel(worker, execution), line: '' };
  }
  const state = glanceState(worker);
  const busy = worker.state === 'busy';
  if (busy && worker.quietSinceMs !== undefined)
    return { state: '反応待ち', line: 'しばらく新しい反応がありません' };
  if (busy && worker.currentActivity !== null)
    return { state, line: workStepLabel(worker.currentActivity) };
  if (busy && worker.liveOutput.trim() !== '')
    return { state, line: lastStreamLine(worker.liveOutput) };
  const newest = thread.at(-1);
  if (newest?.kind === 'step') return { state, line: workStepLabel(newest.step.label) };
  if (newest?.kind === 'message') {
    const { content, sourceAgentId } = newest.message;
    return {
      state,
      line: firstMarkdownLine(sourceAgentId === worker.id ? workerReportText(content) : content),
    };
  }
  return {
    state,
    line:
      worker.state === 'ready' || worker.state === 'waiting'
        ? 'まとめ役からの依頼を待っています'
        : '',
  };
}
