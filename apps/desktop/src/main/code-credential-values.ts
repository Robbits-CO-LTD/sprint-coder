import { CREDENTIAL_NAME } from './secret-redactor';

/**
 * Finds the value after each credential name, and tells the few that hold no secret
 * (`password: string`, `apiKey: z.string()`) from the rest.
 *
 * There is no parser behind it. A value ends only where a line clearly ends it, and everything up to
 * there is masked, to the end of the text when nothing does. In code it is left alone when all of it
 * is names; in a comment, a string or prose, where any word may be the value, only a few shapes are.
 */
export type CredentialText = 'code' | 'model' | 'plain' | 'judged';
type Label = { sign: number; at: number; end: number; harmless: boolean; quoted: boolean };

const CODE_FILE = /\.(?:tsx?|jsx?|mjs|cjs|py|rs|go|java|kt|cs|swift)$/iu;
/** `password: `, `"token" = `. A comparison (`token == x`) assigns nothing. */
const PLAIN_LABEL = `${CREDENTIAL_NAME}["']?\\s*[:=](?![:=]\\s)\\s*`;
/** What the rules in `secret-redactor.ts` take for a value: anything shorter is not one. */
const VALUE = '["\']|[^\\s,;]{4}|(?<=cookie\\s*[:=]\\s*)[^\\r\\n]{8}';
/** In code also `new Secret(`, `:=`, `??=` and `["token"] =`. */
const CODE_LABEL = new RegExp(
  `${PLAIN_LABEL}(?=${VALUE}|(?:new|if|str)\\b|/[/*])|${CREDENTIAL_NAME}["']?\\]?(?:\\s*(?:[!:]|\\?\\?|\\|\\|))?\\s*=\\s*(?=(["'\`])(?!\\1))`,
  'giu',
);
const TEXT_LABEL = new RegExp(PLAIN_LABEL, 'giu');
const HAS_VALUE = new RegExp(`(?:${VALUE})`, 'uy');
const MAX_NAMES = 500;

/** Numbers are values, except in these names. */
const NUMBERED =
  /sha_?(?:1|224|256|384|512)|md5|utf_?(?:8|16)|base(?:32|58|64)|(?:int|float)(?:8|16|32|64)|(?<![\w$])[uif](?:8|16|32|64)(?![\w$])|oauth2|ed25519|x509/giu;
const EMPTY = /(?<!["'`\w])(["'`])\1(?!\1)/gu;
const NAMES = /^[A-Za-z_$\s.,;?!:|&<>=+*{}[\]()-]*/u;
const UNBROKEN = /[a-z]{16}|[A-Z]{16}/u;
const COMMENT = /(?<!:)\/\/|\/\*|(?<![\w.&])#(?!\[|!)/u;
const TYPE =
  '(?:string|number|boolean|unknown|any|never|null|undefined|String|Boolean|bool|str|true|false|None)';
const HARMLESS_TEXT = new RegExp(
  `(?:${TYPE}(?:\\[\\]|\\?)*(?:\\s*\\|\\s*${TYPE})*|(?:await )?(?:[A-Za-z_$]+\\.)*(?:[a-z]+[A-Z][A-Za-z]*|(?<=\\.)[a-z]+)\\(\\)|(?:process|import\\.meta)\\.env\\.[A-Z_]+|(?:[A-Za-z_$]+\\??\\.)+[A-Za-z_$]*(?:[Kk]ey|[Tt]oken|[Pp]assword|[Ss]ecret|[Cc]ookie)|(["'\`])\\1(?!\\1))(?=[ \\t]*(?:[\\r\\n]|$)|[ \\t]?[;,:)}>\\]"'\`]+(?:[^\\x21-\\x7e]|$))`,
  'uy',
);
/** `const token = foo` is code even in a file where other lines are text. */
const DECLARED = /(?:\b(?:const|let|var|val|mut)\s+|\b(?:this|self)\.)$/u;

/** A quoted value that a bracket or the next field closes on the spot, as in JSON. */
const CLOSED_FIELD =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')(?=\s*(?:[}\]]|,\s*["']?[\w.-]+["']?\s*:))/uy;
const STRINGS = /\\[^]|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\\n])*`/gu;
/** The only ends of a line, and starts of the next one, that end a value. */
const LAST = {
  code: /(?:[\w$)\]}"'`;,]|[\u0080-\u{10ffff}]|[\w>)\]][?!]|[^=\s-]>)$/u,
  text: /[^\\([{|&=+<?:]$/u,
};
const WORD_GOES_ON = /\b(?:or|and|not|else|await|in|is|as|new|if|switch|match)$/u;
const FIELD = '["\'][^"\'\\n]+["\']\\s*[:=]|```';
const NEXT = {
  code: new RegExp(
    `(?!(?:or|and|else|catch|switch|get)\\b|if\\b[^\\n:({]*\\belse\\b)(?:[\\w$)}\\]@*]|<[/\\w]|[^\\x00-\\x7f]|${FIELD}|$)`,
    'uy',
  ),
  text: new RegExp(`(?![-+]?\\s*["'\`(]|[?:.{]|\\|\\||&&|(?:or|and|else)\\b)|${FIELD}`, 'uy'),
};
const SKIP = /(?:\s+|\/\/.*|#.*|\/\*[^]{0,4000}?\*\/)*/uy;

export function isCodeFile(path: string | undefined): path is string {
  return path !== undefined && CODE_FILE.test(path);
}

function at(pattern: RegExp, text: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0];
}

const indent = (text: string, index: number): number => at(/[ \t]*/uy, text, index)!.length;

/** The end of the line that ends the value at `from`, or -1 when there is none before `limit`. */
function valueEnd(
  text: string,
  from: number,
  before: string,
  as: 'code' | 'text',
  /** The label only refers to something (`Token::new(`, `token==`): braces open a block after it. */
  reference: boolean,
  limit = Infinity,
): number {
  const margin = indent(before, 0);
  // Counted with and without the strings on each line: a value ends only when both agree.
  const depth = [0, 0];
  const quotes = [0, 0, 0, 0, 0, 0];
  const add = (part: string, brackets: boolean): void => {
    [part.replace(/\\[^]/gu, ''), part.replace(STRINGS, '')].forEach((view, index) => {
      [/"/gu, /`/gu, /'''/gu].forEach((quote, kind) => {
        quotes[index * 3 + kind]! += view.match(quote)?.length ?? 0;
      });
      if (!brackets) return;
      for (const bracket of view.match(reference ? /[([\])]/gu : /[([{}\])]/gu) ?? [])
        // Once the bracket around the value closes, what opens after it is not part of the value.
        if (depth[index]! >= 0) depth[index]! += '([{'.includes(bracket) ? 1 : -1;
    });
  };
  add(before, false);
  for (let start = from; ;) {
    // Never past `limit`: a long line would be read again for each label on it.
    const newline = text.slice(start, limit + 1).indexOf('\n');
    if (newline < 0 && limit < text.length) return -1;
    const end = newline < 0 ? text.length : start + newline;
    add(text.slice(start, end), true);
    if (newline < 0) return end;
    start = end + 1;
    if (quotes.some((quote) => quote % 2 === 1) || depth.some((open) => open > 0)) continue;
    const left = depth.every((open) => open < 0);
    const last = text.slice(Math.max(from, end - 200), end).trimEnd();
    if (as === 'code' && last.endsWith(';')) return end;
    const opens = (left || reference) && /[{:]$/u.test(last);
    if (last !== '' && !opens && (!LAST[as].test(last) || WORD_GOES_ON.test(last))) continue;
    const next = end + at(SKIP, text, end)!.length;
    const deeper = indent(text, text.lastIndexOf('\n', next - 1) + 1) > margin;
    if (at(NEXT[as], text, next) !== undefined && (left || reference || !deeper)) return end;
  }
}

/** Whether the value is too short to be one, over all its lines (`f(` may go on). */
function isShort(text: string, from: number, before: string, label: string): boolean {
  if (at(HAS_VALUE, text, from) !== undefined) return false;
  const end = valueEnd(text, from, before, 'text', false, from + 40);
  return (
    end >= 0 && text.slice(from, end).replace(/\s/gu, '').length < (/cookie/iu.test(label) ? 8 : 4)
  );
}

/** Whether all of the value is names. A type or an argument ends at its comma, other code does not. */
function isNames(text: string, from: number, before: string, label: string): boolean {
  const window = text
    .slice(from, from + MAX_NAMES)
    .replace(EMPTY, '  ')
    .replace(NUMBERED, (name) => 'n'.repeat(name.length));
  const names = NAMES.exec(window)![0];
  const assigned = label.includes('=');
  let depth = 0;
  let end = 0;
  for (; end < names.length; end += 1) {
    const character = names[end]!;
    if ('([{'.includes(character)) depth += 1;
    if (')]}'.includes(character)) depth -= 1;
    if (depth === 0 && character === ';') break;
    if (assigned || depth > 0) continue;
    if (depth < 0 || (character === ',' && !names.slice(0, end).includes('<'))) break;
  }
  if (end === names.length)
    end = valueEnd(text, from, before, 'code', false, from + names.length) - from;
  if (end < 0 || UNBROKEN.test(names.slice(0, end))) return false;
  const rest = at(/.{0,1000}/uy, text, from + end)!;
  return !COMMENT.test(rest) && !/^[;,](?:[\w$"'`(]|\s*["'`](?![\w$.-]+["']\s*:))/u.test(rest);
}

/** The same where any word may be the value. Nothing after it on its line may belong to it. */
function isHarmlessText(text: string, from: number, before: string, as: 'code' | 'text'): boolean {
  const shape = at(HARMLESS_TEXT, text, from);
  if (shape === undefined) return false;
  const rest = at(/.{0,1000}/uy, text, from + shape.length)!;
  const next = rest.replace(/^[\s;,:)}>\]"'`]+/u, '');
  if (COMMENT.test(rest) || /^[|&?+.=<([{]|["']/u.test(next)) return false;
  const limit = from + shape.length + rest.length;
  return next !== '' || valueEnd(text, from, before, as, false, limit) >= 0;
}

/** Whether some line leaves a string, a comment or markup open, so that a later line may be text. */
function holdsText(text: string, path: string): boolean {
  if (/\.(?:[jt]sx|js)$/iu.test(path)) return true;
  const lines = text.split('\n');
  return lines.some((line, index) => {
    const bare = line.replace(STRINGS, '');
    if (/["`]|'''/u.test(bare)) return true;
    const open = bare.lastIndexOf('/*') > bare.lastIndexOf('*/');
    return open && !/^\s*\*/u.test(lines[index + 1] ?? '');
  });
}

/** `scan`: only tell which labels are harmless, those inside another value as well. */
export function findCredentialLabels(
  text: string,
  kind: CredentialText,
  path = '',
  scan = false,
): Label[] {
  const labels: Label[] = [];
  let mixed: boolean | undefined;
  let cursor = 0;
  for (const { 0: label, index } of text.matchAll(kind === 'code' ? CODE_LABEL : TEXT_LABEL)) {
    if (index < cursor) continue;
    const from = index + label.length;
    const sign = index + label.search(/[:=]/u);
    let line = /.*$/u.exec(text.slice(Math.max(0, index - MAX_NAMES), index))![0];
    const cut = line.length === MAX_NAMES;
    // The quote before a quoted name (`"db_token":`) is closed in the label.
    if (/["']/u.test(label)) line = line.replace(/["'][^"'\s]*$/u, '');
    const bare = line.replace(STRINGS, '');
    const comment = COMMENT.test(bare) || /^\s*\*/u.test(bare);
    const as = kind === 'code' && !comment ? 'code' : 'text';
    const inText = as === 'text' || cut || /["'`]/u.test(bare);
    let harmless = kind !== 'code' && isShort(text, from, line, label);
    if (
      kind === 'judged' ||
      (!inText && (DECLARED.test(line) || !(mixed ??= holdsText(text, path))))
    )
      harmless ||= isNames(text, from, line, label);
    else if (kind !== 'plain') harmless ||= isHarmlessText(text, from, line, as);
    // A cookie that is not a quoted field goes on to the end of its line.
    const whole = kind === 'code' || /cookie\s*[:=]/iu.test(label);
    const field = whole ? undefined : at(CLOSED_FIELD, text, from);
    const reference = /::|==/u.test(text.slice(sign, sign + 2));
    cursor =
      harmless || scan
        ? from
        : field === undefined
          ? valueEnd(text, from, line, as, reference)
          : from + field.length;
    labels.push({ sign, at: from, end: cursor, harmless, quoted: field !== undefined });
  }
  return labels;
}

function rewrite(text: string, labels: readonly Label[], map: (label: Label) => string): string {
  let output = '';
  let cursor = 0;
  for (const label of labels) {
    output += text.slice(cursor, label.sign) + map(label);
    cursor = label.end;
  }
  return output + text.slice(cursor);
}

/** The text with every value masked. Its lines and the punctuation after a value stay. */
export function maskValues(text: string, labels: readonly Label[]): string {
  return rewrite(text, labels, ({ sign, at: from, end, harmless, quoted }) => {
    if (harmless) return text.slice(sign, end);
    // On the line of its name, so that the two are still read together.
    const head = text.slice(sign, from).replace(/\s*\n[^]*/u, '');
    let last = sign + text.slice(sign, end).trimEnd().length;
    if (/[;,]/u.test(text[last - 1]!)) last -= 1;
    const lines = text.slice(sign + head.length, last).replace(/[^\r\n]+/gu, '');
    return `${head}${quoted ? '"[REDACTED]"' : '[REDACTED]'}${lines}${text.slice(last, end)}`;
  });
}

/** The text with the labels that hold no secret written with a full-width sign, which no scan stops at. */
export function hideHarmlessLabels(text: string, labels: readonly Label[]): string {
  return rewrite(text, labels, ({ sign, end, harmless }) => {
    const label = text.slice(sign, end);
    return harmless
      ? label.replace(/[:=]+/u, (marks) => (marks.includes('=') ? '\uff1d' : '\uff1a'))
      : label;
  });
}
