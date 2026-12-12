import type { TeamActivitySummary, TeamDetail, WorkerSummary } from '../types/sprint-coder';
import { orderedActivities } from './team-activity-display';
import { latestExecutionForWorker, workerStatusLabel } from './team-execution-display';

type Point = { x: number; y: number };
type Member = Pick<WorkerSummary, 'id' | 'parentAgentId' | 'depth'>;
const directions = [
  [0, -2],
  [2, 1],
  [-2, 1],
  [2, -1],
  [0, 2],
  [-2, -1],
] as const;

// Search outward from the delegating agent. Integer half-steps keep the six neighbours
// on the same hexagonal grid even when one manager has more than six reports.
export function honeycombPositions(leader: string, members: readonly Member[]) {
  const origin = { x: 0, y: 0 };
  const positions = new Map<string, Point>([[leader, origin]]);
  const occupied = new Set(['0,0']);
  for (const member of [...members].sort((a, b) => a.depth - b.depth)) {
    if (positions.has(member.id)) continue;
    const parent = positions.get(member.parentAgentId ?? leader) ?? origin;
    const queue = [parent];
    const seen = new Set([parent.x + ',' + parent.y]);
    search: for (const point of queue) {
      for (const [dx, dy] of directions) {
        const next = { x: point.x + dx * 52, y: point.y + dy * 60 };
        const key = next.x + ',' + next.y;
        if (seen.has(key)) continue;
        if (!occupied.has(key)) {
          positions.set(member.id, next);
          occupied.add(key);
          break search;
        }
        seen.add(key);
        queue.push(next);
      }
    }
  }
  return positions;
}

const liveLabels = {
  invited: '参加待ち',
  spawning: '準備中',
  ready: '待機中',
  busy: '作業中',
  waiting: '待機中',
  done: '完了',
  failed: '失敗',
  stopped: '停止済み',
};
const teamLabels = {
  draft: '準備中',
  forming: '編成中',
  active: '進行中',
  paused: '一時停止',
  winding_down: '終了処理中',
  completed: '完了',
  failed: '失敗',
};
function recordedState(event: TeamActivitySummary): string {
  switch (event.type) {
    case 'worker_hired':
      return '参加';
    case 'task_assigned':
      return '担当決定';
    case 'execution_queued':
      return '順番待ち';
    case 'execution_waiting':
      return '待機中';
    case 'execution_started':
    case 'attempt_started':
      return '作業中';
    case 'steered':
      return '指示追加';
    case 'attempt_finished':
    case 'execution_finished':
      return event.status === 'completed' ? '完了' : event.status === 'failed' ? '失敗' : '終了';
    case 'worker_reported':
      return '報告済み';
    case 'worker_stopped':
      return '停止済み';
  }
}

export function teamHistory(detail: TeamDetail) {
  const events = orderedActivities(detail.activities);
  const leader = detail.team.leaderAgentId;
  const agents = new Map(detail.workers.filter((w) => w.kind === 'worker').map((w) => [w.id, w]));
  const parents = new Map<string, string>();
  for (const event of events) {
    if (event.type === 'worker_hired' && event.subjectAgentId && event.actorAgentId)
      parents.set(event.subjectAgentId, event.actorAgentId);
  }
  const members = [...agents.values()].map((worker) => ({
    id: worker.id,
    depth: worker.depth,
    parentAgentId: worker.parentAgentId ?? parents.get(worker.id) ?? null,
  }));
  const positions = honeycombPositions(leader, members);
  const nodes = [...positions].map(([id, point], index) => {
    const worker = agents.get(id);
    const current = worker
      ? workerStatusLabel(worker, latestExecutionForWorker(detail.executions, id))
      : null;
    return {
      ...point,
      id,
      index,
      role: worker ? worker.role.trim() || '担当者' : 'リーダー',
      parentId: worker?.parentAgentId ?? parents.get(id) ?? null,
      status:
        worker && current
          ? current === worker.state
            ? liveLabels[worker.state]
            : current
          : teamLabels[detail.team.state],
      worker,
    };
  });
  return { events, leader, nodes };
}

export function teamFrame(history: ReturnType<typeof teamHistory>, step: number | null) {
  if (step === null) return history.nodes;
  const states = new Map<string, string>([[history.leader, '指揮']]);
  for (const event of history.events.slice(0, step)) {
    if (event.actorAgentId && !states.has(event.actorAgentId))
      states.set(event.actorAgentId, '参加');
    if (event.subjectAgentId) states.set(event.subjectAgentId, recordedState(event));
  }
  return history.nodes.flatMap((node) => {
    const status = states.get(node.id);
    return status ? [{ ...node, status }] : [];
  });
}
