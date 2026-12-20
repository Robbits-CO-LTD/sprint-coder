import { describe, expect, it } from 'vitest';
import { providerConnectionCreateGuidance } from './provider-connection-create-guidance';

describe('providerConnectionCreateGuidance', () => {
  const expired = {
    code: 'PROVIDER_CONSENT_EXPIRED',
    userMessage:
      '確認画面の操作期限（2分）が切れました。接続先を確認し、もう一度追加して許可してください。承認すると、この接続先への許可が保存されます。',
    retryable: false,
  };

  it.each([
    expired,
    { code: 'USER_CANCELED', userMessage: '接続先の許可をキャンセルしました。', retryable: false },
    { code: 'INVALID_REQUEST', userMessage: '接続先のURLを確認してください。', retryable: false },
  ])('selects the fixed guidance for $code', (error) => {
    expect(providerConnectionCreateGuidance(error)).toBe(error.userMessage);
  });

  it.each([
    { ...expired, retryable: true },
    { ...expired, retryable: undefined },
    { ...expired, code: 'INTERNAL_ERROR' },
    { ...expired, code: 'USER_CANCELED' },
    { ...expired, code: '__proto__' },
    { ...expired, userMessage: `${expired.userMessage} — extra detail` },
    { code: 'INVALID_REQUEST', userMessage: '入力内容を確認してください。', retryable: false },
    Object.assign(new Error(expired.userMessage), { code: expired.code }),
    expired.userMessage,
    null,
  ])('leaves other errors to the existing fallback (%j)', (error) => {
    expect(providerConnectionCreateGuidance(error)).toBeUndefined();
  });
});
