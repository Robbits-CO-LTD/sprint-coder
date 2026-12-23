import { NUMBERED, STRINGS, UNBROKEN } from './code-credential-values';
import { CREDENTIAL_NAME } from './secret-redactor';
import { EVENT_CALL } from './strict-file-copy';

/**
 * Tells in the source of a game or a site where what stands after a credential name can be no value
 * by its form alone: `token: int)`, `local token = auth:getToken(source)`, `$_POST["password"]`.
 *
 * A bare word is one only where the language allows nothing but a name there, so outside a string and
 * a comment. A string is none unless it is empty, and neither is a call with a string in it, except
 * for the name of a credential itself. What is not understood to its end on the line may be a value.
 */
type Source = {
  /** The comments and strings of a language whose bare words are names, to the end if left open. */
  texts?: RegExp;
  /** What stands before a name of a variable, a node or a symbol. */
  sigil?: RegExp;
  /** No expressions: only `true`, a small number and a reference to an object are none. */
  data?: true;
};
const QUOTED = `"(?:\\\\[^]|[^"\\\\])*(?:"|$)|'(?:\\\\[^]|[^'\\\\])*(?:'|$)`;
const DATA: Source = { data: true };
const SHADER: Source = {};
const SQL: Source = { sigil: /[@:$]/uy };
const SOURCES: Readonly<Record<string, Source>> = {
  gd: {
    texts: new RegExp(`"""[^]*?(?:"""|$)|'''[^]*?(?:'''|$)|#.*|${QUOTED}`, 'gu'),
    sigil: /[$%](?:[A-Za-z_]+\/)*/uy,
  },
  lua: {
    texts: new RegExp(`(?:--)?\\[(=*)\\[[^]*?(?:\\]\\1\\]|$)|--.*|${QUOTED}`, 'gu'),
  },
  php: {
    texts: new RegExp(
      `\\?>[^]*?(?:<\\?(?:php|=)|$)|^(?!<\\?php)[^]*?(?:<\\?(?:php|=)|$)|<<<[^]*|/\\*[^]*?(?:\\*/|$)|(?://|#(?!\\[))(?:(?!\\?>).)*|${QUOTED}`,
      'gu',
    ),
    sigil: /\$/uy,
  },
  sql: SQL,
  gdshader: SHADER,
  shader: SHADER,
  hlsl: SHADER,
  glsl: SHADER,
  tscn: DATA,
  tres: DATA,
  godot: DATA,
  unity: DATA,
  prefab: DATA,
  asset: DATA,
  mat: DATA,
  meta: DATA,
  asmdef: DATA,
};

const MAX_LINE = 500;
const MAX_DEPTH = 8;
/** More of them may spell a value (`string.char(104, 117, 110)`). */
const MAX_NUMBERS = 2;
const FUNCTIONS = /bin2hex|hex2bin|vec(?:tor)?[234]i?(?![a-z\d])|(?<=[a-z])[23]d(?![a-z\d])/giu;
const NAME = /[A-Za-z_]+(?!\w)/uy;
const NUMBER = /\d{1,3}(?:\.\d{1,3})?(?![\w.]*\w)/uy;
const LITERAL =
  /(?:\$?(?:nil|null|NULL|none|None|true|false)(?!\w)|(["'])\1(?!\1)|\{[ \t]*\}|\[[ \t]*\])/uy;
const UNARY = /(?:(?:not|await|new|clone)[ \t]+|!|#(?=[A-Za-z_]))*/uy;
const OPERATOR =
  /[ \t]*(?:\?\?|\?:|\|\||&&|[=~!]==?|\.\.|[<>]=?|[+*%.]|\?(?!>)|-(?![->])|\/(?![/*>])|(?:or|and|if|else)(?!\w))[ \t]*/uy;
const MEMBER = /(?:\??\.|\??->|::?)(?=[A-Za-z_])/uy;
/** The field of a form or of the environment, and the name of a resource. */
const FIELD = new RegExp(`(["'])(?:[A-Za-z]+[_-]){0,4}${CREDENTIAL_NAME}\\1[ \\t]*\\]`, 'iuy');
const NAME_ARGUMENT = new RegExp(`(["'])${CREDENTIAL_NAME}\\1[ \\t]*\\)`, 'iuy');
/** What looks a setting up by its name, or loads a file of the game by its path, and how many names. */
const LOOKUPS: Readonly<Record<string, number>> = {
  getenv: 1,
  get_environment: 1,
  env: 1,
  config: 1,
  get_setting: 1,
  get_value: 2,
  GetConvar: 1,
  GetConvarInt: 1,
  GetConvarBool: 1,
  GetConvarFloat: 1,
  load: 1,
  preload: 1,
};
/** Not one with a digit inside a word, which may be a value. */
const LOOKUP_NAME = /(["'])(?![^"']*[a-z]\d+[a-z])[A-Za-z_]\w*(?:[.:/-]\w+)*\1[ \t]*/iuy;
const LOOKUP_PATH = /(["'])(?:res|user|uid):\/\/[\w./ -]+\1[ \t]*/uy;
const ANY_FIELD = /(["'])[A-Za-z]+(?:[_-][A-Za-z]+){0,5}\1[ \t]*\]/uy;
const KEYED = /^(?:exports|_(?:POST|GET|REQUEST|SERVER|ENV|SESSION|COOKIE))$/u;
const CREDENTIAL_END = new RegExp(`${CREDENTIAL_NAME}$`, 'iu');
const TYPE_NAME =
  '(?:int|float|bool|str|string|number|boolean|String|StringName|Variant|Array|Dictionary)(?!\\w)(?:\\[(?:[A-Za-z]+(?:, ?[A-Za-z]+)?)?\\])?';
const TYPE = new RegExp(`${TYPE_NAME}(?:[ \\t]*\\|[ \\t]*(?:${TYPE_NAME}|null|nil))*`, 'uy');
const PLACEHOLDER = new RegExp(`(?:[@:](?:[A-Za-z]+_){0,4}${CREDENTIAL_NAME}|\\?)(?!\\w)`, 'iuy');
const CLAUSE = '[ \\t]*(?:where|and|or|limit|order|returning)(?!\\w)';
const NEXT_CLAUSE = new RegExp(CLAUSE, 'iuy');
/** A string that is not itself the name of a field, or a word that no name in a query looks like. */
const SPELLED = /(["'])[^"']{4,}\1(?![ \t]*(?:\]|=>|:))|[a-z]\d|\d[a-z]/iu;
/** What a text shows after a name before it ends: `"Token: %d\n"`. */
const FORMATS = /(?:%[-+\d.]{0,4}[sdif]|\{\d?\}|\\[nt]|[ \t!.:)])*/uy;
const JOINED = /[ \t]*(?:\.\.|[+%.])[ \t]*/uy;
const OBJECT = /\{fileID: -?\d{1,20}(?:, guid: [\da-f]{32}, type: \d)?\}/uy;
/** The rest of the name of an event (`TriggerServerEvent("token:set")`), which only the call tells. */
const EVENT = new RegExp(`${EVENT_CALL}["'](?:[A-Za-z]+[:_-]){0,4}${CREDENTIAL_NAME}:$`, 'iu');
const EVENT_END = /[A-Za-z:]{1,60}["']/uy;
const RETURNS = /(?:->[ \t]*[\w.[\]]+|:[ \t]*\??[A-Za-z_\\]+(?=[ \t]*(?:\{|$)))[ \t]*/uy;
const NEXT_FIELD =
  /[ \t]*(?:[A-Za-z_$?@. \t,]*[A-Za-z_][ \t]*(?:$|[:)}\]]|=(?!=))|(["'])[\w.-]+\1[ \t]*(?:=>|:)|\[["'][\w.:@-]+["']\][ \t]*=)/uy;
/** A comment that says nothing in letters a value could have. */
const COMMENT_TAIL = /[ \t]+(?:--|#|\/\/)[^A-Za-z\d]*$/u;
const REMARK = /(?:--|\/\/|#)[^]*[A-Za-z\d]/u;
const COMMENT_LINE = /(?:--|\/\/|#(?!\[)).*/uy;
/** The start of a line that goes on with the expression above it. */
const GOES_ON = /(?!<\/|\?>)(?:[.?:|&+*%"'`(<=,~^\\/-]|(?:or|and)(?!\w))/uy;
/** The next line of a scene or an asset, where a value may go on over lines. */
const NEXT_ENTRY = /$|---|[[\]}]|(?:- )?[\w"'./-]+[ \t]*[:=]/uy;
const LISTED = /["'`\d](?!["'\w.-]*["'][ \t]*(?:=>|:))/uy;

export type ValuelessTest = (name: string, sign: string, from: number) => boolean;

/** Tells whether no value starts at `from`, after `sign` (`password: `). */
export function valuelessIn(text: string, path: string): ValuelessTest | undefined {
  const extension = /\.([a-z\d]+)$/iu.exec(path)?.[1]?.toLowerCase() ?? '';
  if (!Object.hasOwn(SOURCES, extension)) return undefined;
  const source = SOURCES[extension]!;
  let code: string | undefined;
  /** Whether the language reads the word at `index` as a name. */
  const isCode = (index: number): boolean => {
    if (source.texts === undefined) return false;
    code ??= text.replace(source.texts, (part) => ' '.repeat(part.length));
    return code[index] === text[index];
  };
  return (name, sign, from) => {
    const before = text.slice(Math.max(0, from - sign.length - MAX_LINE), from - sign.length);
    const start = before.lastIndexOf('\n') + 1;
    if (start === 0 && before.length === MAX_LINE) return false;
    const prefix = before.slice(start);
    if (sign.includes('\n')) return source === DATA && isEmptyField(text, prefix, sign, from);
    const seen = text.slice(from, from + MAX_LINE + 1);
    const newline = seen.indexOf('\n');
    if (newline < 0 && seen.length > MAX_LINE) return false;
    const line = seen
      .slice(0, newline < 0 ? undefined : newline)
      .replace(/\r$/u, '')
      .replace(NUMBERED, (known) => 'n'.repeat(known.length))
      .replace(FUNCTIONS, (known) => 'n'.repeat(known.length))
      .replace(COMMENT_TAIL, '');
    const end = newline < 0 ? text.length : from + newline;
    return new Reader(text, line, from, end, source, isCode).read(name, prefix, sign);
  };
}

/** A sign that the rules for a label do not know: `:=`, a comparison, and `=` after `["password"]`. */
const OTHER_SIGN = new RegExp(
  `((?:\\[["'][\\w:@.-]{0,40}?)?)(${CREDENTIAL_NAME})(["']?\\]?[ \\t]{0,20})(:=|[=~!]=|=(?!=))[ \\t]{0,20}(?:\\\\\\r?\\n[ \\t]{0,99})?`,
  'giu',
);
const EMPTY_TEXT = /(["'])\1(?!\1)/gu;
/** A text, a long number, or a value that goes on below. */
const MAY_HOLD_VALUE = /["']|\d{4}|[\\([{,][ \t]*$/u;
const TEXT = /^[&^r]?(["'])((?:\\.|(?!\1)[^\\])+)\1/u;

/**
 * The source of Godot or Lua with the other signs before a value written as `=`, each place where it
 * was: `var password := "x"`, `password == "x"`, `["password"] = "x"`. It is only read, never handed over.
 * `compared`: whether a comparison counts. All texts are masked in a strict copy, so there it need not.
 */
export function withPlainSigns(text: string, path: string | undefined, compared = true): string {
  const extension = /\.(gd|lua)$/iu.exec(path ?? '')?.[1]?.toLowerCase();
  if (extension === undefined) return text;
  let isValueless: ValuelessTest | undefined;
  return text.replace(
    OTHER_SIGN,
    (label: string, key: string, name: string, gap: string, sign: string, index: number) => {
      if (sign === '=' && !gap.includes(']') && !label.includes('\n')) return label;
      const from = index + label.length;
      const line = /^[^\r\n]*/u.exec(text.slice(from, from + MAX_LINE))![0];
      const value = TEXT.exec(line)?.[2];
      const signed =
        (key + name + gap).replace(/[[\]"']/gu, ' ') +
        '='.padStart(sign.length) +
        label.slice(key.length + name.length + gap.length + sign.length).replace('\\', ' ');
      if (sign === ':=') {
        if (extension !== 'gd' || !MAY_HOLD_VALUE.test(line.replace(EMPTY_TEXT, ''))) return label;
        isValueless ??= valuelessIn(text, path!);
        return isValueless!(name, label.replace(':', ' '), from) ? label : signed;
      }
      if (sign === '=' && label.includes('\n')) return signed;
      if (value === undefined) return label;
      // What is masked already names nothing.
      if (value.startsWith('[REDACTED'))
        return sign === '=' ? label : label.replace(name, 'x'.repeat(name.length));
      if (sign === '=')
        // Words in such a table are what a game shows (`["password"] = "Password"`).
        return /^(?=.*\d)\S{4,}$/u.test(value) ? signed : label;
      // `token == "coin"` asks for the kind of a thing, as a parser and a game do.
      const isKind =
        /^token$/iu.test(name) &&
        !/[\w-]/u.test(key.at(-1) ?? text[index - 1] ?? '') &&
        !/^(?:\S*\d\S*|\S{16,}|.*\s.*)$/u.test(value);
      if (isKind) return label;
      return compared ? signed : label.replace(name, 'compared');
    },
  );
}

/** `password: ` of Unity: the next line is a field beside it, so it has no value. */
function isEmptyField(text: string, prefix: string, sign: string, from: number): boolean {
  const key = /^[ \t]*(?:- )*/u.exec(prefix)![0].length;
  const column = sign.length - 1 - sign.lastIndexOf('\n');
  return (
    sign.includes(':') &&
    column <= key &&
    /^[A-Za-z_]\w{0,100}:/u.test(text.slice(from, from + 102))
  );
}

const plain = (name: string): string => name.replace(/[_-]/gu, '').toLowerCase();

/** Reads the line after a name, and gives up at the first thing that it does not know. */
class Reader {
  private index = 0;
  private numbers = 0;
  private depth = 0;
  private choices = 0;
  private name = '';

  constructor(
    private readonly text: string,
    private readonly line: string,
    private readonly from: number,
    private readonly end: number,
    private readonly source: Source,
    private readonly isCode: (index: number) => boolean,
  ) {}

  read(name: string, prefix: string, sign: string): boolean {
    this.name = plain(name);
    const open = /["'`]/u.exec((prefix + sign).replace(STRINGS, ''))?.[0];
    const typed = sign.includes(':');
    if (this.source === SOURCES.lua && EVENT.test(prefix + sign))
      return this.take(EVENT_END) !== undefined;
    if (this.source.data !== true && this.take(PLACEHOLDER) !== undefined) {
      if (this.take(NEXT_CLAUSE) === undefined) {
        if (open === undefined) return this.ends(typed);
        this.take(/[ \t,;)]*/uy);
        if (this.line[this.index] !== open) return false;
        this.index += 1;
      }
      return !SPELLED.test(this.line.slice(this.index));
    }
    if (open !== undefined) return this.string(open, typed);
    if (this.source.data === true)
      return (
        (this.take(LITERAL) ?? this.take(NUMBER) ?? this.take(OBJECT)) !== undefined &&
        this.ends(typed)
      );
    // The other half of `:=`, `==` and `=>`.
    this.take(/[=>][ \t]*/uy);
    let found = (typed && this.take(TYPE) !== undefined) || this.expression(false);
    if (found && typed && this.take(/[ \t]*=(?!=)[ \t]*/uy) !== undefined)
      found = this.expression(false);
    return found && this.ends(typed);
  }

  private take(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.index;
    const found = pattern.exec(this.line)?.[0];
    if (found !== undefined) this.index += found.length;
    return found;
  }

  /** After a name inside a string: nothing before the string ends, and no string beside it. */
  private string(quote: string, typed: boolean): boolean {
    this.take(FORMATS);
    if (this.line[this.index] !== quote || this.line[this.index + 1] === quote) return false;
    this.index += 1;
    while (this.source.data !== true && this.take(JOINED) !== undefined)
      if (!this.expression(false)) return false;
    const { index } = this;
    if (this.ends(typed)) return true;
    this.index = index;
    if (this.source.data === true || this.take(/[ \t]*,[ \t]*/uy) === undefined) return false;
    return this.expression(false) && this.ends(typed);
  }

  private expression(argument: boolean): boolean {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) return false;
    do if (!this.operand(argument)) return false;
    while (this.goesOn());
    this.depth -= 1;
    return true;
  }

  private goesOn(): boolean {
    const operator = this.take(OPERATOR);
    if (operator?.trim() === '?') this.choices += 1;
    if (operator !== undefined) return true;
    if (this.choices === 0 || this.take(/[ \t]*:[ \t]*/uy) === undefined) return false;
    this.choices -= 1;
    return true;
  }

  /** `argument`: inside the brackets of a call, where a bare word is a name as well. */
  private operand(argument: boolean): boolean {
    this.take(UNARY);
    if (this.take(LITERAL) !== undefined) return true;
    if (this.take(NUMBER) !== undefined) return (this.numbers += 1) <= MAX_NUMBERS;
    if (this.take(/\[[ \t]*/uy) !== undefined) return this.list(/[ \t]*\]/uy);
    if (this.take(/\([ \t]*/uy) !== undefined)
      return this.expression(argument) && this.take(/[ \t]*\)/uy) !== undefined;
    const code = this.isCode(this.from + this.index);
    const sigil = this.source.sigil !== undefined && this.take(this.source.sigil) !== undefined;
    let last = this.take(NAME);
    if (last === undefined || UNBROKEN.test(last)) return false;
    let sure = argument || code;
    let members = sigil ? 1 : 0;
    for (;;) {
      if (this.take(MEMBER) !== undefined) {
        last = this.take(NAME);
        if (last === undefined || UNBROKEN.test(last)) return false;
        members += 1;
      } else if (this.take(/\([ \t]*/uy) !== undefined) {
        if (
          this.take(NAME_ARGUMENT) === undefined &&
          !this.lookup(last) &&
          !this.list(/[ \t]*\)/uy)
        )
          return false;
        sure = true;
      } else if (this.take(/\[[ \t]*/uy) !== undefined) {
        const field = this.take(KEYED.test(last) ? ANY_FIELD : FIELD);
        if (field === undefined && !this.list(/[ \t]*\]/uy)) return false;
        sure = true;
      } else break;
    }
    // `$Password.text` and `form.password.value` are named after it as well.
    return (
      sure ||
      (members > 0 && CREDENTIAL_END.test(last)) ||
      (members === 0 && plain(last) === this.name)
    );
  }

  /** The arguments of a call that takes the name of a setting. What it falls back to is no name. */
  private lookup(call: string): boolean {
    if (!Object.hasOwn(LOOKUPS, call)) return false;
    const name = call.endsWith('load') ? LOOKUP_PATH : LOOKUP_NAME;
    const { index } = this;
    for (let left = LOOKUPS[call]!; left > 0 && this.take(name) !== undefined; left -= 1) {
      if (this.take(/\)/uy) !== undefined) return true;
      if (this.take(/,[ \t]*/uy) === undefined) break;
      if (left === 1) return this.list(/[ \t]*\)/uy);
    }
    this.index = index;
    return false;
  }

  /** The names and small numbers up to `close`. */
  private list(close: RegExp): boolean {
    if (this.take(close) !== undefined) return true;
    do if (!this.expression(true)) return false;
    while (this.take(/[ \t]*,[ \t]*/uy) !== undefined);
    return this.take(close) !== undefined;
  }

  /** Whether nothing that follows can still belong to the value. */
  private ends(typed: boolean): boolean {
    const { line, source } = this;
    if (source === SQL && this.take(NEXT_CLAUSE) !== undefined)
      return !SPELLED.test(line.slice(this.index));
    const closed = this.take(/[ \t)\]}]*/uy)!.includes(')');
    if (closed) this.take(RETURNS);
    const sign = this.take(/[;:{,]|\?>/uy);
    if ((sign === ':' && !typed && !closed) || (sign === '{' && !closed)) return false;
    if (sign === ',' && this.take(/[ \t]*$/uy) === undefined) {
      if (this.take(NEXT_FIELD) === undefined) return false;
      const rest = line.slice(this.index).replace(STRINGS, '');
      if (REMARK.test(rest)) return false;
      if (/[)}\]]/u.test(line[this.index - 1]!) && SPELLED.test(line.slice(this.index)))
        return false;
      return /\S/u.test(rest) || /[:=]$/u.test(line) || (!/\.$/u.test(line) && this.stops());
    }
    const words = this.take(/(?:[ \t]*(?:then|do|end|pass|return|break)(?!\w))+/uy);
    this.take(/[ \t)\]};]*/uy);
    if (this.index < line.length) return false;
    return (sign !== undefined && sign !== ',') || words !== undefined || this.stops();
  }

  /** Whether the next line does not go on with this one. */
  private stops(): boolean {
    const { text } = this;
    let next = this.end + at(/\s*/uy, text, this.end)!.length;
    if (this.source.data === true) return at(NEXT_ENTRY, text, next) !== undefined;
    for (let lines = 0; lines < 20; lines += 1) {
      const comment = at(COMMENT_LINE, text, next);
      if (comment === undefined)
        return at(/,\s*$/u.test(this.line) ? LISTED : GOES_ON, text, next) === undefined;
      next += comment.length;
      next += at(/\s*/uy, text, next)!.length;
    }
    return false;
  }
}

function at(pattern: RegExp, text: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0];
}
