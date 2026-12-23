import {
  approvalImpactLabel,
  approvalReasonText,
  approvalRiskLabel,
  approvalRiskLevel,
  approvalToolLine,
  readApprovalWording,
} from '../lib/approval-labels';
import { composerField } from '../lib/stage-writing';
import { stageOverInput } from '../lib/live-stage-preference';
import { useAppStore } from '../store/appStore';
import { shellLineOf } from '../store/command-projection';
import { APPROVAL_DECISION_FAILED_MESSAGE } from '../../approval-feedback';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { MouseEvent, ReactNode, RefObject } from 'react';
import { Monitor, TriangleAlert } from './icons';
import type { ApprovalDecision, ApprovalSummary } from '../types/sprint-coder';
import { desktopModeLabel, desktopTargetText, desktopTextLabel } from '../lib/desktop-action';
import { DESKTOP_CONTROL_LEADER_LABEL, type ApprovalRequester } from '@sprint-coder/contracts';
import { DesktopCursorSwatch, desktopCursorColor } from './DesktopCursorSwatch';
import { WorkerAvatar } from './WorkerAvatar';

type ApprovalCardProps = {
  approval: ApprovalSummary;
  busy: boolean;
  onDecision: (
    decision: ApprovalDecision,
    userInputSelection?: number,
    grantScope?: 'app',
  ) => void | Promise<string | undefined>;
};

type ApprovalCardViewProps = Omit<ApprovalCardProps, 'onDecision'> & {
  expired: boolean;
  decisionError: string | null;
  onDecision: (...args: Parameters<ApprovalCardProps['onDecision']>) => void;
  cardRef: RefObject<HTMLElement | null>;
  onClickCapture: (event: MouseEvent) => void;
};

/** How long a card has to have stood where it is before a pointer can allow what it asks. */
export const SETTLE_MS = 500;
const PLACE_CHECK_MS = 100;
/** A shift smaller than this leaves the pointer on the button it was on. */
const SETTLED_PX = 8;

/**
 * Tells a press meant for this card from one meant for what was there a moment before: when a card
 * is answered the next one moves up under the pointer, and a second press would allow a command
 * nobody has read. A pointer's press is hasty while the card has only just appeared or moved, and
 * as the second press of a double click. A key goes to the button that has the focus, wherever
 * that is, so it never is.
 */
function useHastyPress(approvalId: string) {
  const cardRef = useRef<HTMLElement>(null);
  const place = useRef<DOMRect | null>(null);
  const movedAt = useRef(0);
  const hasty = useRef(false);
  const settled = useRef<ReturnType<typeof setTimeout>>(undefined);
  const look = useCallback(() => {
    const now = cardRef.current?.querySelector('.approval-card__actions')?.getBoundingClientRect();
    if (now === undefined) return;
    const last = place.current;
    if (
      last !== null &&
      (['top', 'left', 'right'] as const).every(
        (side) => Math.abs(now[side] - last[side]) < SETTLED_PX,
      )
    )
      return;
    place.current = now;
    movedAt.current = performance.now();
    // The card says so itself, without a word: the style sheet draws the answers that allow
    // fainter for as long as a press on them is not taken. Set on the element, not as state: it
    // follows the same clock as the press, and a render of the card must not be what ends it.
    const card = cardRef.current;
    card?.setAttribute('data-settling', '');
    clearTimeout(settled.current);
    settled.current = setTimeout(() => card?.removeAttribute('data-settling'), SETTLE_MS);
  }, []);
  // Before the first paint, so a card never appears ready and then fades.
  useLayoutEffect(() => {
    place.current = null;
    look();
    const timer = setInterval(look, PLACE_CHECK_MS);
    return () => {
      clearInterval(timer);
      clearTimeout(settled.current);
    };
  }, [approvalId, look]);
  const onClickCapture = useCallback(
    ({ detail }: MouseEvent) => {
      look();
      hasty.current =
        detail > 1 || (detail === 1 && performance.now() - movedAt.current < SETTLE_MS);
    },
    [look],
  );
  return { cardRef, onClickCapture, hasty };
}

export function ApprovalCard({ approval, onDecision, ...props }: ApprovalCardProps) {
  const deadline = Date.parse(approval.expiresAt);
  const [now, setNow] = useState(Date.now);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const expired = Number.isFinite(deadline) && now >= deadline;
  const { hasty, ...press } = useHastyPress(approval.id);
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      const current = Date.now();
      setNow((previous) => Math.max(previous, current));
      if (current < deadline)
        timer = setTimeout(check, Math.min(deadline - current, 2_147_483_647));
    };
    check();
    window.addEventListener('focus', check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', check);
    };
  }, [deadline]);

  const view: ApprovalCardViewProps = {
    ...props,
    ...press,
    approval,
    expired,
    decisionError,
    onDecision: (...args) => {
      // A refusal always goes through. The last answer to a question is sent as one, but is not.
      const refusal = args[0] === 'deny' && approval.toolName !== 'request_user_input';
      if (hasty.current && !refusal) return;
      // A backgrounded window's timer can be delayed. Check the clock before dispatch too.
      if ((expired || Date.now() >= deadline) && !refusal) {
        setNow((previous) => Math.max(previous, Date.now()));
        return;
      }
      setDecisionError(null);
      const pending = onDecision(...args);
      if (pending !== undefined)
        void pending.then(
          (error) => {
            if (error !== undefined) setDecisionError(error);
          },
          () => setDecisionError(APPROVAL_DECISION_FAILED_MESSAGE),
        );
    },
  };
  return approval.desktopAction === undefined ? (
    <CommandApprovalCard {...view} />
  ) : (
    <DesktopControlApprovalCard {...view} action={approval.desktopAction} />
  );
}

/** Under a stage that came up by itself the input keeps the keys: a letter begun is not lost. */
function inputKeepsFocus(): boolean {
  const field = document.activeElement;
  return (
    field !== null &&
    field === composerField() &&
    stageOverInput(useAppStore.getState().selectedTaskId)
  );
}

function ApprovalDecisionFeedback({
  expired,
  decisionError,
}: Pick<ApprovalCardViewProps, 'expired' | 'decisionError'>) {
  return (
    <>
      {expired && (
        <p role="status" className="approval-card__note">
          承認の期限が切れました。続けるには、現在のTurnを停止してから依頼を送り直してください。
        </p>
      )}
      {decisionError !== null && (
        <p role="alert" className="approval-card__note">
          {decisionError}
        </p>
      )}
    </>
  );
}

/**
 * Whose call the card is for, when it is a Team Worker's. A Worker's calls are raised in the
 * Leader's Task, so the card opens with this: the Worker's face as the Team view draws it (in its
 * desktop cursor's color, when it has one) and its name in words, which never depend on the color.
 * Main names the Worker from its own binding of the call. Nothing for the Leader's own calls.
 */
function WorkerRequester({ id, requester }: { id: string; requester: ApprovalRequester }) {
  return (
    <div
      id={id}
      className="approval-card__requester-strip"
      data-testid="approval-requester"
      data-requester-color={requester.colorIndex ?? 'none'}
    >
      <WorkerAvatar name={requester.label} colorIndex={requester.colorIndex} small />
      <span className="approval-card__requester-label">頼んだ担当</span>
      <strong>{requester.label}</strong>
    </div>
  );
}

function CommandApprovalCard({
  approval,
  busy,
  onDecision,
  expired,
  decisionError,
  cardRef,
  onClickCapture,
}: ApprovalCardViewProps) {
  const [executionExpanded, setExecutionExpanded] = useState(false);
  const ids = useId();
  const headingId = `${ids}-heading`;
  const targetId = `${ids}-target`;
  const requesterId = `${ids}-requester`;
  // A stdin write is approved on its exact characters, and those characters are live-only: they
  // are never stored, so a card rebuilt from a snapshot or from the durable event does not have
  // them (Issue #473). Approving without them would approve bytes nobody read, so the card fails
  // closed — deny stays available, allow does not.
  const stdinApproval = approval.toolName === 'write_stdin';
  const liveDetailMissing = stdinApproval && approval.ephemeralExecution === undefined;
  // Project memory and Skill packages are approved one call at a time (Issue #546): the card says what
  // is being kept and where, offers no Task-wide allow, and cannot be allowed when it cannot show
  // the content.
  const perCall = perCallApproval(approval);
  const perCallContentMissing = perCall !== null && perCall.content === null;
  const execution =
    perCall !== null
      ? (perCall.content ?? approval.execution)
      : liveDetailMissing
        ? describeWithheldStdin(approval.execution)
        : (approval.ephemeralExecution ?? approval.execution);
  // Never collapsed for stdin: an allow must not be reachable over a partially rendered value.
  const executionIsLong = !stdinApproval && execution.length > 512;
  const userInput =
    approval.toolName === 'request_user_input' ? parseUserInput(approval.execution) : null;
  const readWording = readApprovalWording(approval);
  const stdinNote = standardInputNote(approval);
  const explanation = readWording?.explanation ?? approvalReasonText(approval);
  const shellCommand = approvalShellLine(approval);
  // A per-call approval covers everything it keeps, so it cannot be allowed while part of the
  // content is folded away: the rest of a long memory, or a later file of a draft, is exactly where
  // something unread would sit. Deny stays available throughout.
  const perCallContentCollapsed = perCall !== null && executionIsLong && !executionExpanded;
  const allowDisabled =
    busy || expired || liveDetailMissing || perCallContentMissing || perCallContentCollapsed;
  const labelledBy = userInput === null ? `${headingId} ${targetId}` : headingId;

  useEffect(() => {
    if (!inputKeepsFocus()) cardRef.current?.focus({ preventScroll: true });
  }, [approval.id, cardRef]);

  return (
    <section
      ref={cardRef}
      className="approval-card"
      aria-label={userInput === null ? 'ツール実行の承認' : 'AIからの確認'}
      aria-describedby={approval.requester === undefined ? undefined : requesterId}
      aria-busy={busy}
      data-testid="approval-card"
      onClickCapture={onClickCapture}
      tabIndex={-1}
    >
      {approval.requester === undefined ? null : (
        <WorkerRequester id={requesterId} requester={approval.requester} />
      )}
      <div className="approval-card__head">
        <span className="approval-card__icon">
          <TriangleAlert size={16} />
        </span>
        <div>
          <strong id={headingId}>
            {perCall !== null
              ? perCall.title
              : userInput === null
                ? (readWording?.question ?? '実行の承認が必要です')
                : userInput.question}
          </strong>
          <div className="approval-card__tool">
            {approvalToolLine(approval.toolName, approval.capability)}
          </div>
        </div>
        <span className={`approval-card__risk risk-${approval.risk}`}>
          {approvalRiskLabel(approval.risk)}
        </span>
      </div>
      <ApprovalCardBody>
        {userInput === null && perCall === null && shellCommand === null && explanation !== null ? (
          <p>{explanation}</p>
        ) : null}
        {approval.protectedPlace === undefined ? null : (
          <p className="approval-card__warning" role="note" data-testid="approval-protected-place">
            保護された場所（{approval.protectedPlace}）
            {readWording?.sends === '名前の一覧' ? '' : 'のファイル'}です。許可すると
            {readWording?.sends ?? '内容'}がAIに送られます。読むたびに確認します。
          </p>
        )}
        {approval.capability === 'shell.execute' ? (
          <p className="approval-card__warning" role="note">
            コマンドの実行または実行中プロセスへの入力を許可します。対象と実行内容を確認してください。
          </p>
        ) : null}
        {stdinNote === null ? null : (
          <p className="approval-card__warning" role="note">
            {stdinNote}
          </p>
        )}
        {liveDetailMissing ? (
          <p className="approval-card__warning" role="alert" data-testid="approval-stdin-withheld">
            入力内容を再取得できないため承認できません。拒否して、送り直してもらってください。
          </p>
        ) : null}
        {perCallContentMissing ? (
          <p
            className="approval-card__warning"
            role="alert"
            data-testid="approval-content-withheld"
          >
            内容を表示できないため許可できません。拒否してください。
          </p>
        ) : null}
        {perCallContentCollapsed ? (
          <p className="approval-card__warning" role="note" data-testid="approval-expand-to-allow">
            内容をすべて表示すると、許可できるようになります。
          </p>
        ) : null}
        <dl className="approval-card__facts">
          <div>
            <dt>対象</dt>
            <dd id={targetId}>{approval.target}</dd>
          </div>
          {readWording === null || readWording.requestedPath === null ? null : (
            <div>
              <dt>AIの指定</dt>
              <dd>{readWording.requestedPath}（実際の場所は上のとおり）</dd>
            </div>
          )}
          {readWording !== null ? null : (
            <div>
              <dt>影響</dt>
              <dd>{perCall?.impact ?? approvalImpactLabel(approval.impact)}</dd>
            </div>
          )}
          {shellCommand === null ? null : (
            <>
              <div>
                <dt>コマンド</dt>
                <dd>
                  <code data-testid="approval-shell-command">{shellCommand.line}</code>
                </dd>
              </div>
              {shellCommand.cwd === null ? null : (
                <div>
                  <dt>実行場所</dt>
                  <dd>
                    <code>{shellCommand.cwd}</code>
                  </dd>
                </div>
              )}
            </>
          )}
          {readWording !== null ? null : (
            <div>
              <dt>{perCall?.contentLabel ?? '実行内容'}</dt>
              <dd>
                {shellCommand !== null && !executionExpanded ? null : (
                  <code
                    className={executionIsLong && !executionExpanded ? 'is-collapsed' : undefined}
                  >
                    {executionIsLong && !executionExpanded
                      ? `${execution.slice(0, 512)}…`
                      : execution}
                  </code>
                )}
                {executionIsLong || shellCommand !== null ? (
                  <button
                    type="button"
                    className="approval-card__disclosure"
                    aria-expanded={executionExpanded}
                    onClick={() => setExecutionExpanded((value) => !value)}
                  >
                    {executionExpanded ? '実行内容を折り畳む' : '実行内容をすべて表示'}
                  </button>
                ) : null}
              </dd>
            </div>
          )}
        </dl>
        {readWording === null ? null : (
          <details className="approval-card__details" data-testid="approval-read-details">
            <summary id={`${ids}-details`} aria-labelledby={`${ids}-details ${labelledBy}`}>
              詳しい情報
            </summary>
            <dl className="approval-card__facts">
              <div>
                <dt>道具</dt>
                <dd>{approval.toolName}</dd>
              </div>
              <div>
                <dt>実行内容</dt>
                <dd>
                  <code>{execution}</code>
                </dd>
              </div>
            </dl>
          </details>
        )}
      </ApprovalCardBody>
      <ApprovalDecisionFeedback expired={expired} decisionError={decisionError} />
      {/* A question's answers are the AI's own sentences, of any length: marked, so a layout can
          give each one a line of its own. */}
      <div
        className="approval-card__actions"
        data-answers={userInput === null ? undefined : 'choices'}
      >
        {/* Each button is named with the card's heading (and target), so two cards side by side
            read apart to a screen reader. */}
        <button
          type="button"
          className="primary"
          data-testid="approval-allow-once"
          id={`${ids}-once`}
          aria-labelledby={`${ids}-once ${labelledBy}`}
          disabled={allowDisabled}
          onClick={() => onDecision('allow_once', userInput === null ? undefined : 0)}
        >
          {userInput?.choices[0] ?? '今回のみ許可'}
        </button>
        {perCall === null && approval.protectedPlace === undefined ? (
          <button
            data-testid="approval-allow-task"
            type="button"
            id={`${ids}-task`}
            aria-labelledby={`${ids}-task ${labelledBy}`}
            disabled={allowDisabled}
            onClick={() => onDecision('allow_task', userInput === null ? undefined : 1)}
          >
            {userInput?.choices[1] ?? 'タスク中許可'}
          </button>
        ) : null}
        {userInput === null || userInput.choices.length === 3 ? (
          <button
            className={userInput === null ? 'danger' : undefined}
            data-testid="approval-deny"
            type="button"
            id={`${ids}-deny`}
            aria-labelledby={`${ids}-deny ${labelledBy}`}
            disabled={busy || (expired && userInput !== null)}
            onClick={() => onDecision('deny', userInput === null ? undefined : 2)}
          >
            {userInput?.choices[2] ?? '拒否'}
          </button>
        ) : null}
      </div>
      {busy ? (
        <span className="sr-only" role="status">
          承認結果を保存しています
        </span>
      ) : null}
    </section>
  );
}

/**
 * What a card says about the call, between its heading and its answers. A place that gives the
 * card less room than it needs (the stage's panel) lets this part alone move, so who asks, the
 * heading and every answer stay where they are and the whole of a long command can still be read.
 * Only while it does move is it a stop for the keyboard, with a name, so the arrow keys reach all
 * of it; where everything fits it is a plain box.
 */
function ApprovalCardBody({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [moves, setMoves] = useState(false);
  const check = useCallback(() => {
    const body = ref.current;
    if (body !== null) setMoves(body.scrollHeight > body.clientHeight + 1);
  }, []);
  // After every render: what is folded away or shown in full changes the height of the content.
  useLayoutEffect(check);
  useEffect(() => {
    const body = ref.current;
    if (body === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    observer.observe(body);
    return () => observer.disconnect();
  }, [check]);
  return (
    <div
      ref={ref}
      className="approval-card__body"
      {...(moves
        ? { tabIndex: 0, role: 'group', 'aria-label': '承認の内容（上下に動かせます）' }
        : {})}
    >
      {children}
    </div>
  );
}

type DesktopAction = NonNullable<ApprovalSummary['desktopAction']>;

/**
 * A desktop-control run's card: what it does, to which app and part, and what it enters, as Main
 * described it from the sealed argv. The command itself stays one click away under 「詳細」, open
 * from the start when Main could not confirm the target. 「Task中許可」 is offered only when Main
 * says the run may be covered by one (it refuses one anyway for a run that uses the foreground).
 */
function DesktopControlApprovalCard({
  approval,
  busy,
  onDecision,
  expired,
  decisionError,
  cardRef,
  onClickCapture,
  action,
}: ApprovalCardViewProps & { action: DesktopAction }) {
  const ids = useId();
  const headingId = `${ids}-heading`;
  const targetId = `${ids}-target`;
  const requesterId = `${ids}-requester`;
  const labelledBy = action.target === undefined ? headingId : `${headingId} ${targetId}`;
  const badge = desktopModeLabel(action);
  // A Team Worker's run opens with the Worker, as every other card of its calls does: as its
  // cursor names and colors it. The Leader's own run keeps the Leader's cursor beside the title.
  const worker =
    action.requester !== undefined && !('leader' in action.requester)
      ? action.requester
      : approval.requester;
  const leader = worker === undefined && action.requester !== undefined;
  // Offered by Main beside 「Task中許可」 only; Main refuses it for a card that did not offer it.
  const appGrant = action.allowTaskGrant ? action.appGrant : undefined;

  useEffect(() => {
    if (!inputKeepsFocus()) cardRef.current?.focus({ preventScroll: true });
  }, [approval.id, cardRef]);

  return (
    <section
      ref={cardRef}
      className={`approval-card approval-card--desktop approval-card--${action.mode}`}
      aria-labelledby={labelledBy}
      aria-describedby={worker === undefined ? undefined : requesterId}
      aria-busy={busy}
      data-testid="approval-card"
      onClickCapture={onClickCapture}
      data-desktop-mode={action.mode}
      tabIndex={-1}
    >
      {worker === undefined ? null : <WorkerRequester id={requesterId} requester={worker} />}
      <div className="approval-card__head">
        <span className="approval-card__icon">
          <Monitor size={16} />
        </span>
        <div>
          <strong id={headingId}>{action.title}</strong>
          <div className="approval-card__tool">デスクトップ操作</div>
          {leader ? (
            // The Leader's own run, named and colored as the Leader's cursor on the desktop is.
            <div
              className="approval-card__tool approval-card__requester"
              data-testid="desktop-approval-requester"
              data-requester-color="leader"
            >
              <DesktopCursorSwatch color={desktopCursorColor({ leader: true })} />
              {`${DESKTOP_CONTROL_LEADER_LABEL} の依頼`}
            </div>
          ) : null}
        </div>
        {badge === null ? null : (
          <span
            className={`approval-card__mode is-${action.mode}`}
            data-testid="desktop-approval-mode"
          >
            {badge}
          </span>
        )}
      </div>
      <ApprovalCardBody>
        <DesktopStepFacts step={action} targetId={targetId} />
        {action.steps === undefined || action.steps.length === 0 ? null : (
          <ol className="approval-card__steps" data-testid="desktop-approval-steps">
            {action.steps.map((step, index) => (
              <li key={index}>
                <strong>{step.title}</strong>
                {step.mode === 'foreground' && action.mode === 'foreground' ? null : badgeFor(step)}
                <DesktopStepFacts step={step} />
              </li>
            ))}
          </ol>
        )}
        {action.notes.map((note) => (
          <p key={note} className="approval-card__warning" role="note">
            {note}
          </p>
        ))}
        <details
          className="approval-card__details"
          open={action.openDetails}
          data-testid="desktop-approval-details"
        >
          {/* Named with the card's heading and target, so each card's details read apart. */}
          <summary id={`${ids}-details`} aria-labelledby={`${ids}-details ${labelledBy}`}>
            詳細（実行内容）
          </summary>
          <dl className="approval-card__facts">
            <div>
              <dt>実行ファイル</dt>
              <dd>{approval.target}</dd>
            </div>
            <div>
              <dt>影響</dt>
              <dd>{approvalImpactLabel(approval.impact)}</dd>
            </div>
            <div>
              <dt>実行内容</dt>
              <dd>
                <code>{approval.execution}</code>
              </dd>
            </div>
            <div>
              <dt>道具</dt>
              <dd>{approvalToolLine(approval.toolName, approval.capability)}</dd>
            </div>
            <div>
              <dt>危険度</dt>
              <dd>{approvalRiskLevel(approval.risk)}</dd>
            </div>
          </dl>
        </details>
        {appGrant === undefined ? null : (
          <p
            id={`${ids}-app-note`}
            className="approval-card__note"
            data-testid="desktop-approval-app-grant-note"
          >
            {desktopAppGrantNote(appGrant.app)}
          </p>
        )}
      </ApprovalCardBody>
      <ApprovalDecisionFeedback expired={expired} decisionError={decisionError} />
      <div className="approval-card__actions">
        <button
          type="button"
          className="primary"
          data-testid="approval-allow-once"
          id={`${ids}-once`}
          aria-labelledby={`${ids}-once ${labelledBy}`}
          disabled={busy || expired}
          onClick={() => onDecision('allow_once')}
        >
          今回のみ許可
        </button>
        {action.allowTaskGrant ? (
          <button
            data-testid="approval-allow-task"
            type="button"
            id={`${ids}-task`}
            aria-labelledby={`${ids}-task ${labelledBy}`}
            disabled={busy || expired}
            onClick={() => onDecision('allow_task')}
          >
            タスク中許可
          </button>
        ) : null}
        {appGrant === undefined ? null : (
          <button
            data-testid="approval-allow-app-task"
            type="button"
            id={`${ids}-app`}
            aria-labelledby={`${ids}-app ${labelledBy}`}
            aria-describedby={`${ids}-app-note`}
            disabled={busy || expired}
            onClick={() => onDecision('allow_task', undefined, 'app')}
          >
            このアプリはタスク中許可
          </button>
        )}
        <button
          className="danger"
          data-testid="approval-deny"
          type="button"
          id={`${ids}-deny`}
          aria-labelledby={`${ids}-deny ${labelledBy}`}
          disabled={busy}
          onClick={() => onDecision('deny')}
        >
          拒否
        </button>
      </div>
      {busy ? (
        <span className="sr-only" role="status">
          承認結果を保存しています
        </span>
      ) : null}
    </section>
  );
}

/** What 「このアプリは Task 中許可」 allows, and what it leaves on its own card. */
function desktopAppGrantNote(app: string): string {
  return `このタスクの間、「${app}」のすべての窓（前から開いていた窓も含む）で、読み取りと、裏での操作（押す・値を入れる・選ぶ・窓の移動や大きさの変更など）を確認なしで進めます。キー入力、窓を前に出す操作、アプリの起動と終了、画面全体を読む操作は、毎回確認します。読み取りには窓の画像を撮ることも含み、撮った画像はこのタスクの AI（接続先のサービス）に送ります。クラウドAPIには、画像を送るたびに接続先とモデルを表示し、承認を求めます。`;
}

function badgeFor(step: Pick<DesktopAction, 'mode' | 'kind'>) {
  const label = desktopModeLabel(step);
  return label === null ? null : (
    <span className={`approval-card__mode is-${step.mode}`}>{label}</span>
  );
}

function DesktopStepFacts({
  step,
  targetId,
}: {
  step: Pick<DesktopAction, 'target' | 'destination' | 'text' | 'textRole'>;
  targetId?: string;
}) {
  if (step.target === undefined && step.destination === undefined && step.text === undefined)
    return null;
  return (
    <dl className="approval-card__facts">
      {step.target === undefined ? null : (
        <div>
          <dt>対象</dt>
          <dd id={targetId}>{desktopTargetText(step.target)}</dd>
        </div>
      )}
      {step.target?.fullName === undefined ? null : (
        <div>
          <dt>名前（全部）</dt>
          <dd data-testid="desktop-approval-full-name">{step.target.fullName}</dd>
        </div>
      )}
      {step.destination === undefined ? null : (
        <div>
          <dt>移動先</dt>
          <dd>{desktopTargetText(step.destination)}</dd>
        </div>
      )}
      {step.text === undefined ? null : (
        <div>
          <dt>{desktopTextLabel(step)}</dt>
          <dd>
            <code>「{step.text}」</code>
          </dd>
        </div>
      )}
    </dl>
  );
}

/** The shell line of a command approval, so the person reads it as typed and not as JSON. */
function approvalShellLine(approval: ApprovalSummary): { line: string; cwd: string | null } | null {
  if (approval.capability !== 'shell.execute' || approval.toolName === 'write_stdin') return null;
  try {
    const { executable, argv, cwd } = JSON.parse(approval.execution) as {
      cwd?: unknown;
      executable?: unknown;
      argv?: unknown;
    };
    if (
      typeof executable !== 'string' ||
      !Array.isArray(argv) ||
      !argv.every((value) => typeof value === 'string')
    )
      return null;
    const line = shellLineOf(executable, argv);
    return line === null ? null : { line, cwd: typeof cwd === 'string' ? cwd : null };
  } catch {
    return null;
  }
}

/**
 * Says out loud what the approved command's stdin does. A command spawns with stdin open, so the
 * approved argv is not the whole story; anything written afterwards is approved on its own card
 * (Issue #473), and that card is the one that carries the characters being sent.
 */
function standardInputNote(approval: ApprovalSummary): string | null {
  if (approval.capability !== 'shell.execute') return null;
  if (approval.toolName === 'write_stdin')
    return '実行中のコマンドの標準入力へ送信されます。コマンドの動作は、ここで送る内容によって変わります。';
  let stdinMode: unknown;
  try {
    stdinMode = (JSON.parse(approval.execution) as { stdinMode?: unknown }).stdinMode;
  } catch {
    return null;
  }
  return stdinMode === 'approved-writes'
    ? '標準入力は開いたままです。実行開始後に送られる入力は、write_stdin として別途承認します。'
    : null;
}

/**
 * What a stdin approval shows once its characters are gone.
 *
 * The durable record keeps only how many bytes were offered and their digest — no excerpt, because
 * a bare password typed for `sudo -S` reads as ordinary text and no scanner would have caught it.
 */
function describeWithheldStdin(execution: string): string {
  try {
    const value = JSON.parse(execution) as { charsBytes?: unknown; charsMac?: unknown };
    if (typeof value.charsBytes !== 'number' || typeof value.charsMac !== 'string')
      return execution;
    return `stdin ${value.charsBytes} bytes, mac=${value.charsMac}\n（送信内容は保存していないため表示できません）`;
  } catch {
    return execution;
  }
}

/**
 * The wording of a per-call approval card (Issue #546), keyed on the capability the approval was
 * recorded under. `content` is null when the approved content cannot be read back from the card's
 * execution text, and the card then refuses to be allowed.
 */
function perCallApproval(approval: ApprovalSummary): {
  title: string;
  impact: string;
  contentLabel: string;
  content: string | null;
} | null {
  if (approval.capability === 'project.memory.write')
    return {
      title: 'プロジェクトメモリに追加',
      impact: 'この Turn が成功すると追加され、以後の Turn の文脈に入ります',
      contentLabel: '保存する内容',
      content: projectMemoryContent(approval.execution),
    };
  if (approval.capability === 'skill.draft.write' && isSkillUpdateExecution(approval.execution))
    return {
      title: 'Skill を更新',
      impact:
        '許可すると、選択中のSkillをこの変更で更新し、以後のタスクでは更新後の内容が使われます',
      contentLabel: '変更点（- 削除した行 / + 追加した行）',
      content: skillUpdateContent(approval.execution),
    };
  if (approval.capability === 'skill.draft.write')
    return {
      title: 'Skill をインストール',
      impact: '許可するとSkillをインストールし、以後のタスクで利用できます',
      contentLabel: 'インストールするファイル',
      content: skillInstallContent(approval.execution),
    };
  return null;
}

/** Returns the memory text, or null when the execution is not `{ content: string }`. */
function projectMemoryContent(execution: string): string | null {
  try {
    const value = JSON.parse(execution) as { content?: unknown };
    return typeof value.content === 'string' ? value.content : null;
  } catch {
    return null;
  }
}

function isSkillUpdateExecution(execution: string): boolean {
  try {
    const value = JSON.parse(execution) as { skillUpdate?: unknown };
    return typeof value.skillUpdate === 'object' && value.skillUpdate !== null;
  } catch {
    return false;
  }
}

/**
 * Issue #1637: every changed line of a Skill update, file by file, or null when the execution is
 * not a complete update.
 */
function skillUpdateContent(execution: string): string | null {
  try {
    const { skillUpdate } = JSON.parse(execution) as {
      skillUpdate?: { skillId?: unknown; changes?: unknown };
    };
    const changes = skillUpdate?.changes;
    if (
      typeof skillUpdate?.skillId !== 'string' ||
      !Array.isArray(changes) ||
      changes.length === 0 ||
      !changes.every(
        (change: unknown) =>
          typeof change === 'object' &&
          change !== null &&
          typeof (change as { path?: unknown }).path === 'string' &&
          typeof (change as { status?: unknown }).status === 'string' &&
          typeof (change as { diff?: unknown }).diff === 'string',
      )
    )
      return null;
    const statusLabel = (status: string) =>
      status === 'added' ? '追加' : status === 'removed' ? '削除' : '変更';
    return [
      `Skill: ${skillUpdate.skillId}（更新）`,
      ...(changes as { path: string; status: string; diff: string }[]).map(
        ({ path, status, diff }) => `■ ${path}（${statusLabel(status)}）\n${diff}`,
      ),
    ].join('\n\n');
  } catch {
    return null;
  }
}

/** Every file of the draft in full, or null when the execution is not a complete Skill package. */
function skillInstallContent(execution: string): string | null {
  try {
    const value = JSON.parse(execution) as { kind?: unknown; skillId?: unknown; files?: unknown };
    const files = value.files;
    if (
      typeof value.kind !== 'string' ||
      typeof value.skillId !== 'string' ||
      !Array.isArray(files) ||
      files.length === 0 ||
      !files.every(
        (file: unknown) =>
          typeof file === 'object' &&
          file !== null &&
          typeof (file as { path?: unknown }).path === 'string' &&
          typeof (file as { content?: unknown }).content === 'string',
      )
    )
      return null;
    return [
      `Skill: ${value.skillId}（${value.kind}）`,
      ...(files as { path: string; content: string }[]).map(
        ({ path, content }) => `--- ${path} ---\n${content}`,
      ),
    ].join('\n\n');
  } catch {
    return null;
  }
}

function parseUserInput(execution: string): { question: string; choices: string[] } | null {
  try {
    const value = JSON.parse(execution) as {
      question?: unknown;
      choices?: unknown;
      raw?: { question?: unknown; choices?: unknown };
    };
    const question = value.question ?? value.raw?.question;
    const choices = value.choices ?? value.raw?.choices;
    if (
      typeof question !== 'string' ||
      !Array.isArray(choices) ||
      choices.length < 2 ||
      choices.length > 3 ||
      !choices.every((choice) => typeof choice === 'string')
    )
      return null;
    return { question, choices: choices as string[] };
  } catch {
    return null;
  }
}
