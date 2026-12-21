export const FULL_ACCESS_CONFIRMATION_TIMEOUT_MS = 120_000;

/** The detail of the native full-access dialog. It names the OS file manager (Finder on macOS). */
export function fullAccessConfirmationDetail(platform: NodeJS.Platform): string {
  const fileManager =
    platform === 'darwin'
      ? 'Finder'
      : platform === 'win32'
        ? 'エクスプローラー'
        : 'ファイル管理アプリ';
  return `コマンドは確認なしでサンドボックスの外で実行します。作業フォルダーの外も含め、あなたが読み書きできるすべてのファイルや認証情報にアクセスし、外部と通信できます。デスクトップ操作（ほかのアプリの窓を読む・押す・入力する、アプリの起動。ログイン済みのブラウザーやメールのアプリも含む）を、確認なしで実行します。窓や画面の画像を撮る操作も含み、撮った画像はこのタスクの AI（接続先のサービス）に送ります。GitHubからSkillを入れるようチャットで頼んだ場合は、用途で指定すると候補の名前と説明を選択中のモデルに渡して比較し、選んだSkillを原文のまま取得して追加の確認なしで登録します。保護された場所（.codex など）のファイル操作、プロジェクトメモリの記録、Skillのインストール、GitHubへの投稿・プッシュ、画面画像の外部送信も追加の確認なしで行います。禁止ルールは引き続き適用されますが、デスクトップ操作が開いている窓（端末、${fileManager}、パスワード管理のアプリ、ブラウザーなど）を読んだり入力したりすることは止めません。`;
}

export class FullAccessConfirmation {
  private readonly controllers = new Set<AbortController>();
  private disposed = false;

  async confirm(show: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
    if (this.disposed) return false;
    const controller = new AbortController();
    this.controllers.add(controller);
    let cancel = (): void => undefined;
    const canceled = new Promise<false>((resolve) => {
      cancel = () => resolve(false);
      controller.signal.addEventListener('abort', cancel, { once: true });
    });
    const timer = setTimeout(() => controller.abort(), FULL_ACCESS_CONFIRMATION_TIMEOUT_MS);
    try {
      // Abort closes the native dialog. Settle independently as well: a delayed native reply
      // must neither hold the Task mailbox nor authorize a change after cancellation.
      const approved = await Promise.race([show(controller.signal), canceled]);
      return !controller.signal.aborted && approved;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', cancel);
      this.controllers.delete(controller);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.controllers) controller.abort();
  }
}
