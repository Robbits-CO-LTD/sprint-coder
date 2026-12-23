import { execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { win32 } from 'node:path';
import { getTrustedWindowsSystemDirectory } from './prepared-execution-image';
import { SECRET_START } from './secret-redactor';

export type CommandOutputDecoder = Readonly<{ write(data: Buffer): string; end(): string }>;

/**
 * Text of one output stream. Outside Windows, and on a PC whose console code page is unknown to
 * TextDecoder, this is Node's UTF-8 decoder.
 *
 * On Windows some programs (Windows PowerShell, cmd and most system tools) write in the console
 * code page of the PC and others (node, git) in UTF-8, often into the same stream. Bytes that are
 * valid UTF-8 are therefore always read as UTF-8, exactly as before. Only bytes that UTF-8 would
 * turn into replacement characters are read in the code page. A stream with a NUL byte is binary
 * or UTF-16; from there on it stays with the UTF-8 decoder.
 *
 * A two-byte character may take an ASCII letter as its second byte. After a character that was cut
 * off, that letter can be the first of a secret, which the redactor then would not know. Such a
 * letter is kept when a secret begins with it, or when that cannot be told (`beginsSecret`).
 */
export function createCommandOutputDecoder(legacyEncoding?: string): CommandOutputDecoder {
  const utf8 = new StringDecoder('utf8');
  const legacy = legacyEncoding === undefined ? undefined : legacyDecoder(legacyEncoding);
  if (legacy === undefined) return utf8;
  let held: Buffer = Buffer.alloc(0);
  let binary = false;
  let sawLegacy = false;
  const decode = (data: Buffer, final: boolean): string => {
    let text = '';
    let start = 0;
    let index = 0;
    const flush = (): void => {
      if (start < index) text += data.toString('utf8', start, index);
    };
    while (index < data.length) {
      if (data[index]! < 0x80) {
        index += 1;
        continue;
      }
      const run = utf8Run(data, index);
      // The stream ended inside a UTF-8 character: wait for the rest of it.
      if (run.incomplete && !final) {
        index = run.end;
        flush();
        held = Buffer.from(data.subarray(index));
        return text;
      }
      // Output cut inside a UTF-8 character ends in a replacement character, as it always did.
      if (run.incomplete && !sawLegacy) {
        index = data.length;
        break;
      }
      // Bytes that are not UTF-8 follow without a gap. Code page text can start with a pair that
      // only looks like UTF-8, so keep just a prefix that is UTF-8 beyond doubt.
      const gap = run.end >= data.length || data[run.end]! < 0x80;
      if (run.end > index && (gap || run.certain)) {
        index = run.end;
        continue;
      }
      flush();
      let character = legacy(data, index);
      if (
        typeof character === 'object' &&
        character.length === 2 &&
        /[a-z\\]/iu.test(String.fromCharCode(data[index + 1]!))
      ) {
        const rest = data.subarray(index + 1, index + 1 + SECRET_LOOKAHEAD);
        const verdict = beginsSecret(rest.toString('utf8'));
        const all = rest.length < SECRET_LOOKAHEAD;
        // The redactor holds an unfinished line anyway, so waiting for the rest delays nothing.
        if (verdict === 'unfinished' && all && !final) {
          held = Buffer.from(data.subarray(index));
          return text;
        }
        if (verdict === true || (verdict === 'unfinished' && !all)) character = 'invalid';
      }
      if (character === 'incomplete' && !final) {
        held = Buffer.from(data.subarray(index));
        return text;
      }
      sawLegacy ||= typeof character === 'object';
      const known = typeof character === 'object' ? character : { text: '\ufffd', length: 1 };
      text += known.text;
      index += known.length;
      start = index;
    }
    flush();
    held = Buffer.alloc(0);
    return text;
  };
  return {
    write(data) {
      if (binary) return utf8.write(data);
      const joined = held.length === 0 ? data : Buffer.concat([held, data]);
      if (joined.includes(0)) {
        binary = true;
        held = Buffer.alloc(0);
        return utf8.write(joined);
      }
      return decode(joined, false);
    },
    end: () => (binary ? utf8.end() : decode(held, true)),
  };
}

/** Enough for the longest beginning of a secret, with terminal colors between its letters. */
const SECRET_LOOKAHEAD = 1_024;
// eslint-disable-next-line no-control-regex
const TERMINAL_COLOR = /\u001b\[[0-9;:?]*[@-~]/gu;
/** The end of `text` may still become a color, or a character that is not removed. */
// eslint-disable-next-line no-control-regex
const CUT_OFF = /^(?:\u001b(?:\[[0-9;:?]*)?|\ufffd)?$/u;
/** What the beginning of a secret can consist of. */
const SECRET_WORD = /^[\w+.\\-]*(?::\/?)?/u;
/** What `sanitizeTerminalOutput` removes, so the letters on both sides of it come together. */
const REMOVED = /^[^\t\n\r -~\u00a0-\u2029\u202f-\u2065\u206a-\u{10ffff}]/u;

/**
 * Whether a secret begins at the start of `text`; `unfinished` when `text` ends too early to tell.
 * Anything but a plain color between the letters counts as one: what a terminal removes there can
 * be of any length and form, and a letter kept for nothing only shows a character as unreadable.
 */
function beginsSecret(text: string): boolean | 'unfinished' {
  const shown = text.replace(TERMINAL_COLOR, '');
  if (SECRET_START.test(shown)) return true;
  const next = shown.slice(SECRET_WORD.exec(shown)![0].length);
  if (CUT_OFF.test(next)) return 'unfinished';
  return REMOVED.test(next);
}

/** The valid UTF-8 characters (each beyond ASCII) that follow each other from `start`. */
function utf8Run(
  data: Buffer,
  start: number,
): Readonly<{ end: number; incomplete: boolean; certain: boolean }> {
  let end = start;
  let long = 0;
  while (end < data.length && data[end]! >= 0x80) {
    const lead = data[end]!;
    const length =
      lead >= 0xc2 && lead <= 0xdf
        ? 2
        : lead >= 0xe0 && lead <= 0xef
          ? 3
          : lead >= 0xf0 && lead <= 0xf4
            ? 4
            : 0;
    if (length === 0) break;
    // The second byte is narrower after these leads (overlong forms, surrogates, > U+10FFFF).
    const low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
    const high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
    let size = 1;
    while (
      size < length &&
      end + size < data.length &&
      data[end + size]! >= (size === 1 ? low : 0x80) &&
      data[end + size]! <= (size === 1 ? high : 0xbf)
    )
      size += 1;
    if (size < length) {
      return { end, incomplete: end + size === data.length, certain: long >= 2 };
    }
    if (length > 2) long += 1;
    end += length;
  }
  return { end, incomplete: false, certain: long >= 2 };
}

type LegacyCharacter = Readonly<{ text: string; length: number }>;
type LegacyDecoder = (data: Buffer, index: number) => LegacyCharacter | 'incomplete' | 'invalid';

/** Reads one character of one or two bytes; the results are kept, so long output stays fast. */
function legacyDecoder(encoding: string): LegacyDecoder | undefined {
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(encoding, { fatal: true });
  } catch {
    return undefined;
  }
  const known = new Map<number, string | null>();
  const text = (key: number, bytes: readonly number[]): string | null => {
    let value = known.get(key);
    if (value === undefined) {
      try {
        value = decoder.decode(Uint8Array.from(bytes));
        // C1 controls are not text; a code page only maps a stray byte to them.
        if (/[\u0080-\u009f]/u.test(value)) value = null;
      } catch {
        value = null;
      }
      known.set(key, value);
    }
    return value;
  };
  return (data, index) => {
    const first = data[index]!;
    const single = text(first, [first]);
    if (single !== null) return { text: single, length: 1 };
    const second = data[index + 1];
    if (second === undefined) return 'incomplete';
    const pair = second < 0x40 ? null : text((first << 8) | second, [first, second]);
    return pair === null ? 'invalid' : { text: pair, length: 2 };
  };
}

const LEGACY_ENCODINGS: Readonly<Record<string, string>> = {
  '866': 'ibm866',
  '874': 'windows-874',
  '932': 'shift_jis',
  '936': 'gbk',
  '949': 'euc-kr',
  '950': 'big5',
};

export function legacyEncodingForCodePage(codePage: string): string | undefined {
  return (
    LEGACY_ENCODINGS[codePage] ?? (/^125[0-8]$/u.test(codePage) ? `windows-${codePage}` : undefined)
  );
}

let consoleEncoding: Promise<string | undefined> | undefined;

/** The encoding programs use for this PC's console, or undefined when UTF-8 is all there is. */
export function windowsConsoleEncoding(): Promise<string | undefined> {
  if (process.platform !== 'win32') return Promise.resolve(undefined);
  consoleEncoding ??= new Promise((resolve) => {
    try {
      execFile(
        win32.join(getTrustedWindowsSystemDirectory(), 'reg.exe'),
        ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP'],
        { windowsHide: true, timeout: 5_000, encoding: 'latin1' },
        (error, stdout) => {
          const codePage = error ? undefined : /OEMCP\s+REG_SZ\s+(\d+)/u.exec(stdout)?.[1];
          resolve(codePage === undefined ? undefined : legacyEncodingForCodePage(codePage));
        },
      );
    } catch {
      resolve(undefined);
    }
  });
  return consoleEncoding;
}
