import { useState } from 'react';
import { useAppStore } from '../../store/appStore';
import { ProjectEditorDialog } from '../ProjectEditorDialog';

// Shown when the AI asks for a folder outside the current workspace. Adding a folder only goes
// through the Project editor the user confirms, so the AI never widens its own reach.
export function FolderAddRequest({ taskId, onResume }: { taskId: string; onResume: () => void }) {
  const projectId = useAppStore((state) => state.tasks.find(({ id }) => id === taskId)?.projectId);
  const project = useAppStore((state) => state.projects.find(({ id }) => id === projectId));
  const [editing, setEditing] = useState(false);
  const [added, setAdded] = useState(false);

  if (projectId == null || project === undefined)
    return (
      <p className="chat-continuation-note" role="note">
        フォルダーを追加するには、このTaskをProjectに入れてください。Projectには複数のフォルダーを入れられます。
      </p>
    );

  return (
    <div>
      <button
        type="button"
        className="turn-diff-action"
        onClick={() => {
          setAdded(false);
          setEditing(true);
        }}
      >
        フォルダーを追加する
      </button>
      {added && (
        <button type="button" className="turn-diff-action" onClick={onResume}>
          追加したフォルダーで続ける
        </button>
      )}
      {editing && (
        <ProjectEditorDialog
          open
          project={project}
          folderPick="append"
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            setAdded(true);
          }}
        />
      )}
    </div>
  );
}
