import { StringDecoder } from 'node:string_decoder';
import { describe, expect, it } from 'vitest';
import {
  createCommandOutputDecoder,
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

function decode(chunks: readonly Buffer[], encoding: string | undefined = 'shift_jis'): string {
  const decoder = createCommandOutputDecoder(encoding);
  return chunks.map((chunk) => decoder.write(chunk)).join('') + decoder.end();
}
const bytes = (data: Buffer): Buffer[] => [...data].map((byte) => Buffer.from([byte]));

describe('createCommandOutputDecoder', () => {
  it('reads console code page text that UTF-8 cannot represent', () => {
    expect(decode([cp932])).toBe(cp932Text);
  });

  it('reads the same text wherever the chunks are cut', () => {
    const line = Buffer.concat([cp932, Buffer.from('\nnode: 日本語 😀 ok\n'), cp932]);
    const expected = `${cp932Text}\nnode: 日本語 😀 ok\n${cp932Text}`;
    for (let cut = 0; cut <= line.length; cut += 1)
      expect(decode([line.subarray(0, cut), line.subarray(cut)])).toBe(expected);
    expect(decode(bytes(line))).toBe(expected);
  });

  it('keeps UTF-8 output, chunk by chunk, exactly as Node decodes it', () => {
    const text = Buffer.from('ascii é ñ 日本語テスト「」 ｱｲｳ 한국어 😀 \u001b[31m赤\u001b[0m\r\n');
    for (let size = 1; size < 9; size += 1) {
      const decoder = createCommandOutputDecoder('shift_jis');
      const node = new StringDecoder('utf8');
      for (let at = 0; at < text.length; at += size) {
        const chunk = text.subarray(at, at + size);
        expect(decoder.write(chunk)).toBe(node.write(chunk));
      }
      expect(decoder.end()).toBe(node.end());
    }
  });

  it('reads both encodings on one line and side by side', () => {
    const japanese = Buffer.from('日本語');
    const console = Buffer.from('93fa967b8cea', 'hex');
    expect(decode([Buffer.concat([japanese, Buffer.from(' '), console])])).toBe('日本語 日本語');
    expect(decode([Buffer.concat([japanese, console])])).toBe('日本語日本語');
    expect(decode([Buffer.concat([console, Buffer.from('\n'), japanese])])).toBe('日本語\n日本語');
  });

  it('leaves binary and UTF-16 output with the UTF-8 decoder', () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d4948445200ff82a093fa', 'hex');
    const utf16 = Buffer.from('日本 text', 'utf16le');
    for (const data of [png, utf16]) expect(decode([data])).toBe(data.toString('utf8'));
    // The NUL arrives after a held byte.
    expect(decode([Buffer.from([0x82]), Buffer.from([0x00, 0x93])])).toBe('\ufffd\0\ufffd');
  });

  it('marks bytes that belong to neither encoding and an unfinished end', () => {
    expect(decode([Buffer.from([0x61, 0xff, 0x62])])).toBe('a\ufffdb');
    expect(decode([Buffer.from([0x61, 0x82])])).toBe('a\ufffd');
    expect(decode([Buffer.from('日本').subarray(0, 5)])).toBe('日\ufffd');
  });

  it('gives the redactor text in which a secret beside code page text is still found', () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const data = Buffer.concat([cp932, Buffer.from(` ${secret} `), cp932]);
    const decoder = createCommandOutputDecoder('shift_jis');
    const redactor = createStreamingSecretRedactor();
    const text =
      bytes(data)
        .map((chunk) => redactor.write(decoder.write(chunk)))
        .join('') +
      redactor.write(decoder.end()) +
      redactor.end();
    expect(text).not.toContain(secret);
    expect(text).toContain(cp932Text);
  });

  it('keeps the first letter of a secret after a cut-off UTF-8 character', () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const data = Buffer.concat([Buffer.from([0xe6]), Buffer.from(secret)]);
    for (const chunks of [[data], bytes(data)]) expect(decode(chunks)).toBe(`\ufffd${secret}`);
  });

  it('hides every secret after a cut-off character, whatever came before it', () => {
    const value = 'a1B2c3D4e5F6g7H8';
    const secrets = [
      `password=${value}`,
      `DB_PASSWORD: ${value}`,
      `secret=${value} token=second-${value}`,
      `p\u001b[0massword=${value}`,
      `p\u001b[${'0;'.repeat(700)}0massword=${value}`,
      `p\u001b[0\n0massword=${value}`,
      `p\u001b]0;${'title '.repeat(300)}\u0007assword=${value}`,
      `p\u0007assword=${value}`,
      `p\u202eassword=${value}`,
      `s3://user:${value}@host/`,
      `ghp_${value}${value}`,
      `sk-ant-${value}`,
      `AKIA${'ABCD1234'.repeat(2)}`,
      `Bearer ${value}`,
      `eyJ${value}.${value.repeat(60)}.${value}`,
      `login me password ${value}`,
    ];
    const before = [
      cp932,
      Buffer.from('日本'),
      Buffer.from('あ'),
      Buffer.from('ascii'),
      Buffer.of(),
    ];
    // Cut UTF-8 (one, two and three bytes) and cut code page characters.
    const cuts = ['e6', 'e697', 'f09f98', 'c3', '95', '95e697'];
    for (const encoding of ['shift_jis', 'gbk', 'big5', 'euc-kr'])
      for (const secret of secrets)
        for (const start of before)
          for (const cut of cuts) {
            const head = Buffer.concat([start, Buffer.from(cut, 'hex')]);
            const data = Buffer.concat([head, Buffer.from(`${secret}\nnext\n`)]);
            const near = [0, 1, 2, 3, 9].map((extra) => head.length + extra);
            const splits = near.map((at) => [data.subarray(0, at), data.subarray(at)]);
            for (const chunks of [[data], ...splits, bytes(data)]) {
              const decoder = createCommandOutputDecoder(encoding);
              const redactor = createStreamingSecretRedactor();
              const sanitizer = sanitizeTerminalOutput.createStream();
              const text =
                chunks
                  .map((chunk) => redactor.write(sanitizer.write(decoder.write(chunk))))
                  .join('') +
                redactor.write(sanitizer.write(decoder.end()) + sanitizer.end()) +
                redactor.end();
              expect(text, `${encoding} ${cut} ${secret}`).toContain('[REDACTED');
              expect(text).not.toContain(value);
              expect(text).not.toContain('ABCD1234');
            }
          }
  });

  it('keeps code page characters whose second byte is an ASCII letter', () => {
    // 表table 予password 行spassword=1234 (the letter belongs to the character)
    const line = Buffer.concat([
      Buffer.from('955c', 'hex'),
      Buffer.from('table '),
      Buffer.from('975c', 'hex'),
      Buffer.from('password '),
      Buffer.from('8d73', 'hex'),
      Buffer.from('password=1234\n'),
    ]);
    for (const chunks of [[line], bytes(line)])
      expect(decode(chunks)).toBe('表table 予password 行password=1234\n');
  });

  it('keeps such a character before a color, an address and more code page text', () => {
    const kou = Buffer.from('8d73', 'hex'); // 行
    for (const [after, shown] of [
      [Buffer.from('\u001b[0m\n'), '\u001b[0m\n'],
      [Buffer.from('https://example.com/\n'), 'https://example.com/\n'],
      [Buffer.from('s3://bucket/\n'), 's3://bucket/\n'],
      [cp932, cp932Text],
      [Buffer.from(' '), ' '],
      [Buffer.of(), ''],
    ] as const) {
      const data = Buffer.concat([kou, after]);
      for (const chunks of [[data], bytes(data)]) expect(decode(chunks)).toContain(`行${shown}`);
    }
  });

  it('hides a secret after any number of such characters, in either reading', () => {
    const value = 'a1B2c3D4e5F6g7H8';
    const many = Buffer.from('977070'.repeat(1_000), 'hex');
    // 行password=… (a whole character) and a character cut before `password=…`.
    for (const lead of ['8d73', '97', 'e6'])
      for (const separator of ['', '\n']) {
        const data = Buffer.concat([
          many,
          Buffer.from(separator + ' '),
          Buffer.from(lead, 'hex'),
          Buffer.from(`password=${value}\n`),
        ]);
        const redactor = createStreamingSecretRedactor();
        const text = redactor.write(decode([data])) + redactor.end();
        expect(text).toContain('password=[REDACTED]');
        expect(text).not.toContain(value);
      }
  });

  it('stays fast on output made of such characters', () => {
    const data = Buffer.from('977070'.repeat(40_000), 'hex');
    const started = performance.now();
    decode([data]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('is the plain UTF-8 decoder without a known code page', () => {
    expect(createCommandOutputDecoder(undefined)).toBeInstanceOf(StringDecoder);
    expect(createCommandOutputDecoder('no-such-encoding')).toBeInstanceOf(StringDecoder);
    expect(legacyEncodingForCodePage('932')).toBe('shift_jis');
    expect(legacyEncodingForCodePage('1252')).toBe('windows-1252');
    expect(legacyEncodingForCodePage('65001')).toBeUndefined();
    expect(legacyEncodingForCodePage('437')).toBeUndefined();
  });

  it.runIf(process.platform !== 'win32')('uses no code page outside Windows', async () => {
    expect(await windowsConsoleEncoding()).toBeUndefined();
  });
});
