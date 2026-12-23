import { memo, useMemo, useState } from 'react';
import type { CommandReviewReason } from '@sprint-coder/contracts';
import type { AutoPermissionDecision, CommandSummary } from '../types/sprint-coder';
import { useAppStore, type AutoDecisionTally } from '../store/appStore';
import { exactArgvDisplay, shellLineOf } from '../store/command-projection';

const DECISION_LABEL = {
  allow: '自動許可',
  allow_once: '今回のみ許可',
  deny: '拒否',
} as const;

const DECISION_ORDER = ['allow', 'allow_once', 'deny'] as const;

// What the review of a command outside the sandbox concluded (command-review.ts), in the reader's
// words. A reason not listed here keeps its code.
const ALLOWED = {
  command_allow_local: 'AI が許可: 依頼の作業に必要な操作',
  command_allow_requested: 'AI が許可: あなたが頼んだ操作（公開・削除・設定の変更）',
} satisfies Partial<Record<CommandReviewReason, string>>;

const REFUSED = {
  command_redirect_publish: '実行せず: 頼まれたと確かめられない公開や送信',
  command_redirect_destination: '実行せず: 利用者が決めた送信先と確かめられない',
  command_redirect_destructive: '実行せず: 頼まれたと確かめられない削除や、取り消せない操作',
  command_redirect_system_setting: '実行せず: 頼まれたと確かめられない、パソコン全体の設定の変更',
  command_redirect_credential: '実行せず: お金や認証情報に関わる操作',
  command_redirect_unclear: '実行せず: 何が起きるか確かめられない',
  command_redirect_not_needed: '実行せず: 依頼の作業に必要と判断できない',
  command_review_stale: '実行せず: 審査の間に、依頼・設定・ファイルのどれかが変わった',
  command_review_stopped:
    '実行せず: 断りや審査の失敗が続いたため、次の発言までサンドボックスの外での実行を止めた',
  command_ask_irreversible: '実行せず: 取り消せない操作',
  command_ask_sensitive: '実行せず: お金や認証情報に関わる操作',
  reviewer_timeout: '実行せず: AI の審査が時間内に終わらなかった',
  reviewer_model_failure: '実行せず: AI の審査ができなかった',
  reviewer_schema_failure: '実行せず: AI の審査ができなかった',
  protected_read_use_command: '実行せず: 保護された場所の読み取り',
  stdin_escalated_unavailable: '実行せず: サンドボックスの外で動くコマンドへの入力',
} satisfies Record<Exclude<CommandReviewReason, keyof typeof ALLOWED>, string> &
  Record<string, string>;

const COMMAND_LINE_LIMIT = 240;

function reasonText(decision: AutoPermissionDecision): string | null {
  const table: Readonly<Record<string, string>> =
    decision.decision === 'deny' ? REFUSED : decision.decision === 'allow_once' ? ALLOWED : {};
  return Object.hasOwn(table, decision.reason) ? table[decision.reason]! : null;
}

function commandLine(command: CommandSummary): string {
  const line =
    shellLineOf(command.executable, command.argv) ??
    exactArgvDisplay(command.executable, command.argv);
  return line.length > COMMAND_LINE_LIMIT ? `${line.slice(0, COMMAND_LINE_LIMIT)}…` : line;
}

/** Allowed, yet stopped by the check made just before its process would start. */
function neverStarted(command: CommandSummary): boolean {
  return command.startedAt === null && (command.state === 'canceled' || command.state === 'failed');
}

export const AutoDecisionAuditRow = memo(function AutoDecisionAuditRow({
  decision,
  command,
}: {
  decision: AutoPermissionDecision;
  /** The command this decision was about, when its record is at hand. */
  command?: CommandSummary | undefined;
}) {
  const text = reasonText(decision);
  return (
    <div className="approval-audit-row" data-testid="auto-decision-audit">
      <span className="approval-audit-row__kind">Auto</span>
      {text === null ? (
        <>
          <span>{DECISION_LABEL[decision.decision]}</span>
          <code>{decision.capability}</code>
          <span>{decision.outcome}</span>
          <span>{decision.reason}</span>
        </>
      ) : (
        <>
          <span>{text}</span>
          {command !== undefined && (
            <code className="approval-audit-row__command" data-testid="auto-decision-command">
              {commandLine(command)}
            </code>
          )}
          {command !== undefined && decision.decision !== 'deny' && neverStarted(command) && (
            <span>このコマンドは始まりませんでした</span>
          )}
        </>
      )}
    </div>
  );
});

/** The rows of an open group, each beside the command its call was about. */
function AutoDecisionRows({ decisions }: { decisions: readonly AutoPermissionDecision[] }) {
  const taskId = decisions[0]?.taskId;
  const commands = useAppStore((s) =>
    taskId === undefined ? undefined : s.commandsByTask[taskId],
  );
  const byCall = useMemo(
    () => new Map((commands ?? []).map(({ command }) => [command.callId, command])),
    [commands],
  );
  return decisions.map((decision) => {
    const command = byCall.get(decision.callId);
    return (
      <AutoDecisionAuditRow
        key={decision.id}
        decision={decision}
        command={command?.turnId === decision.turnId ? command : undefined}
      />
    );
  });
}

/**
 * One Turn's Auto decisions behind a single summary line (issue #863). A long Team run records
 * thousands, and a row per decision made the Timeline grow without bound. The summary keeps the
 * audit visible — how many decisions of each kind, from `tally`, which counts every decision of
 * the Turn even after its oldest rows left the in-memory window — and says how many rows are not
 * shown. The rows themselves are rendered only while the reader has the group open.
 */
export const AutoDecisionAuditGroup = memo(function AutoDecisionAuditGroup({
  decisions,
  tally,
  onExpand,
}: {
  decisions: readonly AutoPermissionDecision[];
  /** Every decision of this Turn counted by kind, or null when only the rows are known. */
  tally: AutoDecisionTally | null;
  /** Called when the reader opens the group, so the Timeline stops following the tail: the rows
   * grow the content in place, and following would pull the reader away from them. */
  onExpand: () => void;
}) {
  const [open, setOpen] = useState(false);
  const counts = tally ?? tallyRows(decisions);
  const byKind = { allow: counts.allow, allow_once: counts.allowOnce, deny: counts.deny };
  const total = counts.allow + counts.allowOnce + counts.deny;
  if (total === 0 && decisions.length === 0) return null;
  const breakdown = DECISION_ORDER.filter((kind) => byKind[kind] > 0)
    .map((kind) => `${DECISION_LABEL[kind]} ${byKind[kind]}件`)
    .join(' · ');
  const omitted = Math.max(0, total - decisions.length);
  const note =
    omitted === 0
      ? ''
      : decisions.length === 0
        ? `（${omitted}件は省略）`
        : `（${omitted}件は省略、最新${decisions.length}件を表示）`;
  return (
    <details
      className="auto-decision-group"
      data-testid="auto-decision-group"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        setOpen(next);
        if (next) onExpand();
      }}
    >
      <summary
        className="approval-audit-row"
        data-testid="auto-decision-summary"
        aria-label={`Auto判定 ${Math.max(total, decisions.length)}件。${breakdown}${note}`}
      >
        <span className="approval-audit-row__kind">Auto</span>
        <span>{breakdown}</span>
        {note !== '' && <span>{note}</span>}
        <span className="auto-decision-group__chevron" aria-hidden="true">
          {open ? '⌄' : '›'}
        </span>
      </summary>
      {open && <AutoDecisionRows decisions={decisions} />}
    </details>
  );
});

function tallyRows(decisions: readonly AutoPermissionDecision[]): AutoDecisionTally {
  const tally = { allow: 0, allowOnce: 0, deny: 0 };
  for (const { decision } of decisions)
    if (decision === 'allow') tally.allow += 1;
    else if (decision === 'allow_once') tally.allowOnce += 1;
    else tally.deny += 1;
  return tally;
}
