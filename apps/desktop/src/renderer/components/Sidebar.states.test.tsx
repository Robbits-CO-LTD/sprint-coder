// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sidebar, TaskActivityIndicator, TaskRow } from './Sidebar';
import { TaskBoundaryProvider } from './TaskBoundary';
import { useAppStore } from '../store/appStore';
import type { ApprovalSummary, ProjectSummary, TaskSummary } from '../types/sprint-coder';

const task: TaskSummary = {
  id: 'task-1',
  projectId: null,
  title: 'ログイン画面を直す',
  pinned: false,
  archived: false,
  goal: null,
  goalState: null,
  workspacePath: null,
  localOnly: false,
  hasConversation: true,
  activeTurnId: null,
  runningWork: null,
  createdAt: '2026-11-14T00:00:00.000Z',
  updatedAt: '2026-11-14T00:00:00.000Z',
};

const runningTurn = {
  turnId: 'turn-1',
  status: 'running' as const,
  stage: 'executing' as const,
  runtimeStarting: false,
  reachedStageIndex: 2,
  startedAt: 0,
  streamingMessageId: null,
  streamingContent: '',
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  useAppStore.setState({
    tasks: [],
    projects: [],
    projectLoadState: 'ready',
    selectedTaskId: null,
    turnByTask: {},
    approvalsByTask: {},
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useAppStore.setState({
    tasks: [],
    projects: [],
    selectedTaskId: null,
    turnByTask: {},
    approvalsByTask: {},
  });
  vi.unstubAllGlobals();
});

async function renderSidebar(
  createTask = vi.fn(async () => null),
  selectTask = vi.fn(async () => true),
) {
  await act(async () =>
    root.render(
      <TaskBoundaryProvider value={{ selectTask, createTask }}>
        <Sidebar />
      </TaskBoundaryProvider>,
    ),
  );
  return createTask;
}

async function search(value: string) {
  const input = container.querySelector<HTMLInputElement>('.sb-search input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return input;
}

describe('the sidebar with nothing to list', () => {
  it('says there is no Task yet and points at the key that starts one', async () => {
    const createTask = await renderSidebar();
    const empty = container.querySelector('.sb-empty')!;
    expect(empty.textContent).toBe('タスクはまだありません「新規タスク」から始められます。');
    // No second button for it: the key the hint names is the one in the panel.
    expect(empty.querySelector('button')).toBeNull();
    const key = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-new-task-button"]',
    )!;
    expect(key.textContent).toBe(' 新規タスク');
    expect(document.getElementById(key.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      '新しく作るタスクには作業フォルダーがありません。',
    );
    await act(async () => key.click());
    expect(createTask).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it('tells a search that found nothing from an empty history, and clears the search', async () => {
    useAppStore.setState({ tasks: [task] });
    await renderSidebar();
    expect(container.querySelector('[data-task-id="task-1"]')).not.toBeNull();

    const input = await search('見つからない');
    expect(container.querySelector('[data-task-id="task-1"]')).toBeNull();
    const empty = container.querySelector('.sb-empty')!;
    expect(empty.getAttribute('role')).toBe('status');
    expect(empty.textContent).toContain('一致するプロジェクト・タスクはありません');
    expect(empty.textContent).not.toContain('タスクはまだありません');

    const clear = [...empty.querySelectorAll('button')].find(
      (button) => button.textContent === '検索をクリア',
    )!;
    await act(async () => clear.click());
    expect(input.value).toBe('');
    expect(container.querySelector('[data-task-id="task-1"]')).not.toBeNull();
  });
});

describe('project menu dismissal', () => {
  const project: ProjectSummary = {
    id: 'menu-project',
    revision: 1,
    name: 'Menu project',
    archived: false,
    folderCount: 0,
    primaryFolder: null,
    taskCount: 2,
    lastActivityAt: task.createdAt,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
  const collapseKey = 'sprint-coder:collapsed-projects';

  function projectMenu() {
    return container.querySelector<HTMLDetailsElement>('.sb-project-heading details')!;
  }

  beforeEach(() => {
    localStorage.removeItem(collapseKey);
    vi.stubGlobal('sprintCoder', { tasks: { setPinned: vi.fn() } });
    useAppStore.setState({
      projects: [project],
      tasks: [
        { ...task, projectId: project.id },
        { ...task, id: 'task-2', projectId: project.id },
      ],
    });
  });

  afterEach(() => {
    localStorage.removeItem(collapseKey);
  });

  it('closes the project menu and still toggles the project heading', async () => {
    await renderSidebar();
    const menu = projectMenu();
    menu.open = true;
    const heading = container.querySelector<HTMLButtonElement>('.sb-project-toggle')!;

    await act(async () => heading.click());

    expect(menu.open).toBe(false);
    expect(heading.getAttribute('aria-expanded')).toBe('false');
  });

  it('allows an outside click and keeps the task menu and the project expansion', async () => {
    await renderSidebar();
    const menu = projectMenu();
    menu.open = true;
    const taskMenu = container.querySelector<HTMLDetailsElement>('.sb-task-menu')!;
    taskMenu.open = true;
    menu.querySelector('summary')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(menu.open).toBe(true);

    const searchInput = container.querySelector<HTMLInputElement>('.sb-search input')!;
    const outside = new MouseEvent('pointerdown', { bubbles: true, cancelable: true });
    searchInput.focus();
    searchInput.dispatchEvent(outside);

    expect(menu.open).toBe(false);
    expect(outside.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(searchInput);
    expect(taskMenu.open).toBe(true);
    expect(container.querySelector('.sb-project-toggle')?.getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  it('dismisses the project menu without intercepting Escape on the sidebar search input', async () => {
    await renderSidebar();
    const menu = projectMenu();
    menu.querySelector('summary')!.focus();
    menu.open = true;
    const searchInput = container.querySelector<HTMLInputElement>('.sb-search input')!;
    searchInput.focus();
    expect(menu.open).toBe(true);

    const escape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    searchInput.dispatchEvent(escape);

    expect(menu.open).toBe(false);
    expect(escape.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(searchInput);
  });

  it.each([
    ['<textarea>Draft message</textarea>', true],
    ['<div contenteditable="true"><span tabindex="0">Draft message</span></div>', true],
    ['<textarea readonly>Draft message</textarea>', false],
  ])(
    'preserves Escape outside the project menu only for editable content (%s)',
    async (markup, editable) => {
      await renderSidebar();
      const menu = projectMenu();
      const summary = menu.querySelector('summary')!;
      const outside = document.createElement('div');
      outside.innerHTML = markup;
      container.append(outside);
      const input = outside.querySelector<HTMLElement>('span, textarea')!;

      summary.focus();
      menu.open = true;
      input.focus();
      expect(document.activeElement).toBe(input);
      expect(menu.open).toBe(true);

      const escape = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(escape);

      expect(menu.open).toBe(false);
      expect(escape.defaultPrevented).toBe(!editable);
      expect(document.activeElement).toBe(editable ? input : summary);
      expect(input instanceof HTMLTextAreaElement ? input.value : input.textContent).toBe(
        'Draft message',
      );
    },
  );

  it('dismisses on Escape and returns focus to its summary unless a dialog is handling Escape', async () => {
    await renderSidebar();
    const menu = projectMenu();
    const summary = menu.querySelector('summary')!;
    menu.open = true;
    const composingEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    summary.focus();
    summary.dispatchEvent(composingEscape);
    expect(composingEscape.defaultPrevented).toBe(false);
    expect(menu.open).toBe(true);

    const modal = container.querySelector('dialog')!;
    modal.open = true;
    const escape = () =>
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });

    const dialogEscape = escape();
    modal.dispatchEvent(dialogEscape);
    expect(dialogEscape.defaultPrevented).toBe(false);
    expect(menu.open).toBe(true);

    modal.open = false;
    const projectAction = menu.querySelector<HTMLButtonElement>('.sb-menu-popover button')!;
    projectAction.focus();
    const projectEscape = escape();
    projectAction.dispatchEvent(projectEscape);
    expect(projectEscape.defaultPrevented).toBe(true);
    expect(menu.open).toBe(false);
    expect(document.activeElement).toBe(summary);

    menu.open = true;
    const taskMenu = container.querySelector<HTMLDetailsElement>('.sb-task-menu')!;
    taskMenu.open = true;
    const taskAction = taskMenu.querySelector<HTMLButtonElement>('.sb-menu-popover button')!;
    taskAction.focus();
    taskAction.dispatchEvent(escape());

    expect(menu.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    expect(taskMenu.open).toBe(true);
  });

  it.each([true, false])(
    'closes before editing and lets both sessions be selected after cancel (multi-folder editor: %s)',
    async (projectMultiFolderUx) => {
      const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
      const close = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
      const previous = useAppStore.getState();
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
      try {
        useAppStore.setState({ projectMultiFolderUx, listProjectFolders: async () => [] });
        const selectTask = vi.fn(async () => true);
        await renderSidebar(undefined, selectTask);
        const menu = projectMenu();
        menu.open = true;

        await act(async () =>
          menu.querySelector<HTMLButtonElement>('.sb-menu-popover button')!.click(),
        );

        expect(container.querySelector('dialog[open]')).not.toBeNull();
        expect(menu.open).toBe(false);
        const cancel = [
          ...container.querySelectorAll<HTMLButtonElement>('dialog[open] button'),
        ].find((button) => button.textContent === 'キャンセル')!;
        await act(async () => cancel.click());
        expect(menu.open).toBe(false);
        for (const id of ['task-1', 'task-2']) {
          const row = container.querySelector<HTMLButtonElement>(
            `[data-task-id="${id}"] .sb-item`,
          )!;
          await act(async () => row.click());
        }
        expect(selectTask.mock.calls).toEqual([['task-1'], ['task-2']]);
      } finally {
        await act(async () => {
          useAppStore.setState({
            projectMultiFolderUx: previous.projectMultiFolderUx,
            listProjectFolders: previous.listProjectFolders,
          });
        });
        for (const [name, descriptor] of [
          ['showModal', showModal],
          ['close', close],
        ] as const) {
          if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor);
          else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
        }
      }
    },
  );
});

describe('archiving a Project while its session is selected', () => {
  const alpha: ProjectSummary = {
    id: 'alpha',
    name: 'Alpha',
    revision: 1,
    taskCount: 2,
    archived: false,
    folderCount: 0,
    primaryFolder: null,
    lastActivityAt: task.createdAt,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
  const beta = { ...alpha, id: 'beta', name: 'Beta', archived: true };
  const selected = { ...task, projectId: alpha.id };
  const second = { ...selected, id: 'task-2' };
  const archivedToggle = () =>
    [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((button) =>
      button.textContent?.includes('アーカイブ済みプロジェクト'),
    )!;
  const archiveDialog = () => container.querySelector<HTMLDialogElement>('.project-dialog')!;
  const submitButton = () =>
    archiveDialog().querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const submitArchive = () => act(async () => submitButton().click());

  const dialogPrototype = HTMLDialogElement.prototype;
  const originalShowModal = Object.getOwnPropertyDescriptor(dialogPrototype, 'showModal');
  const originalClose = Object.getOwnPropertyDescriptor(dialogPrototype, 'close');

  beforeEach(() => {
    // jsdom lacks native modal methods. The archive tests exercise the real form and store.
    Object.defineProperties(dialogPrototype, {
      showModal: {
        configurable: true,
        value(this: HTMLDialogElement) {
          this.open = true;
        },
      },
      close: {
        configurable: true,
        value(this: HTMLDialogElement) {
          this.open = false;
        },
      },
    });
    useAppStore.setState({
      tasks: [selected, second],
      selectedTaskId: selected.id,
      turnByTask: { [selected.id]: runningTurn },
    });
  });

  afterEach(() => {
    for (const [name, descriptor] of [
      ['showModal', originalShowModal],
      ['close', originalClose],
    ] as const) {
      if (descriptor) Object.defineProperty(dialogPrototype, name, descriptor);
      else Reflect.deleteProperty(dialogPrototype, name);
    }
  });
  async function openArchive(projectId = alpha.id) {
    const heading = container.querySelector(`[data-project-heading="${projectId}"]`)!;
    const menu = heading.nextElementSibling!.querySelector<HTMLDetailsElement>('details')!;
    menu.open = true;
    const entry = [...menu.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'アーカイブ',
    )!;
    await act(async () => entry.click());
    expect(archiveDialog().open).toBe(true);
  }

  function setBridge(
    update = vi.fn(async () => ({ ...alpha, archived: true, revision: 2 })),
    list = vi.fn(async () => [alpha, beta]),
  ) {
    const cancel = vi.fn();
    vi.stubGlobal('sprintCoder', { projects: { update, list }, turns: { cancel } });
    return cancel;
  }

  it('keeps the selection and restores the prior closed state after opening and closing search hits', async () => {
    const update = vi.fn(async () => ({ ...alpha, archived: true, revision: 2 }));
    const cancel = setBridge(update);
    useAppStore.setState({ projects: [alpha] });
    await renderSidebar();
    await openArchive();
    await submitArchive();

    expect(update).toHaveBeenCalledExactlyOnceWith({
      projectId: alpha.id,
      expectedRevision: 1,
      archived: true,
    });
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('false');
    expect(useAppStore.getState().selectedTaskId).toBe(selected.id);
    expect(useAppStore.getState().turnByTask[selected.id]).toEqual(runningTurn);
    expect(cancel).not.toHaveBeenCalled();

    await search('Alpha');
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('true');
    await act(async () => archivedToggle().click());
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('false');
    await search('');
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('false');

    await act(async () => archivedToggle().click());
    expect(container.querySelector('[data-task-id="task-2"]')).not.toBeNull();
    await act(async () => archivedToggle().click());
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('false');
  });

  it('expires the automatic suppression once the user selects a different session', async () => {
    setBridge();
    const other = { ...task, id: 'beta-task', projectId: beta.id };
    useAppStore.setState({
      projects: [alpha, { ...beta, archived: false }],
      tasks: [selected, second, other],
    });
    await renderSidebar();
    await openArchive();
    await submitArchive();
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('false');
    await act(async () => useAppStore.setState({ selectedTaskId: other.id }));
    await search('Alpha');
    await act(async () => useAppStore.setState({ selectedTaskId: selected.id }));
    await search('');
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('true');
  });
  it('keeps an explicitly open list open after archiving another Project', async () => {
    setBridge();
    useAppStore.setState({ projects: [alpha, beta] });
    await renderSidebar();
    await act(async () => archivedToggle().click());
    await openArchive();
    await submitArchive();
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('true');
  });

  it('shows the save reason and waits for the refreshed revision before retrying', async () => {
    const reason = 'プロジェクトが別の操作で更新されました。最新状態を読み直してください。';
    const update = vi
      .fn()
      .mockRejectedValueOnce({ code: 'OPERATION_CONFLICT', userMessage: reason, retryable: true })
      .mockResolvedValueOnce({ ...alpha, name: 'Updated Alpha', archived: true, revision: 3 });
    let finishRefresh!: (projects: ProjectSummary[]) => void;
    const list = vi.fn(
      () =>
        new Promise<ProjectSummary[]>((resolve) => {
          finishRefresh = resolve;
        }),
    );
    const cancel = setBridge(update, list);
    useAppStore.setState({ projects: [alpha] });
    await renderSidebar();
    await openArchive();
    await submitArchive();
    expect(archiveDialog().querySelector('[role="alert"]')?.textContent).toContain(reason);
    expect(submitButton().disabled).toBe(true);
    expect(update).toHaveBeenCalledOnce();

    await act(async () => finishRefresh([{ ...alpha, name: 'Updated Alpha', revision: 2 }]));
    expect(archiveDialog().textContent).toContain('Updated Alpha');
    expect(submitButton().textContent).toBe('再試行');
    await submitArchive();
    expect(update).toHaveBeenNthCalledWith(2, {
      projectId: alpha.id,
      expectedRevision: 2,
      archived: true,
    });
    expect(archiveDialog().open).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('reloads after a failed refresh without retrying the mutation until the next press', async () => {
    const update = vi
      .fn()
      .mockRejectedValueOnce(new Error('一時的に保存できませんでした'))
      .mockResolvedValueOnce({ ...alpha, archived: true, revision: 2 });
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error('一覧を取得できませんでした'))
      .mockResolvedValueOnce([alpha]);
    setBridge(update, list);
    useAppStore.setState({ projects: [alpha] });
    await renderSidebar();
    await openArchive();
    await submitArchive();
    expect(archiveDialog().querySelector('[role="alert"]')?.textContent).toContain(
      '一時的に保存できませんでした',
    );
    expect(submitButton().textContent).toBe('一覧を読み直す');

    await submitArchive();
    expect(list).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledOnce();
    expect(submitButton().textContent).toBe('再試行');
    await submitArchive();
    expect(update).toHaveBeenNthCalledWith(2, {
      projectId: alpha.id,
      expectedRevision: 1,
      archived: true,
    });
    expect(archiveDialog().open).toBe(false);
  });

  const cancelArchiveButton = () =>
    [...archiveDialog().querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'キャンセル',
    )!;
  const submitArchiveForm = () =>
    archiveDialog()
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

  it.each([
    ['automatic', 'cancel'],
    ['automatic', 'Escape'],
    ['manual', 'cancel'],
    ['manual', 'Escape'],
  ])(
    'can dismiss a dialog via %s refresh and %s while the list is pending',
    async (mode, method) => {
      const activeBeta = { ...beta, archived: false };
      const update = vi.fn().mockRejectedValueOnce(new Error('保存が競合しました'));
      let finish!: (projects: ProjectSummary[]) => void;
      const list = vi.fn();
      if (mode === 'manual') list.mockRejectedValueOnce(new Error('一覧を取得できませんでした'));
      list.mockImplementationOnce(
        () =>
          new Promise<ProjectSummary[]>((resolve) => {
            finish = resolve;
          }),
      );
      setBridge(update, list);
      useAppStore.setState({ projects: [alpha, activeBeta] });
      await renderSidebar();
      await openArchive();
      await submitArchive();
      if (mode === 'manual') {
        expect(submitButton().textContent).toBe('一覧を読み直す');
        await act(async () => {
          submitArchiveForm();
          submitArchiveForm();
        });
      }

      try {
        expect(useAppStore.getState().projectLoadState).toBe('refreshing');
        expect(submitButton().disabled).toBe(true);
        await act(async () => {
          submitArchiveForm();
        });
        expect(update).toHaveBeenCalledOnce();
        expect(list).toHaveBeenCalledTimes(mode === 'manual' ? 2 : 1);
        if (method === 'cancel') {
          await act(async () => cancelArchiveButton().click());
        } else {
          await act(async () =>
            archiveDialog().dispatchEvent(new Event('cancel', { cancelable: true })),
          );
        }
        expect(archiveDialog().open).toBe(false);
        await openArchive(activeBeta.id);
        expect(archiveDialog().textContent).toContain('Beta');
        expect(archiveDialog().textContent).not.toContain('保存が競合しました');
      } finally {
        await act(async () => finish([{ ...alpha, revision: 2 }, activeBeta]));
      }
      expect(archiveDialog().open).toBe(true);
      expect(archiveDialog().textContent).toContain('Beta');
      expect(archiveDialog().textContent).not.toContain('保存が競合しました');
      expect(update).toHaveBeenCalledOnce();
    },
  );

  it('keeps the dialog protected during a save and ignores a second submission', async () => {
    let finish!: (project: ProjectSummary) => void;
    const saved = new Promise<ProjectSummary>((resolve) => {
      finish = resolve;
    });
    const update = vi.fn(() => saved);
    setBridge(update);
    useAppStore.setState({ projects: [alpha] });
    await renderSidebar();
    await openArchive();
    try {
      await act(async () => {
        submitArchiveForm();
        submitArchiveForm();
      });
      expect(update).toHaveBeenCalledOnce();
      expect(cancelArchiveButton().disabled).toBe(true);
      const escape = new Event('cancel', { cancelable: true });
      await act(async () => archiveDialog().dispatchEvent(escape));
      expect(escape.defaultPrevented).toBe(true);
      expect(archiveDialog().open).toBe(true);
    } finally {
      await act(async () => finish({ ...alpha, archived: true, revision: 2 }));
    }
    expect(archiveDialog().open).toBe(false);
  });
  it('keeps a second Project restored when an earlier list request returns', async () => {
    const restoredBeta = { ...beta, archived: false, revision: 2 };
    const update = vi
      .fn()
      .mockRejectedValueOnce(new Error('保存が競合しました'))
      .mockResolvedValueOnce(restoredBeta);
    let finish!: (projects: ProjectSummary[]) => void;
    const list = vi.fn(
      () =>
        new Promise<ProjectSummary[]>((resolve) => {
          finish = resolve;
        }),
    );
    setBridge(update, list);
    useAppStore.setState({ projects: [alpha, beta] });
    await renderSidebar();
    await openArchive();
    await submitArchive();
    try {
      await act(async () => cancelArchiveButton().click());
      await act(async () => archivedToggle().click());
      const heading = container.querySelector('[data-project-heading="beta"]')!;
      const menu = heading.nextElementSibling!.querySelector<HTMLDetailsElement>('details')!;
      menu.open = true;
      const restore = [...menu.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === '復元',
      )!;
      await act(async () => restore.click());
      expect(update).toHaveBeenNthCalledWith(2, {
        projectId: beta.id,
        expectedRevision: 1,
        archived: false,
      });
      expect(useAppStore.getState().projects).toContainEqual(restoredBeta);
    } finally {
      await act(async () => finish([{ ...alpha, revision: 2 }, beta]));
    }
    expect(useAppStore.getState().projects).toContainEqual(restoredBeta);
  });

  it('keeps a concurrent creation without allowing an archive before the list is current', async () => {
    const created = { ...alpha, id: 'new-project', name: 'New Project' };
    const update = vi.fn(async () => {
      throw new Error('保存が競合しました');
    });
    let finish!: (projects: ProjectSummary[]) => void;
    const list = vi
      .fn(async () => [alpha])
      .mockImplementationOnce(
        () =>
          new Promise<ProjectSummary[]>((resolve) => {
            finish = resolve;
          }),
      );
    const create = vi.fn(async () => created);
    vi.stubGlobal('sprintCoder', { projects: { update, list, create } });
    useAppStore.setState({ projects: [alpha] });
    await renderSidebar();
    await openArchive();
    await submitArchive();
    await act(async () => cancelArchiveButton().click());

    const updatedAlpha = { ...alpha, name: 'Updated Alpha', revision: 2 };
    try {
      await act(async () => {
        await useAppStore.getState().createProject(created.name);
      });
      await openArchive();
      await act(async () => {
        submitArchiveForm();
      });
      expect(update).toHaveBeenCalledOnce();
      expect(submitButton().disabled).toBe(true);
      expect(useAppStore.getState().projectLoadState).toBe('refreshing');
    } finally {
      await act(async () => finish([updatedAlpha]));
    }
    expect(useAppStore.getState().projects).toEqual([created, updatedAlpha]);
    expect(archiveDialog().textContent).toContain('Updated Alpha');
    expect(submitButton().disabled).toBe(false);
  });
  it('won’t resend an outdated revision when the failed dialog is reopened', async () => {
    const update = vi
      .fn()
      .mockRejectedValueOnce(new Error('プロジェクトが更新されました'))
      .mockResolvedValueOnce({ ...alpha, name: 'Renamed Alpha', archived: true, revision: 3 });
    let completeRefresh!: (projects: ProjectSummary[]) => void;
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error('一覧を取得できませんでした'))
      .mockImplementationOnce(
        () =>
          new Promise<ProjectSummary[]>((resolve) => {
            completeRefresh = resolve;
          }),
      );
    setBridge(update, list);
    useAppStore.setState({ projects: [alpha] });
    await renderSidebar();
    await openArchive();
    await submitArchive();
    const cancel = [...archiveDialog().querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'キャンセル',
    )!;
    await act(async () => cancel.click());
    await openArchive();
    await submitArchive();
    expect(update).toHaveBeenCalledOnce();
    expect(submitButton().disabled).toBe(true);

    await act(async () => completeRefresh([{ ...alpha, name: 'Renamed Alpha', revision: 2 }]));
    expect(archiveDialog().textContent).toContain('Renamed Alpha');
    await submitArchive();
    expect(update).toHaveBeenNthCalledWith(2, {
      projectId: alpha.id,
      expectedRevision: 2,
      archived: true,
    });
  });
});

describe('creating a Task from the sidebar', () => {
  it('keeps creating Tasks when the selected Project has not loaded', async () => {
    useAppStore.setState({
      tasks: [{ ...task, projectId: 'unknown-project' }],
      selectedTaskId: task.id,
      projectLoadState: 'error',
    });
    const createTask = await renderSidebar();
    const key = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-new-task-button"]',
    )!;
    await act(async () => key.click());
    expect(createTask).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(key.hasAttribute('aria-describedby')).toBe(true);
  });

  it('does not show the no-folder note when the reusable Task has a workspace', async () => {
    useAppStore.setState({
      tasks: [{ ...task, hasConversation: false, workspacePath: '/workspace' }],
      selectedTaskId: task.id,
    });
    await renderSidebar();
    const key = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-new-task-button"]',
    )!;
    expect(key.hasAttribute('aria-describedby')).toBe(false);
  });

  it.each([
    { projectId: 'project-1', archived: false, expectedProjectId: 'project-1' },
    { projectId: 'project-1', archived: true, expectedProjectId: undefined },
    { projectId: null, archived: false, expectedProjectId: undefined },
  ])(
    'uses the selected Task’s active Project ($projectId, archived: $archived)',
    async ({ projectId, archived, expectedProjectId }) => {
      useAppStore.setState({
        tasks: [{ ...task, projectId }],
        selectedTaskId: task.id,
        projects: [
          {
            id: 'project-1',
            name: 'Project Alpha',
            revision: 1,
            taskCount: 1,
            archived,
            folderCount: 0,
            primaryFolder: null,
            lastActivityAt: task.createdAt,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
          },
        ],
      });
      const createTask = await renderSidebar();
      const key = container.querySelector<HTMLButtonElement>(
        '[data-testid="sidebar-new-task-button"]',
      )!;
      await act(async () => key.click());
      expect(createTask).toHaveBeenCalledExactlyOnceWith(expectedProjectId);
      expect(key.hasAttribute('aria-describedby')).toBe(expectedProjectId === undefined);
    },
  );
});

describe('the Project menu', () => {
  it.each([
    {
      projectMultiFolderUx: true,
      archived: false,
      label: 'プロジェクトを編集（名前・フォルダー）',
    },
    { projectMultiFolderUx: false, archived: false, label: '名前を変更' },
    { projectMultiFolderUx: true, archived: true, label: '名前を変更' },
  ])(
    'offers "$label" (folders: $projectMultiFolderUx, archived: $archived)',
    async ({ projectMultiFolderUx, archived, label }) => {
      const previousFlag = useAppStore.getState().projectMultiFolderUx;
      const project: ProjectSummary = {
        id: 'project-1',
        name: 'Project Alpha',
        revision: 1,
        taskCount: 0,
        archived,
        folderCount: 0,
        primaryFolder: null,
        lastActivityAt: task.createdAt,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      };
      useAppStore.setState({ projects: [project], projectMultiFolderUx });
      try {
        await renderSidebar();
        if (archived) await search(project.name);
        const menu = container.querySelector(`[id="project-${project.id}"] + .sb-project-actions`);
        const labels = [...(menu?.querySelectorAll('.sb-menu-popover button') ?? [])].map(
          (button) => button.textContent,
        );
        expect(labels).toEqual([label, archived ? '復元' : 'アーカイブ']);
      } finally {
        await act(async () => useAppStore.setState({ projectMultiFolderUx: previousFlag }));
      }
    },
  );
});

describe('a Task row’s end column', () => {
  const approval = { id: 'approval-1' } as ApprovalSummary;

  async function renderRow(row: TaskSummary, selected: boolean) {
    await act(async () =>
      root.render(
        <TaskRow
          task={row}
          selectedTaskId={selected ? row.id : 'other'}
          onSelect={vi.fn()}
          canManage
          canMove={false}
          activeProjects={[]}
          onMove={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleArchive={vi.fn()}
        />,
      ),
    );
  }

  it('says the selected Task waits for an approval, in a different shape from running', async () => {
    useAppStore.setState({
      turnByTask: { 'task-1': runningTurn },
      approvalsByTask: { 'task-1': [approval] },
    });
    await renderRow(task, true);
    expect(container.querySelector('[aria-label="承認待ち"]')?.getAttribute('role')).toBe('status');
    expect(container.querySelector('[aria-label="実行中"]')).toBeNull();
    // The answer is given: the Turn runs again.
    await act(async () => useAppStore.setState({ approvalsByTask: { 'task-1': [] } }));
    expect(container.querySelector('[aria-label="承認待ち"]')).toBeNull();
    expect(container.querySelector('[aria-label="実行中"]')).not.toBeNull();
  });

  it('does not say so for a Task that is not selected: its approvals are not followed', async () => {
    // What is left in the store from when the Task was last open may be answered since.
    useAppStore.setState({ approvalsByTask: { 'task-1': [approval] } });
    await renderRow({ ...task, activeTurnId: 'turn-1' }, false);
    expect(container.querySelector('[aria-label="承認待ち"]')).toBeNull();
    expect(container.querySelector('[aria-label="実行中"]')).not.toBeNull();
  });

  it('does not say a finished Turn waits', async () => {
    useAppStore.setState({
      turnByTask: { 'task-1': { ...runningTurn, status: 'completed' } },
      approvalsByTask: { 'task-1': [approval] },
    });
    await renderRow(task, true);
    expect(container.querySelector('[aria-label="承認待ち"]')).toBeNull();
    expect(container.querySelector('[aria-label="完了"]')).not.toBeNull();
  });

  it('keeps the title the row button’s whole name, with pin and 未開始 beside it', async () => {
    await renderRow({ ...task, pinned: true, hasConversation: false }, false);
    const button = container.querySelector<HTMLButtonElement>('.sb-item')!;
    expect(button.querySelector('.sb-item-title')?.textContent).toBe('ログイン画面を直す');
    expect(button.querySelector('.sb-item-meta')?.textContent).toBe('未開始');
    expect(button.querySelector('.sb-item-meta svg')).not.toBeNull();
  });

  it('draws waiting as its own mark', () => {
    const markup = renderToStaticMarkup(<TaskActivityIndicator activity="waiting" />);
    expect(markup).toContain('sb-task-activity--waiting');
    expect(markup).toContain('aria-label="承認待ち"');
  });
});

// The contrast audit (lib/contrast.test.ts) is over tokens. A literal colour here would pass it
// unseen, so the panel's stylesheet may name colours by token only.
describe('sidebar.css', () => {
  const css = readFileSync(join(__dirname, '..', 'sidebar.css'), 'utf8');

  it('names every colour by token', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  });

  it('leaves nothing transformed after a list opens, so the menus’ fixed popovers stay put', () => {
    // A transformed ancestor becomes the containing block of a `position: fixed` descendant.
    const open = /@keyframes sb-open\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(open).toContain('from');
    expect(open).not.toMatch(/\bto\b\s*\{/);
    const tasks = /\.sb-project-tasks\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(tasks).toMatch(/animation:\s*sb-open/);
    expect(tasks).not.toMatch(/forwards|both/);
  });

  it('stops the running ring for people who asked for less motion', () => {
    const reduced = /@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1];
    expect(reduced).toContain('.sb-task-activity--running');
    expect(reduced).toMatch(/animation:\s*none/);
  });
});
