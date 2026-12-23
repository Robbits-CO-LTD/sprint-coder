const assignment = /^[a-zA-Z_][a-zA-Z_0-9]*(?:\[[^\]]*\])?\+?=/u;
const keywords = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '{', '!', 'time']);
// Programs that run the command named in their own arguments.
export const wrappers = new Set(
  'command builtin exec env nohup nice timeout sudo xargs find watch call start powershell pwsh'.split(
    ' ',
  ),
);
const posixShells = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const powerShells = new Set(['powershell', 'pwsh']);
/** What separates words: PowerShell takes every space there is, the others only these. */
const spaces = { posix: /[ \t]/u, cmd: /\s/u, powerShell: /[\t\v\f\u0085\p{Z}]/u };
/** Commands of cmd itself: `,`, `;` and `=` separate their words as well. */
const cmdOwn = /^@*(?:rd|rmdir|del|erase|cd|chdir|pushd|call|start|move|ren|copy)$/iu;

// `blocks` holds where each PowerShell `{ … }` ended: a new command may start there.
type Frame = {
  words: string[];
  word: string;
  /** Whether the word has begun: `""` is one, though it holds nothing. */
  begun: boolean;
  quote: string;
  /** How many `${` of a POSIX shell are open: nothing in one ends a word. */
  braces: number;
  close: string;
  /** Within `((`, where `<<` moves bits. */
  sums: boolean;
  blocks: number[];
};
const newFrame = (close = ''): Frame => ({
  words: [],
  word: '',
  begun: false,
  quote: '',
  braces: 0,
  close,
  sums: false,
  blocks: [],
});
/** PowerShell takes the quotes a text program curls for the plain ones. */
const straight = (c: string) => c.replace(/[“”„]/u, '"').replace(/[‘’‚‛]/u, "'");
export const programName = (word: string) =>
  word
    .split(/[\\/]/u)
    .at(-1)!
    .replace(/\.(?:exe|com)$/iu, '')
    .toLowerCase();

const HERE_STRING = /^@["'“”„‘’‚‛][^\S\n]*\n/u;
/** At a line break: whether the next line begins with the end of this here-string. */
const hereStringEnds = (line: string, at: number, quote: string): boolean =>
  straight(line[at + 1] ?? '') === quote[1] && line[at + 2] === '@';
/** `${any name}` of PowerShell, whatever it holds. */
const NAMED_IN_BRACES = /^\$\{(?:`[^]|[^`{}])*\}/u;
const HEREDOC = /^<<(-?)(?!<)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\[^\n]|[^\s'"\\;&|<>()])+)/u;

/**
 * Every command a shell line visibly names, as argv, to compare with the person's deny rules.
 *
 * This only ever supplies evidence for a deny, never for an allow, so it reads broadly: control
 * syntax, substitutions (inside double quotes too), here-documents and `sh -c` are all looked into.
 * A name the shell only works out while running (`$cmd x`) cannot be seen here. `onUnsure` is told
 * when the line itself may not have been read as the shell reads it: a quote stays open, for one.
 */
export function shellDenySegments(
  line: string,
  // `true` reads PowerShell, `'cmd'` the text after `cmd /c`, `false` a POSIX shell.
  windows: boolean | 'cmd' = process.platform === 'win32',
  depth = 0,
  seen = new Set<string>(),
  onUnsure?: () => void,
  /** Whether `${…}` of a POSIX shell is read as one word, as the shell reads it. */
  braces = true,
): string[][] {
  // Nested wrappers name the same inner line many times over; once is enough.
  const key = `${depth} ${windows} ${braces} ${line}`;
  if (seen.has(key)) return [];
  seen.add(key);
  const cmd = windows === 'cmd';
  const powerShell = windows === true;
  const space = powerShell ? spaces.powerShell : cmd ? spaces.cmd : spaces.posix;
  const segments: string[][] = [];
  const stack: Frame[] = [];
  const heredocs: { end: string; tabs: boolean }[] = [];
  let frame = newFrame();
  let redirect = false;
  let unsure = false;
  const flush = () => {
    frame.begun = false;
    if (!frame.word) return;
    // The rest of the line is handed on as it is, quotes too.
    unsure ||= powerShell && frame.word === '--%';
    if (redirect) redirect = false;
    else frame.words.push(frame.word);
    frame.word = '';
  };
  const end = () => {
    flush();
    redirect = false;
    for (const start of [0, ...frame.blocks])
      if (start < frame.words.length) segments.push(frame.words.slice(start));
    frame.words = [];
    frame.blocks = [];
  };
  const open = (close: string) => {
    redirect = false;
    stack.push(frame);
    frame = newFrame(close);
  };
  const close = () => {
    end();
    frame = stack.pop() ?? newFrame();
  };
  const nested = (text: string) => {
    if (depth < 4)
      for (const segment of shellDenySegments(text, windows, depth + 1, seen, undefined, braces))
        segments.push(segment);
  };
  // `for /f %i in ('git push')` runs what is quoted; cmd keeps these quotes anywhere else.
  if (cmd)
    for (const [, , text] of line.matchAll(/\(\s*(['`])([^]{1,4096}?)\1\s*\)/gu)) nested(text!);
  const rest = (from: number, length = 200) => line.slice(from, from + length);
  for (let i = 0; i < line.length; i++) {
    const c = powerShell ? straight(line[i]!) : line[i]!;
    if (
      cmd &&
      !frame.quote &&
      /[,;=]/u.test(c) &&
      (!frame.word || [...frame.words.slice(0, 5), frame.word].some((word) => cmdOwn.test(word)))
    )
      flush();
    else if (cmd && !/[\s"^&|;()<>]/u.test(c)) {
      // Everything else, `'`, `#`, `@` and braces included, is plain text to cmd.
      frame.word += c;
    } else if (cmd && frame.quote && c !== '"') frame.word += c;
    else if (frame.quote === "'") {
      if (c === "'") frame.quote = '';
      else frame.word += c;
    } else if (frame.quote.startsWith('@') && c === '\n' && hereStringEnds(line, i, frame.quote)) {
      frame.quote = '';
      i += 2;
    } else if (frame.quote === "@'" || (frame.quote === '@"' && c === '"')) frame.word += c;
    else if (powerShell && !frame.quote && !frame.word && c === '@' && HERE_STRING.test(rest(i))) {
      frame.quote = `@${straight(line[++i]!)}`;
      frame.begun = true;
      while (line[i + 1] !== '\n') i++;
    } else if (!windows && !frame.quote && c === '$' && /["']/u.test(line[i + 1] ?? '')) {
      // `$'…'` lets a backslash escape its quote; `$"…"` reads like `"…"`.
      frame.quote = line[++i] === "'" ? "$'" : '"';
      frame.begun = true;
    } else if (frame.quote === "$'") {
      if (c === "'") frame.quote = '';
      else if (c !== '\\') frame.word += c;
      else {
        const [escape, code, octal] =
          /^\\(?:(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,6})|([0-7]{1,3})|[^])/u.exec(
            line.slice(i, i + 8),
          ) ?? ['\\'];
        i += escape.length - 1;
        const point = code ? parseInt(code.slice(1), 16) : octal ? parseInt(octal, 8) : undefined;
        frame.word +=
          point === undefined
            ? ({ n: '\n', r: '\n', t: '\t' }[escape.slice(1)] ?? escape.slice(1))
            : String.fromCodePoint(Math.min(point, 0x10ffff));
      }
    } else if (c === (cmd ? '^' : windows ? '`' : '\\')) {
      const next = line[++i];
      if (next === '\r' && line[i + 1] === '\n') i++;
      else if (next !== undefined && next !== '\n') frame.word += next;
    } else if (c === '$' && NAMED_IN_BRACES.test(powerShell ? rest(i) : '')) {
      const [name] = NAMED_IN_BRACES.exec(rest(i))!;
      frame.word += name;
      i += name.length - 1;
    } else if (!windows && c === '$' && line[i + 1] === '$') {
      frame.word += '$$';
      i++;
    } else if (braces && !windows && !frame.quote && c === '$' && /^\$\{[^\s|]/u.test(rest(i, 3))) {
      frame.word += '${';
      frame.braces++;
      i++;
    } else if (c === '`') {
      if (frame.close === '`') close();
      else {
        // Stands for the substituted text, so the words around it keep their places.
        frame.word += '$';
        open('`');
      }
    } else if (c === '$' && line[i + 1] === '(') {
      frame.word += '$';
      i++;
      open(')');
    } else if (frame.quote) {
      if (c === frame.quote) frame.quote = '';
      else frame.word += c;
    } else if (c === '"' || c === "'") {
      frame.quote = c;
      frame.begun = true;
      // `."git" push` runs it, as `. git push` does.
      if (powerShell && frame.word === '.' && frame.words.length === 0) frame.word = '';
    } else if (frame.braces > 0 && !(c === '(' && /[<>]/u.test(line[i - 1] ?? ''))) {
      frame.word += c;
      if (c === '}') frame.braces--;
    } else if (powerShell && c === '<' && line[i + 1] === '#') {
      // Within a word it is a part of that.
      const end = frame.word || frame.begun ? i : line.indexOf('#>', i + 2);
      if (end === i) frame.word += '<#';
      // Right after a text it may begin a comment all the same.
      unsure ||= end === i && frame.begun;
      i = end < 0 ? line.length : end + 1;
    } else if (c === '#' && !frame.word && !frame.begun && !/[<>]/u.test(line[i - 1] ?? '')) {
      while (i + 1 < line.length && !(powerShell ? /[\r\n]/u : /\n/u).test(line[i + 1]!)) i++;
    } else if (c === '#') {
      // PowerShell begins a comment after a value too, unless the value is an argument.
      unsure ||= powerShell && (frame.begun || !/^[a-z][\w./:-]*$/iu.test(frame.word));
      frame.word += c;
    } else if (c === '(') {
      const sums = frame.sums || (!windows && line[i - 1] === '(');
      end();
      open(')');
      frame.sums = sums;
    } else if (c === ')') {
      if (frame.close === ')') close();
      else end();
    } else if (windows && c === '{') {
      // `${name}` and `stash@{0}` are part of a word; any other brace opens a script block.
      const name =
        /[$@]$/u.test(frame.word) && frame.word !== '@' && line.slice(i).match(/^\{[^{}]*\}/u);
      if (name) {
        frame.word += name[0];
        i += name[0].length - 1;
      } else {
        flush();
        open('}');
      }
    } else if (windows && c === '}') {
      if (frame.close === '}') {
        close();
        frame.blocks.push(frame.words.length);
      } else end();
    } else if (c === '<' || c === '>') {
      if (/^(?:\d+|\{\w+\})$/u.test(frame.word)) frame.word = '';
      flush();
      const heredoc = powerShell ? null : HEREDOC.exec(rest(i));
      // Or two groups, and a heredoc in them.
      if (frame.sums) unsure ||= heredoc !== null;
      if (heredoc && !frame.sums) {
        // Quoted in part or whole, the marker is what the quotes hold.
        const end = heredoc[2]!.replace(/'([^']*)'|"([^"]*)"|\\([^])/gu, '$1$2$3');
        heredocs.push({ end, tabs: heredoc[1] === '-' });
        i += heredoc[0].length - 1;
      } else {
        i += /^(?:<<<|<>|[<>]{1,2}[&|]?)/u.exec(rest(i, 3))![0].length - 1;
        redirect = true;
      }
    } else if (c === '\n' && heredocs.length) {
      end();
      for (const { end: marker, tabs } of heredocs.splice(0)) {
        const lines = line.slice(i + 1).split('\n');
        const stop = lines.findIndex(
          (text) => (tabs ? text.replace(/^\t+/u, '') : text).replace(/\r$/u, '') === marker,
        );
        // The shell substitutes there too, and knows no comments and no single quotes.
        for (const text of lines.slice(0, stop < 0 ? undefined : stop))
          if (/[$`]/u.test(text)) nested(text.replace(/\$?'|(?<!\S)#+/gu, ''));
        if (stop < 0) {
          unsure = true;
          break;
        }
        // Each line alone, so an apostrophe in the text cannot hide what comes after it.
        for (const text of lines.slice(0, stop)) nested(text);
        i += lines.slice(0, stop + 1).join('\n').length + 1;
      }
    } else if (/[;&|\n]/u.test(c) || (c === '\r' && (windows || /^(?:\n|$)/u.test(rest(i + 1, 1)))))
      end();
    else if (space.test(c)) flush();
    // Before an option PowerShell takes a longer dash for the plain one.
    else frame.word += powerShell && !frame.word && /[–—―]/u.test(c) ? '-' : c;
  }
  unsure ||= frame.quote !== '' || frame.braces > 0 || stack.length > 0;
  if (unsure) onUnsure?.();
  end();
  while (stack.length) close();
  end();
  // Where this reading went wrong, look at the lines one by one as well.
  if (unsure && line.includes('\n')) for (const text of line.split('\n')) nested(text);

  return segments.flatMap((segment) => {
    // `@` before a command only stops cmd from printing it.
    const unmuted = (words: string[]) =>
      cmd ? [words[0]!.replace(/^@+/u, ''), ...words.slice(1)].filter((word) => word) : words;
    const words = unmuted(segment);
    let first = 0;
    let condition = false;
    while (first < words.length) {
      // `function name { …`
      if (!windows && words[first] === 'function' && words[first + 2] === '{') first += 3;
      if (first === words.length) break;
      const word = windows ? words[first]!.toLowerCase() : words[first]!;
      if (!assignment.test(word) && !keywords.has(word)) break;
      condition ||= windows && word === 'if';
      first++;
      if (word === 'time') while (words[first]?.startsWith('-')) first++;
    }
    let command = words.slice(first);
    if (windows) {
      // `$out = git push`, `[string]$out=git push`, `return git push`
      const target = /^(?:\[[^\]]*\])*\$[^=]*=?/u.exec(command[0] ?? '')?.[0];
      if (target?.endsWith('=')) command = [command[0]!.slice(target.length), ...command.slice(1)];
      else if (target && /^[-+*/%?]*=/u.test(command[1] ?? ''))
        command = [command[1]!.replace(/^[^=]*=/u, ''), ...command.slice(2)];
      else if (/^return$/iu.test(command[0] ?? '')) command = command.slice(1);
      if (command[0] === '') command = command.slice(1);
    }
    if (!command[0]) return [];
    const name = programName(command[0]);
    const result = [command];
    // Their own options differ too much to parse, so each later word may be the command.
    // Nor does cmd mark where the condition of `if exist dist git push` ends.
    if (condition || wrappers.has(name))
      for (let i = 1; i < command.length; i++) result.push(unmuted(command.slice(i, i + 256)));
    const inner = result.flatMap((words): { text: string; windows: boolean | 'cmd' }[] => {
      if (!words[0]) return [];
      const program = programName(words[0]);
      if (program === 'eval') return [{ text: words.slice(1).join(' '), windows }];
      if (program === 'iex' || program === 'invoke-expression') {
        const text = words.slice(1).join(' ');
        return [{ text: text.replace(/^-c[a-z]*(?::|\s|$)/iu, ''), windows: true }];
      }
      if (program === 'cmd') {
        const at = words.findIndex((word, i) => i > 0 && /^\/(?:[^/]*\/)*[ck]/iu.test(word));
        if (at < 0) return [];
        const text = [words[at]!.replace(/^\/(?:[^/]*\/)*[ck]/iu, ''), ...words.slice(at + 1)];
        return [{ text: text.join(' '), windows: 'cmd' }];
      }
      if (!posixShells.has(program) && !powerShells.has(program)) return [];
      const powerShell = powerShells.has(program);
      // Any clear start of `-Command` works, and Windows PowerShell also runs a bare line.
      const option = powerShell ? /^[-/]c(?:o|om|omm|omma|omman|ommand)?$/iu : /^-[a-z]*c$/iu;
      const flag = words.findIndex((word, i) => i > 0 && option.test(word));
      const bare = powerShell ? words.findIndex((word, i) => i > 0 && /\s/u.test(word)) : -1;
      let start = flag < 0 ? bare : flag + 1;
      // `bash -c -x 'text'`: its options go on.
      while (!powerShell && start > 0 && /^[-+]/u.test(words[start] ?? ''))
        start += /^[-+][a-z]*[oO]$/u.test(words[start]!) ? 2 : 1;
      // The called shell's own syntax applies inside, whichever shell this line is for.
      return start < 0 ? [] : [{ text: words.slice(start).join(' '), windows: powerShell }];
    });
    if (depth < 4)
      for (const { text, windows } of inner)
        for (const segment of shellDenySegments(text, windows, depth + 1, seen, undefined, braces))
          result.push(segment);
    return result;
  });
}

/**
 * For the person's deny rules, which only ever refuse: a line with `${…}` is also read with no regard
 * to the braces, so that nothing written between them is out of a rule's reach.
 */
export const shellDenyReadings = (
  line: string,
  windows: boolean | 'cmd' = process.platform === 'win32',
): string[][] => [
  ...shellDenySegments(line, windows),
  ...(line.includes('${') ? shellDenySegments(line, windows, 0, undefined, undefined, false) : []),
];
