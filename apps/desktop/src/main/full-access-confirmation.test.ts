import { describe, expect, it } from 'vitest';
import { fullAccessConfirmationDetail } from './full-access-confirmation';

describe('fullAccessConfirmationDetail', () => {
  it.each([
    ['darwin', 'Finder'],
    ['win32', 'エクスプローラー'],
    ['linux', 'ファイル管理アプリ'],
  ] as const)('explains unsandboxed execution and existing risks on %s', (platform, name) => {
    const detail = fullAccessConfirmationDetail(platform);
    for (const text of [
      name,
      '確認なしでサンドボックスの外',
      '作業フォルダーの外',
      '認証情報',
      'デスクトップ操作',
      'パスワード管理',
      '画面画像の外部送信',
      'GitHubへの投稿・プッシュ',
      'プロジェクトメモリ',
      'Skillのインストール',
    ])
      expect(detail).toContain(text);
  });
});
