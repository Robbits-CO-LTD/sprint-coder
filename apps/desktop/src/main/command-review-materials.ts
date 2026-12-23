import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  allRemoteUrls,
  hasAlias,
  hookChanged,
  isHarmlessSetting,
  isHelperUrl,
  newNested,
  newSettings,
  programsRunByGit,
  pushesSubmodules,
  readGitState,
  readPush,
  repositoryHost,
  repositorySlug,
  runsProgramAsRemote,
  stamps,
  withoutUserinfo,
  type GitBaseline,
  type GitRead,
  type GitState,
} from './command-review-git';
import type { RequestNeed, RequestOperation } from './command-review-request';
import { programName, shellDenySegments, wrappers } from './shell-deny-segments';

/** What makes the judgement stricter, whatever the reviewer says. A mark never allows anything. */
export type CommandMark =
  'publish' | 'irreversible' | 'outside_delete' | 'system_setting' | 'credential' | 'opaque';

type CommandReviewTarget = Readonly<{
  executable: string;
  argv: readonly string[];
  /** The line typed into a shell, when the command was given as one. */
  shellLine?: string;
  cwd: string;
  /** What it starts with: Git is asked with the same. */
  env: Readonly<Record<string, string>>;
}>;
export type ReviewScript = Readonly<{ path: string; text: string; truncated: boolean }>;
export type CommandMaterials = Readonly<{
  line: string | null;
  executable: string;
  argv: readonly string[];
  cwd: string;
  marks: readonly CommandMark[];
  /** What the user has to have asked for, for the marks that need it. */
  needs: readonly RequestNeed[];
  scripts: readonly ReviewScript[];
  git: Readonly<{
    pushDestinations: readonly string[];
    /** Destinations that are not the ones the user's Turn began with. */
    changedDestinations: readonly string[];
    runsOtherPrograms: readonly string[];
    /** Names of settings nobody saw before, for which the marks hold `opaque`. */
    newSettings: readonly string[];
    /** `owner/name` of the repositories it makes on GitHub. */
    makes: readonly string[];
    /** Hosts of the destinations the user's Turn began with. */
    knownHosts: readonly string[];
  }> | null;
  /** Changes when the command, a script it runs or the Git configuration does. */
  digest: string;
}>;

const MAX_SCRIPTS = 4;
const MAX_SCRIPT_CHARS = 16 * 1024;
const MAX_SCRIPT_BYTES = 4 * 1024 * 1024;
/** Main waits for the reading. What takes longer, or a longer shell script, counts as unknown. */
const MAX_READ_MS = 800;
const MAX_LINE_CHARS = 32 * 1024;
const MAX_SHELL_CHARS = 128 * 1024;
const MAX_HEREDOCS = 200;
const SCRIPT = /\.(?:[cm]?[jt]s|py|psm?1|bat|cmd|rb|sh)$/iu;
const words = (text: string) => new Set(text.split(' '));
const INTERPRETERS = words(
  'node python python3 py ruby perl php bash sh zsh dash ksh fish powershell pwsh tsx ts-node bun deno cscript wscript source .',
);
const POWERSHELLS = words('powershell pwsh');
const POSIX_SHELLS = words('bash sh zsh dash ksh fish');
const PACKAGE_MANAGERS = words('npm pnpm yarn bun');
const PACKAGE_RUNNERS = words('npx pnpx bunx');
/** Tools whose arguments are files to read or change, never to run. */
const FILE_TOOLS = words('git gh eslint prettier tsc');
const READERS = words(
  'cat type gc get-content more less head tail bat strings xxd od hexdump base64 cp copy copy-item grep egrep rg findstr select-string sls awk sed sort nl tac curl certutil openssl jq diff',
);
/** Tools that only take a file's name, and options that hand one to the program under test. */
const NAMES_FILES = words(
  'ls dir gci get-childitem test test-path touch rm del ri remove-item mkdir echo write-host write-output stat chmod ssh scp sftp ssh-add ssh-keygen git gh',
);
const SECRET_FILE =
  /(?:^|[\\/:=@<])(?:\.e(?:nv)?\*|\.env(?:\.(?!example\b|sample\b|template\b|dist\b)[\w.*-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.pgpass|[._]netrc|\.git-credentials|\.?credentials(?:\.json)?|secrets?\.(?:sh|env|json|ya?ml|toml|ini|txt|ps1)|(?![\w.-]*\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|md|css|html)$)[\w.-]*(?:private[-_]?key|service[-_]?account)[\w.-]*|[\w.-]+\.(?:pem|key|p12|pfx|jks|keystore))$|(?:^|[\\/])\.(?:ssh|aws|gnupg|kube)(?:$|[\\/](?!.*\.pub$))|[\\/]gh[\\/]hosts\.yml$|(?:^|[\\/])\.(?:codex[\\/]auth|docker[\\/]config)\.json$/iu;
/** A secret's variable, or all of them, read by the line itself. Setting one is not reading it. */
const READS_SECRET_VARIABLE =
  /\$[Ee][Nn][Vv]:\w*(?:[Kk][Ee][Yy]|[Tt][Oo][Kk][Ee][Nn]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww]|CREDENTIAL)\w*(?!\w|\s*=(?!=))|(?:^|[\s"'=@(:{])\$\{?[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*\b|GetEnvironmentVariables?\(|\bprocess\.env\b(?!\s*[.[])|\bos\.environ\b(?!\s*[.[])/u;
/** Text piped into, or decoded for, something that runs it. */
const PIPED_INTO_SHELL =
  /\|\s*(?:sudo\s+)?(?:[^\s|;&"']*[\\/])?(?:(?:sh|bash|zsh|dash|ksh|fish)(?:\.exe)?(?:\s+-(?![a-z]*c\b)[\w-]+)*(?:\s+-|\s+\/dev\/stdin)?|(?:python[\d.]*|node|perl|ruby|php)(?:\.exe)?(?:\s+-(?:[uBEIsS]+|-(?!eval|print)[\w-]+))*(?:\s+-)?|(?:pwsh|powershell|cmd|iex|invoke-expression)(?:\.exe)?(?:\s+-(?:nop\w*|noni\w*|nol\w*))*(?:\s+(?:-Command\s+)?-)?)\s*(?=$|["'|;&\n)}])/iu;
const RUNS_BUILT_TEXT =
  /(?:^|[\s;&|({"'])(?:iex|invoke-expression)\b|\[scriptblock\]::create|[-/–—―]e(?:nc?|ncoded?c?[a-z]*)?\s+["']?[A-Za-z0-9+/=]{16,}|(?:^|[\s;&|({])(?:bash|sh|zsh|source|\.)\s+<\(/iu;
/** The same on the reviewed line, where nothing else would show what runs. */
const LINE_RUNS_BUILT_TEXT =
  /\b(?:eval|exec|Function)\s*\(\s*(?:atob|Buffer\.from|__import__|[\w.]*b64decode)|Diagnostics\.Process\]|WScript\.Shell|InvokeScript|\[powershell\]::Create|Reflection\.Assembly|(?:^|[\s;&|({])(?:Set-Alias|New-Alias|sal|nal|Add-Type|mshta|regsvr32|wmic|Invoke-CimMethod|osascript)\s|(?:^|[\s;&|({])alias\s+[\w.-]+=|(?:^|[\s;&|"'({])git(?:\.exe)?["']?\s+[$%@!({]|(?:^|[\s;&|({])[\w./\\-]*[*?][\w./\\*?-]*\s+(?:push|publish)\b/iu;
/** The program is given, and what it does comes from elsewhere. */
const XARGS_ALONE =
  /(?:^|[\s|;&({])xargs(?:\s+-\S+(?:\s+(?!(?:git|gh|npm|npx|(?:ba|da|z)?sh|pwsh|powershell|cmd|sudo|env)\b)[^\s;&|-]\S*)?)*\s+(?:(?:sudo|env)\s+)*(?:git|gh|npm|npx|(?:ba|da|z)?sh|pwsh|powershell|cmd|sudo|env)(?:\.exe)?(?:\s+-c(?:\s+["']?\{\}["']?)?)?\s*(?=$|[;&|<\n)}])/iu;
/** Variables that make an ordinary program load or start something else. */
const SETS_LOADER =
  /(?:^|[\s;&|"'({])(?:\$env:)?(?:GIT_(?!PAGER\b|EDITOR\b|TERMINAL_PROMPT\b|AUTHOR_|COMMITTER_|TRACE|OPTIONAL_LOCKS\b)\w+|LD_\w+|DYLD_\w+|BASH_ENV|ENV|PROMPT_COMMAND|PERL5OPT|RUBYOPT|PYTHONSTARTUP|PATHEXT|ComSpec|npm_config_(?:script_shell|node_options|git|globalconfig|userconfig))\s*=(?!=)/iu;
/** Set to one of these they are ordinary; to anything else, a program of someone's choosing. */
const SETS_PROGRAM =
  /(?:^|[\s;&|"'({])(?:\$env:)?(?:GIT_PAGER|GIT_EDITOR|EDITOR|VISUAL|PAGER)\s*=\s*(?!["']?(?:cat|true|:|less|more|vim?|nano|code(?: --wait)?|notepad)?["']?(?:[\s;&|]|$))/u;
/** Variables that send `gh` to another repository or host. */
const REDIRECTS_GH = /\bGH_(?:REPO|HOST)\b/iu;
/** The same variables, and others that make a program load something, set as items of PowerShell. */
const SETS_ENV_ITEM =
  /\b(?:set-item|si|new-item|ni|set-content|sc|add-content|ac|copy-item|cpi|rename-item|rni)\b[^\n;|&]{0,200}?\benv:[\\/]?(?:GIT_|LD_|DYLD_|BASH_ENV|NODE_OPTIONS|PATH\b|PATHEXT|PERL5OPT|RUBYOPT|PYTHON|EDITOR|VISUAL|PAGER|npm_config_)/iu;
const SETS_NODE_OPTIONS =
  /\bNODE_OPTIONS\s*=(?!=)[^;&|]*(?:-r\b|require|import|loader|\$(?!env:NODE_OPTIONS))/iu;
const SETS_PATH = /(?:^|[\s;&|"'({])(?:\$env:)?PATH\s*\+?=(?!=)\s*("[^"]*"|'[^']*'|[^\s;&|]*)/giu;
/** `$x = 'text'` in PowerShell, without a command to run inside. */
const ASSIGNS_TEXT =
  /(?:^|[\n;{(])[^\S\n]*(?:\[[\w.]+\])?\$[\w:{}]+[^\S\n]*\+?=[^\S\n]*(?:'([^'\n]*)'|"([^"`(\n]*)")[^\S\n]*(?=$|[\r\n;})])/gu;
/** `& $tool` or `. $file` in PowerShell: the name is only known while it runs. */
const RUNS_NAMED_BY_VARIABLE = /(?:^|[;|({=\n])[^\S\n]*[&.]\s*[$(]/u;
/** A variable alone, but for those that are only looked at. */
const NAMES_VARIABLE = /^\$(?!(?:PSVersionTable|PROFILE|HOST|HOME|PWD|env:PATH)$)(?:env:)?\w+$/iu;
const CODE_SENDS =
  /["']?\bmethod\b["']?\s*[:=]\s*["'`](?:POST|PUT|PATCH|DELETE)|\b(?:requests|axios|httpx|http|session|got)\.(?:post|put|patch|delete)\s*\(|\brequests\.request\s*\(\s*["'](?!GET)|-Method[\s:]+["']?(?:Post|Put|Patch|Delete)\b|\.(?:Upload(?:String|File|Data|Values)\w*|(?:Post|Put|Patch|Send|Delete)Async)\s*\(|Net\.Sockets|\/dev\/(?:tcp|udp)\//giu;
const CODE_DELETES =
  /\b(?:rmtree|rimraf(?:\.sync)?|rm_rf|rm_r|removeSync|emptyDirSync|rmSync|rmdirSync|rm|unlink(?:Sync)?|(?<=\b(?:os|fs|fse)\.|fs-extra["']\)\.)remove)\s*\(\s*([^,)]*)/gu;
const DROPS_DATA = /\bDROP\s+(?:TABLE|DATABASE|SCHEMA)\b|\bTRUNCATE\s+TABLE\b/iu;
/** In a line or an SQL file; a program's own source may well delete rows. */
const DELETES_DATA = /\bDELETE\s+FROM\b|\bDROP\s+COLUMN\b|\bFLUSH(?:ALL|DB)\b|\bdropDatabase\b/iu;
/** PostgreSQL needs no `TABLE` after it; elsewhere the word is an ordinary one. */
const TRUNCATES = /^[^\S\r\n]*TRUNCATE\s+["`\w]/imu;
const deletesData = (text: string): boolean =>
  DELETES_DATA.test(text) ||
  text
    .split('\n')
    .some(
      (line) =>
        /\bTRUNCATE\s+["'`]?\w/iu.test(line) && /\b(?:psql|mysql|mariadb|sqlcmd)\b/iu.test(line),
    );
/** What a command read, or a secret's variable, put into an address. */
const SENDS_IN_ADDRESS = /\$\(|\$env:|[$%]\{?\w*(?:token|key|secret|pass|cred)/iu;
const PERSISTS_SETTING =
  /\[(?:System\.)?Environment\]::SetEnvironmentVariable\([^)]*(?:User|Machine)\b|-v(?:erb)?\s+["']?RunAs\b|Win32\.Registry/iu;
/** Files that decide what later programs, or the next sign-in, do. */
const SETTING_FILE =
  /\$PROFILE\b|(?:^|[\\/])(?:\.(?:bashrc|zshrc|zshenv|profile|bash_profile|zprofile|gitconfig|npmrc)|[\w.]*profile\.ps1)$|Start Menu[\\/]Programs[\\/]Startup|[\\/]Launch(?:Agents|Daemons)(?:[\\/]|$)|^[\\/]etc[\\/]/iu;
/** `> file`, but not `2>&1`, `=>` or `->`. */
const REDIRECTS = /(?<![<>&=\-|])\d?>{1,2}\s*("[^"]+"|'[^']+'|[^\s;&|()<>"']+)/gu;
const LOOPBACK =
  /^(?:localhost|[\w-]+\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal)$/iu;
/** Programs that run the command in their own arguments, besides those `shell-deny-segments` knows. */
const RUNNERS = words(
  'start-process saps wsl conhost cross-env cross-env-shell dotenv dotenvx setsid stdbuf caffeinate arch flock strace parallel uvx volta conda mise script ssh-agent gsudo concurrently shx coproc trap forfiles',
);
/** Programs whose arguments say what they do; `powershell git push` runs one, too. */
const RUNS_COMMANDS =
  /^(?:git|gh|npm|npx|pnpm|yarn|curl|docker|node|python3?|rm|ri|del|rd|rmdir|remove-item|cmd|bash|sh)$/u;
const RUN_SCRIPTS = words('run-s run-p npm-run-all');
/** Where `release` or `push` as a word is a folder, a filter or a text. */
const QUIET = words(
  'echo printf ls dir mkdir md test which where rm del rd rmdir ri mv move ren tar zip unzip 7z start touch chmod ln find watch vitest jest pytest mocha ava playwright cmake msbuild xcodebuild ctest ninja tsc eslint prettier go flutter swift code open explorer taskkill',
);

/** Each may show another folder in which the command uses Git. */
const MAX_ROUNDS = 3;

/** The command as the reviewer reads it, and everything Main itself can tell about it. */
export async function readCommandMaterials(
  target: CommandReviewTarget,
  roots: readonly string[],
  baseline: GitBaseline | undefined,
): Promise<
  CommandMaterials &
    Readonly<{
      /** Whether all of it still reads the same. Git is not asked again, only what it read. */
      isCurrent(): boolean;
    }>
> {
  const states = new Map<string, GitRead>();
  const unique = randomUUID();
  const reader = () => new MaterialReader(target, roots, baseline, states, unique);
  for (let round = 0; ; round++) {
    const current = reader();
    const materials = current.read();
    if (current.missing.size === 0 || round === MAX_ROUNDS)
      return { ...materials, isCurrent: () => reader().read().digest === materials.digest };
    await Promise.all(
      [...current.missing].map(async (folder) => {
        const read = await readGitState(folder, target.env);
        states.set(folder, read);
        if (read?.state) await baseline?.prepare?.(read.state);
      }),
    );
  }
}

type Source = 'line' | 'script';
type Shell = boolean | 'cmd';

class MaterialReader {
  private readonly marks = new Set<CommandMark>();
  private readonly files = new Map<string, string>();
  private readonly found: { path: string; text: string }[] = [];
  private readonly seen = new Set<string>();
  private readonly repositories = new Map<string, GitState>();
  private readonly destinations = new Set<string>();
  private readonly changed = new Set<string>();
  private readonly realRoots: readonly string[];
  private usesGit = false;
  private hidden = false;
  private readonly asks = new Map<string, RequestNeed>();
  /** Files the line itself writes, and hooks nobody saw before: both have to be told apart below. */
  private readonly writes = new Set<string>();
  private readonly newHooks = new Set<string>();
  /** Branches the line itself moves to. */
  private readonly switched: string[] = [];
  /** Folders whose Git settings nobody has read yet. */
  readonly missing = new Set<string>();
  private readonly entered = new Map<string, GitState | null>();
  /** Git could not tell, or its settings changed since: not to be taken for the same command. */
  private unsettled = false;
  /** Variables of `PLACE_NAMES` the command may set. */
  private readonly touched = new Set<string>();
  private readsGit = false;
  private readonly makes = new Set<string>();
  private readonly knownHosts = new Set<string>();
  /** The settings of each repository that are not the user's. */
  private readonly planted = new Map<GitState, readonly string[]>();
  /** Whether the line itself changes where a push goes, and where one that names no place goes. */
  private movesRemotes = false;
  private movesBranch = false;
  /** How often something was found that sends. */
  private sendings = 0;
  private redirectsGh = false;
  /** Whether a GraphQL mutation is written anywhere: a query may stand in a variable. */
  private mutates = false;
  private depth = 0;
  private readonly deadline = performance.now() + MAX_READ_MS;

  constructor(
    private readonly target: CommandReviewTarget,
    roots: readonly string[],
    private readonly baseline: GitBaseline | undefined,
    private readonly states: ReadonlyMap<string, GitRead>,
    private readonly unique: string,
  ) {
    this.realRoots = roots.map(realPath);
  }

  read(): CommandMaterials {
    const { executable, argv, cwd } = this.target;
    const program = programName(executable);
    if ((this.target.shellLine ?? argv.join(' ')).length > MAX_LINE_CHARS) this.marks.add('opaque');
    else if (this.target.shellLine !== undefined)
      this.readShell(
        withNamedFolder(
          withoutMessages(this.target.shellLine)
            .replace(PRINTS_FOLDER, '$PWD')
            .replace(PRINTS_TOP, () => TOP),
        ),
        POWERSHELLS.has(program) || (process.platform === 'win32' && !POSIX_SHELLS.has(program)),
        [cwd],
        'line',
      );
    else {
      const quoted = [executable, ...argv].map((word) => `'${word.replaceAll("'", "'\\''")}'`);
      this.readShell(quoted.join(' '), false, [cwd], 'line');
      this.readText(argv.join(' '), 'line');
      this.readPipes(argv.join(' '));
    }
    const scripts: ReviewScript[] = [];
    let room = MAX_SCRIPT_CHARS;
    for (const { path, text } of this.found.slice(0, MAX_SCRIPTS)) {
      scripts.push({ path, text: text.slice(0, room), truncated: text.length > room });
      room -= Math.min(room, text.length);
    }
    const tail = scripts.at(-1);
    if (tail && (this.found.length > MAX_SCRIPTS || this.hidden))
      scripts[scripts.length - 1] = { ...tail, truncated: true };
    // The hook the user has not seen has to be shown whole; the line may not write what it runs.
    if (
      [...this.newHooks].some(
        (path) =>
          !scripts.some(
            (script) => script.path.split(', ').includes(this.shown(path)) && !script.truncated,
          ),
      ) ||
      [...this.files.keys()].some((path) => this.writes.has(folded(path)))
    )
      this.marks.add('opaque');
    if (
      this.missing.size > 0 ||
      (this.readsGit && [...this.touched].some((name) => !/^(?:PWD|TMPDIR|TE?MP)$/u.test(name)))
    )
      this.marks.add('opaque');
    const git = this.usesGit
      ? {
          pushDestinations: [...this.destinations],
          changedDestinations: [...this.changed],
          runsOtherPrograms: [
            ...new Set([...this.repositories.values()].flatMap((state) => programsRunByGit(state))),
          ],
          newSettings: [...new Set([...this.planted.values()].flat())],
          makes: [...this.makes],
          knownHosts: [...this.knownHosts],
        }
      : null;
    const marks = [...this.marks].sort();
    return {
      line: this.target.shellLine ?? null,
      executable,
      argv: [...argv],
      cwd,
      marks,
      needs: [...this.asks.values()],
      scripts,
      git,
      digest: sha256(
        JSON.stringify({
          target: { ...this.target, env: undefined },
          unsettled: this.unsettled ? this.unique : undefined,
          marks,
          scripts,
          git,
          files: [...this.files].sort(([left], [right]) => (left < right ? -1 : 1)),
        }),
      ),
    };
  }

  /** The file's text, or null when it is missing, too large or not text. Its bytes are digested. */
  private load(path: string): string | null {
    try {
      const stats = statSync(path, { bigint: true });
      if (!stats.isFile()) return null;
      if (stats.size > MAX_SCRIPT_BYTES) {
        this.files.set(path, `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`);
        return null;
      }
      const bytes = readFileSync(path);
      this.files.set(path, sha256(bytes));
      return bytes.includes(0) && !(bytes[0] === 0xff && bytes[1] === 0xfe)
        ? null
        : bytes.toString(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8');
    } catch {
      this.files.set(path, 'missing');
      return null;
    }
  }

  /** Too much to read while Main waits: what is left counts as unknown. */
  private overtime(): boolean {
    if (performance.now() < this.deadline) return false;
    this.hidden = true;
    this.marks.add('opaque');
    return true;
  }

  private inside(path: string): boolean {
    const real = realPath(path);
    return this.realRoots.some((root) => isAtOrBelow(root, real));
  }

  private mark(mark: CommandMark, need: RequestNeed): void {
    this.marks.add(mark);
    this.asks.set(JSON.stringify(need), need);
  }

  private publish(operation: RequestOperation, more: Omit<RequestNeed, 'operation'> = {}): void {
    this.sendings++;
    this.mark('publish', { operation, ...more });
  }

  /** Sends to a host the user has to have named; a script's hosts are read by the reviewer. */
  private sends(hosts: readonly string[], source: Source): void {
    const outside = hosts.filter((host) => !LOOPBACK.test(host));
    if (hosts.length > 0 && outside.length === 0) return;
    if (source === 'script') this.publish('outgoing');
    else
      for (const host of outside.length > 0 ? outside : ['(unknown)'])
        this.publish('send', { target: host, named: true });
  }

  private setting(): void {
    this.mark('system_setting', { operation: 'setting' });
  }

  private destroy(mark: 'irreversible' | 'outside_delete' = 'irreversible'): void {
    this.mark(mark, { operation: 'delete' });
  }

  private credential(): void {
    this.mark('credential', { operation: 'credential' });
  }

  private readText(text: string, source: Source): void {
    if (this.overtime()) return;
    if (RUNS_BUILT_TEXT.test(text)) this.marks.add('opaque');
    this.redirectsGh ||= REDIRECTS_GH.test(text);
    this.mutates ||= /\bmutation\b/u.test(text);
    for (const match of text.matchAll(CODE_SENDS)) {
      if (this.overtime()) return;
      const near = text.slice(Math.max(0, match.index - 200), match.index + match[0].length + 200);
      const hosts = hostsIn(near);
      // `client.post('/items')` goes wherever the program under test listens.
      if (hosts.length === 0 && source === 'script' && /\(\s*["'`]\/(?!\/)/u.test(near)) continue;
      this.sends(hosts, source);
    }
    for (const [address] of text.matchAll(/https?:\/\/[^\s"']+/giu)) {
      if (this.overtime()) return;
      // In a program's source the second one is the end of the text.
      if (SENDS_IN_ADDRESS.test(address) || (source === 'line' && /`\w/u.test(address)))
        this.sends(hostsIn(address), source);
    }
    if (DROPS_DATA.test(text) || (source === 'line' && deletesData(text))) this.destroy();
    if (PERSISTS_SETTING.test(text)) this.setting();
    if (source === 'script') return;
    if (
      LINE_RUNS_BUILT_TEXT.test(text) ||
      XARGS_ALONE.test(text) ||
      SETS_LOADER.test(text) ||
      SETS_PROGRAM.test(text) ||
      SETS_NODE_OPTIONS.test(text) ||
      SETS_ENV_ITEM.test(text) ||
      [...text.matchAll(SETS_PATH)].some(([, value]) => this.pathFromHere(value!))
    )
      this.marks.add('opaque');
    if (READS_SECRET_VARIABLE.test(text)) this.credential();
    for (const [, path] of text.matchAll(/(?<![<\d])<\s*["']?([^\s<>;&|"'()]+)/gu)) {
      if (SECRET_FILE.test(path!)) this.credential();
      if (/\.sql$/iu.test(path!)) this.readSql(path!, [this.target.cwd]);
    }
    if (/\bIO\.(?:File|Directory)\]::(?:Delete|Move)|\.Delete\(/iu.test(text))
      this.destroy('outside_delete');
  }

  /** A folder of the Workspace, or an unknown one, put where programs are looked up. */
  private pathFromHere(value: string): boolean {
    return value
      .replace(/^["']|["']$/gu, '')
      .split(/;|:(?![\\/])/u)
      .map((part) => this.known(part.replace(/\$env:PATH\b|\$\{?PATH\}?|%PATH%/giu, '')))
      .some((part) => part !== '' && (undecided(part) || !isAbsolute(part) || this.inside(part)));
  }

  private known(path: string, temp?: string): string {
    return withKnownFolders(path, this.touched, temp);
  }

  /** Notes the variables this may set that decide where Git and the paths of the line look. */
  private readNames(text: string): void {
    const left = text.replace(/["'\\^`]/gu, '').replace(READS_VARIABLE, ' ');
    if (SETS_BY_NAME.test(left))
      for (const [name] of left.matchAll(PLACE_NAME)) this.touched.add(name);
    for (const [, name] of left.matchAll(SETS_PLACE)) this.touched.add(name!.toUpperCase());
    if (SETS_UNKNOWN_NAME.test(text)) this.touched.add('?');
  }

  private readPipes(text: string): void {
    if (PIPED_INTO_SHELL.test(text)) this.marks.add('opaque');
  }

  private readShell(text: string, shell: Shell, from: readonly string[], source: Source): void {
    if (text.length > MAX_SHELL_CHARS || text.split('<<').length > MAX_HEREDOCS) {
      this.marks.add('opaque');
      return;
    }
    if (this.overtime()) return;
    this.readNames(text);
    this.readText(text, source);
    this.readPipes(text);
    if (source === 'line' && shell === true && RUNS_NAMED_BY_VARIABLE.test(text))
      this.marks.add('opaque');
    let cwds: readonly string[] | null = from;
    // cmd takes `cd=ev` for `cd ev`.
    if (/(?<![\w-])(?:cd|chdir|pushd)=/iu.test(text)) cwds = null;
    /** Every folder the line has been in: `popd` goes back to one of them. */
    let been = cwds;
    // One folder too many to follow may be the one that counts.
    const either = (some: readonly string[], more: readonly string[]) => {
      const all = [...new Set([...some, ...more])];
      return all.length > 8 ? null : all;
    };
    const go = (to: string | undefined, surely: boolean) => {
      const next = to === undefined ? null : this.foldersFrom(cwds, to);
      if (next === null || (cwds === null && !surely)) cwds = null;
      else cwds = surely && next.every(isFolder) ? next : either(cwds ?? [], next);
      been = been === null || cwds === null ? null : either(been, cwds);
    };
    const segments = shellDenySegments(text, shell);
    const names = segments.map((words) => nameOf(words[0] ?? ''));
    const editsGit = segments.some((segment, i) => {
      if (names[i] !== 'git') return false;
      const { sub, args } = gitCall(segment);
      return sub === 'clone' || changesRemotes(sub, args);
    });
    // Only of a line that runs once from its first word to its last does the order tell anything.
    const steps = stepsOf(text, shell);
    if (steps === null) for (const segment of segments) this.movesBranch ||= movesBranch(segment);
    // A value put into a variable runs nothing: `$env:API='http://localhost:3000'`.
    const bare = shell === true ? withoutPowerShellTexts(text) : '';
    const assigned =
      !/@['"]|"[^"\n]*\$\([^)"\n]*["']|[‘’‚‛“”„]/u.test(bare) &&
      /^(?:[^'"]|'[^'\n]*'|"[^"\n]*")*$/u.test(bare)
        ? [...bare.matchAll(ASSIGNS_TEXT)].map(([, one, two]) => one ?? two!)
        : [];
    // In PowerShell `$x` alone only prints; elsewhere it is what runs.
    const variables = shell !== true || names.some((name) => POSIX_SHELLS.has(name));
    if (source === 'line')
      for (const [, path] of text.matchAll(REDIRECTS))
        if (!this.overtime()) this.readWrite(path!, cwds);
    let wrapper: readonly string[] = [];
    let wrapped = false;
    // A block stands before the command it is given to.
    segments.forEach((segment, i) => {
      if (/^start-(?:thread)?job$/u.test(names[i]!)) {
        const elsewhere = startFolder(names[i]!, segment);
        if (elsewhere !== undefined) go(elsewhere, false);
      }
    });
    segments.forEach((listed, index) => {
      if (this.overtime()) return;
      let segment = listed;
      const name = names[index]!;
      if (segment.length === 1 && assigned.includes(segment[0]!))
        return void assigned.splice(assigned.indexOf(segment[0]!), 1);
      // After `sudo`, `find` and the like, every later word is listed as a possible command.
      const at = wrapper.length - segment.length;
      if (at > 0 && segment.every((word, i) => word === wrapper[at + i])) {
        const outer = nameOf(wrapper[0]!);
        // What follows `-Command` is listed as the line it is, unless it is a line of plain words.
        if (POWERSHELLS.has(outer) && !RUNS_COMMANDS.test(name)) return;
        if (outer === 'find' && !/^-(?:exec|execdir|ok|okdir)$/u.test(wrapper[at - 1]!)) return;
        const guess = wrapped || /^(?:-|\d|[\w]+=)/u.test(segment[0]!);
        if (!guess) wrapped = true;
        // Read with `find` itself, which knows where it looks.
        if (outer === 'find' && !segment[0]!.includes('{}'))
          segment = segment.filter((word) => !word.includes('{}'));
        // `command cd x` moves the line; `env cd x` does not.
        if (CHANGES_FOLDER.test(name)) return go(folderIn(segment), false);
        const sent = this.sendings;
        this.readCommand(segment, cwds, guess ? 'script' : source);
        // Where to, and what else, comes from what is piped in.
        if (outer === 'xargs' && (this.sendings > sent || isBareGit(segment)))
          this.marks.add('opaque');
        return;
      }
      // Another folder, or other variables than Git was asked with.
      if (name === 'env' && segment[1]?.startsWith('-')) this.touched.add('?');
      if (wrappers.has(name)) {
        wrapper = segment;
        wrapped = false;
      }
      // Back to where it was.
      if (/^(?:popd|pop-location)$/u.test(name) || (name === 'cd' && segment[1] === '-'))
        return void (cwds = been);
      if (CHANGES_FOLDER.test(name)) {
        const to = folderIn(segment);
        if (to !== undefined && REGISTRY.test(to)) this.setting();
        return go(to, steps?.has(segment.join(' ')) === true);
      }
      // `cd..` and `cd\` of PowerShell and cmd.
      if (/^(?:cd|chdir)[.\\/=,]/iu.test(segment[0]!)) return go(undefined, false);
      if (shell === true && name === 'start' && segment.some((word) => /\s/u.test(word)))
        this.readRunner('start-process', segment.slice(1), cwds, source);
      // The program it starts, listed on its own below, works there.
      const elsewhere = startFolder(name, segment);
      if (elsewhere !== undefined) go(elsewhere, false);
      if (source === 'line' && segment[0]!.includes('{}')) this.marks.add('opaque');
      if (source === 'line' && /^[$%]/u.test(segment[0]!))
        if (variables ? !/^\$\w+[.:[+-]/u.test(segment[0]!) : /^%.+%$/u.test(segment[0]!))
          this.marks.add('opaque');
      this.readCommand(segment, cwds, source, editsGit);
    });
  }

  /** Where a path leads from each of the folders; null when only the shell can tell. */
  private foldersFrom(from: readonly string[] | null, path: string): string[] | null {
    const word = this.known(path);
    if (word === TOP || word.startsWith(`${TOP}/`)) {
      const tops = from?.map((folder) => this.stateOf(folder)?.top);
      return tops === undefined || tops.includes(undefined)
        ? null
        : tops.map((top) => join(top!, word.slice(TOP.length)));
    }
    const native = nativePath(word);
    if (undecided(word) || (from === null && !isAbsolute(native))) return null;
    return [...new Set((from ?? ['.']).map((folder) => resolve(folder, native)))];
  }

  /** A command found inside another one's arguments. */
  private readInner(text: string, cwds: readonly string[] | null, source: Source): void {
    if (this.depth >= 4) return void this.marks.add('opaque');
    this.depth++;
    this.readShell(text, false, cwds ?? [], source);
    this.depth--;
  }

  private readCommand(
    segment: readonly string[],
    cwds: readonly string[] | null,
    source: Source,
    unsureGit = false,
  ): void {
    const word = segment[0]!;
    const args = segment.slice(1);
    const name = nameOf(word);
    if (name === 'corepack' && args.length > 0)
      return this.readCommand(args, cwds, source, unsureGit);
    // `cmd /c $x`: what runs stands in the variable.
    if (source === 'line' && (name === 'cmd' || POWERSHELLS.has(name))) {
      const first = args.find(
        (arg, i) => !/^[-/]/u.test(arg) && !/^-[ew]/iu.test(args[i - 1] ?? ''),
      );
      if (NAMES_VARIABLE.test(first ?? '')) this.marks.add('opaque');
    }
    if (RUNNERS.has(name)) return this.readRunner(name, args, cwds, source);
    if (RUN_SCRIPTS.has(name)) {
      for (const script of args)
        if (!script.startsWith('-')) this.readPackageManager('npm', ['run', script], cwds, source);
      return;
    }
    this.readRemote(name, args, source);
    this.readSystem(name, word, args);
    this.readCredential(name, word, args, source);
    this.readDelete(name, args, cwds, source);
    if (source === 'line') this.readWriter(name, args, cwds);
    if (/^(?:g?make|just|turbo|lerna|nx)$/u.test(name) && cwds === null) this.marks.add('opaque');
    if (/^(?:g?make|just)$/u.test(name)) return this.readMake(args, cwds, name === 'just');
    if (name === 'task') this.showTasks(cwds, source);
    if (/^(?:turbo|lerna|nx)$/u.test(name))
      for (const cwd of cwds ?? [])
        for (const at of [cwd, ...workspaceFolders(cwd, '*', () => this.overtime())])
          this.readScripts(
            at,
            args.flatMap((arg) => (arg.startsWith('-') ? [] : arg.split(/[,:#]/u))),
            false,
          );
    if (/^(?:psql|mysql|mariadb|sqlite3|sqlcmd)$/u.test(name))
      args.forEach((arg, i) => {
        const file = /^(?:-f|-i|--file)$/u.test(arg)
          ? args[i + 1]
          : /^--file=(.+)$/u.exec(arg)?.[1];
        if (file !== undefined) this.readSql(file, cwds);
      });
    if (/^docker(?:-compose)?$/u.test(name)) this.showCompose(args, cwds);
    if (/^(?:import-module|ipmo)$/u.test(name))
      for (const arg of args)
        if (SCRIPT.test(arg) || /[\\/]/u.test(arg)) this.readProgram(arg, cwds, source);
    // One of the Workspace's own that only bears the name.
    if (
      /[\\/]/u.test(word) &&
      (/^(?:git|gh|node)$/u.test(name) || PACKAGE_MANAGERS.has(name)) &&
      !/^\$env:ProgramFiles\b/iu.test(word)
    )
      this.readProgram(word, cwds, source);
    if (name === 'git') return this.readGit(segment, cwds, source, unsureGit);
    if (name === 'gh') return this.readGh(args, cwds, source, unsureGit);
    const call = args.findIndex((arg) => /^(?:-c|--call)$/u.test(arg));
    if (
      (PACKAGE_RUNNERS.has(name) || (name === 'npm' && /^(?:exec|x)$/u.test(args[0]!))) &&
      call >= 0
    )
      return this.readInner(args[call + 1] ?? '$x', cwds, source);
    if (PACKAGE_MANAGERS.has(name) && this.readPackageManager(name, args, cwds, source)) return;
    if (PACKAGE_RUNNERS.has(name)) {
      const at = args.findIndex((arg) => !arg.startsWith('-'));
      if (at >= 0) this.readCommand(withoutVersion(args.slice(at)), cwds, source, unsureGit);
      return;
    }
    this.readFiles(name, word, args, cwds, source);
  }

  /** `setsid git push`, `Start-Process git -ArgumentList push`, `concurrently "npm publish"`. */
  private readRunner(
    name: string,
    args: readonly string[],
    cwds: readonly string[] | null,
    source: Source,
  ): void {
    const starts = /^(?:start-process|saps)$/u.test(name);
    if (starts && args.some((arg) => /^https?:\/\//iu.test(arg))) return;
    if (starts && args.some((arg) => /^["']?runas$/iu.test(arg))) this.setting();
    if (name === 'gsudo') this.setting();
    // They read a file of variables first.
    if (name.startsWith('dotenv')) this.touched.add('?');
    const sent = this.sendings;
    if (starts) {
      const elsewhere = startFolder(name, [name, ...args]);
      if (elsewhere !== undefined) cwds = this.foldersFrom(cwds, elsewhere);
    }
    const inner = starts
      ? args
          .filter(
            (arg, i) =>
              !START_SWITCH.test(arg) &&
              !START_VALUE.test(arg) &&
              !/^-[^:]*$/u.test(START_VALUE.exec(args[i - 1] ?? '')?.[0] ?? ''),
          )
          .flatMap((arg) => (/[\\/]/u.test(arg) ? [arg] : arg.split(/[,\s]+/u)))
      : [...args];
    const texts = inner.filter((arg) => /\s/u.test(arg));
    for (const text of starts ? [] : texts) this.readInner(text, cwds, source);
    const first = inner.findIndex((arg) => /^[^-/]/u.test(arg) && !/^\w+=/u.test(arg));
    if (first < 0) return;
    const quoted = (list: readonly string[]) =>
      list.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(' ');
    // Its own options may take values, so every later program known by name may be the one it runs.
    inner.forEach((arg, i) => {
      if ((/\s/u.test(arg) && !starts) || this.overtime()) return;
      const known = RUNS_COMMANDS.test(nameOf(arg)) || POWERSHELLS.has(nameOf(arg));
      if (i === first || (i > first && known))
        this.readInner(quoted(inner.slice(i)), cwds, i === first ? source : 'script');
    });
    // As with `xargs`.
    if (name === 'parallel' && this.sendings > sent) this.marks.add('opaque');
  }

  /** `words` is false for text found in a program's source, where a name may be anything. */
  private readRemote(name: string, args: readonly string[], source: Source, words = true): void {
    const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
    const plain = args.filter((arg) => !arg.startsWith('-'));
    const [sub = '', action = ''] = plain.map((arg) => arg.toLowerCase());
    const tool = name.replace(/-(?:cli|tools)$/u, '');
    const publish = () => this.publish('publish');
    const deploy = () => this.publish('deploy');
    const destroy = () => {
      this.marks.add('publish');
      this.destroy();
    };
    // Once out, a version does not come back.
    const publishVersion = () => {
      publish();
      this.marks.add('irreversible');
    };
    if (/^(?:ssh|sftp|ftp|lftp|nc|ncat|telnet|plink)$/u.test(name)) {
      const at = args.findIndex(
        (arg, i) => !arg.startsWith('-') && !/^-[bcDEeFIiJLlmOopQRSWw]$/u.test(args[i - 1] ?? ''),
      );
      this.sends(at < 0 ? [] : [args[at]!.replace(/^[^@]*@/u, '')], source);
    } else if (/^(?:sendmail|mail|mutt|send-mailmessage|rclone|azcopy)$/u.test(name))
      this.sends([], source);
    else if (/^(?:scp|pscp|rsync)$/u.test(name)) {
      const hosts = args.flatMap((arg) => {
        const host =
          /^rsync:\/\/([^/:]+)/iu.exec(arg) ?? /^(?:[^@\\/:]+@)?([^\\/:]{2,}):/u.exec(arg);
        return host ? [host[1]!] : [];
      });
      if (hosts.length > 0) this.sends(hosts, source);
    } else if (
      /^(?:docker(?:-compose)?|podman|nerdctl|buildah|oras|helm|gem|conan|dotnet|nuget)$/u.test(
        name,
      )
    ) {
      if (sub === 'push' || has(/^push$/u) || has(/^--push$|type=registry/u)) this.publish('image');
      if (name === 'helm' && /^(?:install|upgrade|rollback)$/u.test(sub)) deploy();
      if (name === 'helm' && /^(?:uninstall|delete)$/u.test(sub)) destroy();
      if (
        /^(?:docker|podman|nerdctl)/u.test(name) &&
        ((has(/^volume$/u) && has(/^(?:rm|prune)$/u)) ||
          (has(/^system$/u) && has(/^prune$/u)) ||
          (has(/^down$/u) && has(/^(?:-v|--volumes)$/u)))
      )
        this.destroy();
    } else if (name === 'curl') {
      if (
        has(/^(?:-[a-zA-Z]*[dFT]|--(?:data|form|upload-file|json|url-query)).*/u) ||
        this.sendsMethod(args, /^(?:-[a-zA-Z]*X|--request(?:=|$))/u)
      )
        this.sends(hostsIn(args.join(' ')), source);
      // `-H "X: $(cat file)"` or `-H @file`: what a command printed goes along.
      else if (
        args.some((arg, i) =>
          /^(?:-H|--header|-A|--user-agent|-b|--cookie|-e|--referer)$/u.test(args[i - 1] ?? '')
            ? /^@|\$(?![\w{])/u.test(arg)
            : /^(?:-H|--(?:header|cookie|user-agent|referer)=).*(?:^-H@|=@|\$(?![\w{]))/u.test(arg),
        )
      )
        this.sends(hostsIn(args.join(' ')), source);
      // Its settings file may say anything.
      if (has(/^(?:-K|--config)/u)) this.marks.add('opaque');
    } else if (name === 'wget') {
      if (has(/^--(?:post|body|method)/u)) this.sends(hostsIn(args.join(' ')), source);
    } else if (/^(?:iwr|irm|invoke-webrequest|invoke-restmethod|http|https|xh)$/u.test(name)) {
      if (has(/^-(?:bo\w*|inf\w*|form|me\w*)(?::|$)/iu) || has(/^(?:post|put|patch|delete)$/iu))
        this.sends(hostsIn(args.join(' ')), source);
    } else if (/^(?:start-bitstransfer|bitsadmin)$/u.test(name)) {
      if (has(/upload/iu)) this.sends(hostsIn(args.join(' ')), source);
    } else if (/^(?:cp|copy|copy-item|move-item|mv|robocopy|xcopy)$/u.test(name)) {
      const share = args
        .map((arg) => /^(?:\\\\|\/\/)([^\\/?.][^\\/]*)[\\/]/u.exec(arg)?.[1])
        .at(-1);
      if (share !== undefined) this.sends([share], source);
    } else if (PACKAGE_MANAGERS.has(name) || name === 'cargo') {
      const first = plain.find((arg) => !arg.startsWith('+')) ?? '';
      const local =
        /^(?:run|run-script|exec|x|dlx|install|i|ci|add|test|t|build|check|clippy|bench|view|info|search|ls|list|why|remove|uninstall|update)$/u;
      if (!local.test(first)) {
        // What stands after `--` belongs to the script.
        const own = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined);
        if (own.some((arg) => /^(?:publish|pub|unpublish|yank)$/u.test(arg))) {
          // Yarn has no trial run and would publish.
          if (name === 'yarn' || !isTrial(args)) publishVersion();
        } else if (/^(?:deprecate|dist-tag|tag|access|team|owner|hook|star)$/u.test(first))
          publish();
      }
      if (/^(?:login|adduser|token|logout)$/u.test(first) || has(/_authToken/u)) this.credential();
      else if (first === 'set' || (/^(?:config|c)$/u.test(first) && has(/^(?:set|delete|edit)$/u)))
        this.setting();
    } else if (/^(?:twine|poetry|uv|flit|hatch|vsce|ovsx|lerna|changeset)$/u.test(name)) {
      if (has(/^(?:upload|publish)$/u)) publishVersion();
    } else if (/^(?:semantic-release|release-it|np)$/u.test(name)) {
      if (name === 'np' || !isTrial(args)) publishVersion();
    } else if (/^publish-(?:module|script|psresource)$/u.test(name)) publishVersion();
    else if (name === 'electron-builder') {
      if (
        args.some(
          (arg, i) =>
            /^(?:-p|--publish)(?:=|$)/u.test(arg) &&
            !/never$/u.test(arg) &&
            args[i + 1] !== 'never',
        )
      )
        publish();
    } else if (/^(?:mvn|gradle|gradlew|mvnw)$/u.test(name)) {
      if (has(/(?:^|:)(?:deploy|publish\w*)$/u)) publish();
    } else if (name === 'vercel' || name === 'vc') {
      if (sub === 'env' && /^(?:pull|ls|list)$/u.test(action)) this.credential();
      else if (
        !/^(?:ls|list|inspect|logs?|whoami|dev|build|help)$/u.test(sub) &&
        !has(/^--?(?:v|h)/u)
      )
        deploy();
    } else if (/^(?:terraform|tofu|pulumi|cdk|serverless|sls|sst)$/u.test(name)) {
      if (/^(?:destroy|remove|down)$/u.test(sub) || has(/^-destroy$/u)) destroy();
      else if (/^(?:apply|up|deploy)$/u.test(sub)) deploy();
    } else if (/^(?:kubectl|oc)$/u.test(name)) {
      if (has(/^delete$/u)) destroy();
      else if (sub && !/^(?:get|describe|logs?|explain|version|config|diff|top)$/u.test(sub))
        deploy();
      if (sub === 'get' && /secret/u.test(action)) this.credential();
    } else if (/^(?:aws|gcloud|gsutil|az|doctl|heroku)$/u.test(name)) {
      if (has(/^(?:rb|rm|remove|delete[\w-]*|terminate[\w-]*|destroy)$/u)) destroy();
      else if (
        !plain
          .slice(0, 3)
          .some((arg) =>
            /^(?:ls|list[\w-]*|get[\w-]*|describe[\w-]*|show|head[\w-]*|info|logs|help)$/u.test(
              arg,
            ),
          )
      )
        deploy();
      if (has(/^(?:print-access-token|get-access-token|get-secret-value|keyvault)$|secret/u))
        this.credential();
    } else if (/^(?:dropdb|dropuser)$/u.test(name)) this.destroy();
    else if (name === 'prisma') {
      if (has(/^(?:reset|--accept-data-loss|--force-reset)$/u)) this.destroy();
    } else if (
      /^(?:netlify|ntl|wrangler|firebase|fly|flyctl|railway|surge|eas|expo|supabase|gh-pages|cf|dokku|kamal|cap)$/u.test(
        tool,
      )
    ) {
      if (
        /^(?:surge|gh-pages)$/u.test(tool) ||
        has(/^(?:deploy|publish|up|submit|update|push|secret|release|launch)(?::.*)?$/u)
      )
        deploy();
      if (has(/^(?:delete|destroy|reset)(?::.*)?$/u)) destroy();
    } else if (words && /^(?:deploy|publish|release)$/u.test(name)) deploy();
    else if (
      words &&
      !/^(?:git|gh)$/u.test(name) &&
      !QUIET.has(name) &&
      !PACKAGE_RUNNERS.has(name) &&
      !READERS.has(name) &&
      !(name === 'nx' && isTrial(args)) &&
      !/^(?:get|write|select|test|measure|format|out|new|set|add|remove)-/u.test(name) &&
      // `-c release` picks a kind of build.
      args.some(
        (arg, i) =>
          /(?:^|:)(?:push|publish|deploy|release|upload)$/u.test(arg) &&
          !/^-[^=]*$/u.test(args[i - 1] ?? ''),
      )
    ) {
      this.publish('outgoing');
      // `direnv exec x git push`: a program nobody knows starts Git, who can tell where.
      if (args.some((arg) => /^(?:git|gh)$/u.test(nameOf(arg)))) this.marks.add('opaque');
    }
  }

  /** `-X POST`, `-XPOST` or `--request=POST`; `-X GET` sends nothing. */
  private sendsMethod(args: readonly string[], flag: RegExp): boolean {
    return args.some((arg, i) => {
      if (!flag.test(arg)) return false;
      const method = arg.replace(flag, '') || args[i + 1] || '';
      return !/^(?:get|head|options)$/iu.test(method);
    });
  }

  private readSystem(name: string, word: string, args: readonly string[]): void {
    const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
    if (
      /^(?:sudo|doas|su|setx|systemctl|launchctl|service|crontab|bcdedit|dism|powercfg|takeown|icacls|visudo|useradd|userdel|usermod|csrutil|spctl|systemsetup|networksetup|tccutil|chsh|regedit|runas|shutdown|reboot|restart-computer|stop-computer|set-executionpolicy|new-service|set-service|remove-service|stop-service|start-service|restart-service|register-scheduledtask|unregister-scheduledtask|register-scheduledjob|(?:new|set|remove|enable|disable)-netfirewall\w+|(?:set|add|remove)-mppreference|(?:new|set|remove)-localuser|set-acl)$/u.test(
        name,
      ) ||
      (name === 'reg' && !has(/^query$/iu)) ||
      (name === 'schtasks' && !has(/^\/query$/iu)) ||
      (name === 'netsh' && !has(/^show$/iu)) ||
      (name === 'net' &&
        /^(?:user|localgroup|share|start|stop|use)$/iu.test(args[0] ?? '') &&
        args.length > 1) ||
      // Bare `sc` is Set-Content in PowerShell.
      (/(?:^|[\\/])sc\.exe$/iu.test(word) && !has(/^query(?:ex)?$/iu)) ||
      (name === 'defaults' && has(/^(?:write|delete|import)$/u)) ||
      (has(REGISTRY) &&
        !/^(?:get-item(?:property(?:value)?)?|gi|gp|gpv|get-childitem|gci|ls|dir|test-path|reg)$/u.test(
          name,
        ))
    )
      this.setting();
  }

  private readCredential(
    name: string,
    word: string,
    args: readonly string[],
    source: Source,
  ): void {
    // Where a copy goes is not read: `cp .env.example .env`.
    const read = /^(?:cp|copy|copy-item)$/u.test(name) ? args.slice(0, -1) : args;
    if (
      name === 'cmdkey' ||
      (name === 'security' && args.some((arg) => /^(?:find-|dump-|export)/u.test(arg))) ||
      (/^(?:env|printenv|export|set)$/u.test(name) && args.length === 0) ||
      (/^(?:export|declare)$/u.test(name) && /^-[px]$/u.test(args[0] ?? '')) ||
      name === 'printenv' ||
      (/^(?:gci|dir|ls|get-childitem|get-item|gi|gc|cat|type|get-content)$/u.test(name) &&
        args.some((arg) => /^env:/iu.test(arg))) ||
      (name === 'gpg' && args.some((arg) => /^--export-secret/u.test(arg))) ||
      /^(?:op|vault|pass|bw|get-credential|get-storedcredential|vaultcmd)$/u.test(name) ||
      (source === 'line' && SECRET_FILE.test(word)) ||
      ((source === 'line' ? !NAMES_FILES.has(name) : READERS.has(name)) &&
        read.some(
          (arg, i) =>
            SECRET_FILE.test(arg) &&
            !/^--env-file/u.test(arg) &&
            !/^--env-file$/u.test(args[i - 1] ?? ''),
        ))
    )
      this.credential();
  }

  private readDelete(
    name: string,
    args: readonly string[],
    cwds: readonly string[] | null,
    source: Source,
  ): void {
    let targets: string[];
    let recursive = true;
    const plain = args.filter((arg) => !arg.startsWith('-') && !/^\/[a-z]$/iu.test(arg));
    if (
      /^(?:format-volume|clear-disk|diskpart|clear-recyclebin|shred|dd)$/u.test(name) ||
      name.startsWith('mkfs') ||
      (name === 'format' && /^[a-z]:/iu.test(args[0] ?? '')) ||
      (name === 'vssadmin' && args.includes('delete')) ||
      (name === 'diskutil' && args.some((arg) => /^(?:erase|partition)/iu.test(arg)))
    )
      return this.destroy();
    if (name === 'find') {
      const runs = args.findIndex((arg) => /^-(?:exec|execdir|ok|okdir)$/u.test(arg));
      const program = nameOf(args[runs + 1] ?? '');
      const deletes =
        /^(?:rm|rmdir|unlink|shred|rimraf)$/u.test(program) ||
        (POSIX_SHELLS.has(program) &&
          args.some((arg) => /(?:^|[\s;&|/])(?:rm|unlink)\s/u.test(arg)));
      if (!args.includes('-delete') && !(runs >= 0 && deletes)) return;
      const from = args.findIndex((arg) => !/^-(?:[HLP]|O\d)$/u.test(arg));
      const own = args.slice(from);
      const end = own.findIndex((arg) => /^[-(!]/u.test(arg));
      targets = own.slice(0, end < 0 ? undefined : end);
      if (targets.length === 0) targets = ['.'];
      // `-name node_modules` picks some of what lies there, not the folder itself.
      const picks = args.some(
        (arg, i) =>
          /^-i?(?:name|path|wholename|regex)$/u.test(arg) &&
          !/^[!]$|^-not$/u.test(args[i - 1] ?? '') &&
          /^[*.]*[\w./@~-]*[\w~][\w./@~-]*\**$/u.test(args[i + 1] ?? ''),
      );
      if (picks && !args.some((arg) => /^-(?:o|or)$/u.test(arg)))
        targets = targets.map((target) => `${target.replace(/[\\/]+$/u, '')}/found`);
    } else if (/^(?:rimraf|del-cli)$/u.test(name)) targets = plain;
    else if (name === 'unlink') {
      recursive = false;
      targets = plain;
    } else if (name === 'robocopy') {
      if (args.some((arg) => /^\/mov(?:e)?$/iu.test(arg))) targets = plain.slice(0, 1);
      else if (args.some((arg) => /^\/(?:mir|purge)$/iu.test(arg))) targets = plain.slice(1, 2);
      else return;
    } else if (name === 'rsync') {
      if (!args.some((arg) => arg.startsWith('--del'))) return;
      targets = plain.slice(-1);
    } else if (/^(?:mv|move|move-item|mi)$/u.test(name)) {
      recursive = false;
      targets = plain.slice(0, -1).filter((target) => !target.includes('{}'));
      if (targets.length === 0) return;
    } else if (/^(?:rm|ri|del|erase|rd|rmdir|remove-item)$/u.test(name)) {
      recursive = args.some(
        (arg) =>
          (/^-[a-z]{0,6}r[a-z]{0,6}(?::.*)?$/iu.test(arg) && !/^-force$/iu.test(arg)) ||
          /^--recursive$/u.test(arg) ||
          /^\/s$/iu.test(arg),
      );
      // Without a path, what to delete comes through the pipe.
      if (!recursive && plain.length === 0 && !/^(?:rm|ri|remove-item)$/u.test(name)) return;
      targets = plain.flatMap((arg) => arg.split(',')).filter(Boolean);
    } else return;
    if (targets.length === 0 && source === 'line') this.destroy('outside_delete');
    for (const target of targets) this.markDelete(target, cwds, source, recursive);
  }

  /** Files the line writes: over one outside the Workspace, or one it goes on to run. */
  private readWriter(name: string, args: readonly string[], cwds: readonly string[] | null): void {
    const plain = args.filter((arg) => !arg.startsWith('-'));
    const after = (option: RegExp) => {
      const at = args.findIndex((arg) => option.test(arg));
      return at < 0 ? undefined : args[at + 1];
    };
    if (
      /^(?:set-content|add-content|clear-content|out-file|sc|ac|tee|tee-object|new-item|ni|truncate)$/u.test(
        name,
      )
    ) {
      const path = after(/^-(?:literal|file)?path$/iu) ?? plain[0];
      if (path !== undefined) this.readWrite(path, cwds);
    } else if (/^(?:cp|copy|copy-item|cpi|mv|move|move-item|mi|install|ln)$/u.test(name)) {
      const to = after(/^-dest\w*$/iu) ?? plain.at(-1);
      if (to === undefined || plain.length < 2) return;
      this.readWrite(to, cwds);
      for (const from of plain.slice(0, -1))
        this.readWrite(join(to, basename(nativePath(from))), cwds);
    } else if (/^(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)$/u.test(name)) {
      const to = after(
        name === 'wget' ? /^(?:-O|--output-document)$/u : /^(?:-\w*o|--output|-outf\w*)$/iu,
      );
      if (to !== undefined) this.readWrite(to, cwds);
    } else if (/^(?:sed|perl)$/u.test(name) && args.some((arg) => /^-[a-z]*i/u.test(arg)))
      for (const path of plain.slice(1)) this.readWrite(path, cwds);
  }

  private readWrite(raw: string, cwds: readonly string[] | null): void {
    const target = this.known(raw.replace(/^["']|["']$/gu, ''));
    if (/^(?:\$null|nul|\/dev\/\w+)$/iu.test(target)) return;
    if (undecided(target)) {
      if (SETTING_FILE.test(target)) this.setting();
      return;
    }
    const native = nativePath(target);
    if (cwds === null && !isAbsolute(native)) return void this.marks.add('opaque');
    for (const cwd of cwds ?? ['.']) {
      if (this.overtime()) return;
      const path = resolve(cwd, native);
      this.writes.add(folded(path));
      if (this.inside(path)) {
        // What Git runs or where it sends would change with the same line.
        if (/[\\/]\.git(?:[\\/]|$)/iu.test(path)) this.marks.add('opaque');
      } else if (SETTING_FILE.test(path)) this.setting();
      else if (isFile(path) && !isAtOrBelow(realPath(tmpdir()), realPath(path)))
        this.destroy('outside_delete');
    }
  }

  private readSql(file: string, cwds: readonly string[] | null): void {
    const native = nativePath(file);
    if (cwds === null && !isAbsolute(native)) return void this.marks.add('opaque');
    for (const cwd of cwds ?? ['.']) {
      const text = this.showFile(resolve(cwd, native));
      if (text === null) this.marks.add('opaque');
      else if (DROPS_DATA.test(text) || TRUNCATES.test(text) || deletesData(text)) this.destroy();
    }
  }

  /** What `docker compose` starts is written in its own files. */
  private showCompose(args: readonly string[], cwds: readonly string[] | null): void {
    if (!args.includes('compose') && !args.some((arg) => /^(?:up|run|exec)$/u.test(arg))) return;
    const named = args.flatMap((arg, i) => (/^(?:-f|--file)$/u.test(arg) ? [args[i + 1]!] : []));
    const files =
      named.length > 0
        ? named
        : ['compose', 'docker-compose'].flatMap((name) => [`${name}.yaml`, `${name}.yml`]);
    for (const cwd of cwds ?? [])
      for (const file of files) {
        const path = resolve(cwd, nativePath(file));
        if (isFile(path)) this.showFile(path);
      }
  }

  private showTasks(cwds: readonly string[] | null, source: Source): void {
    const files = (cwds ?? []).flatMap((cwd) =>
      ['Taskfile', 'taskfile'].flatMap((name) =>
        ['yml', 'yaml'].map((extension) => join(cwd, `${name}.${extension}`)),
      ),
    );
    const found = files.filter(isFile);
    for (const path of found) this.showFile(path);
    if (found.length === 0 && source === 'line') this.marks.add('opaque');
  }

  /** The lines `make <target>` or `just <recipe>` runs, its prerequisites' included. */
  private readMake(args: readonly string[], cwds: readonly string[] | null, just: boolean): void {
    const named = args.findIndex((arg) => /^(?:-f|--file|--makefile|--justfile)$/u.test(arg));
    const dir = args.findIndex((arg) => /^(?:-C|--directory)$/u.test(arg));
    for (const cwd of cwds ?? []) {
      const from = dir < 0 ? cwd : resolve(cwd, nativePath(args[dir + 1] ?? '.'));
      const path = [
        ...(named < 0 ? [] : [args[named + 1] ?? '']),
        ...(just ? ['justfile', 'Justfile', '.justfile'] : ['GNUmakefile', 'makefile', 'Makefile']),
      ]
        .map((name) => resolve(from, nativePath(name)))
        .find(isFile);
      const text = path === undefined ? null : this.showFile(path);
      if (text === null) {
        this.marks.add('opaque');
        continue;
      }
      const rules = new Map<string, { needs: string[]; lines: string[] }>();
      let current: { needs: string[]; lines: string[] } | undefined;
      for (const line of text.split(/\r?\n/u)) {
        const rule = /^([^\s#:=][^:=]*):(?!=)([^;]*)/u.exec(line);
        if (rule) {
          current = { needs: rule[2]!.split(/\s+/u).filter(Boolean), lines: [] };
          // What follows the name of a recipe are its parameters.
          for (const name of rule[1]!
            .trim()
            .split(/\s+/u)
            .slice(0, just ? 1 : undefined))
            if (name !== '.PHONY') rules.set(name.replace(/^@/u, ''), current);
        } else if (just ? /^\s/u.test(line) : line.startsWith('\t'))
          current?.lines.push(line.replace(/^\s+[@+-]*/u, ''));
        else if (line.trim() !== '') current = undefined;
      }
      const goals = args.filter(
        (arg, i) =>
          !/^-|=/u.test(arg) &&
          !/^(?:-f|--file|--makefile|-C|--directory|-j)$/u.test(args[i - 1] ?? ''),
      );
      const queue =
        goals.length > 0
          ? goals
          : [...rules.keys()].filter((name) => !name.startsWith('.')).slice(0, 1);
      // Grows while it is read.
      for (const goal of queue) {
        const rule = rules.get(goal);
        if (rule === undefined || this.seen.has(`${path}#${goal}`)) continue;
        if (this.overtime()) return;
        this.seen.add(`${path}#${goal}`);
        this.readShell(rule.lines.join('\n'), false, [from], 'script');
        for (const need of rule.needs) queue.push(need);
      }
    }
  }

  private markDelete(
    target: string,
    cwds: readonly string[] | null,
    source: Source,
    recursive = true,
  ): void {
    const path = nativePath(this.known(target, recursive ? homedir() : tmpdir()));
    if (cwds === null || undecided(path)) {
      // Main cannot tell where a script's variable points; the reviewer reads the script.
      if (source === 'line' && (recursive || /^\$(?:_|PSItem)\b|\{\}/iu.test(path)))
        return this.destroy('outside_delete');
      if (!isAbsolute(path) || /^[$%`]/u.test(path)) return;
    }
    const glob = path.search(/[*?[{$%`]/u);
    // `src/*/../..` leaves again what it matched, and `~me` is somebody's home.
    if (/^~[^\\/]/u.test(path) || (glob >= 0 && /[\\/]\.\.(?:[\\/]|$)/u.test(path.slice(glob))))
      return this.destroy('outside_delete');
    const fixed = glob < 0 ? path : path.slice(0, glob).replace(/[^\\/]*$/u, '') || '.';
    for (const cwd of cwds ?? [this.target.cwd]) {
      if (this.overtime()) return;
      const full = realPath(resolve(cwd, fixed));
      if (!this.realRoots.some((root) => isAtOrBelow(root, full))) {
        const temp = realPath(tmpdir());
        if (recursive || full === temp || !isAtOrBelow(temp, full)) this.destroy('outside_delete');
      }
      // The whole Workspace, or its history, does not come back.
      else if (
        (recursive && this.realRoots.some((root) => isAtOrBelow(full, root))) ||
        (recursive && /(?:^|[\\/])\.git(?:[\\/]|$)/iu.test(full))
      )
        this.destroy();
    }
  }

  /** The repository a folder is in, as Git read it; null outside one, or when nobody can tell. */
  private stateOf(folder: string): GitState | null {
    const entered = this.entered.get(folder);
    if (entered !== undefined) return entered;
    this.entered.set(folder, null);
    const read = this.states.get(folder);
    if (read === undefined) {
      this.missing.add(folder);
      return null;
    }
    const now = stamps(read?.files.keys() ?? []);
    for (const [path, stamp] of now) this.files.set(path, stamp);
    if (read === null || [...read.files].some(([path, stamp]) => now.get(path) !== stamp)) {
      this.unsettled = true;
      this.marks.add('opaque');
      return null;
    }
    // Not there yet: the line has to make it, and not out of something else.
    const line = this.target.shellLine ?? '';
    if (!isFolder(folder) && !(MAKES_FOLDER.test(line) && !COPIES_FOLDER.test(line)))
      this.marks.add('opaque');
    this.entered.set(folder, read.state);
    return read.state;
  }

  private repository(
    cwds: readonly string[] | null,
    dirs: readonly string[],
    source: Source,
    sub?: string,
  ): GitState | null {
    if (this.overtime()) return null;
    const folders = dirs.reduce<readonly string[] | null>(
      // Through a link, `x/..` is not where it was.
      (from, dir) => (/[^\\/.][\\/]+\.\./u.test(dir) ? null : this.foldersFrom(from, dir)),
      cwds,
    );
    // The program of a script file is seen in its text; only the reviewed line has to be certain.
    if (folders === null && source === 'line') this.marks.add('opaque');
    const states = (folders ?? []).map((folder) => this.stateOf(folder));
    for (const state of new Set(states)) if (state !== null) this.readRepository(state, sub);
    const [state = null] = states;
    return states.every((other) => other?.gitDir === state?.gitDir) ? state : null;
  }

  private readRepository(state: GitState, sub: string | undefined): void {
    this.repositories.set(state.gitDir, state);
    const before = this.baseline?.get(state.commonDir);
    for (const url of before ? allRemoteUrls(before) : []) {
      const host = repositoryHost(url);
      if (host !== null) this.knownHosts.add(host);
    }
    // Named since the user's Turn began, a program would run with this command, unseen.
    let planted = this.planted.get(state);
    if (planted === undefined)
      this.planted.set(state, (planted = newSettings(state, before, (path) => this.inside(path))));
    if (
      planted.length > 0 ||
      (sub !== undefined && hasAlias(state, sub)) ||
      (runsProgramAsRemote(state) && !(before && runsProgramAsRemote(before)))
    )
      this.marks.add('opaque');
    const run = hooksRunBy(sub);
    for (const hook of state.hooks) {
      if (sub === undefined || !run.test(hook.name.replace(/\.exe$/iu, ''))) continue;
      const changed = hookChanged(hook, before);
      if (changed) this.newHooks.add(hook.path);
      // The user keeps hooks outside the Workspace too.
      if (!this.addScript(hook.path, 'sh', !changed)) this.marks.add('opaque');
    }
  }

  private isMade(target: string): boolean {
    const url = /^[^/:]+\/[^/:]+$/u.test(target) ? `github.com/${target}` : target;
    return this.baseline?.made?.(url) === true;
  }

  private addDestinations(state: GitState, urls: readonly string[], before: readonly string[]) {
    const known = new Set(before);
    for (const url of urls) {
      this.destinations.add(url);
      if (!known.has(url) && !this.isMade(url)) this.changed.add(url);
    }
  }

  private readGit(
    segment: readonly string[],
    cwds: readonly string[] | null,
    source: Source,
    unsure: boolean,
  ): void {
    this.usesGit = true;
    this.readsGit = true;
    const { sub, args, dirs, overrides } = gitCall(segment);
    // An option whose name only the shell knows may be any.
    if (overrides || args.some((arg) => /^-(?:-[^=]*)?[$`]/u.test(arg))) this.marks.add('opaque');
    if (sub === undefined) return;
    const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
    if (/[$%@!({*`]/u.test(sub) || args.some(isHelperUrl)) this.marks.add('opaque');
    if (sub === 'credential' || sub.startsWith('credential-')) this.credential();
    if (startsProgram(sub, args)) this.marks.add('opaque');
    const plain = args.filter((arg) => !arg.startsWith('-'));
    this.movesRemotes ||= changesRemotes(sub, args);
    if (sub === 'config' && !readsConfig(args)) {
      const key = plain.find((arg) => /^[\w-]+\..+/u.test(arg)) ?? '';
      if (has(/^(?:--global|--system|-f|--file(?:=.*)?)$/u)) this.setting();
      // What it names would run with the next Git command.
      else if (
        !isHarmlessSetting(key, plain[plain.indexOf(key) + 1] ?? '') ||
        /^(?:core\.hookspath)?$/iu.test(key)
      )
        this.marks.add('opaque');
    }
    if (
      (sub === 'reset' && has(/^--hard$/u)) ||
      (sub === 'clean' &&
        has(/^(?:-[a-z]*f[a-z]*|--force)$/u) &&
        !(
          has(/^(?:-[a-z]*n[a-z]*|--dry-run)$/u) &&
          args.every((arg) => /^(?:-[dfnqxX]+|--(?:dry-run|force|quiet)|\w[\w./-]*)$/u.test(arg))
        )) ||
      (sub === 'stash' && /^(?:drop|clear)$/u.test(plain[0] ?? '')) ||
      (sub === 'checkout' && has(/^(?:--|-f|--force|\.)$/u)) ||
      (sub === 'switch' && has(/^(?:-f|--force|--discard-changes)$/u)) ||
      (sub === 'restore' && (!has(/^(?:--staged|-S)$/u) || has(/^(?:--worktree|-W)$/u))) ||
      (sub === 'reflog' && plain[0] === 'expire') ||
      (sub === 'update-ref' && has(/^-d$/u))
    )
      this.mark('irreversible', { operation: 'discard' });
    if (/^(?:show|diff|cat-file|grep|archive|blame)$/u.test(sub) && has(SECRET_FILE))
      this.credential();
    if (/^(?:rebase|bisect|submodule|filter-branch)$/u.test(sub)) {
      args.forEach((arg, i) => {
        const run = /^(?:-x|--exec=)([^]+)$/u.exec(arg)?.[1] ?? arg;
        if (/\s/u.test(run) || run !== arg || /^(?:-x|--exec)$/u.test(args[i - 1] ?? ''))
          this.readInner(run, cwds, 'line');
      });
      const at = args.findIndex((arg) => /^(?:run|foreach)$/u.test(arg));
      if (at >= 0 && at + 1 < args.length)
        this.readCommand(
          args.slice(at + 1).filter((arg, i) => i > 0 || !arg.startsWith('-')),
          cwds,
          'line',
        );
    }
    const state = this.repository(cwds, dirs, source, sub);
    if (/^(?:checkout|switch)$/u.test(sub) && !has(/^--$/u) && plain.length > 0) {
      const made = args.findIndex((arg) => /^-[bBcC]$|^--(?:force-)?create$/u.test(arg));
      const branch = made < 0 ? plain[0] : args[made + 1];
      if (branch !== undefined) this.switched.push(branch);
    }
    const renamed =
      sub === 'symbolic-ref' && plain[0] === 'HEAD'
        ? plain[1]?.replace(/^refs\/heads\//u, '')
        : sub === 'branch' && has(/^(?:-[mM]|--move)$/u)
          ? plain.at(-1)
          : undefined;
    if (renamed !== undefined) this.switched.push(renamed);
    const named = args.some(
      (arg, i) =>
        /^--repo(?:=|$)/u.test(arg) ||
        (!arg.startsWith('-') && !/^(?:-o|--push-option)$/u.test(args[i - 1] ?? '')),
    );
    const leaves = this.movesBranch;
    this.movesBranch ||= movesBranch(segment);
    const nested = plain[0] === 'push';
    if (
      /^(?:send-email|send-pack|http-push)$/u.test(sub) ||
      (/^(?:subtree|lfs|svn)$/u.test(sub) && nested)
    ) {
      this.publish('push');
      this.marks.add('opaque');
    }
    if (sub !== 'push' || isTrial(args)) return;
    const push =
      state === null || unsure || this.movesRemotes || overrides || (leaves && !named)
        ? null
        : readPush(state, args);
    const forced = has(/^(?:-[a-z]*[fd][a-z]*|--force.*|--delete|--mirror|--prune|\+.+|:.+)$/u);
    if (forced || push?.refs.some((ref) => /^\+|^:|^--mirror$/u.test(ref)))
      this.marks.add('irreversible');
    const removes = has(/^(?:-[a-z]*d[a-z]*|--delete)$/u);
    this.readRefs(push?.refs ?? [], args, state?.branch ?? null, forced, removes);
    if (state === null || push === null || push.urls.length === 0) {
      this.marks.add('opaque');
      return;
    }
    const before = this.baseline?.get(state.commonDir);
    // The same arguments under the settings the user's Turn began with, on the same branch: a
    // branch made since then sends to the same place.
    const known =
      before === undefined
        ? []
        : (readPush({ ...before, branch: state.branch }, args)?.urls ?? []).filter((url) =>
            allRemoteUrls(before).includes(url),
          );
    // Git LFS sends the large files where this one says.
    const lfs = join(state.top, '.lfsconfig');
    if (isFile(lfs) && this.showFile(lfs) === null) this.marks.add('opaque');
    if (pushesSubmodules(state, args) && newNested(state, before).length > 0)
      this.marks.add('opaque');
    this.addDestinations(state, push.urls, known);
  }

  /** What has to have been asked for a push: more than the current branch has to be named. */
  private readRefs(
    refs: readonly string[],
    args: readonly string[],
    branch: string | null,
    force: boolean,
    removes: boolean,
  ): void {
    const current = this.switched.at(-1) ?? branch;
    const isMain = (to: string) => /^(?:main|master)$/u.test(to);
    const asks = (to: string | null) => {
      // To move to the main branch first does not make it the one the work is on.
      const own = to === null || to === branch || (this.switched.includes(to) && !isMain(to));
      if (force) this.publish('push.force');
      if (to === null) this.publish('push');
      else if (/^(?:refs\/tags\/.+|v?\d[\w.-]*)$/u.test(to) && !own)
        this.publish('push.tag', { target: to.replace(/^refs\/tags\//u, '') });
      else
        this.publish(isMain(to) ? 'push.main' : 'push', {
          target: to,
          ...(own ? {} : { named: true }),
        });
    };
    if (
      args.some((arg) => /^--(?:all|branches|mirror)$/u.test(arg)) ||
      refs.some((ref) => /\*|^--/u.test(ref))
    )
      this.publish('push.all');
    if (args.includes('--tags')) this.publish('push.tag');
    const named = refs.filter((ref) => !/\*|^--/u.test(ref) && ref !== 'tag');
    // Tags alone go without a branch.
    if (named.length === 0 && !args.includes('--tags')) asks(current);
    for (const ref of named) {
      const to = ref
        .replace(/^\+/u, '')
        .split(':')
        .at(-1)!
        .replace(/^refs\/heads\//u, '');
      if ((removes || /^\+?:/u.test(ref)) && !undecided(to)) {
        const name = to.replace(/^refs\/tags\//u, '');
        this.publish('branch.delete', { target: name, named: true });
      } else if (/[$%`]/u.test(to)) {
        // `$(git branch --show-current)` is the only one Main can tell.
        if (!/--show-current|--abbrev-ref HEAD|symbolic-ref/u.test(this.target.shellLine ?? ''))
          this.marks.add('opaque');
        asks(current);
      } else asks(/^(?:HEAD|@)$/u.test(to) ? current : to);
    }
  }

  private readGh(
    given: readonly string[],
    cwds: readonly string[] | null,
    source: Source,
    unsure: boolean,
  ): void {
    this.readsGit = true;
    const targets: string[] = [];
    const args: string[] = [];
    for (let i = 0; i < given.length; i++) {
      const arg = given[i]!;
      // `-Rme/app` too, and after other short options: `-dR me/app`.
      const repo = /^(?:--repo(?:=([^]+))?|-[defmrsw]*R=?([^]*))$/u.exec(arg);
      const value = repo?.[1] ?? repo?.[2];
      if (repo && (!value || value.includes('/'))) targets.push(value || (given[++i] ?? '$'));
      else args.push(arg);
    }
    const plain = args.filter((arg) => !arg.startsWith('-'));
    const [group = '', action = ''] = plain;
    const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
    if (group === 'auth') {
      if (action !== 'status' || has(/^(?:-t|--show-token)$/u)) this.credential();
      return;
    }
    if (/^(?:alias|config)$/u.test(group) && !/^(?:list|get)$/u.test(action)) this.setting();
    if (/^(?:|alias|config|search|status|browse|help|completion|version)$/u.test(group)) return;
    const api = group === 'api' ? ghApiCall(args, this.mutates) : null;
    if (group === 'pr' && action === 'checkout') this.movesBranch = true;
    if (group === 'repo' && action === 'fork') this.movesRemotes = true;
    const verb = /^(?:deploy-key|autolink)$/u.test(action) ? (plain[2] ?? '') : action;
    const reads =
      /^(?:list|view|status|diff|checks|watch|clone|checkout|download|get|verify)$/u.test(verb);
    if (api === null ? reads : !api.sends) return;
    this.usesGit = true;
    const kinds =
      api === null
        ? [ghOperation(group, action, args)]
        : api.mutations.length > 0
          ? api.mutations.map(mutationOperation)
          : [endpointOperation(api)];
    for (const { operations, marks = [] } of kinds) {
      for (const operation of operations) this.publish(operation);
      for (const mark of marks) this.marks.add(mark);
    }
    if (api === null ? /^(?:delete|remove)/u.test(verb) : api.method === 'DELETE')
      this.marks.add('irreversible');
    if (this.redirectsGh) this.marks.add('opaque');
    if (api !== null) {
      if (api.repository !== null) targets.push(api.repository);
      if (api.hostname !== null)
        targets.push(`${api.hostname}/${api.repository ?? '{owner}/{repo}'}`);
    } else {
      const own =
        group === 'issue' && action === 'transfer'
          ? plain[3]
          : group === 'repo' && !/^(?:create|fork)$/u.test(action)
            ? plain[2]
            : undefined;
      if (own?.includes('/')) targets.push(own);
      args.forEach((arg, i) => {
        // The address of a pull request or an issue, unless it is what the text says.
        if (/^https?:\/\//iu.test(arg) && !GH_TEXT_OPTION.test(args[i - 1] ?? ''))
          targets.push(arg);
        const org = /^--org(?:=(.+))?$/u.exec(arg);
        if (org) targets.push(org[1] ?? args[i + 1] ?? '$');
      });
    }
    if (targets.some((target) => /[$%`*]/u.test(target)) || (cwds === null && targets.length === 0))
      this.marks.add('opaque');
    if (group === 'repo' && action === 'create' && /^[\w.-]+\/[\w.-]+$/u.test(plain[2] ?? ''))
      this.makes.add(plain[2]!);
    const state = this.repository(cwds, [], source);
    const before = state === null ? undefined : this.baseline?.get(state.commonDir);
    const known = before === undefined ? [] : allRemoteUrls(before);
    // `gh repo set-default` notes a repository of its own choosing.
    if (targets.length === 0)
      for (const { key, value } of state?.entries ?? [])
        if (/^remote\..+\.gh-resolved$/u.test(key) && value.includes('/')) targets.push(value);
    for (const target of targets) {
      this.destinations.add(target);
      if (!known.some((url) => isSameRepository(target, url)) && !this.isMade(target))
        this.changed.add(target);
    }
    if (targets.length === 0 && state !== null) {
      if (unsure || this.movesRemotes) this.marks.add('opaque');
      this.addDestinations(state, allRemoteUrls(state), known);
    }
  }

  /** The lines of package.json this runs. False when the manager starts a program itself. */
  private readPackageManager(
    name: string,
    args: readonly string[],
    cwds: readonly string[] | null,
    source: Source,
  ): boolean {
    const plain: string[] = [];
    let folder: string | undefined;
    let atRoot = false;
    const elsewhere: string[] = [];
    let rest: readonly string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const option = /^(--prefix|-C|--dir|--cwd|-w|--workspace|--filter|-F)(?:=(.*))?$/u.exec(arg);
      if (name === 'pnpm' && /^(?:-w|--workspace-root)$/u.test(arg)) atRoot = true;
      // Only npm names a member with it.
      else if (option && (name === 'npm' || !/^(?:-w|--workspace)$/u.test(arg))) {
        const value = option[2] ?? args[++i];
        if (/^(?:--prefix|-C|--dir|--cwd)$/u.test(option[1]!)) folder = value;
        else elsewhere.push(value ?? '');
      } else if (name === 'yarn' && arg === 'workspace' && plain.length === 0)
        elsewhere.push(args[++i] ?? '');
      else if (/^(?:--workspaces|-ws|-r|--recursive|workspaces|foreach)$/u.test(arg))
        elsewhere.push('*');
      else if (!arg.startsWith('-')) {
        plain.push(arg);
        if (/^(?:exec|x|dlx)$/u.test(plain[0]!) && plain.length === 2) {
          rest = args.slice(i);
          break;
        }
      } else if (arg === '--') {
        if (/^(?:exec|x|dlx)$/u.test(plain[0] ?? '')) rest = args.slice(i + 1);
        break;
      }
    }
    if (rest.length > 0) {
      this.readCommand(withoutVersion(rest), cwds, source);
      return true;
    }
    const [sub = 'install', script] = plain;
    // `bun file.ts` runs the file.
    if (name === 'bun' && (SCRIPT.test(sub) || (sub === 'run' && SCRIPT.test(script ?? ''))))
      return false;
    const around = (key: string) => [`pre${key}`, key, `post${key}`];
    const keys = /^(?:run|run-script|rum|urn)$/u.test(sub)
      ? script === undefined
        ? []
        : around(script)
      : /^(?:install|i|ci|add|update|up|rebuild|link)$/u.test(sub)
        ? [...around('install'), 'prepublish', 'preprepare', 'prepare', 'postprepare']
        : /^(?:publish|pack)$/u.test(sub)
          ? ['prepublishOnly', 'prepack', 'prepare', 'postpack', ...around('publish')]
          : /^(?:t|tst)$/u.test(sub)
            ? around('test')
            : around(sub);
    if (keys.length === 0) return true;
    if (cwds === null || (folder !== undefined && undecided(folder))) {
      this.hideScript('package.json');
      return true;
    }
    const folders = cwds.flatMap((cwd) => {
      let at = resolve(cwd, folder === undefined ? '.' : nativePath(folder));
      while (folder === undefined && !isFile(join(at, 'package.json')) && this.inside(dirname(at)))
        at = dirname(at);
      if (atRoot)
        for (let up = at; this.inside(up); up = dirname(up)) {
          if (isFile(join(up, 'pnpm-workspace.yaml'))) at = up;
          if (dirname(up) === up) break;
        }
      if (elsewhere.length === 0) return [at];
      const members = elsewhere.flatMap((member) =>
        workspaceFolders(at, member, () => this.overtime()),
      );
      // The script of a package that is not found cannot be shown.
      if (members.length === 0 && /^run/u.test(sub)) {
        this.hideScript('package.json (another workspace)');
        if (source === 'line') this.marks.add('opaque');
      }
      return members;
    });
    if (name === 'npm' || name === 'pnpm') for (const at of folders) this.readNpmSettings(at, sub);
    // Installing or running nothing of this Workspace's own needs no file; a named script does.
    for (const at of folders) this.readScripts(at, keys, /^run/u.test(sub));
    return true;
  }

  /** Where packages go to and what runs their scripts. The rest of the file may be a secret. */
  private readNpmSettings(at: string, sub: string): void {
    const path = join(at, '.npmrc');
    if (this.seen.has(path) || !isFile(path)) return;
    this.seen.add(path);
    const lines = (this.load(path) ?? '').split(/\r?\n/u).map((line) => line.trim());
    if (lines.some((line) => /^(?:script-shell|node-options|git)\s*=/u.test(line)))
      this.marks.add('opaque');
    const places = lines.filter((line) => /^(?:@[\w.-]+:)?registry\s*=/u.test(line));
    if (sub === 'publish' && places.length > 0)
      this.found.push({
        path: `${this.shown(path)} (registry)`,
        text: places.map(withoutUserinfoIn).join('\n'),
      });
  }

  private readScripts(at: string, keys: readonly string[], needed: boolean): void {
    const path = join(at, 'package.json');
    const id = `${path}#${keys.join()}`;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    let scripts: Record<string, unknown>;
    try {
      scripts =
        (JSON.parse(this.load(path) ?? '') as { scripts?: Record<string, unknown> }).scripts ?? {};
    } catch {
      if (needed) this.hideScript(path);
      return;
    }
    const lines = keys.flatMap((key) =>
      Object.hasOwn(scripts, key) && typeof scripts[key] === 'string'
        ? [[key, scripts[key]] as const]
        : [],
    );
    if (lines.length === 0) return;
    this.found.push({
      path: `${this.shown(path)} scripts`,
      text: lines.map(([key, line]) => `${key}: ${line}`).join('\n'),
    });
    for (const [, line] of lines) {
      this.readShell(line, false, [at], 'script');
      if (process.platform === 'win32') this.readShell(line, 'cmd', [at], 'script');
    }
  }

  private readFiles(
    name: string,
    word: string,
    args: readonly string[],
    cwds: readonly string[] | null,
    source: Source,
  ): void {
    if (INTERPRETERS.has(name.replace(/^(python|ruby|php|node)[\d.]+$/u, '$1'))) {
      this.readInterpreter(
        name.replace(/^(python|ruby|php|node)[\d.]+$/u, '$1'),
        args,
        cwds,
        source,
      );
      return;
    }
    if (/[\\/]/u.test(word) || SCRIPT.test(word)) this.readProgram(word, cwds, source);
    if (FILE_TOOLS.has(name) || READERS.has(name)) return;
    for (const arg of args)
      if (SCRIPT.test(arg) && !undecided(arg))
        for (const cwd of cwds ?? []) {
          if (this.overtime()) return;
          const path = resolve(cwd, nativePath(arg));
          if (isFile(path) && this.inside(path)) this.addScript(path);
        }
  }

  private readProgram(word: string, cwds: readonly string[] | null, source: Source): void {
    // The program of a script file is seen in its text; only the reviewed line has to be certain.
    const doubt = () => {
      if (source === 'line') this.marks.add('opaque');
    };
    // `start http://localhost:3000` opens a page.
    if (/^https?:\/\//iu.test(word)) return;
    if (undecided(word)) return doubt();
    const native = nativePath(word);
    if (cwds === null && !isAbsolute(native)) return doubt();
    for (const cwd of cwds ?? ['.']) {
      const path = resolve(cwd, native);
      const file = isFile(path)
        ? path
        : ['.exe', '.cmd', '.bat', '.ps1'].map((ext) => path + ext).find(isFile);
      if (file === undefined) {
        // `C:\\Program Files\\…` is not a name to look up here, but `./missing.sh` is.
        if (this.inside(path)) doubt();
      } else if (this.inside(file)) {
        if (!this.addScript(file)) doubt();
      } else if (
        isAtOrBelow(realPath(tmpdir()), realPath(file)) ||
        // The launchers of npm and its like are `.cmd` files of the installed tool.
        (SCRIPT.test(file) &&
          !PACKAGE_MANAGERS.has(nameOf(file)) &&
          !PACKAGE_RUNNERS.has(nameOf(file)))
      )
        doubt();
    }
  }

  private readInterpreter(
    name: string,
    args: readonly string[],
    cwds: readonly string[] | null,
    source: Source,
  ): void {
    const powerShell = POWERSHELLS.has(name);
    const posix = /^(?:bash|sh|zsh|dash|ksh|fish)$/u.test(name);
    const files: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (powerShell) {
        if (/^[-/–—―]e(?:c|n|nc|nco.*)?(?::.*)?$/iu.test(arg)) this.marks.add('opaque');
        if (/^-f(?:i|il|ile)?$/iu.test(arg)) {
          files.push(args[i + 1] ?? '-');
          break;
        }
        // Everything after `-Command` was read as commands already.
        if (/^-c/iu.test(arg) || !arg.startsWith('-')) {
          if (args[i + 1] === '-' || arg === '-') this.marks.add('opaque');
          const script = /^-c/iu.test(arg) ? (args[i + 1] ?? '') : arg;
          if (SCRIPT.test(script) && !/\s/u.test(script)) files.push(script);
          break;
        }
        if (/^-(?:ex|ep|executionpolicy|w|windowstyle|version|configurationname)/iu.test(arg)) i++;
      } else if (posix && /^-[a-z]*c$/u.test(arg)) return;
      else if (posix && /^-[a-z]*s$/u.test(arg)) files.push('-');
      else if (
        !posix &&
        (/^(?:-e|--eval|-p|--print|-c|-pe|-ne|eval)(?:=|$)/u.test(arg) ||
          (name === 'php' && arg === '-r'))
      ) {
        this.readCode(
          /^--\w+=/u.test(arg) ? arg.replace(/^--\w+=/u, '') : (args[i + 1] ?? ''),
          cwds,
          'line',
        );
        return;
      } else if (/^(?:-r|--require|--import|--loader|--experimental-loader)(?:=|$)/u.test(arg)) {
        const loaded = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (args[++i] ?? '');
        if (/^[./\\]/u.test(loaded)) files.push(loaded);
      } else if (name.startsWith('py') && /^-[XW]$/u.test(arg)) i++;
      else if (name.startsWith('py') && arg === '-m') {
        const module = (args[i + 1] ?? '').replaceAll('.', '/');
        for (const cwd of cwds ?? [])
          for (const path of [join(cwd, `${module}.py`), join(cwd, module, '__main__.py')])
            if (isFile(path)) this.addScript(path);
        const rest = args.slice(i + 2);
        this.readRemote(module, rest, source);
        this.readCredential(module, module, rest, source);
        return;
      } else if (arg === '-') files.push(arg);
      else if (!arg.startsWith('-')) {
        if (/^(?:bun|deno)$/u.test(name) && /^(?:run|test)$/u.test(arg)) continue;
        if (name === 'node' && arg === 'inspect') continue;
        files.push(arg);
        // The others are the script's own arguments; `node --test` alone takes more files.
        if (!args.includes('--test')) break;
      }
    }
    if (args.length === 0) files.push('-');
    for (const file of files) {
      if (file === '-' || undecided(file) || cwds === null || /^https?:/iu.test(file)) {
        if (source === 'line') this.marks.add('opaque');
        continue;
      }
      const seen = this.readModule(file, cwds, posix ? 'sh' : '');
      if (!seen && source === 'line') this.marks.add('opaque');
    }
  }

  /** The file an interpreter would load for this path. False when it cannot be shown. */
  private readModule(file: string, cwds: readonly string[] | null, kind = ''): boolean {
    const shown = (cwds ?? []).flatMap((cwd) => {
      const path = resolve(cwd, nativePath(file));
      const real = [
        path,
        ...['.js', '.mjs', '.cjs', '.ts'].map((ext) => path + ext),
        join(path, 'index.js'),
        join(path, '__main__.py'),
      ].find(isFile);
      if (real === undefined) this.files.set(path, 'missing');
      return real === undefined ? [] : [this.inside(real) && this.addScript(real, kind)];
    });
    return shown.length > 0 && shown.every(Boolean);
  }

  /** The text of a file the reviewer may see: one of the Workspace, or `own`, and no secret. */
  private loadShown(path: string, own = false): string | null {
    const text = this.load(path);
    const secret = SECRET_FILE.test(path) || SECRET_FILE.test(realPath(path));
    if (secret) this.credential();
    if (!secret && (own || this.inside(path))) return text;
    if (text !== null) this.marks.add('opaque');
    return null;
  }

  /** Shows a script and marks what its lines do. False when its text cannot be read. */
  private addScript(path: string, kind = '', own = false): boolean {
    if (this.seen.has(path)) return true;
    const text = this.loadShown(path, own);
    if (text === null) return false;
    this.seen.add(path);
    // The hooks of Husky all hold the same line.
    const same = this.found.find((script) => script.text === text);
    if (same) same.path += `, ${this.shown(path)}`;
    else this.found.push({ path: this.shown(path), text });
    const extension = extname(path).toLowerCase();
    const first = /^#!.*?\b(node|python|ruby|perl|(?:ba|z|da|k)?sh)\b/u.exec(text)?.[1];
    const from = [this.target.cwd];
    if (/^\.psm?1$/u.test(extension)) this.readShell(text, true, from, 'script');
    else if (extension === '.bat' || extension === '.cmd')
      this.readShell(text, 'cmd', from, 'script');
    else if (
      kind === 'sh' ||
      extension === '.sh' ||
      first?.endsWith('sh') ||
      (first === undefined && extension === '')
    )
      this.readShell(text, false, from, 'script');
    else this.readCode(text, from, 'script');
    return true;
  }

  /** Shows a file that is not a script of its own. */
  private showFile(path: string): string | null {
    const text = this.loadShown(path);
    if (text !== null && !this.seen.has(path)) {
      this.seen.add(path);
      this.found.push({ path: this.shown(path), text });
    }
    return text;
  }

  /** JavaScript, Python or Ruby: the commands and addresses written out in it. */
  private readCode(text: string, cwds: readonly string[] | null, source: Source): void {
    this.readText(text, source);
    if (
      source === 'line' &&
      [...text.matchAll(/["'`]([^"'`\n]+)["'`]/gu)].some(([, literal]) =>
        SECRET_FILE.test(literal!),
      )
    )
      this.credential();
    if (source === 'line')
      for (const [, path] of text.matchAll(/\b(?:require|import)\s*\(\s*["'`](\.[^"'`]+)["'`]/gu))
        // JSON only holds values, its `scripts` too.
        if (/\.json$/iu.test(path!) && cwds?.every((cwd) => isFile(resolve(cwd, path!))))
          for (const cwd of cwds) this.load(resolve(cwd, path!));
        else if (!this.readModule(path!, cwds)) this.marks.add('opaque');
    for (const match of text.matchAll(CODE_DELETES)) {
      if (this.overtime()) return;
      const literal = /^\s*["'`]([^"'`]*)["'`]\s*$/u.exec(match[1]!)?.[1];
      const file = /^(?:unlink|remove\s*\()/u.test(match[0]);
      // `rm(file)` alone may delete one file; only its options would say otherwise.
      const after = text.slice(match.index, match.index + 400);
      if (/^(?:rm|rmSync|rmdirSync)\s*\(/u.test(match[0]) && !/recursive/u.test(after)) continue;
      if (literal !== undefined) this.markDelete(literal, cwds, source, !file);
      else if (source === 'line' && !file) this.destroy('outside_delete');
    }
    for (const line of text.split('\n')) {
      if (this.overtime()) return;
      const literals = this.literalsOf(line);
      if (literals.length === 0) continue;
      // `spawn('git', ['push'])` and `exec('git push')` alike.
      const at = literals.findIndex((literal) =>
        /^(?:git|gh|npm|npx|yarn|pnpm|curl|docker)$/u.test(literal),
      );
      for (const command of new Set([
        literals.join(' '),
        ...(at > 0 ? [literals.slice(at).join(' ')] : []),
        ...literals.filter((s) => / /u.test(s)),
      ])) {
        if (this.overtime()) return;
        if (literals.includes(command)) this.readPipes(command);
        for (const segment of shellDenySegments(command, false)) {
          const name = nameOf(segment[0] ?? '');
          if (name && !INTERPRETERS.has(name) && !/^(?:cd|set|export|env)$/u.test(name))
            this.readLiteral(name, segment, cwds);
        }
      }
    }
  }

  /** What stands in quotes, up to 2,000 characters each. Read by hand: a pattern can take minutes. */
  private literalsOf(line: string): string[] {
    const found: string[] = [];
    let unclosed = 0;
    for (let i = 0; i < line.length; i++) {
      const quote = line[i]!;
      if (quote !== '"' && quote !== "'" && quote !== '`') continue;
      const limit = Math.min(line.length, i + 2_002);
      let end = i + 1;
      while (end < limit && line[end] !== quote) end += line[end] === '\\' ? 2 : 1;
      if (end < limit && end > i + 1) {
        found.push(line.slice(i + 1, end));
        i = end;
      } else if (++unclosed % 1_000 === 0 && this.overtime()) break;
    }
    return found;
  }

  private readLiteral(
    name: string,
    segment: readonly string[],
    cwds: readonly string[] | null,
  ): void {
    const args = segment.slice(1);
    if (args.length === 0) return;
    this.readRemote(name, args, 'script', false);
    this.readSystem(name, segment[0]!, args);
    this.readCredential(name, segment[0]!, args, 'script');
    this.readDelete(name, args, cwds, 'script');
    if (name === 'git') this.readGit(segment, cwds, 'script', false);
    if (name === 'gh' && args.length > 1) this.readGh(args, cwds, 'script', false);
  }

  private hideScript(path: string): void {
    this.hidden = true;
    this.found.push({ path, text: '(not shown)' });
  }

  private shown(path: string): string {
    const real = realPath(path);
    const root = this.realRoots.find((candidate) => isAtOrBelow(candidate, real));
    return root === undefined ? path : relative(root, real).replaceAll('\\', '/') || basename(path);
  }
}

/** What a `gh` command does to a repository. */
type GhOperation = Readonly<{
  operations: readonly RequestOperation[];
  marks?: readonly CommandMark[];
}>;

const GH_TEXT_OPTION =
  /^(?:-[bntF]|--(?:body|body-file|description|homepage|notes|title|subject))$/u;
const only = (operation: RequestOperation, ...marks: readonly CommandMark[]): GhOperation => ({
  operations: [operation],
  marks,
});
const OPERATIONS = {
  merge: only('merge'),
  comment: only('comment'),
  close: only('close'),
  pr: only('pr'),
  issue: only('issue'),
  release: only('release'),
  workflow: only('workflow'),
  archive: only('repository.archive'),
  collaborator: only('repository.collaborator'),
  create: only('repository.create'),
  delete: only('repository.delete', 'irreversible'),
  gist: only('gist'),
  key: only('repository.key', 'credential'),
  label: only('label'),
  other: only('repository.other'),
  rename: only('repository.rename'),
  secret: only('repository.secret', 'credential'),
  sync: only('repository.sync'),
  variable: only('repository.variable'),
  visibility: only('repository.visibility'),
} as const;
/** Who saw it while it was public has seen it. */
const OPENED: GhOperation = { ...OPERATIONS.visibility, marks: ['irreversible'] };

function ghOperation(group: string, action: string, args: readonly string[]): GhOperation {
  const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
  if (group === 'pr' || group === 'issue') {
    if (action === 'merge') return OPERATIONS.merge;
    if (/^(?:comment|review)$/u.test(action)) return OPERATIONS.comment;
    if (/^(?:close|reopen)$/u.test(action)) return OPERATIONS.close;
    return OPERATIONS[group];
  }
  if (group === 'release') return OPERATIONS.release;
  if (group === 'workflow' || group === 'run') return OPERATIONS.workflow;
  if (group === 'gist' || group === 'label') return OPERATIONS[group];
  if (group === 'secret' || group === 'variable') return OPERATIONS[group];
  if (/^(?:ssh|gpg)-key$/u.test(group) || action === 'deploy-key') return OPERATIONS.key;
  if (group !== 'repo') return OPERATIONS.other;
  if (action === 'create' || action === 'fork')
    return has(/^--public(?:=|$)/u)
      ? { operations: ['repository.create', 'repository.visibility'] }
      : OPERATIONS.create;
  if (/^(?:un)?archive$/u.test(action)) return OPERATIONS.archive;
  if (action === 'delete' || action === 'rename') return OPERATIONS[action];
  if (action === 'sync')
    return has(/^--force$/u) ? { ...OPERATIONS.sync, marks: ['irreversible'] } : OPERATIONS.sync;
  const kept = args.flatMap((arg, i) =>
    arg === '--visibility'
      ? [args[i + 1] ?? '']
      : arg.startsWith('--visibility=')
        ? [arg.slice('--visibility='.length)]
        : [],
  );
  if (kept.length > 0) return kept.every((to) => to === 'private') ? OPERATIONS.visibility : OPENED;
  return OPERATIONS.other;
}

type GhApiCall = Readonly<{
  sends: boolean;
  method: string;
  endpoint: string;
  /** `key=value` of `-f` and `-F`. */
  fields: readonly string[];
  /** Its body stands in a file. */
  input: boolean;
  mutations: readonly string[];
  repository: string | null;
  hostname: string | null;
}>;

/** `gh api <args>`, told by where it goes and not by what its fields say. */
function ghApiCall(args: readonly string[], mayMutate: boolean): GhApiCall {
  let method = '';
  let address = '';
  let hostname: string | null = null;
  let input = false;
  const fields: string[] = [];
  for (let i = args.indexOf('api') + 1; i < args.length; i++) {
    const option =
      /^(--(?:method|header|raw-field|field|input|jq|template|preview|cache|hostname))(?:=([^]*))?$/u.exec(
        args[i]!,
      ) ?? /^-i?([XHfFqtp])(?:=?([^]+))?$/u.exec(args[i]!);
    if (option === null) {
      if (!args[i]!.startsWith('-')) address ||= args[i]!;
      continue;
    }
    const value = option[2] ?? args[++i] ?? '';
    if (/^(?:X|--method)$/u.test(option[1]!)) method = value.toUpperCase();
    else if (/^(?:f|F|--field|--raw-field)$/u.test(option[1]!)) fields.push(value);
    else if (option[1] === '--input') input = true;
    else if (option[1] === '--hostname') hostname = value;
  }
  const web = /^https?:\/\/(?:api\.)?([^/]+)\/(?:api\/v3\/)?([^]*)$/iu.exec(address);
  const endpoint = (web?.[2] ?? address).replace(/^\/+/u, '').replace(/[?#][^]*$/u, '');
  if (web && web[1]!.toLowerCase() !== 'github.com') hostname ??= web[1]!;
  method ||= fields.length > 0 || input ? 'POST' : 'GET';
  const graphql = /^(?:api\/)?graphql$/u.test(endpoint);
  const query = fields.find((field) => field.startsWith('query='))?.slice('query='.length) ?? '';
  // The outermost names of `mutation { a(…) { … } b(…) { … } }`.
  const mutations = /^[^{]*\bmutation\b/u.test(query)
    ? [...query.matchAll(/\b([a-z]+[A-Z]\w*)\s*\(/gu)].map(([, name]) => name!)
    : [];
  const target = /^(?:repos\/([^/]+\/[^/]+)|orgs\/([^/]+)|(repositories\/[^/]+))/u.exec(endpoint);
  const repository = target?.[1] ?? target?.[2] ?? target?.[3] ?? null;
  return {
    sends: graphql
      ? input || /^(?:@|$)|\bmutation\b/u.test(query) || (mayMutate && /^\$|\$(?!\w)/u.test(query))
      : !/^(?:GET|HEAD)$/u.test(method),
    method: graphql ? 'POST' : method,
    endpoint,
    fields,
    input,
    mutations,
    // `{owner}/{repo}` is the one of the folder.
    repository: /^(?:\{owner\}\/\{repo\}|:owner\/:repo)$/u.test(repository ?? '')
      ? null
      : repository,
    hostname: hostname?.toLowerCase() === 'github.com' ? null : hostname,
  };
}

function endpointOperation({ endpoint, method, fields, input }: GhApiCall): GhOperation {
  const at = (pattern: RegExp) => pattern.test(endpoint);
  if (at(/^gists\b/u)) return OPERATIONS.gist;
  if (at(/(?:^|\/)(?:collaborators|invitations|memberships|teams)(?:\/|$)/u))
    return OPERATIONS.collaborator;
  if (at(/\/secrets(?:\/|$)/u)) return OPERATIONS.secret;
  if (at(/\/variables(?:\/|$)/u)) return OPERATIONS.variable;
  if (at(/(?:^|\/)(?:gpg_|ssh_signing_)?keys(?:\/|$)/u)) return OPERATIONS.key;
  if (at(/\/merge-upstream$/u)) return OPERATIONS.sync;
  if (at(/\/(?:merge|merges)$/u)) return OPERATIONS.merge;
  if (at(/\/(?:comments|reviews|replies)(?:\/|$)/u)) return OPERATIONS.comment;
  if (at(/\/pulls(?:\/|$)/u)) return OPERATIONS.pr;
  if (at(/\/issues(?:\/|$)/u)) return OPERATIONS.issue;
  if (at(/\/labels(?:\/|$)/u)) return OPERATIONS.label;
  if (at(/\/releases(?:\/|$)/u)) return OPERATIONS.release;
  if (at(/\/(?:dispatches|actions)(?:\/|$)/u)) return OPERATIONS.workflow;
  if (at(/^(?:user|orgs\/[^/]+)\/repos$/u) || at(/\/(?:forks|generate)$/u))
    return OPERATIONS.create;
  if (!at(/^repos\/[^/]+\/[^/]+$/u)) return OPERATIONS.other;
  if (method === 'DELETE') return OPERATIONS.delete;
  const sets = (pattern: RegExp) => fields.some((field) => pattern.test(field));
  if (input || sets(/^(?:visibility=(?!private$)|private=(?!true$))/u)) return OPENED;
  if (sets(/^(?:visibility|private)=/u)) return OPERATIONS.visibility;
  if (sets(/^archived=/u)) return OPERATIONS.archive;
  return sets(/^name=/u) ? OPERATIONS.rename : OPERATIONS.other;
}

function mutationOperation(name: string): GhOperation {
  const marks = /^delete/u.test(name) ? (['irreversible'] as const) : [];
  const of = (found: GhOperation) => ({ ...found, marks });
  if (/merge/iu.test(name)) return of(OPERATIONS.merge);
  if (/comment|review|reply/iu.test(name)) return of(OPERATIONS.comment);
  if (/^(?:close|reopen)(?:Issue|PullRequest)$/u.test(name)) return of(OPERATIONS.close);
  if (/PullRequest/u.test(name)) return of(OPERATIONS.pr);
  if (/Issue/u.test(name)) return of(OPERATIONS.issue);
  if (/Label/u.test(name)) return of(OPERATIONS.label);
  return of(OPERATIONS.other);
}

/** Whether `[host/]owner/repo` or the address of one of its pages is the repository of this remote. */
function isSameRepository(target: string, url: string): boolean {
  const [, host, slug] =
    /^(?:https?:\/\/)?(?:([\w-]+(?:\.[\w-]+)+(?::\d+)?)\/)?([^/]+\/[^/?#]+)/iu.exec(target) ?? [];
  if (slug === undefined || repositorySlug(slug) !== repositorySlug(url)) return false;
  return (
    host === undefined ||
    /^(?:www\.)?github\.com$/iu.test(host) ||
    withoutUserinfo(url).toLowerCase().includes(`//${host.toLowerCase()}/`) ||
    url.toLowerCase().includes(`@${host.toLowerCase()}:`)
  );
}

const TRIAL =
  /^(?: (?:--dry-run|-[uvqn]|--(?:set-upstream|tags|follow-tags|all|verbose|quiet|porcelain|progress|atomic|allow-dirty|no-verify|locked|json|ci|workspaces|provenance|access=\w+|tag=[\w.-]+)|(?:--tag|--access|--package|--workspace|-p|-w) [\w@][\w@./-]*|(?!(?:false|0|null|undefined)(?: |$))[\w@][\w@./:+-]*))+$/u;
/** A trial run in a form known word for word. Anything else may be the real thing. */
const isTrial = (args: readonly string[]): boolean =>
  args.includes('--dry-run') &&
  !args.some((arg) => /\s/u.test(arg)) &&
  TRIAL.test(` ${args.join(' ')}`);

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const nameOf = (word: string) => programName(word).replace(/\.(?:cmd|bat|ps1)$/u, '');
/** The registry as a PowerShell drive. */
const REGISTRY = /^["']?(?:-\w+:)?(?:Registry::)?HK(?:LM|CU|CR|U|CC|EY_[A-Z_]+)(?::|\\)/iu;
const folded = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);
const hostsIn = (text: string) =>
  [
    ...text.matchAll(
      /\b[a-z][a-z0-9+.-]{0,20}:\/\/(?:[^\s@/"'`]*@)?(\[[^\]\s]+\]|[^\s/:?#"'`,;)]+)/giu,
    ),
  ].map(([, host]) => host!);
/** The folder a command stands in and the top of its repository, written as commands. */
const PRINTS_FOLDER = /\$\(\s*pwd\s*\)/gu;
const PRINTS_TOP = /\$?\(\s*git rev-parse --show-toplevel\s*\)/gu;
/** Of this start of the app alone: a line that knew it could write it. */
const TOP = `$sc_${randomUUID().replaceAll('-', '')}`;
/** `D=packages/api` at the very start, or the top of the repository, and `cd "$D"` after it. */
const NAMES_FOLDER = new RegExp(
  `^\\s*([A-Za-z_]\\w*)=(["']?)([\\w./-]+|\\${TOP})\\2[^\\S\\n]*(?:;|&&|\\n)`,
  'u',
);
function withNamedFolder(line: string): string {
  const [set, name, , value] = NAMES_FOLDER.exec(line) ?? [];
  if (set === undefined || value!.startsWith('-') || PLACE_NAME_ALONE.test(name!)) return line;
  const rest = line.slice(set.length);
  const used = new RegExp(`\\$(?:${name}\\b|\\{${name}\\})`, 'gu');
  // Set again, or in quotes that keep it as it is, it may be something else.
  return new RegExp(`\\b${name}\\b`, 'u').test(rest.replace(used, ' ')) || /'[^']*\$/u.test(rest)
    ? line
    : set + rest.replace(used, () => value!);
}
/** Variables that decide what Git reads, but for those that name no file and no program. */
const PLACE_NAMES =
  'HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|XDG_CONFIG_HOME|CDPATH|PWD|TMPDIR|TE?MP|GIT_(?!PAGER\\b|EDITOR\\b|TERMINAL_PROMPT\\b|AUTHOR_|COMMITTER_|TRACE|OPTIONAL_LOCKS\\b)\\w+';
const PLACE_NAME = new RegExp(`\\b(?:${PLACE_NAMES})\\b`, 'gu');
const PLACE_NAME_ALONE = new RegExp(`^(?:${PLACE_NAMES}|PATH)$`, 'iu');
/** What sets a variable that stands beside it as a mere name. */
const SETS_BY_NAME =
  /\b(?:for|select|read|mapfile|readarray|getopts|printf\s+-v|export|declare|typeset|local|readonly|unset|let|eval|setx?)\b|\benv:|\$\{\w+:?=|SetEnvironmentVariable/iu;
/** Windows does not tell `home` from `HOME`. */
const SETS_PLACE = new RegExp(
  `(?:\\benv:[\\\\/]?|(?:^|[\\s;&|(])\\$?)(${PLACE_NAMES})(?:\\s*[-+*/%]?=(?!=)|(?<=env:[\\\\/]?\\w+)\\b)`,
  'giu',
);
/** The ways of only reading a variable. Whatever else names one may set it. */
const READS_VARIABLE =
  /\$(?:env:|(?!env:))\w+\b(?!\s*[-+*/%]?=(?!=))|\$\{(?:env:)?\w+(?::?[-+][^{}]*)?\}(?!\s*=(?!=))|%\w+%/giu;
const SETS_UNKNOWN_NAME =
  /\b(?:export|declare|typeset|readonly|local|read|unset|printf\s+-v)\s+(?:-\w+\s+)*(?:[^\s=;&|]*[$`{]|(?:[^;&|\n]{0,200}\s)?["']?\w*[$`{][^\s=;&|]*=)|(?<![$\w{])env:[\\/]?(?:\s|["']?\w*[$({])|SetEnvironmentVariable\(\s*(?:[^'"\s]|"[^"]*\$)/iu;
/** What makes a new folder, and what may put a repository of someone else's into it. */
const MAKES_FOLDER =
  /\b(?:git\s(?:[^;&|\n]*\s)?(?:clone|init|worktree\s+add)|gh\s+repo\s+clone|mkdir|md|new-item|create-[\w-]+|(?:npm|pnpm|yarn|bun)\s+(?:create|init)|(?:cargo|dotnet|rails|hugo)\s+new|flutter\s+create|startproject)\b/iu;
const COPIES_FOLDER =
  /(?:^|[\s;&|({])(?:mv|cp|ln|tar|unzip|7z|rsync|robocopy|xcopy|move|copy|(?:move|copy)-item|mi|cpi|expand-archive|mklink|curl|wget)\s/iu;

/** The user's folder and the temporary one written as variables, unless the command sets those. */
function withKnownFolders(path: string, changed: ReadonlySet<string>, temp = tmpdir()): string {
  const kept = (...names: string[]) => !names.some((name) => changed.has(name));
  let known = path;
  if (kept('PWD')) known = known.replace(/^(?:\$PWD\b|\$\{PWD\})(?=[\\/]|$)/iu, '.');
  if (kept('HOME', 'USERPROFILE'))
    known = known.replace(/^(?:\$HOME\b|\$\{HOME\}|\$env:USERPROFILE\b|%USERPROFILE%)/iu, () =>
      homedir(),
    );
  if (kept('TMPDIR', 'TEMP', 'TMP'))
    known = known.replace(/^(?:\$env:TE?MP\b|%TE?MP%|\$TMPDIR\b|\$\{TMPDIR\})/iu, (name) =>
      temp === homedir() ? name : temp,
    );
  return known;
}
/**
 * The line without the words of a commit or a pull request, which run nothing. One in double quotes
 * stays when it could hold a command.
 */
function withoutMessages(line: string): string {
  const message =
    /(\b(?:git(?:\.exe)?\s(?:'message'|[^;&|\n'"])*?\s(?:-[a-z]*m|--message)|gh(?:\.exe)?\s(?:'message'|[^;&|\n'"])*?\s(?:--title|--body|--notes|-t|-b|-n))(?:\s+|=))(?!'message')(@'\r?\n[^]*?\r?\n'@|"\$\(cat <<-?\s*(['"])(\w+)\3\r?\n[^]*?\r?\n\s*\4\s*\)"|'[^']*'|"(?:[^"`$\\]|\\[^`$]|\$(?!\())*")/u;
  let text = line;
  for (let i = 0; i < 20; i++) {
    const found = message.exec(text);
    // Inside another text, or a comment, it is no message.
    if (found === null || !OUTSIDE_QUOTES.test(text.slice(0, found.index) + found[1]!)) break;
    text = text.replace(message, "$1'message'");
  }
  for (let i = 0; i < 20; i++) {
    const next = text.replace(HEREDOC_TEXT, '$1$2');
    if (next === text) break;
    text = next;
  }
  return text;
}
const OUTSIDE_QUOTES =
  /^(?:[^'"`\\#]|(?<!\$)'[^']*'|"(?:[^"`\\$]|\$(?!\())*"|\\[^'"\n]|(?<=[^\s;&|(){}<])#)*$/u;
/** A heredoc without expansion that becomes the text of a pull request, a commit or a document. */
const HEREDOC_TEXT =
  /^((?:[^'"`\\<#]|(?<!\$)'[^'\n]*'|"[^"\n\\`]*")*?(?:^|[;&|\n])[^\S\n]*)((?:gh\s(?:pr|issue|release)\s(?:[\w./:=#@,-]+\s|'[^'\n]*'\s|"[^"`$\\\n]*"\s)*(?:--body-file|--notes-file|-F)\s-|git\scommit\s(?:-[aqsv]+\s)*(?:-F|--file)\s-|cat\s*>{1,2}\s*[\w./-]+\.(?:md|txt)))[^\S\n]*<<-?(['"])(\w+)\3[^\S\r\n]*(?=\r?\n)[^]*?\n\t*\4(?=\r?\n|$)/u;

/** The folders of a package manager's workspace that `member` names, by path or by name. */
function workspaceFolders(root: string, member: string, late: () => boolean): string[] {
  const direct = join(root, member);
  if (member !== '*' && isFile(join(direct, 'package.json'))) return [direct];
  const read = (path: string): { name?: unknown; workspaces?: unknown } => {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as { name?: unknown; workspaces?: unknown };
    } catch {
      return {};
    }
  };
  const { workspaces } = read(join(root, 'package.json'));
  const listed = Array.isArray(workspaces)
    ? workspaces
    : ((workspaces as { packages?: unknown } | undefined)?.packages ?? []);
  let pnpm = '';
  try {
    pnpm = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
  } catch {
    // Only pnpm keeps one.
  }
  const patterns = [
    ...(Array.isArray(listed) ? listed.map(String) : []),
    ...[...pnpm.matchAll(/^[^\S\r\n]*-\s*["']?([^"'\s#]+)/gmu)].map(([, pattern]) => pattern!),
  ];
  return [...new Set(patterns)]
    .flatMap((pattern) => {
      if (late()) return [];
      const parent = join(root, pattern.replace(/\/\*{1,2}$/u, ''));
      if (!pattern.includes('*')) return [parent];
      try {
        return readdirSync(parent).map((name) => join(parent, name));
      } catch {
        return [];
      }
    })
    .filter((folder) => !late() && isFile(join(folder, 'package.json')))
    .filter((folder) => member === '*' || read(join(folder, 'package.json')).name === member)
    .slice(0, 30);
}

/** A path the shell only works out while running. */
const undecided = (path: string) => /[$%`]|\{\}/u.test(path);
const nativePath = (path: string) => {
  const home = /^~(?=[\\/]|$)/u.test(path) ? homedir() + path.slice(1) : path;
  // Git Bash writes `C:\x` as `/c/x`.
  return process.platform === 'win32'
    ? home.replace(/^\/([a-z])(?=\/|$)/iu, (_match, drive: string) => `${drive}:/`)
    : home;
};
const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};
const isFolder = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** The real place of a path, through the links of the part that exists. */
function realPath(path: string): string {
  let existing = resolve(path);
  // Longer than any system takes, it cannot be there.
  if (existing.length > 4_096) return existing;
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...rest);
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return resolve(path);
      rest.unshift(basename(existing));
      existing = parent;
    }
  }
}

function isAtOrBelow(root: string, path: string): boolean {
  const from = relative(root, path);
  return from === '' || (!/^\.\.(?:[\\/]|$)/u.test(from) && !isAbsolute(from));
}

const HARMLESS_OVERRIDE =
  /^(?:user\.(?:name|email)|color\..+|advice\..+|core\.(?:quotepath|autocrlf|longpaths|safecrlf)|commit\.gpgsign|tag\.gpgsign|init\.defaultbranch|i18n\..+|log\..+|core\.pager=(?:cat)?$|core\.editor=true$)(?:=|$)/iu;

/** What may stand before the name of a Git command and changes nothing it reads. */
const GIT_OPTION =
  /^(?:-[pPvh]|--(?:paginate|no-pager|no-optional-locks|no-advice|no-lazy-fetch|no-replace-objects|(?:literal|glob|noglob|icase)-pathspecs|version|help|(?:html|man|info|exec)-path))$/u;
/** The options told apart below. Git takes any clear beginning of one: `--har` is `--hard`. */
const TOLD_APART =
  '--hard --force --dry-run --discard-changes --staged --worktree --global --system --file --unset --edit --remove-section --rename-section --create --force-create --track --move --copy --set-upstream --set-upstream-to --unset-upstream --upload-pack --exec --template --extcmd --open-files-in-pager --config'.split(
    ' ',
  );
function writtenOut(arg: string): string {
  const [name = ''] = arg.split('=', 1);
  if (!/^--[a-z]/u.test(name) || TOLD_APART.includes(name)) return arg;
  const whole = TOLD_APART.find((option) => option.startsWith(name));
  return whole === undefined ? arg : whole + arg.slice(name.length);
}
/** Whether it is handed a program, or hooks and settings of someone's choosing. */
const startsProgram = (sub: string, args: readonly string[]): boolean => {
  const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
  if (/^(?:clone|init|fetch|pull|ls-remote|archive)$/u.test(sub))
    return (
      has(/^--(?:upload-pack|template|exec)(?:=|$)/u) ||
      (sub === 'clone' &&
        (has(/^-[a-z]*u/u) ||
          args.some((arg, i) => {
            const [, joined] = /^(?:-c|--config=)([^]+)$/u.exec(arg) ?? [];
            const set = /^(?:-c|--config)$/u.test(args[i - 1] ?? '') ? arg : joined;
            return set !== undefined && !HARMLESS_OVERRIDE.test(set);
          })))
    );
  if (sub === 'difftool') return has(/^(?:-x|--extcmd)/u);
  return sub === 'grep' && has(/^(?:-O|--open-files-in-pager)/u);
};
/** `xargs git`: what it does is piped in as well. */
const isBareGit = (segment: readonly string[]): boolean =>
  nameOf(segment[0]!) === 'git' && gitCall(segment).sub === undefined;

/** Whether a push that names no place may go elsewhere after it than the settings now say. */
function movesBranch(segment: readonly string[]): boolean {
  const name = nameOf(segment[0]!);
  if (name === 'gh') return segment[1] === 'pr' && segment[2] === 'checkout';
  if (name !== 'git') return false;
  const { sub = '', args } = gitCall(segment);
  if (/^(?:pull|fetch)$/u.test(sub)) return args.some((arg) => arg === '--set-upstream');
  if (sub === 'branch')
    return args.some((arg) =>
      /^(?:-[a-zA-Z]*[utmMcCf]|--(?:set-|unset-|track|move|copy|force))/u.test(arg),
    );
  // `git checkout -- file` and `git checkout .` stay.
  if (sub === 'checkout') return args.length > 0 && !args.includes('--') && args[0] !== '.';
  return !KEEPS_BRANCH.has(sub);
}
const KEEPS_BRANCH = words(
  'add am apply blame cat-file cherry-pick clean clone commit config describe diff difftool format-patch gc grep init lfs log ls-files ls-remote ls-tree merge merge-base mv notes push rebase reflog remote reset restore rev-list rev-parse revert rm shortlog show show-ref stash status submodule tag',
);

const CHANGES_FOLDER = /^(?:cd|chdir|pushd|sl|set-location|push-location)$/u;
const folderIn = (segment: readonly string[]): string | undefined =>
  segment.slice(1).find((word) => !word.startsWith('-') && !/^\/d$/iu.test(word));
/** Options of `Start-Process` that take a value and say nothing of what runs. */
const START_VALUE = /^-(?:wo\w*|wi\w*|redirect\w*|cred\w*|verb?)(?::.*)?$/iu;
const START_SWITCH = /^-(?:a|ar\w*|f|fi\w*|nonew\w*|wait|pas\w*|usen\w*|load\w*)$/iu;
/** The folder a program is started in, where an option says so. */
function startFolder(name: string, segment: readonly string[]): string | undefined {
  const option =
    name === 'sudo'
      ? /^(?:-D|--chdir)(?:=(.+))?$/u
      : /^(?:start|start-process|saps|start-job|start-threadjob|pwsh|powershell)$/u.test(name)
        ? /^(?:-(?:wo\w*|wd)|\/d)(?::(.+))?$/iu
        : null;
  const at = option === null ? -1 : segment.findIndex((word) => option.test(word));
  return at < 0 ? undefined : (option!.exec(segment[at]!)![1] ?? segment[at + 1] ?? '$');
}

/**
 * The `cd` commands of a line that surely run, and for all that follows: those a step begins with, or
 * every one of a line that is one step. Null for a line with groups, pipes, loops or another shell.
 */
function stepsOf(text: string, shell: Shell): ReadonlySet<string> | null {
  // Quotes around a plain word say nothing; whatever else stands in them does not count.
  const line = text
    .replace(/'([^']*)'|"([^"]*)"/gu, (whole, one?: string, two?: string) => {
      const word = one ?? two ?? '';
      return /^[\w./\\:~$ -]*$/u.test(word) ? word : whole.includes('$(') ? '(' : 'text';
    })
    .replace(/\r/gu, '');
  const steps = line.split(shell === 'cmd' ? /&(?!&)/u : /[;\n]/u);
  if (
    /[(){}|<`'"#]/u.test(line) ||
    /\\['"]/u.test(text) ||
    (shell !== 'cmd' && /(?<![&>])&(?![&>\d])/u.test(line)) ||
    steps.some((step) =>
      /^\s*(?:if|elif|else|then|for|foreach|while|until|do|case|select|switch|function|trap|exit|return|eval|iex|invoke-expression|\S*?(?:bash|sh|zsh|dash|ksh|fish|cmd|pwsh|powershell)(?:\.exe)?)(?=\s|$)/iu.test(
        step,
      ),
    ) ||
    /&&\s*(?:eval|iex|\S*?(?:bash|sh|zsh|cmd|pwsh|powershell)(?:\.exe)?)\s/iu.test(line)
  )
    return null;
  const all = steps.map((step) =>
    step.split('&&').map((part) => part.trim().replace(/\s+/gu, ' ')),
  );
  const [sure, maybe] =
    all.length === 1
      ? [all[0]!, []]
      : [all.map(([first]) => first!), all.flatMap((x) => x.slice(1))];
  // With a word too many, `cd` stays.
  return new Set(
    sure.filter((part) => /^\S+(?: -\S+| \/d)* [^\s-]\S*$/iu.test(part) && !maybe.includes(part)),
  );
}

/** The line without here-strings and comments, read as PowerShell does: from the left. */
const withoutPowerShellTexts = (text: string): string =>
  text.replace(
    /@(['"])[^\S\r\n]*\r?\n(?:[^]*?\n)?\1@|'[^']*'|"(?:[^"`]|`[^])*"|`[^]|<#[^]*?#>|(?<![^\s;&|(){}])#[^\n]*/gu,
    (part) => (part.startsWith('@') ? '0' : /^(?:#|<#)/u.test(part) ? '' : part),
  );
/** `vercel@latest`: the same program. */
const withoutVersion = (words: readonly string[]): string[] =>
  words.map((word, i) => (i === 0 ? word.replace(/(?<=[^\\/])@[^\\/]*$/u, '') : word));
const withoutUserinfoIn = (line: string): string => line.replace(/\/\/[^@/\s]*@/u, '//');

function gitCall(segment: readonly string[]) {
  const dirs: string[] = [];
  let overrides = false;
  let i = 1;
  for (; i < segment.length && segment[i]!.startsWith('-'); i++) {
    const option = segment[i]!;
    if (option === '-C') dirs.push(segment[++i] ?? '$');
    else if (option === '-c') overrides ||= !HARMLESS_OVERRIDE.test(segment[++i] ?? '');
    else if (/^-c./u.test(option)) overrides ||= !HARMLESS_OVERRIDE.test(option.slice(2));
    else if (!GIT_OPTION.test(option)) {
      overrides = true;
      if (/^--(?:git-dir|work-tree|config-env|namespace|attr-source|super-prefix)$/u.test(option))
        i++;
    }
  }
  const sub = segment[i]?.toLowerCase();
  return { sub, args: segment.slice(i + 1).map(writtenOut), dirs, overrides };
}

const readsConfig = (args: readonly string[]): boolean => {
  const plain = args.filter((arg) => !arg.startsWith('-'));
  return (
    args.some((arg) => /^(?:--get.*|--list|-l)$/u.test(arg)) ||
    /^(?:get|list)$/u.test(plain[0] ?? '') ||
    (plain.length === 1 && !args.some((arg) => /^(?:--unset|--edit|-e|--remove)/u.test(arg)))
  );
};

/** Whether a push after it may go elsewhere than the settings now say. */
const changesRemotes = (sub: string | undefined, args: readonly string[]): boolean =>
  (sub === 'remote' &&
    /^(?:add|set-url|remove|rm|rename)$/u.test(args.find((arg) => !arg.startsWith('-')) ?? '')) ||
  (sub === 'config' &&
    !readsConfig(args) &&
    args.some((arg) =>
      /^(?:(?:remote|url)\.|push\.default$|branch\..+\.(?:remote|pushremote|merge)$|include(?:if\..+)?\.path$|--(?:remove|rename)-section$|--edit$|-e$|edit$)/iu.test(
        arg,
      ),
    ));

/** Besides those of its own command, these run whenever Git writes its index or a branch. */
function hooksRunBy(sub = ''): RegExp {
  const own =
    sub === 'push'
      ? 'pre-push'
      : /^(?:fetch|gc|maintenance)$/u.test(sub)
        ? 'pre-auto-gc'
        : /^(?:commit|merge|pull|cherry-pick|revert|rebase|am)$/u.test(sub)
          ? '(?:applypatch|commit|prepare-commit)-msg|pre-(?:applypatch|auto-gc|commit|merge-commit|rebase)|post-(?:applypatch|commit|merge|checkout|rewrite)'
          : /^(?:checkout|switch|worktree|clone|submodule|bisect|stash)$/u.test(sub)
            ? 'post-checkout'
            : 'sendemail-validate';
  return new RegExp(`^(?:${own}|post-index-change|reference-transaction|fsmonitor-watchman)$`, 'u');
}
