import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppStore } from '../store/appStore';
import {
  activityHeadline,
  describeActivity,
  workerRuntimeLabel,
} from '../lib/team-activity-display';
import { EXECUTION_STATE_LABELS, executionStateLabel } from '../lib/team-execution-display';
import { teamHistory, teamFrame } from '../lib/team-honeycomb';
import type { TeamActivitySummary, TeamDetail } from '../types/sprint-coder';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Eye,
  Pause,
  Pencil,
  Play,
  Search,
  Terminal,
  Users,
  X,
} from './icons';
import './team-graph-panel.css';

function HiveIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 1 17 4V10L12 13 7 10V4ZM7 10 2 13V19L7 22 12 19V13M17 10 22 13V19L17 22 12 19" />
    </svg>
  );
}

export function TeamGraphButton({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  return (
    <>
      <button
        type="button"
        className="hive-toggle"
        ref={trigger}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title="Teamの作業グラフ"
        aria-label="Teamの作業グラフ"
        onClick={() => setOpen(!open)}
      >
        <HiveIcon />
        <span>作業グラフ</span>
      </button>
      {open &&
        createPortal(
          <TeamGraphPanel id={panelId} taskId={taskId} onClose={close} />,
          document.body,
        )}
    </>
  );
}

function MemberIcon({ role, leader }: { role: string; leader: boolean }) {
  if (leader)
    return (
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="m2 6 5.5 5L12 3l4.5 8L22 6l-3 11H5ZM5 20h14" />
      </svg>
    );
  if (/調査|検索|分析|research|search|analyst/i.test(role)) return <Search />;
  if (/検証|レビュー|テスト|review|test|qa\b/i.test(role)) return <Eye />;
  if (/実装|開発|修正|code|dev|implement/i.test(role)) return <Terminal />;
  if (/設計|執筆|文書|design|writ/i.test(role)) return <Pencil />;
  return <Users />;
}

function TeamGraphPanel({
  id,
  taskId,
  onClose,
}: {
  id: string;
  taskId: string;
  onClose: () => void;
}) {
  const detail = useAppStore((s) => s.teamByTask[taskId]);
  const failed = useAppStore((s) => s.teamLoadFailedByTask[taskId]);
  const [wide, setWide] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    close.current?.focus({ preventScroll: true });
  }, []);
  return (
    <aside
      id={id}
      className="hive-panel"
      data-wide={wide}
      aria-label="Teamの作業グラフ"
      onKeyDown={(event) => {
        if (wide && event.key === 'Tab') {
          const controls = event.currentTarget.querySelectorAll<HTMLElement>(
            'button:enabled, input:enabled',
          );
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (first && last && event.target === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          }
        }
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          event.preventDefault();
          onClose();
        }
      }}
    >
      <header className="hive-header">
        <HiveIcon />
        <h2>Teamの作業グラフ</h2>
        <button type="button" onClick={() => setWide(!wide)} aria-pressed={wide}>
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            aria-hidden="true"
          >
            <path
              d={
                wide ? 'M2 8h6V2m8 0v6h6M2 16h6v6m8 0v-6h6' : 'M9 3H3v6m18 0V3h-6M3 15v6h6m6 0h6v-6'
              }
            />
          </svg>
          {wide ? 'パネルに戻す' : '大きく表示'}
        </button>
        <button type="button" ref={close} aria-label="作業グラフを閉じる" onClick={onClose}>
          <X />
        </button>
      </header>
      {failed && (
        <p role="alert" className="hive-note">
          最新の記録を取得できません。Teamを開き直してください。
        </p>
      )}
      {detail ? (
        <TeamGraph key={detail.team.id} detail={detail} />
      ) : (
        !failed && (
          <p className="hive-note">
            {detail === null ? 'このタスクにはTeamがありません。' : '記録を読み込んでいます…'}
          </p>
        )
      )}
    </aside>
  );
}

function tone(status: string) {
  if (status === '失敗') return 'error';
  if (status === '完了' || status === '報告済み') return 'done';
  if (status === '作業中' || status === '統合中' || status === '処理中') return 'active';
  return 'idle';
}

const colors = ['#5be4ff', '#bc98ff', '#54efba', '#ff92bc', '#88a9ff', '#ff9869'];
function memberColor(index: number) {
  return index === 0 ? '#ffcf72' : colors[(index - 1) % colors.length];
}

function displayEvent(row: TeamActivitySummary, leader: string) {
  return {
    ...row,
    actorRole: row.actorAgentId === leader ? 'リーダー' : row.actorRole,
    status:
      row.status && Object.hasOwn(EXECUTION_STATE_LABELS, row.status)
        ? executionStateLabel(row.status)
        : row.status,
  };
}

function TeamGraph({ detail }: { detail: TeamDetail }) {
  const history = useMemo(() => teamHistory(detail), [detail]);
  const { events, leader } = history;
  const [selection, select] = useState<string | null>(null);
  const [step, setStep] = useState<number | null>(null);
  const [playing, play] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [bounds, setBounds] = useState({ width: 356, height: 306 });
  const viewport = useRef<HTMLDivElement>(null);
  const inspector = useRef<HTMLDivElement>(null);
  const total = events.length;
  const position = Math.min(step ?? total, total);
  const event = events[position - 1];
  const nodes = teamFrame(history, step);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const selected = selection ? byId.get(selection) : undefined;
  const active = selected?.id ?? (step !== null ? event?.subjectAgentId : null);
  const parent = byId.get(active ?? '')?.parentId;
  const rows = events
    .slice(0, position)
    .filter(
      (row) => !selected || row.actorAgentId === selected.id || row.subjectAgentId === selected.id,
    );
  const [limit, setLimit] = useState(40);
  const left = Math.min(...history.nodes.map((n) => n.x)) - 72;
  const top = Math.min(...history.nodes.map((n) => n.y)) - 66;
  const width = Math.max(...history.nodes.map((n) => n.x)) + 72 - left;
  const height = Math.max(...history.nodes.map((n) => n.y)) + 66 - top;
  const scale = Math.min(1.8, bounds.width / width, bounds.height / height) * zoom;
  const marker = useId();
  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width && entry.contentRect.height) {
        setBounds({ width: entry.contentRect.width, height: entry.contentRect.height });
      }
    });
    observer.observe(view);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view) return;
    view.scrollLeft = view.scrollWidth / 2 - view.clientWidth / 2;
    view.scrollTop = view.scrollHeight / 2 - view.clientHeight / 2;
  }, [zoom, bounds]);
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => {
      if (position + 1 >= total) {
        setStep(null);
        play(false);
      } else setStep(position + 1);
    }, 900);
    return () => clearTimeout(timer);
  }, [playing, position, total]);
  function seek(next: number) {
    if (inspector.current) inspector.current.scrollTop = 0;
    play(false);
    select(null);
    setStep(next >= total ? null : Math.max(0, next));
    setLimit(40);
  }
  function pick(id: string | null) {
    play(false);
    select(id);
    setLimit(40);
  }
  return (
    <>
      <div className="hive-summary">
        <span>
          <b>{nodes.length - 1}</b> 人の担当者
        </span>
        <span>
          <b>{position}</b> 件の記録
        </span>
        <span className="hive-mode" data-live={step === null}>
          {step === null ? '最新の状態' : playing ? '再生中' : '履歴を表示中'}
        </span>
      </div>
      <div className="hive-content">
        <div className="hive-map">
          <div className="hive-viewport" ref={viewport}>
            <div className="hive-world" style={{ width: width * scale, height: height * scale }}>
              <div
                style={{
                  width,
                  height,
                  transform: 'scale(' + scale + ')',
                  transformOrigin: 'top left',
                }}
              >
                <svg className="hive-lines" width={width} height={height} aria-hidden="true">
                  <g className="hive-orbit" transform={`translate(${-left} ${-top})`}>
                    <circle r="63" strokeDasharray="1 4.5" strokeWidth="4" />
                    <circle r="70" strokeDasharray="36 9 2 9" />
                    <circle r="120" />
                    <circle r="124" strokeDasharray="1 6" />
                  </g>
                  <defs>
                    <marker
                      id={marker}
                      markerWidth="6"
                      markerHeight="6"
                      refX="5"
                      refY="3"
                      orient="auto"
                    >
                      <path d="M0 0 6 3 0 6Z" fill="context-stroke" />
                    </marker>
                  </defs>
                  {nodes.map((node) => {
                    const from = byId.get(node.parentId ?? '');
                    if (!from || from.id === node.id) return null;
                    const dx = node.x - from.x,
                      dy = node.y - from.y;
                    const length = Math.hypot(dx, dy);
                    const lit =
                      active === node.id ||
                      active === from.id ||
                      (!active && step === null && tone(node.status) === 'active');
                    const direction = (Math.atan2(dy, dx) * 180) / Math.PI;
                    return (
                      <g
                        key={node.id}
                        className="hive-link"
                        data-lit={lit}
                        color={memberColor(node.index)}
                        transform={`translate(${from.x - left} ${from.y - top}) rotate(${direction})`}
                      >
                        <path d={`M44 0H${length - 48}`} markerEnd={'url(#' + marker + ')'} />
                        <path
                          key={lit ? event?.id : 'idle'}
                          className="hive-signal"
                          d={`M44 0H${length - 48}`}
                          pathLength="100"
                        />
                      </g>
                    );
                  })}
                </svg>
                {nodes.map((node) => (
                  <button
                    type="button"
                    key={node.id}
                    className="hive-cell"
                    data-tone={tone(node.status)}
                    data-leader={node.id === leader}
                    data-active={node.id === active}
                    data-related={
                      node.id === parent || (active != null && node.parentId === active)
                    }
                    aria-pressed={selected?.id === node.id}
                    aria-label={node.role + '、' + node.status}
                    title={node.role + ' · ' + node.status}
                    style={{
                      left: node.x - left,
                      top: node.y - top,
                      color: memberColor(node.index),
                      animationDelay: step === null ? Math.min(node.index, 6) * 90 + 'ms' : '0ms',
                    }}
                    onClick={() => pick(selected?.id === node.id ? null : node.id)}
                  >
                    <MemberIcon role={node.role} leader={node.id === leader} />
                    <strong>{node.role}</strong>
                    <small>
                      {tone(node.status) === 'done' && <Check size={14} />}
                      {node.status}
                    </small>
                  </button>
                ))}
              </div>
            </div>
          </div>
          <span className="hive-caption">
            {step === null
              ? selected
                ? '選択した担当の履歴を表示中'
                : '六角形を選ぶと履歴を絞れます'
              : event
                ? activityHeadline(displayEvent(event, leader))
                : '作業開始前'}
          </span>
          <div className="hive-zoom">
            <button
              type="button"
              aria-label="縮小"
              disabled={zoom <= 1}
              onClick={() => setZoom(Math.max(1, zoom / 1.5))}
            >
              −
            </button>
            <button type="button" aria-label="全体を表示" onClick={() => setZoom(1)}>
              全体
            </button>
            <button
              type="button"
              aria-label="拡大"
              disabled={scale >= 2.3}
              onClick={() => setZoom(zoom * 1.5)}
            >
              ＋
            </button>
          </div>
        </div>
        <div className="hive-playback">
          <button
            type="button"
            disabled={!total}
            aria-label={playing ? '一時停止' : '作業履歴を再生'}
            onClick={() => {
              if (!playing) {
                if (inspector.current) inspector.current.scrollTop = 0;
                select(null);
                if (position === total) setStep(0);
              }
              play(!playing);
            }}
          >
            {playing ? <Pause size={14} /> : <Play size={14} />}
          </button>
          <button
            type="button"
            disabled={!position}
            aria-label="前の記録"
            onClick={() => seek(position - 1)}
          >
            <ArrowLeft size={14} />
          </button>
          <input
            type="range"
            min={0}
            max={total}
            step={1}
            value={position}
            disabled={!total}
            aria-label="作業履歴の位置"
            aria-valuetext={`${total}件中${position}件目`}
            onChange={(e) => seek(e.target.valueAsNumber)}
          />
          <button
            type="button"
            disabled={position === total}
            aria-label="次の記録"
            onClick={() => seek(position + 1)}
          >
            <ArrowRight size={14} />
          </button>
          <button type="button" disabled={step === null} onClick={() => seek(total)}>
            最新
          </button>
        </div>
        <div className="hive-inspector" ref={inspector} key={selected?.id ?? 'all'}>
          {selected && (
            <section className="hive-member">
              <div>
                <strong>{selected.role}</strong> <span>{selected.status}</span>
                <button type="button" onClick={() => pick(null)}>
                  全員に戻る
                </button>
              </div>
              {selected.parentId && <p>依頼元 {byId.get(selected.parentId)?.role ?? '不明'}</p>}
              {selected.worker && (
                <p>
                  {workerRuntimeLabel(selected.worker)} {selected.worker.requestedModel}
                </p>
              )}
              {selected.worker?.objective && step === null && <p>{selected.worker.objective}</p>}
            </section>
          )}
          <h3>
            {selected ? '担当者の履歴' : '作業の流れ'} <span>{rows.length}件</span>
          </h3>
          {rows.length === 0 && (
            <p className="hive-note">
              {step === 0
                ? '作業開始前です。再生すると順に表示されます。'
                : '記録が追加されると、ここに作業の流れが表示されます。'}
            </p>
          )}
          <ol className="hive-log">
            {rows
              .slice(-limit)
              .reverse()
              .map((row) => {
                const activity = describeActivity(displayEvent(row, leader));
                const id = row.subjectAgentId;
                const member = id && byId.get(id);
                return (
                  <li
                    key={row.id}
                    style={{ color: member ? memberColor(member.index) : undefined }}
                  >
                    <time dateTime={row.recordedAt}>{activity.timeLabel}</time>
                    <button type="button" disabled={!id || !byId.has(id)} onClick={() => pick(id)}>
                      {activity.headline}
                      {activity.detailLabel && <small>{activity.detailLabel}</small>}
                    </button>
                  </li>
                );
              })}
          </ol>
          {rows.length > limit && (
            <button type="button" onClick={() => setLimit(limit + 40)}>
              前の記録を表示
            </button>
          )}
        </div>
      </div>
    </>
  );
}
