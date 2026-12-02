import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectFolder, ProjectFolderInput, ProjectSummary } from '../types/sprint-coder';
import { useAppStore } from '../store/appStore';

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
  folderPick = 'replace',
}: {
  open: boolean;
  project: ProjectSummary | null;
  onClose: () => void;
  onSaved: (project: ProjectSummary) => void;
  /** `append` keeps the current folders and their Primary; picked folders are added after them. */
  folderPick?: 'replace' | 'append';
}) {
  if (!open) return null;
  return (
    <ProjectEditorDialogOpen
      key={project?.id ?? 'new-project'}
      project={project}
      onClose={onClose}
      onSaved={onSaved}
      folderPick={folderPick}
    />
  );
}

function ProjectEditorDialogOpen({
  project,
  onClose,
  onSaved,
  folderPick,
}: {
  project: ProjectSummary | null;
  onClose: () => void;
  onSaved: (project: ProjectSummary) => void;
  folderPick: 'replace' | 'append';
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
  const [folderPickError, setFolderPickError] = useState<string | null>(null);
  const addingFolders = folderPick === 'append';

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
        setError('Project foldersを読み込めませんでした。再試行してください。');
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
  const canSave =
    validName &&
    !loading &&
    !loadFailed &&
    !pending &&
    (!addingFolders || (folderPickError === null && folders.some(({ id }) => id === undefined)));

  function finishSave(saved: ProjectSummary): void {
    // Close the native dialog before the parent schedules focus for the saved Project. Otherwise
    // the browser restores focus to the opener after `onSaved`, which cancels Sidebar's guarded
    // focus transfer and strands keyboard users on the create/edit button.
    dialogRef.current?.close();
    onSaved(saved);
  }

  async function chooseFolders(): Promise<void> {
    const picked = await pickProjectFolders();
    if (picked.canceled) return;
    if (!addingFolders) {
      setFolders(draftFoldersFromPicker(folders, picked.folders));
      return;
    }
    setError(null);
    const next = appendFoldersFromPicker(folders, picked.folders);
    if (next === null) {
      setFolderPickError(
        `登録できるフォルダーは最大${MAX_PROJECT_FOLDERS}件です。今回選んだフォルダーは追加されませんでした。選び直すか、Project編集で空きを作ってください。`,
      );
      return;
    }
    const selectedPaths = new Set(picked.folders.map(({ path }) => path));
    if (!next.some(({ id, path }) => id === undefined && selectedPaths.has(path))) {
      setFolderPickError(
        '選んだフォルダーは登録済みです。追加するフォルダーを選び直してください。',
      );
      return;
    }
    setFolderPickError(null);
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
    if (!canSave) return;
    if (
      savedProject !== null &&
      foldersChanged &&
      savedProject.taskCount > 0 &&
      !window.confirm(
        `${savedProject.taskCount}件の所属Taskへフォルダ変更を反映します。進行中の作業がある場合は保存が拒否されます。続けますか？`,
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
        if (created === null) throw new Error('Projectを作成できませんでした。');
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
        if (replaced === null) throw new Error('Project foldersを保存できませんでした。');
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
              ? 'フォルダ変更は保存済みです。Project名を保存できませんでした。再試行してください。'
              : 'Project名を保存できませんでした。',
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
        <h2>
          {addingFolders
            ? 'フォルダーを追加'
            : project === null
              ? '新しいProject'
              : 'Projectを編集'}
        </h2>
        <label>
          Project名
          <input
            autoFocus
            required
            maxLength={120}
            value={name}
            readOnly={addingFolders}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <div className="project-folders-heading">
          <div>
            <strong>フォルダ</strong>
            <span>
              {folders.length}/{MAX_PROJECT_FOLDERS}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void chooseFolders()}
            disabled={pending || loading || loadFailed}
          >
            フォルダを選択
          </button>
        </div>
        {loading ? (
          <p role="status">フォルダを読み込み中…</p>
        ) : loadFailed ? null : folders.length === 0 ? (
          <p className="project-folders-empty">
            {project === null || project.folderCount > 0
              ? 'フォルダー未設定の間は、このProjectのTaskでファイルの読み書きやコマンドの実行はできません。'
              : 'フォルダー未設定です。'}
          </p>
        ) : (
          <ol className="project-folder-list">
            {folders.map((folder, index) => (
              <li key={folder.id ?? folder.path} data-folder-status={folder.status}>
                <label className="project-folder-primary">
                  <input
                    type="radio"
                    name="primary-folder"
                    checked={folder.role === 'primary'}
                    disabled={addingFolders}
                    onChange={() =>
                      setFolders((current) =>
                        current.map((candidate, candidateIndex) => ({
                          ...candidate,
                          role: candidateIndex === index ? 'primary' : 'secondary',
                        })),
                      )
                    }
                  />
                  Primary
                </label>
                <span className="project-folder-label">{folder.label}</span>
                <span className="project-folder-path" title={folder.path}>
                  {folder.path}
                </span>
                {folder.status !== 'available' && (
                  <span className="project-folder-health" role="status">
                    {folderStatusLabel(folder.status)}
                  </span>
                )}
                {!addingFolders && (
                  <>
                    <button
                      type="button"
                      onClick={() => void relinkFolder(index)}
                      disabled={pending}
                    >
                      再リンク
                    </button>
                    <button
                      type="button"
                      aria-label={`${folder.label}を削除`}
                      disabled={pending}
                      onClick={() => {
                        setFolders((current) =>
                          normalizePrimary(current.filter((_, i) => i !== index)),
                        );
                      }}
                    >
                      削除
                    </button>
                  </>
                )}
              </li>
            ))}
          </ol>
        )}
        {!addingFolders && (
          <button
            type="button"
            className="project-folders-clear"
            disabled={pending || folders.length === 0}
            onClick={() => setFolders([])}
          >
            0件へ変更
          </button>
        )}
        {(error ?? folderPickError) !== null && <p role="alert">{error ?? folderPickError}</p>}
        <div className="project-dialog-actions">
          <button type="button" disabled={pending} onClick={onClose}>
            キャンセル
          </button>
          <button type="submit" disabled={!canSave}>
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

export function draftFoldersFromPicker(
  current: readonly DraftProjectFolder[],
  picked: readonly { path: string; label: string }[],
): DraftProjectFolder[] {
  const existingByPath = new Map(current.map((folder) => [folder.path, folder]));
  return picked.map((folder, index) => {
    const existing = existingByPath.get(folder.path);
    return {
      ...(existing?.id === undefined ? {} : { id: existing.id }),
      path: folder.path,
      label: folder.label,
      role: index === 0 ? 'primary' : 'secondary',
      status: existing?.status ?? 'available',
    };
  });
}

export const MAX_PROJECT_FOLDERS = 16;

/** Adds the whole selection, or returns null if any new folder would exceed the limit. */
export function appendFoldersFromPicker(
  current: readonly DraftProjectFolder[],
  picked: readonly { path: string; label: string }[],
): DraftProjectFolder[] | null {
  const known = new Set(current.map(({ path }) => path));
  const added: DraftProjectFolder[] = [];
  for (const folder of picked) {
    if (known.has(folder.path)) continue;
    known.add(folder.path);
    added.push({
      path: folder.path,
      label: folder.label,
      role: current.length === 0 && added.length === 0 ? 'primary' : 'secondary',
      status: 'available',
    });
  }
  return current.length + added.length > MAX_PROJECT_FOLDERS ? null : [...current, ...added];
}

function folderStatusLabel(status: ProjectFolder['status']): string {
  switch (status) {
    case 'missing':
      return '見つかりません';
    case 'unreadable':
      return '読取不能';
    case 'identity_changed':
      return '別のフォルダです';
    case 'available':
      return '利用可能';
  }
}
