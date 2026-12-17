import { isUint8Array } from 'node:util/types';

const MAX_BYTES = 65_536;
const MAX_RESULTS = 5;

type Candidate = { title: string; originalUrl: string; href: string; snippet: string };
type SearchResult =
  | { kind: 'failed'; reason: 'timeout' | 'size' | 'format' | 'status' }
  | { kind: 'empty' }
  | { kind: 'candidates'; candidates: Candidate[] };

function validText(value: string, max: number): boolean {
  return !/[\p{Cc}\p{Cs}]/u.test(value) && Array.from(value).length <= max;
}

export function encodeWebSearchQuery(q: string): Uint8Array | null {
  if (
    typeof q !== 'string' ||
    !q ||
    q.length > 512 ||
    q.trim() !== q ||
    !validText(q, 256) ||
    Buffer.byteLength(q) > 768
  )
    return null;
  const body = new TextEncoder().encode(JSON.stringify({ q }));
  return body.byteLength <= 1024 ? body : null;
}

// Syntax and duplicate identity only. This does not establish public reachability or permission.
function candidateHref(raw: string): string | null {
  if (
    Buffer.byteLength(raw) > 2048 ||
    /[\s\p{Cc}\p{Cs}\\?#]|%(?![\da-fA-F]{2})/u.test(raw) ||
    !/^https:\/\/(?:\[[^\]]+\]|[^:/@[\]]+)(?::443)?(?:\/|$)/i.test(raw) ||
    raw.split('/').some((part) => /^(?:\.|%2[eE]){1,2}$/.test(part))
  )
    return null;
  const url = new URL(raw);
  if (
    url.protocol !== 'https:' ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    Buffer.byteLength(url.href) > 2048
  )
    return null;
  return url.href;
}

// Only an array of flat, three-string records is legal. Decode each JSON string token
// separately so escaped duplicate names are still visible before object construction.
function parseCandidates(text: string): SearchResult {
  let offset = 0;
  function skipWhitespace() {
    while (offset < text.length && /[ \t\r\n]/.test(text.charAt(offset))) offset++;
  }
  function take(token: string) {
    skipWhitespace();
    if (!text.startsWith(token, offset)) return false;
    offset += token.length;
    return true;
  }
  function required(token: string) {
    if (!take(token)) throw new SyntaxError();
  }
  function readString(): string {
    required('"');
    const start = offset - 1;
    while (offset < text.length) {
      const char = text.charAt(offset++);
      if (char === '"') return JSON.parse(text.slice(start, offset)) as string;
      if (char === '\\') offset++;
    }
    throw new SyntaxError();
  }

  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  required('[');
  if (!take(']')) {
    do {
      if (candidates.length === MAX_RESULTS) return { kind: 'failed', reason: 'size' };
      required('{');
      const fields = new Map<string, string>();
      for (let i = 0; i < 3; i++) {
        if (i) required(',');
        const key = readString();
        if (fields.has(key)) throw new SyntaxError();
        required(':');
        fields.set(key, readString());
      }
      required('}');
      const title = fields.get('title');
      const snippet = fields.get('snippet');
      const originalUrl = fields.get('url');
      if (
        !title?.trim() ||
        !validText(title, 160) ||
        snippet === undefined ||
        !validText(snippet, 500) ||
        !originalUrl
      )
        throw new SyntaxError();
      const href = candidateHref(originalUrl);
      if (!href || seen.has(href)) throw new SyntaxError();
      seen.add(href);
      candidates.push({ title, originalUrl, href, snippet });
    } while (take(','));
    required(']');
  }
  skipWhitespace();
  if (offset !== text.length) throw new SyntaxError();
  return candidates.length ? { kind: 'candidates', candidates } : { kind: 'empty' };
}

// Transport must independently enforce the deadline and byte cap while receiving.
export function decodeWebSearchResult(response: unknown): SearchResult {
  try {
    if (typeof response !== 'object' || response === null || Array.isArray(response))
      return { kind: 'failed', reason: 'format' };
    const { status, contentType, contentEncoding, elapsedMs, body } = response as Record<
      string,
      unknown
    >;
    if (
      typeof status !== 'number' ||
      typeof elapsedMs !== 'number' ||
      typeof contentType !== 'string' ||
      (contentEncoding !== undefined && typeof contentEncoding !== 'string') ||
      !isUint8Array(body)
    )
      return { kind: 'failed', reason: 'format' };
    if (status !== 200) return { kind: 'failed', reason: 'status' };
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > 10_000)
      return { kind: 'failed', reason: 'timeout' };
    if (body.byteLength > MAX_BYTES) return { kind: 'failed', reason: 'size' };
    if (
      !/^application\/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?$/i.test(contentType) ||
      (contentEncoding !== undefined && !/^identity$/i.test(contentEncoding))
    )
      return { kind: 'failed', reason: 'format' };
    // Retain a BOM so the JSON grammar rejects it.
    return parseCandidates(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body));
  } catch {
    return { kind: 'failed', reason: 'format' };
  }
}
