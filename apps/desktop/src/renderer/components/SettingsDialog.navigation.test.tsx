// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SkillCatalogItem, TaskSummary, TurnSkillSelection } from '@sprint-coder/contracts';
import { LOCAL_PROVIDER_PROFILES } from '../../main/bundled-provider-profiles';
import { useAppStore } from '../store/appStore';
import { writeAccessPresetDefault } from '../lib/access-preset-preference';
import { setSoundEffectsEnabled } from '../lib/ui-sound';
import { SettingsDialog } from './SettingsDialog';
import { ADD_TOGGLE_ID, LIST_ERROR } from './ProviderSettingsSection';
import { TaskBoundaryProvider } from './TaskBoundary';

const initial = useAppStore.getInitialState();
let container: HTMLDivElement;
let opener: HTMLButtonElement;
let root: Root;
let listConnections: ReturnType<typeof vi.fn>;
let scrollIntoView: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState(initial, true);
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    },
  });
  listConnections = vi.fn().mockResolvedValue([]);
  scrollIntoView = vi.fn();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: scrollIntoView,
  });
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      settings: { getRuntime: vi.fn() },
      providers: {
        listConnections,
        listProfiles: vi.fn().mockResolvedValue(LOCAL_PROVIDER_PROFILES),
      },
    },
  });
  opener = document.createElement('button');
  opener.textContent = 'モデル';
  container = document.createElement('div');
  document.body.append(opener, container);
  root = createRoot(container);
  opener.focus();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  opener.remove();
  Reflect.deleteProperty(window, 'sprintCoder');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  delete document.documentElement.dataset.theme;
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});

it.each([
  { cause: 'catalog', message: 'Skill一覧を取得できませんでした' },
  { cause: 'builtin', message: 'Skill作成に必要な組み込みSkillを読み込めませんでした' },
  { cause: 'task', message: '新しいタスクを作れませんでした' },
])('explains AI-assisted Skill creation failure for $cause', async ({ cause, message }) => {
  useAppStore.setState({ settingsWorkspaceV2: false });
  const creator = { ref: { source: 'builtin', skillId: 'skill-creator' }, enabled: true };
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [] })
    .mockImplementation(async () => {
      if (cause === 'catalog') throw new Error('private catalog location');
      return { items: cause === 'builtin' ? [] : [creator] };
    });
  Object.defineProperty(window.sprintCoder, 'skills', {
    value: { list, listDrafts: vi.fn().mockResolvedValue([]) },
  });
  const createTask = vi.fn().mockResolvedValue(null);
  const onClose = vi.fn();
  await act(async () =>
    root.render(
      <TaskBoundaryProvider value={{ createTask, selectTask: async () => false }}>
        <SettingsDialog open onClose={onClose} />
      </TaskBoundaryProvider>,
    ),
  );
  const button = [...container.querySelectorAll('button')].find(
    (element) => element.textContent === 'AIでSkillを作成',
  )!;
  await act(async () => button.click());
  expect(container.querySelector('.settings-skills [role="alert"]')?.textContent).toContain(
    message,
  );
  expect(container.textContent).not.toContain('private catalog location');
  expect(createTask).toHaveBeenCalledTimes(cause === 'task' ? 1 : 0);
  expect(onClose).not.toHaveBeenCalled();
});

it('adds the creator without replacing saved Skill selections when opening its Composer', async () => {
  useAppStore.setState({ settingsWorkspaceV2: false });
  const task: TaskSummary = {
    id: 'creator-task',
    projectId: null,
    title: 'Skill setup',
    pinned: false,
    archived: false,
    goal: null,
    goalState: null,
    workspacePath: null,
    localOnly: false,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
  };
  const previous: TurnSkillSelection = {
    kind: 'chat',
    ref: { source: 'created', skillId: 'review', digest: 'a'.repeat(64) },
  };
  const creator: SkillCatalogItem = {
    kind: 'chat',
    ref: { source: 'builtin', skillId: 'skill-creator', digest: 'b'.repeat(64) },
    enabled: true,
    name: 'Skill creator',
    description: 'Create a Skill draft',
    removable: false,
    exportable: false,
    activationPolicy: 'manual',
    compatibility: {
      profile: 'portable',
      runtimeSupport: { codex: 'full', claude: 'full', grok: 'full', provider: 'full' },
      features: [],
      requestedTools: [],
      warnings: [],
      blockers: [],
      requiresConversion: false,
      nativeModeConsentRequired: false,
    },
  };
  const save = vi.fn().mockResolvedValue(undefined);
  const setDraft = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window.sprintCoder, 'tasks', {
    value: { setDraft },
  });
  Object.defineProperty(window.sprintCoder, 'skills', {
    value: {
      list: vi.fn().mockResolvedValue({ items: [creator] }),
      listDrafts: vi.fn().mockResolvedValue([]),
      getDraftSelection: vi.fn().mockResolvedValue([previous]),
      setDraftSelection: save,
    },
  });
  const createTask = vi.fn().mockImplementation(async () => {
    useAppStore.setState({ selectedTaskId: task.id, tasks: [task] });
    return task;
  });
  const onClose = vi.fn();
  await act(async () =>
    root.render(
      <TaskBoundaryProvider value={{ createTask, selectTask: async () => false }}>
        <SettingsDialog open onClose={onClose} />
      </TaskBoundaryProvider>,
    ),
  );
  const button = [...container.querySelectorAll('button')].find(
    (element) => element.textContent === 'AIでSkillを作成',
  )!;
  await act(async () => button.click());
  const expected = [previous, { kind: creator.kind, ref: creator.ref }];
  expect(save).toHaveBeenCalledExactlyOnceWith(task.id, expected);
  expect(useAppStore.getState().skillSelectionByTask[task.id]).toEqual(expected);
  expect(useAppStore.getState().draftByTask[task.id]).toContain('作りたいSkillを説明してください');
  expect(onClose).toHaveBeenCalledOnce();
  await vi.waitFor(() =>
    expect(setDraft).toHaveBeenCalledWith(
      task.id,
      expect.stringContaining('作りたいSkillを説明してください'),
    ),
  );
});

it.each([
  { workspace: false, theme: 'light' },
  { workspace: false, theme: 'dark' },
  { workspace: true, theme: 'light' },
  { workspace: true, theme: 'dark' },
])(
  'opens Provider connections and restores focus (workspace=$workspace, theme=$theme)',
  async ({ workspace, theme }) => {
    useAppStore.setState({ settingsWorkspaceV2: workspace });
    document.documentElement.dataset.theme = theme;
    const onClose = vi.fn();
    await act(async () => root.render(<SettingsDialog open focusProviders onClose={onClose} />));
    const add = container.querySelector<HTMLButtonElement>(`#${ADD_TOGGLE_ID}`)!;
    expect(add).not.toBeNull();
    expect(document.activeElement).toBe(add);
    expect(container.querySelector('.settings-local-ai')).toBeNull();
    expect(container.querySelector('[data-testid="settings-nav-local-ai"]')).toBeNull();
    if (workspace)
      expect(
        container.querySelector<HTMLElement>('[data-testid="settings-page-models"]')?.hidden,
      ).toBe(false);
    await act(async () => add.click());
    for (const id of ['localai', 'lm-studio', 'ollama'])
      expect(container.querySelector(`option[value="profile:${id}"]`)).not.toBeNull();
    // Native Escape raises cancel; jsdom does not implement the native dialog keyboard default.
    await act(async () =>
      container.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true })),
    );
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () =>
      root.render(<SettingsDialog open={false} focusProviders onClose={onClose} />),
    );
    expect(document.activeElement).toBe(opener);
  },
);

it('keeps the Provider destination usable when the existing connection list fails', async () => {
  listConnections.mockRejectedValue(new Error('fixture unavailable'));
  await act(async () => root.render(<SettingsDialog open focusProviders onClose={() => {}} />));
  const add = container.querySelector<HTMLButtonElement>(`#${ADD_TOGGLE_ID}`)!;
  expect(document.activeElement).toBe(add);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(LIST_ERROR);
  expect(add.disabled).toBe(false);
});

it.each([true, false])(
  'keeps the destination visible after loading only while it still has focus ($0)',
  async (keepFocus) => {
    let finish!: (connections: []) => void;
    listConnections.mockReturnValue(new Promise<[]>((resolve) => (finish = resolve)));
    await act(async () => root.render(<SettingsDialog open focusProviders onClose={() => {}} />));
    const add = container.querySelector<HTMLButtonElement>(`#${ADD_TOGGLE_ID}`)!;
    expect(document.activeElement).toBe(add);
    if (!keepFocus) container.querySelector<HTMLButtonElement>('button')!.focus();
    const focused = document.activeElement;
    scrollIntoView.mockClear();

    await act(async () => finish([]));

    expect(document.activeElement).toBe(focused);
    if (keepFocus) {
      expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'nearest' });
      expect(scrollIntoView.mock.contexts[0]).toBe(add);
    } else expect(scrollIntoView).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'shows the safety default and sound as stored now each time it opens, also after the Setup changed them (workspace=%s)',
  async (workspace) => {
    localStorage.clear();
    useAppStore.setState({ settingsWorkspaceV2: workspace });
    const select = () =>
      container.querySelector<HTMLSelectElement>('[data-testid="settings-access-default"]')!;
    const sound = () =>
      container.querySelector<HTMLInputElement>('[data-testid="settings-sound-effects-enabled"]')!;
    await act(async () => root.render(<SettingsDialog open onClose={() => {}} />));
    expect(select().value).toBe('auto');
    expect(select().selectedOptions[0]?.textContent).toBe('自動モード');
    expect(sound().checked).toBe(false);
    await act(async () => root.render(<SettingsDialog open={false} onClose={() => {}} />));
    // Meanwhile, the Setup (which writes the same storage) changes both.
    writeAccessPresetDefault('full');
    setSoundEffectsEnabled(true);
    await act(async () => root.render(<SettingsDialog open onClose={() => {}} />));
    expect(select().value).toBe('full');
    expect(sound().checked).toBe(true);
    localStorage.clear();
  },
);
