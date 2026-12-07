import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ProjectReferenceFolderPickResult } from '@sprint-coder/contracts';
import { referenceFolderPickMessage } from '../../lib/reference-folder-feedback';

export function ReferenceFolderRequest({
  taskId,
  projectId,
  modelScope,
  onResume,
}: {
  taskId: string;
  projectId: string | null;
  modelScope: object;
  onResume: (projectId: string, addedIds: readonly string[]) => Promise<boolean>;
}) {
  const api =
    typeof window === 'undefined' ? undefined : window.sprintCoder?.projects?.referenceFolders;
  const [result, setResult] = useState<ProjectReferenceFolderPickResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const activeModel = useRef<object | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [availability, setAvailability] = useState<{
    modelScope: object;
    attempt: number;
    state: 'ready' | 'unsupported' | 'failed';
  } | null>(null);
  const checked =
    availability?.modelScope === modelScope && availability.attempt === attempt
      ? availability.state
      : undefined;

  useLayoutEffect(() => {
    activeModel.current = modelScope;
    return () => {
      activeModel.current = null;
    };
  }, [modelScope]);

  useEffect(() => {
    if (projectId === null || typeof api?.available !== 'function') return;
    let live = true;
    void api.available(taskId).then(
      (available) => {
        if (live)
          setAvailability({ modelScope, attempt, state: available ? 'ready' : 'unsupported' });
      },
      () => {
        if (live) setAvailability({ modelScope, attempt, state: 'failed' });
      },
    );
    return () => {
      live = false;
    };
  }, [api, attempt, modelScope, projectId, taskId]);

  if (projectId === null)
    return (
      <p className="chat-continuation-note" role="note">
        参照フォルダーを追加するには、このタスクをプロジェクトに入れてください。
      </p>
    );
  if (typeof api?.available !== 'function')
    return (
      <p className="chat-continuation-note" role="note">
        この環境では参照フォルダーを追加できません。
      </p>
    );
  if (checked !== 'ready')
    return (
      <div className="chat-reference-folder-request" role="status">
        <p className="chat-continuation-note">
          {checked === 'unsupported'
            ? '選択中のモデルでは参照フォルダーを利用できません。'
            : checked === 'failed'
              ? '選択中のモデルで参照フォルダーを使えるか確認できませんでした。'
              : '選択中のモデルが参照フォルダーに対応しているか確認中です。'}
        </p>
        {checked === 'failed' && (
          <button
            type="button"
            className="turn-diff-action"
            onClick={() => setAttempt((value) => value + 1)}
          >
            再確認
          </button>
        )}
      </div>
    );

  async function pick(): Promise<void> {
    if (api === undefined || projectId === null || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const available = await api.available(taskId);
      if (activeModel.current !== modelScope) return;
      if (!available) {
        setAvailability({ modelScope, attempt, state: 'unsupported' });
        return;
      }
      const picked = await api.pick(projectId);
      setResult(picked);
    } catch {
      setError('参照フォルダーを追加できませんでした。もう一度お試しください。');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function resume(): Promise<void> {
    if (projectId === null || !result?.added.length || result.canceled || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      if (
        !(await onResume(
          projectId,
          result.added.map(({ id }) => id),
        ))
      ) {
        setError('参照フォルダーまたはタスクの状態を確認してから、もう一度お試しください。');
        if (activeModel.current === modelScope) setAttempt((value) => value + 1);
      }
    } catch {
      setError('参照フォルダーを確認できませんでした。もう一度お試しください。');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="chat-reference-folder-request" aria-busy={busy}>
      <p className="chat-continuation-note">
        選んだフォルダーをこのプロジェクトに読み取り専用で追加します。
      </p>
      <button
        type="button"
        className="turn-diff-action"
        disabled={busy}
        onClick={() => void pick()}
      >
        参照フォルダーを選ぶ
      </button>
      {result && (
        <p className="chat-continuation-note" role="status">
          {referenceFolderPickMessage(result)}
        </p>
      )}
      {result && !result.canceled && result.added.length > 0 && (
        <>
          <ul aria-label="追加した参照フォルダー">
            {result.added.map(({ id, label }) => (
              <li key={id}>{label}</li>
            ))}
          </ul>
          <button
            type="button"
            className="turn-diff-action"
            disabled={busy}
            onClick={() => void resume()}
          >
            参照フォルダーを使って続ける
          </button>
        </>
      )}
      {error && (
        <p className="chat-continuation-note" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
