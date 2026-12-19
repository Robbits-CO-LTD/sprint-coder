import { randomUUID } from 'node:crypto';
import { providerFailureMessage } from './provider-output-limit';
import type { ProviderSafeFailureCause } from './provider-failure-diagnostic';

export function uniqueProviderToolCallId(callId: string, seen: ReadonlySet<string>): string {
  if (callId.trim() !== '' && !seen.has(callId)) return callId;
  let fresh: string;
  do fresh = `call_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  while (seen.has(fresh));
  return fresh;
}

export function providerTurnFailureNotice(input: {
  cause: ProviderSafeFailureCause;
  userMessage: string | undefined;
  completedToolResults: number;
}): string | undefined {
  if (input.completedToolResults <= 0) return input.userMessage;

  const reason = input.userMessage ?? safeFailureReason(input.cause);
  return [
    `このターンで実行した操作（${input.completedToolResults}件）は終了しましたが、結果を受けたAIの回答は完了していません。`,
    reason,
    '終了した操作の結果は上の操作カードで確認できます。続きを頼むときは、同じ操作をやり直す必要があるかを確かめてから依頼してください。',
  ].join('\n\n');
}

function safeFailureReason(cause: ProviderSafeFailureCause): string {
  const knownMessage = providerFailureMessage(cause.providerCode);
  if (knownMessage !== undefined) return knownMessage;

  const status = /^http_([1-5][0-9]{2})$/u.exec(cause.providerCode ?? '')?.[1];
  if (status !== undefined) return `接続先がエラーを返しました（HTTP ${status}）。`;
  if (cause.category === 'network') return '接続先との通信が途中で切れました。';
  if (cause.failureStage === 'stream_error')
    return 'AIの応答が完了する前に途切れました。原因は特定できていません。';
  return 'AIから回答を受け取れませんでした。原因は特定できていません。';
}
