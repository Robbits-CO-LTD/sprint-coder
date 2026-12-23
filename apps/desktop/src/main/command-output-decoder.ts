import { execFile } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';
import { win32 } from 'node:path';
import { sanitizeTerminalOutput } from './ansi-sanitizer';
import { getTrustedWindowsSystemDirectory } from './prepared-execution-image';
import { createStreamingSecretRedactor, redactSecrets } from './secret-redactor';

export type CommandOutputReader = Readonly<{ write(data: Buffer): string; end(): string }>;

/**
 * The text of one output stream that may be shown: read as UTF-8, without terminal controls, and
 * with its secrets hidden.
 *
 * On Windows some programs (Windows PowerShell, cmd and most system tools) write in the console
 * code page of the PC and others (node, git) in UTF-8, often into the same stream. A line that is
 * not valid UTF-8 is therefore read again in the code page, but only after the UTF-8 reading has
 * decided what is hidden: the line is replaced only when that reading shows all of it. The code
 * page can then add characters in place of unreadable ones, and never a letter that was hidden.
 * A line with a secret stays as the UTF-8 reading shows it, unreadable characters included.
 *
 * Code page text can look like a control sequence that the UTF-8 reading leaves out with all that
 * follows; see `codePageText` of the sanitizer for what is given back.
 */
export function createCommandOutputReader(legacyEncoding?: string): CommandOutputReader {
  const utf8 = new StringDecoder('utf8');
  const redactor = createStreamingSecretRedactor();
  const legacy = legacyEncoding === undefined ? undefined : legacyDecoder(legacyEncoding);
  const sanitizer = sanitizeTerminalOutput.createStream({ codePageText: legacy !== undefined });
  const lines = new WaitingLines();
  let binary = false;
  const reread = (shown: string, final: boolean): string => {
    if (legacy === undefined || shown === '') return shown;
    const waiting = lines.take(final);
    const shownLines = shown.match(LINE)!;
    // Lines were hidden as a whole, or only a part of a long line is shown.
    if (waiting?.length !== shownLines.length) return shown;
    return shownLines
      .map((line, index) => {
        const data = waiting[index]!;
        // UTF-16 or another binary form; so is what follows.
        binary ||= data.includes(0);
        if (binary || !line.includes('\ufffd')) return line;
        const cutOff = final && index === shownLines.length - 1;
        return legacyLine(legacy, data, line, cutOff) ?? line;
      })
      .join('');
  };
  return {
    write(data) {
      if (legacy !== undefined) lines.add(data);
      return reread(redactor.write(sanitizer.write(utf8.write(data))), false);
    },
    end: () =>
      reread(redactor.write(sanitizer.write(utf8.end()) + sanitizer.end()) + redactor.end(), true),
  };
}

/** The redactor shows text up to a line feed or a carriage return; the rest is the open line. */
const LINE = /[^\r\n]*[\r\n]|[^\r\n]+$/gu;
/** The redactor holds back a few thousand characters, or a whole private key that is not shown. */
const MAX_WAITING_BYTES = 256 * 1_024;

/** The bytes of the lines that the redactor has not shown yet. */
class WaitingLines {
  private lines: Buffer[] = [];
  private open: Buffer[] = [];
  private openBytes = 0;
  private bytes = 0;
  private lost = false;

  add(data: Buffer): void {
    // Checked before adding, so a single large chunk of lines is never lost.
    if (this.bytes > MAX_WAITING_BYTES) {
      this.lines = [];
      this.open = [];
      this.openBytes = 0;
      this.bytes = 0;
      this.lost = true;
    }
    this.bytes += data.length;
    let start = 0;
    for (let index = 0; index < data.length; index += 1) {
      if (data[index] !== 0x0a && data[index] !== 0x0d) continue;
      this.open.push(data.subarray(start, index + 1));
      this.lines.push(this.open.length === 1 ? this.open[0]! : Buffer.concat(this.open));
      this.open = [];
      this.openBytes = 0;
      start = index + 1;
    }
    if (start === data.length) return;
    this.open.push(data.subarray(start));
    this.openBytes += data.length - start;
  }

  /** All complete lines, at the end also the open one; undefined when some are missing. */
  take(final: boolean): readonly Buffer[] | undefined {
    const lines = this.lines;
    if (final && this.open.length > 0) lines.push(Buffer.concat(this.open));
    this.lines = [];
    this.bytes = this.openBytes;
    const complete = !this.lost;
    this.lost = false;
    return complete ? lines : undefined;
  }
}

/** What `sanitizeTerminalOutput` removes, as far as it is ASCII; the bytes are read as Latin-1. */
const TERMINAL_CONTROL =
  // eslint-disable-next-line no-control-regex
  /\u001b\[[ -?]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[ -OQ-Z\\`-~]|[^\t\n\r\u001b -~\u0080-\u00ff]/gu;

/**
 * What it removes besides. Code page bytes often look like such a character. One that opens a
 * control sequence is not listed: what the sanitizer then removes stays removed.
 */
const UNSEEN = /[\u0080-\u008f\u0091-\u009a\u009c\u202a-\u202e\u2066-\u2069]/gu;
/** The C1 characters that open a control sequence. */
const OPENERS = /[\u0090\u009b\u009d-\u009f]/gu;
/** One that the sanitizer took for code page text, and left out on its own. */
// eslint-disable-next-line no-control-regex
const CODE_PAGE_OPENER = /(?<=[^\u0000-\u007f])[\u0090\u009b\u009d-\u009f]/gu;

/** `data` in the code page, or undefined when `shown` is not all of it or is to stay. */
function legacyLine(
  legacy: LegacyDecoder,
  data: Buffer,
  shown: string,
  cutOff: boolean,
): string | undefined {
  // Text on both sides of a control is read separately, so no character reaches across it.
  const parts = data
    .toString('latin1')
    .split(TERMINAL_CONTROL)
    .map((part) => Buffer.from(part, 'latin1'));
  const text = parts.map((part) => part.toString('utf8')).join('');
  if (text.replace(CODE_PAGE_OPENER, '').replace(UNSEEN, '') !== shown) return undefined;
  if (isUtf8(data)) return undefined;
  // Output that ends inside a UTF-8 character ends in a replacement character.
  if (cutOff && [1, 2, 3].some((size) => isCutUtf8(data.subarray(-size), data.subarray(0, -size))))
    return undefined;
  return redactSecrets(
    parts
      .map((part) => mixedText(legacy, part))
      .join('')
      .replace(UNSEEN, '')
      // UTF-8 can also read them in a run that is taken for text; none is ever shown.
      .replace(OPENERS, ''),
  );
}

function isCutUtf8(end: Buffer, before: Buffer): boolean {
  return (end[0] ?? 0) >= 0xc2 && end.toString('utf8') === '\ufffd' && isUtf8(before);
}

/** Code page text that can have UTF-8 text in it. */
function mixedText(legacy: LegacyDecoder, data: Buffer): string {
  let text = '';
  let start = 0;
  let index = 0;
  // Up to here the bytes are known to be code page text, so no run is searched twice.
  let rejected = 0;
  const flush = (): void => {
    if (start < index) text += data.toString('utf8', start, index);
  };
  while (index < data.length) {
    if (data[index]! < 0x80) {
      index += 1;
      continue;
    }
    if (index >= rejected) {
      const run = utf8Run(data, index);
      if (run.isText) {
        index = run.end;
        continue;
      }
      rejected = run.end;
    }
    flush();
    const character = legacy(data, index);
    text += character?.text ?? '\ufffd';
    index += character?.length ?? 1;
    start = index;
  }
  flush();
  return text;
}

/**
 * The valid UTF-8 characters (each beyond ASCII) that follow each other from `start`, and whether
 * they are text. One or a few can be code page text that only looks like UTF-8, above all when they
 * have two bytes each or when other bytes follow without a gap.
 */
function utf8Run(data: Buffer, start: number): Readonly<{ end: number; isText: boolean }> {
  let end = start;
  let count = 0;
  let long = 0;
  while (end < data.length && data[end]! >= 0x80) {
    const lead = data[end]!;
    const length = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    if (!isUtf8(data.subarray(end, end + length))) break;
    count += 1;
    if (length > 2) long += 1;
    end += length;
  }
  const gap = end === data.length || data[end]! < 0x80;
  return { end, isText: long >= 2 || (gap && (long === 1 || count >= 4)) };
}

type LegacyCharacter = Readonly<{ text: string; length: number }>;
type LegacyDecoder = (data: Buffer, index: number) => LegacyCharacter | undefined;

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
    const pair =
      second === undefined || second < 0x40 ? null : text((first << 8) | second, [first, second]);
    return pair === null ? undefined : { text: pair, length: 2 };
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
