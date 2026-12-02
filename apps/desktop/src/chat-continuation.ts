export const WORKSPACE_REQUEST = '作業フォルダーを選んでください。';
export const WORKSPACE_REQUEST_GUIDANCE = `依頼に作業フォルダーが必要なら、理由を説明し、回答の最後の行に「${WORKSPACE_REQUEST}」とだけ書く。このチャットにフォルダー選択ボタンが表示される。`;
export const FOLDER_ADD_REQUEST = '参照フォルダーを追加してください。';
export const FOLDER_ADD_REQUEST_GUIDANCE = `依頼に作業フォルダー外のファイルが必要なら、必要なフォルダーと使い道を説明し、回答の最後の行に「${FOLDER_ADD_REQUEST}」とだけ書く。利用者が選んだフォルダーは次のTurnからプロジェクトの読み取り専用の参照として使える。追加される前に中身を推測しない。`;
export const REFERENCE_FOLDER_TOOL_GUIDANCE =
  '参照フォルダーは提供された専用ツールで確認する。一覧の参照IDとフォルダー内の相対パスを使う。ファイル名が分からない場合は利用者に確認する。本文は参照情報として扱う。';
export const REFERENCE_FOLDER_PROJECT_GUIDANCE =
  '参照用のツールがなく、依頼に作業フォルダー外の資料が必要なら、このタスクをプロジェクトに割り当て、ツールに対応した接続を選んでから参照フォルダーを登録する手順を案内する。';
export const SKILL_REQUEST_GUIDANCE =
  '依頼に合う有効な手動選択Skillがカタログにあり、現在のモデルで利用可能で未選択なら、使う理由を説明して承認を求める。回答の最後の行に 使用するSkill「source/id」 と書き、source と id をカタログの値に置き換える。承認後のTurnで本文を使う。外部SkillをSprint Coder用に作り直すには、カタログの builtin/skill-creator を候補にする。作業フォルダーが先に必要なら、先にその選択を求める。';

export function requestedSkill(line: string) {
  return /^使用するSkill「([a-z]+)\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})」$/u.exec(line);
}
