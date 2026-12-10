import { useEffect, useMemo, useRef, useState } from 'react';
import { NO_WORKSPACE_ACCESS } from '../lib/access-labels';
import type { ProjectFolder, ProjectFolderInput, ProjectSummary } from '../types/sprint-coder';
import { useAppStore } from '../store/appStore';
import { ProjectReferenceFolders } from './ProjectReferenceFolders';
import { abbreviateHomePath } from '../lib/home-path';
import { Folder, Plus, RefreshCw, TriangleAlert, X } from './icons';

/** How many working folders one Project can hold (the Main side and the IPC schemas enforce it). */
/** Same number as PROJECT_FOLDER_LIMIT in @sprint-coder/contracts (a test keeps them equal). */
export const MAX_PROJECT_FOLDERS = 64;

export type DraftProjectFolder = Omit<
  Pick<ProjectFolder, 'id' | 'path' | 'label' | 'role' | 'status'>,
  'id'
> & {
  id?: string;
};

export function ProjectEditorDialog({
  open,
  project,
  onClose,
  onSaved,
}: {
  open: boolean;
  project: ProjectSummary | null;
  onClose: () => void;
  onSaved: (project: ProjectSummary) => void;
}) {
  if (!open) return null;
  return (
    <ProjectEditorDialogOpen
      key={project?.id ?? 'new-project'}
      project={project}
      onClose={onClose}
      onSaved={onSaved}
    />
  );
}

function ProjectEditorDialogOpen({
  project,
  onClose,
  onSaved,
}: {
  project: ProjectSummary | null;
  onClose: () => void;
  onSaved: (project: ProjectSummary) => void;
}) {
  const createProject = useAppStore((state) => state.createProject);
  const updateProject = useAppStore((state) => state.updateProject);
  const pickProjectFolders = useAppStore((state) => state.pickProjectFolders);
  const listProjectFolders = useAppStore((state) => state.listProjectFolders);
  const replaceProjectFolders = useAppStore((state) => state.replaceProjectFolders);
  const dialogRef = useRef<HTMLDialogElement>(null);
  // The opener keeps the summary from when editing started. Folder saves advance this copy so a
  // retry after a failed rename continues from the saved revision instead of resending folders.
  const [savedProject, setSavedProject] = useState(project);
  const [foldersSaved, setFoldersSaved] = useState(false);
  const projectId = project?.id ?? null;
  const [name, setName] = useState(project?.name ?? '');
  const [folders, setFolders] = useState<DraftProjectFolder[]>([]);
  const [originalFolders, setOriginalFolders] = useState<DraftProjectFolder[]>([]);
  const [folderRelinked, setFolderRelinked] = useState(false);
  const [loading, setLoading] = useState(project !== null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    if (projectId === null) return;
    let active = true;
    void listProjectFolders(projectId).then((loaded) => {
      if (!active) return;
      if (loaded === null) {
        setError('プロジェクトのフォルダーを読み込めませんでした。再試行してください。');
        setLoadFailed(true);
        setLoading(false);
        return;
      }
      const next = loaded.map(({ id, path, label, role, status }) => ({
        id,
        path,
        label,
        role,
        status,
      }));
      setFolders(next);
      setOriginalFolders(next);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [listProjectFolders, projectId]);

  const foldersChanged = useMemo(
    () =>
      folderRelinked ||
      JSON.stringify(folderInputs(folders)) !== JSON.stringify(folderInputs(originalFolders)),
    [folderRelinked, folders, originalFolders],
  );
  const validName = name.trim().length > 0 && name.trim().length <= 120;

  function finishSave(saved: ProjectSummary): void {
    // Close the native dialog before the parent schedules focus for the saved Project. Otherwise
    // the browser restores focus to the opener after `onSaved`, which cancels Sidebar's guarded
    // focus transfer and strands keyboard users on the create/edit button.
    dialogRef.current?.close();
    onSaved(saved);
  }

  // Picking adds to the list rather than replacing it, so folders can be gathered one at a time
  // (Windows' folder dialog is easiest used that way) as well as several at once.
  async function chooseFolders(): Promise<void> {
    const picked = await pickProjectFolders();
    if (picked.canceled) return;
    const next = draftFoldersFromPicker(folders, picked.folders);
    if (next.length > MAX_PROJECT_FOLDERS) {
      setError(`フォルダーは${MAX_PROJECT_FOLDERS}個までです。`);
      setFolders(next.slice(0, MAX_PROJECT_FOLDERS));
      return;
    }
    setError(null);
    setFolders(next);
  }

  async function relinkFolder(index: number): Promise<void> {
    const picked = await pickProjectFolders();
    if (picked.canceled || picked.folders[0] === undefined) return;
    const selected = picked.folders[0];
    setFolderRelinked(true);
    setFolders((current) =>
      current.map((folder, candidate) =>
        candidate === index
          ? { ...folder, path: selected.path, label: selected.label, status: 'available' }
          : folder,
      ),
    );
  }

  async function save(): Promise<void> {
    if (!validName || loading || loadFailed || pending) return;
    if (
      savedProject !== null &&
      foldersChanged &&
      savedProject.taskCount > 0 &&
      !window.confirm(
        `${savedProject.taskCount}件の所属タスクへフォルダー変更を反映します。進行中の作業がある場合は保存が拒否されます。続けますか？`,
      )
    )
      return;
    const submittedName = name.trim();
    const submittedFolders = folders;
    setPending(true);
    setError(null);
    try {
      if (savedProject === null) {
        const created = await createProject(submittedName, folderInputs(submittedFolders));
        if (created === null) throw new Error('プロジェクトを作成できませんでした。');
        finishSave(created);
        return;
      }
      let current = savedProject;
      let savedFolders = foldersSaved;
      if (foldersChanged) {
        const replaced = await replaceProjectFolders(
          current.id,
          current.revision,
          folderInputs(submittedFolders),
        );
        if (replaced === null) throw new Error('プロジェクトのフォルダーを保存できませんでした。');
        current = replaced;
        savedFolders = true;
        setSavedProject(replaced);
        setFoldersSaved(true);
        setOriginalFolders(submittedFolders);
        setFolderRelinked(false);
      }
      if (submittedName !== current.name) {
        const renamed = await updateProject(current.id, current.revision, { name: submittedName });
        if (renamed === null)
          throw new Error(
            savedFolders
              ? 'フォルダー変更は保存済みです。プロジェクト名を保存できませんでした。再試行してください。'
              : 'プロジェクト名を保存できませんでした。',
          );
        current = renamed;
      }
      finishSave(current);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="project-dialog project-editor-dialog"
      onCancel={(event) => {
        if (pending) event.preventDefault();
        else onClose();
      }}
    >
      <form
        method="dialog"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2>{project === null ? '新しいプロジェクト' : 'プロジェクトを編集'}</h2>
        {/* The name is the page title, as in Notion: a large borderless field, not a boxed input. */}
        <input
          className="project-name-input"
          aria-label="プロジェクト名"
          placeholder="プロジェクト名"
          autoFocus
          required
          maxLength={120}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <section className="project-folders" aria-labelledby="project-folders-title">
          <div className="project-folders-heading">
            <h3 id="project-folders-title">作業フォルダー</h3>
            {folders.length >= MAX_PROJECT_FOLDERS - 8 && (
              <span className="project-folders-count">
                {folders.length}/{MAX_PROJECT_FOLDERS}
              </span>
            )}
          </div>
          {loading ? (
            <p role="status">フォルダーを読み込み中…</p>
          ) : loadFailed ? null : (
            <ol className="project-folder-list">
              {folders.map((folder, index) => {
                const primary = folder.role === 'primary';
                return (
                  <li
                    key={folder.id ?? folder.path}
                    data-folder-status={folder.status}
                    data-primary={primary ? 'true' : undefined}
                  >
                    <span className="project-folder-icon" aria-hidden="true">
                      {folder.status === 'available' ? <Folder /> : <TriangleAlert />}
                    </span>
                    <span className="project-folder-text">
                      <span className="project-folder-label">{folder.label}</span>
                      <span className="project-folder-path" title={folder.path}>
                        {abbreviateHomePath(folder.path)}
                      </span>
                    </span>
                    {folder.status !== 'available' && (
                      <span className="project-folder-health" role="status">
                        {folderStatusLabel(folder.status)}
                      </span>
                    )}
                    {/* A radio for the one main folder, drawn as a tag: 「メイン」 on the main
                        folder, 「メインにする」 on the others when the row is hovered or focused. */}
                    <label className="project-folder-primary">
                      <input
                        type="radio"
                        name="primary-folder"
                        checked={primary}
                        onChange={() =>
                          setFolders((current) =>
                            current.map((candidate, candidateIndex) => ({
                              ...candidate,
                              role: candidateIndex === index ? 'primary' : 'secondary',
                            })),
                          )
                        }
                      />
                      <span>{primary ? 'メイン' : 'メインにする'}</span>
                    </label>
                    {folder.status !== 'available' && (
                      <button
                        type="button"
                        className="project-folder-action"
                        onClick={() => void relinkFolder(index)}
                        disabled={pending}
                      >
                        <RefreshCw size={14} />
                        再リンク
                      </button>
                    )}
                    <button
                      type="button"
                      className="project-folder-remove"
                      aria-label={`${folder.label}を削除`}
                      title="削除"
                      disabled={pending}
                      onClick={() => {
                        setError(null);
                        setFolders((current) =>
                          normalizePrimary(current.filter((_, i) => i !== index)),
                        );
                      }}
                    >
                      <X size={14} />
                    </button>
                  </li>
                );
              })}
              <li className="project-folder-add-row">
                <button
                  type="button"
                  className="project-folder-add"
                  onClick={() => void chooseFolders()}
                  disabled={pending || folders.length >= MAX_PROJECT_FOLDERS}
                >
                  <Plus size={16} />
                  フォルダーを追加
                </button>
              </li>
            </ol>
          )}
          {!loading && !loadFailed && (
            <p
              className={`project-folders-hint${folders.length === 0 ? ' project-folders-empty' : ''}`}
            >
              {folders.length === 0
                ? project === null || project.folderCount > 0
                  ? `${NO_WORKSPACE_ACCESS}あとから追加することもできます。`
                  : '作業フォルダー未設定です。'
                : folders.length === 1
                  ? 'AIはこのフォルダーで作業します。'
                  : 'AIはメインのフォルダーから作業を始めます。ほかのフォルダーも作業に使えます。'}
            </p>
          )}
        </section>
        {projectId !== null && <ProjectReferenceFolders projectId={projectId} />}
        {error !== null && <p role="alert">{error}</p>}
        <div className="project-dialog-actions">
          <button type="button" disabled={pending} onClick={onClose}>
            キャンセル
          </button>
          <button type="submit" disabled={pending || loading || loadFailed || !validName}>
            {pending ? '保存中…' : project === null ? '作成' : '保存'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function normalizePrimary(folders: DraftProjectFolder[]): DraftProjectFolder[] {
  if (folders.length === 0) return [];
  const primaryIndex = Math.max(
    0,
    folders.findIndex(({ role }) => role === 'primary'),
  );
  return folders.map((folder, index) => ({
    ...folder,
    role: index === primaryIndex ? 'primary' : 'secondary',
  }));
}

export function folderInputs(folders: DraftProjectFolder[]): ProjectFolderInput[] {
  return folders.map(({ id, path, label, role }) => ({
    ...(id === undefined ? {} : { id }),
    path,
    label,
    role,
  }));
}

/**
 * Adds the picked folders to the draft: folders already listed stay where they are (keeping their
 * IDs and the main folder), new paths are appended in picking order. With nothing listed yet, the
 * first picked folder becomes the main one.
 */
export function draftFoldersFromPicker(
  current: readonly DraftProjectFolder[],
  picked: readonly { path: string; label: string }[],
): DraftProjectFolder[] {
  const listed = new Set(current.map(({ path }) => path));
  const added: DraftProjectFolder[] = [];
  for (const folder of picked) {
    if (listed.has(folder.path)) continue;
    listed.add(folder.path);
    added.push({ path: folder.path, label: folder.label, role: 'secondary', status: 'available' });
  }
  return normalizePrimary([...current, ...added]);
}

function folderStatusLabel(status: ProjectFolder['status']): string {
  switch (status) {
    case 'missing':
      return '見つかりません';
    case 'unreadable':
      return '読取不能';
    case 'identity_changed':
      return '別のフォルダーです';
    case 'available':
      return '利用可能';
  }
}
