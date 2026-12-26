import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type WheelEvent,
} from 'react';
import { TEAM_CHECK_TEXT } from '../../lib/team-check';
import { createPortal } from 'react-dom';
import type { LiveStageApproval } from '../../lib/live-stage';
import {
  REQUEST_NODE_ID,
  layoutStageGraph,
  stageGraphWires,
  stageGroupMembers,
  type StageGraph as StageGraphModel,
  type StageGraphBox,
  type StageGraphEdge,
  type StageGraphLayout,
  type StageGraphNode,
  type StageGraphWire,
  type StageNodeResume,
  type StageNodeState,
  type StageQueueReason,
  type StageResumeHow,
  type StageWaitReason,
} from '../../lib/live-stage-graph';
import { teamResourceWaitText } from '@sprint-coder/contracts';
import type { LiveStageArtifact } from '../../lib/live-stage';
import type { StageMotion } from '../../lib/live-stage-preference';
import {
  BLOCKED_TEXT,
  REDONE_STATUS_TEXT,
  UNVERIFIED_TEXT,
  amountText,
  clockText,
  commandResultText,
  fileWord,
  spanText,
  splitPath,
} from '../../lib/live-stage-view';
import { isStalled, quietMinutes } from '../../lib/quiet-worker';
import { BLOCKED_DEPENDENCY_TEXT } from '../../lib/team-execution-display';
import './stage-graph.css';

// The live stage's main picture while work goes on: how the work hangs together. Lines are one SVG
// (hidden from assistive technology), and everything that can be read or pressed is a button on
// top of it. The component draws what `lib/live-stage-graph.ts` hands it and nothing else: it adds
// no line, no title and no sentence of its own, and it shows neither a percentage nor an expected
// finish.
//
// It is made to lie on the stage's sky: its own background is clear, and only its boxes are
// opaque. The parent owns the selection, the approval cards (the component only draws the line to
// them) and whatever else it wants to say about the selected thing.

/** What is selected: one thing on the picture, or a box that holds several. */
export type StageGraphSelection =
  | { kind: 'node'; node: StageGraphNode }
  | { kind: 'group'; box: StageGraphBox; members: StageGraphNode[] };

export type StageGraphProps = {
  graph: StageGraphModel;
  /** The motion to use, the OS's "reduce motion" already applied (`effectiveStageMotion`). */
  motion: StageMotion;
  /** The clock, for elapsed times and for letting go of a light that has run. */
  now: number;
  /** A node's id, or the id of a box that holds several. Null selects nothing. */
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** The pending approvals as the stage holds them: for the name of one no node is credited with. */
  approvals?: readonly LiveStageApproval[];
  /** Where an approval's card is on screen. With it, a line runs from the node to the card. */
  approvalAnchor?: (approvalId: string) => Element | null;
  /** Bring an approval's card into view: the cards are the parent's. */
  onOpenApproval?: (approvalId: string) => void;
  /**
   * Resume a job that waits for a person: `resume.how` says which resume it is. The button is there
   * only while Main would accept one, and never without this.
   */
  onResume?:
    ((node: StageGraphNode, resume: StageNodeResume & { how: StageResumeHow }) => void) | undefined;
  /** What the button of a resume says. `再開する` when left out. */
  resumeWord?: (how: StageResumeHow) => string;
  /** 上限で止まった工程の知らせ。null でなければ、再開のボタンの代わりに出す。 */
  nodeNotice?: ((node: StageGraphNode) => ReactNode) | undefined;
  /** Where the details of the selection are put. Without it they lie over the picture's corner. */
  detailContainer?: Element | null;
  /**
   * How much of the picture's right side something of the parent's lies over. The picture can then
   * be moved that much further, and what is selected comes out from under it.
   */
  coverRight?: number;
  /** Put at the start of the line above the picture, which is always there. */
  lead?: ReactNode;
  /** Put at the end of the line under the picture, which is always there. */
  tail?: ReactNode;
  /** More about the selection, after what the picture itself says. */
  renderDetail?: (selection: StageGraphSelection) => ReactNode;
  /** The room to lay out in. Measured from the element itself when left out. */
  size?: { width: number; height: number };
  className?: string;
};

const PAD = 14;
/** A record older than this was not seen happening: opening the stage replays nothing. */
const FRESH_WINDOW = 60_000;
/** How long a light, or its still mark, stays after the record arrived. */
const LIGHT_MS = 6_000;
const APPEAR_MS = 1_400;
/** How long boxes take to reach their new places, before approval lines can return. */
const GLIDE_MS = 420;
const NAMED_CHIPS = 8;
/** However many need a person, the line above the picture holds no more buttons than this. */
const MOST_CHIPS = 60;
/** The width the details take when they lie over the picture. The style sheet says the same. */
const FLOAT_WIDTH = 300;
/** How far from the boxes a line that passes them runs. */
const RAIL = 12;

/**
 * What a box shows: its state, with an answer that did part of the work told apart, and so a job
 * that waits for its turn behind one that will not let it begin.
 */
type ShownState = StageNodeState | 'partial' | 'unverified' | 'blocked' | 'redone';

const STATE_WORD: Record<ShownState, string> = {
  approval: '承認待ち',
  running: '進行中',
  queued: '順番待ち',
  blocked: BLOCKED_TEXT,
  standby: '待機中',
  resume: '再開待ち',
  completed: '終了',
  partial: '一部まで',
  unverified: UNVERIFIED_TEXT,
  failed: '失敗',
  redone: REDONE_STATUS_TEXT,
  stopped: '停止',
};
/** The order in which a box that holds several says who is in it. */
const STATE_ORDER: readonly ShownState[] = [
  'approval',
  'failed',
  'resume',
  'blocked',
  'running',
  'queued',
  'standby',
  'partial',
  'unverified',
  'stopped',
  'redone',
  'completed',
];
/** Why a job cannot begin: how the job it waits for, or one further back, ended. */
const BLOCKED_WORD: Record<NonNullable<StageGraphNode['blockedBy']>, string> = {
  failed: '手前の仕事が失敗したため、始められません',
  canceled: '手前の仕事が取り消されたため、始められません',
  unknown: BLOCKED_DEPENDENCY_TEXT,
};
const WAIT_WORD: Record<StageWaitReason, string> = {
  dependencies: '前の仕事を待っています',
  resources: '共用の物が空くのを待っています',
  'write-conflicts': '同じ場所の変更が終わるのを待っています',
  'owner-active': '止まったことの確認を待っています',
};
const QUEUE_WORD: Record<StageQueueReason, string> = {
  'same-worker': '同じ担当の前の仕事が終わるのを待っています',
  'exclusive:full-test': teamResourceWaitText('full-test'),
  'exclusive:game-engine': teamResourceWaitText('game-engine'),
  'exclusive:build': teamResourceWaitText('build'),
  'exclusive:device': teamResourceWaitText('device'),
  global_concurrency: '始める順番を待っています',
  connection_concurrency: '接続先が空くのを待っています',
  verification: '接続の確認を待っています',
  rate_limit: '接続先の利用制限が解けるのを待っています',
  budget: 'Team 全体の上限で待っています',
  recovery: 'アプリの再起動の後、始める順番を待っています',
  automatic_retry: '自動でやり直す順番を待っています',
};
const LINE_WORD: Record<StageGraphEdge['kind'], string> = {
  assigned: '任せた',
  reported: '報告が届いた',
  after: 'これが終わったら始まる',
  made: '行ったこと',
};
const ARTIFACT_WORD = {
  file: '変わったファイル',
  check: '実行したコマンド',
  image: '画像',
} as const;

function artifactWord(artifact: LiveStageArtifact): string {
  return artifact.kind === 'file' ? fileWord(artifact) : ARTIFACT_WORD[artifact.kind];
}

function madeWord(artifact: LiveStageArtifact | null): string {
  return artifact === null ? ARTIFACT_WORD.file : artifactWord(artifact);
}

type Mark = ShownState | 'quiet' | 'request' | 'file' | 'check' | 'check-ng' | 'image' | 'none';

function isQuiet(node: StageGraphNode): boolean {
  return node.quietSince !== null && node.state === 'running';
}

function shownState({
  state,
  partial,
  unverified,
  blockedBy,
  redoneBy,
}: StageGraphNode): ShownState | null {
  if (state === 'queued' && blockedBy !== null) return 'blocked';
  // Failed, and finished by a later Worker: said as both, and not drawn as something to act on.
  if (state === 'failed' && redoneBy !== undefined) return 'redone';
  if (state !== 'completed') return state;
  return partial === true ? 'partial' : unverified === true ? 'unverified' : state;
}

function markOf(node: StageGraphNode): Mark {
  if (node.kind === 'request') return 'request';
  if (node.artifact !== null)
    return node.artifact.kind === 'check' && node.artifact.ok === false
      ? 'check-ng'
      : node.artifact.kind;
  if (isQuiet(node)) return 'quiet';
  return shownState(node) ?? 'none';
}

function stateWord(node: StageGraphNode, now: number): string {
  if (node.kind === 'request') return '依頼';
  if (node.artifact !== null)
    return node.artifact.kind === 'check'
      ? commandResultText(node.artifact.ok, node.artifact.exitCode)
      : artifactWord(node.artifact);
  const state = shownState(node);
  if (state === null) return '記録なし';
  // 検査を通った物と、直す所がある物だけ、箱の言葉を変える。ほかは詳細に書く。
  if (state === 'completed' && node.check === 'passed') return '確認済み';
  if (state === 'completed' && node.check === 'needs_fix') return TEAM_CHECK_TEXT.needs_fix;
  if (node.state === 'approval' && node.approvalIds.length > 1)
    return `承認待ち ${node.approvalIds.length}件`;
  if (isQuiet(node) && node.quietSince !== null) {
    const minutes = quietMinutes(node.quietSince, now);
    return `${isStalled(minutes) ? '動きなし' : '反応なし'} ${minutes}分`;
  }
  return STATE_WORD[state];
}

function timeWord(node: StageGraphNode, now: number): string {
  if (node.kind === 'request') return node.startedAt === null ? '' : clockText(node.startedAt);
  if (node.artifact !== null) return node.endedAt === null ? '' : clockText(node.endedAt);
  if (node.startedAt === null) return '';
  if (node.endedAt !== null) return spanText(node.endedAt - node.startedAt);
  return node.state === 'running' || node.state === 'approval'
    ? spanText(now - node.startedAt)
    : '';
}

function roleWord(node: StageGraphNode): string {
  switch (node.kind) {
    case 'request':
      return '依頼';
    case 'leader':
      return 'AI';
    case 'job':
      return '仕事';
    case 'artifact':
      return node.artifact === null ? '' : artifactWord(node.artifact);
    default:
      return node.role === 'manager' ? '担当（ほかの担当に任せられる）' : '担当';
  }
}

/** The name on the box. The Leader's recorded name is the product's own word for it. */
function nameOf(node: StageGraphNode, solo = false): string {
  return node.kind === 'leader' ? (solo ? '担当' : 'まとめ役') : node.title;
}

/** A file in a list of names: its own name first, which is what a short row has room for. */
function rowName(node: StageGraphNode): string {
  if (node.artifact?.kind !== 'file') return nameOf(node);
  const { dir, name } = splitPath(node.title);
  return dir === '' ? name : `${name} · ${dir}`;
}

/** What the box says under its name: what it does, or why it waits. */
function lineOf(node: StageGraphNode): string | null {
  if (node.state === 'queued') {
    // It does not wait for the job before it: as the plan stands, that job will not complete.
    if (node.blockedBy !== null) return BLOCKED_WORD[node.blockedBy];
    if (node.waitReason !== null) return WAIT_WORD[node.waitReason];
    if (node.queueReason !== null) return QUEUE_WORD[node.queueReason];
  }
  return node.line === '' ? null : node.line;
}

function MarkIcon({ mark }: { mark: Mark }) {
  const shape: Record<Mark, ReactNode> = {
    running: (
      <>
        <circle cx="8" cy="8" r="6" fill="none" strokeWidth="1.6" />
        <circle cx="8" cy="8" r="2.6" stroke="none" />
      </>
    ),
    approval: <path d="M8 1.2 14.8 8 8 14.8 1.2 8Z M8 4.6v4.2 M8 10.6v1" fill="none" />,
    queued: <circle cx="8" cy="8" r="6" fill="none" strokeDasharray="2.2 2.5" />,
    blocked: (
      <>
        <circle cx="8" cy="8" r="6" fill="none" />
        <path d="M3.9 12.1 12.1 3.9" fill="none" />
      </>
    ),
    standby: <path d="M2.5 8h11" fill="none" />,
    resume: <path d="M5.4 3v10 M10.6 3v10" fill="none" strokeWidth="2.4" />,
    completed: (
      <>
        <circle cx="8" cy="8" r="7" stroke="none" />
        <path d="M4.6 8.2 7 10.6 11.4 5.8" fill="none" className="sg-mark-cut" />
      </>
    ),
    partial: (
      <>
        <circle cx="8" cy="8" r="6" fill="none" />
        <path d="M8 2a6 6 0 0 0 0 12Z" stroke="none" />
      </>
    ),
    unverified: (
      <>
        <circle cx="8" cy="8" r="6" fill="none" />
        <path d="M8 4.6v4.2 M8 11.2v.2" fill="none" />
      </>
    ),
    failed: (
      <>
        <rect x="1.5" y="1.5" width="13" height="13" rx="2.5" fill="none" />
        <path d="M5 5l6 6 M11 5l-6 6" fill="none" />
      </>
    ),
    // The mark of a failure, with the check of what came after it.
    redone: (
      <>
        <rect x="1.5" y="1.5" width="13" height="13" rx="2.5" fill="none" />
        <path d="M4.6 8.2 7 10.6 11.4 5.8" fill="none" />
      </>
    ),
    stopped: <rect x="3.5" y="3.5" width="9" height="9" rx="1" stroke="none" />,
    quiet: <path d="M8 1.8 14.8 14H1.2Z M8 6.4v3.6 M8 11.6v.6" fill="none" />,
    request: <path d="M2 3h12v8H7l-3 3v-3H2Z" fill="none" />,
    file: <path d="M4 1.5h5l3 3v10H4Z M9 1.5v3h3" fill="none" />,
    check: <path d="M2.5 4.5 6 8l-3.5 3.5 M8 12h5.5" fill="none" />,
    'check-ng': <path d="M2.5 4.5 6 8l-3.5 3.5 M9 9.5l4 4 M13 9.5l-4 4" fill="none" />,
    image: (
      <>
        <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" />
        <path d="M2 11.5 6 7.5l3 3 2-2 3 3" fill="none" />
      </>
    ),
    none: <circle cx="8" cy="8" r="1.6" stroke="none" />,
  };
  return (
    <svg className={`sg-mark is-${mark}`} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {shape[mark]}
    </svg>
  );
}

function FileName({ path, deleted = false }: { path: string; deleted?: boolean | undefined }) {
  const { dir, name } = splitPath(path);
  const under = [deleted ? '削除' : '', dir].filter(Boolean).join(' · ');
  return (
    <span className={`sg-file${deleted ? ' is-gone' : ''}`}>
      <b>{name}</b>
      {under !== '' && <small>{under}</small>}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------
// Lines

type Point = { x: number; y: number };
type WireShape = { id: string; d: string; mid: Point; forward: boolean };

const KIND_OFFSET: Record<StageGraphEdge['kind'], number> = {
  assigned: -7,
  reported: 7,
  after: 0,
  made: 0,
};

function curve(from: Point, to: Point): string {
  const k = (to.x - from.x) / 2;
  return `C${from.x + k} ${from.y} ${to.x - k} ${to.y} ${to.x} ${to.y}`;
}

/** A free height in a column, nearest to `near`: between two boxes, above the first or below the last. */
function lanePast(column: readonly StageGraphBox[], near: number): number {
  const sorted = [...column].sort((a, b) => a.y - b.y);
  const first = sorted[0];
  const last = sorted.at(-1);
  if (first === undefined || last === undefined) return near;
  const free = [first.y - 6, last.y + last.height + 6];
  sorted.forEach((box, index) => {
    const next = sorted[index + 1];
    if (next !== undefined) free.push((box.y + box.height + next.y) / 2);
  });
  return free.reduce((best, y) => (Math.abs(y - near) < Math.abs(best - near) ? y : best));
}

function wireShapes(wires: readonly StageGraphWire[], layout: StageGraphLayout): WireShape[] {
  const boxes = new Map(layout.boxes.map((box) => [box.id, box]));
  const columns: StageGraphBox[][] = [];
  for (const box of layout.boxes) (columns[box.column] ??= []).push(box);
  return wires.flatMap((wire) => {
    const a = boxes.get(wire.from);
    const b = boxes.get(wire.to);
    if (a === undefined || b === undefined) return [];
    const off = KIND_OFFSET[wire.kind];
    const port = (box: StageGraphBox, right: boolean): Point => ({
      x: right ? box.x + box.width : box.x,
      y: box.y + box.height / 2 + Math.max(-box.height / 2 + 6, Math.min(box.height / 2 - 6, off)),
    });
    if (a.column === b.column && a.y + a.height <= b.y && wire.from === REQUEST_NODE_ID) {
      // The request above the Leader: straight down.
      const x = a.x + Math.min(a.width, b.width) / 2;
      return [
        {
          id: wire.id,
          d: `M${x} ${a.y + a.height}L${x} ${b.y}`,
          mid: { x, y: (a.y + a.height + b.y) / 2 },
          forward: true,
        },
      ];
    }
    if (a.column === b.column) {
      // Both in one column: out of the right side and back in.
      const from = port(a, true);
      const to = port(b, true);
      const out = Math.max(from.x, to.x) + 28;
      return [
        {
          id: wire.id,
          d: `M${from.x} ${from.y}C${out} ${from.y} ${out} ${to.y} ${to.x} ${to.y}`,
          mid: { x: out - 7, y: (from.y + to.y) / 2 },
          forward: true,
        },
      ];
    }
    const forward = a.column < b.column;
    const from = port(a, forward);
    const to = port(b, !forward);
    let at = from;
    let d = `M${from.x} ${from.y}`;
    let mid: Point | null = null;
    const step = forward ? 1 : -1;
    // Work handed past other boxes runs along a rail above them, and what comes back along one
    // below: many such lines share the rail instead of threading between the boxes.
    const railed = wire.passes > 0 && (wire.kind === 'assigned' || wire.kind === 'reported');
    const passed = railed
      ? columns.slice(Math.min(a.column, b.column) + 1, Math.max(a.column, b.column)).flat()
      : [];
    const first = passed[0];
    if (first !== undefined) {
      const y =
        wire.kind === 'assigned'
          ? Math.min(...passed.map((box) => box.y)) - RAIL
          : Math.max(...passed.map((box) => box.y + box.height)) + RAIL;
      const left = Math.min(...passed.map((box) => box.x)) - 8;
      const right = Math.max(...passed.map((box) => box.x + box.width)) + 8;
      const enter = { x: forward ? left : right, y };
      const leave = { x: forward ? right : left, y };
      return [
        {
          id: wire.id,
          d: `M${from.x} ${from.y}${curve(from, enter)}L${leave.x} ${leave.y}${curve(leave, to)}`,
          mid: { x: (enter.x + leave.x) / 2, y },
          forward,
        },
      ];
    }
    for (let column = a.column + step; column !== b.column; column += step) {
      const between = columns[column];
      const head = between?.[0];
      if (between === undefined || head === undefined) continue;
      const span = column - a.column;
      const whole = b.column - a.column;
      const y = lanePast(between, from.y + ((to.y - from.y) * span) / whole);
      const enter = { x: forward ? head.x - 6 : head.x + head.width + 6, y };
      const leave = { x: forward ? head.x + head.width + 6 : head.x - 6, y };
      d += `${curve(at, enter)}L${leave.x} ${leave.y}`;
      mid ??= { x: (at.x + enter.x) / 2, y: (at.y + enter.y) / 2 };
      at = leave;
    }
    d += curve(at, to);
    mid ??= { x: (at.x + to.x) / 2, y: (at.y + to.y) / 2 };
    return [{ id: wire.id, d, mid, forward }];
  });
}

// ---------------------------------------------------------------------------------------------
// What has just happened

type Seen = {
  graph: StageGraphModel;
  records: ReadonlySet<string>;
  nodes: ReadonlySet<string>;
  /** Record keys and node ids that arrived while the picture was open, and when. */
  fresh: ReadonlyMap<string, number>;
};

function recordKeys(graph: StageGraphModel): Map<string, number | null> {
  const keys = new Map<string, number | null>();
  for (const edge of graph.edges)
    if (edge.kind === 'assigned' || edge.kind === 'reported')
      for (const record of edge.records) keys.set(`${edge.kind}|${record.id}`, record.at);
  return keys;
}

function seenOf(graph: StageGraphModel): Seen {
  return {
    graph,
    records: new Set(recordKeys(graph).keys()),
    nodes: new Set(graph.nodes.map(({ id }) => id)),
    fresh: new Map(),
  };
}

/** What is new since `seen`. Only what is recorded as recent counts: an old record that arrives late is history. */
function seenNext(seen: Seen, graph: StageGraphModel, now: number): Seen {
  const recent = (at: number | null) => at === null || now - at <= FRESH_WINDOW;
  const fresh = new Map([...seen.fresh].filter(([, at]) => now - at <= LIGHT_MS));
  const records = recordKeys(graph);
  for (const [key, at] of records) if (!seen.records.has(key) && recent(at)) fresh.set(key, now);
  for (const { id, assignedAt, startedAt } of graph.nodes)
    if (!seen.nodes.has(id) && recent(assignedAt ?? startedAt)) fresh.set(`node|${id}`, now);
  return {
    graph,
    records: new Set(records.keys()),
    nodes: new Set(graph.nodes.map(({ id }) => id)),
    fresh,
  };
}

// ---------------------------------------------------------------------------------------------
// Boxes

type BoxProps = {
  box: StageGraphBox;
  node: StageGraphNode;
  now: number;
  selected: boolean;
  /** One AI working alone is not anybody's lead. */
  solo: boolean;
  /** Where it grows from when it has just appeared: the offset to what handed it its work. */
  appear: Point | null;
  onPick: (id: string) => void;
};

type Place = { x: number; y: number; width: number; height: number };

function focusIsVisible(element: Element): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return false;
  }
}

function placed(box: StageGraphBox, appear: Point | null = null): CSSProperties {
  return {
    left: box.x,
    top: box.y,
    width: box.width,
    height: box.height,
    ...(appear === null ? {} : { '--fx': `${appear.x}px`, '--fy': `${appear.y}px` }),
  } as CSSProperties;
}

const NodeBox = memo(function NodeBox({
  box,
  node,
  now,
  selected,
  solo,
  appear,
  onPick,
}: BoxProps) {
  const word = stateWord(node, now);
  const time = timeWord(node, now);
  const name = nameOf(node, solo);
  const line = lineOf(node);
  const files = node.files;
  const first = files?.shown[0];
  // One AI alone has each file it changed beside it already.
  const changed =
    solo || files === null
      ? null
      : first === undefined
        ? `変わったファイル ${amountText(files.total, files.atLeast === true, ' 件')}`
        : `${splitPath(first).name}${files.removed?.includes(first) ? '（削除）' : ''}${
            files.total > 1
              ? ` ほか ${amountText(files.total - 1, files.atLeast === true, ' 件')}`
              : ''
          }`;
  const large = box.form === 'large';
  const full = large || box.form === 'full';
  // A Worker's box is named by its role: what it was asked to do stands under the name.
  const ask =
    full && node.kind === 'agent' && node.text !== null && node.text !== name ? node.text : null;
  // The foot of a box: what it says, and what it changed. A large box has two lines for them. A
  // full one has two as well, unless a Worker's name or what was asked stands above them: then
  // one, for what it says or else what it changed.
  const crowded = !large && (node.who !== null || ask !== null);
  // The one file it changed is not named again under a line that names it already.
  const said =
    line !== null &&
    files?.total === 1 &&
    files.removed === undefined &&
    first !== undefined &&
    line.includes(splitPath(first).name);
  const fileLine = (crowded && line !== null) || said ? null : changed;
  const lineRows = crowded || fileLine !== null ? 1 : 2;
  return (
    <button
      type="button"
      className={`sg-node is-${box.form} is-${shownState(node) ?? 'plain'} kind-${node.kind}${
        isQuiet(node) ? ' is-quiet' : ''
      }${selected ? ' is-selected' : ''}${appear === null ? '' : ' is-new'}`}
      style={
        box.titleLines > 0
          ? ({ ...placed(box, appear), '--lines': box.titleLines } as CSSProperties)
          : placed(box, appear)
      }
      data-node={node.id}
      aria-pressed={selected}
      onClick={() => onPick(node.id)}
    >
      <span className="sg-state">
        <MarkIcon mark={markOf(node)} />
        <em>{word}</em>
        {box.form === 'compact' && node.who !== null && <span className="sg-who">{node.who}</span>}
        {box.form !== 'line' && time !== '' && <time>{time}</time>}
      </span>
      {node.artifact?.kind === 'file' ? (
        <FileName path={node.title} />
      ) : node.artifact?.kind === 'image' ? null : (
        <span
          className={`sg-title${node.artifact?.kind === 'check' ? ' is-code' : ''}${
            ask === null ? '' : ' is-one'
          }`}
        >
          {name}
        </span>
      )}
      {ask !== null && <span className="sg-ask">{ask}</span>}
      {full && node.who !== null && <span className="sg-who">{node.who}</span>}
      {full && (line !== null || fileLine !== null) && (
        <span className="sg-foot">
          {line !== null && (
            <span className={`sg-line${lineRows === 1 ? ' is-one' : ''}`}>{line}</span>
          )}
          {fileLine !== null && <span className="sg-files">{fileLine}</span>}
        </span>
      )}
    </button>
  );
});

function countsText(members: readonly StageGraphNode[]): string {
  // Commands have no state: how they ended is what there is to count.
  if (members.every(({ artifact }) => artifact?.kind === 'check')) {
    const ended = (ok: boolean | null) =>
      members.filter(({ artifact }) => artifact?.ok === ok).length;
    return [
      ended(false) > 0 ? `${commandResultText(false, null)} ${ended(false)}` : '',
      ended(true) > 0 ? `${commandResultText(true, null)} ${ended(true)}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  const quiet = members.filter(isQuiet).length;
  const parts: string[] = [];
  for (const state of STATE_ORDER) {
    const count = members.filter((item) => shownState(item) === state).length;
    if (count > 0) parts.push(`${STATE_WORD[state]} ${count}`);
    if (state === 'approval' && quiet > 0) parts.push(`反応なし ${quiet}`);
  }
  return parts.join(' · ');
}

function groupName(members: readonly StageGraphNode[]): string {
  const head = members[0];
  if (head?.artifact != null) return `${ARTIFACT_WORD[head.artifact.kind]} ${members.length}`;
  return `${head?.kind === 'job' ? '仕事' : '担当'} ${members.length}`;
}

type GroupProps = {
  box: StageGraphBox;
  /** In the picture's own order, for the marks. */
  members: readonly StageGraphNode[];
  /** Those that need eyes first, for the names. */
  ordered: readonly StageGraphNode[];
  now: number;
  selectedId: string | null;
  fresh: ReadonlySet<string>;
  onPick: (id: string) => void;
};

const GroupBox = memo(function GroupBox({
  box,
  members,
  ordered,
  now,
  selectedId,
  fresh,
  onPick,
}: GroupProps) {
  const counts = countsText(members);
  const holds = members.some(({ id }) => id === selectedId);
  // A named member leaves its row when another needs eyes more. The keyboard was on that row: it
  // goes to the member's mark, or to the head, instead of falling to the document.
  const rootRef = useRef<HTMLDivElement>(null);
  const namedFocus = useRef<string | null>(null);
  useEffect(() => {
    const id = namedFocus.current;
    const root = rootRef.current;
    if (id === null || root === null) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    namedFocus.current = null;
    const dot = [...root.querySelectorAll<HTMLElement>('.sg-dot')].find(
      ({ dataset }) => dataset.node === id,
    );
    (dot ?? root.querySelector<HTMLElement>('.sg-group-head'))?.focus({ preventScroll: true });
  });
  // One stop for the keyboard per box: the arrow keys walk its marks.
  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    const step =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? -1
          : 0;
    if (step === 0) return;
    const dots = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
    const next = dots[dots.indexOf(event.target as HTMLButtonElement) + step];
    if (next === undefined) return;
    event.preventDefault();
    next.focus();
  };
  return (
    <div
      className={`sg-group is-${box.form}${box.rows > 0 ? ' has-names' : ''}${
        selectedId === box.id ? ' is-selected' : ''
      }${
        holds ? ' is-holding' : ''
      }${members.some(({ state }) => state === 'approval') ? ' has-approval' : ''}`}
      style={placed(box)}
      data-box={box.id}
      ref={rootRef}
    >
      <button
        type="button"
        className="sg-group-head"
        aria-pressed={selectedId === box.id}
        onClick={() => onPick(box.id)}
      >
        <b>{groupName(members)}</b>
        {counts !== '' && <span>{counts}</span>}
      </button>
      {box.form === 'group' && (
        <span className="sg-dots" role="group" aria-label="ひとりずつ" onKeyDown={onKeyDown}>
          {members.map((node, index) => (
            <button
              key={node.id}
              type="button"
              className={`sg-dot is-${shownState(node) ?? 'plain'}${isQuiet(node) ? ' is-quiet' : ''}${
                node.id === selectedId ? ' is-selected' : ''
              }${fresh.has(node.id) ? ' is-new' : ''}`}
              data-node={node.id}
              tabIndex={index === 0 ? 0 : -1}
              aria-pressed={node.id === selectedId}
              aria-label={`${stateWord(node, now)}、${nameOf(node)}`}
              title={`${stateWord(node, now)} ${nameOf(node)}`}
              onClick={() => onPick(node.id)}
            >
              <MarkIcon mark={markOf(node)} />
            </button>
          ))}
        </span>
      )}
      {/* Without its marks a group still names those to see first, in the height it was given. */}
      {ordered.slice(0, box.rows).map((node) => (
        <button
          key={node.id}
          type="button"
          className={`sg-named is-${shownState(node) ?? 'plain'}${isQuiet(node) ? ' is-quiet' : ''}${
            node.id === selectedId ? ' is-selected' : ''
          }`}
          aria-pressed={node.id === selectedId}
          onFocus={() => (namedFocus.current = node.id)}
          onBlur={() => (namedFocus.current = null)}
          onClick={() => onPick(node.id)}
        >
          <MarkIcon mark={markOf(node)} />
          <em>{stateWord(node, now)}</em>
          <span>{rowName(node)}</span>
        </button>
      ))}
    </div>
  );
});

// ---------------------------------------------------------------------------------------------
// Details

type Link = { key: string; text: string; when: string; otherId: string; other: string };

function linksOf(graph: StageGraphModel, id: string): Link[] {
  const solo = graph.mode === 'solo';
  const names = new Map(graph.nodes.map((node) => [node.id, nameOf(node, solo)]));
  return graph.edges.flatMap((edge) => {
    if (edge.from !== id && edge.to !== id) return [];
    const outward = edge.from === id;
    const otherId = outward ? edge.to : edge.from;
    const other = names.get(otherId) ?? '';
    const times = edge.records.flatMap((record) =>
      'at' in record && record.at !== null ? [record.at] : [],
    );
    const last = times.length === 0 ? null : Math.max(...times);
    const failed =
      edge.kind === 'reported'
        ? edge.records.filter(({ status }) => status === 'failed').length
        : 0;
    const count = edge.records.length > 1 ? ` ${edge.records.length}件` : '';
    const text =
      edge.kind === 'assigned'
        ? outward
          ? `任せた${count}`
          : `任された${count}`
        : edge.kind === 'reported'
          ? failed === edge.records.length
            ? outward
              ? `失敗を報告した${count}`
              : `失敗の報告が届いた${count}`
            : `${outward ? '報告した' : '報告が届いた'}${count}${failed > 0 ? `（失敗 ${failed}件）` : ''}`
          : edge.kind === 'after'
            ? edge.records.every(
                (record) => record.source === 'dependency' && record.waits === 'order',
              )
              ? outward
                ? '順番が後の仕事（待たずに始まる）'
                : '順番が前の仕事（待たずに始まる）'
              : outward
                ? 'これが終わったら始まる'
                : 'これが終わってから始まる'
            : outward
              ? madeWord(graph.nodes.find((node) => node.id === otherId)?.artifact ?? null)
              : '行った';
    return [{ key: edge.id, text, when: last === null ? '' : clockText(last), otherId, other }];
  });
}

function Detail({
  graph,
  selection,
  now,
  onSelect,
  onOpenApproval,
  onResume,
  resumeWord,
  nodeNotice,
  approvals,
  onClose,
  children,
}: {
  graph: StageGraphModel;
  selection: StageGraphSelection;
  now: number;
  onSelect: (id: string | null) => void;
  onOpenApproval: StageGraphProps['onOpenApproval'];
  onResume: StageGraphProps['onResume'];
  resumeWord: StageGraphProps['resumeWord'];
  nodeNotice: StageGraphProps['nodeNotice'];
  approvals: StageGraphProps['approvals'];
  onClose: () => void;
  children: ReactNode;
}) {
  const close = (
    <button type="button" className="sg-close" onClick={onClose}>
      閉じる
    </button>
  );
  if (selection.kind === 'group') {
    const { members } = selection;
    return (
      <section className="sg-detail" aria-label="選んだまとまり" data-testid="stage-graph-detail">
        <header>
          <span className="sg-eyebrow">{countsText(members)}</span>
          {close}
        </header>
        <h3>{groupName(members)}</h3>
        <ul className="sg-members">
          {members.map((node) => (
            <li key={node.id}>
              <button type="button" className="sg-named" onClick={() => onSelect(node.id)}>
                <MarkIcon mark={markOf(node)} />
                <em>{stateWord(node, now)}</em>
                <span>{rowName(node)}</span>
              </button>
            </li>
          ))}
        </ul>
        {children}
      </section>
    );
  }
  const { node } = selection;
  const name = nameOf(node, graph.mode === 'solo');
  const links = linksOf(graph, node.id);
  const line = lineOf(node);
  const time = timeWord(node, now);
  const { resume } = node;
  const how = resume?.how ?? null;
  const notice = nodeNotice?.(node) ?? null;
  return (
    <section className="sg-detail" aria-label="選んだ物の詳細" data-testid="stage-graph-detail">
      <header>
        <span className="sg-eyebrow">{roleWord(node)}</span>
        {close}
      </header>
      <h3>
        {node.artifact?.kind === 'file' ? (
          <FileName path={node.title} deleted={node.artifact.deleted} />
        ) : (
          name
        )}
      </h3>
      {node.who !== null && <p className="sg-who">{node.who}</p>}
      {node.kind !== 'request' && node.artifact?.kind !== 'file' && (
        <p
          className={`sg-state is-${shownState(node) ?? 'plain'}${isQuiet(node) ? ' is-quiet' : ''}`}
        >
          <MarkIcon mark={markOf(node)} />
          <em>{stateWord(node, now)}</em>
          {time !== '' && <time>{time}</time>}
        </p>
      )}
      {onOpenApproval !== undefined && node.approvalIds.length > 0 && (
        <p className="sg-acts">
          {node.approvalIds.map((id) => {
            // Several approvals are told apart by what each asks for, as its card says it.
            const what = approvals?.find((approval) => approval.id === id)?.target ?? '';
            return (
              <button
                key={id}
                type="button"
                className="sg-act"
                title={what === '' ? undefined : what}
                onClick={() => onOpenApproval(id)}
              >
                <b>承認を見る</b>
                {node.approvalIds.length > 1 && what !== '' && <span>{what}</span>}
              </button>
            );
          })}
        </p>
      )}
      {notice}
      {notice === null && resume !== null && how !== null && onResume !== undefined && (
        <button type="button" className="sg-act" onClick={() => onResume(node, { ...resume, how })}>
          <b>{resumeWord?.(how) ?? '再開する'}</b>
        </button>
      )}
      {shownState(node) === 'redone' && (
        <p className="sg-line" data-testid="stage-graph-redone">
          この後、{node.redoneBy} がやり直して完了しました。
        </p>
      )}
      {node.check !== undefined && (
        <p className="sg-line" data-testid="stage-graph-check">
          確認: {TEAM_CHECK_TEXT[node.check]}
        </p>
      )}
      {line !== null && <p className="sg-line">{line}</p>}
      {node.text !== null && node.text !== name && (
        <>
          <h4>{node.kind === 'request' ? '依頼の文' : '任された内容'}</h4>
          <p className="sg-text">{node.text}</p>
        </>
      )}
      {node.files !== null && (
        <>
          <h4>
            変わったファイル {amountText(node.files.total, node.files.atLeast === true)}
            {node.files.partial && <small>途中の記録</small>}
          </h4>
          <ul className="sg-filelist">
            {node.files.shown.map((path) => (
              <li key={path}>
                <FileName path={path} deleted={node.files?.removed?.includes(path)} />
              </li>
            ))}
            {node.files.total > node.files.shown.length && (
              <li className="sg-more">
                ほか{' '}
                {amountText(
                  node.files.total - node.files.shown.length,
                  node.files.atLeast === true,
                  ' 件',
                )}
              </li>
            )}
          </ul>
        </>
      )}
      {links.length > 0 && (
        <>
          <h4>つながり</h4>
          <ul className="sg-links-list">
            {links.map((link) => (
              <li key={link.key}>
                <button type="button" onClick={() => onSelect(link.otherId)}>
                  <em>{link.text}</em>
                  <span>{link.other}</span>
                  {link.when !== '' && <time>{link.when}</time>}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {children}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------

function useMeasuredSize(given: StageGraphProps['size']) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (element === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      setSize((current) =>
        current.width === width && current.height === height ? current : { width, height },
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, size: given ?? size };
}

type ApprovalLine = { id: string; d: string; end: Point };

/** Whether a box of both placements stands elsewhere in the same room. */
function movedInPlace(before: StageGraphLayout, after: StageGraphLayout): boolean {
  const room = (key: string) => key.slice(0, key.indexOf(':'));
  if (room(before.key) !== room(after.key)) return false;
  const was = new Map(before.boxes.map((box) => [box.id, box]));
  return after.boxes.some((box) => {
    const old = was.get(box.id);
    return (
      old !== undefined &&
      (old.x !== box.x || old.y !== box.y || old.width !== box.width || old.height !== box.height)
    );
  });
}

/** The nearest box that scrolls or cuts the element, as far as it is on screen. */
function clipOf(element: Element): { top: number; bottom: number } | null {
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'hidden')
      return parent.getBoundingClientRect();
  }
  return null;
}

export function StageGraph({
  graph,
  motion,
  now,
  selectedId,
  onSelect,
  approvals,
  approvalAnchor,
  onOpenApproval,
  onResume,
  resumeWord,
  nodeNotice,
  detailContainer,
  coverRight = 0,
  lead,
  tail,
  renderDetail,
  size: givenSize,
  className,
}: StageGraphProps) {
  const rootRef = useRef<HTMLElement>(null);
  const { ref: viewRef, size } = useMeasuredSize(givenSize);
  const arrowId = `sg-arrow-${useId().replace(/[^a-zA-Z0-9]/gu, '')}`;

  // The placement is kept while nothing that moves a box has changed: a new state moves nothing.
  const room = useMemo(
    () => ({
      width: Math.max(0, size.width - PAD * 2),
      height: Math.max(0, size.height - PAD * 2),
    }),
    [size.width, size.height],
  );
  const [kept, setKept] = useState<StageGraphLayout | null>(null);
  const layout = layoutStageGraph(graph, room, kept);
  // When somebody joins and the others make room, they glide to their new places: a box that
  // jumps reads as another box. A new size of the room moves them at once.
  const [gliding, setGliding] = useState(false);
  if (layout !== kept) {
    if (motion === 'full' && kept !== null && movedInPlace(kept, layout)) setGliding(true);
    setKept(layout);
  }
  useEffect(() => {
    if (!gliding) return;
    const timer = setTimeout(() => setGliding(false), GLIDE_MS + 80);
    return () => clearTimeout(timer);
  }, [gliding, layout]);

  const [seen, setSeen] = useState(() => seenOf(graph));
  if (seen.graph !== graph) setSeen(seenNext(seen, graph, now));

  const wires = useMemo(() => stageGraphWires(graph, layout), [graph, layout]);
  const shapes = useMemo(
    () => new Map(wireShapes(wires, layout).map((shape) => [shape.id, shape])),
    [wires, layout],
  );
  const nodes = useMemo(() => new Map(graph.nodes.map((node) => [node.id, node])), [graph]);
  const boxes = useMemo(() => new Map(layout.boxes.map((box) => [box.id, box])), [layout]);
  const groups = useMemo(
    () =>
      new Map(
        layout.boxes
          .filter(({ nodeIds }) => nodeIds.length > 1)
          .map((box) => [
            box.id,
            {
              members: box.nodeIds.flatMap((id) => nodes.get(id) ?? []),
              ordered: stageGroupMembers(graph, box),
            },
          ]),
      ),
    [graph, layout, nodes],
  );

  const selectedBoxId =
    selectedId === null
      ? null
      : (layout.boxOf.get(selectedId) ?? (boxes.has(selectedId) ? selectedId : null));
  const selection = useMemo((): StageGraphSelection | null => {
    if (selectedId === null) return null;
    const node = nodes.get(selectedId);
    if (node !== undefined) return { kind: 'node', node };
    const box = boxes.get(selectedId);
    const group = groups.get(selectedId);
    return box === undefined || group === undefined
      ? null
      : { kind: 'group', box, members: [...group.ordered] };
  }, [selectedId, nodes, boxes, groups]);

  const floating = selection !== null && detailContainer == null;
  // What lies over the picture's right side: its own details, or something of the parent's.
  const cover = floating ? FLOAT_WIDTH + PAD : Math.max(0, coverRight);
  const pick = useCallback(
    (id: string) => onSelect(id === selectedId ? null : id),
    [onSelect, selectedId],
  );

  // What is lit now: a line whose record has just arrived, and a box that has just appeared.
  const lit = useMemo(() => {
    const records = new Set<string>();
    const fresh = new Set<string>();
    for (const [key, at] of seen.fresh) {
      if (now - at > (key.startsWith('node|') ? APPEAR_MS : LIGHT_MS)) continue;
      if (key.startsWith('node|')) fresh.add(key.slice(5));
      else records.add(key);
    }
    const lines = new Set<string>();
    if (records.size > 0)
      for (const wire of wires)
        if (
          wire.edges.some((edge) =>
            edge.records.some((record) => records.has(`${edge.kind}|${record.id}`)),
          )
        )
          lines.add(wire.id);
    return { lines, fresh };
  }, [seen, now, wires]);

  // The lines on the picture: to the next column, and what waits for what. A line that would pass
  // other boxes is drawn for what is selected, and while its record is arriving.
  const shown = useMemo(
    () =>
      wires.flatMap((wire) => {
        const shape = shapes.get(wire.id);
        if (shape === undefined) return [];
        const on =
          selectedBoxId !== null && (wire.from === selectedBoxId || wire.to === selectedBoxId);
        const isLit = lit.lines.has(wire.id);
        return wire.passes === 0 || wire.kind === 'after' || on || isLit
          ? [{ wire, shape, on, isLit }]
          : [];
      }),
    [wires, shapes, selectedBoxId, lit],
  );

  const appearOf = (box: StageGraphBox, node: StageGraphNode): Point | null => {
    if (!lit.fresh.has(node.id)) return null;
    const from =
      node.parentId === null ? undefined : boxes.get(layout.boxOf.get(node.parentId) ?? '');
    return from === undefined
      ? { x: 0, y: 0 }
      : {
          x: from.x + from.width / 2 - (box.x + box.width / 2),
          y: from.y + from.height / 2 - (box.y + box.height / 2),
        };
  };

  // Those that need a person first, said above the picture whatever is in view below.
  const attention = useMemo(() => {
    const rank = (node: StageGraphNode) =>
      node.approvalIds.length > 0
        ? 0
        : isQuiet(node)
          ? 1
          : shownState(node) === 'failed'
            ? 2
            : node.state === 'resume'
              ? 3
              : 9;
    const urgent = graph.nodes
      .map((node, index) => ({ node, index, rank: rank(node) }))
      .filter((item) => item.rank < 9)
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(({ node }) => node);
    const placedApprovals = graph.nodes.reduce((sum, node) => sum + node.approvalIds.length, 0);
    return { urgent, approvals: placedApprovals + graph.unplacedApprovalIds.length };
  }, [graph]);

  /** Moves the picture, as little as it takes, until the place is in the part that can be seen. */
  const aim = useCallback(
    (place: Place, from: { left: number; top: number }) => {
      const view = viewRef.current;
      if (view === null) return from;
      let { left, top } = from;
      const width = Math.max(place.width + PAD * 2, view.clientWidth - cover);
      const x = PAD + place.x;
      if (x + place.width + PAD > left + width) left = x + place.width + PAD - width;
      if (x - PAD < left) left = Math.max(0, x - PAD);
      const y = PAD + place.y;
      if (y + place.height + PAD > top + view.clientHeight)
        top = y + place.height + PAD - view.clientHeight;
      if (y - PAD < top) top = Math.max(0, y - PAD);
      return { left, top };
    },
    [viewRef, cover],
  );
  const reveal = useCallback(
    (place: Place) => {
      const view = viewRef.current;
      if (view === null) return;
      const to = aim(place, { left: view.scrollLeft, top: view.scrollTop });
      view.scrollLeft = to.left;
      view.scrollTop = to.top;
    },
    [viewRef, aim],
  );
  // The picture follows the selection.
  useEffect(() => {
    const box = selectedId === null ? undefined : boxes.get(selectedBoxId ?? '');
    if (box !== undefined) reveal(box);
  }, [selectedId, selectedBoxId, boxes, reveal]);
  // With nothing selected it opens on whoever waits for the person, or else on whoever is at
  // work, and goes to a new wait for the person when one comes up.
  const waitingIds = attention.urgent
    .filter(({ approvalIds }) => approvalIds.length > 0)
    .map(({ id }) => id);
  const waitingKey = JSON.stringify(waitingIds);
  const opened = useRef(false);
  useEffect(() => {
    if (size.width === 0 || selectedId !== null) return;
    const again = opened.current;
    const first = again
      ? undefined
      : graph.nodes.find(({ state, kind }) => state === 'running' && kind !== 'leader')?.id;
    opened.current = true;
    const places = (
      waitingIds.length > 0 ? waitingIds : first === undefined ? [] : [first]
    ).flatMap((id) => boxes.get(layout.boxOf.get(id) ?? '') ?? []);
    const head = places[0];
    const view = viewRef.current;
    if (head === undefined || view === null) return;
    const x = Math.min(...places.map((box) => box.x));
    const y = Math.min(...places.map((box) => box.y));
    const all = {
      x,
      y,
      width: Math.max(...places.map((box) => box.x + box.width)) - x,
      height: Math.max(...places.map((box) => box.y + box.height)) - y,
    };
    // As many of those that wait as can be seen together, the first of them whole. A picture
    // that is being watched glides there when things may move; it opens where it is to be.
    const to = aim(head, aim(all, { left: view.scrollLeft, top: view.scrollTop }));
    if (to.left === view.scrollLeft && to.top === view.scrollTop) return;
    if (again && motion === 'full' && typeof view.scrollTo === 'function')
      view.scrollTo({ ...to, behavior: 'smooth' });
    else {
      view.scrollLeft = to.left;
      view.scrollTop = to.top;
    }
    // Only a new wait, a new size or a new cover moves the picture by itself: not every record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingKey, size.width, size.height, cover, layout.key]);

  // Lines to the approval cards, which are the parent's and anywhere on screen: measured, never
  // assumed. Measuring waits for the frame, so the cards have been laid out. A line is drawn only
  // from a box that is in sight to a card beside it, so it never runs over the card itself.
  const [approvalLines, setApprovalLines] = useState<readonly ApprovalLine[]>([]);
  const measure = useCallback(() => {
    const root = rootRef.current;
    const view = viewRef.current;
    const lines: ApprovalLine[] = [];
    if (root !== null && view !== null && approvalAnchor !== undefined) {
      const base = root.getBoundingClientRect();
      const frame = view.getBoundingClientRect();
      const sightRight = frame.right - cover;
      for (const node of graph.nodes) {
        const box = boxes.get(layout.boxOf.get(node.id) ?? '');
        if (box === undefined) continue;
        const left = frame.left + PAD + box.x - view.scrollLeft;
        const top = frame.top + PAD + box.y - view.scrollTop;
        const right = Math.min(left + box.width, sightRight);
        const middle = top + box.height / 2;
        if (right - Math.max(left, frame.left) < 24) continue;
        if (middle < frame.top || middle > frame.bottom) continue;
        for (const id of node.approvalIds) {
          const anchor = approvalAnchor(id);
          const card = anchor?.getBoundingClientRect();
          if (anchor == null || card === undefined || card.width === 0) continue;
          if (card.left < right + 12) continue;
          // A card scrolled out of its column is pointed at where it left the column.
          const clip = clipOf(anchor);
          const within = (y: number) =>
            clip === null ? y : Math.max(clip.top + 10, Math.min(clip.bottom - 10, y));
          const end = within(card.top + Math.min(28, card.height / 2));
          // Nor behind another box on its way, where it would come out as that box's own line:
          // the line of the things to see first and the box's mark say whose approval it is.
          const hidden = layout.boxes.some((other) => {
            if (other === box || other.x < box.x + box.width) return false;
            const otherTop = frame.top + PAD + other.y - view.scrollTop;
            return (
              frame.left + PAD + other.x - view.scrollLeft < sightRight &&
              otherTop < Math.max(middle, end) + 8 &&
              otherTop + other.height > Math.min(middle, end) - 8
            );
          });
          if (hidden) continue;
          const from = { x: right - base.left, y: middle - base.top };
          const to = { x: card.left - base.left, y: end - base.top };
          lines.push({
            id: `${node.id}|${id}`,
            d: `M${from.x} ${from.y}${curve(from, to)}`,
            end: to,
          });
        }
      }
    }
    setApprovalLines((current) =>
      current.length === lines.length && current.every((line, index) => line.d === lines[index]?.d)
        ? current
        : lines,
    );
  }, [approvalAnchor, boxes, graph, layout, viewRef, cover]);
  useEffect(() => {
    if (typeof requestAnimationFrame !== 'function') return;
    const frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  });
  useEffect(() => {
    // The cards scroll in a column of the parent's: every scroll on the page is listened for.
    window.addEventListener('resize', measure);
    document.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      document.removeEventListener('scroll', measure, true);
    };
  }, [measure]);

  // How many boxes stand past each edge: with no scroll bar, nothing else says there are more.
  // A box counts once its middle is out of sight.
  const [beyond, setBeyond] = useState({ left: 0, right: 0 });
  const goneMore = useRef<'left' | 'right' | null>(null);
  const countBeyond = useCallback(() => {
    const view = viewRef.current;
    let left = 0;
    let right = 0;
    if (view !== null && view.clientWidth > 0 && view.scrollWidth > view.clientWidth) {
      const from = view.scrollLeft - PAD;
      const to = from + view.clientWidth - cover;
      for (const box of layout.boxes) {
        const middle = box.x + box.width / 2;
        if (middle < from) left += 1;
        else if (middle > to) right += 1;
      }
    }
    // The button the keyboard is on leaves with the last box past its edge.
    const held = document.activeElement;
    if (held !== null && rootRef.current?.contains(held) === true && held.matches('.sg-more'))
      if (held.matches('.is-left') ? left === 0 : right === 0)
        goneMore.current = held.matches('.is-left') ? 'left' : 'right';
    setBeyond((current) =>
      current.left === left && current.right === right ? current : { left, right },
    );
  }, [viewRef, layout, cover]);
  // The keyboard then goes on from the box at that edge, or else from the button that is left:
  // dropped, it would fall to the document, where Escape and Tab no longer reach the stage.
  useLayoutEffect(() => {
    const side = goneMore.current;
    goneMore.current = null;
    const root = rootRef.current;
    const view = viewRef.current;
    if (side === null || root === null || view === null) return;
    // The person may have gone on to something else in the meantime: that keeps the keyboard.
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    if (root.querySelector(`.sg-more.is-${side}`) !== null) return;
    const from = view.scrollLeft - PAD;
    const to = from + view.clientWidth - cover;
    const inSight = layout.boxes
      .filter(({ x, width }) => x + width / 2 >= from && x + width / 2 <= to)
      .sort((a, b) => a.x - b.x || a.y - b.y);
    const box = side === 'left' ? inSight[0] : inSight.at(-1);
    // Ids are whatever the records hold, so they are compared, not written into a selector.
    const marked = [...view.querySelectorAll<HTMLElement>('[data-node], [data-box]')];
    const target =
      box === undefined
        ? undefined
        : (marked
            .find(({ dataset }) => dataset.box === box.id)
            ?.querySelector<HTMLElement>('.sg-group-head') ??
          marked.find(({ dataset }) => dataset.node === box.nodeIds[0]));
    (target ?? root.querySelector<HTMLElement>('.sg-more'))?.focus({ preventScroll: true });
  }, [beyond, viewRef, layout, cover]);
  // Counted on the next frame: by then the picture stands where it opens.
  useEffect(() => {
    if (typeof requestAnimationFrame !== 'function') return;
    const frame = requestAnimationFrame(countBeyond);
    return () => cancelAnimationFrame(frame);
  }, [countBeyond, size.width, size.height]);
  const turnPage = (direction: 1 | -1) => {
    const view = viewRef.current;
    if (view === null) return;
    const left = view.scrollLeft + direction * Math.max(160, (view.clientWidth - cover) * 0.8);
    if (motion === 'full' && typeof view.scrollTo === 'function')
      view.scrollTo({ left, behavior: 'smooth' });
    else view.scrollLeft = left;
  };

  // The picture shows no scroll bar, which would take room from it as it comes and goes. With
  // nowhere to go up or down the wheel moves it sideways, and it can be dragged by its ground.
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!layout.scrollY && event.deltaX === 0) event.currentTarget.scrollLeft += event.deltaY;
  };
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest('button') !== null) return;
    const view = event.currentTarget;
    if (view.scrollWidth <= view.clientWidth && view.scrollHeight <= view.clientHeight) return;
    drag.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: view.scrollLeft,
      top: view.scrollTop,
    };
    view.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    if (from === null || from.id !== event.pointerId) return;
    event.currentTarget.scrollLeft = from.left - (event.clientX - from.x);
    event.currentTarget.scrollTop = from.top - (event.clientY - from.y);
  };
  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  };

  // A box the keyboard comes to is brought out from under whatever lies over the picture. The
  // pointer moves nothing: what it presses is in sight already.
  const onFocus = (event: FocusEvent<HTMLDivElement>) => {
    const view = event.currentTarget;
    const target = event.target as HTMLElement;
    if (target === view || !focusIsVisible(target)) return;
    const frame = view.getBoundingClientRect();
    const at = target.getBoundingClientRect();
    reveal({
      x: at.left - frame.left + view.scrollLeft - PAD,
      y: at.top - frame.top + view.scrollTop - PAD,
      width: at.width,
      height: at.height,
    });
  };

  /** The keyboard goes back to what the details were of. */
  const focusBox = useCallback(
    (id: string) => {
      const view = viewRef.current;
      if (view === null) return;
      // Ids are whatever the records hold, so they are compared, not written into a selector.
      const marked = [...view.querySelectorAll<HTMLElement>('[data-node], [data-box]')];
      const boxId = layout.boxOf.get(id) ?? id;
      const target =
        marked.find(({ dataset }) => dataset.node === id) ??
        marked
          .find(({ dataset }) => dataset.box === boxId)
          ?.querySelector<HTMLElement>('.sg-group-head');
      target?.focus({ preventScroll: true });
    },
    [viewRef, layout],
  );
  const close = useCallback(() => {
    if (selectedId === null) return;
    onSelect(null);
    focusBox(selectedId);
  }, [selectedId, onSelect, focusBox]);
  // Escape closes the details first, from the picture and from the details wherever they are put.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (selectedId === null) return;
    event.preventDefault();
    close();
  };

  const kinds = (['assigned', 'reported', 'after', 'made'] as const).filter((kind) =>
    shown.some(({ wire }) => wire.kind === kind),
  );
  const unplaced = graph.unplacedApprovalIds.map((id) => ({
    id,
    requester: approvals?.find((approval) => approval.id === id)?.requester ?? null,
  }));
  // Approvals lead, also those no box is credited with; then silence, failure and what waits.
  const [everyChip, setEveryChip] = useState(false);
  const chips = attention.urgent.slice(0, everyChip ? MOST_CHIPS : NAMED_CHIPS);
  const chip = (node: StageGraphNode) => (
    <button
      key={node.id}
      type="button"
      className={`sg-chip is-${
        node.approvalIds.length > 0 ? 'approval' : (shownState(node) ?? 'plain')
      }${isQuiet(node) ? ' is-quiet' : ''}`}
      aria-pressed={node.id === selectedId}
      onClick={() => {
        onSelect(node.id);
        // Whoever waits for the person is shown with what it asks: the card first.
        const asked = node.approvalIds[0];
        if (asked !== undefined) onOpenApproval?.(asked);
      }}
    >
      <MarkIcon mark={node.approvalIds.length > 0 ? 'approval' : markOf(node)} />
      <em>{node.approvalIds.length > 0 ? '承認待ち' : stateWord(node, now)}</em>
      <span>{node.who ?? nameOf(node, graph.mode === 'solo')}</span>
    </button>
  );
  const detail =
    selection === null ? null : (
      <Detail
        graph={graph}
        selection={selection}
        now={now}
        onSelect={onSelect}
        onOpenApproval={onOpenApproval}
        onResume={onResume}
        resumeWord={resumeWord}
        nodeNotice={nodeNotice}
        approvals={approvals}
        onClose={close}
      >
        {renderDetail?.(selection)}
      </Detail>
    );
  const rest = attention.urgent.length - chips.length;

  return (
    <section
      ref={rootRef}
      className={`stage-graph${gliding ? ' is-gliding' : ''}${
        className === undefined ? '' : ` ${className}`
      }`}
      data-testid="stage-graph"
      style={{ '--sg-glide-duration': `${GLIDE_MS}ms` } as CSSProperties}
      data-motion={motion}
      data-mode={graph.mode}
      aria-label="仕事のつながり"
      onKeyDown={onKeyDown}
    >
      {/* Always there, at one height: the first approval or failure moves nothing below it. */}
      <div className="sg-attention">
        {lead}
        {(attention.urgent.length > 0 || unplaced.length > 0) && (
          <nav
            className="sg-chips"
            aria-label="先に見る所"
            onWheel={(event) => {
              if (event.deltaX === 0) event.currentTarget.scrollLeft += event.deltaY;
            }}
          >
            {attention.approvals > 0 && (
              <strong className="sg-count">
                <MarkIcon mark="approval" />
                承認待ち {attention.approvals}件
              </strong>
            )}
            {chips.filter(({ approvalIds }) => approvalIds.length > 0).map(chip)}
            {unplaced.map(({ id, requester }) => (
              <button
                key={id}
                type="button"
                className="sg-chip is-approval"
                disabled={onOpenApproval === undefined}
                onClick={() => onOpenApproval?.(id)}
              >
                <MarkIcon mark="approval" />
                <em>承認待ち</em>
                {requester !== null && <span>{requester}</span>}
              </button>
            ))}
            {chips.filter(({ approvalIds }) => approvalIds.length === 0).map(chip)}
            {rest > 0 &&
              (everyChip ? (
                <span className="sg-rest">ほか {rest} 件</span>
              ) : (
                <button type="button" className="sg-rest" onClick={() => setEveryChip(true)}>
                  ほか {rest} 件
                </button>
              ))}
          </nav>
        )}
      </div>
      {approvalLines.length > 0 && (
        <svg className="sg-approval-lines" aria-hidden="true" focusable="false">
          {approvalLines.map((line) => (
            <g key={line.id}>
              <path className="sg-case" d={line.d} />
              <path d={line.d} />
              <path
                className="sg-approval-end"
                d={`M${line.end.x} ${line.end.y - 5}l5 5-5 5-5-5Z`}
              />
            </g>
          ))}
        </svg>
      )}
      <div
        ref={viewRef}
        className={`sg-view${layout.scrollX || cover > 0 ? ' is-wide' : ''}${
          layout.scrollY ? ' is-tall' : ''
        }`}
        onScroll={() => {
          measure();
          countBeyond();
        }}
        onFocus={onFocus}
        onKeyDown={(event) => {
          // Holding Enter on a paging button can move focus to a box before the key is released.
          if (event.key === 'Enter' && event.repeat) event.preventDefault();
        }}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <div
          className="sg-canvas"
          style={{
            width: layout.width,
            height: layout.height,
            margin: PAD,
            // Room to bring the last column out from under what lies over the picture.
            paddingRight: cover,
          }}
        >
          <svg
            className="sg-wires"
            width={layout.width}
            height={layout.height}
            aria-hidden="true"
            focusable="false"
          >
            <defs>
              <marker
                id={arrowId}
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="9"
                markerHeight="9"
                markerUnits="userSpaceOnUse"
                orient="auto-start-reverse"
              >
                <path d="M1 1.5 9 5 1 8.5Z" className="sg-arrow" />
              </marker>
            </defs>
            {/* Under every line, a wider one in the ground's colour: the sky behind grows bright. */}
            <g className="sg-cases">
              {shown.map(({ wire, shape }) => (
                <path key={wire.id} d={shape.d} />
              ))}
            </g>
            {shown.map(({ wire, shape, on, isLit }) => {
              const born = lit.fresh.size > 0 && wire.edges.some((edge) => lit.fresh.has(edge.to));
              return (
                <g
                  key={wire.id}
                  className={`sg-wire is-${wire.kind}${on ? ' is-on' : ''}${isLit ? ' is-lit' : ''}${
                    born ? ' is-born' : ''
                  }`}
                  data-wire={`${wire.kind}:${wire.from}>${wire.to}`}
                >
                  <path
                    d={shape.d}
                    markerEnd={wire.kind === 'made' ? undefined : `url(#${arrowId})`}
                  />
                  {isLit && (
                    <>
                      <path className="sg-pulse" d={shape.d} pathLength={100} />
                      <text className="sg-still" x={shape.mid.x} y={shape.mid.y + 5}>
                        {shape.forward ? '≫' : '≪'}
                      </text>
                    </>
                  )}
                </g>
              );
            })}
          </svg>
          {layout.boxes.map((box) => {
            const group = groups.get(box.id);
            if (group !== undefined)
              return (
                <GroupBox
                  key={box.id}
                  box={box}
                  members={group.members}
                  ordered={group.ordered}
                  now={now}
                  selectedId={selectedId}
                  fresh={lit.fresh}
                  onPick={pick}
                />
              );
            const node = nodes.get(box.nodeIds[0] ?? '');
            return node === undefined ? null : (
              <NodeBox
                key={box.id}
                box={box}
                node={node}
                now={now}
                selected={selectedId === node.id}
                solo={graph.mode === 'solo'}
                appear={appearOf(box, node)}
                onPick={pick}
              />
            );
          })}
        </div>
      </div>
      {beyond.left > 0 && (
        <button
          type="button"
          className="sg-more is-left"
          aria-label={`左にある ${beyond.left} 個を見る`}
          onClick={() => turnPage(-1)}
        >
          <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
            <path d="M6.5 1.5 3 5l3.5 3.5" />
          </svg>
          手前 <b>{beyond.left}</b>
        </button>
      )}
      {beyond.right > 0 && (
        <button
          type="button"
          className="sg-more is-right"
          style={{ right: PAD + cover }}
          aria-label={`右に続く ${beyond.right} 個を見る`}
          onClick={() => turnPage(1)}
        >
          この先 <b>{beyond.right}</b>
          <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
            <path d="M3.5 1.5 7 5 3.5 8.5" />
          </svg>
        </button>
      )}
      {/* Always there too, so the picture keeps its height when the first line appears. */}
      <div className="sg-under">
        {kinds.length > 0 && (
          <p className="sg-legend" aria-hidden="true">
            {kinds.map((kind) => (
              <span key={kind}>
                <svg className={`sg-wire is-${kind}`} viewBox="0 0 34 10" width="34" height="10">
                  <path d="M1 5h30" />
                  {kind !== 'made' && <path className="sg-arrow" d="M27 1.5 33 5 27 8.5Z" />}
                </svg>
                {LINE_WORD[kind]}
              </span>
            ))}
          </p>
        )}
        {tail}
      </div>
      {detail !== null &&
        (detailContainer == null ? (
          <div className="sg-detail-float">{detail}</div>
        ) : (
          createPortal(detail, detailContainer)
        ))}
    </section>
  );
}
