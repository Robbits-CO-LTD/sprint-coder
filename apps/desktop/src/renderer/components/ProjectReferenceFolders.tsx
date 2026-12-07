import { useEffect, useRef, useState } from 'react';
import type { ProjectReferenceFolder } from '@sprint-coder/contracts';
import { referenceFolderPickMessage } from '../lib/reference-folder-feedback';

export function ProjectReferenceFolders({ projectId }: { projectId: string }) {
  const api =
    typeof window === 'undefined' ? undefined : window.sprintCoder?.projects?.referenceFolders;
  const [folders, setFolders] = useState<ProjectReferenceFolder[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const operationPending = useRef(false);
  const addButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!api) return;
    let active = true;
    void api.list(projectId).then(
      (listed) => {
        if (!active) return;
        setFolders(listed);
        setLoading(false);
      },
      () => {
        if (!active) return;
        setLoadError(true);
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [api, projectId]);

  if (!api) return null;

  const canModify = !loading && !busy;
  async function run(
    action: (bridge: NonNullable<typeof api>) => Promise<void>,
    message: string,
  ): Promise<void> {
    if (!api || operationPending.current || loading) return;
    operationPending.current = true;
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      await action(api);
    } catch {
      setError(message);
    } finally {
      operationPending.current = false;
      setBusy(false);
    }
  }

  function reload(): void {
    void run(async (bridge) => {
      setFolders(await bridge.list(projectId));
      setLoadError(false);
    }, '参照フォルダーを読み込めませんでした。');
  }

  function choose(): void {
    void run(async (bridge) => {
      const result = await bridge.pick(projectId);
      setStatus(referenceFolderPickMessage(result));
      if (!result.canceled && result.added.length > 0)
        setFolders((current) => [...(current ?? []), ...result.added]);
    }, '参照フォルダーを追加できませんでした。');
  }

  function remove(folder: ProjectReferenceFolder): void {
    void run(async (bridge) => {
      await bridge.remove(projectId, folder.id);
      setFolders((current) => current?.filter((entry) => entry.id !== folder.id) ?? null);
      setStatus(`${folder.label}の参照を解除しました。`);
      requestAnimationFrame(() => addButton.current?.focus({ preventScroll: true }));
    }, '参照フォルダーを解除できませんでした。');
  }

  return (
    <section
      className="project-reference-folders"
      aria-label="参照フォルダー（読み取り専用）"
      aria-busy={loading || busy}
    >
      <div className="project-folders-heading">
        <strong>参照フォルダー（読み取り専用）</strong>
        <button ref={addButton} type="button" disabled={!canModify} onClick={choose}>
          参照フォルダーを選ぶ
        </button>
      </div>
      <p className="project-folders-empty">このプロジェクトへの追加と解除はすぐに反映されます。</p>
      {loading && <p role="status">参照フォルダーを読み込み中…</p>}
      {loadError && (
        <div className="project-folders-heading">
          <p role="alert">参照フォルダーの一覧を読み込めませんでした。</p>
          <button type="button" disabled={!canModify} onClick={reload}>
            一覧を再読み込み
          </button>
        </div>
      )}
      {!loading && !loadError && folders?.length === 0 && (
        <p className="project-folders-empty">参照フォルダーは未登録です。</p>
      )}
      {folders && folders.length > 0 && (
        <ul className="project-reference-folder-list">
          {folders.map((folder) => (
            <li key={folder.id}>
              <span>{folder.label}</span>
              <button
                type="button"
                disabled={!canModify}
                aria-label={`${folder.label}の参照を解除`}
                onClick={() => remove(folder)}
              >
                参照を解除
              </button>
            </li>
          ))}
        </ul>
      )}
      {status && <p role="status">{status}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
