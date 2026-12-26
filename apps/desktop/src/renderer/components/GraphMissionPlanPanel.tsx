import { useEffect, useState } from 'react';
import type {
  GraphMissionPlan,
  GraphView,
  TeamMissionStepSummary,
  GraphWorkspaceReview,
} from '@sprint-coder/contracts';
import { useAppStore } from '../store/appStore';
import { GraphMissionReviewNotice } from './GraphMissionReviewNotice';
import { useGraphDisclosure } from '../lib/graph-view-preference';
import { GraphMissionUpdatePanel } from './GraphMissionUpdatePanel';
import { stoppedExecutionReason } from '../lib/team-execution-display';

const executionLabels: Record<TeamMissionStepSummary['state'], string> = {
  assigned: '開始待ち',
  queued: '待機中',
  waiting_verification: '確認待ち',
  waiting_rate_limit: '接続待ち',
  running: '実行中',
  waiting_resume: '再開待ち',
  completed: '完了',
  failed: '失敗',
  canceled: '中止',
};
const waitLabels = {
  dependencies: '前提工程待ち',
  resources: '共有資源待ち',
  'write-conflicts': '変更範囲の競合待ち',
  'owner-active': '停止確認待ち',
};

export function GraphMissionPlanPanel({
  view,
  plan,
  sourceStamp,
}: {
  view: GraphView;
  plan: GraphMissionPlan;
  sourceStamp: string | null;
}) {
  const taskId = view.taskId;
  const [open, setOpen] = useGraphDisclosure(view, 'planOpen');
  const team = useAppStore((state) => state.teamByTask[taskId]);
  const mission =
    team?.missions.find(
      (mission) =>
        mission.graph?.id === view.id && mission.graph.semanticRevision === view.revision,
    ) ??
    team?.missions.find(
      (mission) =>
        mission.graph?.id === view.id &&
        !['completed', 'failed', 'canceled'].includes(mission.state),
    );
  const updating = Boolean(mission?.graph && mission.graph.semanticRevision !== view.revision);
  const executions = new Map(team?.executions.map((item) => [item.id, item]));
  const hasUnverifiedCriteria = (step: TeamMissionStepSummary) =>
    step.state === 'completed' &&
    (executions.get(step.executionId)?.unverifiedCriteria?.length ?? 0) > 0;
  const rootLabel = useWorkspaceRootLabels(taskId);
  const workers = plan.steps.map((step) => {
    const worker = team?.workers.find((worker) => worker.id === step.workerId);
    return [
      step.workerId,
      worker?.state,
      worker?.writeCapable,
      team?.executions.some(
        (execution) =>
          execution.assigneeAgentId === step.workerId &&
          !['completed', 'failed', 'canceled'].includes(execution.state),
      ),
    ];
  });
  return (
    <details
      className="graph-history"
      data-testid="graph-mission-plan"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {updating ? '実行計画の変更案' : mission ? '実行状況' : '実行計画案'} · {plan.steps.length}
        工程
      </summary>
      <div className="graph-history-content">
        {updating && mission?.graph ? (
          <GraphMissionUpdatePanel
            key={`${view.instanceId}:${view.renderRevision}:${mission.id}:${mission.graph.semanticRevision}`}
            input={{
              taskId,
              instanceId: view.instanceId,
              renderRevision: view.renderRevision,
              missionId: mission.id,
              expectedSemanticRevision: mission.graph.semanticRevision,
            }}
          />
        ) : null}
        {!mission ? (
          <GraphMissionReviewNotice
            input={{ taskId, instanceId: view.instanceId, renderRevision: view.renderRevision }}
            reviewKey={
              sourceStamp === null
                ? null
                : JSON.stringify([view.instanceId, sourceStamp, team?.team.state, workers])
            }
          />
        ) : (
          <p role="status" data-testid="graph-mission-state">
            {mission.state === 'completed'
              ? mission.steps.some(hasUnverifiedCriteria)
                ? 'すべての工程が完了しましたが、未確認の完了条件が残っています。'
                : 'すべての工程が完了しました。'
              : '合意した計画の実行状況'}
          </p>
        )}
        {!mission ? (
          <p className="settings-hint">
            担当・変更範囲・前提工程を確認し、この計画で開始できます。
          </p>
        ) : null}
        <strong>{plan.objective}</strong>
        <ul>
          {plan.doneCriteria.map((criterion, index) => (
            <li key={index}>{criterion}</li>
          ))}
        </ul>
        <ol>
          {plan.steps.map((step) => (
            <li key={step.key}>
              <strong>
                {step.key} · {step.objective}
              </strong>
              <p>
                担当:{' '}
                {team?.workers.find((worker) => worker.id === step.workerId)?.role ??
                  `未確認（${step.workerId}）`}{' '}
                · {step.access === 'read-only' ? '読取りのみ' : 'Workspaceへの書込み'}
              </p>
              {mission?.steps.find((item) => item.graph?.key === step.key)
                ? (() => {
                    const execution = mission.steps.find((item) => item.graph?.key === step.key)!;
                    // A resumed step keeps waiting_resume, and its old failure, until the
                    // scheduler admits it; that reason no longer explains where it stands.
                    const stoppedReason = execution.graph?.stepResumePending
                      ? null
                      : stoppedExecutionReason({
                          // The step's own state is what the line above shows (issue #841).
                          state: execution.state,
                          terminalReason:
                            executions.get(execution.executionId)?.terminalReason ?? null,
                        });
                    return (
                      <>
                        <p data-testid="graph-step-state">
                          {execution.graph?.waitReason
                            ? waitLabels[execution.graph.waitReason]
                            : execution.graph?.stepResumePending
                              ? '再開済み · 依存の完了待ち'
                              : hasUnverifiedCriteria(execution)
                                ? '完了（未確認あり）'
                                : executionLabels[execution.state]}
                          {execution.graph?.resourceState === 'quarantined'
                            ? ' · 資源を保持して停止確認待ち'
                            : ''}
                          {stoppedReason !== null ? ` · 理由: ${stoppedReason}` : ''}
                        </p>
                        {!updating &&
                        (execution.graph?.integrationResumeAvailable ||
                          execution.graph?.stepResumeAvailable) ? (
                          <GraphResumeButton
                            // The mode is part of the identity: a pending/error left over from one
                            // resume must not carry into the other.
                            key={`${view.instanceId}:${execution.executionId}:${execution.graph.generation}:${
                              execution.graph.integrationResumeAvailable ? 'integration' : 'step'
                            }`}
                            view={view}
                            missionId={mission.id}
                            stepKey={step.key}
                            generation={execution.graph.generation}
                            integration={execution.graph.integrationResumeAvailable}
                            reviewRequired={execution.graph.workspaceReviewRequired ?? false}
                          />
                        ) : null}
                      </>
                    );
                  })()
                : null}
              <p>前提工程: {step.dependsOn.length ? step.dependsOn.join('・') : 'なし'}</p>
              <ul>
                {step.doneCriteria.map((criterion, index) => (
                  <li key={index}>{criterion}</li>
                ))}
              </ul>
              {step.access === 'workspace-write' && step.writeClaims.length === 0 ? (
                <p>変更範囲未指定: Workspace全体として扱います。</p>
              ) : null}
              {step.writeClaims.length ? (
                <div>
                  変更範囲
                  <ul>
                    {step.writeClaims.map((claim, index) => (
                      <li key={index}>
                        {rootLabel(claim.rootId)}: {claim.path ?? 'Workspace全体'}
                        {claim.semanticKeys.length
                          ? ` · 競合キー: ${claim.semanticKeys.join('・')}`
                          : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {step.resourceClaims.length ? (
                <div>
                  共有資源
                  <ul>
                    {step.resourceClaims.map((claim, index) => (
                      <li key={index}>
                        {claim.key}（
                        {claim.scope === 'machine'
                          ? 'この端末全体'
                          : `Workspace: ${rootLabel(claim.rootId)}`}
                        ）
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p>共有資源: なし</p>
              )}
            </li>
          ))}
        </ol>
      </div>
    </details>
  );
}

/**
 * The plan names Workspace roots by their id, which reads as a bare UUID (issue #842). This resolves
 * each id to the label of the Task's effective Workspace root (its folder name); `legacy-primary`
 * stands for the primary root, as Main's review reads it. An id that cannot be resolved (not loaded
 * yet, or no longer a root) is shown as a generic Workspace rather than as the UUID.
 */
function useWorkspaceRootLabels(taskId: string): (rootId: string | null) => string {
  const [workspace, setWorkspace] = useState<{
    taskId: string;
    primaryRootId: string | null;
    labels: ReadonlyMap<string, string>;
  } | null>(null);
  useEffect(() => {
    const api = window.sprintCoder?.workspace;
    if (typeof api?.getEffective !== 'function') return;
    let current = true;
    api
      .getEffective(taskId)
      .then((set) => {
        if (!current) return;
        setWorkspace({
          taskId,
          primaryRootId: set.primaryRootId,
          labels: new Map(set.roots.map((root) => [root.rootId, root.label])),
        });
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [taskId]);
  return (rootId) => {
    if (rootId === null || workspace === null || workspace.taskId !== taskId) return 'Workspace';
    const id = rootId === 'legacy-primary' ? workspace.primaryRootId : rootId;
    return (id === null ? undefined : workspace.labels.get(id)) ?? 'Workspace（未確認）';
  };
}

/**
 * One control for the two ways a parked graph step moves again. `integration` means the Worker
 * already delivered its result and only the repository step is left, so it resumes that and never
 * runs the Worker again; otherwise the step itself is dispatched once more. Each half carries its
 * own trusted-activation kind and intent, so an activation for one can never drive the other.
 */
function GraphResumeButton({
  view,
  missionId,
  stepKey,
  generation,
  integration,
  reviewRequired,
}: {
  view: GraphView;
  missionId: string;
  stepKey: string;
  generation: number;
  integration: boolean;
  reviewRequired: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<GraphWorkspaceReview | null>(null);
  const input = {
    taskId: view.taskId,
    instanceId: view.instanceId,
    renderRevision: view.renderRevision,
    missionId,
    stepKey,
    generation,
    ...(!integration && review ? { workspaceReviewDigest: review.digest } : {}),
  };
  const resume = async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const api = window.sprintCoder?.graphs;
      if (!api) throw new Error('アプリとの接続を確認できませんでした。');
      if (integration) await api.resumeIntegration(input);
      else await api.resumeStep(input);
    } catch (error) {
      setReview(null);
      setError(error instanceof Error ? error.message : '再開できませんでした。');
    } finally {
      setPending(false);
    }
  };
  return (
    <div>
      {!integration && reviewRequired ? (
        <>
          <p>中断前の変更を保持しています。変更一覧を確認し、同じ作業場所で続きを実行できます。</p>
          <button
            type="button"
            className="settings-secondary-button"
            disabled={pending}
            onClick={() => {
              setPending(true);
              setError(null);
              setReview(null);
              const api = window.sprintCoder?.graphs;
              if (!api) {
                setError('アプリとの接続を確認できませんでした。');
                setPending(false);
                return;
              }
              void api
                .reviewWorkspace(input)
                .then(setReview)
                .catch(() => {
                  setError(
                    '保持した変更を確認できませんでした。停止状態と作業場所を確認してください。',
                  );
                })
                .finally(() => setPending(false));
            }}
          >
            保持した変更一覧を確認
          </button>
          {review ? (
            <div data-testid="graph-workspace-review">
              <p>
                {review.files.length}ファイルの変更を保持しています。完了・統合済みではありません。
              </p>
              <ul>
                {review.files.map((file) => (
                  <li key={`${file.repository}:${file.path}`}>
                    リポジトリ {file.repository}: {file.path}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : null}
      <button
        type="button"
        className="button"
        disabled={pending || (!integration && reviewRequired && !review)}
        onClick={() => void resume()}
      >
        {pending
          ? '確認しています…'
          : integration
            ? '完了した変更の統合を再開'
            : reviewRequired
              ? '変更を保持して工程を再開'
              : 'この工程を再開'}
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
