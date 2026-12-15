/** 課金用のモデル名補完やトークン数の代替を行う前に、単一の応答フレームを照合する。 */
export function readChatInputMeasurement(frame: Record<string, unknown>, requestedModel: string) {
  const modelMatches = requestedModel.trim().length > 0 && frame.model === requestedModel;
  const usage = frame.usage;
  const input =
    usage && typeof usage === 'object' && 'prompt_tokens' in usage ? usage.prompt_tokens : null;
  const limit =
    usage && typeof usage === 'object' && 'effective_context_limit' in usage
      ? usage.effective_context_limit
      : null;
  const inputTokens =
    typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 ? input : null;
  const effectiveLimit =
    modelMatches &&
    inputTokens !== null &&
    typeof limit === 'number' &&
    Number.isSafeInteger(limit) &&
    limit > 0
      ? limit
      : null;
  return { inputTokens, modelMatches, effectiveLimit };
}
