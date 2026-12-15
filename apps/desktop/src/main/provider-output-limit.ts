import type { CanonicalProviderEvent } from '@sprint-coder/contracts';
import {
  PROVIDER_CONTEXT_LIMIT_CODE,
  providerContextLimitMessage,
  type ProviderContextLimit,
} from './provider-context-limit';

/** The context-overflow message when the server stated no counts (issue #1639). */
export const PROVIDER_INPUT_LIMIT_MESSAGE = providerContextLimitMessage(undefined);
export const PROVIDER_OUTPUT_LIMIT_MESSAGE =
  '出力トークン上限のため回答が途中で終了しました。出力範囲を絞って再試行してください。';
export const PROVIDER_EMPTY_RESPONSE_MESSAGE =
  'AIから空の応答が返されました。別のモデルを選ぶか、もう一度お試しください。';

export const GEMINI_PROMPT_BLOCKED_MESSAGE =
  'Gemini が入力を受け付けませんでした。依頼の内容を変更してください。';
export const GEMINI_RESPONSE_FILTERED_MESSAGE =
  'Gemini のフィルターにより回答の生成が停止しました。';

export function providerFailureMessage(
  code: string | null,
  contextLimit?: ProviderContextLimit,
): string | undefined {
  switch (code) {
    case PROVIDER_CONTEXT_LIMIT_CODE:
      return providerContextLimitMessage(contextLimit);
    case 'output_token_limit':
      return PROVIDER_OUTPUT_LIMIT_MESSAGE;
    case 'empty_response':
      return PROVIDER_EMPTY_RESPONSE_MESSAGE;
    case 'gemini_prompt_blocked':
      return GEMINI_PROMPT_BLOCKED_MESSAGE;
    case 'gemini_response_filtered':
      return GEMINI_RESPONSE_FILTERED_MESSAGE;
    default:
      return undefined;
  }
}

export function providerCompletionEvent(
  stopReason: string | null,
): Extract<CanonicalProviderEvent, { type: 'completed' | 'error' }> {
  if (stopReason === 'max_tokens' || stopReason === 'length' || stopReason === 'MAX_TOKENS')
    return {
      type: 'error',
      error: {
        category: 'invalid_request',
        message: PROVIDER_OUTPUT_LIMIT_MESSAGE,
        retryable: false,
        retryAfterMs: null,
        providerCode: 'output_token_limit',
      },
    };
  return { type: 'completed', stopReason };
}
