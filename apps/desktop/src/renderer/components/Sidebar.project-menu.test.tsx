// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sidebar } from './Sidebar';
import { TaskBoundaryProvider } from './TaskBoundary';
import { useAppStore } from '../store/appStore';
import type { ProjectSummary, TaskSummary } from '../types/sprint-coder';

const project: ProjectSummary = {
  id: 'project-1',
  name: 'Project Alpha',
  revision: 1,
  taskCount: 2,
  archived: false,
  folderCount: 0,
  primaryFolder: null,
  lastActivityAt: '2026-12-14T00:00:00.000Z',
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

function task(id: string, title: string): TaskSummary {
  return {
    id,
    projectId: project.id,
    title,
    pinned: false,
    archived: false,
    goal: null,
    goalState: null,
    workspacePath: null,
    localOnly: false,
    hasConversation: true,
    activeTurnId: null,
    runningWork: null,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  };
}

const first = task('task-1', '一件目');
const second = task('task-2', '二件目');

const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');

beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement): void {
      this.setAttribute('open', '');
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement): void {
      this.removeAttribute('open');
    },
  });
});

afterAll(() => {
  for (const [name, descriptor] of [
    ['showModal', originalShowModal],
    ['close', originalClose],
  ] as const) {
    if (descriptor === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, name);
    else Object.defineProperty(HTMLDialogElement.prototype, name, descriptor);
  }
});

let container: HTMLDivElement;
let root: Root;
let selectTask: ReturnType<typeof vi.fn>;
let update: ReturnType<typeof vi.fn>;
let cancel: ReturnType<typeof vi.fn>;
const initial = useAppStore.getState();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(0), 0),
  );
  update = vi.fn(async (input: { projectId: string; archived?: boolean; name?: string }) => ({
    ...project,
    revision: project.revision + 1,
    archived: input.archived ?? project.archived,
  }));
  cancel = vi.fn();
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: { projects: { update }, turns: { cancel } },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  useAppStore.setState({
    tasks: [first, second],
    projects: [project],
    projectLoadState: 'ready',
    projectMultiFolderUx: false,
    selectedTaskId: first.id,
    turnByTask: {},
    approvalsByTask: {},
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useAppStore.setState(initial, true);
  Reflect.deleteProperty(window, 'sprintCoder');
  vi.unstubAllGlobals();
});

async function renderSidebar() {
  selectTask = vi.fn(async () => true);
  await act(async () =>
    root.render(
      <TaskBoundaryProvider value={{ selectTask, createTask: vi.fn(async () => null) }}>
        <Sidebar />
      </TaskBoundaryProvider>,
    ),
  );
}

const menu = () =>
  container.querySelector<HTMLDetailsElement>(
    `[id="project-${project.id}"] + .sb-project-actions .sb-menu`,
  )!;
const summary = () => menu().querySelector<HTMLElement>('summary')!;
const heading = () => container.querySelector<HTMLButtonElement>(`[id="project-${project.id}"]`)!;
const item = (label: string) =>
  [...menu().querySelectorAll<HTMLButtonElement>('.sb-menu-popover button')].find(
    (button) => button.textContent === label,
  )!;
const row = (taskId: string) =>
  container.querySelector<HTMLButtonElement>(`[data-task-id="${taskId}"] .sb-item`);

async function openMenu() {
  await act(async () => {
    menu().open = true;
  });
  expect(menu().open).toBe(true);
}

async function press(target: Element) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

// Issue #1629: the Project menu must not stay over the Sessions below it.
describe('the Project menu closes', () => {
  it('when the Project name is pressed, and both Sessions can then be chosen', async () => {
    // Nothing selected: a Project holding the selected Session is held open on this base (its
    // manual folding is PR #1624's change, not this one's).
    useAppStore.setState({ selectedTaskId: null });
    await renderSidebar();
    await openMenu();
    await press(heading());
    expect(menu().open).toBe(false);
    expect(heading().getAttribute('aria-expanded')).toBe('false');
    await press(heading());
    expect(heading().getAttribute('aria-expanded')).toBe('true');
    await press(row(first.id)!);
    await press(row(second.id)!);
    expect(selectTask.mock.calls.map(([taskId]) => taskId)).toEqual([first.id, second.id]);
  });

  it('when the Project name is used from the keyboard', async () => {
    await renderSidebar();
    await openMenu();
    await act(async () => heading().click());
    expect(menu().open).toBe(false);
  });

  it('on a press outside it, and the press still reaches its target', async () => {
    await renderSidebar();
    await openMenu();
    await press(row(second.id)!);
    expect(menu().open).toBe(false);
    expect(selectTask).toHaveBeenCalledExactlyOnceWith(second.id);
  });

  it('not on a press inside it', async () => {
    await renderSidebar();
    await openMenu();
    await act(async () => {
      menu()
        .querySelector('.sb-menu-popover')!
        .dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(menu().open).toBe(true);
  });

  it('on Escape, returning focus to its button', async () => {
    await renderSidebar();
    await openMenu();
    item('名前を変更').focus();
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => document.activeElement!.dispatchEvent(event));
    expect(menu().open).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(summary());
  });

  it.each([false, true])(
    'when an item opens an editor (folders: %s), and stays closed after it',
    async (projectMultiFolderUx) => {
      useAppStore.setState({ projectMultiFolderUx });
      await renderSidebar();
      await openMenu();
      await act(async () =>
        item(
          projectMultiFolderUx ? 'プロジェクトを編集（名前・フォルダー）' : '名前を変更',
        ).click(),
      );
      expect(menu().open).toBe(false);
      expect(row(first.id)).not.toBeNull();
      expect(row(second.id)).not.toBeNull();
    },
  );
});

// Issue #1630: a Project whose Session is open can still leave the list.
describe('archiving a Project while one of its Sessions is open', () => {
  async function archive() {
    await openMenu();
    await act(async () => item('アーカイブ').click());
    expect(menu().open).toBe(false);
    const dialog = container.querySelector<HTMLDialogElement>('dialog.project-dialog')!;
    expect(dialog.textContent).toContain('開いているセッションを閉じる必要はなく');
    const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submit.click());
    await act(async () => {
      useAppStore.setState({ projects: [{ ...project, revision: 2, archived: true }] });
    });
  }

  const archivedToggle = () =>
    container.querySelector<HTMLButtonElement>('[data-archived-projects-toggle]')!;

  it('takes it out of the list without closing the Session, and keeps the list closed', async () => {
    await renderSidebar();
    await archive();
    expect(update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectId: project.id, expectedRevision: 1, archived: true }),
    );
    expect(useAppStore.getState().selectedTaskId).toBe(first.id);
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('false');
    expect(heading()).toBeNull();
    expect(row(first.id)).toBeNull();
    expect(
      container.querySelector('[data-testid="sidebar-project-notice"]')?.textContent,
    ).toContain('「Project Alpha」をアーカイブしました');

    // Opened, it shows the Project and its Sessions; closed again, it stays closed even though
    // the selected Session is inside it.
    await act(async () => archivedToggle().click());
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('true');
    expect(row(first.id)).not.toBeNull();
    expect(row(second.id)).not.toBeNull();
    await act(async () => archivedToggle().click());
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('false');
    expect(row(first.id)).toBeNull();
  });

  it('still shows the archived Project when it is searched for afterwards', async () => {
    await renderSidebar();
    await archive();
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('false');

    const input = container.querySelector<HTMLInputElement>('.sb-search input')!;
    const type = async (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await type('Alpha');
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('true');
    expect(heading()).not.toBeNull();
    // Clearing the search goes back to the list as it was left: closed.
    await type('');
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('false');
  });

  it('does not stop the Session’s running work', async () => {
    useAppStore.setState({
      turnByTask: {
        [first.id]: {
          turnId: 'turn-1',
          status: 'running',
          stage: 'executing',
          runtimeStarting: false,
          reachedStageIndex: 2,
          startedAt: 0,
          streamingMessageId: null,
          streamingContent: '',
        },
      },
    });
    await renderSidebar();
    await archive();
    expect(update).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(useAppStore.getState().turnByTask[first.id]?.status).toBe('running');
  });

  it('works the same when another Project’s Session is open', async () => {
    const other = { ...task('task-3', '別のプロジェクト'), projectId: 'project-2' };
    useAppStore.setState({
      tasks: [first, second, other],
      projects: [project, { ...project, id: 'project-2', name: 'Project Beta', taskCount: 1 }],
      selectedTaskId: other.id,
    });
    await renderSidebar();
    await act(async () => {
      menu().open = true;
    });
    await act(async () => item('アーカイブ').click());
    const dialog = container.querySelector<HTMLDialogElement>('dialog.project-dialog')!;
    await act(async () =>
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
    );
    await act(async () => {
      useAppStore.setState({
        projects: [
          { ...project, revision: 2, archived: true },
          { ...project, id: 'project-2', name: 'Project Beta', taskCount: 1 },
        ],
      });
    });
    expect(archivedToggle().getAttribute('aria-expanded')).toBe('false');
    expect(row(first.id)).toBeNull();
    expect(row(other.id)).not.toBeNull();
  });
});
