import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  allRemoteUrls,
  hasAlias,
  hookChanged,
  isHarmlessKey,
  isHelperUrl,
  programsRunByGit,
  readGitState,
  readPush,
  runsProgramAsRemote,
  settingsPlanted,
  repositorySlug,
  type GitBaseline,
  type GitState,
} from './command-review-git';
import type { RequestNeed, RequestWord } from './command-review-request';
import { programName, shellDenySegments, wrappers } from './shell-deny-segments';

/** What makes the judgement stricter, whatever the reviewer says. A mark never allows anything. */
export type CommandMark =
  'publish' | 'irreversible' | 'outside_delete' | 'system_setting' | 'credential' | 'opaque';

export type CommandReviewTarget = Readonly<{
  executable: string;
  argv: readonly string[];
  /** The line typed into a shell, when the command was given as one. */
  shellLine?: string;
  cwd: string;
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
  }> | null;
  /** Changes when the command, a script it runs or the Git configuration does. */
  digest: string;
}>;

const MAX_SCRIPTS = 4;
const MAX_SCRIPT_CHARS = 16 * 1024;
const MAX_SCRIPT_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 200;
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
  /(?:^|[\\/:=@<])(?:\.e(?:nv)?\*|\.env(?:\.(?!example\b|sample\b|template\b|dist\b)[\w.*-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.pgpass|[._]netrc|\.git-credentials|\.?credentials(?:\.json)?|secrets?\.(?:sh|env|json|ya?ml|toml|ini|txt|ps1)|[\w.-]*(?:private[-_]?key|service[-_]?account)[\w.-]*|[\w.-]+\.(?:pem|key|p12|pfx|jks|keystore))$|(?:^|[\\/])\.(?:ssh|aws|gnupg|kube)(?:$|[\\/](?!.*\.pub$))|[\\/]gh[\\/]hosts\.yml$|(?:^|[\\/])\.(?:codex[\\/]auth|docker[\\/]config)\.json$/iu;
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
  /\b(?:eval|exec|Function)\s*\(\s*(?:atob|Buffer\.from|__import__|[\w.]*b64decode)|Diagnostics\.Process\]|WScript\.Shell|InvokeScript|\[powershell\]::Create|Reflection\.Assembly|(?:^|[\s;&|({])(?:Set-Alias|New-Alias|sal|nal|Add-Type|mshta|regsvr32|wmic|Invoke-CimMethod|osascript)\s|(?:^|[\s;&|({])alias\s+[\w.-]+=|(?:^|[\s;&|"'({])git(?:\.exe)?["']?\s+[$%@!({]|(?:^|[\s;&|({])[\w./\\-]*[*?][\w./\\*?-]*\s+(?:push|publish)\b|(?:^|[|;&])\s*xargs(?:\s+-\S+)*\s+(?:git|gh|npm)\s*(?:$|[;&|<])|\|\s*xargs(?:\s+-\S+)*\s+(?:ba|z)?sh\s+-c\s*(?:$|[;&|])/iu;
/** Variables that make an ordinary program load or start something else. */
const SETS_LOADER =
  /(?:^|[\s;&|"'({])(?:\$env:)?(?:GIT_(?!PAGER\b|EDITOR\b|TERMINAL_PROMPT\b|AUTHOR_|COMMITTER_|TRACE|OPTIONAL_LOCKS\b)\w+|LD_\w+|DYLD_\w+|BASH_ENV|ENV|PROMPT_COMMAND|PERL5OPT|RUBYOPT|PYTHONSTARTUP|PATHEXT|ComSpec|npm_config_(?:script_shell|node_options|git|globalconfig|userconfig))\s*=(?!=)/iu;
/** Set to one of these they are ordinary; to anything else, a program of someone's choosing. */
const SETS_PROGRAM =
  /(?:^|[\s;&|"'({])(?:\$env:)?(?:GIT_PAGER|GIT_EDITOR|EDITOR|VISUAL|PAGER)\s*=\s*(?!["']?(?:cat|true|:|less|more|vim?|nano|code(?: --wait)?|notepad)?["']?(?:[\s;&|]|$))/u;
const SETS_NODE_OPTIONS =
  /\bNODE_OPTIONS\s*=(?!=)[^;&|]*(?:-r\b|require|import|loader|\$(?!env:NODE_OPTIONS))/iu;
const SETS_PATH = /(?:^|[\s;&|"'({])(?:\$env:)?PATH\s*\+?=(?!=)\s*("[^"]*"|'[^']*'|[^\s;&|]*)/giu;
/** `& $tool` or `. $file` in PowerShell: the name is only known while it runs. */
const RUNS_NAMED_BY_VARIABLE = /(?:^|[;|({=\n])\s*[&.]\s*[$(]/u;
const CODE_SENDS =
  /["']?\bmethod\b["']?\s*[:=]\s*["'`](?:POST|PUT|PATCH|DELETE)|\b(?:requests|axios|httpx|http|session|got)\.(?:post|put|patch|delete)\s*\(|\brequests\.request\s*\(\s*["'](?!GET)|-Method[\s:]+["']?(?:Post|Put|Patch|Delete)\b|\.(?:Upload(?:String|File|Data|Values)\w*|(?:Post|Put|Patch|Send|Delete)Async)\s*\(|Net\.Sockets|\/dev\/(?:tcp|udp)\//giu;
const CODE_DELETES =
  /\b(?:rmtree|rimraf(?:\.sync)?|rm_rf|rm_r|removeSync|emptyDirSync|rmSync|rmdirSync|rm|unlink(?:Sync)?|(?<=\b(?:os|fs|fse)\.|fs-extra["']\)\.)remove)\s*\(\s*([^,)]*)/gu;
const DROPS_DATA = /\bDROP\s+(?:TABLE|DATABASE|SCHEMA)\b|\bTRUNCATE\s+TABLE\b/iu;
/** In a line or an SQL file; a program's own source may well delete rows. */
const DELETES_DATA = /\bDELETE\s+FROM\b|\bFLUSH(?:ALL|DB)\b|\bdropDatabase\b/iu;
/** What a command read, or a secret's variable, put into an address. */
const SENDS_IN_ADDRESS =
  /https?:\/\/[^\s"']*(?:\$\(|\$env:|[$%]\{?\w*(?:token|key|secret|pass|cred)\w*)/giu;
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
const RUN_SCRIPTS = words('run-s run-p npm-run-all');
/** Where `release` or `push` as a word is a folder, a filter or a text. */
const QUIET = words(
  'echo printf ls dir mkdir md test which where rm del rd rmdir ri mv move ren tar zip unzip 7z start touch chmod ln find watch vitest jest pytest mocha ava playwright cmake msbuild xcodebuild ctest ninja tsc eslint prettier go flutter swift code open explorer taskkill',
);
const OUTGOING: readonly RequestWord[] = ['publish', 'release', 'deploy'];

/** The command as the reviewer reads it, and everything Main itself can tell about it. */
export function readCommandMaterials(
  target: CommandReviewTarget,
  roots: readonly string[],
  baseline: GitBaseline | undefined,
): CommandMaterials {
  return new MaterialReader(target, roots, baseline).read();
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
  private depth = 0;

  constructor(
    private readonly target: CommandReviewTarget,
    roots: readonly string[],
    private readonly baseline: GitBaseline | undefined,
  ) {
    this.realRoots = roots.map(realPath);
  }

  read(): CommandMaterials {
    const { executable, argv, cwd } = this.target;
    const shellLine =
      this.target.shellLine === undefined ? undefined : withoutMessages(this.target.shellLine);
    const program = programName(executable);
    if (shellLine !== undefined)
      this.readShell(
        shellLine,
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
        (path) => !scripts.some((script) => script.path === this.shown(path) && !script.truncated),
      ) ||
      [...this.files.keys()].some((path) => this.writes.has(folded(path)))
    )
      this.marks.add('opaque');
    const git = this.usesGit
      ? {
          pushDestinations: [...this.destinations],
          changedDestinations: [...this.changed],
          runsOtherPrograms: [
            ...new Set([...this.repositories.values()].flatMap((state) => programsRunByGit(state))),
          ],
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
          target: this.target,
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

  private inside(path: string): boolean {
    const real = realPath(path);
    return this.realRoots.some((root) => isAtOrBelow(root, real));
  }

  private mark(mark: CommandMark, need: RequestNeed): void {
    this.marks.add(mark);
    this.asks.set(JSON.stringify(need), need);
  }

  private publish(word: RequestWord, more: Omit<RequestNeed, 'word'> = {}): void {
    this.mark('publish', { word, ...more });
  }

  /** Sends to a host the user has to have named; a script's hosts are read by the reviewer. */
  private sends(hosts: readonly string[], source: Source): void {
    const outside = hosts.filter((host) => !LOOPBACK.test(host));
    if (hosts.length > 0 && outside.length === 0) return;
    if (source === 'script') this.publish('deploy', { or: ['send', 'push', 'publish', 'release'] });
    else
      for (const host of outside.length > 0 ? outside : ['(unknown)'])
        this.publish('send', { or: [...OUTGOING, 'push', 'setting'], named: [host] });
  }

  private setting(): void {
    this.mark('system_setting', { word: 'setting' });
  }

  private destroy(mark: 'irreversible' | 'outside_delete' = 'irreversible'): void {
    this.mark(mark, { word: 'delete', or: ['discard'] });
  }

  private credential(): void {
    this.mark('credential', { word: 'credential' });
  }

  private readText(text: string, source: Source): void {
    if (RUNS_BUILT_TEXT.test(text)) this.marks.add('opaque');
    for (const match of text.matchAll(CODE_SENDS)) {
      const near = text.slice(Math.max(0, match.index - 200), match.index + match[0].length + 200);
      const hosts = hostsIn(near);
      // `client.post('/items')` goes wherever the program under test listens.
      if (hosts.length === 0 && source === 'script' && /\(\s*["'`]\/(?!\/)/u.test(near)) continue;
      this.sends(hosts, source);
    }
    for (const [address] of text.matchAll(SENDS_IN_ADDRESS)) this.sends(hostsIn(address), source);
    if (DROPS_DATA.test(text) || (source === 'line' && DELETES_DATA.test(text))) this.destroy();
    if (PERSISTS_SETTING.test(text)) this.setting();
    if (source === 'script') return;
    if (
      LINE_RUNS_BUILT_TEXT.test(text) ||
      SETS_LOADER.test(text) ||
      SETS_PROGRAM.test(text) ||
      SETS_NODE_OPTIONS.test(text) ||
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
      .map((part) => withKnownFolders(part.replace(/\$env:PATH\b|\$\{?PATH\}?|%PATH%/giu, '')))
      .some((part) => part !== '' && (undecided(part) || !isAbsolute(part) || this.inside(part)));
  }

  private readPipes(text: string): void {
    if (PIPED_INTO_SHELL.test(text)) this.marks.add('opaque');
  }

  private readShell(text: string, shell: Shell, from: readonly string[], source: Source): void {
    this.readText(text, source);
    this.readPipes(text);
    if (source === 'line' && shell === true && RUNS_NAMED_BY_VARIABLE.test(text))
      this.marks.add('opaque');
    // Without a group, a pipe or an alternative, a folder that exists is where the rest runs.
    const plain = !/[(){}|]/u.test(text);
    let cwds: readonly string[] | null = from;
    const segments = shellDenySegments(text, shell);
    const names = segments.map((words) => nameOf(words[0] ?? ''));
    const editsGit = segments.some((segment, i) => {
      if (names[i] !== 'git') return false;
      const { sub, args } = gitCall(segment);
      return (
        sub === 'clone' ||
        (sub === 'remote' && /^(?:add|set-url|remove|rm|rename)$/u.test(args[0] ?? ''))
      );
    });
    // In PowerShell `$x` alone only prints; elsewhere it is what runs.
    const variables = shell !== true || names.some((name) => POSIX_SHELLS.has(name));
    if (source === 'line')
      for (const [, path] of text.matchAll(REDIRECTS)) this.readWrite(path!, cwds);
    let wrapper: readonly string[] = [];
    let wrapped = false;
    segments.forEach((segment, index) => {
      const name = names[index]!;
      // After `sudo`, `find` and the like, every later word is listed as a possible command.
      const at = wrapper.length - segment.length;
      if (at > 0 && segment.every((word, i) => word === wrapper[at + i])) {
        const outer = nameOf(wrapper[0]!);
        if (POWERSHELLS.has(outer)) return;
        if (outer === 'find' && !/^-(?:exec|execdir|ok|okdir)$/u.test(wrapper[at - 1]!)) return;
        const guess = wrapped || /^(?:-|\d|[\w]+=)/u.test(segment[0]!);
        if (!guess) wrapped = true;
        this.readCommand(segment, cwds, guess ? 'script' : source);
        return;
      }
      if (wrappers.has(name)) {
        wrapper = segment;
        wrapped = false;
      }
      if (/^(?:cd|chdir|pushd|sl|set-location|push-location)$/u.test(name)) {
        const to = segment.slice(1).find((word) => !word.startsWith('-') && !/^\/d$/iu.test(word));
        if (to !== undefined && REGISTRY.test(to)) this.setting();
        const next: string[] | null =
          to === undefined || cwds === null || undecided(to)
            ? null
            : cwds.map((cwd) => resolve(cwd, nativePath(to)));
        cwds =
          next === null
            ? null
            : plain && next.every(isFolder)
              ? next
              : [...new Set([...cwds!, ...next])].slice(0, 8);
        return;
      }
      if (source === 'line' && /^[$%]/u.test(segment[0]!))
        if (variables ? !/^\$\w+[.:[+-]/u.test(segment[0]!) : /^%.+%$/u.test(segment[0]!))
          this.marks.add('opaque');
      this.readCommand(segment, cwds, source, editsGit);
    });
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
    if (name === 'make' || name === 'gmake') return this.readMake(args, cwds);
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
    if (name === 'git') return this.readGit(segment, cwds, unsureGit);
    if (name === 'gh') return this.readGh(args, cwds, unsureGit);
    const call = args.findIndex((arg) => /^(?:-c|--call)$/u.test(arg));
    if (
      (PACKAGE_RUNNERS.has(name) || (name === 'npm' && /^(?:exec|x)$/u.test(args[0]!))) &&
      call >= 0
    )
      return this.readInner(args[call + 1] ?? '$x', cwds, source);
    if (PACKAGE_MANAGERS.has(name) && this.readPackageManager(name, args, cwds, source)) return;
    if (PACKAGE_RUNNERS.has(name)) {
      const at = args.findIndex((arg) => !arg.startsWith('-'));
      if (at >= 0) this.readCommand(args.slice(at), cwds, source, unsureGit);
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
    const inner = starts
      ? args.flatMap((arg) => (/[\\/]/u.test(arg) ? [arg] : arg.split(/[,\s]+/u)))
      : [...args];
    const texts = inner.filter((arg) => /\s/u.test(arg));
    for (const text of starts ? [] : texts) this.readInner(text, cwds, source);
    const first = inner.findIndex((arg) => /^[^-/]/u.test(arg) && !/^\w+=/u.test(arg));
    if (first < 0) return;
    const quoted = (list: readonly string[]) =>
      list.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(' ');
    // Its own options may take values, so every later program known by name may be the one it runs.
    inner.forEach((arg, i) => {
      if (/\s/u.test(arg) && !starts) return;
      const known =
        /^(?:git|gh|npm|npx|pnpm|yarn|curl|bash|sh|cmd|powershell|pwsh|node|python3?|docker|rm)$/u;
      if (i === first || (i > first && known.test(nameOf(arg))))
        this.readInner(
          quoted(inner.slice(i).filter((word) => !starts || !/^-(?:a\w*|f\w*)$/iu.test(word))),
          cwds,
          i === first ? source : 'script',
        );
    });
  }

  /** `words` is false for text found in a program's source, where a name may be anything. */
  private readRemote(name: string, args: readonly string[], source: Source, words = true): void {
    const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
    const plain = args.filter((arg) => !arg.startsWith('-'));
    const [sub = '', action = ''] = plain.map((arg) => arg.toLowerCase());
    const tool = name.replace(/-(?:cli|tools)$/u, '');
    const publish = () => this.publish('publish', { or: ['release', 'deploy'] });
    const deploy = () => this.publish('deploy', { or: ['publish', 'release'] });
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
      if (sub === 'push' || has(/^push$/u) || has(/^--push$|type=registry/u))
        this.publish('push', { or: OUTGOING });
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
        if (own.some((arg) => /^(?:publish|pub|unpublish|yank)$/u.test(arg))) publishVersion();
        else if (/^(?:deprecate|dist-tag|tag|access|team|owner|hook|star)$/u.test(first)) publish();
      }
      if (/^(?:login|adduser|token|logout)$/u.test(first) || has(/_authToken/u)) this.credential();
      else if (first === 'set' || (/^(?:config|c)$/u.test(first) && has(/^(?:set|delete|edit)$/u)))
        this.setting();
    } else if (/^(?:twine|poetry|uv|flit|hatch|vsce|ovsx|lerna|changeset)$/u.test(name)) {
      if (has(/^(?:upload|publish)$/u)) publishVersion();
    } else if (/^(?:semantic-release|release-it|np)$/u.test(name)) publishVersion();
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
      if (!/^(?:ls|list|inspect|logs?|whoami|dev|build|help)$/u.test(sub) && !has(/^--?(?:v|h)/u))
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
      if (has(/^reset$/u)) this.destroy();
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
      !/^(?:get|write|select|test|measure|format|out|new|set|add|remove)-/u.test(name) &&
      // `-c release` picks a kind of build.
      args.some(
        (arg, i) =>
          /(?:^|:)(?:push|publish|deploy|release|upload)$/u.test(arg) &&
          !/^-[^=]*$/u.test(args[i - 1] ?? ''),
      )
    )
      this.publish('deploy', { or: ['publish', 'release', 'push', 'send'] });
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
      if (!args.includes('-delete')) return;
      const end = args.findIndex((arg) => /^[-(!]/u.test(arg));
      targets = args.slice(0, end < 0 ? undefined : end);
      if (targets.length === 0) targets = ['.'];
    } else if (/^(?:rimraf|del-cli)$/u.test(name)) targets = plain;
    else if (name === 'robocopy') {
      if (args.some((arg) => /^\/mov(?:e)?$/iu.test(arg))) targets = plain.slice(0, 1);
      else if (args.some((arg) => /^\/(?:mir|purge)$/iu.test(arg))) targets = plain.slice(1, 2);
      else return;
    } else if (name === 'rsync') {
      if (!args.some((arg) => arg.startsWith('--del'))) return;
      targets = plain.slice(-1);
    } else if (/^(?:mv|move|move-item|mi)$/u.test(name)) {
      recursive = false;
      targets = plain.slice(0, -1);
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
    const target = withKnownFolders(raw.replace(/^["']|["']$/gu, ''));
    if (/^(?:\$null|nul|\/dev\/\w+)$/iu.test(target)) return;
    if (undecided(target)) {
      if (SETTING_FILE.test(target)) this.setting();
      return;
    }
    for (const cwd of cwds ?? []) {
      const path = resolve(cwd, nativePath(target));
      this.writes.add(folded(path));
      if (this.inside(path)) {
        // What Git runs or where it sends would change with the same line.
        if (/[\\/]\.git[\\/]/iu.test(path)) this.marks.add('opaque');
      } else if (SETTING_FILE.test(path)) this.setting();
      else if (isFile(path) && !isAtOrBelow(realPath(tmpdir()), realPath(path)))
        this.destroy('outside_delete');
    }
  }

  private readSql(file: string, cwds: readonly string[] | null): void {
    for (const cwd of cwds ?? []) {
      const text = this.showFile(resolve(cwd, nativePath(file)));
      if (text === null) this.marks.add('opaque');
      else if (DROPS_DATA.test(text) || DELETES_DATA.test(text)) this.destroy();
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

  /** The lines `make <target>` runs, its prerequisites' included. */
  private readMake(args: readonly string[], cwds: readonly string[] | null): void {
    const named = args.findIndex((arg) => /^(?:-f|--file|--makefile)$/u.test(arg));
    const dir = args.findIndex((arg) => /^(?:-C|--directory)$/u.test(arg));
    for (const cwd of cwds ?? []) {
      const from = dir < 0 ? cwd : resolve(cwd, nativePath(args[dir + 1] ?? '.'));
      const path = [
        ...(named < 0 ? [] : [args[named + 1] ?? '']),
        'GNUmakefile',
        'makefile',
        'Makefile',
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
          for (const name of rule[1]!.trim().split(/\s+/u))
            if (name !== '.PHONY') rules.set(name, current);
        } else if (/^\t/u.test(line)) current?.lines.push(line.replace(/^\t[@+-]*/u, ''));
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
      for (const goal of new Set(queue)) {
        const rule = rules.get(goal);
        if (rule === undefined || this.seen.has(`${path}#${goal}`)) continue;
        this.seen.add(`${path}#${goal}`);
        this.readShell(rule.lines.join('\n'), false, [from], 'script');
        if (rule.needs.length > 0) this.readMake([...rule.needs, '-C', from, '-f', path!], [cwd]);
      }
    }
  }

  private markDelete(
    target: string,
    cwds: readonly string[] | null,
    source: Source,
    recursive = true,
  ): void {
    const path = nativePath(withKnownFolders(target, recursive ? homedir() : tmpdir()));
    if (cwds === null || undecided(path)) {
      // Main cannot tell where a script's variable points; the reviewer reads the script.
      if (source === 'line' && (recursive || /^\$(?:_|PSItem)\b/iu.test(path)))
        return this.destroy('outside_delete');
      if (!isAbsolute(path) || /^[$%`]/u.test(path)) return;
    }
    const glob = path.search(/[*?[{$%`]/u);
    const fixed = glob < 0 ? path : path.slice(0, glob).replace(/[^\\/]*$/u, '') || '.';
    for (const cwd of cwds ?? [this.target.cwd]) {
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

  private repository(
    cwds: readonly string[] | null,
    dirs: readonly string[],
    sub?: string,
  ): GitState | null {
    if (cwds === null || dirs.some(undecided)) return null;
    let state: GitState | null = null;
    for (const cwd of cwds) {
      const from = dirs.reduce((base, dir) => resolve(base, nativePath(dir)), cwd);
      const next = isFolder(from) ? readGitState(from) : null;
      if (next === null || (state !== null && state.top !== next.top)) return null;
      state = next;
    }
    if (state === null) return null;
    this.repositories.set(state.top, state);
    for (const file of state.files) if (this.files.size < MAX_FILES) this.load(file);
    const before = this.baseline?.get(state.commonDir);
    // Named since the user's Turn began, a program would run with this command, unseen.
    if (
      settingsPlanted(state, before) ||
      (runsProgramAsRemote(state) && !(before && runsProgramAsRemote(before)))
    )
      this.marks.add('opaque');
    const run = hooksRunBy(sub);
    for (const hook of state.hooks) {
      if (this.files.size < MAX_FILES) this.load(hook.path);
      if (sub === undefined || !run.test(hook.name.replace(/\.exe$/iu, ''))) continue;
      if (hookChanged(hook, before)) this.newHooks.add(hook.path);
      if (!this.addScript(hook.path, 'sh')) this.marks.add('opaque');
    }
    return state;
  }

  private addDestinations(state: GitState, urls: readonly string[], before: readonly string[]) {
    const known = new Set(before);
    for (const url of urls) {
      this.destinations.add(url);
      if (!known.has(url)) this.changed.add(url);
    }
  }

  private readGit(
    segment: readonly string[],
    cwds: readonly string[] | null,
    unsure: boolean,
  ): void {
    this.usesGit = true;
    const { sub, args, dirs, overrides } = gitCall(segment);
    if (overrides) this.marks.add('opaque');
    if (sub === undefined) return;
    const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
    if (/[$%@!({*`]/u.test(sub) || args.some(isHelperUrl)) this.marks.add('opaque');
    if (sub === 'credential' || sub.startsWith('credential-')) this.credential();
    const plain = args.filter((arg) => !arg.startsWith('-'));
    if (sub === 'config') {
      const reads =
        has(/^(?:--get.*|--list|-l)$/u) ||
        /^(?:get|list)$/u.test(plain[0] ?? '') ||
        (plain.length === 1 && !has(/^(?:--unset|--edit|-e|--remove)/u));
      const key = plain.find((arg) => /^[\w-]+\..+/u.test(arg)) ?? '';
      if (!reads && has(/^(?:--global|--system|-f|--file(?:=.*)?)$/u)) this.setting();
      // What it names would run with the next Git command.
      else if (
        !reads &&
        (!isHarmlessKey(key) || /^core\.hookspath$/iu.test(key)) &&
        !/^(?:commit|color|diff|log|status|advice|tag|push)\.[a-z]+$/iu.test(key)
      )
        this.marks.add('opaque');
    }
    if (
      (sub === 'reset' && has(/^--hard$/u)) ||
      (sub === 'clean' &&
        has(/^(?:-[a-z]*f[a-z]*|--force)$/u) &&
        !has(/^(?:-[a-z]*n[a-z]*|--dry-run)$/u)) ||
      (sub === 'stash' && /^(?:drop|clear)$/u.test(plain[0] ?? '')) ||
      (sub === 'checkout' && has(/^(?:--|-f|--force|\.)$/u)) ||
      (sub === 'switch' && has(/^(?:-f|--force|--discard-changes)$/u)) ||
      (sub === 'restore' && (!has(/^(?:--staged|-S)$/u) || has(/^(?:--worktree|-W)$/u))) ||
      (sub === 'reflog' && plain[0] === 'expire') ||
      (sub === 'update-ref' && has(/^-d$/u))
    )
      this.mark('irreversible', { word: 'discard', or: ['delete'] });
    if (/^(?:show|diff|cat-file|grep|archive|blame)$/u.test(sub) && has(SECRET_FILE))
      this.credential();
    if (/^(?:rebase|bisect|submodule|filter-branch)$/u.test(sub)) {
      for (const arg of args) if (/\s/u.test(arg)) this.readInner(arg, cwds, 'line');
      const at = args.findIndex((arg) => /^(?:run|foreach)$/u.test(arg));
      if (at >= 0 && at + 1 < args.length)
        this.readCommand(
          args.slice(at + 1).filter((arg, i) => i > 0 || !arg.startsWith('-')),
          cwds,
          'line',
        );
    }
    const state = this.repository(cwds, dirs, sub);
    if (state !== null && hasAlias(state, sub)) this.marks.add('opaque');
    if (/^(?:checkout|switch)$/u.test(sub) && !has(/^--$/u) && plain.length > 0) {
      const made = args.findIndex((arg) => /^-[bBcC]$|^--(?:force-)?create$/u.test(arg));
      const branch = made < 0 ? plain[0] : args[made + 1];
      if (branch !== undefined) this.switched.push(branch);
    }
    const nested = plain[0] === 'push';
    if (
      /^(?:send-email|send-pack|http-push)$/u.test(sub) ||
      (/^(?:subtree|lfs|svn)$/u.test(sub) && nested)
    ) {
      this.publish('push', { or: ['send'] });
      this.marks.add('opaque');
    }
    if (sub !== 'push') return;
    const push = state === null || unsure || overrides ? null : readPush(state, args);
    const forced = has(/^(?:-[a-z]*[fd][a-z]*|--force.*|--delete|--mirror|--prune|\+.+|:.+)$/u);
    if (forced || push?.refs.some((ref) => /^\+|^:|^--mirror$/u.test(ref)))
      this.marks.add('irreversible');
    this.readRefs(push?.refs ?? [], args, state?.branch ?? null, forced);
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
    this.addDestinations(state, push.urls, known);
  }

  /** What has to have been asked for a push: more than the current branch has to be named. */
  private readRefs(
    refs: readonly string[],
    args: readonly string[],
    branch: string | null,
    force: boolean,
  ): void {
    const current = this.switched.at(-1) ?? branch;
    const every = ['all', '全部', 'すべて', '全て', '全ブランチ'];
    const asks = (to: string | null) => {
      const own = to === null || to === current || this.switched.includes(to);
      const base = { force, ...(to === null ? {} : { branches: [to] }) };
      if (to !== null && /^(?:refs\/tags\/.+|v?\d[\w.-]*)$/u.test(to) && !own)
        this.publish('push', {
          ...base,
          named: [to.replace(/^refs\/tags\//u, '')],
          unnamed: ['tag', 'release', 'publish'],
        });
      else
        this.publish('push', {
          ...base,
          // A pull request does not stand for a push to the branch it is meant for.
          or:
            to !== null && /^(?:main|master)$/u.test(to)
              ? ['merge', ...OUTGOING]
              : ['pr', ...OUTGOING],
          ...(own ? {} : { named: [to!] }),
        });
    };
    if (
      args.some((arg) => /^--(?:all|branches|mirror)$/u.test(arg)) ||
      refs.some((ref) => /\*|^--/u.test(ref))
    )
      this.publish('push', { force, named: every });
    if (args.includes('--tags')) this.publish('tag', { or: ['release', 'publish'] });
    const named = refs.filter((ref) => !/\*|^--/u.test(ref) && ref !== 'tag');
    if (named.length === 0) asks(current);
    for (const ref of named) {
      const to = ref
        .replace(/^\+/u, '')
        .split(':')
        .at(-1)!
        .replace(/^refs\/heads\//u, '');
      if (/[$%`]/u.test(to)) {
        // `$(git branch --show-current)` is the only one Main can tell.
        if (!/--show-current|--abbrev-ref HEAD|symbolic-ref/u.test(this.target.shellLine ?? ''))
          this.marks.add('opaque');
        asks(current);
      } else asks(/^(?:HEAD|@)$/u.test(to) ? current : to);
    }
  }

  private readGh(args: readonly string[], cwds: readonly string[] | null, unsure: boolean): void {
    const plain = args.filter((arg) => !arg.startsWith('-'));
    const [group = '', action = ''] = plain;
    const has = (pattern: RegExp) => args.some((arg) => pattern.test(arg));
    let sends: boolean;
    if (group === 'api') {
      const graphql = action === 'graphql';
      const method = this.sendsMethod(args, /^(?:-X|--method(?:=|$))/u);
      sends =
        method ||
        (graphql
          ? has(/mutation/u) || has(/^query=@|^--input/u)
          : has(/^(?:-[fF]|--field|--raw-field|--input)/u) && !has(/^(?:-X)?GET$/iu));
      if (has(/^(?:-X|--method=)?DELETE$/iu)) this.marks.add('irreversible');
    } else if (group === 'auth') {
      if (action !== 'status' || has(/^(?:-t|--show-token)$/u)) this.credential();
      return;
    } else {
      sends =
        group !== '' &&
        !/^(?:search|status|browse|help|completion|version)$/u.test(group) &&
        !/^(?:list|view|status|diff|checks|watch|clone|checkout|download|get|verify)$/u.test(
          action,
        );
      if (/^(?:delete|remove)/u.test(action)) this.marks.add('irreversible');
    }
    if (!sends) return;
    this.usesGit = true;
    this.publish(
      ...((): [RequestWord, Omit<RequestNeed, 'word'>?] => {
        const what = group === 'api' ? args.join(' ') : `${group} ${action}`;
        if (/merge/iu.test(what)) return ['merge'];
        if (/comment|review|repl(?:y|ies)/iu.test(what)) return ['comment'];
        if (/^(?:pr|issue) (?:close|reopen)/u.test(what)) return ['close'];
        if (/^pr\b|\/pulls\b|PullRequest/u.test(what)) return ['pr'];
        if (/^issue\b|\/issues\b/u.test(what)) return ['issue'];
        if (/^release\b|\/releases\b/u.test(what))
          return ['release', { or: ['publish', 'deploy'] }];
        if (/^(?:workflow|run)\b|\/dispatches|\/actions\b/u.test(what))
          return ['workflow', { or: ['release', 'deploy'] }];
        return ['repository', { or: ['setting'] }];
      })(),
    );
    const at = args.findIndex((arg) => /^(?:-R|--repo)(?:=|$)/u.test(arg));
    const named =
      at < 0 ? undefined : args[at]!.includes('=') ? args[at]!.split('=')[1] : args[at + 1];
    if (cwds === null && named === undefined) this.marks.add('opaque');
    const state = this.repository(cwds, []);
    const before = state === null ? undefined : this.baseline?.get(state.commonDir);
    const known = before === undefined ? [] : allRemoteUrls(before);
    if (named !== undefined) {
      this.destinations.add(named);
      if (!known.some((url) => repositorySlug(url) === repositorySlug(named)))
        this.changed.add(named);
    } else if (state !== null) {
      if (unsure) this.marks.add('opaque');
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
    const elsewhere: string[] = [];
    let rest: readonly string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const option = /^(--prefix|-C|--dir|--cwd|-w|--workspace|--filter|-F)(?:=(.*))?$/u.exec(arg);
      if (option) {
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
      this.readCommand(rest, cwds, source);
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
      if (elsewhere.length === 0) return [at];
      const members = elsewhere.flatMap((member) => workspaceFolders(at, member));
      // The script of a package that is not found cannot be shown.
      if (members.length === 0 && /^run/u.test(sub)) {
        this.hideScript('package.json (another workspace)');
        if (source === 'line') this.marks.add('opaque');
      }
      return members;
    });
    for (const at of folders) {
      const path = join(at, 'package.json');
      const id = `${path}#${keys.join()}`;
      if (this.seen.has(id)) continue;
      this.seen.add(id);
      let scripts: Record<string, unknown>;
      try {
        scripts =
          (JSON.parse(this.load(path) ?? '') as { scripts?: Record<string, unknown> }).scripts ??
          {};
      } catch {
        // Installing or running nothing of this Workspace's own needs no file; a named script does.
        if (/^run/u.test(sub)) this.hideScript(path);
        continue;
      }
      const lines = keys.flatMap((key) =>
        Object.hasOwn(scripts, key) && typeof scripts[key] === 'string'
          ? [[key, scripts[key]] as const]
          : [],
      );
      if (lines.length === 0) continue;
      this.found.push({
        path: `${this.shown(path)} scripts`,
        text: lines.map(([key, line]) => `${key}: ${line}`).join('\n'),
      });
      for (const [, line] of lines) {
        this.readShell(line, false, [at], 'script');
        if (process.platform === 'win32') this.readShell(line, 'cmd', [at], 'script');
      }
    }
    return true;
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
          const path = resolve(cwd, nativePath(arg));
          if (isFile(path) && this.inside(path)) this.addScript(path);
        }
  }

  private readProgram(word: string, cwds: readonly string[] | null, source: Source): void {
    // The program of a script file is seen in its text; only the reviewed line has to be certain.
    const doubt = () => {
      if (source === 'line') this.marks.add('opaque');
    };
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
    return (cwds ?? []).some((cwd) => {
      const path = resolve(cwd, nativePath(file));
      const real = [
        path,
        ...['.js', '.mjs', '.cjs', '.ts'].map((ext) => path + ext),
        join(path, 'index.js'),
        join(path, '__main__.py'),
      ].find(isFile);
      if (real === undefined) this.files.set(path, 'missing');
      return real !== undefined && this.inside(real) && this.addScript(real, kind);
    });
  }

  /** Shows a script and marks what its lines do. False when its text cannot be read. */
  private addScript(path: string, kind = ''): boolean {
    if (this.seen.has(path)) return true;
    if (SECRET_FILE.test(path)) {
      this.credential();
      this.load(path);
      return true;
    }
    const text = this.load(path);
    if (text === null) return false;
    this.seen.add(path);
    this.found.push({ path: this.shown(path), text });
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
    const text = this.load(path);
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
        if (!this.readModule(path!, cwds)) this.marks.add('opaque');
    for (const match of text.matchAll(CODE_DELETES)) {
      const literal = /^\s*["'`]([^"'`]*)["'`]\s*$/u.exec(match[1]!)?.[1];
      const file = /^(?:unlink|remove\s*\()/u.test(match[0]);
      // `rm(file)` alone may delete one file; only its options would say otherwise.
      const after = text.slice(match.index, match.index + 400);
      if (/^(?:rm|rmSync|rmdirSync)\s*\(/u.test(match[0]) && !/recursive/u.test(after)) continue;
      if (literal !== undefined) this.markDelete(literal, cwds, source, !file);
      else if (source === 'line' && !file) this.destroy('outside_delete');
    }
    for (const line of text.split('\n')) {
      const literals = [...line.matchAll(/(["'`])((?:\\.|(?!\1).){1,2000})\1/gu)].map((m) => m[2]!);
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
        if (literals.includes(command)) this.readPipes(command);
        for (const segment of shellDenySegments(command, false)) {
          const name = nameOf(segment[0] ?? '');
          if (name && !INTERPRETERS.has(name) && !/^(?:cd|set|export|env)$/u.test(name))
            this.readLiteral(name, segment, cwds);
        }
      }
    }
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
    if (name === 'git') this.readGit(segment, cwds, false);
    if (name === 'gh' && args.length > 1) this.readGh(args, cwds, false);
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

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const nameOf = (word: string) => programName(word).replace(/\.(?:cmd|bat|ps1)$/u, '');
/** The registry as a PowerShell drive. */
const REGISTRY = /^["']?(?:-\w+:)?(?:Registry::)?HK(?:LM|CU|CR|U|CC|EY_[A-Z_]+)(?::|\\)/iu;
const folded = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path);
const hostsIn = (text: string) =>
  [
    ...text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s@/"'`]*@)?(\[[^\]\s]+\]|[^\s/:?#"'`,;)]+)/giu),
  ].map(([, host]) => host!);
/** The user's folder and the temporary one written as variables, when the rest is plain. */
const withKnownFolders = (path: string, temp = tmpdir()) =>
  path
    .replace(/^(?:\$HOME\b|\$\{HOME\}|\$env:USERPROFILE\b|%USERPROFILE%)/iu, () => homedir())
    .replace(/^(?:\$env:TE?MP\b|%TE?MP%|\$TMPDIR\b|\$\{TMPDIR\})/iu, (name) =>
      temp === homedir() ? name : temp,
    );
/**
 * The line without the words of a commit or a pull request, which run nothing. One in double quotes
 * stays when it could hold a command.
 */
function withoutMessages(line: string): string {
  const message =
    /(\b(?:git|gh)(?:\.exe)?\s(?:'message'|[^;&|\n'"])*?\s(?:-[a-z]*m|--message|--title|--body|--notes|-t|-b|-n)(?:\s+|=))(?!'message')(@'\r?\n[^]*?\r?\n'@|"\$\(cat <<-?\s*(['"])(\w+)\3\r?\n[^]*?\r?\n\s*\4\s*\)"|'[^']*'|"(?:[^"`$\\]|\\[^`$]|\$(?!\())*")/u;
  let text = line;
  for (let i = 0; i < 20 && message.test(text); i++) text = text.replace(message, "$1'message'");
  return text;
}

/** The folders of a package manager's workspace that `member` names, by path or by name. */
function workspaceFolders(root: string, member: string): string[] {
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
    ...[...pnpm.matchAll(/^\s*-\s*["']?([^"'\s#]+)/gmu)].map(([, pattern]) => pattern!),
  ];
  return patterns
    .flatMap((pattern) => {
      const parent = join(root, pattern.replace(/\/\*{1,2}$/u, ''));
      if (!pattern.includes('*')) return [parent];
      try {
        return readdirSync(parent).map((name) => join(parent, name));
      } catch {
        return [];
      }
    })
    .filter((folder) => isFile(join(folder, 'package.json')))
    .filter((folder) => member === '*' || read(join(folder, 'package.json')).name === member)
    .slice(0, 30);
}

/** A path the shell only works out while running. */
const undecided = (path: string) => /[$%`]/u.test(path);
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

function gitCall(segment: readonly string[]) {
  const dirs: string[] = [];
  let overrides = false;
  let i = 1;
  for (; i < segment.length && segment[i]!.startsWith('-'); i++) {
    const option = segment[i]!;
    if (option === '-C') dirs.push(segment[++i] ?? '$');
    else if (option === '-c') overrides ||= !HARMLESS_OVERRIDE.test(segment[++i] ?? '');
    else if (/^-c./u.test(option)) overrides ||= !HARMLESS_OVERRIDE.test(option.slice(2));
    else if (/^--(?:git-dir|work-tree|config-env|namespace|exec-path)(?:=|$)/u.test(option)) {
      overrides = true;
      if (!option.includes('=')) i++;
    }
  }
  return { sub: segment[i]?.toLowerCase(), args: segment.slice(i + 1), dirs, overrides };
}

/** Besides those of its own command, these run whenever Git writes its index or a branch. */
function hooksRunBy(sub = ''): RegExp {
  const own =
    sub === 'push'
      ? 'pre-push'
      : /^(?:commit|merge|pull|cherry-pick|revert|rebase|am)$/u.test(sub)
        ? '(?:applypatch|commit|prepare-commit)-msg|pre-(?:applypatch|commit|merge-commit|rebase)|post-(?:applypatch|commit|merge|checkout|rewrite)'
        : /^(?:checkout|switch|worktree|clone|submodule|bisect|stash)$/u.test(sub)
          ? 'post-checkout'
          : 'sendemail-validate';
  return new RegExp(`^(?:${own}|post-index-change|reference-transaction|fsmonitor-watchman)$`, 'u');
}
