export function externalCliFailureDetail(code: string | null): string | undefined {
  switch (code) {
    case 'request_timeout':
      return 'CLIが制限時間内に応答しませんでした。接続状態と直前の操作結果を確認し、必要な作業だけをもう一度依頼してください。';
    case 'incomplete_response':
      return 'CLIの回答が途中で終わりました。直前の操作結果を確認し、残りだけを短く依頼してください。';
    case 'images_unsupported':
      return 'この接続は画像入力に対応していません。';
    case 'image_capability_unconfirmed':
      return 'CLIから画像入力の対応状況を確認できませんでした。画像添付の対応を再確認してください。';
    case 'free_limit':
      return 'OpenCode の無料利用上限に達しました。別の無料モデルを選ぶか、上限が回復してから再試行してください。';
    case 'model_not_available':
    case 'model_not_confirmed':
      return 'CLI で選択モデルを確認できませんでした。';
    case 'unexpected_native_tool':
      return 'CLI 独自のツールを使用したため、処理を停止しました。';
    default:
      return undefined;
  }
}
