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
  show_image: '会話に画像を表示する',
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

/**
 * The reason to show on the card, or null when there is nothing to tell the reader. Main records
 * `Tool <name> requests <capability>` for every call; the line under the heading already says both
 * in words. The stored value is left as it is (it is part of the request's digest).
 */
export function approvalReasonText(approval: {
  toolName: string;
  capability: string;
  reason: string;
}): string | null {
  return approval.reason === `Tool ${approval.toolName} requests ${approval.capability}`
    ? null
    : approval.reason;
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

export type ReadApprovalWording = {
  question: string;
  /** What happens when it is allowed, for a reader who knows no tool names. */
  explanation: string;
  /** What reaches the AI from a protected place. */
  sends: '内容' | '名前の一覧';
  /** Where the AI asked to look, when that is another spelling of, or a link to, the place shown. */
  requestedPath: string | null;
};

const READ_WORDING: Readonly<
  Record<string, Pick<ReadApprovalWording, 'question' | 'explanation'>>
> = {
  list: {
    question: 'フォルダーの中を見てもよいですか？',
    explanation: 'AIが、このフォルダーにある名前の一覧を見ます。ファイルの中身は読みません。',
  },
  read: {
    question: 'ファイルを読んでもよいですか？',
    explanation: 'AIが、このファイルの内容を読みます。書き換えはしません。',
  },
  masked: {
    question: 'ファイルを読んでもよいですか？',
    explanation:
      '秘密かもしれない値が見つかりました。その値を伏せた写しをAIが読みます。書き換えはしません。',
  },
  search: {
    question: 'ファイルの中を検索してもよいですか？',
    explanation:
      'AIが、ここにあるファイルから言葉を探し、見つかった行を読みます。書き換えはしません。',
  },
  image: {
    question: '画像を見てもよいですか？',
    explanation: 'AIが、この画像を見ます。書き換えはしません。',
  },
};

const READ_KIND: Readonly<Record<string, keyof typeof READ_WORDING>> = {
  read_file: 'read',
  read_external_file: 'read',
  list_workspace: 'list',
  list_external_directory: 'list',
  search_workspace: 'search',
  view_image: 'image',
  show_image: 'image',
};

/** The words of a card of a tool that only reads, or null for any other card. */
export function readApprovalWording(approval: {
  toolName: string;
  capability: string;
  execution: string;
}): ReadApprovalWording | null {
  if (
    approval.capability !== 'workspace.read' &&
    approval.capability !== 'filesystem.external.read'
  )
    return null;
  let details: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(approval.execution);
    if (typeof value === 'object' && value !== null) details = value as Record<string, unknown>;
  } catch {
    // The details are shown as they came; the words above them need nothing from them.
  }
  const isMasked =
    details['classification'] === 'sensitive' || details['classification'] === 'uncertain';
  const kind = READ_KIND[approval.toolName];
  // A tool that also writes asks for its read by itself; it is not told as a mere read.
  if (kind === undefined) return null;
  const requested = details['requestedPath'];
  return {
    ...READ_WORDING[kind === 'read' && isMasked ? 'masked' : kind]!,
    sends: kind === 'list' ? '名前の一覧' : '内容',
    requestedPath: typeof requested === 'string' ? requested : null,
  };
}
