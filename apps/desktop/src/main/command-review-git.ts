import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * What `git push` or `gh` would do in a repository, read from its files. Git itself is never started:
 * its own configuration can name programs to run.
 */
type ConfigEntry = Readonly<{
  key: string;
  value: string;
  local: boolean;
  /** From the settings of one worktree alone. */
  ofWorktree?: boolean;
}>;
export type GitState = Readonly<{
  top: string;
  gitDir: string;
  commonDir: string;
  branch: string | null;
  entries: readonly ConfigEntry[];
  /** The settings of its submodules: `git status` here runs what they name. */
  nested: readonly string[];
  hooks: readonly GitHook[];
  /** Every file the state was read from, for the digest. */
  files: readonly string[];
  /** Its settings are too long to read while Main waits, so nobody knows them all. */
  unread: boolean;
}>;
/** A hook file and what was in it. */
type GitHook = Readonly<{ name: string; path: string; digest: string | null }>;
/** What of the repositories' settings is the user's own, by the folder all their worktrees share. */
export type GitBaseline = Pick<ReadonlyMap<string, GitState>, 'get'>;

/** Of all the settings of one repository together, and of any other file read here. */
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 1_000;

const sizeOf = (path: string): number => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

const readText = (path: string): string | null => {
  try {
    return sizeOf(path) > MAX_BYTES ? null : readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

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

/** `section.subsection.key` with the case Git ignores lowered. */
export function parseGitConfig(text: string): { key: string; value: string }[] {
  const entries: { key: string; value: string }[] = [];
  const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  let section = '';
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!.trim();
    const header = /^\[\s*([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/u.exec(line);
    if (header) {
      const [name, ...rest] = header[1]!.toLowerCase().split('.');
      const subsection = header[2]?.replace(/\\(.)/gu, '$1') ?? rest.join('.');
      section = subsection ? `${name}.${subsection}` : name!;
      line = line.slice(header[0].length).trim();
    }
    const pair = /^([a-z][\w-]*)\s*(?:=\s*(.*))?$/iu.exec(line);
    if (!pair) continue;
    let raw = pair[2] ?? 'true';
    let value = '';
    let quoted = false;
    for (let at = 0; at < raw.length; at++) {
      const c = raw[at]!;
      if (c === '\\') {
        // Goes on with the next line, but not from within a comment.
        if (at === raw.length - 1 && i + 1 < lines.length) {
          raw = lines[++i]!;
          at = -1;
          continue;
        }
        const next = raw[++at] ?? '';
        value += { n: '\n', t: '\t', b: '\b' }[next] ?? next;
      } else if (c === '"') quoted = !quoted;
      else if (!quoted && (c === '#' || c === ';')) break;
      else value += c;
    }
    entries.push({ key: `${section}.${pair[1]!.toLowerCase()}`, value: value.trim() });
  }
  return entries;
}

export function readGitState(from: string): GitState | null {
  let top = resolve(from);
  try {
    top = realpathSync.native(top);
  } catch {
    // Not there: the search below finds nothing either.
  }
  // Git also takes a folder laid out like a repository for one, with the settings lying in it.
  const bare = (folder: string) =>
    isFile(join(folder, 'HEAD')) &&
    isDirectory(join(folder, 'objects')) &&
    isDirectory(join(folder, 'refs'));
  while (!existsSync(join(top, '.git')) && !bare(top)) {
    const parent = dirname(top);
    if (parent === top) return null;
    top = parent;
  }
  const link = existsSync(join(top, '.git')) ? join(top, '.git') : top;
  const files = [link];
  let gitDir = link;
  if (!isDirectory(link)) {
    // A linked worktree or a submodule keeps the real folder elsewhere.
    const target = /^gitdir:\s*(.+)$/mu.exec(readText(link) ?? '')?.[1]?.trim();
    if (!target) return null;
    gitDir = resolve(top, target);
  }
  const shared = readText(join(gitDir, 'commondir'))?.trim();
  let commonDir = shared ? resolve(gitDir, shared) : gitDir;
  try {
    commonDir = realpathSync.native(commonDir);
  } catch {
    // Not there: nothing is read from it either.
  }
  const home = homedir();
  const sources = [
    [join(process.env['XDG_CONFIG_HOME'] || join(home, '.config'), 'git', 'config'), false],
    [join(home, '.gitconfig'), false],
    [join(commonDir, 'config'), true],
    [join(gitDir, 'config.worktree'), true],
  ] as const;
  let room = MAX_BYTES;
  let unread = false;
  const settingsIn = (path: string) => {
    if (files.includes(path)) return [];
    files.push(path);
    room -= sizeOf(path);
    unread ||= room < 0 || files.length > MAX_FILES;
    return unread ? [] : parseGitConfig(readText(path) ?? '');
  };
  const entriesOf = (path: string, local: boolean, ofWorktree: boolean): ConfigEntry[] =>
    settingsIn(path).flatMap((entry) => {
      const own = { ...entry, local, ofWorktree };
      if (!local || !INCLUDES.test(entry.key)) return [own];
      // What the repository's settings include counts as theirs, whatever the condition.
      const to = entry.value.replace(/^~(?=[/\\]|$)/u, () => home);
      return [own, ...entriesOf(resolve(dirname(path), to), local, ofWorktree)];
    });
  const entries = sources.flatMap(([path, local]) =>
    entriesOf(path, local, path === join(gitDir, 'config.worktree')),
  );
  files.push(join(gitDir, 'HEAD'), join(gitDir, 'commondir'));
  const branch = /^ref: refs\/heads\/(.+)$/mu.exec(readText(join(gitDir, 'HEAD')) ?? '')?.[1];
  const modules = submoduleConfigs(commonDir);
  unread ||= modules === null;
  const nested = [...(modules ?? [])];
  for (const { key, value } of settingsIn(join(top, '.gitmodules')))
    if (/^submodule\..+\.path$/u.test(key)) nested.push(join(top, value, '.git', 'config'));
  const nestedSettings = nested.filter(isFile).flatMap((path) =>
    settingsIn(path)
      .filter(({ key, value }) => !isHarmlessSetting(key, value) && key !== 'core.worktree')
      .map(({ key, value }) => `${path}:${key}=${value}`),
  );
  return {
    top,
    gitDir,
    commonDir,
    branch: branch?.trim() ?? null,
    entries,
    nested: nestedSettings,
    hooks: gitHooks(top, commonDir, entries),
    files,
    unread,
  };
}

/** Of the submodules kept under `.git/modules`; null when there are too many. */
function submoduleConfigs(commonDir: string): string[] | null {
  const found: string[] = [];
  let folders = 0;
  const search = (folder: string, depth: number) => {
    for (const name of folderNames(folder)) {
      const path = join(folder, name);
      if (++folders > MAX_FILES) return;
      if (isFile(join(path, 'HEAD'))) {
        found.push(join(path, 'config'), join(path, 'config.worktree'));
        search(join(path, 'modules'), depth);
      } else if (depth > 0) search(path, depth - 1);
    }
  };
  search(join(commonDir, 'modules'), 4);
  return folders > MAX_FILES ? null : found;
}

const folderNames = (folder: string): string[] => {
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
const MAX_READ_MS = 2_000;

/** The Workspace's repositories: its own, and those kept in its folders, down to `repos/me/tool`. */
export function readRepositories(
  roots: readonly string[],
  onLate: () => void = () => {},
): Map<string, GitState> {
  const found = new Map<string, GitState>();
  // What is not read by then stays unknown.
  const deadline = performance.now() + MAX_READ_MS;
  let folders = 0;
  for (const root of roots) {
    let level = [root];
    for (let depth = 0; depth <= 3; depth++) {
      const below: string[] = [];
      for (const folder of level) {
        if (++folders > MAX_FOLDERS) return found;
        if (performance.now() > deadline) {
          onLate();
          return found;
        }
        if (folder === root || existsSync(join(folder, '.git'))) {
          const state = readGitState(folder);
          if (state !== null) found.set(state.commonDir, state);
          if (found.size >= MAX_REPOSITORIES) return found;
        }
        for (const name of depth === 3 ? [] : folderNames(folder))
          if (!name.startsWith('.') && name !== 'node_modules') below.push(join(folder, name));
      }
      level = below;
    }
  }
  return found;
}

const values = (state: GitState, key: string) =>
  state.entries.filter((entry) => entry.key === key).map(({ value }) => value);
const last = (state: GitState, key: string) => values(state, key).at(-1);
const remoteNames = (state: GitState) => [
  ...new Set(
    state.entries.flatMap(({ key }) => /^remote\.(.+)\.(?:push)?url$/u.exec(key)?.[1] ?? []),
  ),
];
const remoteUrls = (state: GitState, name: string) => {
  const push = values(state, `remote.${name}.pushurl`);
  return push.length > 0
    ? push.map((url) => rewritten(state, url, false))
    : values(state, `remote.${name}.url`).map((url) => rewritten(state, url, true));
};

/** The address after the user's own `insteadOf`: the longest match wins, one for pushing first. */
function rewritten(state: GitState, url: string, push: boolean): string {
  for (const kind of push ? ['pushinsteadof', 'insteadof'] : ['insteadof']) {
    const match = state.entries
      .filter(
        ({ key, value }) =>
          key.startsWith('url.') && key.endsWith(`.${kind}`) && value && url.startsWith(value),
      )
      .sort((a, b) => b.value.length - a.value.length)[0];
    if (match)
      return match.key.slice('url.'.length, -kind.length - 1) + url.slice(match.value.length);
  }
  return url;
}

/** Whether a remote's address names a program instead of a place (`ext::sh -c …`). */
export const runsProgramAsRemote = (state: GitState): boolean =>
  state.entries.some(
    ({ key, value }) => /^remote\..+\.(?:push)?url$/u.test(key) && isHelperUrl(value),
  );
export const isHelperUrl = (url: string): boolean => /^[a-z][\w+.-]*::/iu.test(url);

/** Where `git push <args>` sends to, and what it sends; null when it cannot be told. */
export function readPush(
  state: GitState,
  args: readonly string[],
): Readonly<{ urls: string[]; refs: string[] }> | null {
  if (state.entries.some(({ key, local }) => local && /^url\..*\.(?:push)?insteadof$/u.test(key)))
    return null;
  // Another file could add or change a remote.
  if (state.entries.some(({ key, local }) => local && INCLUDES.test(key))) return null;
  let named: string | undefined;
  let refs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith('--repo=')) named ??= arg.slice('--repo='.length);
    else if (/^(?:--repo|-o|--push-option|--receive-pack|--exec)$/u.test(arg)) {
      if (arg === '--repo') named ??= args[i + 1];
      i++;
    } else if (!arg.startsWith('-')) {
      named = arg;
      refs = args.slice(i + 1).filter((ref) => !ref.startsWith('-'));
      break;
    }
  }
  if (named !== undefined && /[$%`*]/u.test(named)) return null;
  const remotes = remoteNames(state);
  const name =
    named ??
    (state.branch === null ? undefined : last(state, `branch.${state.branch}.pushremote`)) ??
    last(state, 'remote.pushdefault') ??
    (state.branch === null ? undefined : last(state, `branch.${state.branch}.remote`)) ??
    (remotes.length === 1 ? remotes[0]! : 'origin');
  if (remotes.includes(name))
    return {
      urls: remoteUrls(state, name),
      refs:
        refs.length > 0
          ? refs
          : [
              ...values(state, `remote.${name}.push`),
              ...(last(state, `remote.${name}.mirror`) === 'true' ? ['--mirror'] : []),
              ...(last(state, 'push.default') === 'matching' ? ['--all'] : []),
              // The branch it was made from may be the main one.
              ...(/^(?:upstream|tracking)$/u.test(last(state, 'push.default') ?? '')
                ? values(state, `branch.${state.branch}.merge`)
                    .slice(-1)
                    .map((ref) => `HEAD:${ref}`)
                : []),
            ],
    };
  // Not a remote's name: Git takes it as the address itself.
  return named !== undefined && /[/\\:]/u.test(named)
    ? { urls: [rewritten(state, named, true)], refs }
    : null;
}

export const allRemoteUrls = (state: GitState): string[] => [
  ...new Set(remoteNames(state).flatMap((name) => remoteUrls(state, name))),
];

/** Its entries that make these addresses the ones a push goes to. */
export function entriesFor(state: GitState, urls: ReadonlySet<string>): ConfigEntry[] {
  const remotes = remoteNames(state).filter((name) => {
    const own = remoteUrls(state, name);
    return own.length > 0 && own.every((url) => urls.has(url));
  });
  return state.entries.filter(
    ({ key, value }) =>
      (/^branch\..+\.(?:pushremote|remote)$/u.test(key) && remotes.includes(value)) ||
      remotes.some((name) => key === `remote.${name}.url` || key === `remote.${name}.pushurl`),
  );
}

export const withoutUserinfo = (url: string): string =>
  url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/iu, '$1');

/** `owner/repo` of an address, or the last two parts of a path. */
export function repositorySlug(url: string): string {
  return withoutUserinfo(url)
    .replace(/[/\\]+$/u, '')
    .replace(/\.git$/iu, '')
    .split(/[/\\:]+/u)
    .slice(-2)
    .join('/')
    .toLowerCase();
}

const INCLUDES = /^include(?:if\..*)?\.path$/u;
/** Settings that can make Git run a program, trust another host or send somewhere else. */
const RISKY_KEY =
  /^(?:(?:alias|annex|bundle|filter|hook|imap|include|includeif|pager|protocol|sendemail|url)\..+|core\.worktree|init\.templatedir|web\.browser|(?:browser|difftool|man|mergetool)\..+\.path|http\.(?:.*\.)?(?:sslverify|sslcainfo|sslcapath|curloptresolve)|lfs\.(?:.*\.)?(?:url|pushurl|path|args|standalonetransferagent)|submodule\..+\.update|remote\..+\.(?:vcs|receivepack|uploadpack))$|(?:command|cmd|program|helper|editor|pager|driver|clean|smudge|process|textconv|external|difffilter|fsmonitor|askpass|proxy|hook|\.lfs(?:push)?url|\.annex-[\w-]+)$/u;
/** What Git LFS and submodules write, harmless with these values only. */
const HARMLESS_SETTING =
  /^(?:filter\.lfs\.(?:clean=git-lfs clean -- %f|smudge=git-lfs smudge (?:--skip )?-- %f|process=git-lfs filter-process(?: --skip)?|required=true)|submodule\..+\.update=(?:checkout|merge|none|rebase)|protocol\.version=\d)$/u;
export function isHarmlessSetting(key: string, value: string): boolean {
  const name = key.toLowerCase();
  if (HARMLESS_SETTING.test(`${name}=${value}`)) return true;
  // Turned on or off, these name no program of their own.
  if (/^(?:core\.fsmonitor|pager\..+)$/u.test(name) && /^(?:true|false)?$/iu.test(value))
    return true;
  return !RISKY_KEY.test(name) && !/^\s*!/u.test(value);
}

/** The settings, by name, that the repository did not have when the user's Turn began. */
export function newSettings(state: GitState, before: GitState | undefined): string[] {
  const known = new Set([
    ...(before?.entries ?? [])
      .filter(({ local }) => local)
      .map(({ key, value }) => `${key}=${value}`),
    ...(before?.nested ?? []),
  ]);
  return [
    ...state.entries
      // Hooks are compared by what is in them; a destination by where it is.
      .filter(({ key, value, local }) => local && !isHarmlessSetting(key, value))
      .filter(({ key, value }) => !known.has(`${key}=${value}`))
      .map(({ key }) => key),
    ...state.nested.filter((setting) => !known.has(setting)).map(nestedKey),
  ].filter((key, index, all) => all.indexOf(key) === index);
}
/** Of `path:key=value`. */
const nestedKey = (setting: string) =>
  /[\\/]config(?:\.worktree)?:([^=]+)=/u.exec(setting)?.[1] ?? '';

export const hasAlias = (state: GitState, name: string): boolean =>
  values(state, `alias.${name.toLowerCase()}`).length > 0;

const HOOK =
  /^(?:(?:applypatch|commit|prepare-commit)-msg|(?:pre|post)-(?:applypatch|commit|merge-commit|rebase|checkout|merge|push|rewrite|auto-gc|index-change)|reference-transaction|fsmonitor-watchman|sendemail-validate|push-to-checkout)$/u;

function gitHooks(top: string, commonDir: string, entries: readonly ConfigEntry[]): GitHook[] {
  const configured = entries
    .filter(({ key }) => key === 'core.hookspath')
    .at(-1)
    ?.value.replace(/^~(?=[/\\]|$)/u, () => homedir());
  const folder = !configured
    ? join(commonDir, 'hooks')
    : isAbsolute(configured)
      ? configured
      : resolve(top, configured);
  try {
    return readdirSync(folder)
      .filter((name) => HOOK.test(name.replace(/\.exe$/iu, '')))
      .flatMap((name) => [
        { name, path: join(folder, name) },
        // Husky's own folder only calls the file of the same name beside it.
        ...(basename(folder) === '_' ? [{ name, path: join(dirname(folder), name) }] : []),
      ])
      .filter(({ path }) => isFile(path))
      .map((hook) => ({ ...hook, digest: digestOfFile(hook.path) }));
  } catch {
    return [];
  }
}

const digestOfFile = (path: string): string | null => {
  try {
    if (sizeOf(path) > MAX_BYTES) return null;
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
};

/** A hook that was not there, or read otherwise, when the user's Turn began. */
export const hookChanged = (hook: GitHook, before: GitState | undefined): boolean =>
  hook.digest === null ||
  before?.hooks.some(({ name, digest }) => name === hook.name && digest === hook.digest) !== true;

export function programsRunByGit(state: GitState): string[] {
  return [
    ...state.entries
      .filter(({ key, value }) => !isHarmlessSetting(key, value) || key === 'core.hookspath')
      .map(({ key, value, local }) => (local ? `${key}=${value.slice(0, 200)}` : key)),
    ...state.hooks.map(({ name }) => `hook:${name}`),
  ]
    .filter((item, index, all) => all.indexOf(item) === index)
    .slice(0, 40);
}
