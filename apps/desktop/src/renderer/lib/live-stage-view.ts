import type { UnnamedFiles } from './live-stage-files';
import type {
  LiveStage,
  LiveStageArtifact,
  LiveStageLane,
  LiveStageLaneStatus,
  LiveStagePhase,
} from './live-stage';

// What the live stage shows, worked out from its state: the words, the time axis and how light the
// sky is. Pure functions, so the picture and the text can be checked without a window.

const MINUTE = 60_000;

export type Rgb = readonly [number, number, number];

/** `13:05`, in the person's own time zone. */
export function clockText(at: number): string {
  const date = new Date(at);
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function spanText(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  if (minutes < 1) return '1分未満';
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}時間${minutes % 60}分` : `${minutes}分`;
}

export function isLivePhase(phase: LiveStagePhase): boolean {
  return phase === 'running' || phase === 'waiting';
}

/**
 * The right end of the time axis: the clock while work goes on, the recorded end after it. Work
 * that ended at an unrecorded time ends, on the axis, at the last thing any record dates.
 */
export function stageAxisEnd(stage: LiveStage, now: number): number {
  if (isLivePhase(stage.phase)) return Math.max(now, stage.startedAt ?? now);
  if (stage.endedAt !== null) return stage.endedAt;
  let last = stage.startedAt ?? now;
  for (const lane of stage.lanes) {
    if (lane.endedAt !== null) last = Math.max(last, lane.endedAt);
    const mark = lane.marks.at(-1);
    if (mark !== undefined) last = Math.max(last, mark.at);
  }
  return last;
}

/** The axis never covers less than this, so the first minutes do not stretch across the screen. */
export const MIN_AXIS_SPAN = 10 * MINUTE;

export function axisSpan(start: number, end: number): number {
  return Math.max(end - start, MIN_AXIS_SPAN);
}

/** Round clock times between the two ends, as fractions of the axis. At most `limit` of them. */
export function axisTicks(
  start: number,
  end: number,
  limit: number,
): { at: number; fraction: number }[] {
  const span = axisSpan(start, end);
  const step =
    [5, 10, 15, 30, 60, 120, 240, 480].find((minutes) => span / (minutes * MINUTE) <= limit) ??
    1440;
  const first = new Date(start);
  first.setSeconds(0, 0);
  first.setMinutes(Math.ceil((first.getMinutes() + 1) / step) * step);
  const ticks: { at: number; fraction: number }[] = [];
  // Kept clear of both ends, where the start and the present are written.
  for (let at = first.getTime(); at < end - span * 0.2; at += step * MINUTE)
    if (at > start + span * 0.22) ticks.push({ at, fraction: (at - start) / span });
  return ticks;
}

/** The inset of a lane's line inside its track, and the room kept right of the present. */
export const TRACK_PAD = 6;
export const TRACK_TAIL = 10;

export type AxisLabel = {
  kind: 'start' | 'tick' | 'now';
  text: string;
  /** Where on the axis the label belongs, as a fraction of it. */
  fraction: number;
  /** Which edge of the label sits there. */
  align: 'start' | 'center' | 'end';
};

/** How far past its point an end-aligned label reaches, so "いま" sits over the present's line. */
export const AXIS_END_OVERHANG = 8;
const AXIS_LABEL_GAP = 12;

/**
 * A cautious width for a label in the axis's 12px type: no narrower than any font it can fall back
 * to draws it, so labels that fit by this measure do not touch on screen.
 */
export function axisLabelWidth(text: string): number {
  let width = 0;
  for (const char of text)
    width += char === ' ' ? 4.5 : char === ':' ? 5 : char.charCodeAt(0) < 0x80 ? 8 : 13;
  return Math.ceil(width);
}

/** The span on the track a label covers, in pixels from the track's left edge. */
export function axisLabelBox(
  label: AxisLabel,
  trackWidth: number,
): { left: number; right: number } {
  const x = TRACK_PAD + label.fraction * Math.max(0, trackWidth - 2 * TRACK_PAD - TRACK_TAIL);
  const width = axisLabelWidth(label.text);
  if (label.align === 'start') return { left: x, right: x + width };
  if (label.align === 'end')
    return { left: x + AXIS_END_OVERHANG - width, right: x + AXIS_END_OVERHANG };
  return { left: x - width / 2, right: x + width / 2 };
}

/**
 * What is written along the time axis of work going on, for a track this wide: the present first,
 * then the start, then as many round clock times as fit between them. A label that would touch
 * another, or leave the track, is shortened or left out, so whatever the length of the work and
 * the width of the window, no two of them overlap. The start is also in the stage's heading.
 */
export function axisLabels(
  start: number,
  end: number,
  trackWidth: number,
  /**
   * What the right end is said to be: the present while work goes on, `終了` at a recorded end,
   * and nothing but the time where no record says when the work ended.
   */
  endWord = 'いま',
): AxisLabel[] {
  const placed: { label: AxisLabel; left: number; right: number }[] = [];
  const place = (label: AxisLabel): boolean => {
    const { left, right } = axisLabelBox(label, trackWidth);
    if (left < 0 || right > trackWidth) return false;
    if (
      placed.some(
        (other) => left < other.right + AXIS_LABEL_GAP && other.left < right + AXIS_LABEL_GAP,
      )
    )
      return false;
    placed.push({ label, left, right });
    return true;
  };
  const span = axisSpan(start, end);
  const now = {
    kind: 'now',
    text: endWord === '' ? clockText(end) : `${endWord} ${clockText(end)}`,
    fraction: (end - start) / span,
  } as const;
  // Left of the present's line where there is room, right of it in the work's first minutes.
  if (!place({ ...now, align: 'end' })) place({ ...now, align: 'start' });
  const first = { kind: 'start', fraction: 0, align: 'start' } as const;
  if (!place({ ...first, text: `${clockText(start)} 開始` }))
    place({ ...first, text: clockText(start) });
  // A round time with neither end beside it says little: a track that narrow stays bare.
  if (placed.length === 0) return [];
  const usable = Math.max(0, trackWidth - 2 * TRACK_PAD - TRACK_TAIL);
  for (const { at, fraction } of axisTicks(start, end, Math.max(1, Math.floor(usable / 72))))
    place({ kind: 'tick', text: clockText(at), fraction, align: 'center' });
  return placed.map(({ label }) => label).sort((a, b) => a.fraction - b.fraction);
}

/** How a command ended, as its record says it. Not a verdict on the work. */
export function commandResultText(ok: boolean | null, exitCode: number | null): string {
  if (ok === true) return '正常終了';
  if (ok === false) return exitCode === null ? 'エラー終了' : `エラー終了（コード ${exitCode}）`;
  return '結果なし';
}

/** `エラー終了 1`, `すべて正常終了`. Empty when no command ran. */
export function commandCountsText({ counts }: LiveStage): string {
  if (counts.checks === 0) return '';
  if (counts.checksFailed > 0) return `エラー終了 ${counts.checksFailed}`;
  return counts.checksPassed === counts.checks
    ? 'すべて正常終了'
    : `正常終了 ${counts.checksPassed}`;
}

/** `3件`, or `3件以上` where the record says there may be more than what is certain. */
export function amountText(count: number, atLeast: boolean, unit = ''): string {
  return `${count}${unit}${atLeast ? '以上' : ''}`;
}

/** What a changed file is called. A file that is gone is one, and is said to be gone. */
export function fileWord({ deleted }: Pick<LiveStageArtifact, 'deleted'>): string {
  return deleted === true ? '削除したファイル' : '変わったファイル';
}

/** Whether there may be more changed files than `counts.files`. */
export function filesAtLeast({ unnamedFiles, counts }: LiveStage): boolean {
  return (
    counts.filesAtLeast === true ||
    unnamedFiles.some(({ atLeast, unmerged }) => atLeast && unmerged !== true)
  );
}

/** Everything that has arrived, the files that are only counted included. */
export function arrivedText(stage: LiveStage, unit = ''): string {
  const { files, checks, images } = stage.counts;
  return amountText(files + checks + images, filesAtLeast(stage), unit);
}

/**
 * The line under a list of files for those its record counts without naming. Those that never
 * reached the workspace are said apart.
 */
export function unnamedFilesText(
  unnamed: readonly (UnnamedFiles & { unmerged?: true | undefined })[],
): string {
  return [
    unnamedLine(
      unnamed.filter(({ unmerged }) => unmerged !== true),
      '',
    ),
    unnamedLine(
      unnamed.filter(({ unmerged }) => unmerged === true),
      '（未反映）',
    ),
  ]
    .filter(Boolean)
    .join('。');
}

function unnamedLine(unnamed: readonly UnnamedFiles[], mark: string): string {
  const count = unnamed.reduce((sum, item) => sum + item.count, 0);
  const atLeast = unnamed.some((item) => item.atLeast);
  if (count > 0) return `ほか、名前の記録がないファイル ${amountText(count, atLeast, '件')}${mark}`;
  return atLeast ? `ほかにも、名前の記録がないファイル${mark}があるかもしれません` : '';
}

export type StageFileGroup = {
  /** A lane id; null gathers the files no record credits to a lane. */
  by: string | null;
  files: LiveStageArtifact[];
  /** Those of the same lane its record only counts. */
  unnamed: UnnamedFiles | null;
};

/** The changed files under the lane that changed them, in the lanes' order. Uncredited ones last. */
export function stageFileGroups(stage: LiveStage): StageFileGroup[] {
  const groups = new Map<string | null, LiveStageArtifact[]>();
  for (const lane of stage.lanes) groups.set(lane.id, []);
  const loose: LiveStageArtifact[] = [];
  for (const artifact of stage.artifacts) {
    if (artifact.kind !== 'file') continue;
    (groups.get(artifact.by) ?? loose).push(artifact);
  }
  return [
    ...[...groups].flatMap(([by, files]) => {
      const unnamed = stage.unnamedFiles.find((item) => item.by === by) ?? null;
      return files.length > 0 || unnamed !== null ? [{ by, files, unnamed }] : [];
    }),
    ...(loose.length > 0 ? [{ by: null, files: loose, unnamed: null }] : []),
  ];
}

/**
 * `src/pages/` and `Form.tsx`: the name is what is read first, so it is shown apart. The workspace
 * folder a path may begin with (`formatWorkspaceDisplayPath`) stands with the folders.
 */
export function splitPath(path: string): { dir: string; name: string } {
  const folder = path.lastIndexOf(' › ');
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'), folder < 0 ? -1 : folder + 2);
  return cut < 0 || cut === path.length - 1
    ? { dir: '', name: path }
    : { dir: path.slice(0, cut + 1).trimEnd(), name: path.slice(cut + 1) };
}

const LANE_STATUS_TEXT: Record<LiveStageLaneStatus, string> = {
  running: '進行中',
  waiting: '待機中',
  paused: '再開待ち',
  completed: '終了',
  failed: '失敗',
  stopped: '停止',
};

/** Said of a job, and of its Worker, that cannot begin behind one that failed or was canceled. */
export const BLOCKED_TEXT = '始められません';
/** Said of finished work with a done criterion its Worker had no tool to check. */
export const UNVERIFIED_TEXT = '終了（未確認あり）';

export function laneStatusText(lane: LiveStageLane, awaitingApproval: boolean): string {
  if (lane.status === null) return '記録なし';
  if (lane.partial === true) return '一部まで';
  if (lane.unverified !== undefined) return UNVERIFIED_TEXT;
  if (lane.blocked === true) return BLOCKED_TEXT;
  if (lane.status === 'failed' && lane.redone !== undefined) return REDONE_STATUS_TEXT;
  return lane.status === 'waiting' && awaitingApproval ? '承認待ち' : LANE_STATUS_TEXT[lane.status];
}

/** When the lane worked, as far as the records say. Empty when nothing is dated. */
export function laneTimeText(lane: LiveStageLane, axisEnd: number): string {
  if (lane.startedAt === null) return '';
  if (lane.endedAt !== null)
    return `${clockText(lane.startedAt)}–${clockText(lane.endedAt)} · ${spanText(lane.endedAt - lane.startedAt)}`;
  if (lane.status === 'running' || lane.status === 'waiting')
    return `${clockText(lane.startedAt)} から · ${spanText(axisEnd - lane.startedAt)}`;
  return `${clockText(lane.startedAt)} から`;
}

/**
 * Many lanes scroll, so the ones that need eyes lead: the Leader, then a lane waiting on an
 * approval, a silent one, the ones at work, and the finished ones last. Each group keeps its own
 * order. Few lanes stay as they are: all of them are in view, and a row that moves is harder to
 * follow than one that stays.
 */
export function stageInViewOrder(stage: LiveStage): LiveStage {
  if (stage.lanes.length <= COMPACT_LANES) return stage;
  const approving = new Set(stage.approvals.map(({ by }) => by));
  const rank = (lane: LiveStageLane): number => {
    if (lane.role === 'leader') return 0;
    if (approving.has(lane.id)) return 1;
    if (lane.quietSince !== null) return 2;
    switch (lane.status) {
      case 'running':
        return 3;
      case 'waiting':
        return 4;
      case 'paused':
        return 5;
      case 'failed':
        return 6;
      case 'stopped':
        return 7;
      case 'completed':
        return lane.partial === true || lane.unverified !== undefined ? 7 : 9;
      default:
        return 8;
    }
  };
  const lanes = stage.lanes
    .map((lane, index) => ({ lane, index, rank: rank(lane) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ lane }) => lane);
  return lanes.every((lane, index) => lane === stage.lanes[index]) ? stage : { ...stage, lanes };
}

/**
 * How many are called 「担当」: the Workers, never the one that leads them. One AI working alone is
 * the one 担当 there is. Every count the stage shows under that word is this one.
 */
export function crewCount({ lanes }: LiveStage): number {
  const workers = lanes.filter(({ role }) => role !== 'leader').length;
  return workers > 0 ? workers : lanes.length;
}

/**
 * `進行中 3 · 待機中 1`: how many of the Workers are at work now. Empty when none is. One that
 * cannot begin is not waiting for its turn, and is counted under its own word.
 */
export function activeLanesText({ lanes }: LiveStage): string {
  const crew = lanes.filter(({ role }) => role !== 'leader');
  const running = crew.filter(({ status }) => status === 'running').length;
  const waiting = crew.filter(({ status, blocked }) => status === 'waiting' && !blocked).length;
  const blocked = crew.filter(({ blocked }) => blocked === true).length;
  return [
    running > 0 ? `進行中 ${running}` : '',
    waiting > 0 ? `待機中 ${waiting}` : '',
    blocked > 0 ? `${BLOCKED_TEXT} ${blocked}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export type PendingFollowUp = 'waiting' | 'soon' | 'held' | 'changed';

/** The app goes on by itself: once the Workers are done (`waiting`), or in a moment (`soon`). */
export function goesOnByItself(view: PendingFollowUp | null): boolean {
  return view === 'waiting' || view === 'soon';
}

/**
 * How the app's own continuation of Team work changes what the stage says of the work, or null
 * where it does not. About to begin (`goesOnByItself`), it speaks for work that ended in any way: the app
 * goes on by itself, also after a Turn that failed or beside a job that waits for a resume, so
 * nobody is to be asked to. Held back (`held`, `changed`), only completed work would be told
 * wrongly: what failed, stopped or is parked already says that it waits for a person.
 */
export function pendingFollowUp(
  phase: LiveStagePhase,
  view: PendingFollowUp | 'idle' | null,
): PendingFollowUp | null {
  if (view === null || view === 'idle' || phase === 'idle' || isLivePhase(phase)) return null;
  return goesOnByItself(view) || phase === 'completed' ? view : null;
}

/**
 * The stage as it is shown while the app's own continuation is pending (`pendingFollowUp`): the
 * work is not over, so it is shown as going on, or as waiting for a person, and never under the
 * sky of completed work. Each lane still says how it ended. Any other stage is returned as it is.
 */
export function stageBeforeFollowUp(
  stage: LiveStage,
  view: PendingFollowUp | 'idle' | null,
): LiveStage {
  const pending = pendingFollowUp(stage.phase, view);
  if (pending === null) return stage;
  return goesOnByItself(pending)
    ? { ...stage, phase: 'waiting', endedAt: null }
    : { ...stage, phase: 'paused' };
}

export function laneModelText(lane: LiveStageLane): string {
  // The Leader's name on the stage already says what it does.
  if (lane.role === 'leader') return lane.model ?? '';
  const role = lane.role === 'manager' ? '取りまとめ' : '担当';
  return lane.model === null ? role : `${role} · ${lane.model}`;
}

const COMPACT_ROW = 34;
/** Lanes beyond this many are drawn as one short line each. */
export const COMPACT_LANES = 12;
/** Up to this many lanes, the stage has room to spare and shows everything larger. */
export const FEW_LANES = 3;

/**
 * How tall one lane's row is. Few lanes share the height they are given, up to a row that still
 * reads as a row; many lanes become short lines and scroll.
 */
export function laneRowHeight(count: number, available: number): number {
  if (count > COMPACT_LANES) return COMPACT_ROW;
  // One to three lanes get the tallest rows: there is the room, and each lane says more in it.
  const tallest = count <= FEW_LANES ? 128 : 104;
  return Math.max(52, Math.min(tallest, Math.floor(available / Math.max(1, count))));
}

export type StageSkyLight = {
  /** 0 is night and 1 is full daylight. */
  light: number;
  /** 1 only once the work is complete and no Worker fell short: the sun is up. */
  sun: number;
  /** Workers that finished, out of the Workers on stage. Null without a Team. */
  finished: { done: number; total: number } | null;
};

export type StageShortfall = {
  failed: number;
  stopped: number;
  /** Ended with an answer that did part of the work. */
  partial: number;
  /** Done criteria their Workers had no tool to check. */
  unverified: number;
  paused: number;
  /** Left with a job that cannot begin (`LiveStageLane.blocked`). */
  blocked: number;
};

/**
 * The Workers that did not finish their work. The Leader's Turn can end well all the same, so a
 * completed stage has to say this itself. Null when there is none.
 */
export function stageShortfall(stage: LiveStage): StageShortfall | null {
  const count = (status: LiveStageLaneStatus) =>
    stage.lanes.filter((lane) => lane.role !== 'leader' && lane.status === status).length;
  const shortfall = {
    // A failure a later Worker made good is told by `stageRedone`: it is not work left undone.
    failed: stage.lanes.filter(
      (lane) => lane.role !== 'leader' && lane.status === 'failed' && lane.redone === undefined,
    ).length,
    stopped: count('stopped'),
    partial: stage.lanes.filter(({ partial }) => partial === true).length,
    unverified: stage.lanes.reduce((total, lane) => total + (lane.unverified ?? 0), 0),
    paused: count('paused'),
    blocked: stage.lanes.filter(({ blocked }) => blocked === true).length,
  };
  return Object.values(shortfall).some((value) => value > 0) ? shortfall : null;
}

/** `失敗した担当 2 · 止まった担当 1`. */
export function shortfallText({
  failed,
  stopped,
  partial,
  unverified,
  paused,
  blocked,
}: StageShortfall): string {
  return [
    failed > 0 ? `失敗した担当 ${failed}` : '',
    stopped > 0 ? `止まった担当 ${stopped}` : '',
    partial > 0 ? `一部まで終えた担当 ${partial}` : '',
    unverified > 0 ? `担当が確かめられなかった条件 ${unverified}` : '',
    paused > 0 ? `再開待ちの担当 ${paused}` : '',
    blocked > 0 ? `始められなかった担当 ${blocked}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export type StageRedone = { lane: LiveStageLane; by: LiveStageLane | null };

/**
 * The Workers that failed and whose work a later Worker finished, each with that Worker. They are
 * not a shortfall, and they are not hidden either: the stage says them under their own words.
 */
export function stageRedone(stage: LiveStage): StageRedone[] {
  return stage.lanes.flatMap((lane) =>
    lane.redone === undefined
      ? []
      : [{ lane, by: stage.lanes.find(({ id }) => id === lane.redone?.by) ?? null }],
  );
}

/** `失敗 1（やり直して完了）`. Empty when there is none. */
export function redoneText(redone: readonly StageRedone[]): string {
  return redone.length === 0 ? '' : `失敗 ${redone.length}（${REDONE_TEXT}）`;
}
export const REDONE_TEXT = 'やり直して完了';
/** What a lane, a box or a row says of such a Worker: the failure first, then what became of it. */
export const REDONE_STATUS_TEXT = '失敗・やり直し済み';
/** The same where a row has room for a few letters only; the full words go in its tooltip. */
export const REDONE_SHORT_TEXT = 'やり直し済み';

/**
 * The Workers whose work counts, and how many of them finished. A Worker that failed and was
 * replaced is not counted: its work is the replacement's, and is counted there once.
 */
export function crewProgress(stage: LiveStage): { done: number; total: number } | null {
  const workers = stage.lanes.filter(
    ({ role, redone }) => role !== 'leader' && redone === undefined,
  );
  const done = workers.filter(({ status }) => status === 'completed').length;
  return workers.length > 0 ? { done, total: workers.length } : null;
}

const NIGHT = 0.06;

/**
 * How light the sky is. It follows the one fraction the records hold: how many of the Workers have
 * finished. It is not an estimate of how much work is left, and a solo Turn has no such fraction,
 * so its sky stays dark until the Turn is over. Half the Workers done is already past half the way
 * to dawn, so the change shows early.
 */
export function stageSkyLight(stage: LiveStage): StageSkyLight {
  const finished = crewProgress(stage);
  const rising =
    finished === null ? NIGHT : NIGHT + 0.8 * Math.pow(finished.done / finished.total, 0.8);
  // Full daylight and the sun say "all of it is done": not over a Worker that failed or stopped.
  if (stage.phase === 'completed')
    return stageShortfall(stage) === null
      ? { light: 1, sun: 1, finished }
      : { light: rising, sun: 0, finished };
  if (stage.phase === 'idle') return { light: NIGHT, sun: 0, finished };
  // Work that stopped short keeps the sky it had reached, dimmed.
  const light = isLivePhase(stage.phase) ? rising : Math.max(NIGHT, rising * 0.55);
  return { light, sun: 0, finished };
}

export type StageScheme = 'dark' | 'light';
export type StageSkyTheme = 'black' | 'gray' | 'white';

/** The stage's own text colours. Chosen with the sky below, and checked against it by a test. */
export const STAGE_INK: Record<
  StageScheme,
  Readonly<{
    ink: string;
    mute: string;
    run: string;
    ok: string;
    wait: string;
    ng: string;
  }>
> = {
  dark: {
    ink: '#eef1fb',
    mute: '#c3cbe0',
    run: '#9bd8ff',
    ok: '#8fe3b7',
    wait: '#ffcf8a',
    ng: '#ffa8a8',
  },
  light: {
    ink: '#131a2c',
    mute: '#414a63',
    run: '#0a568a',
    ok: '#0b6039',
    wait: '#6f4300',
    ng: '#96201a',
  },
};

type SkyStops = Readonly<{ top: Rgb; mid: Rgb; low: Rgb; horizon: Rgb; ground: Rgb }>;

export type StageSkyPalette = Readonly<{
  scheme: StageScheme;
  night: SkyStops;
  dawn: SkyStops;
  sun: Rgb;
  glow: Rgb;
  stars: boolean;
}>;

const DARK_DAWN: SkyStops = {
  top: [30, 36, 96],
  mid: [66, 54, 128],
  low: [92, 60, 132],
  horizon: [246, 150, 92],
  ground: [18, 18, 34],
};

/**
 * The sky of each theme, night and dawn. `top`, `mid` and `low` are painted behind text, so every
 * mix of them keeps the stage's text at WCAG AA; `horizon` is brighter and is only ever painted
 * below the last line of text.
 */
export const STAGE_SKY: Record<StageSkyTheme, StageSkyPalette> = {
  black: {
    scheme: 'dark',
    night: {
      top: [9, 10, 18],
      mid: [13, 15, 30],
      low: [20, 22, 48],
      horizon: [34, 34, 74],
      ground: [10, 10, 15],
    },
    dawn: DARK_DAWN,
    sun: [255, 228, 176],
    glow: [255, 170, 96],
    stars: true,
  },
  gray: {
    scheme: 'dark',
    night: {
      top: [36, 37, 46],
      mid: [38, 40, 56],
      low: [44, 44, 70],
      horizon: [58, 56, 92],
      ground: [32, 32, 38],
    },
    dawn: DARK_DAWN,
    sun: [255, 228, 176],
    glow: [255, 170, 96],
    stars: true,
  },
  white: {
    scheme: 'light',
    night: {
      top: [226, 230, 238],
      mid: [220, 224, 234],
      low: [212, 217, 229],
      horizon: [204, 209, 222],
      ground: [208, 213, 224],
    },
    dawn: {
      top: [206, 222, 250],
      mid: [234, 226, 244],
      low: [255, 214, 186],
      horizon: [255, 176, 110],
      ground: [236, 228, 216],
    },
    sun: [255, 250, 235],
    glow: [255, 170, 84],
    stars: false,
  },
};

export function mixRgb(from: Rgb, to: Rgb, amount: number): Rgb {
  return [
    from[0] + (to[0] - from[0]) * amount,
    from[1] + (to[1] - from[1]) * amount,
    from[2] + (to[2] - from[2]) * amount,
  ];
}

/** The sky's colours at one lightness. */
export function stageSkyStops(palette: StageSkyPalette, light: number): SkyStops {
  const amount = Math.max(0, Math.min(1, light));
  const { night, dawn } = palette;
  return {
    top: mixRgb(night.top, dawn.top, amount),
    mid: mixRgb(night.mid, dawn.mid, amount),
    low: mixRgb(night.low, dawn.low, amount),
    horizon: mixRgb(night.horizon, dawn.horizon, amount),
    ground: mixRgb(night.ground, dawn.ground, amount),
  };
}

export type StageExample = { title: string; text: string };

/**
 * Ways to ask, for the empty stage. Choosing one only puts its text in the input: nothing is sent.
 * They are everyday requests on purpose, the same for a product at work and for a hobby project.
 */
export const STAGE_EXAMPLES: Record<'workspace' | 'chat', readonly StageExample[]> = {
  workspace: [
    {
      title: '不具合を直す',
      text: '次の不具合を直して。原因を調べてから直し、関係するテストを走らせて結果を教えて。\n不具合: ',
    },
    {
      title: '機能を足す',
      text: '次の機能を足して。先に進め方を示し、実装の後に型の検査とテストを走らせて。\n機能: ',
    },
    {
      title: '調べてまとめる',
      text: 'このリポジトリの構成と、主な処理の流れを調べて、要点をまとめて。',
    },
    {
      title: 'テストして見直す',
      text: '直近の変更を見直して、足りないテストを足し、テストを走らせて結果を要約して。',
    },
  ],
  chat: [
    {
      title: '文章を整える',
      text: '次の文章を、意味を変えずに読みやすく直して。\n文章: ',
    },
    {
      title: '考えを整理する',
      text: '次の件について、選択肢と、それぞれの良い点・悪い点を整理して。\n件: ',
    },
    {
      title: '手順を作る',
      text: '次の作業の手順を、抜けのないチェックリストにして。\n作業: ',
    },
    {
      title: '説明してもらう',
      text: '次の言葉を、前提の知識がない人にも分かるように説明して。\n言葉: ',
    },
  ],
};
