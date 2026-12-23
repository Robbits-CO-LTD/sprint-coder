import { StringDecoder } from 'node:string_decoder';
import { describe, expect, it } from 'vitest';
import {
  createCommandOutputReader,
  legacyEncodingForCodePage,
  windowsConsoleEncoding,
} from './command-output-decoder';
import { sanitizeTerminalOutput } from './ansi-sanitizer';
import { createStreamingSecretRedactor } from './secret-redactor';

// 用語 'node' は、コマンドレットとして認識されません。(cp932, as Windows PowerShell writes it)
const cp932 = Buffer.from(
  '97708cea20276e6f6465272082cd814183528' + '37d8393836883' + '8c83628367' + '82c682b582c4',
  'hex',
);
const cp932Text = "用語 'node' は、コマンドレットとして";

function read(chunks: readonly Buffer[], encoding: string | undefined = 'shift_jis'): string {
  const reader = createCommandOutputReader(encoding);
  return chunks.map((chunk) => reader.write(chunk)).join('') + reader.end();
}
/** The same output on a PC without a code page: what is hidden here must be hidden everywhere. */
function readAsUtf8(chunks: readonly Buffer[]): string {
  const decoder = new StringDecoder('utf8');
  const sanitizer = sanitizeTerminalOutput.createStream();
  const redactor = createStreamingSecretRedactor();
  return (
    chunks.map((chunk) => redactor.write(sanitizer.write(decoder.write(chunk)))).join('') +
    redactor.write(sanitizer.write(decoder.end()) + sanitizer.end()) +
    redactor.end()
  );
}
/** All at once, cut in two at every place, and byte by byte. */
function* everyCut(data: Buffer): Generator<Buffer[]> {
  for (let cut = 0; cut < data.length; cut += 1)
    yield cut === 0 ? [data] : [data.subarray(0, cut), data.subarray(cut)];
  yield bytes(data);
}
/** A repeatable source of numbers below a limit (xorshift). */
function numbers(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (state ^ (state << 13)) >>> 0;
    state = (state ^ (state >>> 17)) >>> 0;
    state = (state ^ (state << 5)) >>> 0;
    return state % limit;
  };
}
const bytes = (data: Buffer): Buffer[] => [...data].map((byte) => Buffer.from([byte]));

describe('createCommandOutputReader', () => {
  it('reads console code page text that UTF-8 cannot represent', () => {
    expect(read([cp932])).toBe(cp932Text);
  });

  it('reads the same text wherever the chunks are cut', () => {
    const line = Buffer.concat([cp932, Buffer.from('\nnode: 日本語 😀 ok\n'), cp932]);
    const expected = `${cp932Text}\nnode: 日本語 😀 ok\n${cp932Text}`;
    for (const chunks of everyCut(line)) expect(read(chunks)).toBe(expected);
  });

  it('keeps UTF-8 output, chunk by chunk, exactly as without a code page', () => {
    const text = Buffer.from(
      'ascii é ñ 日本語テスト「」 ｱｲｳ 한국어 😀 \u001b[31m赤\u001b[0m\r\n50%\r\u001b]0;題\u0007é \ufffd\nend 日',
    );
    for (let size = 1; size < 9; size += 1) {
      const reader = createCommandOutputReader('shift_jis');
      const plain = createCommandOutputReader();
      for (let at = 0; at < text.length; at += size) {
        const chunk = text.subarray(at, at + size);
        expect(reader.write(chunk)).toBe(plain.write(chunk));
      }
      expect(reader.end()).toBe(plain.end());
    }
  });

  it('shows a line as soon as it is complete, also one that a carriage return ends', () => {
    const reader = createCommandOutputReader('shift_jis');
    expect(reader.write(cp932)).toBe('');
    expect(reader.write(Buffer.from('\r'))).toBe(`${cp932Text}\r`);
    expect(reader.write(Buffer.concat([cp932, Buffer.from('\nnext')]))).toBe(`${cp932Text}\n`);
    expect(reader.end()).toBe('next');
  });

  it('reads Korean, Chinese and half-width text, wherever it is cut', () => {
    for (const [encoding, hex, expected] of [
      ['euc-kr', 'c0a7c4a120c1d93a31', '위치 줄:1'],
      ['euc-kr', 'bcb3c4a120bfcfb7e10d0a', '설치 완료\r\n'],
      ['euc-kr', 'b9e8c4a120c6c4c0cf', '배치 파일'],
      ['gbk', '433a5c557365727320b5c4c4bfc2bc0d0a', 'C:\\Users 的目录\r\n'],
      ['gbk', 'c4bfc2bccfc20d0a', '目录下\r\n'],
      ['gbk', 'c4bfc2bc20cfc20d0a', '目录 下\r\n'],
      ['gbk', 'c1aacda820', '联通 '],
      ['shift_jis', 'b4d7b020cadfbd20', 'ｴﾗｰ ﾊﾟｽ '],
      ['shift_jis', 'c3bdc420', 'ﾃｽﾄ '],
      // 見つかりません。 and 一つ are UTF-8 control characters (U+0082) in between.
      ['shift_jis', '8ca982c282a982e882dc82b982f181420d0a', '見つかりません。\r\n'],
      ['shift_jis', '88ea82c282cc0a', '一つの\n'],
      ['ibm866', '31ff323334208da9e2', '1\u00a0234 Нйт'],
    ] as const)
      for (const chunks of everyCut(Buffer.from(hex, 'hex')))
        expect(read(chunks, encoding)).toBe(expected);
  });

  it('reads both encodings on one line and side by side', () => {
    const japanese = Buffer.from('日本語');
    const console = Buffer.from('93fa967b8cea', 'hex');
    expect(read([Buffer.concat([japanese, Buffer.from(' '), console])])).toBe('日本語 日本語');
    expect(read([Buffer.concat([japanese, console])])).toBe('日本語日本語');
    expect(read([Buffer.concat([console, Buffer.from('\n'), japanese])])).toBe('日本語\n日本語');
  });

  it('leaves binary and UTF-16 output with the UTF-8 decoder', () => {
    const utf16 = Buffer.from('日本 text\r\n日本\r\n', 'utf16le');
    const binary = Buffer.from('0082a093fa0a82a093fa0a', 'hex');
    for (const data of [utf16, binary])
      for (const chunks of everyCut(data)) expect(read(chunks)).toBe(readAsUtf8([data]));
  });

  it('marks bytes that belong to neither encoding and an unfinished end', () => {
    expect(read([Buffer.from([0x61, 0xff, 0x62])])).toBe('a\ufffdb');
    expect(read([Buffer.from([0x61, 0x82])])).toBe('a\ufffd');
    expect(read([Buffer.from('日本').subarray(0, 5)])).toBe('日\ufffd');
  });

  it('reads the code page on both sides of colors and other controls', () => {
    const kou = Buffer.from('8d73', 'hex'); // 行
    for (const control of [
      '\u001b[31m',
      '\u001b[K',
      '\u001b]0;title\u0007',
      '\u001b(',
      '\u0007',
      '\b',
    ])
      expect(read([Buffer.concat([kou, Buffer.from(control), kou, Buffer.from('\n')])])).toBe(
        '行行\n',
      );
    // A character does not reach across one: the letter after it is still there.
    expect(read([Buffer.from('97\u001b[0mpath\n'.replace('97', '\u0097'), 'latin1')])).toBe(
      '\ufffdpath\n',
    );
  });

  it('keeps code page characters whose second byte is an ASCII character', () => {
    // 表table 予password 行password=, no value: nothing to hide.
    const line = Buffer.from('\u0095\\table \u0097\\password \u008dspassword=\n', 'latin1');
    expect(read([line])).toBe('表table 予password 行password=\n');
  });

  it('leaves only the line with a secret as the UTF-8 reading shows it', () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const newline = Buffer.from('\n');
    const data = Buffer.concat([
      cp932,
      newline,
      cp932,
      Buffer.from(` ${secret}\n`),
      cp932,
      newline,
    ]);
    const hidden = `${cp932.toString('utf8')} [REDACTED_TOKEN]`;
    for (const chunks of [[data], bytes(data)])
      expect(read(chunks)).toBe(`${cp932Text}\n${hidden}\n${cp932Text}\n`);
  });

  it('hides whatever is hidden without a code page', () => {
    const value = 'hunter2-a1B2c3D4e5F6';
    const key = `-----BEGIN RSA PRIVATE KEY-----\n${value}\n-----END RSA PRIVATE KEY-----`;
    const lines = [
      // The code page takes the `@`, the end of a control, a quote or a gap.
      `https://user:${value}\u00e9@host/x`,
      `s3://${value}\u0081@h`,
      `\u001b[3\u0083mtoken=${value}`,
      `\u001b[\u0083ptoken=${value}`,
      `\u001b[3\u0083mlogin a password ${value}`,
      `x\u001b\u008a\u00bftoken=${value}`,
      `password="ab\u0083\\" ${value} xyz"`,
      `login \u008eR\u0093c\u0081@\u0091\u00be password ${value}`,
      `password=abcd\u0081@${value}`,
      `password=abcd\u00a1\u00a1${value}`,
      `password=abcd\u00a0${value}`,
      `login a password\u00c2\u00a0\u00ff${value}`,
      `login a password\u00e3\u0080\u0080\u0083p${value}`,
      // What a terminal does not show, up to a C1 control.
      `\u001b]0;\u0083\\${value}\u0007`,
      `\u00c2\u009d${value}\u00c2\u009c`,
      // Over several lines.
      `login\n\u0083\u00bfa\npassword\n${value}`,
      `\u0083\u00bf${key.replace('hunter2', 'hunter2\u008a\u00bf')}\n\u008a\u00bf`,
      `${'\u008a\u00bf\n'.repeat(100)}${key.replace(value, `${value}\n`.repeat(600))}\n`,
      `${'A'.repeat(4_016)} ${key.replace(value, `${value}\u008a\u00bf`.repeat(4))}\n`,
    ];
    for (const encoding of ['shift_jis', 'gbk', 'big5', 'euc-kr', 'windows-1252', 'ibm866'])
      for (const line of lines) {
        const data = Buffer.from(`${line}\nnext\n`, 'latin1');
        const label = `${encoding} ${line.slice(0, 60)}`;
        expect(readAsUtf8([data]), label).not.toContain('hunter2');
        expect(read([data], encoding), label).not.toContain('hunter2');
        // Byte by byte the redactor itself shows a few of them (a key that ends a chunk).
        if (!readAsUtf8(bytes(data)).includes('hunter2'))
          expect(read(bytes(data), encoding), label).not.toContain('hunter2');
      }
    // Values that are short, or only code page text.
    for (const hex of ['8abf8e9a', '31328abf', '61628363', 'c3dcc2eb'])
      for (const encoding of ['shift_jis', 'gbk'])
        expect(
          read(
            [Buffer.from(`${Buffer.from('password=').toString('hex')}${hex}0a`, 'hex')],
            encoding,
          ),
        ).toBe('password=[REDACTED]\n');
  });

  it('never shows an ASCII character that is not shown without a code page', () => {
    const next = numbers(20_261_223);
    const pick = <T>(values: readonly T[]): T => values[next(values.length)]!;
    const secret = 'Zq7Zq7Zq7Zq7Zq7';
    const texts = [
      `password=${secret}`,
      `login bob password ${secret}`,
      `login\nbob\npassword\n${secret}`,
      `Bearer ${secret}`,
      `ghp_${secret}`,
      `https://u:${secret}@h`,
      `password="ab ${secret}"`,
      `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----`,
    ];
    const other = (
      '83 e9 81 e381 f09f98 c3 ff 8abf 95 8140 a1a1 a0 c3a9 c4bf c2a0 c29d c29b c29c e38182 e38080 ' +
      'e280aa 78 0a 0d 20 1b5b306d 1b5b33 1b5d303b 1b5c 1b 07 1b5b 1b50 40 22 5c'
    )
      .split(' ')
      .map((hex) => Buffer.from(hex, 'hex').toString('latin1'));
    const ascii = (text: string): string => text.replace(/[^ -~]/gu, '');
    let reread = 0;
    for (let round = 0; round < 5_000; round += 1) {
      let text = pick(texts);
      for (let count = 1 + next(6); count > 0; count -= 1) {
        const at = next(text.length + 1);
        text = text.slice(0, at) + pick(other) + pick(other) + text.slice(at);
      }
      const data = Buffer.from(`${pick(other)}${text}${pick(['', '\n'])}`, 'latin1');
      const cut = next(data.length);
      const chunks = pick([[data], [data.subarray(0, cut), data.subarray(cut)], bytes(data)]);
      const encoding = pick(['shift_jis', 'gbk', 'euc-kr', 'big5', 'ibm866', 'windows-1252']);
      const plain = readAsUtf8(chunks);
      const shown = read(chunks, encoding);
      if (shown !== plain) reread += 1;
      let found = 0;
      const wanted = ascii(shown.replace(/\[REDACTED\w*\]/gu, ''));
      for (const character of ascii(plain)) if (character === wanted[found]) found += 1;
      expect(found, `${encoding} ${data.toString('hex')}`).toBe(wanted.length);
    }
    expect(reread).toBeGreaterThan(500);
  });

  it.each([
    ['letters as second bytes', '977070', 40_000, ''],
    ['the same character again and again', '8368', 500_000, '0a'],
    ['pairs that turn out not to be UTF-8', 'c3a9', 500_000, 'ff0a'],
    ['many such runs', 'c3bd'.repeat(500) + 'ff0a', 1_000, ''],
    ['short lines', '8a5c0a', 300_000, ''],
    ['a title that does not end', '1b5d303b' + '8a5c0a'.repeat(300_000), 1, ''],
  ])('stays fast on %s', (_name, hex, count, end) => {
    const data = Buffer.from(hex.repeat(count) + end, 'hex');
    const chunks: Buffer[] = [];
    for (let at = 0; at < data.length; at += 1_000) chunks.push(data.subarray(at, at + 1_000));
    const started = performance.now();
    read([data]);
    read(chunks);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it('reads UTF-8 without a known code page', () => {
    const data = Buffer.concat([cp932, Buffer.from('é\n')]);
    for (const encoding of [undefined, 'no-such-encoding']) {
      const reader = createCommandOutputReader(encoding);
      expect(reader.write(data) + reader.end()).toBe(data.toString('utf8'));
    }
    expect(legacyEncodingForCodePage('932')).toBe('shift_jis');
    expect(legacyEncodingForCodePage('1252')).toBe('windows-1252');
    expect(legacyEncodingForCodePage('65001')).toBeUndefined();
    expect(legacyEncodingForCodePage('437')).toBeUndefined();
  });

  it.runIf(process.platform !== 'win32')('uses no code page outside Windows', async () => {
    expect(await windowsConsoleEncoding()).toBeUndefined();
  });
});
