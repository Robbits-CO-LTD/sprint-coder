import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, parse } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  isGithubBranchName,
  parseGithubIssueRepository,
  type GithubWriteRequest,
} from '../github-issue-request';
import { environmentValue } from '../runtime-host/cli-command-resolution';
import {
  buildControlledEnvironment,
  CommandExecutableNotFoundError,
  resolveBareExecutable,
} from './command-runner';

const run = promisify(execFile);
const issueResult = z.object({
  number: z.number().int().positive(),
  repository_url: z.string(),
});
const commentResult = z.object({ id: z.number().int().positive(), issue_url: z.string() });
const pullBranch = z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) });
const pullResult = z.object({
  number: z.number().int().positive(),
  head: pullBranch,
  base: pullBranch,
});

export class GithubIssueError extends Error {}

export class GithubCliNotFoundError extends GithubIssueError {
  constructor() {
    super(
      'GitHub CLI（gh）が見つかりません。[公式サイト](https://cli.github.com/)からインストールし、' +
        'ターミナルで `gh auth login --hostname github.com` を実行してログインしてください。' +
        'その後、Sprint Coder を再起動してもう一度お試しください。GitHubには送信していません。',
    );
  }
}

export function githubLoginEnvironment(
  platform: NodeJS.Platform = process.platform,
  source: Readonly<NodeJS.ProcessEnv> = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  if (platform !== 'win32') env.PATH = buildControlledEnvironment(platform, {}).PATH;
  const loginKeys = [
    'HOME',
    'GH_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    ...(platform === 'win32'
      ? ['SYSTEMROOT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH']
      : []),
    ...(platform === 'linux' ? ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'] : []),
  ];
  for (const key of loginKeys) {
    const value = environmentValue(source, key, platform);
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export async function githubLoginToken(signal: AbortSignal): Promise<string> {
  const env = githubLoginEnvironment();
  const paths = [
    environmentValue(process.env, 'PATH') ?? '',
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
  ];
  // Win32's bare-executable lookup tries the working directory before PATH.
  const executable = await resolveBareExecutable(process.platform === 'win32' ? 'gh.exe' : 'gh', {
    PATH: paths.join(delimiter),
  }).catch((error: unknown) => {
    signal.throwIfAborted();
    if (error instanceof CommandExecutableNotFoundError) throw new GithubCliNotFoundError();
    throw error;
  });
  signal.throwIfAborted();
  const { stdout } = await run(executable, ['auth', 'token', '--hostname', 'github.com'], {
    cwd: homedir(),
    env,
    signal,
    windowsHide: true,
    timeout: 5_000,
    maxBuffer: 4096,
  });
  const token = stdout.trim();
  if (!/^[a-z\d_]{1,512}$/iu.test(token)) throw new Error('Unexpected GitHub credential');
  return token;
}

export async function githubRestCredential(signal: AbortSignal): Promise<string> {
  try {
    return await githubLoginToken(signal);
  } catch (cliError) {
    signal.throwIfAborted();
    // Credentials never enter a model tool result or a command argument.
    const configured = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
    if (configured && /^[a-z\d_.-]{1,1024}$/iu.test(configured)) return configured;
    const path = environmentValue(process.env, 'PATH') ?? '';
    try {
      const git = await resolveBareExecutable(process.platform === 'win32' ? 'git.exe' : 'git', {
        PATH: path,
      });
      signal.throwIfAborted();
      // Run outside the workspace so its .git/config cannot supply a credential helper.
      return await new Promise<string>((resolve, reject) => {
        const child = execFile(
          git,
          ['-c', 'credential.interactive=false', '-c', 'core.askPass=', 'credential', 'fill'],
          {
            cwd: parse(homedir()).root,
            env: {
              ...githubLoginEnvironment(),
              PATH: path,
              GCM_INTERACTIVE: 'Never',
              GIT_TERMINAL_PROMPT: '0',
            },
            signal,
            windowsHide: true,
            timeout: 8_000,
            maxBuffer: 8192,
            encoding: 'utf8',
          },
          (error, stdout) => {
            const fields = stdout.split(/\r?\n/u);
            const password = fields
              .find((field) => field.startsWith('password='))
              ?.slice('password='.length);
            if (
              error ||
              !fields.includes('protocol=https') ||
              !fields.includes('host=github.com') ||
              !password ||
              !/^[a-z\d_.-]{1,1024}$/iu.test(password)
            )
              reject(new GithubIssueError('Gitの認証情報を確認できませんでした。'));
            else resolve(password);
          },
        );
        child.stdin?.on('error', reject);
        child.stdin?.end('protocol=https\nhost=github.com\n\n');
      });
    } catch {
      signal.throwIfAborted();
      throw cliError;
    }
  }
}

export async function githubLocalLoginStatus(
  signal: AbortSignal,
  readToken: typeof githubLoginToken = githubLoginToken,
): Promise<'github_login_present' | 'github_cli_missing' | 'github_login_unavailable'> {
  try {
    await readToken(signal);
    return 'github_login_present';
  } catch (error) {
    return error instanceof GithubCliNotFoundError
      ? 'github_cli_missing'
      : 'github_login_unavailable';
  }
}

export async function writeGithubContent(
  request: GithubWriteRequest,
  signal: AbortSignal,
  canPost: () => boolean,
  options: {
    readToken?: typeof githubLoginToken;
    fetch?: typeof fetch;
    onPostStarted?: (stopNotice: string) => void;
  } = {},
): Promise<string> {
  const { readToken = githubRestCredential, fetch: fetchRequest = fetch, onPostStarted } = options;
  if (parseGithubIssueRepository(request.repository) !== request.repository)
    throw new GithubIssueError(
      'GitHubのリポジトリ名を確認してください。GitHubには送信していません。',
    );
  if (
    ((request.action === 'comment' || request.action === 'close') &&
      (!Number.isSafeInteger(request.issueNumber) || request.issueNumber < 1)) ||
    (request.action === 'pull' &&
      (request.head === request.base ||
        !isGithubBranchName(request.head) ||
        !isGithubBranchName(request.base)))
  )
    throw new GithubIssueError('GitHubへの送信先を確認してください。投稿は行っていません。');
  let token: string;
  try {
    token = await readToken(signal);
    signal.throwIfAborted();
  } catch (error) {
    if (error instanceof GithubCliNotFoundError) throw error;
    throw new GithubIssueError(
      'GitHubのログインを確認できませんでした。GitHub CLI（gh）でログイン済みか確認してください。投稿は行っていません。',
    );
  }

  if (!canPost())
    throw new GithubIssueError('タスクの状態や権限が変わりました。GitHubには送信していません。');
  const repository = `https://api.github.com/repos/${request.repository}`;
  const webRepository = `https://github.com/${request.repository}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'Sprint-Coder',
  };
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  let issueUrl: string | null = null;
  if (request.action === 'comment' || request.action === 'close') {
    const target = repository + '/issues/' + request.issueNumber;
    issueUrl = target;
    const readIssue = async () => {
      const response = await fetchRequest(target, {
        method: 'GET',
        redirect: 'error',
        headers,
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      }).catch(() => null);
      const issue = issueResult
        .extend({
          pull_request: z.unknown().optional(),
          state: z.enum(['open', 'closed']).optional(),
          title: z.string().optional(),
        })
        .safeParse(await response?.json().catch(() => null));
      if (
        !response?.ok ||
        !issue.success ||
        issue.data.number !== request.issueNumber ||
        issue.data.repository_url.toLowerCase() !== repository.toLowerCase() ||
        issue.data.pull_request !== undefined
      )
        return null;
      return issue.data;
    };
    const issue = await readIssue();
    if (request.action === 'close') {
      if (!issue?.state || (request.testIssue && !/(?:test|テスト)/iu.test(issue.title ?? '')))
        throw new GithubIssueError('閉じる対象のIssueを確認できませんでした。');
      const resultUrl = webRepository + '/issues/' + request.issueNumber;
      if (issue.state === 'closed') return resultUrl;
      signal.throwIfAborted();
      if (!canPost()) throw new GithubIssueError('タスクの状態や権限が変わりました。');
      const unknown = 'GitHubでIssueが閉じたことを確認できませんでした。';
      onPostStarted?.(unknown);
      // A response can be lost after GitHub applies the change. Reconcile with GET.
      const patch = await fetchRequest(target, {
        method: 'PATCH',
        redirect: 'error',
        headers,
        body: JSON.stringify({ state: 'closed' }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      }).catch(() => null);
      await patch?.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
      if (!canPost()) throw new GithubIssueError(unknown);
      const verified = await readIssue();
      if (verified?.state === 'closed') return resultUrl;
      throw new GithubIssueError(
        verified?.state === 'open' ? 'GitHubで確認したところ、Issueはまだ開いています。' : unknown,
      );
    }
    if (!issue)
      throw new GithubIssueError(
        '送信先のIssueを確認できませんでした。コメントは投稿していません。',
      );
  }
  const endpoint =
    request.action === 'comment'
      ? `${issueUrl}/comments`
      : `${repository}/${request.action === 'pull' ? 'pulls' : 'issues'}`;
  const payload =
    request.action === 'comment'
      ? { body: request.body }
      : request.action === 'issue'
        ? { title: request.title, body: request.body }
        : { title: request.title, body: request.body, head: request.head, base: request.base };
  const location =
    request.action === 'comment'
      ? '送信先Issueのコメント欄'
      : request.action === 'pull'
        ? 'リポジトリのPR一覧'
        : 'リポジトリのIssue一覧';
  requestSignal.throwIfAborted();
  if (!canPost())
    throw new GithubIssueError(
      request.action === 'comment'
        ? 'タスクの状態や権限が変わりました。コメントは投稿していません。'
        : 'タスクの状態や権限が変わりました。GitHubには送信していません。',
    );
  const unknownResult = `GitHubから結果を確認できませんでした。二重投稿を避けるため、再送する前に${location}を確認してください。`;
  // The approval and abort checks above must stay in the same synchronous step as dispatch.
  onPostStarted?.(unknownResult);
  const response = await fetchRequest(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers,
    body: JSON.stringify(payload),
    signal: requestSignal,
  }).catch(() => {
    throw new GithubIssueError(unknownResult);
  });
  if (response.status !== 201) {
    await response.body?.cancel().catch(() => undefined);
    throw new GithubIssueError(
      response.status >= 500
        ? `GitHubから結果を確認できませんでした。再送する前に${location}を確認してください。`
        : 'GitHubが投稿を受け付けませんでした。宛先・アクセス権・リポジトリの設定を確認してください。',
    );
  }
  const returned: unknown = await response.json().catch(() => null);
  if (request.action === 'issue') {
    const result = issueResult.safeParse(returned);
    if (result.success && result.data.repository_url.toLowerCase() === repository.toLowerCase())
      return `${webRepository}/issues/${result.data.number}`;
  } else if (request.action === 'comment') {
    const result = commentResult.safeParse(returned);
    if (result.success && result.data.issue_url.toLowerCase() === issueUrl?.toLowerCase())
      return `${webRepository}/issues/${request.issueNumber}#issuecomment-${result.data.id}`;
  } else {
    const result = pullResult.safeParse(returned);
    if (
      result.success &&
      result.data.head.ref === request.head &&
      result.data.base.ref === request.base &&
      [result.data.head, result.data.base].every(
        ({ repo }) => repo.full_name.toLowerCase() === request.repository.toLowerCase(),
      )
    )
      return `${webRepository}/pull/${result.data.number}`;
  }
  throw new GithubIssueError(
    `GitHubから送信結果を確認できませんでした。再送する前に${location}を確認してください。`,
  );
}
