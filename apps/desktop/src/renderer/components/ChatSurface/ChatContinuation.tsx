import { useRef } from 'react';
import { skillRuntimeForConnection } from './skill-runtime';
import { requestedSkill, WORKSPACE_REQUEST } from '../../../chat-continuation';
import type { SkillCatalogItem, TurnSkillSelection } from '@sprint-coder/contracts';
import { useAppStore } from '../../store/appStore';
import { taskHasEffectiveWorkspaceRoot } from '../../lib/effective-workspace-root';
import { WorkspaceFolderButton } from './WorkspaceFolderButton';
import { matchesSkillSelection, skillAdditionUnavailable } from './skill-picker';

const EMPTY_SKILLS: readonly TurnSkillSelection[] = [];

export function ChatContinuation({
  taskId,
  onResume,
}: {
  taskId: string;
  onResume: (text: string, skills: readonly TurnSkillSelection[]) => void;
}) {
  const reply = useAppStore((s) => s.messagesByTask[taskId]?.at(-1));
  const hasFolder = useAppStore((state) => taskHasEffectiveWorkspaceRoot(taskId, state));
  const catalog = useAppStore((s) => s.skillCatalog);
  const catalogTaskId = useAppStore((s) => s.skillCatalogTaskId);
  const pinnedSkills = useAppStore((s) => s.skillSelectionByTask[taskId]) ?? EMPTY_SKILLS;
  const runtime = useAppStore((s) => s.runtime);
  const picker = useAppStore((s) => s.modelPicker);
  const resuming = useRef(false);
  const teamStarted = useAppStore((s) =>
    s.teamByTask[taskId]?.workers.some((w) => w.kind === 'worker'),
  );

  if (reply?.author !== 'assistant' || reply.turnId === null) return null;
  const connection = picker.taskId === taskId ? picker.selection?.connectionId : null;
  const lastLine = reply.content.trimEnd().split('\n').at(-1)?.trim();
  const folderRequested = lastLine === WORKSPACE_REQUEST;
  const match = requestedSkill(lastLine ?? '');
  const skill =
    catalogTaskId === taskId && match
      ? catalog.find(({ ref }) => ref.source === match[1] && ref.skillId === match[2])
      : undefined;
  const skillRuntime = skillRuntimeForConnection(connection, runtime.kind);
  if (!folderRequested && (!skill || !skill.enabled)) return null;
  const unavailable = skill
    ? skillAdditionUnavailable(skill, skillRuntime, pinnedSkills, teamStarted === true)
    : undefined;

  if (folderRequested && !hasFolder)
    return (
      <div className="chat-continuation">
        <WorkspaceFolderButton taskId={taskId} />
      </div>
    );
  async function resume(item?: SkillCatalogItem): Promise<boolean> {
    let state = useAppStore.getState();
    const draftRevision = state.draftRevisionByTask[taskId];
    const canResume = (state: ReturnType<typeof useAppStore.getState>) =>
      state.selectedTaskId === taskId &&
      !state.skillSelectionLoadingByTask[taskId] &&
      !state.sendingByTask[taskId] &&
      state.draftRevisionByTask[taskId] === draftRevision &&
      state.messagesByTask[taskId]?.at(-1)?.id === reply?.id;
    if (!canResume(state)) return false;
    if (state.skillSelectionByTask[taskId] === undefined) {
      const loaded = await state.refreshSkillSelection(taskId);
      state = useAppStore.getState();
      if (!canResume(state)) return false;
      if (!loaded) {
        state.showToast('Skill の選択を読み込めませんでした。もう一度お試しください。');
        return false;
      }
    }
    const selected = state.skillSelectionByTask[taskId] ?? EMPTY_SKILLS;
    if (item) {
      const current = state.skillCatalog.find((candidate) =>
        matchesSkillSelection(item, candidate),
      );
      const currentConnection =
        state.modelPicker.taskId === taskId ? state.modelPicker.selection?.connectionId : null;
      if (
        state.skillCatalogTaskId !== taskId ||
        current === undefined ||
        skillAdditionUnavailable(
          current,
          skillRuntimeForConnection(currentConnection, state.runtime.kind),
          selected,
          state.teamByTask[taskId]?.workers.some((worker) => worker.kind === 'worker') === true,
        ) !== undefined
      )
        return false;
    }
    const text = item
      ? `「${item.ref.skillId}」を使って、先ほどの依頼を続けてください。`
      : '選んだ作業フォルダーで、先ほどの依頼を続けてください。';
    if (item && !selected.some((binding) => matchesSkillSelection(binding, item))) {
      const nextRevision = (state.skillSelectionRevisionByTask[taskId] ?? 0) + 1;
      await state.setSkillSelection(taskId, [...selected, { kind: item.kind, ref: item.ref }]);
      state = useAppStore.getState();
      if (
        !canResume(state) ||
        state.skillSelectionRevisionByTask[taskId] !== nextRevision ||
        state.runtime !== runtime ||
        state.modelPicker !== picker
      )
        return false;
      if (
        !state.skillSelectionByTask[taskId]?.some((binding) => matchesSkillSelection(binding, item))
      ) {
        state.showToast('Skillの選択を保存できませんでした。もう一度お試しください。');
        return false;
      }
    }
    onResume(text, state.skillSelectionByTask[taskId] ?? EMPTY_SKILLS);
    return true;
  }
  return (
    <div className="chat-continuation">
      <button
        type="button"
        className="turn-diff-action"
        disabled={unavailable !== undefined}
        onClick={async () => {
          if (resuming.current) return;
          resuming.current = true;
          try {
            await resume(skill);
          } finally {
            resuming.current = false;
          }
        }}
      >
        {skill
          ? `${skill.ref.source}/${skill.ref.skillId} を使って続ける`
          : 'この作業フォルダーで続ける'}
      </button>
      {unavailable && (
        <p className="composer-action-unavailable" role="status">
          {unavailable}
        </p>
      )}
    </div>
  );
}
