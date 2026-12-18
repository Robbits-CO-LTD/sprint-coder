import { describe, expect, it } from 'vitest';
import { decodeWebSearchResult, encodeWebSearchQuery } from './provider-web-search-contract';

const host = 'https://example.invalid';
const item = { title: 'Example', url: host + '/a', snippet: '1 GB' };
const envelope = { status: 200, contentType: 'application/json', elapsedMs: 10_000 };
function decode(text: string) {
  return decodeWebSearchResult({ ...envelope, body: Buffer.from(text) });
}
function single(change: Partial<typeof item>) {
  return decode(JSON.stringify([{ ...item, ...change }]));
}

describe('search query bytes', () => {
  it.each(['a', '雪'.repeat(256), '😀'.repeat(192), 'e\u0301 "sample" \\'])(
    'preserves the public text in a single field %#',
    (q) => {
      expect(encodeWebSearchQuery(q)).toEqual(new TextEncoder().encode(JSON.stringify({ q })));
    },
  );
  it.each([
    '',
    ' ',
    ' q',
    'q ',
    'a\nb',
    '\u0080',
    '\ud800',
    'a'.repeat(257),
    '😀'.repeat(192) + 'a',
  ])('rejects invalid or overlong text %#', (q) => expect(encodeWebSearchQuery(q)).toBeNull());
});

describe('bounded search response', () => {
  const empty = { ...envelope, body: new Uint8Array([91, 93]) };
  it.each([
    { name: 'missing body', value: envelope },
    { name: 'null body', value: { ...empty, body: null } },
    { name: 'other view', value: { ...empty, body: new DataView(empty.body.buffer) } },
    { name: 'content type array', value: { ...empty, contentType: ['application/json'] } },
    { name: 'encoding array', value: { ...empty, contentEncoding: ['identity'] } },
    { name: 'null envelope', value: null },
    { name: 'undefined envelope', value: undefined },
    { name: 'array envelope', value: Object.assign([], empty) },
    { name: 'string status', value: { ...empty, status: '200' } },
    { name: 'string duration', value: { ...empty, elapsedMs: '1' } },
  ])('returns a fixed failure for $name', ({ value }) => {
    expect(decodeWebSearchResult(value)).toEqual({ kind: 'failed', reason: 'format' });
  });

  it('keeps valid byte arrays distinct from invalid JSON and oversized bodies', () => {
    expect(decodeWebSearchResult(empty)).toEqual({ kind: 'empty' });
    expect(decode('')).toEqual({ kind: 'failed', reason: 'format' });
    expect(decode(' '.repeat(65537))).toEqual({ kind: 'failed', reason: 'size' });
  });

  it('distinguishes an empty result from a failed or oversized response', () => {
    expect(decode('[]'.padEnd(65536))).toEqual({ kind: 'empty' });
    expect(decode('[]'.padEnd(65537))).toEqual({ kind: 'failed', reason: 'size' });
    const five = Array.from({ length: 5 }, (_, i) => ({ ...item, url: host + '/' + i }));
    expect(decode(JSON.stringify(five)).kind).toBe('candidates');
    expect(decode(JSON.stringify([...five, item]))).toEqual({ kind: 'failed', reason: 'size' });
  });

  it.each([
    { status: 204 },
    { status: 302 },
    { elapsedMs: 10001 },
    { elapsedMs: NaN },
    { elapsedMs: -1 },
    { contentType: 'text/json' },
    { contentType: 'application/json;charset=latin1' },
    { contentEncoding: 'gzip' },
    { body: Buffer.from([91, 0xff, 93]) },
  ])('rejects invalid envelope %#', (change) => {
    expect(decodeWebSearchResult({ ...envelope, body: Buffer.from('[]'), ...change }).kind).toBe(
      'failed',
    );
  });

  it('keeps only candidates, preserving original and normalized URL separately', () => {
    const url = 'https://EXAMPLE.invalid:443/a';
    expect(
      decodeWebSearchResult({
        ...envelope,
        contentType: 'application/json; charset=UTF-8',
        contentEncoding: 'identity',
        body: Buffer.from(JSON.stringify([{ ...item, url }])),
      }),
    ).toEqual({
      kind: 'candidates',
      candidates: [{ title: item.title, originalUrl: url, href: item.url, snippet: item.snippet }],
    });
  });

  it.each([
    '',
    '{}',
    '\ufeff[]',
    '[ ] x',
    '[,]',
    '[{}]',
    '[{"title":"x"}]',
    '[{"title":"x","url":"https://example.invalid","snippet":null}]',
    '[{"title":"x","url":"https://example.invalid","snippet":""},]',
    '[{"title":"x","url":"https://example.invalid","snippet":"","extra":"x"}]',
    '[{"title":"x","url":"https://example.invalid","snippet":"\\ud800"}]',
    '[{"title":"x","url":"https://example.invalid","\\udc00":""}]',
    '[{"title":"x","url":"https://example.invalid","url":"https://example.invalid","snippet":""}]',
    '[{"title":"x","url":"https://example.invalid","\\u0075rl":"https://example.invalid","snippet":""}]',
    '[{"title":"x","\\\\u0075rl":"https://example.invalid","snippet":""}]',
    '[{"title":"x","URL":"https://example.invalid","snippet":""}]',
    '[{"title":"unterminated',
  ])('fails closed on malformed JSON, keys or shape %#', (raw) => {
    expect(decode(raw)).toEqual({ kind: 'failed', reason: 'format' });
  });

  it('decodes keys once, including escapes, without treating string contents as keys', () => {
    const raw =
      '[ { "snippet":"\\"url\\":", "u\\u0072l":"https://example.invalid", "title":"\\ud83d\\ude00" } ]';
    expect(decode(raw)).toEqual({
      kind: 'candidates',
      candidates: [
        {
          title: '😀',
          originalUrl: host,
          href: host + '/',
          snippet: '"url":',
        },
      ],
    });
  });

  it('bounds scalars rather than UTF-16 units and rejects control characters', () => {
    expect(single({ title: '😀'.repeat(160), snippet: '😀'.repeat(500) }).kind).toBe('candidates');
    expect(single({ snippet: '' }).kind).toBe('candidates');
    for (const change of [
      { title: '😀'.repeat(161) },
      { snippet: '😀'.repeat(501) },
      { title: '   ' },
      { snippet: 'a\tb' },
    ])
      expect(single(change).kind).toBe('failed');
  });
});

describe('candidate URL identity, without asserting public reachability', () => {
  it.each([
    [host + '/a', 'https://EXAMPLE.invalid/a'],
    [host + '/a', host + ':443/a'],
    [host + '/a', 'https://EXAMPLE.invalid:443/a'],
    [host, host + '/'],
    [host + '/雪', host + '/%E9%9B%AA'],
  ])('rejects the entire list on equal hrefs %#', (first, second) => {
    expect(
      decode(
        JSON.stringify([
          { ...item, url: first },
          { ...item, title: 'other', url: second },
        ]),
      ),
    ).toEqual({ kind: 'failed', reason: 'format' });
  });

  it('keeps path distinctions', () => {
    for (const paths of [
      ['/a', '/A', '/a/', '/%61'],
      ['/%2F', '/%2f'],
    ])
      expect(
        decode(JSON.stringify(paths.map((path) => ({ ...item, url: host + path })))).kind,
      ).toBe('candidates');
  });

  it.each([
    'http://example.invalid',
    'https:///a',
    'https://@example.invalid',
    'https://a:b@example.invalid',
    host + ':0443/a',
    host + ':/a',
    host + ':444/a',
    host + '/a?',
    host + '/a#',
    host + '/a b',
    host + '/a\\b',
    host + '/%',
    host + '/%2x',
    host + '/./a',
    host + '/x/../a',
    host + '/%2e/a',
    host + '/.%2E/a',
    host + '/%2e%2E/a',
    host + '/a\n',
    host + '/\udc00',
  ])('rejects an invalid original URL %#', (url) => {
    expect(single({ url }).kind).toBe('failed');
  });

  it('limits bytes before and after serialization', () => {
    const url = (host + '/').padEnd(2048, 'a');
    expect(single({ url }).kind).toBe('candidates');
    expect(single({ url: url + 'x' }).kind).toBe('failed');
    expect(single({ url: host + '/' + '雪'.repeat(226) }).kind).toBe('failed');
  });
});
