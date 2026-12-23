import { stat } from 'node:fs/promises';
import { win32 } from 'node:path';

/**
 * Windows PowerShell inside the AppContainer sandbox.
 *
 * PowerShell checks every parent folder of a path, and an AppContainer may read none of them (the
 * drive root, `C:\Users`, the home). So it starts with no usable location: every program then fails
 * to start ("the directory name is invalid", because PowerShell hands it an unreadable drive root
 * as its folder), and a relative path, `cd` and `Remove-Item` are refused.
 *
 * The setup below changes only this one PowerShell process. It makes the Workspace a drive of its
 * own (`ws:`), where no parent has to be read, and starts there. `cd`, `$PWD` and the commands that
 * remove, move and rename keep taking and showing real paths. Nothing outside the sandbox becomes
 * reachable: the drive is another spelling of a folder the command can already use, and the
 * AppContainer still decides every access.
 *
 * It also makes PowerShell read and write UTF-8, and starts `npm.cmd` for `npm` (PowerShell would
 * pick `npm.ps1`, which it refuses because the sandbox cannot read the script policy).
 */
const SETUP = String.raw`$env:SPRINT_CODER_SHELL_SETUP = $null
try { & {
$null = New-PSDrive -Name ws -PSProvider FileSystem -Scope Global -Root '@ROOT@' -ErrorAction Stop
$global:ProgressPreference = 'SilentlyContinue'
function global:__scDrive($p) {
  $p = "$p" -replace '^[^:]*FileSystem::', ''
  $n = $p.Replace('/', '\') + '\'
  if ($n.StartsWith('@ROOT@\', [StringComparison]::OrdinalIgnoreCase)) { return 'ws:\' + $n.Substring('@ROOT@\'.Length).TrimEnd('\') }
  $p
}
function global:__scReal($p) {
  $p = "$p" -replace '^[^:]*FileSystem::', ''
  if ($p -eq '') { return $p }
  if ($p -match '^ws:[\\/]*(.*)$') { return '@ROOT@\' + $Matches[1] }
  $l = Microsoft.PowerShell.Management\Get-Location
  if ($l.Provider.Name -ne 'FileSystem' -or $p -match '^([\\/~]|[^\\/]+:|[^:]+::)') { return $p }
  $l.ProviderPath.TrimEnd('\') + '\' + ($p -replace '^(\.[\\/]+)+', '')
}
function global:__scShow($l) {
  if ($l -isnot [Management.Automation.PathInfo] -or $l.Provider.Name -ne 'FileSystem') { return $l }
  $s = $l.ProviderPath
  if ($s.Length -gt 3) { $s = $s.TrimEnd('\') }
  Add-Member -InputObject $s -PassThru -NotePropertyMembers @{ Path = $s; ProviderPath = $s; Drive = $l.Drive; Provider = $l.Provider }
}
function global:Get-Location { if ($args.Count) { Microsoft.PowerShell.Management\Get-Location @args } else { __scShow (Microsoft.PowerShell.Management\Get-Location) } }
$proxy = [Management.Automation.ProxyCommand]
foreach ($n in 'Set-Location', 'Push-Location', 'Pop-Location', 'Resolve-Path', 'Remove-Item', 'Move-Item', 'Rename-Item') {
  $c = "Microsoft.PowerShell.Management\$n"
  $m = New-Object Management.Automation.CommandMetadata (Get-Command $c)
  $to = if ($n -like '*-Item') { '__scReal' } else { '__scDrive' }
  Set-Item "function:global:$n" ([scriptblock]::Create($proxy::GetCmdletBindingAttribute($m) + 'param(' + $proxy::GetParamBlock($m) + ') process { $h = @{}; foreach ($k in $PSBoundParameters.Keys) { if ($k -notmatch "Variable$|^OutBuffer$|^ErrorAction$") { $v = $PSBoundParameters[$k]; $h[$k] = if ($k -notmatch "^(Literal)?Path$|^Destination$") { $v } elseif ($v -is [array]) { , @(foreach ($e in $v) { ' + $to + ' $e }) } else { ' + $to + ' $v } } }; $bad = @(); ' + $c + ' @h -ErrorAction SilentlyContinue -ErrorVariable bad | ForEach-Object { __scShow $_ }; if ("' + $n + '" -like "*-Location") { $global:PWD = Get-Location }; foreach ($e in $bad) { $PSCmdlet.WriteError($e) } }'))
}
foreach ($n in 'npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'yarnpkg', 'corepack') { Set-Alias -Scope Global $n "$n.cmd" }
Set-Location -LiteralPath '@CWD@'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$Error.Clear()
} } catch { }`;
/**
 * Runs the setup from the environment. `Write-Error` prints the whole text PowerShell was started
 * with, so the setup itself must not be part of it. On its own line, error columns stay right.
 */
const RUN_SETUP = '. ([scriptblock]::Create($env:SPRINT_CODER_SHELL_SETUP))\n';

/** White space and comments, which may stand before the first statement. */
const TRIVIA = String.raw`(?:\s|#(?!requires\b)[^\n]*(?=\n|$)|<#(?:[^#]|#(?!>))*#>)*`;
/** Statements PowerShell accepts only at the very start of a script stay in front of the setup. */
const LEADING_USING = new RegExp(
  String.raw`^(?:${TRIVIA}using\s+(?:namespace|module|assembly)\s[^;\r\n]*(?:;|\r?\n|$))+`,
  'iu',
);
const LEADING_PARAMETERS = new RegExp(
  String.raw`^${TRIVIA}(?:param\b|\[CmdletBinding|#requires)`,
  'iu',
);
/**
 * The text started for an approved shell line in the sandbox. The approved line itself is what is
 * stored, shown and reviewed; it runs unchanged after the setup.
 */
export function windowsSandboxShellLine(
  line: string,
  workspaceRoot: string,
  cwd: string,
): Readonly<{ line: string; environment: Readonly<Record<string, string>> }> {
  const root = win32.normalize(workspaceRoot).replace(/\\+$/u, '');
  const child = win32.relative(root, cwd);
  if (
    LEADING_PARAMETERS.test(line) ||
    !/^[a-z]:\\[^\r\n"]+$/iu.test(root) ||
    /[\r\n"]/u.test(child) ||
    win32.isAbsolute(child) ||
    child === '..' ||
    child.startsWith('..\\')
  )
    return { line, environment: {} };
  const using = LEADING_USING.exec(line)?.[0] ?? '';
  const setup = SETUP.replaceAll('@ROOT@', () => quoted(root)).replaceAll('@CWD@', () =>
    quoted(win32.join(root, child)),
  );
  const separator = using && !/[;\n]$/u.test(using) ? ';' : '';
  return {
    line: `${using}${separator}${RUN_SETUP}${line.slice(using.length)}`,
    environment: { SPRINT_CODER_SHELL_SETUP: setup },
  };
}

/** Inside a single-quoted PowerShell string; it treats the curly quotes as quotes too. */
function quoted(value: string): string {
  return value.replaceAll(/['\u2018-\u201b]/gu, (quote) => quote + quote);
}

/** Program names PowerShell or cmd reported as unknown, in any display language. */
export function unknownCommandNames(output: string): string[] {
  const names = new Set<string>();
  for (const pattern of [
    /ObjectNotFound: \(([\w.+-]{1,64}):String\) \[\], CommandNotFoundException/gu,
    /^'([\w.+-]{1,64})' (?:is not recognized as an internal|は、内部コマンド)/gmu,
  ])
    for (const [, name] of output.matchAll(pattern)) names.add(name!.toLowerCase());
  return [...names].slice(0, 3);
}

/**
 * One sentence for the agent when a program is installed but its folder cannot be read inside the
 * sandbox, so that it does not search the PC for it. Null when the program is not on PATH.
 */
export async function sandboxedProgramNotice(
  name: string,
  searchPath: string,
): Promise<string | null> {
  const base = name.replace(/\.(?:exe|com|cmd|bat|ps1)$/iu, '');
  for (const directory of searchPath.split(';')) {
    if (!win32.isAbsolute(directory)) continue;
    for (const extension of ['.exe', '.com', '.cmd', '.bat', '.ps1']) {
      const path = win32.join(directory, base + extension);
      const found = await stat(path).then(
        (stats) => stats.isFile() && stats.size > 0,
        () => false,
      );
      if (!found) continue;
      const instead = ['.exe', '.com'].includes(extension)
        ? `command ではなく executable に "${base}"、argv に引数を分けて渡すか、それで足りない時は escalate: true を付けて実行してください`
        : 'escalate: true を付けて実行してください';
      return `[Sprint Coder] ${base} はこの PC に入っていますが（${path}）、その場所はコマンドの囲いの中から読めません。ほかの場所は探さずに、${instead}。\n`;
    }
  }
  return null;
}
