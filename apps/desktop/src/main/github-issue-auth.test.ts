import type * as ChildProcess from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { githubLoginToken, writeGithubContent } from './github-issue';
import type * as CommandRunner from './command-runner';

const { search, execute } = vi.hoisted(() => ({
  search: vi.fn<() => string>(),
  execute: vi.fn(),
}));
vi.mock('./command-runner', async (importOriginal) => {
  const original = await importOriginal<typeof CommandRunner>();
  return {
    ...original,
    resolveBareExecutable: (name: string) =>
      original.resolveBareExecutable(name, { PATH: search() }),
  };
});
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  execFile: execute,
}));

const cleanup: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  await Promise.all(
    cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function fixture() {
  vi.stubEnv('GH_TOKEN', undefined);
  vi.stubEnv('GITHUB_TOKEN', undefined);
  const lookupDirectory = await mkdtemp(join(tmpdir(), 'sc-github-cli-lookup-'));
  cleanup.push(lookupDirectory);
  search.mockReturnValue(lookupDirectory);
  const request = vi.fn<typeof fetch>();
  return {
    candidate: join(lookupDirectory, process.platform === 'win32' ? 'gh.exe' : 'gh'),
    request,
    submit: () =>
      writeGithubContent(
        { action: 'issue', repository: 'team/repo', title: 'fixture', body: 'fixture' },
        new AbortController().signal,
        () => true,
        { fetch: request },
      ),
  };
}

it('shows setup and login steps when GitHub CLI is missing from the actual executable search', async () => {
  const f = await fixture();
  const message =
    /GitHub CLI（gh）が見つかりません[\s\S]*https:\/\/cli\.github\.com\/[\s\S]*gh auth login --hostname github\.com[\s\S]*再起動/u;
  await expect(f.submit()).rejects.toThrow(message);
  await expect(githubLoginToken(new AbortController().signal)).rejects.toThrow(message);
  expect(execute).not.toHaveBeenCalled();
  expect(f.request).not.toHaveBeenCalled();
});

it('keeps the login guidance for a CLI candidate that cannot be used', async () => {
  const f = await fixture();
  await mkdir(f.candidate);
  await expect(f.submit()).rejects.toThrow('GitHubのログインを確認できませんでした');
  expect(execute).not.toHaveBeenCalled();
  expect(f.request).not.toHaveBeenCalled();
});

it.each([1, 'ENOENT'])(
  'keeps the login guidance and redacts process details after CLI lookup (%s)',
  async (code) => {
    const f = await fixture();
    await writeFile(f.candidate, '', { mode: 0o700 });
    execute.mockImplementation((_file, _args, _options, callback) => {
      callback(
        Object.assign(new Error('private fixture diagnostic'), {
          code,
          stderr: 'private fixture output',
        }),
      );
    });
    const error: unknown = await f.submit().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty(
      'message',
      expect.stringContaining('GitHubのログインを確認できませんでした'),
    );
    expect(error).toHaveProperty('message', expect.not.stringContaining('private fixture'));
    expect(error).not.toHaveProperty('cause');
    expect(execute).toHaveBeenCalledOnce();
    expect(f.request).not.toHaveBeenCalled();
  },
);

it('uses GitHub REST without a CLI when a host token is configured', async () => {
  const f = await fixture();
  vi.stubEnv('GH_TOKEN', 'fixture_token');
  f.request.mockResolvedValue(
    Response.json({
      number: 42,
      repository_url: 'https://api.github.com/repos/team/repo',
      state: 'closed',
    }),
  );
  await expect(
    writeGithubContent(
      { action: 'close', repository: 'team/repo', issueNumber: 42 },
      new AbortController().signal,
      () => true,
      { fetch: f.request },
    ),
  ).resolves.toBe('https://github.com/team/repo/issues/42');
  expect(execute).not.toHaveBeenCalled();
  expect(f.request).toHaveBeenCalledOnce();
  expect(f.request.mock.calls[0]?.[1]).toMatchObject({
    method: 'GET',
    redirect: 'error',
    headers: { Authorization: 'Bearer fixture_token' },
  });
});

it('queries the configured Git credential helper noninteractively when gh and host tokens are absent', async () => {
  const f = await fixture();
  await writeFile(
    join(dirname(f.candidate), process.platform === 'win32' ? 'git.exe' : 'git'),
    '',
    { mode: 0o700 },
  );
  const stdin = { on: vi.fn(), end: vi.fn() };
  execute.mockImplementation((_git, args, options, callback) => {
    expect(args.slice(-2)).toEqual(['credential', 'fill']);
    expect(options.env).toMatchObject({ GCM_INTERACTIVE: 'Never', GIT_TERMINAL_PROMPT: '0' });
    callback(null, 'protocol=https\nhost=github.com\npassword=fixture_git_token\n');
    return { stdin };
  });
  f.request.mockResolvedValue(
    Response.json({
      number: 42,
      repository_url: 'https://api.github.com/repos/team/repo',
      state: 'closed',
    }),
  );
  await expect(
    writeGithubContent(
      { action: 'close', repository: 'team/repo', issueNumber: 42 },
      new AbortController().signal,
      () => true,
      { fetch: f.request },
    ),
  ).resolves.toContain('/issues/42');
  expect(stdin.end).toHaveBeenCalledWith('protocol=https\nhost=github.com\n\n');
  expect(f.request.mock.calls[0]?.[1]?.headers).toMatchObject({
    Authorization: 'Bearer fixture_git_token',
  });
});
