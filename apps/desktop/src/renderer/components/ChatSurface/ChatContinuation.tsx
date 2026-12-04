import { useMemo, useRef } from 'react';
import { skillRuntimeForConnection } from './skill-runtime';
import { FOLDER_ADD_REQUEST, requestedSkill, WORKSPACE_REQUEST } from '../../../chat-continuation';
import { ReferenceFolderRequest } from './ReferenceFolderRequest';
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
  const projectId = useAppStore((state) => {
    const id = state.tasks.find((task) => task.id === taskId)?.projectId;
    return id != null && state.projects.some((project) => project.id === id && !project.archived)
      ? id
      : null;
  });
  const catalog = useAppStore((s) => s.skillCatalog);
  const catalogTaskId = useAppStore((s) => s.skillCatalogTaskId);
  const pinnedSkills = useAppStore((s) => s.skillSelectionByTask[taskId]) ?? EMPTY_SKILLS;
  const runtime = useAppStore((s) => s.runtime);
  const picker = useAppStore((s) => s.modelPicker);
  const modelScope = useMemo(() => ({ runtime, picker }), [runtime, picker]);
  const resuming = useRef(false);
  const teamStarted = useAppStore((s) =>
    s.teamByTask[taskId]?.workers.some((w) => w.kind === 'worker'),
  );

  if (reply?.author !== 'assistant' || reply.turnId === null) return null;
  const connection = picker.taskId === taskId ? picker.selection?.connectionId : null;
  const lastLine = reply.content.trimEnd().split('\n').at(-1)?.trim();
  const folderRequested = lastLine === WORKSPACE_REQUEST;
  const referenceRequested = lastLine === FOLDER_ADD_REQUEST;
  const match = requestedSkill(lastLine ?? '');
  const skill =
    catalogTaskId === taskId && match
      ? catalog.find(({ ref }) => ref.source === match[1] && ref.skillId === match[2])
      : undefined;
  const skillRuntime = skillRuntimeForConnection(connection, runtime.kind);
  if (!referenceRequested && !folderRequested && (!skill || !skill.enabled)) return null;
  const unavailable = skill
    ? skillAdditionUnavailable(skill, skillRuntime, pinnedSkills, teamStarted === true)
    : undefined;

  if (folderRequested && !hasFolder) return <WorkspaceFolderButton taskId={taskId} />;
  async function resume(
    item?: SkillCatalogItem,
    references?: { projectId: string; addedIds: readonly string[] },
  ): Promise<boolean> {
    let state = useAppStore.getState();
    const draftRevision = state.draftRevisionByTask[taskId];
    const canResume = (state: ReturnType<typeof useAppStore.getState>) =>
      state.selectedTaskId === taskId &&
      !state.skillSelectionLoadingByTask[taskId] &&
      !state.sendingByTask[taskId] &&
      state.draftRevisionByTask[taskId] === draftRevision &&
      state.messagesByTask[taskId]?.at(-1)?.id === reply?.id &&
      (references === undefined ||
        (state.runtime === runtime &&
          state.modelPicker === picker &&
          state.tasks.find((task) => task.id === taskId)?.projectId === references.projectId &&
          state.projects.some(
            (project) => project.id === references.projectId && !project.archived,
          )));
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
    if (references !== undefined) {
      const bridge = window.sprintCoder?.projects?.referenceFolders;
      if (typeof bridge?.available !== 'function') return false;
      const available = await bridge.available(taskId, [...references.addedIds]).catch(() => false);
      state = useAppStore.getState();
      if (!available || !canResume(state)) return false;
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
    const text =
      references !== undefined
        ? '追加した参照フォルダーを使って、先ほどの依頼を続けてください。'
        : item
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
  if (referenceRequested)
    return (
      <ReferenceFolderRequest
        key={`${reply.id}:${projectId ?? ''}`}
        taskId={taskId}
        projectId={projectId}
        modelScope={modelScope}
        onResume={(id, addedIds) => resume(undefined, { projectId: id, addedIds })}
      />
    );
  return (
    <div>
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
