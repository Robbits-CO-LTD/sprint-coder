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
function readAsUtf8(chunks: readonly Buffer[], codePageText = false): string {
  const decoder = new StringDecoder('utf8');
  const sanitizer = sanitizeTerminalOutput.createStream({ codePageText });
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
      // What the sanitizer gives back on a PC with a code page is checked further below.
      const plain = readAsUtf8(chunks, true);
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

  // ひとつ人が進む: the bytes of つ and 人 (82 c2, 90 6c) hold U+0090, which opens a control string.
  const sjis = (hex: string): Buffer => Buffer.from(hex, 'hex');
  const tsuHito = sjis('82c2906c'); // つ人

  it('keeps the output after code page text that looks like a control sequence', () => {
    for (const second of [0x90, 0x9d, 0x9e, 0x9f]) {
      const data = Buffer.concat([
        sjis('82c2'),
        Buffer.from([second, 0x80]),
        sjis('82c982b7'),
        Buffer.from('\n'),
        cp932,
        Buffer.from('\ndone\n'),
      ]);
      const expected = new TextDecoder('shift_jis').decode(data);
      for (const chunks of everyCut(data)) expect(read(chunks)).toBe(expected);
    }
    // Also without a line feed at the end.
    const open = Buffer.concat([tsuHito, Buffer.from(' ok')]);
    for (const chunks of everyCut(open)) expect(read(chunks)).toBe('つ人 ok');
  });

  it('keeps ordinary Japanese sentences with such text in them', () => {
    // ひとつ人が進むと次に進みます。 / いつ進めるか決めつつ人を待つ
    const data = sjis(
      '82d082c682c2906c82aa906982de82c68e9f82c9906982dd82dc82b781420a' +
        '82a282c2906982df82e982a98c8882df82c282c2906c82f091d282c20a',
    );
    const expected = 'ひとつ人が進むと次に進みます。\nいつ進めるか決めつつ人を待つ\n';
    for (const chunks of everyCut(data)) expect(read(chunks)).toBe(expected);
  });

  it('shows no control character when a line is read again', () => {
    // Four characters of two bytes, one of them U+0090, pass for UTF-8 text on their own.
    const data = Buffer.concat([tsuHito, sjis('20c3a9c290c3a9c3a90a')]);
    for (const chunks of everyCut(data)) expect(read(chunks)).not.toMatch(/[\u0080-\u009f]/u);
  });

  it('keeps the complete lines after text that looks like the start of a color', () => {
    // 0x9b opens a control that the next letter ends, as before; the lines before it stay.
    const data = Buffer.concat([sjis('82c29b8082c90a82a082a20a'), Buffer.from('ok\n')]);
    for (const chunks of everyCut(data))
      expect(read(chunks)).toBe(`${new TextDecoder('shift_jis').decode(data.subarray(0, 12))}k\n`);
  });

  it('keeps hiding the rest once a credential name appears next to such text', () => {
    const value = 'hunter2-a1B2c3D4e5F6';
    const st = '\u001b\\';
    const start = '\u0082\u00c2\u0090';
    for (const text of [
      `password=${start} x ${value}\n`,
      `${start} password=ab ${value}\n`,
      `${start}l\npa\u0083ssword= x ${value}\n`,
      `${start} text\nabc${st}token=${value}\n`,
      `${start}\nlogin bob\npassword\n${value}\n`,
      `${start}\n-----BEGIN PRIVATE KEY-----\n${value}\n-----END PRIVATE KEY-----\n`,
    ]) {
      const data = Buffer.from(text, 'latin1');
      for (const chunks of everyCut(data)) expect(read(chunks), text).not.toContain('hunter2');
    }
  });

  it('still removes a UTF-8 control string, and never shows a control character', () => {
    const data = Buffer.from('a\u0090hidden\nmore\u009cb\n');
    for (const chunks of everyCut(data)) expect(read(chunks)).toBe('ab\n');
    const hostile = Buffer.concat([tsuHito, Buffer.from('\u001b[2J\u001b]0;x\u0007\b y\n')]);
    for (const chunks of everyCut(hostile)) expect(read(chunks)).toBe('つ人 y\n');
  });

  it('takes only a character that is shown for the one before such text', () => {
    // A removed character is not before anything: the name around it stays one name.
    const rest = 'ssword=hunter2abc\n';
    for (const text of [
      'pa\u0085\u0090x\n\u009c' + rest,
      'pa\u001b\u00e9\u0090x\n\u009c' + rest,
      'pa\u202e\u0090x\n\u009c' + rest,
      'pa\u001b]0;t\u009c\u0090x\n\u009c' + rest,
      's\u001b]0;t\u009c\u0090x\n\u009ck-hunter2abcdefgh\n',
    ]) {
      const data = Buffer.concat([sjis('82'), Buffer.from(text)]);
      for (const chunks of everyCut(data)) expect(read(chunks), text).not.toContain('hunter2');
    }
  });

  it('reads a name in left out text as it would be shown', () => {
    const start = '\u0082\u00c2\u0090';
    const value = 'hunter2-a1B2c3';
    for (const text of [
      // A control that does not end in its line.
      `${start}\nto\u001b[1mken:\u001b]\n${value}\n`,
      // A color inside a name, in a sequence that ends before the next one starts.
      `${start}to\u001b[1mken:\u001b\\\n${start}\n${value}\n`,
    ]) {
      const data = Buffer.from(text, 'latin1');
      for (const chunks of everyCut(data)) expect(read(chunks), text).not.toContain('hunter2');
    }
  });

  it('is not put off by words that only hold a part of a credential name', () => {
    const data = Buffer.concat([
      Buffer.from('Tests 3 passed (3)\nkeyboard ok\nmonkey\n'),
      tsuHito,
      Buffer.from('\ndone\n'),
    ]);
    const expected = new TextDecoder('shift_jis').decode(data);
    for (const chunks of everyCut(data)) expect(read(chunks)).toBe(expected);
  });

  it('gives back nothing that a redaction rule would hide', () => {
    const next = numbers(20_261_224);
    const pick = <T>(values: readonly T[]): T => values[next(values.length)]!;
    const secret = 'hunter2-a1B2c3D4e5F6';
    const texts = [
      `password=${secret}`,
      `login bob password ${secret}`,
      `login\nbob\npassword\n${secret}`,
      `Bearer ${secret}`,
      `ghp_${secret.replace(/-/gu, '')}`,
      `https://u:${secret}@h`,
      `client_secret: "${secret}"`,
      `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----`,
    ];
    const other = '82c290 82c29d 82c29b 82c29e 82c29f 906c 0a 0d 20 1b5c 07 c29c 1b5b306d 78'
      .split(' ')
      .map((hex) => Buffer.from(hex, 'hex').toString('latin1'));
    for (let round = 0; round < 5_000; round += 1) {
      let text = pick(texts);
      for (let count = 1 + next(5); count > 0; count -= 1) {
        // Not inside a name or `://`: split, it is not a credential for any reading.
        const places = [...text.matchAll(/[\s=]/gu)].map((match) => match.index);
        const value = text.indexOf('a1B2');
        const at = pick([
          0,
          text.length,
          value < 0 ? 0 : value,
          ...places,
          ...places.map((i) => i + 1),
        ]);
        text = text.slice(0, at) + pick(other) + text.slice(at);
      }
      const data = Buffer.from(text, 'latin1');
      const cut = next(data.length);
      const chunks = pick([[data], [data.subarray(0, cut), data.subarray(cut)], bytes(data)]);
      const hidden = (value: string): boolean => !value.includes('hunter2');
      if (hidden(readAsUtf8(chunks)) && hidden(readAsUtf8([data])))
        expect(read(chunks), data.toString('hex')).not.toContain('hunter2');
    }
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
