import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_ASSISTANT_PREFERENCES } from '@sprint-coder/contracts';
import {
  LegacyBody,
  SETTINGS_SECTIONS,
  SettingsDialog,
  WorkspaceBody,
  availabilityOf,
  cliCompatibilityText,
  integerOptions,
  recoveryText,
  runtimeStatusText,
  samePolicy,
  versionText,
} from './SettingsDialog';

// UI slice A: the settings workspace behind `settingsWorkspaceV2`. What is covered here is what the
// dialog decides on its own — which body it renders for the flag, which nav row a scroll position
// lights up, and the two read-only lines the 詳細 section writes from store state. The controls
// themselves belong to the sections they were reused from and are covered where they live.

const TEAM_POLICY = {
  maxAgentDepth: 4,
  maxConcurrentExecutions: 8,
  allowWorkerDirectMessages: true,
  budgetMode: 'bounded',
} as const;

/** Enough of the preload bridge for `supported` to be true and for the Team/Skill/Provider sections
 * to mount. Every method is a stub that is never awaited: effects do not run under SSR. */
function stubBridge(): void {
  vi.stubGlobal('window', {
    sprintCoder: {
      settings: {
        getRuntime: () => Promise.resolve(),
        getTeamModelResearch: () => Promise.resolve({ researchBeforeHiring: false }),
        setTeamModelResearch: () => Promise.resolve(),
        getTeamConcurrency: () => Promise.resolve({ maxConcurrentExecutions: 50 }),
        setTeamConcurrency: () => Promise.resolve(),
        getTeamModelSelectionGuidance: () => Promise.resolve({ guidance: '' }),
        setTeamModelSelectionGuidance: () => Promise.resolve(),
        getTeamUsageMode: () => Promise.resolve({ mode: 'explicit' }),
        setTeamUsageMode: (input: { mode: string }) => Promise.resolve(input),
        getSprintCoderPrePrompt: () => Promise.resolve({ prompt: '' }),
        setSprintCoderPrePrompt: () => Promise.resolve(),
        getAssistantPreferences: () =>
          Promise.resolve({ configured: false, preferences: DEFAULT_ASSISTANT_PREFERENCES }),
        setAssistantPreferences: (preferences: unknown) =>
          Promise.resolve({ configured: true, preferences }),
        getTeamModelSettings: () =>
          Promise.resolve({
            restriction: { mode: 'all', allowedModels: [] },
            availableModels: [],
          }),
        setTeamModelRestriction: () => Promise.resolve(),
        getDefaultTeamPolicy: () => Promise.resolve(TEAM_POLICY),
        setDefaultTeamPolicy: () => Promise.resolve(),
      },
    },
  });
}

// The two bodies are rendered directly rather than switched through the store: zustand v5 answers
// `useSyncExternalStore`'s server snapshot from `getInitialState`, so a `setState` before an SSR
// render is not visible to it. The flag *wiring* is one ternary in SettingsDialog, and the dialog
// below is rendered through it; what each body renders is what these cases are about.
const workspace = () => renderToStaticMarkup(<WorkspaceBody open supported onClose={() => {}} />);
const legacy = () => renderToStaticMarkup(<LegacyBody open supported onClose={() => {}} />);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('which body the flag selects', () => {
  it('keeps Provider connections in both layouts without the retired model installer', () => {
    stubBridge();
    expect(SETTINGS_SECTIONS.map(({ id }) => id)).toEqual([
      'models',
      'replies',
      'team',
      'skills',
      'appearance',
      'advanced',
    ]);
    for (const html of [workspace(), legacy()]) {
      expect(html).toContain('プロバイダー接続');
      expect(html).not.toContain('settings-local-ai');
      expect(html).not.toContain('settings-nav-local-ai');
      expect(html).not.toContain('Local AI Selector');
      expect(html).not.toContain('端末内のモデル・実行状態');
    }
  });

  it('renders the workspace, with one nav row per section, when the flag is on', () => {
    stubBridge();
    // The store's initial `settingsWorkspaceV2` is true, so the dialog itself is the flag-on case.
    const html = renderToStaticMarkup(<SettingsDialog open onClose={() => {}} />);

    expect(html).toContain('class="settings-dialog settings-dialog-v2"');
    expect(html).toContain('class="settings-workspace"');
    for (const { id, label } of SETTINGS_SECTIONS) {
      expect(html).toContain(`data-testid="settings-nav-${id}"`);
      expect(html).toContain(`>${label}</span>`);
    }
    // Pages stay mounted so form drafts survive navigation, but only the selected category is
    // visible. This is page navigation, not one long settings document.
    expect(html).toContain('data-testid="settings-model"');
    expect(html).toContain('data-testid="settings-effort"');
    expect(html).toContain('data-testid="settings-cli-codex"');
    expect(html).not.toContain('Codexユーザー設定');
    expect(html).not.toContain('ユーザーconfig・MCPをTurnへ引き継ぐ');
    expect(html).toContain('data-testid="settings-team-research"');
    expect(html).toContain('data-testid="settings-team-defaults"');
    expect(html).toContain('data-testid="settings-team-concurrency"');
    expect(html).toContain('data-testid="settings-team-models"');
    expect(html).toContain('data-testid="settings-team-model-guidance"');
    expect(html).toContain('覚えておいてほしいこと');
    // 「Team の使い方」 opens the Team page, before every other Team setting.
    const teamPage = html.slice(html.indexOf('data-testid="settings-page-team"'));
    expect(teamPage.indexOf('data-testid="settings-team-usage-mode"')).toBeGreaterThan(0);
    expect(teamPage.indexOf('data-testid="settings-team-usage-mode"')).toBeLessThan(
      teamPage.indexOf('data-testid="settings-team-defaults"'),
    );
    expect(html).toContain('data-testid="settings-sprint-coder-pre-prompt"');
    expect(html).toContain('Sprint Coderの事前プロンプト');
    expect(html).toMatch(/data-testid="settings-page-models"[^>]*>/);
    expect(html).toMatch(/data-testid="settings-page-team"[^>]*hidden=""/);
    expect(html).not.toContain('data-testid="settings-nav-general"');
  });

  it('offers the theme on its own 見た目 page, and in the single-column layout too', () => {
    stubBridge();
    const html = workspace();
    const page = html.slice(html.indexOf('data-testid="settings-page-appearance"'));
    expect(page.indexOf('data-testid="settings-theme"')).toBeGreaterThan(0);
    expect(page.indexOf('data-testid="settings-theme"')).toBeLessThan(
      page.indexOf('data-testid="settings-page-advanced"'),
    );
    expect(html.indexOf('settings-nav-skills')).toBeLessThan(
      html.indexOf('settings-nav-appearance'),
    );
    expect(html.indexOf('settings-nav-appearance')).toBeLessThan(
      html.indexOf('settings-nav-advanced'),
    );
    for (const body of [html, legacy()]) {
      for (const id of ['black', 'gray', 'white'])
        expect(body).toContain(`data-testid="settings-theme-${id}"`);
    }
    // Settings shows its own theme even where its surroundings are held to another (the Setup).
    expect(renderToStaticMarkup(<SettingsDialog open onClose={() => {}} />)).toMatch(
      /<dialog[^>]*data-theme="black"/,
    );
  });

  it('adds the 返事の仕方 page between モデルと接続 and Team in both layouts', () => {
    stubBridge();
    const html = workspace();
    expect(html).toMatch(/data-testid="settings-page-replies"[^>]*hidden=""/);
    expect(html.indexOf('settings-nav-models')).toBeLessThan(html.indexOf('settings-nav-replies'));
    expect(html.indexOf('settings-nav-replies')).toBeLessThan(html.indexOf('settings-nav-team'));
    for (const body of [html, legacy()]) {
      expect(body).toContain('data-testid="settings-assistant-preferences"');
      for (const title of [
        '言葉づかい',
        '長さ',
        '説明のしかた',
        '返事の言語',
        '進め方',
        '呼び名',
        '絵文字を使う',
        '最後に次の一手を提案する',
        '作業の前に進め方を見せる',
        '変更は次の発言から反映されます。',
      ])
        expect(body).toContain(title);
    }
  });

  it('keeps the shipped one-column body as the fallback when the flag is off', () => {
    stubBridge();
    const html = legacy();

    expect(html).toContain('class="settings-body"');
    expect(html).not.toContain('class="settings-nav"');
    expect(html).not.toContain('class="settings-page"');
    // The same controls remain available without duplicating the Composer's Runtime picker.
    expect(html).toContain('data-testid="settings-model"');
    expect(html).toContain('data-testid="settings-cli-claude"');
    expect(html).not.toContain('settings-runtime-');
    expect(html).not.toContain('Codexユーザー設定');
    expect(html).not.toContain('ユーザーconfig・MCPをTurnへ引き継ぐ');
  });

  it('closes and labels the same way in both bodies, and says so when the bridge is missing', () => {
    stubBridge();
    for (const html of [workspace(), legacy()]) {
      expect(html).toContain('data-testid="settings-close"');
      expect(html).toContain('id="settings-dialog-title"');
    }
    // The older-shell path, which must be a stated notice rather than a blank sheet or a throw —
    // and with no nav, since none of its rows would lead anywhere.
    const unsupported = renderToStaticMarkup(
      <WorkspaceBody open supported={false} onClose={() => {}} />,
    );
    expect(unsupported).toContain('data-testid="settings-unsupported"');
    expect(unsupported).not.toContain('class="settings-nav"');
  });

  it('shows the Perimeter license and retained legacy MIT notice in both settings layouts', () => {
    stubBridge();
    for (const html of [workspace(), legacy()]) {
      expect(html).toContain('data-testid="settings-license"');
      expect(html).toContain('PolyForm Perimeter 1.0.1');
      expect(html).toContain('競合製品・サービスの提供');
      expect(html).toContain('Copyright (c) 2026 株式会社Robbits');
      expect(html).toContain('data-testid="settings-license-details"');
      expect(html).toContain('PolyForm Perimeter License 1.0.1');
      expect(html).toContain('except for providing to others any product that competes');
      expect(html).toContain('Required Notice: Copyright (c) 2026 株式会社Robbits');
      expect(html).toContain('Previously MIT-licensed material');
      expect(html).toContain('Permission is hereby granted, free of charge');
      expect(html).toContain('THE SOFTWARE IS PROVIDED');
    }
  });

  it('displays the bundled visual library notices in both settings layouts', () => {
    stubBridge();
    for (const html of [workspace(), legacy()]) {
      expect(html).toContain('@json-render/core');
      expect(html).toContain('@json-render/react');
      expect(html).toContain('Copyright 2025 Vercel Inc.');
      expect(html).toContain('Copyright (c) 2015-present recharts');
    }
  });

  it('credits the three bundled fonts under their own SIL Open Font License', () => {
    stubBridge();
    for (const html of [workspace(), legacy()]) {
      expect(html).toContain('data-testid="settings-font-licenses"');
      expect(html).toContain('同梱フォント（SIL Open Font License 1.1）');
      expect(html).toContain('PolyForm Perimeter ではなく');
      for (const notice of [
        'Copyright (c) 2023 Vercel, in collaboration with basement.studio',
        'Copyright © 2017 IBM Corp. with Reserved Font Name &quot;Plex&quot;',
        'Copyright (c) 2021, Yuko OTAWARA. with Reserved Font Name &quot;PlemolJP&quot;',
      ])
        expect(html.split(notice).length - 1).toBeGreaterThanOrEqual(2); // the list and the full text
      expect(html).toContain('data-testid="settings-font-license-details"');
      expect(html).toContain('――― PlemolJP Console ―――');
      expect(html.split('SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007').length - 1).toBe(3);
    }
  });

  it('offers a manual update check in both settings layouts', () => {
    stubBridge();
    for (const html of [workspace(), legacy()]) {
      expect(html).toContain('data-testid="settings-check-update"');
      expect(html).toContain('アップデートを確認');
    }
  });

  it('offers muted-by-default Task sound effects in both settings layouts', () => {
    stubBridge();
    for (const html of [workspace(), legacy()]) {
      expect(html).toContain('data-testid="settings-sound-effects"');
      expect(html).toContain('タスクの重要な状態を音で知らせる');
      expect(html).toContain('data-testid="settings-sound-effects-enabled"');
      expect(html).toContain('data-testid="settings-sound-effects-volume"');
    }
  });

  it('names the Ask default for what it does, without claiming every call is asked (issue #848)', () => {
    // 「Task中許可」 lets the same operation go on without a card, so "every time" over-claims.
    stubBridge();
    for (const html of [workspace(), legacy()]) {
      expect(html).toContain('<option value="ask">実行前に確認</option>');
      expect(html).not.toContain('毎回確認');
    }
  });

  it('does not add a second heading called Skills', () => {
    // The Skill section's own heading is contributed by SkillSettingsSection. A page heading by the
    // same name would give the sheet two, which is ambiguous to a rotor and to a by-name locator.
    stubBridge();
    const headings = workspace().match(/Skills<\/h[1-6]>/g) ?? [];
    expect(headings).toHaveLength(1);
  });
});

describe('CLI detection status', () => {
  it('does not report a found CLI as missing when its state could not be confirmed', () => {
    const runtime = {
      codexReadiness: 'unavailable',
      claudeReadiness: 'unavailable',
      grokReadiness: 'unavailable',
      codexAvailable: false,
      claudeAvailable: true,
      grokAvailable: true,
    } as const;
    expect(availabilityOf('codex', runtime)).toEqual({
      available: false,
      reason: 'Codex CLIが見つかりません',
    });
    expect(availabilityOf('claude', runtime)).toEqual({
      available: false,
      reason: 'Claude Codeは見つかりましたが、利用できる状態か確認できませんでした',
    });
    expect(availabilityOf('grok', runtime)).toEqual({
      available: false,
      reason:
        'Grok CLIは見つかりましたが、利用できる状態か確認できませんでした（ターミナルで grok login の状態を確認してください）',
    });
  });

  it('keeps an installed but unauthenticated CLI detected while explaining that login is needed', () => {
    expect(
      availabilityOf('codex', {
        codexReadiness: 'authentication_required',
        claudeReadiness: 'unavailable',
        grokReadiness: 'unavailable',
      }),
    ).toEqual({
      available: true,
      reason: 'Codexはインストール済みですが、ログインが必要です',
    });
  });

  it('warns for untested and unsupported CLI versions without warning for verified ones', () => {
    expect(
      cliCompatibilityText({ version: 'codex-cli 0.144.4', compatibility: 'verified' }),
    ).toBeNull();
    expect(
      cliCompatibilityText({
        version: 'codex-cli 0.147.0-alpha.6.6',
        compatibility: 'untested',
      }),
    ).toContain('未検証のCLI');
    expect(
      cliCompatibilityText({ version: 'claude-code 2.1.100', compatibility: 'unsupported' }),
    ).toContain('検証済み範囲より古い');
  });
});

describe('the Team defaults form', () => {
  it('offers exactly the range the contract accepts', () => {
    expect(integerOptions({ min: 1, max: 4 })).toEqual([1, 2, 3, 4]);
    expect(integerOptions({ min: 1, max: 8 })).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('treats a policy as unchanged only when every field matches', () => {
    expect(samePolicy(TEAM_POLICY, { ...TEAM_POLICY })).toBe(true);
    expect(samePolicy(TEAM_POLICY, { ...TEAM_POLICY, maxAgentDepth: 2 })).toBe(false);
    expect(samePolicy(TEAM_POLICY, { ...TEAM_POLICY, budgetMode: 'unlimited' })).toBe(false);
    expect(samePolicy(TEAM_POLICY, { ...TEAM_POLICY, allowWorkerDirectMessages: false })).toBe(
      false,
    );
    // A form that has not loaded yet is not "the same as" a loaded one, and is not dirty either.
    expect(samePolicy(null, null)).toBe(true);
    expect(samePolicy(null, TEAM_POLICY)).toBe(false);
  });

  it('says it applies to new Teams only', () => {
    stubBridge();
    expect(workspace()).toContain('すでに動いているTeamの設定は変わりません');
  });
});

describe('the read-only lines in 詳細', () => {
  it('formats the Electron application version without duplicating its prefix', () => {
    expect(versionText(null)).toBe('まだ読み込まれていません');
    expect(versionText('0.1.0')).toBe('v0.1.0');
    expect(versionText('v1.2.3')).toBe('v1.2.3');
    expect(workspace()).toContain('data-testid="settings-diagnostic-version"');
    expect(workspace()).toContain('data-testid="settings-copy-runtime-diagnostic"');
    expect(workspace()).toContain('認証情報・ユーザーホームの実パスを含めません');
  });

  it('names the Runtime and its state, and carries the backend message when there is one', () => {
    expect(runtimeStatusText(null)).toBe('まだ通知はありません');
    expect(
      runtimeStatusText({
        kind: 'claude',
        state: 'running',
        taskId: null,
        turnId: null,
        diagnosticId: null,
        errorCode: null,
        userMessage: null,
      }),
    ).toBe('Claude Code · 実行中');
    expect(
      runtimeStatusText({
        kind: 'codex',
        state: 'failed',
        taskId: 't1',
        turnId: 'turn-1',
        diagnosticId: null,
        errorCode: 'SPAWN',
        userMessage: 'CLIを起動できません',
      }),
    ).toBe('Codex · 失敗 · CLIを起動できません');
  });

  it('reports the launch recovery without inventing a verdict', () => {
    expect(recoveryText(null)).toBe('まだ読み込まれていません');
    expect(
      recoveryText({
        corruptionDetected: false,
        restoredFromBackup: false,
        freshStart: false,
        corruptBundlePath: null,
        possibleCommittedDataLoss: false,
        interruptedTurns: 0,
      }),
    ).toBe('問題なく起動しました');
    expect(
      recoveryText({
        corruptionDetected: true,
        restoredFromBackup: true,
        freshStart: false,
        corruptBundlePath: '/diagnostics/sprint-coder.db.corrupt-id',
        possibleCommittedDataLoss: true,
        interruptedTurns: 2,
      }),
    ).toBe(
      '破損を検出 · バックアップから復元 · 確定データ喪失の可能性 · 回収先 /diagnostics/sprint-coder.db.corrupt-id · 中断されたターン 2件',
    );
  });
});
