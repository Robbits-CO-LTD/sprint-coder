/**
 * Recognizes a local OpenAI-compatible server's "the input does not fit the model's context" error
 * (issue #1639). Servers word it differently and many answer 400 or even 500, which Sprint Coder used
 * to read as "this model rejects tools" and silently resend without tools. Only the classification
 * and two counts leave this module: the response body itself is never stored, logged or shown.
 */

export type ProviderContextLimit = Readonly<{
  /** Tokens the server says the request needed, when it says so. */
  inputTokens: number | null;
  /** The context the server says the loaded model has, when it says so. */
  contextWindow: number | null;
}>;

export const PROVIDER_CONTEXT_LIMIT_CODE = 'context_length_exceeded';

/** Bodies are read only this far; a context error is short, and the rest is never needed. */
export const MAX_PROVIDER_ERROR_BODY_BYTES = 16 * 1024;

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context_length_exceeded/iu,
  /exceed_context_size_error/iu,
  /maximum context length/iu,
  /exceeds? (?:the )?(?:available |maximum |model'?s? )?context(?: size| length| window)?/iu,
  /context (?:window|length|size) (?:is |was |has been )?(?:exceeded|overflow)/iu,
  /context (?:length|window) of only \d+/iu,
  /(?:prompt|input|request) (?:is )?too (?:long|large) for (?:the )?(?:model'?s? )?context/iu,
  /\btoo many (?:input |prompt )?tokens\b/iu,
  /\bprompt (?:is )?too long\b/iu,
];

export function classifyProviderContextOverflow(body: string): ProviderContextLimit | null {
  if (!CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(body))) return null;
  const json = parseJsonRecord(body);
  const error = asRecord(json?.['error']) ?? json;
  const inputTokens =
    count(error?.['n_prompt_tokens']) ??
    count(error?.['prompt_tokens']) ??
    firstCount(body, [
      /\((\d{1,9}) in the messages/iu,
      /keep the first (\d{1,9}) tokens/iu,
      /(?:requested|prompt has|input has|input of) (\d{1,9}) tokens/iu,
    ]);
  const contextWindow =
    count(error?.['n_ctx']) ??
    count(error?.['context_length']) ??
    firstCount(body, [
      /maximum context length is (\d{1,9}) tokens/iu,
      /context length of only (\d{1,9}) tokens/iu,
      /context (?:size|window|length) (?:is |of )?(\d{1,9})\b/iu,
      /\bn_ctx\D{1,4}(\d{1,9})\b/iu,
    ]);
  return { inputTokens, contextWindow };
}

/** What the user is told. Counts are shown only when the server stated them. */
export function providerContextLimitMessage(limit: ProviderContextLimit | undefined): string {
  const counts =
    limit?.inputTokens != null && limit.contextWindow != null
      ? `（入力 約${limit.inputTokens.toLocaleString('ja-JP')} / 上限 ${limit.contextWindow.toLocaleString('ja-JP')} tokens）`
      : limit?.contextWindow != null
        ? `（上限 ${limit.contextWindow.toLocaleString('ja-JP')} tokens）`
        : '';
  return [
    `入力がモデルのコンテキスト上限を超えたため、接続先が受け付けませんでした${counts}。`,
    'ツールを外した再送はしていません。会話を新しいタスクで始めるか、依頼や添付を短くするか、接続先のサーバーでモデルのコンテキスト上限を上げてから、もう一度送信してください。',
  ].join('');
}

/** Reads at most `limit` bytes of an error body, then cancels the rest. */
export async function readBoundedErrorBody(
  response: Response,
  limit = MAX_PROVIDER_ERROR_BODY_BYTES,
): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const piece = value.subarray(0, limit - size);
      chunks.push(piece);
      size += piece.byteLength;
    }
  } catch {
    // A body that cannot be read is classified as unknown.
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 1e9
    ? value
    : null;
}

function firstCount(text: string, patterns: readonly RegExp[]): number | null {
  for (const pattern of patterns) {
    const value = Number(pattern.exec(text)?.[1]);
    if (Number.isInteger(value) && value > 0 && value < 1e9) return value;
  }
  return null;
}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
