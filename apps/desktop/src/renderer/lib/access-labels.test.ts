import { describe, expect, it } from 'vitest';
import {
  accessDescription,
  accessEnforcement,
  commandSandboxDescription,
  accessToolLabel,
} from './access-labels';

describe('managed access labels', () => {
  it('labels external read tools in Japanese and preserves other names', () => {
    expect(accessToolLabel('read_external_file')).toBe('Project外のファイルを読む');
    expect(accessToolLabel('list_external_directory')).toBe('Project外のフォルダーを一覧表示');
    expect(accessToolLabel('read_file')).toBe('read_file');
  });
  it('uses a plain command availability message', () => {
    const capability = {
      available: true,
      backend: 'macos-seatbelt',
      reason: null,
      probedAt: '2026-08-18T00:00:00.000Z',
    };
    expect(accessEnforcement(capability)).toBe('os-sandbox');
    const auto = accessDescription('auto', capability);
    for (const text of [
      'サンドボックス内で確認なし',
      '一時フォルダー',
      'キャッシュ',
      'ネットワーク',
      '認証情報',
      'サンドボックスの外での実行は、AI があなたの依頼と照らして判断します',
      '頼まれていない公開や送信はしません',
      '取り消せないものと、お金・認証情報に関わるものは、あなたに確認します',
    ])
      expect(auto).toContain(text);
    // Outside the sandbox the AI reviews the command under Auto; a card comes only under Ask.
    expect(auto).not.toContain('許可を求めます');
    for (const backend of [capability.backend, 'windows-appcontainer']) {
      const ask = accessDescription('ask', { ...capability, backend });
      expect(ask).toContain('サンドボックスの外で実行するときは許可を求めます');
      expect(ask).not.toContain('AI があなたの依頼');
    }
    expect(accessDescription('ask', capability)).toContain('コマンドは実行前に確認');
    const linux = { ...capability, backend: 'linux-bubblewrap-landlock-seccomp' };
    expect(accessDescription('auto', linux)).toContain('外部と通信できません');
    // Linux keeps its card for a command outside the sandbox, under Auto too.
    expect(accessDescription('auto', linux)).toContain('外で実行するときは別途許可が必要です');
    expect(accessDescription('auto', linux)).not.toContain('AI があなたの依頼');
    for (const backend of [capability.backend, 'windows-appcontainer', linux.backend]) {
      const full = commandSandboxDescription({ ...capability, backend }, 'full');
      expect(full).toContain('確認なしでサンドボックスの外');
      expect(full).toContain('作業フォルダーの外');
    }
  });

  it('describes Auto as running Workspace file operations without asking', () => {
    const description = accessDescription('auto', null);
    expect(description).toContain(
      '作業フォルダー内のファイルの読み取り・作成・編集は確認なしで行います',
    );
    expect(description).toContain('コマンドは使えません');
    expect(description).not.toContain('審査');
  });

  it('describes Ask as confirming Workspace reads too (issue #842)', () => {
    // allowRules is empty under Ask, so read_file / list_workspace also wait on an approval card.
    const description = accessDescription('ask', null);
    expect(description).toContain('作業フォルダー内のファイルの読み取り・一覧も含め');
    expect(description).toContain('許可ルールにない操作は実行前に確認します');
    // The card offers 「タスク中許可」 (allow_task), after which the same operation runs without one.
    expect(description).toContain(
      '「タスク中許可」を選ぶと、このタスクでは同じ操作を確認なしで続けます',
    );
    expect(description).not.toContain('1回ごと');
    expect(description).not.toContain('読み取りは共通Harnessで実行し');
  });

  it('reports fail-closed command removal in plain language', () => {
    const capability = {
      available: false,
      backend: 'linux-bubblewrap-landlock-seccomp',
      reason: 'bubblewrap_probe_failed',
      probedAt: '2026-08-18T00:00:00.000Z',
    };
    expect(accessEnforcement(capability)).toBe('command-unavailable');
    expect(commandSandboxDescription(capability)).toBe(
      '安全に実行できることを確認できなかったため、コマンドは使えません。',
    );
  });
});
