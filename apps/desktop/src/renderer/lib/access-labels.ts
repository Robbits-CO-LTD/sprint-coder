import type { AccessPreset, CommandSandboxCapability } from '../types/sprint-coder';

// Access is enforced by Main's common ManagedCodingHarness, independently of which Runtime chose
// the tool. CLI-native File/Shell tools are disabled; unsupported command sandboxes fail closed by
// omitting exec_command from the sealed catalog.

export const ACCESS_PRESET_LABEL: Record<AccessPreset, string> = {
  ask: '確認する',
  auto: '自動モード',
  full: 'フル',
};

export type AccessEnforcement = 'os-sandbox' | 'command-unavailable';

export const NO_WORKSPACE_ACCESS = 'ファイルの編集やコマンドの実行には作業フォルダーが必要です。';

export function accessEnforcement(capability: CommandSandboxCapability | null): AccessEnforcement {
  return capability?.available === true ? 'os-sandbox' : 'command-unavailable';
}

export function accessDescription(
  preset: AccessPreset,
  capability: CommandSandboxCapability | null,
  hasWorkspace = true,
): string {
  if (!hasWorkspace) return NO_WORKSPACE_ACCESS;
  const sandbox = commandSandboxDescription(capability, preset);
  if (preset === 'ask')
    return `作業フォルダー内のファイルの読み取り・一覧も含め、許可ルールにない操作は実行前に確認します（「タスク中許可」を選ぶと、このタスクでは同じ操作を確認なしで続けます）。 ${sandbox}`;
  if (preset === 'full')
    return `作業フォルダー内のファイルの読み書きや、使えるコマンドは都度確認なしで実行します。 ${sandbox}`;
  return `禁止ルールを優先し、作業フォルダー内のファイルの読み取り・作成・編集は確認なしで行います。 ${sandbox}`;
}

export function commandSandboxDescription(
  capability: CommandSandboxCapability | null,
  preset?: AccessPreset,
): string {
  if (capability?.available) {
    if (preset === 'full')
      return 'コマンドは確認なしでサンドボックスの外で実行します。作業フォルダーの外も含め、あなたが読み書きできるすべてのファイルにアクセスし、外部と通信できます。';
    if (capability.backend.startsWith('linux'))
      return '許可されていないコマンドは実行前に確認します。サンドボックス内では外部と通信できません。外で実行するときは別途許可が必要です。';
    const approval =
      preset === 'auto'
        ? 'コマンドはサンドボックス内で確認なしで実行します。'
        : '許可されていないコマンドは実行前に確認し、通常はサンドボックス内で実行します。';
    const scope =
      capability.backend === 'windows-appcontainer'
        ? '作業フォルダーへの書き込みとネットワーク通信ができます。Windows の制限で使えない機能があります。'
        : '作業フォルダー、一時フォルダー、パッケージのキャッシュに書き込めます。ネットワーク通信やローカルサーバーの起動もできます。';
    // Under Auto a command outside the sandbox is reviewed by the AI (command-review.ts).
    const outside =
      preset === 'auto'
        ? 'サンドボックスの外での実行は、AI があなたの依頼と照らして判断します。頼まれていない公開や送信はしません。頼まれた操作でも、取り消せないものと、お金・認証情報に関わるものは、あなたに確認します。'
        : 'サンドボックスの外で実行するときは許可を求めます。';
    return approval + scope + '保護された認証情報は読めません。' + outside;
  }
  if (capability === null || capability.reason === 'not_probed')
    return '安全に実行できるか確認が済んでいないため、コマンドは使えません。';
  if (capability.reason === 'unsupported_platform')
    return 'このOSでは、コマンドの実行に対応していません。';
  return '安全に実行できることを確認できなかったため、コマンドは使えません。';
}

export function accessToolLabel(name: string): string {
  if (name === 'read_external_file') return 'Project外のファイルを読む';
  if (name === 'list_external_directory') return 'Project外のフォルダーを一覧表示';
  return name;
}
