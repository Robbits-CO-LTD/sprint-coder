import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode, RefObject } from 'react';
import './live-stage.css';
import { ApprovalCard } from '../ApprovalCard';
import { StageCanvas } from './StageCanvas';
import { StageGraph } from './StageGraph';
import type { StageCanvasHandle } from './StageCanvas';
import { themeDefinition } from '../../../window-theme';
import type { ThemeId } from '../../../window-theme';
import type {
  LiveStage as LiveStageState,
  LiveStageArtifact,
  LiveStageLane,
  LiveStageMark,
} from '../../lib/live-stage';
import { FOLLOW_UP_TEXT } from '../../lib/live-stage';
import { distinctFiles } from '../../lib/live-stage-files';
import { buildStageGraph, stageGraphGoingOn } from '../../lib/live-stage-graph';
import type {
  StageGraph as StageGraphModel,
  StageNodeResume,
  StageRequest,
  StageResumeHow,
} from '../../lib/live-stage-graph';
import type { StageGeometry } from '../../lib/live-stage-paint';
import type { StageMotion } from '../../lib/live-stage-preference';
import {
  COMPACT_LANES,
  FEW_LANES,
  STAGE_INK,
  activeLanesText,
  crewCount,
  stageBeforeFollowUp,
  amountText,
  arrivedText,
  axisLabels,
  clockText,
  commandCountsText,
  commandResultText,
  fileWord,
  filesAtLeast,
  isLivePhase,
  goesOnByItself,
  pendingFollowUp,
  laneModelText,
  laneRowHeight,
  laneStatusText,
  laneTimeText,
  REDONE_SHORT_TEXT,
  redoneText,
  shortfallText,
  spanText,
  splitPath,
  stageAxisEnd,
  stageFileGroups,
  stageInViewOrder,
  stageRedone,
  stageShortfall,
  stageSkyLight,
  unnamedFilesText,
} from '../../lib/live-stage-view';
import type { PendingFollowUp, StageRedone } from '../../lib/live-stage-view';
import {
  QUIET_TURN_ANNOUNCEMENT,
  QUIET_WORKER_ANNOUNCEMENT,
  isStalled,
  quietMinutes,
  quietSinceText,
  quietTurnText,
  quietWorkerElsewhereText,
} from '../../lib/quiet-worker';
import { PERSISTENT_DEADLINE_TEXT } from '../../lib/persistent-outcome';
import { stageImageCache } from './stage-image-cache';
import { TURN_FAILURE_TEXT, TURN_FAILURE_UNRECORDED_TEXT } from '../../lib/turn-failure-text';
import type { ApprovalDecision, ApprovalSummary, TeamDetail } from '../../types/sprint-coder';
import type { TeamAutoContinueState } from '@sprint-coder/contracts';
import {
  AUTO_CONTINUE_HEADING,
  TeamAutoContinueNotice,
  offersAutoContinue,
} from '../ChatSurface/TeamAutoContinueNotice';

// The live stage: one Task's latest piece of work as a picture of who is working since when, what
// has arrived, and what is waiting on the person. It shows only what `buildLiveStage` assembled
// from the records; it decides nothing and keeps nothing. Approving and stopping are the callers'
// own, existing actions.

export type LiveStageProps = {
  stage: LiveStageState;
  /** The pending approvals as the store holds them, shown on the app's own approval card. */
  approvals: readonly ApprovalSummary[];
  resolving: Readonly<Record<string, boolean | undefined>>;
  onDecision: (
    approvalId: string,
    decision: ApprovalDecision,
    userInputSelection?: number,
    grantScope?: 'app',
  ) => void | Promise<string | undefined>;
  theme: ThemeId;
  /** The motion to use, the OS's "reduce motion" already applied. */
  motion: StageMotion;
  canStop: boolean;
  onStop: () => void;
  /**
   * What the app last failed to do (a stop that did not stop, an answer that was not saved), in
   * its own words. The conversation shows it too, but not while the stage covers it.
   */
  error?: string | null | undefined;
  onDismissError?: (() => void) | undefined;
  /**
   * The Team's updates have stopped arriving: what the stage shows is what arrived last, and may
   * no longer be how the work stands. Said on the stage until updates arrive again.
   */
  stale?: boolean | undefined;
  /** Asks for the Team's updates again. */
  onRefresh?: (() => void) | undefined;
  /** What is asked for again: every 取り直す with the same key is one asking. */
  refreshKey?: string | undefined;
  /** Back to the conversation. */
  onBack: () => void;
  /** Back to the conversation, ready to write the next request. */
  onContinue: () => void;
  /** Back to the conversation, at the control that resumes work that ended early. */
  onResume: () => void;
  /** Opens the Team's own view (Canvas or list). Absent without a Team. */
  onOpenTeam?: (() => void) | undefined;
  /**
   * The Team's own records and the message that opened the work, for the picture of how the work
   * hangs together. Without them the picture shows what the stage itself holds.
   */
  team?: TeamDetail | null | undefined;
  request?: StageRequest | null | undefined;
  /** Resume a job that waits for a person. Without it the picture offers no resume. */
  onResumeJob?: ((resume: StageNodeResume & { how: StageResumeHow }) => void) | undefined;
  /** 30 分動きの無い担当を止める。無ければ、その知らせにボタンを出さない。 */
  onStopWorker?: ((workerId: string) => void) | undefined;
  /** 上限のことで人を待っている物の知らせ。ほかの知らせと同じ帯に出す。 */
  limitNotice?: ReactNode;
  /** 上限で止まった作業 1 件の知らせ。止まっていなければ null。選んだ工程の詳細に出す。 */
  limitNoticeFor?: ((executionId: string) => ReactNode) | undefined;
  /**
   * How the app's own continuation of Team work stands, while the Leader has no Turn going on:
   * about to begin, or held back until a person says so. The stage shows the conversation's own
   * notice of it, and does not call work complete that is about to go on.
   */
  autoContinue?: TeamAutoContinueState | null | undefined;
  /** The answer to stopping or continuing it. */
  onAutoContinueChange?: ((state: TeamAutoContinueState) => void) | undefined;
};

const noChange = () => undefined;

/** Said wherever the Team's updates have stopped arriving: nothing shown is claimed to be current. */
export const STALE_TEXT = 'Team の更新が届いていません。画面は最後に届いた時点のものです。';

/** The strip of ground under the horizon. */
const GROUND = 34;
const RECORD_LIMIT = 40;

const MARK_WORD: Record<LiveStageMark['kind'], string> = {
  assigned: '割り当て',
  started: '開始',
  waiting: '待機',
  resumed: '再開',
  steered: '指示の追加',
  reported: '報告',
  finished: '終了',
  stopped: '停止',
  activity: '',
  file: 'ファイル',
  check: 'コマンド',
  image: '画像',
};

function markText(mark: LiveStageMark): string {
  const word =
    mark.kind === 'finished'
      ? mark.ok === true
        ? '完了'
        : mark.ok === false
          ? '失敗'
          : '中止'
      : mark.kind === 'check' && mark.ok !== null
        ? `コマンド（${commandResultText(mark.ok, null)}）`
        : MARK_WORD[mark.kind];
  return [word, mark.label ?? ''].filter(Boolean).join(' ');
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const update = () => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    };
    const timer = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [active]);
  return now;
}

/** `shown` says when the element comes and goes, for one that is not there in every view. */
function useElementSize(
  ref: RefObject<HTMLElement | null>,
  shown: unknown = true,
): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (element === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const box = entries.at(-1)?.contentRect;
      if (box === undefined) return;
      setSize((current) =>
        current.width === box.width && current.height === box.height
          ? current
          : { width: box.width, height: box.height },
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, shown]);
  return size;
}

function measureStage(root: HTMLElement): StageGeometry {
  const box = root.getBoundingClientRect();
  const within = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return {
      x: rect.left - box.left,
      y: rect.top - box.top,
      width: rect.width,
      height: rect.height,
    };
  };
  const horizon = root.querySelector('[data-stage-horizon]');
  const horizonY = horizon === null ? box.height - GROUND : within(horizon).y;
  let textBottom = 0;
  for (const element of root.querySelectorAll('[data-stage-text]')) {
    const rect = within(element);
    if (rect.height > 0) textBottom = Math.max(textBottom, rect.y + rect.height + 12);
  }
  const sun = root.querySelector('[data-stage-sun]');
  const sunBox = sun === null ? null : within(sun);
  const rows = root.querySelector('[data-stage-rows]');
  const row = rows?.querySelector('[data-stage-row]') ?? null;
  const track = row?.querySelector('[data-stage-track]') ?? null;
  const approval = root.querySelector('[data-stage-approval]');
  const rowBox = row === null ? null : within(row);
  const trackBox = track === null ? null : within(track);
  return {
    width: box.width,
    height: box.height,
    horizonY,
    textBottom,
    sunX: sunBox === null ? box.width * 0.62 : sunBox.x + sunBox.width / 2,
    lanes:
      rows === null || rowBox === null || trackBox === null
        ? null
        : {
            clip: within(rows),
            trackX: trackBox.x,
            trackWidth: trackBox.width,
            rowHeight: rowBox.height,
            firstCenterY: rowBox.y + rowBox.height / 2,
          },
    approval:
      approval === null ? null : (({ x, y, height }) => ({ x, y, height }))(within(approval)),
  };
}

/** How long 取り直す says that it is asking, before it offers to ask once more. */
const REFRESH_WAIT_MS = 4_000;

/** When 取り直す was last pressed, by what is being asked for (a Task). */
const refreshAskedAt = new Map<string, number>();

/** Updates came back: nothing is being asked for any more. */
export function forgetRefreshAsk(shareKey: string): void {
  refreshAskedAt.delete(shareKey);
}

/**
 * 取り直す. Updates that come back take the whole notice away; until then nothing on screen would
 * say that the press was taken, so the button says that it is asking. Still here after a while,
 * it offers to ask once more. Buttons with the same `shareKey` are one asking: the way in and the
 * stage take each other's place, and a second press there would drop the answer on its way.
 */
export function RefreshButton({
  onRefresh,
  className,
  testId,
  shareKey,
}: {
  onRefresh: () => void;
  className: string;
  testId: string;
  shareKey?: string | undefined;
}) {
  const [askedAt, setAskedAt] = useState<number | null>(() =>
    shareKey === undefined ? null : (refreshAskedAt.get(shareKey) ?? null),
  );
  const [waited, setWaited] = useState(
    () => askedAt !== null && Date.now() - askedAt >= REFRESH_WAIT_MS,
  );
  useEffect(() => {
    if (askedAt === null || waited) return;
    const timer = setTimeout(
      () => setWaited(true),
      Math.max(0, askedAt + REFRESH_WAIT_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [askedAt, waited]);
  const asked = askedAt === null ? 'no' : waited ? 'unanswered' : 'asking';
  return (
    <button
      type="button"
      className={className}
      data-testid={testId}
      // Not disabled: the keyboard stays on it while it asks.
      aria-busy={asked === 'asking'}
      onClick={() => {
        if (asked === 'asking') return;
        const now = Date.now();
        if (shareKey !== undefined) refreshAskedAt.set(shareKey, now);
        setAskedAt(now);
        setWaited(false);
        onRefresh();
      }}
    >
      {asked === 'asking'
        ? '取り直しています…'
        : asked === 'unanswered'
          ? 'もう一度取り直す'
          : '取り直す'}
    </button>
  );
}

export function LiveStage(props: LiveStageProps) {
  const { theme, motion, onBack, limitNotice } = props;
  // The picture and the rows are the same lanes in the same order.
  // Work the app is about to go on with, or would have, is not shown as over.
  const noticeView =
    props.autoContinue == null || props.autoContinue.view === 'idle'
      ? null
      : props.autoContinue.view;
  const pending = pendingFollowUp(props.stage.phase, noticeView);
  const stage = useMemo(
    () => stageInViewOrder(stageBeforeFollowUp(props.stage, pending)),
    [props.stage, pending],
  );
  // The picture is placed from the records' own order, which a change of state does not shuffle.
  const goesOn = goesOnByItself(pending);
  const graph = useMemo(() => {
    const built = buildStageGraph(props.stage, props.team ?? null, props.request ?? null);
    return goesOn ? stageGraphGoingOn(built) : built;
  }, [props.stage, props.team, props.request, goesOn]);
  const [mode, setMode] = useState<StageMode>('graph');
  // Work that is over shows what was made, or why it stopped; the picture is one step away.
  const [looksBack, setLooksBack] = useState(false);
  const escapeRef = useRef<(() => boolean) | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<StageCanvasHandle>(null);
  // Held back, it waits for a person: the picture stays as it does for work in progress.
  const live = isLivePhase(stage.phase) || pending !== null;
  const now = useNow(isLivePhase(stage.phase));
  const scheme = themeDefinition(theme).scheme;
  const size = useElementSize(rootRef);
  const small = size.width > 0 && (size.width < 900 || size.height < 620);
  const wide = size.width >= BESIDE_FROM;
  if (live && looksBack) setLooksBack(false);
  const ended: FlowEnded | null =
    live || !looksBack || stage.phase === 'idle'
      ? null
      : stage.phase === 'completed'
        ? {
            word: stageShortfall(stage) === null ? '完了' : '終了',
            tone: stageShortfall(stage) === null ? 'is-ok' : 'is-wait',
            backWord: 'できた物に戻る',
            onClose: () => setLooksBack(false),
          }
        : {
            word:
              stage.phase === 'paused'
                ? '再開待ち'
                : stage.phase === 'failed'
                  ? stage.deadlineReached
                    ? PERSISTENT_DEADLINE_TEXT
                    : '失敗で停止'
                  : '停止',
            tone: stage.phase === 'paused' ? 'is-wait' : 'is-ng',
            backWord: stage.phase === 'paused' ? 'いまの状態に戻る' : '止まった理由に戻る',
            onClose: () => setLooksBack(false),
          };
  const showGraph = useCallback(() => setLooksBack(true), []);
  const measure = useCallback(
    () => (rootRef.current === null ? null : measureStage(rootRef.current)),
    [],
  );
  const invalidate = useCallback(() => canvasRef.current?.invalidate(), []);
  const ink = STAGE_INK[scheme];
  const hasError = props.error != null && props.error !== '';
  const stale = props.stale === true;
  const overPicture = (live || ended !== null) && mode === 'graph';
  const style = {
    '--ls-ink': ink.ink,
    '--ls-mute': ink.mute,
    '--ls-run': ink.run,
    '--ls-ok': ink.ok,
    '--ls-wait': ink.wait,
    '--ls-ng': ink.ng,
  } as CSSProperties;

  // The control that held the focus can go at any time: an answered approval leaves, a view gives
  // way to the next, and a button pressed is disabled while its action is saved (and stays so, or
  // comes back, when the action fails). The focus then falls to the document, and Escape and Tab
  // would no longer reach the stage. So after every render it is taken back in — never from a
  // control that still has it, and never from anything outside the stage that does.
  useEffect(() => {
    const root = rootRef.current;
    const active = document.activeElement;
    if (
      root !== null &&
      (active === null ||
        active === document.body ||
        // The browser lets go of a disabled control a moment later; it is already lost.
        (root.contains(active) && active.matches(':disabled')))
    )
      root.focus({ preventScroll: true });
  });

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
    // A dialog or a menu on top takes its own Escape.
    if (document.querySelector('dialog[open]') !== null) return;
    event.preventDefault();
    // What is open on the stage closes first: the details of a selection, what has arrived.
    if (escapeRef.current?.() === true) return;
    onBack();
  }

  return (
    <section
      ref={rootRef}
      className={`live-stage${small ? ' is-small' : ''}`}
      data-testid="live-stage"
      data-phase={stage.phase}
      data-motion={motion}
      data-scheme={scheme}
      aria-label="進行画面"
      tabIndex={-1}
      style={style}
      onKeyDown={onKeyDown}
    >
      <StageCanvas
        ref={canvasRef}
        stage={stage}
        theme={theme}
        motion={motion}
        now={now}
        measure={measure}
      />
      <div className="ls-ui">
        {(hasError || stale || noticeView !== null || limitNotice != null) && (
          // Above the picture the bars lie over its foot: a bar in the flow would move every box.
          <div className={`ls-bars${overPicture ? ' is-over-picture' : ''}`}>
            {noticeView !== null && (
              <TeamAutoContinueNotice
                state={props.autoContinue ?? null}
                onChange={props.onAutoContinueChange ?? noChange}
                className={`ls-follow-up${overPicture ? ' is-over-picture' : ''}`}
                buttonClassName="ls-btn"
              />
            )}
            {limitNotice}
            {stale && (
              <div
                className={`ls-error is-stale${overPicture ? ' is-over-picture' : ''}`}
                role="alert"
                data-testid="live-stage-stale"
              >
                <span>{STALE_TEXT}</span>
                {props.onRefresh !== undefined && (
                  <RefreshButton
                    className="ls-btn"
                    testId="live-stage-refresh"
                    onRefresh={props.onRefresh}
                    shareKey={props.refreshKey}
                  />
                )}
              </div>
            )}
            {hasError && (
              <div
                className={`ls-error${overPicture ? ' is-over-picture' : ''}`}
                role="alert"
                data-testid="live-stage-error"
              >
                <span>{props.error}</span>
                {props.onDismissError !== undefined && (
                  <button
                    type="button"
                    className="ls-btn"
                    aria-label="エラーを閉じる"
                    onClick={props.onDismissError}
                  >
                    閉じる
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {stage.phase === 'idle' ? (
          <IdleView onBack={onBack} />
        ) : live || ended !== null ? (
          <FlowView
            {...props}
            stage={stage}
            graph={graph}
            mode={mode}
            onMode={setMode}
            ended={ended}
            pending={pending}
            escapeRef={escapeRef}
            wide={wide}
            now={now}
            small={small}
            onLayout={invalidate}
          />
        ) : stage.phase === 'completed' ? (
          <DoneView {...props} stage={stage} now={now} small={small} onShowGraph={showGraph} />
        ) : (
          <StoppedView {...props} stage={stage} now={now} onShowGraph={showGraph} />
        )}
      </div>
    </section>
  );
}

type ViewProps = LiveStageProps & { now: number };

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <button type="button" className="ls-btn" data-testid="live-stage-back" onClick={onBack}>
      会話に戻る
    </button>
  );
}

/** From work that is over to the picture of how it hung together. */
function ShowGraphButton({ onShowGraph }: { onShowGraph: () => void }) {
  return (
    <button
      type="button"
      className="ls-btn"
      data-testid="live-stage-show-graph"
      onClick={onShowGraph}
    >
      仕事のつながりを見る
    </button>
  );
}

function IdleView({ onBack }: { onBack: () => void }) {
  return (
    <div className="ls-view ls-idle">
      <div className="ls-plate" data-stage-text>
        <h2>まだ作業は始まっていません</h2>
        <p>会話で頼むと、進み具合がここに出ます。</p>
        <BackButton onBack={onBack} />
      </div>
    </div>
  );
}

function laneNames(stage: LiveStageState): Map<string, string> {
  const solo = stage.lanes.length === 1;
  return new Map(
    stage.lanes.map((lane) => [
      lane.id,
      lane.role === 'leader' ? (solo ? '担当' : 'まとめ役') : lane.name,
    ]),
  );
}

/** How the work is looked at while it goes on: how it hangs together, or who worked when. */
type StageMode = 'graph' | 'time';

/** Work that is over, looked at as the picture of how it hung together. */
type FlowEnded = {
  word: string;
  tone: 'is-ok' | 'is-wait' | 'is-ng';
  /** What the way back to the view of the ended work says. */
  backWord: string;
  onClose: () => void;
};

/** The room the panel beside the picture takes. The style sheet says the same. */
const PANEL_WIDTH = 340;
/** From this width on the panel stands beside the picture; below it, it lies over its right side. */
const BESIDE_FROM = 1560;

function resumeWord(how: StageResumeHow): string {
  // A planned job is resumed where what it left behind can be reviewed first.
  return how === 'graph-step' || how === 'graph-integration' ? 'Team を開いて再開する' : '再開する';
}

function FlowView({
  stage,
  graph,
  mode,
  onMode,
  ended,
  pending,
  escapeRef,
  wide,
  approvals,
  resolving,
  onDecision,
  motion,
  canStop,
  onStop,
  onBack,
  onOpenTeam,
  onResumeJob,
  limitNoticeFor,
  onStopWorker,
  now,
  small,
  onLayout,
}: ViewProps & {
  graph: StageGraphModel;
  mode: StageMode;
  onMode: (mode: StageMode) => void;
  ended: FlowEnded | null;
  /** The app's continuation is about to begin, or is held back: the work is not over. */
  pending: PendingFollowUp | null;
  escapeRef: RefObject<(() => boolean) | null>;
  wide: boolean;
  small: boolean;
  onLayout: () => void;
}) {
  const axisEnd = stageAxisEnd(stage, now);
  const start = stage.startedAt;
  const names = useMemo(() => laneNames(stage), [stage]);
  const sky = stageSkyLight(stage);
  const waiting = approvals.length > 0;
  const lanesRef = useRef<HTMLDivElement>(null);
  const lanesSize = useElementSize(lanesRef, mode);
  const [chosenLane, setChosenLane] = useState<string | null>(null);
  const openLane =
    stage.lanes.find(({ id }) => id === chosenLane)?.id ??
    (stage.lanes.length === 1 ? stage.lanes[0]!.id : null);
  const logLane = stage.lanes.find(({ id }) => id === openLane) ?? null;
  const few = stage.lanes.length <= FEW_LANES;
  // Few lanes leave the lower half free: the open lane's activity fills it, as far as it goes.
  const logLimit = few
    ? Math.max(
        5,
        Math.min(16, Math.floor((lanesSize.height - 28 - 128 * stage.lanes.length - 56) / 26)),
      )
    : small
      ? 4
      : 6;
  const logMarks = useMemo(
    () => (logLane === null ? [] : logLane.marks.slice(-logLimit).reverse()),
    [logLane, logLimit],
  );
  const logRoom = logLane === null ? 0 : 44 + Math.max(1, logMarks.length) * 26;
  const rowHeight = laneRowHeight(
    stage.lanes.length,
    lanesSize.height > 0 ? lanesSize.height - 28 - logRoom : 60 * stage.lanes.length,
  );
  const compact = stage.lanes.length > COMPACT_LANES;
  const waitingLanes = useMemo(
    () => new Set(stage.approvals.map(({ by }) => by)),
    [stage.approvals],
  );
  const toggleLane = useCallback(
    (id: string) => setChosenLane((current) => (current === id ? null : id)),
    [],
  );
  const ticksRef = useRef<HTMLDivElement>(null);
  const ticksWidth = useElementSize(ticksRef, mode).width;
  // Before the track is measured, a width any window has room for.
  // Only work that goes on has a present; work that is over has an end, where one is recorded.
  const endWord = isLivePhase(stage.phase)
    ? 'いま'
    : stage.endedAt !== null && pending === null
      ? '終了'
      : '';
  const labels = start === null ? [] : axisLabels(start, axisEnd, ticksWidth || 240, endWord);
  // The canvas measures the rows to draw each line in its own: a new height of the rows, or the
  // rows coming into view, is measured again.
  useLayoutEffect(() => onLayout(), [mode, rowHeight, onLayout]);
  // The lane silent the longest speaks for all of them at the top; each silent lane says so itself.
  // A lane waiting on an approval is waiting on the person: that is what its row says.
  const silentSince = useCallback(
    (lane: LiveStageLane) => (waitingLanes.has(lane.id) ? null : lane.quietSince),
    [waitingLanes],
  );
  const quietest =
    ended !== null
      ? null
      : stage.lanes.reduce<{ lane: LiveStageLane; since: number } | null>((longest, lane) => {
          const since = silentSince(lane);
          return since !== null && (longest === null || since < longest.since)
            ? { lane, since }
            : longest;
        }, null);
  // 30 分動きの無い担当は、同じ知らせの中から止められる。
  const stallStop =
    quietest !== null &&
    quietest.lane.role !== 'leader' &&
    onStopWorker !== undefined &&
    isStalled(quietMinutes(quietest.since, now));
  const quietNotice =
    quietest === null
      ? null
      : quietest.lane.role === 'leader'
        ? quietTurnText(quietMinutes(quietest.since, now))
        : quietWorkerElsewhereText(
            quietest.lane.name,
            quietMinutes(quietest.since, now),
            stallStop,
          );
  const active = stage.lanes.length > 1 && ended === null ? activeLanesText(stage) : '';
  const gone = distinctFiles(stage.artifacts.filter((item) => item.deleted && !item.unmerged));
  const announcement =
    (ended !== null
      ? `${ended.word}。`
      : waiting
        ? `承認待ち ${approvals.length}件。`
        : pending !== null
          ? `${AUTO_CONTINUE_HEADING[pending]}。`
          : stage.followUp
            ? `${FOLLOW_UP_TEXT}。`
            : '進行中。') +
    (sky.finished === null
      ? ''
      : `担当 ${sky.finished.total} のうち ${sky.finished.done} が終了。`) +
    `届いた成果 ${arrivedText(stage, '件')}${gone === 0 ? '' : `（削除したファイル ${gone}件を含む）`}。` +
    (quietest === null
      ? ''
      : quietest.lane.role === 'leader'
        ? QUIET_TURN_ANNOUNCEMENT
        : QUIET_WORKER_ANNOUNCEMENT);

  // The picture's selection, and the panel that holds its details, the approval cards and what
  // has arrived. The panel always has the same width, so a selection never moves the picture: in
  // a wide window it stands beside it, in a narrower one it lies over its right side while there
  // is something in it.
  const [picked, setPicked] = useState<string | null>(null);
  const selected = mode === 'graph' ? picked : null;
  const [shelfOpen, setShelfOpen] = useState(false);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const panelOpen = wide || waiting || selected !== null || shelfOpen;
  const cover = wide || !panelOpen ? 0 : PANEL_WIDTH + 12;
  const cards = useRef(new Map<string, HTMLElement>());
  const approvalAnchor = useCallback((id: string) => cards.current.get(id) ?? null, []);
  // What the panel is to bring into sight after the next render: a selection's details. An
  // approval that is opened is shown at once, and wins over the details of the box that asks.
  const showDetail = useRef(false);
  const pick = useCallback((id: string | null) => {
    showDetail.current = id !== null;
    setPicked(id);
  }, []);
  const openApproval = useCallback((id: string) => {
    const card = cards.current.get(id);
    if (card === undefined) return;
    showDetail.current = false;
    if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'nearest' });
    // The card itself takes the keyboard, never one of its buttons: a key that is still held
    // down, or pressed twice, must not allow what has not been read.
    card
      .querySelector<HTMLElement>('[data-testid="approval-card"]')
      ?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!showDetail.current || selected === null || slot === null) return;
    showDetail.current = false;
    if (typeof slot.scrollIntoView === 'function') slot.scrollIntoView({ block: 'nearest' });
  });
  const shelfToggle = useRef<HTMLButtonElement>(null);
  const closeShelf = useCallback(() => {
    setShelfOpen(false);
    shelfToggle.current?.focus({ preventScroll: true });
  }, []);
  // Escape closes what is open on the stage before it leaves the stage.
  useEffect(() => {
    escapeRef.current = () => {
      if (selected !== null) {
        pick(null);
        return true;
      }
      if (!wide && shelfOpen) {
        closeShelf();
        return true;
      }
      return false;
    };
    return () => {
      escapeRef.current = null;
    };
  }, [escapeRef, selected, wide, shelfOpen, closeShelf, pick]);

  const modes = (
    <div className="ls-seg" role="group" aria-label="見方">
      <button
        type="button"
        aria-pressed={mode === 'graph'}
        data-testid="live-stage-mode-graph"
        onClick={() => onMode('graph')}
      >
        つながりで見る
      </button>
      <button
        type="button"
        aria-pressed={mode === 'time'}
        data-testid="live-stage-mode-time"
        onClick={() => onMode('time')}
      >
        時間で見る
      </button>
    </div>
  );
  const notes = (
    <>
      {motion !== 'none' && ended === null && (
        <span className="ls-note">
          {sky.finished === null
            ? '空は、作業が終わると明けます'
            : `空の明るさ ＝ 終わった担当の割合（${sky.finished.done} / ${sky.finished.total}）`}
        </span>
      )}
      {!wide && (
        <button
          ref={shelfToggle}
          type="button"
          className="ls-btn ls-shelf-toggle"
          data-testid="live-stage-shelf-toggle"
          aria-expanded={shelfOpen}
          onClick={() => setShelfOpen((open) => !open)}
        >
          届いた成果 <b>{arrivedText(stage)}</b>
        </button>
      )}
    </>
  );

  return (
    <div
      className={`ls-view ls-run${waiting ? ' has-approval' : ''}${wide ? ' is-beside' : ' is-over'}${
        ended === null ? '' : ' is-ended'
      }`}
      data-mode={mode}
    >
      <p className="sr-only" role="status">
        {announcement}
      </p>
      <header className="ls-top">
        <div className="ls-title">
          <h2>{stage.title || '無題のタスク'}</h2>
          <p>
            {ended !== null && (
              <b className={`ls-eyebrow ${ended.tone}`}>
                {ended.word}
                {stage.endedAt === null ? '' : ` · ${clockText(stage.endedAt)}`}
              </b>
            )}
            {ended === null && pending !== null && (
              <b className={`ls-eyebrow${goesOnByItself(pending) ? '' : ' is-wait'}`}>
                {AUTO_CONTINUE_HEADING[pending]}
              </b>
            )}
            {(ended !== null || pending !== null) && ' · '}
            担当 {crewCount(stage)}
            {active === '' ? '' : ` · ${active}`}
            {start === null ? '' : ` · ${clockText(start)} 開始`}
          </p>
        </div>
        {/* The count of approvals and the meters move together: beside the title in a wide stage,
            onto a line of their own in a narrow one. The actions keep their room at any width. */}
        <div className="ls-facts">
          {waiting && (
            <span className="ls-pill" data-testid="live-stage-approval-count">
              承認待ち {approvals.length}件
            </span>
          )}
          <dl className="ls-meters">
            {start !== null &&
              pending !== 'held' &&
              pending !== 'changed' &&
              (ended === null || stage.endedAt !== null) && (
                <div>
                  <dt>{ended === null ? '経過' : 'かかった時間'}</dt>
                  <dd>{spanText(axisEnd - start)}</dd>
                </div>
              )}
            {sky.finished === null ? (
              <div>
                <dt>実行したコマンド</dt>
                <dd>
                  {stage.counts.checks}
                  <i>{commandCountsText(stage)}</i>
                </dd>
              </div>
            ) : (
              <div>
                <dt>終わった担当</dt>
                <dd>
                  {sky.finished.done}
                  <i>/ {sky.finished.total}</i>
                </dd>
              </div>
            )}
            <div>
              <dt>届いた成果</dt>
              <dd>{arrivedText(stage)}</dd>
            </div>
          </dl>
        </div>
        <div className="ls-actions">
          {ended !== null && (
            <button
              type="button"
              className="ls-btn is-primary"
              data-testid="live-stage-hide-graph"
              onClick={ended.onClose}
            >
              {ended.backWord}
            </button>
          )}
          {onOpenTeam !== undefined && (
            <button type="button" className="ls-btn" onClick={onOpenTeam}>
              Team を開く
            </button>
          )}
          <BackButton onBack={onBack} />
          {/* Before the continuation nothing runs: what can be stopped is on its notice. */}
          {ended === null && pending === null && (
            <button
              type="button"
              className="ls-btn"
              data-testid="live-stage-stop"
              disabled={!canStop}
              onClick={onStop}
            >
              止める
            </button>
          )}
        </div>
      </header>
      {/* Over time the silence is said above the lanes. The picture says it on the line of the
          things to see first, which is always there: a bar that comes and goes would move it. */}
      {quietNotice !== null && mode === 'time' && (
        <p className="ls-quiet-bar" role="note" data-testid="live-stage-quiet">
          {quietNotice}
          {stallStop && quietest !== null && (
            <button
              type="button"
              className="ls-btn"
              data-testid="live-stage-quiet-stop"
              aria-label={`${quietest.lane.name}を止める`}
              onClick={() => onStopWorker?.(quietest.lane.id)}
            >
              止める
            </button>
          )}
        </p>
      )}
      <div className="ls-flow">
        {/* The lanes over time make room for a panel that lies over them; the picture is moved
            under it instead. */}
        <div
          className="ls-main"
          style={mode === 'time' && cover > 0 ? { paddingRight: cover } : undefined}
        >
          {mode === 'graph' ? (
            <StageGraph
              graph={graph}
              motion={motion}
              now={now}
              selectedId={selected}
              onSelect={pick}
              approvals={stage.approvals}
              approvalAnchor={approvalAnchor}
              onOpenApproval={openApproval}
              onResume={
                onResumeJob === undefined || ended !== null
                  ? undefined
                  : (_node, resume) => onResumeJob(resume)
              }
              resumeWord={resumeWord}
              nodeNotice={
                limitNoticeFor === undefined || ended !== null
                  ? undefined
                  : ({ resume }) => (resume === null ? null : limitNoticeFor(resume.executionId))
              }
              detailContainer={slot}
              coverRight={cover}
              lead={modes}
              tail={<span className="ls-tail">{notes}</span>}
            />
          ) : (
            <>
              <div className="ls-mode-row">{modes}</div>
              <div
                className={`ls-lanes${few ? ' is-few' : ''}${
                  lanesSize.width > 0 && lanesSize.width < 640 ? ' is-narrow' : ''
                }`}
                ref={lanesRef}
              >
                <div className="ls-axis" aria-hidden="true">
                  <span className="ls-axis-hint" />
                  <div className="ls-ticks" ref={ticksRef}>
                    {labels.map((label) => (
                      <span
                        key={`${label.kind}:${label.text}`}
                        className={`ls-tick is-${label.kind} at-${label.align}`}
                        style={{ '--f': label.fraction.toFixed(4) } as CSSProperties}
                      >
                        {label.text}
                      </span>
                    ))}
                  </div>
                </div>
                <ul
                  className={`ls-rows${compact ? ' is-compact' : ''}`}
                  aria-label="担当ごとの進み具合"
                  data-stage-rows
                  data-stage-text
                  style={{ '--rh': `${rowHeight}px` } as CSSProperties}
                  onScroll={onLayout}
                >
                  {stage.lanes.map((lane) => (
                    <LaneRow
                      key={lane.id}
                      id={lane.id}
                      name={names.get(lane.id) ?? lane.name}
                      model={laneModelText(lane)}
                      status={lane.status}
                      redone={lane.status === 'failed' && lane.redone !== undefined}
                      statusText={laneStatusText(lane, waitingLanes.has(lane.id))}
                      timeText={laneTimeText(lane, axisEnd)}
                      quiet={ended === null ? quietText(silentSince(lane), now) : ''}
                      latest={lane.latest}
                      lastMark={rowHeight >= 88 ? lastMarkText(lane) : ''}
                      tall={rowHeight >= 72}
                      open={openLane === lane.id}
                      onToggle={toggleLane}
                    />
                  ))}
                </ul>
                {logLane !== null && (
                  <section
                    className="ls-log"
                    aria-label={`${names.get(logLane.id) ?? ''}の直近の活動`}
                    data-stage-text
                  >
                    <h3>直近の活動</h3>
                    {logMarks.length === 0 ? (
                      <p>まだ記録がありません。</p>
                    ) : (
                      <ol>
                        {logMarks.map((mark, index) => (
                          <li key={`${mark.kind}:${mark.at}:${index}`}>
                            <time>{clockText(mark.at)}</time>
                            <span>{markText(mark)}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </section>
                )}
              </div>
              <div className="ls-foot">
                {!compact && (
                  <span className="ls-note" aria-hidden="true">
                    {'線の印：｜ファイル\u3000●コマンド（×はエラー終了）\u3000◆画像' +
                      (quietest === null ? '' : '\u3000点線は反応のない間')}
                  </span>
                )}
                <span className="ls-tail">{notes}</span>
              </div>
            </>
          )}
        </div>
        <aside className={`ls-side${panelOpen ? '' : ' is-shut'}`}>
          {waiting && (
            <section
              className="ls-approvals"
              aria-label="承認待ち"
              {...(wide && mode === 'time' ? { 'data-stage-approval': '' } : {})}
            >
              <h3 className="ls-eyebrow is-wait">承認待ち {approvals.length}件</h3>
              {approvals.map((approval) => (
                <div
                  key={approval.id}
                  className="ls-approval"
                  ref={(element) => {
                    if (element === null) cards.current.delete(approval.id);
                    else cards.current.set(approval.id, element);
                  }}
                >
                  <ApprovalCard
                    approval={approval}
                    busy={resolving[approval.id] === true}
                    onDecision={(decision, userInputSelection, grantScope) =>
                      onDecision(approval.id, decision, userInputSelection, grantScope)
                    }
                  />
                </div>
              ))}
            </section>
          )}
          {/* Where the picture puts the details of what is selected. */}
          <div className="ls-detail-slot" ref={setSlot} />
          {(wide || shelfOpen) && (
            <Shelf
              stage={stage}
              names={names}
              large={few && wide}
              onClose={wide ? undefined : closeShelf}
            />
          )}
        </aside>
      </div>
    </div>
  );
}

function quietText(since: number | null, now: number): string {
  return since === null ? '' : quietSinceText(quietMinutes(since, now));
}

function lastMarkText(lane: LiveStageLane): string {
  const mark = lane.marks.at(-1);
  return mark === undefined ? '' : `${clockText(mark.at)} ${markText(mark)}`;
}

const LaneRow = memo(function LaneRow({
  id,
  name,
  model,
  status,
  redone,
  statusText,
  timeText,
  quiet,
  latest,
  lastMark,
  tall,
  open,
  onToggle,
}: {
  id: string;
  name: string;
  model: string;
  status: LiveStageLane['status'];
  /** Failed, and its work finished by a later Worker: said, and not drawn as something left. */
  redone: boolean;
  statusText: string;
  timeText: string;
  /** Says the lane has been silent, and for how long. Empty while it responds. */
  quiet: string;
  latest: string | null;
  lastMark: string;
  tall: boolean;
  open: boolean;
  onToggle: (id: string) => void;
}) {
  return (
    <li>
      <button
        type="button"
        className={`ls-row is-${status ?? 'unknown'}${redone ? ' is-redone' : ''}${tall ? ' is-tall' : ''}${quiet === '' ? '' : ' is-quiet'}`}
        data-stage-row
        aria-expanded={open}
        onClick={() => onToggle(id)}
      >
        {/* The name comes first and takes the room; cut short, it is whole in its title. */}
        <span className="ls-who" title={model === '' ? name : `${name}（${model}）`}>
          <b>{name}</b>
          {model !== '' && <span>{model}</span>}
        </span>
        <span className="ls-track" data-stage-track aria-hidden="true" />
        <span className="ls-now">
          <span className="ls-latest" title={latest ?? undefined}>
            {latest ?? '記録はまだありません'}
          </span>
          <small title={quiet === '' ? undefined : quiet}>
            <em>{quiet === '' ? statusText : quiet}</em>
            {quiet === '' && <span className="ls-when">{timeText}</span>}
          </small>
          {lastMark !== '' && <small className="ls-last">{lastMark}</small>}
        </span>
      </button>
    </li>
  );
});

/** Said of a changed file that the records say never reached the workspace. */
const UNMERGED_TEXT = '未反映';

function artifactWord(artifact: LiveStageArtifact): string {
  return artifact.kind === 'file'
    ? `${fileWord(artifact)}${artifact.unmerged ? `（${UNMERGED_TEXT}）` : ''}`
    : artifact.kind === 'check'
      ? '実行したコマンド'
      : '画像';
}

/** How a command ended. A fact about the command, not a verdict on the work. */
function CommandResult({ artifact: { ok, exitCode } }: { artifact: LiveStageArtifact }) {
  return (
    <span className={`ls-res${ok === true ? ' is-ok' : ok === false ? ' is-ng' : ''}`}>
      {commandResultText(ok, exitCode)}
    </span>
  );
}

function recordMeta(artifact: LiveStageArtifact, names: ReadonlyMap<string, string>): string {
  return [
    artifactWord(artifact),
    artifact.by === null ? '' : (names.get(artifact.by) ?? ''),
    artifact.at === null ? '' : clockText(artifact.at),
  ]
    .filter(Boolean)
    .join(' · ');
}

function Records({
  artifacts,
  names,
  fresh,
}: {
  artifacts: readonly LiveStageArtifact[];
  names: ReadonlyMap<string, string>;
  fresh?: ReadonlySet<string> | undefined;
}) {
  return (
    <ul className="ls-recs">
      {artifacts.map((artifact) => (
        <li
          key={artifact.id}
          className={
            [fresh?.has(artifact.id) ? 'is-new' : '', artifact.deleted ? 'is-gone' : '']
              .filter(Boolean)
              .join(' ') || undefined
          }
        >
          <code title={artifact.label}>{artifact.label}</code>
          {artifact.kind === 'check' ? <CommandResult artifact={artifact} /> : <span />}
          <small>{recordMeta(artifact, names)}</small>
        </li>
      ))}
    </ul>
  );
}

/** The ids that arrived since the list was last seen. Nothing counts as new on the first look. */
function useFreshIds(ids: readonly string[]): ReadonlySet<string> {
  const [known, setKnown] = useState<ReadonlySet<string>>(() => new Set(ids));
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set());
  if (ids.some((id) => !known.has(id))) {
    setFresh(new Set(ids.filter((id) => !known.has(id))));
    setKnown(new Set(ids));
  }
  return fresh;
}

function Shelf({
  stage,
  names,
  large,
  onClose,
}: {
  stage: LiveStageState;
  names: ReadonlyMap<string, string>;
  large: boolean;
  /** Given where the shelf was opened by the person and can be put away again. */
  onClose?: (() => void) | undefined;
}) {
  const { artifacts, counts } = stage;
  const fresh = useFreshIds(useMemo(() => artifacts.map(({ id }) => id), [artifacts]));
  const images = artifacts.filter(({ kind }) => kind === 'image').reverse();
  const shown = images.slice(0, large ? 2 : 4);
  const records = artifacts.filter(({ kind }) => kind !== 'image').reverse();
  return (
    <section className={`ls-shelf${large ? ' is-large' : ''}`} aria-label="届いた成果">
      <header>
        <h3>
          届いた成果<b>{arrivedText(stage)}</b>
        </h3>
        <span>
          画像 {counts.images} · ファイル {amountText(counts.files, filesAtLeast(stage))} · コマンド{' '}
          {counts.checks}
        </span>
        {onClose !== undefined && (
          <button type="button" className="ls-btn ls-shelf-close" onClick={onClose}>
            閉じる
          </button>
        )}
      </header>
      {shown.length > 0 && (
        <>
          <h4>画像</h4>
          <div className={`ls-frames${shown.length === 1 ? ' is-one' : ''}`}>
            {shown.map((artifact) => (
              <StageFrame
                key={artifact.id}
                artifact={artifact}
                names={names}
                fresh={fresh.has(artifact.id)}
              />
            ))}
          </div>
          <div className="ls-ledge" />
        </>
      )}
      {records.length > 0 ? (
        <>
          <h4>変わったファイルと、実行したコマンド</h4>
          <Records artifacts={records.slice(0, RECORD_LIMIT)} names={names} fresh={fresh} />
          {records.length > RECORD_LIMIT && (
            <p className="ls-more">
              新しい {RECORD_LIMIT}件を表示しています（全 {records.length}件）
            </p>
          )}
          <UnnamedFilesLine unnamed={stage.unnamedFiles} />
        </>
      ) : (
        artifacts.length === 0 &&
        (stage.unnamedFiles.length > 0 ? (
          <UnnamedFilesLine unnamed={stage.unnamedFiles} />
        ) : (
          <p className="ls-empty">
            まだ届いていません。変わったファイルと実行したコマンドが、ここに並びます。
          </p>
        ))
      )}
    </section>
  );
}

/** The files a record counts without naming, under those it names. */
function UnnamedFilesLine({ unnamed }: { unnamed: LiveStageState['unnamedFiles'] }) {
  const text = unnamedFilesText(unnamed);
  return text === '' ? null : <p className="ls-more">{text}</p>;
}

type LoadedImage = { id: string; url: string | null };

function keptImage(id: string): LoadedImage | null {
  const url = stageImageCache.get(id);
  return url === undefined ? null : { id, url };
}

/** A generated image, read the way the conversation's own image card reads it (bytes over IPC). */
function StageFrame({
  artifact,
  names,
  fresh = false,
}: {
  artifact: LiveStageArtifact;
  names: ReadonlyMap<string, string>;
  fresh?: boolean;
}) {
  const imageId = artifact.id.slice('image:'.length);
  // The frame holds its own picture while it is on screen, whatever the cache lets go of.
  const [loaded, setLoaded] = useState(() => keptImage(imageId));
  // Another image in the same frame starts from what is kept of it.
  if (loaded !== null && loaded.id !== imageId) setLoaded(keptImage(imageId));
  const url = loaded?.id === imageId ? loaded.url : undefined;
  const unread = loaded === null;
  useEffect(() => {
    if (!unread) return;
    const read = window.sprintCoder?.images?.read;
    let cancelled = false;
    void (
      typeof read === 'function' && artifact.imageTaskId
        ? read(artifact.imageTaskId, imageId)
        : Promise.reject(new Error('no images'))
    )
      .then((bytes) => {
        // A read that answers after the frame has left is let go: nothing is kept for a picture
        // nobody is looking at.
        if (cancelled) return;
        const dataUrl = `data:${bytes.mimeType};base64,${bytes.base64}`;
        stageImageCache.set(imageId, dataUrl);
        setLoaded({ id: imageId, url: dataUrl });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ id: imageId, url: null });
      });
    return () => {
      cancelled = true;
    };
  }, [imageId, unread, artifact.imageTaskId]);
  return (
    <figure className={`ls-frame${fresh ? ' is-new' : ''}`}>
      <span className="ls-glass">
        {typeof url === 'string' ? (
          <img src={url} alt="生成された画像" />
        ) : (
          <span className="ls-frame-wait">
            {url === null ? '画像を読み込めませんでした' : '画像を読み込んでいます…'}
          </span>
        )}
      </span>
      <figcaption>
        <b>生成された画像</b>
        <span>{recordMeta(artifact, names).replace(/^画像 · /u, '')}</span>
      </figcaption>
    </figure>
  );
}

function Stats({ stage, axisEnd }: { stage: LiveStageState; axisEnd: number }) {
  const { counts } = stage;
  const sky = stageSkyLight(stage);
  const commands = commandCountsText(stage);
  // Completed work counts its Workers; any other end, and a completion some Worker fell short of,
  // says how many of them finished.
  const allFinished = stage.phase === 'completed' && stageShortfall(stage) === null;
  return (
    <dl className="ls-stats">
      {stage.startedAt !== null && (stage.endedAt !== null || stage.phase !== 'completed') && (
        <div>
          <dt>{stage.phase === 'completed' ? 'かかった時間' : '経過'}</dt>
          <dd>{spanText(axisEnd - stage.startedAt)}</dd>
        </div>
      )}
      {!allFinished && sky.finished !== null ? (
        <div>
          <dt>終わった担当</dt>
          <dd>
            {sky.finished.done} / {sky.finished.total}
          </dd>
        </div>
      ) : (
        <div>
          <dt>担当</dt>
          <dd>{crewCount(stage)}</dd>
        </div>
      )}
      <div>
        <dt>変わったファイル</dt>
        <dd>
          {amountText(counts.files, filesAtLeast(stage))}
          {counts.filesUnmerged !== undefined && (
            <small>未反映 {counts.filesUnmerged}件は数えていません</small>
          )}
        </dd>
      </div>
      {counts.images > 0 && (
        <div>
          <dt>画像</dt>
          <dd>{counts.images}</dd>
        </div>
      )}
      <div>
        <dt>実行したコマンド</dt>
        <dd>
          {counts.checks}件
          {commands !== '' && (
            <small className={counts.checksFailed > 0 ? 'is-ng' : undefined}>{commands}</small>
          )}
        </dd>
      </div>
    </dl>
  );
}

/** The commands that ran, newest first, each with how it ended. */
function CommandList({ commands }: { commands: readonly LiveStageArtifact[] }) {
  return (
    <ul className="ls-chk">
      {commands.map((artifact) => (
        <li key={artifact.id}>
          <code title={artifact.label}>{artifact.label}</code>
          <CommandResult artifact={artifact} />
        </li>
      ))}
    </ul>
  );
}

/** Groups beyond this many are one short card each. */
const DENSE_GROUPS = 8;
const GROUP_LIMIT = 120;

function fileLimit(groups: number): number {
  return groups <= 2 ? 10 : groups <= 6 ? 5 : groups <= DENSE_GROUPS ? 4 : 2;
}

/** What was made, under who made it: the changed files of each lane. */
function FileGroups({
  stage,
  names,
  roomy,
}: {
  stage: LiveStageState;
  names: ReadonlyMap<string, string>;
  /** Whether the files have the stage to themselves (no image beside them). */
  roomy: boolean;
}) {
  const groups = useMemo(() => stageFileGroups(stage), [stage]);
  if (groups.length === 0) return null;
  const solo = stage.lanes.length === 1;
  const limit = fileLimit(groups.length);
  const shown = groups.slice(0, GROUP_LIMIT);
  const hidden = groups.slice(GROUP_LIMIT);
  return (
    <div className="ls-made-files">
      <h3 className="ls-made-title">
        変わったファイル
        {!solo && <span>担当ごと</span>}
      </h3>
      <div
        className={`ls-groups${groups.length > DENSE_GROUPS ? ' is-dense' : roomy && groups.length <= 2 ? ' is-roomy' : ''}`}
      >
        {shown.map(({ by, files, unnamed }) => {
          const name = by === null ? '担当の記録なし' : (names.get(by) ?? '担当の記録なし');
          return (
            <section key={by ?? ''} className="ls-group">
              {!solo && (
                <h4 title={name}>
                  <b>{name}</b>
                  <span>
                    {amountText(files.length + (unnamed?.count ?? 0), unnamed?.atLeast === true)}
                  </span>
                </h4>
              )}
              <ul>
                {files.slice(-limit).map((file) => {
                  const path = splitPath(file.label);
                  const under = [
                    file.unmerged ? UNMERGED_TEXT : '',
                    file.deleted ? '削除' : '',
                    path.dir,
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <li
                      key={file.id}
                      title={file.deleted ? `${file.label}（削除）` : file.label}
                      className={file.deleted ? 'is-gone' : undefined}
                    >
                      <code>{path.name}</code>
                      {under !== '' && <small>{under}</small>}
                    </li>
                  );
                })}
              </ul>
              {files.length > limit && <p className="ls-more">ほか {files.length - limit}件</p>}
              {unnamed !== null && <UnnamedFilesLine unnamed={[{ by: by ?? '', ...unnamed }]} />}
            </section>
          );
        })}
      </div>
      {hidden.length > 0 && (
        <p className="ls-more">
          ほか 担当 {hidden.length}（ファイル{' '}
          {amountText(
            distinctFiles(hidden.flatMap(({ files }) => files)) +
              hidden.reduce((sum, { unnamed }) => sum + (unnamed?.count ?? 0), 0),
            hidden.some(({ unnamed }) => unnamed?.atLeast === true),
            '件',
          )}
          ）
        </p>
      )}
    </div>
  );
}

function DoneView({
  stage,
  onBack,
  onContinue,
  onOpenTeam,
  now,
  small,
  onShowGraph,
}: ViewProps & { small: boolean; onShowGraph: () => void }) {
  const axisEnd = stageAxisEnd(stage, now);
  const names = useMemo(() => laneNames(stage), [stage]);
  // The newest image leads, and is the largest thing on the stage.
  const allImages = stage.artifacts.filter(({ kind }) => kind === 'image').reverse();
  const images = allImages.slice(0, small ? 1 : 3);
  const commands = stage.artifacts.filter(({ kind }) => kind === 'check').reverse();
  const shownCommands = commands.slice(0, 5);
  const shortfall = stageShortfall(stage);
  const short = shortfall === null ? '' : shortfallText(shortfall);
  const redone = stageRedone(stage);
  const nothingMade =
    !stage.artifacts.some(({ kind }) => kind === 'file') &&
    stage.unnamedFiles.length === 0 &&
    allImages.length === 0;
  // The Workers that fell short lead the list, so none of them is cut off its end.
  const crew = useMemo(
    () =>
      [
        ...stage.lanes.filter(({ status }) => status !== 'completed'),
        ...stage.lanes.filter(({ status }) => status === 'completed'),
      ].slice(0, 12),
    [stage.lanes],
  );
  return (
    <div className="ls-view ls-done">
      <p className="sr-only" role="status">
        {shortfall === null ? '完了しました。' : `終了しました。${short}。`}
        {redone.length > 0 && `${redoneText(redone)}。`}
      </p>
      <header className="ls-head" data-stage-text>
        <div className="ls-head-row">
          <b className={`ls-eyebrow ${shortfall === null ? 'is-ok' : 'is-wait'}`}>
            {shortfall === null ? '完了' : '終了'}
            {stage.endedAt === null ? '' : ` · ${clockText(stage.endedAt)}`}
          </b>
          <div className="ls-actions">
            <ShowGraphButton onShowGraph={onShowGraph} />
            {onOpenTeam !== undefined && (
              <button type="button" className="ls-btn" onClick={onOpenTeam}>
                Team を開く
              </button>
            )}
            <BackButton onBack={onBack} />
          </div>
        </div>
        <h2>{stage.title || '無題のタスク'}</h2>
        {shortfall !== null && (
          <p className="ls-sub is-ng" data-testid="live-stage-shortfall">
            {short}。くわしい内容は会話に残っています。
          </p>
        )}
        <RedoneNote redone={redone} names={names} />
        <Stats stage={stage} axisEnd={axisEnd} />
      </header>
      {/* What was made is the subject of this view: the images largest, then each lane's files. */}
      <section
        className={`ls-made${images.length > 0 ? ' has-images' : ''}`}
        aria-label="できた物"
        data-testid="live-stage-made"
        data-stage-text
      >
        {images.length > 0 && (
          <div className="ls-made-images" data-count={images.length}>
            {images.map((artifact) => (
              <StageFrame key={artifact.id} artifact={artifact} names={names} />
            ))}
            {allImages.length > images.length && (
              <p className="ls-more">ほか 画像 {allImages.length - images.length}</p>
            )}
          </div>
        )}
        <FileGroups stage={stage} names={names} roomy={images.length === 0} />
        {nothingMade && (
          <div className="ls-plate">
            <b>変わったファイルと画像の記録はありません</b>
            {stage.counts.checks > 0 && (
              <span>実行したコマンド {stage.counts.checks}件の記録があります。</span>
            )}
          </div>
        )}
      </section>
      <div className="ls-sunroom" data-stage-sun aria-hidden="true" />
      <div className="ls-ground" data-stage-horizon>
        <section>
          <h3>
            実行したコマンド
            {commands.length > shownCommands.length
              ? `（新しい ${shownCommands.length}件 / ${commands.length}件）`
              : ''}
          </h3>
          {shownCommands.length === 0 ? (
            <p className="ls-empty">実行したコマンドの記録はありません。</p>
          ) : (
            <CommandList commands={shownCommands} />
          )}
        </section>
        <section>
          {/* The list names the one that leads as well: the count is of the Workers alone. */}
          <h3>
            {stage.lanes.length > 1 && stage.lanes.some(({ role }) => role === 'leader')
              ? 'まとめ役と'
              : ''}
            担当 {crewCount(stage)}
          </h3>
          <ul className={`ls-crew${crew.length > 4 ? ' is-two' : ''}`}>
            {crew.map((lane) => {
              const name = names.get(lane.id) ?? lane.name;
              // Failed, and made good by a later Worker: not the red of something left undone.
              const redone = lane.status === 'failed' && lane.redone !== undefined;
              return (
                <li
                  key={lane.id}
                  title={[name, redone ? laneStatusText(lane, false) : '', laneModelText(lane)]
                    .filter(Boolean)
                    .join(' · ')}
                >
                  <b>{name}</b>
                  <em className={`is-${redone ? 'redone' : (lane.status ?? 'unknown')}`}>
                    {redone ? REDONE_SHORT_TEXT : laneStatusText(lane, false)}
                  </em>
                  {lane.startedAt !== null && lane.endedAt !== null && (
                    <small>{spanText(lane.endedAt - lane.startedAt)}</small>
                  )}
                </li>
              );
            })}
          </ul>
          {stage.lanes.length > crew.length && (
            <p className="ls-more">ほか {stage.lanes.length - crew.length}</p>
          )}
        </section>
        <section>
          <h3>次の一手</h3>
          <div className="ls-nexts">
            <button type="button" className="ls-btn is-primary" onClick={onBack}>
              会話で結果を読む
            </button>
            <button type="button" className="ls-btn" onClick={onContinue}>
              続きを頼む
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}

/**
 * `失敗 1（やり直して完了）：A → B`: the Workers that failed and whose work a later one finished.
 * Said calmly, beside what is complete: it is a record, not something left to do.
 */
function RedoneNote({
  redone,
  names,
  fact = false,
}: {
  redone: readonly StageRedone[];
  names: ReadonlyMap<string, string>;
  fact?: boolean;
}) {
  if (redone.length === 0) return null;
  const name = (lane: LiveStageLane) => names.get(lane.id) ?? lane.name;
  return (
    <p className={fact ? 'ls-fact' : 'ls-sub'} data-testid="live-stage-redone">
      {redoneText(redone)}：
      {redone
        .map(({ lane, by }) => (by === null ? name(lane) : `${name(lane)} → ${name(by)}`))
        .join('、')}
    </p>
  );
}

function StoppedView({
  stage,
  onBack,
  onResume,
  onOpenTeam,
  autoContinue,
  now,
  onShowGraph,
}: ViewProps & { onShowGraph: () => void }) {
  const axisEnd = stageAxisEnd(stage, now);
  const names = useMemo(() => laneNames(stage), [stage]);
  const failed = stage.phase === 'failed';
  // A persistent-mode Turn that ran to its deadline: recorded as a failure, told as what it is.
  const deadline = failed && stage.deadlineReached;
  // Parked work: nothing is going on, and nothing will until a person resumes it.
  const paused = stage.phase === 'paused';
  const pausedLanes = stage.lanes.filter(({ status }) => status === 'paused');
  const leaderFailed = stage.lanes.some(
    ({ role, status }) => role === 'leader' && status === 'failed',
  );
  // A Worker that failed and whose work a later one finished left nothing undone: it is said
  // under its own words, and is neither a reason nor a place where the work stopped.
  const redone = stageRedone(stage);
  const failedWorkers = stage.lanes.filter(
    ({ role, status, redone: made }) =>
      role !== 'leader' && status === 'failed' && made === undefined,
  );
  const rest = stage.lanes.filter(
    ({ status, redone: made }) => status !== 'completed' && made === undefined,
  );
  const commands = stage.artifacts
    .filter(({ kind }) => kind === 'check')
    .slice(-5)
    .reverse();
  const allFiles = stage.artifacts.filter(({ kind }) => kind === 'file');
  const files = allFiles.slice(-8).reverse();
  const waitingLanes = new Set(stage.approvals.map(({ by }) => by));
  return (
    <div className="ls-view ls-stopped">
      <p className="sr-only" role="status">
        {paused
          ? '再開を待っています。再開されるまで進みません。'
          : deadline
            ? `${PERSISTENT_DEADLINE_TEXT}。`
            : failed
              ? '失敗して止まりました。'
              : '途中で止まりました。'}
      </p>
      <header className="ls-head">
        <div className="ls-head-row">
          <b className={`ls-eyebrow ${paused ? 'is-wait' : 'is-ng'}`}>
            {paused
              ? '再開待ち'
              : deadline
                ? PERSISTENT_DEADLINE_TEXT
                : failed
                  ? '失敗で停止'
                  : '停止'}
            {stage.endedAt === null ? '' : ` · ${clockText(stage.endedAt)}`}
          </b>
          <div className="ls-actions">
            <ShowGraphButton onShowGraph={onShowGraph} />
            {onOpenTeam !== undefined && !paused && (
              <button type="button" className="ls-btn" onClick={onOpenTeam}>
                Team を開く
              </button>
            )}
          </div>
        </div>
        <h2>{paused ? '再開を待っています' : '途中で止まりました'}</h2>
        <p className="ls-sub">{stage.title || '無題のタスク'}</p>
        <Stats stage={stage} axisEnd={axisEnd} />
      </header>
      <div className="ls-cols">
        <section className="ls-card is-why">
          <h3>{paused ? 'いまの状態' : '止まった理由'}</h3>
          {paused ? (
            <p>
              {pausedLanes.map((lane) => names.get(lane.id) ?? lane.name).join('、')}
              は、再開されるまで進みません。いまは誰も作業していません。Team
              の画面で、止まった所を確かめて再開できます。
            </p>
          ) : failed ? (
            // Only a recorded reason is called the reason. A command that ended in an error is
            // listed with the other commands: nothing says the work stopped because of it.
            <>
              <p data-testid="live-stage-failure">
                {deadline
                  ? '持続モードの期限に到達しました。'
                  : stage.failureReason !== null
                    ? TURN_FAILURE_TEXT[stage.failureReason]
                    : leaderFailed
                      ? TURN_FAILURE_UNRECORDED_TEXT
                      : '止まった理由は記録にありません。'}
              </p>
              {failedWorkers.length > 0 && (
                <p className="ls-fact">
                  失敗で終わった担当：
                  {failedWorkers.map((lane) => names.get(lane.id) ?? lane.name).join('、')}
                </p>
              )}
              <RedoneNote redone={redone} names={names} fact />
              <p className="ls-fact">くわしい内容は会話に残っています。</p>
            </>
          ) : (
            <p>この作業は、終わる前に止まりました。会話とファイルの変更は残っています。</p>
          )}
        </section>
        <section className="ls-card">
          <h3>
            残った所<small>{rest.length}</small>
          </h3>
          {rest.length === 0 ? (
            <p>途中の担当はありません。</p>
          ) : (
            <ul className="ls-left">
              {rest.slice(0, 6).map((lane) => (
                <li key={lane.id}>
                  <b>{names.get(lane.id) ?? lane.name}</b>
                  <em className={lane.status === 'failed' ? 'is-ng' : undefined}>
                    {laneStatusText(lane, waitingLanes.has(lane.id))}
                  </em>
                  <span>{lane.latest ?? '記録はまだありません'}</span>
                </li>
              ))}
            </ul>
          )}
          {rest.length > 6 && <p className="ls-more">ほか {rest.length - 6}</p>}
        </section>
        <section className="ls-card" data-testid="live-stage-commands">
          <h3>
            実行したコマンド<small>{stage.counts.checks}件</small>
          </h3>
          {commands.length === 0 ? (
            <p>実行したコマンドの記録はありません。</p>
          ) : (
            <CommandList commands={commands} />
          )}
          {stage.counts.checks > commands.length && (
            <p className="ls-more">新しい {commands.length}件を表示しています</p>
          )}
        </section>
        <section className="ls-card is-wide">
          <h3>
            ここまでに変わったファイル
            <small>{amountText(stage.counts.files, filesAtLeast(stage), '件')}</small>
          </h3>
          {files.length === 0 && stage.unnamedFiles.length === 0 ? (
            <p>変わったファイルの記録はありません。</p>
          ) : (
            <Records artifacts={files} names={names} />
          )}
          {allFiles.length > files.length && (
            <p className="ls-more">新しい {files.length}件を表示しています</p>
          )}
          <UnnamedFilesLine unnamed={stage.unnamedFiles} />
        </section>
      </div>
      <div className="ls-acts" data-stage-text>
        {paused && onOpenTeam !== undefined ? (
          <button
            type="button"
            className="ls-btn is-primary"
            data-testid="live-stage-resume-team"
            onClick={onOpenTeam}
          >
            Team を開いて再開する
          </button>
        ) : (
          // The notice's own 「続ける」 goes on at once, and the conversation then hides its resume.
          !offersAutoContinue(autoContinue ?? null) && (
            <button
              type="button"
              className="ls-btn is-primary"
              data-testid="live-stage-resume"
              onClick={onResume}
            >
              会話に戻って再開する
            </button>
          )
        )}
        <BackButton onBack={onBack} />
      </div>
    </div>
  );
}
