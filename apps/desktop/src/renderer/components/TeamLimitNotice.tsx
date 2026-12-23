import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useAppStore } from '../store/appStore';
import {
  isGraphStep,
  laterStepCount,
  limitStop,
  switchRuleLines,
  teamLimitHold,
  teamLimitNoticeText,
  workLimitNoticeText,
  workLimitStops,
  type LimitNoticeText,
} from '../lib/team-limit-text';
import type { TeamDetail, TeamExecutionSummary } from '../types/sprint-coder';

// 上限か、同じ操作の繰り返しで止まった作業の知らせ。進行画面・Team の一覧・Canvas の担当のカードが
// 同じ部品を使う。押した後の変化は、押す前から文で見せる。色だけでは伝えず、動きも付けない。

function useTeamBusy(taskId: string): boolean {
  return useAppStore((state) => state.teamBusyByTask[taskId] === true);
}

function Frame({
  text,
  who,
  testId,
  children,
}: {
  text: LimitNoticeText;
  who?: string | undefined;
  testId: string;
  children: (previewId: string) => ReactNode;
}) {
  const id = useId();
  return (
    <section
      className="limit-notice"
      role="group"
      aria-labelledby={`${id}-title`}
      data-testid={testId}
    >
      <p className="limit-notice-title" id={`${id}-title`}>
        {who !== undefined && <span className="limit-notice-who">{who}</span>}
        {text.heading}
      </p>
      <p className="limit-notice-text">{text.body}</p>
      {children(`${id}-preview`)}
    </section>
  );
}

const TEAM_STOP_TEXT: LimitNoticeText = {
  heading: 'Team 全体の上限で止まりました',
  body: 'ここまでの変更は残っています。',
  preview: 'Team 全体の上限の知らせから、ほかの作業と一緒に続けられます。',
  action: '',
};

/** 上限で止まった作業 1 件。止まっていなければ何も出さない。 */
export function TeamLimitNotice({
  taskId,
  team,
  execution,
  who,
}: {
  taskId: string;
  team: TeamDetail;
  execution: TeamExecutionSummary;
  /** 担当の名前。担当のカードの外に出す時だけ。 */
  who?: string | undefined;
}) {
  const busy = useTeamBusy(taskId);
  const ending = useAppStore((state) => state.teamStopping[execution.id] === true);
  const continuePast = useAppStore((state) => state.continueTeamPastLimit);
  const endAtLimit = useAppStore((state) => state.endTeamExecutionAtLimit);
  const [editing, setEditing] = useState(false);
  const [instruction, setInstruction] = useState('');
  const fieldId = useId();
  const endNoteId = useId();
  const revision = team.team.revision;
  // 指示の入力をやめたら、キーボードの位置を「指示を変える」へ戻す。
  const editRef = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) editRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  const stopped = limitStop(execution);
  const limit = execution.limit;
  if (stopped === null || limit === undefined) return null;
  // 合計の上限で止まった作業は、Team の合計の知らせ（TeamLimitTotalNotice）からまとめて続ける。
  const total = stopped.scope === 'team';
  const text = total ? TEAM_STOP_TEXT : workLimitNoticeText(limit, stopped, team.limits?.bounded);
  const blocked = stopped.blockedReason;
  const repeat = stopped.kind === 'repeat';
  const graphStep = isGraphStep(team, execution);
  const laterSteps = laterStepCount(team, execution);
  const waiting = busy || ending;
  const next = instruction.trim();

  return (
    <Frame text={text} who={who} testId="team-limit-notice">
      {(previewId) => (
        <>
          {blocked === null ? (
            <p className="limit-notice-text" id={previewId} data-testid="team-limit-preview">
              {text.preview}
            </p>
          ) : (
            <p className="limit-notice-text" id={previewId} data-testid="team-limit-blocked">
              いまは続けられません。{blocked}
            </p>
          )}
          {repeat && graphStep && (
            <p className="limit-notice-text">指示を変える時は、計画の画面で変えてください。</p>
          )}
          {laterSteps > 0 && (
            <p className="limit-notice-text" id={endNoteId} data-testid="team-limit-end-note">
              「ここで終える」を押すと、この後の工程 {laterSteps} 件も取り消します。
            </p>
          )}
          {editing ? (
            <form
              className="limit-notice-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (next === '' || waiting) return;
                void continuePast(taskId, execution.id, revision, next);
              }}
            >
              <label htmlFor={fieldId}>新しい指示</label>
              <textarea
                id={fieldId}
                data-testid="team-limit-instruction"
                rows={3}
                maxLength={100_000}
                value={instruction}
                autoFocus
                onChange={(event) => setInstruction(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
                  // 画面ごと閉じずに、指示の入力だけをやめる。
                  event.preventDefault();
                  event.stopPropagation();
                  setEditing(false);
                }}
              />
              <div className="limit-notice-actions">
                <button
                  type="submit"
                  className="limit-notice-btn is-primary"
                  data-testid="team-limit-instruction-continue"
                  disabled={next === '' || waiting || blocked !== null}
                >
                  この指示で続ける
                </button>
                <button
                  type="button"
                  className="limit-notice-btn"
                  onClick={() => setEditing(false)}
                >
                  やめる
                </button>
              </div>
            </form>
          ) : (
            <div className="limit-notice-actions">
              {!total && (
                <button
                  type="button"
                  className="limit-notice-btn is-primary"
                  data-testid="team-limit-continue"
                  aria-describedby={previewId}
                  disabled={waiting || blocked !== null}
                  onClick={() => void continuePast(taskId, execution.id, revision)}
                >
                  {text.action}
                </button>
              )}
              {repeat && !graphStep && (
                <button
                  ref={editRef}
                  type="button"
                  className="limit-notice-btn"
                  data-testid="team-limit-edit"
                  disabled={waiting || blocked !== null}
                  onClick={() => setEditing(true)}
                >
                  指示を変える
                </button>
              )}
              <button
                type="button"
                className="limit-notice-btn"
                data-testid="team-limit-end"
                title="この作業を終わりにします。変更は残ります。"
                aria-describedby={laterSteps > 0 ? endNoteId : undefined}
                disabled={ending}
                onClick={() => void endAtLimit(taskId, execution.id)}
              >
                ここで終える
              </button>
            </div>
          )}
        </>
      )}
    </Frame>
  );
}

/** Team の合計の上限に届いている時の知らせ。届いていなければ何も出さない。 */
export function TeamLimitTotalNotice({ taskId, team }: { taskId: string; team: TeamDetail }) {
  const busy = useTeamBusy(taskId);
  const continuePast = useAppStore((state) => state.continueTeamPastLimit);
  const switchRule = useAppStore((state) => state.switchTeamLimitRule);
  const [error, setError] = useState<string | null>(null);
  const { limits } = team;
  const text = limits === undefined ? null : teamLimitNoticeText(limits);
  if (limits === undefined || text === null) return null;
  const legacy = teamLimitHold(limits)?.raiseTo === null;
  const lines = legacy ? switchRuleLines(limits) : null;
  return (
    <Frame text={text} testId="team-limit-total">
      {(previewId) => (
        <>
          <p className="limit-notice-text" id={previewId} data-testid="team-limit-preview">
            {text.preview}
          </p>
          {lines !== null && <RuleLines lines={lines} />}
          {legacy && (
            <p className="limit-notice-text">
              ポリシー設定で「上限を決めない」を選んでも続きます。切り替える前に使った分は数えません。元の数え方には戻せません。
            </p>
          )}
          {error !== null && (
            <p className="limit-notice-text" role="alert">
              {error}
            </p>
          )}
          <div className="limit-notice-actions">
            <button
              type="button"
              className="limit-notice-btn is-primary"
              data-testid={legacy ? 'team-limit-switch' : 'team-limit-continue-all'}
              aria-describedby={previewId}
              disabled={busy}
              onClick={() => {
                setError(null);
                if (legacy)
                  void switchRule(taskId, team.team.revision).then((result) => {
                    if (!result.ok) setError(result.message);
                  });
                else void continuePast(taskId, null, team.team.revision);
              }}
            >
              {text.action}
            </button>
          </div>
        </>
      )}
    </Frame>
  );
}

/** 前の数え方と、切り替えた後の上限。 */
export function RuleLines({ lines }: { lines: { now: string; next: string } }) {
  return (
    <dl className="limit-rule-lines" data-testid="team-limit-rule-lines">
      <div>
        <dt>いま</dt>
        <dd>{lines.now}</dd>
      </div>
      <div>
        <dt>切り替えた後</dt>
        <dd>{lines.next}</dd>
      </div>
    </dl>
  );
}

/** 上限のことで人を待っている物があるか。 */
export function hasLimitNotices(team: TeamDetail | null | undefined): boolean {
  return team != null && (teamLimitHold(team.limits) !== null || workLimitStops(team).length > 0);
}

/** 利用者が選ぶまで動かない作業が、実際にあるか。上限に届いただけの Team や、終わった Team は含まない。 */
export function hasWorkHeldAtLimit(team: TeamDetail | null | undefined): boolean {
  if (team == null || team.team.state !== 'active') return false;
  const hold = teamLimitHold(team.limits);
  return (hold !== null && hold.stopped + hold.waiting > 0) || workLimitStops(team).length > 0;
}

/**
 * 担当のカードの外（進行画面）に出す知らせ。Team の合計と、作業 1 件ごとの知らせを `max` 件まで。
 */
export function TeamLimitNotices({
  taskId,
  team,
  max = 2,
}: {
  taskId: string;
  team: TeamDetail;
  max?: number;
}) {
  if (!hasLimitNotices(team)) return null;
  const stops = workLimitStops(team);
  const shown = stops.slice(0, max);
  return (
    <div className="limit-notices" data-testid="team-limit-notices">
      <TeamLimitTotalNotice taskId={taskId} team={team} />
      {shown.map((execution) => (
        <TeamLimitNotice
          key={execution.id}
          taskId={taskId}
          team={team}
          execution={execution}
          who={team.workers.find(({ id }) => id === execution.assigneeAgentId)?.role}
        />
      ))}
      {stops.length > shown.length && (
        <p className="limit-notice-text">
          ほかに {stops.length - shown.length} 件が止まっています。Team の画面で続けられます。
        </p>
      )}
    </div>
  );
}

/** 担当のカードの中に出す知らせ。Team は、作業の記録から store で探す。 */
export function ExecutionLimitNotice({ execution }: { execution: TeamExecutionSummary }) {
  const taskId = useAppStore((state) =>
    limitStop(execution) === null
      ? undefined
      : Object.keys(state.teamByTask).find(
          (id) => state.teamByTask[id]?.team.id === execution.teamId,
        ),
  );
  const team = useAppStore((state) =>
    taskId === undefined ? undefined : state.teamByTask[taskId],
  );
  return taskId === undefined || team == null ? null : (
    <TeamLimitNotice taskId={taskId} team={team} execution={execution} />
  );
}
