// Shared by Main (as the error message) and the renderer (to tell the failures apart), the same way
// provider-storage-guidance.ts works: an IPC error reaches the renderer only as text (issue #1643).

/** The confirmation stayed open past its lifetime. Nothing was saved; a new attempt asks again. */
export const PROVIDER_ENDPOINT_CONSENT_EXPIRED_MESSAGE =
  'Provider endpoint consent expired before it was confirmed';

/** The user chose キャンセル on the confirmation. Nothing was saved. */
export const PROVIDER_ENDPOINT_CONSENT_CANCELED_MESSAGE =
  'Local Provider endpoint consent was canceled';

export const PROVIDER_ENDPOINT_CONSENT_EXPIRED_GUIDANCE =
  '接続先の許可の確認が有効期限（2分）を過ぎたため、接続を追加しませんでした。接続先が正しいことを確認して、もう一度「追加」を押してください。許可の確認画面が新しく開きます。';

export const PROVIDER_ENDPOINT_CONSENT_CANCELED_GUIDANCE =
  '接続先の許可をキャンセルしたため、接続を追加しませんでした。';
