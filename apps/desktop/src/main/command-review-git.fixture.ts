import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type * as Git from './command-review-git';
import { commandEnvironmentFor, resolveBareExecutable } from './command-runner';

/** What a command would start with, but for a home of the test's own. */
export const gitEnvironment = (home: string): Record<string, string> => ({
  ...Object.fromEntries(
    ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR'].flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  ),
  HOME: home,
  USERPROFILE: home,
});

/** The least Git takes for a repository. `config` is all its settings. */
export function makeRepository(gitDir: string, config = '', branch = 'main'): void {
  for (const folder of ['objects', 'refs']) mkdirSync(join(gitDir, folder), { recursive: true });
  writeFileSync(join(gitDir, 'config'), config);
  writeFileSync(join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`);
}

/** Most tests differ in the command alone: the same files get the answer Git gave before. */
export function remembered(git: typeof Git): typeof Git.readGitState {
  const answers = new Map<string, Git.GitRead[]>();
  return async (...asked) => {
    const key = JSON.stringify(asked);
    const kept = answers.get(key) ?? [];
    const same = kept.find((read) => read !== null && git.isCurrent(read.files));
    if (same) return same;
    const read = await git.readGitState(...asked);
    answers.set(key, [...kept, read]);
    return read;
  };
}

/**
 * Starts the Git the app would start, once and with time to spare, before a file of tests that read
 * with real Git: on macOS `/usr/bin/git` may take longer to start the first time than a question to
 * Git is given.
 */
export async function warmGit(): Promise<void> {
  const env = await commandEnvironmentFor([]);
  const git = await resolveBareExecutable('git', env).catch(() => null);
  if (git !== null) await promisify(execFile)(git, ['--version'], { env, timeout: WARM_MS });
}
export const WARM_MS = 60_000;
