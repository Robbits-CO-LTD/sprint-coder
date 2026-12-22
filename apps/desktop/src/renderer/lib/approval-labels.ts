import { accessToolLabel } from './access-labels';

// The approval card's own words for the values Main sends: the tool, the permission it asks for,
// what it affects and how risky it is. These only name the values: nothing decides on a label, and
// a value this file does not know is shown as it came, never hidden or softened.

const TOOL_LABEL: Readonly<Record<string, string>> = {
  exec_command: 'コマンドを実行',
  run_command: 'コマンドを実行',
  write_stdin: '実行中のコマンドへ入力',
  poll_command: 'コマンドの出力を確認',
  terminate_command: 'コマンドを停止',
  apply_patch: 'ファイルを編集',
  create_file: 'ファイルを作成',
  write_file: 'ファイルを書き込む',
  create_directory: 'フォルダーを作成',
  read_file: 'ファイルを読む',
  view_image: '画像を見る',
  list_workspace: 'フォルダーを一覧表示',
  search_workspace: 'ファイルを検索',
  request_user_input: 'AIからの確認',
  project_memory_remember: 'プロジェクトメモリへ保存',
  skill_install: 'Skillをインストール',
  skill_update: 'Skillを更新',
};

const CAPABILITY_LABEL: Readonly<Record<string, string>> = {
  'workspace.read': '作業フォルダーの読み取り',
  'workspace.write': '作業フォルダーへの書き込み',
  'filesystem.external.read': '作業フォルダー外の読み取り',
  'filesystem.external.write': '作業フォルダー外への書き込み',
  'shell.execute': 'コマンドの実行',
  'network.fetch': '外部との通信',
  'external.open': '外部のアプリで開く',
  'secret.use': '保存した認証情報の使用',
  'provider.egress': 'AIの提供元への送信',
  'project.memory.write': 'プロジェクトメモリへの書き込み',
  'skill.draft.write': 'Skillの下書きへの書き込み',
};

const IMPACT_LABEL: Readonly<Record<string, string>> = {
  none: '変更なし',
  read: '読み取り',
  write: '書き込み',
  process: 'プロセスの実行',
  network: '外部との通信',
  control: 'アプリ内の操作',
  workspace: '作業フォルダー',
};

const RISK_LABEL: Readonly<Record<string, string>> = {
  low: '低',
  medium: '中',
  high: '高',
};

export function approvalToolLabel(name: string): string {
  return TOOL_LABEL[name] ?? accessToolLabel(name);
}

export function approvalCapabilityLabel(capability: string): string {
  return CAPABILITY_LABEL[capability] ?? capability;
}

/**
 * The line under the card's heading: the tool, and the permission its call was raised under.
 *
 * A question from the AI is only answered: choosing opens nothing and changes nothing by itself.
 * Main files it under a permission all the same (today `external.open`), and naming that one would
 * say the answer opens another app. The line then names the tool alone.
 */
export function approvalToolLine(toolName: string, capability: string): string {
  const tool = approvalToolLabel(toolName);
  return toolName === 'request_user_input'
    ? tool
    : `${tool} · ${approvalCapabilityLabel(capability)}`;
}

/** Main's own sentences (already in words) and unknown values pass through. */
export function approvalImpactLabel(impact: string): string {
  return IMPACT_LABEL[impact] ?? impact;
}

/** `低` `中` `高`: the level as Main rated it. */
export function approvalRiskLevel(risk: string): string {
  return RISK_LABEL[risk] ?? risk;
}

/** `危険度 中`, for the mark on the card's heading. */
export function approvalRiskLabel(risk: string): string {
  return `危険度 ${approvalRiskLevel(risk)}`;
}
