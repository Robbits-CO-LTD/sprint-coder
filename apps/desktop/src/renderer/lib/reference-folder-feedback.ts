import type { ProjectReferenceFolderPickResult } from '@sprint-coder/contracts';

export function referenceFolderPickMessage(result: ProjectReferenceFolderPickResult): string {
  if (result.canceled) return '参照フォルダーの選択を取り消しました。';
  const messages: string[] = [];
  if (result.added.length > 0)
    messages.push(`参照フォルダーを${result.added.length}件追加しました。`);
  if (result.alreadyRegistered > 0) messages.push(`${result.alreadyRegistered}件は登録済みです。`);
  if (result.skipped > 0)
    messages.push(
      `${result.skipped}件を追加できませんでした。上限やフォルダーの状態を確認してください。`,
    );
  return messages.join(' ') || '参照フォルダーは追加されませんでした。';
}
