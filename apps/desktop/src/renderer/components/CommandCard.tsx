import { useEffect, useMemo, useRef, useState } from 'react';
import type { ApprovalSummary, CommandOutputRecord } from '../types/sprint-coder';
import { desktopActionSummary, desktopTargetText, desktopTextLabel } from '../lib/desktop-action';
import type { CommandCardState } from '../store/appStore';
import { WorkerAvatar } from './WorkerAvatar';
import {
  abbreviateHomePath,
  abbreviateHomePathsIn,
  abbreviateHomePathsInArgument,
} from '../lib/home-path';
import {
  commandDurationMs,
  exactArgvDisplay,
  shellLineOf,
  projectCommandLines,
} from '../store/command-projection';

const LINE_HEIGHT = 22;
const VIEWPORT_HEIGHT = 242;
const OVERSCAN = 8;

const RISK_LABEL = { low: '低リスク', medium: '中リスク', high: '高リスク' } as const;

export function CommandCard({
  taskId,
  card,
  desktopAction: approvalAction,
}: {
  taskId: string;
  card: CommandCardState;
  /** The approval card's description of this desktop-control run, when it had one: it names the
   * part. Without one (a run that needed no card) the row uses Main's own description. */
  desktopAction?: NonNullable<ApprovalSummary['desktopAction']> | undefined;
}) {
  const { command, tail } = card;
  const desktopAction = approvalAction ?? command.desktopAction;
  // Whose run it was, as Main recorded it as the run started, or else as its card named it.
  const requester = command.desktopAction?.requester ?? approvalAction?.requester;
  const [expanded, setExpanded] = useState(false);
  const [outputs, setOutputs] = useState<CommandOutputRecord[]>([]);
  const [outputError, setOutputError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopRequested, setStopRequested] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [now, setNow] = useState(Date.now());
  const expandedRef = useRef(false);
  const cursorRef = useRef(0);
  const loadingRef = useRef(false);
  const targetOutputSeqRef = useRef(tail.lastOutputSeq);
  targetOutputSeqRef.current = tail.lastOutputSeq;
  const shellLine = shellLineOf(command.executable, command.argv);
  const exactCommand = useMemo(
    () => shellLine ?? exactArgvDisplay(command.executable, command.argv),
    [command.argv, command.executable, shellLine],
  );

  useEffect(() => {
    if (command.state !== 'running' && command.state !== 'starting') return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [command.state]);

  async function loadOutput(reset: boolean): Promise<void> {
    if (!window.sprintCoder || typeof window.sprintCoder.commands?.outputPage !== 'function')
      return;
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setOutputError(null);
    let afterSeq = reset ? 0 : cursorRef.current;
    const loaded: CommandOutputRecord[] = [];
    let succeeded = false;
    try {
      for (;;) {
        const page = await window.sprintCoder.commands.outputPage({
          taskId,
          commandId: command.id,
          afterSeq,
          limit: 200,
          maxBytes: 262_144,
        });
        loaded.push(...page.items);
        if (page.nextAfterSeq < afterSeq || (!page.eof && page.nextAfterSeq === afterSeq))
          throw new Error('コマンド出力のcursorが進みませんでした');
        afterSeq = page.nextAfterSeq;
        if (page.eof) break;
      }
      cursorRef.current = afterSeq;
      setOutputs((current) => {
        const base = reset ? [] : current;
        const bySeq = new Map(base.map((item) => [item.seq, item]));
        for (const item of loaded) bySeq.set(item.seq, item);
        return [...bySeq.values()].sort((left, right) => left.seq - right.seq);
      });
      succeeded = true;
    } catch (error) {
      setOutputError(error instanceof Error ? error.message : '出力を読み込めませんでした');
    } finally {
      loadingRef.current = false;
      setLoading(false);
      if (expandedRef.current && succeeded && targetOutputSeqRef.current > cursorRef.current)
        queueMicrotask(() => void loadOutput(false));
    }
  }

  useEffect(() => {
    if (expanded && tail.lastOutputSeq > cursorRef.current) void loadOutput(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expanded, tail.lastOutputSeq]);

  // Shortened for the screen only; Copy gives `exactCommand`. An argument is shortened before it
  // is quoted as JSON, so that a home folder with spaces is taken whole.
  const shownCommand =
    shellLine === null
      ? exactArgvDisplay(
          abbreviateHomePathsInArgument(command.executable),
          command.argv.map(abbreviateHomePathsInArgument),
        )
      : abbreviateHomePathsIn(shellLine);
  const fullLines = useMemo(() => projectCommandLines(outputs), [outputs]);
  const firstVisible = Math.max(0, Math.floor(scrollTop / LINE_HEIGHT) - OVERSCAN);
  const lastVisible = Math.min(
    fullLines.length,
    Math.ceil((scrollTop + VIEWPORT_HEIGHT) / LINE_HEIGHT) + OVERSCAN,
  );
  const visibleLines = fullLines.slice(firstVisible, lastVisible);
  const duration = commandDurationMs(command, now);
  const commandFacts = (
    <>
      <div className="command-card__fact">
        <span>cwd</span>
        {/* The home folder names the person: it is shortened where it is only shown. */}
        <code>{abbreviateHomePath(command.cwd)}</code>
      </div>
      <div className="command-card__fact">
        <span>{shellLine === null ? 'argv' : 'cmd'}</span>
        <code>{shownCommand}</code>
        <button
          type="button"
          className="command-card__copy"
          onClick={() => void navigator.clipboard.writeText(exactCommand)}
          aria-label="コマンドをコピー"
        >
          Copy
        </button>
      </div>
    </>
  );

  function toggleExpanded(): void {
    if (expanded) {
      expandedRef.current = false;
      setExpanded(false);
      return;
    }
    cursorRef.current = 0;
    expandedRef.current = true;
    setOutputs([]);
    setExpanded(true);
    void loadOutput(true);
  }

  async function stopExecution(): Promise<void> {
    if (stopping || !window.sprintCoder) return;
    setStopping(true);
    setStopRequested(true);
    setStopError(null);
    try {
      // A model may finish its answer while a yielded command is still running.
      // Cancel the owning turn, not whichever newer turn is currently active.
      await window.sprintCoder.turns.cancel({
        taskId,
        turnId: command.turnId,
        startNextQueued: false,
      });
    } catch {
      setStopError('停止を確認できませんでした。もう一度お試しください。');
    } finally {
      setStopping(false);
    }
  }

  return (
    <section
      className={`command-card command-card--${command.state}`}
      data-testid="command-card"
      aria-label="コマンド実行"
    >
      <header className="command-card__head">
        <span className="command-card__kind">
          {desktopAction === undefined ? 'Command' : 'デスクトップ操作'}
        </span>
        <span
          className={`command-card__status${
            command.state === 'exited' && command.exitCode !== 0 ? ' is-failure' : ''
          }`}
        >
          {commandStatus(command)}
        </span>
        {desktopAction === undefined ? (
          <span className={`command-card__risk risk-${command.risk}`}>
            {RISK_LABEL[command.risk]}
          </span>
        ) : (
          <span className="command-card__risk" data-testid="command-desktop-title">
            {desktopAction.title}
          </span>
        )}
        {/* Only a Team Worker is named on the row: a run with no name is the Leader's, which is
            every run of a Task without a Team, so naming it there would repeat on each row. */}
        {desktopAction === undefined || requester === undefined || 'leader' in requester ? null : (
          <RunRequester requester={requester} />
        )}
        <span className="command-card__duration" data-testid="command-duration">
          {formatDuration(duration)}
        </span>
      </header>
      {desktopAction === undefined ? (
        <div className="command-card__body">
          <p className="command-card__purpose">{command.purpose}</p>
          {commandFacts}
        </div>
      ) : (
        <div className="command-card__body">
          {desktopAction.target === undefined ? null : (
            <p className="command-card__purpose">{desktopTargetText(desktopAction.target)}</p>
          )}
          {desktopAction.destination === undefined ? null : (
            <p className="command-card__purpose">
              移動先: {desktopTargetText(desktopAction.destination)}
            </p>
          )}
          {desktopAction.text === undefined ? null : (
            <div className="command-card__fact command-card__fact--wide">
              <span>{desktopTextLabel(desktopAction)}</span>
              <code>「{desktopAction.text}」</code>
            </div>
          )}
          {/* The summary is named with the heading, target and start time, so each row's
              details read apart. */}
          <details className="command-card__details">
            <summary
              aria-label={`詳細（実行内容） ${desktopActionSummary(desktopAction)} ${startedLabel(command.createdAt)}`}
            >
              詳細（実行内容）
            </summary>
            <p className="command-card__purpose">AI の説明: {command.purpose}</p>
            {commandFacts}
          </details>
        </div>
      )}

      {expanded ? (
        <div className="command-card__expanded">
          <div className="command-card__environment">
            <span>environment</span>
            <code>{JSON.stringify(command.envDelta)}</code>
          </div>
          <div
            className="command-card__output command-card__output--virtual"
            role="log"
            aria-label="コマンドの全出力"
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
          >
            <div style={{ height: fullLines.length * LINE_HEIGHT, position: 'relative' }}>
              <div
                style={{
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  top: firstVisible * LINE_HEIGHT,
                }}
              >
                {visibleLines.map((line, index) => (
                  <div
                    className={`command-card__output-line is-${line.stream}`}
                    data-stream={line.stream}
                    key={`${line.outputSeq}:${firstVisible + index}`}
                  >
                    <span className="sr-only">{line.stream}: </span>
                    {line.text || ' '}
                  </div>
                ))}
              </div>
            </div>
          </div>
          {loading ? <p className="command-card__notice">出力を読み込み中…</p> : null}
          {outputError ? (
            <p className="command-card__notice is-error" role="alert">
              {outputError}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="command-card__output" role="log" aria-label="コマンドの直近の出力">
          {tail.lines.map((line, index) => (
            <div
              className={`command-card__output-line is-${line.stream}`}
              data-stream={line.stream}
              key={`${line.outputSeq}:${index}`}
            >
              <span className="sr-only">{line.stream}: </span>
              {line.text || ' '}
            </div>
          ))}
        </div>
      )}

      <footer className="command-card__footer">
        {command.truncated ? <span>出力上限に達しました</span> : <span />}
        {command.state === 'running' || command.state === 'starting' ? (
          <button type="button" disabled={stopping} onClick={() => void stopExecution()}>
            {stopping ? '停止中…' : 'この実行を停止'}
          </button>
        ) : null}
        <button type="button" onClick={toggleExpanded}>
          {expanded ? '出力を折り畳む' : '出力を展開'}
        </button>
      </footer>
      {stopError || (stopRequested && command.state === 'failed') ? (
        <p role="alert">
          {stopError ??
            '停止を確認できませんでした。アプリを再起動してからもう一度お試しください。'}
        </p>
      ) : null}
    </section>
  );
}

type RunRequesterValue = Exclude<
  NonNullable<NonNullable<ApprovalSummary['desktopAction']>['requester']>,
  { leader: true }
>;

/**
 * Which Team Worker's desktop-control run the row is, small in its head: the Worker's face and
 * name as its approval card shows them (the same face and color). A long name is cut on the row
 * and is read whole from its title and accessible name.
 */
function RunRequester({ requester }: { requester: RunRequesterValue }) {
  const text = `頼んだ担当: ${requester.label}`;
  return (
    <span
      className="command-card__requester"
      data-testid="command-desktop-requester"
      data-requester-color={requester.colorIndex ?? 'none'}
      title={text}
    >
      <WorkerAvatar name={requester.label} colorIndex={requester.colorIndex} small />
      {/* Read whole, with what it is, whatever the row cuts off on screen. */}
      <span className="sr-only">頼んだ担当: </span>
      <span className="command-card__requester-name">{requester.label}</span>
    </span>
  );
}

function startedLabel(createdAt: string): string {
  const time = new Date(createdAt);
  return Number.isNaN(time.getTime()) ? '' : `${time.toLocaleTimeString('ja-JP')} 開始`;
}

function commandStatus(command: CommandCardState['command']): string {
  if (command.state === 'exited') return `exit ${command.exitCode ?? '?'}`;
  if (command.state === 'canceled') return 'canceled';
  if (command.state === 'failed') return 'failed';
  if (command.state === 'interrupted') return 'interrupted';
  return command.state === 'running' ? 'running' : 'starting';
}

function formatDuration(durationMs: number): string {
  const seconds = Math.floor(durationMs / 1_000);
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}
