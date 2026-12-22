import type { TurnFailureReason } from '@sprint-coder/contracts';

// Why a Turn failed, in words. The conversation and the live stage say the same thing.

export const TURN_FAILURE_TEXT: Record<TurnFailureReason, string> = {
  api_credentials: 'APIキーを確認できませんでした。接続設定からAPIキーを見直してください。',
  api_network:
    'APIに接続できませんでした。ネットワークと接続設定を確認して、もう一度お試しください。',
  api_timeout: 'APIから時間内に応答がありませんでした。少し待ってから、もう一度お試しください。',
  cli_missing: '選択したCLIが見つかりません。CLIをインストールして、もう一度お試しください。',
  cli_credentials:
    '選択したCLIにログインできませんでした。ターミナルでCLIにログインして、もう一度お試しください。',
  cli_stop_unconfirmed:
    'CLIが止まったか確認できませんでした。アプリを再起動してから、もう一度お試しください。',
  team_workers_missing:
    'TeamのWorkerが作成されませんでした。割り当てに必要なコマンドの結果とモデルの選択を確認してください。',
  team_workspace_unavailable:
    '作業フォルダーの確認でWorkerの作成が止まりました。プロジェクトの作業フォルダーと権限を確認してください。',
  team_skill_unavailable:
    'Teamの起動に必要なSkillを準備できませんでした。アプリを再起動してください。',
  team_mcp_unavailable:
    'Teamの起動時にMCPに接続できませんでした。接続を確認して再試行してください。',
  cli_failed:
    '選択したCLIで処理を完了できませんでした。CLIの動作を確認して、もう一度お試しください。',
};

/** A failed Turn whose record carries no reason. */
export const TURN_FAILURE_UNRECORDED_TEXT = '処理に失敗しました。履歴には原因の記載がありません。';
