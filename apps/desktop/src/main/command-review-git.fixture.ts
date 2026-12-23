import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type * as Git from './command-review-git';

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
