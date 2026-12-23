import { isAlias, isPair, isScalar, isSeq, parseAllDocuments, visit } from 'yaml';
import { CREDENTIAL_NAME } from './secret-redactor';

/**
 * The copy of a file known to hold a secret that is handed over without asking anyone.
 *
 * It does not look for values. It keeps what is known to be none (the names, the types and the
 * structure of code, the keys of a setting, `true`, small numbers, `${NAME}`) and masks every other
 * text whatever it looks like: strings, comments, text between tags, the values of settings. A file
 * whose format is not known here, or that does not read as its format to the end, gives no copy.
 */
export function strictFileCopy(text: string, path: string): StrictCopy | undefined {
  return attempt(() => copyOf(text, path));
}

function attempt(copy: () => StrictCopy | undefined): StrictCopy | undefined {
  try {
    return copy();
  } catch (error) {
    // Nested deeper than the stack.
    if (error instanceof Unreadable || error instanceof RangeError) return undefined;
    throw error;
  }
}

/**
 * The same for the source of a game or a site, where only a file without a value after any name of a
 * credential has a copy at all (`valuelessIn`): the texts elsewhere in it are masked as well.
 */
export function valuelessFileCopy(text: string, path: string): StrictCopy | undefined {
  const extension = extensionOf(path);
  if (Object.hasOwn(VALUELESS_LANGUAGES, extension))
    return attempt(() => ({
      text: new CodeCopy(withoutNames(text), extension, VALUELESS_LANGUAGES[extension]!)
        .copy()
        .replace(HIDDEN_NAME, MASK),
      code: true,
    }));
  if (/^(?:unity|prefab|asset|mat|meta)$/u.test(extension)) return assetCopy(text);
  return extension === 'asmdef' ? strictFileCopy(text, 'a.json') : undefined;
}

const NAMED_LINE = new RegExp(`(${CREDENTIAL_NAME}[^\\w\\n]{0,6}[:=]\\s*)([^\\n]*)`, 'giu');
const HIDDEN_NAME = /(?<!\w)REDACTED_NAME(?!\w)/gu;
/** A keyword, a type of the language, a name that says no more than the one before it. */
const KNOWN_NAME = new RegExp(
  `^(?:nil|null|true|false|and|or|not|if|then|else|do|end|return|pass|in|as|new|await|function|local|int|float|bool|void|str|string|String|StringName|Variant|Array|Dictionary|Node|Label|LineEdit|PackedScene|self|this|source|exports|text|value|(?:_|get|set|add|new|generate|create)*${CREDENTIAL_NAME}s?)$`,
  'iu',
);

/**
 * The text with a mark for each bare word after the name of a credential, on its line. It was only
 * taken for the name of something, so none stays but that of a function, a field or a known type.
 */
const withoutNames = (text: string): string =>
  text.replace(
    NAMED_LINE,
    (_, name: string, rest: string) =>
      name +
      rest.replace(
        /(?<![\p{L}\p{N}_])[\p{L}_][\p{L}\p{N}_]*(?![\p{L}\p{N}_]|[ \t]*(?:\(|=(?!=)))/gu,
        (word) => (KNOWN_NAME.test(word) ? word : 'REDACTED_NAME'),
      ),
  );

/** An asset of Unity is YAML but for the lines between its objects. */
function assetCopy(text: string): StrictCopy | undefined {
  const parts = text.split(
    /^((?:%YAML 1\.1|%TAG !u! tag:unity3d\.com,2011:|--- !u!\d{1,10} &-?\d{1,20}(?: stripped)?)\r?)$/mu,
  );
  for (let index = 0; index < parts.length; index += 2) {
    const copy = strictFileCopy(parts[index]!, 'a.yaml');
    // Each part can take long, so none is read after one that gives no copy.
    if (copy === undefined) return undefined;
    parts[index] = copy.text;
  }
  return { text: parts.join(''), code: false };
}

const extensionOf = (path: string): string =>
  /\.([a-z\d]+)$/iu.exec(path)?.[1]?.toLowerCase() ?? '';

function copyOf(text: string, path: string): StrictCopy | undefined {
  const extension = extensionOf(path);
  if (Object.hasOwn(LANGUAGES, extension))
    return {
      text: new CodeCopy(text, extension, LANGUAGES[extension]!).copy(),
      code: LANGUAGES[extension]!.settings !== true,
    };
  const settings = /^ya?ml$/u.test(extension)
    ? yamlCopy(text)
    : /^(?:toml|ini|cfg|conf|properties)$/u.test(extension)
      ? lineCopy(text, false)
      : /^(?:sh|bash|zsh)$/u.test(extension)
        ? lineCopy(text, true)
        : undefined;
  return settings === undefined ? undefined : { text: settings, code: false };
}

/** `code`: a word outside a string may still be a value there, which only its name tells. */
type StrictCopy = { text: string; code: boolean };

const MASK = '[REDACTED]';
const WORD = /[\p{L}\p{N}]/u;
type Masked = { from: number; to: number; by: string };

/**
 * The text with each range replaced. The lines a range covered stay, after what stands for it. Of
 * ranges that overlap only the first is written, and nothing that any of them covers.
 */
export function maskRanges(text: string, ranges: readonly Masked[]): string {
  let output = '';
  let cursor = 0;
  for (const { from, to, by } of [...ranges].sort((a, b) => a.from - b.from || b.to - a.to)) {
    if (from >= cursor) output += text.slice(cursor, from) + by;
    const start = Math.max(cursor, from);
    output += text.slice(start, to).replace(/[^\r\n]+/gu, '');
    cursor = Math.max(cursor, to);
  }
  return output + text.slice(cursor);
}

/** A name of a field. One with letters and digits mixed in one word may be a key itself. */
const isFieldName = (name: string): boolean =>
  /^[A-Za-z_$@.][\w.$@/ -]{0,63}$/u.test(name) && !/[a-z]\d+[a-z]|\d[a-z]+\d/iu.test(name);

/** A value of a setting that is none of its own: a switch, a small number, a version, a reference. */
const isPlainValue = (value: string): boolean =>
  /^(?:|[Tt]rue|[Ff]alse|yes|no|on|off|null|none|None|~|-?\d{1,3}|[~^]?\d{1,3}(?:\.\d{1,3}){1,3}|\$\{[A-Za-z_]\w*\}|\$[A-Z_][A-Z\d_]*)$/u.test(
    value,
  );

type Language = {
  /** `#` starts a comment, instead of `//` and `/*`. */
  hash?: true;
  /** One comment may stand inside another. */
  nested?: true;
  /** `'x'` is a string. Elsewhere it is one character. */
  single?: true;
  /** `"""` */
  triple?: true;
  /** `"` may go on over lines. */
  lines?: true;
  /** A backslash escapes nothing in `"""`. */
  raw?: true;
  backtick?: 'template' | 'raw' | 'name';
  /** What opens code inside a string. */
  code?: string;
  regex?: true;
  /** `#define`, `#if`, and a line that goes on after a backslash. */
  directives?: true;
  jsx?: true;
  /** The strings before a `:` are names, as in JSON. */
  keys?: true;
  settings?: true;
  /** A comment to the end of the line, instead of `//`. */
  comment?: '--' | ';';
  /** What cannot be told here, such as a text without quotes. */
  unknown?: RegExp;
  /** What stands before a string that is a name: of an event, a node, a field. */
  names?: RegExp;
  /** A bare word is a value, unless it names a field or a type. */
  scene?: true;
};
/** What takes the name of an event of FiveM (`TriggerServerEvent("token:set")`). */
export const EVENT_CALL =
  '(?<![\\w$])(?:Register(?:Net|Server)Event|AddEventHandler|Trigger(?:Latent)?(?:Server|Client)?Event|RegisterNUICallback|(?:Create|Trigger|RegisterServer|TriggerServer)Callback) *\\( *';
const SCRIPT: Language = {
  single: true,
  backtick: 'template',
  regex: true,
  keys: true,
};
const KOTLIN: Language = { nested: true, triple: true, raw: true, backtick: 'name', code: '${' };
const C_LIKE: Language = { directives: true };
const JSON_FILE: Language = { ...SCRIPT, settings: true };
const LANGUAGES: Readonly<Record<string, Language>> = {
  ts: SCRIPT,
  mts: SCRIPT,
  cts: SCRIPT,
  mjs: SCRIPT,
  cjs: SCRIPT,
  js: { ...SCRIPT, jsx: true },
  jsx: { ...SCRIPT, jsx: true },
  tsx: { ...SCRIPT, jsx: true },
  json: JSON_FILE,
  jsonc: JSON_FILE,
  json5: JSON_FILE,
  py: { hash: true, single: true, triple: true, keys: true },
  rs: { nested: true, lines: true },
  go: { backtick: 'raw' },
  java: { triple: true },
  kt: KOTLIN,
  kts: KOTLIN,
  cs: { triple: true, raw: true },
  c: C_LIKE,
  h: C_LIKE,
  cc: C_LIKE,
  cpp: C_LIKE,
  hpp: C_LIKE,
  swift: { nested: true, triple: true, backtick: 'name', code: '\\(', regex: true },
};

const SCENE: Language = {
  comment: ';',
  lines: true,
  scene: true,
  unknown: /[^ -~]/uy,
  names:
    /\[(?:gd_scene|gd_resource|ext_resource|sub_resource|node|connection) [^[\]]*(?<![\w])(?:type|name|parent|path|id|signal|from|to|method)=$/u,
};
/** Quotes that open no string: a text pasted between them would read as names. */
const PASTED_QUOTE = '[‘’‚‛“”„‟「」『』＂＇]';
/** What only `valuelessFileCopy` reads. */
const VALUELESS_LANGUAGES: Readonly<Record<string, Language>> = {
  gd: {
    hash: true,
    single: true,
    triple: true,
    lines: true,
    keys: true,
    unknown: new RegExp(PASTED_QUOTE, 'uy'),
    // After a value `%` fills it in (`"…%s"%"x"`), and names no node.
    names:
      /(?<![\w$])(?:preload|load|get_node|has_node|emit_signal|is_in_group|add_to_group|is_action_(?:just_)?(?:pressed|released))\($|\$$|(?<!(?:["')\]}]|(?<![\p{L}\p{N}_])(?!(?:return|and|or|not|if|elif|else|in|is|await|while|match|when)(?![\p{L}\p{N}_]))[\p{L}\p{N}_]+)(?: ?\\)? ?)%$/u,
  },
  lua: {
    comment: '--',
    single: true,
    backtick: 'name',
    // `//` starts a comment in the Lua of some games, and divides in others.
    unknown: new RegExp(`/\\*|(?<!:)//|${PASTED_QUOTE}`, 'uy'),
    names: new RegExp(`${EVENT_CALL}$|(?<![\\w$])(?:require *\\(?|exports *\\[)$`, 'u'),
  },
  php: {
    single: true,
    lines: true,
    code: '{$',
    unknown: new RegExp(`<<<|\\?>(?!\\s*$)|${PASTED_QUOTE}`, 'uy'),
    names: /\$_(?:POST|GET|REQUEST|SERVER|ENV|SESSION|COOKIE)\[$/u,
  },
  // Whether a backslash escapes, and what `#` is, depends on the database.
  sql: {
    comment: '--',
    nested: true,
    single: true,
    lines: true,
    backtick: 'name',
    // Without quotes a password of Oracle or of a command of its shell is a word like any other.
    unknown: new RegExp(
      `[#\\\\]|${PASTED_QUOTE}|identified\\s+by\\s+(?!["'\\s])|password\\s+\\$\\w*\\$|sqlplus\\s|(?<=^[^\\S\\n]*)(?:conn|connect(?!\\s+(?:by|on)\\s)|def|define|:setvar)[ \\t]`,
      'imuy',
    ),
  },
  gdshader: C_LIKE,
  shader: C_LIKE,
  hlsl: C_LIKE,
  glsl: C_LIKE,
  tscn: SCENE,
  tres: SCENE,
  godot: SCENE,
};

/** Thrown where the text does not read as its language: nothing of it can be told from a value. */
class Unreadable extends Error {}

/** `load(` of Godot, and of anything else that loads something by a key. */
const LOAD = /(?<![\w$])load\($/u;
const LONG_OPEN = /\[=*\[/uy;
const BLANK = /\s+/uy;
const NAME = /[A-Za-z_$][\w$]*/uy;
const NUMBER = /(?:0[xX][\da-fA-F_]+|\d[\d_]*)[\w.]*/uy;
/** A round number says no more than its size. */
const ROUND = /^[1-9]\d{0,3}(?:_?000)+(?:[uif]\d{1,3}|n|L)?$/u;
const CHARACTER =
  /'(?:\\(?:u\{?[\dA-Fa-f]+\}?|x[\dA-Fa-f]+|[0-7]{1,3}|[^\n])|[^'\\\n])'|'[A-Za-z_]\w*(?![\w'])/uy;
/** Where an expression starts: a `/` there opens a pattern, and a `<` an element. */
const EXPRESSION =
  /(?:^|[(,=:[&|?{};*%~^<>]|(?<![\w$)\]])!|(?<!\+)\+|(?<!-)-|(?<![\w$.])(?:return|typeof|case|in|of|delete|void|throw|new|do|else|yield|await|instanceof|default))$/u;
const PATTERN = /\/(?![/*])(?:\\[^\n]|\[(?:\\[^\n]|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/uy;
/** `if (a) /b/.test(c)`, where a `/` after the bracket could also divide. */
const TESTED =
  /^\/(?![/*\s=])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/[a-z]*(?=\s*\.\s*(?:test|exec)\b)/u;
/** What stands before a value that goes on a list of them: `43, `, `43, (byte) -`. */
const LISTED = /(?<![\w$.])(?:0|"") ?, ?(?:\( ?\w+ ?\) ?)?[-+]?$/u;
/** What a language puts right before a quote: `b'h'`, `L'h'`, `$"h"`, `r#"h"#`. */
const PREFIX = /(?<![\w$.@])(?:u8|[A-Za-z]{1,2}|[@$]{1,2})?#*$/u;
/** A list of so many numbers, or of so many texts of one or two letters, may be a key. */
const MAX_NUMBERS = 7;
const MAX_LETTERS = 3;
const MODULE =
  /(?:\b(?:from|import)|(?<![\w$.])(?:require|import)\(|\b(?:vi|jest)\.(?:mock|doMock|unmock|importActual|requireActual)(?:<[^<>]*>)?\(|\brequire\.resolve\()$/u;
const TYPE_TEST = /\btypeof [\w$.?]{1,100} ?[!=]==? ?$/u;
const TYPE = /^(?:string|number|boolean|object|function|undefined|symbol|bigint)$/u;
const GO_IMPORT = /(?<![\w$.])import (?:[\w.]+ )?$|(?<![\w$.])import$/u;
const DEFINE = /#[ \t]*define[ \t]+\w+(?:\([^)\n]*\))?[ \t]*/uy;
const SWITCHED_OFF = /#[ \t]*if[ \t]+(?:0|false)\b/uy;
const DIRECTIVE = /[ \t]*#\s*(?:region|endregion|error|warning|line|pragma|nullable)\b.*/uy;
const CLOSES: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

/**
 * Tells the code of a file from its texts, and masks the texts. This is no parser: it knows only
 * where a string, a comment, a pattern and an element start and end. What it reads must end closed,
 * and every bracket must meet its own, or it gives up.
 */
class CodeCopy {
  private readonly masks: Masked[] = [];
  /** What closes the innermost open bracket. */
  private inner: string | undefined;
  /** Inside `import (` of Go. */
  private importing = false;
  /** The values of the current list not masked so far, and how many it has. */
  private list: Masked[] = [];
  private listed = 0;
  /** The code before the current index, its strings as `""` and without its comments. */
  private before = '';
  private depth = 0;

  constructor(
    private readonly text: string,
    private readonly extension: string,
    private readonly language: Language,
  ) {}

  copy(): string {
    const opening = this.extension === 'php' ? this.at(/\s*<\?php(?!\w)/uy, 0) : '';
    if (opening === undefined) throw new Unreadable();
    this.code(opening.length);
    return maskRanges(this.text, this.masks);
  }

  private at(pattern: RegExp, index: number): string | undefined {
    pattern.lastIndex = index;
    return pattern.exec(this.text)?.[0];
  }

  private seen(code: string): void {
    this.before = (this.before + code).slice(-200);
  }

  /** What stands right before a quote belongs to the string, and is no code of its own. */
  private unprefix(): void {
    this.before = this.before.replace(PREFIX, '');
  }

  /** A value that says nothing by itself: a list of them goes once it has more than `max`. */
  private item(range: Masked, max: number): void {
    if (!LISTED.test(this.before)) {
      this.list = [];
      this.listed = 0;
    }
    this.list.push(range);
    this.listed += 1;
    if (this.listed > max) this.masks.push(...this.list.splice(0));
  }

  /** Reads code from `from`, to the end of the text or to the `close` that nothing opened. */
  private code(from: number, close?: string): number {
    const { text, language } = this;
    if ((this.depth += 1) > 200) throw new Unreadable();
    const open: string[] = [];
    let index = from;
    while (index < text.length) {
      const character = text[index]!;
      const blank = this.at(BLANK, index);
      if (blank !== undefined) {
        index += blank.length;
        if (!this.before.endsWith(' ')) this.seen(' ');
        continue;
      }
      const comment = this.comment(index);
      if (comment !== undefined) {
        index = comment;
        continue;
      }
      if (language.unknown !== undefined && this.at(language.unknown, index) !== undefined)
        throw new Unreadable();
      const long = this.extension === 'lua' ? this.at(LONG_OPEN, index) : undefined;
      if (long !== undefined) {
        const to = this.longEnd(index, long);
        this.masks.push({ from: index, to, by: `[[${MASK}]]` });
        index = to;
        this.seen('""');
        continue;
      }
      const name = this.at(NAME, index);
      if (name !== undefined) {
        const to = index + name.length;
        // JSON has no names but its keys.
        if (
          !isPlainValue(name) &&
          ((language.settings === true && this.at(/\s*:/uy, to) === undefined) ||
            (language.scene === true &&
              !open.includes(']') &&
              this.at(/[ \t]*[=(/]/uy, to) === undefined))
        )
          this.masks.push({ from: index, to, by: MASK });
        index = to;
        this.seen(name);
        continue;
      }
      const number = this.at(NUMBER, index);
      if (number !== undefined) {
        const digits = number.replace(/^0x|_/giu, '');
        const small =
          language.settings === true
            ? isPlainValue(number)
            : !/[\da-f]{6}/iu.test(digits) || ROUND.test(number);
        const range = { from: index, to: index + number.length, by: MASK };
        if (small) this.item(range, MAX_NUMBERS);
        else this.masks.push(range);
        index += number.length;
        this.seen('0');
        continue;
      }
      if (/["'`]/u.test(character)) {
        this.inner = open.at(-1);
        index = this.quoted(index);
        continue;
      }
      const starts = EXPRESSION.test(this.before.trimEnd());
      if (character === '/' && language.regex === true && starts) {
        const pattern = this.at(PATTERN, index);
        if (pattern === undefined) throw new Unreadable();
        this.masks.push({ from: index, to: index + pattern.length, by: `/${MASK}/` });
        index += pattern.length;
        this.seen('""');
        continue;
      }
      if (character === '/' && language.regex === true && /[)}] ?$/u.test(this.before)) {
        const pattern = TESTED.exec(text.slice(index, index + 1_000))?.[0];
        if (pattern !== undefined) {
          this.masks.push({ from: index, to: index + pattern.length, by: `/${MASK}/` });
          index += pattern.length;
          this.seen('""');
          continue;
        }
      }
      // `<T>(` and `<T,` declare a type.
      if (
        character === '<' &&
        language.jsx === true &&
        starts &&
        /^<(?:>|[A-Za-z_])(?!\w*(?:>\(|\s*,|\s+extends\b))/u.test(text.slice(index, index + 100))
      ) {
        // The list it stands in goes on after it.
        const { before, list, listed } = this;
        index = this.element(index);
        Object.assign(this, { before, list, listed });
        this.seen('""');
        continue;
      }
      if (this.extension === 'go' && /[()]/u.test(character))
        this.importing = character === '(' && GO_IMPORT.test(this.before);
      if ('([{'.includes(character)) open.push(CLOSES[character]!);
      else if (')]}'.includes(character)) {
        if (open.length === 0 && character === close) {
          this.depth -= 1;
          return index;
        }
        if (open.pop() !== character) throw new Unreadable();
      }
      this.seen(character);
      index += 1;
    }
    if (open.length > 0 || close !== undefined) throw new Unreadable();
    this.depth -= 1;
    return index;
  }

  /** The end of the comment at `index`, if there is one. */
  private comment(index: number): number | undefined {
    const { text, language } = this;
    const line = (sign: string): number => {
      const last = this.lineEnd(index);
      if (WORD.test(text.slice(index, last)))
        this.masks.push({ from: index, to: last, by: `${sign} ${MASK}` });
      return last;
    };
    if (language.hash === true) return text[index] === '#' ? line('#') : undefined;
    if (
      this.extension === 'php' &&
      (text[index] === '#' ? text[index + 1] !== '[' : text.startsWith('//', index))
    ) {
      if (text.slice(index, this.lineEnd(index)).includes('?>')) throw new Unreadable();
      return line(text[index] === '#' ? '#' : '//');
    }
    if (language.comment !== undefined) {
      if (text.startsWith(language.comment, index)) {
        const long = this.extension === 'lua' ? this.at(LONG_OPEN, index + 2) : undefined;
        if (long === undefined) return line(language.comment);
        const to = this.longEnd(index + 2, long);
        this.masks.push({ from: index, to, by: `--[[${MASK}]]` });
        return to;
      }
      if (this.extension !== 'sql') return undefined;
    }
    if (index === 0 && /^#!(?!\s*\[)/u.test(text)) return line('#!');
    if (text.startsWith('//', index)) return line('//');
    if (text[index] === '#' && (this.extension === 'cs' || language.directives === true)) {
      let start = index;
      while (start > 0 && /[^\S\n]/u.test(text[start - 1]!)) start -= 1;
      if (start > 0 && text[start - 1] !== '\n') return undefined;
      if (this.at(DIRECTIVE, start) !== undefined) return line('#');
      if (language.directives === true) return this.directive(index);
    }
    if (!text.startsWith('/*', index)) return undefined;
    const end = text.indexOf('*/', index + 2) + 2;
    if (end < 2) throw new Unreadable();
    const body = text.slice(index + 2, end - 2);
    if (language.nested === true && body.includes('/*')) throw new Unreadable();
    if (WORD.test(body)) this.masks.push({ from: index, to: end, by: `/* ${MASK} */` });
    return end;
  }

  /** The end of `[==[…]==]` of Lua. */
  private longEnd(index: number, open: string): number {
    const close = open.replaceAll('[', ']');
    const end = this.text.indexOf(close, index + open.length);
    if (end < 0) throw new Unreadable();
    return end + close.length;
  }

  /** The end of the line at `index`, with those that a backslash adds to it. */
  private lineEnd(index: number): number {
    const { text } = this;
    for (let from = index; ;) {
      const end = text.indexOf('\n', from);
      if (end < 0) return text.length;
      const last = end - (text[end - 1] === '\r' ? 1 : 0);
      if (this.language.directives !== true || last <= index || text[last - 1] !== '\\')
        return last;
      from = end + 1;
    }
  }

  /** The end of a directive whose text is no code: what a name stands for, and what is left out. */
  private directive(index: number): number | undefined {
    const { text } = this;
    const define = this.at(DEFINE, index);
    if (define !== undefined) {
      const from = index + define.length;
      const to = Math.max(from, this.lineEnd(index));
      if (!isPlainValue(text.slice(from, to).trim())) this.masks.push({ from, to, by: MASK });
      return to;
    }
    if (this.at(SWITCHED_OFF, index) === undefined) return undefined;
    const from = this.lineEnd(index);
    let depth = 0;
    for (const { 1: name, index: to } of text
      .slice(from)
      .matchAll(/^[ \t]*#[ \t]*(if|el|endif)/gmu)) {
      if (depth === 0 && name !== 'if') {
        if (WORD.test(text.slice(from, from + to)))
          this.masks.push({ from, to: from + to, by: ` /* ${MASK} */` });
        return from + to;
      }
      if (name !== 'el') depth += name === 'if' ? 1 : -1;
    }
    throw new Unreadable();
  }

  /** Reads what a quote at `index` opens. */
  private quoted(index: number): number {
    const { text, language, extension } = this;
    const quote = text[index]!;
    const prefix = /[@$#A-Za-z]*$/u.exec(text.slice(Math.max(0, index - 20), index))![0];
    if (quote === "'" && language.single !== true) {
      const character = this.at(CHARACTER, index);
      if (character === undefined || (extension !== 'rs' && !character.endsWith("'")))
        throw new Unreadable();
      const to = index + character.length;
      this.unprefix();
      if (character.endsWith("'")) this.item({ from: index, to, by: `'${MASK}'` }, MAX_LETTERS);
      this.seen('0');
      return to;
    }
    const triple = language.triple === true && text.startsWith(quote.repeat(3), index);
    // C# counts them, and Swift and Rust add `#` to a string that holds quotes.
    let mark = triple ? quote.repeat(3) : quote;
    if (triple && extension === 'cs') mark = this.at(/"+/uy, index)!;
    const hashes = extension === 'lua' ? '' : /#*$/u.exec(prefix)![0];
    const verbatim = extension === 'cs' && prefix.includes('@');
    // `$$"""` of C#, and the raw string of C++, which names its own end.
    if (/\$\$|(?<![A-Za-z])(?:u8?|U|L)?R$/u.test(prefix)) throw new Unreadable();
    let ended: number;
    if (quote === '`') {
      if (language.backtick === undefined) throw new Unreadable();
      const template = language.backtick === 'template';
      ended = this.string(index + 1, quote, {
        escapes: template,
        lines: language.backtick !== 'name',
        ...(template ? { code: '${' } : {}),
      });
    } else {
      const code =
        (extension === 'py' && /f/iu.test(prefix)) || (extension === 'cs' && prefix.includes('$'))
          ? '{'
          : hashes === '' && (extension !== 'php' || quote === '"')
            ? language.code
            : undefined;
      ended = this.string(index + mark.length, mark + hashes, {
        escapes:
          !verbatim &&
          hashes === '' &&
          !(triple && language.raw === true) &&
          !(extension === 'rs' && prefix.endsWith('r')),
        lines: triple || language.lines === true || verbatim,
        ...(code === undefined ? {} : { code }),
        ...(verbatim ? { doubled: true } : {}),
      });
      // `""""` closes a text that ends with a quote.
      while (triple && extension !== 'cs' && text[ended] === quote) ended += 1;
    }
    const content = text.slice(index + mark.length, ended - mark.length - hashes.length);
    if (extension === 'sql' && content.includes('\\')) throw new Unreadable();
    const range = { from: index, to: ended, by: `${quote}${MASK}${quote}${hashes}` };
    if (content.length > 2 && !this.isHarmless(content, ended)) this.masks.push(range);
    this.unprefix();
    if (content.length <= 2) this.item(range, content === '' ? Infinity : MAX_LETTERS);
    this.seen('""');
    return ended;
  }

  /** The index after `close`. The code inside a string is read as code, to know where it ends. */
  private string(
    from: number,
    close: string,
    rules: { escapes: boolean; lines: boolean; code?: string; doubled?: boolean },
  ): number {
    const { text } = this;
    const { code } = rules;
    let index = from;
    while (index < text.length) {
      if (text.startsWith(close, index)) {
        if (rules.doubled !== true || text[index + 1] !== close) return index + close.length;
        index += 2;
      } else if (code !== undefined && text.startsWith(code, index)) {
        if (code === '{' && text[index + 1] === '{') {
          index += 2;
          continue;
        }
        // All of the string is masked at once. The list it stands in goes on after it.
        const { before, list, listed } = this;
        const kept = this.masks.length;
        this.before = '';
        this.list = [];
        this.listed = 0;
        index = this.code(index + code.length, code.endsWith('(') ? ')' : '}') + 1;
        this.masks.length = kept;
        Object.assign(this, { before, list, listed });
      } else if (rules.escapes && text[index] === '\\')
        index += text.startsWith('\r\n', index + 1) ? 3 : 2;
      else if (text[index] === '\n' && !rules.lines) break;
      else index += 1;
    }
    throw new Unreadable();
  }

  /** Whether a string is no value: the path of a module, a name before its `:`, the name of a type. */
  private isHarmless(content: string, to: number): boolean {
    const { language } = this;
    const code = this.before.trimEnd();
    const imported =
      this.extension === 'go'
        ? this.importing || GO_IMPORT.test(this.before)
        : language.regex === true && MODULE.test(code);
    if (imported && /^(?:node:)?[\w@./?-]+$/u.test(content)) return true;
    if (
      language.keys === true &&
      this.inner === '}' &&
      /[{,;]$/u.test(code) &&
      isFieldName(content) &&
      this.at(/\s*:/uy, to) !== undefined
    )
      return true;
    if (
      this.extension === 'gd' &&
      LOAD.test(this.before) &&
      !/^(?:res|user|uid):\/\//u.test(content)
    )
      return false;
    if (
      language.names?.test(this.before) === true &&
      isFieldName(content.replace(/:(?:\/\/)?/gu, '.'))
    )
      return true;
    if (language.settings === true) return isPlainValue(content);
    return language.regex === true && TYPE.test(content) && TYPE_TEST.test(this.before);
  }

  /** Reads an element, from its `<` to the end of its closing tag. */
  private element(from: number): number {
    const { text } = this;
    if ((this.depth += 1) > 200) throw new Unreadable();
    let index = from + 1 + (this.at(/[\w$.:-]*/uy, from + 1)?.length ?? 0);
    for (;;) {
      index += this.at(/[\s\w$:=-]*/uy, index)!.length;
      const comment = this.comment(index);
      if (comment !== undefined) {
        index = comment;
        continue;
      }
      const character = text[index];
      if (text.startsWith('/>', index)) {
        this.depth -= 1;
        return index + 2;
      }
      if (character === '>') break;
      if (character === '{') index = this.braces(index);
      else if (character === '"' || character === "'") {
        const end = text.indexOf(character, index + 1);
        if (end < 0) throw new Unreadable();
        if (end - index > 3)
          this.masks.push({ from: index, to: end + 1, by: character + MASK + character });
        index = end + 1;
      } else throw new Unreadable();
    }
    index += 1;
    for (;;) {
      const words = this.at(/[^<{>}]+/uy, index);
      if (words !== undefined) {
        if (WORD.test(words)) {
          const start = index + words.search(/\S/u);
          this.masks.push({ from: start, to: index + words.trimEnd().length, by: MASK });
        }
        index += words.length;
      }
      const closing = this.at(/<\/[\w$.:-]*\s*>/uy, index);
      if (closing !== undefined) {
        this.depth -= 1;
        return index + closing.length;
      }
      if (text[index] === '{') index = this.braces(index);
      else if (this.at(/<[>A-Za-z_]/uy, index) !== undefined) index = this.element(index);
      else throw new Unreadable();
    }
  }

  /** Reads `{…}` in an element. */
  private braces(from: number): number {
    this.before = '{';
    return this.code(from + 1, '}') + 1;
  }
}

/** YAML is read by its parser, which tells each value and its end exactly. */
const MAX_YAML = 128 * 1024;
function yamlCopy(text: string): string | undefined {
  if (text.length > MAX_YAML) return undefined;
  const values: (Masked & { kept: boolean })[] = [];
  const documents = parseAllDocuments(text, {
    uniqueKeys: false,
    logLevel: 'silent',
    prettyErrors: false,
  });
  for (const document of documents) {
    if (document.errors.length > 0) return undefined;
    visit(document, {
      Node: (key, node, path) => {
        if (isAlias(node) || !isScalar(node) || node.range === undefined || node.range === null)
          return;
        const [from, to] = node.range;
        const source = text.slice(from, to);
        const content = typeof node.value === 'string' ? node.value : source;
        const named = key === 'key' && isPair(path.at(-1)) && !source.includes('\n');
        const quote = /^["']/u.exec(source)?.[0] ?? '';
        const parent = path.at(-1);
        const kept = named
          ? isFieldName(content)
          : isPlainValue(content) &&
            // A comment may follow the sign of a block, and a long list may be a key.
            !/^[|>].*#/u.test(source) &&
            !(isSeq(parent) && parent.items.length > MAX_NUMBERS && /\d/u.test(content));
        values.push({ from, to, by: quote + MASK + quote, kept });
      },
    });
  }
  // Between the values only structure and comments are left.
  values.sort((a, b) => a.from - b.from);
  const masks: Masked[] = [];
  let cursor = 0;
  for (const value of [...values, { from: text.length, to: text.length, by: '', kept: true }]) {
    for (const { 0: comment, index } of text.slice(cursor, value.from).matchAll(/#[^\r\n]*/gu))
      if (WORD.test(comment))
        masks.push({
          from: cursor + index,
          to: cursor + index + comment.length,
          by: `# ${MASK}`,
        });
    if (!value.kept) masks.push(value);
    cursor = Math.max(cursor, value.to);
  }
  return maskRanges(text, masks);
}

/**
 * Settings and shell scripts, line by line: the name of a setting stays, and what follows it only
 * where it is no value. Any other line goes whole. What goes on over lines (an open quote, a text
 * between two marks) could make a value look like a name, so such a file is not handed over.
 */
function lineCopy(text: string, shell: boolean): string | undefined {
  const setting = shell
    ? /^(\s*(?:(?:export|local|readonly)\s+)?)([A-Za-z_]\w*)(=)(.*)$/u
    : /^(\s*)([A-Za-z_][\w.-]*)(\s*[:=]\s*)(.*)$/u;
  const output: string[] = [];
  /** Where the last setting starts: a line further in goes on with its value. */
  let margin = Infinity;
  let continued = false;
  for (const whole of text.split('\n')) {
    const line = whole.replace(/\r$/u, '');
    const end = whole.slice(line.length);
    const indent = /^\s*/u.exec(line)![0];
    const goesOn = continued || indent.length > margin;
    const comment = goesOn ? undefined : /^\s*(?:#!?|;|\/\/)/u.exec(line)?.[0];
    if (line.trim() === '' || (!goesOn && !/[\p{L}\p{N}"'`\\]|<</u.test(line))) {
      output.push(whole);
      continued = false;
      continue;
    }
    if (comment !== undefined) {
      output.push(`${comment} ${MASK}${end}`);
      continue;
    }
    if (
      line.includes('<<') ||
      ['"', "'", '`', '"""', "'''"].some((mark) => line.split(mark).length % 2 === 0)
    )
      return undefined;
    const found = goesOn ? null : setting.exec(line);
    continued = line.endsWith('\\');
    if (found !== null && isFieldName(found[2]!)) {
      const [, before, name, sign, value] = found;
      const opens = /^[[{]$/u.test(value!.trim());
      const bare = value!.trim().replace(/^(["'])(.*)\1$/u, '$2');
      const kept = opens || isPlainValue(bare);
      margin = opens ? Infinity : indent.length;
      output.push(`${before}${name}${sign}${kept ? value : MASK}${end}`);
      continue;
    }
    if (!goesOn) margin = Infinity;
    const section = !goesOn && /^\s*\[{1,2}([\w. -]+)\]{1,2}\s*$/u.exec(line);
    const flow = shell && !goesOn && /^\s*(?:if|then|else|fi|do|done|esac)\s*$/u.test(line);
    output.push((section && isFieldName(section[1]!)) || flow ? whole : `${indent}${MASK}${end}`);
  }
  return output.join('\n');
}
