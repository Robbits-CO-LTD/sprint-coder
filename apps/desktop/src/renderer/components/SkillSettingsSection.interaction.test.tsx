// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import type { SkillDraft } from '@sprint-coder/contracts';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { SkillSettingsSection } from './SkillSettingsSection';
import { useAppStore } from '../store/appStore';

afterEach(() => vi.unstubAllGlobals());

it('refreshes the active task catalog when automatic selection changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const initial = useAppStore.getState();
  useAppStore.setState({ selectedTaskId: 'task-review' });
  let policy = 'manual';
  const list = vi.fn(async () => ({
    revision: policy,
    items: [
      {
        ref: { source: 'created', skillId: 'review', digest: 'a'.repeat(64) },
        name: 'Review',
        enabled: true,
        activationPolicy: policy,
      },
    ],
  }));
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      skills: {
        list,
        listDrafts: async () => [],
        setActivationPolicy: async (_ref: unknown, next: string) => {
          policy = next;
        },
      },
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SkillSettingsSection active />));
    const toggle = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === '自動選択 OFF',
    )!;
    await act(async () => toggle.click());
    expect(list).toHaveBeenCalledWith('task-review');
    expect(useAppStore.getState().skillCatalog[0]?.activationPolicy).toBe('auto-allowed');
    await act(async () => toggle.click());
    expect(useAppStore.getState().skillCatalog[0]?.activationPolicy).toBe('manual');
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(window, 'sprintCoder');
    useAppStore.setState(initial, true);
  }
});

it('shows export success, cancellation and failure without exposing the destination', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const item = {
    ref: { source: 'created', skillId: 'review', digest: 'a'.repeat(64) },
    name: 'Review',
    kind: 'chat',
    enabled: true,
    activationPolicy: 'manual',
  };
  const exportCreated = vi
    .fn()
    .mockResolvedValueOnce('C:/private/destination')
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce({
      code: 'OPERATION_CONFLICT',
      userMessage: '書き出し先に同名のフォルダーがあります。',
      retryable: false,
    })
    .mockRejectedValueOnce({
      code: 'OPERATION_CONFLICT',
      userMessage: 'C:/private/destination',
      retryable: false,
    });
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      skills: {
        list: vi.fn().mockResolvedValue({ items: [item] }),
        listDrafts: vi.fn().mockResolvedValue([]),
        exportCreated,
      },
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SkillSettingsSection active />));
    const button = [...container.querySelectorAll('button')].find(
      (element) => element.textContent === 'Export',
    )!;
    await act(async () => button.click());
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Reviewを書き出しました。',
    );
    await act(async () => button.click());
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      '書き出しをキャンセルしました。',
    );
    await act(async () => button.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '書き出し先に同名のフォルダーがあります。',
    );
    await act(async () => button.click());
    expect(container.querySelector('[role="status"]')?.textContent?.trim() ?? '').toBe('');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('対象が変更');
    expect(container.textContent).not.toContain('C:/private/destination');
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(window, 'sprintCoder');
  }
});

it('explains a failed AI-assisted Skill creation and lets the user retry', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const create = vi
    .fn()
    .mockRejectedValueOnce(new Error('private path'))
    .mockResolvedValue(undefined);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(<SkillSettingsSection active={false} onCreateWithAi={create} />),
    );
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'AIでSkillを作成',
    )!;
    await act(async () => button.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('再起動');
    expect(container.textContent).not.toContain('private path');
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(create).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it('imports a folder as a draft, handles cancellation and prevents installing a draft that needs conversion', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const draft: SkillDraft = {
    id: 'draft-local',
    kind: 'chat',
    skillId: 'review',
    name: 'Review',
    description: 'Review files',
    digest: 'a'.repeat(64),
    files: [{ path: 'SKILL.md', content: 'Read @guide.md.' }],
    compatibility: {
      profile: 'claude-native',
      runtimeSupport: { codex: 'blocked', claude: 'full', grok: 'blocked', provider: 'blocked' },
      features: ['claude:file-reference'],
      requestedTools: [],
      warnings: [],
      blockers: ['@によるファイル参照は変換が必要です。'],
      requiresConversion: true,
      nativeModeConsentRequired: true,
    },
    createdAt: '2026-10-27T00:00:00.000Z',
    updatedAt: '2026-10-27T00:00:00.000Z',
  };
  const listDrafts = vi.fn<() => Promise<SkillDraft[]>>().mockResolvedValue([]);
  const importFolder = vi
    .fn<() => Promise<SkillDraft | null>>()
    .mockResolvedValueOnce(null)
    .mockImplementationOnce(async () => {
      listDrafts.mockResolvedValue([draft]);
      return draft;
    });
  const installDraft = vi.fn();
  const discardDraft = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      skills: {
        list: vi.fn().mockResolvedValue({ items: [] }),
        listDrafts,
        importFolder,
        installDraft,
        discardDraft,
      },
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(({ textContent }) => textContent === label)!;
  try {
    await act(async () => root.render(<SkillSettingsSection active />));
    await act(async () => button('フォルダーから取り込む').click());
    expect(container.querySelector('.settings-skill-draft-card')).toBeNull();
    await act(async () => button('フォルダーから取り込む').click());
    const card = container.querySelector('.settings-skill-draft-card')!;
    expect(card.textContent).toContain('変換が必要です');
    expect(card.textContent).toContain('@によるファイル参照');
    await act(async () => {
      card.querySelector('details')!.open = true;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(card.querySelector('pre')?.textContent).toBe('Read @guide.md.');
    expect(button('内容を確認してインストール').disabled).toBe(true);
    expect(installDraft).not.toHaveBeenCalled();
    await act(async () => button('破棄').click());
    expect(discardDraft).toHaveBeenCalledExactlyOnceWith('draft-local');
    expect(container.querySelector('.settings-skill-draft-card')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(window, 'sprintCoder');
  }
});

it.each([false, true])(
  'keeps draft review local through native toggles and reload (strict=%s)',
  async (strict) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const drafts: SkillDraft[] = ['alpha', 'beta'].map((name) => ({
      id: `draft-${name}`,
      kind: 'chat',
      skillId: name,
      name,
      description: `Synthetic ${name} draft`,
      digest: (name === 'alpha' ? 'a' : 'b').repeat(64),
      files: [{ path: 'SKILL.md', content: `# ${name}` }],
      createdAt: '2026-10-27T00:00:00.000Z',
      updatedAt: '2026-10-27T00:00:00.000Z',
    }));
    const installDraft = vi.fn().mockResolvedValue(undefined);
    const listDrafts = vi.fn().mockResolvedValue(drafts);
    Object.defineProperty(window, 'sprintCoder', {
      configurable: true,
      value: {
        skills: { list: vi.fn().mockResolvedValue({ items: [] }), listDrafts, installDraft },
      },
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const toggle = async (index: number, open: boolean) => {
      const details = container.querySelectorAll<HTMLDetailsElement>('.settings-skill-draft-files')[
        index
      ];
      if (!details) throw new Error('Draft details missing');
      await act(async () => {
        details.open = open;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const installButtons = () =>
      [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === '内容を確認してインストール',
      );
    const expectEnabled = (alpha: boolean, beta: boolean) => {
      expect(installButtons().map((button) => !button.disabled)).toEqual([alpha, beta]);
    };
    try {
      await act(async () =>
        root.render(
          strict ? (
            <StrictMode>
              <SkillSettingsSection active />
            </StrictMode>
          ) : (
            <SkillSettingsSection active />
          ),
        ),
      );
      expectEnabled(false, false);
      await toggle(0, true);
      expectEnabled(true, false);
      await toggle(1, true);
      expectEnabled(true, true);
      await toggle(0, false);
      expectEnabled(false, true);
      await toggle(1, false);
      expectEnabled(false, false);
      await toggle(0, true);
      expectEnabled(true, false);
      expect(installDraft).not.toHaveBeenCalled();
      const beforeReload = listDrafts.mock.calls.length;
      const reload = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === '再読み込み',
      );
      if (!reload) throw new Error('Reload button missing');
      await act(async () => reload.click());
      expect(listDrafts).toHaveBeenCalledTimes(beforeReload + 1);
      expectEnabled(false, false);
      await toggle(0, false);
      await toggle(0, true);
      expectEnabled(true, false);
      await act(async () => installButtons()[0]?.click());
      expect(installDraft).toHaveBeenCalledExactlyOnceWith('draft-alpha', 'a'.repeat(64), true);
      expectEnabled(false, false);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      Reflect.deleteProperty(window, 'sprintCoder');
    }
  },
);

it('waits for an explicit reload after a failed initial request', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Only the first request rejects; a buggy automatic retry therefore terminates deterministically.
  const list = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error('private folder'), { code: 'FORBIDDEN' }))
    .mockResolvedValue({ items: [] });
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      skills: { list, listDrafts: vi.fn().mockResolvedValue([]) },
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SkillSettingsSection active />));
    expect(list).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('再読み込み');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('権限');
    expect(container.textContent).not.toContain('private folder');
    const reload = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('再読み込み'),
    );
    expect(reload?.disabled).toBe(false);
    await act(async () => reload?.click());
    expect(list).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    const status = container.querySelector('[role="status"]')!;
    expect(status.textContent).toContain('読み込みました');
    expect(status.classList.contains('sr-only')).toBe(false);
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(window, 'sprintCoder');
  }
});

it.each(['破棄', '内容を確認してインストール'])(
  'removes only the resolved chat draft after %s in Settings and switching Tasks',
  async (action) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const draft: SkillDraft = {
      id: 'target-draft',
      kind: 'chat',
      skillId: 'test',
      name: 'Test',
      description: 'test',
      digest: 'a'.repeat(64),
      files: [{ path: 'SKILL.md', content: '# Test' }],
      createdAt: '2026-07-29T00:00:00.000Z',
      updatedAt: '2026-07-29T00:00:00.000Z',
    };
    const otherTaskDraft = { ...draft, id: 'other-draft' };
    const initial = useAppStore.getState();
    let stored = [draft];
    const mutate = vi
      .fn()
      .mockRejectedValueOnce({
        code: 'OPERATION_CONFLICT',
        userMessage: 'failure',
        retryable: true,
      })
      .mockImplementationOnce(async () => {
        stored = [];
      });
    vi.stubGlobal('sprintCoder', {
      skills: {
        list: vi.fn().mockResolvedValue({ items: [] }),
        listDrafts: vi.fn(async () => stored),
        installDraft: mutate,
        discardDraft: mutate,
      },
      tasks: { messages: vi.fn().mockResolvedValue([]) },
      turns: { subscribe: vi.fn(() => () => undefined) },
    });
    useAppStore.setState({
      selectedTaskId: 'task-a',
      skillDraftsByTask: {
        'task-a': [{ turnId: 'turn-a', draft }],
        'task-b': [{ turnId: 'turn-b', draft: otherTaskDraft }],
      },
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(<SkillSettingsSection active />));
      const details = container.querySelector<HTMLDetailsElement>('.settings-skill-draft-files');
      if (!details) throw new Error('Draft details missing');
      await act(async () => {
        details.open = true;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const button = [...container.querySelectorAll('button')].find(
        (item) => item.textContent?.trim() === action,
      );
      if (!button) throw new Error('Draft action missing');
      await act(async () => button.click());
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(useAppStore.getState().skillDraftsByTask['task-a']?.[0]?.draft).toEqual(draft);
      await act(async () => button.click());
      expect(mutate).toHaveBeenCalledTimes(2);
      await act(async () => {
        await useAppStore.getState().selectTask('task-b');
        await useAppStore.getState().selectTask('task-a');
      });
      expect(useAppStore.getState().skillDraftsByTask['task-a']).toEqual([]);
      expect(useAppStore.getState().skillDraftsByTask['task-b']?.[0]?.draft).toEqual(
        otherTaskDraft,
      );
    } finally {
      await act(async () => root.unmount());
      useAppStore.setState(initial);
    }
  },
);

const chatDraft: SkillDraft = {
  id: 'chat-draft',
  kind: 'chat',
  skillId: 'test',
  name: 'Test',
  description: 'test',
  digest: 'a'.repeat(64),
  files: [{ path: 'SKILL.md', content: '# Test' }],
  createdAt: '2026-07-29T00:00:00.000Z',
  updatedAt: '2026-07-29T00:00:00.000Z',
};

it.each(['install', 'discard'] as const)(
  'reloads on reopening Settings after Chat %s succeeded',
  async (action) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const draft = chatDraft;
    let drafts = [draft];
    const listDrafts = vi.fn(async () => drafts);
    const mutate = vi.fn(async () => {
      drafts = [];
    });
    vi.stubGlobal('sprintCoder', {
      skills: {
        list: vi.fn().mockResolvedValue({ items: [] }),
        listDrafts,
        installDraft: mutate,
        discardDraft: mutate,
      },
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    const render = (active: boolean) =>
      act(async () =>
        root.render(
          <StrictMode>
            <SkillSettingsSection active={active} />
          </StrictMode>,
        ),
      );
    try {
      await render(true);
      const initialReads = listDrafts.mock.calls.length;
      expect(container.querySelector('.settings-skill-draft-card')).not.toBeNull();
      await render(false);
      await act(async () => {
        if (action === 'install') await useAppStore.getState().installSkillDraft(draft);
        else await useAppStore.getState().discardSkillDraft(draft.id);
      });
      expect(listDrafts).toHaveBeenCalledTimes(initialReads);
      await render(true);
      expect(container.querySelector('.settings-skill-draft-card')).toBeNull();
      expect(initialReads).toBe(1);
      expect(listDrafts).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('blocks a competing Draft operation while allowing other drafts and retry', async () => {
  let failInstall!: (reason: Error) => void;
  const installDraft = vi.fn(
    () =>
      new Promise((_resolve, reject) => {
        failInstall = reject;
      }),
  );
  const discardDraft = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('sprintCoder', {
    skills: { installDraft, discardDraft },
  });
  const store = useAppStore.getState();
  const draft = { ...chatDraft, id: 'contested-draft' };
  const install = store.installSkillDraft(draft);
  const competing = store.discardSkillDraft(draft.id);
  void competing.catch(() => undefined);
  try {
    await store.discardSkillDraft('different-draft');
    expect(discardDraft.mock.calls).toEqual([['different-draft']]);
    await expect(competing).rejects.toThrow();
  } finally {
    failInstall(new Error('synthetic failure'));
    await expect(install).rejects.toThrow('synthetic failure');
  }
  await store.discardSkillDraft(draft.id);
  expect(discardDraft).toHaveBeenLastCalledWith(draft.id);
});

it('does not overwrite the reopened Skill list with a delayed older read', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let completeOldRead!: (drafts: SkillDraft[]) => void;
  const listDrafts = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<SkillDraft[]>((resolve) => {
          completeOldRead = resolve;
        }),
    )
    .mockResolvedValueOnce([]);
  vi.stubGlobal('sprintCoder', {
    skills: { list: vi.fn().mockResolvedValue({ items: [] }), listDrafts },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (active: boolean) =>
    act(async () => root.render(<SkillSettingsSection active={active} />));
  try {
    await render(true);
    await render(false);
    await render(true);
    expect(listDrafts).toHaveBeenCalledTimes(2);
    await act(async () => completeOldRead([chatDraft]));
    expect(container.querySelector('.settings-skill-draft-card')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
