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
  unreadReasons,
  withoutUserinfo,
  type GitBaseline,
  type GitRead,
  type GitState,
} from './command-review-git';
import type { RequestNeed, RequestOperation } from './command-review-request';
import { isAppSignInFileName, isSprintCoderStatePath } from './path-guard';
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
/** Folders one line may be in, or one script be started in. */
const MAX_PLACES = 8;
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
/** Change what is noted of a file, and run nothing in it. */
const NOTES_ONLY = words('chmod chown chgrp');
/** Move a file and run nothing in it: a command after them may, under the name it then has. */
const MOVERS = words('mv move move-item mi ren rename rename-item rni');
const READERS = words(
  'cat type gc get-content more less head tail bat strings xxd od hexdump base64 cp copy copy-item grep egrep rg findstr select-string sls awk sed sort nl tac curl certutil openssl jq diff',
);
/** Tools that only take a file's name, and options that hand one to the program under test. */
const NAMES_FILES = words(
  'ls dir gci get-childitem test test-path touch rm del ri remove-item mkdir echo write-host write-output stat chmod ssh scp sftp ssh-add ssh-keygen git gh',
);
const SECRET_FILE =
  /(?:^|[\\/:=@<])(?:\.e(?:nv)?\*|\.env(?:\.(?!example\b|sample\b|template\b|dist\b)[\w.*-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.pgpass|[._]netrc|\.git-credentials|\.?credentials(?:\.json)?|secrets?\.(?:sh|env|json|ya?ml|toml|ini|txt|ps1)|(?![\w.-]*\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|cs|swift|md|css|html)$)[\w.-]*(?:private[-_]?key|service[-_]?account)[\w.-]*|[\w.-]+\.(?:pem|key|p12|pfx|jks|keystore))$|(?:^|[\\/])\.(?:ssh|aws|gnupg|kube)(?:$|[\\/](?!.*\.pub$))|[\\/]gh[\\/]hosts\.yml$|(?:^|[\\/])\.(?:codex[\\/]auth|docker[\\/]config)\.json$/iu;
/**
 * Where tools keep a sign-in under a name that alone says nothing: gh and gcloud on Windows, az, the
 * app's own data and what was typed into PowerShell.
 */
const SIGN_IN_PLACE =
  /[\\/]GitHub CLI[\\/]hosts\.yml$|(?:\.config|AppData[\\/]Roaming|\$env:APPDATA\}?|%APPDATA%)[\\/]gcloud(?:$|[\\/])|(?:~|\$\{?HOME\}?|\$env:(?:USERPROFILE|HOME)\}?|%USERPROFILE%|(?:[\\/]|^)(?:Users|home)[\\/][^\\/]+)[\\/]\.azure(?:$|[\\/])|(?:AppData[\\/]Roaming|\$env:APPDATA\}?|%APPDATA%|Application Support|\.config)[\\/]Sprint[ -]?Coder(?:$|[\\/])|ConsoleHost_history\.txt$|[\\/]PSReadLine[\\/][^\\/]*history\.txt$/iu;
/** A browser keeps `Cookies` and the like in its own data folder; elsewhere the name is ordinary. */
const APP_DATA =
  /(?:^|[\\/])(?:AppData|Application Support|\.config|\.mozilla)[\\/]|(?:\$env:|\$\{env:|%)(?:LOCAL)?APPDATA\b/iu;
const namesSignIns = (path: string): boolean =>
  SIGN_IN_PLACE.test(path) ||
  (APP_DATA.test(path) && isAppSignInFileName(path.split(/[\\/]/u).at(-1)!.toLowerCase()));
/** What follows the name of a password tool when it is asked for something. */
const SECRET_TOOLS: ReadonlyMap<string, RegExp> = new Map([
  ['op', /^(?:read|item|document|run|inject|signin|vault)$/u],
  ['vault', /^(?:read|kv|list|login|token|write|secrets)$/u],
  ['pass', /^(?:show|ls|list|grep|find|otp|-c\d*|--clip(?:=.*)?)$/u],
  ['bw', /^(?:get|list|export|unlock|login|serve)$/u],
]);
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
  /(?:^|[\s;&|"'({])(?:\$env:)?(?:GIT_(?!PAGER\b|EDITOR\b|TERMINAL_PROMPT\b|AUTHOR_|COMMITTER_|TRACE|OPTIONAL_LOCKS\b)\w+|MAKEFILES|LD_\w+|DYLD_\w+|BASH_ENV|ENV|PROMPT_COMMAND|PERL5OPT|RUBYOPT|PYTHONSTARTUP|PATHEXT|ComSpec|npm_config_(?:script_shell|node_options|git|globalconfig|userconfig))\s*=(?!=)/iu;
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
/**
 * `$x = 'text'` in PowerShell, without a command to run inside. A text alone is only printed, or
 * goes into a file.
 */
const ASSIGNS_TEXT =
  /(?:(?:^|[\n;{(])[^\S\n]*(?:\[[\w.]+\])?\$[\w:{}]+[^\S\n]*\+?=|(?:^|[\n;{])|\[(?:System\.)?(?:IO|Drawing)\.[\w.]+\]::\w+\()[^\S\n]*(?:'([^'\n]*)'|"([^"`(\n]*)")[^\S\n]*(?=$|[\r\n;})]|\|\s*(?:set-content|add-content|out-file|out-null)\b)/giu;
/** `@('a/b', 'c/d')` or `$x = 'a/b', 'c/d'`. */
const LISTS_TEXTS =
  /(?:@\(|=)\s*((?:'[^'\n]*'|"[^"`(\n]*")(?:\s*,\s*(?:'[^'\n]*'|"[^"`(\n]*"|\d+))+)\s*(?=\)|[\r\n;]|$)/gu;
/** `$($s[0])` or `$($x.Name)`, which only takes a part of a value. */
const TAKES_PART = /\$\(\$\w+(?:\[\d+\]|\.[A-Za-z_]\w*)\)/gu;
/** Stands for one while texts are looked for: they may hold no `(`. */
const PART = '\u{e000}';
/** `$tool`, `g${x}it` or `%x%`: the name is only known while it runs. A folder before it may vary. */
const NAMED_IN_PART = /^[$%]|[^\\/]*(?:\$|[%!][^%!\\/]+[%!])[^\\/]*$/u;
/** `r[m] -rf x`: which program that is, the files decide. */
const NAMED_BY_FILES = /^(?!\[)[^]*[*?[][^\\/]*$/u;
/** The same in PowerShell, where only `&` or `.` runs it. */
const RUNS_NAMED_BY_VARIABLE =
  /(?:^|[;|({=\n]|&&)[^\S\n]*[&.]\s*(?:\(|\$(?!env:(?:ProgramFiles|LOCALAPPDATA|APPDATA)[\\/][\w.\\/-]*(?:[\s;|&)]|$))|["“”„][^"“”„\n]*[$`][^"“”„\\/\n]*["“”„])/iu;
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
/**
 * All the waiting for Git of one collection. A question may take 10 s twice, so one that had to be
 * asked again still leaves time to compare what was read.
 */
const MAX_COLLECT_MS = 30_000;
/** Options of `kubectl` and `oc` whose value is the next word. */
const KUBE_VALUE =
  /^(?:-n|-s|-v|--(?:namespace|context|cluster|user|kubeconfig|server|token|as|as-group|as-uid|username|password|certificate-authority|client-certificate|client-key|request-timeout|cache-dir|tls-server-name|profile|profile-output|log-flush-frequency|loglevel|kuberc|as-user-extra))$/u;

/** The command as the reviewer reads it, and everything Main itself can tell about it. */
export async function readCommandMaterials(
  target: CommandReviewTarget,
  roots: readonly string[],
  baseline: GitBaseline | undefined,
  { signal, limitMs = MAX_COLLECT_MS }: Readonly<{ signal?: AbortSignal; limitMs?: number }> = {},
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
  // One limit for all the waiting, on top of the one each question to Git has.
  const limit = AbortSignal.timeout(limitMs);
  const stop = signal ? AbortSignal.any([signal, limit]) : limit;
  const stopped = new Promise<void>((done) => {
    if (stop.aborted) done();
    else stop.addEventListener('abort', () => done(), { once: true });
  });
  for (let round = 0; ; round++) {
    const current = reader();
    const materials = current.read();
    if (current.missing.size === 0 || round === MAX_ROUNDS) {
      // What could not be asked may be answered the next time: no refusal of it is to be kept.
      const passing = [...states.values()].includes(null);
      return {
        ...materials,
        ...(passing ? { digest: `${materials.digest}:${unique}` } : {}),
        isCurrent: () => reader().read().digest === materials.digest,
      };
    }
    const readAll = Promise.all(
      [...current.missing].map(async (folder) => {
        // What cannot be asked stays unknown, and what is not compared is nobody's.
        const read = await readGitState(folder, target.env, undefined, stop).catch(() => null);
        states.set(folder, read);
        if (read?.state && !stop.aborted)
          await baseline?.prepare?.(read.state, stop).catch(() => undefined);
      }),
    );
    await Promise.race([readAll, stopped]);
    if (stop.aborted) {
      // Nothing is confirmed: a repository may have been read and not yet compared.
      const cut = reader().read();
      const marks = [...new Set([...cut.marks, 'opaque' as const])].sort();
      return { ...cut, marks, digest: `${cut.digest}:${unique}`, isCurrent: () => false };
    }
  }
}

type Source = 'line' | 'script';
type Shell = boolean | 'cmd';

class MaterialReader {
  private readonly marks = new Set<CommandMark>();
  private readonly files = new Map<string, string>();
  private readonly found: { path: string; text: string }[] = [];
  private readonly seen = new Set<string>();
  /** The folders each script was read in. */
  private readonly scripts = new Map<string, Set<string>>();
  private readonly repositories = new Map<string, GitState>();
  private readonly destinations = new Set<string>();
  private readonly changed = new Set<string>();
  private readonly realRoots: readonly string[];
  private usesGit = false;
  private hidden = false;
  private readonly asks = new Map<string, RequestNeed>();
  /** Files the line itself writes, and hooks nobody saw before: both have to be told apart below. */
  private readonly writes = new Set<string>();
  /** Folders into which the line puts files it does not name, and what their names may be. */
  private readonly fills: { folder: string; named: RegExp }[] = [];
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
  /** Whether the shell text read last ends in another folder, and the scripts that do. */
  private moved = false;
  private readonly movers = new Set<string>();
  /** Whether each package.json has the script that was asked for. */
  private readonly packages = new Map<string, boolean>();
  private readonly loop: Loop | undefined;
  private readonly deadline = performance.now() + MAX_READ_MS;

  constructor(
    private readonly target: CommandReviewTarget,
    roots: readonly string[],
    private readonly baseline: GitBaseline | undefined,
    private readonly states: ReadonlyMap<string, GitRead>,
    private readonly unique: string,
  ) {
    this.realRoots = roots.map(realPath);
    this.loop = loopOf(target.shellLine ?? '');
  }

  read(): CommandMaterials {
    try {
      this.readTarget();
    } catch {
      // Not expected. A command nobody could read is refused as such, and not left without a word.
      this.unsettled = true;
      this.marks.add('opaque');
    }
    return this.materials();
  }

  private readTarget(): void {
    const { executable, argv, cwd } = this.target;
    const program = programName(executable);
    const powerShell =
      POWERSHELLS.has(program) || (process.platform === 'win32' && !POSIX_SHELLS.has(program));
    if ((this.target.shellLine ?? argv.join(' ')).length > MAX_LINE_CHARS) this.marks.add('opaque');
    else if (this.target.shellLine !== undefined)
      this.readShell(
        withNamedFolders(
          withoutMessages(this.target.shellLine, powerShell)
            .replace(powerShell ? GETS_FOLDER : PRINTS_FOLDER, '$PWD')
            .replace(JOINS_FOLDER, '"$PWD/$1$2$3"')
            .replace(PRINTS_TOP, () => TOP),
          powerShell,
          cwd,
        ),
        powerShell,
        [cwd],
        'line',
      );
    else {
      const quoted = [executable, ...argv].map((word) => `'${word.replaceAll("'", "'\\''")}'`);
      this.readShell(quoted.join(' '), false, [cwd], 'line');
      this.readText(argv.join(' '), 'line');
      this.readPipes(argv.join(' '));
    }
  }

  private materials(): CommandMaterials {
    const { executable, argv, cwd } = this.target;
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
      [...this.files.keys()].some(
        (path) =>
          this.writes.has(folded(path)) ||
          this.fills.some(
            ({ folder, named }) =>
              isAtOrBelow(folder, folded(path)) &&
              named.test(relative(folder, folded(path)).split(/[\\/]/u)[0]!),
          ),
      )
    )
      this.marks.add('opaque');
    if (
      this.missing.size > 0 ||
      (this.readsGit && [...this.touched].some((name) => !/^(?:ENV|PWD|TMPDIR|TE?MP)$/u.test(name)))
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
    // For a test that fails where no one can look; never written anywhere.
    if (this.usesGit && this.marks.has('opaque'))
      unreadReasons.push(
        `opaque: missing ${this.missing.size}, unsettled ${this.unsettled}, hidden ${this.hidden}, new ${[...this.planted.values()].flat()}`,
      );
    if (unreadReasons.length > 20) unreadReasons.shift();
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
      if (holdsSecret(path!)) this.credential();
      if (/\.sql$/iu.test(path!)) this.readSql(path!, [this.target.cwd]);
    }
    if (
      /\bIO\.(?:File|Directory)\]::(?:Delete|Move)|\.["']?Delete(?:File|Folder)?["']?\(/iu.test(
        text,
      )
    )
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
    if (path.startsWith(START)) return this.target.cwd + path.slice(START.length);
    return withKnownFolders(path, this.touched, this.target.env, temp);
  }

  /** Notes the variables this may set that decide where Git and the paths of the line look. */
  private readNames(text: string): void {
    const left = text.replace(/["'\\^`]/gu, '').replace(READS_VARIABLE, ' ');
    if (SETS_BY_NAME.test(left))
      for (const [name] of left.matchAll(PLACE_NAME)) this.touched.add(name);
    for (const [, name] of left.matchAll(SETS_PLACE)) this.touched.add(name!.toUpperCase());
    if (SETS_UNKNOWN_NAME.test(text)) this.touched.add('?');
    // Folders of the system in PowerShell: the value stands only where nothing is set at all.
    if (
      this.touched.has('?') ||
      /\benv:|SetEnvironmentVariable/iu.test(left.replace(SETS_OTHER_VARIABLE, ' '))
    )
      this.touched.add('ENV');
  }

  private readPipes(text: string): void {
    if (PIPED_INTO_SHELL.test(text)) this.marks.add('opaque');
  }

  private readShell(
    text: string,
    shell: Shell,
    from: readonly string[] | null,
    source: Source,
  ): void {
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
      return all.length > MAX_PLACES ? null : all;
    };
    const go = (to: string | undefined, surely: boolean) => {
      const next = to === undefined ? null : this.foldersFrom(cwds, to);
      if (next === null || (cwds === null && !surely)) cwds = null;
      else cwds = surely && next.every(isFolder) ? next : either(cwds ?? [], next);
      been = been === null || cwds === null ? null : either(been, cwds);
    };
    const segments = shellDenySegments(text, shell, 0, undefined, () => {
      if (source === 'line') this.marks.add('opaque');
    });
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
    const hereStrings: string[] = [];
    const bare =
      shell === true ? withoutPowerShellTexts(text, hereStrings).replace(TAKES_PART, PART) : '';
    const assigned =
      !/@['"]|"[^"\n]*\$\([^)"\n]*["']|[‘’‚‛“”„]/u.test(bare) &&
      /^(?:[^'"]|'[^'\n]*'|"[^"\n]*")*$/u.test(bare)
        ? [
            ...[...bare.matchAll(ASSIGNS_TEXT)].map(([, one, two]) => one ?? two!),
            ...[...bare.matchAll(LISTS_TEXTS)].map(([, list]) =>
              list!.replace(/['"]/gu, '').replace(/\s+/gu, ' '),
            ),
            ...hereStrings,
          ]
            // The words of a command hold `$` where the expression stood.
            .map((text) => text.replaceAll(PART, '$'))
            .filter((text) => !holdsSecret(text))
        : [];
    const batch = shell === 'cmd' || names.includes('cmd');
    // In PowerShell `$x` alone only prints; elsewhere it is what runs.
    const variables = shell !== true || names.some((name) => POSIX_SHELLS.has(name));
    if (source === 'line')
      for (const [, path] of text.matchAll(REDIRECTS))
        if (!this.overtime()) this.readWrite(path!, cwds);
    let wrapper: readonly string[] = [];
    let wrapped = false;
    let stays = true;
    let pushed = 0;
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
      const said = segment.length === 1 || /,/u.test(segment[0]!) ? segment.join(' ') : '';
      if (said && assigned.includes(said)) return void assigned.splice(assigned.indexOf(said), 1);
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
        if (CHANGES_FOLDER.test(name)) {
          stays = false;
          return go(folderIn(segment), false);
        }
        const sent = this.sendings;
        // `-execdir` runs it where the file lies.
        const there = /^-(?:execdir|okdir)$/u.test(wrapper[at - 1]!) ? null : cwds;
        this.readCommand(segment, there, guess ? 'script' : source);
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
      if (/^(?:popd|pop-location)$/u.test(name) || (name === 'cd' && segment[1] === '-')) {
        pushed--;
        return void (cwds = been);
      }
      if (CHANGES_FOLDER.test(name)) {
        if (/^push/u.test(name)) pushed++;
        else stays = false;
        const to = folderIn(segment);
        if (to !== undefined && REGISTRY.test(to)) this.setting();
        return go(to, steps?.has(segment.join(' ')) === true);
      }
      // `cd..` and `cd\` of PowerShell and cmd.
      if (/^(?:cd|chdir)[.\\/=,]/iu.test(segment[0]!)) {
        stays = false;
        return go(undefined, false);
      }
      if (shell === true && name === 'start' && segment.some((word) => /[\s,]/u.test(word)))
        this.readRunner('start-process', segment.slice(1), cwds, source);
      // The program it starts, listed on its own below, works there.
      const elsewhere = startFolder(name, segment);
      if (elsewhere !== undefined) go(elsewhere, false);
      if (source === 'line' && segment[0]!.includes('{}')) this.marks.add('opaque');
      // cmd looks for `x.bat` where it stands before it looks anywhere else.
      if (batch && !/[\\/]/u.test(segment[0]!))
        for (const cwd of cwds ?? [])
          if (['.exe', '.cmd', '.bat'].some((end) => isFile(join(cwd, segment[0]! + end))))
            this.readProgram(segment[0]!, [cwd], source);
      if (
        source === 'line' &&
        (variables ? NAMED_IN_PART : /^[^\s\\/]*[%!]\w+[%!][^\s\\/]*$/u).test(segment[0]!)
      )
        if (shell !== true || !/^\$\w+[.:[+-]/u.test(segment[0]!)) this.marks.add('opaque');
      if (
        source === 'line' &&
        variables &&
        NAMED_BY_FILES.test(segment[0]!) &&
        segment[1]?.startsWith('-')
      )
        this.marks.add('opaque');
      this.moved = false;
      this.readCommand(segment, cwds, source, editsGit);
      // One read into this shell may have left it in another folder.
      if (/^(?:\.|source|import-module|ipmo)$/u.test(name) || /\.ps1$/iu.test(segment[0]!))
        if (this.moved) {
          stays = false;
          go(undefined, false);
        }
      this.moved = false;
    });
    this.moved = !stays || pushed > 0;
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
    if (this.loop?.variable.test(word) && from !== null) {
      const { variable, values, posix } = this.loop;
      const each = values.map((value) => word.replace(variable, value));
      if (each.some(undecided)) return null;
      const all = from.flatMap((folder) =>
        each.flatMap((path) => foldersAt(resolve(folder, path), posix)),
      );
      return all.length === 0 || all.length > MAX_PLACES ? null : [...new Set(all)];
    }
    const native = nativePath(word);
    if (undecided(word) || (from === null && !isAbsolute(native))) return null;
    return [...new Set((from ?? ['.']).map((folder) => resolve(folder, native)))];
  }

  /** These folders, and those the paths lead to from them. */
  private anyOf(from: readonly string[] | null, paths: readonly string[]): string[] | null {
    const all = paths.map((path) => this.foldersFrom(from, path));
    if (from === null || all.includes(null)) return null;
    const folders = new Set([...from, ...all.flatMap((some) => some!)]);
    return folders.size > MAX_PLACES ? null : [...folders];
  }

  /** A command found inside another one's arguments. */
  private readInner(text: string, cwds: readonly string[] | null, source: Source): void {
    if (this.depth >= 4) return void this.marks.add('opaque');
    this.depth++;
    this.readShell(text, false, cwds, source);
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
        for (const at of [cwd, ...workspaceFolders(cwd, '*', () => this.overtime(), false)])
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
    if (name === 'docker-compose') this.showCompose(args, cwds);
    else if (name === 'docker' && args.includes('compose'))
      this.showCompose(args.slice(args.indexOf('compose') + 1), cwds);
    if (/^(?:import-module|ipmo)$/u.test(name))
      for (const arg of args)
        if (SCRIPT.test(arg) || /[\\/]/u.test(arg)) this.readProgram(arg, cwds, source);
    // One of the Workspace's own that only bears the name.
    if (/[\\/]/u.test(word) && (/^(?:git|gh|node)$/u.test(name) || PACKAGE_MANAGERS.has(name)))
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
    const inner = starts ? startedBy(args) : [...args];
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
      // `publishToMavenLocal` stays on this computer.
      if (has(/(?:^|:)(?:deploy|publish(?!\w*ToMavenLocal$)\w*)$/u)) publish();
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
      // The values of the options before the verb are not the verb.
      const words = args.filter(
        (arg, i) => !arg.startsWith('-') && !KUBE_VALUE.test(args[i - 1] ?? ''),
      );
      const [verb = '', ...what] = words.map((word) => word.toLowerCase());
      if (has(/^delete$/u)) destroy();
      else if (verb && !/^(?:get|describe|logs?|explain|version|config|diff|top)$/u.test(verb))
        deploy();
      // The value of an option may stand before it: `get -o yaml secret app`.
      if (
        (verb === 'get' &&
          (what.some((word) => /(?:^|[,/])secrets?(?:$|[,./?])/u.test(word)) ||
            has(/^--raw=.*\/secrets?(?:$|[/?])/iu))) ||
        (verb === 'config' && has(/^--raw(?:=true)?$/u))
      )
        this.credential();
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
    quoted = false,
  ): void {
    // In a program's text `PASS` or `vault opened` is a word, unless a command of the tool follows.
    const tool = quoted ? SECRET_TOOLS.get(name) : undefined;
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
      /^(?:get-credential|get-storedcredential|vaultcmd)$/u.test(name) ||
      (/^(?:op|vault|pass|bw)$/u.test(name) &&
        (!quoted ||
          args.some(
            (arg, i) =>
              tool!.test(arg) &&
              args.slice(0, i).every((p, j) => p.startsWith('-') || args[j - 1]?.startsWith('-')),
          ))) ||
      (source === 'line' && SECRET_FILE.test(word)) ||
      ((source === 'line' ? !NAMES_FILES.has(name) : READERS.has(name)) &&
        read.some(
          (arg, i) =>
            (SECRET_FILE.test(arg) || this.readsSignIns(arg)) &&
            !/^--env-file/u.test(arg) &&
            !/^--env-file$/u.test(args[i - 1] ?? ''),
        ))
    )
      this.credential();
  }

  /** A sign-in some program keeps. What lies in the Workspace is the Workspace's own. */
  private readsSignIns(arg: string): boolean {
    const path = nativePath(this.known(arg));
    if (!isAbsolute(path)) return namesSignIns(arg);
    // The data folder may be anywhere: Main tells the guard where.
    return !this.inside(path) && (namesSignIns(arg) || isSprintCoderStatePath(path));
  }

  private readDelete(
    name: string,
    args: readonly string[],
    cwds: readonly string[] | null,
    source: Source,
    quoted = false,
  ): void {
    let targets: string[];
    let recursive = true;
    const plain = args.filter((arg) => !arg.startsWith('-') && !/^\/[a-z]$/iu.test(arg));
    if (
      /^(?:format-volume|clear-disk|diskpart|clear-recyclebin|shred)$/u.test(name) ||
      // In a program's text `dd MMM yyyy` and `format C: …` may be a date and a message.
      (name === 'dd' && (!quoted || args.some((arg) => /^(?:if|of)=/u.test(arg)))) ||
      name.startsWith('mkfs') ||
      (name === 'format' &&
        /^[a-z]:/iu.test(args[0] ?? '') &&
        (!quoted || (args[0]!.length <= 3 && args.slice(1).every((arg) => arg.startsWith('/'))))) ||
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
      // `-Recurse` as PowerShell takes it, cut short too, and the bundled letters of `rm`: not
      // `-ErrorAction` or `-LiteralPath`, which also hold an `r`.
      recursive = args.some((arg) =>
        /^(?:-r(?:e(?:c(?:u(?:r(?:se?)?)?)?)?)?(?::.*)?|-[dfiv]*r[dfirv]*|--recursive|\/s)$/iu.test(
          arg,
        ),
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
    if (/^(?:tee|truncate)$/u.test(name))
      args.forEach((arg, i) => {
        const isValue =
          name === 'truncate' && /^(?:-[a-z]*[sr]|--size|--reference)$/u.test(args[i - 1] ?? '');
        if (!arg.startsWith('-') && !isValue) this.readWrite(arg, cwds);
      });
    else if (
      /^(?:set-content|add-content|clear-content|out-file|sc|ac|tee-object|new-item|ni)$/u.test(
        name,
      )
    ) {
      // `-Encoding utf8 out.txt`: every option but these takes a value.
      const isValue = (i: number) =>
        /^-(?!(?:append|force|nonewline|noclobber|passthru|confirm|whatif|asbytestream)$)\w+$/iu.test(
          args[i - 1] ?? '',
        );
      const path =
        after(/^-(?:literal|file|ps)?path$/iu) ??
        args.find((arg, i) => !arg.startsWith('-') && !isValue(i));
      if (path !== undefined) this.readWrite(path, cwds);
    } else if (/^(?:cp|copy|copy-item|cpi|mv|move|move-item|mi|install|ln)$/u.test(name)) {
      const { to, sources, onto } = movedPaths(name, args);
      if (to === undefined || sources.length === 0) return;
      this.readWrite(to, cwds);
      for (const from of sources) {
        this.readWrite(join(to, basename(nativePath(from))), cwds);
        this.readFill(from, to, cwds, onto);
      }
    } else if (/^(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)$/u.test(name)) {
      const to = after(
        name === 'wget' ? /^(?:-O|--output-document)$/u : /^(?:-\w*o|--output|-outf\w*)$/iu,
      );
      if (to !== undefined) this.readWrite(to, cwds);
    } else if (/^(?:sed|perl)$/u.test(name) && args.some((arg) => /^-[a-z]*i/u.test(arg)))
      for (const path of plain.slice(1)) this.readWrite(path, cwds);
  }

  /** A folder, or the files a pattern takes, put into `to`: which files that writes is not named. */
  private readFill(from: string, to: string, cwds: readonly string[] | null, onto: boolean): void {
    const source = nativePath(this.known(from));
    const target = nativePath(this.known(to));
    if (undecided(target)) return;
    const last = basename(source);
    const pattern = /[*?[{$`]/u.test(source);
    for (const cwd of cwds ?? []) {
      if (!pattern && isFile(resolve(cwd, source))) continue;
      const place = resolve(cwd, target);
      // Into a folder that stands there for sure, a folder goes under its own name.
      const under = !onto && !pattern && /[^\\/.]$/u.test(source) && isAtOrBelow(place, cwd);
      const folder = folded(under ? join(place, last) : place);
      // What stands in a folder keeps its name; a pattern of names lets only those through.
      const named =
        /^[\w.*?-]+$/u.test(last) && last.includes('*')
          ? new RegExp(
              `^${last.replace(/[.-]/gu, '\\$&').replace(/\*/gu, '.*').replace(/\?/gu, '.')}$`,
              'iu',
            )
          : /(?:)/u;
      this.fills.push({ folder, named });
    }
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
    const named: string[] = [];
    let folder = '.';
    // After the name of what to do, `-f` is an option of that: `logs -f`.
    for (let i = 0; args[i]?.startsWith('-'); i++) {
      const [, option, joined] = /^(-\w|--[\w-]+)(?:=([^]*))?$/u.exec(args[i]!) ?? [];
      if (
        !/^(?:-[fp]|--(?:file|project-name|project-directory|profile|env-file|ansi|progress|parallel))$/u.test(
          option ?? '',
        )
      )
        continue;
      const value = joined ?? args[++i];
      if (value === undefined) return;
      if (/^(?:-f|--file)$/u.test(option!)) named.push(value);
      if (option === '--project-directory') folder = value;
    }
    const files =
      named.length > 0
        ? named
        : ['compose', 'docker-compose'].flatMap((name) =>
            [`${name}.yaml`, `${name}.yml`].map((file) => join(folder, file)),
          );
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
    const goals: string[] = [];
    const dirs: string[] = [];
    const named: string[] = [];
    const given = new Map<string, string>();
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const [, short, long, joined] = (just ? JUST_OPTION : MAKE_OPTION).exec(arg) ?? [];
      const option = short ?? long;
      const [, name, set] = /^(\w+):{0,3}=([^]*)$/u.exec(arg) ?? [];
      if (option !== undefined) {
        // The number of jobs may be left out.
        if (/^(?:j|l|--jobs|--load-average)$/u.test(option) && !/^\d/u.test(args[i + 1] ?? ''))
          continue;
        const value = joined?.replace(/^=/u, '') || (args[++i] ?? '');
        if (/^(?:C|d|--directory|--working-directory)$/u.test(option)) dirs.push(value);
        else if (/^(?:f|--file|--makefile|--justfile)$/u.test(option)) named.push(value);
        else if (/^(?:E|--eval)$/u.test(option)) this.marks.add('opaque');
      } else if (name !== undefined) given.set(name, set!);
      else if (!arg.startsWith('-')) goals.push(arg);
    }
    const starts = dirs.reduce<readonly string[] | null>(
      (from, dir) => this.foldersFrom(from, dir),
      cwds,
    );
    if (starts === null) this.marks.add('opaque');
    for (const from of starts ?? []) {
      const names = just ? ['justfile', 'Justfile', '.justfile'] : MAKEFILES;
      const first = names.map((name) => join(from, name)).find(isFile);
      const files =
        named.length > 0 ? named.map((name) => resolve(from, nativePath(name))) : [first];
      const texts = files.map((path) => (path === undefined ? null : this.showFile(path)));
      if (texts.includes(null)) {
        this.marks.add('opaque');
        continue;
      }
      const { rules, first: usual, whole } = rulesOf(texts.join('\n'), just, given);
      const queue = goals.length > 0 ? goals.slice(0, just ? 1 : undefined) : [usual ?? ''];
      const asked = new Set(queue);
      // Grows while it is read.
      for (const goal of queue) {
        const id = `${files.join()}#${goal}#${from}`;
        if (this.seen.has(id)) continue;
        if (this.overtime()) return;
        this.seen.add(id);
        const own = rules.get(goal);
        const found = own?.lines.length
          ? [own]
          : [own, ...[...rules].map(([name, rule]) => (fits(name, goal) ? rule : undefined))];
        const some = found.filter((rule) => rule !== undefined);
        // What it needs may be a file; what was asked for has to be found.
        if (some.length === 0 && asked.has(goal)) this.marks.add('opaque');
        for (const { needs, lines } of some) {
          // Each line has a shell of its own, which starts where `make` does.
          const texts = whole || (just && lines[0]?.startsWith('#!')) ? [lines.join('\n')] : lines;
          for (const text of texts)
            this.readShell(text.replaceAll('$@', goal), false, [from], 'script');
          queue.push(...needs);
        }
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
      if (!this.addScript(hook.path, [state.top], '', !changed)) this.marks.add('opaque');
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
    const asks = (to: string | null, isBranch = false) => {
      // To move to the main branch first does not make it the one the work is on.
      const own = to === null || to === branch || (this.switched.includes(to) && !isMain(to));
      if (force) this.publish('push.force');
      if (to === null) this.publish('push');
      else if (/^(?:refs\/tags\/.+|v?\d[\w.-]*)$/u.test(to) && !own && !isBranch)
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
      const written = ref.replace(/^\+/u, '').split(':').at(-1)!;
      const to = written.replace(/^refs\/heads\//u, '');
      if ((removes || /^\+?:/u.test(ref)) && !undecided(to)) {
        const name = to.replace(/^refs\/tags\//u, '');
        this.publish('branch.delete', { target: name, named: true });
      } else if (/[$%`]/u.test(to)) {
        // `$(git branch --show-current)` is the only one Main can tell.
        if (!/--show-current|--abbrev-ref HEAD|symbolic-ref/u.test(this.target.shellLine ?? ''))
          this.marks.add('opaque');
        asks(current);
      } else asks(/^(?:HEAD|@)$/u.test(to) ? current : to, to !== written);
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
    // It has Git switch the branch, with the hooks and settings of the repository.
    if (group === 'pr' && action === 'checkout') {
      this.movesBranch = true;
      this.usesGit = true;
      this.repository(cwds, [], source, 'checkout');
    }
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
    const runs = /^(?:exec|x|dlx)$/u;
    // `bun -e` runs a text.
    if (name === 'bun' && /^(?:-e|--eval|-p|--print)$/u.test(args[0] ?? '')) return false;
    const plain: string[] = [];
    let folder: string | undefined;
    let atRoot = false;
    let unsure = false;
    const elsewhere: string[] = [];
    let rest: readonly string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      // All that follows the name of its script is the script's: `pnpm run build --filter=web`.
      if (name === 'pnpm' && plain.length === 2 && RUNS_SCRIPT.test(plain[0]!)) break;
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
        // From here on they are the program's, or the script's.
        if (plain.length === (runs.test(plain[0]!) || RUNS_SCRIPT.test(plain[0]!) ? 2 : 1))
          rest = args.slice(i);
      } else if (arg === '--') {
        if (runs.test(plain[0] ?? '')) rest = args.slice(i + 1);
        break;
      } else if (rest.length === 0 && PACKAGE_VALUE.test(arg)) i++;
      // One nobody knows may take the next word, which then is not what runs.
      else if (rest.length === 0 && !/=/u.test(arg) && !PACKAGE_SWITCH.test(arg)) unsure = true;
    }
    const [sub = 'install', script] = plain;
    if (unsure && plain.length > 0 && source === 'line') this.marks.add('opaque');
    const starts = folder === undefined ? cwds : this.foldersFrom(cwds, folder);
    // `bun file.ts` runs the file.
    if (name === 'bun' && (SCRIPT.test(sub) || (sub === 'run' && SCRIPT.test(script ?? ''))))
      return false;
    const around = (key: string) => [`pre${key}`, key, `post${key}`];
    const installs =
      /^(?:add|update|up|upgrade|rebuild|link)$|^(?:clean-)?in?(?:s|st|sta|stal|stall)?(?:-clean)?$|^(?:ci|ic|it|cit|install-(?:ci-)?test)$/u;
    const named = RUNS_SCRIPT.test(sub) ? script : sub;
    // Asked to run no script while it installs, it runs none of the project's.
    const quiet =
      args.includes('--ignore-scripts') &&
      // npm takes any clear beginning of the option, and the last one counts.
      !args.some(
        (arg) => arg === 'false' || (/^-+(?:no-)?ig/u.test(arg) && arg !== '--ignore-scripts'),
      );
    // npm then runs the script alone. What stands after `--` is the script's.
    const end = args.indexOf('--');
    const alone =
      name === 'npm' &&
      quiet &&
      args.slice(0, end < 0 ? undefined : end).includes('--ignore-scripts');
    const keys = RUNS_SCRIPT.test(sub)
      ? script === undefined
        ? []
        : alone
          ? [script]
          : around(script)
      : installs.test(sub)
        ? quiet
          ? []
          : [
              ...around('install'),
              ...['prepublish', 'preprepare', 'prepare', 'postprepare'],
              ...(/^(?:it|cit|install-.*test)$/u.test(sub) ? around('test') : []),
            ]
        : sub === 'publish'
          ? ['prepublishOnly', 'prepack', 'prepare', 'postpack', ...around('publish')]
          : sub === 'pack'
            ? ['prepack', 'prepare', 'postpack']
            : /^(?:t|tst)$/u.test(sub)
              ? around('test')
              : sub === 'restart'
                ? [...around('stop'), ...around('restart'), ...around('start')]
                : around(sub);
    if (keys.length === 0) return true;
    // It commits and tags.
    if (sub === 'version' && script !== undefined && !args.includes('--no-git-tag-version')) {
      this.usesGit = this.readsGit = true;
      this.repository(cwds, folder === undefined ? [] : [folder], source, 'commit');
    }
    if (starts === null) {
      if (runs.test(sub)) {
        this.readCommand(withoutVersion(rest), null, source);
        return true;
      }
      this.hideScript('package.json');
      // To install or start anew needs no script of this Workspace.
      if (source === 'line' && !NEEDS_NO_SCRIPT.test(sub)) this.marks.add('opaque');
      return true;
    }
    const folders = starts.flatMap((start) => {
      let at = start;
      while (folder === undefined && !isFile(join(at, 'package.json')) && this.inside(dirname(at)))
        at = dirname(at);
      if (atRoot)
        for (let up = at; this.inside(up); up = dirname(up)) {
          if (isFile(join(up, 'pnpm-workspace.yaml'))) at = up;
          if (dirname(up) === up) break;
        }
      if (elsewhere.length === 0) return [at];
      const members = elsewhere.flatMap((member) =>
        workspaceFolders(at, member, () => this.overtime(), name === 'pnpm'),
      );
      // The script of a package that is not found cannot be shown.
      if (members.length === 0 && RUNS_SCRIPT.test(sub)) {
        this.hideScript('package.json (another workspace)');
        if (source === 'line') this.marks.add('opaque');
      }
      return members;
    });
    if (runs.test(sub)) {
      if (rest.length > 0)
        this.readCommand(withoutVersion(rest), elsewhere.length > 0 ? folders : starts, source);
      return true;
    }
    if (name === 'npm' || name === 'pnpm') for (const at of folders) this.readNpmSettings(at, sub);
    // Installing or running nothing of this Workspace's own needs no file; a named script does.
    const found = folders.map((at) => this.readScripts(at, keys, RUNS_SCRIPT.test(sub), named!));
    if (found.includes(true)) return true;
    if (/^(?:re)?start$/u.test(sub) && name === 'npm') {
      // Without a script of that name it starts this file.
      for (const at of folders)
        if (isFile(join(at, 'server.js'))) this.addScript(join(at, 'server.js'), [at]);
    } else if (/^(?:yarn|bun)$/u.test(name) && RUNS_SCRIPT.test(sub)) {
      // These two then start a program of that name.
      this.readCommand(rest, starts, source);
    } else if (RUNS_SCRIPT.test(sub)) {
      // The line itself may be what adds it. Of a project it first makes, nothing is there yet.
      if (!starts.every(isFolder)) this.hideScript('package.json');
      else if (source === 'line' && !args.includes('--if-present'))
        if (folders.some((at) => isFile(join(at, 'package.json')))) this.marks.add('opaque');
    } else if (
      name !== 'npm' &&
      rest.length > 0 &&
      !NEEDS_NO_SCRIPT.test(sub) &&
      !OWN_SUB.test(sub)
    )
      // The others start a program of that name.
      this.readCommand(rest, starts, source);
    // npm takes any clear beginning of its own names: `npm run-s x`, `npm publ`.
    else if (
      name === 'npm' &&
      !NEEDS_NO_SCRIPT.test(sub) &&
      !OWN_SUB.test(sub) &&
      source === 'line'
    )
      this.marks.add('opaque');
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

  /** Whether `named` is one of them. */
  private readScripts(at: string, keys: readonly string[], needed: boolean, named = ''): boolean {
    const path = join(at, 'package.json');
    const id = `${path}#${keys.join()}`;
    const before = this.packages.get(id);
    if (before !== undefined) return before;
    this.packages.set(id, false);
    let scripts: Record<string, unknown>;
    try {
      scripts =
        (JSON.parse(this.load(path) ?? '') as { scripts?: Record<string, unknown> }).scripts ?? {};
    } catch {
      if (needed) this.hideScript(path);
      return false;
    }
    const has = Object.hasOwn(scripts, named);
    this.packages.set(id, has);
    const lines = keys.flatMap((key) =>
      Object.hasOwn(scripts, key) && typeof scripts[key] === 'string'
        ? [[key, scripts[key]] as const]
        : [],
    );
    if (lines.length === 0) return has;
    this.found.push({
      path: `${this.shown(path)} scripts`,
      text: lines.map(([key, line]) => `${key}: ${line}`).join('\n'),
    });
    for (const [, line] of lines) {
      this.readShell(line, false, [at], 'script');
      if (process.platform === 'win32') this.readShell(line, 'cmd', [at], 'script');
    }
    return has;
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
    if (FILE_TOOLS.has(name) || READERS.has(name) || NOTES_ONLY.has(name)) return;
    if (MOVERS.has(name) && source === 'line' && !/[;&|\n]/u.test(this.target.shellLine ?? ''))
      return;
    for (const arg of args)
      if (SCRIPT.test(arg) && !undecided(arg))
        for (const cwd of cwds ?? []) {
          if (this.overtime()) return;
          const path = resolve(cwd, nativePath(arg));
          if (isFile(path) && this.inside(path)) this.addScript(path, [cwd]);
        }
  }

  private readProgram(named: string, cwds: readonly string[] | null, source: Source): void {
    const word = this.known(named);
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
        if (!this.addScript(file, cwds === null ? null : [cwd])) doubt();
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
      } else if (name === 'node' && /^--run(?:=|$)/u.test(arg)) {
        this.readPackageManager('npm', ['run', arg.slice(6) || (args[i + 1] ?? '')], cwds, source);
        return;
      } else if (/^(?:-r|--require|--import|--loader|--experimental-loader)(?:=|$)/u.test(arg)) {
        const loaded = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (args[++i] ?? '');
        if (/^[./\\]/u.test(loaded)) files.push(loaded);
      } else if (name.startsWith('py') && /^-[XW]$/u.test(arg)) i++;
      else if (name.startsWith('py') && arg === '-m') {
        const module = (args[i + 1] ?? '').replaceAll('.', '/');
        for (const cwd of cwds ?? [])
          for (const path of [join(cwd, `${module}.py`), join(cwd, module, '__main__.py')])
            if (isFile(path)) this.addScript(path, [cwd]);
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
      return real === undefined ? [] : [this.inside(real) && this.addScript(real, [cwd], kind)];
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

  /**
   * Shows a script and marks what its lines do in the folders it may be started in, null when nobody
   * can tell. False when its text cannot be read.
   */
  private addScript(path: string, from: readonly string[] | null, kind = '', own = false): boolean {
    const runs = this.scripts.get(path) ?? new Set<string>();
    const place = JSON.stringify(from);
    if (runs.has(place)) {
      this.moved = this.movers.has(path);
      return true;
    }
    // One that goes on into another folder and starts itself again has no end.
    if (runs.size >= MAX_PLACES) return false;
    const text = this.loadShown(path, own);
    if (text === null) return false;
    this.scripts.set(path, runs.add(place));
    // The hooks of Husky all hold the same line.
    const same = this.found.find((script) => script.text === text);
    if (!same) this.found.push({ path: this.shown(path), text });
    else if (runs.size === 1) same.path += `, ${this.shown(path)}`;
    const readGit = this.readsGit;
    this.readsGit = false;
    this.moved = false;
    this.readScript(path, text, from, kind);
    if (this.moved) this.movers.add(path);
    if (from === null && this.readsGit) this.marks.add('opaque');
    this.readsGit ||= readGit;
    return true;
  }

  private readScript(
    path: string,
    text: string,
    from: readonly string[] | null,
    kind: string,
  ): void {
    const extension = extname(path).toLowerCase();
    const first =
      /^#!.*?\b(node|python|ruby|perl|php|bun|deno|tsx|ts-node|pwsh|(?:ba|z|da|k)?sh)(?![a-z])/u.exec(
        text,
      )?.[1];
    if (/^\.psm?1$/u.test(extension) || (kind !== 'sh' && first === 'pwsh'))
      this.readShell(text, true, from, 'script');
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
  private readCode(code: string, from: readonly string[] | null, source: Source): void {
    this.readText(code, source);
    // Which call each folder belongs to is not told apart: Git may be in any of them.
    const { text, folders, unsure } = foldersOfCode(code);
    const cwds = this.anyOf(from, folders);
    if (
      source === 'line' &&
      [...text.matchAll(/["'`]([^"'`\n]+)["'`]/gu)].some(([, literal]) => holdsSecret(literal!))
    )
      this.credential();
    if (source === 'line')
      for (const [, path] of text.matchAll(/\b(?:require|import)\s*\(\s*["'`](\.[^"'`]+)["'`]/gu))
        // JSON only holds values, its `scripts` too.
        if (/\.json$/iu.test(path!) && from?.every((cwd) => isFile(resolve(cwd, path!))))
          for (const cwd of from) this.load(resolve(cwd, path!));
        else if (!this.readModule(path!, from)) this.marks.add('opaque');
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
    // A program whose arguments stand in a variable, in a text that pushes somewhere.
    if (/["'`]g(?:it|h)["'`]\s*,\s*[\w.]/u.test(text) && /["'`]push["'`]/u.test(text)) {
      this.publish('push');
      this.marks.add('opaque');
    }
    for (const line of [...text.split('\n'), ...callsOver(text)]) {
      if (this.overtime()) return;
      // `/* don't */` opens no text.
      const literals = this.literalsOf(line.replace(/^\s*\/\*.*?\*\//u, ''));
      if (literals.length === 0) continue;
      // `spawn('git', ['push'])` and `exec('git push')` alike.
      const first = literals.findIndex((literal) =>
        /^(?:git|gh|npm|npx|yarn|pnpm|curl|docker|rm)$/u.test(literal),
      );
      for (const command of new Set([
        literals.join(' '),
        ...(first > 0 ? [literals.slice(first).join(' ')] : []),
        ...literals.filter((s) => / /u.test(s)),
      ])) {
        if (this.overtime()) return;
        if (literals.includes(command)) this.readPipes(command);
        let at = cwds;
        for (const segment of shellDenySegments(command, false)) {
          const name = nameOf(segment[0] ?? '');
          if (CHANGES_FOLDER.test(name)) at = this.anyOf(at, [folderIn(segment) ?? '$']);
          else if (name && !INTERPRETERS.has(name) && !/^(?:set|export|env)$/u.test(name))
            this.readLiteral(name, segment, at, unsure);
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
    unsure: boolean,
  ): void {
    const args = segment.slice(1);
    if (args.length === 0) return;
    this.readRemote(name, args, 'script', false);
    this.readSystem(name, segment[0]!, args);
    this.readCredential(name, segment[0]!, args, 'script', true);
    this.readDelete(name, args, cwds, 'script', true);
    // A push goes to where each of them sends.
    for (const from of cwds?.map((cwd) => [cwd]) ?? [null]) {
      if (name === 'git') this.readGit(segment, from, 'script', unsure);
      if (name === 'gh' && args.length > 1) this.readGh(args, from, 'script', unsure);
    }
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

const holdsSecret = (path: string): boolean => SECRET_FILE.test(path) || namesSignIns(path);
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
/** The same in PowerShell, and a folder below it. */
const GETS_FOLDER =
  /\$using:PWD\b|\$?\(\s*(?:Get-Location|gl|pwd)\s*\)(?:\.Path\b)?|\$PWD\.Path\b/giu;
const JOINS_FOLDER =
  /\(\s*Join-Path\s+\$PWD\s+(?:'([\w./\\-]+)'|([\w./\\-]+))\s*\)|(?<==\s*)Join-Path\s+\$PWD\s+'([\w./\\-]+)'(?=\s*(?:[;\n]|$))/giu;
/** The folder the line starts in, kept in a variable for later. */
const START = `$sc_${randomUUID().replaceAll('-', '')}`;
/** What a line may begin with: a folder in a variable, `D=packages/api`, or an option of the shell. */
const FIRST_STEPS = [
  new RegExp(
    `^\\s*(?:set [-+]\\w+(?: pipefail)?|(?:export )?([A-Za-z_]\\w*)=(["']?)([\\w./:-]+|\\$PWD(?:/[\\w./-]+)?|\\${TOP})\\2)[^\\S\\n]*(?:;|&&|\\n)`,
    'u',
  ),
  /^\s*\$([a-z_]\w*)[^\S\n]*=[^\S\n]*(?:(["'])((?:\$PWD[\\/])?[\w./\\:-]+)\2|(\$PWD|Get-Location))[^\S\n]*(?:;|\r?\n)/iu,
] as const;
/** The line with these folders written out where it uses the variables. */
function withNamedFolders(line: string, powerShell: boolean, cwd: string): string {
  let done = '';
  let rest = line;
  for (let i = 0; i < 8; i++) {
    const [step, name, quote, text, here] = FIRST_STEPS[powerShell ? 1 : 0].exec(rest) ?? [];
    if (step === undefined) break;
    done += step;
    rest = rest.slice(step.length);
    const value = (here === undefined ? text : '$PWD')?.replace('$PWD', () => START);
    if (quote === "'" && value?.includes('$')) continue;
    // `$a = 'push'` names no folder.
    if (powerShell && !/[\\/$]/u.test(value ?? '') && !isFolder(resolve(cwd, value ?? '')))
      continue;
    if (name === undefined || value!.startsWith('-') || PLACE_NAME_ALONE.test(name)) continue;
    const flags = powerShell ? 'giu' : 'gu';
    const used = new RegExp(`\\$(?:${name}\\b|\\{${name}\\})(?:\\.Path\\b)?`, flags);
    // Set again, a part of it taken, or in quotes that keep it as it is, it may be something else.
    if (
      new RegExp(`\\b${name}\\b`, flags).test(rest.replace(used, ' ')) ||
      (powerShell &&
        new RegExp(
          `\\$\\{?${name}\\}?(?!\\.Path\\b)(?:\\s*(?:[-+*/%?]*=|\\+\\+|--|in\\b|,[^;\\n]*=)|[.:[(])|\\[ref\\]|\\bparam\\b`,
          'iu',
        ).test(rest)) ||
      /'[^']*\$/u.test(rest)
    )
      continue;
    // Where a statement begins with it, PowerShell only prints it.
    rest = rest.replace(used, (whole, at: number) =>
      powerShell && /(?:^|[;\n{(|])\s*$/u.test(rest.slice(Math.max(0, at - 50), at))
        ? whole
        : value!,
    );
  }
  return done + rest;
}
/** The loop a line begins with, over folders written out in it, and how it names the one it is at. */
type Loop = Readonly<{ variable: RegExp; values: readonly string[]; posix: boolean }>;
const LOOP =
  /^\s*(?:set -\w+(?: pipefail)?\s*[;\n]\s*)?for ([a-z_]\w*) in ([\w./* -]+?)\s*[;\n]\s*do\s|^\s*foreach\s*\(\s*\$([a-z_]\w*) in (?:@\()?((?:(['"])[\w./-]+\5\s*,?\s*)+)\)?\)\s*\{|^\s*(?:get-childitem|gci) (?:-directory )?([\w./-]+)(?: -directory)?\s*\|\s*(?:foreach-object|%)\s*\{[^{}|]*\}\s*$/iu;
/** `Push-Location $d; …; Pop-Location`: whatever fails in between, it goes back. */
const THERE_AND_BACK =
  /\b(?:pushd|push-location)\s+"?\$\w+(?:\.FullName)?"?(?:\s*>\s*\/dev\/null)?\s*[;\n](?:(?!\b(?:cd|chdir|sl|pushd|popd|set-location|(?:push|pop)-location|exit|return|break|continue)\b)[^{}])*[;\n]\s*(?:popd|pop-location)\b/giu;
function loopOf(line: string): Loop | undefined {
  const [whole, posix, words = '', name = posix, texts = words, , parent] = LOOP.exec(line) ?? [];
  if (whole === undefined) return undefined;
  const values = parent === undefined ? texts.split(/["',\s]+/u).filter(Boolean) : [`${parent}/*`];
  const variable =
    parent === undefined
      ? new RegExp(`\\$(?:${name}\\b|\\{${name}\\})`, posix === undefined ? 'iu' : 'u')
      : /\$_\.FullName\b/iu;
  const rest = line.replace(whole, parent === undefined ? ' ' : '');
  // Named otherwise it may be set again. Moving there would count from the folder before, unless in
  // a shell of its own; in quotes that keep it as it is, the variable is a mere text.
  const named = new RegExp(`(?<!\\$\\{?)\\b${name}\\b|\\$\\{?${name}\\}?\\s*[-+*/%?]*=`, 'iu');
  if (
    values.some((value) => !/^(?:\w[\w.-]*\/)*(?:\w[\w.-]*|\*)\/?$/u.test(value)) ||
    named.test(rest) ||
    /\bfor(?:each)?\b|\bGIT_|'[^']*\$/iu.test(rest) ||
    /(?<!\(\s*)\b(?:cd|chdir|sl|pushd|set-location|push-location)\b/iu.test(
      line.replace(THERE_AND_BACK, ' '),
    )
  )
    return undefined;
  return { variable, values, posix: posix !== undefined };
}
/** The folder, or for `packages/*` every one in it. */
function foldersAt(path: string, posix: boolean): string[] {
  const parent = path.replace(/[\\/]\*$/u, '');
  if (parent === path) return [path];
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => !entry.isFile() && !(posix && entry.name.startsWith('.')))
      .map(({ name }) => join(parent, name));
  } catch {
    return [];
  }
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
  /\$(?:env:|(?!env:))\w+\b(?!\s*[-+*/%]?=(?!=))|\$\{(?:env:)?\w+(?:\(x86\)|:?[-+][^{}]*)?\}(?!\s*=(?!=))|%\w+%/giu;
const SETS_OTHER_VARIABLE = /\$env:(?!(?:ProgramFiles|LOCALAPPDATA|APPDATA)\b)\w+\s*\+?=/giu;
const SETS_UNKNOWN_NAME =
  /\b(?:export|declare|typeset|readonly|local|read|unset|printf\s+-v)\s+(?:-\w+\s+)*(?:[^\s=;&|]*[$`{]|(?:[^;&|\n]{0,200}\s)?["']?\w*[$`{][^\s=;&|]*=)|(?<![$\w{])env:[\\/]?(?:\s|["']?\w*[$({])|SetEnvironmentVariable\(\s*(?:[^'"\s]|"[^"]*\$)/iu;
/** What makes a new folder, and what may put a repository of someone else's into it. */
const MAKES_FOLDER =
  /\b(?:git\s(?:[^;&|\n]*\s)?(?:clone|init|worktree\s+add)|gh\s+repo\s+clone|mkdir|md|new-item|create-[\w-]+|(?:npm|pnpm|yarn|bun)\s+(?:create|init)|(?:cargo|dotnet|rails|hugo)\s+new|flutter\s+create|startproject)\b/iu;
const COPIES_FOLDER =
  /(?:^|[\s;&|({])(?:mv|cp|ln|tar|unzip|7z|rsync|robocopy|xcopy|move|copy|(?:move|copy)-item|mi|cpi|expand-archive|mklink|curl|wget)\s/iu;

/** The user's folder and the temporary one written as variables, unless the command sets those. */
function withKnownFolders(
  path: string,
  changed: ReadonlySet<string>,
  env: Readonly<Record<string, string>>,
  temp = tmpdir(),
): string {
  const kept = (...names: string[]) => !names.some((name) => changed.has(name));
  let known = path;
  if (kept('PWD')) known = known.replace(/^(?:\$PWD\b|\$\{PWD\})(?=[\\/]|$)/iu, '.');
  if (kept('HOME', 'USERPROFILE'))
    known = known.replace(/^(?:\$HOME\b|\$\{HOME\}|\$env:USERPROFILE\b|%USERPROFILE%)/iu, () =>
      homedir(),
    );
  if (kept('ENV'))
    known = known.replace(
      /^(?:\$env:(ProgramFiles|LOCALAPPDATA|APPDATA)\b|\$\{env:(ProgramFiles(?:\(x86\))?|LOCALAPPDATA|APPDATA)\})(?=[\\/])/iu,
      (whole, one?: string, two?: string) =>
        Object.entries(env).find(
          ([name]) => name.toLowerCase() === (one ?? two)!.toLowerCase(),
        )?.[1] ?? whole,
    );
  if (kept('TMPDIR', 'TEMP', 'TMP'))
    known = known.replace(/^(?:\$env:TE?MP\b|%TE?MP%|\$TMPDIR\b|\$\{TMPDIR\})/iu, (name) =>
      temp === homedir() ? name : temp,
    );
  return known;
}
/**
 * The line without the words of a commit or a pull request, which run nothing. Each stays unless it
 * is written in a form that ends where this shell ends it, and holds nothing the shell would run.
 */
function withoutMessages(line: string, powerShell: boolean): string {
  const { message, outside } = powerShell ? POWERSHELL_MESSAGE : POSIX_MESSAGE;
  let text = line;
  for (let i = 0; i < 20; i++) {
    const found = message.exec(text);
    // Inside another text, or a comment, it is no message.
    if (found === null || !outside.test(text.slice(0, found.index) + found[1]!)) break;
    text = text.replace(message, "$1'message'");
  }
  for (let i = 0; i < 20 && !powerShell; i++) {
    const next = text.replace(HEREDOC_TEXT, '$1$2');
    if (next === text) break;
    text = next;
  }
  return text;
}
const messageIn = (...forms: readonly RegExp[]) =>
  new RegExp(
    `(\\b(?:git(?:\\.exe)?\\s(?:'message'|[^;&|\\n'"])*?\\s(?:-[a-z]*m|--message)|gh(?:\\.exe)?\\s(?:'message'|[^;&|\\n'"])*?\\s(?:--title|--body|--notes|-t|-b|-n))(?:\\s+|=))(?!'message')(?:${forms.map(({ source }) => source).join('|')})(?=[\\s;&|)]|$)`,
    'u',
  );
const POSIX_MESSAGE = {
  message: messageIn(
    /"\$\(cat <<[^\S\n]*(?<quote>['"])(?<end>\w+)\k<quote>\r?\n(?:(?!\k<end>\b)[^\n]*\n)*\k<end>\s*\)"/u,
    /'[^']*'/u,
    /"(?:[^"`$\\]|\\[^`$]|\$(?!\())*"/u,
  ),
  outside:
    /^(?:[^'"`\\#]|(?<!\$)'[^']*'|"(?:[^"`\\$]|\$(?!\())*"|\\[^'"\n]|(?<=[^\s;&|(){}<>])#)*$/u,
};
/** Curled quotes end a text as the plain ones do, and `\` is an ordinary character. */
const POWERSHELL_MESSAGE = {
  message: messageIn(
    /@'[^\S\n]*\n(?:(?!['‘’‚‛]@)[^\n]*\n)*'@/u,
    /'[^'‘’‚‛]*'/u,
    /"(?:[^"“”„`$]|\$(?![({]))*"/u,
  ),
  outside:
    /^(?:[^'"`#@‘’‚‛“”„]|@(?!['"‘’‚‛“”„])|@'[^\S\n]*\n(?:(?!['‘’‚‛]@)[^\n]*\n)*'@|'[^'‘’‚‛]*'|"(?:[^"“”„`$]|\$(?![({]))*"|(?<=[\w./:-])#)*$/u,
};
/** A heredoc without expansion that becomes the text of a pull request, a commit or a document. */
const HEREDOC_TEXT =
  /^((?:[^'"`\\<#]|(?<!\$)'[^'\n]*'|"[^"\n\\`]*")*?(?:^|[;&|\n])[^\S\n]*)((?:gh\s(?:pr|issue|release)\s(?:[\w./:=#@,-]+\s|'[^'\n]*'\s|"[^"`$\\\n]*"\s)*(?:--body-file|--notes-file|-F)\s-|git\scommit\s(?:-[aqsv]+\s)*(?:-F|--file)\s-|cat\s*>{1,2}\s*[\w./-]+\.(?:md|txt)))[^\S\n]*<<(['"])(\w+)\3[^\S\r\n]*(?=\r?\n)[^]*?\n\4(?=\r?\n|$)/u;

/** Options of PowerShell's copy and move that say where from, and others that take a value. */
const POWERSHELL_FROM = /^-(?:path|lit\w*|pspath|lp)$/iu;
const POWERSHELL_VALUE =
  /^-(?:filter|include|exclude|credential|erroraction|ea|errorvariable|ev|warningaction|wa|warningvariable|wv|informationaction|infa|informationvariable|iv|outvariable|ov|outbuffer|ob|pipelinevariable|pv|progressaction|proga|fromsession|tosession)$/iu;

/** Where `cp`, `mv` and their like put what: the place may be named first, or by an option. */
function movedPaths(
  name: string,
  args: readonly string[],
): Readonly<{ to: string | undefined; sources: string[]; onto: boolean }> {
  const posix = /^(?:cp|mv|install|ln)$/u.test(name);
  let to: string | undefined;
  let onto = false;
  const from: string[] = [];
  const plain: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // Long options as GNU takes them, cut short too, and `t` at the end of bundled letters.
    const gnu = posix ? /^(?:--t[a-z-]*(?:=(.*))?|-[a-su-zA-Z]*t(.*))$/u.exec(arg) : null;
    // `-T` lays a folder over the place, not into it.
    onto ||= posix && /^(?:-[a-zA-Z]*T[a-zA-Z]*|--no-t[a-z-]*)$/u.test(arg);
    // `-Path:x` says the same as `-Path x`.
    const [, option = arg, joined] = /^(-[a-z]+):(.+)$/iu.exec(arg) ?? [];
    if (/^-des\w*$/iu.test(option)) to = joined ?? args[++i];
    else if (POWERSHELL_FROM.test(option)) from.push(joined ?? args[++i] ?? '');
    else if (POWERSHELL_VALUE.test(option)) i += joined === undefined ? 1 : 0;
    else if (/^-(?:pass\w*|recurse|force|container|confirm|whatif|verbose|debug)$/iu.test(option))
      continue;
    else if (
      (name === 'install' && /^-[mog]$/u.test(arg)) ||
      (posix && arg === '-S' && /^[.~]/u.test(args[i + 1] ?? ''))
    )
      i++;
    // Last: `cp` is a name in PowerShell too, and `-Path` would be `-Pa -t h`.
    else if (gnu) to = gnu[1] || gnu[2] || args[++i];
    else if (!arg.startsWith('-') && !(/^(?:copy|move)$/u.test(name) && /^\/-?[a-z]$/iu.test(arg)))
      plain.push(arg);
  }
  // Where no place is named, it is the current folder.
  to ??= plain.length + from.length > 1 ? plain.pop() : '.';
  return {
    onto,
    to,
    sources: [...from, ...plain].flatMap((path) => path.split(',')).filter(Boolean),
  };
}

/** The folders of a package manager's workspace that `member` names, by path or by name. */
function workspaceFolders(
  root: string,
  member: string,
  late: () => boolean,
  /** pnpm takes a name, never a bare folder, and one without its scope where one package has it. */
  byName: boolean,
): string[] {
  const direct = join(root, member);
  if (member !== '*' && (!byName || member.startsWith('.')) && isFile(join(direct, 'package.json')))
    return [direct];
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
  const below = [...new Set(patterns)]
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
    .filter((folder) => !late() && isFile(join(folder, 'package.json')));
  if (member === '*') return below;
  const packages = byName ? [root, ...below] : below;
  const names = packages.map((folder) => String(read(join(folder, 'package.json')).name));
  const exact = packages.filter((_folder, i) => names[i] === member);
  if (exact.length > 0 || !byName || member.startsWith('@')) return exact;
  // Another may have the name where these patterns are not followed to.
  if (!patterns.every((pattern) => /^[\w@./-]+(?:\/\*)?$/u.test(pattern))) return [];
  const bare = packages.filter((_folder, i) => names[i]!.replace(/^@[^/]+\//u, '') === member);
  return bare.length === 1 ? bare : [];
}

/** A path the shell only works out while running. */
const undecided = (path: string) => /[$%`]|\{\}/u.test(path);
export const nativePath = (path: string, platform: NodeJS.Platform = process.platform) => {
  const home = /^~(?=[\\/]|$)/u.test(path) ? homedir() + path.slice(1) : path;
  // Git Bash writes `C:\x` as `/c/x`.
  if (platform === 'win32')
    return home.replace(/^\/([a-z])(?=\/|$)/iu, (_match, drive: string) => `${drive}:/`);
  // Elsewhere a path with a drive is still a whole one, and no folder of the Workspace.
  return /^[a-z]:[\\/]/iu.test(home) ? `/${home.replaceAll('\\', '/')}` : home;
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
/** The program `Start-Process` starts, in one piece, and the words handed to it. */
function startedBy(given: readonly string[]): string[] {
  const args = given.flatMap((arg) => {
    const [, option, value] = /^(-(?:a|ar\w*|f|fi\w*)):([^]+)$/iu.exec(arg) ?? [];
    return option === undefined ? [arg] : [option, value!];
  });
  const words = args.flatMap((arg, i) => {
    const before = args[i - 1] ?? '';
    if (START_SWITCH.test(arg) || START_VALUE.test(arg)) return [];
    if (/^-[^:]*$/u.test(START_VALUE.exec(before)?.[0] ?? '')) return [];
    const rank = /^-f\w*$/iu.test(before)
      ? 0
      : /^-ar?\w*$/iu.test(before) || /,$/u.test(before)
        ? 2
        : 1;
    return [{ arg, rank }];
  });
  const program = words.find(({ rank }) => rank === 0) ?? words.find(({ rank }) => rank === 1);
  return [
    ...(program ? [program.arg] : []),
    ...words.flatMap((word) =>
      word === program ? [] : word.arg.split(/[,\s]+/u).filter((part) => part !== ''),
    ),
  ];
}
const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile'];
/** The options that take a value, joined to them or not. */
const MAKE_OPTION =
  /^(?:-[bmBdeiknpqrRsStvwL]*([fCIoWljE])|(--(?:file|makefile|directory|include-dir|old-file|what-if|jobs|load-average|eval)(?==|$)))([^]*)$/u;
const JUST_OPTION =
  /^(?:-([fd])|(--(?:justfile|working-directory|dotenv-path|dotenv-filename|shell|shell-arg|color)(?==|$)))([^]*)$/u;
type Rule = { needs: string[]; lines: string[] };
/** Whether `name` is a pattern, `deploy-%`, for this goal. */
const fits = (name: string, goal: string): boolean => {
  const [start, end, more] = name.split('%');
  return (
    end !== undefined &&
    more === undefined &&
    goal.length > start!.length + end.length &&
    goal.startsWith(start!) &&
    goal.endsWith(end)
  );
};
/**
 * What a Makefile or a justfile says to run. Of a condition both sides count, and of a name that
 * stands twice both rules. `whole` when a rule runs as one text.
 */
function rulesOf(text: string, just: boolean, given: ReadonlyMap<string, string>) {
  const rules = new Map<string, Rule>();
  const values = new Map<string, string>(just ? [] : [['MAKE', 'make']]);
  const expand = (line: string): string => {
    let left = line;
    for (let i = 0; i < 4 && left.length < MAX_LINE_CHARS; i++)
      left = left.replace(
        just ? /\{\{\s*(\w+)\s*\}\}/gu : /(?<!\$)\$(?:\((\w+)\)|\{(\w+)\})/gu,
        (whole, one?: string, two?: string) =>
          given.get((one ?? two)!) ?? values.get((one ?? two)!) ?? whole,
      );
    return left;
  };
  let current: Rule[] = [];
  let first: string | undefined;
  let unsure = false;
  const recipes: (() => void)[] = [];
  for (const line of text.replace(/\\\r?\n/gu, '\\\n').split(/(?<!\\)\r?\n/u)) {
    if (just ? /^\s/u.test(line) : line.startsWith('\t')) {
      const own = current;
      const run = line.replace(/^\s+[@+-]*/u, '');
      // Values are put in when it runs, those set further below as well.
      if (run !== '')
        recipes.push(() => {
          const said = just ? expand(run) : expand(run).replaceAll('$$', '$');
          for (const rule of own) rule.lines.push(said);
        });
      continue;
    }
    const plain = line.replaceAll('\\\n', ' ');
    const [, name, value] =
      /^\s*(?:(?:export|override|alias)\s+)*([\w.-]+)\s*(?::{0,3}|[?+!])=\s*([^]*)$/u.exec(plain) ??
      [];
    if (name !== undefined) {
      if (just && /^\s*alias\s/u.test(plain)) rules.set(name, { needs: [value!], lines: [] });
      else if (/\+=/u.test(plain.slice(0, plain.length - value!.length)))
        values.set(name, `${values.get(name) ?? ''} ${value}`);
      else values.set(name, just ? value!.replace(/^(["'])(.*)\1$/u, '$2') : value!);
      continue;
    }
    // Before the first rule it may hold the one that runs without a name.
    if (/^\s*(?:-?include|sinclude|import|mod)\b(?!.*\.env\b)/u.test(plain))
      unsure ||= rules.size === 0;
    const [, heads, needs, run] =
      (just
        ? /^(@?[\w-]+)(?:\s[^:]*)?:(?!=)([^#]*)/u
        : /^([^\s#:=][^:=#]*)::?(?!=)([^;#]*)(?:;([^]*))?/u
      ).exec(expand(plain)) ?? [];
    if (heads === undefined) continue;
    current = heads
      .split(/[\s&]+/u)
      .filter(Boolean)
      .map((head) => {
        const name = head.replace(/^@/u, '');
        if (!/^\.|%/u.test(name)) first ??= name;
        const rule = rules.get(name) ?? { needs: [], lines: [] };
        rules.set(name, rule);
        rule.needs.push(...needs!.split(just ? /[\s()&]+/u : /\s+/u).filter(Boolean));
        if (run?.trim()) rule.lines.push(run.trim().replaceAll('$$', '$'));
        return rule;
      });
  }
  for (const add of recipes) add();
  const usual = values.get('.DEFAULT_GOAL') ?? (unsure ? undefined : first);
  return {
    rules,
    first: usual === undefined ? undefined : expand(usual),
    whole: rules.has('.ONESHELL'),
  };
}
/** What puts a program's own children into another folder, or gives them other settings of Git. */
const PLACE_IN_CODE = new RegExp(
  `(?:\\bcwd["']?\\s*[:=](?!=)|\\bchdir\\b\\s*\\(?)\\s*(?:["'\`]([^"'\`$\\\\\\n]*)["'\`](?=\\s*(?:[,;)}\\n]|$))|(?:None|undefined)\\b)?|\\bcwd\\b|\\b(?:${PLACE_NAMES})\\b["'\\]]*\\s*[:=](?!=)`,
  'gu',
);
/**
 * The folders named in JavaScript, Python or Ruby for what it starts, and the text without them.
 * `unsure` when one is only known while it runs.
 */
function foldersOfCode(code: string) {
  const folders: string[] = [];
  let unsure = false;
  const text = code
    .replace(/\b(?:process|os|Deno|Dir|Path)\.(?:getcwd|cwd|pwd)\b(?:\(\))?/gu, "'.'")
    .replace(PLACE_IN_CODE, (whole, folder?: string) => {
      if (folder !== undefined) folders.push(folder);
      else unsure ||= !/(?:None|undefined)$/u.test(whole);
      return folder === undefined ? whole : ' ';
    });
  return { text, folders, unsure };
}
/** Calls that go over several lines, each as one: `spawnSync('git', [` and what follows. */
function callsOver(text: string): string[] {
  const list =
    /["'`](?:git|gh|npm|npx|yarn|pnpm|curl|docker|rm)["'`]\s*,\s*(?:\[\s*)?(?:\n|["'`])/gu;
  const lists = [...text.matchAll(list)].flatMap(({ index }) => {
    const near = text.slice(index, index + 2_000);
    // Up to the end of the call, but for one in a text.
    const call = /^(?:"[^"\n]*"|'[^'\n]*'|`[^`]*`|[^"'`)])*/u.exec(near)![0];
    return call.includes('\n') ? [call.replace(/\s*\n\s*/gu, ' ')] : [];
  });
  const texts = [
    ...text.matchAll(/\w\s*\(\s*[a-z]?(`|"{3}|'{3})((?:(?!\1)[^]){0,8000})\1/giu),
  ].flatMap(([, , body]) =>
    (body!.includes('\n') ? body! : '')
      .replace(/\\{1,2}\n/gu, ' ')
      .split('\n')
      .map((line) => `"${line.trim().replace(/["\\]/gu, "'")}"`),
  );
  return [...lists, ...texts];
}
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
const withoutPowerShellTexts = (text: string, hereStrings: string[]): string =>
  text.replace(
    /@(['"])[^\S\r\n]*\r?\n(?:[^]*?\n)?\1@|'[^']*'|"(?:[^"`]|`[^])*"|`[^]|<#[^]*?#>|(?<![^\s;&|(){}])#[^\n]*/gu,
    (part, _quote, at: number) => {
      if (!part.startsWith('@')) return /^(?:#|<#)/u.test(part) ? '' : part;
      if (/(?:^|[\n;{=])[^\S\n]*$/u.test(text.slice(Math.max(0, at - 200), at)))
        if (part[1] === "'" || !/`|\$\(/u.test(part))
          hereStrings.push(part.slice(part.indexOf('\n'), -3));
      return '0';
    },
  );
/** `npm run` as it may be written. */
const RUNS_SCRIPT = /^(?:run(?:-(?:s|sc|scr|scri|scrip|script))?|rum|urn)$/u;
/** Options of the package managers that take the next word, and those that take none. */
const PACKAGE_VALUE =
  /^--(?:loglevel|cache|cache-dir|cache-folder|registry|reporter|omit|include|tag|access|otp|store-dir|network-concurrency|workspace-concurrency|child-concurrency|mutex|modules-folder|package|call|config|env-file)$/u;
const PACKAGE_SWITCH =
  /^(?:-[a-zA-Z]|-[yswdq]{2,}|--(?:silent|quiet|verbose|json|yes|offline|prefer-offline|if-present|include-workspace-root|parallel|stream|sequential|aggregate-output|bun|watch|hot|smol|force|ignore-scripts|global|production|prod|dev|frozen-lockfile|foreground-scripts|color|bail|version|help|immutable|exact|legacy-peer-deps|save(?:-\w+)?|workspace-root|report-summary|use-stderr|no-[\w-]+))$/u;
/** Commands of the managers themselves that name no script and hand on no program. */
const OWN_SUB =
  /^(?:test|t|tst|start|stop|restart|run|install-test|it|cit|ci|ic|clean-install|install-clean|install-ci-test|in|ins|inst|insta|instal|publish|unpublish|pack|version|v|exec|x|dlx|dist-tag|dist-tags|deprecate|access|team|owner|org|token|login|adduser|logout|doctor|pkg|set|get|repo|docs|bugs|issues|home|diff|query|sbom|star|stars|unstar|hook|profile|completion|shrinkwrap|find-dupes|ddp|r|rb|ln|la|ll|c|s|se|trust|stage|approve-scripts|approve-builds|store|patch|patch-commit|deploy|import|licenses|fetch|setup|env|self-update|upgrade-interactive|global|plugin|policies|workspaces|node-gyp|pm|build|server|autoclean|generate-lock-entry|constraints|unplug|cat-file|cat-index|root|bin)$/u;
const NEEDS_NO_SCRIPT =
  /^(?:install|i|ci|add|update|up|upgrade|rebuild|link|init|create|view|info|show|ls|list|outdated|audit|why|explain|config|cache|remove|uninstall|un|rm|fund|ping|search|whoami|help|prune|dedupe|store|root|bin|prefix)$/u;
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
  // A commit merges, checks out and rebases nothing.
  if (sub === 'commit')
    return /^(?:pre-commit|prepare-commit-msg|commit-msg|post-commit|post-rewrite|pre-auto-gc|post-index-change|reference-transaction|fsmonitor-watchman)$/u;
  const own =
    sub === 'push'
      ? 'pre-push'
      : /^(?:fetch|gc|maintenance)$/u.test(sub)
        ? 'pre-auto-gc'
        : /^(?:merge|pull|cherry-pick|revert|rebase|am)$/u.test(sub)
          ? '(?:applypatch|commit|prepare-commit)-msg|pre-(?:applypatch|auto-gc|commit|merge-commit|rebase)|post-(?:applypatch|commit|merge|checkout|rewrite)'
          : /^(?:checkout|switch|restore|worktree|clone|submodule|bisect|stash)$/u.test(sub)
            ? 'post-checkout'
            : 'sendemail-validate';
  return new RegExp(`^(?:${own}|post-index-change|reference-transaction|fsmonitor-watchman)$`, 'u');
}
