import { useRef, useState } from 'react';
import { RESUME_TURN_REQUEST } from '@sprint-coder/contracts';
import { useAppStore } from '../../store/appStore';

const ENDED = {
  failed: '直前の作業は、失敗して途中で終わりました。',
  interrupted: '直前の作業は、途中で中断しました。',
  canceled: '直前の作業は、途中で停止しました。',
};

/** A new Turn gets only the images attached to it, never those of an earlier message. */
function lastRequestHadImages(
  state: ReturnType<typeof useAppStore.getState>,
  taskId: string,
): boolean {
  const request = state.messagesByTask[taskId]?.filter(({ author }) => author === 'user').at(-1);
  return (request?.attachments.length ?? 0) > 0;
}

/** Shown while the resume text waits in the input for the images it was sent with. */
export function ResumeImagesNotice({ taskId }: { taskId: string }) {
  const waiting = useAppStore(
    (s) =>
      (s.draftByTask[taskId]?.includes(RESUME_TURN_REQUEST) ?? false) &&
      !s.draftAttachmentsByTask[taskId]?.length &&
      lastRequestHadImages(s, taskId),
  );
  return waiting ? (
    <div className="chat-continuation" role="status" data-testid="resume-images-notice">
      <span className="chat-continuation-text">
        前の画像は引き継がれません。画像を付け直してから送信してください。
      </span>
    </div>
  ) : null;
}

/**
 * One click to continue the Task's latest Turn when it ended before it was done. A request that had
 * images is put in the input instead of being sent, so the user can attach them again.
 */
export function ResumeTurn({
  taskId,
  onResume,
  onEdit,
}: {
  taskId: string;
  onResume: (text: string) => Promise<void> | undefined;
  onEdit: (text: string) => void;
}) {
  const turnId = useAppStore((s) => s.messagesByTask[taskId]?.at(-1)?.turnId);
  const ended = useAppStore((s) =>
    !turnId
      ? undefined
      : s.interruptedTurnIdsByTask[taskId]?.includes(turnId)
        ? 'interrupted'
        : s.turnOutcomesByTask[taskId]?.get(turnId),
  );
  // A second click can arrive before `disabled` is drawn.
  const started = useRef(false);
  const [resuming, setResuming] = useState(false);
  if (ended === undefined) return null;
  return (
    <div className="chat-continuation" data-testid="resume-turn">
      <span className="chat-continuation-text">
        {ENDED[ended]}会話とファイルの変更は残っています。
      </span>
      <button
        type="button"
        className="turn-diff-action"
        disabled={resuming}
        onClick={() => {
          if (started.current) return;
          const state = useAppStore.getState();
          if (lastRequestHadImages(state, taskId)) {
            // A draft can arrive before this button is taken away; it is the user's, so it stays.
            if (!state.draftByTask[taskId]?.trim()) onEdit(RESUME_TURN_REQUEST);
            return;
          }
          started.current = true;
          setResuming(true);
          void Promise.resolve(onResume(RESUME_TURN_REQUEST)).finally(() => {
            started.current = false;
            setResuming(false);
          });
        }}
      >
        続きから再開
      </button>
    </div>
  );
}
