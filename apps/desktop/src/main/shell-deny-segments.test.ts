import { describe, expect, it } from 'vitest';
import { shellDenySegments } from './shell-deny-segments';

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
    `cmd /c "echo don't # & g^it push"`,
  ])('sees git push in the Windows line %j', (line) => {
    expect(shellDenySegments(line, true)).toContainEqual(['git', 'push']);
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
