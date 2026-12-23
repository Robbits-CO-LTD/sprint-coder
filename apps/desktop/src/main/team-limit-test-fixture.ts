import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { newTeamBudget, type TeamLimitAmounts } from '@sprint-coder/domain';
import { expect, vi } from 'vitest';
import { workspaceMutationBinding } from './path-guard';
import { SqlitePersistenceClient } from './persistence';
import {
  TeamCoordinator,
  type TeamWorkerRuntime,
  type WorkerActivityEvent,
  type WorkerRuntimeResult,
} from './team-coordinator';
import { allCriteriaDone } from './team-worker-criteria';
import { WorkerWorktreeManager } from './worker-worktree';

type ExecuteInput = Parameters<TeamWorkerRuntime['execute']>[0];

const cleanup: (() => void)[] = [];

export function cleanUpLimitFixtures(): void {
  for (const run of cleanup.splice(0).reverse()) run();
}

function temporary(name: string): string {
  const directory = realpathSync.native(
    mkdtempSync(join(tmpdir(), `sprint-coder-limits-${name}-`)),
  );
  cleanup.push(() => {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows では Git がしばらくファイルを離さないことがある。
    }
  });
  return directory;
}

export function openLimitDatabase(path = join(temporary('db'), 'test.sqlite3')) {
  const persistence = new SqlitePersistenceClient(path);
  let closed = false;
  const close = () => {
    if (!closed) persistence.close();
    closed = true;
  };
  cleanup.push(close);
  return { path, persistence, close };
}

export function gitWorkspace(): string {
  const home = temporary('home');
  writeFileSync(join(home, '.gitconfig'), '[core]\n autocrlf = false\n');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
  const workspace = temporary('workspace');
  const git = (...args: string[]) => {
    const result = spawnSync(
      'git',
      ['-C', workspace, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
      { encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(0);
  };
  git('init', '-q');
  writeFileSync(join(workspace, 'README.md'), 'base\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'base');
  return workspace;
}

/** 終わらせるか止めるまで動き続け、言われた量だけを使ったと知らせる担当。 */
export class MeteredRuntime implements TeamWorkerRuntime {
  readonly inputs: ExecuteInput[] = [];
  readonly stops: string[] = [];
  /** `stop` が返るのを遅らせる・失敗させる。 */
  beforeStop: ((agentId: string) => Promise<void>) | undefined;
  private readonly runs = new Map<
    string,
    { input: ExecuteInput; end(result: 'succeeded' | 'failed' | Error): void }
  >();

  async start() {
    return { pid: null };
  }

  async stop(agentId: string): Promise<void> {
    this.stops.push(agentId);
    await this.beforeStop?.(agentId);
    this.runs.get(agentId)?.end(new Error('Worker execution stopped'));
  }

  async execute(input: ExecuteInput): Promise<WorkerRuntimeResult> {
    this.inputs.push(input);
    const startedAt = Date.now();
    const status = await new Promise<'succeeded' | 'failed'>((resolve, reject) =>
      this.runs.set(input.worker.id, {
        input,
        end: (result) => {
          this.runs.delete(input.worker.id);
          if (result instanceof Error) reject(result);
          else resolve(result);
        },
      }),
    );
    return {
      claims: {
        deliveryId: input.envelope.deliveryId,
        sourceAgentId: input.envelope.sourceAgentId,
        targetAgentId: input.envelope.targetAgentId,
      },
      completion: {
        status,
        summary: '終わりました',
        artifacts: [],
        verification: [{ name: 'fixture', outcome: status === 'failed' ? 'fail' : 'pass' }],
        risks: [],
        criteria: allCriteriaDone(input.doneCriteria, '確かめた'),
      },
      usage: { costCents: 0, tokens: 1, timeMs: Date.now() - startedAt, toolCalls: 0 },
    };
  }

  isRunning(workerId: string): boolean {
    return this.runs.has(workerId);
  }

  /** この実行の最初からの合計を知らせる。 */
  use(workerId: string, inputTokens: number | null, toolCalls = 0): void {
    this.runs.get(workerId)!.input.onEvent?.({
      type: 'usage',
      toolCalls,
      ...(inputTokens === null
        ? {}
        : {
            providerUsage: {
              inputTokens,
              outputTokens: null,
              cacheReadTokens: null,
              cacheWriteTokens: null,
              reasoningTokens: null,
              providerCost: null,
              source: 'runtime_observed',
            },
          }),
    } satisfies WorkerActivityEvent);
  }

  finish(workerId: string, status: 'succeeded' | 'failed' = 'succeeded'): void {
    this.runs.get(workerId)!.end(status);
  }

  /** 止められていないのに、担当が落ちる。 */
  crash(workerId: string): void {
    this.runs.get(workerId)!.end(new Error('Worker crashed'));
  }
}

export function setBudget(path: string, teamId: string, budget: Readonly<object>): void {
  const db = new Database(path);
  db.prepare('UPDATE teams SET budget_json = ? WHERE id = ?').run(JSON.stringify(budget), teamId);
  db.close();
}

/** 作業場所の用意は Git を何度も呼ぶので、混んだ Windows では数十秒かかる。 */
export const soon = <T>(check: () => T) => vi.waitFor(check, { timeout: 60_000, interval: 20 });

/** 1 件 1,000 トークン・道具 10 回、合計 100,000 トークンの Team。 */
export async function limitedTeam(
  options: {
    workers?: number;
    workspace?: string;
    /** `workspace` をプロジェクトのフォルダーにする（グラフの計画で書き込む時に要る）。 */
    project?: boolean;
    work?: Partial<TeamLimitAmounts>;
    team?: Partial<TeamLimitAmounts>;
    budget?: Readonly<object>;
  } = {},
) {
  const { path, persistence, close } = openLimitDatabase();
  let projectId: string | undefined;
  if (options.workspace !== undefined && options.project === true) {
    const binding = await workspaceMutationBinding(options.workspace);
    projectId = persistence.createProject({
      name: '上限のある仕事',
      folders: [
        {
          id: randomUUID(),
          path: binding.canonicalPath,
          canonicalPath: binding.canonicalPath,
          label: 'root',
          role: 'primary',
          workspaceKey: binding.workspaceKey,
          rootIdentityDigest: binding.rootIdentityDigest,
        },
      ],
    }).id;
  }
  const task = persistence.createTask('上限のある仕事', false, projectId);
  if (options.workspace !== undefined && projectId === undefined)
    persistence.setWorkspace(task.id, options.workspace);
  const runtime = new MeteredRuntime();
  const worktreesRoot = options.workspace === undefined ? undefined : temporary('worktrees');
  const coordinatorOn = (client: SqlitePersistenceClient, on: TeamWorkerRuntime) =>
    new TeamCoordinator(
      client,
      on,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      worktreesRoot === undefined ? undefined : new WorkerWorktreeManager({ worktreesRoot }),
    );
  const coordinator = coordinatorOn(persistence, runtime);
  const write = options.workspace !== undefined;
  const workers: string[] = [];
  for (let index = 0; index < (options.workers ?? 1); index += 1)
    workers.push(
      (
        await coordinator.hireWorker({
          taskId: task.id,
          role: `worker-${String(index)}`,
          objective: 'work',
          contextInheritancePolicy: 'none',
          writeCapable: write,
        })
      ).id,
    );
  const teamId = persistence.getTeamByTask(task.id)!.id;
  const fresh = newTeamBudget() as { team: object; work: object };
  setBudget(
    path,
    teamId,
    options.budget ?? {
      ...fresh,
      team: { ...fresh.team, tokens: 100_000, ...options.team },
      work: { ...fresh.work, tokens: 1_000, toolCalls: 10, ...options.work },
    },
  );
  const detail = () => coordinator.get(task.id)!;
  const summary = (executionId: string) =>
    detail().executions.find(({ id }) => id === executionId)!;
  return {
    path,
    persistence,
    close,
    runtime,
    coordinator,
    coordinatorOn,
    taskId: task.id,
    teamId,
    workers,
    detail,
    summary,
    revision: () => persistence.getTeam(teamId).revision,
    state: (executionId: string) => persistence.getTeamExecution(executionId).state,
    reasons: (executionId: string) =>
      persistence.listTeamAttempts(executionId).map(({ terminalReason }) => terminalReason),
    reports: () => coordinator.listWorkerReports(task.id, 0),
    /** 作業を 1 件頼み、担当が動き出すまで待つ。 */
    start: async (worker = 0) => {
      const { executionId } = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: workers[worker]!,
        content: 'ゲームを作る',
        doneCriteria: ['できている'],
        accessMode: write ? 'workspace-write' : 'read-only',
      });
      await soon(() => expect(runtime.isRunning(workers[worker]!)).toBe(true));
      return executionId;
    },
  };
}
export type LimitedTeam = Awaited<ReturnType<typeof limitedTeam>>;
