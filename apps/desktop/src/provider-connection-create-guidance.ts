const guidance = {
  PROVIDER_CONSENT_EXPIRED:
    '確認画面の操作期限（2分）が切れました。接続先を確認し、もう一度追加して許可してください。承認すると、この接続先への許可が保存されます。',
  USER_CANCELED: '接続先の許可をキャンセルしました。',
  INVALID_REQUEST: '接続先のURLを確認してください。',
} as const;

export function providerConnectionCreateGuidance(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;

  const { code, retryable, userMessage } = error as {
    code?: unknown;
    retryable?: unknown;
    userMessage?: unknown;
  };
  if (retryable !== false) return undefined;

  switch (code) {
    case 'PROVIDER_CONSENT_EXPIRED':
    case 'USER_CANCELED':
    case 'INVALID_REQUEST':
      return userMessage === guidance[code] ? guidance[code] : undefined;
    default:
      return undefined;
  }
}
