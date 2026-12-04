export type GithubAction = 'issue' | 'comment' | 'pull';
export type GithubWriteRequest = Readonly<{ repository: string; body: string }> &
  (
    | Readonly<{ action: 'issue'; title: string }>
    | Readonly<{ action: 'comment'; issueNumber: number }>
    | Readonly<{ action: 'pull'; title: string; head: string; base: string }>
  );

export const GITHUB_ISSUE_INPUT_EXAMPLE = [
  'https://github.com/<所有者>/<リポジトリ> に Issue を起票して',
  'タイトル: 設定を開くと画面が固まる',
  '本文: 新しいタスクを作ってから設定を開くと、画面が応答しなくなります。',
].join('\n');

export const GITHUB_INPUT_EXAMPLES: Record<GithubAction, string> = {
  issue: GITHUB_ISSUE_INPUT_EXAMPLE,
  comment:
    'https://github.com/<所有者>/<リポジトリ>/issues/42 にコメントして\n本文: Windowsでも再現しました。',
  pull: 'https://github.com/<所有者>/<リポジトリ> に PR を作成して\n元ブランチ: fix-settings\n先ブランチ: main\nタイトル: 設定画面の修正\n本文: 設定を開くと固まる不具合を直しました。',
};

const MAX_TITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 500;
const MAX_BODY_LINES = 8;

export const GITHUB_PUSH_INPUT_EXAMPLE = [
  'https://github.com/<所有者>/<リポジトリ> に push して',
  'ブランチ: main',
  'コミット: <40文字のコミットSHA>',
].join('\n');

// The app, not the model, performs GitHub writes: only a user message in this exact shape reaches
// the approval-gated path. Tell the model so it hands the user a ready-to-send message instead of
// claiming GitHub is unreachable or sending them to a terminal.
export const GITHUB_WRITE_GUIDANCE = [
  'GitHubのIssue起票・Issueへのコメント・PR作成・既存ブランチへのpushは、Sprint Coderアプリが利用者のGitHub CLIのログインで承認つきで実行する。',
  '利用者がこの4操作のいずれかを明示的に依頼したときだけ、依頼に合う下書きを実際に改行した1つのコードブロックで返す。「Skillや画像を付けずに、この文面だけをそのまま送ると、送信先と内容を確認して承認できます」と案内する。ログイン状態の確認や設定変更の依頼にはこの書式を付けない。',
  '下書きを作るとき、以前の投稿結果が履歴にあっても、新しい依頼の送信結果として報告しない。実際の送信結果は承認後にアプリが表示する。',
  '起票案はそれまでの会話に沿って書く。会話から送信先を特定できないときは、リポジトリを確認してから案を作る。',
  `書式は1行目が送信先と操作、2行目以降が各項目。タイトルは${MAX_TITLE_LENGTH}文字以内、本文は${MAX_BODY_LINES}行・${MAX_BODY_LENGTH}文字以内に要約する。`,
  'pushは選択中の作業フォルダーの未署名の単一親コミット1件が対象。送信先・既存ブランチ・40文字のコミットSHAが不明なら利用者に確認する。',
  ...[...Object.values(GITHUB_INPUT_EXAMPLES), GITHUB_PUSH_INPUT_EXAMPLE].map((example) =>
    ['```text', example, '```'].join('\n'),
  ),
].join('\n');

export function githubInputTemplate(action: GithubAction, input: string): string {
  if (action !== 'issue') return GITHUB_INPUT_EXAMPLES[action];
  const target = githubIssueDraftTarget(input);
  if (!target) return GITHUB_ISSUE_INPUT_EXAMPLE;
  const repository = draftRepository(target);
  return repository === null
    ? GITHUB_ISSUE_INPUT_EXAMPLE
    : `https://github.com/${repository} に Issue を起票して\nタイトル: \n本文: `;
}

export function githubInputHelp(action: GithubAction, input = ''): string {
  return [
    action === 'comment'
      ? 'コメント先のGitHub IssueのURLと本文を入力してください。'
      : `GitHubへの送信先、タイトル、本文を入力してください。タイトルは${MAX_TITLE_LENGTH}文字以内です。`,
    `本文は${MAX_BODY_LINES}行・${MAX_BODY_LENGTH}文字以内です。`,
    ...(action === 'pull'
      ? ['元と先は、同じリポジトリのGitHub上にある別々のブランチを指定してください。']
      : []),
    '',
    '```text',
    githubInputTemplate(action, input),
    '```',
  ].join('\n');
}

const issueLine =
  /^(?:(.*?)\s*(?:に|へ)\s*)?(?:(?:GitHub(?:\s+CLI)?|gh)\s*(?:の|で)?\s*)?Issue\s*を\s*(?:起票|作成)して(?:ください)?[。！!]?$/iu;
const issueDraftFollowup =
  /^(?:(?:に|へ)\s*)?(?:Issue\s*を\s*(?:起票|作成)|起票)して(?:ください)?[。！!]?$/iu;
const shortGithubIssueDraft = /^(\S+)\s*(?:に|へ)\s*起票して(?:ください)?[。！!]?$/iu;
const repositoryName =
  /^(?:https:\/\/github\.com\/)?([a-z\d][a-z\d-]{0,38})\/([a-z\d_.-]{1,100})\/?$/iu;
const fields =
  /^(?:[ \t]*\n)*タイトル[ \t]*[:：][ \t]*([^\n]+)\n(?:[ \t]*\n)*本文[ \t]*[:：][ \t]*([\s\S]*)$/u;
const commentLine =
  /^(?:(.+?)\s*(?:に|へ)\s*)?(?:GitHub\s*(?:の|で)?\s*)?(?:Issue\s*に\s*)?コメント\s*(?:を\s*投稿)?して(?:ください)?[。！!]?$/iu;
const explicitCommentLine =
  /^(?:(?:GitHub\s*(?:の|で)?\s*)?Issue\s*に|GitHub\s*(?:に|で))\s*コメント\s*(?:を\s*投稿)?して(?:ください)?[。！!]?$/iu;
const issueTargetPattern =
  /^(https:\/\/github\.com\/[^/\s]+\/[^/\s]+)\/issues\/([1-9]\d{0,9})\/?$/iu;
const pullLine =
  /^(?:(.*?)\s*(?:に|へ)\s*)?(?:GitHub\s*(?:の|で)?\s*)?(?:PR|Pull Request|プルリクエスト)\s*を\s*作成して(?:ください)?[。！!]?$/iu;
const commentFields = /^本文[ \t]*[:：][ \t]*([\s\S]*)$/u;
const pullFields =
  /^元ブランチ[ \t]*[:：][ \t]*([^\n]+)\n先ブランチ[ \t]*[:：][ \t]*([^\n]+)\n([\s\S]*)$/u;
function containsHiddenControls(value: string): boolean {
  return (
    /[\u202A-\u202E\u2066-\u2069]/u.test(value) ||
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return (code < 32 && character !== '\n' && character !== '\t') || code === 127;
    })
  );
}

export function parseGithubIssueRepository(value: string): string | null {
  const repo = repositoryName.exec(value);
  return repo && repo[2] !== '.' && repo[2] !== '..' ? repo[1] + '/' + repo[2] : null;
}

/** Exact first-line intent only. Examples and questions may discuss Issues without asking to post. */
export function isGithubBranchName(value: string): boolean {
  return (
    /^[a-z\d_][a-z\d_./-]{0,119}$/iu.test(value) &&
    !value.includes('..') &&
    !value.startsWith('refs/') &&
    value
      .split('/')
      .every(
        (part) =>
          part.length > 0 &&
          !part.startsWith('.') &&
          !part.endsWith('.') &&
          !part.endsWith('.lock'),
      )
  );
}

export function isGithubPushDestination(repository: string, branch: string): boolean {
  return (
    !/[^A-Za-z0-9_./-]/u.test(repository) &&
    !/[^A-Za-z0-9_./-]/u.test(branch) &&
    parseGithubIssueRepository(repository) === repository &&
    isGithubBranchName(branch)
  );
}

export function parseGithubPushInput(
  text: string,
):
  | { kind: 'incomplete' }
  | { kind: 'push'; repository: string; branch: string; commitOid: string }
  | null {
  const [first = '', branchLine = '', commitLine = '', ...extra] = text
    .replace(/\r\n/g, '\n')
    .trim()
    .split('\n');
  const intent =
    /^(?:(https:\/\/github\.com\/\S+)[ \t]*に[ \t]*|GitHub[ \t]*(?:に|へ)[ \t]*)?(?:git[ \t]+)?push[ \t]*して(?:ください)?[。！!]?$/iu.exec(
      first.trim(),
    );
  if (!intent) return null;
  // Without a URL, only a standalone request should displace ordinary chat.
  if (!intent[1])
    return !branchLine && !commitLine && extra.length === 0 ? { kind: 'incomplete' } : null;
  const repository = parseGithubIssueRepository(intent[1]);
  const branch = /^ブランチ[ \t]*[:：][ \t]*(\S+)[ \t]*$/u.exec(branchLine)?.[1];
  const commitOid = /^コミット[ \t]*[:：][ \t]*([0-9a-f]{40})[ \t]*$/u.exec(commitLine)?.[1];
  if (
    !repository ||
    !branch ||
    !isGithubPushDestination(repository, branch) ||
    !commitOid ||
    extra.length
  )
    return { kind: 'incomplete' };
  return { kind: 'push', repository, branch, commitOid };
}

export function parseGithubChatInput(text: string) {
  const push = parseGithubPushInput(text);
  if (push !== null) return { operation: 'push' as const, input: push };
  const write = parseGithubActionInput(text);
  return write === null ? null : { operation: 'write' as const, input: write };
}

function draftRepository(value: string): string | null {
  if (!/^https:\/\/github\.com\//iu.test(value)) return parseGithubIssueRepository(value);
  const [path = ''] = value.split(/[?#]/u, 1);
  // Prefer the literal repository: a repository can itself be named "issues".
  return (
    parseGithubIssueRepository(path) ??
    parseGithubIssueRepository(path.replace(/\/issues\/?$/iu, ''))
  );
}

function githubIssueDraftTarget(text: string): string | null {
  const [first = '', second, ...rest] = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  if (second === undefined) {
    const shortTarget = shortGithubIssueDraft.exec(first)?.[1];
    const issue = issueLine.exec(first);
    if (shortTarget === undefined && issue === null) return null;
    const target = shortTarget ?? issue?.[1]?.trim() ?? '';
    return target === '' ||
      /^GitHub$/iu.test(target) ||
      target === 'このリポジトリ' ||
      draftRepository(target) !== null
      ? target
      : null;
  }
  if (rest.length > 0 || !issueDraftFollowup.test(second)) return null;
  return /^https:\/\/github\.com\//iu.test(first) && draftRepository(first) !== null ? first : null;
}

export function isGithubIssueDraftRequest(text: string): boolean {
  return githubIssueDraftTarget(text) !== null;
}

export function parseGithubActionInput(
  text: string,
):
  | { kind: 'incomplete'; action: GithubAction }
  | { kind: 'create'; request: GithubWriteRequest }
  | null {
  const [first = '', ...other] = text.replace(/\r\n/g, '\n').trim().split('\n');
  const namedLine = first.trim();
  const issue = issueLine.exec(namedLine);
  const pull = pullLine.exec(namedLine);
  const comment = commentLine.exec(namedLine);
  // A copied GitHub link can point at a comment or carry query parameters on the same Issue.
  const issuePath = comment?.[1]?.trim().split(/[?#]/u, 1)[0] ?? '';
  const issueTarget = issueTargetPattern.exec(issuePath);
  // File paths may include “github” or “issue”; only an Issue URL or explicit intent opts in.
  if (!issue && !pull && (!comment || (!issueTarget && !explicitCommentLine.test(namedLine))))
    return isGithubIssueDraftRequest(text) ? { kind: 'incomplete', action: 'issue' } : null;
  const action = issue ? 'issue' : pull ? 'pull' : 'comment';
  const incomplete = { kind: 'incomplete', action } as const;
  const content = other.join('\n');
  if (action === 'comment') {
    const repository = parseGithubIssueRepository(issueTarget?.[1] ?? '');
    const body = commentFields.exec(content)?.[1];
    if (!repository || !validBody(body)) return incomplete;
    return {
      kind: 'create',
      request: { action, repository, issueNumber: Number(issueTarget?.[2]), body },
    };
  }
  const repository = parseGithubIssueRepository((issue ?? pull)?.[1]?.trim() ?? '');
  const branches = action === 'pull' ? pullFields.exec(content) : null;
  const details = fields.exec(action === 'pull' ? (branches?.[3] ?? '') : content);
  const title = details?.[1]?.trim();
  const body = details?.[2];
  if (
    !repository ||
    !title ||
    title.length > MAX_TITLE_LENGTH ||
    containsHiddenControls(title) ||
    !validBody(body)
  )
    return incomplete;
  if (action === 'issue') return { kind: 'create', request: { action, repository, title, body } };
  const head = branches?.[1]?.trim() ?? '';
  const base = branches?.[2]?.trim() ?? '';
  if (head === base || !isGithubBranchName(head) || !isGithubBranchName(base)) return incomplete;
  return { kind: 'create', request: { action, repository, title, body, head, base } };
}

function validBody(body: string | undefined): body is string {
  return (
    body !== undefined &&
    body.trim().length > 0 &&
    body.length <= MAX_BODY_LENGTH &&
    body.split('\n').length <= MAX_BODY_LINES &&
    !containsHiddenControls(body)
  );
}
