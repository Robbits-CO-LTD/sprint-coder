import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { resolveBareExecutable } from './command-runner';

/**
 * What `git push` or `gh` would do in a repository, as Git itself reads its settings. Git is only
 * asked for what it reads: none of these questions starts a program the settings name.
 */
export type ConfigEntry = Readonly<{
  key: string;
  value: string;
  /** The file it stands in. */
  path: string;
  local: boolean;
  /** From the settings of one worktree alone. */
  ofWorktree: boolean;
  /** What came with Git, or an administrator's. */
  ofSystem: boolean;
}>;
export type GitState = Readonly<{
  /** The folder it was asked for. */
  folder: string;
  /** Where its files begin. */
  top: string;
  gitDir: string;
  commonDir: string;
  branch: string | null;
  entries: readonly ConfigEntry[];
  /** Where a push to each remote goes, `insteadOf` and `pushInsteadOf` applied. */
  remotes: ReadonlyMap<string, readonly string[]>;
  /** The settings of the repositories in it: `git status` here runs what they name. */
  nested: readonly ConfigEntry[];
  hooks: readonly GitHook[];
}>;
/** A hook file and what was in it. */
type GitHook = Readonly<{ name: string; path: string; digest: string | null }>;
/** Every file an answer rests on, those that are not there included, and what was in it. */
type Stamps = ReadonlyMap<string, string>;
/** `state` is null outside every repository; the whole is null when nobody can tell. */
export type GitRead = Readonly<{ state: GitState | null; files: Stamps }> | null;
/** What of the repositories' settings is the user's own, by the folder all their worktrees share. */
export type GitBaseline = Readonly<{
  get(repository: string): GitState | undefined;
  /** Whether it is the address of a repository the user had made in this Turn. */
  made?(url: string): boolean;
  /** Has the settings the user's Turn began with read, where that was not done yet. */
  prepare?(state: GitState, signal?: AbortSignal): Promise<void>;
}>;

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ANSWER_BYTES = 64 * 1024 * 1024;
const MAX_NESTED = 200;
/**
 * One question. What takes longer is asked once more, then nobody can tell. Long, because Apple's
 * `/usr/bin/git` only hands on to the real one and can take seconds to start, as can any Git on some
 * Windows PCs while several are asked at once; how long whoever waits is held up has a limit and a
 * stop of its own.
 */
const MAX_ASK_MS = 10_000;
const MAX_ASKED_AT_ONCE = 8;

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};
const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
const realPath = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
};
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** What is at a path; for `folder/*` only the names in it. */
function stampOf(path: string): string {
  try {
    if (basename(path) === '*') return sha256(readdirSync(dirname(path)).sort().join('\n'));
    const stats = statSync(path, { bigint: true });
    if (!stats.isFile()) return 'folder';
    return stats.size > MAX_BYTES
      ? `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
      : sha256(readFileSync(path));
  } catch {
    return 'missing';
  }
}
/** What is at each of these paths. */
export const stamps = (paths: Iterable<string>): Map<string, string> =>
  new Map([...new Set(paths)].map((path) => [path, stampOf(path)]));
/** Whether the files say what they said when Git read them. Git itself is not asked again. */
export const isCurrent = (files: Stamps): boolean =>
  [...files].every(([path, stamp]) => stampOf(path) === stamp);

type Environment = Readonly<Record<string, string>>;
type Answer = Readonly<{ code: number | null; out: string; error: string }>;
let asking = 0;
const waiting: (() => void)[] = [];
/** The stop of whoever a reading is for: its questions end with it. */
const stopped = new AsyncLocalStorage<AbortSignal | undefined>();

/** Null when Git did not answer in time, twice. */
async function ask(
  git: string,
  args: readonly string[],
  cwd: string,
  env: Environment,
): Promise<Answer | null> {
  if (asking >= MAX_ASKED_AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  asking++;
  try {
    return (await askOnce(git, args, cwd, env)) ?? (await askOnce(git, args, cwd, env));
  } finally {
    asking--;
    waiting.shift()?.();
  }
}

const askOnce = (git: string, args: readonly string[], cwd: string, env: Environment) =>
  new Promise<Answer | null>((settle) => {
    const signal = stopped.getStore();
    if (signal?.aborted) return settle(null);
    const child = spawn(git, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const error: Buffer[] = [];
    let size = 0;
    // The launcher of Git for Windows leaves its own child holding the pipes: do not wait for it.
    const stop = () => {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      settle(null);
    };
    const timer = setTimeout(stop, MAX_ASK_MS);
    signal?.addEventListener('abort', stop);
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    };
    const keep = (chunks: Buffer[]) => (data: Buffer) => {
      size += data.length;
      if (size > MAX_ANSWER_BYTES) stop();
      else chunks.push(data);
    };
    child.stdout.on('data', keep(out));
    child.stderr.on('data', keep(error));
    child.once('error', () => {
      done();
      settle(null);
    });
    child.once('close', (code) => {
      done();
      settle({ code, out: Buffer.concat(out).toString(), error: Buffer.concat(error).toString() });
    });
  });

const LIST = '--no-pager config --list --show-origin --show-scope -z --includes'.split(' ');
const PLACES =
  'rev-parse --path-format=absolute --show-cdup --git-dir --git-common-dir --git-path hooks --symbolic-full-name HEAD'.split(
    ' ',
  );
const REMOTES = ['--no-pager', 'remote', '-v'];
/** Unlike the others, this one would start the monitor the settings name. */
const INDEX = '--no-pager -c core.fsmonitor=false ls-files -s -z --sparse --full-name :/'.split(
  ' ',
);

/** Why the last readings gave no answer. Kept in memory for the tests, never written anywhere. */
export const unreadReasons: string[] = [];
const unread = (reason: string): null => {
  unreadReasons.push(reason.slice(0, 300));
  if (unreadReasons.length > 20) unreadReasons.shift();
  return null;
};

/** What Git said last, asked again only once a file it rests on, or the index, changed. */
const lastRead = new Map<string, Readonly<{ read: GitRead; index: string }>>();
const indexOf = (read: GitRead) =>
  read?.state ? stampOf(join(read.state.gitDir, 'index')) : 'missing';

/**
 * What Git says of the repository `folder` is in. `since`: null too when a setting or a hook changed
 * after that moment. `signal` ends the Git started for this reading.
 */
export async function readGitState(
  folder: string,
  environment: Environment,
  since?: number,
  signal?: AbortSignal,
): Promise<GitRead> {
  const key = sha256(JSON.stringify([folder, environment]));
  const kept = lastRead.get(key);
  if (kept?.read && isCurrent(kept.read.files) && kept.index === indexOf(kept.read))
    return since !== undefined && changedSince(kept.read, since) ? null : kept.read;
  for (let left = 2; left > 0; left--) {
    const started = Date.now();
    const read = await stopped.run(signal, () => readOnce(folder, environment));
    if (read === null) return null;
    if (since !== undefined && changedSince(read, since))
      return unread('a file changed after the Turn began');
    // Changed while Git was reading: its answers may not belong together.
    if (changedSince(read, started, true)) continue;
    if (lastRead.size >= 1_000) lastRead.clear();
    lastRead.set(key, { read, index: indexOf(read) });
    return read;
  }
  return unread('the files kept changing while Git read them');
}
/** Which branch is out, or where one points, is no setting: only `withHead` counts it. */
const changedSince = (
  { files, state }: NonNullable<GitRead>,
  moment: number,
  withHead = false,
): boolean => {
  // What a repository of reftables rewrites at each commit.
  const refs = state && join(state.commonDir, 'reftable', 'tables.list');
  return [...files.keys()].some((path) => {
    if (!withHead && (basename(path) === 'HEAD' || path === refs)) return false;
    try {
      const stats = statSync(path);
      return stats.isFile() && stats.ctimeMs >= moment;
    } catch {
      return false;
    }
  });
};

async function readOnce(folder: string, given: Environment): Promise<GitRead> {
  const cwd = realPath(folder);
  // A repository begins where the first of these stands, from the folder upwards.
  const levels: string[] = [];
  for (let at = cwd; ; at = dirname(at)) {
    levels.push(join(at, '.git'), join(at, '.git', 'HEAD'), join(at, 'HEAD'));
    if (dirname(at) === at) break;
  }
  if (!isDirectory(cwd)) return { state: null, files: stamps(levels) };
  const env: Environment = {
    ...given,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    // The user's own settings may have every start of Git written to a file.
    GIT_TRACE2: '0',
    GIT_TRACE2_EVENT: '0',
    GIT_TRACE2_PERF: '0',
  };
  // By its full path: a bare name may start a `git.exe` lying in the folder.
  const git = await resolveBareExecutable('git', env).catch(() => null);
  if (git === null) return unread('no git on PATH');
  const [places, settings, remotes, index] = await Promise.all([
    ...[PLACES, LIST, REMOTES].map((args) => ask(git, args, cwd, env)),
    askIndex(git, cwd, env),
  ]);
  if (!places || !settings || !remotes)
    return unread(
      `${git}: no answer in time (places/config/remote ${[places, settings, remotes].map(Boolean)})`,
    );
  if (/^fatal: not a git repository \(or any/mu.test(places.error))
    return { state: null, files: stamps(levels) };
  // Before the first commit Git says all of it and then fails.
  const lines = places.out.trimEnd().split(/\r?\n/u);
  const top = resolve(cwd, lines.length === 5 ? lines.shift()! : '');
  const [gitDir, commonDir, hooksDir] = lines.slice(0, 3).map(realPath);
  if (lines.length !== 4 || !lines.slice(0, 3).every((path) => isAbsolute(path)))
    return unread(`${git}: rev-parse ${places.code} ${places.error}`);
  const entries = settings.code === 0 ? parseSettings(settings.out, top) : null;
  if (entries === null || remotes.code !== 0)
    return unread(
      `${git}: config ${settings.code} ${settings.error} remote ${remotes.code} ${remotes.error}`,
    );
  // Older ways to write a remote down, which the settings do not show.
  const legacy = ['remotes', 'branches'].map((name) => join(commonDir!, name));
  if (legacy.some((path) => namesIn(path).length > 0)) return null;
  const links = index && linksIn(index, top);
  if (!links) return unread(`${git}: ls-files ${index?.code ?? 'timeout'} ${index?.error ?? ''}`);
  const nested = await readNested(git, env, commonDir!, links);
  if (nested === null) return unread(`${git}: a repository below`);
  const hooks = gitHooks(hooksDir!);
  const home = env['HOME'] ?? env['USERPROFILE'] ?? '';
  const own = join(gitDir!, 'HEAD');
  const headName = /^ref: (.+)$/mu.exec(isFile(own) ? readFileSync(own, 'utf8') : '')?.[1];
  const branch = [lines[3]!, headName ?? '']
    .find((name) => name.startsWith('refs/heads/'))
    ?.trim()
    .slice('refs/heads/'.length);
  return {
    state: {
      folder: cwd,
      top,
      gitDir: gitDir!,
      commonDir: commonDir!,
      branch: branch === undefined || branch === '.invalid' ? null : branch,
      entries,
      remotes: pushAddresses(remotes.out),
      nested: nested.entries,
      hooks,
    },
    files: new Map([
      ...nested.files,
      ...stamps([
        ...levels,
        own,
        ...['commondir', 'config.worktree'].map((name) => join(gitDir!, name)),
        join(commonDir!, 'config'),
        join(commonDir!, 'reftable', 'tables.list'),
        ...legacy.map((path) => join(path, '*')),
        join(home, '.gitconfig'),
        join(env['XDG_CONFIG_HOME'] || join(home, '.config'), 'git', 'config'),
        ...sourcesOf(entries, home),
        join(hooksDir!, '*'),
        // Only Husky's hooks call the files beside their folder.
        ...(basename(hooksDir!) === '_' ? [join(dirname(hooksDir!), '*')] : []),
        ...hooks.map(({ path }) => path),
      ]),
    ]),
  };
}

/** `scope, origin, key + newline + value`, each ended by NUL; null when a line could be mistaken. */
export function parseSettings(out: string, top: string): ConfigEntry[] | null {
  const parts = out.split('\0');
  const entries: ConfigEntry[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [scope, origin, item] = parts.slice(i, i + 3) as [string, string, string];
    const end = item.indexOf('\n');
    const key = end < 0 ? item : item.slice(0, end);
    const value = end < 0 ? 'true' : item.slice(end + 1);
    if (/^(?:remote|url)\./u.test(key) && /[\p{Cc}]/u.test(key + value)) return null;
    const path = resolve(top, origin.replace(/^file:/u, ''));
    // Apple's Git reads a file of its own from the developer tools, and names its scope `unknown`:
    // https://lore.kernel.org/r/20190129193818.8645-13-jeremyhu@apple.com (the file)
    // https://zenn.dev/oddstr/scraps/d032309f61245a (what `--show-scope` prints)
    const vendors =
      scope === 'unknown' &&
      /^file:(?:\/Applications\/[^/]+\.app|\/Library\/Developer)\//u.test(origin);
    entries.push({
      key,
      value,
      path,
      local: !vendors && !/^(?:system|global)$/u.test(scope),
      ofWorktree: scope === 'worktree',
      ofSystem: vendors || scope === 'system',
    });
  }
  return entries;
}

/** The files the settings came from, and those they include once they are there. */
const sourcesOf = (entries: readonly ConfigEntry[], home: string): string[] =>
  entries.flatMap(({ key, value, path }) =>
    INCLUDES.test(key)
      ? [
          path,
          resolve(
            dirname(path),
            value.replace(/^~(?=[/\\]|$)/u, () => home),
          ),
        ]
      : [path],
  );

function pushAddresses(out: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const line of out.split(/\r?\n/u)) {
    const [, name, url] = /^([^\t]+)\t(.*) \(push\)$/u.exec(line) ?? [];
    if (name !== undefined) found.set(name, [...(found.get(name) ?? []), url!]);
  }
  return found;
}

async function askIndex(git: string, cwd: string, env: Environment): Promise<Answer | null> {
  const index = await ask(git, INDEX, cwd, env);
  // Git before 2.35 does not know the option, nor an index that would need it.
  return index?.code === 129
    ? ask(
        git,
        INDEX.filter((arg) => arg !== '--sparse'),
        cwd,
        env,
      )
    : index;
}
/**
 * The folders the index holds as repositories of their own, whatever `.gitmodules` says; null when
 * Git could not read it. A repository without files of its own has none.
 */
function linksIn({ code, out, error }: Answer, top: string): string[] | null {
  if (code !== 0) return /must be run in a work tree/u.test(error) ? [] : null;
  return out
    .split('\0')
    .flatMap((line) => /^160000 [^\t]*\t([^]+)$/u.exec(line)?.[1] ?? [])
    .map((path) => join(top, path));
}

type Nested = Readonly<{
  entries: readonly ConfigEntry[];
  files: Stamps;
  links: readonly string[];
  /** `git status` writes to it: a reason to ask again, not a change of what was read. */
  index: string;
}>;
/** By folder: they are many, and Git is asked again only once one of their files changed. */
const nestedRead = new Map<string, Nested>();

/** The settings of the repositories below: those checked out, and those kept in `.git/modules`. */
async function readNested(
  git: string,
  env: Environment,
  commonDir: string,
  links: readonly string[],
): Promise<Pick<Nested, 'entries' | 'files'> | null> {
  // Where another one may appear: a folder of `modules`, or a link not checked out yet.
  const looked: string[] = [];
  const open: { gitDir: string; folder: string | undefined }[] = [];
  const follow = (folder: string) => {
    const gitDir = join(folder, '.git');
    if (stampOf(gitDir) === 'missing') looked.push(gitDir);
    else if (!open.some((other) => other.folder === folder)) open.push({ gitDir, folder });
  };
  links.forEach(follow);
  // One that is checked out is read by its folder already, and counts once.
  const taken = new Set(open.map(({ gitDir }) => realPath(linkedTo(gitDir))));
  for (const gitDir of submodules(join(commonDir, 'modules'), looked))
    if (!taken.has(realPath(gitDir))) open.push({ gitDir, folder: undefined });
  const all: Nested[] = [];
  // Grows while it is read.
  for (let done = 0; done < open.length; done += MAX_ASKED_AT_ONCE) {
    if (open.length > MAX_NESTED) return null;
    const some = await Promise.all(
      open.slice(done, done + MAX_ASKED_AT_ONCE).map(async ({ gitDir, folder }) => {
        const kept = nestedRead.get(gitDir);
        const at = isDirectory(gitDir) ? gitDir : linkedTo(gitDir);
        const held = stampOf(join(at, 'index'));
        if (kept?.index === held && isCurrent(kept.files)) return kept;
        const [settings, index] = await Promise.all([
          ask(git, [`--git-dir=${gitDir}`, ...LIST], folder ?? gitDir, env),
          folder === undefined ? undefined : askIndex(git, folder, env),
        ]);
        if (settings === null || index === null) return null;
        const links = index === undefined ? [] : linksIn(index, folder!);
        if (links === null) return null;
        const entries = settings.code === 0 ? parseSettings(settings.out, folder ?? gitDir) : [];
        if (entries === null) return null;
        const read: Nested = {
          entries: entries.filter(({ local }) => local),
          files: stamps([
            gitDir,
            ...['HEAD', 'config', 'config.worktree', 'commondir'].map((name) => join(at, name)),
            ...sourcesOf(entries, env['HOME'] ?? ''),
          ]),
          links,
          index: held,
        };
        if (nestedRead.size >= 1_000) nestedRead.clear();
        nestedRead.set(gitDir, read);
        return read;
      }),
    );
    for (const read of some) {
      if (read === null) return null;
      all.push(read);
      read.links.forEach(follow);
    }
  }
  return {
    entries: all.flatMap(({ entries }) => entries),
    files: new Map([...stamps(looked), ...all.flatMap(({ files }) => [...files])]),
  };
}
const linkedTo = (link: string): string => {
  const target = /^gitdir:\s*(.+)$/mu.exec(isFile(link) ? readFileSync(link, 'utf8') : '')?.[1];
  return resolve(dirname(link), target?.trim() ?? '.');
};

function submodules(folder: string, looked: string[], depth = 4): string[] {
  looked.push(join(folder, '*'));
  return foldersIn(folder).flatMap((name) => {
    const path = join(folder, name);
    if (isFile(join(path, 'HEAD')))
      return [path, ...submodules(join(path, 'modules'), looked, depth)];
    return depth > 0 ? submodules(path, looked, depth - 1) : [];
  });
}

const namesIn = (folder: string): string[] => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};
const foldersIn = (folder: string): string[] => {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name);
  } catch {
    return [];
  }
};

const MAX_REPOSITORIES = 200;
const MAX_FOLDERS = 600;
const MAX_READ_MS = 15_000;

/**
 * The Workspace's repositories: its own, and those kept in its folders, down to `repos/me/tool`.
 * `onLate` is told when some may be missing: what is not read stays unknown.
 */
export async function readRepositories(
  roots: readonly string[],
  environment: Environment,
  {
    since,
    onLate = () => {},
    limitMs = MAX_READ_MS,
  }: Readonly<{ since?: number; onLate?: () => void; limitMs?: number }> = {},
): Promise<Map<string, GitState>> {
  const deadline = performance.now() + limitMs;
  // Also ends the Git still running then: the app does not close before this is over.
  const limit = AbortSignal.timeout(limitMs);
  const places: string[] = [];
  let folders = 0;
  search: for (const root of roots) {
    let level = [root];
    for (let depth = 0; depth <= 3; depth++) {
      const below: string[] = [];
      for (const folder of level) {
        if (
          ++folders > MAX_FOLDERS ||
          places.length >= MAX_REPOSITORIES ||
          performance.now() > deadline
        ) {
          onLate();
          break search;
        }
        const inside = await readdir(folder, { withFileTypes: true }).catch(() => []);
        if (folder === root || inside.some(({ name }) => name === '.git')) places.push(folder);
        for (const entry of depth === 3 ? [] : inside)
          if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
            below.push(join(folder, entry.name));
      }
      level = below;
    }
  }
  const found: (GitState | null)[] = [];
  let next = 0;
  const work = async () => {
    for (let at = next++; at < places.length; at = next++) {
      const read =
        performance.now() > deadline
          ? null
          : await readGitState(places[at]!, environment, since, limit);
      if (read === null) onLate();
      found[at] = read?.state ?? null;
    }
  };
  await Promise.all([work(), work(), work()]);
  return new Map(found.flatMap((state) => (state ? [[state.commonDir, state] as const] : [])));
}

const values = (state: GitState, key: string) =>
  state.entries.filter((entry) => entry.key === key).map(({ value }) => value);
const last = (state: GitState, key: string) => values(state, key).at(-1);
/** Whether a remote's address names a program instead of a place (`ext::sh -c …`). */
export const runsProgramAsRemote = (state: GitState): boolean =>
  [...state.remotes.values()].flat().some(isHelperUrl) ||
  state.entries.some(
    ({ key, value }) => /^remote\..+\.(?:push)?url$/u.test(key) && isHelperUrl(value),
  );
export const isHelperUrl = (url: string): boolean => /^[a-z][\w+.-]*::/iu.test(url);

/** Git's own way to read a switch; what it would refuse counts as on. */
const isOn = (value: string | undefined): boolean =>
  value !== undefined && !/^(?:false|no|off|0*)$/iu.test(value);

/** The options of `git push`, each as it is written out. Git also takes any clear beginning. */
const PUSH_OPTION =
  /^(?:-[46dfnquv]+|--(?:(?:no-)?(?:atomic|dry-run|follow-tags|force|force-if-includes|progress|signed|thin|verify)|all|branches|mirror|tags|delete|prune|no-force-with-lease|set-upstream|porcelain|quiet|verbose|ipv[46]|no-recurse-submodules|(?:force-with-lease|signed)(?:=.*)?|(?:recurse-submodules|push-option|repo)=.*))$/u;

/** Where `git push <args>` sends to, and what it sends; null when it cannot be told. */
export function readPush(
  state: GitState,
  args: readonly string[],
): Readonly<{ urls: string[]; refs: string[] }> | null {
  let repo: string | undefined;
  const plain: string[] = [];
  let tags = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (/^(?:--repo|-o|--push-option)$/u.test(arg)) {
      if (args[i + 1] === undefined) return null;
      if (arg === '--repo') repo = args[i + 1];
      i++;
    } else if (!arg.startsWith('-')) plain.push(arg);
    else if (!PUSH_OPTION.test(arg)) return null;
    else if (arg.startsWith('--repo=')) repo = arg.slice('--repo='.length);
    else if (arg === '--tags') tags = true;
  }
  const [named = repo, ...refs] = plain;
  if (named !== undefined && /[$%`*]/u.test(named)) return null;
  const { remotes, branch } = state;
  const ofBranch = (key: string) =>
    branch === null ? undefined : last(state, `branch.${branch}.${key}`);
  const name =
    named ??
    ofBranch('pushremote') ??
    last(state, 'remote.pushdefault') ??
    ofBranch('remote') ??
    (remotes.size === 1 ? [...remotes.keys()][0]! : 'origin');
  const urls = remotes.get(name);
  // With tags and no branch named, Git sends the tags alone: no setting adds a branch.
  const tagsAlone = tags && refs.length === 0;
  // Both settings also say where a branch goes that is named without a place.
  const mapped = values(state, `remote.${name}.push`).filter(
    (ref) => !tagsAlone && (refs.length === 0 || !/^([^:+]+)(?::\1)?$/u.test(ref)),
  );
  const toUpstream =
    !tagsAlone &&
    /^(?:upstream|tracking)$/u.test(last(state, 'push.default') ?? '') &&
    (refs.length === 0 || refs.some((ref) => /^(?:HEAD|@)$/u.test(ref) || ref === branch));
  if (urls !== undefined)
    return {
      urls: [...urls],
      refs: [
        ...refs,
        ...(refs.every((ref) => !ref.includes(':')) ? mapped : []),
        ...(isOn(last(state, `remote.${name}.mirror`)) ? ['--mirror'] : []),
        ...(!tags && refs.length === 0 && last(state, 'push.default') === 'matching'
          ? ['--all']
          : []),
        // The branch it was made from may be the main one.
        ...(toUpstream
          ? values(state, `branch.${branch}.merge`)
              .slice(-1)
              .map((ref) => `HEAD:${ref}`)
          : []),
      ],
    };
  // Not a remote's name: Git takes it as the address itself, unless the settings rewrite it.
  return named !== undefined &&
    /[/\\:]/u.test(named) &&
    !state.entries.some(({ key, value }) => key.startsWith('url.') && named.startsWith(value))
    ? { urls: [named], refs }
    : null;
}

export const allRemoteUrls = (state: GitState): string[] => [
  ...new Set([...state.remotes.values()].flat()),
];

export const withoutUserinfo = (url: string): string =>
  url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/iu, '$1');

/** `github.com/owner/repo` of an address however it is written; a path on this machine as it is. */
export function repositoryPlace(url: string): string {
  return (
    withoutUserinfo(url)
      .replaceAll('\\', '/')
      .replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '')
      .replace(/^(?:[^@/:]+@)?([^/:]{2,}):(?!\d+\/)/u, '$1/')
      .replace(/^www\./iu, '')
      // GitHub's own way through a firewall that closes the port of SSH.
      .replace(/^ssh\.github\.com(?::443)?(?=\/)/iu, 'github.com')
      .replace(/\/+$/u, '')
      .replace(/\.git$/iu, '')
      .toLowerCase()
  );
}
/** The host of an address; null for a path on this machine. */
export const repositoryHost = (url: string): string | null =>
  /:\/\/|^[^/\\:]{2,}:/u.test(url)
    ? (/^[^/]+(?=\/)/u.exec(repositoryPlace(url))?.[0] ?? null)
    : null;
/** `owner/repo` of an address, or the last two parts of a path. */
export const repositorySlug = (url: string): string =>
  repositoryPlace(url).split('/').slice(-2).join('/');

const INCLUDES = /^include(?:if\..*)?\.path$/u;
/** Settings that start no program, trust no other host and send nowhere else, whatever their value. */
const HARMLESS_KEY = new RegExp(
  `^(?:${[
    '(?:advice|color|column|extensions|feature|i18n|index|log|maintenance|pack|rerere|stash|status|vscode|gitbutler)\\..+',
    'core\\.(?:abbrev|autocrlf|bare|bigfilethreshold|checkstat|commentchar|commentstring|commitgraph|compression|eol|filemode|fscache|fsync\\w*|hidedotfiles|hookspath|ignorecase|logallrefupdates|longpaths|loosecompression|multipackindex|packedgit\\w+|precomposeunicode|preloadindex|protecthfs|protectntfs|quotepath|repositoryformatversion|safecrlf|sharedrepository|sparsecheckout\\w*|splitindex|symlinks|trustctime|untrackedcache|warnambiguousrefs|whitespace)',
    'branch\\..+\\.(?:remote|merge|rebase|pushremote|description|vscode-merge-base|gh-merge-base|github-pr-owner-number)',
    'branch\\.(?:autosetup\\w+|sort)',
    'remote\\..+\\.(?:url|pushurl|fetch|push|tagopt|prune|prunetags|skipdefaultupdate|skipfetchall|partialclonefilter|promisor|gh-resolved|followremotehead)',
    'remote\\.pushdefault',
    'blame\\..+|checkout\\.\\w+|clean\\.requireforce|grep\\.\\w+|interactive\\.singlekey|worktree\\.\\w+',
    'commit\\.(?:cleanup|gpgsign|status|template|verbose)|tag\\.(?:gpgsign|sort)|user\\.\\w+|init\\.defaultbranch',
    'diff\\.(?:algorithm|colormoved\\w*|context|ignoresubmodules|indentheuristic|mnemonicprefix|noprefix|renamelimit|renames|submodule|tool)',
    'fetch\\.(?:all|fsckobjects|parallel|prune|prunetags|recursesubmodules|writecommitgraph)',
    'gc\\.(?:auto\\w*|.*expire\\w*|worktreepruneexpire|writecommitgraph)|gitflow\\.(?:branch|prefix)\\..+',
    'http\\.(?:postbuffer|version|lowspeed\\w+|maxrequests)',
    'lfs\\.(?:repositoryformatversion|.*\\.(?:access|locksverify))',
    'merge\\.(?:autostash|conflictstyle|directoryrenames|ff|guitool|log|renamelimit|renames|renormalize|stat|tool|verbosity)',
    'pull\\.(?:ff|rebase)|push\\.(?:autosetupremote|default|followtags|gpgsign|useforceifincludes)',
    'rebase\\.(?:abbreviatecommands|autosquash|autostash|missingcommitscheck|stat|updaterefs)',
    'submodule\\.(?:active|fetchjobs|.+\\.(?:active|branch|ignore|shallow|url))',
  ].join('|')})$`,
  'u',
);
/** What Git LFS and submodules write, and switches that name no program: these values only. */
const HARMLESS_SETTING =
  /^(?:filter\.lfs\.(?:clean=git-lfs clean -- %f|smudge=git-lfs smudge (?:--skip )?-- %f|process=git-lfs filter-process(?: --skip)?|required=true)|submodule\..+\.update=(?:checkout|merge|none|rebase)|protocol\.version=\d|(?:core\.fsmonitor|pager\..+)=(?:true|false)?|push\.recursesubmodules=(?:check|no|false)|remote\..+\.mirror=(?:no|off|false|0)|submodule\.recurse=(?:no|off|false|0))$/u;
export const isHarmlessSetting = (key: string, value: string): boolean =>
  HARMLESS_KEY.test(key.toLowerCase()) || HARMLESS_SETTING.test(`${key.toLowerCase()}=${value}`);

/** Whether a push from here also pushes what the submodules hold. */
export function pushesSubmodules(state: GitState, args: readonly string[]): boolean {
  const option = args.filter((arg) => /^--(?:no-)?recurse-submodules(?:=|$)/u.test(arg)).at(-1);
  const chosen =
    option === undefined
      ? (last(state, 'push.recursesubmodules') ??
        (isOn(last(state, 'submodule.recurse')) ? 'on-demand' : 'no'))
      : option.startsWith('--no-')
        ? 'no'
        : (option.split('=')[1] ?? 'on-demand');
  return !/^(?:check|no|false)$/iu.test(chosen);
}
export const nestedId = ({ path, key, value }: ConfigEntry): string => `${path}:${key}=${value}`;
/** The settings below that are not the ones the user's Turn began with. */
export const newNested = (state: GitState, before: GitState | undefined): ConfigEntry[] => {
  const known = new Set(before?.nested.map(nestedId));
  return state.nested.filter((entry) => !known.has(nestedId(entry)));
};

/**
 * The settings, by name, that the repository did not have when the user's Turn began. Those of the
 * user's account count where they stand in a file the app may write.
 */
export function newSettings(
  state: GitState,
  before: GitState | undefined,
  mayWrite: (path: string) => boolean,
): string[] {
  const id = ({ key, value, local }: ConfigEntry) => `${local}:${key}=${value}`;
  const known = new Set(before?.entries.map(id));
  const names = [
    // Hooks are compared by what is in them; a destination by where it is.
    ...state.entries.filter(
      (entry) =>
        !isHarmlessSetting(entry.key, entry.value) &&
        !known.has(id(entry)) &&
        (entry.local || (!entry.ofSystem && mayWrite(entry.path))),
    ),
    ...newNested(state, before).filter(
      ({ key, value }) => !isHarmlessSetting(key, value) && key !== 'core.worktree',
    ),
  ].map(({ key }) => settingName(key));
  return [...new Set(names)];
}
/**
 * A setting's name as the user is shown it and may write it: `url.<address>.insteadOf` holds an
 * address, which may hold a password, and a name comes from a file.
 */
export const settingName = (key: string): string =>
  key
    .replace(/:\/\/[^\s]*@/gu, '://')
    .replace(/[^\w./-]/gu, '_')
    .slice(0, 80);

export const hasAlias = (state: GitState, name: string): boolean =>
  values(state, `alias.${name.toLowerCase()}`).length > 0;

const HOOK =
  /^(?:(?:applypatch|commit|prepare-commit)-msg|(?:pre|post)-(?:applypatch|commit|merge-commit|rebase|checkout|merge|push|rewrite|auto-gc|index-change)|reference-transaction|fsmonitor-watchman|sendemail-validate|push-to-checkout)$/u;

function gitHooks(folder: string): GitHook[] {
  return namesIn(folder)
    .filter((name) => HOOK.test(name.replace(/\.exe$/iu, '')))
    .flatMap((name) => [
      { name, path: join(folder, name) },
      // Husky's own folder only calls the file of the same name beside it.
      ...(basename(folder) === '_' ? [{ name, path: join(dirname(folder), name) }] : []),
    ])
    .filter(({ path }) => isFile(path))
    .map((hook) => ({
      ...hook,
      digest: statSync(hook.path).size > MAX_BYTES ? null : stampOf(hook.path),
    }));
}

/** A hook that was not there, or read otherwise, when the user's Turn began. */
export const hookChanged = (hook: GitHook, before: GitState | undefined): boolean =>
  hook.digest === null ||
  before?.hooks.some(({ name, digest }) => name === hook.name && digest === hook.digest) !== true;

export function programsRunByGit(state: GitState): string[] {
  return [
    ...state.entries
      .filter(
        ({ key, value, ofSystem }) =>
          !ofSystem && (!isHarmlessSetting(key, value) || key === 'core.hookspath'),
      )
      .map(({ key, value, local }) => (local ? `${key}=${value.slice(0, 200)}` : key)),
    ...state.hooks.map(({ name }) => `hook:${name}`),
  ]
    .filter((item, index, all) => all.indexOf(item) === index)
    .slice(0, 40);
}
