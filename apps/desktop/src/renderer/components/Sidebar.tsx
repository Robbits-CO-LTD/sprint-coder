import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { taskHasRunningWork, taskRunningWorkArchiveRefusal } from '@sprint-coder/contracts';
import { showUnassignedTaskWorkspaceNote, useAppStore } from '../store/appStore';
import {
  projectSidebarProjection,
  taskFallbackProjection,
  type ProjectSidebarGroup,
} from '../lib/project-sidebar';
import { formatRelativeAge } from '../lib/relative-age';
import {
  Archive,
  ArchiveRestore,
  ArrowRightLeft,
  Check,
  ChevronDown,
  Folder,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Square,
  TriangleAlert,
  X,
} from './icons';
import { useTaskBoundary } from './TaskBoundary';
import type { ProjectSummary, TaskRunningWork, TaskSummary } from '../types/sprint-coder';
import type { TurnStatus } from '../store/appStore';
import { ProjectEditorDialog } from './ProjectEditorDialog';

const COLLAPSED_PROJECTS_KEY = 'sprint-coder:collapsed-projects';
const OPEN_PROJECT_MENU = '.sb-project-menu[open]';

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(interval);
  }, [intervalMs]);
  return now;
}

function readCollapsedProjects(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_PROJECTS_KEY) ?? '[]');
    return new Set(
      Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [],
    );
  } catch {
    return new Set();
  }
}

function writeCollapsedProjects(projectIds: Set<string>): void {
  try {
    window.localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...projectIds]));
  } catch {
    // The preference is optional (private browsing / blocked storage); the sidebar still works.
  }
}

type DialogState =
  | { kind: 'create-project' }
  | { kind: 'rename-project'; project: ProjectSummary }
  | { kind: 'archive-project'; project: ProjectSummary }
  | { kind: 'move-task'; task: TaskSummary }
  | null;

type PendingFocus = {
  frame: number | null;
  observer: MutationObserver | null;
  timeout: ReturnType<typeof setTimeout> | null;
};

export function Sidebar({
  inert,
  collapsed = false,
  onOpenSettings,
}: {
  inert?: boolean;
  collapsed?: boolean;
  onOpenSettings?: (() => void) | undefined;
} = {}) {
  const tasks = useAppStore((s) => s.tasks);
  const projects = useAppStore((s) => s.projects);
  const projectLoadState = useAppStore((s) => s.projectLoadState);
  const projectLoadError = useAppStore((s) => s.projectLoadError);
  const projectMultiFolderUx = useAppStore((s) => s.projectMultiFolderUx);
  const refreshProjects = useAppStore((s) => s.refreshProjects);
  const createProject = useAppStore((s) => s.createProject);
  const updateProject = useAppStore((s) => s.updateProject);
  const assignTask = useAppStore((s) => s.assignTaskToProject);
  const unassignTask = useAppStore((s) => s.unassignTaskFromProject);
  const selectedTaskId = useAppStore((s) => s.selectedTaskId);
  const setPinned = useAppStore((s) => s.setPinned);
  const setArchived = useAppStore((s) => s.setArchived);
  const refreshTaskRunningWork = useAppStore((s) => s.refreshTaskRunningWork);
  const { selectTask, createTask } = useTaskBoundary();
  const now = useNow(60_000);
  const newTaskWorkspaceNoteId = useId();
  const projectMenuGroup = useId();
  const [query, setQuery] = useState('');
  const [collapsedProjects, setCollapsedProjects] = useState(readCollapsedProjects);
  const [archivedProjectsPreference, setArchivedProjectsPreference] = useState<boolean | null>(
    null,
  );
  const [archivedSearchPreference, setArchivedSearchPreference] = useState<boolean | null>(null);
  const [archiveSuppressedForTask, setArchiveSuppressedForTask] = useState<string | null>(null);
  const [archivedTaskGroups, setArchivedTaskGroups] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<DialogState>(null);
  const [editorProject, setEditorProject] = useState<ProjectSummary | null | undefined>(undefined);
  const [dialogValue, setDialogValue] = useState('');
  const [moveTarget, setMoveTarget] = useState('');
  const [pending, setPending] = useState(false);
  const [archiveNotice, setArchiveNotice] = useState<ArchiveNotice | null>(null);
  const [projectArchiveError, setProjectArchiveError] = useState<string | null>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pendingFocusRef = useRef<PendingFocus | null>(null);
  const submittingDialogRef = useRef(false);

  const selectedProjectId = tasks.find((task) => task.id === selectedTaskId)?.projectId;
  const newTaskProjectId = projects.find(
    (project) => project.id === selectedProjectId && !project.archived,
  )?.id;
  const showWorkspaceNote = useAppStore(
    (state) => newTaskProjectId === undefined && showUnassignedTaskWorkspaceNote(state),
  );

  const projection = useMemo(
    () => projectSidebarProjection(projects, tasks, query, selectedTaskId),
    [projects, tasks, query, selectedTaskId],
  );
  const searching = query.trim() !== '';
  const archivedProjectsExpanded = searching
    ? (archivedSearchPreference ?? projection.forceArchivedProjectsExpanded)
    : (archivedProjectsPreference ??
      (projection.forceArchivedProjectsExpanded && archiveSuppressedForTask !== selectedTaskId));
  const changeQuery = (next: string): void => {
    setQuery(next);
    setArchivedSearchPreference(null);
  };
  const fallbackProjection = useMemo(
    () => taskFallbackProjection(tasks, query, selectedTaskId),
    [tasks, query, selectedTaskId],
  );

  useEffect(
    () =>
      useAppStore.subscribe((next, previous) => {
        if (next.selectedTaskId !== previous.selectedTaskId) setArchiveSuppressedForTask(null);
      }),
    [],
  );
  useEffect(() => {
    const element = dialogRef.current;
    if (dialog !== null && element && !element.open) element.showModal();
    if (dialog === null && element?.open) element.close();
  }, [dialog]);

  useEffect(
    () => () => {
      const pendingFocus = pendingFocusRef.current;
      if (pendingFocus?.frame != null) cancelAnimationFrame(pendingFocus.frame);
      pendingFocus?.observer?.disconnect();
      if (pendingFocus?.timeout != null) clearTimeout(pendingFocus.timeout);
      pendingFocusRef.current = null;
    },
    [],
  );

  useEffect(() => {
    const dismissOnPointerDown = (event: PointerEvent): void => {
      const menu = sidebarRef.current?.querySelector<HTMLDetailsElement>(OPEN_PROJECT_MENU);
      if (menu && event.target instanceof Node && !menu.contains(event.target)) {
        menu.open = false;
      }
    };

    const dismissOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const menu = sidebarRef.current?.querySelector<HTMLDetailsElement>(OPEN_PROJECT_MENU);
      if (!menu || document.querySelector('dialog[open]')) return;

      menu.open = false;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        !menu.contains(target) &&
        target.matches(':read-write')
      ) {
        return;
      }

      event.preventDefault();
      menu.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true });
    };

    document.addEventListener('pointerdown', dismissOnPointerDown, true);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', dismissOnPointerDown, true);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, []);

  const focusLater = (selector: string, fallback = '[data-testid="sidebar-new-task-button"]') => {
    // Project mutations cross the IPC/store boundary, so the target can appear after more than two
    // animation frames on a busy Windows machine. Focusing the fallback immediately loses the
    // keyboard position even though the requested heading appears a moment later. Observe the
    // sidebar until the exact target is committed, with a bounded fallback for genuine failures.
    const previous = pendingFocusRef.current;
    if (previous?.frame != null) cancelAnimationFrame(previous.frame);
    previous?.observer?.disconnect();
    if (previous?.timeout != null) clearTimeout(previous.timeout);

    const origin = document.activeElement;
    const request: PendingFocus = { frame: null, observer: null, timeout: null };
    const stillOwnsFocus = (): boolean => {
      const active = document.activeElement;
      return active === origin || active === document.body;
    };
    const cancel = (): void => {
      if (pendingFocusRef.current !== request) return;
      if (request.frame !== null) cancelAnimationFrame(request.frame);
      request.observer?.disconnect();
      if (request.timeout !== null) clearTimeout(request.timeout);
      pendingFocusRef.current = null;
    };
    const focusTarget = (): boolean => {
      if (!stillOwnsFocus()) return false;
      const target = document.querySelector<HTMLElement>(selector);
      if (target === null) return false;
      target.focus({ preventScroll: false });
      return true;
    };
    pendingFocusRef.current = request;
    request.frame = requestAnimationFrame(() => {
      request.frame = null;
      if (focusTarget()) {
        cancel();
        return;
      }
      const observer = new MutationObserver(() => {
        if (!stillOwnsFocus() || focusTarget()) cancel();
      });
      request.observer = observer;
      observer.observe(document.body, { childList: true, subtree: true });
      request.timeout = setTimeout(() => {
        if (stillOwnsFocus())
          document.querySelector<HTMLElement>(fallback)?.focus({ preventScroll: false });
        cancel();
      }, 2_000);
    });
  };

  const completeDialog = (focusSelector: string): void => {
    // Close synchronously first: native <dialog> restores its opener on close. Focusing before that
    // restoration would be immediately overwritten and strand keyboard users on the old menu.
    dialogRef.current?.close();
    setDialog(null);
    focusLater(focusSelector);
  };

  const closeOpenMenus = (selector = '.sb-menu[open]'): void => {
    document
      .querySelectorAll<HTMLDetailsElement>(selector)
      .forEach((menu) => menu.removeAttribute('open'));
  };

  const openDialog = (next: Exclude<DialogState, null>): void => {
    closeOpenMenus();
    setProjectArchiveError(null);
    setDialogValue(next.kind === 'rename-project' ? next.project.name : '');
    setMoveTarget(next.kind === 'move-task' ? (next.task.projectId ?? '') : '');
    setDialog(next);
  };

  const closeDialog = (): void => {
    if (submittingDialogRef.current) return;
    setDialog(null);
  };

  const toggleProject = (projectId: string): void => {
    closeOpenMenus(OPEN_PROJECT_MENU);
    setCollapsedProjects((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      writeCollapsedProjects(next);
      return next;
    });
  };

  const ensureProjectExpanded = (projectId: string): void => {
    setCollapsedProjects((current) => {
      if (!current.has(projectId)) return current;
      const next = new Set(current);
      next.delete(projectId);
      writeCollapsedProjects(next);
      return next;
    });
  };

  const archiveProject = dialog?.kind === 'archive-project' ? dialog.project : undefined;
  const refreshedArchiveProject =
    archiveProject && projectLoadState === 'ready'
      ? projects.find(({ id }) => id === archiveProject.id)
      : undefined;
  const archiveCanSubmit = refreshedArchiveProject?.archived === false;
  const archiveRefreshing = projectLoadState === 'loading' || projectLoadState === 'refreshing';
  const reloadBeforeArchive =
    !!archiveProject && !archiveRefreshing && projectLoadState !== 'ready';
  const archiveSubmitLabel = reloadBeforeArchive
    ? '一覧を読み直す'
    : archiveCanSubmit && projectArchiveError !== null
      ? '再試行'
      : undefined;
  let archiveRetryHint = 'このプロジェクトは現在アーカイブできません。';
  if (pending || archiveRefreshing) archiveRetryHint = 'プロジェクト一覧を確認中です。';
  else if (archiveCanSubmit) archiveRetryHint = '最新の内容を確認して再試行できます。';
  else if (reloadBeforeArchive) archiveRetryHint = 'プロジェクト一覧を読み直してください。';
  const submitDialog = async (): Promise<void> => {
    if (dialog === null || submittingDialogRef.current) return;
    if (reloadBeforeArchive) {
      // The list can reload without keeping the confirmation dialog locked.
      const { projectLoadState: loadState } = useAppStore.getState();
      if (loadState !== 'loading' && loadState !== 'refreshing') void refreshProjects();
      return;
    }

    submittingDialogRef.current = true;
    setPending(true);
    try {
      if (dialog.kind === 'create-project') {
        const created = await createProject(dialogValue);
        if (created === null) return;
        ensureProjectExpanded(created.id);
        completeDialog(`[data-project-heading="${created.id}"]`);
      } else if (dialog.kind === 'rename-project') {
        const updated = await updateProject(dialog.project.id, dialog.project.revision, {
          name: dialogValue,
        });
        if (updated === null) return;
        completeDialog(`[data-project-heading="${updated.id}"]`);
      } else if (dialog.kind === 'archive-project') {
        const current = useAppStore.getState();
        const refreshed = current.projects.find(({ id }) => id === dialog.project.id);
        if (
          current.projectLoadState !== 'ready' ||
          !refreshedArchiveProject ||
          !refreshed ||
          refreshed.archived ||
          refreshed.revision !== refreshedArchiveProject.revision
        ) {
          return;
        }
        const updated = await updateProject(
          refreshed.id,
          refreshed.revision,
          { archived: true },
          setProjectArchiveError,
        );
        if (updated === null) return;
        const { tasks: latestTasks, selectedTaskId: latestTaskId } = useAppStore.getState();
        if (
          latestTasks.some(({ id, projectId }) => id === latestTaskId && projectId === updated.id)
        ) {
          setArchiveSuppressedForTask(latestTaskId);
        }
        completeDialog('[data-archived-projects-toggle]');
      } else {
        const updated =
          moveTarget === ''
            ? await unassignTask(dialog.task.id)
            : await assignTask(dialog.task.id, moveTarget);
        if (updated === null) return;
        if (updated.projectId !== null) ensureProjectExpanded(updated.projectId);
        completeDialog(`[data-task-id="${updated.id}"]`);
      }
    } finally {
      submittingDialogRef.current = false;
      setPending(false);
    }
  };

  const restoreProject = async (project: ProjectSummary): Promise<void> => {
    closeOpenMenus();
    const updated = await updateProject(project.id, project.revision, { archived: false });
    if (updated === null) return;
    ensureProjectExpanded(updated.id);
    focusLater(`[data-project-heading="${updated.id}"]`);
  };

  const initialProjectFailure = projectLoadState === 'loading' || projectLoadState === 'error';
  const showFallbackTasks = initialProjectFailure || projectLoadState === 'unavailable';
  const canManageProjects = projectLoadState !== 'unavailable' && !initialProjectFailure;
  const hasAnything =
    projection.activeProjects.length > 0 ||
    projection.unassignedTasks.length > 0 ||
    projection.unassignedArchivedTasks.length > 0 ||
    projection.archivedProjects.length > 0;
  const rowProps = {
    now,
    selectedTaskId,
    onSelect: (taskId: string) => void selectTask(taskId),
    canManage: typeof window.sprintCoder?.tasks?.setPinned === 'function',
    canMove: canManageProjects,
    activeProjects: projects.filter((project) => !project.archived),
    onMove: (task: TaskSummary) => openDialog({ kind: 'move-task', task }),
    onTogglePin: (task: TaskSummary) => void setPinned(task.id, !task.pinned),
    onToggleArchive: (task: TaskSummary) => {
      setArchiveNotice(null);
      void setArchived(task.id, !task.archived).then((refusal) => {
        // Main still refuses when the row thought the Task idle (it started moving meanwhile).
        if (refusal === null) return;
        setArchiveNotice({ taskId: task.id, message: refusal });
        // What moves now, so the row offers the stop that applies (commands, issue #1225).
        void refreshTaskRunningWork(task.id);
      });
    },
    archiveNotice,
    onDismissArchiveNotice: () => setArchiveNotice(null),
  };

  return (
    <nav
      ref={sidebarRef}
      className="sidebar"
      data-testid="sidebar"
      aria-label="タスク履歴"
      aria-hidden={collapsed || undefined}
      inert={inert}
    >
      <div className="sb-new-row">
        <button
          type="button"
          className="sb-new"
          data-testid="sidebar-new-task-button"
          aria-describedby={showWorkspaceNote ? newTaskWorkspaceNoteId : undefined}
          onClick={() => void createTask(newTaskProjectId)}
        >
          <Plus size={16} /> 新規タスク
        </button>
        {showWorkspaceNote && (
          <p className="sb-new-hint" id={newTaskWorkspaceNoteId}>
            新しく作るタスクには作業フォルダーがありません。
          </p>
        )}
      </div>
      <div className="sb-search">
        <Search size={16} />
        <input
          type="search"
          value={query}
          onChange={(event) => changeQuery(event.target.value)}
          placeholder="プロジェクト・タスクを検索…"
          aria-label="プロジェクト・タスクを検索"
        />
      </div>
      <div className="sb-scroll">
        {projectLoadState === 'refreshing' && (
          <div className="sb-status">プロジェクトを更新中…</div>
        )}
        {projectLoadState === 'unavailable' && (
          <div className="sb-status" role="status">
            プロジェクト機能はこの環境では利用できません。
          </div>
        )}
        {projectLoadState === 'stale' && (
          <div className="sb-status sb-status--warning" role="status">
            プロジェクトの更新に失敗しました。前回の結果を表示しています。
            <button type="button" onClick={() => void refreshProjects()}>
              再試行
            </button>
          </div>
        )}
        {showFallbackTasks ? (
          <>
            {initialProjectFailure && (
              <div className="sb-status" role={projectLoadState === 'error' ? 'alert' : 'status'}>
                {projectLoadState === 'loading' ? (
                  'プロジェクトを読み込み中…'
                ) : (
                  <>
                    プロジェクトを読み込めませんでした。
                    {projectLoadError && <span className="sr-only">{projectLoadError}</span>}
                    <button type="button" onClick={() => void refreshProjects()}>
                      再試行
                    </button>
                  </>
                )}
              </div>
            )}
            {(fallbackProjection.tasks.length > 0 ||
              fallbackProjection.archivedTasks.length > 0) && (
              <section aria-labelledby="fallback-tasks-heading">
                <div className="sb-section" id="fallback-tasks-heading">
                  タスク
                </div>
                {fallbackProjection.tasks.map((task) => (
                  <TaskRow key={task.id} task={task} {...rowProps} />
                ))}
                <ArchivedTasks
                  tasks={fallbackProjection.archivedTasks}
                  expanded={
                    archivedTaskGroups.has('fallback') || fallbackProjection.forceArchivedExpanded
                  }
                  onToggle={() =>
                    setArchivedTaskGroups((current) => {
                      const next = new Set(current);
                      if (next.has('fallback')) next.delete('fallback');
                      else next.add('fallback');
                      return next;
                    })
                  }
                  {...rowProps}
                />
              </section>
            )}
          </>
        ) : !hasAnything ? (
          query.trim() !== '' ? (
            // A search that finds nothing is not an empty history: say so, and offer the way back.
            <div className="sb-empty" role="status">
              <p className="sb-empty-title">一致するプロジェクト・タスクはありません</p>
              <button type="button" className="sb-empty-link" onClick={() => changeQuery('')}>
                検索をクリア
              </button>
            </div>
          ) : (
            <div className="sb-empty">
              <p className="sb-empty-title">タスクはまだありません</p>
              {/* Points at the key right above it; a second button here would be the window's
                  third way to do the same thing. */}
              <p className="sb-empty-hint">「新規タスク」から始められます。</p>
            </div>
          )
        ) : (
          <>
            {projection.activeProjects.length > 0 && <div className="sb-section">プロジェクト</div>}
            {projection.activeProjects.map((group) => (
              <ProjectGroup
                key={group.project.id}
                group={group}
                menuGroup={projectMenuGroup}
                expanded={!collapsedProjects.has(group.project.id) || group.forceExpanded}
                archivedExpanded={
                  archivedTaskGroups.has(group.project.id) || group.forceArchivedExpanded
                }
                onToggle={() => toggleProject(group.project.id)}
                onToggleArchived={() =>
                  setArchivedTaskGroups((current) => {
                    const next = new Set(current);
                    if (next.has(group.project.id)) next.delete(group.project.id);
                    else next.add(group.project.id);
                    return next;
                  })
                }
                onCreateTask={() => {
                  ensureProjectExpanded(group.project.id);
                  void createTask(group.project.id).then((created) => {
                    if (created !== null) focusLater(`[data-task-id="${created.id}"]`);
                  });
                }}
                editLabel={
                  projectMultiFolderUx ? 'プロジェクトを編集（名前・フォルダー）' : undefined
                }
                onEdit={(opener) => {
                  if (projectMultiFolderUx) {
                    closeOpenMenus();
                    // Preserve a visible opener for the native dialog's focus restoration.
                    opener?.focus({ preventScroll: true });
                    setEditorProject(group.project);
                  } else {
                    openDialog({ kind: 'rename-project', project: group.project });
                  }
                }}
                onArchive={() => openDialog({ kind: 'archive-project', project: group.project })}
                {...rowProps}
              />
            ))}
            {(projection.unassignedTasks.length > 0 ||
              projection.unassignedArchivedTasks.length > 0) && (
              <section aria-labelledby="unassigned-heading">
                <div className="sb-section" id="unassigned-heading">
                  プロジェクトなし
                </div>
                {projection.unassignedTasks.map((task) => (
                  <TaskRow key={task.id} task={task} {...rowProps} />
                ))}
                <ArchivedTasks
                  tasks={projection.unassignedArchivedTasks}
                  expanded={
                    archivedTaskGroups.has('unassigned') ||
                    projection.forceUnassignedArchivedExpanded
                  }
                  onToggle={() =>
                    setArchivedTaskGroups((current) => {
                      const next = new Set(current);
                      if (next.has('unassigned')) next.delete('unassigned');
                      else next.add('unassigned');
                      return next;
                    })
                  }
                  {...rowProps}
                />
              </section>
            )}
            {projection.archivedProjects.length > 0 && (
              <section>
                <button
                  type="button"
                  className="sb-section sb-section--toggle"
                  data-archived-projects-toggle=""
                  aria-expanded={archivedProjectsExpanded}
                  onClick={() => {
                    const setPreference = searching
                      ? setArchivedSearchPreference
                      : setArchivedProjectsPreference;
                    setPreference(!archivedProjectsExpanded);
                  }}
                >
                  アーカイブ済みプロジェクト（{projection.archivedProjects.length}件）
                  <Chevron />
                </button>
                {archivedProjectsExpanded &&
                  projection.archivedProjects.map((group) => (
                    <ProjectGroup
                      key={group.project.id}
                      group={group}
                      menuGroup={projectMenuGroup}
                      expanded={!collapsedProjects.has(group.project.id) || group.forceExpanded}
                      archivedExpanded={
                        archivedTaskGroups.has(group.project.id) || group.forceArchivedExpanded
                      }
                      onToggle={() => toggleProject(group.project.id)}
                      onToggleArchived={() =>
                        setArchivedTaskGroups((current) => {
                          const next = new Set(current);
                          if (next.has(group.project.id)) next.delete(group.project.id);
                          else next.add(group.project.id);
                          return next;
                        })
                      }
                      onEdit={() => openDialog({ kind: 'rename-project', project: group.project })}
                      onRestore={() => void restoreProject(group.project)}
                      {...rowProps}
                    />
                  ))}
              </section>
            )}
          </>
        )}
      </div>
      <button
        type="button"
        className="sb-footer"
        data-testid="sidebar-settings-button"
        onClick={onOpenSettings}
        disabled={onOpenSettings === undefined}
        title={onOpenSettings === undefined ? '設定は利用できません' : undefined}
      >
        <Settings size={16} /> 設定
      </button>

      <dialog
        ref={dialogRef}
        className="project-dialog"
        onCancel={(event) => {
          if (submittingDialogRef.current) {
            event.preventDefault();
            return;
          }
          closeDialog();
        }}
      >
        {dialog && (
          <form
            method="dialog"
            onSubmit={(event) => {
              event.preventDefault();
              void submitDialog();
            }}
          >
            <h2>{dialogTitle(dialog)}</h2>
            {dialog.kind === 'create-project' || dialog.kind === 'rename-project' ? (
              <label>
                プロジェクト名
                <input
                  autoFocus
                  required
                  minLength={1}
                  maxLength={120}
                  value={dialogValue}
                  onChange={(event) => setDialogValue(event.target.value)}
                />
              </label>
            ) : dialog.kind === 'move-task' ? (
              <label>
                移動先
                <select
                  autoFocus
                  value={moveTarget}
                  onChange={(event) => setMoveTarget(event.target.value)}
                >
                  <option value="">プロジェクトなし</option>
                  {projects
                    .filter((project) => !project.archived)
                    .map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                </select>
              </label>
            ) : (
              <p>
                {dialogDescription(
                  refreshedArchiveProject
                    ? { kind: 'archive-project', project: refreshedArchiveProject }
                    : dialog,
                )}
              </p>
            )}
            {archiveProject && (projectArchiveError !== null || !archiveCanSubmit) && (
              <p className="sb-status sb-status--warning" role="alert">
                {projectArchiveError ?? projectLoadError} {archiveRetryHint}
              </p>
            )}
            <div className="project-dialog-actions">
              <button type="button" disabled={pending} onClick={closeDialog}>
                キャンセル
              </button>
              <button
                type="submit"
                disabled={
                  pending ||
                  (archiveProject !== undefined && !archiveCanSubmit && !reloadBeforeArchive) ||
                  !dialogCanSubmit(dialog, dialogValue, moveTarget)
                }
              >
                {pending ? '処理中…' : (archiveSubmitLabel ?? dialogSubmitLabel(dialog))}
              </button>
            </div>
          </form>
        )}
      </dialog>
      {projectMultiFolderUx && (
        <ProjectEditorDialog
          open={editorProject !== undefined}
          project={editorProject ?? null}
          onClose={() => setEditorProject(undefined)}
          onSaved={(saved) => {
            ensureProjectExpanded(saved.id);
            setEditorProject(undefined);
            focusLater(`[data-project-heading="${saved.id}"]`);
          }}
        />
      )}
    </nav>
  );
}

type RowProps = {
  now?: number;
  selectedTaskId: string | null;
  onSelect: (taskId: string) => void;
  canManage: boolean;
  canMove: boolean;
  activeProjects: ProjectSummary[];
  onMove: (task: TaskSummary) => void;
  onTogglePin: (task: TaskSummary) => void;
  onToggleArchive: (task: TaskSummary) => void;
  /** Main's refusal of the last archive, shown on that Task's row. */
  archiveNotice?: ArchiveNotice | null;
  onDismissArchiveNotice?: () => void;
};

type ArchiveNotice = { taskId: string; message: string };

/**
 * What moves in the Task as the row knows it: Main's snapshot, and the selected Task's live Turn
 * (which can be newer). Null: nothing moves, the Task can be archived.
 */
export function taskArchiveBlockingWork(
  task: TaskSummary,
  turnStatus: TurnStatus | undefined,
): TaskRunningWork | null {
  const known = task.runningWork ?? null;
  const turnRunning = turnStatus === 'running' || turnStatus === 'canceling';
  if (!turnRunning) return taskHasRunningWork(known) ? known : null;
  return { team: false, workers: 0, commands: 0, ...known, turn: true };
}

function ProjectGroup({
  group,
  menuGroup,
  expanded,
  archivedExpanded,
  onToggle,
  onToggleArchived,
  onCreateTask,
  editLabel = '名前を変更',
  onEdit,
  onArchive,
  onRestore,
  ...rowProps
}: {
  group: ProjectSidebarGroup;
  menuGroup: string;
  expanded: boolean;
  archivedExpanded: boolean;
  onToggle: () => void;
  onToggleArchived: () => void;
  onCreateTask?: () => void;
  editLabel?: string | undefined;
  onEdit?: (opener: HTMLElement | null) => void;
  onArchive?: () => void;
  onRestore?: () => void;
} & RowProps) {
  const { project, tasks, archivedTasks } = group;
  return (
    <section className="sb-project" aria-labelledby={`project-${project.id}`}>
      <div className="sb-project-heading">
        <button
          type="button"
          id={`project-${project.id}`}
          data-project-heading={project.id}
          className="sb-project-toggle"
          aria-expanded={expanded}
          onClick={onToggle}
          title={project.name}
        >
          <span className="sb-project-glyph" aria-hidden="true">
            <Folder size={16} />
            <Chevron />
          </span>
          <span className="sb-project-name">{project.name}</span>
          <span className="sb-count">{project.taskCount}</span>
        </button>
        {/* Shown in the count's place while the heading is pointed at or holds the focus. */}
        <div className="sb-project-actions">
          {onCreateTask && (
            <button
              type="button"
              className="sb-project-new-task"
              aria-label={`${project.name}にタスクを作成`}
              title={`${project.name}にタスクを作成`}
              onClick={onCreateTask}
            >
              <Plus size={14} />
            </button>
          )}
          <details className="sb-menu sb-project-menu" name={menuGroup}>
            <summary aria-label={`${project.name}のメニュー`} title="プロジェクトメニュー">
              <MoreHorizontal size={14} />
            </summary>
            <div className="sb-menu-popover">
              {onEdit && (
                <button
                  onClick={(event) =>
                    onEdit(event.currentTarget.closest('details')?.querySelector('summary') ?? null)
                  }
                >
                  <Pencil size={16} />
                  {editLabel}
                </button>
              )}
              {onArchive && (
                <button onClick={onArchive}>
                  <Archive size={16} />
                  アーカイブ
                </button>
              )}
              {onRestore && (
                <button onClick={onRestore}>
                  <ArchiveRestore size={16} />
                  復元
                </button>
              )}
            </div>
          </details>
        </div>
      </div>
      {expanded && (
        <div className="sb-project-tasks">
          {tasks.length === 0 && archivedTasks.length === 0 ? (
            <div className="sb-project-empty">タスクはありません</div>
          ) : (
            tasks.map((task) => <TaskRow key={task.id} task={task} {...rowProps} />)
          )}
          <ArchivedTasks
            tasks={archivedTasks}
            expanded={archivedExpanded}
            onToggle={onToggleArchived}
            {...rowProps}
          />
        </div>
      )}
    </section>
  );
}

function ArchivedTasks({
  tasks,
  expanded,
  onToggle,
  ...rowProps
}: { tasks: TaskSummary[]; expanded: boolean; onToggle: () => void } & RowProps) {
  if (tasks.length === 0) return null;
  return (
    <div className="sb-task-archive">
      <button type="button" aria-expanded={expanded} onClick={onToggle}>
        Archived ({tasks.length})
        <Chevron />
      </button>
      {expanded && tasks.map((task) => <TaskRow key={task.id} task={task} {...rowProps} />)}
    </div>
  );
}

export function TaskRow({
  task,
  now,
  selectedTaskId,
  onSelect,
  canManage,
  canMove,
  activeProjects,
  onMove,
  onTogglePin,
  onToggleArchive,
  archiveNotice = null,
  onDismissArchiveNotice,
}: { task: TaskSummary } & RowProps) {
  const isActive = task.id === selectedTaskId;
  const turnStatus = useAppStore((state) =>
    isActive ? state.turnByTask[task.id]?.status : task.activeTurnId ? 'running' : undefined,
  );
  // Approvals reach the renderer only for the selected Task, so only its row can say it waits.
  const awaitingApproval = useAppStore(
    (state) => isActive && (state.approvalsByTask[task.id]?.length ?? 0) > 0,
  );
  const running = taskActivityState(turnStatus);
  const activity: TaskActivityState =
    running === 'running' && awaitingApproval ? 'waiting' : running;
  const age =
    now !== undefined && !task.pinned && task.hasConversation !== false && activity === null
      ? formatRelativeAge(task.updatedAt ?? '', now)
      : '';
  // Only an archive is held back while the Task moves; a restore never is.
  const blockingWork = task.archived ? null : taskArchiveBlockingWork(task, turnStatus);
  const archiveBlockedReason =
    blockingWork === null ? null : taskRunningWorkArchiveRefusal(blockingWork);
  const archiveNoteId = `sb-archive-note-${task.id}`;
  const notice = archiveNotice?.taskId === task.id ? archiveNotice.message : null;
  const refreshTaskRunningWork = useAppStore((state) => state.refreshTaskRunningWork);
  const commandsRunning = (blockingWork?.commands ?? 0) > 0;
  return (
    <div className={`sb-row${isActive ? ' active' : ''}`} data-task-id={task.id} tabIndex={-1}>
      <button
        type="button"
        className="sb-item"
        aria-current={isActive ? 'true' : undefined}
        onClick={() => onSelect(task.id)}
        title={task.title}
      >
        <span className="sb-item-title">{task.title || '無題のタスク'}</span>
        {/* One column at the row's end for everything the Task is, besides its title. The Task's
            menu takes this place while the row is pointed at or holds the focus. */}
        <span className="sb-item-meta">
          {task.pinned && <Pin size={14} />}
          {task.hasConversation === false && <span className="sb-unstarted">未開始</span>}
          <TaskActivityIndicator activity={activity} />
          {age !== '' && (
            <time
              dateTime={task.updatedAt}
              className="sb-item-age"
              title={new Date(task.updatedAt).toLocaleString('ja-JP')}
              aria-hidden="true"
            >
              {age}
            </time>
          )}
        </span>
      </button>
      {canManage && (
        <details
          className="sb-menu sb-task-menu"
          onToggle={(event) => {
            // Main is asked afresh as the menu opens, so a snapshot gone stale (a command that
            // ended unseen) never holds the archive back (issue #1225).
            if (event.currentTarget.open && !task.archived) void refreshTaskRunningWork(task.id);
          }}
        >
          <summary aria-label={`${task.title || '無題のタスク'}のメニュー`}>
            <MoreHorizontal size={14} />
          </summary>
          <div className="sb-menu-popover">
            <button onClick={() => onTogglePin(task)}>
              {task.pinned ? <PinOff size={16} /> : <Pin size={16} />}
              {task.pinned ? 'ピンを解除' : 'ピン留め'}
            </button>
            {/* aria-disabled, not disabled: the item stays focusable so its reason is read. */}
            <button
              aria-disabled={archiveBlockedReason !== null || undefined}
              aria-describedby={archiveBlockedReason === null ? undefined : archiveNoteId}
              title={archiveBlockedReason ?? undefined}
              onClick={() => {
                if (archiveBlockedReason === null) onToggleArchive(task);
              }}
            >
              {task.archived ? <ArchiveRestore size={16} /> : <Archive size={16} />}
              {task.archived ? '復元' : 'アーカイブ'}
            </button>
            {archiveBlockedReason !== null && (
              <p id={archiveNoteId} className="sb-menu-note">
                {archiveBlockedReason}
              </p>
            )}
            {commandsRunning && <StopTaskCommandsButton taskId={task.id} />}
            {canMove && (task.projectId !== null || activeProjects.length > 0) && (
              <button onClick={() => onMove(task)}>
                <ArrowRightLeft size={16} />
                プロジェクトを移動
              </button>
            )}
          </div>
        </details>
      )}
      {notice !== null && (
        <div className="sb-task-notice" role="alert">
          <span>{notice}</span>
          {commandsRunning && <StopTaskCommandsButton taskId={task.id} />}
          <button
            type="button"
            className="sb-task-notice-close"
            aria-label="お知らせを閉じる"
            title="閉じる"
            onClick={() => onDismissArchiveNotice?.()}
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The person's stop of every command still running in the Task, those its earlier Turns left in
 * the background included (issue #1225), offered where an archive is held back by them.
 */
function StopTaskCommandsButton({ taskId }: { taskId: string }) {
  const stopTaskCommands = useAppStore((state) => state.stopTaskCommands);
  const [stopping, setStopping] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className="sb-stop-commands"
        disabled={stopping}
        onClick={() => {
          setStopping(true);
          setFailure(null);
          void stopTaskCommands(taskId).then((reason) => {
            setStopping(false);
            setFailure(reason);
          });
        }}
      >
        <Square size={14} />
        {stopping ? '停止中…' : '実行中のコマンドを停止'}
      </button>
      {failure !== null && (
        <p className="sb-menu-note sb-menu-note--error" role="alert">
          {failure}
        </p>
      )}
    </>
  );
}

/** The disclosure mark of everything in the sidebar that opens and closes; its turn is CSS's. */
function Chevron() {
  return (
    <span className="sb-chevron" aria-hidden="true">
      <ChevronDown size={14} />
    </span>
  );
}

/** `waiting`: the running Turn stands still until the person answers an approval. */
export type TaskActivityState = 'running' | 'waiting' | 'completed' | null;

export function taskActivityState(status: TurnStatus | undefined): 'running' | 'completed' | null {
  if (status === 'running' || status === 'canceling') return 'running';
  if (status === 'completed') return 'completed';
  return null;
}

export function TaskActivityIndicator({ activity }: { activity: TaskActivityState }) {
  if (activity === null) return null;
  if (activity === 'running')
    return (
      <span
        className="sb-task-activity sb-task-activity--running"
        role="status"
        aria-label="実行中"
        title="実行中"
      />
    );
  if (activity === 'waiting')
    return (
      <span
        className="sb-task-activity sb-task-activity--waiting"
        role="status"
        aria-label="承認待ち"
        title="承認待ち"
      >
        <TriangleAlert size={14} />
      </span>
    );
  return (
    <span
      className="sb-task-activity sb-task-activity--completed"
      role="img"
      aria-label="完了"
      title="完了"
    >
      <Check size={14} />
    </span>
  );
}

function dialogTitle(dialog: Exclude<DialogState, null>): string {
  switch (dialog.kind) {
    case 'create-project':
      return 'プロジェクトを作成';
    case 'rename-project':
      return 'プロジェクト名を変更';
    case 'archive-project':
      return 'プロジェクトをアーカイブ';
    case 'move-task':
      return 'タスクを移動';
  }
}

function dialogDescription(dialog: Exclude<DialogState, null>): string {
  if (dialog.kind === 'archive-project')
    return `「${dialog.project.name}」をアーカイブします。配下のタスクと設定は維持されます。`;
  return '';
}

function dialogSubmitLabel(dialog: Exclude<DialogState, null>): string {
  if (dialog.kind === 'archive-project') return 'アーカイブ';
  if (dialog.kind === 'rename-project') return '保存';
  if (dialog.kind === 'move-task') return '移動';
  return '作成';
}

function dialogCanSubmit(
  dialog: Exclude<DialogState, null>,
  value: string,
  moveTarget: string,
): boolean {
  if (dialog.kind === 'create-project' || dialog.kind === 'rename-project') {
    const length = value.trim().length;
    return length >= 1 && length <= 120;
  }
  if (dialog.kind === 'move-task') return moveTarget !== (dialog.task.projectId ?? '');
  return true;
}
