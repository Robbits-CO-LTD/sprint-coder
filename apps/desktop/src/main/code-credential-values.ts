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
/** YAML puts the value on the lines after such a sign (`password: |-`). */
export const BLOCK_VALUE = '[|>][-+\\d]{0,2}[ \\t]*(?:#.*)?\\r?\\n';
/**
 * What the rules in `secret-redactor.ts` take for a value: anything shorter is not one. The blanks
 * looked back over are bounded, or a long run of them would be read again from each of its places.
 */
const VALUE = `["']|[^\\s,;]{4}|(?<=cookie\\s{0,9}[:=]\\s{0,99})[^\\r\\n]{8}|${BLOCK_VALUE}`;
/** `password: `, `"token" = `. A comparison (`token == x`) assigns nothing. */
const textLabel = (name: string): string => `${name}["']?\\s*[:=](?![:=]\\s)\\s*`;
/** In code also `new Secret(`, `:=`, `??=` and `["token"] =`. */
const codeLabel = (name: string, value: string): string =>
  `${textLabel(name)}(?=${value}|(?:new|if|str)\\b|/[/*])|${name}["']?\\]?(?:\\s*(?:[!:]|\\?\\?|\\|\\|))?\\s*=\\s*(?=(["'\`])(?!\\1))`;
const LABELS = {
  code: new RegExp(codeLabel(CREDENTIAL_NAME, VALUE), 'giu'),
  text: new RegExp(textLabel(CREDENTIAL_NAME), 'giu'),
};

/**
 * The names that count once a text is known to hold a secret. A long one counts anywhere in a name,
 * a short one as a word of it: `SMTP_PASS` and `jwtSecretKey`, not `bypass`.
 */
const LONG = 'passw(?:or)?d|passphrase|secret|credential|token';
const SHORT = 'pass|pwd|pw|pepper|psk|auth|authorization|salt|dsn|cookie|session|creds|bearer';
const KEYS =
  'api|access|secret|signing|encryption|app|private|master|service|server|routing|shared|preshared|vapid|jwt|stripe';
const capital = (words: string): string => words.replace(/\b[a-z]/gu, (c) => c.toUpperCase());
/** Not the name in a mask this app wrote (`[REDACTED_PRIVATE_KEY]`). */
const WIDE_WORD = `(?<!\\[REDACTED_[A-Z_]{0,40})(?:${[
  `(?:${LONG.replace(/[a-z]/gu, (c) => `[${c}${c.toUpperCase()}]`)})(?!i[sz])`,
  // `requirepass` and `PGPASS`, where nothing marks the word.
  '(?<!by|com|sur|tres|over|BY|COM)(?:pass|PASS)(?![A-Za-z])',
  `(?:(?<![A-Za-z])|(?<=\\\\[nrt]))(?:${SHORT}|(?:${KEYS})[ _.:-]?[Kk]ey)s?(?![a-z])`,
  `(?:${capital(SHORT)}|(?:API|${capital(KEYS)})[ _.:-]?[Kk]ey)s?(?![a-z])`,
  `(?<![A-Z])(?:${SHORT.toUpperCase()}|(?:${KEYS.toUpperCase()})[ _-]?KEY)S?(?![A-Za-z])`,
  // `STRIPE_KEY`, whoever the key is for.
  '(?<=[A-Z0-9]_)(?<!(?:PUBLIC|PRIMARY|FOREIGN|CACHE|STORAGE|SORT|PARTITION)_)KEYS?(?![A-Za-z])',
  // These take the value itself.
  '(?:IDENTIFIED|identified) (?:BY|by)|(?<=\\bjwt\\.)(?:sign|verify)|[Hh]mac(?![a-z])',
  'パスワード|暗証番号',
].join('|')})`;
/** With the rest of its name: `SECRET_KEY_BASE`, `token-file`. */
const WIDE_NAME = `${WIDE_WORD}[\\w$]{0,64}(?:-\\w{1,64}){0,8}`;
const WIDE_LABELS = {
  code: new RegExp(codeLabel(`${WIDE_NAME}(?:["'\`]\\])?`, `${VALUE}|[([{]\\s*\\n`), 'gu'),
  text: new RegExp(textLabel(`${WIDE_NAME}(?:["'\`]\\])?`), 'gu'),
};
/** A field of an object whose text is a value. */
export const WIDE_KEY = new RegExp(`${WIDE_WORD}$`, 'u');
const HAS_VALUE = new RegExp(`(?:${VALUE})`, 'uy');
const MAX_NAMES = 500;

/** Numbers are values, except in these names. */
export const NUMBERED =
  /sha_?(?:1|224|256|384|512)|md5|utf_?(?:8|16)|base(?:32|58|64)|(?:int|float)(?:8|16|32|64)|(?<![\w$])[uif](?:8|16|32|64)(?![\w$])|oauth2|ed25519|x509/giu;
const EMPTY = /(?<!["'`\w])(["'`])\1(?!\1)/gu;
const NAMES = /^[A-Za-z_$\s.,;?!:|&<>=+*{}[\]()-]*/u;
export const UNBROKEN = /[a-z]{16}|[A-Z]{16}/u;
const COMMENT = /(?<!:)\/\/|\/\*|(?<![\w.&])#(?!\[|!)/u;
const TYPE =
  '(?:string|number|boolean|unknown|any|never|null|undefined|String|Boolean|bool|str|true|false|None)';
const HARMLESS_TEXT = new RegExp(
  `(?:${TYPE}(?:\\[\\]|\\?)*(?:\\s*\\|\\s*${TYPE})*|(?:await )?(?:[A-Za-z_$]+\\.)*(?:[a-z]+[A-Z][A-Za-z]*|(?<=\\.)[a-z]+)\\(\\)|(?:process|import\\.meta)\\.env\\.[A-Z_]+|(?:[A-Za-z_$]+\\??\\.)+[A-Za-z_$]*(?:[Kk]ey|[Tt]oken|[Pp]assword|[Ss]ecret|[Cc]ookie)|(["'\`])\\1(?!\\1))(?=[ \\t]*(?:[\\r\\n]|$)|[ \\t]?(?:[;,:)}>\\]"'\`]+(?:[^\\x21-\\x7e]|$)|[ぁ-ん]))`,
  'uy',
);
/** A type alone. `any`, `never` and `true` are left out: they are words a passphrase may start with. */
const TYPE_NAME = '(?:string|number|boolean|bool|str|String|Boolean|null|undefined)(?:\\[\\]|\\?)*';
const NAMED_TYPE = new RegExp(
  `${TYPE_NAME}(?:\\s*\\|\\s*${TYPE_NAME})*(?![\\w$\\\\-]|\\.\\w)`,
  'uy',
);
/** `(default "x")`, `e.g. 'x'` */
const NAMED_VALUE =
  /(?:\b(?:default|value|e\.g|example|such as)|既定|初期値|値|例)[^"'`\n]{0,20}(["'`])[^"'`\n]{4,}\1/iu;
/** What closes the field, the code span or the sentence of a type. */
const TYPE_CLOSED = /^(?:["'`](?!\w)|[)\]}>;,.*])*/u;
/** `const token = foo` is code even in a file where other lines are text. */
const DECLARED = /(?:\b(?:const|let|var|val|mut)\s+|\b(?:this|self)\.)$/u;

/** A quoted value that a bracket or the next field closes on the spot, as in JSON. */
const CLOSED_FIELD =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')(?=\s*(?:[}\]]|,\s*(?:"[\w.-]+"|'[\w.-]+'|[\w.-]+)\s*:))/uy;
export const STRINGS = /\\[^]|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\\n])*`/gu;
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
const SKIPPED = /[^\S\n]+|\n|\/\/.*|#.*|\/\*[^]{0,4000}?\*\//uy;
/**
 * A text, and where the blanks and comments from an index end: each is read only once. `steps` counts
 * the lines read only to tell whether a value is harmless. After `MAX_STEPS` none is said to be.
 */
type Source = { readonly text: string; readonly skipped: Map<number, number>; steps: number };
const MAX_STEPS = 250_000;
const sourceOf = (text: string): Source => ({ text, skipped: new Map(), steps: 0 });

/** What the rules mask is not a value again. */
const MASKED = /["']?(?:(?:Basic|Bearer)\s+)?\[REDACTED\]/iuy;
const WIDE = new RegExp(WIDE_NAME, 'gu');
/** What may stand between a name and its value, where no `:` or `=` does. */
const GAP =
  /(?:<\/(?:key|name|t[dh]|dt)>(?=\s*<)|["'`)\]?!*：]*(?:\s*(?:=>|(?<=\))\.|[,({}|>]|\[(?!REDACTED))|(?<=：)|\s))\s*/uy;
/** `<key>TOKEN</key>` and `<token>`, with the value on the next line. */
const TAG_ONLY = /^(?:<\/(?:key|name|t[dh]|dt)>|>)\s*$/u;
const LABEL_SIGN = /["'`]?\]?\s*[:=](?![=:])/uy;
const IMPORT = /^\s*(?:import|export)\b.*\bfrom\s*["'][\w./@:-]+["'];?\s*$/u;
const BLOCK = new RegExp(BLOCK_VALUE, 'uy');
const WORD = /[\p{L}\p{N}]/u;
/** `name: DB_PASSWORD`, `'DB_PASSWORD',`, `- DB_PASSWORD`: the name itself is the value of a field. */
const NAME_AS_VALUE = /(?:[:=]\s*["']?|^\s*-\s+|["'])$/u;
const VALUE_FIELD = /["']?\b(?:value|default)["']?\s*[:=]\s*/u;
const FIELD_NAME = /\s*(?:-\s+)?(?:["']?[\w.-]+["']?\s*(?:=>|[:=](?![=:]))\s*)?/uy;

export function isCodeFile(path: string | undefined): path is string {
  return path !== undefined && CODE_FILE.test(path);
}

function at(pattern: RegExp, text: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0];
}

const indent = (text: string, index: number): number => at(/[ \t]*/uy, text, index)!.length;

function skip({ text, skipped }: Source, from: number): number {
  const passed: number[] = [];
  let end = from;
  while (!skipped.has(end)) {
    passed.push(end);
    end += at(SKIPPED, text, end)?.length ?? 0;
    if (end === passed.at(-1)) break;
  }
  end = skipped.get(end) ?? end;
  for (const index of passed) skipped.set(index, end);
  return end;
}

/** The end of the line that ends the value at `from`, or -1 when there is none before `limit`. */
function valueEnd(
  source: Source,
  from: number,
  before: string,
  as: 'code' | 'text',
  /** The label only refers to something (`Token::new(`, `token==`): braces open a block after it. */
  reference: boolean,
  limit = Infinity,
): number {
  const { text } = source;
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
    if (limit < Infinity && (source.steps += 1) > MAX_STEPS) return -1;
    // Never past `limit`: a long line would be read again for each label on it.
    const newline = text.slice(start, limit + 1).indexOf('\n');
    if (newline < 0 && limit < text.length) return -1;
    const end = newline < 0 ? text.length : start + newline;
    const line = text.slice(start, end);
    // A blank line ends nothing that the line before it did not.
    const blank = start > from && !/\S/u.test(line);
    if (!blank) add(line, true);
    if (newline < 0) return end;
    start = end + 1;
    if (blank) continue;
    if (quotes.some((quote) => quote % 2 === 1) || depth.some((open) => open > 0)) continue;
    const left = depth.every((open) => open < 0);
    const last = text.slice(Math.max(from, end - 200), end).trimEnd();
    if (as === 'code' && last.endsWith(';')) return end;
    const opens = (left || reference) && /[{:]$/u.test(last);
    if (last !== '' && !opens && (!LAST[as].test(last) || WORD_GOES_ON.test(last))) continue;
    const next = skip(source, end);
    const deeper = indent(text, text.lastIndexOf('\n', next - 1) + 1) > margin;
    if (at(NEXT[as], text, next) !== undefined && (left || reference || !deeper)) return end;
  }
}

/** Whether the value is too short to be one, over all its lines (`f(` may go on). */
function isShort(source: Source, from: number, before: string, label: string): boolean {
  const { text } = source;
  if (at(HAS_VALUE, text, from) !== undefined) return false;
  const end = valueEnd(source, from, before, 'text', false, from + 40);
  return (
    end >= 0 && text.slice(from, end).replace(/\s/gu, '').length < (/cookie/iu.test(label) ? 8 : 4)
  );
}

/** The names `text` starts with. An empty string and a number in a known name count as names. */
function namesAt(text: string): string {
  const plain = text.replace(EMPTY, '  ').replace(NUMBERED, (name) => 'n'.repeat(name.length));
  return NAMES.exec(plain)![0];
}

/** Whether all of the value is names. A type or an argument ends at its comma, other code does not. */
function isNames(source: Source, from: number, before: string, label: string): boolean {
  const { text } = source;
  const names = namesAt(text.slice(from, from + MAX_NAMES));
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
    end = valueEnd(source, from, before, 'code', false, from + names.length) - from;
  if (end < 0 || UNBROKEN.test(names.slice(0, end))) return false;
  const rest = at(/.{0,1000}/uy, text, from + end)!;
  return !COMMENT.test(rest) && !/^[;,](?:[\w$"'`(]|\s*["'`](?![\w$.-]+["']\s*:))/u.test(rest);
}

/** The same where any word may be the value. Nothing after it on its line may belong to it. */
function isHarmlessText(
  source: Source,
  from: number,
  before: string,
  as: 'code' | 'text',
): boolean {
  const { text } = source;
  const shape = at(HARMLESS_TEXT, text, from);
  if (shape === undefined) return false;
  const rest = at(/.{0,1000}/uy, text, from + shape.length)!;
  const next = rest.replace(/^[\s;,:)}>\]"'`]+/u, '');
  if (COMMENT.test(rest) || /^[|&?+.=<([{]|["']/u.test(next)) return false;
  const last = from + shape.length + rest.length;
  // With the whole end of the line, which may be of two characters.
  const limit = text.startsWith('\r\n', last) ? last + 1 : last;
  return next !== '' || valueEnd(source, from, before, as, false, limit) >= 0;
}

/**
 * Whether the value is the name of a type in what the model wrote (`Add password: string to Login`).
 * Words may follow it, but no operator, string or likely value that could be the value itself.
 */
function isNamedType(text: string, from: number): boolean {
  const type = at(NAMED_TYPE, text, from);
  if (type === undefined) return false;
  const line = at(/.{0,1000}/uy, text, from + type.length)!;
  const closed = TYPE_CLOSED.exec(line)![0];
  const rest = line.slice(closed.length).trimStart();
  // At the end of its line `isHarmlessText` tells whether the value goes on.
  if (rest === '' || /^(?:[=:|&?+<[{@\\→]|\/(?![/*]))/u.test(rest)) return false;
  if (/^["'`]/u.test(rest) && closed === '') return false;
  const near = /^(?:\/[/*]|#).*|^\S+/u.exec(rest)![0];
  const words = near.replace(NUMBERED, '').match(/[\w-]{5,}/gu) ?? [];
  return (
    !NAMED_VALUE.test(rest) &&
    // Right beside the type a short one counts as well (`string hunter2`).
    !words.some((word) => /[a-z]\d|\d[a-z]/iu.test(word) && !ORDINARY.test(word)) &&
    maskLikelyValues(rest, false) === rest
  );
}

/** Whether some line leaves a string, a comment or markup open, so that a later line may be text. */
function holdsText(text: string, path: string): boolean {
  if (/\.(?:[jt]sx|js)$/iu.test(path)) return true;
  // The marks of a template inside another are even on each line, and so may be those around `<'a>`.
  if (
    /`[^`\n]*\$\{[^}`\n]*`/u.test(text) ||
    (/\.rs$/iu.test(path) && /<'\w+>\("[^"\n]*'/u.test(text))
  )
    return true;
  let comment = false;
  return text.split('\n').some((line) => {
    // A line that starts with `*` shows by itself that it is part of a comment.
    if (comment && !/^\s*\*/u.test(line)) return true;
    const bare = line.replace(STRINGS, '');
    // Three single quotes are counted before that: two of them read as an empty string.
    if (/["`]/u.test(bare) || line.split("'''").length % 2 === 0) return true;
    const closed = bare.lastIndexOf('*/');
    comment = bare.lastIndexOf('/*') > closed || (comment && closed < 0);
    return false;
  });
}

/** `scan`: only tell which labels are harmless, those inside another value as well. */
export function findCredentialLabels(
  text: string,
  kind: CredentialText,
  path = '',
  scan = false,
  names = LABELS,
): Label[] {
  const source = sourceOf(text);
  const labels: Label[] = [];
  let mixed: boolean | undefined;
  let cursor = 0;
  for (const { 0: label, index } of text.matchAll(kind === 'code' ? names.code : names.text)) {
    if (index < cursor) continue;
    const from = index + label.length;
    if (names === WIDE_LABELS && at(MASKED, text, from) !== undefined) continue;
    const sign = index + label.search(/[:=]/u);
    let line = text.slice(Math.max(0, index - MAX_NAMES), index);
    line = line.slice(Math.max(line.lastIndexOf('\n'), line.lastIndexOf('\r')) + 1);
    const cut = line.length === MAX_NAMES;
    // The quote before a quoted name (`"db_token":`) is closed in the label.
    if (/["']/u.test(label)) line = line.replace(/["'][^"'\s]*$/u, '');
    const bare = line.replace(STRINGS, '');
    const comment = COMMENT.test(bare) || /^\s*\*/u.test(bare);
    const as = kind === 'code' && !comment ? 'code' : 'text';
    const inText = as === 'text' || cut || /["'`]/u.test(bare);
    let harmless = kind !== 'code' && isShort(source, from, line, label);
    if (
      kind === 'judged' ||
      (!inText && (DECLARED.test(line) || !(mixed ??= holdsText(text, path))))
    )
      harmless ||= isNames(source, from, line, label);
    else if (kind !== 'plain')
      harmless ||=
        isHarmlessText(source, from, line, as) ||
        // Once a text is known to hold a secret, only the narrower shapes are left alone.
        (kind === 'model' && names === LABELS && isNamedType(text, from));
    // A cookie that is not a quoted field goes on to the end of its line.
    const whole = kind === 'code' || /cookie\s*[:=]/iu.test(label);
    const field = whole ? undefined : at(CLOSED_FIELD, text, from);
    const reference = /::|==/u.test(text.slice(sign, sign + 2));
    cursor =
      harmless || scan
        ? from
        : field === undefined
          ? valueEnd(source, from, line, as, reference)
          : from + field.length;
    labels.push({ sign, at: from, end: cursor, harmless, quoted: field !== undefined });
  }
  return labels;
}

/**
 * The values that no sign ties to their name: `define('DB_PASSWORD', 'x')`, `PASSWORD 'x'`, `value: x`
 * beside `name: DB_PASSWORD`. What stands after such a name on its line is masked, unless it is code
 * made of names alone. A name with nothing after it may have its value on the next line. A name that
 * is itself part of a value in `found` names nothing.
 */
function findLooseValues(text: string, code: boolean, found: readonly Label[]): Label[] {
  const source = sourceOf(text);
  const labels: Label[] = [];
  let cursor = 0;
  let next = 0;
  /** Masks from `from`, on the line at `start`, unless nothing there can be a value. */
  const mask = (start: number, from: number, end: number, asCode = code): boolean => {
    const value = text.slice(from, Math.min(end, from + MAX_NAMES));
    // The value itself may be on the lines below (`value: |-`).
    const below = at(BLOCK, text, from) !== undefined || (from === end && from > start);
    if ((!below && !WORD.test(value)) || at(MASKED, text, from) !== undefined) return false;
    const names = asCode && !below && namesAt(value).length === value.length;
    if (names && !UNBROKEN.test(value) && from + value.length === end) return false;
    const field = at(CLOSED_FIELD, text, from);
    const line = text.slice(start, end);
    // Counted only where it matters: a line of many closed fields would be read again for each.
    const goesOn =
      below ||
      (field === undefined &&
        ['"', '`', "'''"].some((quote) => line.split(quote).length % 2 === 0));
    if (field !== undefined) cursor = from + field.length;
    else if (goesOn)
      cursor = valueEnd(source, from, text.slice(start, from), code ? 'code' : 'text', false);
    else cursor = end;
    labels.push({
      sign: from,
      at: from,
      end: cursor,
      harmless: false,
      quoted: field !== undefined,
    });
    return true;
  };
  let above = 0;
  let open = false;
  for (let start = 0, newline: number; start < text.length; above = start, start = newline + 1) {
    newline = text.indexOf('\n', start);
    if (newline < 0) newline = text.length;
    const end = newline - (text[newline - 1] === '\r' ? 1 : 0);
    if (cursor >= end) continue;
    const line = text.slice(start, end);
    if (open && WORD.test(line)) {
      open = false;
      mask(start, start + at(FIELD_NAME, line, 0)!.length, end);
    }
    if (IMPORT.test(line)) continue;
    let listed = false;
    for (const { 0: name, index } of line.matchAll(WIDE)) {
      while (next < found.length && found[next]!.end <= start + index) next += 1;
      if (start + index < cursor || (found[next]?.at ?? Infinity) <= start + index) continue;
      const seen = Math.max(0, index - MAX_NAMES, cursor - start);
      const before = line.slice(seen, index);
      const rest = line.slice(index + name.length);
      const asValue = NAME_AS_VALUE.test(before.replace(/(?<![\w$.-])[\w$.-]+$/u, ''));
      if (asValue && !listed) {
        listed = true;
        // The value may come first, on the same line or on the one above.
        const field = VALUE_FIELD.exec(before);
        if (field !== null && mask(start, start + seen + field.index + field[0].length, end, code))
          continue;
        const last = VALUE_FIELD.exec(text.slice(above, start));
        if (last !== null && cursor <= above + last.index)
          mask(above, above + last.index + last[0].length, start - 1);
      }
      if (TAG_ONLY.test(rest) && /[<>]\s*[\w.:-]*$/u.test(before)) {
        open = true;
        continue;
      }
      if (!WORD.test(rest)) {
        open = /^[^)]*[([{]\s*$/u.test(rest) || (asValue && !/[:;]\s*$/u.test(rest));
        continue;
      }
      const gap = at(GAP, line, index + name.length);
      if (gap === undefined || at(LABEL_SIGN, line, index + name.length) !== undefined) continue;
      const bare = before.replace(STRINGS, '');
      const inText =
        seen > 0 ||
        COMMENT.test(bare) ||
        /^\s*\*/u.test(bare) ||
        (/["'`]/u.test(bare) && !/^["'`]/u.test(rest));
      mask(start, start + index + name.length + gap.length, end, code && !inText);
    }
  }
  return labels;
}

/** `variable "db_password" {`: the value is a field of the block. */
const NAMED_BLOCK = /^\s*\w+\s+(?:"[^"\n]*"\s*){1,3}\{\s*$/u;
/** `[tokens]` */
const SECTION = /^\s*\[{1,2}[\w."' -]+\]{1,2}\s*$/u;
const COLUMN_LIST = /^\s*(?:insert\s+into|copy)\b[^(]*\(([^)]*)\)[^(]*$/iu;
const COLUMN = /^[\s"'`*[\]]*[\p{L}\p{N}_ .-]{1,40}[\s"'`*[\]]*$/u;
const MAX_HEADER = 2_000;

/** The index after the `count`th `mark` in `line`, or -1. */
function after(line: string, mark: string, count: number, from = 0): number {
  let end = from;
  for (let left = count; left > 0; left -= 1) {
    end = line.indexOf(mark, end) + 1;
    if (end === 0) return -1;
  }
  return end;
}

/** Where the values of a table are: from its first column with a wide name to the end of each row. */
function tableRows(line: string, above: string): ((row: string) => number) | undefined {
  const list = COLUMN_LIST.exec(line);
  if (list !== null) {
    const index = list[1]!.split(',').findIndex((cell) => cell.search(WIDE) >= 0);
    if (index < 0) return undefined;
    if (/^\s*copy/iu.test(line)) return (row) => (row === '\\.' ? -1 : after(row, '\t', index));
    // A comma in a value before it only moves the start to the left.
    let ended = false;
    return (row) => {
      if (ended) return -1;
      ended = /;\s*$/u.test(row);
      return Math.max(0, after(row, ',', index, row.indexOf('(') + 1));
    };
  }
  for (const mark of ['|', '\t', ',', ';']) {
    const cells = line.split(mark);
    if (cells.length < 2 || above.includes(mark)) continue;
    const named = cells.filter((cell) => cell.trim() !== '');
    if (named.length < 2 || !named.every((cell) => COLUMN.test(cell))) continue;
    const index = cells.findIndex((cell) => cell.search(WIDE) >= 0);
    // A blank line ends the table. One of dashes does not, whatever its mark (`---+---`).
    return (row) => {
      if (!/\S/u.test(row)) return -1;
      return WORD.test(row) ? after(row, mark, index) : row.length;
    };
  }
  return undefined;
}

/** The values whose name stands above them: over a column, over a section or at the head of a block. */
function findPlacedValues(text: string): Label[] {
  const labels: Label[] = [];
  /** Where the value on a line starts. Its length means it has none, and -1 that the place ended. */
  let place: ((line: string) => number) | undefined;
  let above = '';
  for (let start = 0, end: number; start < text.length; start = end + 1) {
    end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end).replace(/\r$/u, '');
    const from = place?.(line) ?? -1;
    if (from < 0) place = undefined;
    else if (WORD.test(line.slice(from)))
      labels.push({
        sign: start + from,
        at: start + from,
        end: start + line.length,
        harmless: false,
        quoted: false,
      });
    if (place === undefined && line.length <= MAX_HEADER && line.search(WIDE) >= 0) {
      const margin = indent(line, 0);
      const field = (pattern: RegExp, row: string): number =>
        pattern.exec(row)?.[0].length ?? row.length;
      if (NAMED_BLOCK.test(line)) {
        // A value that goes on (`default = <<EOT`) is masked to the end of the block.
        let open = false;
        place = (row) => {
          if (/^\s*\}/u.test(row) && indent(row, 0) <= margin) return -1;
          if (open) return 0;
          const from = field(/^\s*(?:value|default)\s*=\s*/u, row);
          open = from < row.length && /(?:<<[-~]?\s*["']?\w+["']?|[[{(])\s*$/u.test(row);
          return from;
        };
      } else if (SECTION.test(line))
        place = (row) =>
          /^\s*\[/u.test(row)
            ? -1
            : field(/^\s*[\w."'-]+\s*[:=](?!\s*(?:true|false)\s*$)\s*/u, row);
      else place = tableRows(line, above);
    }
    above = line;
  }
  return labels;
}

const INTEGRITY = 'sha(?:256-[\\w+/]{43}=|384-[\\w+/]{64}|512-[\\w+/]{86}==)';
const PLATFORM = /(?:win|system|wasm)(?:32|64)|(?:arm|x|ppc|aarch|riscv)_?(?:64|86)(?:_64)?/giu;
/** What names an algorithm, an id, a date, a size or a file, though it has letters and digits. */
const ORDINARY = new RegExp(
  `^-*(?:${[
    '[0-9a-f]{7,12}|[0-9a-f]{40}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|0x[0-9a-f]+',
    '\\d{4}-?\\d\\d-?\\d\\d(?:T[\\d:]*Z?)?|\\d[\\d_]*[a-z]{1,3}',
    // `turn-128`, and words with at most one digit between them (`claude-opus-5-5`, `ui-v2`).
    '[a-z]+[-_]\\d{1,6}|(?:[a-z]+|[a-z]?\\d)(?:[-_](?:[a-z]+|[a-z]?\\d))*',
    INTEGRITY,
  ].join('|')})$`,
  'iu',
);
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u;
/** `turn-12:call_3`: in code a string of words and numbers is an id. */
const CODE_ID = /^[-_:]*(?:[A-Za-z]+|\d+|\w{1,3})(?:[-_:]+(?:[A-Za-z]+|\d+|\w{1,3}))*[-_:]*$/u;
/** A name before its value, a call or a file. */
const NAME_AFTER = /^(?:["'`]?\]?[ \t]*(?:=>|[:=](?!=)[ \t]*[^\s"'`])|\(|\.[a-z][a-z0-9]{0,4}\b)/u;
/** A password with a `/` in it, which the rule for URLs takes for the start of a path. */
const URL_PASSWORD = /:\/\/[^\s/@:"'`]{1,256}:(?!\d{1,5}[/?#])[^\s@"'`]{1,256}@/gu;
/** `curl -u admin:x`: what follows the user is a password whatever it looks like. */
const USER = String.raw`((?<![\w-])(?:-[A-Za-z]{0,8}u|--(?:proxy-)?user(?=[\s=\\]))(?:[ \t=]|\\\r?\n){0,80}`;
const USER_ARGUMENTS = [
  new RegExp(String.raw`${USER}(["'])[^\s:"'[]{1,256}:)[^"'\n]+(?=\2)`, 'gu'),
  new RegExp(String.raw`${USER}["']?[^\s:"'[]{1,256}["']?:["']?)[^\s"']+`, 'gu'),
];
/** The same for the tools that take the password alone. */
const PASSWORD_ARGUMENT =
  /(\b(?:(?:mysql\w*|mariadb)[ \t][^\n|;&]{0,200}?(?<=\s)-p|sshpass[ \t]+-p[ \t]*|docker login[ \t][^\n|;&]{0,200}?(?<=\s)-p[ \t]*|redis-cli[ \t][^\n|;&]{0,200}?(?<=\s)-a[ \t]+)["']?)[^\s"']+/gu;
const LITERAL = /(?<=(["'`]))[\w:@!#$%^&*+=~?-]{8,128}(?=\1)/gu;
const RUN = new RegExp(`${INTEGRITY}|[\\w-]{8,}`, 'gu');

/**
 * For a text known to hold a secret: what mixes letters and digits as a password or a key does, where
 * no name tells it (`jwt.sign(id, 'x')`, `mysql -px`). In code only whole strings are looked at.
 */
export function maskLikelyValues(text: string, code: boolean): string {
  const mask = (value: string, isId: RegExp | undefined, rest: string): string => {
    const bare = value.replace(NUMBERED, '').replace(PLATFORM, '');
    return !/[A-Za-z]/u.test(bare) ||
      !/\d/u.test(bare) ||
      ORDINARY.test(value) ||
      ENV_NAME.test(value) ||
      isId?.test(value) ||
      NAME_AFTER.test(rest)
      ? value
      : '[REDACTED]';
  };
  const masked = text
    .replace(URL_PASSWORD, '://[REDACTED]@')
    .replace(USER_ARGUMENTS[0]!, '$1[REDACTED]')
    .replace(USER_ARGUMENTS[1]!, '$1[REDACTED]')
    .replace(PASSWORD_ARGUMENT, '$1[REDACTED]')
    .replace(LITERAL, (value, _quote, index: number) =>
      mask(value, CODE_ID, text.slice(index + value.length, index + value.length + 40)),
    );
  if (code) return masked;
  return masked.replace(RUN, (value, index: number) =>
    mask(value, undefined, masked.slice(index + value.length, index + value.length + 40)),
  );
}

/** A file, which a sentence may name after a word such as `token:`. */
export const FILE_PATH = /^[\w@.-]+(?:\/[\w@.-]+)+\.[a-z]{1,5}$/iu;
const QUOTED_AFTER_NAME = new RegExp(
  `(${WIDE_NAME}["'\`)\\]]{0,2}\\s?(?:=>|[,({:=])?\\s?)(["'\`])[^"'\`\\n]{4,}\\2`,
  'gu',
);

/**
 * For a sentence beside one that held a secret: only the first word after a wide name, or all of a
 * quoted one, so that `auth: 期限切れの検査は未確認` stays.
 */
export function maskNamedWords(text: string): string {
  const base = maskLikelyValues(text, false).replace(QUOTED_AFTER_NAME, '$1$2[REDACTED]$2');
  const words = findCredentialLabels(base, 'model', '', true, WIDE_LABELS)
    .filter(({ harmless }) => !harmless)
    .map((label) => {
      const word = at(/["'`]?[!-~]*[\w!#$%&*+=?@^~-]/uy, base, label.at) ?? '';
      const kept = word.length < 4 || word.includes('[REDACTED') || FILE_PATH.test(word);
      return { ...label, end: label.at + (kept ? 0 : word.length) };
    })
    .filter(({ at: from, end }) => end > from);
  return maskValues(base, merge(words));
}

/**
 * For a text known to hold a secret: `labels`, and every value beside a wide name. Those names are too
 * common to stop a text for, so no other text is read with them.
 */
export function widenLabels(
  text: string,
  labels: readonly Label[],
  kind: CredentialText,
  path?: string,
): Label[] {
  const as = kind === 'plain' ? 'model' : kind;
  const signed = merge([...labels, ...findCredentialLabels(text, as, path, false, WIDE_LABELS)]);
  const code = kind === 'code' || kind === 'judged';
  return merge([
    ...signed,
    ...findLooseValues(text, code, signed),
    ...(code ? [] : findPlacedValues(text)),
  ]);
}

/**
 * The values beside a wide name whose first word holds one of `parts`. Where only a random-looking
 * text was found, all of that word belongs to it, and nothing else in the text is taken for a value.
 * `parts` are in the order of the text.
 */
export function findValuesAround(
  text: string,
  parts: readonly Readonly<{ from: number; to: number }>[],
  kind: CredentialText,
  path?: string,
): Label[] {
  const as = kind === 'plain' ? 'model' : kind;
  let next = 0;
  return findCredentialLabels(text, as, path, false, WIDE_LABELS).flatMap((label) => {
    while (next < parts.length && parts[next]!.to <= label.at) next += 1;
    // A longer word is no value, and would be read again for each name in it.
    const word = at(/\S{1,2000}(?!\S)/uy, text, label.at)?.length ?? 0;
    const end = Math.min(label.end, label.at + word);
    const holds = next < parts.length && parts[next]!.from < end;
    return holds ? [{ ...label, end: label.quoted ? label.end : end, harmless: false }] : [];
  });
}

/** The values to mask in the order of the text, those that overlap as one. */
function merge(labels: readonly Label[]): Label[] {
  const merged: Label[] = [];
  const values = labels.filter(({ harmless }) => !harmless);
  for (const label of values.sort((a, b) => a.sign - b.sign)) {
    const last = merged.at(-1);
    if (last === undefined || label.sign >= last.end) merged.push({ ...label });
    else if (label.end > last.end) Object.assign(last, { end: label.end, quoted: false });
  }
  return merged;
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
    const label = text.slice(sign, from);
    const newline = label.indexOf('\n');
    const head = newline < 0 ? label : label.slice(0, newline).trimEnd();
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
