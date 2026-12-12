/** Largest `message.delta` the Turn event contract accepts (UTF-16 code units). */
export const MESSAGE_DELTA_MAX_LENGTH = 16_384;

/**
 * Splits a Provider's `output_delta` text into pieces the `message.delta` event contract accepts.
 * Empty fragments (for example a Gemini part that carries only a thought signature) are dropped,
 * and an oversized fragment (for example one ACP `agent_message_chunk`) is cut at the contract
 * limit without separating a surrogate pair.
 */
export function splitProviderOutputDelta(text: string): string[] {
  const pieces: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + MESSAGE_DELTA_MAX_LENGTH, text.length);
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    pieces.push(text.slice(offset, end));
    offset = end;
  }
  return pieces;
}
