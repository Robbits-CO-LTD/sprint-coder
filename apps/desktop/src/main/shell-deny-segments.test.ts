import { describe, expect, it } from 'vitest';
import { shellDenyReadings, shellDenySegments } from './shell-deny-segments';

const names = (line: string, windows = false) =>
  shellDenySegments(line, windows).filter(([name]) => /(?:^|[\\/])rm(?:\.exe)?$/u.test(name!));

describe('shell line read for deny rules', () => {
  it.each([
    'rm x',
    'X=1 rm x',
    'if true; then rm x; fi',
    'for f in a; do rm "$f"; done',
    '{ rm x; }',
    '! rm x',
    'time rm x',
    'f() { rm x; }; f',
    'case a in a) rm x;; esac',
    'out="$(rm x)"',
    'echo "a $(echo "$(rm x)")"',
    'echo `rm x`',
    'echo "`rm x`"',
    'cat <(rm x)',
    'echo $( (true); rm x)',
    'rm>out x',
    '>out rm x',
    'true 2>&1 | rm x',
    'r\\\nm x',
    "# don't\nrm x",
    "cat <<EOF\ndon't\nEOF\nrm x",
    "cat <<'EOF' > a\ndon't\nEOF\nrm x",
    'bash <<EOF\nrm x\nEOF',
    "echo 'open\nrm x",
    'sudo -u root rm x',
    'env A=1 rm x',
    'ls | xargs -0 rm',
    'find . -name a -exec rm {} +',
    "bash -lc 'cd a && rm x'",
    'env bash -c "rm x"',
    "eval 'rm x'",
    '/bin/rm x',
    "git commit -m $'Don\\'t retry' && rm x",
    '$"rm" x',
    "bash -c $'npm test\\nrm x'",
    "$'\\x72\\155' x",
  ])('sees the command in %j', (line) => {
    expect(names(line).length).toBeGreaterThan(0);
  });

  it.each([
    'echo rm x',
    'git commit -m "rm x"',
    "echo '$(rm x)'",
    'echo ok # rm x',
    'npm run rm',
    'echo a > rm',
    'echo \\$\\(rm x',
  ])('does not mistake text for a command in %j', (line) => {
    expect(names(line)).toEqual([]);
  });

  it('keeps the arguments of a command after a redirect and a keyword', () => {
    expect(shellDenySegments('then git push 2>&1 origin main', false)).toEqual([
      ['git', 'push', 'origin', 'main'],
    ]);
  });

  it('reads PowerShell paths and escapes', () => {
    expect(shellDenySegments('& C:\\tools\\rm.exe a`;b', true)).toEqual([
      ['C:\\tools\\rm.exe', 'a;b'],
    ]);
    expect(names('powershell -Command "rm x"', true)).toHaveLength(1);
    // A backtick is an escape in PowerShell and a substitution in the bash it starts.
    expect(names('echo `rm x`', true)).toEqual([]);
    expect(names("bash -c 'echo `rm x`'", true)).toHaveLength(1);
    expect(names('if ($true) { rm x }', true)).toHaveLength(1);
  });

  it.each([
    '1 | ForEach-Object { git push }',
    '1|%{git push}',
    'try { git push } catch {}',
    'if ($x) { npm test } else { git push }',
    'if ($x) { npm test } git push',
    'foreach ($a in $b) { if ($a) { git -C ${dir} status }; git push }',
    '& { git stash drop stash@{0}; git push }',
    '$out = git push',
    '$out=git push',
    '[string]$out = git push',
    'function f { return git push }',
    'cmd /c "git push"',
    'cmd.exe /C git push',
    'cmd /d/s/c "cd a & git push"',
    'cmd /cgit push',
    'cmd /c "if exist dist git push"',
    'cmd /c "IF NOT EXIST dist (npm test) ELSE git push"',
    'cmd /c "if errorlevel 1 @git push"',
    'cmd /c "for %i in (a b) do call git push"',
    'iex "git push"',
    'iex -c "git push"',
    'Invoke-Expression -Command "git push"',
    'Invoke-Expression -Command:"git push"',
    'powershell -NoProfile -Com "git push"',
    'powershell -NoProfile "git push"',
    'powershell "git push"',
    'powershell -WorkingDirectory "C:\\a b" -Command "git push"',
    'cmd /c "@if exist a @git push"',
    `cmd /c "for /f %i in ('git push') do echo %i"`,
    'cmd /c \'for /f "usebackq tokens=*" %i in (`git push`) do echo %i\'',
    'powershell git push',
    'powershell -NoProfile -ExecutionPolicy Bypass git push',
    'pwsh.exe git push',
    `cmd /c "echo don't # & g^it push"`,
  ])('sees git push in the Windows line %j', (line) => {
    expect(shellDenySegments(line, true)).toContainEqual(['git', 'push']);
  });

  it.each([
    ['ssh', 'deploy@prod'],
    ['npm', 'install', '@scope/pkg'],
    ['git', 'stash', 'drop', 'stash@{0}'],
    ['git', 'commit', '-m', "don't#1"],
  ])('keeps the arguments cmd passes on: %s %s', (...argv) => {
    const text = argv.join(' ');
    expect(shellDenySegments(`cmd /c "${text}"`, true)).toContainEqual(argv);
    expect(shellDenySegments(`cmd /c "@${text} && a"`, true)).toContainEqual(argv);
  });

  it.each([
    'xargs sh -c a '.repeat(3000),
    'start call '.repeat(3000) + 'cmd /c x',
    'cmd /c "if a '.repeat(3000),
    '{ '.repeat(20000),
    'eval if '.repeat(3000),
    `cmd /c "${"('a ".repeat(6000)}"`,
    'powershell '.repeat(3000),
  ])('stays quick on a deeply nested line', (line) => {
    for (const windows of [true, false]) {
      const start = performance.now();
      shellDenySegments(line, windows);
      expect(performance.now() - start).toBeLessThan(5000);
    }
  });

  it('keeps the words around PowerShell braces', () => {
    expect(shellDenySegments('git -C ${dir} push', true)).toEqual([
      ['git', '-C', '${dir}', 'push'],
    ]);
    expect(shellDenySegments('Invoke-Command { a } -ComputerName b', true)).toContainEqual([
      'Invoke-Command',
      '-ComputerName',
      'b',
    ]);
    expect(names("Write-Output '{ rm x }'", true)).toEqual([]);
  });
});

describe('quotes, comments and heredocs as the shell itself reads them', () => {
  const P = 'git push';
  it.each([
    `echo ""#; ${P}`,
    `echo "\${x}"#a; ${P}`,
    `echo \${x#'}'}; ${P}`,
    `echo $'\\''; ${P}`,
    `cat <<"E F"\n'\nE F\n${P}`,
    `cat <<-E\n\t'\n\tE\n${P}`,
    `cat <<E\n # $(${P})\nE`,
    `cat <<E\n '$(${P})'\nE`,
    `echo a\u3000#1; ${P}`,
    `echo a\u00a0#1; ${P}`,
    `time -p ${P}`,
    `a[0]=1 ${P}`,
    `{fd}>/dev/null ${P}`,
  ])('sh: %j', (line) => {
    expect(shellDenySegments(line, false)).toContainEqual(['git', 'push']);
  });
  it.each([
    `echo "x\\"; ${P}; echo "`,
    `echo "x”; ${P}; echo "`,
    `echo 'x’; ${P}; echo '`,
    `echo a <# " #>; ${P}`,
    `echo a<#; ${P}`,
    `echo @'\nit's\n'@; ${P}`,
    `echo @"\na " b\n"@; ${P}`,
    `echo \${a"b}; ${P}`,
    `echo a # x\r${P}`,
    `git\u0085push`,
  ])('PowerShell: %j', (line) => {
    expect(shellDenySegments(line, true)).toContainEqual(['git', 'push']);
  });
  it('keeps what is only a text or a comment', () => {
    for (const line of [`echo 'a; ${P}'`, `echo a # ${P}`])
      expect(shellDenySegments(line, false), line).not.toContainEqual(['git', 'push']);
    for (const line of [`echo 'a; ${P}'`, `echo a <# ${P} #>`, `echo @'\n$(${P})\n'@`])
      expect(shellDenySegments(line, true), line).not.toContainEqual(['git', 'push']);
  });
  it('tells when it cannot be sure', () => {
    const sure = (line: string, windows: boolean) => {
      let unsure = false;
      shellDenySegments(line, windows, 0, undefined, () => void (unsure = true));
      return !unsure;
    };
    expect(sure('git commit -m "a # b"; ls', false)).toBe(true);
    expect(sure("git commit -m 'it’s'", true)).toBe(false);
    expect(sure('echo ""<#a #>; git push', true)).toBe(false);
    expect(sure('echo "a', false)).toBe(false);
  });
});

describe('what stands in `${…}` of a POSIX shell', () => {
  const PUSH = ['git', 'push', '--force'];
  it.each([
    'echo ${x:-$(git push --force)}',
    'echo ${x:-`git push --force`}',
    'cat ${x:-<(git push --force)}',
    ': ${a:-${b:-$(git push --force)}}',
    'echo "${x:-$(git push --force)}"',
    'echo ${x:-$(ls; git push --force)}',
    'echo ${x:- #}; git push --force',
  ])('reads the substitution in %j', (line) => {
    expect(shellDenySegments(line, false)).toContainEqual(PUSH);
  });
  it('splits no words of a text there, but the deny rules see it split too', () => {
    expect(shellDenySegments('echo ${x// /;}', false)).toEqual([['echo', '${x// /;}']]);
    for (const line of ['echo ${x:-a; git push --force}', 'echo ${x:-a\ngit push --force}'])
      expect(shellDenyReadings(line, false).map((words) => words.slice(0, 3))).toContainEqual([
        'git',
        'push',
        '--force}',
      ]);
  });
});

it.each(['<<"a\nb" git push', 'cat <<"a\nb"; git push', 'cat <<"E\n" && git push\nx\n'])(
  'reads what stands beside a heredoc whose marker holds a line break: %j',
  (line) => {
    expect(shellDenyReadings(line, false)).toContainEqual(['git', 'push']);
  },
);
