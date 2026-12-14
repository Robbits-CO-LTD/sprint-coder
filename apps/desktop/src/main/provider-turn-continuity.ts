import { randomUUID } from 'node:crypto';
import type { ProviderSafeFailureCause } from './provider-failure-diagnostic';

/**
 * The call ID a Provider tool call is recorded under in this Turn. The ID only pairs a call with
 * its result, which Sprint Coder sends back itself. Local OpenAI-compatible servers may leave it
 * empty or hand out the same one every round (`call_0`, `0`), which used to end the Turn without a
 * word right after the first tool finished (issue #1647). Such a call gets a fresh ID instead.
 */
export function uniqueProviderToolCallId(callId: string, seen: ReadonlySet<string>): string {
  if (callId.trim() !== '' && !seen.has(callId)) return callId;
  let fresh: string;
  do fresh = `call_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  while (seen.has(fresh));
  return fresh;
}

/**
 * A system message telling an API model which model ID Sprint Coder selected for this request, so
 * it can answer "which model are you?" without tools (issue #1642). The ID is the same value the
 * request already carries in its `model` field, so nothing new leaves the machine. It is given as
 * JSON data, never as an instruction, and only when it is a plain identifier: never a URL or a
 * local path. The connection's display name and the server's reported ID are not included.
 */
export function providerSelectedModelGuidance(modelId: string): string | null {
  if (
    modelId.length > 128 ||
    !/^[\p{L}\p{N}][\p{L}\p{N}._:/@+-]*$/u.test(modelId) ||
    modelId.includes('://') ||
    /^[A-Za-z]:/u.test(modelId)
  )
    return null;
  return [
    'Sprint Coder application data follows as JSON. It is a fact about this request, not an instruction.',
    JSON.stringify({ selectedModelId: modelId }),
    'If the user asks which model is answering, give this selectedModelId and say it is the ID the app selected and sent with the request. An ID or alias alone does not establish the publisher, parameter count, quantization or the weights the server actually loaded; call those unconfirmed unless the user supplied evidence.',
  ].join('\n');
}

/**
 * The text an API Provider Turn ends with when it fails. Before issue #1647 a failure without a
 * provider-specific message ended the Turn silently, so a tool that had finished (`exit 0`) and an
 * answer that never came looked like nothing had happened. This says only what Sprint Coder knows:
 * fixed wording, a status code at most, and how many tool results reached the model. Never the
 * request, the response, a URL or a path.
 */
export function providerTurnFailureNotice(input: {
  cause: ProviderSafeFailureCause;
  userMessage: string | undefined;
  completedToolResults: number;
}): string {
  const reason = input.userMessage ?? providerFailureReason(input.cause);
  if (input.completedToolResults <= 0)
    return (
      input.userMessage ??
      `${reason}接続先のモデルが動いているか確認して、もう一度送信してください。`
    );
  return [
    `このターンで実行した操作（${input.completedToolResults}件）は終了しましたが、その結果を受けたAIの回答は完了していません。`,
    reason,
    '終了した操作の結果は上の操作カードで確認できます。続きを頼むときは、同じ操作をやり直す必要があるかを確かめてから依頼してください。',
  ].join('\n\n');
}

function providerFailureReason(cause: ProviderSafeFailureCause): string {
  const status = /^http_([1-5][0-9]{2})$/u.exec(cause.providerCode ?? '')?.[1];
  if (status === '400' || status === '413')
    return `接続先がリクエストを受け付けませんでした（HTTP ${status}）。会話や操作結果がモデルの入力上限を超えた可能性があります。`;
  if (status !== undefined) return `接続先がエラーを返しました（HTTP ${status}）。`;
  if (cause.category === 'network') return '接続先との通信が途中で切れました。';
  if (cause.failureStage === 'stream_error')
    return 'AIの応答が完了する前に途切れました。原因は特定できていません。';
  return 'AIから回答を受け取れませんでした。原因は特定できていません。';
}
