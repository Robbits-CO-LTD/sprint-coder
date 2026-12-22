import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, RefObject } from 'react';
import './live-stage.css';
import { ApprovalCard } from '../ApprovalCard';
import { StageCanvas } from './StageCanvas';
import type { StageCanvasHandle } from './StageCanvas';
import { themeDefinition } from '../../../window-theme';
import type { ThemeId } from '../../../window-theme';
import type {
  LiveStage as LiveStageState,
  LiveStageArtifact,
  LiveStageLane,
  LiveStageMark,
} from '../../lib/live-stage';
import type { StageGeometry } from '../../lib/live-stage-paint';
import type { StageMotion } from '../../lib/live-stage-preference';
import {
  COMPACT_LANES,
  FEW_LANES,
  STAGE_INK,
  axisSpan,
  axisTicks,
  clockText,
  isLivePhase,
  laneModelText,
  laneRowHeight,
  laneStatusText,
  laneTimeText,
  shortfallText,
  spanText,
  stageAxisEnd,
  stageShortfall,
  stageSkyLight,
} from '../../lib/live-stage-view';
import type { ApprovalDecision, ApprovalSummary } from '../../types/sprint-coder';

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
  /** Back to the conversation. */
  onBack: () => void;
  /** Back to the conversation, ready to write the next request. */
  onContinue: () => void;
  /** Back to the conversation, at the control that resumes work that ended early. */
  onResume: () => void;
  /** Opens the Team's own view (Canvas or list). Absent without a Team. */
  onOpenTeam?: (() => void) | undefined;
};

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
        ? `コマンド（${mark.ok ? '合格' : '不合格'}）`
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

function useElementSize(ref: RefObject<HTMLElement | null>): { width: number; height: number } {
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
  }, [ref]);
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

export function LiveStage(props: LiveStageProps) {
  const { stage, theme, motion, onBack } = props;
  const rootRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<StageCanvasHandle>(null);
  const live = isLivePhase(stage.phase);
  const now = useNow(live);
  const scheme = themeDefinition(theme).scheme;
  const size = useElementSize(rootRef);
  const small = size.width > 0 && (size.width < 900 || size.height < 620);
  const measure = useCallback(
    () => (rootRef.current === null ? null : measureStage(rootRef.current)),
    [],
  );
  const invalidate = useCallback(() => canvasRef.current?.invalidate(), []);
  const ink = STAGE_INK[scheme];
  const style = {
    '--ls-ink': ink.ink,
    '--ls-mute': ink.mute,
    '--ls-run': ink.run,
    '--ls-ok': ink.ok,
    '--ls-wait': ink.wait,
    '--ls-ng': ink.ng,
  } as CSSProperties;

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
    // A dialog or a menu on top takes its own Escape.
    if (document.querySelector('dialog[open]') !== null) return;
    event.preventDefault();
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
        {stage.phase === 'idle' ? (
          <IdleView onBack={onBack} />
        ) : live ? (
          <RunView {...props} now={now} small={small} onLayout={invalidate} />
        ) : stage.phase === 'completed' ? (
          <DoneView {...props} now={now} small={small} />
        ) : (
          <StoppedView {...props} now={now} />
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
    stage.lanes.map((lane) => [lane.id, solo && lane.role === 'leader' ? '担当' : lane.name]),
  );
}

function checkCounts({ counts }: LiveStageState): string {
  if (counts.checks === 0) return '';
  if (counts.checksFailed > 0) return `不合格 ${counts.checksFailed}`;
  return counts.checksPassed === counts.checks ? 'すべて合格' : `合格 ${counts.checksPassed}`;
}

function RunView({
  stage,
  approvals,
  resolving,
  onDecision,
  motion,
  canStop,
  onStop,
  onBack,
  onOpenTeam,
  now,
  small,
  onLayout,
}: ViewProps & { small: boolean; onLayout: () => void }) {
  const axisEnd = stageAxisEnd(stage, now);
  const start = stage.startedAt;
  const names = useMemo(() => laneNames(stage), [stage]);
  const sky = stageSkyLight(stage);
  const waiting = approvals.length > 0;
  const lanesRef = useRef<HTMLDivElement>(null);
  const lanesSize = useElementSize(lanesRef);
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
  const ticks = start === null ? [] : axisTicks(start, axisEnd, small ? 2 : 5);
  const nowFraction = start === null ? 1 : (axisEnd - start) / axisSpan(start, axisEnd);
  const announcement =
    (waiting ? `承認待ち ${approvals.length}件。` : '進行中。') +
    (sky.finished === null
      ? ''
      : `担当 ${sky.finished.total} のうち ${sky.finished.done} が終了。`) +
    `届いた成果 ${stage.artifacts.length}件。`;

  return (
    <div className={`ls-view ls-run${waiting ? ' has-approval' : ''}`}>
      <p className="sr-only" role="status">
        {announcement}
      </p>
      <header className="ls-top">
        <div className="ls-title">
          <h2>{stage.title || '無題のタスク'}</h2>
          <p>
            担当 {stage.lanes.length}
            {start === null ? '' : ` · ${clockText(start)} 開始`}
          </p>
        </div>
        {waiting && <span className="ls-pill">承認待ち {approvals.length}件</span>}
        <dl className="ls-meters">
          {start !== null && (
            <div>
              <dt>経過</dt>
              <dd>{spanText(axisEnd - start)}</dd>
            </div>
          )}
          {sky.finished === null ? (
            <div>
              <dt>実行したコマンド</dt>
              <dd>
                {stage.counts.checks}
                <i>{checkCounts(stage)}</i>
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
            <dd>{stage.artifacts.length}</dd>
          </div>
        </dl>
        <div className="ls-actions">
          {onOpenTeam !== undefined && (
            <button type="button" className="ls-btn" onClick={onOpenTeam}>
              Team を開く
            </button>
          )}
          <BackButton onBack={onBack} />
          <button
            type="button"
            className="ls-btn"
            data-testid="live-stage-stop"
            disabled={!canStop}
            onClick={onStop}
          >
            止める
          </button>
        </div>
      </header>
      <div className={`ls-work${few ? ' is-few' : ''}`}>
        <div className="ls-lanes" ref={lanesRef}>
          <div className="ls-axis" aria-hidden="true">
            <span className="ls-axis-hint" />
            <div className="ls-ticks">
              {start !== null && (
                <>
                  <span className="ls-tick is-start" style={{ '--f': 0 } as CSSProperties}>
                    {clockText(start)} 開始
                  </span>
                  {ticks.map(({ at, fraction }) => (
                    <span
                      key={at}
                      className="ls-tick"
                      style={{ '--f': fraction.toFixed(4) } as CSSProperties}
                    >
                      {clockText(at)}
                    </span>
                  ))}
                  {nowFraction > 0.3 && (
                    <span
                      className="ls-tick is-now"
                      style={{ '--f': nowFraction.toFixed(4) } as CSSProperties}
                    >
                      いま {clockText(axisEnd)}
                    </span>
                  )}
                </>
              )}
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
                statusText={laneStatusText(lane, waitingLanes.has(lane.id))}
                timeText={laneTimeText(lane, axisEnd)}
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
        <aside className="ls-side">
          {waiting && (
            <section className="ls-approvals" aria-label="承認待ち" data-stage-approval>
              <h3 className="ls-eyebrow is-wait">承認待ち {approvals.length}件</h3>
              {approvals.map((approval) => (
                <ApprovalCard
                  key={approval.id}
                  approval={approval}
                  busy={resolving[approval.id] === true}
                  onDecision={(decision, userInputSelection, grantScope) =>
                    onDecision(approval.id, decision, userInputSelection, grantScope)
                  }
                />
              ))}
            </section>
          )}
          <Shelf stage={stage} names={names} large={few} />
        </aside>
      </div>
      <div className="ls-foot">
        {!compact && (
          <span className="ls-note" aria-hidden="true">
            {'線の印：｜ファイル\u3000●コマンド（×は不合格）\u3000◆画像'}
          </span>
        )}
        {motion !== 'none' && (
          <span className="ls-note">
            {sky.finished === null
              ? '空は、作業が終わると明けます'
              : `空の明るさ ＝ 終わった担当の割合（${sky.finished.done} / ${sky.finished.total}）`}
          </span>
        )}
      </div>
    </div>
  );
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
  statusText,
  timeText,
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
  statusText: string;
  timeText: string;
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
        className={`ls-row is-${status ?? 'unknown'}${tall ? ' is-tall' : ''}`}
        data-stage-row
        aria-expanded={open}
        onClick={() => onToggle(id)}
      >
        <span className="ls-who">
          <b>{name}</b>
          <span>{model}</span>
        </span>
        <span className="ls-track" data-stage-track aria-hidden="true" />
        <span className="ls-now">
          <span className="ls-latest">{latest ?? '記録はまだありません'}</span>
          <small>
            <em>{statusText}</em>
            {timeText}
          </small>
          {lastMark !== '' && <small className="ls-last">{lastMark}</small>}
        </span>
      </button>
    </li>
  );
});

function artifactWord(artifact: LiveStageArtifact): string {
  return artifact.kind === 'file'
    ? '変わったファイル'
    : artifact.kind === 'check'
      ? '実行したコマンド'
      : '画像';
}

function CheckResult({ ok }: { ok: boolean | null }) {
  return (
    <span className={`ls-res${ok === true ? ' is-ok' : ok === false ? ' is-ng' : ''}`}>
      {ok === true ? '合格' : ok === false ? '不合格' : '結果なし'}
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
        <li key={artifact.id} className={fresh?.has(artifact.id) ? 'is-new' : undefined}>
          <code>{artifact.label}</code>
          {artifact.kind === 'check' ? <CheckResult ok={artifact.ok} /> : <span />}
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
}: {
  stage: LiveStageState;
  names: ReadonlyMap<string, string>;
  large: boolean;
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
          届いた成果<b>{artifacts.length}</b>
        </h3>
        <span>
          画像 {counts.images} · ファイル {counts.files} · コマンド {counts.checks}
        </span>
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
        </>
      ) : (
        artifacts.length === 0 && (
          <p className="ls-empty">
            まだ届いていません。変わったファイルと実行したコマンドが、ここに並びます。
          </p>
        )
      )}
    </section>
  );
}

const imageCache = new Map<string, string>();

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
  const [loaded, setLoaded] = useState<{ id: string; url: string | null } | null>(null);
  const url = imageCache.get(imageId) ?? (loaded?.id === imageId ? loaded.url : undefined);
  useEffect(() => {
    if (imageCache.has(imageId)) return;
    const read = window.sprintCoder?.images?.read;
    let cancelled = false;
    void (typeof read === 'function' ? read(imageId) : Promise.reject(new Error('no images')))
      .then((bytes) => {
        const dataUrl = `data:${bytes.mimeType};base64,${bytes.base64}`;
        imageCache.set(imageId, dataUrl);
        if (!cancelled) setLoaded({ id: imageId, url: dataUrl });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ id: imageId, url: null });
      });
    return () => {
      cancelled = true;
    };
  }, [imageId]);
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
  const checks = checkCounts(stage);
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
          <dd>{counts.lanes}</dd>
        </div>
      )}
      <div>
        <dt>変わったファイル</dt>
        <dd>{counts.files}</dd>
      </div>
      <div>
        <dt>確認（実行したコマンド）</dt>
        <dd>
          {counts.checks}件
          {checks !== '' && (
            <small className={counts.checksFailed > 0 ? 'is-ng' : 'is-ok'}>{checks}</small>
          )}
        </dd>
      </div>
    </dl>
  );
}

function DoneView({
  stage,
  onBack,
  onContinue,
  onOpenTeam,
  now,
  small,
}: ViewProps & { small: boolean }) {
  const axisEnd = stageAxisEnd(stage, now);
  const names = useMemo(() => laneNames(stage), [stage]);
  const images = stage.artifacts.filter(({ kind }) => kind === 'image').slice(-(small ? 2 : 3));
  const checks = stage.artifacts.filter(({ kind }) => kind === 'check');
  const shownChecks = checks.slice(-5);
  const shortfall = stageShortfall(stage);
  const short = shortfall === null ? '' : shortfallText(shortfall);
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
      </p>
      <header className="ls-head" data-stage-text>
        <div className="ls-head-row">
          <b className={`ls-eyebrow ${shortfall === null ? 'is-ok' : 'is-wait'}`}>
            {shortfall === null ? '完了' : '終了'}
            {stage.endedAt === null ? '' : ` · ${clockText(stage.endedAt)}`}
          </b>
          <div className="ls-actions">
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
        <Stats stage={stage} axisEnd={axisEnd} />
      </header>
      <div className="ls-gallery" data-stage-sun>
        {images.length > 0 ? (
          images.map((artifact) => (
            <StageFrame key={artifact.id} artifact={artifact} names={names} />
          ))
        ) : (
          <div className="ls-plate">
            <b>届いた成果 {stage.artifacts.length}件</b>
            <span>
              変わったファイル {stage.counts.files} · 実行したコマンド {stage.counts.checks}件
            </span>
          </div>
        )}
      </div>
      <div className="ls-ground" data-stage-horizon>
        <section>
          <h3>
            確認の結果
            {checks.length > shownChecks.length
              ? `（新しい ${shownChecks.length}件 / ${checks.length}件）`
              : ''}
          </h3>
          {shownChecks.length === 0 ? (
            <p className="ls-empty">実行したコマンドの記録はありません。</p>
          ) : (
            <ul className="ls-chk">
              {shownChecks.map((artifact) => (
                <li key={artifact.id}>
                  <CheckResult ok={artifact.ok} />
                  <code>{artifact.label}</code>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section>
          <h3>担当 {stage.lanes.length}</h3>
          <ul className={`ls-crew${crew.length > 4 ? ' is-two' : ''}`}>
            {crew.map((lane) => (
              <li key={lane.id}>
                <b>{names.get(lane.id) ?? lane.name}</b>
                <em className={`is-${lane.status ?? 'unknown'}`}>{laneStatusText(lane, false)}</em>
                <span>{laneModelText(lane)}</span>
                {lane.startedAt !== null && lane.endedAt !== null && (
                  <small>{spanText(lane.endedAt - lane.startedAt)}</small>
                )}
              </li>
            ))}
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

function StoppedView({ stage, onBack, onResume, onOpenTeam, now }: ViewProps) {
  const axisEnd = stageAxisEnd(stage, now);
  const names = useMemo(() => laneNames(stage), [stage]);
  const failed = stage.phase === 'failed';
  // Parked work: nothing is going on, and nothing will until a person resumes it.
  const paused = stage.phase === 'paused';
  const pausedLanes = stage.lanes.filter(({ status }) => status === 'paused');
  const failedLanes = stage.lanes.filter(({ status }) => status === 'failed');
  const failedCheck = stage.artifacts
    .filter(({ kind, ok }) => kind === 'check' && ok === false)
    .at(-1);
  const rest = stage.lanes.filter(({ status }) => status !== 'completed');
  const records = stage.artifacts
    .filter(({ kind }) => kind !== 'image')
    .slice(-4)
    .reverse();
  const waitingLanes = new Set(stage.approvals.map(({ by }) => by));
  return (
    <div className="ls-view ls-stopped">
      <p className="sr-only" role="status">
        {paused
          ? '再開を待っています。再開されるまで進みません。'
          : failed
            ? '失敗して止まりました。'
            : '途中で止まりました。'}
      </p>
      <header className="ls-head">
        <div className="ls-head-row">
          <b className={`ls-eyebrow ${paused ? 'is-wait' : 'is-ng'}`}>
            {paused ? '再開待ち' : failed ? '失敗で停止' : '停止'}
            {stage.endedAt === null ? '' : ` · ${clockText(stage.endedAt)}`}
          </b>
          <div className="ls-actions">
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
            <>
              <p>
                {failedLanes.length === 0
                  ? '作業が失敗して終わりました。'
                  : `${failedLanes.map((lane) => names.get(lane.id) ?? lane.name).join('、')}が失敗して終わりました。`}
                くわしい内容は会話に残っています。
              </p>
              {failedCheck !== undefined && (
                <pre>
                  <b>{failedCheck.label}</b>
                  {'\n'}不合格
                </pre>
              )}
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
        <section className="ls-card">
          <h3>
            ここまでに届いた成果<small>{stage.artifacts.length}件</small>
          </h3>
          {records.length === 0 ? (
            <p>届いた成果はありません。</p>
          ) : (
            <Records artifacts={records} names={names} />
          )}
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
          <button
            type="button"
            className="ls-btn is-primary"
            data-testid="live-stage-resume"
            onClick={onResume}
          >
            会話に戻って再開する
          </button>
        )}
        <BackButton onBack={onBack} />
      </div>
    </div>
  );
}
