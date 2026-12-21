const assignment = /^[a-zA-Z_][a-zA-Z_0-9]*\+?=/u;
const keywords = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '{', '!', 'time']);
// Programs that run the command named in their own arguments.
const wrappers = new Set(
  'command builtin exec env nohup nice timeout sudo xargs find watch call start'.split(' '),
);
const posixShells = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const powerShells = new Set(['powershell', 'pwsh']);

// `blocks` holds where each PowerShell `{ … }` ended: a new command may start there.
type Frame = { words: string[]; word: string; quote: string; close: string; blocks: number[] };
const newFrame = (close = ''): Frame => ({ words: [], word: '', quote: '', close, blocks: [] });
const programName = (word: string) =>
  word
    .split(/[\\/]/u)
    .at(-1)!
    .replace(/\.(?:exe|com)$/iu, '')
    .toLowerCase();

/**
 * Every command a shell line visibly names, as argv, to compare with the person's deny rules.
 *
 * This only ever supplies evidence for a deny, never for an allow, so it reads broadly: control
 * syntax, substitutions (inside double quotes too), here-documents and `sh -c` are all looked into.
 * A name the shell only works out while running (`$cmd x`) cannot be seen here.
 */
export function shellDenySegments(
  line: string,
  windows = process.platform === 'win32',
  depth = 0,
): string[][] {
  const segments: string[][] = [];
  const stack: Frame[] = [];
  const heredocs: { end: string; tabs: boolean }[] = [];
  let frame = newFrame();
  let redirect = false;
  const flush = () => {
    if (!frame.word) return;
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
    if (depth < 4) segments.push(...shellDenySegments(text, windows, depth + 1));
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (frame.quote === "'") {
      if (c === "'") frame.quote = '';
      else frame.word += c;
    } else if (!windows && !frame.quote && c === '$' && /["']/u.test(line[i + 1] ?? '')) {
      // `$'…'` lets a backslash escape its quote; `$"…"` reads like `"…"`.
      frame.quote = line[++i] === "'" ? "$'" : '"';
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
    } else if (c === (windows ? '`' : '\\')) {
      const next = line[++i];
      if (next === '\r' && line[i + 1] === '\n') i++;
      else if (next !== undefined && next !== '\n') frame.word += next;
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
    } else if (c === '"' || c === "'") frame.quote = c;
    else if (c === '#' && !frame.word) {
      while (i + 1 < line.length && line[i + 1] !== '\n') i++;
    } else if (c === '(') {
      end();
      open(')');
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
      if (/^\d+$/u.test(frame.word)) frame.word = '';
      flush();
      const heredoc = /^<<(-?)[ \t]*(['"\\]?)([\w.-]+)/u.exec(line.slice(i, i + 200));
      if (heredoc && line[i + 2] !== '<') {
        heredocs.push({ end: heredoc[3]!, tabs: heredoc[1] === '-' });
        i += heredoc[0].length - 1;
        if (heredoc[2] === "'" || heredoc[2] === '"') i++;
      } else {
        while (/[<>&|]/u.test(line[i + 1] ?? '')) i++;
        redirect = true;
      }
    } else if (c === '\n' && heredocs.length) {
      end();
      for (const { end: marker, tabs } of heredocs.splice(0)) {
        const rest = line.slice(i + 1).split('\n');
        const stop = rest.findIndex(
          (text) => (tabs ? text.replace(/^\t+/u, '') : text).replace(/\r$/u, '') === marker,
        );
        if (stop < 0) break;
        // Each line alone, so an apostrophe in the text cannot hide what comes after it.
        for (const text of rest.slice(0, stop)) nested(text);
        i += rest.slice(0, stop + 1).join('\n').length + 1;
      }
    } else if (/[;&|\r\n]/u.test(c)) end();
    else if (/\s/u.test(c)) flush();
    else frame.word += c;
  }
  const unclosed = frame.quote !== '' || stack.length > 0;
  end();
  while (stack.length) close();
  end();
  // An unclosed quote means this reading went wrong; look at the lines one by one as well.
  if (unclosed && line.includes('\n')) for (const text of line.split('\n')) nested(text);

  return segments.flatMap((words) => {
    let first = 0;
    let condition = false;
    while (first < words.length) {
      const word = windows ? words[first]!.toLowerCase() : words[first]!;
      if (!assignment.test(word) && !keywords.has(word)) break;
      condition ||= windows && word === 'if';
      first++;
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
      for (let i = 1; i < command.length; i++) result.push(command.slice(i));
    const inner = result.flatMap((words) => {
      const program = programName(words[0]!);
      if (['eval', 'iex', 'invoke-expression'].includes(program))
        return [{ text: words.slice(1).join(' '), windows }];
      if (program === 'cmd') {
        const at = words.findIndex((word, i) => i > 0 && /^\/(?:[^/]*\/)*[ck]/iu.test(word));
        if (at < 0) return [];
        const text = [words[at]!.replace(/^\/(?:[^/]*\/)*[ck]/iu, ''), ...words.slice(at + 1)];
        // These are plain text to cmd (`^` is its escape), but would hide the rest from this reader.
        return [{ text: text.join(' ').replace(/[\^`'#{}@]/gu, ''), windows: true }];
      }
      if (!posixShells.has(program) && !powerShells.has(program)) return [];
      const flag = words.findIndex((word, i) => i > 0 && /^-(?:[a-z]*c|command)$/iu.test(word));
      // The called shell's own syntax applies inside, whichever shell this line is for.
      return flag < 0
        ? []
        : [{ text: words.slice(flag + 1).join(' '), windows: powerShells.has(program) }];
    });
    if (depth < 4)
      for (const { text, windows } of inner)
        result.push(...shellDenySegments(text, windows, depth + 1));
    return result;
  });
}
