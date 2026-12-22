import { useRef, useState } from 'react';
import { useAppStore } from '../../store/appStore';

/**
 * What a resumed Turn is asked. The next Turn already receives the Task's conversation and works in
 * the same folder, so the text only has to keep it from doing finished work a second time.
 */
export const RESUME_TURN_REQUEST =
  '途中で終わった直前の作業を、続きから再開してください。まず、これまでの会話と作業フォルダーの今の状態（途中までのファイル変更を含む）を確かめ、終わっている作業は繰り返さず、残りだけを進めてください。送信・公開・削除など取り消せない操作は、すでに実行されていないことを確かめてから行ってください。';

const ENDED = {
  failed: '直前の作業は、失敗して途中で終わりました。',
  interrupted: '直前の作業は、途中で中断しました。',
  canceled: '直前の作業は、途中で停止しました。',
};

/** One click to continue the Task's latest Turn when it ended before it was done. */
export function ResumeTurn({
  taskId,
  onResume,
}: {
  taskId: string;
  onResume: (text: string) => Promise<void> | undefined;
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
