import { useEffect, useId, useRef, useState } from 'react';
import type { SettingsProposalDecision, SettingsProposalView } from '@sprint-coder/contracts';
import { Check, ShieldAlert, TriangleAlert, X } from '../icons';
import { useAppStore } from '../../store/appStore';

const ACTIONS = {
  check_github_login: {
    title: 'GitHubのログイン状態',
    scope: 'github.comのローカル認証状態を確認します。',
    select: '対象を選ぶ',
    approve: 'ログイン状態を確認',
  },
} satisfies Record<
  SettingsProposalView['action'],
  Record<'title' | 'scope' | 'select' | 'approve', string>
>;

const OUTCOMES = {
  github_login_present: 'github.comのローカル認証情報があります。',
  github_cli_missing: 'GitHub CLIが見つかりません。',
  github_login_unavailable: 'github.comのローカル認証状態を確認できませんでした。',
  declined: '提案を拒否しました。',
  canceled: '操作を取り消しました。',
  expired: '提案の有効期限が切れました。',
  stale: '対象の状態が変わったため、提案は失効しました。',
  busy: 'このタスクでは別の提案を処理中です。',
  failed: '操作を完了できませんでした。',
  unknown: '反映結果を確認できませんでした。設定画面で確認してください。',
} satisfies Record<NonNullable<SettingsProposalView['outcome']>, string>;

/** Finished results that need nothing more from the user; the rest ask them to look again. */
const SETTLED_OUTCOMES: ReadonlySet<SettingsProposalView['outcome']> = new Set([
  'github_login_present',
  'declined',
  'canceled',
]);

type Decision = SettingsProposalDecision['decision'];
type ProposalRevision = Pick<SettingsProposalDecision, 'taskId' | 'id' | 'revision'>;

/** Lives beside the Composer so the pending action stays visible while the Timeline scrolls. */
export function SettingsProposalCard({ taskId, taskTitle }: { taskId: string; taskTitle: string }) {
  const api = typeof window === 'undefined' ? undefined : window.sprintCoder?.settingsProposals;
  const [proposal, setProposal] = useState<SettingsProposalView | null>(null);
  const [pending, setPending] = useState<SettingsProposalDecision | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<SettingsProposalDecision | null>(null);
  const decisionInFlight = useRef<SettingsProposalDecision | null>(null);
  const refresh = useRef<(() => Promise<boolean>) | null>(null);
  const card = useRef<HTMLElement>(null);
  const titleId = useId();
  const proposalId = proposal?.taskId === taskId ? proposal.id : undefined;
  useEffect(() => {
    if (!api) return;
    let live = true;
    let sequence = 0;

    function accept(next: SettingsProposalView): void {
      if (!live || next.taskId !== taskId) return;
      setProposal((previous) =>
        previous?.id === next.id && previous.revision >= next.revision ? previous : next,
      );
    }

    const unsubscribe = api.subscribe((next) => {
      if (!live || next.taskId !== taskId) return;
      sequence += 1;
      accept(next);
    });
    // Main forgets a finished result when it expires, is dismissed or the next Turn starts. Only
    // that same proposal goes away; a newer one for this Task stays.
    const unsubscribeCleared = api.subscribeCleared((cleared) => {
      if (!live || cleared.taskId !== taskId) return;
      sequence += 1;
      setProposal((previous) => (previous?.id === cleared.id ? null : previous));
    });
    const load = async () => {
      const owner = ++sequence;
      try {
        const next = await api.get(taskId);
        if (!live) return false;
        if (owner !== sequence) return true;
        if (next === null) setProposal(null);
        else if (next.taskId === taskId) accept(next);
        else return false;
        return true;
      } catch {
        return false;
      }
    };
    refresh.current = load;
    void load();
    return () => {
      live = false;
      refresh.current = null;
      decisionInFlight.current = null;
      unsubscribe();
      unsubscribeCleared();
    };
  }, [api, taskId]);

  useEffect(() => {
    if (proposalId !== undefined && card.current?.dataset.phase !== 'finished')
      card.current?.focus({ preventScroll: true });
  }, [proposalId]);

  // The button that was pressed unmounts when the card turns into the result, so
  // focus falls to <body> and the result card's own Escape handler never fires. Hand focus to the
  // result card on that transition, but only when focus was lost — never steal it from elsewhere.
  const phase = proposal?.taskId === taskId ? proposal.phase : undefined;
  const previousPhase = useRef(phase);
  useEffect(() => {
    const was = previousPhase.current;
    previousPhase.current = phase;
    if (phase !== 'finished' || was === undefined || was === 'finished') return;
    const active = document.activeElement;
    if (active === null || active === document.body || !active.isConnected)
      card.current?.focus({ preventScroll: true });
  }, [phase]);

  if (proposal?.taskId !== taskId) return null;
  const action = ACTIONS[proposal.action];
  const showTarget = proposal.phase === 'approval' || proposal.phase === 'applying';
  const selection = proposal.phase === 'selection';
  const approval = proposal.phase === 'approval';
  const actionable = selection || approval;
  const scope = { taskId, id: proposal.id, revision: proposal.revision };
  const busy =
    pending?.taskId === taskId || proposal.phase === 'picking' || proposal.phase === 'applying';
  const uncertain = matchesProposal(proposal, unconfirmed);

  async function decide(decision: Decision): Promise<void> {
    if (
      !api ||
      decisionInFlight.current !== null ||
      useAppStore.getState().selectedTaskId !== taskId
    )
      return;
    const input: SettingsProposalDecision = {
      ...scope,
      decision,
    };
    const load = refresh.current;
    decisionInFlight.current = input;
    setPending(input);
    try {
      await api.decide(input);
      if (decisionInFlight.current !== input) return;
      const confirmed = await load?.();
      if (decisionInFlight.current === input && confirmed !== true) setUnconfirmed(input);
    } catch {
      if (decisionInFlight.current !== input) return;
      setUnconfirmed(input);
      if (load !== null) await load();
    } finally {
      if (decisionInFlight.current === input) {
        decisionInFlight.current = null;
        setPending(null);
      }
    }
  }

  async function recheck(): Promise<void> {
    const checked = unconfirmed;
    if (checked !== null && (await refresh.current?.()))
      setUnconfirmed((current) => (current === checked ? null : current));
  }

  function dismiss(): void {
    if (!api || proposal?.phase !== 'finished') return;
    const closed = { taskId, id: proposal.id, revision: proposal.revision };
    setProposal((previous) =>
      previous?.id === closed.id && previous.revision === closed.revision ? null : previous,
    );
    void api.dismiss(closed).catch(() => undefined);
  }

  if (proposal.phase === 'finished') {
    const settled = SETTLED_OUTCOMES.has(proposal.outcome);
    const Icon = settled ? Check : TriangleAlert;
    return (
      <section
        ref={card}
        className="approval-card settings-proposal-card"
        data-phase="finished"
        data-tone={settled ? 'settled' : 'attention'}
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          dismiss();
        }}
      >
        <div className="settings-proposal-result">
          <Icon size={16} aria-hidden="true" className="settings-proposal-result__icon" />
          <div className="settings-proposal-result__body">
            <h3 id={titleId}>{action.title}</h3>
            <p className="settings-proposal-status" role="status">
              {proposal.outcome === undefined ? OUTCOMES.unknown : OUTCOMES[proposal.outcome]}
            </p>
            {proposal.outcome === 'github_cli_missing' && (
              <p className="settings-proposal-status">
                公式サイト（<code>https://cli.github.com/</code>）の手順で GitHub CLI を入れたら、
                ターミナルで <code>gh auth login --hostname github.com</code> を実行してください。
                その後、Sprint Coder を開き直すと、チャットでログイン状態を再確認できます。
              </p>
            )}
            {proposal.outcome === 'github_login_unavailable' && (
              <p className="settings-proposal-status">
                ターミナルで <code>gh auth status --hostname github.com</code> を実行すると、
                ターミナル側のログイン状態を確認できます。ログインが必要なら、
                <code>gh auth login --hostname github.com</code> を実行してください。
              </p>
            )}
          </div>
          <button
            type="button"
            className="sf-dismiss settings-proposal-dismiss"
            aria-label="この結果を閉じる"
            onClick={dismiss}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      ref={card}
      className="approval-card settings-proposal-card"
      data-phase={proposal.phase}
      aria-labelledby={titleId}
      aria-busy={busy}
      tabIndex={-1}
    >
      <h3 className="approval-card__head" id={titleId}>
        <ShieldAlert size={16} aria-hidden="true" />
        {action.title}
      </h3>
      <p className="settings-proposal-status">{action.scope}</p>
      <dl className="approval-card__facts">
        <div>
          <dt>タスク</dt>
          <dd>{taskTitle}</dd>
        </div>
        {proposal.projectLabel && (
          <div>
            <dt>プロジェクト</dt>
            <dd>{proposal.projectLabel}</dd>
          </div>
        )}
        {showTarget && proposal.target && (
          <div>
            <dt>対象</dt>
            <dd>
              <code>{proposal.target}</code>
            </dd>
          </div>
        )}
        {showTarget && proposal.details && (
          <div>
            <dt>確認内容</dt>
            <dd>
              <code>{proposal.details}</code>
            </dd>
          </div>
        )}
      </dl>
      {proposal.phase === 'picking' && (
        <p className="settings-proposal-status" role="status">
          対象の選択を待っています。
        </p>
      )}
      {proposal.phase === 'applying' && (
        <p className="settings-proposal-status" role="status">
          承認した操作を処理中です。
        </p>
      )}
      {uncertain && (
        <div className="settings-proposal-status">
          <p role="alert">操作結果を確認できませんでした。現在の状態を再確認してください。</p>
          <div className="approval-card__actions">
            <button type="button" disabled={busy} onClick={() => void recheck()}>
              状態を再確認
            </button>
          </div>
        </div>
      )}
      {actionable && !uncertain && (
        <div className="approval-card__actions">
          <button type="button" disabled={busy} onClick={() => void decide('decline')}>
            拒否
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void decide(selection ? 'select' : 'approve')}
          >
            {selection ? action.select : action.approve}
          </button>
        </div>
      )}
    </section>
  );
}

function matchesProposal(view: SettingsProposalView, decision: ProposalRevision | null) {
  return (
    decision?.taskId === view.taskId &&
    decision.id === view.id &&
    decision.revision === view.revision
  );
}
