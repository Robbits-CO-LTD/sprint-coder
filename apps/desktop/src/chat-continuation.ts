export const WORKSPACE_REQUEST = '作業フォルダーを選んでください。';
export const WORKSPACE_REQUEST_GUIDANCE = `依頼に作業フォルダーが必要なら、理由を説明し、回答の最後の行に「${WORKSPACE_REQUEST}」とだけ書く。このチャットにフォルダー選択ボタンが表示される。`;
export const EXTERNAL_READ_GUIDANCE =
  'Project外のファイルは read_external_file / list_external_directory に絶対パスを渡して直接読む。利用者にフォルダーの追加を求めない。パスが分からなければ list_external_directory で探す。アプリの内部データ（~/.codex など）やOSのフォルダーは、読むたびに利用者の確認が出る。認証情報・鍵・秘密情報は読めない。書き込みは従来の範囲に限る。';

/** The external-read guidance, when this Turn has the tools for it; otherwise nothing to say. */
export function externalReadGuidance(tools: readonly { name: string }[]): string | null {
  const names = new Set(tools.map(({ name }) => name));
  return names.has('read_external_file') && names.has('list_external_directory')
    ? EXTERNAL_READ_GUIDANCE
    : null;
}
export const LOCAL_SKILL_GUIDANCE =
  '「Codexから実装系のスキルを取り込んで」などのローカル取り込みはSprint Coder本体が処理する。取り込み先はSprint Coderの管理領域。接続中のCLIを取り込み先と解釈しない。別のCLIの設定フォルダーへのコピー、シェル経由の移動、GitHubへの置き換え、確認の選択肢を提案しない。完了を確認できなければ成功と答えない。';
export const SKILL_REQUEST_GUIDANCE =
  'Skillの取り込み依頼には、確認・手動選択・作業フォルダーの指定を求めない。登録の成功を確認した場合だけ「取り込みました。」とだけ返す。取り込めない場合は理由だけを伝える。すでにあるSkillを作業に使う場合に限り、依頼に合う有効な手動選択Skillがカタログにあり、現在のモデルで利用可能で未選択なら、使う理由を説明して承認を求める。回答の最後の行に 使用するSkill「source/id」 と書き、source と id をカタログの値に置き換える。承認後のTurnで本文を使う。作業フォルダーが先に必要なら、先にその選択を求める。';

export function requestedSkill(line: string) {
  return /^使用するSkill「([a-z]+)\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})」$/u.exec(line);
}
