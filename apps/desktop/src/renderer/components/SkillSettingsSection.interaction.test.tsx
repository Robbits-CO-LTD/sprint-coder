// @vitest-environment jsdom
import { act } from 'react';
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

it('installs a selected folder immediately, handles cancellation and refreshes the catalog', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const installed = {
    name: 'Review',
    ref: { source: 'created', skillId: 'review', digest: 'a'.repeat(64) },
    enabled: true,
    activationPolicy: 'manual',
  };
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [] })
    .mockResolvedValue({ items: [installed] });
  const importFolder = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(installed);
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      skills: {
        list,
        importFolder,
      },
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(({ textContent }) => textContent === label)!;
  try {
    await act(async () => root.render(<SkillSettingsSection active />));
    await act(async () => button('フォルダーからインストール').click());
    expect(container.querySelector('.settings-skill-draft-card')).toBeNull();
    await act(async () => button('フォルダーからインストール').click());
    expect(container.textContent).toContain('Reviewをインストールしました');
    expect(container.textContent).not.toContain('確認待ち');
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(window, 'sprintCoder');
  }
});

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
      skills: { list },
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

it('does not overwrite the reopened Skill list with a delayed older read', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let completeOldRead!: (value: { items: unknown[] }) => void;
  const list = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeOldRead = resolve;
        }),
    )
    .mockResolvedValueOnce({ items: [] });
  vi.stubGlobal('sprintCoder', { skills: { list } });
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (active: boolean) =>
    act(async () => root.render(<SkillSettingsSection active={active} />));
  try {
    await render(true);
    await render(false);
    await render(true);
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () =>
      completeOldRead({
        items: [{ ref: { source: 'created', skillId: 'stale' }, name: 'Stale Skill' }],
      }),
    );
    expect(container.textContent).not.toContain('Stale Skill');
  } finally {
    await act(async () => root.unmount());
  }
});
