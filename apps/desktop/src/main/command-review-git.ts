import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * What `git push` or `gh` would do in a repository, read from its files. Git itself is never started:
 * its own configuration can name programs to run.
 */
type ConfigEntry = Readonly<{ key: string; value: string; local: boolean }>;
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
}>;
/** A hook file and what was in it. */
export type GitHook = Readonly<{ name: string; path: string; digest: string | null }>;
/** The Workspace's repositories, by the folder all their worktrees share, as the user's Turn began. */
export type GitBaseline = ReadonlyMap<string, GitState>;

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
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
    while (/(?:^|[^\\])(?:\\\\)*\\$/u.test(raw) && i + 1 < lines.length)
      raw = raw.slice(0, -1) + lines[++i]!;
    let value = '';
    let quoted = false;
    for (let at = 0; at < raw.length; at++) {
      const c = raw[at]!;
      if (c === '\\') {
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
  const entries = sources.flatMap(([path, local]) =>
    parseGitConfig(readText(path) ?? '').map((entry) => ({ ...entry, local })),
  );
  files.push(...sources.map(([path]) => path), join(gitDir, 'HEAD'), join(gitDir, 'commondir'));
  const branch = /^ref: refs\/heads\/(.+)$/mu.exec(readText(join(gitDir, 'HEAD')) ?? '')?.[1];
  const modules = submoduleConfigs(top, commonDir);
  files.push(...modules);
  return {
    top,
    gitDir,
    commonDir,
    branch: branch?.trim() ?? null,
    entries,
    nested: modules.flatMap((path) =>
      parseGitConfig(readText(path) ?? '')
        .filter(({ key }) => !HARMLESS_KEY.test(key) && key !== 'core.worktree')
        .map(({ key, value }) => `${path}:${key}=${value}`),
    ),
    hooks: gitHooks(top, commonDir, entries),
    files,
  };
}

/** Kept under `.git/modules`, or in the submodule's own folder. */
function submoduleConfigs(top: string, commonDir: string): string[] {
  const found: string[] = [];
  const search = (folder: string, depth: number) => {
    for (const name of folderNames(folder)) {
      const path = join(folder, name);
      if (isFile(join(path, 'HEAD'))) {
        found.push(join(path, 'config'), join(path, 'config.worktree'));
        search(join(path, 'modules'), depth);
      } else if (depth > 0) search(path, depth - 1);
    }
  };
  search(join(commonDir, 'modules'), 4);
  for (const { key, value } of parseGitConfig(readText(join(top, '.gitmodules')) ?? ''))
    if (/^submodule\..+\.path$/u.test(key)) found.push(join(top, value, '.git', 'config'));
  return found.filter(isFile);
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

export function readGitBaseline(roots: readonly string[]): GitBaseline {
  const baseline = new Map<string, GitState>();
  for (const root of roots) {
    // A repository kept in a folder of the Workspace is as much the user's as the Workspace's own.
    for (const folder of [root, ...folderNames(root).map((name) => join(root, name))]) {
      if (folder !== root && !existsSync(join(folder, '.git'))) continue;
      const state = readGitState(folder);
      if (state !== null) baseline.set(state.commonDir, state);
    }
  }
  return baseline;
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
  if (state.entries.some(({ key, local }) => local && /^include(?:if\..*)?\.path$/u.test(key)))
    return null;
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

const PROGRAM_KEY =
  /^(?:core\.(?:sshcommand|fsmonitor|hookspath|pager|editor|askpass|gitproxy)|credential(?:\..*)?\.helper|alias\..+|include(?:if\..*)?\.path|filter\..+\.(?:clean|smudge|process)|gpg(?:\..*)?\.program|diff\.(?:external|.+\.(?:command|textconv))|merge\..+\.driver|sequence\.editor|remote\..+\.(?:vcs|receivepack|proxy)|http\.(?:.*\.)?proxy)$/u;
const programEntries = (state: GitState) =>
  state.entries.filter(
    ({ key, value }) =>
      PROGRAM_KEY.test(key) && !(key === 'core.fsmonitor' && /^(?:true|false)?$/iu.test(value)),
  );

/** Settings of a repository that change neither what runs nor, by themselves, where a push goes. */
const HARMLESS_KEY =
  /^(?:branch\..+|user\.(?:name|email)|remote\..+\.(?:url|pushurl|fetch|gh-resolved|tagopt|prune)|submodule\..+\.(?:url|active)|core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|precomposeunicode|autocrlf|eol|safecrlf|longpaths|quotepath|hookspath)|push\.autosetupremote|pull\.(?:rebase|ff)|fetch\.prune|rebase\.(?:autostash|autosquash)|merge\.conflictstyle|init\.defaultbranch|lfs\.repositoryformatversion|extensions\.(?:worktreeconfig|objectformat|refstorage))$/u;
export const isHarmlessKey = (key: string): boolean => HARMLESS_KEY.test(key.toLowerCase());

/** Whether the repository has a setting it did not have when the user's Turn began. */
export function settingsPlanted(state: GitState, before: GitState | undefined): boolean {
  const own = (of: GitState | undefined) =>
    new Set([
      ...(of?.entries ?? [])
        // Hooks are compared by what is in them; a destination by where it is.
        .filter((entry) => entry.local && !HARMLESS_KEY.test(entry.key))
        .map(({ key, value }) => `${key}=${value}`),
      ...(of?.nested ?? []),
    ]);
  const known = own(before);
  return [...own(state)].some((entry) => !known.has(entry));
}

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
    ...programEntries(state).map(({ key, value, local }) =>
      local ? `${key}=${value.slice(0, 200)}` : key,
    ),
    ...state.hooks.map(({ name }) => `hook:${name}`),
  ]
    .filter((item, index, all) => all.indexOf(item) === index)
    .slice(0, 40);
}
