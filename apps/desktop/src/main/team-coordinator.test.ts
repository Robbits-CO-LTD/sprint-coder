import {
  configureDesktopControlTeamCursors,
  markDesktopControlWorker,
  resetDesktopControlSessions,
} from './desktop-control-session';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { chmod, lstat, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { electronTestExecutablePath } from './electron-test-runtime';
import { gitExecFile } from './safe-git';
import {
  assertShardReport,
  electronBridgeShardIndices,
  collectedTestNames,
  partitionTestNames,
  testNamesPattern,
} from './electron-test-shards';
import type {
  AgentRecord,
  TeamExecutionIsolationRecord,
  TeamMissionRecord,
  TeamSnapshot,
} from './persistence';
import { SqlitePersistenceClient, TeamConflictError, TeamRehireBlockedError } from './persistence';
import { countRequiredTeamWorkers } from './ipc';
import {
  DeterministicTeamWorkerRuntime,
  TEAM_PROGRESS_PUBLISH_INTERVAL_MS,
  TeamCoordinator,
  WORKER_SELF_REPORTED_EVIDENCE_PREFIX,
  WorkerEgressDeniedError,
  WorkerRuntimeControlError,
  WorkerRuntimeExitUnconfirmedError,
  WorkerRuntimeFailureError,
  captureGitWorkspaceFingerprint,
  executeWithWatchdog,
  priorConversationForAgent,
  runtimeStopConfirmed,
  teamRepositoryMutationKey,
  type TeamDiagnosticEvent,
  type TeamResultReadRequest,
  type TeamResultReadSource,
  type TeamRuntimeConversationItem,
  type TeamWorkerRuntime,
  type WorkerRuntimeResult,
  type WorkerActivityEvent,
} from './team-coordinator';
import type { GraphMissionPlan, TeamDetail } from '@sprint-coder/contracts';
import { TEAM_ASSIGNMENT_RATE_LIMIT, type TeamEnvelope } from '@sprint-coder/domain';
import { nextGraphDocument } from './graph-document';
import { graphMissionContextDigest, graphMissionContextFor } from './graph-mission-review';
import { TeamExecutionScheduler } from './team-execution-scheduler';
import { executeTeamTool, teamToolError } from './team-tools';
import {
  TeamHireRevokedError,
  TeamWorkspaceRepositoryError,
  teamWorkspaceRepositoryMessage,
} from './team-workspace-repository';
import { ConnectionAdmissionController } from './connection-admission';
import { MAIN_CONFIRMED_REPORT_EVIDENCE, allCriteriaDone } from './team-worker-criteria';
import { TeamIntegrationScheduler, type TeamIntegrationJob } from './team-integration-scheduler';
import { ProviderRateLimitedError } from './provider-rate-limit-retry';
import {
  WorkerWorktreeManager,
  WorktreeError,
  WorktreeIntegrationConflictError,
  type TreeRemovalFs,
} from './worker-worktree';
import type { ApprovalWaitObserver } from './tool-broker';
import { ManagedCodingHarness } from './provider-workspace-tools';
import { workspaceMutationBinding } from './path-guard';
import {
  LOCAL_PROVIDER_TEST_SELECTION,
  localProviderTestConnection,
} from './provider-connection-test-fixture';
import {
  runtimeWorkspaceSetFromLegacyPath,
  type RuntimeFailureDiagnostic,
  type RuntimeWorkspaceSet,
} from '../runtime-host/protocol';

const cleanup: string[] = [];
const runsWithElectronAbi = process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1';
const execFileAsync = promisify(execFile);

function removeTemporaryDirectory(
  directory: string,
  platform = process.platform,
  remove: typeof rmSync = rmSync,
): void {
  try {
    remove(directory, {
      recursive: true,
      force: true,
      maxRetries: platform === 'win32' ? 5 : 0,
      retryDelay: 100,
    });
  } catch (error) {
    // Git can retain Windows file handles beyond Node's retry window. The runner is ephemeral, so
    // an exhausted cleanup must not replace a successful integration assertion with an EPERM.
    if (platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return;
    throw error;
  }
}

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'sprint-coder-team-git-home-'));
  cleanup.push(home);
  writeFileSync(join(home, '.gitconfig'), '[core]\n autocrlf = false\n');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const directory of cleanup.splice(0)) removeTemporaryDirectory(directory);
});

describe('DeterministicTeamWorkerRuntime E2E hold', () => {
  const HOLD = 'SPRINT_CODER_E2E_HOLD_TEAM_WORKER_AFTER_FIRST_EVENT';
  const run = (
    runtime: DeterministicTeamWorkerRuntime,
    events: string[],
    signal?: AbortSignal,
    observe?: (event: WorkerActivityEvent) => void,
  ): Promise<WorkerRuntimeResult> =>
    runtime.execute({
      worker: { id: 'worker-store', role: 'store' } as unknown as AgentRecord,
      envelope: {
        deliveryId: 'delivery-1',
        sourceAgentId: 'leader',
        targetAgentId: 'worker-store',
      } as unknown as TeamEnvelope,
      content: '結合確認',
      onEvent: (event) => {
        events.push(event.type);
        observe?.(event);
      },
      ...(signal === undefined ? {} : { signal }),
    });

  it('completes normally while the flag is unset', async () => {
    const events: string[] = [];
    await expect(run(new DeterministicTeamWorkerRuntime(), events)).resolves.toMatchObject({
      completion: { status: 'succeeded' },
    });
    expect(events).toEqual(['accepted', 'activity', 'completed']);
  });

  it('holds after the first activity event and completes once the flag is cleared', async () => {
    vi.stubEnv(HOLD, '1');
    const events: string[] = [];
    const pending = run(new DeterministicTeamWorkerRuntime(), events);
    await vi.waitFor(() => expect(events).toEqual(['accepted', 'activity']));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(events).toEqual(['accepted', 'activity']);
    vi.stubEnv(HOLD, '');
    await expect(pending).resolves.toMatchObject({ completion: { status: 'succeeded' } });
    expect(events).toEqual(['accepted', 'activity', 'completed']);
  });

  it('holds only the named role so other Workers still finish', async () => {
    vi.stubEnv(HOLD, 'store');
    const other: string[] = [];
    const runtime = new DeterministicTeamWorkerRuntime();
    await expect(
      runtime.execute({
        worker: { id: 'worker-api', role: 'api' } as unknown as AgentRecord,
        envelope: {
          deliveryId: 'delivery-2',
          sourceAgentId: 'leader',
          targetAgentId: 'worker-api',
        } as unknown as TeamEnvelope,
        content: '実装B',
        onEvent: (event) => other.push(event.type),
      }),
    ).resolves.toMatchObject({ completion: { status: 'succeeded' } });
    expect(other).toEqual(['accepted', 'activity', 'completed']);
    const held: string[] = [];
    const controller = new AbortController();
    const pending = run(runtime, held, controller.signal);
    await vi.waitFor(() => expect(held).toEqual(['accepted', 'activity']));
    controller.abort();
    await expect(pending).rejects.toThrow('Worker execution stopped');
    // An aborted hold records no completion: the caller must treat it as an interruption.
    expect(held).toEqual(['accepted', 'activity']);
  });

  it('refuses immediately when the signal was already aborted', async () => {
    vi.stubEnv(HOLD, '1');
    await expect(
      run(new DeterministicTeamWorkerRuntime(), [], AbortSignal.abort()),
    ).rejects.toThrow('Worker execution stopped');
  });

  it('keeps a live held fixture under the normal heartbeat watchdog until released', async () => {
    vi.useFakeTimers();
    vi.stubEnv(HOLD, 'store');
    const events: string[] = [];
    const stop = vi.fn(async () => undefined);
    const outcome = executeWithWatchdog({
      execute: (observe, signal) =>
        run(new DeterministicTeamWorkerRuntime(), events, signal, observe),
      hardTimeoutMs: 30 * 60_000,
      stop,
    }).then(
      () => 'completed',
      (error: unknown) => (error as { code: string }).code,
    );
    await vi.advanceTimersByTimeAsync(61_000);
    vi.stubEnv(HOLD, '');
    await vi.advanceTimersByTimeAsync(100);
    expect(await outcome).toBe('completed');
    expect(stop).not.toHaveBeenCalled();
    expect(events).toContain('heartbeat');
    expect(events.filter((event) => event === 'activity')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { deadline: 30 * 60_000, elapsed: 15 * 60_000, code: 'idle_timeout' },
    { deadline: 75_000, elapsed: 75_000, code: 'hard_timeout' },
  ])('still applies $code to a held fixture', async ({ deadline, elapsed, code }) => {
    vi.useFakeTimers();
    vi.stubEnv(HOLD, 'store');
    const events: string[] = [];
    const stop = vi.fn(async () => undefined);
    const outcome = executeWithWatchdog({
      execute: (observe, signal) =>
        run(new DeterministicTeamWorkerRuntime(), events, signal, observe),
      hardTimeoutMs: deadline,
      stop,
    }).catch((error: unknown) => (error as { code: string }).code);
    await vi.advanceTimersByTimeAsync(elapsed);
    expect(await outcome).toBe(code);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(events).not.toContain('completed');
    const count = events.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(events).toHaveLength(count);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('removeTemporaryDirectory', () => {
  it('treats an exhausted Windows EPERM as best-effort cleanup', () => {
    const locked = Object.assign(new Error('locked'), { code: 'EPERM' });
    expect(() =>
      removeTemporaryDirectory('locked-directory', 'win32', () => {
        throw locked;
      }),
    ).not.toThrow();
  });

  it('rethrows cleanup errors other than a Windows EPERM', () => {
    const unexpected = Object.assign(new Error('unexpected'), { code: 'EIO' });
    expect(() =>
      removeTemporaryDirectory('broken-directory', 'win32', () => {
        throw unexpected;
      }),
    ).toThrow(unexpected);
  });
});

describe('failedShardTests', () => {
  function reportWith(
    ...results: { fullName: string; duration?: number; failureMessages: string[] }[]
  ): string {
    const directory = mkdtempSync(join(tmpdir(), 'coordinator-shard-report-'));
    cleanup.push(directory);
    const report = join(directory, 'report.json');
    writeFileSync(
      report,
      JSON.stringify({
        testResults: [
          { assertionResults: results.map((result) => ({ ...result, status: 'failed' })) },
        ],
      }),
    );
    return report;
  }

  it('says a test timed out when vitest kept only the stack of its definition (#1304)', () => {
    const text = failedShardTests(
      reportWith({
        fullName: 'TeamCoordinator pages',
        duration: 20_004.6,
        failureMessages: ['Error: STACK_TRACE_ERROR\n    at task (chunk-hooks.js:638:27)'],
      }),
    );
    expect(text).toBe(
      'FAILED: TeamCoordinator pages (after 20005 ms)\n' +
        'Timed out: the test ran past its time budget (vitest keeps only its stack).\n' +
        'Error: STACK_TRACE_ERROR\n    at task (chunk-hooks.js:638:27)',
    );
  });

  it('keeps an assertion failure as it is, with no timeout line', () => {
    const text = failedShardTests(
      reportWith({
        fullName: 'TeamCoordinator lists',
        duration: 12,
        failureMessages: ['AssertionError: expected 1 to be 2'],
      }),
    );
    expect(text).toBe(
      'FAILED: TeamCoordinator lists (after 12 ms)\nAssertionError: expected 1 to be 2',
    );
  });
});

function createPersistence(): SqlitePersistenceClient {
  const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-team-coordinator-'));
  cleanup.push(directory);
  return new SqlitePersistenceClient(join(directory, 'test.sqlite3'));
}

function configureGitWorkspace(
  persistence: SqlitePersistenceClient,
  taskId: string,
): { workspace: string; worktreesRoot: string; manager: WorkerWorktreeManager } {
  const workspace = mkdtempSync(join(tmpdir(), 'sprint-coder-team-workspace-'));
  const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-worktrees-'));
  cleanup.push(workspace, worktreesRoot);
  expect(spawnSync('git', ['init', '-q', workspace]).status).toBe(0);
  writeFileSync(join(workspace, 'README.md'), 'base\n');
  expect(spawnSync('git', ['-C', workspace, 'add', 'README.md']).status).toBe(0);
  expect(
    spawnSync('git', [
      '-C',
      workspace,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-q',
      '-m',
      'base',
    ]).status,
  ).toBe(0);
  persistence.setWorkspace(taskId, workspace);
  return {
    workspace,
    worktreesRoot,
    manager: new WorkerWorktreeManager({ worktreesRoot }),
  };
}

function coordinatorWithWorktrees(
  persistence: SqlitePersistenceClient,
  runtime: TeamWorkerRuntime,
  manager: WorkerWorktreeManager,
  integrationScheduler?: TeamIntegrationScheduler,
  diagnostic?: (event: TeamDiagnosticEvent) => void,
): TeamCoordinator {
  return new TeamCoordinator(
    persistence,
    runtime,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    manager,
    undefined,
    integrationScheduler,
    diagnostic,
  );
}

class TestWorkerRuntime implements TeamWorkerRuntime {
  activeStarts = 0;
  maxActiveStarts = 0;
  readonly stopped: string[] = [];
  spoofClaims = false;
  completionStatus: 'succeeded' | 'failed' | 'partial' = 'succeeded';
  /** How the Worker reports its task's done criteria (issue #550). */
  criteriaReport: 'all-done' | 'last-not-done' | 'last-unverified' | 'none' = 'all-done';

  async start(_worker: AgentRecord): Promise<{ pid: null }> {
    this.activeStarts += 1;
    this.maxActiveStarts = Math.max(this.maxActiveStarts, this.activeStarts);
    await new Promise((resolve) => setTimeout(resolve, 5));
    this.activeStarts -= 1;
    return { pid: null };
  }

  async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    doneCriteria?: readonly string[];
  }): Promise<WorkerRuntimeResult> {
    return {
      claims: {
        deliveryId: input.envelope.deliveryId,
        sourceAgentId: input.envelope.sourceAgentId,
        targetAgentId: this.spoofClaims ? 'spoofed-worker' : input.envelope.targetAgentId,
      },
      completion: {
        status: this.completionStatus,
        summary: `${input.worker.role}: ${input.content}`,
        artifacts: [],
        verification: [{ name: 'test-runtime', outcome: 'pass' }],
        risks: [],
        ...this.reportedCriteria(input),
      },
      usage: { costCents: 1, tokens: 2, timeMs: 3, toolCalls: 4 },
    };
  }

  async stop(agentId: string): Promise<void> {
    this.stopped.push(agentId);
  }

  private reportedCriteria(input: {
    worker: AgentRecord;
    content: string;
    doneCriteria?: readonly string[];
  }): { criteria?: ReturnType<typeof allCriteriaDone> } {
    if (this.criteriaReport === 'none') return {};
    const criteria = allCriteriaDone(input.doneCriteria, `${input.worker.role}: ${input.content}`);
    const last = criteria.at(-1);
    if (this.criteriaReport === 'last-not-done' && last !== undefined)
      criteria[criteria.length - 1] = { ...last, status: 'not_done', evidence: 'not finished' };
    if (this.criteriaReport === 'last-unverified' && last !== undefined)
      criteria[criteria.length - 1] = {
        ...last,
        status: 'unverified',
        needs: 'command',
        evidence: 'no tool to run a command',
      };
    return { criteria };
  }
}

class WorktreeWritingRuntime extends TestWorkerRuntime {
  readonly workspacePaths: Array<string | null | undefined> = [];

  override async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    workspacePath?: string | null;
  }): Promise<WorkerRuntimeResult> {
    this.workspacePaths.push(input.workspacePath);
    if (input.worker.writeCapable) {
      if (input.workspacePath === undefined || input.workspacePath === null)
        throw new Error('write step did not receive an isolated worktree');
      writeFileSync(join(input.workspacePath, 'worker-output.txt'), 'isolated\n');
    }
    return super.execute(input);
  }
}

/**
 * WorktreeWritingRuntime in the CLI runtime's place, recording what each execution was handed:
 * with the one-root set the CLI runtime derives from a worktree path itself, read while that
 * worktree still exists (issue #570).
 */
class HandedWorkspaceRecordingRuntime extends WorktreeWritingRuntime {
  readonly handed: Array<{
    workerId: string;
    writeCapable: boolean;
    accessMode: string | undefined;
    workspacePath: string | null | undefined;
    workspaceSet: RuntimeWorkspaceSet | undefined;
    derivedFromPath: RuntimeWorkspaceSet | undefined;
  }> = [];

  override async execute(
    input: Parameters<TeamWorkerRuntime['execute']>[0],
  ): Promise<WorkerRuntimeResult> {
    this.handed.push({
      workerId: input.worker.id,
      writeCapable: input.worker.writeCapable,
      accessMode: input.accessMode,
      workspacePath: input.workspacePath,
      workspaceSet: input.workspaceSet,
      derivedFromPath:
        typeof input.workspacePath === 'string'
          ? runtimeWorkspaceSetFromLegacyPath(input.workspacePath)
          : undefined,
    });
    return super.execute(input);
  }
}

/**
 * A Manager that meets its request by assigning work to its Worker the way the Team tools do,
 * waiting for that execution to end, and a Worker that writes into its isolation unless
 * `childWrites` is off (issue #587). Each Manager execution takes the next entry of `delegations`:
 * the access of the execution it assigns, or `null` to assign nothing.
 */
class DelegatingManagerRuntime extends TestWorkerRuntime {
  coordinator: TeamCoordinator | null = null;
  persistence: SqlitePersistenceClient | null = null;
  taskId = '';
  childId = '';
  childWrites = true;
  readonly delegations: Array<'read-only' | 'workspace-write' | null> = [];
  readonly childExecutionIds: string[] = [];
  afterDelegation?: (input: {
    executionId: string;
    workspacePath: string;
    childExecutionId: string;
  }) => Promise<void>;

  override async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    executionId?: string;
    workspacePath?: string | null;
    doneCriteria?: readonly string[];
  }): Promise<WorkerRuntimeResult> {
    if (input.worker.canDelegate) {
      const accessMode = this.delegations.shift() ?? null;
      if (accessMode !== null) {
        const child = await this.coordinator!.assignTaskAs(
          {
            taskId: this.taskId,
            targetAgentId: this.childId,
            content: 'write the output',
            doneCriteria: ['worker-output.txt is written'],
            accessMode,
          },
          input.worker.id,
          { type: 'team_execution', id: input.executionId! },
        );
        this.childExecutionIds.push(child.executionId);
        await waitFor(
          () =>
            ['completed', 'failed'].includes(
              this.persistence!.getTeamExecution(child.executionId).state,
            ),
          15_000,
        );
        await this.afterDelegation?.({
          executionId: input.executionId!,
          workspacePath: input.workspacePath!,
          childExecutionId: child.executionId,
        });
      }
    } else if (input.worker.writeCapable && this.childWrites) {
      if (input.workspacePath === undefined || input.workspacePath === null)
        throw new Error('write execution did not receive an isolated worktree');
      writeFileSync(join(input.workspacePath, 'worker-output.txt'), 'written by the Worker\n');
    }
    return super.execute(input);
  }
}

/** A write-capable Manager with one write-capable Worker under it, run by a DelegatingManagerRuntime. */
async function delegatingManagerTeam(title: string, scheduler?: TeamIntegrationScheduler) {
  const persistence = createPersistence();
  const task = persistence.createTask(title);
  const { workspace, manager: worktrees } = configureGitWorkspace(persistence, task.id);
  const runtime = new DelegatingManagerRuntime();
  const coordinator = coordinatorWithWorktrees(persistence, runtime, worktrees, scheduler);
  const team = persistence.promoteTaskToTeam(task.id);
  const manager = await coordinator.hireWorkerAs(
    {
      taskId: task.id,
      role: 'Manager',
      objective: 'delegate the write',
      contextInheritancePolicy: 'none',
      writeCapable: true,
    },
    team.leaderAgentId,
    { maxDirectChildren: 2, maxDelegationLevels: 1, allowManagerChildren: false },
  );
  const worker = await coordinator.hireWorkerAs(
    {
      taskId: task.id,
      role: 'Writer',
      objective: 'write the output',
      contextInheritancePolicy: 'none',
      writeCapable: true,
    },
    manager.id,
  );
  Object.assign(runtime, { coordinator, persistence, taskId: task.id, childId: worker.id });
  return { persistence, task, workspace, runtime, coordinator, manager };
}

async function withIntegratedManagerResult(
  check: (
    fixture: Awaited<ReturnType<typeof delegatingManagerTeam>> & {
      request: TeamResultReadRequest;
      workspacePath: string;
    },
  ) => Promise<void>,
  scheduler?: TeamIntegrationScheduler,
): Promise<void> {
  const fixture = await delegatingManagerTeam('Manager result authority', scheduler);
  const { persistence, task, workspace, runtime, coordinator, manager } = fixture;
  const binding = await workspaceMutationBinding(workspace);
  persistence.setWorkspaceBinding(task.id, { path: binding.canonicalPath, ...binding });
  const turn = persistence.startTurn(task.id, 'Verify a delegated result');
  let checked = false;
  let failure: unknown;
  runtime.delegations.push('workspace-write');
  runtime.afterDelegation = async ({ executionId, childExecutionId, workspacePath }) => {
    try {
      await check({
        ...fixture,
        workspacePath,
        request: {
          taskId: task.id,
          parentTurnId: turn.turnId,
          callerExecutionId: executionId,
          callerAgentId: manager.id,
          targetExecutionId: childExecutionId,
        },
      });
      checked = true;
    } catch (error) {
      failure = error;
    }
  };
  try {
    const submission = await coordinator.assignTask({
      taskId: task.id,
      targetAgentId: manager.id,
      content: 'Delegate and check',
      doneCriteria: ['result checked'],
      accessMode: 'workspace-write',
    });
    await waitFor(
      () =>
        ['completed', 'failed'].includes(
          persistence.getTeamExecution(submission.executionId).state,
        ),
      30_000,
    );
    expect(failure).toBeUndefined();
    expect(checked).toBe(true);
  } finally {
    persistence.close();
  }
}

class MultiRootWritingRuntime extends TestWorkerRuntime {
  readonly workspaceSets: RuntimeWorkspaceSet[] = [];
  readonly allWorkspaceSets: RuntimeWorkspaceSet[] = [];

  override async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    workspaceSet?: RuntimeWorkspaceSet;
  }): Promise<WorkerRuntimeResult> {
    if (input.workspaceSet !== undefined) this.allWorkspaceSets.push(input.workspaceSet);
    if (input.worker.writeCapable) {
      if (input.workspaceSet === undefined)
        throw new Error('write step did not receive an isolated root set');
      this.workspaceSets.push(input.workspaceSet);
      for (const root of input.workspaceSet.roots)
        writeFileSync(join(root.path, 'worker-output.txt'), `${root.label}\n`);
    }
    return super.execute(input);
  }
}

class PrimaryRootWritingRuntime extends MultiRootWritingRuntime {
  override async execute(input: Parameters<MultiRootWritingRuntime['execute']>[0]) {
    if (input.workspaceSet !== undefined) this.allWorkspaceSets.push(input.workspaceSet);
    if (input.worker.writeCapable) {
      if (input.workspaceSet === undefined)
        throw new Error('write step did not receive an isolated root set');
      this.workspaceSets.push(input.workspaceSet);
      const primary = input.workspaceSet.roots.find(({ role }) => role === 'primary');
      if (primary === undefined) throw new Error('isolated root set has no Primary');
      writeFileSync(join(primary.path, 'worker-output.txt'), `${primary.label}\n`);
    }
    return TestWorkerRuntime.prototype.execute.call(this, input);
  }
}

class ConflictingWorktreeRuntime extends TestWorkerRuntime {
  constructor(private readonly primaryWorkspace: string) {
    super();
  }

  override async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    workspacePath?: string | null;
  }): Promise<WorkerRuntimeResult> {
    if (input.workspacePath === undefined || input.workspacePath === null)
      throw new Error('write step did not receive an isolated worktree');
    writeFileSync(join(input.workspacePath, 'worker-only.txt'), 'preserve worker result\n');
    writeFileSync(join(this.primaryWorkspace, 'worker-only.txt'), 'external change\n');
    return super.execute(input);
  }
}

class ConflictingIntegrationManager extends WorkerWorktreeManager {
  override async integrate(): Promise<never> {
    throw new WorktreeIntegrationConflictError('cherry-pick conflicted', ['README.md']);
  }
}

class CrashAfterIntegrationManager extends WorkerWorktreeManager {
  private failAfterIntegration = true;

  override async integrate(input: Parameters<WorkerWorktreeManager['integrate']>[0]) {
    const result = await super.integrate(input);
    if (this.failAfterIntegration) {
      this.failAfterIntegration = false;
      throw new Error('simulated app crash after Git integration');
    }
    return result;
  }
}

class FailRepositoryOnceManager extends WorkerWorktreeManager {
  private integrationAttempt = 0;

  constructor(
    options: ConstructorParameters<typeof WorkerWorktreeManager>[0],
    private readonly failingAttempt: number,
  ) {
    super(options);
  }

  override async integrate(input: Parameters<WorkerWorktreeManager['integrate']>[0]) {
    this.integrationAttempt += 1;
    if (this.integrationAttempt === this.failingAttempt) {
      throw new Error('simulated primary integration conflict');
    }
    return super.integrate(input);
  }
}

class TrackingIntegrationManager extends WorkerWorktreeManager {
  activeIntegrations = 0;
  maxActiveIntegrations = 0;
  readonly integratedRepositories: string[] = [];

  override async integrate(input: Parameters<WorkerWorktreeManager['integrate']>[0]) {
    this.activeIntegrations += 1;
    this.maxActiveIntegrations = Math.max(this.maxActiveIntegrations, this.activeIntegrations);
    this.integratedRepositories.push(realpathSync(input.repoPath));
    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return await super.integrate(input);
    } finally {
      this.activeIntegrations -= 1;
    }
  }
}

class PausedIntegrationScheduler extends TeamIntegrationScheduler {
  readonly jobs: TeamIntegrationJob[] = [];

  override async submit(job: TeamIntegrationJob): Promise<void> {
    this.jobs.push(job);
    await new Promise<void>(() => undefined);
  }
}

class PausedCleanupManager extends WorkerWorktreeManager {
  override async cleanup(): Promise<never> {
    return new Promise<never>(() => undefined);
  }
}

/**
 * The removal's file system calls, except that deleting a file `fails` names throws `code`: EBUSY
 * is what Windows reports while another process holds the file open (issue #569).
 */
function failingUnlinkFs(fails: (path: string) => boolean, code: string): TreeRemovalFs {
  return {
    lstat: (path) => lstat(path),
    readdir: (path) => readdir(path),
    realpath: (path) => realpath(path),
    unlink: async (path) => {
      if (fails(path))
        throw Object.assign(new Error(`${code}: operation failed, unlink '${path}'`), { code });
      await unlink(path);
    },
    rmdir: (path) => rmdir(path),
    chmod: (path, mode) => chmod(path, mode),
  };
}

/** Writes both roots, then notes the worktree of repository 1 and lets the test act on it. */
class FirstRepositoryNotingRuntime extends MultiRootWritingRuntime {
  firstWorktree: string | null = null;

  constructor(
    private readonly persistence: SqlitePersistenceClient,
    private readonly onFirstWorktree: (worktreePath: string) => Promise<void> = async () =>
      undefined,
  ) {
    super();
  }

  override async execute(input: Parameters<MultiRootWritingRuntime['execute']>[0]) {
    const result = await super.execute(input);
    const first = this.persistence
      .listTeamExecutionIsolations()
      .at(-1)
      ?.repositories.find(({ ordinal }) => ordinal === 1);
    if (first === undefined) throw new Error('write step has no isolated repository 1');
    this.firstWorktree = first.worktreePath;
    await this.onFirstWorktree(first.worktreePath);
    return result;
  }
}

/**
 * Opens `path` from another process the way Explorer or an editor does, sharing it for reading
 * only, so Windows refuses to delete it until `release` (issue #569).
 */
async function holdFileOpen(path: string): Promise<{ release(): Promise<void> }> {
  const powershell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const holder = spawn(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$file = [System.IO.File]::Open($env:SPRINT_CODER_HELD_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [void][Console]::In.ReadLine(); $file.Dispose()",
    ],
    {
      env: { ...process.env, SPRINT_CODER_HELD_FILE: path },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  const exited = new Promise<void>((resolve) => holder.once('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    let output = '';
    let errors = '';
    holder.stdout.on('data', (chunk) => {
      output += String(chunk);
      if (output.includes('held')) resolve();
    });
    holder.stderr.on('data', (chunk) => (errors += String(chunk)));
    holder.once('error', reject);
    holder.once('exit', (code) =>
      reject(new Error(`File holder exited (${code}) before opening ${path}: ${errors}`)),
    );
  });
  return {
    async release() {
      holder.stdin.end();
      const stopped = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000)),
      ]);
      if (!stopped) {
        holder.kill();
        await exited;
      }
    },
  };
}

/** Two Git repositories as the Primary and Secondary folders of one Project, with a Task on it. */
function configureTwoRepositoryTask(
  persistence: SqlitePersistenceClient,
  name: string,
): { taskId: string; worktreesRoot: string } {
  const repositories = ['primary', 'secondary'].map((label) => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), `sprint-coder-team-${label}-`)));
    cleanup.push(repo);
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    writeFileSync(join(repo, 'README.md'), `${label}\n`);
    expect(spawnSync('git', ['-C', repo, 'add', 'README.md']).status).toBe(0);
    expect(
      spawnSync('git', [
        '-C',
        repo,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-q',
        '-m',
        'base',
      ]).status,
    ).toBe(0);
    return { repo, label };
  });
  const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-worktrees-'));
  cleanup.push(worktreesRoot);
  const project = persistence.createProject({
    name,
    folders: repositories.map(({ repo, label }, index) => ({
      id: randomUUID(),
      path: repo,
      canonicalPath: repo,
      label,
      role: index === 0 ? ('primary' as const) : ('secondary' as const),
      workspaceKey: String(index + 7).repeat(64),
      rootIdentityDigest: String(index + 3).repeat(64),
    })),
  });
  return { taskId: persistence.createTask(name, false, project.id).id, worktreesRoot };
}

function gitHead(repo: string): string {
  const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  expect(head.status).toBe(0);
  return head.stdout.trim();
}

class CrashAfterFirstWorktreeManager extends WorkerWorktreeManager {
  private crashed = false;

  override async ensureCreated(input: Parameters<WorkerWorktreeManager['ensureCreated']>[0]) {
    const result = await super.ensureCreated(input);
    if (!this.crashed) {
      this.crashed = true;
      throw new Error('simulated crash after first worktree creation');
    }
    return result;
  }
}

class BlockingWorkerRuntime extends TestWorkerRuntime {
  activeExecutions = 0;
  maxActiveExecutions = 0;
  readonly releases: Array<() => void> = [];
  readonly contents: string[] = [];

  override async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    doneCriteria?: readonly string[];
  }): Promise<WorkerRuntimeResult> {
    this.contents.push(input.content);
    this.activeExecutions += 1;
    this.maxActiveExecutions = Math.max(this.maxActiveExecutions, this.activeExecutions);
    await new Promise<void>((resolve) => this.releases.push(resolve));
    this.activeExecutions -= 1;
    return {
      claims: {
        deliveryId: input.envelope.deliveryId,
        sourceAgentId: input.envelope.sourceAgentId,
        targetAgentId: input.envelope.targetAgentId,
      },
      completion: {
        status: 'succeeded',
        summary: `${input.worker.role}: ${input.content}`,
        artifacts: [],
        verification: [{ name: 'blocking-runtime', outcome: 'pass' }],
        risks: [],
        criteria: allCriteriaDone(input.doneCriteria, `${input.worker.role}: ${input.content}`),
      },
      usage: { costCents: 1, tokens: 2, timeMs: 3, toolCalls: 4 },
    };
  }
}

class BlockingDistinctFileRuntime extends BlockingWorkerRuntime {
  readonly worktreePaths: string[] = [];

  override async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    workspacePath?: string | null;
  }): Promise<WorkerRuntimeResult> {
    if (input.workspacePath === undefined || input.workspacePath === null)
      throw new Error('write step did not receive an isolated worktree');
    this.worktreePaths.push(input.workspacePath);
    writeFileSync(join(input.workspacePath, `${input.content}.txt`), `${input.content}\n`);
    return super.execute(input);
  }
}

class BlockingSameFileRuntime extends BlockingWorkerRuntime {
  override async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    workspacePath?: string | null;
  }): Promise<WorkerRuntimeResult> {
    if (input.workspacePath === undefined || input.workspacePath === null)
      throw new Error('write step did not receive an isolated worktree');
    writeFileSync(join(input.workspacePath, 'README.md'), `${input.content}\n`);
    return super.execute(input);
  }
}

class InterruptibleWorkerRuntime extends TestWorkerRuntime {
  readonly contents: Array<{ agentId: string; content: string }> = [];
  readonly priorConversations: Array<
    readonly { direction: 'received' | 'sent'; role: string; content: string }[]
  > = [];
  private readonly pending = new Map<
    string,
    {
      resolve(): void;
      reject(error: Error): void;
    }
  >();

  override async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
    priorConversation?: readonly TeamRuntimeConversationItem[];
    doneCriteria?: readonly string[];
    workspacePath?: string | null;
  }): Promise<WorkerRuntimeResult> {
    this.contents.push({ agentId: input.worker.id, content: input.content });
    this.priorConversations.push(input.priorConversation ?? []);
    await new Promise<void>((resolve, reject) => {
      this.pending.set(input.worker.id, { resolve, reject });
    }).finally(() => this.pending.delete(input.worker.id));
    return {
      claims: {
        deliveryId: input.envelope.deliveryId,
        sourceAgentId: input.envelope.sourceAgentId,
        targetAgentId: input.envelope.targetAgentId,
      },
      completion: {
        status: 'succeeded',
        summary: `${input.worker.role}: ${input.content}`,
        artifacts: [],
        verification: [{ name: 'interruptible-runtime', outcome: 'pass' }],
        risks: [],
        criteria: allCriteriaDone(input.doneCriteria, `${input.worker.role}: ${input.content}`),
      },
      usage: { costCents: 1, tokens: 2, timeMs: 3, toolCalls: 4 },
    };
  }

  complete(agentId: string): void {
    const pending = this.pending.get(agentId);
    if (pending === undefined) throw new Error('Agent does not have a running execution');
    pending.resolve();
  }

  override async stop(agentId: string): Promise<void> {
    this.pending.get(agentId)?.reject(new Error('Worker execution stopped'));
  }
}

class ConfirmedStopWorkerRuntime extends TestWorkerRuntime {
  activeExecutions = 0;
  maxActiveExecutions = 0;
  executeCount = 0;
  stopCount = 0;
  private readonly pending = new Map<string, { reject(error: Error): void }>();
  private readonly stopAcks: Array<() => void> = [];

  override async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
  }): Promise<WorkerRuntimeResult> {
    this.executeCount += 1;
    this.activeExecutions += 1;
    this.maxActiveExecutions = Math.max(this.maxActiveExecutions, this.activeExecutions);
    await new Promise<void>((_resolve, reject) => {
      this.pending.set(input.worker.id, { reject });
    }).finally(() => {
      this.pending.delete(input.worker.id);
      this.activeExecutions -= 1;
    });
    throw new Error('unreachable');
  }

  override async stop(agentId: string): Promise<void> {
    this.stopCount += 1;
    await new Promise<void>((resolve) => {
      this.stopAcks.push(() => {
        this.pending.get(agentId)?.reject(new Error('confirmed stop'));
        resolve();
      });
    });
  }

  acknowledgeNextStop(): void {
    const acknowledge = this.stopAcks.shift();
    if (acknowledge === undefined) throw new Error('No pending stop confirmation');
    acknowledge();
  }

  pendingStopCount(): number {
    return this.stopAcks.length;
  }
}

/**
 * A Worker whose managed tool call waits on an Approval Card nobody answers, while its runtime
 * keeps heartbeating (issue #573). It stops when its execution is aborted.
 */
class ApprovalWaitingWorkerRuntime extends TestWorkerRuntime {
  waitsBegun = 0;
  waitsEnded = 0;

  override async execute(input: Parameters<TeamWorkerRuntime['execute']>[0]): Promise<never> {
    const endWait = input.onApprovalWait?.();
    if (endWait !== undefined) this.waitsBegun += 1;
    const heartbeat = (): void =>
      input.onEvent?.({ type: 'heartbeat', at: new Date().toISOString() });
    heartbeat();
    const timer = setInterval(heartbeat, 20);
    try {
      return await new Promise<never>((_resolve, reject) => {
        const stopped = (): void => reject(new Error('Worker execution stopped'));
        if (input.signal?.aborted === true) stopped();
        else input.signal?.addEventListener('abort', stopped, { once: true });
      });
    } finally {
      clearInterval(timer);
      if (endWait !== undefined) {
        endWait();
        this.waitsEnded += 1;
      }
    }
  }
}

class FailOnceWorkerRuntime extends TestWorkerRuntime {
  readonly contents: string[] = [];
  executeCount = 0;

  override async execute(input: {
    worker: AgentRecord;
    envelope: TeamEnvelope;
    content: string;
  }): Promise<WorkerRuntimeResult> {
    this.executeCount += 1;
    this.contents.push(input.content);
    if (this.executeCount === 1) throw new Error('deliberate first-attempt failure');
    return super.execute(input);
  }
}

/**
 * Makes a runtime that otherwise writes nothing leave one file in every write execution's
 * workspace, since Main fails a write execution whose isolation did not change (issue #550).
 */
function writeInWorkspace(runtime: TestWorkerRuntime, file = 'worker-change.txt'): void {
  const execute = runtime.execute.bind(runtime);
  vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
    const { workspacePath } = input as { workspacePath?: string | null };
    if (input.worker.writeCapable && workspacePath)
      writeFileSync(join(workspacePath, file), `${input.content}\n`);
    return execute(input);
  });
}

/**
 * Every stop leaves the stopped Turn's exit unconfirmed, like a CLI tree that outlived its stop
 * (issue #548). `startRefused` stays false: neither that Turn nor a re-run of the same execution
 * held behind it is a confirmed stop of this execution.
 */
function unconfirmedStopRuntime(): { runtime: TeamWorkerRuntime; executions(): number } {
  const running = new Map<string, (error: Error) => void>();
  let executions = 0;
  return {
    executions: () => executions,
    runtime: {
      async start() {
        return { pid: null };
      },
      async execute(input) {
        executions += 1;
        await new Promise<void>((_resolve, reject) => {
          running.set(input.worker.id, reject);
        });
        throw new Error('the execution was expected to be stopped');
      },
      async stop(agentId) {
        const reject = running.get(agentId);
        running.delete(agentId);
        reject?.(
          new WorkerRuntimeExitUnconfirmedError(
            'Runtime process tree exit was not confirmed within 30 seconds',
            { startRefused: false },
          ),
        );
      },
    },
  };
}

function grokFailureDiagnostic(
  failureStage: 'billing_error' | 'protocol_error',
  httpStatus?: number,
): RuntimeFailureDiagnostic {
  return {
    version: 1,
    diagnosticId: randomUUID(),
    runtimeKind: 'grok',
    failureStage,
    ...(httpStatus === undefined ? {} : { httpStatus }),
    elapsedMs: 12,
    appVersion: 'test',
    cliVersion: null,
    teamMcp: { enabled: false, status: 'not_configured' },
    lastRecognizedNotification: null,
    lastReceivedNotification: null,
    unsupportedNotificationCount: 0,
    stderrObserved: false,
    stderrTruncated: false,
    recordedAt: '2026-09-22T00:00:00.000Z',
  };
}

/**
 * The failing tests (name, duration and first message) a vitest JSON report names, for a shard
 * failure. The report keeps only an error's stack, and vitest gives a timeout the stack of the
 * test's definition with the message "STACK_TRACE_ERROR", so "timed out" is said here or the CI log
 * cannot tell a timeout from an assertion (issue #1304).
 */
function failedShardTests(report: string): string {
  try {
    const parsed = JSON.parse(readFileSync(report, 'utf8')) as {
      testResults?: readonly {
        assertionResults?: readonly {
          fullName?: string;
          status?: string;
          duration?: number | null;
          failureMessages?: readonly string[];
        }[];
      }[];
    };
    const failed = (parsed.testResults ?? [])
      .flatMap(({ assertionResults }) => assertionResults ?? [])
      .filter(({ status }) => status === 'failed')
      .map(({ fullName, duration, failureMessages }) => {
        const message = (failureMessages ?? [])[0] ?? '';
        const took = typeof duration === 'number' ? ` (after ${Math.round(duration)} ms)` : '';
        const timedOut = message.startsWith('Error: STACK_TRACE_ERROR')
          ? 'Timed out: the test ran past its time budget (vitest keeps only its stack).\n'
          : '';
        return `FAILED: ${fullName ?? '(unnamed)'}${took}\n${timedOut}${message.slice(0, 3_000)}`;
      });
    return failed.length > 0 ? failed.join('\n\n') : 'No failed test in the shard report';
  } catch (error) {
    return `The shard report could not be read: ${String(error)}`;
  }
}

/** A Scheduler whose assignment pace reads a clock the test moves, not wall time (Issue #854). */
function pacedSchedulerWithClock(persistence: SqlitePersistenceClient) {
  let nowMs = Date.now();
  const scheduler = new TeamExecutionScheduler(
    () => persistence.getTeamMaxConcurrentExecutions(),
    undefined,
    TEAM_ASSIGNMENT_RATE_LIMIT,
    () => nowMs,
  );
  /** Has admission look at the queue again, as a finished run or a retry timer would. */
  const settle = async () => {
    scheduler.notifyReadinessChanged();
    await new Promise((resolve) => setTimeout(resolve, 100));
  };
  return {
    scheduler,
    settle,
    async advance(ms: number) {
      nowMs += ms;
      await settle();
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('priorConversationForAgent, cut', () => {
  it('does not part a value from its name', () => {
    const [item] = priorConversationForAgent(
      {
        agents: [{ id: 'leader', role: 'Leader' }],
        messages: [
          {
            seq: 1,
            sourceAgentId: 'leader',
            targetAgentId: 'worker-a',
            content: `DB_PASSWORD=changeme\n${'あ'.repeat(16_000 - 5)}`,
          },
        ],
      } as never,
      'worker-a',
      4,
    );
    expect(item!.content).toHaveLength(16_000);
    expect(item!.content).not.toContain('geme');
  });
});

describe('priorConversationForAgent', () => {
  it('includes only the addressed Agent conversation and preserves its order', () => {
    const snapshot = {
      agents: [
        { id: 'leader', role: 'Leader' },
        { id: 'worker-a', role: '調査' },
        { id: 'worker-b', role: '実装' },
      ],
      messages: [
        {
          seq: 1,
          sourceAgentId: 'leader',
          targetAgentId: 'worker-a',
          content: '最初の依頼',
        },
        {
          seq: 2,
          sourceAgentId: 'leader',
          targetAgentId: 'worker-b',
          content: '他Workerだけの秘密',
        },
        {
          seq: 3,
          sourceAgentId: 'worker-a',
          targetAgentId: 'leader',
          content: '作成済みの論点',
        },
        {
          seq: 4,
          sourceAgentId: 'leader',
          targetAgentId: 'worker-a',
          content: '現在の依頼',
        },
      ],
    } as unknown as TeamSnapshot;

    expect(priorConversationForAgent(snapshot, 'worker-a', 4)).toEqual([
      { direction: 'received', role: 'Leader', content: '最初の依頼' },
      { direction: 'sent', role: 'Leader', content: '作成済みの論点' },
    ]);
  });
});

describe('executeWithWatchdog', () => {
  /** The clock moves on but no timer runs meanwhile; each overdue one then fires once. */
  const sleepProcess = (ms: number): void =>
    (setTimeout as unknown as { clock: { jump(ms: number): void } }).clock.jump(ms);

  it('distinguishes missing heartbeat from semantic progress timeout', async () => {
    vi.useFakeTimers();
    let stops = 0;
    let executionSignal: AbortSignal | undefined;
    const pending = executeWithWatchdog({
      execute: async (_observe, signal) => {
        executionSignal = signal;
        return new Promise<never>(() => undefined);
      },
      hardTimeoutMs: 30 * 60_000,
      stop: async () => {
        stops += 1;
      },
    });
    expect(executionSignal?.aborted).toBe(false);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'heartbeat_timeout' });

    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(executionSignal?.aborted).toBe(true);
    expect(stops).toBe(1);
  });

  it('expires after 15 minutes without meaningful progress even while heartbeats continue', async () => {
    vi.useFakeTimers();
    let stops = 0;
    const pending = executeWithWatchdog({
      execute: async (observe) => {
        setInterval(() => observe({ type: 'heartbeat', at: new Date().toISOString() }), 15_000);
        return new Promise<never>(() => undefined);
      },
      hardTimeoutMs: 30 * 60_000,
      stop: async () => {
        stops += 1;
      },
    });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'idle_timeout' });

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await rejected;
    expect(stops).toBe(1);
  });

  it('enforces the 30 minute hard limit despite continuous meaningful progress', async () => {
    vi.useFakeTimers();
    let stops = 0;
    const pending = executeWithWatchdog({
      execute: async (observe) => {
        setInterval(
          () =>
            observe({
              type: 'activity',
              phase: 'working',
              label: 'still working',
              at: new Date().toISOString(),
            }),
          30_000,
        );
        return new Promise<never>(() => undefined);
      },
      hardTimeoutMs: 30 * 60_000,
      stop: async () => {
        stops += 1;
      },
    });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'hard_timeout' });

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await rejected;
    expect(stops).toBe(1);
  });

  it.each(['working', 'silent'] as const)(
    'never stops a live %s step by the clock when there is no hard limit',
    async (mode) => {
      vi.useFakeTimers();
      const stop = vi.fn(async () => undefined);
      let finish!: (value: string) => void;
      const pending = executeWithWatchdog<string>({
        execute: async (observe) => {
          const timer = setInterval(() => {
            const at = new Date().toISOString();
            observe({ type: 'heartbeat', at });
            if (mode === 'working')
              observe({ type: 'activity', phase: 'working', label: 'still working', at });
          }, 15_000);
          return new Promise<string>((resolve) => {
            finish = (value) => {
              clearInterval(timer);
              resolve(value);
            };
          });
        },
        stop,
      });
      await vi.advanceTimersByTimeAsync(61 * 60_000);
      expect(stop).not.toHaveBeenCalled();
      finish('done');
      expect(await pending).toBe('done');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('keeps a live step when Main wakes from sleep before the next heartbeat arrives', async () => {
    vi.useFakeTimers();
    const stop = vi.fn(async () => undefined);
    let observe!: (event: WorkerActivityEvent) => void;
    const heartbeat = () => observe({ type: 'heartbeat', at: new Date().toISOString() });
    let finish!: (value: string) => void;
    const pending = executeWithWatchdog<string>({
      execute: (report) => {
        observe = report;
        return new Promise<string>((resolve) => {
          finish = resolve;
        });
      },
      stop,
    });
    for (let nap = 0; nap < 3; nap += 1) {
      await vi.advanceTimersByTimeAsync(14_000);
      sleepProcess(10 * 60_000);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(stop).not.toHaveBeenCalled();
      heartbeat();
    }
    finish('done');
    expect(await pending).toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still ends a step whose runtime did not survive the sleep', async () => {
    vi.useFakeTimers();
    const stop = vi.fn(async () => undefined);
    const rejected = expect(
      executeWithWatchdog({ execute: () => new Promise<never>(() => undefined), stop }),
    ).rejects.toMatchObject({ code: 'heartbeat_timeout' });
    sleepProcess(10 * 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(stop).toHaveBeenCalledOnce();
  });

  it('still ends a step whose runtime died when there is no hard limit', async () => {
    vi.useFakeTimers();
    const stop = vi.fn(async () => undefined);
    const rejected = expect(
      executeWithWatchdog({ execute: () => new Promise<never>(() => undefined), stop }),
    ).rejects.toMatchObject({ code: 'heartbeat_timeout' });
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(stop).toHaveBeenCalledOnce();
  });

  describe('while a managed tool call waits on an Approval Card (issue #573)', () => {
    /** A live runtime that only heartbeats, the way a CLI blocked on a tool result does. */
    function heartbeatOnly(
      observe: (event: WorkerActivityEvent) => void,
      signal: AbortSignal,
    ): Promise<never> {
      const timer = setInterval(
        () => observe({ type: 'heartbeat', at: new Date().toISOString() }),
        15_000,
      );
      signal.addEventListener('abort', () => clearInterval(timer), { once: true });
      return new Promise<never>(() => undefined);
    }
    const progress = (observe: (event: WorkerActivityEvent) => void): void =>
      observe({ type: 'activity', phase: 'executing', label: 'read_file', at: '' });

    /**
     * `stop` is called synchronously when a deadline expires, so it tells whether one has; the
     * rejection says which.
     */
    function watch(
      execute: Parameters<typeof executeWithWatchdog<never>>[0]['execute'],
      hardTimeoutMs = 60 * 60_000,
    ) {
      const stop = vi.fn(async () => undefined);
      const pending = executeWithWatchdog({ execute, hardTimeoutMs, stop });
      return { stop, pending, expired: pending.catch((error: unknown) => error) };
    }

    it('stops the idle clock while the card waits and goes on with the budget it had left', async () => {
      vi.useFakeTimers();
      let approvalWait!: ApprovalWaitObserver;
      const { stop, expired } = watch((observe, signal, onApprovalWait) => {
        approvalWait = onApprovalWait;
        return heartbeatOnly(observe, signal);
      });

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      const endWait = approvalWait();
      // Well past the 15 minute idle limit, all of it waiting on the user.
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(stop).not.toHaveBeenCalled();

      endWait();
      // The 10 minutes the idle budget had left when the card came up, not a fresh 15.
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await expired).toMatchObject({ code: 'idle_timeout' });
      expect(stop).toHaveBeenCalledOnce();
    });

    it('does not idle out a card waiting past 15 minutes, but still ends the step at its 30 minute hard deadline', async () => {
      vi.useFakeTimers();
      let endWait!: () => void;
      const { stop, expired } = watch((observe, signal, onApprovalWait) => {
        endWait = onApprovalWait();
        return heartbeatOnly(observe, signal);
      }, 30 * 60_000);

      await vi.advanceTimersByTimeAsync(16 * 60_000);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(14 * 60_000);
      expect(await expired).toMatchObject({ code: 'hard_timeout' });
      expect(stop).toHaveBeenCalledOnce();

      // Stopping the Worker withdraws its card (issue #572); that late end starts no clock.
      endWait();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('still ends a step whose runtime stops heartbeating while the card waits', async () => {
      vi.useFakeTimers();
      const { stop, expired } = watch((_observe, _signal, onApprovalWait) => {
        onApprovalWait();
        return new Promise<never>(() => undefined);
      });

      await vi.advanceTimersByTimeAsync(60_000);
      expect(await expired).toMatchObject({ code: 'heartbeat_timeout' });
      expect(stop).toHaveBeenCalledOnce();
    });

    it('keeps the clock stopped until every open wait has ended, counting each end once', async () => {
      vi.useFakeTimers();
      let approvalWait!: ApprovalWaitObserver;
      const { stop, expired } = watch((observe, signal, onApprovalWait) => {
        approvalWait = onApprovalWait;
        return heartbeatOnly(observe, signal);
      });
      const endFirst = approvalWait();
      const endSecond = approvalWait();

      endFirst();
      endFirst();
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(stop).not.toHaveBeenCalled();

      endSecond();
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await expired).toMatchObject({ code: 'idle_timeout' });
    });

    it('refills the budget with progress made while a card waits, and starts the clock only once the wait ends', async () => {
      vi.useFakeTimers();
      let approvalWait!: ApprovalWaitObserver;
      let observeEvent!: (event: WorkerActivityEvent) => void;
      const { stop, expired } = watch((observe, signal, onApprovalWait) => {
        approvalWait = onApprovalWait;
        observeEvent = observe;
        return heartbeatOnly(observe, signal);
      });

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const endWait = approvalWait();
      await vi.advanceTimersByTimeAsync(60_000);
      // Another call of the step finished meanwhile.
      progress(observeEvent);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(stop).not.toHaveBeenCalled();

      endWait();
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await expired).toMatchObject({ code: 'idle_timeout' });
    });

    it('starts no timer for a wait that begins or ends after the step settled', async () => {
      vi.useFakeTimers();
      let approvalWait!: ApprovalWaitObserver;
      let finish!: () => void;
      const stop = vi.fn(async () => undefined);
      const pending = executeWithWatchdog({
        execute: (_observe, _signal, onApprovalWait) => {
          approvalWait = onApprovalWait;
          return new Promise<string>((resolve) => {
            finish = () => resolve('done');
          });
        },
        hardTimeoutMs: 30 * 60_000,
        stop,
      });
      const endWait = approvalWait();

      finish();
      await expect(pending).resolves.toBe('done');
      endWait();
      approvalWait()();
      expect(vi.getTimerCount()).toBe(0);
      expect(stop).not.toHaveBeenCalled();
    });
  });
});

describe('runtimeStopConfirmed', () => {
  it.each(['stop_unconfirmed', 'heartbeat_timeout', 'idle_timeout', 'hard_timeout'] as const)(
    'does not treat a %s control error as a confirmed runtime stop',
    (code) => {
      expect(runtimeStopConfirmed(new WorkerRuntimeControlError(code, 'stopped'))).toBe(false);
    },
  );

  it('does not treat an unconfirmed process-tree exit as a confirmed runtime stop', () => {
    expect(
      runtimeStopConfirmed(new WorkerRuntimeExitUnconfirmedError('exit was not confirmed')),
    ).toBe(false);
    expect(
      runtimeStopConfirmed(
        new WorkerRuntimeExitUnconfirmedError('exit was not confirmed', {
          originalError: new WorkerRuntimeFailureError(
            { code: 'RUNTIME_BILLING_REQUIRED', userMessage: 'billing', retryable: false },
            'grok',
            'runtime-turn-billing',
            undefined,
          ),
        }),
      ),
    ).toBe(false);
  });

  it('treats an execution refused before it started anything as a confirmed runtime stop', () => {
    expect(
      runtimeStopConfirmed(
        new WorkerRuntimeExitUnconfirmedError('previous Turn exit is unconfirmed', {
          startRefused: true,
        }),
      ),
    ).toBe(true);
  });

  it.each([
    ['a plain runtime error', new Error('runtime failed')],
    ['a user cancel', new WorkerRuntimeControlError('user_canceled', 'canceled')],
    ['a runtime failure code', new WorkerRuntimeControlError('runtime_failure', 'failed')],
    ['a non-error value', 'stopped'],
  ])('treats %s as a confirmed runtime stop', (_label, error) => {
    expect(runtimeStopConfirmed(error)).toBe(true);
  });
});

describe('Mission workspace fingerprint', () => {
  it('detects tracked and untracked content changes after a checkpoint', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'sprint-coder-mission-fingerprint-'));
    cleanup.push(workspace);
    writeFileSync(join(workspace, 'tracked.txt'), 'initial\n');
    expect(spawnSync('git', ['-C', workspace, 'init']).status).toBe(0);
    expect(spawnSync('git', ['-C', workspace, 'add', '.']).status).toBe(0);
    expect(
      spawnSync('git', [
        '-C',
        workspace,
        '-c',
        'user.name=Sprint Coder Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-m',
        'fixture',
      ]).status,
    ).toBe(0);
    const checkpoint = captureGitWorkspaceFingerprint(workspace);

    writeFileSync(join(workspace, 'tracked.txt'), 'changed\n');
    expect(captureGitWorkspaceFingerprint(workspace)).not.toEqual(checkpoint);
    writeFileSync(join(workspace, 'tracked.txt'), 'initial\n');
    writeFileSync(join(workspace, 'untracked.txt'), 'one\n');
    const firstUntracked = captureGitWorkspaceFingerprint(workspace);
    writeFileSync(join(workspace, 'untracked.txt'), 'two\n');
    expect(captureGitWorkspaceFingerprint(workspace)).not.toEqual(firstUntracked);
  });

  it('does not execute repository-local Git programs while capturing a fingerprint', () => {
    const root = mkdtempSync(join(tmpdir(), 'sprint-coder-mission-fingerprint-canary-'));
    const workspace = join(root, 'repo');
    cleanup.push(root);
    writeFileSync(
      join(root, 'fsmonitor.cjs'),
      `require('node:fs').writeFileSync(${JSON.stringify(join(root, 'fsmonitor.marker'))}, 'ran')\n`,
    );
    writeFileSync(
      join(root, 'filter.cjs'),
      `require('node:fs').writeFileSync(${JSON.stringify(join(root, 'filter.marker'))}, 'ran')\n`,
    );
    expect(spawnSync('git', ['init', '-q', workspace]).status).toBe(0);
    writeFileSync(join(workspace, '.gitattributes'), 'tracked.txt filter=evil diff=evil\n');
    writeFileSync(join(workspace, 'tracked.txt'), 'initial\n');
    expect(spawnSync('git', ['-C', workspace, 'add', '.']).status).toBe(0);
    expect(
      spawnSync('git', [
        '-C',
        workspace,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-q',
        '-m',
        'fixture',
      ]).status,
    ).toBe(0);
    expect(
      spawnSync('git', [
        '-C',
        workspace,
        'config',
        'core.fsmonitor',
        `node ${JSON.stringify(join(root, 'fsmonitor.cjs'))}`,
      ]).status,
    ).toBe(0);
    expect(
      spawnSync('git', [
        '-C',
        workspace,
        'config',
        'filter.evil.clean',
        `node ${JSON.stringify(join(root, 'filter.cjs'))}`,
      ]).status,
    ).toBe(0);
    writeFileSync(join(workspace, 'tracked.txt'), 'changed\n');

    const fingerprint = captureGitWorkspaceFingerprint(workspace);

    expect(fingerprint.gitHead).toMatch(/^[0-9a-f]{40,64}$/u);
    expect(fingerprint.workspaceDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(existsSync(join(root, 'fsmonitor.marker'))).toBe(false);
    expect(existsSync(join(root, 'filter.marker'))).toBe(false);
  });
});

if (runsWithElectronAbi)
  describe('TeamCoordinator', () => {
    it('pages 401 retained worktrees through typed Task-owned cursors without discarding (#966)', async () => {
      const persistence = createPersistence();
      try {
        const task = persistence.createTask('retained paging');
        const team = persistence.promoteTaskToTeam(task.id);
        persistence.transitionTeamState(team.id, 'forming');
        const worker = persistence.registerTeamWorker({
          teamId: team.id,
          role: 'retained writer',
          objective: 'fixture',
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          contextInheritancePolicy: 'none',
          writeCapable: true,
        });
        for (let i = 0; i < 401; i++) {
          const now = new Date(Date.UTC(2026, 9, 27, 0, 0, i)).toISOString();
          const execution = persistence.createTeamExecution({
            teamId: team.id,
            assigneeAgentId: worker.id,
            createdByAgentId: team.leaderAgentId,
            instruction: 'retained fixture',
            accessMode: 'workspace-write',
            now,
          });
          const isolation = persistence.createTeamExecutionIsolation({
            executionId: execution.id,
            now,
            repositories: [
              {
                ordinal: 1,
                repoPath: '/synthetic/repo',
                worktreePath: `/synthetic/worktree/${i}`,
                baseHead: 'a'.repeat(40),
                workerHead: null,
                integratedHead: null,
                state: 'active',
                changedFiles: [],
              },
            ],
            roots: [
              {
                rootId: 'root',
                rootLabel: 'fixture',
                role: 'primary',
                repositoryOrdinal: 1,
                sourcePath: '/synthetic/repo',
                isolatedPath: `/synthetic/worktree/${i}`,
                identity: 'a'.repeat(64),
                mutationKey: 'b'.repeat(64),
                isolatedIdentity: null,
                isolatedMutationKey: null,
              },
            ],
          });
          persistence.updateTeamExecutionIsolation({
            executionId: execution.id,
            phase: 'quarantined',
            repositories: isolation.repositories.map((row) => ({
              ...row,
              state: 'quarantined' as const,
            })),
            now,
          });
        }
        const managerRoot = mkdtempSync(join(tmpdir(), 'retained-paging-'));
        cleanup.push(managerRoot);
        const manager = new WorkerWorktreeManager({ worktreesRoot: managerRoot });
        const submodules = vi.spyOn(manager, 'hasSubmodules').mockResolvedValue(false);
        const locks = vi.spyOn(manager, 'observeRetainedWorktreeLocks').mockResolvedValue([]);
        const coordinator = coordinatorWithWorktrees(persistence, new TestWorkerRuntime(), manager);
        const first = await coordinator.listRetainedWorktrees(task.id);
        expect(first.worktrees).toHaveLength(200);
        expect(submodules).toHaveBeenCalledTimes(200);
        expect(first.worktrees.every((row) => !row.discardable)).toBe(true);
        expect(first.total).toBe(401);
        expect(first.nextCursor).not.toBeNull();
        const boundary = first.nextCursor!;
        const isolation = persistence.getTeamExecutionIsolation(boundary.executionId)!;
        persistence.updateTeamExecutionIsolation({
          executionId: boundary.executionId,
          phase: 'quarantined',
          repositories: isolation.repositories.map((row) => ({
            ...row,
            state: 'cleaned' as const,
          })),
          now: new Date().toISOString(),
        });
        const second = await coordinator.listRetainedWorktrees(task.id, boundary);
        expect(second.worktrees).toHaveLength(200);
        expect(submodules).toHaveBeenCalledTimes(400);
        const last = await coordinator.listRetainedWorktrees(task.id, second.nextCursor!);
        expect(last.worktrees).toHaveLength(1);
        expect(submodules).toHaveBeenCalledTimes(401);
        expect(last.nextCursor).toBeNull();
        expect(
          new Set(
            [...first.worktrees, ...second.worktrees, ...last.worktrees].map(
              (row) => row.executionId,
            ),
          ).size,
        ).toBe(401);
        expect(persistence.listTeamExecutions(team.id)).toHaveLength(401);
        await expect(
          coordinator.listRetainedWorktrees(task.id, { ...boundary, taskId: 'other' }),
        ).rejects.toThrow('無効');
        await expect(
          coordinator.listRetainedWorktrees(task.id, { ...boundary, teamId: 'other' }),
        ).rejects.toThrow('別のTeam');
        const toDisappear = persistence
          .listTeamExecutions(team.id)
          .filter(
            (row) =>
              persistence.getTeamExecutionIsolation(row.id)?.repositories[0]?.state ===
              'quarantined',
          )
          .slice(0, 200);
        locks.mockImplementationOnce(async () => {
          for (const row of toDisappear) {
            const current = persistence.getTeamExecutionIsolation(row.id)!;
            persistence.updateTeamExecutionIsolation({
              executionId: row.id,
              phase: 'quarantined',
              repositories: current.repositories.map((repo) => ({
                ...repo,
                state: 'cleaned' as const,
              })),
              now: new Date().toISOString(),
            });
          }
          return [];
        });
        const vanished = await coordinator.listRetainedWorktrees(task.id);
        expect(vanished.worktrees).toHaveLength(0);
        expect(vanished.nextCursor).not.toBeNull();
        const afterVanished = await coordinator.listRetainedWorktrees(
          task.id,
          vanished.nextCursor!,
        );
        expect(afterVanished.worktrees).toHaveLength(200);
        expect(afterVanished.nextCursor).toBeNull();
      } finally {
        persistence.close();
      }
      // About 1,400 separate SQLite write commits (each one synced to disk) and thousands of reads:
      // about 1.2 s on a developer machine, but past the 20 s default on a slow Windows CI disk
      // (issue #1304). The budget is for that disk; the paging checks stay the same.
    }, 120_000);

    it('emits metadata-only lifecycle diagnostics for Team work', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Diagnostic Team');
      const diagnostics: TeamDiagnosticEvent[] = [];
      const coordinator = new TeamCoordinator(
        persistence,
        new TestWorkerRuntime(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        (event) => diagnostics.push(event),
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'diagnostic worker',
        objective: 'verify lifecycle metadata',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'sensitive instruction must not enter diagnostics',
        doneCriteria: ['return a result'],
      });

      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
      );

      expect(diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ event: 'team.created', taskId: task.id }),
          expect.objectContaining({ event: 'team.worker.ready', workerId: worker.id }),
          expect.objectContaining({ event: 'team.execution.queued', workerId: worker.id }),
          expect.objectContaining({ event: 'team.execution.completed', workerId: worker.id }),
        ]),
      );
      expect(JSON.stringify(diagnostics)).not.toContain('sensitive instruction');
      persistence.close();
    });

    it('hands work to 50 Workers in one minute without counting their reports against it (issue #854)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Fifty Worker Team');
      const coordinator = new TeamCoordinator(persistence, new TestWorkerRuntime());
      const workers = [];
      for (let index = 0; index < 50; index += 1)
        workers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role: `worker ${index}`,
            objective: 'answer one question',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          }),
        );
      // A Worker with no work keeps the Team active once the 50 finish.
      const idle = await coordinator.hireWorker({
        taskId: task.id,
        role: 'idle worker',
        objective: 'receive notes',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submissions: Awaited<ReturnType<TeamCoordinator['assignTask']>>[] = [];
      for (const [index, worker] of workers.entries()) {
        submissions.push(
          await coordinator.assignTask({
            taskId: task.id,
            targetAgentId: worker.id,
            content: `question ${index}`,
            doneCriteria: ['return a result'],
          }),
        );
        // Let early Workers report while the Leader is still assigning, as in the 32-Worker run.
        if (index % 10 === 9) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await waitFor(
        () =>
          submissions.every(
            ({ executionId }) => persistence.getTeamExecution(executionId).state === 'completed',
          ),
        20_000,
      );
      const teamId = persistence.getTeamByTask(task.id)!.id;
      // 50 assignments and 50 reports: far beyond the 30 free-form messages a minute allows.
      expect(persistence.getTeamSnapshot(teamId).messages.length).toBeGreaterThanOrEqual(100);

      // Reports and assignments left the free-form budget untouched: 30 messages still fit.
      const leaderId = persistence.getTeam(teamId).leaderAgentId;
      for (let index = 0; index < 30; index += 1) {
        const note = await coordinator.sendAgentMessageAs(
          task.id,
          leaderId,
          idle.id,
          `note ${index}`,
        );
        // 未読が溜まると相手が受けなくなるので、担当が読んだことにする。
        persistence.teamMail.markRead([note.id], new Date().toISOString());
      }
      await expect(
        coordinator.sendAgentMessageAs(task.id, leaderId, idle.id, 'one too many'),
      ).rejects.toThrow('Team message rate limit exceeded');
      persistence.close();
    }, 60_000);

    it('queues an assignment beyond the per-minute pace instead of refusing it (issue #854)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Paced Team');
      const runtime = new TestWorkerRuntime();
      const coordinator = new TeamCoordinator(persistence, runtime);
      // Enough Workers to exceed the assignment pace by one; the Team itself may run all at once.
      const workers = [];
      for (let index = 0; index <= TEAM_ASSIGNMENT_RATE_LIMIT.limit; index += 1)
        workers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role: `worker ${index}`,
            objective: 'answer one question',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          }),
        );
      const teamId = persistence.getTeamByTask(task.id)!.id;
      const team = persistence.getTeam(teamId);
      persistence.updateTeamPolicy(
        teamId,
        { ...team.policy, maxConcurrentExecutions: 100, budgetMode: 'unlimited' },
        team.revision,
      );
      persistence.setTeamMaxConcurrentExecutions(100);
      const submissions: Awaited<ReturnType<TeamCoordinator['assignTask']>>[] = [];
      for (const [index, worker] of workers.entries())
        submissions.push(
          await coordinator.assignTask({
            taskId: task.id,
            targetAgentId: worker.id,
            content: `question ${index}`,
            doneCriteria: ['return a result'],
          }),
        );
      // Every assignment was accepted; none was lost to an error.
      expect(submissions).toHaveLength(TEAM_ASSIGNMENT_RATE_LIMIT.limit + 1);
      const last = submissions.at(-1)!;
      await waitFor(
        () =>
          submissions
            .slice(0, -1)
            .every(
              ({ executionId }) => persistence.getTeamExecution(executionId).state === 'completed',
            ),
        20_000,
      );
      // The one beyond the pace waits its turn (about a minute later) instead of failing.
      expect(last.state).toBe('queued');
      expect(persistence.getTeamExecution(last.executionId).state).toBe('queued');
      await coordinator.stopAll(task.id).catch(() => undefined);
      persistence.close();
    }, 60_000);

    it('assigns many Workers in one batch, each element on its own, checking the Workspace once (issue #864)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Batch Team');
      const { manager } = configureGitWorkspace(persistence, task.id);
      // Each Worker writes its own file, so the integrations never conflict.
      class OwnFileRuntime extends TestWorkerRuntime {
        override async execute(
          input: Parameters<TeamWorkerRuntime['execute']>[0],
        ): Promise<WorkerRuntimeResult> {
          if (input.worker.writeCapable && typeof input.workspacePath === 'string')
            writeFileSync(join(input.workspacePath, `${input.worker.id}.txt`), 'written\n');
          return super.execute(input);
        }
      }
      // Starts wait until the batch was checked, so only admission's own Workspace checks count.
      class GatedScheduler extends TeamExecutionScheduler {
        readonly held: Parameters<TeamExecutionScheduler['submit']>[0][] = [];
        override submit(job: Parameters<TeamExecutionScheduler['submit']>[0]): void {
          this.held.push(job);
        }
        release(): void {
          for (const job of this.held.splice(0)) super.submit(job);
        }
      }
      const scheduler = new GatedScheduler();
      const coordinator = new TeamCoordinator(
        persistence,
        new OwnFileRuntime(),
        undefined,
        undefined,
        undefined,
        scheduler,
        undefined,
        undefined,
        manager,
      );
      const hire = (role: string, writeCapable: boolean) =>
        coordinator.hireWorker({
          taskId: task.id,
          role,
          objective: 'write one file',
          contextInheritancePolicy: 'none',
          writeCapable,
        });
      const writers = [await hire('writer 0', true), await hire('writer 1', true)];
      const reader = await hire('reader', false);
      const check = vi.spyOn(manager, 'requireCleanRepositorySet');
      const assignment = (workerId: string, accessMode: 'read-only' | 'workspace-write') => ({
        targetAgentId: workerId,
        content: `work for ${workerId}`,
        doneCriteria: ['return a result'],
        accessMode,
      });

      const outcomes = await coordinator.assignTasks(task.id, [
        assignment(writers[0]!.id, 'workspace-write'),
        // A Worker that may not write is refused alone; the others still go out.
        assignment(reader.id, 'workspace-write'),
        assignment(writers[1]!.id, 'workspace-write'),
        assignment('worker-missing', 'read-only'),
        // The same Worker twice: the first element's execution is already pending.
        assignment(writers[0]!.id, 'workspace-write'),
      ]);

      expect(outcomes.map(({ ok }) => ok)).toEqual([true, false, true, false, false]);
      const message = (index: number) => {
        const outcome = outcomes[index]!;
        return outcome.ok ? '' : (outcome.error as Error).message;
      };
      expect(message(1)).toBe('workspace-write execution requires a write-capable Worker');
      expect(message(3)).toBe('Worker not found');
      expect(message(4)).toBe('Worker already has a pending execution');
      // Two write elements passed, and the Workspace was checked for writing once.
      expect(check).toHaveBeenCalledTimes(1);
      const executionIds = outcomes.flatMap((outcome) =>
        outcome.ok ? [outcome.submission.executionId] : [],
      );
      // Every admitted element was handed to the Scheduler within the batch.
      expect(scheduler.held.map(({ executionId }) => executionId)).toEqual(executionIds);
      scheduler.release();
      await waitFor(
        () =>
          executionIds.every(
            (executionId) => persistence.getTeamExecution(executionId).state === 'completed',
          ),
        20_000,
      );
      persistence.close();
    }, 60_000);

    it('refuses every write element of a batch when the Workspace cannot be written, and keeps the rest (issue #864)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Dirty batch Team');
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, new TestWorkerRuntime(), manager);
      const hire = (role: string) =>
        coordinator.hireWorker({
          taskId: task.id,
          role,
          objective: 'one task',
          contextInheritancePolicy: 'none',
          writeCapable: true,
        });
      const [first, second, third] = [await hire('a'), await hire('b'), await hire('c')];
      writeFileSync(join(workspace, '.git', 'MERGE_HEAD'), 'in progress\n');
      const check = vi.spyOn(manager, 'requireCleanRepositorySet');

      const outcomes = await coordinator.assignTasks(task.id, [
        {
          targetAgentId: first.id,
          content: 'write',
          doneCriteria: ['done'],
          accessMode: 'workspace-write',
        },
        { targetAgentId: second.id, content: 'read', doneCriteria: ['done'] },
        {
          targetAgentId: third.id,
          content: 'write',
          doneCriteria: ['done'],
          accessMode: 'workspace-write',
        },
      ]);

      expect(outcomes.map(({ ok }) => ok)).toEqual([false, true, false]);
      expect(check).toHaveBeenCalledTimes(1);
      const teamId = persistence.getTeamByTask(task.id)!.id;
      // Only the read-only element left an execution behind.
      expect(
        persistence.listTeamExecutions(teamId).map(({ assigneeAgentId }) => assigneeAgentId),
      ).toEqual([second.id]);
      await coordinator.stopAll(task.id).catch(() => undefined);
      persistence.close();
    }, 60_000);

    it('lets a Manager batch only its own direct children, element by element (issue #864)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Manager batch Team');
      const coordinator = new TeamCoordinator(persistence, new TestWorkerRuntime());
      const team = persistence.promoteTaskToTeam(task.id);
      const managerAgent = await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: 'Manager',
          objective: 'delegate',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        },
        team.leaderAgentId,
        { maxDirectChildren: 2, maxDelegationLevels: 1, allowManagerChildren: false },
      );
      const child = await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: 'Child',
          objective: 'answer',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        },
        managerAgent.id,
      );
      const sibling = await coordinator.hireWorker({
        taskId: task.id,
        role: 'Leader report',
        objective: 'answer',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });

      const outcomes = await coordinator.assignTasks(
        task.id,
        [
          { targetAgentId: sibling.id, content: 'not yours', doneCriteria: ['done'] },
          { targetAgentId: child.id, content: 'yours', doneCriteria: ['done'] },
        ],
        managerAgent.id,
      );

      expect(outcomes[0]).toMatchObject({ ok: false });
      expect(((outcomes[0] as { error: Error }).error as Error).message).toBe(
        'Manager may only assign executions to direct child Agents',
      );
      expect(outcomes[1]).toMatchObject({ ok: true });
      const executionId = (outcomes[1] as { submission: { executionId: string } }).submission
        .executionId;
      expect(persistence.getTeamExecution(executionId).createdByAgentId).toBe(managerAgent.id);
      await waitFor(() => persistence.getTeamExecution(executionId).state === 'completed', 20_000);
      persistence.close();
    }, 60_000);

    it('paces a batch that crosses the per-minute limit by queueing, not refusing, the excess (issue #864)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Paced batch Team');
      // The pace clock holds still, so a runner slower than the one-minute window cannot let the
      // 101st start before the check below (as with the recovered backlog further down).
      const pace = pacedSchedulerWithClock(persistence);
      const coordinator = new TeamCoordinator(
        persistence,
        new TestWorkerRuntime(),
        undefined,
        undefined,
        undefined,
        pace.scheduler,
      );
      const workers: Awaited<ReturnType<TeamCoordinator['hireWorker']>>[] = [];
      for (let index = 0; index <= TEAM_ASSIGNMENT_RATE_LIMIT.limit; index += 1)
        workers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role: `worker ${index}`,
            objective: 'answer one question',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          }),
        );
      const teamId = persistence.getTeamByTask(task.id)!.id;
      const team = persistence.getTeam(teamId);
      persistence.updateTeamPolicy(
        teamId,
        { ...team.policy, maxConcurrentExecutions: 100, budgetMode: 'unlimited' },
        team.revision,
      );
      persistence.setTeamMaxConcurrentExecutions(100);
      const batch = (slice: typeof workers) =>
        coordinator.assignTasks(
          task.id,
          slice.map((worker, index) => ({
            targetAgentId: worker.id,
            content: `question ${index}`,
            doneCriteria: ['return a result'],
          })),
        );
      // Two batches of 50 and 51: the second crosses the pace of 100 starts a minute.
      const outcomes = [
        ...(await batch(workers.slice(0, 50))),
        ...(await batch(workers.slice(50))),
      ];
      expect(outcomes).toHaveLength(TEAM_ASSIGNMENT_RATE_LIMIT.limit + 1);
      expect(outcomes.every(({ ok }) => ok)).toBe(true);
      await waitFor(
        () =>
          persistence.listTeamExecutions(teamId).filter(({ state }) => state === 'completed')
            .length === TEAM_ASSIGNMENT_RATE_LIMIT.limit,
        60_000,
      );
      await pace.settle();
      // The pace counts starts: 100 ran, and the one beyond it waits instead of failing.
      expect(
        persistence.listTeamExecutions(teamId).filter(({ state }) => state === 'queued'),
      ).toHaveLength(1);
      await coordinator.stopAll(task.id).catch(() => undefined);
      persistence.close();
    }, 120_000);

    it('paces assignments recovered at startup as it paces fresh ones (issue #854)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Recovered backlog');
      // Before the restart nothing starts: every assignment is left queued.
      class HoldingScheduler extends TeamExecutionScheduler {
        override submit(): void {}
      }
      const before = new TeamCoordinator(
        persistence,
        new TestWorkerRuntime(),
        undefined,
        undefined,
        undefined,
        new HoldingScheduler(),
      );
      const workers = [];
      for (let index = 0; index <= TEAM_ASSIGNMENT_RATE_LIMIT.limit; index += 1)
        workers.push(
          await before.hireWorker({
            taskId: task.id,
            role: `worker ${index}`,
            objective: 'answer one question',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          }),
        );
      const teamId = persistence.getTeamByTask(task.id)!.id;
      const team = persistence.getTeam(teamId);
      persistence.updateTeamPolicy(
        teamId,
        { ...team.policy, maxConcurrentExecutions: 100, budgetMode: 'unlimited' },
        team.revision,
      );
      persistence.setTeamMaxConcurrentExecutions(100);
      for (const [index, worker] of workers.entries())
        await before.assignTask({
          taskId: task.id,
          targetAgentId: worker.id,
          content: `question ${index}`,
          doneCriteria: ['return a result'],
        });

      // The pace window is a minute of wall time, and a loaded CI macOS runner can spend longer than
      // that running the 100, after which the 101st may rightly start. The pace reads this clock
      // instead, held still until the test moves it, so only the pace decides what starts.
      const pace = pacedSchedulerWithClock(persistence);
      const after = new TeamCoordinator(
        persistence,
        new TestWorkerRuntime(),
        undefined,
        undefined,
        undefined,
        pace.scheduler,
      );
      after.recoverOnStartup();
      await waitFor(
        () =>
          persistence.listTeamExecutions(teamId).filter(({ state }) => state === 'completed')
            .length === TEAM_ASSIGNMENT_RATE_LIMIT.limit,
        // Hiring and running 101 Workers takes about 23 s locally and several times that on CI macOS.
        90_000,
      );
      // 100 recovered assignments start; the one beyond the pace still waits, not fails, even when
      // admission looks at it again.
      await pace.settle();
      expect(
        persistence.listTeamExecutions(teamId).filter(({ state }) => state === 'queued'),
      ).toHaveLength(1);
      // Once the window has passed, the waiting one starts like any other.
      await pace.advance(TEAM_ASSIGNMENT_RATE_LIMIT.windowMs);
      await waitFor(
        () =>
          persistence.listTeamExecutions(teamId).filter(({ state }) => state === 'completed')
            .length ===
          TEAM_ASSIGNMENT_RATE_LIMIT.limit + 1,
        20_000,
      );
      await after.stopAll(task.id).catch(() => undefined);
      persistence.close();
    }, 180_000);

    it.each([
      // A CLI Worker denied by policy (issue #841).
      ['codex' as const, [] as string[], 'policy:parent_ceiling'],
      // An official-API Worker denied by the secret scan (issue #849).
      ['provider' as const, ['high-entropy-value'], 'secret_scan:high-entropy-value'],
    ])(
      'fails a %s egress-denied execution once, by its reason, with the scan codes in diagnostics',
      async (kind, disclosureReasons, codes) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Egress denied Team');
        const runtime = new TestWorkerRuntime();
        const execute = vi
          .spyOn(runtime, 'execute')
          .mockRejectedValue(
            new WorkerEgressDeniedError(kind, 'parent_ceiling', disclosureReasons),
          );
        const diagnostics: TeamDiagnosticEvent[] = [];
        const coordinator = new TeamCoordinator(
          persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          (event) => diagnostics.push(event),
        );
        const worker = await coordinator.hireWorker({
          taskId: task.id,
          role: 'denied worker',
          objective: 'read only',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
        const submission = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'read and report',
          doneCriteria: ['return a result'],
        });

        await waitFor(
          () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        );

        // The gate judges the same payload the same way, so the read-only retry is not spent on it.
        expect(execute).toHaveBeenCalledTimes(1);
        expect(
          persistence.listTeamAttempts(submission.executionId).map((a) => a.terminalReason),
        ).toEqual(['egress_denied']);
        expect(diagnostics).toContainEqual(
          expect.objectContaining({
            event: 'team.attempt.egress_denied',
            workerId: worker.id,
            status: 'denied',
            result: codes,
          }),
        );
        persistence.close();
      },
    );

    it('does not replay a desktop action after a read-only Worker fails', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Desktop Worker');
      const runtime = new TestWorkerRuntime();
      const execute = vi.spyOn(runtime, 'execute').mockImplementation(async () => {
        configureDesktopControlTeamCursors(false);
        throw new Error('provider failed after click');
      });
      const coordinator = new TeamCoordinator(persistence, runtime);
      try {
        const worker = await coordinator.hireWorker({
          taskId: task.id,
          role: 'desktop',
          objective: 'click',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
        configureDesktopControlTeamCursors(true);
        markDesktopControlWorker(task.id, worker.id, worker.role);
        const submission = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'click',
          doneCriteria: ['clicked'],
        });
        await waitFor(
          () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        );
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        resetDesktopControlSessions();
      }
    });

    it('never redelivers a timed-out Worker before its previous runtime stop is confirmed', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Confirmed timeout stop');
      const runtime = new ConfirmedStopWorkerRuntime();
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        () => undefined,
        () => new Date(),
        20,
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'timeout worker',
        objective: 'prove serial retry',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'wait forever',
        doneCriteria: ['must time out'],
      });

      await waitFor(() => runtime.pendingStopCount() === 1);
      expect(runtime.executeCount).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(runtime.executeCount).toBe(1);

      runtime.acknowledgeNextStop();
      await waitFor(() => runtime.executeCount === 2);
      await waitFor(() => runtime.pendingStopCount() === 1);
      runtime.acknowledgeNextStop();
      await waitFor(() => persistence.getTeamExecution(submission.executionId).state === 'failed');

      expect(runtime.maxActiveExecutions).toBe(1);
      expect(runtime.stopCount).toBe(2);
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { ordinal: 1, state: 'failed', startReason: 'initial' },
        { ordinal: 2, state: 'failed', startReason: 'automatic_retry' },
      ]);
      persistence.close();
    });

    it('does not count a Worker waiting on an Approval Card as idle, and ends it at the hard deadline instead (issue #573)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Approval wait');
      const runtime = new ApprovalWaitingWorkerRuntime();
      // Every watchdog deadline is this step deadline here. The idle one is set before the hard
      // one, so it is the one that expires unless the wait on the card stops it.
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        () => undefined,
        () => new Date(),
        300,
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'approval worker',
        objective: 'wait on the card',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'write once the card is allowed',
        doneCriteria: ['the write is approved'],
      });

      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        5_000,
      );

      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { ordinal: 1, state: 'failed', startReason: 'initial', terminalReason: 'hard_timeout' },
        {
          ordinal: 2,
          state: 'failed',
          startReason: 'automatic_retry',
          terminalReason: 'hard_timeout',
        },
      ]);
      expect(runtime.waitsBegun).toBe(2);
      expect(runtime.waitsEnded).toBe(2);
      persistence.close();
    });

    it('runs Mission steps sequentially and checkpoints before starting the next step', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Sequential Mission');
      const runtime = new BlockingWorkerRuntime();
      writeInWorkspace(runtime);
      const { manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const firstWorker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'inspect',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const secondWorker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'implement',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });

      const assigned = await coordinator.assignMission({
        taskId: task.id,
        objective: 'inspect then implement',
        doneCriteria: ['both steps complete'],
        steps: [
          {
            workerId: firstWorker.id,
            objective: 'inspect the workspace',
            doneCriteria: ['inspection reported'],
            access: 'read-only',
          },
          {
            workerId: secondWorker.id,
            objective: 'implement the change',
            doneCriteria: ['change verified'],
            access: 'workspace-write',
          },
        ],
      });

      await waitFor(() => runtime.contents.length === 1, 15_000);
      let mission = persistence.getTeamMission(assigned.id);
      expect(
        mission.steps.map(({ executionId }) => persistence.getTeamExecution(executionId).state),
      ).toEqual(['running', 'assigned']);

      runtime.releases.shift()?.();
      await waitFor(() => runtime.contents.length === 2, 15_000);
      mission = persistence.getTeamMission(assigned.id);
      expect(mission.steps[0]?.checkpoint).toMatchObject({
        summary: expect.stringContaining('inspect the workspace'),
      });
      expect(persistence.getTeamExecution(mission.steps[0]!.executionId).state).toBe('completed');
      expect(persistence.getTeamExecution(mission.steps[1]!.executionId).state).toBe('running');

      runtime.releases.shift()?.();
      // The write step's change is finalized and integrated for real before the Mission completes.
      await waitFor(() => persistence.getTeamMission(assigned.id).state === 'completed', 15_000);
      mission = persistence.getTeamMission(assigned.id);
      expect(mission.steps.every(({ checkpoint }) => checkpoint !== null)).toBe(true);
      expect(
        mission.steps.map(({ executionId }) => persistence.listTeamAttempts(executionId)),
      ).toMatchObject([
        [{ ordinal: 1, state: 'completed', startReason: 'initial' }],
        [{ ordinal: 1, state: 'completed', startReason: 'initial' }],
      ]);
      expect(persistence.checkTeamIntegrity()).toEqual({
        sqlite: 'ok',
        inconsistencies: [],
      });
      persistence.close();
    }, 55_000);

    it('hands the report of an earlier step and the request over as texts of their own', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Mission with a value in a report');
      const runtime = new BlockingWorkerRuntime();
      const inputs: Parameters<TeamWorkerRuntime['execute']>[0][] = [];
      const execute = runtime.execute.bind(runtime);
      vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
        inputs.push(input);
        const result = await execute(input);
        return {
          ...result,
          completion: { ...(result.completion as object), summary: '次に直すのは token:' },
        };
      });
      const coordinator = new TeamCoordinator(persistence, runtime);
      const hire = (role: string) =>
        coordinator.hireWorker({
          taskId: task.id,
          role,
          objective: 'inspect',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
      const step = (workerId: string, objective: string) => ({
        workerId,
        objective,
        doneCriteria: ['reported'],
        access: 'read-only' as const,
      });
      const request = 'ログインの検証を実装し、テストを足す';
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'login',
        doneCriteria: ['done'],
        steps: [step((await hire('a')).id, '調べる'), step((await hire('b')).id, request)],
      });
      await waitFor(() => runtime.releases.length === 1, 15_000);
      runtime.releases.shift()!();
      await waitFor(() => runtime.releases.length === 1, 15_000);
      expect(inputs[0]!.contentParts).toEqual(['調べる']);
      expect(inputs[1]!.contentParts).toEqual([
        '工程1チェックポイント: 次に直すのは token:',
        request,
      ]);
      expect(inputs[1]!.content).toBe(inputs[1]!.contentParts!.join('\n\n'));
      runtime.releases.shift()!();
      await waitFor(() => persistence.getTeamMission(mission.id).state === 'completed', 15_000);
      persistence.close();
    }, 55_000);

    it('runs a write step in an isolated worktree and integrates one clean commit', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Isolated writable Mission');
      const runtime = new WorktreeWritingRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write in isolation',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const reader = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reviewer',
        objective: 'verify integrated output',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });

      const assigned = await coordinator.assignMission({
        taskId: task.id,
        objective: 'write then verify',
        doneCriteria: ['integrated output is available'],
        steps: [
          {
            workerId: writer.id,
            objective: 'perform isolated write',
            doneCriteria: ['worker-output.txt exists'],
            access: 'workspace-write',
          },
          {
            workerId: reader.id,
            objective: 'verify integrated output',
            doneCriteria: ['integrated output inspected'],
            access: 'read-only',
          },
        ],
      });

      await waitFor(
        () =>
          ['completed', 'waiting_resume', 'failed', 'canceled'].includes(
            persistence.getTeamMission(assigned.id).state,
          ),
        15_000,
      );

      const mission = persistence.getTeamMission(assigned.id);
      const writeWorktree = persistence.getTeamMissionWorktree(mission.steps[0]!.executionId);
      const isolatedState = {
        missionState: mission.state,
        executionStates: mission.steps.map(
          ({ executionId }) => persistence.getTeamExecution(executionId).state,
        ),
        worktree: writeWorktree,
        checkpoint: mission.steps[0]?.checkpoint,
        currentFingerprint: captureGitWorkspaceFingerprint(workspace),
        runtimeWorkspacePaths: runtime.workspacePaths,
        secondAttempts: persistence.listTeamAttempts(mission.steps[1]!.executionId),
        secondTask: persistence.getTeamTask(
          persistence.getTeamExecutionDispatch(mission.steps[1]!.executionId).teamTaskId,
        ),
      };
      expect(mission.state, JSON.stringify(isolatedState, null, 2)).toBe('completed');
      expect(isolatedState.executionStates).toEqual(['completed', 'completed']);
      expect(runtime.workspacePaths[0]).not.toBe(workspace);
      expect(runtime.workspacePaths[1]).toBeUndefined();
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      expect(
        spawnSync('git', ['-C', workspace, 'status', '--porcelain'], { encoding: 'utf8' }).stdout,
      ).toBe('');
      expect(
        spawnSync('git', ['-C', workspace, 'log', '-1', '--pretty=%s'], {
          encoding: 'utf8',
        }).stdout,
      ).toContain(`Sprint Coder Mission ${assigned.id} step 1`);
      expect(writeWorktree).toMatchObject({
        state: 'cleaned',
        changedFiles: ['worker-output.txt'],
      });
      expect(existsSync(writeWorktree!.path)).toBe(false);
      expect(coordinator.get(task.id)?.missions[0]?.steps[0]?.worktree).toMatchObject({
        state: 'cleaned',
        changedFiles: ['worker-output.txt'],
      });
      persistence.close();
    });

    it.each(['initial', 'live', 'startup'] as const)(
      'rejects impossible connection capacity without starting a Worker attempt (%s)',
      async (mode) => {
        const live = mode !== 'initial';
        const persistence = createPersistence();
        const connection = localProviderTestConnection();
        connection.rateLimit = {
          ...connection.rateLimit,
          mode: 'auto',
          tokensPerMinute: live ? 20_000 : 19_999,
        };
        persistence.createProviderConnection(connection);
        const task = persistence.createTask('Impossible token capacity');
        const runtime = new HandedWorkspaceRecordingRuntime();
        const execute = vi.spyOn(runtime, 'execute');
        const scheduler = new TeamExecutionScheduler(1, new ConnectionAdmissionController());
        let unblock!: () => void;
        if (live)
          scheduler.submit({
            executionId: 'blocker',
            workerId: 'blocker',
            teamId: 'blocker',
            teamLimit: 1,
            run: () =>
              new Promise<void>((resolve) => {
                unblock = resolve;
              }),
          });
        const coordinator = new TeamCoordinator(
          persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          scheduler,
        );
        const worker = await coordinator.hireWorker({
          taskId: task.id,
          role: 'reader',
          objective: 'read',
          contextInheritancePolicy: 'none',
          modelSelection: LOCAL_PROVIDER_TEST_SELECTION,
          writeCapable: false,
        });
        const submission = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'read',
          doneCriteria: ['read'],
        });
        if (live) {
          const updated = persistence.lowerProviderConnectionRateLimits(connection.id, {
            tokensPerMinute: 19_999,
          });
          if (mode === 'startup') {
            expect(scheduler.cancelQueued(submission.executionId)).toBe(true);
            const restarted = new TeamCoordinator(persistence, runtime);
            restarted.recoverOnStartup();
          } else coordinator.refreshConnectionAdmission(updated);
        }
        await waitFor(
          () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        );
        expect(persistence.listTeamAttempts(submission.executionId)).toEqual([]);
        expect(execute).not.toHaveBeenCalled();
        if (live) {
          expect(scheduler.snapshot().activeExecutionIds).toEqual(['blocker']);
          unblock();
        }
        expect(
          persistence.getTeamSnapshot(worker.teamId!).agents.find((agent) => agent.id === worker.id)
            ?.currentActivity,
        ).toContain('1分あたりに使える量');
        persistence.close();
      },
    );

    it('parks an automatic retry on capacity lowering without changing its retained Attempt', async () => {
      const persistence = createPersistence();
      const connection = localProviderTestConnection();
      connection.rateLimit = { ...connection.rateLimit, mode: 'auto', tokensPerMinute: 20_000 };
      persistence.createProviderConnection(connection);
      const task = persistence.createTask('Retry token capacity');
      const runtime = new HandedWorkspaceRecordingRuntime();
      const execute = vi
        .spyOn(runtime, 'execute')
        .mockRejectedValue(new ProviderRateLimitedError('fixture rate limit', 60_000));
      const scheduler = new TeamExecutionScheduler(1, new ConnectionAdmissionController());
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'read',
        contextInheritancePolicy: 'none',
        writeCapable: false,
        modelSelection: LOCAL_PROVIDER_TEST_SELECTION,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'read',
        doneCriteria: ['read'],
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'waiting_rate_limit',
      );
      const attempts = persistence.listTeamAttempts(submission.executionId);
      expect(attempts).toHaveLength(1);
      const updated = persistence.lowerProviderConnectionRateLimits(connection.id, {
        tokensPerMinute: 19_999,
      });
      coordinator.refreshConnectionAdmission(updated);
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'waiting_resume',
      );
      expect(persistence.listTeamAttempts(submission.executionId)).toEqual(attempts);
      expect(execute).toHaveBeenCalledOnce();
      expect(scheduler.snapshot().queuedExecutionIds).not.toContain(submission.executionId);
      persistence.close();
    });

    it('runs a direct message to a write-capable CLI Worker read-only over the Task Workspace (issue #570)', async () => {
      const persistence = createPersistence();
      persistence.createProviderConnection(localProviderTestConnection());
      const task = persistence.createTask('CLI direct message');
      const { workspace } = configureGitWorkspace(persistence, task.id);
      const cli = new HandedWorkspaceRecordingRuntime();
      const coordinator = new TeamCoordinator(persistence, cli);
      const cliWorker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'CLI reader',
        objective: 'read the Workspace',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const taskRoots = persistence
        .getEffectiveWorkspaceSet(task.id)
        .roots.map(({ rootId, path, role }) => ({ rootId, path, role }));

      const cliReply = await coordinator.sendToWorker({
        taskId: task.id,
        targetAgentId: cliWorker.id,
        content: 'README.mdを読んで内容を報告してください',
      });
      // The CLI Worker is handed the same: read-only, on the same roots.
      expect(cli.handed).toEqual([
        expect.objectContaining({
          workerId: cliWorker.id,
          writeCapable: false,
          accessMode: 'read-only',
          workspacePath: undefined,
          workspaceSet: expect.objectContaining({
            roots: taskRoots.map((root) => expect.objectContaining(root)),
          }),
        }),
      ]);
      expect(cliReply.state).toBe('delivered');
      const snapshot = persistence.getTeamSnapshot(cliWorker.teamId);
      // Each Worker finished its read, and keeps the capability it was hired with.
      for (const worker of [cliWorker])
        expect(snapshot.agents.find(({ id }) => id === worker.id)).toMatchObject({
          state: 'done',
          writeCapable: true,
        });
      for (const reply of [cliReply])
        expect(snapshot.deliveries.find(({ messageId }) => messageId === reply.id)?.state).toBe(
          'acked',
        );
      expect(
        spawnSync('git', ['-C', workspace, 'status', '--porcelain'], { encoding: 'utf8' }).stdout,
      ).toBe('');
      persistence.close();
    });

    it.each(['worker', 'all', 'worker-queued', 'all-queued'])(
      'settles %s stop while a direct Worker sends a late Team message',
      async (mode) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Stop callback');
        let enter!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let abandon!: () => void;
        const cleanup = new Promise<void>((resolve) => {
          abandon = resolve;
        });
        let executionSettled!: () => void;
        const settled = new Promise<void>((resolve) => {
          executionSettled = resolve;
        });
        const runtime: TeamWorkerRuntime = {
          start: async () => ({ pid: null }),
          stop: async () => {
            release();
            await Promise.race([settled, cleanup]);
          },
          execute: async (input) => {
            enter();
            await gate;
            const leader = persistence
              .getTeamSnapshot(input.worker.teamId!)
              .agents.find(({ kind }) => kind === 'leader')!;
            try {
              await coordinator.sendAgentMessageAs(task.id, input.worker.id, leader.id, 'fixture');
              throw new Error('fixture canceled');
            } finally {
              executionSettled();
            }
          },
        };
        const coordinator = new TeamCoordinator(persistence, runtime);
        const worker = await coordinator.hireWorker({
          taskId: task.id,
          role: 'reader',
          objective: 'read',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
        const sending = coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'fixture',
        });
        const sent = sending.catch(() => undefined);
        await entered;
        const stopping = mode.startsWith('worker')
          ? coordinator.stopWorker(task.id, worker.id)
          : coordinator.stopAll(task.id);
        if (mode.endsWith('-queued')) release();
        let completed = false;
        const stopped = stopping.finally(() => {
          completed = true;
        });
        try {
          await new Promise((resolve) => setTimeout(resolve, 150));
          expect(completed).toBe(true);
        } finally {
          abandon();
          await stopped;
          await sent;
          expect(
            persistence
              .getTeamSnapshot(worker.teamId)
              .messages.filter(
                ({ sourceAgentId, content }) =>
                  sourceAgentId === worker.id && content === 'fixture',
              ),
          ).toHaveLength(0);
          persistence.close();
        }
      },
    );
    it('lets a directly dispatched Worker await repeated same-Task Team messages before completing', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Direct callback');
      const deterministic = new DeterministicTeamWorkerRuntime();
      const order: string[] = [];
      const stop = vi.fn(async () => undefined);
      const runtime: TeamWorkerRuntime = {
        start: async () => ({ pid: null }),
        stop,
        execute: async (input) => {
          const leader = persistence
            .getTeamSnapshot(input.worker.teamId!)
            .agents.find(({ kind }) => kind === 'leader')!;
          for (let index = 0; index < 2; index++) {
            order.push('send');
            await coordinator.sendAgentMessageAs(
              task.id,
              input.worker.id,
              leader.id,
              `fixture ${index}`,
            );
            order.push('returned');
          }
          order.push('complete');
          return deterministic.execute(input);
        },
      };
      const coordinator = new TeamCoordinator(persistence, runtime, undefined, undefined, 100);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'read',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      try {
        const reply = await coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'fixture',
        });
        expect(reply.state).toBe('delivered');
        expect(order).toEqual(['send', 'returned', 'send', 'returned', 'complete']);
        expect(stop).not.toHaveBeenCalled();
      } finally {
        persistence.close();
      }
    });

    it.each(['worker', 'all', 'unconfirmed', 'rejected', 'still-running'])(
      'keeps late direct completion canceled after %s stop',
      async (mode) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Direct cancellation');
        const deterministic = new DeterministicTeamWorkerRuntime();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered = false;
        let unsettled = mode === 'still-running';
        const stop = vi.fn(async () => undefined);
        if (mode === 'unconfirmed')
          stop.mockRejectedValueOnce(new Error('runtime exit unconfirmed'));
        const runtime: TeamWorkerRuntime = {
          start: async () => ({ pid: null }),
          stop,
          hasUnsettledTurn: () => unsettled,
          execute: async (input) => {
            entered = true;
            await gate;
            if (mode === 'rejected') throw new Error('fixture runtime canceled');
            input.onEvent?.({
              type: 'activity',
              phase: 'executing',
              label: 'late stage',
              at: new Date().toISOString(),
            });
            return deterministic.execute(input);
          },
        };
        const coordinator = new TeamCoordinator(persistence, runtime);
        const worker = await coordinator.hireWorker({
          taskId: task.id,
          role: 'reader',
          objective: 'read',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
        const settleBudget = vi.spyOn(persistence, 'settleTeamBudget');
        const releaseBudget = vi.spyOn(persistence, 'releaseTeamBudget');
        const sending = coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'fixture',
        });
        const rejected = expect(sending).rejects.toThrow('canceled');
        try {
          await vi.waitFor(() => expect(entered).toBe(true));
          if (mode === 'all') await coordinator.stopAll(task.id);
          else if (mode === 'worker' || mode === 'rejected')
            await coordinator.stopWorker(task.id, worker.id);
          else
            await expect(coordinator.stopWorker(task.id, worker.id)).rejects.toThrow('unconfirmed');
          release();
          await rejected;
          if (mode === 'unconfirmed' || mode === 'still-running') {
            expect(coordinator.hasBusyWorkers(task.id)).toBe(true);
            expect(
              persistence.getTeamBudgetStatus(worker.teamId).some(({ reserved }) => reserved > 0),
            ).toBe(true);
            expect(releaseBudget).not.toHaveBeenCalled();
            unsettled = false;
            await coordinator.stopWorker(task.id, worker.id);
          }
          expect(
            persistence.getTeamSnapshot(worker.teamId).agents.find(({ id }) => id === worker.id),
          ).toMatchObject({ state: 'stopped', currentActivity: null });
          expect(
            persistence.getTeamBudgetStatus(worker.teamId).every(({ reserved }) => reserved === 0),
          ).toBe(true);
          expect(
            persistence
              .getTeamSnapshot(worker.teamId)
              .deliveries.filter(({ state }) => state === 'acked'),
          ).toHaveLength(0);
          expect(settleBudget).not.toHaveBeenCalled();
          expect(releaseBudget).toHaveBeenCalledTimes(1);
        } finally {
          release();
          persistence.close();
        }
      },
    );

    describe.each(['direct', 'scheduled'] as const)('%s execution budget ownership', (mode) => {
      it.each(['settle', 'after-settle'] as const)(
        'handles a %s failure without duplicate terminal budget writes',
        async (phase) => {
          const persistence = createPersistence();
          const task = persistence.createTask('Budget terminal failure');
          const coordinator = new TeamCoordinator(
            persistence,
            new DeterministicTeamWorkerRuntime(),
          );
          const worker = await coordinator.hireWorker({
            taskId: task.id,
            role: 'reader',
            objective: 'read',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          });
          const reserve = vi.spyOn(persistence, 'reserveTeamBudget');
          const settle = vi.spyOn(persistence, 'settleTeamBudget');
          const release = vi.spyOn(persistence, 'releaseTeamBudget');
          const injected = new Error(`budget fixture ${phase}`);
          if (phase === 'settle')
            settle.mockImplementationOnce(() => {
              throw injected;
            });
          else
            vi.spyOn(persistence, 'completeTeamTaskWithReport').mockImplementationOnce(() => {
              throw injected;
            });
          try {
            if (mode === 'direct') {
              await expect(
                coordinator.sendToWorker({
                  taskId: task.id,
                  targetAgentId: worker.id,
                  content: 'read',
                }),
              ).rejects.toThrow(injected.message);
            } else {
              const execution = await coordinator.assignTask({
                taskId: task.id,
                targetAgentId: worker.id,
                content: 'read',
                doneCriteria: ['read'],
                accessMode: 'read-only',
              });
              await waitFor(
                () => persistence.getTeamExecution(execution.executionId).state === 'failed',
              );
            }
            // Scheduled read-only failures already get one safe-runtime retry. It owns a new
            // reservation set; the original acknowledged delivery then rejects redispatch.
            expect(reserve).toHaveBeenCalledTimes(mode === 'scheduled' ? 2 : 1);
            expect(settle).toHaveBeenCalledTimes(1);
            expect(release).toHaveBeenCalledTimes(
              (phase === 'settle' ? 1 : 0) + (mode === 'scheduled' ? 1 : 0),
            );
            const reservationSets = reserve.mock.results.map((result) => {
              if (result.type !== 'return') throw new Error('Expected successful reservation');
              return result.value.map(({ id }) => id);
            });
            const successfulTerminals = [settle, release].flatMap((operation) =>
              operation.mock.calls
                .filter((_, index) => operation.mock.results[index]?.type === 'return')
                .map(([input]) => [...input.reservationIds]),
            );
            for (const ids of reservationSets) {
              expect(
                successfulTerminals.filter((terminal) => terminal.some((id) => ids.includes(id))),
              ).toEqual([ids]);
            }
            expect(new Set(reserve.mock.calls.map(([input]) => input.purpose)).size).toBe(1);
            const allIds = reservationSets.flat();
            expect(new Set(allIds).size).toBe((mode === 'scheduled' ? 2 : 1) * 8);
            const status = persistence.getTeamBudgetStatus(worker.teamId);
            expect(status.every(({ reserved }) => reserved === 0)).toBe(true);
            expect(status.some(({ committed }) => committed > 0)).toBe(phase === 'after-settle');
            expect(coordinator.hasBusyWorkers(task.id)).toBe(false);
          } finally {
            persistence.close();
          }
        },
      );
    });

    it.each([false, true])(
      'serializes concurrent direct calls and continues after failure=%s',
      async (failFirst) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Direct ordering');
        const deterministic = new DeterministicTeamWorkerRuntime();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const started: string[] = [];
        const runtime: TeamWorkerRuntime = {
          start: async () => ({ pid: null }),
          stop: vi.fn(async () => undefined),
          execute: async (input) => {
            started.push(input.content);
            if (input.content === 'first') {
              await gate;
              if (failFirst) throw new Error('fixture failure');
            }
            const leader = persistence
              .getTeamSnapshot(input.worker.teamId!)
              .agents.find(({ kind }) => kind === 'leader')!;
            await coordinator.sendAgentMessageAs(
              task.id,
              input.worker.id,
              leader.id,
              'fixture callback',
            );
            return deterministic.execute(input);
          },
        };
        const coordinator = new TeamCoordinator(persistence, runtime);
        const workers = [];
        for (const role of ['first', 'second'])
          workers.push(
            await coordinator.hireWorker({
              taskId: task.id,
              role,
              objective: 'read',
              contextInheritancePolicy: 'none',
              writeCapable: false,
            }),
          );
        const first = coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: workers[0]!.id,
          content: 'first',
        });
        const firstResult = failFirst
          ? expect(first).rejects.toThrow('fixture failure')
          : expect(first).resolves.toMatchObject({ state: 'delivered' });
        const second = coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: workers[1]!.id,
          content: 'second',
        });
        try {
          await vi.waitFor(() => expect(started).toEqual(['first']));
          await expect(
            coordinator.assignTask({
              taskId: task.id,
              targetAgentId: workers[0]!.id,
              content: 'overlap',
              doneCriteria: ['fixture'],
            }),
          ).rejects.toThrow();
          release();
          await firstResult;
          await expect(second).resolves.toMatchObject({ state: 'delivered' });
          expect(started).toEqual(['first', 'second']);
          expect(
            persistence
              .getTeamBudgetStatus(workers[0]!.teamId)
              .every(({ reserved }) => reserved === 0),
          ).toBe(true);
        } finally {
          release();
          persistence.close();
        }
      },
    );

    it.each(['heartbeat_timeout', 'idle_timeout', 'hard_timeout'] as const)(
      'releases a direct Worker after a %s deadline (issue #1587)',
      async (code) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Direct timeout');
        const runtime: TeamWorkerRuntime = {
          start: async () => ({ pid: null }),
          stop: vi.fn(async () => undefined),
          execute: async () => {
            throw new WorkerRuntimeControlError(code, 'deadline after the runtime stopped');
          },
        };
        const coordinator = new TeamCoordinator(persistence, runtime);
        try {
          const worker = await coordinator.hireWorker({
            taskId: task.id,
            role: 'reader',
            objective: 'read',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          });
          await expect(
            coordinator.sendToWorker({
              taskId: task.id,
              targetAgentId: worker.id,
              content: 'read',
            }),
          ).rejects.toMatchObject({ code });
          const agent = persistence
            .getTeamSnapshot(worker.teamId!)
            .agents.find(({ id }) => id === worker.id)!;
          expect(agent.state).toBe('failed');
          expect(coordinator.hasBusyWorkers(task.id)).toBe(false);
          expect(
            persistence.getTeamBudgetStatus(worker.teamId!).every(({ reserved }) => reserved === 0),
          ).toBe(true);
        } finally {
          persistence.close();
        }
      },
    );

    it.each(['worker', 'all'] as const)(
      'releases a timed-out direct Worker on its exit after an unconfirmed stop (%s)',
      async (mode) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Direct timeout, stopped while exiting');
        let running = true;
        const runtime: TeamWorkerRuntime = {
          start: async () => ({ pid: null }),
          stop: vi.fn(async () => undefined),
          execute: async () => {
            throw new WorkerRuntimeControlError(
              'idle_timeout',
              'deadline after the runtime stopped',
            );
          },
          hasUnsettledTurn: () => running,
        };
        const coordinator = new TeamCoordinator(persistence, runtime);
        try {
          const worker = await coordinator.hireWorker({
            taskId: task.id,
            role: 'reader',
            objective: 'read',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          });
          const agent = () =>
            persistence.getTeamSnapshot(worker.teamId!).agents.find(({ id }) => id === worker.id)!;
          const released = () =>
            persistence.getTeamBudgetStatus(worker.teamId!).every(({ reserved }) => reserved === 0);
          await expect(
            coordinator.sendToWorker({
              taskId: task.id,
              targetAgentId: worker.id,
              content: 'read',
            }),
          ).rejects.toMatchObject({ code: 'idle_timeout' });
          await expect(
            mode === 'all'
              ? coordinator.stopAll(task.id)
              : coordinator.stopWorker(task.id, worker.id),
          ).rejects.toThrow('unconfirmed');
          await coordinator.settleExitedDirectMessages(task.id);
          expect(agent().state).toBe('busy');
          expect(released()).toBe(false);

          running = false;
          await coordinator.settleExitedDirectMessages(task.id);
          expect(agent()).toMatchObject({ state: 'stopped', currentActivity: null });
          expect(released()).toBe(true);
          expect(coordinator.hasBusyWorkers(task.id)).toBe(false);
        } finally {
          persistence.close();
        }
      },
    );

    it('holds a timed-out direct Worker until its process exit is confirmed', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Direct timeout, exit pending');
      let running = true;
      const runtime: TeamWorkerRuntime = {
        start: async () => ({ pid: null }),
        stop: vi.fn(async () => undefined),
        execute: async () => {
          throw new WorkerRuntimeControlError('idle_timeout', 'deadline after the runtime stopped');
        },
        hasUnsettledTurn: () => running,
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      try {
        const worker = await coordinator.hireWorker({
          taskId: task.id,
          role: 'reader',
          objective: 'read',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
        const state = () =>
          persistence.getTeamSnapshot(worker.teamId!).agents.find(({ id }) => id === worker.id)!
            .state;
        const released = () =>
          persistence.getTeamBudgetStatus(worker.teamId!).every(({ reserved }) => reserved === 0);
        await expect(
          coordinator.sendToWorker({ taskId: task.id, targetAgentId: worker.id, content: 'read' }),
        ).rejects.toMatchObject({ code: 'idle_timeout' });
        expect(state()).toBe('busy');
        expect(released()).toBe(false);

        await coordinator.settleExitedDirectMessages(task.id);
        expect(state()).toBe('busy');

        running = false;
        await coordinator.settleExitedDirectMessages(task.id);
        expect(state()).toBe('failed');
        expect(released()).toBe(true);
        expect(coordinator.hasBusyWorkers(task.id)).toBe(false);
      } finally {
        persistence.close();
      }
    });

    it('refuses direct dispatch while the ready Worker owns an unfinished durable execution', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Durable ownership');
      const runtime = new DeterministicTeamWorkerRuntime();
      const execute = vi.spyOn(runtime, 'execute');
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'read',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const snapshot = persistence.getTeamSnapshot(worker.teamId);
      persistence.createTeamExecution({
        teamId: worker.teamId,
        assigneeAgentId: worker.id,
        createdByAgentId: snapshot.agents.find(({ kind }) => kind === 'leader')!.id,
        instruction: 'parked work',
        accessMode: 'read-only',
        now: new Date().toISOString(),
      });
      try {
        await expect(
          coordinator.sendToWorker({
            taskId: task.id,
            targetAgentId: worker.id,
            content: 'overlap',
          }),
        ).rejects.toThrow('unfinished execution ownership');
        expect(execute).not.toHaveBeenCalled();
        expect(persistence.getTeamSnapshot(worker.teamId).messages).toHaveLength(
          snapshot.messages.length,
        );
      } finally {
        persistence.close();
      }
    });

    it('refuses a direct message whose Task Workspace fails verification before recording anything (issue #570)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Unverified direct message');
      configureGitWorkspace(persistence, task.id);
      const runtime = new HandedWorkspaceRecordingRuntime();
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => {
          throw new Error('Turn Workspace root identity changed');
        },
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'read the Workspace',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const before = persistence.getTeamSnapshot(worker.teamId);
      const budgets = persistence.getTeamBudgetStatus(worker.teamId);

      await expect(
        coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'README.mdを読んで内容を報告してください',
        }),
      ).rejects.toThrow('Turn Workspace root identity changed');

      const after = persistence.getTeamSnapshot(worker.teamId);
      expect(runtime.handed).toEqual([]);
      expect(after.messages).toEqual(before.messages);
      expect(after.deliveries).toEqual(before.deliveries);
      expect(after.agents.find(({ id }) => id === worker.id)?.state).toBe('ready');
      expect(persistence.getTeamBudgetStatus(worker.teamId)).toEqual(budgets);
      persistence.close();
    });

    it.each(['CLI'] as const)(
      'keeps the file a %s Worker committed in the report of a run whose runtime then threw (issue #575)',
      async (kind) => {
        const persistence = createPersistence();
        persistence.createProviderConnection(localProviderTestConnection());
        const task = persistence.createTask(`${kind} write then runtime failure`);
        const { workspace, manager } = configureGitWorkspace(persistence, task.id);
        const runtimeFailure = new Error('the runtime failed after the write committed');
        // A CLI Worker's committed write reaches Main as the fileChange its runtime sends
        // (recordManagedToolResult); the runtime then fails.
        const cli = new (class extends TestWorkerRuntime {
          override async execute(
            input: Parameters<TeamWorkerRuntime['execute']>[0],
          ): Promise<WorkerRuntimeResult> {
            writeFileSync(join(input.workspacePath!, 'managed-output.txt'), 'written\n');
            input.onEvent?.({
              type: 'fileChange',
              changes: [{ path: 'managed-output.txt', kind: 'add' }],
            });
            throw runtimeFailure;
          }
        })();
        const complete = vi.spyOn(persistence, 'completeTeamTaskWithReport');
        const coordinator = coordinatorWithWorktrees(persistence, cli, manager);
        const writer = await coordinator.hireWorker({
          taskId: task.id,
          role: `${kind} writer`,
          objective: 'write in isolation',
          contextInheritancePolicy: 'none',
          writeCapable: true,
        });

        const submission = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: writer.id,
          content: 'managed-output.txtを作ってください',
          doneCriteria: ['managed-output.txt exists'],
          accessMode: 'workspace-write',
        });
        await waitFor(
          () =>
            persistence.getTeamExecution(submission.executionId).state === 'failed' &&
            persistence.getTeamExecutionIsolation(submission.executionId)?.phase === 'quarantined',
          30_000,
        );

        // A write Worker's failed run is not requeued; its report lists the committed file.
        expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
          { state: 'failed', terminalReason: 'runtime_failure' },
        ]);
        const reports = complete.mock.calls
          .map(([input]) => input)
          .filter(({ agentId }) => agentId === writer.id);
        expect(reports).toHaveLength(1);
        expect(reports[0]!.report).toMatchObject({
          status: 'failed',
          summary: runtimeFailure.message,
          changedFiles: ['managed-output.txt'],
        });
        expect(existsSync(join(workspace, 'managed-output.txt'))).toBe(false);
        persistence.close();
      },
      60_000,
    );

    it('runs an explicitly workspace-write standalone assignment inside isolation', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Standalone writable execution');
      const runtime = new WorktreeWritingRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write one bounded change',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write the output',
        doneCriteria: ['worker-output.txt is integrated'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
        15_000,
      );
      await waitFor(
        () =>
          persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]?.state ===
          'cleaned',
        // Cleanup reads the worktree for submodules and locks before it deletes (issue #544).
        15_000,
      );
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      // Outside a Mission the commit names the Worker and its task, not `Mission  step 1` (issue #829).
      expect(
        spawnSync('git', ['-C', workspace, 'log', '-1', '--pretty=%B'], { encoding: 'utf8' })
          .stdout,
      ).toBe('Sprint Coder Team writer: write the output repository 1\n\n');
      expect(persistence.getTeamExecutionIsolation(submission.executionId)).toMatchObject({
        phase: 'completed',
        repositories: [{ state: 'cleaned' }],
      });
      expect(persistence.getTeamMissionWorktree(submission.executionId)).toBeNull();
      persistence.close();
    }, 40_000);

    it('verifies Worker Edit Sagas while the isolated worktree still exists, before integration', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Standalone writable execution');
      const runtime = new WorktreeWritingRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write one bounded change',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const observed: {
        executionId: string;
        phase: string;
        repositoryStates: string[];
        worktreeExists: boolean;
      }[] = [];
      const original = persistence.verifyTeamExecutionIsolationEditSagaPostImages.bind(persistence);
      vi.spyOn(persistence, 'verifyTeamExecutionIsolationEditSagaPostImages').mockImplementation(
        (input) => {
          const isolation = persistence.getTeamExecutionIsolation(input.executionId);
          const isolatedPath = isolation?.roots[0]?.isolatedPath;
          if (isolation === null || isolatedPath === undefined)
            throw new Error('isolation root missing during verification');
          observed.push({
            executionId: input.executionId,
            phase: isolation.phase,
            repositoryStates: isolation.repositories.map(({ state }) => state),
            worktreeExists: existsSync(isolatedPath),
          });
          return original(input);
        },
      );

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write the output',
        doneCriteria: ['worker-output.txt is integrated'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
        15_000,
      );
      await waitFor(
        () =>
          persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]?.state ===
          'cleaned',
        // Cleanup reads the worktree for submodules and locks before it deletes (issue #544).
        15_000,
      );
      expect(observed).toEqual([
        {
          executionId: submission.executionId,
          phase: 'finalizing',
          repositoryStates: ['ready'],
          worktreeExists: true,
        },
      ]);
      expect(persistence.getTeamExecutionIsolation(submission.executionId)).toMatchObject({
        phase: 'completed',
        repositories: [{ state: 'cleaned' }],
      });
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      persistence.close();
    }, 40_000);

    it('integrates a Worker isolation even when its Edit Sagas are left unverified', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Standalone writable execution');
      const runtime = new WorktreeWritingRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const diagnostics: TeamDiagnosticEvent[] = [];
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        manager,
        undefined,
        (event) => diagnostics.push(event),
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write one bounded change',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      vi.spyOn(persistence, 'verifyTeamExecutionIsolationEditSagaPostImages').mockReturnValue([
        'verification:unverified-fixture',
      ]);

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write the output',
        doneCriteria: ['worker-output.txt is integrated'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
        15_000,
      );
      await waitFor(
        () =>
          persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]?.state ===
          'cleaned',
        // Cleanup reads the worktree for submodules and locks before it deletes (issue #544).
        15_000,
      );
      expect(persistence.getTeamExecution(submission.executionId).state).toBe('completed');
      expect(persistence.getTeamExecutionIsolation(submission.executionId)).toMatchObject({
        phase: 'completed',
        repositories: [{ state: 'cleaned' }],
      });
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      expect(diagnostics.filter(({ event }) => event.startsWith('team.isolation.'))).toEqual([
        {
          event: 'team.isolation.sagas_unverified',
          taskId: task.id,
          teamId: persistence.getTeamExecution(submission.executionId).teamId,
          missionId: expect.any(String),
          workerId: writer.id,
          status: 'unverified',
          result: '1',
        },
      ]);
      persistence.close();
    }, 40_000);

    it('integrates a Worker isolation when verifying its Edit Sagas throws', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Standalone writable execution');
      const runtime = new WorktreeWritingRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const diagnostics: TeamDiagnosticEvent[] = [];
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        manager,
        undefined,
        (event) => diagnostics.push(event),
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write one bounded change',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const verify = vi
        .spyOn(persistence, 'verifyTeamExecutionIsolationEditSagaPostImages')
        .mockImplementation(() => {
          throw new Error('verification observer failed');
        });

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write the output',
        doneCriteria: ['worker-output.txt is integrated'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
        15_000,
      );
      await waitFor(
        () =>
          persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]?.state ===
          'cleaned',
        // Cleanup reads the worktree for submodules and locks before it deletes (issue #544).
        15_000,
      );
      expect(verify).toHaveBeenCalledTimes(1);
      expect(persistence.getTeamExecutionIsolation(submission.executionId)).toMatchObject({
        phase: 'completed',
        resumeKind: null,
        repositories: [{ state: 'cleaned' }],
      });
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      const isolationEvents = diagnostics.filter(({ event }) =>
        event.startsWith('team.isolation.'),
      );
      expect(isolationEvents).toEqual([
        expect.objectContaining({
          event: 'team.isolation.verification_failed',
          workerId: writer.id,
          status: 'unverified',
          result: 'Error',
        }),
      ]);
      expect(JSON.stringify(isolationEvents)).not.toContain('verification observer failed');
      persistence.close();
    }, 40_000);

    it('restarts a steered writable execution without quarantining its reusable isolation', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Steered isolation');
      const runtime = new InterruptibleWorkerRuntime();
      // Only the steered Turn writes. The restarted Turn writes nothing and relies on the file the
      // steered one left in the reused isolation, which Main must count as written (issue #550).
      const execute = runtime.execute.bind(runtime);
      vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
        if (runtime.contents.length === 0 && input.workspacePath)
          writeFileSync(join(input.workspacePath, 'steered.txt'), 'first\n');
        return execute(input);
      });
      const { manager, workspace } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'complete',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'first',
        doneCriteria: ['runtime completes'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => runtime.contents.length === 1, 15_000);
      await coordinator.steerExecution(task.id, submission.executionId, 'revised');
      await waitFor(
        () =>
          runtime.contents.length === 2 ||
          persistence.getTeamExecution(submission.executionId).state === 'failed',
        15_000,
      );
      expect(runtime.contents).toHaveLength(2);
      expect(persistence.getTeamExecutionIsolation(submission.executionId)?.phase).toBe('running');
      runtime.complete(writer.id);
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
        15000,
      );
      await waitFor(
        () =>
          persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]?.state ===
          'cleaned',
        // Cleanup reads the worktree for submodules and locks before it deletes (issue #544).
        15_000,
      );
      expect(readFileSync(join(workspace, 'steered.txt'), 'utf8')).toBe('first\n');
      persistence.close();
    }, 70_000);

    it('retries a rate-limited writable execution within its existing isolation', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Retry isolation');
      class RateLimitedWriter extends WorktreeWritingRuntime {
        calls = 0;
        override async execute(input: Parameters<WorktreeWritingRuntime['execute']>[0]) {
          this.calls += 1;
          if (this.calls === 1) throw new ProviderRateLimitedError('fixture rate limit', 0);
          return super.execute(input);
        }
      }
      const runtime = new RateLimitedWriter();
      const { manager, workspace } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'complete',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write',
        doneCriteria: ['done'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () =>
          ['completed', 'failed'].includes(
            persistence.getTeamExecution(submission.executionId).state,
          ),
        15000,
      );
      expect(persistence.getTeamExecution(submission.executionId).state).toBe('completed');
      expect(runtime.calls).toBe(2);
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      await waitFor(
        () =>
          persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]?.state ===
          'cleaned',
        // Cleanup reads the worktree for submodules and locks before it deletes (issue #544).
        15_000,
      );
      persistence.close();
    }, 40_000);

    it('rejects a late interruption instead of hanging while integration is finishing', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Late interruption');
      const { manager } = configureGitWorkspace(persistence, task.id);
      const scheduler = new PausedIntegrationScheduler();
      const coordinator = coordinatorWithWorktrees(
        persistence,
        new WorktreeWritingRuntime(),
        manager,
        scheduler,
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'complete',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write',
        doneCriteria: ['done'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => scheduler.jobs.length === 1, 15_000);
      let failure = '';
      void coordinator.cancelExecution(task.id, submission.executionId).catch((error: Error) => {
        failure = error.message;
      });
      await vi.waitFor(() => expect(failure).toContain('finalizing'), { timeout: 250 });
      persistence.close();
    });

    it('exposes standalone integration-only resume without rerunning the Worker', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Standalone integration resume');
      const runtime = new WorktreeWritingRuntime();
      const { workspace, worktreesRoot } = configureGitWorkspace(persistence, task.id);
      const manager = new FailRepositoryOnceManager({ worktreesRoot }, 1);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write once and resume integration',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: `write the output once\nusing password=hunter2-correct-horse ${'and more detail '.repeat(10)}`,
        doneCriteria: ['worker-output.txt is integrated'],
        accessMode: 'workspace-write',
      });

      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'waiting_resume',
        15_000,
      );
      expect(persistence.getTeamExecutionIsolation(submission.executionId)).toMatchObject({
        phase: 'waiting_resume',
        resumeKind: 'integration',
      });
      expect(runtime.workspacePaths).toHaveLength(1);
      expect(persistence.listTeamAttempts(submission.executionId)).toHaveLength(1);

      const reserveBudget = vi.spyOn(persistence, 'reserveTeamBudget');
      await coordinator.resumeExecutionIntegration(task.id, submission.executionId);
      expect(reserveBudget).not.toHaveBeenCalled();
      expect(persistence.getTeamExecution(submission.executionId).state).toBe('completed');
      expect(runtime.workspacePaths).toHaveLength(1);
      expect(persistence.listTeamAttempts(submission.executionId)).toHaveLength(1);
      expect(persistence.getTeamExecutionIsolationCompletion(submission.executionId)).toBeNull();
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      // The resumed integration commit also names the task: one redacted, bounded line (issue #829).
      expect(
        spawnSync('git', ['-C', workspace, 'log', '-1', '--pretty=%B'], { encoding: 'utf8' })
          .stdout,
      ).toBe(
        'Sprint Coder Team writer: write the output once using password=[REDACTED] and more detail and mor… repository 1\n\n',
      );
      persistence.close();
    });

    it('restores a saved waiting integration after restart without rerunning the Worker', async () => {
      const databaseDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-integration-restart-'));
      cleanup.push(databaseDirectory);
      const databasePath = join(databaseDirectory, 'test.sqlite3');
      let persistence = new SqlitePersistenceClient(databasePath);
      const task = persistence.createTask('Waiting integration restart recovery');
      const runtime = new WorktreeWritingRuntime();
      const { workspace, worktreesRoot, manager } = configureGitWorkspace(persistence, task.id);
      const pausedScheduler = new PausedIntegrationScheduler();
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager, pausedScheduler);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'restart writer',
        objective: 'finish before restart',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write before restart',
        doneCriteria: ['saved result is integrated after restart'],
        accessMode: 'workspace-write',
      });

      await waitFor(
        () =>
          pausedScheduler.jobs.length === 1 &&
          persistence.getTeamExecutionIsolation(submission.executionId)?.phase ===
            'waiting_integration',
        15_000,
      );
      expect(
        persistence.getTeamExecutionIsolationCompletion(submission.executionId),
      ).not.toBeNull();
      expect(persistence.getTeamExecution(submission.executionId).state).toBe('running');
      expect(runtime.workspacePaths).toHaveLength(1);
      persistence.close();

      persistence = new SqlitePersistenceClient(databasePath);
      persistence.initializeMutationRecovery('integration-restart', '2026-08-08T10:00:00.000Z');
      expect(persistence.getTeamExecution(submission.executionId).state).toBe('waiting_resume');
      expect(persistence.getTeamExecutionIsolation(submission.executionId)?.phase).toBe(
        'waiting_integration',
      );
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { state: 'running', ordinal: 1 },
      ]);
      const resumedCoordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        new WorkerWorktreeManager({ worktreesRoot }),
      );
      const reserveBudget = vi.spyOn(persistence, 'reserveTeamBudget');
      resumedCoordinator.recoverOnStartup();

      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
        15_000,
      );
      expect(runtime.workspacePaths).toHaveLength(1);
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { state: 'completed', ordinal: 1 },
      ]);
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      expect(spawnSync('git', ['-C', workspace, 'status', '--porcelain']).stdout.toString()).toBe(
        '',
      );
      await waitFor(
        () => persistence.getTeamExecutionIsolationCompletion(submission.executionId) === null,
        15_000,
      );
      expect(persistence.getTeamExecutionIsolationCompletion(submission.executionId)).toBeNull();
      expect(reserveBudget).not.toHaveBeenCalled();
      persistence.close();
    }, 55_000);

    it('reclaims a clean integrated app-owned worktree after restart', async () => {
      const databaseDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-cleanup-restart-'));
      cleanup.push(databaseDirectory);
      const databasePath = join(databaseDirectory, 'test.sqlite3');
      let persistence = new SqlitePersistenceClient(databasePath);
      const task = persistence.createTask('Integrated cleanup restart recovery');
      const runtime = new WorktreeWritingRuntime();
      const { worktreesRoot } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        new PausedCleanupManager({ worktreesRoot }),
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'cleanup writer',
        objective: 'leave an integrated worktree for restart',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write before cleanup restart',
        doneCriteria: ['integrated output is retained'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecutionIsolation(submission.executionId)?.phase === 'completed',
        15_000,
      );
      const worktreePath = persistence.getTeamExecutionIsolation(submission.executionId)!
        .repositories[0]!.worktreePath;
      expect(existsSync(worktreePath)).toBe(true);
      expect(
        persistence.getTeamExecutionIsolationCompletion(submission.executionId),
      ).not.toBeNull();
      persistence.close();

      persistence = new SqlitePersistenceClient(databasePath);
      persistence.initializeMutationRecovery('cleanup-restart', '2026-08-08T10:00:00.000Z');
      coordinatorWithWorktrees(
        persistence,
        runtime,
        new WorkerWorktreeManager({ worktreesRoot }),
      ).recoverOnStartup();
      await waitFor(
        () =>
          !existsSync(worktreePath) &&
          persistence
            .getTeamExecutionIsolation(submission.executionId)
            ?.repositories.every(({ state }) => state === 'cleaned') === true,
        15_000,
      );
      expect(persistence.getTeamExecutionIsolation(submission.executionId)).toMatchObject({
        phase: 'completed',
        repositories: [{ state: 'cleaned' }],
      });
      expect(persistence.getTeamExecutionIsolationCompletion(submission.executionId)).toBeNull();
      persistence.close();
    }, 40_000);

    it('keeps a dirty integrated worktree as restart evidence', async () => {
      const databaseDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-dirty-restart-'));
      cleanup.push(databaseDirectory);
      const databasePath = join(databaseDirectory, 'test.sqlite3');
      let persistence = new SqlitePersistenceClient(databasePath);
      const task = persistence.createTask('Dirty cleanup restart evidence');
      const runtime = new WorktreeWritingRuntime();
      const { worktreesRoot } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        new PausedCleanupManager({ worktreesRoot }),
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'evidence writer',
        objective: 'retain dirty evidence',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write before dirty restart',
        doneCriteria: ['dirty evidence remains'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecutionIsolation(submission.executionId)?.phase === 'completed',
        15_000,
      );
      const worktreePath = persistence.getTeamExecutionIsolation(submission.executionId)!
        .repositories[0]!.worktreePath;
      writeFileSync(join(worktreePath, 'post-integration-evidence.txt'), 'do not delete\n');
      persistence.close();

      persistence = new SqlitePersistenceClient(databasePath);
      persistence.initializeMutationRecovery('dirty-restart', '2026-08-08T10:00:00.000Z');
      coordinatorWithWorktrees(
        persistence,
        runtime,
        new WorkerWorktreeManager({ worktreesRoot }),
      ).recoverOnStartup();
      await waitFor(
        () =>
          persistence.getTeamExecutionIsolation(submission.executionId)?.phase === 'quarantined',
        15_000,
      );
      expect(existsSync(worktreePath)).toBe(true);
      expect(readFileSync(join(worktreePath, 'post-integration-evidence.txt'), 'utf8')).toBe(
        'do not delete\n',
      );
      // The kept worktree stays integrated and says why in words, not as a validation error
      // (issue #569).
      const kept = persistence.getTeamExecutionIsolation(submission.executionId)!;
      expect(kept.repositories).toMatchObject([
        { state: 'quarantined', integratedHead: expect.stringMatching(/^[0-9a-f]{40,64}$/) },
      ]);
      expect(kept.reason).toContain('統合したworktreeを片付けられませんでした');
      expect(kept.reason).not.toMatch(/Isolation repositories|Completed isolation|"code"/);
      persistence.close();
    }, 40_000);

    it('keeps an integrated worktree deleted by hand while its submodule store holds a Worker commit, and lists it for a discard (issue #580)', async () => {
      const databaseDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-gone-submodule-'));
      cleanup.push(databaseDirectory);
      const databasePath = join(databaseDirectory, 'test.sqlite3');
      let persistence = new SqlitePersistenceClient(databasePath);
      const task = persistence.createTask('Missing worktree with a submodule store');
      const runtime = new WorktreeWritingRuntime();
      const { workspace, worktreesRoot } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        new PausedCleanupManager({ worktreesRoot }),
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'submodule writer',
        objective: 'leave a submodule commit in the worktree',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const { executionId } = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write before the folder is deleted',
        doneCriteria: ['output integrated'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecutionIsolation(executionId)?.phase === 'completed',
        15_000,
      );
      const worktreePath =
        persistence.getTeamExecutionIsolation(executionId)!.repositories[0]!.worktreePath;
      // A commit inside a submodule lives only in the worktree's own submodule store.
      const git = (...args: string[]) =>
        spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
          encoding: 'utf8',
        });
      const source = mkdtempSync(join(tmpdir(), 'sprint-coder-team-submodule-source-'));
      cleanup.push(source);
      const sub = join(worktreePath, 'sub');
      for (const args of [
        ['init', '-q', source],
        ['-C', source, 'commit', '-q', '--allow-empty', '-m', 'source'],
        [
          '-C',
          worktreePath,
          '-c',
          'protocol.file.allow=always',
          '-c',
          'core.autocrlf=false',
          'submodule',
          'add',
          '-q',
          source,
          'sub',
        ],
        ['-C', sub, 'commit', '-q', '--allow-empty', '-m', 'worker commit in submodule'],
      ])
        expect(git(...args).status).toBe(0);
      const workerCommit = git('-C', sub, 'rev-parse', 'HEAD').stdout.trim();
      const store = resolve(
        worktreePath,
        git('-C', worktreePath, 'rev-parse', '--git-path', 'modules').stdout.trim(),
      );
      // The store's configured work tree is in the deleted folder, so Git is handed one that exists.
      const storeHoldsWorkerCommit = () =>
        git(
          '--git-dir',
          join(store, 'sub'),
          '--work-tree',
          store,
          'cat-file',
          '-t',
          workerCommit,
        ).stdout.trim() === 'commit';
      // The user deletes the folder by hand before a later launch finishes the cleanup.
      rmSync(worktreePath, { recursive: true, force: true });
      expect(storeHoldsWorkerCommit()).toBe(true);
      persistence.close();

      persistence = new SqlitePersistenceClient(databasePath);
      persistence.initializeMutationRecovery('gone-submodule-restart', '2026-08-08T10:00:00.000Z');
      const recovered = coordinatorWithWorktrees(
        persistence,
        runtime,
        new WorkerWorktreeManager({ worktreesRoot }),
      );
      recovered.recoverOnStartup();
      await waitFor(
        () => persistence.getTeamExecutionIsolation(executionId)?.phase === 'quarantined',
        15_000,
      );
      // The cleanup keeps the registration and its store, and says why in words.
      const kept = persistence.getTeamExecutionIsolation(executionId)!;
      expect(kept.repositories).toMatchObject([
        { state: 'quarantined', integratedHead: gitHead(workspace) },
      ]);
      expect(kept.reason).toContain('統合したworktreeを片付けられませんでした');
      expect(storeHoldsWorkerCommit()).toBe(true);
      const registered = () =>
        git('-C', workspace, 'worktree', 'list', '--porcelain')
          .stdout.split(/\r?\n/)
          .filter((line) => line.startsWith('worktree ')).length;
      expect(registered()).toBe(2);
      // The list reports the submodule, so the discard confirmation gives its strong warning.
      await expect(recovered.listRetainedWorktrees(task.id)).resolves.toMatchObject({
        total: 1,
        worktrees: [
          {
            executionId,
            integration: 'confirmed',
            submodules: true,
            existsOnDisk: false,
            discardable: true,
          },
        ],
      });

      // A discard the user confirmed removes the registration, store and all.
      await expect(recovered.discardRetainedWorktree(task.id, executionId, 1)).resolves.toEqual({
        worktrees: [],
        total: 0,
        nextCursor: null,
      });
      expect(existsSync(store)).toBe(false);
      expect(registered()).toBe(1);
      expect(persistence.getTeamExecutionIsolation(executionId)).toMatchObject({
        phase: 'quarantined',
        repositories: [{ state: 'cleaned' }],
      });
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      persistence.close();
    }, 45_000);

    it.each([
      { failure: 'a file held open', code: 'EBUSY' },
      { failure: 'a removal error', code: 'EIO' },
    ] as const)(
      'keeps only the integrated worktree $failure keeps on disk and still cleans the other repository (issue #569)',
      async ({ code }) => {
        const persistence = createPersistence();
        const { taskId, worktreesRoot } = configureTwoRepositoryTask(
          persistence,
          `Integrated cleanup ${code}`,
        );
        const runtime = new FirstRepositoryNotingRuntime(persistence);
        let held = true;
        const delays: number[] = [];
        // Everything is real Git except that Windows refuses to delete README.md in repository 1's
        // worktree, as it does while Explorer, a terminal or an editor holds the file open.
        const manager = new WorkerWorktreeManager({
          worktreesRoot,
          platform: 'win32',
          delay: async (milliseconds) => void delays.push(milliseconds),
          treeRemovalFs: failingUnlinkFs(
            (path) =>
              held &&
              runtime.firstWorktree !== null &&
              basename(path) === 'README.md' &&
              basename(dirname(path)) === basename(runtime.firstWorktree),
            code,
          ),
        });
        const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
        const writer = await coordinator.hireWorker({
          taskId,
          role: 'writer',
          objective: 'write both repositories',
          contextInheritancePolicy: 'none',
          writeCapable: true,
        });
        const submission = await coordinator.assignTask({
          taskId,
          targetAgentId: writer.id,
          content: 'write both repositories',
          doneCriteria: ['both repositories integrated'],
          accessMode: 'workspace-write',
        });
        const { executionId } = submission;
        await waitFor(
          () =>
            coordinator.get(taskId)?.workers.find(({ id }) => id === writer.id)?.state === 'done',
          20_000,
        );

        // The Worker's result and both integrations stand.
        expect(persistence.getTeamExecution(executionId).state).toBe('completed');
        expect(persistence.getTeamExecutionIsolationCompletion(executionId)).toBeNull();
        const isolation = persistence.getTeamExecutionIsolation(executionId)!;
        const first = isolation.repositories.find(({ ordinal }) => ordinal === 1)!;
        const second = isolation.repositories.find(({ ordinal }) => ordinal === 2)!;
        for (const repository of [first, second]) {
          expect(repository.integratedHead).toBe(gitHead(repository.repoPath));
          expect(existsSync(join(repository.repoPath, 'worker-output.txt'))).toBe(true);
        }
        // Only repository 1 stays, quarantined with the isolation; repository 2 was still cleaned.
        expect(isolation).toMatchObject({ phase: 'quarantined', resumeKind: null });
        expect(first.state).toBe('quarantined');
        expect(second.state).toBe('cleaned');
        expect(existsSync(first.worktreePath)).toBe(true);
        expect(existsSync(second.worktreePath)).toBe(false);
        expect(isolation.reason).toContain('統合したworktreeを片付けられませんでした');
        expect(isolation.reason).not.toMatch(/Isolation repositories|Completed isolation|"code"/);
        if (code === 'EBUSY') {
          // The Windows lock was waited out through the whole backoff before the worktree stayed.
          expect(delays).toEqual([100, 200, 400, 800, 1_600, 3_200]);
          expect(isolation.reason).toContain('別のプロセス');
        } else expect(isolation.reason).toContain(code);

        // The Team screen lists the kept worktree as integrated, and it can be discarded there.
        await expect(coordinator.listRetainedWorktrees(taskId)).resolves.toMatchObject({
          total: 1,
          worktrees: [
            {
              executionId,
              repositoryOrdinal: 1,
              integratedHead: first.integratedHead,
              integration: 'confirmed',
              reason: isolation.reason,
              executionState: 'completed',
              existsOnDisk: true,
              discardable: true,
            },
          ],
        });
        held = false;
        await expect(coordinator.discardRetainedWorktree(taskId, executionId, 1)).resolves.toEqual({
          worktrees: [],
          total: 0,
          nextCursor: null,
        });
        expect(existsSync(first.worktreePath)).toBe(false);
        expect(persistence.getTeamExecutionIsolation(executionId)).toMatchObject({
          phase: 'quarantined',
          repositories: expect.arrayContaining([
            expect.objectContaining({ ordinal: 1, state: 'cleaned' }),
            expect.objectContaining({ ordinal: 2, state: 'cleaned' }),
          ]),
        });
        persistence.close();
      },
      45_000,
    );

    it.skipIf(process.platform !== 'win32')(
      'keeps the integrated worktree whose file another process holds open and cleans the other repository (issue #569)',
      async () => {
        const persistence = createPersistence();
        const { taskId, worktreesRoot } = configureTwoRepositoryTask(
          persistence,
          'Integrated cleanup with a file held open',
        );
        const holders: Array<{ release(): Promise<void> }> = [];
        // The Worker leaves README.md in repository 1's worktree open in another process.
        const runtime = new FirstRepositoryNotingRuntime(persistence, async (worktreePath) => {
          holders.push(await holdFileOpen(join(worktreePath, 'README.md')));
        });
        try {
          const coordinator = coordinatorWithWorktrees(
            persistence,
            runtime,
            new WorkerWorktreeManager({ worktreesRoot, delay: async () => undefined }),
          );
          const writer = await coordinator.hireWorker({
            taskId,
            role: 'writer',
            objective: 'write both repositories',
            contextInheritancePolicy: 'none',
            writeCapable: true,
          });
          const { executionId } = await coordinator.assignTask({
            taskId,
            targetAgentId: writer.id,
            content: 'write both repositories',
            doneCriteria: ['both repositories integrated'],
            accessMode: 'workspace-write',
          });
          // A cold PowerShell start on a busy Windows runner can take many seconds.
          await waitFor(
            () =>
              coordinator.get(taskId)?.workers.find(({ id }) => id === writer.id)?.state === 'done',
            60_000,
          );
          expect(holders).toHaveLength(1);
          expect(persistence.getTeamExecution(executionId).state).toBe('completed');
          const isolation = persistence.getTeamExecutionIsolation(executionId)!;
          expect(isolation.phase).toBe('quarantined');
          expect(isolation.reason).toContain('統合したworktreeを片付けられませんでした');
          expect(isolation.reason).not.toMatch(/Isolation repositories|Completed isolation/);
          const first = isolation.repositories.find(({ ordinal }) => ordinal === 1)!;
          const second = isolation.repositories.find(({ ordinal }) => ordinal === 2)!;
          expect(first).toMatchObject({
            state: 'quarantined',
            integratedHead: gitHead(first.repoPath),
          });
          expect(second).toMatchObject({
            state: 'cleaned',
            integratedHead: gitHead(second.repoPath),
          });
          expect(existsSync(join(first.worktreePath, 'README.md'))).toBe(true);
          expect(existsSync(second.worktreePath)).toBe(false);

          await holders.pop()!.release();
          await expect(
            coordinator.discardRetainedWorktree(taskId, executionId, 1),
          ).resolves.toEqual({ worktrees: [], total: 0, nextCursor: null });
          expect(existsSync(first.worktreePath)).toBe(false);
          persistence.close();
        } finally {
          for (const holder of holders) await holder.release();
        }
      },
      90_000,
    );

    it.each([
      { after: 'a Worker completion', lockedAtLastLaunch: true },
      { after: 'an integration resume', lockedAtLastLaunch: false },
    ] as const)(
      'keeps the completion when recording the cleanup after $after fails, so a later launch retries it (issue #569)',
      async ({ after, lockedAtLastLaunch }) => {
        const databaseDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-cleanup-record-'));
        cleanup.push(databaseDirectory);
        const databasePath = join(databaseDirectory, 'test.sqlite3');
        let persistence = new SqlitePersistenceClient(databasePath);
        const task = persistence.createTask(`Integrated cleanup record failure after ${after}`);
        const runtime = new WorktreeWritingRuntime();
        const { workspace, worktreesRoot } = configureGitWorkspace(persistence, task.id);
        // Windows refuses to delete the first file removal reaches, so the worktree stays whole.
        const locked = {
          worktreesRoot,
          platform: 'win32' as const,
          delay: async () => undefined,
          treeRemovalFs: failingUnlinkFs(
            (file) => dirname(dirname(file)) === worktreesRoot,
            'EBUSY',
          ),
        };
        // Recording the kept worktree fails, as a full disk or a busy database would make it.
        let refused = 0;
        const refuseCleanupRecord = (client: SqlitePersistenceClient) => {
          const update = client.updateTeamExecutionIsolation.bind(client);
          vi.spyOn(client, 'updateTeamExecutionIsolation').mockImplementation((input) => {
            if (
              input.phase === 'quarantined' &&
              input.reason?.startsWith('統合したworktreeを片付けられませんでした') === true
            ) {
              refused += 1;
              throw new Error('simulated database failure while recording the cleanup');
            }
            return update(input);
          });
        };
        refuseCleanupRecord(persistence);
        const coordinator = coordinatorWithWorktrees(
          persistence,
          runtime,
          after === 'an integration resume'
            ? new FailRepositoryOnceManager(locked, 1)
            : new WorkerWorktreeManager(locked),
        );
        const writer = await coordinator.hireWorker({
          taskId: task.id,
          role: 'writer',
          objective: 'write the Workspace',
          contextInheritancePolicy: 'none',
          writeCapable: true,
        });
        const { executionId } = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: writer.id,
          content: 'write the Workspace',
          doneCriteria: ['output integrated'],
          accessMode: 'workspace-write',
        });
        if (after === 'an integration resume') {
          await waitFor(
            () => persistence.getTeamExecution(executionId).state === 'waiting_resume',
            15_000,
          );
          await coordinator.resumeExecutionIntegration(task.id, executionId);
        } else
          await waitFor(
            () =>
              coordinator.get(task.id)?.workers.find(({ id }) => id === writer.id)?.state ===
              'done',
            20_000,
          );
        expect(refused).toBe(1);
        // The Worker's result and the integration stand...
        expect(persistence.getTeamExecution(executionId).state).toBe('completed');
        expect(persistence.listTeamAttempts(executionId)).toMatchObject([{ state: 'completed' }]);
        expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
        // ...and so does the saved completion, which the startup recovery retries the cleanup from.
        const unrecorded = persistence.getTeamExecutionIsolation(executionId)!;
        const worktreePath = unrecorded.repositories[0]!.worktreePath;
        expect(unrecorded).toMatchObject({
          phase: 'completed',
          repositories: [{ state: 'integrated', integratedHead: gitHead(workspace) }],
        });
        expect(persistence.getTeamExecutionIsolationCompletion(executionId)).not.toBeNull();
        expect(existsSync(join(worktreePath, 'worker-output.txt'))).toBe(true);
        persistence.close();

        const launch = (refuse: boolean, manager: WorkerWorktreeManager): TeamCoordinator => {
          persistence = new SqlitePersistenceClient(databasePath);
          if (refuse) refuseCleanupRecord(persistence);
          persistence.initializeMutationRecovery(
            `cleanup-record-${randomUUID()}`,
            '2026-08-08T10:00:00.000Z',
          );
          const relaunched = coordinatorWithWorktrees(persistence, runtime, manager);
          relaunched.recoverOnStartup();
          return relaunched;
        };
        // A launch whose recovery cannot record the cleanup either leaves both for the next one.
        launch(true, new WorkerWorktreeManager(locked));
        await waitFor(() => refused === 2, 15_000);
        expect(persistence.getTeamExecutionIsolation(executionId)).toMatchObject({
          phase: 'completed',
          repositories: [{ state: 'integrated' }],
        });
        expect(persistence.getTeamExecutionIsolationCompletion(executionId)).not.toBeNull();
        persistence.close();

        if (lockedAtLastLaunch) {
          // Still locked: the recovery records the worktree as kept, in words, and lists it.
          const recovered = launch(false, new WorkerWorktreeManager(locked));
          await waitFor(
            () => persistence.getTeamExecutionIsolation(executionId)?.phase === 'quarantined',
            15_000,
          );
          const kept = persistence.getTeamExecutionIsolation(executionId)!;
          expect(kept.repositories).toMatchObject([
            { state: 'quarantined', integratedHead: gitHead(workspace) },
          ]);
          expect(kept.reason).toContain('統合したworktreeを片付けられませんでした');
          expect(existsSync(worktreePath)).toBe(true);
          await expect(recovered.listRetainedWorktrees(task.id)).resolves.toMatchObject({
            total: 1,
            worktrees: [{ executionId, integration: 'confirmed', discardable: true }],
          });
        } else {
          // Released: the recovery removes the worktree and drops the completion.
          launch(false, new WorkerWorktreeManager({ worktreesRoot }));
          await waitFor(
            () => persistence.getTeamExecutionIsolationCompletion(executionId) === null,
            15_000,
          );
          expect(persistence.getTeamExecutionIsolation(executionId)).toMatchObject({
            phase: 'completed',
            repositories: [{ state: 'cleaned' }],
          });
          expect(existsSync(worktreePath)).toBe(false);
        }
        persistence.close();
      },
      60_000,
    );

    it('runs three same-repository writers concurrently and integrates three FIFO commits', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Three parallel repository writers');
      const runtime = new BlockingDistinctFileRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const integrate = vi.spyOn(manager, 'integrate');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const workers = await Promise.all(
        ['alpha', 'bravo', 'charlie'].map((role) =>
          coordinator.hireWorker({
            taskId: task.id,
            role,
            objective: `write ${role}`,
            contextInheritancePolicy: 'none',
            writeCapable: true,
          }),
        ),
      );
      const submissions: Awaited<ReturnType<TeamCoordinator['assignTask']>>[] = [];
      for (const [index, worker] of workers.entries()) {
        const name = ['alpha', 'bravo', 'charlie'][index]!;
        submissions.push(
          await coordinator.assignTask({
            taskId: task.id,
            targetAgentId: worker.id,
            content: name,
            doneCriteria: [`${name}.txt is integrated`],
            accessMode: 'workspace-write',
          }),
        );
      }

      await waitFor(() => runtime.activeExecutions === 3 && runtime.releases.length === 3, 15_000);
      expect(runtime.maxActiveExecutions).toBe(3);
      expect(new Set(runtime.worktreePaths).size).toBe(3);
      expect(
        submissions.map(
          ({ executionId }) => persistence.getTeamExecutionIsolation(executionId)?.phase,
        ),
      ).toEqual(['running', 'running', 'running']);

      for (let completed = 1; completed <= submissions.length; completed += 1) {
        runtime.releases.shift()?.();
        await waitFor(
          () =>
            submissions.filter(
              ({ executionId }) => persistence.getTeamExecution(executionId).state === 'completed',
            ).length === completed,
          15_000,
        );
      }

      expect(integrate).toHaveBeenCalledTimes(3);
      expect(
        spawnSync('git', ['-C', workspace, 'rev-list', '--count', 'HEAD']).stdout.toString(),
      ).toBe('4\n');
      for (const name of ['alpha', 'bravo', 'charlie'])
        expect(readFileSync(join(workspace, `${name}.txt`), 'utf8')).toBe(`${name}\n`);
      expect(spawnSync('git', ['-C', workspace, 'status', '--porcelain']).stdout.toString()).toBe(
        '',
      );
      await waitFor(
        () =>
          submissions.every(
            ({ executionId }) =>
              persistence.getTeamExecutionIsolation(executionId)?.repositories[0]?.state ===
              'cleaned',
          ),
        15_000,
      );
      expect(
        submissions.map(
          ({ executionId }) =>
            persistence.getTeamExecutionIsolation(executionId)?.repositories[0]?.state,
        ),
      ).toEqual(['cleaned', 'cleaned', 'cleaned']);
      persistence.close();
    }, 55_000);

    it('publishes a Team update when a same-repository writer starts waiting for and running integration (issue #635)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Isolation phase notices');
      const runtime = new BlockingDistinctFileRuntime();
      const { manager } = configureGitWorkspace(persistence, task.id);
      let releaseIntegration!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseIntegration = resolve;
      });
      const integrate = manager.integrate.bind(manager);
      vi.spyOn(manager, 'integrate').mockImplementation(async (input) => {
        await barrier;
        return integrate(input);
      });
      const published: TeamDetail[] = [];
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        (_taskId, detail) => published.push(detail),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        manager,
      );
      const submissions: Awaited<ReturnType<TeamCoordinator['assignTask']>>[] = [];
      for (const name of ['alpha', 'bravo']) {
        const worker = await coordinator.hireWorker({
          taskId: task.id,
          role: name,
          objective: `write ${name}`,
          contextInheritancePolicy: 'none',
          writeCapable: true,
        });
        submissions.push(
          await coordinator.assignTask({
            taskId: task.id,
            targetAgentId: worker.id,
            content: name,
            doneCriteria: [`${name}.txt is integrated`],
            accessMode: 'workspace-write',
          }),
        );
      }
      await waitFor(() => runtime.activeExecutions === 2 && runtime.releases.length === 2, 15_000);
      const phasesIn = (detail: TeamDetail): string[] =>
        detail.executions.map(({ isolation }) => isolation?.phase ?? 'none').sort();
      try {
        // Nothing but the isolation changes here: the first Worker's integration is held open, so
        // the screen only learns of `integrating` and `waiting_integration` from these notices.
        for (const release of runtime.releases.splice(0)) release();
        await waitFor(
          () =>
            submissions.some(
              ({ executionId }) =>
                persistence.getTeamExecutionIsolation(executionId)?.phase === 'integrating',
            ) &&
            submissions.some(
              ({ executionId }) =>
                persistence.getTeamExecutionIsolation(executionId)?.phase === 'waiting_integration',
            ),
          15_000,
        );
        expect(
          published.some((detail) => phasesIn(detail).join() === 'integrating,waiting_integration'),
        ).toBe(true);
      } finally {
        releaseIntegration();
      }
      await waitFor(
        () =>
          submissions.every(
            ({ executionId }) => persistence.getTeamExecution(executionId).state === 'completed',
          ),
        15_000,
      );
      expect(published.some((detail) => phasesIn(detail).includes('completed'))).toBe(true);
      await waitFor(
        () =>
          submissions.every(
            ({ executionId }) =>
              persistence.getTeamExecutionIsolation(executionId)?.repositories[0]?.state ===
              'cleaned',
          ),
        15_000,
      );
      persistence.close();
    }, 55_000);

    it('preserves a conflicting Worker worktree and pauses only that integration', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Conflicting parallel repository writers');
      const runtime = new BlockingSameFileRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const workers = await Promise.all(
        ['first writer', 'second writer'].map((role) =>
          coordinator.hireWorker({
            taskId: task.id,
            role,
            objective: role,
            contextInheritancePolicy: 'none',
            writeCapable: true,
          }),
        ),
      );
      const submissions: Awaited<ReturnType<TeamCoordinator['assignTask']>>[] = [];
      for (const [index, worker] of workers.entries())
        submissions.push(
          await coordinator.assignTask({
            taskId: task.id,
            targetAgentId: worker.id,
            content: index === 0 ? 'first version' : 'second version',
            doneCriteria: ['README.md is integrated'],
            accessMode: 'workspace-write',
          }),
        );

      await waitFor(() => runtime.activeExecutions === 2 && runtime.releases.length === 2, 15_000);
      runtime.releases.shift()?.();
      await waitFor(
        () =>
          submissions.some(
            ({ executionId }) => persistence.getTeamExecution(executionId).state === 'completed',
          ),
        15_000,
      );
      runtime.releases.shift()?.();
      await waitFor(
        () =>
          submissions.every(({ executionId }) =>
            ['completed', 'waiting_resume'].includes(
              persistence.getTeamExecution(executionId).state,
            ),
          ),
        15_000,
      );

      const waiting = submissions.find(
        ({ executionId }) => persistence.getTeamExecution(executionId).state === 'waiting_resume',
      );
      expect(waiting).toBeDefined();
      const waitingIsolation = persistence.getTeamExecutionIsolation(waiting!.executionId);
      expect(waitingIsolation).toMatchObject({
        phase: 'waiting_resume',
        resumeKind: 'integration',
        repositories: [{ state: 'ready' }],
      });
      expect(existsSync(waitingIsolation!.repositories[0]!.worktreePath)).toBe(true);
      expect(persistence.getTeamExecutionIsolationCompletion(waiting!.executionId)).not.toBeNull();
      expect(['first version\n', 'second version\n']).toContain(
        readFileSync(join(workspace, 'README.md'), 'utf8'),
      );
      expect(spawnSync('git', ['-C', workspace, 'status', '--porcelain']).stdout.toString()).toBe(
        '',
      );
      persistence.close();
    }, 55_000);

    it('reports a conflicting integration to the Leader as blocked and ends the report wait (issue #852)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Conflicting writers report to the Leader');
      const runtime = new BlockingSameFileRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const workers = await Promise.all(
        ['first writer', 'second writer'].map((role) =>
          coordinator.hireWorker({
            taskId: task.id,
            role,
            objective: role,
            contextInheritancePolicy: 'none',
            writeCapable: true,
          }),
        ),
      );
      const submissions: Awaited<ReturnType<TeamCoordinator['assignTask']>>[] = [];
      for (const [index, worker] of workers.entries())
        submissions.push(
          await coordinator.assignTask({
            taskId: task.id,
            targetAgentId: worker.id,
            content: index === 0 ? 'first version' : 'second version',
            doneCriteria: ['README.md is integrated'],
            accessMode: 'workspace-write',
          }),
        );
      await waitFor(() => runtime.activeExecutions === 2 && runtime.releases.length === 2, 15_000);
      runtime.releases.shift()?.();
      await waitFor(
        () =>
          submissions.some(
            ({ executionId }) => persistence.getTeamExecution(executionId).state === 'completed',
          ),
        15_000,
      );
      runtime.releases.shift()?.();
      await waitFor(
        () =>
          submissions.every(({ executionId }) =>
            ['completed', 'waiting_resume'].includes(
              persistence.getTeamExecution(executionId).state,
            ),
          ),
        15_000,
      );
      const waiting = submissions.find(
        ({ executionId }) => persistence.getTeamExecution(executionId).state === 'waiting_resume',
      )!;
      expect(waiting).toBeDefined();

      let cursor = 0;
      const waitReports = () =>
        executeTeamTool(
          coordinator,
          task.id,
          'team_wait_reports',
          {},
          {
            longPoll: true,
            longPollTimeoutMs: 10_000,
            longPollIntervalMs: 5,
            waitReportsCursor: {
              read: () => cursor,
              advance: (seq: number) => {
                cursor = Math.max(cursor, seq);
              },
            },
          },
        ) as Promise<{
          ok: true;
          reports: readonly { executionId: string | null; content: string }[];
        }>;
      const collected: { executionId: string | null; content: string }[] = [];
      while (collected.length < 2) {
        const result = await waitReports();
        expect(result.reports.length).toBeGreaterThan(0);
        collected.push(...result.reports);
      }
      const blocked = collected.find(({ executionId }) => executionId === waiting.executionId);
      expect(blocked).toBeDefined();
      const content = JSON.parse(blocked!.content) as { status: string; summary: string };
      expect(content.status).toBe('failed');
      expect(content.summary).toContain('README.md');
      expect(content.summary).toContain('waiting_resume');
      expect(content.summary).toContain('completedとして扱わないでください');

      // Nothing else will report until a person resumes the integration, so the wait ends.
      const started = Date.now();
      await expect(waitReports()).resolves.toEqual({ ok: true, reports: [] });
      expect(Date.now() - started).toBeLessThan(5_000);

      const detail = coordinator.get(task.id)!;
      expect(detail.executions.find(({ id }) => id === waiting.executionId)).toMatchObject({
        state: 'waiting_resume',
        isolation: { phase: 'waiting_resume' },
      });
      expect(
        detail.workers.find(
          ({ id }) => id === persistence.getTeamExecution(waiting.executionId).assigneeAgentId,
        )?.currentActivity,
      ).toContain('waiting_resume');
      expect(coordinator.hasUnfinishedTeamWork(task.id)).toBe(true);

      // A person resolves the conflict (here: backs out the first writer) and resumes; the Leader
      // then hears that the execution completed after all.
      expect(
        spawnSync('git', [
          '-C',
          workspace,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          '-c',
          'core.autocrlf=false',
          'revert',
          '--no-edit',
          'HEAD',
        ]).status,
      ).toBe(0);
      expect(
        spawnSync('git', ['-C', workspace, 'status', '--porcelain'], { encoding: 'utf8' }).stdout,
      ).toBe('');
      await coordinator.resumeExecutionIntegration(task.id, waiting.executionId);
      expect(persistence.getTeamExecution(waiting.executionId).state).toBe('completed');
      const resumed = (await waitReports()).reports.find(
        ({ executionId }) => executionId === waiting.executionId,
      );
      expect(resumed).toBeDefined();
      const resumedContent = JSON.parse(resumed!.content) as { status: string; summary: string };
      expect(resumedContent.status).toBe('succeeded');
      expect(resumedContent.summary).toContain('統合しました');
      // A second (or concurrent) resume is refused and sends no further report.
      await expect(
        Promise.all([
          coordinator.resumeExecutionIntegration(task.id, waiting.executionId),
          coordinator.resumeExecutionIntegration(task.id, waiting.executionId),
        ]),
      ).rejects.toThrow('not waiting to resume');
      expect(
        (await waitReports()).reports.filter(
          ({ executionId }) => executionId === waiting.executionId,
        ),
      ).toEqual([]);
      persistence.close();
    }, 55_000);

    it('checks a workspace-write assignment only between integrations into the Workspace (issue #853)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Assignment beside an integration');
      const runtime = new BlockingSameFileRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const scheduler = new TeamIntegrationScheduler();
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager, scheduler);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const assign = () =>
        coordinator.assignTask({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'after integration',
          doneCriteria: ['README.md is written'],
          accessMode: 'workspace-write',
        });
      const readme = join(workspace, 'README.md');

      // Another Worker's integration holds the parent checkout mid cherry-pick.
      let releaseIntegration!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseIntegration = resolve;
      });
      let integrationRunning = false;
      const integration = scheduler.submit({
        executionId: 'other-worker-integration',
        mutationKeys: [teamRepositoryMutationKey(await manager.resolveRepositoryPath(workspace))],
        run: async () => {
          writeFileSync(readme, 'cherry-pick in progress\n');
          integrationRunning = true;
          await barrier;
          writeFileSync(readme, 'base\n');
        },
      });
      await waitFor(() => integrationRunning, 5_000);
      let settled = false;
      const assignment = assign().finally(() => {
        settled = true;
      });
      assignment.catch(() => undefined);
      await waitFor(() => settled || scheduler.snapshot().queuedExecutionIds.length === 1, 10_000);
      expect(settled).toBe(false);
      releaseIntegration();
      await integration;
      const submission = await assignment;
      await waitFor(() => runtime.releases.length === 1, 15_000);
      runtime.releases.shift()?.();
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
        15_000,
      );
      persistence.close();
    }, 55_000);

    it('uses a snapshot for a user edit left after an integration (issue #864)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('User edit beside an integration');
      const runtime = new BlockingSameFileRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const binding = await workspaceMutationBinding(workspace);
      persistence.setWorkspaceBinding(task.id, { path: binding.canonicalPath, ...binding });
      const scheduler = new TeamIntegrationScheduler();
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager, scheduler);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const readme = join(workspace, 'README.md');
      // Another Worker's integration runs and leaves README.md alone.
      let releaseIntegration!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseIntegration = resolve;
      });
      let integrationRunning = false;
      const integration = scheduler.submit({
        executionId: 'other-worker-integration',
        mutationKeys: [teamRepositoryMutationKey(await manager.resolveRepositoryPath(workspace))],
        run: async () => {
          integrationRunning = true;
          await barrier;
        },
      });
      await waitFor(() => integrationRunning, 5_000);
      // The user edits README.md meanwhile: a change that is not the integration's.
      writeFileSync(readme, 'user edit\n');
      let settled = false;
      const assignment = coordinator
        .assignTask({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'beside a user edit',
          doneCriteria: ['README.md is written'],
          accessMode: 'workspace-write',
        })
        .finally(() => {
          settled = true;
        });
      assignment.catch(() => undefined);
      await waitFor(() => settled || scheduler.snapshot().queuedExecutionIds.length === 1, 10_000);
      expect(settled).toBe(false);
      releaseIntegration();
      await integration;
      const submission = await assignment;
      await waitFor(() => runtime.releases.length === 1, 15_000);
      expect(readFileSync(readme, 'utf8')).toBe('user edit\n');
      runtime.releases.shift()?.();
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
        15_000,
      );
      persistence.close();
    }, 55_000);

    it('checks each of 32 workspace-write assignments with two Git commands (issue #864)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Thirty-two assignments');
      const runtime = new BlockingDistinctFileRuntime();
      configureGitWorkspace(persistence, task.id);
      const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-worktrees-'));
      cleanup.push(worktreesRoot);
      let counting = false;
      const commands: string[] = [];
      const manager = new WorkerWorktreeManager({
        worktreesRoot,
        execFileImpl: async (file, args, options) => {
          // Configuration probes that run before each command are not counted.
          if (counting && args[args.indexOf('-C') + 2] !== 'config')
            commands.push(args[args.indexOf('-C') + 2] ?? '');
          return gitExecFile(file, args, options);
        },
      });
      // One execution runs and the others stay queued, so only the assignments call Git.
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        new TeamExecutionScheduler(1),
        undefined,
        undefined,
        manager,
      );
      const workers: Awaited<ReturnType<typeof coordinator.hireWorker>>[] = [];
      for (let index = 0; index < 32; index += 1)
        workers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role: `writer-${index}`,
            objective: 'write',
            contextInheritancePolicy: 'none',
            writeCapable: true,
          }),
        );
      const assign = (index: number) =>
        coordinator.assignTask({
          taskId: task.id,
          targetAgentId: workers[index]!.id,
          content: `file-${index}`,
          doneCriteria: [`file-${index}.txt is written`],
          accessMode: 'workspace-write',
        });
      await assign(0);
      await waitFor(() => runtime.releases.length === 1, 15_000);
      counting = true;
      for (let index = 1; index < 32; index += 1)
        expect((await assign(index)).state).toBe('queued');
      counting = false;
      // Each check reads the repository state with one `rev-parse` and its changes with one
      // `status`, instead of ten commands (twenty processes) before.
      expect(commands.filter((command) => command === 'rev-parse')).toHaveLength(31);
      expect(commands.filter((command) => command === 'status')).toHaveLength(31);
      expect(commands).toHaveLength(62);
      const stopped = coordinator.stopAll(task.id).catch(() => undefined);
      runtime.releases.splice(0).forEach((release) => release());
      await stopped;
      persistence.close();
    }, 120_000);

    it('assigns workspace-write work without waiting behind queued integrations (issue #864)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Assignments beside an integration queue');
      const runtime = new BlockingDistinctFileRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const scheduler = new TeamIntegrationScheduler();
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager, scheduler);
      const hire = () =>
        coordinator.hireWorker({
          taskId: task.id,
          role: 'writer',
          objective: 'write',
          contextInheritancePolicy: 'none',
          writeCapable: true,
        });
      const first = await hire();
      const second = await hire();
      const assign = (workerId: string, content: string) =>
        coordinator.assignTask({
          taskId: task.id,
          targetAgentId: workerId,
          content,
          doneCriteria: [`${content}.txt is written`],
          accessMode: 'workspace-write',
        });
      const readme = join(workspace, 'README.md');
      const key = teamRepositoryMutationKey(await manager.resolveRepositoryPath(workspace));
      // Other Workers' integrations into the Workspace, each held until it is released.
      const running: string[] = [];
      const releases = new Map<string, () => void>();
      const integrate = (executionId: string, dirty: boolean) =>
        scheduler.submit({
          executionId,
          mutationKeys: [key],
          run: async () => {
            if (dirty) writeFileSync(readme, `${executionId} cherry-pick in progress\n`);
            running.push(executionId);
            await new Promise<void>((resolve) => releases.set(executionId, resolve));
            if (dirty) writeFileSync(readme, 'base\n');
          },
        });
      const integrations = [
        integrate('integration-a', false),
        integrate('integration-b', true),
        integrate('integration-c', true),
      ];
      await waitFor(() => releases.has('integration-a'), 5_000);
      expect(scheduler.snapshot().queuedExecutionIds).toEqual(['integration-b', 'integration-c']);

      // A clean Workspace is assigned, and the Worker starts, while the integrations still wait.
      const firstSubmission = await assign(first.id, 'first');
      expect(firstSubmission.state).toBe('queued');
      await waitFor(() => runtime.releases.length === 1, 15_000);
      expect(running).toEqual(['integration-a']);
      expect(scheduler.snapshot().queuedExecutionIds).toEqual(['integration-b', 'integration-c']);

      // Mid cherry-pick the check is repeated after the running integration only (issue #853),
      // ahead of the integration queued behind it.
      releases.get('integration-a')!();
      await waitFor(() => releases.has('integration-b'), 5_000);
      let settled = false;
      const secondAssignment = assign(second.id, 'second').finally(() => {
        settled = true;
      });
      secondAssignment.catch(() => undefined);
      await waitFor(
        () =>
          settled || scheduler.snapshot().queuedExecutionIds[0]?.startsWith('exclusive:') === true,
        10_000,
      );
      expect(settled).toBe(false);
      releases.get('integration-b')!();
      const secondSubmission = await secondAssignment;
      expect(secondSubmission.state).toBe('queued');
      // The assignment settled with integration-c still held: it never waited for that one.
      await waitFor(() => releases.has('integration-c'), 5_000);
      releases.get('integration-c')!();
      await Promise.all(integrations);

      await waitFor(() => runtime.releases.length === 2, 15_000);
      runtime.releases.splice(0).forEach((release) => release());
      for (const { executionId } of [firstSubmission, secondSubmission])
        await waitFor(
          () => persistence.getTeamExecution(executionId).state === 'completed',
          15_000,
        );
      persistence.close();
    }, 55_000);

    it.each(['legacy', 'project'] as const)(
      'serializes legacy Mission and Project integration with %s arriving first',
      async (firstArrival) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Legacy Task Mission');
        const { workspace, worktreesRoot } = configureGitWorkspace(persistence, task.id);
        const projectRoot = join(realpathSync(workspace), 'project');
        mkdirSync(projectRoot);
        writeFileSync(join(projectRoot, 'README.md'), 'project base\n');
        expect(spawnSync('git', ['-C', workspace, 'add', 'project']).status).toBe(0);
        expect(
          spawnSync('git', [
            '-C',
            workspace,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-q',
            '-m',
            'project root',
          ]).status,
        ).toBe(0);
        const project = persistence.createProject({
          name: 'Nested Project root',
          folders: [
            {
              id: '50000000-0000-4000-8000-000000000003',
              path: projectRoot,
              canonicalPath: projectRoot,
              label: 'project',
              role: 'primary',
              workspaceKey: 'd'.repeat(64),
              rootIdentityDigest: 'e'.repeat(64),
            },
          ],
        });
        const projectTask = persistence.createTask('Project writer', false, project.id);
        const runtime = new BlockingDistinctFileRuntime();
        const execute = runtime.execute.bind(runtime);
        vi.spyOn(runtime, 'execute').mockImplementation((input) =>
          input.worker.writeCapable
            ? execute(input)
            : TestWorkerRuntime.prototype.execute.call(runtime, input),
        );
        const manager = new TrackingIntegrationManager({ worktreesRoot });
        const scheduler = new TeamIntegrationScheduler();
        let releaseIntegration!: () => void;
        const barrier = new Promise<void>((resolve) => {
          releaseIntegration = resolve;
        });
        const integrate = manager.integrate.bind(manager);
        const integrationCalls = vi
          .spyOn(manager, 'integrate')
          .mockImplementation(async (input) => {
            await barrier;
            return integrate(input);
          });
        const coordinator = coordinatorWithWorktrees(persistence, runtime, manager, scheduler);
        const writer = await coordinator.hireWorker({
          taskId: task.id,
          role: 'legacy writer',
          objective: 'write legacy output',
          contextInheritancePolicy: 'none',
          writeCapable: true,
        });
        const reader = await coordinator.hireWorker({
          taskId: task.id,
          role: 'reader',
          objective: 'verify legacy output',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
        const projectWriter = await coordinator.hireWorker({
          taskId: projectTask.id,
          role: 'project writer',
          objective: 'write project output',
          contextInheritancePolicy: 'none',
          writeCapable: true,
        });
        const mission = await coordinator.assignMission({
          taskId: task.id,
          objective: 'legacy Mission concurrent with Project',
          doneCriteria: ['output verified'],
          steps: [
            {
              workerId: writer.id,
              objective: 'legacy',
              doneCriteria: ['legacy.txt exists'],
              access: 'workspace-write',
            },
            {
              workerId: reader.id,
              objective: 'verify',
              doneCriteria: ['verified'],
              access: 'read-only',
            },
          ],
        });
        await waitFor(() => runtime.releases.length === 1, 15_000);
        const projectExecution = await coordinator.assignTask({
          taskId: projectTask.id,
          targetAgentId: projectWriter.id,
          content: 'project',
          doneCriteria: ['project.txt exists'],
          accessMode: 'workspace-write',
        });
        await waitFor(
          () => runtime.activeExecutions === 2 && runtime.releases.length === 2,
          15_000,
        );
        const legacyExecutionId = mission.steps[0]!.executionId;
        expect(persistence.getTeamExecutionIsolation(legacyExecutionId)).toBeNull();
        expect(persistence.getTeamMissionWorktree(legacyExecutionId)?.state).toBe('active');
        expect(persistence.getTeamExecutionIsolation(projectExecution.executionId)?.phase).toBe(
          'running',
        );
        const firstIndex = firstArrival === 'legacy' ? 0 : 1;
        const executionIds = [legacyExecutionId, projectExecution.executionId];
        try {
          runtime.releases[firstIndex]!();
          await waitFor(() => integrationCalls.mock.calls.length === 1, 15_000);
          runtime.releases[1 - firstIndex]!();
          await waitFor(
            () =>
              scheduler.snapshot().queuedExecutionIds.length === 1 ||
              integrationCalls.mock.calls.length === 2,
            15_000,
          );
          expect(scheduler.snapshot()).toEqual({
            activeExecutionIds: [executionIds[firstIndex]],
            queuedExecutionIds: [executionIds[1 - firstIndex]],
          });
          expect(integrationCalls).toHaveBeenCalledTimes(1);
        } finally {
          releaseIntegration();
        }
        await waitFor(
          () =>
            persistence.getTeamMission(mission.id).state === 'completed' &&
            persistence.getTeamExecution(projectExecution.executionId).state === 'completed',
          15_000,
        );
        expect(integrationCalls).toHaveBeenCalledTimes(2);
        expect(manager.maxActiveIntegrations).toBe(1);
        expect(readFileSync(join(workspace, 'legacy.txt'), 'utf8')).toBe('legacy\n');
        expect(readFileSync(join(projectRoot, 'project.txt'), 'utf8')).toBe('project\n');
        expect(spawnSync('git', ['-C', workspace, 'status', '--porcelain']).stdout.toString()).toBe(
          '',
        );
        expect(
          spawnSync('git', ['-C', workspace, 'rev-list', '--count', 'HEAD']).stdout.toString(),
        ).toBe('4\n');
        await waitFor(
          () =>
            persistence.getTeamExecutionIsolation(projectExecution.executionId)?.repositories[0]
              ?.state === 'cleaned' &&
            persistence.getTeamMissionWorktree(legacyExecutionId)?.state === 'cleaned',
          15_000,
        );
        persistence.close();
      },
      30_000,
    );

    it('runs concurrent writers whose distinct roots share one repository', async () => {
      const persistence = createPersistence();
      const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sprint-coder-team-concurrent-repo-')));
      const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-concurrent-worktrees-'));
      cleanup.push(repo, worktreesRoot);
      const firstRoot = join(repo, 'first');
      const secondRoot = join(repo, 'second');
      mkdirSync(firstRoot);
      mkdirSync(secondRoot);
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      writeFileSync(join(firstRoot, 'README.md'), 'first\n');
      writeFileSync(join(secondRoot, 'README.md'), 'second\n');
      expect(spawnSync('git', ['-C', repo, 'add', '.']).status).toBe(0);
      expect(
        spawnSync('git', [
          '-C',
          repo,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-q',
          '-m',
          'base',
        ]).status,
      ).toBe(0);
      const firstProject = persistence.createProject({
        name: 'First sibling root',
        folders: [
          {
            id: '50000000-0000-4000-8000-000000000001',
            path: firstRoot,
            canonicalPath: firstRoot,
            label: 'first',
            role: 'primary',
            workspaceKey: 'b'.repeat(64),
            rootIdentityDigest: 'c'.repeat(64),
          },
        ],
      });
      const secondProject = persistence.createProject({
        name: 'Second sibling root',
        folders: [
          {
            id: '50000000-0000-4000-8000-000000000002',
            path: secondRoot,
            canonicalPath: secondRoot,
            label: 'second',
            role: 'primary',
            workspaceKey: 'd'.repeat(64),
            rootIdentityDigest: 'e'.repeat(64),
          },
        ],
      });
      const firstTask = persistence.createTask('First concurrent writer', false, firstProject.id);
      const secondTask = persistence.createTask(
        'Second concurrent writer',
        false,
        secondProject.id,
      );
      const runtime = new BlockingWorkerRuntime();
      writeInWorkspace(runtime);
      const manager = new TrackingIntegrationManager({ worktreesRoot });
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const firstWorker = await coordinator.hireWorker({
        taskId: firstTask.id,
        role: 'first writer',
        objective: 'run concurrently',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const secondWorker = await coordinator.hireWorker({
        taskId: secondTask.id,
        role: 'second writer',
        objective: 'overlap the first writer',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const first = await coordinator.assignTask({
        taskId: firstTask.id,
        targetAgentId: firstWorker.id,
        content: 'first write',
        doneCriteria: ['first completes'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => runtime.releases.length === 1, 15_000);
      const second = await coordinator.assignTask({
        taskId: secondTask.id,
        targetAgentId: secondWorker.id,
        content: 'second write',
        doneCriteria: ['second overlaps'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => runtime.activeExecutions === 2 && runtime.releases.length === 2, 15_000);
      expect(new Set(runtime.contents)).toEqual(new Set(['first write', 'second write']));
      expect(persistence.getTeamExecutionIsolation(first.executionId)).toMatchObject({
        phase: 'running',
      });
      expect(persistence.getTeamExecutionIsolation(second.executionId)).toMatchObject({
        phase: 'running',
      });

      for (const release of runtime.releases.splice(0)) release();
      // Both writes are finalized and integrated for real, one at a time.
      await waitFor(
        () =>
          persistence.getTeamExecution(first.executionId).state === 'completed' &&
          persistence.getTeamExecution(second.executionId).state === 'completed',
        15_000,
      );
      expect(spawnSync('git', ['-C', repo, 'status', '--porcelain']).stdout.toString().trim()).toBe(
        '',
      );
      expect(manager.integratedRepositories).toHaveLength(2);
      expect(new Set(manager.integratedRepositories.map((path) => path.toLowerCase())).size).toBe(
        1,
      );
      expect(manager.maxActiveIntegrations).toBe(1);
      persistence.close();
    }, 55_000);

    it('terminalizes and quarantines a deterministic worktree after a crash in preparing', async () => {
      const persistence = createPersistence();
      const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sprint-coder-team-prepare-repo-')));
      const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-prepare-worktrees-'));
      cleanup.push(repo, worktreesRoot);
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      writeFileSync(join(repo, 'README.md'), 'base\n');
      expect(spawnSync('git', ['-C', repo, 'add', 'README.md']).status).toBe(0);
      expect(
        spawnSync('git', [
          '-C',
          repo,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-q',
          '-m',
          'base',
        ]).status,
      ).toBe(0);
      const project = persistence.createProject({
        name: 'Preparing recovery',
        folders: [
          {
            id: '40000000-0000-4000-8000-000000000001',
            path: repo,
            canonicalPath: repo,
            label: 'repo',
            role: 'primary',
            workspaceKey: '9'.repeat(64),
            rootIdentityDigest: 'a'.repeat(64),
          },
        ],
      });
      const task = persistence.createTask('Preparing recovery Mission', false, project.id);
      const runtime = new MultiRootWritingRuntime();
      const crashing = new CrashAfterFirstWorktreeManager({ worktreesRoot });
      const coordinator = coordinatorWithWorktrees(persistence, runtime, crashing);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'resume the preparing worktree',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'recover preparation',
        doneCriteria: ['worktree recovered'],
        steps: [
          {
            workerId: writer.id,
            objective: 'write after recovery',
            doneCriteria: ['output exists'],
            access: 'workspace-write',
          },
          {
            workerId: writer.id,
            objective: 'verify after recovery',
            doneCriteria: ['output verified'],
            access: 'read-only',
          },
        ],
      });

      await waitFor(() => persistence.getTeamMission(mission.id).state === 'failed', 15_000);
      const executionId = mission.steps[0]!.executionId;
      const preparing = persistence.getTeamExecutionIsolation(executionId);
      expect(preparing).toMatchObject({
        phase: 'quarantined',
        reason: 'simulated crash after first worktree creation',
      });
      expect(existsSync(preparing!.repositories[0]!.worktreePath)).toBe(true);
      expect(runtime.workspaceSets).toHaveLength(0);
      expect(persistence.getTeamExecution(executionId).state).toBe('failed');
      const dispatch = persistence.getTeamExecutionDispatch(executionId);
      expect(persistence.getTeamTask(dispatch.teamTaskId).status).toBe('failed');
      expect(persistence.getTeamDelivery(dispatch.messageId)).toMatchObject({
        state: 'failed',
        lastError: 'simulated crash after first worktree creation',
      });
      persistence.close();
    });

    it('names the already-integrated Secondary when Primary then conflicts (issue #852, partial apply)', async () => {
      const persistence = createPersistence();
      const primaryRepo = realpathSync(mkdtempSync(join(tmpdir(), 'sprint-coder-team-primary-')));
      const secondaryRepo = realpathSync(
        mkdtempSync(join(tmpdir(), 'sprint-coder-team-secondary-')),
      );
      const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-multi-worktrees-'));
      cleanup.push(primaryRepo, secondaryRepo, worktreesRoot);
      for (const [repo, label] of [
        [primaryRepo, 'primary'],
        [secondaryRepo, 'secondary'],
      ] as const) {
        expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
        writeFileSync(join(repo, 'README.md'), `${label}\n`);
        expect(spawnSync('git', ['-C', repo, 'add', 'README.md']).status).toBe(0);
        expect(
          spawnSync('git', [
            '-C',
            repo,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-q',
            '-m',
            'base',
          ]).status,
        ).toBe(0);
      }
      const primaryRootId = '10000000-0000-4000-8000-000000000001';
      const secondaryRootId = '10000000-0000-4000-8000-000000000002';
      const project = persistence.createProject({
        name: 'Two repositories',
        folders: [
          {
            id: primaryRootId,
            path: primaryRepo,
            canonicalPath: primaryRepo,
            label: 'primary',
            role: 'primary',
            workspaceKey: '1'.repeat(64),
            rootIdentityDigest: 'a'.repeat(64),
          },
          {
            id: secondaryRootId,
            path: secondaryRepo,
            canonicalPath: secondaryRepo,
            label: 'secondary',
            role: 'secondary',
            workspaceKey: '2'.repeat(64),
            rootIdentityDigest: 'b'.repeat(64),
          },
        ],
      });
      const task = persistence.createTask('Multi-repository Mission', false, project.id);
      const runtime = new MultiRootWritingRuntime();
      const manager = new WorkerWorktreeManager({ worktreesRoot });
      const realIntegrate = manager.integrate.bind(manager);
      vi.spyOn(manager, 'integrate').mockImplementation(async (input) => {
        // Compare names: on Windows CI the temp path can come back in a different (8.3) form.
        if (basename(input.repoPath) === basename(primaryRepo))
          throw new WorktreeIntegrationConflictError('cherry-pick conflicted', ['README.md']);
        return realIntegrate(input);
      });
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write both repositories',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const reader = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'verify both repositories',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'write both repositories',
        doneCriteria: ['both repositories integrated'],
        steps: [
          {
            workerId: writer.id,
            objective: 'write both roots',
            doneCriteria: ['both outputs exist'],
            access: 'workspace-write',
          },
          {
            workerId: reader.id,
            objective: 'verify both roots',
            doneCriteria: ['both outputs inspected'],
            access: 'read-only',
          },
        ],
      });
      const executionId = mission.steps[0]!.executionId;
      await waitFor(
        () => persistence.getTeamExecution(executionId).state === 'waiting_resume',
        20_000,
      );
      expect(readFileSync(join(secondaryRepo, 'worker-output.txt'), 'utf8')).toBe('secondary\n');
      let cursor = 0;
      const reports: { executionId: string | null; content: string }[] = [];
      const deadline = Date.now() + 20_000;
      while (!reports.some((report) => report.executionId === executionId)) {
        expect(Date.now()).toBeLessThan(deadline);
        const result = (await executeTeamTool(
          coordinator,
          task.id,
          'team_wait_reports',
          {},
          {
            longPoll: true,
            longPollTimeoutMs: 1_000,
            longPollIntervalMs: 5,
            waitReportsCursor: {
              read: () => cursor,
              advance: (seq: number) => {
                cursor = Math.max(cursor, seq);
              },
            },
          },
        )) as { reports: readonly { executionId: string | null; content: string }[] };
        reports.push(...result.reports);
      }
      const blocked = reports.find((report) => report.executionId === executionId)!;
      const content = JSON.parse(blocked.content) as { status: string; summary: string };
      expect(content.status).toBe('failed');
      expect(content.summary).toContain('部分適用');
      expect(content.summary).toContain('secondary');
      expect(content.summary).toContain('README.md');
      persistence.close();
    }, 55_000);

    it('maps two repositories into isolated roots and integrates Secondary before Primary', async () => {
      const persistence = createPersistence();
      const primaryRepo = realpathSync(mkdtempSync(join(tmpdir(), 'sprint-coder-team-primary-')));
      const secondaryRepo = realpathSync(
        mkdtempSync(join(tmpdir(), 'sprint-coder-team-secondary-')),
      );
      const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-multi-worktrees-'));
      cleanup.push(primaryRepo, secondaryRepo, worktreesRoot);
      for (const [repo, label] of [
        [primaryRepo, 'primary'],
        [secondaryRepo, 'secondary'],
      ] as const) {
        expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
        writeFileSync(join(repo, 'README.md'), `${label}\n`);
        expect(spawnSync('git', ['-C', repo, 'add', 'README.md']).status).toBe(0);
        expect(
          spawnSync('git', [
            '-C',
            repo,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-q',
            '-m',
            'base',
          ]).status,
        ).toBe(0);
      }
      const primaryRootId = '10000000-0000-4000-8000-000000000001';
      const secondaryRootId = '10000000-0000-4000-8000-000000000002';
      const project = persistence.createProject({
        name: 'Two repositories',
        folders: [
          {
            id: primaryRootId,
            path: primaryRepo,
            canonicalPath: primaryRepo,
            label: 'primary',
            role: 'primary',
            workspaceKey: '1'.repeat(64),
            rootIdentityDigest: 'a'.repeat(64),
          },
          {
            id: secondaryRootId,
            path: secondaryRepo,
            canonicalPath: secondaryRepo,
            label: 'secondary',
            role: 'secondary',
            workspaceKey: '2'.repeat(64),
            rootIdentityDigest: 'b'.repeat(64),
          },
        ],
      });
      const task = persistence.createTask('Multi-repository Mission', false, project.id);
      const runtime = new MultiRootWritingRuntime();
      const manager = new WorkerWorktreeManager({ worktreesRoot });
      const integrate = vi.spyOn(manager, 'integrate');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write both repositories',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const reader = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'verify both repositories',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'write then verify both repositories',
        doneCriteria: ['both repositories integrated'],
        steps: [
          {
            workerId: writer.id,
            objective: 'write both roots',
            doneCriteria: ['both outputs exist'],
            access: 'workspace-write',
          },
          {
            workerId: reader.id,
            objective: 'verify both roots',
            doneCriteria: ['both outputs inspected'],
            access: 'read-only',
          },
        ],
      });

      await waitFor(
        () =>
          ['completed', 'waiting_resume', 'failed', 'canceled'].includes(
            persistence.getTeamMission(mission.id).state,
          ),
        20_000,
      );
      const executionId = mission.steps[0]!.executionId;
      const isolation = persistence.getTeamExecutionIsolation(executionId);
      const finalState = {
        mission: persistence.getTeamMission(mission.id),
        execution: persistence.getTeamExecution(executionId),
        attempts: persistence.listTeamAttempts(executionId),
        isolation,
      };
      expect(finalState.mission.state, JSON.stringify(finalState, null, 2)).toBe('completed');
      expect(runtime.workspaceSets).toHaveLength(1);
      expect(runtime.workspaceSets[0]).toMatchObject({
        primaryRootId,
        roots: [
          { rootId: primaryRootId, role: 'primary' },
          { rootId: secondaryRootId, role: 'secondary' },
        ],
      });
      expect(runtime.workspaceSets[0]!.roots.map(({ path }) => path)).not.toContain(primaryRepo);
      expect(runtime.workspaceSets[0]!.roots.map(({ path }) => path)).not.toContain(secondaryRepo);
      expect(runtime.allWorkspaceSets[1]?.roots.map(({ path }) => path)).toEqual([
        primaryRepo,
        secondaryRepo,
      ]);
      expect(readFileSync(join(primaryRepo, 'worker-output.txt'), 'utf8')).toBe('primary\n');
      expect(readFileSync(join(secondaryRepo, 'worker-output.txt'), 'utf8')).toBe('secondary\n');
      expect(integrate.mock.calls.map(([input]) => basename(input.repoPath))).toEqual([
        basename(secondaryRepo),
        basename(primaryRepo),
      ]);
      expect(isolation).toMatchObject({
        phase: 'completed',
        resumeKind: null,
        repositories: [{ state: 'cleaned' }, { state: 'cleaned' }],
        roots: [
          { rootId: primaryRootId, repositoryOrdinal: expect.any(Number) },
          { rootId: secondaryRootId, repositoryOrdinal: expect.any(Number) },
        ],
      });
      for (const repo of [primaryRepo, secondaryRepo]) {
        expect(
          spawnSync('git', ['-C', repo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' })
            .stdout,
        ).toBe('2\n');
        expect(
          spawnSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).stdout,
        ).toBe('');
      }
      persistence.close();
    }, 30_000);

    it('resumes only remaining repository integrations without rerunning the Worker', async () => {
      const databaseDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-team-resume-db-'));
      const databasePath = join(databaseDirectory, 'test.sqlite3');
      cleanup.push(databaseDirectory);
      let persistence = new SqlitePersistenceClient(databasePath);
      const primaryRepo = realpathSync(
        mkdtempSync(join(tmpdir(), 'sprint-coder-team-resume-primary-')),
      );
      const secondaryRepo = realpathSync(
        mkdtempSync(join(tmpdir(), 'sprint-coder-team-resume-secondary-')),
      );
      const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-resume-worktrees-'));
      cleanup.push(primaryRepo, secondaryRepo, worktreesRoot);
      for (const [repo, label] of [
        [primaryRepo, 'primary'],
        [secondaryRepo, 'secondary'],
      ] as const) {
        expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
        writeFileSync(join(repo, 'README.md'), `${label}\n`);
        expect(spawnSync('git', ['-C', repo, 'add', 'README.md']).status).toBe(0);
        expect(
          spawnSync('git', [
            '-C',
            repo,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-q',
            '-m',
            'base',
          ]).status,
        ).toBe(0);
      }
      const project = persistence.createProject({
        name: 'Resumable repositories',
        folders: [
          {
            id: '30000000-0000-4000-8000-000000000001',
            path: primaryRepo,
            canonicalPath: primaryRepo,
            label: 'primary',
            role: 'primary',
            workspaceKey: '7'.repeat(64),
            rootIdentityDigest: 'e'.repeat(64),
          },
          {
            id: '30000000-0000-4000-8000-000000000002',
            path: secondaryRepo,
            canonicalPath: secondaryRepo,
            label: 'secondary',
            role: 'secondary',
            workspaceKey: '8'.repeat(64),
            rootIdentityDigest: 'f'.repeat(64),
          },
        ],
      });
      const task = persistence.createTask('Resumable multi-repository Mission', false, project.id);
      const runtime = new MultiRootWritingRuntime();
      const manager = new FailRepositoryOnceManager({ worktreesRoot }, 2);
      const leaderDraft = join(secondaryRepo, 'leader-draft.md');
      const integrateRepository = manager.integrate.bind(manager);
      const integrate = vi.spyOn(manager, 'integrate').mockImplementation((input) => {
        if (basename(input.repoPath) === basename(secondaryRepo))
          writeFileSync(leaderDraft, 'untracked Leader draft\n');
        return integrateRepository(input);
      });
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write both repositories once',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const reader = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'verify integrated repositories',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'resume a partial integration',
        doneCriteria: ['both repositories integrated'],
        steps: [
          {
            workerId: writer.id,
            objective: 'write both roots',
            doneCriteria: ['both outputs exist'],
            access: 'workspace-write',
          },
          {
            workerId: reader.id,
            objective: 'verify both roots',
            doneCriteria: ['both outputs inspected'],
            access: 'read-only',
          },
        ],
      });

      await waitFor(
        () => persistence.getTeamMission(mission.id).state === 'waiting_resume',
        20_000,
      );
      const executionId = mission.steps[0]!.executionId;
      const partialIsolation = persistence.getTeamExecutionIsolation(executionId);
      expect(partialIsolation).toMatchObject({
        phase: 'waiting_resume',
        resumeKind: 'integration',
        repositories: [{ state: 'ready' }, { state: 'integrated' }],
        reason: 'simulated primary integration conflict',
      });
      expect(persistence.getTeamExecutionIsolationCompletion(executionId)).not.toBeNull();
      expect(runtime.workspaceSets).toHaveLength(1);
      expect(persistence.listTeamAttempts(executionId)).toHaveLength(1);
      expect(
        spawnSync('git', ['-C', primaryRepo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' })
          .stdout,
      ).toBe('1\n');
      expect(
        spawnSync('git', ['-C', secondaryRepo, 'rev-list', '--count', 'HEAD'], {
          encoding: 'utf8',
        }).stdout,
      ).toBe('2\n');
      expect(integrate.mock.calls.map(([input]) => basename(input.repoPath))).toEqual([
        basename(secondaryRepo),
        basename(primaryRepo),
      ]);

      persistence.close();
      persistence = new SqlitePersistenceClient(databasePath);
      persistence.initializeMutationRecovery('resumed-instance', '2026-08-02T00:10:00.000Z');
      const resumedManager = new WorkerWorktreeManager({ worktreesRoot });
      const resumedIntegrate = vi.spyOn(resumedManager, 'integrate');
      const resumedRevalidate = vi.spyOn(resumedManager, 'revalidateIntegration');
      const resumedCoordinator = coordinatorWithWorktrees(persistence, runtime, resumedManager);
      persistence.recoverTeamsOnStartup('2026-08-02T00:10:01.000Z');
      writeFileSync(join(secondaryRepo, 'outside.txt'), 'changed after partial integration\n');
      expect(spawnSync('git', ['-C', secondaryRepo, 'add', 'outside.txt']).status).toBe(0);
      expect(
        spawnSync('git', [
          '-C',
          secondaryRepo,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-q',
          '-m',
          'external change',
        ]).status,
      ).toBe(0);
      await resumedCoordinator.resumeMission(task.id, mission.id);
      await waitFor(() => persistence.getTeamMission(mission.id).state === 'completed', 20_000);
      expect(readFileSync(leaderDraft, 'utf8')).toBe('untracked Leader draft\n');
      expect(
        spawnSync('git', ['-C', secondaryRepo, 'status', '--porcelain'], { encoding: 'utf8' })
          .stdout,
      ).toBe('?? leader-draft.md\n');
      expect(readFileSync(join(secondaryRepo, 'outside.txt'), 'utf8')).toBe(
        'changed after partial integration\n',
      );
      expect(runtime.workspaceSets).toHaveLength(1);
      expect(persistence.listTeamAttempts(executionId)).toHaveLength(1);
      expect(persistence.getTeamExecutionIsolationCompletion(executionId)).toBeNull();
      expect(resumedIntegrate.mock.calls.map(([input]) => basename(input.repoPath))).toEqual([
        basename(primaryRepo),
      ]);
      expect(resumedRevalidate.mock.calls.map(([input]) => basename(input.repoPath))).toEqual([
        basename(secondaryRepo),
      ]);
      expect(persistence.getTeamExecutionIsolation(executionId)).toMatchObject({
        phase: 'completed',
        resumeKind: null,
        repositories: [{ state: 'cleaned' }, { state: 'cleaned' }],
      });
      expect(
        spawnSync('git', ['-C', primaryRepo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' })
          .stdout,
      ).toBe('2\n');
      expect(
        spawnSync('git', ['-C', secondaryRepo, 'rev-list', '--count', 'HEAD'], {
          encoding: 'utf8',
        }).stdout,
      ).toBe('3\n');
      persistence.close();
    }, 45_000);

    it('makes a failed multi-repository Worker terminal instead of offering a broken resume', async () => {
      const persistence = createPersistence();
      const primaryRepo = realpathSync(mkdtempSync(join(tmpdir(), 'sprint-coder-team-primary-')));
      const secondaryRepo = realpathSync(
        mkdtempSync(join(tmpdir(), 'sprint-coder-team-secondary-')),
      );
      const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-worktrees-'));
      cleanup.push(primaryRepo, secondaryRepo, worktreesRoot);
      for (const repo of [primaryRepo, secondaryRepo]) {
        expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
        writeFileSync(join(repo, 'README.md'), 'base\n');
        expect(spawnSync('git', ['-C', repo, 'add', 'README.md']).status).toBe(0);
        expect(
          spawnSync('git', [
            '-C',
            repo,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-q',
            '-m',
            'base',
          ]).status,
        ).toBe(0);
      }
      const project = persistence.createProject({
        name: 'Failed multi-repository execution',
        folders: [
          {
            id: '32000000-0000-4000-8000-000000000001',
            path: primaryRepo,
            canonicalPath: primaryRepo,
            label: 'primary',
            role: 'primary',
            workspaceKey: '3'.repeat(64),
            rootIdentityDigest: '4'.repeat(64),
          },
          {
            id: '32000000-0000-4000-8000-000000000002',
            path: secondaryRepo,
            canonicalPath: secondaryRepo,
            label: 'secondary',
            role: 'secondary',
            workspaceKey: '5'.repeat(64),
            rootIdentityDigest: '6'.repeat(64),
          },
        ],
      });
      const task = persistence.createTask('Failed multi-repository Task', false, project.id);
      const runtime = new MultiRootWritingRuntime();
      runtime.completionStatus = 'failed';
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        new WorkerWorktreeManager({ worktreesRoot }),
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'report a failed repository write',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'attempt both repository writes',
        doneCriteria: ['result succeeds'],
        accessMode: 'workspace-write',
      });

      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        15_000,
      );
      expect(persistence.getTeamExecutionIsolation(submission.executionId)).toMatchObject({
        phase: 'quarantined',
        resumeKind: null,
        repositories: [{ state: 'quarantined' }, { state: 'quarantined' }],
      });
      expect(persistence.getTeamExecutionIsolationCompletion(submission.executionId)).toBeNull();
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { state: 'failed', terminalReason: 'worker_reported_failure' },
      ]);
      await expect(
        coordinator.resumeExecutionIntegration(task.id, submission.executionId),
      ).rejects.toThrow('Team execution is not waiting to resume');
      expect(existsSync(join(primaryRepo, 'worker-output.txt'))).toBe(false);
      expect(existsSync(join(secondaryRepo, 'worker-output.txt'))).toBe(false);
      persistence.close();
    }, 30_000);

    it('revalidates a no-change repository before resuming partial integration', async () => {
      const persistence = createPersistence();
      const primaryRepo = realpathSync(mkdtempSync(join(tmpdir(), 'sprint-coder-team-primary-')));
      const secondaryRepo = realpathSync(
        mkdtempSync(join(tmpdir(), 'sprint-coder-team-secondary-')),
      );
      const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-worktrees-'));
      cleanup.push(primaryRepo, secondaryRepo, worktreesRoot);
      for (const repo of [primaryRepo, secondaryRepo]) {
        expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
        writeFileSync(join(repo, 'README.md'), 'base\n');
        expect(spawnSync('git', ['-C', repo, 'add', 'README.md']).status).toBe(0);
        expect(
          spawnSync('git', [
            '-C',
            repo,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-q',
            '-m',
            'base',
          ]).status,
        ).toBe(0);
      }
      const project = persistence.createProject({
        name: 'No-change repository resume',
        folders: [
          {
            id: '31000000-0000-4000-8000-000000000001',
            path: primaryRepo,
            canonicalPath: primaryRepo,
            label: 'primary',
            role: 'primary',
            workspaceKey: '9'.repeat(64),
            rootIdentityDigest: '1'.repeat(64),
          },
          {
            id: '31000000-0000-4000-8000-000000000002',
            path: secondaryRepo,
            canonicalPath: secondaryRepo,
            label: 'secondary',
            role: 'secondary',
            workspaceKey: 'a'.repeat(64),
            rootIdentityDigest: '2'.repeat(64),
          },
        ],
      });
      const task = persistence.createTask('No-change repository Mission', false, project.id);
      const runtime = new PrimaryRootWritingRuntime();
      const manager = new FailRepositoryOnceManager({ worktreesRoot }, 2);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write only Primary',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const reader = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'verify the integrated repositories',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'resume while Secondary has no Worker changes',
        doneCriteria: ['Primary integrated'],
        steps: [
          {
            workerId: writer.id,
            objective: 'write Primary',
            doneCriteria: ['Primary output exists'],
            access: 'workspace-write',
          },
          {
            workerId: reader.id,
            objective: 'verify both repositories',
            doneCriteria: ['both repositories inspected'],
            access: 'read-only',
          },
        ],
      });

      await waitFor(
        () => persistence.getTeamMission(mission.id).state === 'waiting_resume',
        20_000,
      );
      const executionId = mission.steps[0]!.executionId;
      expect(persistence.getTeamExecutionIsolation(executionId)).toMatchObject({
        phase: 'waiting_resume',
        repositories: [{ state: 'ready' }, { state: 'integrated', workerHead: expect.any(String) }],
      });
      expect(runtime.workspaceSets).toHaveLength(1);
      expect(persistence.listTeamAttempts(executionId)).toHaveLength(1);

      writeFileSync(join(secondaryRepo, 'outside.txt'), 'unsealed after partial integration\n');
      await expect(coordinator.resumeMission(task.id, mission.id)).rejects.toThrow(
        'Workspace has changes outside the isolated Worker worktree',
      );
      expect(persistence.getTeamMission(mission.id).state).toBe('waiting_resume');
      expect(runtime.workspaceSets).toHaveLength(1);
      expect(persistence.listTeamAttempts(executionId)).toHaveLength(1);
      expect(existsSync(join(primaryRepo, 'worker-output.txt'))).toBe(false);
      persistence.close();
    }, 30_000);

    it('maps sibling Project folders in one repository into one isolated worktree', async () => {
      const persistence = createPersistence();
      const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sprint-coder-team-shared-repo-')));
      const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-shared-worktrees-'));
      cleanup.push(repo, worktreesRoot);
      const firstRoot = join(repo, 'test1');
      const secondRoot = join(repo, 'test2');
      mkdirSync(firstRoot);
      mkdirSync(secondRoot);
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      writeFileSync(join(firstRoot, 'README.md'), 'one\n');
      writeFileSync(join(secondRoot, 'README.md'), 'two\n');
      expect(spawnSync('git', ['-C', repo, 'add', '.']).status).toBe(0);
      expect(
        spawnSync('git', [
          '-C',
          repo,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-q',
          '-m',
          'base',
        ]).status,
      ).toBe(0);
      const project = persistence.createProject({
        name: 'Sibling folders',
        folders: [
          {
            id: '20000000-0000-4000-8000-000000000001',
            path: firstRoot,
            canonicalPath: firstRoot,
            label: 'test1',
            role: 'primary',
            workspaceKey: '5'.repeat(64),
            rootIdentityDigest: 'c'.repeat(64),
          },
          {
            id: '20000000-0000-4000-8000-000000000002',
            path: secondRoot,
            canonicalPath: secondRoot,
            label: 'test2',
            role: 'secondary',
            workspaceKey: '6'.repeat(64),
            rootIdentityDigest: 'd'.repeat(64),
          },
        ],
      });
      const task = persistence.createTask('Shared repository Mission', false, project.id);
      const runtime = new MultiRootWritingRuntime();
      const manager = new WorkerWorktreeManager({ worktreesRoot });
      const integrate = vi.spyOn(manager, 'integrate');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write both folders',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const reader = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'verify both folders',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'write then verify sibling folders',
        doneCriteria: ['both folders integrated'],
        steps: [
          {
            workerId: writer.id,
            objective: 'write both folders',
            doneCriteria: ['both outputs exist'],
            access: 'workspace-write',
          },
          {
            workerId: reader.id,
            objective: 'verify both folders',
            doneCriteria: ['both outputs inspected'],
            access: 'read-only',
          },
        ],
      });

      await waitFor(() => persistence.getTeamMission(mission.id).state === 'completed', 20_000);
      const isolation = persistence.getTeamExecutionIsolation(mission.steps[0]!.executionId);
      expect(isolation?.repositories).toHaveLength(1);
      expect(isolation?.roots.map(({ repositoryOrdinal }) => repositoryOrdinal)).toEqual([1, 1]);
      expect(runtime.workspaceSets[0]?.roots.map(({ path }) => path)).toEqual([
        expect.stringContaining(`${sep}test1`),
        expect.stringContaining(`${sep}test2`),
      ]);
      expect(integrate).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(firstRoot, 'worker-output.txt'), 'utf8')).toBe('test1\n');
      expect(readFileSync(join(secondRoot, 'worker-output.txt'), 'utf8')).toBe('test2\n');
      persistence.close();
    }, 30_000);

    it('quarantines a failed write result and integrates it only after manual resume', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Failed writable Mission');
      const runtime = new WorktreeWritingRuntime();
      runtime.completionStatus = 'failed';
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'preserve failed partial work',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'write safely',
        doneCriteria: ['output integrated after successful resume'],
        steps: [
          {
            workerId: writer.id,
            objective: 'perform isolated write',
            doneCriteria: ['worker-output.txt exists'],
            access: 'workspace-write',
          },
          {
            workerId: writer.id,
            objective: 'verify integrated write',
            doneCriteria: ['worker-output.txt is integrated'],
            access: 'read-only',
          },
        ],
      });

      await waitFor(
        () => persistence.getTeamMission(mission.id).state === 'waiting_resume',
        20_000,
      );

      const executionId = mission.steps[0]!.executionId;
      const quarantined = persistence.getTeamMissionWorktree(executionId);
      expect(persistence.getTeamExecution(executionId).state).toBe('waiting_resume');
      expect(persistence.listTeamAttempts(executionId)).toMatchObject([
        {
          ordinal: 1,
          state: 'failed',
          terminalReason: 'worker_reported_failure',
        },
      ]);
      expect(quarantined).toMatchObject({
        state: 'quarantined',
        changedFiles: ['worker-output.txt'],
        reason: expect.stringContaining('Worker reported failure before integration'),
      });
      expect(readFileSync(join(quarantined!.path, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      expect(existsSync(join(workspace, 'worker-output.txt'))).toBe(false);
      expect(
        spawnSync('git', ['-C', workspace, 'log', '-1', '--pretty=%s'], {
          encoding: 'utf8',
        }).stdout,
      ).toBe('base\n');

      runtime.completionStatus = 'succeeded';
      await coordinator.resumeMission(task.id, mission.id);
      await waitFor(() => persistence.getTeamMission(mission.id).state === 'completed', 5_000);

      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      expect(persistence.listTeamAttempts(executionId)).toMatchObject([
        { ordinal: 1, state: 'failed', terminalReason: 'worker_reported_failure' },
        { ordinal: 2, state: 'completed', startReason: 'manual_resume' },
      ]);
      expect(persistence.getTeamMissionWorktree(executionId)).toMatchObject({
        state: 'cleaned',
        changedFiles: ['worker-output.txt'],
      });
      expect(
        spawnSync('git', ['-C', workspace, 'rev-list', '--count', 'HEAD'], {
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe('2');
      persistence.close();
    }, 30_000);

    it('preserves both sides and waits for resume when the primary workspace overlaps the Worker', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Conflicting writable Mission');
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const runtime = new ConflictingWorktreeRuntime(workspace);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write in isolation',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'conflict safely',
        doneCriteria: ['no changes are lost'],
        steps: [
          {
            workerId: writer.id,
            objective: 'write while outside changes',
            doneCriteria: ['worker result preserved'],
            access: 'workspace-write',
          },
          {
            workerId: writer.id,
            objective: 'verify after resume',
            doneCriteria: ['conflict resolved'],
            access: 'read-only',
          },
        ],
      });

      await waitFor(
        () => persistence.getTeamMission(mission.id).state === 'waiting_resume',
        20_000,
      );

      const worktree = persistence.getTeamMissionWorktree(mission.steps[0]!.executionId);
      expect(readFileSync(join(workspace, 'worker-only.txt'), 'utf8')).toBe('external change\n');
      expect(worktree).toMatchObject({
        state: 'quarantined',
        changedFiles: ['worker-only.txt'],
        reason: expect.stringContaining('Workspace has changes'),
      });
      expect(readFileSync(join(worktree!.path, 'worker-only.txt'), 'utf8')).toBe(
        'preserve worker result\n',
      );
      expect(
        spawnSync('git', ['-C', workspace, 'log', '-1', '--pretty=%s'], {
          encoding: 'utf8',
        }).stdout,
      ).toBe('base\n');
      persistence.close();
    }, 30_000);

    it('tells the Leader a sequential Mission worktree conflict is blocked, naming the files (issue #852)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Conflicting sequential Mission worktree');
      const { worktreesRoot } = configureGitWorkspace(persistence, task.id);
      const runtime = new WorktreeWritingRuntime();
      const manager = new ConflictingIntegrationManager({ worktreesRoot });
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write in isolation',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'conflict in the Mission worktree',
        doneCriteria: ['blocked is reported'],
        steps: [
          {
            workerId: writer.id,
            objective: 'perform isolated write',
            doneCriteria: ['worker-output.txt exists'],
            access: 'workspace-write',
          },
          {
            workerId: writer.id,
            objective: 'verify after resume',
            doneCriteria: ['integrated output inspected'],
            access: 'read-only',
          },
        ],
      });
      await waitFor(
        () => persistence.getTeamMission(mission.id).state === 'waiting_resume',
        20_000,
      );
      const executionId = mission.steps[0]!.executionId;
      expect(persistence.getTeamMissionWorktree(executionId)).not.toBeNull();
      let cursor = 0;
      const reports: { executionId: string | null; content: string }[] = [];
      const deadline = Date.now() + 20_000;
      while (!reports.some((report) => report.executionId === executionId)) {
        expect(Date.now()).toBeLessThan(deadline);
        const result = (await executeTeamTool(
          coordinator,
          task.id,
          'team_wait_reports',
          {},
          {
            longPoll: true,
            longPollTimeoutMs: 1_000,
            longPollIntervalMs: 5,
            waitReportsCursor: {
              read: () => cursor,
              advance: (seq: number) => {
                cursor = Math.max(cursor, seq);
              },
            },
          },
        )) as { reports: readonly { executionId: string | null; content: string }[] };
        reports.push(...result.reports);
      }
      const content = JSON.parse(
        reports.find((report) => report.executionId === executionId)!.content,
      ) as { status: string; summary: string };
      expect(content.status).toBe('failed');
      expect(content.summary).toContain('README.md');
      expect(content.summary).toContain('waiting_resume');
      expect(content.summary).toContain('completedとして扱わないでください');
      persistence.close();
    }, 55_000);

    it('resumes idempotently when the app stops after Git integration but before checkpointing', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Crash-safe writable Mission');
      const { workspace, worktreesRoot, manager } = configureGitWorkspace(persistence, task.id);
      const firstRuntime = new WorktreeWritingRuntime();
      const crashingManager = new CrashAfterIntegrationManager({ worktreesRoot });
      const firstCoordinator = coordinatorWithWorktrees(persistence, firstRuntime, crashingManager);
      const writer = await firstCoordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write in isolation',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const reader = await firstCoordinator.hireWorker({
        taskId: task.id,
        role: 'reviewer',
        objective: 'verify integrated output',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const mission = await firstCoordinator.assignMission({
        taskId: task.id,
        objective: 'survive integration crash',
        doneCriteria: ['exactly one integrated change'],
        steps: [
          {
            workerId: writer.id,
            objective: 'perform isolated write',
            doneCriteria: ['worker-output.txt exists'],
            access: 'workspace-write',
          },
          {
            workerId: reader.id,
            objective: 'verify integrated output',
            doneCriteria: ['integrated output inspected'],
            access: 'read-only',
          },
        ],
      });
      await waitFor(
        () => persistence.getTeamMission(mission.id).state === 'waiting_resume',
        15_000,
      );
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      expect(persistence.getTeamMissionWorktree(mission.steps[0]!.executionId)).toMatchObject({
        state: 'quarantined',
        integratedHead: null,
        reason: 'simulated app crash after Git integration',
      });

      const resumedRuntime = new WorktreeWritingRuntime();
      const resumedCoordinator = coordinatorWithWorktrees(persistence, resumedRuntime, manager);
      resumedCoordinator.recoverOnStartup();
      await resumedCoordinator.resumeMission(task.id, mission.id);
      await waitFor(() => persistence.getTeamMission(mission.id).state === 'completed', 5_000);

      expect(
        spawnSync('git', ['-C', workspace, 'rev-list', '--count', 'HEAD'], {
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe('2');
      expect(
        persistence
          .listTeamAttempts(mission.steps[0]!.executionId)
          .map(({ startReason, state }) => ({
            startReason,
            state,
          })),
      ).toEqual([
        { startReason: 'initial', state: 'failed' },
        { startReason: 'manual_resume', state: 'completed' },
      ]);
      expect(persistence.checkTeamIntegrity()).toEqual({ sqlite: 'ok', inconsistencies: [] });
      persistence.close();
    }, 30_000);

    it('keeps a failed write step for manual resume and creates a fresh manual Attempt', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Writable Mission resume');
      const runtime = new FailOnceWorkerRuntime();
      writeInWorkspace(runtime);
      const { manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'implement safely',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'write then verify',
        doneCriteria: ['mission complete'],
        steps: [
          {
            workerId: worker.id,
            objective: 'make one bounded write',
            doneCriteria: ['write verified'],
            access: 'workspace-write',
          },
          {
            workerId: worker.id,
            objective: 'verify without writing',
            doneCriteria: ['verification reported'],
            access: 'read-only',
          },
        ],
      });

      await waitFor(
        () => persistence.getTeamMission(mission.id).state === 'waiting_resume',
        15_000,
      );
      const firstExecutionId = mission.steps[0]!.executionId;
      expect(runtime.executeCount).toBe(1);
      expect(persistence.getTeamExecution(firstExecutionId).state).toBe('waiting_resume');
      expect(persistence.listTeamAttempts(firstExecutionId)).toMatchObject([
        { ordinal: 1, state: 'failed', startReason: 'initial' },
      ]);

      await coordinator.resumeMission(task.id, mission.id);
      // The resumed write is finalized and integrated for real before the Mission completes.
      await waitFor(() => persistence.getTeamMission(mission.id).state === 'completed', 15_000);
      expect(runtime.executeCount).toBe(3);
      expect(runtime.contents[1]).toContain('まず今の状態を見て');
      expect(persistence.listTeamAttempts(firstExecutionId)).toMatchObject([
        { ordinal: 1, state: 'failed', startReason: 'initial' },
        { ordinal: 2, state: 'completed', startReason: 'manual_resume' },
      ]);
      expect(persistence.checkTeamIntegrity()).toEqual({
        sqlite: 'ok',
        inconsistencies: [],
      });
      persistence.close();
    }, 40_000);

    it('pauses the next Mission step when the workspace changed after its checkpoint', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Mission fingerprint recovery');
      const workspace = mkdtempSync(join(tmpdir(), 'sprint-coder-mission-recovery-'));
      cleanup.push(workspace);
      writeFileSync(join(workspace, 'tracked.txt'), 'checkpoint\n');
      expect(spawnSync('git', ['-C', workspace, 'init']).status).toBe(0);
      expect(spawnSync('git', ['-C', workspace, 'add', '.']).status).toBe(0);
      expect(
        spawnSync('git', [
          '-C',
          workspace,
          '-c',
          'user.name=Sprint Coder Test',
          '-c',
          'user.email=test@example.invalid',
          'commit',
          '-m',
          'checkpoint',
        ]).status,
      ).toBe(0);
      persistence.setWorkspace(task.id, workspace);
      const coordinator = new TeamCoordinator(persistence, new TestWorkerRuntime());
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'recovery worker',
        objective: 'resume safely',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const team = persistence.getTeamByTask(task.id)!;
      const leader = persistence.getTaskLeader(task.id);
      const mission = persistence.createTeamMission({
        teamId: team.id,
        createdByAgentId: leader.id,
        objective: 'checkpoint recovery',
        doneCriteria: ['both steps complete'],
        steps: [
          {
            workerId: worker.id,
            objective: 'first',
            doneCriteria: ['first done'],
            access: 'read-only',
          },
          {
            workerId: worker.id,
            objective: 'second',
            doneCriteria: ['second done'],
            access: 'read-only',
          },
        ],
        now: new Date().toISOString(),
      });
      persistence.transitionTeamMission(mission.id, 'running', new Date().toISOString());
      const first = mission.steps[0]!;
      persistence.transitionTeamExecution({
        executionId: first.executionId,
        to: 'queued',
        now: new Date().toISOString(),
        queueReason: 'global_concurrency',
      });
      persistence.transitionTeamExecution({
        executionId: first.executionId,
        to: 'running',
        now: new Date().toISOString(),
      });
      const dispatch = persistence.getTeamExecutionDispatch(first.executionId);
      persistence.transitionTeamTask(dispatch.teamTaskId, 'running', new Date().toISOString());
      const attempt = persistence.createTeamAttempt(first.executionId, new Date().toISOString());
      persistence.transitionTeamAttempt({
        attemptId: attempt.id,
        to: 'running',
        now: new Date().toISOString(),
      });
      const fingerprint = captureGitWorkspaceFingerprint(workspace);
      persistence.completeTeamMissionStep({
        executionId: first.executionId,
        attemptId: attempt.id,
        teamTaskId: dispatch.teamTaskId,
        agentId: worker.id,
        report: {
          status: 'completed',
          summary: 'first complete',
          findings: [],
          changedFiles: [],
          artifacts: [],
          verification: [{ name: 'test', outcome: 'pass' }],
          risks: [],
          nextActions: [],
          doneEvidence: [{ criterion: 'first done', evidence: 'verified' }],
        },
        doneEvidence: [{ criterion: 'first done', evidence: 'verified' }],
        checkpoint: {
          summary: 'first complete',
          changedFiles: [],
          ...fingerprint,
          recordedAt: new Date().toISOString(),
        },
        now: new Date().toISOString(),
      });

      writeFileSync(join(workspace, 'tracked.txt'), 'externally changed\n');
      new TeamCoordinator(persistence, new TestWorkerRuntime()).recoverOnStartup();
      const secondExecutionId = mission.steps[1]!.executionId;
      expect(persistence.getTeamExecution(secondExecutionId).state).toBe('waiting_resume');
      expect(persistence.getTeamMission(mission.id).state).toBe('waiting_resume');
      expect(persistence.listTeamAttempts(secondExecutionId)).toHaveLength(0);
      persistence.close();
    });
    it('updates Team Policy with optimistic revision and publishes canonical detail', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Team Policy');
      const team = persistence.promoteTaskToTeam(task.id);
      const published: ReturnType<TeamCoordinator['get']>[] = [];
      const coordinator = new TeamCoordinator(
        persistence,
        new TestWorkerRuntime(),
        (_taskId, detail) => {
          published.push(detail);
        },
      );
      const policy = {
        ...team.policy,
        maxAgentDepth: 3,
        maxConcurrentExecutions: 5,
        allowWorkerDirectMessages: false,
        budgetMode: 'unlimited' as const,
      };

      const detail = await coordinator.updatePolicy({
        taskId: task.id,
        policy,
        expectedRevision: team.revision,
      });

      expect(detail.team).toMatchObject({ policy, revision: team.revision + 1 });
      expect(published.at(-1)?.team).toMatchObject({
        id: team.id,
        policy,
        revision: team.revision + 1,
      });
      await expect(
        coordinator.updatePolicy({
          taskId: task.id,
          policy: team.policy,
          expectedRevision: team.revision,
        }),
      ).rejects.toBeInstanceOf(TeamConflictError);
      persistence.close();
    });

    it('pins a Team Skill Blueprint and enforces role, hierarchy, and required roles', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Blueprint Team');
      const coordinator = new TeamCoordinator(
        persistence,
        new TestWorkerRuntime(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        () => ({
          selection: {
            kind: 'team',
            ref: {
              source: 'created',
              skillId: 'company-team',
              digest: 'a'.repeat(64),
            },
          },
          name: 'Company Team',
          packagePath: '/managed/revisions/company-team',
          blueprint: {
            version: 1,
            kind: 'team',
            policy: {
              maxAgentDepth: 4,
              maxConcurrentExecutions: 8,
              allowWorkerDirectMessages: true,
              budgetMode: 'bounded',
            },
            leaderInstructions: 'Managerを先に採用する',
            roles: [
              {
                key: 'engineering-manager',
                title: '開発部長',
                parentKey: 'leader',
                responsibility: '開発を統括する',
                scope: ['apps/'],
                nonGoals: [],
                doneCriteria: ['報告する'],
                required: true,
                canDelegate: true,
              },
              {
                key: 'implementer',
                title: '実装担当',
                parentKey: 'engineering-manager',
                responsibility: '実装する',
                scope: ['apps/'],
                nonGoals: [],
                doneCriteria: ['テストする'],
                required: true,
                canDelegate: false,
              },
            ],
          },
        }),
      );

      await expect(
        coordinator.hireWorker({
          taskId: task.id,
          role: '任意の役職',
          objective: '実装',
          contextInheritancePolicy: 'summary',
          writeCapable: false,
        }),
      ).rejects.toThrow('blueprintRoleKey');

      const manager = await coordinator.hireWorker(
        {
          taskId: task.id,
          role: '開発部長',
          objective: '統括',
          contextInheritancePolicy: 'summary',
          writeCapable: false,
          blueprintRoleKey: 'engineering-manager',
        },
        {
          maxDirectChildren: 3,
          maxDelegationLevels: 3,
          allowManagerChildren: false,
        },
      );
      expect(persistence.getTeamByTask(task.id)?.state).toBe('forming');

      const implementer = await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: '実装担当',
          objective: '実装',
          contextInheritancePolicy: 'summary',
          writeCapable: true,
          blueprintRoleKey: 'implementer',
        },
        manager.id,
      );
      expect(persistence.getTeamByTask(task.id)?.state).toBe('active');
      expect(persistence.getTeamBlueprint(manager.teamId!)?.selection.ref.digest).toBe(
        'a'.repeat(64),
      );

      await coordinator.sendToWorker({
        taskId: task.id,
        targetAgentId: implementer.id,
        content: 'implement once',
      });
      await coordinator.sendToWorker({
        taskId: task.id,
        targetAgentId: manager.id,
        content: 'manage once',
      });
      expect(persistence.getTeamByTask(task.id)?.state).toBe('completed');

      const replacementManager = await coordinator.hireWorker(
        {
          taskId: task.id,
          role: '開発部長',
          objective: 'もう一度統括',
          contextInheritancePolicy: 'summary',
          writeCapable: false,
          blueprintRoleKey: 'engineering-manager',
        },
        {
          maxDirectChildren: 3,
          maxDelegationLevels: 3,
          allowManagerChildren: false,
        },
      );
      expect(persistence.getTeamByTask(task.id)?.state).toBe('forming');
      expect(replacementManager.state).toBe('ready');
      expect(coordinator.get(task.id)?.workers.find(({ id }) => id === manager.id)?.state).toBe(
        'stopped',
      );
      expect(coordinator.get(task.id)?.workers.find(({ id }) => id === implementer.id)?.state).toBe(
        'stopped',
      );
      const replacementImplementer = await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: '実装担当',
          objective: 'もう一度実装',
          contextInheritancePolicy: 'summary',
          writeCapable: true,
          blueprintRoleKey: 'implementer',
        },
        replacementManager.id,
      );
      expect(replacementImplementer.state).toBe('ready');
      expect(persistence.getTeamByTask(task.id)?.state).toBe('active');
      persistence.close();
    });

    it('starts five Workers sequentially and returns each result to the Leader', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Team');
      const runtime = new TestWorkerRuntime();
      const events: number[] = [];
      const coordinator = new TeamCoordinator(persistence, runtime, (_taskId, detail) => {
        events.push(detail.workers.length);
      });

      const workers = await Promise.all(
        ['researcher', 'implementer', 'reviewer', 'verifier', 'documenter'].map((role) =>
          coordinator.hireWorker({
            taskId: task.id,
            role,
            objective: `${role} objective`,
            contextInheritancePolicy: 'summary',
            writeCapable: false,
          }),
        ),
      );
      expect(runtime.maxActiveStarts).toBe(1);
      expect(workers.map(({ state }) => state)).toEqual([
        'ready',
        'ready',
        'ready',
        'ready',
        'ready',
      ]);
      expect(workers.every(({ engine }) => engine === 'mock')).toBe(true);
      expect(
        persistence
          .getTeamBudgetStatus(workers[0]!.teamId)
          .find(({ scope, kind }) => scope === 'global' && kind === 'spawnSlots'),
      ).toMatchObject({ committed: 0, reserved: 0 });
      for (const worker of workers)
        await coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: worker.id,
          content: `request for ${worker.role}`,
        });

      const detail = coordinator.get(task.id);
      expect(detail?.team.state).toBe('completed');
      expect(
        detail?.workers.filter(({ kind }) => kind === 'worker').map(({ state }) => state),
      ).toEqual(['done', 'done', 'done', 'done', 'done']);
      expect(detail?.messages).toHaveLength(10);
      expect(
        detail?.messages.filter(
          ({ sourceKind, targetKind }) => sourceKind === 'worker' && targetKind === 'leader',
        ),
      ).toHaveLength(5);
      expect(events.length).toBeGreaterThanOrEqual(6);
      persistence.close();
    });

    it.each(['team stop', 'turn abort'] as const)(
      'does not register or start a paced Worker after %s',
      async (interruption) => {
        const persistence = createPersistence();
        try {
          const task = persistence.createTask('stop during Worker pacing');
          const runtime = new TestWorkerRuntime();
          const startWorker = vi.spyOn(runtime, 'start');
          const coordinator = new TeamCoordinator(persistence, runtime);
          const request = {
            taskId: task.id,
            role: 'Worker',
            objective: 'Complete the assigned task',
            contextInheritancePolicy: 'summary' as const,
            writeCapable: false,
          };
          await coordinator.hireWorker(request);
          const controller = new AbortController();
          const pending = coordinator
            .hireWorker(request, null, {
              delayMs: 25,
              signal: controller.signal,
            })
            .catch((error: unknown) => error);

          if (interruption === 'team stop') {
            await coordinator.stopAll(task.id);
            expect(await pending).toBeInstanceOf(TeamHireRevokedError);
          } else {
            controller.abort();
            expect(await pending).toMatchObject({ name: 'AbortError' });
          }
          expect(startWorker).toHaveBeenCalledTimes(1);
          expect(
            coordinator.get(task.id)?.workers.filter(({ kind }) => kind === 'worker'),
          ).toHaveLength(1);
        } finally {
          persistence.close();
        }
      },
    );

    it('rejects a pending hire when Stop all arrives during model validation', async () => {
      const persistence = createPersistence();
      try {
        const task = persistence.createTask('stop during Worker model check');
        const runtime = new TestWorkerRuntime();
        const startWorker = vi.spyOn(runtime, 'start');
        let releaseValidation!: () => void;
        let enterValidation!: () => void;
        const entered = new Promise<void>((resolve) => (enterValidation = resolve));
        const validation = new Promise<void>((resolve) => (releaseValidation = resolve));
        const coordinator = new TeamCoordinator(
          persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          undefined,
          async () => {
            enterValidation();
            await validation;
          },
        );
        const request = {
          taskId: task.id,
          role: 'Worker',
          objective: 'Complete the assigned task',
          contextInheritancePolicy: 'summary' as const,
          writeCapable: false,
        };
        const ready = await coordinator.hireWorker(request);
        const pending = coordinator
          .hireWorker({
            ...request,
            modelSelection: {
              connectionId: 'builtin:codex-cli',
              requestedProvider: 'openai',
              requestedModel: 'gpt-5.6-sol',
            },
          })
          .catch((error: unknown) => error);
        await entered;

        const stopped = coordinator.stopAll(task.id);
        releaseValidation();

        const [result, detail] = await Promise.all([pending, stopped]);
        expect(result).toBeInstanceOf(TeamHireRevokedError);
        expect(
          detail.workers
            .filter(({ kind }) => kind === 'worker')
            .map(({ id, state }) => ({ id, state })),
        ).toEqual([{ id: ready.id, state: 'stopped' }]);
        expect(startWorker).toHaveBeenCalledTimes(1);
        expect(
          persistence
            .listTeamV2Activity(detail.team.id)
            .filter(({ type }) => type === 'worker_hired'),
        ).toHaveLength(1);
      } finally {
        persistence.close();
      }
    });

    it('allows an explicitly identified Manager to hire a child within persisted policy', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Manager delegation');
      const validateModelSelection = vi.fn();
      const coordinator = new TeamCoordinator(
        persistence,
        new TestWorkerRuntime(),
        undefined,
        undefined,
        undefined,
        undefined,
        validateModelSelection,
      );
      const team = persistence.promoteTaskToTeam(task.id);

      const manager = await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: '部長',
          objective: '実装部門を管理する',
          contextInheritancePolicy: 'summary',
          writeCapable: false,
        },
        team.leaderAgentId,
        {
          maxDirectChildren: 2,
          maxDelegationLevels: 2,
          allowManagerChildren: false,
        },
      );
      const child = await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: '実装担当',
          objective: '機能を実装する',
          contextInheritancePolicy: 'selected_items',
          writeCapable: true,
        },
        manager.id,
      );
      const sibling = await coordinator.hireWorker({
        taskId: task.id,
        role: '別部門',
        objective: '別の作業をする',
        contextInheritancePolicy: 'summary',
        writeCapable: false,
      });

      expect(manager).toMatchObject({
        parentAgentId: team.leaderAgentId,
        depth: 1,
        canDelegate: true,
      });
      expect(child).toMatchObject({
        parentAgentId: manager.id,
        depth: 2,
        canDelegate: false,
      });
      await coordinator.sendAgentMessageAs(
        task.id,
        sibling.id,
        team.leaderAgentId,
        '別部門だけの非公開メッセージ',
      );
      const childView = coordinator.getForAgent(task.id, child.id);
      expect(childView?.workers.map(({ id }) => id)).toEqual(
        expect.arrayContaining([team.leaderAgentId, manager.id, child.id]),
      );
      expect(childView?.workers.map(({ id }) => id)).not.toContain(sibling.id);
      expect(childView?.messages).toEqual([]);
      expect(childView?.budgets).toEqual([]);
      expect(
        coordinator.getForAgent(task.id, manager.id)?.workers.map(({ id }) => id),
      ).not.toContain(sibling.id);
      const agentsBeforeRejectedHire = persistence.getTeamSnapshot(team.id).agents;
      const budgetsBeforeRejectedHire = persistence.getTeamBudgetStatus(team.id);
      await expect(
        coordinator.hireWorkerAs(
          {
            taskId: task.id,
            role: '偽Manager',
            objective: '許可なく再委譲する',
            contextInheritancePolicy: 'none',
            writeCapable: false,
            modelSelection: {
              connectionId: 'builtin:codex-cli',
              requestedProvider: 'openai',
              requestedModel: 'gpt-5.6-sol',
            },
          },
          child.id,
        ),
      ).rejects.toThrow('Only a Manager with canDelegate');
      expect(validateModelSelection).not.toHaveBeenCalled();
      expect(persistence.getTeamSnapshot(team.id).agents).toEqual(agentsBeforeRejectedHire);
      expect(persistence.getTeamBudgetStatus(team.id)).toEqual(budgetsBeforeRejectedHire);
      const submission = await coordinator.assignTaskAs(
        {
          taskId: task.id,
          targetAgentId: child.id,
          content: 'Managerからの正式な依頼',
          doneCriteria: ['結果をManagerへ報告する'],
        },
        manager.id,
      );
      expect(persistence.getTeamExecution(submission.executionId)).toMatchObject({
        createdByAgentId: manager.id,
        assigneeAgentId: child.id,
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
      );
      expect(coordinator.get(task.id)?.executions).toEqual([
        expect.objectContaining({
          id: submission.executionId,
          assigneeAgentId: child.id,
          createdByAgentId: manager.id,
          state: 'completed',
          instructionPreview: 'Managerからの正式な依頼',
          connectionId: null,
        }),
      ]);
      expect(coordinator.get(task.id)?.activities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'worker_hired',
            actorRole: '部長',
            subjectRole: '実装担当',
          }),
          expect.objectContaining({
            type: 'task_assigned',
            actorRole: '部長',
            subjectRole: '実装担当',
            executionId: submission.executionId,
          }),
          expect.objectContaining({
            type: 'execution_finished',
            subjectRole: '実装担当',
            status: 'completed',
          }),
        ]),
      );
      expect(coordinator.listWorkerReports(task.id, 0, manager.id)).toEqual([
        expect.objectContaining({
          sourceAgentId: child.id,
          targetAgentId: manager.id,
        }),
      ]);
      await coordinator.sendAgentMessageAs(
        task.id,
        child.id,
        manager.id,
        'これは通常連絡であり終端reportではない',
      );
      const terminalReportSeq = coordinator.listWorkerReports(task.id, 0, manager.id)[0]?.seq ?? 0;
      expect(coordinator.listWorkerReports(task.id, terminalReportSeq, manager.id)).toEqual([]);
      await expect(
        coordinator.assignTaskAs(
          {
            taskId: task.id,
            targetAgentId: sibling.id,
            content: '別部門へ越権する',
            doneCriteria: [],
          },
          manager.id,
        ),
      ).rejects.toThrow('direct child');
      persistence.close();
    });

    it('supports Leader 1 → SubLeader 3 → Worker 6 and queues the ninth execution', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-ten-agent-'));
      cleanup.push(directory);
      const databasePath = join(directory, 'test.sqlite3');
      const persistence = new SqlitePersistenceClient(databasePath);
      const task = persistence.createTask('Ten Agent hierarchy');
      const runtime = new BlockingWorkerRuntime();
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        () => undefined,
        () => new Date(),
        120_000,
        new TeamExecutionScheduler(8),
      );
      const team = persistence.promoteTaskToTeam(task.id);
      const managers = [];
      const childrenByManager = new Map<
        string,
        Awaited<ReturnType<typeof coordinator.hireWorkerAs>>[]
      >();

      for (let managerIndex = 0; managerIndex < 3; managerIndex += 1) {
        const manager = await coordinator.hireWorkerAs(
          {
            taskId: task.id,
            role: `SubLeader-${managerIndex + 1}`,
            objective: '直属Workerを2名管理する',
            contextInheritancePolicy: 'summary',
            writeCapable: false,
          },
          team.leaderAgentId,
          {
            maxDirectChildren: 2,
            maxDelegationLevels: 1,
            allowManagerChildren: false,
          },
        );
        managers.push(manager);
        const children = [];
        for (let childIndex = 0; childIndex < 2; childIndex += 1)
          children.push(
            await coordinator.hireWorkerAs(
              {
                taskId: task.id,
                role: `Worker-${managerIndex + 1}-${childIndex + 1}`,
                objective: '担当作業を完了する',
                contextInheritancePolicy: 'summary',
                writeCapable: false,
              },
              manager.id,
            ),
          );
        childrenByManager.set(manager.id, children);
      }

      const snapshot = persistence.getTeamSnapshot(team.id);
      expect(snapshot.agents).toHaveLength(10);
      expect(snapshot.agents.filter(({ depth }) => depth === 0)).toHaveLength(1);
      expect(snapshot.agents.filter(({ depth }) => depth === 1)).toHaveLength(3);
      expect(snapshot.agents.filter(({ depth }) => depth === 2)).toHaveLength(6);
      for (const manager of managers) {
        expect(manager).toMatchObject({
          parentAgentId: team.leaderAgentId,
          depth: 1,
          canDelegate: true,
          managerPolicy: {
            maxDirectChildren: 2,
            maxDelegationDepth: 2,
            allowManagerChildren: false,
          },
        });
        const children = childrenByManager.get(manager.id) ?? [];
        expect(children).toHaveLength(2);
        expect(children).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ parentAgentId: manager.id, depth: 2, canDelegate: false }),
            expect.objectContaining({ parentAgentId: manager.id, depth: 2, canDelegate: false }),
          ]),
        );
      }
      const firstManager = managers[0]!;
      const otherBranchChild = childrenByManager.get(managers[1]!.id)![0]!;
      await expect(
        coordinator.assignTaskAs(
          {
            taskId: task.id,
            targetAgentId: otherBranchChild.id,
            content: '他部門へ越権割当',
            doneCriteria: ['拒否される'],
          },
          firstManager.id,
        ),
      ).rejects.toThrow('direct child');

      const submissions: Awaited<ReturnType<TeamCoordinator['assignTask']>>[] = [];
      for (const manager of managers) {
        submissions.push(
          await coordinator.assignTask({
            taskId: task.id,
            targetAgentId: manager.id,
            content: `${manager.role}の統括報告`,
            doneCriteria: ['終端報告する'],
          }),
        );
        for (const child of childrenByManager.get(manager.id) ?? [])
          submissions.push(
            await coordinator.assignTaskAs(
              {
                taskId: task.id,
                targetAgentId: child.id,
                content: `${child.role}の担当作業`,
                doneCriteria: ['終端報告する'],
              },
              manager.id,
            ),
          );
      }
      expect(submissions).toHaveLength(9);
      await waitFor(() => runtime.activeExecutions === 8);
      expect(
        persistence.listTeamExecutions(team.id).filter(({ state }) => state === 'running'),
      ).toHaveLength(8);
      expect(
        persistence.listTeamExecutions(team.id).filter(({ state }) => state === 'queued'),
      ).toHaveLength(1);

      for (const release of runtime.releases.splice(0, 8)) release();
      await waitFor(() => runtime.activeExecutions === 1 && runtime.releases.length === 1);
      runtime.releases.shift()?.();
      await waitFor(() =>
        persistence.listTeamExecutions(team.id).every(({ state }) => state === 'completed'),
      );
      expect(coordinator.listWorkerReports(task.id, 0)).toHaveLength(3);
      for (const manager of managers)
        expect(coordinator.listWorkerReports(task.id, 0, manager.id)).toHaveLength(2);

      const budgets = persistence.getTeamBudgetStatus(team.id);
      expect(
        budgets.filter(({ scope, kind }) => scope === 'worker' && kind === 'spawnSlots'),
      ).toHaveLength(0);
      for (const scope of ['global', 'team'] as const)
        expect(
          budgets.find(
            ({ scope: candidate, kind }) => candidate === scope && kind === 'spawnSlots',
          ),
        ).toMatchObject({ committed: 0, reserved: 0 });
      persistence.close();

      const reopened = new SqlitePersistenceClient(databasePath);
      expect(reopened.getTeamSnapshot(team.id).agents).toHaveLength(10);
      expect(reopened.listTeamExecutions(team.id)).toHaveLength(9);
      expect(reopened.listTeamExecutions(team.id).every(({ state }) => state === 'completed')).toBe(
        true,
      );
      reopened.close();
    });

    it('keeps child Manager delegation inside the parent ceiling with distinct error codes', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Delegation error codes');
      const coordinator = new TeamCoordinator(persistence, new TestWorkerRuntime());
      const team = persistence.promoteTaskToTeam(task.id);
      const parent = await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: 'Parent Manager',
          objective: 'Delegate one level',
          contextInheritancePolicy: 'summary',
          writeCapable: false,
        },
        team.leaderAgentId,
        {
          maxDirectChildren: 2,
          maxDelegationLevels: 1,
          allowManagerChildren: true,
        },
      );

      await expect(
        coordinator.hireWorkerAs(
          {
            taskId: task.id,
            role: 'Escaping Manager',
            objective: 'Attempt to exceed the parent ceiling',
            contextInheritancePolicy: 'summary',
            writeCapable: false,
          },
          parent.id,
          {
            maxDirectChildren: 1,
            maxDelegationLevels: 1,
            allowManagerChildren: false,
          },
        ),
      ).rejects.toMatchObject({ code: 'manager_delegation_limit' });
      await expect(
        coordinator.hireWorkerAs(
          {
            taskId: task.id,
            role: 'Too deep',
            objective: 'Attempt to exceed Team depth',
            contextInheritancePolicy: 'summary',
            writeCapable: false,
          },
          team.leaderAgentId,
          {
            maxDirectChildren: 1,
            maxDelegationLevels: 4,
            allowManagerChildren: false,
          },
        ),
      ).rejects.toMatchObject({ code: 'team_depth_limit' });
      expect(persistence.getTeamSnapshot(team.id).agents).toHaveLength(2);
      persistence.close();
    });

    it('rejects a zero-level relative Manager policy before creating an Agent', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Manager absolute delegation depth');
      const coordinator = new TeamCoordinator(persistence, new TestWorkerRuntime());
      const team = persistence.promoteTaskToTeam(task.id);

      await expect(
        coordinator.hireWorkerAs(
          {
            taskId: task.id,
            role: '調査部長',
            objective: '直属Workerへ再委譲する',
            contextInheritancePolicy: 'summary',
            writeCapable: false,
          },
          team.leaderAgentId,
          {
            maxDirectChildren: 2,
            maxDelegationLevels: 0,
            allowManagerChildren: false,
          },
        ),
      ).rejects.toThrow('maxDelegationLevels must be a positive integer');
      expect(persistence.getTeamSnapshot(team.id).agents).toHaveLength(1);
      persistence.close();
    });

    it('requires re-hiring a legacy Manager whose persisted ceiling equals its own depth', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Legacy Manager re-hire');
      const team = persistence.promoteTaskToTeam(task.id);
      const legacyManager = persistence.registerTeamWorker({
        teamId: team.id,
        role: 'Legacy Manager',
        objective: 'Old absolute-depth contract',
        parentCapabilityCeiling: {
          entries: [],
          maxWorkerDepth: 0,
          maxConcurrentWorkers: 2,
        },
        contextInheritancePolicy: 'summary',
        parentAgentId: team.leaderAgentId,
        canDelegate: true,
        managerPolicy: {
          maxDirectChildren: 2,
          maxDelegationDepth: 1,
          allowManagerChildren: false,
        },
      });
      const coordinator = new TeamCoordinator(persistence, new TestWorkerRuntime());

      await expect(
        coordinator.hireWorkerAs(
          {
            taskId: task.id,
            role: 'Blocked child',
            objective: 'Must not inherit auto-granted authority',
            contextInheritancePolicy: 'summary',
            writeCapable: false,
          },
          legacyManager.id,
        ),
      ).rejects.toMatchObject({
        code: 'manager_delegation_limit',
        message: expect.stringContaining('re-hire'),
        details: { requiresRehire: true },
      });
      expect(persistence.getTeamSnapshot(team.id).agents).toHaveLength(2);
      persistence.close();
    });

    it('reports Worker admission waits from real queued rows while other Workers run', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Worker admission');
      const runtime = new BlockingWorkerRuntime();
      const scheduler = new TeamExecutionScheduler(4);
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        () => undefined,
        () => new Date(),
        120_000,
        scheduler,
      );
      const held = await coordinator.hireWorker({
        taskId: task.id,
        role: 'held',
        objective: 'held',
        contextInheritancePolicy: 'summary',
        writeCapable: false,
      });
      const other = await coordinator.hireWorker({
        taskId: task.id,
        role: 'other',
        objective: 'other',
        contextInheritancePolicy: 'summary',
        writeCapable: false,
      });
      let releaseFence!: () => void;
      const fence = new Promise<void>((resolve) => {
        releaseFence = resolve;
      });
      // Models a previous run whose durable result is settled but whose scheduler cleanup is not.
      scheduler.submit({
        executionId: 'retiring-run',
        workerId: held.id,
        teamId: held.teamId,
        teamLimit: 4,
        run: () => fence,
      });
      const queued = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: held.id,
        content: 'held work',
        doneCriteria: ['runtime completes'],
      });
      await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: other.id,
        content: 'other work',
        doneCriteria: ['runtime completes'],
      });
      await waitFor(() => runtime.contents.includes('other work'));
      expect(runtime.contents).toEqual(['other work']);
      expect(
        coordinator.get(task.id)?.executions.find((row) => row.id === queued.executionId),
      ).toMatchObject({ state: 'queued', waitingForWorker: true, workerQueueDepth: 1 });
      expect(
        coordinator
          .getForAgent(task.id, held.id)
          ?.executions.find((row) => row.id === queued.executionId)?.waitingForWorker,
      ).toBe(true);
      releaseFence();
      await waitFor(() => runtime.contents.includes('held work'));
      expect(
        coordinator.get(task.id)?.executions.find((row) => row.id === queued.executionId),
      ).toMatchObject({ state: 'running', waitingForWorker: false, workerQueueDepth: 0 });
      for (const release of runtime.releases.splice(0)) release();
      await waitFor(() =>
        persistence.listTeamExecutions(held.teamId).every((row) => row.state === 'completed'),
      );
      persistence.close();
    });

    it('returns durable execution IDs before completion and runs no more in parallel than Settings allows', async () => {
      const persistence = createPersistence();
      // Settings > Team: the app-wide limit, read by the coordinator's own scheduler.
      persistence.setTeamMaxConcurrentExecutions(8);
      const task = persistence.createTask('Eight parallel executions');
      const runtime = new BlockingWorkerRuntime();
      const coordinator = new TeamCoordinator(persistence, runtime);
      const workers = [];
      for (let index = 0; index < 10; index += 1)
        workers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role: `worker-${index}`,
            objective: `objective-${index}`,
            contextInheritancePolicy: 'summary',
            writeCapable: false,
          }),
        );

      const submissions = await Promise.all(
        workers.map((worker) =>
          coordinator.assignTask({
            taskId: task.id,
            targetAgentId: worker.id,
            content: `execute-${worker.role}`,
            doneCriteria: ['runtime completes'],
          }),
        ),
      );
      expect(new Set(submissions.map(({ executionId }) => executionId)).size).toBe(10);
      await waitFor(() => runtime.activeExecutions === 8);
      expect(runtime.maxActiveExecutions).toBe(8);
      const teamId = workers[0]!.teamId;
      expect(
        persistence.listTeamExecutions(teamId).filter(({ state }) => state === 'running'),
      ).toHaveLength(8);
      expect(
        persistence.listTeamExecutions(teamId).filter(({ state }) => state === 'queued'),
      ).toHaveLength(2);

      for (const release of runtime.releases.splice(0, 8)) release();
      await waitFor(() => runtime.releases.length === 2 && runtime.activeExecutions === 2);
      for (const release of runtime.releases.splice(0)) release();
      await waitFor(() =>
        persistence.listTeamExecutions(teamId).every(({ state }) => state === 'completed'),
      );
      expect(
        persistence
          .listTeamExecutions(teamId)
          .every((execution) => persistence.listTeamAttempts(execution.id).length === 1),
      ).toBe(true);
      expect(
        persistence
          .getTeamSnapshot(teamId)
          .messages.filter(({ executionId }) => executionId !== null),
      ).toHaveLength(20);
      persistence.close();
    });

    it('applies a Team policy change to executions already queued, raised or lowered', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Policy change while queued');
      const runtime = new BlockingWorkerRuntime();
      const coordinator = new TeamCoordinator(persistence, runtime);
      const workers = [];
      for (let index = 0; index < 6; index += 1)
        workers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role: `worker-${index}`,
            objective: `objective-${index}`,
            contextInheritancePolicy: 'summary',
            writeCapable: false,
          }),
        );
      const teamId = workers[0]!.teamId;
      const setLimit = async (maxConcurrentExecutions: number) => {
        const team = persistence.getTeam(teamId);
        await coordinator.updatePolicy({
          taskId: task.id,
          policy: { ...team.policy, maxConcurrentExecutions },
          expectedRevision: team.revision,
        });
      };
      await setLimit(2);
      for (const worker of workers)
        await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: worker.id,
          content: `execute-${worker.role}`,
          doneCriteria: ['runtime completes'],
        });
      await waitFor(() => runtime.activeExecutions === 2);

      // Raised: queued work starts without anything finishing first.
      await setLimit(4);
      await waitFor(() => runtime.activeExecutions === 4);

      // Lowered: the running four finish, then only one runs at a time.
      await setLimit(1);
      for (const release of runtime.releases.splice(0)) release();
      await waitFor(() => runtime.activeExecutions === 1 && runtime.releases.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(runtime.activeExecutions).toBe(1);
      expect(
        persistence.listTeamExecutions(teamId).filter(({ state }) => state === 'queued'),
      ).toHaveLength(1);
      for (let round = 0; round < 2; round += 1) {
        for (const release of runtime.releases.splice(0)) release();
        await waitFor(
          () =>
            runtime.releases.length === 1 ||
            persistence.listTeamExecutions(teamId).every(({ state }) => state === 'completed'),
        );
        expect(runtime.activeExecutions).toBeLessThanOrEqual(1);
      }
      await waitFor(() =>
        persistence.listTeamExecutions(teamId).every(({ state }) => state === 'completed'),
      );
      persistence.close();
    });

    it('lets two Leaders hire at once under an app-wide limit of 1', async () => {
      const persistence = createPersistence();
      persistence.setTeamMaxConcurrentExecutions(1);
      const runtime = new TestWorkerRuntime();
      const coordinator = new TeamCoordinator(persistence, runtime);
      const tasks = [persistence.createTask('First Team'), persistence.createTask('Second Team')];
      // A start-up slot is not an execution: both starts overlap, and neither hire fails.
      const hired = await Promise.all(
        tasks.map((task, index) =>
          coordinator.hireWorker({
            taskId: task.id,
            role: `worker-${index}`,
            objective: 'start alongside another Team',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          }),
        ),
      );
      expect(runtime.maxActiveStarts).toBe(2);
      expect(hired.map(({ state }) => state)).toEqual(['ready', 'ready']);
      persistence.close();
    });

    it('steers and cancels queued executions before they consume a runtime slot', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Queued execution control');
      const runtime = new BlockingWorkerRuntime();
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        () => undefined,
        () => new Date(),
        120_000,
        new TeamExecutionScheduler(1),
      );
      const workers = [];
      for (const role of ['first', 'steered', 'canceled'])
        workers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role,
            objective: role,
            contextInheritancePolicy: 'summary',
            writeCapable: false,
          }),
        );
      const [first, steered, canceled] = await Promise.all(
        workers.map((worker) =>
          coordinator.assignTask({
            taskId: task.id,
            targetAgentId: worker.id,
            content: `initial-${worker.role}`,
            doneCriteria: ['runtime completes'],
          }),
        ),
      );
      if (first === undefined || steered === undefined || canceled === undefined)
        throw new Error('Expected three submissions');
      await waitFor(() => runtime.activeExecutions === 1);

      await expect(
        coordinator.steerExecution(task.id, steered.executionId, 'revised-steered'),
      ).resolves.toMatchObject({ executionId: steered.executionId, state: 'queued' });
      await expect(
        coordinator.cancelExecution(task.id, canceled.executionId),
      ).resolves.toMatchObject({ executionId: canceled.executionId, state: 'canceled' });
      expect(persistence.getTeamExecution(steered.executionId).instruction).toMatchObject({
        revision: 2,
        content: 'revised-steered',
      });
      expect(persistence.listTeamAttempts(canceled.executionId)).toHaveLength(0);

      runtime.releases.shift()?.();
      await waitFor(() => runtime.contents.includes('revised-steered'));
      expect(runtime.contents).toEqual(['initial-first', 'revised-steered']);
      runtime.releases.shift()?.();
      await waitFor(() => persistence.getTeamExecution(steered.executionId).state === 'completed');
      expect(persistence.getTeamExecution(canceled.executionId).state).toBe('canceled');
      const canceledMessage = persistence
        .getTeamSnapshot(workers[0]!.teamId)
        .messages.find(({ executionId }) => executionId === canceled.executionId);
      expect(canceledMessage).toBeDefined();
      expect(persistence.getTeamDelivery(canceledMessage!.id)?.state).toBe('failed');
      persistence.close();
    });

    it('carries earlier Agent work into a restarted execution without requiring a read tool', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Execution context continuity');
      const runtime = new InterruptibleWorkerRuntime();
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: '論点整理',
        objective: 'AI便益論を整理する',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'AI便益論の論点を作成してください。',
        doneCriteria: ['論点を作成する'],
      });
      await waitFor(() => runtime.contents.length === 1);
      const team = persistence.getTeamByTask(task.id);
      if (team === null) throw new Error('Expected active Team');
      await coordinator.sendAgentMessageAs(
        task.id,
        worker.id,
        team.leaderAgentId,
        'AIの便益は生産性向上と知識アクセスの改善です。',
      );
      await coordinator.steerExecution(
        task.id,
        submission.executionId,
        'すでに作成した論点を使って最終回答を書いてください。ツールは禁止です。',
      );
      await waitFor(() => runtime.contents.length === 2);

      expect(runtime.priorConversations[1]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            direction: 'received',
            content: 'AI便益論の論点を作成してください。',
          }),
          expect.objectContaining({
            direction: 'sent',
            content: expect.stringContaining('AIの便益は生産性向上と知識アクセスの改善です。'),
          }),
        ]),
      );
      runtime.complete(worker.id);
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
      );
      persistence.close();
    });

    it('cancels a queued execution when its Worker is stopped', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Stop queued Worker');
      const runtime = new BlockingWorkerRuntime();
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        () => undefined,
        () => new Date(),
        120_000,
        new TeamExecutionScheduler(1),
      );
      const firstWorker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'running',
        objective: 'hold the only slot',
        contextInheritancePolicy: 'summary',
        writeCapable: false,
      });
      const queuedWorker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'queued',
        objective: 'must be canceled',
        contextInheritancePolicy: 'summary',
        writeCapable: false,
      });
      const first = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: firstWorker.id,
        content: 'running',
        doneCriteria: ['complete'],
      });
      const queued = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: queuedWorker.id,
        content: 'must-not-run',
        doneCriteria: ['complete'],
      });
      await waitFor(() => runtime.activeExecutions === 1);

      await expect(coordinator.stopWorker(task.id, queuedWorker.id)).resolves.toMatchObject({
        id: queuedWorker.id,
        state: 'stopped',
      });
      expect(persistence.getTeamExecution(queued.executionId).state).toBe('canceled');
      expect(persistence.listTeamAttempts(queued.executionId)).toHaveLength(0);

      runtime.releases.shift()?.();
      await waitFor(() => persistence.getTeamExecution(first.executionId).state === 'completed');
      expect(runtime.contents).toEqual(['running']);
      persistence.close();
    });

    it('cancels an active preflight execution before runtime dispatch', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Cancel active preflight');
      const runtime = new TestWorkerRuntime();
      let releasePreflight!: () => void;
      const preflight = new Promise<void>((resolve) => {
        releasePreflight = resolve;
      });
      let preflightStarted = false;
      const scheduler = new TeamExecutionScheduler(1);
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
        undefined,
        undefined,
        undefined,
        async () => {
          preflightStarted = true;
          await preflight;
        },
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'preflight worker',
        objective: 'must be canceled before runtime',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'must-not-run',
        doneCriteria: ['runtime remains untouched'],
      });
      await waitFor(() => preflightStarted);
      expect(persistence.getTeamExecution(submission.executionId).state).toBe('queued');

      await expect(
        coordinator.cancelExecution(task.id, submission.executionId),
      ).resolves.toMatchObject({ executionId: submission.executionId, state: 'canceled' });
      releasePreflight();
      await waitFor(() =>
        scheduler
          .snapshot()
          .activeExecutionIds.every((executionId) => executionId !== submission.executionId),
      );

      expect(runtime.activeStarts).toBe(0);
      // 始める前に押さえた分は、取り消しで全部返す。
      expect(
        persistence
          .getTeamBudgetStatus(worker.teamId!)
          .every(({ committed, reserved }) => committed === 0 && reserved === 0),
      ).toBe(true);
      expect(persistence.listTeamAttempts(submission.executionId)).toHaveLength(0);
      expect(persistence.getTeamExecution(submission.executionId).state).toBe('canceled');
      const dispatch = persistence.getTeamExecutionDispatch(submission.executionId);
      expect(persistence.getTeamTask(dispatch.teamTaskId).status).toBe('canceled');
      expect(persistence.getTeamDelivery(dispatch.messageId)?.state).toBe('failed');
      persistence.close();
    });

    it('dispatches the latest instruction revision after a preflight steer', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Steer active preflight');
      const runtime = new TestWorkerRuntime();
      const contents: string[] = [];
      vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
        contents.push(input.content);
        return {
          claims: {
            deliveryId: input.envelope.deliveryId,
            sourceAgentId: input.envelope.sourceAgentId,
            targetAgentId: input.envelope.targetAgentId,
          },
          completion: {
            status: 'succeeded',
            summary: 'latest instruction completed',
            artifacts: [],
            verification: [],
            risks: [],
            criteria: allCriteriaDone(input.doneCriteria, 'latest instruction completed'),
          },
          usage: { costCents: 0, tokens: 0, timeMs: 0, toolCalls: 0 },
        };
      });
      let releasePreflight!: () => void;
      const preflight = new Promise<void>((resolve) => {
        releasePreflight = resolve;
      });
      let preflightStarted = false;
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => {
          preflightStarted = true;
          await preflight;
        },
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'steered preflight worker',
        objective: 'run only the latest instruction',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'instruction-v1',
        doneCriteria: ['latest revision is dispatched'],
      });
      await waitFor(() => preflightStarted);

      await expect(
        coordinator.steerExecution(task.id, submission.executionId, 'instruction-v2'),
      ).resolves.toMatchObject({ state: 'queued' });
      releasePreflight();
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
      );

      expect(contents).toEqual(['instruction-v2']);
      expect(persistence.getTeamExecution(submission.executionId).instruction.revision).toBe(2);
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { instructionRevision: 2, state: 'completed' },
      ]);
      persistence.close();
    });

    it('stops a Worker whose execution is active in preflight without dispatching it', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Stop active preflight Worker');
      const runtime = new TestWorkerRuntime();
      let releasePreflight!: () => void;
      const preflight = new Promise<void>((resolve) => {
        releasePreflight = resolve;
      });
      let preflightStarted = false;
      const scheduler = new TeamExecutionScheduler(1);
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
        undefined,
        undefined,
        undefined,
        async () => {
          preflightStarted = true;
          await preflight;
        },
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'stopped preflight worker',
        objective: 'must not dispatch',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'must-not-run',
        doneCriteria: ['runtime remains untouched'],
      });
      await waitFor(() => preflightStarted);

      await expect(coordinator.stopWorker(task.id, worker.id)).resolves.toMatchObject({
        id: worker.id,
        state: 'stopped',
      });
      releasePreflight();
      await waitFor(() => scheduler.snapshot().activeCount === 0);

      expect(runtime.activeStarts).toBe(0);
      expect(runtime.stopped).toEqual([worker.id]);
      expect(persistence.getTeamExecution(submission.executionId).state).toBe('canceled');
      expect(persistence.listTeamAttempts(submission.executionId)).toHaveLength(0);
      persistence.close();
    });

    it('counts an earlier Turn Worker this Turn assigned and the user dismissed mid-run from persisted records (issue #586)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Dismiss an earlier Turn Worker mid-run');
      const runtime = new InterruptibleWorkerRuntime();
      const coordinator = new TeamCoordinator(persistence, runtime);
      // Every record compared here is stamped with the millisecond clock; keep the phases apart.
      const nextMillisecond = () => new Promise((resolve) => setTimeout(resolve, 5));
      const completeTurn = (turnId: string) => {
        for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
          persistence.changeStage(task.id, turnId, stage);
        persistence.completeTurn(task.id, turnId, 'completed');
      };
      const requiredTurnWorkerCount = (turnId: string) =>
        countRequiredTeamWorkers(
          coordinator.get(task.id),
          coordinator.listWorkerStops(task.id),
          persistence.getTurnCreatedAt(task.id, turnId),
        );

      // The previous Turn hires the only Worker and ends with it ready in the active Team.
      const previousTurn = persistence.startTurn(task.id, 'Teamで調査の準備をしてください');
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: '調査',
        objective: '続きを調べる',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      completeTurn(previousTurn.turnId);
      await nextMillisecond();

      // This Turn assigns that Worker, and the user dismisses it while it runs.
      const turn = persistence.startTurn(task.id, 'Teamで続きを進めてください');
      await nextMillisecond();
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: '続きを調べてください',
        doneCriteria: ['結果を報告する'],
      });
      await waitFor(() => runtime.contents.length === 1);
      await expect(coordinator.stopWorker(task.id, worker.id)).resolves.toMatchObject({
        id: worker.id,
        state: 'stopped',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'canceled',
      );

      const turnCreatedAt = Date.parse(persistence.getTurnCreatedAt(task.id, turn.turnId));
      expect(Date.parse(worker.createdAt)).toBeLessThan(turnCreatedAt);
      expect(
        Date.parse(persistence.getTeamExecution(submission.executionId).assignedAt),
      ).toBeGreaterThanOrEqual(turnCreatedAt);
      const stops = coordinator.listWorkerStops(task.id);
      expect(stops).toEqual([{ agentId: worker.id, stoppedAt: expect.any(String) }]);
      expect(Date.parse(stops[0]!.stoppedAt)).toBeGreaterThanOrEqual(turnCreatedAt);
      expect(requiredTurnWorkerCount(turn.turnId)).toBe(1);
      completeTurn(turn.turnId);
      await nextMillisecond();

      // The next Turn neither hires, assigns nor stops anyone, so it has no Worker (#197).
      const nextTurn = persistence.startTurn(task.id, 'Teamで結果をまとめてください');
      expect(requiredTurnWorkerCount(nextTurn.turnId)).toBe(0);
      persistence.close();
    });

    it('cleans an isolation canceled while its worktree is being prepared', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Cancel isolation preparation');
      const { manager } = configureGitWorkspace(persistence, task.id);
      const originalEnsureCreated = manager.ensureCreated.bind(manager);
      let releaseCreation!: () => void;
      const creation = new Promise<void>((resolve) => {
        releaseCreation = resolve;
      });
      let creationStarted = false;
      vi.spyOn(manager, 'ensureCreated').mockImplementationOnce(async (input) => {
        creationStarted = true;
        await creation;
        return originalEnsureCreated(input);
      });
      const runtime = new TestWorkerRuntime();
      const scheduler = new TeamExecutionScheduler(1);
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
        undefined,
        undefined,
        manager,
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'isolated worker',
        objective: 'must be canceled during creation',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'must-not-run',
        doneCriteria: ['runtime remains untouched'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => creationStarted);

      await coordinator.cancelExecution(task.id, submission.executionId);
      releaseCreation();
      await waitFor(() => scheduler.snapshot().activeCount === 0);

      expect(runtime.activeStarts).toBe(0);
      expect(persistence.listTeamAttempts(submission.executionId)).toHaveLength(0);
      expect(persistence.getTeamExecutionIsolation(submission.executionId)).toMatchObject({
        phase: 'quarantined',
        repositories: [expect.objectContaining({ state: 'cleaned' })],
      });
      persistence.close();
    });

    it('reclaims an unchanged isolated worktree when a running write execution is canceled', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Cancel unchanged isolated write');
      const runtime = new InterruptibleWorkerRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'canceled writer',
        objective: 'stop before editing',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'do not edit',
        doneCriteria: ['execution is canceled'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => runtime.contents.length === 1, 15_000);

      await expect(
        coordinator.cancelExecution(task.id, submission.executionId),
      ).resolves.toMatchObject({ executionId: submission.executionId, state: 'canceled' });
      await waitFor(
        () =>
          persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]?.state ===
          'cleaned',
        15_000,
      );

      const repository = persistence.getTeamExecutionIsolation(submission.executionId)!
        .repositories[0]!;
      expect(existsSync(repository.worktreePath)).toBe(false);
      const listed = spawnSync('git', ['-C', workspace, 'worktree', 'list', '--porcelain'], {
        encoding: 'utf8',
      });
      expect(listed.status).toBe(0);
      expect(
        listed.stdout.split(/\r?\n/).filter((line) => line.startsWith('worktree ')),
      ).toHaveLength(1);
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { terminalReason: 'user_canceled' },
      ]);
      persistence.close();
    }, 40_000);

    it('keeps the isolated worktree when a canceled write execution cannot confirm its runtime exit', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Cancel unconfirmed isolated write');
      let rejectRun: ((error: Error) => void) | undefined;
      let started = false;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          started = true;
          await new Promise<void>((_resolve, reject) => {
            rejectRun = reject;
          });
          throw new Error('the execution was expected to be stopped');
        },
        async stop() {
          rejectRun?.(
            new WorkerRuntimeExitUnconfirmedError(
              'Runtime process tree exit was not confirmed within 30 seconds',
            ),
          );
        },
      };
      const { manager } = configureGitWorkspace(persistence, task.id);
      const reclaim = vi.spyOn(manager, 'cleanupUnchanged');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'unconfirmed canceled writer',
        objective: 'stop without a confirmed exit',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'do not edit',
        doneCriteria: ['execution is canceled'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => started, 15_000);

      await expect(
        coordinator.cancelExecution(task.id, submission.executionId),
      ).resolves.toMatchObject({ executionId: submission.executionId, state: 'canceled' });

      // A reclaim would have recorded its stop confirmation and called Git before this point.
      const isolation = persistence.getTeamExecutionIsolation(submission.executionId)!;
      expect(isolation).toMatchObject({
        phase: 'quarantined',
        repositories: [{ state: 'quarantined' }],
      });
      expect(existsSync(isolation.repositories[0]!.worktreePath)).toBe(true);
      expect(reclaim).not.toHaveBeenCalled();
      expect(
        persistence
          .listReclaimConfirmedTeamExecutionIsolations()
          .map(({ executionId }) => executionId),
      ).not.toContain(submission.executionId);
      persistence.close();
    }, 30_000);

    it('keeps the isolated worktree when a steered write execution is canceled behind its unconfirmed earlier Turn', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Steer then cancel unconfirmed isolated write');
      const { runtime, executions } = unconfirmedStopRuntime();
      const { manager } = configureGitWorkspace(persistence, task.id);
      const reclaim = vi.spyOn(manager, 'cleanupUnchanged');
      const remove = vi.spyOn(manager, 'cleanup');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'steered writer',
        objective: 'be steered and then canceled',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const settleBudget = vi.spyOn(persistence, 'settleTeamBudget');
      const releaseBudget = vi.spyOn(persistence, 'releaseTeamBudget');
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'first instruction',
        doneCriteria: ['execution is canceled'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => executions() === 1, 15_000);

      // The steer re-runs the same execution in the same isolation while the stopped Turn's exit is
      // still unconfirmed, and the cancel of that re-run is no confirmed stop either.
      await coordinator.steerExecution(task.id, submission.executionId, 'revised instruction');
      await waitFor(() => executions() === 2, 15_000);
      await expect(
        coordinator.cancelExecution(task.id, submission.executionId),
      ).resolves.toMatchObject({ executionId: submission.executionId, state: 'canceled' });

      const isolation = persistence.getTeamExecutionIsolation(submission.executionId)!;
      expect(isolation).toMatchObject({
        phase: 'quarantined',
        repositories: [{ state: 'quarantined' }],
      });
      expect(existsSync(isolation.repositories[0]!.worktreePath)).toBe(true);
      expect(reclaim).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(
        persistence
          .listReclaimConfirmedTeamExecutionIsolations()
          .map(({ executionId }) => executionId),
      ).not.toContain(submission.executionId);
      expect(settleBudget).not.toHaveBeenCalled();
      expect(releaseBudget).toHaveBeenCalledTimes(2);
      expect(
        persistence.getTeamBudgetStatus(writer.teamId).every(({ reserved }) => reserved === 0),
      ).toBe(true);
      persistence.close();
    }, 40_000);

    it('quarantines rather than removes the worktree of a steered write execution canceled before its re-dispatch', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Cancel steered isolated write during preflight');
      const { runtime, executions } = unconfirmedStopRuntime();
      const { manager } = configureGitWorkspace(persistence, task.id);
      const remove = vi.spyOn(manager, 'cleanup');
      let holdPreflight = false;
      let preflightHeld = false;
      let releasePreflight!: () => void;
      const preflight = new Promise<void>((resolve) => {
        releasePreflight = resolve;
      });
      const scheduler = new TeamExecutionScheduler(1);
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
        undefined,
        undefined,
        manager,
        async () => {
          if (!holdPreflight) return;
          preflightHeld = true;
          await preflight;
        },
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'steered writer',
        objective: 'be canceled before the re-dispatch',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'first instruction',
        doneCriteria: ['execution is canceled'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => executions() === 1, 15_000);

      // The steer re-queues the same execution, which reuses the isolation the stopped Turn may
      // still be using; hold that re-dispatch in preflight and cancel it there.
      holdPreflight = true;
      await coordinator.steerExecution(task.id, submission.executionId, 'revised instruction');
      await waitFor(() => preflightHeld, 15_000);
      await expect(
        coordinator.cancelExecution(task.id, submission.executionId),
      ).resolves.toMatchObject({ executionId: submission.executionId, state: 'canceled' });
      releasePreflight();
      await waitFor(() => scheduler.snapshot().activeCount === 0, 15_000);

      expect(executions()).toBe(1);
      expect(persistence.listTeamAttempts(submission.executionId)).toHaveLength(1);
      const isolation = persistence.getTeamExecutionIsolation(submission.executionId)!;
      expect(isolation).toMatchObject({
        phase: 'quarantined',
        repositories: [{ state: 'quarantined' }],
      });
      expect(existsSync(isolation.repositories[0]!.worktreePath)).toBe(true);
      expect(remove).not.toHaveBeenCalled();
      persistence.close();
    }, 55_000);

    it('quarantines a canceled write whose integration waits to resume and reclaims only its unchanged repository (issue #589)', async () => {
      const persistence = createPersistence();
      const { taskId, worktreesRoot } = configureTwoRepositoryTask(
        persistence,
        'Cancel a write waiting to resume its integration',
      );
      // The Secondary repository is integrated first and fails, so neither repository is integrated.
      const coordinator = coordinatorWithWorktrees(
        persistence,
        new PrimaryRootWritingRuntime(),
        new FailRepositoryOnceManager({ worktreesRoot }, 1),
      );
      const writer = await coordinator.hireWorker({
        taskId,
        role: 'paused writer',
        objective: 'write only the Primary folder',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId,
        targetAgentId: writer.id,
        content: 'write and wait for the integration',
        doneCriteria: ['the integration waits to resume'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'waiting_resume',
        15_000,
      );
      const waiting = persistence.getTeamExecutionIsolation(submission.executionId)!;
      expect(waiting).toMatchObject({
        phase: 'waiting_resume',
        resumeKind: 'integration',
        repositories: [{ state: 'ready' }, { state: 'ready' }],
      });
      expect(
        persistence.getTeamExecutionIsolationCompletion(submission.executionId),
      ).not.toBeNull();
      const primaryOrdinal = waiting.roots.find(
        ({ role }) => role === 'primary',
      )!.repositoryOrdinal;
      const primary = waiting.repositories.find(({ ordinal }) => ordinal === primaryOrdinal)!;
      const secondary = waiting.repositories.find(({ ordinal }) => ordinal !== primaryOrdinal)!;
      expect(primary.workerHead).not.toBe(primary.baseHead);
      expect(secondary.workerHead).toBe(secondary.baseHead);

      await expect(
        coordinator.cancelExecution(taskId, submission.executionId),
      ).resolves.toMatchObject({ executionId: submission.executionId, state: 'canceled' });

      // The Worker's call had returned before the integration, so the unchanged Secondary worktree
      // is reclaimed. The Primary one keeps the Worker's sealed commit for the user.
      const canceled = persistence.getTeamExecutionIsolation(submission.executionId)!;
      expect(canceled).toMatchObject({
        phase: 'quarantined',
        resumeKind: null,
        reason: '利用者がキャンセル',
      });
      expect(canceled.repositories).toEqual(
        waiting.repositories.map((repository) => ({
          ...repository,
          state: repository.ordinal === primaryOrdinal ? 'quarantined' : 'cleaned',
        })),
      );
      expect(persistence.getTeamExecutionIsolationCompletion(submission.executionId)).toBeNull();
      expect(existsSync(secondary.worktreePath)).toBe(false);
      expect(gitHead(primary.worktreePath)).toBe(primary.workerHead);
      expect(existsSync(join(primary.repoPath, 'worker-output.txt'))).toBe(false);
      await expect(coordinator.listRetainedWorktrees(taskId)).resolves.toMatchObject({
        total: 1,
        worktrees: [
          {
            executionId: submission.executionId,
            repositoryOrdinal: primaryOrdinal,
            workerHead: primary.workerHead,
            integratedHead: null,
            integration: 'none',
            reason: '利用者がキャンセル',
            executionState: 'canceled',
            existsOnDisk: true,
            discardable: true,
          },
        ],
      });
      await expect(
        coordinator.inspectRetainedWorktree(taskId, submission.executionId, primaryOrdinal),
      ).resolves.toMatchObject({ head: primary.workerHead, commitsSinceBase: 1 });
      await expect(
        coordinator.discardRetainedWorktree(taskId, submission.executionId, primaryOrdinal),
      ).resolves.toEqual({ worktrees: [], total: 0, nextCursor: null });
      expect(existsSync(primary.worktreePath)).toBe(false);
      persistence.close();
    }, 45_000);

    it('quarantines a canceled write whose Worker call returns normally and reclaims it when unchanged (issue #589)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Cancel writes whose Worker call returns');
      // The stop lets the running call return its result instead of rejecting it.
      class ReturningOnStopRuntime extends InterruptibleWorkerRuntime {
        override async stop(agentId: string): Promise<void> {
          this.complete(agentId);
        }
      }
      const runtime = new ReturningOnStopRuntime();
      const execute = runtime.execute.bind(runtime);
      vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
        const { workspacePath } = input as { workspacePath?: string | null };
        if (input.worker.role === 'editing writer' && workspacePath)
          writeFileSync(join(workspacePath, 'kept.txt'), 'kept work\n');
        return execute(input);
      });
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const cleanupUnchanged = vi.spyOn(manager, 'cleanupUnchanged');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      // Both are hired first: a Team whose every Worker has finished takes no new one.
      const writers = [];
      for (const role of ['editing writer', 'idle writer'])
        writers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role,
            objective: 'be canceled while running',
            contextInheritancePolicy: 'none',
            writeCapable: true,
          }),
        );
      const executions: string[] = [];
      for (const writer of writers) {
        const submission = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: writer.id,
          content: 'run until canceled',
          doneCriteria: ['execution is canceled'],
          accessMode: 'workspace-write',
        });
        await waitFor(() => runtime.contents.length === executions.length + 1, 15_000);
        await expect(
          coordinator.cancelExecution(task.id, submission.executionId),
        ).resolves.toMatchObject({ executionId: submission.executionId, state: 'canceled' });
        executions.push(submission.executionId);
      }
      const [edited, idle] = executions as [string, string];

      // The reclaim after the returned call removes only the worktree the Worker left unchanged.
      await waitFor(
        () => persistence.getTeamExecutionIsolation(idle)?.repositories[0]?.state === 'cleaned',
        15_000,
      );
      await waitFor(() => cleanupUnchanged.mock.calls.length === 2, 15_000);
      const editedReclaim = cleanupUnchanged.mock.calls.findIndex(
        ([input]) => input.worktreeId === `${edited}-1`,
      );
      await expect(cleanupUnchanged.mock.results[editedReclaim]?.value).resolves.toEqual({
        outcome: 'quarantined',
        changed: true,
      });
      for (const executionId of executions) {
        expect(persistence.getTeamExecution(executionId).state).toBe('canceled');
        expect(persistence.listTeamAttempts(executionId)).toMatchObject([
          { state: 'canceled', terminalReason: 'user_canceled' },
        ]);
        expect(persistence.getTeamExecutionIsolation(executionId)).toMatchObject({
          phase: 'quarantined',
          resumeKind: null,
          reason: '利用者がキャンセル',
        });
      }
      expect(
        existsSync(persistence.getTeamExecutionIsolation(idle)!.repositories[0]!.worktreePath),
      ).toBe(false);
      const kept = persistence.getTeamExecutionIsolation(edited)!.repositories[0]!;
      expect(kept).toMatchObject({ state: 'quarantined', workerHead: null, integratedHead: null });
      expect(readFileSync(join(kept.worktreePath, 'kept.txt'), 'utf8')).toBe('kept work\n');
      expect(existsSync(join(workspace, 'kept.txt'))).toBe(false);
      await expect(coordinator.listRetainedWorktrees(task.id)).resolves.toMatchObject({
        total: 1,
        worktrees: [
          {
            executionId: edited,
            workerHead: null,
            integration: 'none',
            reason: '利用者がキャンセル',
            executionState: 'canceled',
            discardable: true,
          },
        ],
      });
      persistence.close();
    }, 55_000);

    it('quarantines a write interrupted by an app restart when it is canceled and keeps its worktree (issue #589)', async () => {
      const databaseDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-cancel-restart-'));
      cleanup.push(databaseDirectory);
      const databasePath = join(databaseDirectory, 'test.sqlite3');
      let persistence = new SqlitePersistenceClient(databasePath);
      const task = persistence.createTask('Cancel a write interrupted by a restart');
      const { workspace, worktreesRoot, manager } = configureGitWorkspace(persistence, task.id);
      const runtime = new InterruptibleWorkerRuntime();
      writeInWorkspace(runtime, 'kept.txt');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'interrupted writer',
        objective: 'be interrupted by a restart',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write before the restart',
        doneCriteria: ['execution is canceled after the restart'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => runtime.contents.length === 1, 15_000);
      persistence.close();

      persistence = new SqlitePersistenceClient(databasePath);
      persistence.initializeMutationRecovery('cancel-restart', '2026-09-25T10:00:00.000Z');
      expect(persistence.getTeamExecution(submission.executionId).state).toBe('waiting_resume');
      expect(persistence.getTeamExecutionIsolation(submission.executionId)?.phase).toBe('running');
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { state: 'interrupted', terminalReason: 'app_restart' },
      ]);
      const restartManager = new WorkerWorktreeManager({ worktreesRoot });
      const cleanupUnchanged = vi.spyOn(restartManager, 'cleanupUnchanged');
      const restarted = coordinatorWithWorktrees(
        persistence,
        new TestWorkerRuntime(),
        restartManager,
      );
      restarted.recoverOnStartup();

      await expect(
        restarted.cancelExecution(task.id, submission.executionId),
      ).resolves.toMatchObject({ executionId: submission.executionId, state: 'canceled' });

      // Nothing confirmed that the Worker CLI the previous app ran has stopped, so nothing is reclaimed.
      const isolation = persistence.getTeamExecutionIsolation(submission.executionId)!;
      expect(isolation).toMatchObject({
        phase: 'quarantined',
        resumeKind: null,
        reason: '利用者がキャンセル',
        repositories: [{ state: 'quarantined', workerHead: null, integratedHead: null }],
      });
      expect(existsSync(join(isolation.repositories[0]!.worktreePath, 'kept.txt'))).toBe(true);
      expect(existsSync(join(workspace, 'kept.txt'))).toBe(false);
      expect(cleanupUnchanged).not.toHaveBeenCalled();
      expect(
        persistence
          .listReclaimConfirmedTeamExecutionIsolations()
          .map(({ executionId }) => executionId),
      ).not.toContain(submission.executionId);
      await expect(restarted.listRetainedWorktrees(task.id)).resolves.toMatchObject({
        total: 1,
        worktrees: [
          {
            executionId: submission.executionId,
            reason: '利用者がキャンセル',
            executionState: 'canceled',
            discardable: true,
          },
        ],
      });
      persistence.close();
    }, 45_000);

    it('quarantines the isolation of a write whose Worker is stopped while it waits to retry a rate limit (issue #589)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Stop a write waiting to retry');
      class RateLimitedWriter extends TestWorkerRuntime {
        calls = 0;
        override async execute(input: {
          worker: AgentRecord;
          envelope: TeamEnvelope;
          content: string;
          workspacePath?: string | null;
        }): Promise<WorkerRuntimeResult> {
          this.calls += 1;
          if (input.workspacePath)
            writeFileSync(join(input.workspacePath, 'kept.txt'), 'kept work\n');
          throw new ProviderRateLimitedError('fixture rate limit', 60_000);
        }
      }
      const runtime = new RateLimitedWriter();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'rate-limited writer',
        objective: 'wait for a retry',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write and hit a rate limit',
        doneCriteria: ['execution is canceled while waiting'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'waiting_rate_limit',
        15_000,
      );
      expect(persistence.getTeamExecutionIsolation(submission.executionId)?.phase).toBe('running');

      await coordinator.stopWorker(task.id, writer.id);

      expect(persistence.getTeamExecution(submission.executionId).state).toBe('canceled');
      expect(runtime.calls).toBe(1);
      const isolation = persistence.getTeamExecutionIsolation(submission.executionId)!;
      expect(isolation).toMatchObject({
        phase: 'quarantined',
        resumeKind: null,
        reason: '利用者がキャンセル',
        repositories: [{ state: 'quarantined', workerHead: null, integratedHead: null }],
      });
      expect(existsSync(join(isolation.repositories[0]!.worktreePath, 'kept.txt'))).toBe(true);
      expect(existsSync(join(workspace, 'kept.txt'))).toBe(false);
      await expect(coordinator.listRetainedWorktrees(task.id)).resolves.toMatchObject({
        total: 1,
        worktrees: [
          {
            executionId: submission.executionId,
            executionState: 'canceled',
            discardable: true,
          },
        ],
      });
      persistence.close();
    }, 45_000);

    it('reclaims an unchanged isolated worktree after a write Worker runtime failure', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Failed unchanged isolated write');
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          throw new Error('deliberate write runtime failure');
        },
        async stop() {},
      };
      const { manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'failing writer',
        objective: 'fail before editing',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'fail cleanly',
        doneCriteria: ['runtime fails'],
        accessMode: 'workspace-write',
      });

      await waitFor(
        () =>
          persistence.getTeamExecution(submission.executionId).state === 'failed' &&
          persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]?.state ===
            'cleaned',
        15_000,
      );
      const repository = persistence.getTeamExecutionIsolation(submission.executionId)!
        .repositories[0]!;
      expect(existsSync(repository.worktreePath)).toBe(false);
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { state: 'failed', terminalReason: 'runtime_failure' },
      ]);
      persistence.close();
    }, 30_000);

    it('reclaims an unchanged isolated worktree when a write Worker reports failure', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Reported unchanged isolated failure');
      const runtime = new TestWorkerRuntime();
      runtime.completionStatus = 'failed';
      const { manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reporting writer',
        objective: 'report failure without edits',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'report failure',
        doneCriteria: ['worker reports failure'],
        accessMode: 'workspace-write',
      });

      await waitFor(
        () =>
          persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]?.state ===
          'cleaned',
        15_000,
      );
      expect(persistence.getTeamExecution(submission.executionId).state).toBe('failed');
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { state: 'failed', terminalReason: 'worker_reported_failure' },
      ]);
      const repository = persistence.getTeamExecutionIsolation(submission.executionId)!
        .repositories[0]!;
      expect(existsSync(repository.worktreePath)).toBe(false);
      persistence.close();
    }, 30_000);

    it('keeps a failed write Worker worktree that committed inside it', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Committed isolated failure');
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          if (input.workspacePath === undefined || input.workspacePath === null)
            throw new Error('write step did not receive an isolated worktree');
          writeFileSync(join(input.workspacePath, 'committed.txt'), 'keep this commit\n');
          expect(spawnSync('git', ['-C', input.workspacePath, 'add', 'committed.txt']).status).toBe(
            0,
          );
          expect(
            spawnSync('git', [
              '-C',
              input.workspacePath,
              '-c',
              'user.name=Test',
              '-c',
              'user.email=test@example.com',
              'commit',
              '-q',
              '-m',
              'worker commit',
            ]).status,
          ).toBe(0);
          throw new Error('deliberate committed failure');
        },
        async stop() {},
      };
      const { manager } = configureGitWorkspace(persistence, task.id);
      const cleanupUnchanged = vi.spyOn(manager, 'cleanupUnchanged');
      const diagnostics: TeamDiagnosticEvent[] = [];
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        manager,
        undefined,
        (event) => diagnostics.push(event),
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'committing writer',
        objective: 'commit inside the worktree and fail',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'commit then fail',
        doneCriteria: ['commit is retained'],
        accessMode: 'workspace-write',
      });

      await waitFor(() => cleanupUnchanged.mock.calls.length === 1, 15_000);
      await expect(cleanupUnchanged.mock.results[0]?.value).resolves.toEqual({
        outcome: 'quarantined',
        changed: true,
      });
      // A worktree kept because it changed never qualifies, so it does not stay queued for the
      // next launch.
      await waitFor(
        () =>
          !persistence
            .listReclaimConfirmedTeamExecutionIsolations()
            .some(({ executionId }) => executionId === submission.executionId),
        15_000,
      );
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        15_000,
      );
      const repository = persistence.getTeamExecutionIsolation(submission.executionId)!
        .repositories[0]!;
      expect(repository.state).toBe('quarantined');
      expect(existsSync(repository.worktreePath)).toBe(true);
      const head = spawnSync('git', ['-C', repository.worktreePath, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      });
      expect(head.status).toBe(0);
      expect(head.stdout.trim()).not.toBe(repository.baseHead);
      // A repository kept because it changed is not a reclaim failure (issue #588): it never
      // qualifies for a retry, so no diagnostic is recorded for it.
      expect(diagnostics.some(({ event }) => event === 'team.isolation.reclaim_kept')).toBe(false);
      persistence.close();
    }, 55_000);

    it('records once why a Git-locked worktree could not be reclaimed, without changing the original quarantine reason (issue #588)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Locked isolated failure');
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          if (input.workspacePath === undefined || input.workspacePath === null)
            throw new Error('write step did not receive an isolated worktree');
          // The worktree is clean and unchanged, but Git itself holds it locked (the user's own
          // `git worktree lock`, or one left behind by an interrupted `git worktree add`).
          expect(
            spawnSync('git', [
              '-C',
              input.workspacePath,
              'worktree',
              'lock',
              '--reason',
              'held during the test',
              input.workspacePath,
            ]).status,
          ).toBe(0);
          throw new Error('deliberate failure while the worktree is locked');
        },
        async stop() {},
      };
      const { manager } = configureGitWorkspace(persistence, task.id);
      const cleanupUnchanged = vi.spyOn(manager, 'cleanupUnchanged');
      const diagnostics: TeamDiagnosticEvent[] = [];
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        manager,
        undefined,
        (event) => diagnostics.push(event),
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'locked writer',
        objective: 'fail while the worktree is locked',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'lock then fail',
        doneCriteria: ['worktree stays locked'],
        accessMode: 'workspace-write',
      });

      await waitFor(() => cleanupUnchanged.mock.calls.length === 1, 15_000);
      await expect(cleanupUnchanged.mock.results[0]?.value).resolves.toEqual({
        outcome: 'quarantined',
        reason: 'locked',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        15_000,
      );
      const isolation = persistence.getTeamExecutionIsolation(submission.executionId)!;
      const repository = isolation.repositories[0]!;
      expect(repository.state).toBe('quarantined');
      expect(existsSync(repository.worktreePath)).toBe(true);
      const originalReason = isolation.reason;
      expect(originalReason).toContain('deliberate failure while the worktree is locked');
      // Removal only failed, so the next launch retries it (issue #545's retry contract).
      expect(
        persistence
          .listReclaimConfirmedTeamExecutionIsolations()
          .map(({ executionId }) => executionId),
      ).toContain(submission.executionId);

      const reclaimEvents = diagnostics.filter(
        ({ event }) => event === 'team.isolation.reclaim_kept',
      );
      expect(reclaimEvents).toEqual([
        {
          event: 'team.isolation.reclaim_kept',
          taskId: task.id,
          teamId: persistence.getTeamExecution(submission.executionId).teamId,
          workerId: writer.id,
          status: 'retry',
          result: 'locked',
        },
      ]);

      // A retry within the same process (the startup reclaim pass) does not add a second
      // diagnostic while the same isolation, repository and reason repeat.
      coordinator.recoverOnStartup();
      await waitFor(() => cleanupUnchanged.mock.calls.length === 2, 15_000);
      await expect(cleanupUnchanged.mock.results[1]?.value).resolves.toEqual({
        outcome: 'quarantined',
        reason: 'locked',
      });
      expect(
        diagnostics.filter(({ event }) => event === 'team.isolation.reclaim_kept'),
      ).toHaveLength(1);
      // The Worker's own failure reason is never overwritten by the retry.
      expect(persistence.getTeamExecutionIsolation(submission.executionId)!.reason).toBe(
        originalReason,
      );
      persistence.close();
    }, 45_000);

    it('records once that reclaiming a failed write Worker worktree threw, without changing the original quarantine reason (issue #588)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Reclaim exception diagnostic');
      const runtime = new TestWorkerRuntime();
      runtime.completionStatus = 'failed';
      const { manager } = configureGitWorkspace(persistence, task.id);
      const cleanupUnchanged = vi
        .spyOn(manager, 'cleanupUnchanged')
        .mockRejectedValue(new Error('cleanup exploded'));
      const diagnostics: TeamDiagnosticEvent[] = [];
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        manager,
        undefined,
        (event) => diagnostics.push(event),
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reporting writer',
        objective: 'report failure without edits',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'report failure',
        doneCriteria: ['worker reports failure'],
        accessMode: 'workspace-write',
      });

      await waitFor(() => cleanupUnchanged.mock.calls.length === 1, 15_000);
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        15_000,
      );
      const isolation = persistence.getTeamExecutionIsolation(submission.executionId)!;
      const repository = isolation.repositories[0]!;
      expect(repository.state).toBe('quarantined');
      expect(existsSync(repository.worktreePath)).toBe(true);
      const originalReason = isolation.reason;
      expect(originalReason).toContain('Worker reported failure before integration');

      const reclaimEvents = diagnostics.filter(
        ({ event }) => event === 'team.isolation.reclaim_kept',
      );
      expect(reclaimEvents).toEqual([
        {
          event: 'team.isolation.reclaim_kept',
          taskId: task.id,
          teamId: persistence.getTeamExecution(submission.executionId).teamId,
          workerId: writer.id,
          status: 'retry',
          result: 'Error',
        },
      ]);
      expect(JSON.stringify(reclaimEvents)).not.toContain('cleanup exploded');

      // A retry within the same process does not add a second diagnostic for the same reason.
      coordinator.recoverOnStartup();
      await waitFor(() => cleanupUnchanged.mock.calls.length === 2, 15_000);
      expect(
        diagnostics.filter(({ event }) => event === 'team.isolation.reclaim_kept'),
      ).toHaveLength(1);
      expect(persistence.getTeamExecutionIsolation(submission.executionId)!.reason).toBe(
        originalReason,
      );
      persistence.close();
    }, 30_000);

    it('retries the reclaim diagnostic after the sink throws once, then stays deduped for the same reason (issue #588)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Reclaim diagnostic sink recovers');
      const runtime = new TestWorkerRuntime();
      runtime.completionStatus = 'failed';
      const { manager } = configureGitWorkspace(persistence, task.id);
      const cleanupUnchanged = vi
        .spyOn(manager, 'cleanupUnchanged')
        .mockRejectedValue(new Error('cleanup exploded'));
      const diagnostics: TeamDiagnosticEvent[] = [];
      let sinkCalls = 0;
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        manager,
        undefined,
        (event) => {
          // Other lifecycle diagnostics (team.created, team.execution.failed, …) fire first and
          // are not wrapped by the reclaim's own try/catch, so only the reclaim event itself must
          // be unreliable here — on its first call (a full disk, a dead log pipe, …).
          if (event.event !== 'team.isolation.reclaim_kept') return;
          sinkCalls += 1;
          if (sinkCalls === 1) throw new Error('diagnostic sink unavailable');
          diagnostics.push(event);
        },
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reporting writer',
        objective: 'report failure without edits',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'report failure',
        doneCriteria: ['worker reports failure'],
        accessMode: 'workspace-write',
      });

      // First reclaim attempt: the sink throws, so the reason is not marked reported.
      await waitFor(() => cleanupUnchanged.mock.calls.length === 1, 15_000);
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        15_000,
      );
      await waitFor(() => sinkCalls === 1, 15_000);
      expect(diagnostics).toHaveLength(0);

      // Second attempt: the sink succeeds this time, so the diagnostic is recorded once.
      coordinator.recoverOnStartup();
      await waitFor(() => cleanupUnchanged.mock.calls.length === 2, 15_000);
      await waitFor(() => sinkCalls === 2, 15_000);
      expect(diagnostics).toEqual([
        {
          event: 'team.isolation.reclaim_kept',
          taskId: task.id,
          teamId: persistence.getTeamExecution(submission.executionId).teamId,
          workerId: writer.id,
          status: 'retry',
          result: 'Error',
        },
      ]);

      // Third attempt: the same isolation, repository and reason are already marked reported, so
      // the sink is not called again even though the reclaim itself retries as always.
      coordinator.recoverOnStartup();
      await waitFor(() => cleanupUnchanged.mock.calls.length === 3, 15_000);
      // Nothing more will call the sink after this point in the test, so a short, bounded wait is
      // the only way to observe that absence rather than a state transition to assert on.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(sinkCalls).toBe(2);
      expect(diagnostics).toHaveLength(1);
      persistence.close();
    }, 45_000);

    it('keeps the worktree when the runtime exit was not confirmed', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Unconfirmed isolated exit');
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          throw new WorkerRuntimeExitUnconfirmedError(
            'Runtime process tree exit was not confirmed within 30 seconds',
          );
        },
        async stop() {},
      };
      const { manager } = configureGitWorkspace(persistence, task.id);
      const cleanupUnchanged = vi.spyOn(manager, 'cleanupUnchanged');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'unconfirmed writer',
        objective: 'exit without confirmation',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'exit unconfirmed',
        doneCriteria: ['worktree stays'],
        accessMode: 'workspace-write',
      });

      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        15_000,
      );
      expect(cleanupUnchanged).not.toHaveBeenCalled();
      const repository = persistence.getTeamExecutionIsolation(submission.executionId)!
        .repositories[0]!;
      expect(repository.state).toBe('quarantined');
      expect(existsSync(repository.worktreePath)).toBe(true);
      expect(
        persistence
          .listReclaimConfirmedTeamExecutionIsolations()
          .map(({ executionId }) => executionId),
      ).not.toContain(submission.executionId);
      persistence.close();
    }, 30_000);

    it('lists only the quarantined worktree, reads it, and discards it after checking again (issue #544)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Retained worktree discard');
      const succeeding = new TestWorkerRuntime();
      let unsettled = false;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          if (input.workspacePath === undefined || input.workspacePath === null)
            throw new Error('write step did not receive an isolated worktree');
          if (input.worker.role === 'finishing writer') {
            writeFileSync(join(input.workspacePath, 'finished.txt'), 'integrated\n');
            return succeeding.execute(input);
          }
          writeFileSync(join(input.workspacePath, 'kept.txt'), 'kept work\n');
          throw new Error('deliberate failure after writing');
        },
        async stop() {},
        hasUnsettledTurn: () => unsettled,
      };
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const cleanupUnchanged = vi.spyOn(manager, 'cleanupUnchanged');
      const discard = vi.spyOn(manager, 'discard');
      const published: string[] = [];
      const diagnostics: TeamDiagnosticEvent[] = [];
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        (taskId) => published.push(taskId),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        manager,
        undefined,
        undefined,
        (event) => diagnostics.push(event),
      );
      const finisher = await coordinator.hireWorker({
        taskId: task.id,
        role: 'finishing writer',
        objective: 'integrate a change',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const finished = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: finisher.id,
        content: 'write and finish',
        doneCriteria: ['change is integrated'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () =>
          persistence.getTeamExecutionIsolation(finished.executionId)?.repositories[0]?.state ===
          'cleaned',
        15_000,
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'failing writer',
        objective: 'write and fail',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const failed = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write then fail',
        doneCriteria: ['work is kept'],
        accessMode: 'workspace-write',
      });
      // The automatic reclaim keeps a changed worktree; wait until it has decided.
      await waitFor(() => cleanupUnchanged.mock.calls.length === 1, 15_000);
      await expect(cleanupUnchanged.mock.results[0]?.value).resolves.toEqual({
        outcome: 'quarantined',
        changed: true,
      });
      await waitFor(
        () => persistence.getTeamExecution(failed.executionId).state === 'failed',
        15_000,
      );
      const before = persistence.getTeamExecutionIsolation(failed.executionId)!;
      const repository = before.repositories[0]!;
      expect(repository.state).toBe('quarantined');

      await expect(coordinator.listRetainedWorktrees(task.id)).resolves.toEqual({
        nextCursor: null,
        total: 1,
        worktrees: [
          {
            executionId: failed.executionId,
            repositoryOrdinal: 1,
            agentId: writer.id,
            role: 'failing writer',
            repoPath: repository.repoPath,
            worktreePath: repository.worktreePath,
            baseHead: repository.baseHead,
            workerHead: null,
            integratedHead: null,
            integration: 'none',
            submodules: false,
            changedFileCount: 0,
            reason: before.reason,
            executionState: 'failed',
            existsOnDisk: true,
            discardable: true,
            blockedReason: null,
          },
        ],
      });
      await expect(
        coordinator.listRetainedWorktrees(persistence.createTask('No Team').id),
      ).resolves.toEqual({ worktrees: [], total: 0, nextCursor: null });

      await expect(
        coordinator.inspectRetainedWorktree(task.id, failed.executionId, 1),
      ).resolves.toMatchObject({
        executionId: failed.executionId,
        repositoryOrdinal: 1,
        head: repository.baseHead,
        commitsSinceBase: 0,
        status: [{ code: '??', path: 'kept.txt' }],
        changesFromBase: [],
      });
      // A listing past what Git can hand over at once is refused in words, not as a generic error.
      vi.spyOn(manager, 'inspectChanges').mockRejectedValueOnce(
        new WorktreeError('too_large', 'Worktree change list is too large to read'),
      );
      await expect(
        coordinator.inspectRetainedWorktree(task.id, failed.executionId, 1),
      ).rejects.toThrow('変更が多すぎて一覧を表示できません');
      const opened: string[] = [];
      await coordinator.openRetainedWorktree(task.id, failed.executionId, 1, async (path) => {
        opened.push(path);
      });
      expect(opened).toEqual([manager.worktreePathFor(`${failed.executionId}-1`)]);

      // Only a Graph Mission that has not ended keeps its step's worktree.
      const missionFor = persistence.getTeamMissionForExecution.bind(persistence);
      const mission = vi.spyOn(persistence, 'getTeamMissionForExecution');
      for (const [mode, state, discardable] of [
        ['graph', 'running', false],
        ['graph', 'waiting_resume', false],
        ['graph', 'completed', true],
        ['sequential', 'running', true],
      ] as const) {
        mission.mockImplementation((executionId) =>
          executionId === failed.executionId
            ? ({ mode, state } as TeamMissionRecord)
            : missionFor(executionId),
        );
        const listedForMission = (await coordinator.listRetainedWorktrees(task.id)).worktrees[0]!;
        expect(listedForMission.discardable).toBe(discardable);
        if (!discardable) expect(listedForMission.blockedReason).toContain('Graph Mission');
      }
      mission.mockRestore();

      // While the Worker CLI may still be writing there, the list says so and the discard refuses.
      unsettled = true;
      const held = (await coordinator.listRetainedWorktrees(task.id)).worktrees[0]!;
      expect(held).toMatchObject({ discardable: false });
      expect(held.blockedReason).toContain('終了したことをまだ確認できていない');
      await expect(
        coordinator.discardRetainedWorktree(task.id, failed.executionId, 1),
      ).rejects.toThrow('終了したことをまだ確認できていない');
      expect(discard).not.toHaveBeenCalled();
      expect(existsSync(join(repository.worktreePath, 'kept.txt'))).toBe(true);
      unsettled = false;

      // A submodule in the worktree is reported, so the confirmation can say what it may hold.
      const source = mkdtempSync(join(tmpdir(), 'sprint-coder-team-submodule-source-'));
      cleanup.push(source);
      for (const args of [
        ['init', '-q', source],
        ['-C', source, 'commit', '-q', '--allow-empty', '-m', 'source'],
        [
          '-C',
          repository.worktreePath,
          '-c',
          'protocol.file.allow=always',
          '-c',
          'core.autocrlf=false',
          'submodule',
          'add',
          '-q',
          source,
          'sub',
        ],
      ])
        expect(
          spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args])
            .status,
        ).toBe(0);
      await expect(coordinator.listRetainedWorktrees(task.id)).resolves.toMatchObject({
        worktrees: [{ executionId: failed.executionId, submodules: true, discardable: true }],
      });

      published.length = 0;
      await expect(
        coordinator.discardRetainedWorktree(task.id, failed.executionId, 1),
      ).resolves.toEqual({ worktrees: [], total: 0, nextCursor: null });

      expect(existsSync(repository.worktreePath)).toBe(false);
      const after = persistence.getTeamExecutionIsolation(failed.executionId)!;
      expect(after).toMatchObject({
        phase: 'quarantined',
        resumeKind: null,
        reason: before.reason,
        repositories: [{ ...repository, state: 'cleaned' }],
      });
      const listed = spawnSync('git', ['-C', workspace, 'worktree', 'list', '--porcelain'], {
        encoding: 'utf8',
      });
      expect(listed.status).toBe(0);
      expect(
        listed.stdout.split(/\r?\n/).filter((line) => line.startsWith('worktree ')),
      ).toHaveLength(1);
      expect(published).toContain(task.id);
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ event: 'team.worktree.discarded', workerId: writer.id }),
      );
      // The integrated change stays in the Workspace; nothing else was touched.
      expect(readFileSync(join(workspace, 'finished.txt'), 'utf8')).toBe('integrated\n');
      await expect(
        coordinator.discardRetainedWorktree(task.id, failed.executionId, 1),
      ).rejects.toThrow('もう残っていません');

      // An integrated worktree left behind counts as integrated only while the Workspace history
      // still has its integrated commit (a failed revalidation keeps the record but not the change).
      const integrated = persistence.getTeamExecutionIsolation(finished.executionId)!;
      const integratedRepository = integrated.repositories[0]!;
      expect(integratedRepository.integratedHead).not.toBeNull();
      const retain = (integratedHead: string) =>
        persistence.updateTeamExecutionIsolation({
          executionId: finished.executionId,
          phase: 'quarantined',
          repositories: [{ ...integratedRepository, integratedHead, state: 'quarantined' }],
          now: new Date().toISOString(),
        });
      // The Worker card reads the same result from the Team detail (issue #579), and building the
      // detail again does not ask Git again.
      const headContains = vi.spyOn(manager, 'headContains');
      const cardIntegrations = () =>
        coordinator.get(task.id)?.executions.find(({ id }) => id === finished.executionId)
          ?.retainedWorktreeIntegrations;
      retain(integratedRepository.integratedHead!);
      published.length = 0;
      expect((await coordinator.listRetainedWorktrees(task.id)).worktrees).toMatchObject([
        { executionId: finished.executionId, integration: 'confirmed', existsOnDisk: false },
      ]);
      expect(published).toContain(task.id);
      expect(cardIntegrations()).toEqual([{ repositoryOrdinal: 1, integration: 'confirmed' }]);
      expect(cardIntegrations()).toEqual([{ repositoryOrdinal: 1, integration: 'confirmed' }]);
      expect(headContains).toHaveBeenCalledTimes(1);
      const sideCommit = spawnSync(
        'git',
        ['-C', workspace, 'commit-tree', 'HEAD^{tree}', '-m', 'side'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
          },
        },
      );
      expect(sideCommit.status).toBe(0);
      for (const outside of [sideCommit.stdout.trim(), 'f'.repeat(40)]) {
        retain(outside);
        expect((await coordinator.listRetainedWorktrees(task.id)).worktrees).toMatchObject([
          { executionId: finished.executionId, integration: 'unconfirmed' },
        ]);
        expect(cardIntegrations()).toEqual([{ repositoryOrdinal: 1, integration: 'unconfirmed' }]);
      }

      // A kept worktree nobody checked yet is not called integrated: the detail leaves it out,
      // checks it once in the background, and publishes the Team with the result.
      retain(integratedRepository.integratedHead!);
      headContains.mockClear();
      published.length = 0;
      expect(cardIntegrations()).toEqual([]);
      expect(cardIntegrations()).toEqual([]);
      await waitFor(() => published.includes(task.id), 15_000);
      expect(cardIntegrations()).toEqual([{ repositoryOrdinal: 1, integration: 'confirmed' }]);
      expect(headContains).toHaveBeenCalledTimes(1);
      persistence.close();
    }, 55_000);

    it('keeps what changed during the Git step and treats a worktree reclaimed meanwhile as discarded (issue #544)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Retained worktree races');
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          if (input.workspacePath === undefined || input.workspacePath === null)
            throw new Error('write step did not receive an isolated worktree');
          writeFileSync(join(input.workspacePath, 'kept.txt'), 'kept work\n');
          throw new Error('deliberate failure after writing');
        },
        async stop() {},
      };
      const { manager } = configureGitWorkspace(persistence, task.id);
      const cleanupUnchanged = vi.spyOn(manager, 'cleanupUnchanged');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const executions: string[] = [];
      // Both are hired first: a Team whose every Worker has finished takes no new one.
      const writers = [];
      for (const role of ['first writer', 'second writer'])
        writers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role,
            objective: 'write and fail',
            contextInheritancePolicy: 'none',
            writeCapable: true,
          }),
        );
      for (const writer of writers) {
        const failed = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: writer.id,
          content: 'write then fail',
          doneCriteria: ['work is kept'],
          accessMode: 'workspace-write',
        });
        await waitFor(() => cleanupUnchanged.mock.calls.length === executions.length + 1, 15_000);
        await cleanupUnchanged.mock.results.at(-1)?.value;
        await waitFor(
          () => persistence.getTeamExecution(failed.executionId).state === 'failed',
          15_000,
        );
        executions.push(failed.executionId);
      }
      const [first, second] = executions as [string, string];
      const removeWorktree = manager.discard.bind(manager);
      const noteRepository = (
        executionId: string,
        change: Partial<TeamExecutionIsolationRecord['repositories'][number]>,
      ) => {
        const current = persistence.getTeamExecutionIsolation(executionId)!;
        persistence.updateTeamExecutionIsolation({
          executionId,
          phase: current.phase,
          repositories: [{ ...current.repositories[0]!, ...change }],
          now: new Date().toISOString(),
        });
      };

      // A worktree Git holds locked is refused in words before anything is deleted.
      const locked = persistence.getTeamExecutionIsolation(first)!.repositories[0]!;
      const lockFirst = (action: 'lock' | 'unlock') =>
        expect(
          spawnSync('git', ['-C', locked.repoPath, 'worktree', action, locked.worktreePath]).status,
        ).toBe(0);
      lockFirst('lock');
      const lockedList = await coordinator.listRetainedWorktrees(task.id);
      expect(lockedList).toMatchObject({
        total: 2,
        worktrees: [
          { executionId: first, discardable: false },
          { executionId: second, discardable: true },
        ],
      });
      expect(lockedList.worktrees[0]!.blockedReason).toContain('Gitでロックされている');
      expect(lockedList.worktrees[0]!.blockedReason).not.toContain(locked.worktreePath);
      await expect(coordinator.discardRetainedWorktree(task.id, first, 1)).rejects.toThrow(
        'このworktreeはGitでロックされているため破棄できません。',
      );
      expect(existsSync(join(locked.worktreePath, 'kept.txt'))).toBe(true);
      expect(persistence.getTeamExecutionIsolation(first)!.repositories[0]!.state).toBe(
        'quarantined',
      );
      lockFirst('unlock');
      expect((await coordinator.listRetainedWorktrees(task.id)).worktrees[0]).toMatchObject({
        executionId: first,
        discardable: true,
        blockedReason: null,
      });
      const observeLocks = manager.observeRetainedWorktreeLocks.bind(manager);
      const observing = vi
        .spyOn(manager, 'observeRetainedWorktreeLocks')
        .mockImplementationOnce(async (inputs) => {
          const states = await observeLocks(inputs);
          noteRepository(first, { state: 'cleaned' });
          return states;
        });
      await expect(coordinator.listRetainedWorktrees(task.id)).resolves.toMatchObject({
        total: 1,
        worktrees: [{ executionId: second }],
      });
      observing.mockRestore();
      noteRepository(first, { state: 'quarantined' });

      // Something else records a fact on the same repository while Git removes the worktree.
      vi.spyOn(manager, 'discard').mockImplementationOnce(async (input) => {
        const result = await removeWorktree(input);
        noteRepository(first, { changedFiles: ['noted-meanwhile.txt'] });
        return result;
      });
      await expect(coordinator.discardRetainedWorktree(task.id, first, 1)).resolves.toMatchObject({
        total: 1,
        worktrees: [{ executionId: second }],
      });
      expect(persistence.getTeamExecutionIsolation(first)!.repositories[0]).toMatchObject({
        state: 'cleaned',
        changedFiles: ['noted-meanwhile.txt'],
      });

      // An automatic reclaim removed and recorded the second worktree first: nothing is left to do.
      vi.spyOn(manager, 'discard').mockImplementationOnce(async (input) => {
        await removeWorktree(input);
        noteRepository(second, { state: 'cleaned' });
        return removeWorktree(input);
      });
      await expect(coordinator.discardRetainedWorktree(task.id, second, 1)).resolves.toEqual({
        worktrees: [],
        total: 0,
        nextCursor: null,
      });
      expect(persistence.getTeamExecutionIsolation(second)!.repositories[0]!.state).toBe('cleaned');
      persistence.close();
    }, 45_000);

    it('never discards a retained worktree whose recorded path Sprint Coder does not own (issue #544)', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Retained worktree ownership');
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          if (input.workspacePath === undefined || input.workspacePath === null)
            throw new Error('write step did not receive an isolated worktree');
          writeFileSync(join(input.workspacePath, 'kept.txt'), 'kept work\n');
          throw new Error('deliberate failure after writing');
        },
        async stop() {},
      };
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const cleanupUnchanged = vi.spyOn(manager, 'cleanupUnchanged');
      const discard = vi.spyOn(manager, 'discard');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'failing writer',
        objective: 'write and fail',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const failed = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write then fail',
        doneCriteria: ['work is kept'],
        accessMode: 'workspace-write',
      });
      await waitFor(() => cleanupUnchanged.mock.calls.length === 1, 15_000);
      await cleanupUnchanged.mock.results[0]?.value;
      await waitFor(
        () => persistence.getTeamExecution(failed.executionId).state === 'failed',
        15_000,
      );
      const isolation = persistence.getTeamExecutionIsolation(failed.executionId)!;
      const worktreePath = isolation.repositories[0]!.worktreePath;
      // A record that names another directory (here the user's own checkout) must never be removed.
      persistence.updateTeamExecutionIsolation({
        executionId: failed.executionId,
        phase: 'quarantined',
        repositories: [{ ...isolation.repositories[0]!, worktreePath: workspace }],
        now: new Date().toISOString(),
      });

      const listed = (await coordinator.listRetainedWorktrees(task.id)).worktrees[0]!;
      expect(listed).toMatchObject({ worktreePath: workspace, discardable: false });
      expect(listed.blockedReason).toContain('一致しない');
      await expect(
        coordinator.discardRetainedWorktree(task.id, failed.executionId, 1),
      ).rejects.toThrow('一致しない');
      await expect(
        coordinator.inspectRetainedWorktree(task.id, failed.executionId, 1),
      ).rejects.toThrow('一致しない');
      const opener = vi.fn(async () => undefined);
      await expect(
        coordinator.openRetainedWorktree(task.id, failed.executionId, 1, opener),
      ).rejects.toThrow('一致しない');
      expect(opener).not.toHaveBeenCalled();
      expect(discard).not.toHaveBeenCalled();
      expect(readFileSync(join(workspace, 'README.md'), 'utf8')).toBe('base\n');
      expect(existsSync(join(worktreePath, 'kept.txt'))).toBe(true);
      expect(
        persistence.getTeamExecutionIsolation(failed.executionId)!.repositories[0]!.state,
      ).toBe('quarantined');
      persistence.close();
    }, 40_000);

    it('keeps the worktree of a Mission step that is still waiting to resume (issue #544)', async () => {
      const persistence = createPersistence();
      const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sprint-coder-team-retained-repo-')));
      const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-retained-worktrees-'));
      cleanup.push(repo, worktreesRoot);
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      writeFileSync(join(repo, 'README.md'), 'base\n');
      expect(spawnSync('git', ['-C', repo, 'add', 'README.md']).status).toBe(0);
      expect(
        spawnSync('git', [
          '-C',
          repo,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-q',
          '-m',
          'base',
        ]).status,
      ).toBe(0);
      const project = persistence.createProject({
        name: 'Retained Mission worktree',
        folders: [
          {
            id: '44400000-0000-4000-8000-000000000001',
            path: repo,
            canonicalPath: repo,
            label: 'repo',
            role: 'primary',
            workspaceKey: '7'.repeat(64),
            rootIdentityDigest: '8'.repeat(64),
          },
        ],
      });
      const task = persistence.createTask('Retained Mission step', false, project.id);
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          const primary = input.workspaceSet?.roots.find(({ role }) => role === 'primary');
          if (primary === undefined) throw new Error('write step did not receive an isolated root');
          writeFileSync(join(primary.path, 'partial.txt'), 'partial step work\n');
          throw new Error('deliberate Mission step failure');
        },
        async stop() {},
      };
      const manager = new WorkerWorktreeManager({ worktreesRoot });
      const discard = vi.spyOn(manager, 'discard');
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'mission writer',
        objective: 'fail a resumable step',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'resume later',
        doneCriteria: ['step resumes'],
        steps: [
          {
            workerId: writer.id,
            objective: 'write then fail',
            doneCriteria: ['partial work kept'],
            access: 'workspace-write',
          },
          {
            workerId: writer.id,
            objective: 'verify',
            doneCriteria: ['verified'],
            access: 'read-only',
          },
        ],
      });
      const executionId = mission.steps[0]!.executionId;
      await waitFor(
        () =>
          persistence.getTeamExecution(executionId).state === 'waiting_resume' &&
          persistence.getTeamExecutionIsolation(executionId)?.phase === 'quarantined',
        15_000,
      );
      const worktreePath =
        persistence.getTeamExecutionIsolation(executionId)!.repositories[0]!.worktreePath;

      const listed = (await coordinator.listRetainedWorktrees(task.id)).worktrees;
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        executionId,
        executionState: 'waiting_resume',
        existsOnDisk: true,
        discardable: false,
      });
      expect(listed[0]!.blockedReason).toContain('まだ終わっていない');
      await expect(coordinator.discardRetainedWorktree(task.id, executionId, 1)).rejects.toThrow(
        'まだ終わっていない',
      );
      expect(discard).not.toHaveBeenCalled();
      expect(existsSync(join(worktreePath, 'partial.txt'))).toBe(true);
      persistence.close();
    }, 30_000);

    it('reclaims the worktree of an execution refused before it started because an earlier exit is unconfirmed', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Refused isolated start');
      let executeCount = 0;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          executeCount += 1;
          throw new WorkerRuntimeExitUnconfirmedError('previous Turn exit is unconfirmed', {
            startRefused: true,
          });
        },
        async stop() {},
      };
      const { manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'refused writer',
        objective: 'be refused before starting',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'refused before start',
        doneCriteria: ['worktree is reclaimed'],
        accessMode: 'workspace-write',
      });

      await waitFor(
        () =>
          persistence.getTeamExecution(submission.executionId).state === 'failed' &&
          persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]?.state ===
            'cleaned',
        15_000,
      );
      const repository = persistence.getTeamExecutionIsolation(submission.executionId)!
        .repositories[0]!;
      expect(existsSync(repository.worktreePath)).toBe(false);
      expect(executeCount).toBe(1);
      persistence.close();
    }, 30_000);

    it('reclaims a stop-confirmed unchanged worktree on restart and keeps unconfirmed ones', async () => {
      const databaseDirectory = mkdtempSync(join(tmpdir(), 'sprint-coder-reclaim-restart-'));
      cleanup.push(databaseDirectory);
      const databasePath = join(databaseDirectory, 'test.sqlite3');
      let persistence = new SqlitePersistenceClient(databasePath);
      const task = persistence.createTask('Terminal reclaim restart');
      const { worktreesRoot } = configureGitWorkspace(persistence, task.id);
      class PersistentLockWorktreeManager extends WorkerWorktreeManager {
        override async cleanupUnchanged(): Promise<{ outcome: 'quarantined' }> {
          return { outcome: 'quarantined' };
        }
      }
      // B fails first, so a reclaim that ignored the stop record would reach B before A.
      let unconfirmed = true;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          if (unconfirmed)
            throw new WorkerRuntimeExitUnconfirmedError(
              'Runtime process tree exit was not confirmed within 30 seconds',
            );
          throw new Error('persistent lock failure');
        },
        async stop() {},
      };
      const coordinator = coordinatorWithWorktrees(
        persistence,
        runtime,
        new PersistentLockWorktreeManager({ worktreesRoot }),
      );
      const writerA = await coordinator.hireWorker({
        taskId: task.id,
        role: 'locked writer',
        objective: 'fail with a confirmed stop',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const writerB = await coordinator.hireWorker({
        taskId: task.id,
        role: 'unconfirmed writer',
        objective: 'fail without a confirmed stop',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const submissionB = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writerB.id,
        content: 'unconfirmed failure',
        doneCriteria: ['stop is unconfirmed'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submissionB.executionId).state === 'failed',
        15_000,
      );

      unconfirmed = false;
      const submissionA = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writerA.id,
        content: 'confirmed failure',
        doneCriteria: ['stop is confirmed'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submissionA.executionId).state === 'failed',
        15_000,
      );
      const pathA = persistence.getTeamExecutionIsolation(submissionA.executionId)!.repositories[0]!
        .worktreePath;
      const pathB = persistence.getTeamExecutionIsolation(submissionB.executionId)!.repositories[0]!
        .worktreePath;
      expect(existsSync(pathA)).toBe(true);
      expect(existsSync(pathB)).toBe(true);
      expect(
        persistence
          .listReclaimConfirmedTeamExecutionIsolations()
          .map(({ executionId }) => executionId),
      ).toEqual([submissionA.executionId]);
      persistence.close();

      persistence = new SqlitePersistenceClient(databasePath);
      persistence.initializeMutationRecovery('reclaim-restart', '2026-08-08T10:00:00.000Z');
      const restartManager = new WorkerWorktreeManager({ worktreesRoot });
      const restartCleanup = vi.spyOn(restartManager, 'cleanupUnchanged');
      coordinatorWithWorktrees(persistence, runtime, restartManager).recoverOnStartup();
      await waitFor(
        () =>
          !existsSync(pathA) &&
          persistence
            .getTeamExecutionIsolation(submissionA.executionId)
            ?.repositories.every(({ state }) => state === 'cleaned') === true,
        15_000,
      );
      // Only the stop-confirmed isolation is ever handed to the reclaim.
      expect(
        restartCleanup.mock.calls.map(([input]) =>
          input.worktreeId?.includes(submissionA.executionId),
        ),
      ).toEqual([true]);
      expect(existsSync(pathB)).toBe(true);
      expect(persistence.getTeamExecutionIsolation(submissionB.executionId)).toMatchObject({
        phase: 'quarantined',
        repositories: [{ state: 'quarantined' }],
      });
      persistence.close();
    }, 55_000);

    it('persists a terminal, identity-bound report when a scheduled runtime fails', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Runtime failure report');
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          throw new Error('deliberate runtime failure');
        },
        async stop() {},
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'failing worker',
        objective: 'prove failure reporting',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'fail now',
        doneCriteria: ['never satisfied'],
      });

      await waitFor(() => persistence.getTeamExecution(submission.executionId).state === 'failed');
      const attempts = persistence.listTeamAttempts(submission.executionId);
      const attempt = attempts.at(-1);
      const reports = coordinator.listWorkerReports(task.id, 0);
      expect(attempts).toHaveLength(2);
      expect(attempt).toMatchObject({ state: 'failed', terminalReason: 'runtime_failure' });
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        sourceAgentId: worker.id,
        executionId: submission.executionId,
        attemptId: attempt?.id,
      });
      expect(JSON.parse(reports[0]!.content)).toMatchObject({
        status: 'failed',
        summary: 'deliberate runtime failure',
      });
      persistence.close();
    });

    it('records no done evidence when the Worker reports failure', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Failed Worker report');
      const runtime = new TestWorkerRuntime();
      runtime.completionStatus = 'failed';
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reporter',
        objective: 'report a failure',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'find the answer',
        doneCriteria: ['answer found'],
      });

      await waitFor(() => persistence.getTeamExecution(submission.executionId).state === 'failed');
      const dispatch = persistence.getTeamExecutionDispatch(submission.executionId);
      expect(persistence.getTeamTask(dispatch.teamTaskId)).toMatchObject({
        status: 'failed',
        doneEvidence: [],
      });
      // The Worker's own failed report was recorded, so the task failed through the report path
      // rather than through an error raised while saving the empty evidence.
      const reports = coordinator.listWorkerReports(task.id, 0);
      expect(JSON.parse(reports.at(-1)!.content)).toMatchObject({
        status: 'failed',
        summary: 'reporter: find the answer',
      });
      persistence.close();
    });

    it('labels completed done evidence as an unverified Worker self-report', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Succeeded Worker report');
      const coordinator = new TeamCoordinator(persistence, new TestWorkerRuntime());
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reporter',
        objective: 'report an answer',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'find the answer',
        doneCriteria: ['answer found'],
      });

      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
      );
      const dispatch = persistence.getTeamExecutionDispatch(submission.executionId);
      const evidence = persistence.getTeamTask(dispatch.teamTaskId).doneEvidence;
      expect(evidence).toHaveLength(1);
      expect(evidence[0]?.criterion).toBe('answer found');
      expect(evidence[0]?.evidence.startsWith(WORKER_SELF_REPORTED_EVIDENCE_PREFIX)).toBe(true);
      persistence.close();
    });

    it('completes a read-only investigation with the evidence reported for each criterion', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Per-criterion evidence');
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          return {
            claims: {
              deliveryId: input.envelope.deliveryId,
              sourceAgentId: input.envelope.sourceAgentId,
              targetAgentId: input.envelope.targetAgentId,
            },
            completion: {
              status: 'succeeded',
              summary: 'summary that must not become evidence',
              artifacts: [],
              verification: [],
              risks: [],
              criteria: (input.doneCriteria ?? []).map((criterion) => ({
                criterion,
                status: 'done',
                evidence: `checked ${criterion}`,
              })),
            },
          };
        },
        async stop() {},
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'investigator',
        objective: 'investigate',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'investigate both points',
        doneCriteria: ['cause found', 'fix proposed'],
      });

      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
      );
      const dispatch = persistence.getTeamExecutionDispatch(submission.executionId);
      expect(persistence.getTeamTask(dispatch.teamTaskId)).toMatchObject({
        status: 'completed',
        doneEvidence: [
          {
            criterion: 'cause found',
            evidence: `${WORKER_SELF_REPORTED_EVIDENCE_PREFIX}checked cause found`,
          },
          {
            criterion: 'fix proposed',
            evidence: `${WORKER_SELF_REPORTED_EVIDENCE_PREFIX}checked fix proposed`,
          },
        ],
      });
      persistence.close();
    });

    it.each([
      [
        'reported a criterion not done',
        'last-not-done',
        '「old file removed」: 未達と報告されました',
      ],
      ['returned no per-criterion report', 'none', '「old file removed」: 報告がありません'],
    ] as const)(
      'records a succeeded run whose Worker %s as failed, naming the unmet criterion',
      async (_label, criteriaReport, unmet) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Unmet done criterion');
        const runtime = new TestWorkerRuntime();
        runtime.criteriaReport = criteriaReport;
        const coordinator = new TeamCoordinator(persistence, runtime);
        const worker = await coordinator.hireWorker({
          taskId: task.id,
          role: 'reporter',
          objective: 'report every criterion',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
        const submission = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'create and remove',
          doneCriteria: ['new file created', 'old file removed'],
        });

        await waitFor(
          () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        );
        const dispatch = persistence.getTeamExecutionDispatch(submission.executionId);
        expect(persistence.getTeamTask(dispatch.teamTaskId)).toMatchObject({
          status: 'failed',
          doneEvidence: [],
        });
        const report = JSON.parse(coordinator.listWorkerReports(task.id, 0).at(-1)!.content) as {
          status: string;
          summary: string;
          verification: { name: string; outcome: string; detail?: string }[];
        };
        expect(report.status).toBe('failed');
        expect(report.summary).toContain(unmet);
        expect(report.summary).toContain('reporter: create and remove');
        expect(report.verification).toContainEqual({
          name: 'worker-done-criteria',
          outcome: 'fail',
          detail: expect.stringContaining(unmet),
        });
        expect(coordinator.get(task.id)?.workers.find(({ id }) => id === worker.id)?.state).toBe(
          'failed',
        );
        persistence.close();
      },
    );

    it('quarantines a write isolation whose Worker left a criterion unmet instead of integrating it', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Unmet write criterion');
      const runtime = new WorktreeWritingRuntime();
      runtime.criteriaReport = 'last-not-done';
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write and delete',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write the output and delete the old file',
        doneCriteria: ['worker-output.txt is written', 'old file is deleted'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        15_000,
      );

      expect(persistence.getTeamExecutionIsolation(submission.executionId)).toMatchObject({
        phase: 'quarantined',
      });
      expect(persistence.getTeamExecutionIsolationCompletion(submission.executionId)).toBeNull();
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { state: 'failed', terminalReason: 'worker_reported_failure' },
      ]);
      expect(existsSync(join(workspace, 'worker-output.txt'))).toBe(false);
      const dispatch = persistence.getTeamExecutionDispatch(submission.executionId);
      expect(persistence.getTeamTask(dispatch.teamTaskId)).toMatchObject({
        status: 'failed',
        doneEvidence: [],
      });
      persistence.close();
    });

    it.each([
      ['a report', 'succeeded', 'completed', 'done', [MAIN_CONFIRMED_REPORT_EVIDENCE]],
      ['a failure', 'failed', 'failed', 'failed', []],
    ] as const)(
      'records a direct Worker message that returned %s by Main’s own check, without a per-criterion report',
      async (_label, completionStatus, taskStatus, workerState, evidence) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Direct message');
        const runtime = new TestWorkerRuntime();
        runtime.completionStatus = completionStatus;
        runtime.criteriaReport = 'none';
        const execute = vi.spyOn(runtime, 'execute');
        const complete = vi.spyOn(persistence, 'completeTeamTaskWithReport');
        const coordinator = new TeamCoordinator(persistence, runtime);
        const worker = await coordinator.hireWorker({
          taskId: task.id,
          role: 'worker',
          objective: 'answer',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });

        await coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'answer now',
        });

        // The Worker is not asked to report the criterion Main checks itself.
        expect(execute.mock.calls[0]![0].doneCriteria).toEqual([]);
        expect(complete.mock.results.at(-1)?.value).toMatchObject({
          status: taskStatus,
          doneEvidence: evidence.map((text) => ({
            criterion: 'Workerが依頼に対する検証可能な報告を返す',
            evidence: text,
          })),
        });
        expect(coordinator.get(task.id)?.workers.find(({ id }) => id === worker.id)?.state).toBe(
          workerState,
        );
        persistence.close();
      },
    );

    it('fails a write execution whose isolation Main cannot read, even though its Worker wrote', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Unreadable write isolation');
      const runtime = new WorktreeWritingRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      // A state that should never occur: the isolation handed to the run has no active repository.
      const internals = coordinator as unknown as {
        prepareExecutionIsolation(
          ...args: unknown[]
        ): Promise<{ repositories: readonly { state: string }[] }>;
      };
      const prepare = internals.prepareExecutionIsolation.bind(coordinator);
      vi.spyOn(internals, 'prepareExecutionIsolation').mockImplementation(async (...args) => {
        const isolation = await prepare(...args);
        return {
          ...isolation,
          repositories: isolation.repositories.map((repository) => ({
            ...repository,
            state: 'ready',
          })),
        };
      });
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write the output',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write the output',
        doneCriteria: ['worker-output.txt is written'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        15_000,
      );

      const report = JSON.parse(coordinator.listWorkerReports(task.id, 0).at(-1)!.content) as {
        status: string;
        summary: string;
      };
      expect(report).toMatchObject({
        status: 'failed',
        summary: expect.stringContaining('作業場所をMainが確かめられない'),
      });
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { state: 'failed' },
      ]);
      expect(persistence.getTeamExecutionIsolationCompletion(submission.executionId)).toBeNull();
      expect(existsSync(join(workspace, 'worker-output.txt'))).toBe(false);
      persistence.close();
    });

    it.each([
      ['the work was written', new WorktreeWritingRuntime(), 'completed'],
      ['nothing was written', new TestWorkerRuntime(), 'failed'],
    ] as const)(
      'keeps the work, with what the Worker had no tool to check left to the Leader, only when %s',
      async (_name, runtime, state) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Unverified criterion');
        runtime.criteriaReport = 'last-unverified';
        const { workspace, manager } = configureGitWorkspace(persistence, task.id);
        const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
        const writer = await coordinator.hireWorker({
          taskId: task.id,
          role: 'writer',
          objective: 'write the output',
          contextInheritancePolicy: 'none',
          writeCapable: true,
        });
        const submission = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: writer.id,
          content: 'write the output',
          doneCriteria: ['worker-output.txt is written', 'node --check succeeds'],
          accessMode: 'workspace-write',
        });
        await waitFor(
          () => persistence.getTeamExecution(submission.executionId).state === state,
          15_000,
        );
        await waitFor(() => coordinator.listWorkerReports(task.id, 0).length > 0);
        const completed = state === 'completed';
        expect(existsSync(join(workspace, 'worker-output.txt'))).toBe(completed);
        const execution = coordinator
          .get(task.id)!
          .executions.find(({ id }) => id === submission.executionId)!;
        expect(execution.unverifiedCriteria).toEqual(
          completed ? ['node --check succeeds'] : undefined,
        );
        const report = JSON.parse(coordinator.listWorkerReports(task.id, 0).at(-1)!.content) as {
          status: string;
          verification: { name: string; outcome: string }[];
        };
        expect(report.status).toBe(completed ? 'succeeded' : 'failed');
        expect(report.verification).toContainEqual(
          expect.objectContaining({ name: 'worker-unverified-criteria', outcome: 'skipped' }),
        );
        persistence.close();
      },
    );

    it('fails a write execution whose isolation Main finds unchanged, without integrating it', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Unchanged write');
      // Reports every criterion done, but writes nothing.
      const runtime = new TestWorkerRuntime();
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write the output',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write the output',
        doneCriteria: ['worker-output.txt is written'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        15_000,
      );

      const report = JSON.parse(coordinator.listWorkerReports(task.id, 0).at(-1)!.content) as {
        status: string;
        summary: string;
        verification: { name: string; outcome: string }[];
      };
      expect(report.status).toBe('failed');
      expect(report.summary).toContain('ファイルが1つも変わらないまま');
      expect(report.verification).toContainEqual(
        expect.objectContaining({ name: 'worker-write-not-attempted', outcome: 'fail' }),
      );
      expect(persistence.getTeamExecutionIsolationCompletion(submission.executionId)).toBeNull();
      // Main's own write check overrode the Worker's reported success, which is a distinct
      // terminal reason from a Worker that reported failure itself (issue #584).
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { state: 'failed', terminalReason: 'workspace_write_unverified' },
      ]);
      const dispatch = persistence.getTeamExecutionDispatch(submission.executionId);
      expect(persistence.getTeamTask(dispatch.teamTaskId)).toMatchObject({
        status: 'failed',
        doneEvidence: [],
      });
      expect(
        spawnSync('git', ['-C', workspace, 'log', '-1', '--pretty=%s'], { encoding: 'utf8' })
          .stdout,
      ).toBe('base\n');
      persistence.close();
    });

    it('completes a simulated write execution, since the simulation writes no file', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Simulated write');
      const { manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(
        persistence,
        new DeterministicTeamWorkerRuntime(),
        manager,
      );
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'simulate a write',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: writer.id,
        content: 'write the output',
        doneCriteria: ['output written'],
        accessMode: 'workspace-write',
      });

      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
        15_000,
      );
      persistence.close();
    });

    it('limits integrated result authority to a live Manager and its completed subtree', async () => {
      await withIntegratedManagerResult(async ({ persistence, coordinator, request, manager }) => {
        const read = vi.fn(async (source: TeamResultReadSource) => source.executionId);
        await expect(coordinator.readTeamResult(request, read)).resolves.toBe(
          request.targetExecutionId,
        );
        read.mockClear();
        await expect(
          coordinator.readTeamResult(
            { ...request, targetExecutionId: request.callerExecutionId },
            read,
          ),
        ).rejects.toThrow();
        await expect(
          coordinator.readTeamResult({ ...request, callerAgentId: 'spoofed' }, read),
        ).rejects.toThrow();
        await expect(
          coordinator.readTeamResult({ ...request, rootId: 'foreign-root' }, read),
        ).rejects.toThrow();
        const getExecution = persistence.getTeamExecution.bind(persistence);
        for (const replacement of [
          { ...getExecution(request.targetExecutionId), state: 'running' as const },
          { ...getExecution(request.targetExecutionId), teamId: 'another-team' },
          { ...getExecution(request.callerExecutionId), state: 'completed' as const },
        ]) {
          const spy = vi
            .spyOn(persistence, 'getTeamExecution')
            .mockImplementation((id) => (id === replacement.id ? replacement : getExecution(id)));
          try {
            await expect(coordinator.readTeamResult(request, read)).rejects.toThrow();
          } finally {
            spy.mockRestore();
          }
        }
        const team = persistence.getTeamSnapshot(manager.teamId!);
        const child = getExecution(request.targetExecutionId).assigneeAgentId;
        const snapshot = vi.spyOn(persistence, 'getTeamSnapshot');
        try {
          snapshot.mockReturnValue({
            ...team,
            agents: team.agents.map((agent) =>
              agent.id === child ? { ...agent, parentAgentId: team.team.leaderAgentId } : agent,
            ),
          });
          await expect(coordinator.readTeamResult(request, read)).rejects.toThrow('subtree');
          snapshot.mockReturnValue({
            ...team,
            agents: team.agents.map((agent) =>
              agent.id === manager.id ? { ...agent, canDelegate: false } : agent,
            ),
          });
          await expect(coordinator.readTeamResult(request, read)).rejects.toThrow(
            'running Manager',
          );
          expect(read).not.toHaveBeenCalled();
          // A grandchild is in the same authority subtree; an intermediate Manager does not cut it off.
          snapshot.mockReturnValue({
            ...team,
            agents: [
              ...team.agents.map((agent) =>
                agent.id === child ? { ...agent, parentAgentId: 'nested-manager' } : agent,
              ),
              {
                ...team.agents.find((agent) => agent.id === manager.id)!,
                id: 'nested-manager',
                parentAgentId: manager.id,
              },
            ],
          });
          await expect(coordinator.readTeamResult(request, read)).resolves.toBe(
            request.targetExecutionId,
          );
        } finally {
          snapshot.mockRestore();
        }
      });
    }, 60_000);

    it('requires sealed integration heads and roots while permitting cleanup quarantine', async () => {
      await withIntegratedManagerResult(
        async ({ persistence, coordinator, request, workspace }) => {
          const getIsolation = persistence.getTeamExecutionIsolation.bind(persistence);
          const isolation = getIsolation(request.targetExecutionId)!;
          const repository = isolation.repositories[0]!;
          const read = vi.fn(async () => 'read');
          const spy = vi.spyOn(persistence, 'getTeamExecutionIsolation');
          try {
            for (const replacement of [
              { ...isolation, repositories: [{ ...repository, integratedHead: null }] },
              { ...isolation, repositories: [{ ...repository, integratedHead: 'f'.repeat(40) }] },
              {
                ...isolation,
                roots: isolation.roots.map((root) => ({ ...root, identity: 'f'.repeat(64) })),
              },
              {
                ...isolation,
                roots: isolation.roots.map((root) => ({
                  ...root,
                  sourcePath: `${root.sourcePath}-other`,
                })),
              },
            ]) {
              spy.mockImplementation((id) =>
                id === request.targetExecutionId ? replacement : getIsolation(id),
              );
              await expect(coordinator.readTeamResult(request, read)).rejects.toThrow();
            }
            expect(read).not.toHaveBeenCalled();
            spy.mockImplementation((id) =>
              id === request.targetExecutionId
                ? {
                    ...isolation,
                    phase: 'quarantined',
                    repositories: [{ ...repository, state: 'quarantined' }],
                  }
                : getIsolation(id),
            );
            await expect(coordinator.readTeamResult(request, read)).resolves.toBe('read');
          } finally {
            spy.mockRestore();
          }
          // Windows may keep the live workspace unrenamable; either outcome must preserve authority.
          const renamed = `${workspace}-saved`;
          const originalBinding = await workspaceMutationBinding(workspace);
          const originalHead = (
            await execFileAsync('git', ['-C', workspace, 'rev-parse', 'HEAD'])
          ).stdout.trim();
          read.mockClear();
          try {
            await rename(workspace, renamed);
          } catch (error) {
            if (
              process.platform !== 'win32' ||
              !(error instanceof Error) ||
              !('code' in error) ||
              error.code !== 'EBUSY'
            )
              throw error;
            expect(await workspaceMutationBinding(workspace)).toEqual(originalBinding);
            expect(existsSync(renamed)).toBe(false);
            expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe(
              'written by the Worker\n',
            );
            expect(
              (await execFileAsync('git', ['-C', workspace, 'rev-parse', 'HEAD'])).stdout.trim(),
            ).toBe(originalHead);
            await expect(coordinator.readTeamResult(request, read)).resolves.toBe('read');
            expect(read).toHaveBeenCalledTimes(1);
            return;
          }
          // The integration still exists in Git, but a replacement root has no authority to expose it.
          mkdirSync(workspace);
          try {
            await expect(coordinator.readTeamResult(request, read)).rejects.toThrow();
            expect(read).not.toHaveBeenCalled();
          } finally {
            rmSync(workspace, { recursive: true });
            await rename(renamed, workspace);
          }
        },
      );
    }, 60_000);

    it('reads legacy Mission results only from an existing matching sealed snapshot', async () => {
      await withIntegratedManagerResult(async ({ persistence, coordinator, request, manager }) => {
        const getIsolation = persistence.getTeamExecutionIsolation.bind(persistence);
        const isolation = getIsolation(request.targetExecutionId)!;
        const repository = isolation.repositories[0]!;
        const readWorkspace = persistence.readTurnWorkspaceSetForTask.bind(persistence);
        const identities = persistence.getTurnWorkspaceRootIdentities.bind(persistence);
        const isolationSpy = vi
          .spyOn(persistence, 'getTeamExecutionIsolation')
          .mockImplementation((id) => (id === request.targetExecutionId ? null : getIsolation(id)));
        const legacySpy = vi.spyOn(persistence, 'getTeamMissionWorktree').mockReturnValue({
          executionId: request.targetExecutionId,
          agentId: persistence.getTeamExecution(request.targetExecutionId).assigneeAgentId,
          repoPath: repository.repoPath,
          path: repository.worktreePath,
          baseHead: repository.baseHead,
          workerHead: repository.workerHead,
          integratedHead: repository.integratedHead,
          changedFiles: repository.changedFiles,
          state: 'cleaned',
          reason: null,
          createdAt: isolation.createdAt,
          updatedAt: isolation.updatedAt,
        });
        const missionSpy = vi.spyOn(persistence, 'getTeamMissionForExecution').mockReturnValue({
          mode: 'sequential',
          id: 'legacy',
          teamId: manager.teamId!,
          createdByAgentId: manager.id,
          state: 'completed',
          objective: 'legacy',
          doneCriteria: [],
          currentStepOrdinal: 1,
          steps: [],
          revision: 1,
          createdAt: isolation.createdAt,
          updatedAt: isolation.updatedAt,
          completedAt: isolation.updatedAt,
        });
        const snapshotSpy = vi
          .spyOn(persistence, 'readTurnWorkspaceSetForTask')
          .mockImplementation((taskId, turnId) =>
            turnId === 'team-mission:legacy' ? null : readWorkspace(taskId, turnId),
          );
        const identitySpy = vi
          .spyOn(persistence, 'getTurnWorkspaceRootIdentities')
          .mockImplementation((turnId) =>
            identities(turnId === 'team-mission:legacy' ? request.parentTurnId : turnId),
          );
        const ensure = vi.spyOn(persistence, 'ensureSequentialMissionSessionTurn');
        try {
          await expect(coordinator.readTeamResult(request, async () => 'read')).rejects.toThrow(
            'sealed root',
          );
          snapshotSpy.mockImplementation((taskId, turnId) =>
            readWorkspace(taskId, turnId === 'team-mission:legacy' ? request.parentTurnId : turnId),
          );
          await expect(coordinator.readTeamResult(request, async () => 'read')).resolves.toBe(
            'read',
          );
          expect(ensure).not.toHaveBeenCalled();
        } finally {
          for (const spy of [isolationSpy, legacySpy, missionSpy, snapshotSpy, identitySpy, ensure])
            spy.mockRestore();
        }
      });
    }, 60_000);

    it('fences each result read against integration and releases the fence during approval', async () => {
      const scheduler = new TeamIntegrationScheduler();
      await withIntegratedManagerResult(
        async ({ persistence, coordinator, request, workspacePath }) => {
          const isolation = persistence.getTeamExecutionIsolation(request.targetExecutionId)!;
          const keys = [
            isolation.roots[0]!.mutationKey,
            teamRepositoryMutationKey(isolation.repositories[0]!.repoPath),
          ];
          let releaseIntegration!: () => void;
          let integrationStarted!: () => void;
          const started = new Promise<void>((resolve) => {
            integrationStarted = resolve;
          });
          const integration = scheduler.submit({
            executionId: 'synthetic-integration',
            mutationKeys: keys,
            run: async () => {
              integrationStarted();
              await new Promise<void>((resolve) => {
                releaseIntegration = resolve;
              });
            },
          });
          await started;
          const read = vi.fn(async () => 'read');
          const controller = new AbortController();
          const canceled = coordinator.readTeamResult(
            { ...request, signal: controller.signal },
            read,
          );
          const rejected = expect(canceled).rejects.toThrow();
          await waitFor(() =>
            scheduler.snapshot().queuedExecutionIds.some((id) => id.startsWith('exclusive:')),
          );
          expect(read).not.toHaveBeenCalled();
          controller.abort();
          releaseIntegration();
          await integration;
          await rejected;
          expect(read).not.toHaveBeenCalled();

          let releaseRead!: () => void;
          let readStarted!: () => void;
          const reading = new Promise<void>((resolve) => {
            readStarted = resolve;
          });
          const heldRead = coordinator.readTeamResult(request, async () => {
            readStarted();
            await new Promise<void>((resolve) => {
              releaseRead = resolve;
            });
          });
          await reading;
          let followingIntegration = false;
          const following = scheduler.submit({
            executionId: 'after-read',
            mutationKeys: keys,
            run: async () => {
              followingIntegration = true;
            },
          });
          await Promise.resolve();
          expect(scheduler.snapshot().queuedExecutionIds).toContain('after-read');
          expect(
            scheduler.snapshot().activeExecutionIds.some((id) => id.startsWith('exclusive:')),
          ).toBe(true);
          expect(followingIntegration).toBe(false);
          releaseRead();
          await heldRead;
          await following;
          expect(followingIntegration).toBe(true);
          const midReadStop = new AbortController();
          await expect(
            coordinator.readTeamResult({ ...request, signal: midReadStop.signal }, async () => {
              midReadStop.abort();
              return 'must not return';
            }),
          ).rejects.toThrow();

          const lateStop = new AbortController();
          const worktrees = Reflect.get(coordinator, 'worktreeManager') as WorkerWorktreeManager;
          const resolveRepository = worktrees.resolveRepositoryPath.bind(worktrees);
          let returnedBytes = false;
          const late = vi
            .spyOn(worktrees, 'resolveRepositoryPath')
            .mockImplementation(async (path) => {
              const result = await resolveRepository(path);
              if (returnedBytes) lateStop.abort();
              return result;
            });
          try {
            await expect(
              coordinator.readTeamResult({ ...request, signal: lateStop.signal }, async () => {
                returnedBytes = true;
                return 'must not return';
              }),
            ).rejects.toThrow();
          } finally {
            late.mockRestore();
          }

          let allow!: () => void;
          let awaiting!: () => void;
          const awaitingApproval = new Promise<void>((resolve) => {
            awaiting = resolve;
          });
          const workspace = persistence.readTurnWorkspaceSetForTask(
            request.taskId,
            request.parentTurnId,
          )!;
          const harness = new ManagedCodingHarness({
            workspaceFor: () => ({
              ...workspace,
              roots: workspace.roots.map((root) => ({ ...root, path: workspacePath })),
            }),
            rootIdentityFor: () => undefined,
            policyEpochFor: () => 1,
            readTeamResult: (selection, run) =>
              coordinator.readTeamResult(
                { ...request, targetExecutionId: selection.executionId },
                run,
              ),
            authorizer: async () => {
              awaiting();
              await new Promise<void>((resolve) => {
                allow = resolve;
              });
              return { decision: 'allow', reason: 'test' };
            },
          });
          harness.startTurn(
            {
              taskId: request.taskId,
              turnId: request.parentTurnId,
              workspaceId: workspace.digest,
              policyEpoch: 1,
            },
            'codex',
          );
          const pending = harness.broker.dispatch({
            taskId: request.taskId,
            turnId: request.parentTurnId,
            callId: 'approval',
            providerName: 'read_file',
            input: { path: 'worker-output.txt', teamResultExecutionId: request.targetExecutionId },
          });
          await awaitingApproval;
          expect(scheduler.snapshot().activeExecutionIds).toEqual([]);
          let integrated = false;
          await scheduler.submit({
            executionId: 'during-approval',
            mutationKeys: keys,
            run: async () => {
              integrated = true;
            },
          });
          expect(integrated).toBe(true);
          allow();
          try {
            await expect(pending).resolves.toMatchObject({ content: 'written by the Worker\n' });
          } finally {
            await harness.dispose();
          }
        },
        scheduler,
      );
    }, 60_000);

    it('reads a completed descendant result from the central workspace while the Manager stays isolated', async () => {
      const { persistence, task, workspace, runtime, coordinator, manager } =
        await delegatingManagerTeam('Manager result read');
      const binding = await workspaceMutationBinding(workspace);
      persistence.setWorkspaceBinding(task.id, { path: binding.canonicalPath, ...binding });
      const turn = persistence.startTurn(task.id, 'Read the delegated result');
      const central = persistence.readTurnWorkspaceSetForTask(task.id, turn.turnId)!;
      let observed: unknown;
      let readFailure: unknown;
      runtime.delegations.push('workspace-write');
      runtime.afterDelegation = async ({ executionId, workspacePath, childExecutionId }) => {
        expect(existsSync(join(workspacePath, 'worker-output.txt'))).toBe(false);
        const isolated = {
          ...central,
          roots: central.roots.map((root) => ({ ...root, path: workspacePath })),
        };
        const harness = new ManagedCodingHarness({
          workspaceFor: () => isolated,
          rootIdentityFor: () => undefined,
          policyEpochFor: () => 1,
          authorizer: () => ({ decision: 'allow', reason: 'test' }),
          readTeamResult: (request, read) =>
            coordinator.readTeamResult(
              {
                taskId: task.id,
                parentTurnId: turn.turnId,
                callerExecutionId: executionId,
                callerAgentId: manager.id,
                targetExecutionId: request.executionId,
                ...(request.rootId === undefined ? {} : { rootId: request.rootId }),
              },
              read,
            ),
        });
        harness.startTurn(
          { taskId: task.id, turnId: turn.turnId, workspaceId: central.digest, policyEpoch: 1 },
          'codex',
        );
        try {
          await expect(
            harness.broker.dispatch({
              taskId: task.id,
              turnId: turn.turnId,
              callId: 'normal',
              providerName: 'read_file',
              input: { path: 'worker-output.txt' },
            }),
          ).rejects.toThrow();
          observed = await harness.broker.dispatch({
            taskId: task.id,
            turnId: turn.turnId,
            callId: 'result',
            providerName: 'read_file',
            input: { path: 'worker-output.txt', teamResultExecutionId: childExecutionId },
          });
        } catch (error) {
          readFailure = error;
        } finally {
          await harness.dispose();
        }
        expect(existsSync(join(workspacePath, 'worker-output.txt'))).toBe(false);
      };
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: manager.id,
        content: 'write and verify the result',
        doneCriteria: ['read the delegated output'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () =>
          ['completed', 'failed'].includes(
            persistence.getTeamExecution(submission.executionId).state,
          ),
        30_000,
      );
      expect(readFailure).toBeUndefined();
      expect(observed).toMatchObject({
        content: 'written by the Worker\n',
        source: { kind: 'team-result', executionId: runtime.childExecutionIds[0] },
      });
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe(
        'written by the Worker\n',
      );
      persistence.close();
    }, 60_000);

    it('lets a Manager meet a write request through the write its Worker completed, without writing itself', async () => {
      const { persistence, task, workspace, runtime, coordinator, manager } =
        await delegatingManagerTeam('Delegating Manager');
      runtime.delegations.push('workspace-write');

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: manager.id,
        content: 'have your Worker write the output',
        doneCriteria: ['output written by a Worker'],
        accessMode: 'workspace-write',
      });
      await waitFor(
        () =>
          ['completed', 'failed'].includes(
            persistence.getTeamExecution(submission.executionId).state,
          ),
        30_000,
      );

      expect(persistence.getTeamExecution(submission.executionId).state).toBe('completed');
      expect(runtime.childExecutionIds).toHaveLength(1);
      expect(persistence.getTeamExecution(runtime.childExecutionIds[0]!)).toMatchObject({
        createdByAgentId: manager.id,
        accessMode: 'workspace-write',
        state: 'completed',
      });
      // The Manager's own isolation stayed unchanged: the write in the workspace is its Worker's.
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe(
        'written by the Worker\n',
      );
      persistence.close();
    }, 60_000);

    it.each([
      // A Manager whose Team tools were missing cannot assign anything, so it ends here too.
      ['assigns nothing', null, true],
      ['only has its Worker read', 'read-only', true],
      ['has its Worker write nothing', 'workspace-write', false],
    ] as const)(
      'fails a Manager’s write request when it %s and writes nothing itself',
      async (_label, delegation, childWrites) => {
        const { persistence, task, workspace, runtime, coordinator, manager } =
          await delegatingManagerTeam('Manager without a write');
        runtime.delegations.push(delegation);
        runtime.childWrites = childWrites;

        const submission = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: manager.id,
          content: 'have your Worker write the output',
          doneCriteria: ['output written by a Worker'],
          accessMode: 'workspace-write',
        });
        await waitFor(
          () =>
            ['completed', 'failed'].includes(
              persistence.getTeamExecution(submission.executionId).state,
            ),
          30_000,
        );

        expect(persistence.getTeamExecution(submission.executionId).state).toBe('failed');
        expect(runtime.childExecutionIds).toHaveLength(delegation === null ? 0 : 1);
        const report = JSON.parse(coordinator.listWorkerReports(task.id, 0).at(-1)!.content) as {
          status: string;
          summary: string;
          verification: { name: string; outcome: string }[];
        };
        expect(report.status).toBe('failed');
        expect(report.summary).toContain('ファイルが1つも変わらないまま');
        expect(report.verification).toContainEqual(
          expect.objectContaining({ name: 'worker-write-not-attempted', outcome: 'fail' }),
        );
        expect(persistence.getTeamExecutionIsolationCompletion(submission.executionId)).toBeNull();
        // Main's own write check overrode the reported/claimed success, which is a distinct
        // terminal reason from a Worker that reported failure itself (issue #584).
        expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
          { state: 'failed', terminalReason: 'workspace_write_unverified' },
        ]);
        const dispatch = persistence.getTeamExecutionDispatch(submission.executionId);
        expect(persistence.getTeamTask(dispatch.teamTaskId)).toMatchObject({
          status: 'failed',
          doneEvidence: [],
        });
        expect(existsSync(join(workspace, 'worker-output.txt'))).toBe(false);
        persistence.close();
      },
      60_000,
    );

    it('does not count a write its Worker completed for an earlier execution of the Manager', async () => {
      const { persistence, task, workspace, runtime, coordinator, manager } =
        await delegatingManagerTeam('Earlier delegation');
      // The first step has the Worker write; the second claims a write and assigns nothing.
      runtime.delegations.push('workspace-write', null);

      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'write through the Worker, then claim another write',
        doneCriteria: ['both writes are integrated'],
        steps: [
          {
            workerId: manager.id,
            objective: 'have your Worker write the output',
            doneCriteria: ['output written by a Worker'],
            access: 'workspace-write',
          },
          {
            workerId: manager.id,
            objective: 'write the follow-up',
            doneCriteria: ['follow-up written'],
            access: 'workspace-write',
          },
        ],
      });
      await waitFor(
        () =>
          ['waiting_resume', 'completed', 'failed'].includes(
            persistence.getTeamMission(mission.id).state,
          ),
        40_000,
      );

      const [first, second] = persistence
        .getTeamMission(mission.id)
        .steps.map(({ executionId }) => executionId);
      expect(persistence.getTeamExecution(first!).state).toBe('completed');
      expect(runtime.childExecutionIds).toHaveLength(1);
      expect(persistence.getTeamExecution(runtime.childExecutionIds[0]!)).toMatchObject({
        createdByAgentId: manager.id,
        accessMode: 'workspace-write',
        state: 'completed',
      });
      expect(persistence.getTeamMission(mission.id).state).toBe('waiting_resume');
      // Main's own write check overrode the Worker's reported success, which is a distinct
      // terminal reason from a Worker that reported failure itself (issue #584).
      expect(persistence.listTeamAttempts(second!)).toMatchObject([
        { state: 'failed', terminalReason: 'workspace_write_unverified' },
      ]);
      const dispatch = persistence.getTeamExecutionDispatch(second!);
      expect(persistence.getTeamTask(dispatch.teamTaskId)).toMatchObject({
        status: 'failed',
        doneEvidence: [],
      });
      // A step waiting to resume is not a terminal report yet, so its result is read directly.
      const result = persistence
        .getTeamSnapshot(persistence.getTeamByTask(task.id)!.id)
        .messages.filter(
          ({ executionId, sourceAgentId }) =>
            executionId === second && sourceAgentId === manager.id,
        )
        .at(-1)!;
      const report = JSON.parse(result.content) as {
        status: string;
        verification: { name: string; outcome: string }[];
      };
      expect(report.status).toBe('failed');
      expect(report.verification).toContainEqual(
        expect.objectContaining({ name: 'worker-write-not-attempted', outcome: 'fail' }),
      );
      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe(
        'written by the Worker\n',
      );
      persistence.close();
    }, 60_000);

    it('credits a Worker’s write only to the Manager execution that was running when it was assigned, across rate-limit waits', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Rate-limited Manager');
      const { workspace, manager: worktrees } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, new TestWorkerRuntime(), worktrees);
      const team = persistence.promoteTaskToTeam(task.id);
      const manager = await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: 'Manager',
          objective: 'delegate the write',
          contextInheritancePolicy: 'none',
          writeCapable: true,
        },
        team.leaderAgentId,
        { maxDirectChildren: 2, maxDelegationLevels: 1, allowManagerChildren: false },
      );
      const writer = await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: 'Writer',
          objective: 'write the output',
          contextInheritancePolicy: 'none',
          writeCapable: true,
        },
        manager.id,
      );
      const other = await coordinator.hireWorker({
        taskId: task.id,
        role: 'Other',
        objective: 'work alongside',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const now = () => new Date().toISOString();
      const assign = (assigneeAgentId: string, createdByAgentId: string) =>
        persistence.createTeamExecution({
          teamId: team.id,
          assigneeAgentId,
          createdByAgentId,
          instruction: 'write the output',
          accessMode: 'workspace-write',
          now: now(),
        }).id;
      const start = (executionId: string) => {
        persistence.transitionTeamExecution({
          executionId,
          to: 'queued',
          now: now(),
          queueReason: 'global_concurrency',
        });
        persistence.transitionTeamExecution({ executionId, to: 'running', now: now() });
        const attempt = persistence.createTeamAttempt(executionId, now());
        persistence.transitionTeamAttempt({ attemptId: attempt.id, to: 'running', now: now() });
        return attempt.id;
      };
      const writeByWorker = () => {
        const child = assign(writer.id, manager.id);
        const attemptId = start(child);
        persistence.transitionTeamAttempt({ attemptId, to: 'completed', now: now() });
        persistence.transitionTeamExecution({ executionId: child, to: 'completed', now: now() });
      };
      // Main's verdict on a Manager run that reports done but left its own worktree unchanged.
      const internals = coordinator as unknown as {
        requireWorkspaceWrite(
          dispatched: { value: unknown; doneEvidence: unknown[]; simulated: boolean },
          input: {
            worker: typeof manager;
            accessMode: 'workspace-write';
            executionId: string;
            worktree: { baseHead: string };
            isolation: null;
          },
        ): Promise<{ value: { status: string; verification: { name: string }[] } }>;
      };
      // Each Manager run's own worktree, prepared before it starts and left unchanged.
      const baseHeads = new Map<string, string>();
      const prepare = async (executionId: string) => {
        const created = await worktrees.create({
          agentId: manager.id,
          worktreeId: executionId,
          repoPath: workspace,
        });
        baseHeads.set(executionId, created.baseHead);
      };
      const verdict = async (executionId: string) => {
        const judged = await internals.requireWorkspaceWrite(
          {
            value: {
              status: 'succeeded',
              summary: 'done',
              artifacts: [],
              verification: [],
              risks: [],
            },
            doneEvidence: [],
            simulated: false,
          },
          {
            worker: manager,
            accessMode: 'workspace-write',
            executionId,
            worktree: { baseHead: baseHeads.get(executionId)! },
            isolation: null,
          },
        );
        return judged.value;
      };

      // More than one page (500) of earlier activity, so Main reads the log past its first page.
      for (let index = 0; index < 600; index += 1)
        persistence.recordTeamV2Activity({
          teamId: team.id,
          type: 'worker_reported',
          subjectAgentId: other.id,
          payload: {},
          now: now(),
        });
      // The Manager runs A, which waits out a rate limit with its Attempt open.
      const first = assign(manager.id, team.leaderAgentId);
      await prepare(first);
      const firstAttempt = start(first);
      persistence.recordTeamAttemptRateLimited(firstAttempt, now());
      // Meanwhile it runs B, which has its Worker write. Every public path refuses a second
      // execution for a Worker with one pending (assignTask, assignMission, a Graph Mission), so the
      // rows are written directly: which run assigned a write must not rest on that refusal.
      const second = assign(manager.id, team.leaderAgentId);
      await prepare(second);
      const secondAttempt = start(second);
      // Another Worker's run starting in between does not change which run the Manager is in.
      start(assign(other.id, team.leaderAgentId));
      writeByWorker();
      expect(await verdict(second)).toMatchObject({ status: 'succeeded' });
      // B waits out a rate limit too, and A resumes its open Attempt first.
      persistence.recordTeamAttemptRateLimited(secondAttempt, now());
      persistence.transitionTeamExecution({ executionId: first, to: 'running', now: now() });
      persistence.transitionTeamAttempt({ attemptId: firstAttempt, to: 'running', now: now() });

      // B's write is not A's, though it was assigned while A's Attempt was open.
      const unwritten = await verdict(first);
      expect(unwritten.status).toBe('failed');
      expect(unwritten.verification).toContainEqual(
        expect.objectContaining({ name: 'worker-write-not-attempted' }),
      );
      // A write assigned in A's resumed run is A's, though B's Attempt is open too.
      writeByWorker();
      expect(await verdict(first)).toMatchObject({ status: 'succeeded' });
      persistence.close();
    }, 60_000);

    it('integrates a resumed write whose earlier Attempt already wrote, though the resumed one writes nothing', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Resumed write');
      const runtime = new WorktreeWritingRuntime();
      runtime.completionStatus = 'failed';
      const { workspace, manager } = configureGitWorkspace(persistence, task.id);
      const coordinator = coordinatorWithWorktrees(persistence, runtime, manager);
      const writer = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'finish the write on resume',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'write, fail, resume',
        doneCriteria: ['output integrated after resume'],
        steps: [
          {
            workerId: writer.id,
            objective: 'perform isolated write',
            doneCriteria: ['worker-output.txt exists'],
            access: 'workspace-write',
          },
          {
            workerId: writer.id,
            objective: 'verify integrated write',
            doneCriteria: ['worker-output.txt is integrated'],
            access: 'read-only',
          },
        ],
      });
      await waitFor(
        () => persistence.getTeamMission(mission.id).state === 'waiting_resume',
        20_000,
      );

      // The first Attempt left its write in the worktree. The resumed one only checks it.
      vi.spyOn(runtime, 'execute').mockImplementation((input) =>
        TestWorkerRuntime.prototype.execute.call(runtime, input),
      );
      runtime.completionStatus = 'succeeded';
      await coordinator.resumeMission(task.id, mission.id);
      await waitFor(() => persistence.getTeamMission(mission.id).state === 'completed', 10_000);

      expect(readFileSync(join(workspace, 'worker-output.txt'), 'utf8')).toBe('isolated\n');
      expect(persistence.listTeamAttempts(mission.steps[0]!.executionId)).toMatchObject([
        { ordinal: 1, state: 'failed' },
        { ordinal: 2, state: 'completed', startReason: 'manual_resume' },
      ]);
      persistence.close();
    }, 40_000);

    it('leaves per-criterion reports out of a Worker result too large for a Team message', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Large per-criterion report');
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          return {
            claims: {
              deliveryId: input.envelope.deliveryId,
              sourceAgentId: input.envelope.sourceAgentId,
              targetAgentId: input.envelope.targetAgentId,
            },
            completion: {
              status: 'succeeded',
              summary: 'checked every criterion',
              artifacts: [],
              verification: [],
              risks: [],
              criteria: (input.doneCriteria ?? []).map((criterion) => ({
                criterion,
                status: 'done',
                evidence: 'e'.repeat(4_000),
              })),
            },
          };
        },
        async stop() {},
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reporter',
        objective: 'report at length',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const doneCriteria = Array.from({ length: 25 }, (_, index) => `criterion ${index + 1}`);

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'check everything',
        doneCriteria,
      });
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
      );

      const content = coordinator.listWorkerReports(task.id, 0).at(-1)!.content;
      expect(content.length).toBeLessThanOrEqual(100_000);
      expect(JSON.parse(content)).not.toHaveProperty('criteria');
      const dispatch = persistence.getTeamExecutionDispatch(submission.executionId);
      expect(persistence.getTeamTask(dispatch.teamTaskId).doneEvidence).toHaveLength(25);
      persistence.close();
    });

    it('fails a Graph step whose Worker reported a criterion not done and runs no dependent step', async () => {
      const persistence = createPersistence();
      persistence.setRuntime('codex');
      persistence.setModel('gpt-5.6-terra');
      const task = persistence.createTask('Graph unmet criterion');
      const team = persistence.promoteTaskToTeam(task.id);
      persistence.transitionTeamState(team.id, 'forming');
      const keys = ['a', 'b'];
      const workers = keys.map((role) => {
        const worker = persistence.registerTeamWorker({
          teamId: team.id,
          role,
          objective: role,
          contextInheritancePolicy: 'summary',
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          writeCapable: false,
        });
        persistence.transitionWorkerState(worker.id, 'spawning');
        persistence.transitionWorkerState(worker.id, 'ready');
        return worker;
      });
      persistence.transitionTeamState(team.id, 'active');
      const plan: GraphMissionPlan = {
        mode: 'graph',
        objective: 'Review',
        doneCriteria: ['Reviewed'],
        steps: workers.map((worker, index) => ({
          key: keys[index]!,
          nodeId: keys[index]!,
          workerId: worker.id,
          objective: worker.role,
          doneCriteria: ['Reviewed', 'Findings listed'],
          access: 'read-only',
          dependsOn: index === 0 ? [] : ['a'],
          writeClaims: [],
          resourceClaims: [],
        })),
      };
      const diagram = {
        schema_version: 2,
        diagram_type: 'workflow',
        meta: { title: 'Review' },
        lanes: [{ id: 'work', label: 'Work' }],
        nodes: keys.map((id, col) => ({ id, col, lane: 'work', label: id, type: 'backend' })),
        edges: [{ id: 'ab', from: 'a', to: 'b' }],
      };
      const document = nextGraphDocument(task.id, diagram, null, [], [], plan);
      persistence.saveGraphDocument(document, 0);
      const context = graphMissionContextFor(persistence, task.id);
      const runtime = new TestWorkerRuntime();
      runtime.criteriaReport = 'last-not-done';
      const execute = vi.spyOn(runtime, 'execute');
      const scheduler = new TeamExecutionScheduler(1);
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
      );

      const mission = await coordinator.startGraphMission(task.id, async () => ({
        taskId: task.id,
        graphId: document.id,
        renderRevision: 1,
        semanticRevision: document.semanticRevision,
        semanticDigest: document.semanticDigest,
        workspaceDigest: context.workspace.digest,
        policyEpoch: context.policyEpoch,
        contextDigest: graphMissionContextDigest(context, new Set(workers.map(({ id }) => id))),
        consentId: randomUUID(),
        now: new Date().toISOString(),
      }));
      const executionId = persistence.getTeamMission(mission.id).steps[0]!.executionId;
      await waitFor(
        () =>
          persistence
            .listTeamAttempts(executionId)
            .some(({ state }) => ['completed', 'failed', 'interrupted'].includes(state)),
        15_000,
      );
      await waitFor(() => scheduler.snapshot().activeCount === 0, 15_000);

      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]![0].doneCriteria).toEqual(['Reviewed', 'Findings listed']);
      expect(persistence.listTeamAttempts(executionId).map(({ state }) => state)).not.toContain(
        'completed',
      );
      expect(persistence.getTeamExecution(executionId).state).not.toBe('completed');
      const dispatch = persistence.getTeamExecutionDispatch(executionId);
      expect(persistence.getTeamTask(dispatch.teamTaskId)).toMatchObject({ doneEvidence: [] });
      expect(persistence.getTeamTask(dispatch.teamTaskId).status).not.toBe('completed');
      expect(persistence.getTeamMission(mission.id).state).not.toBe('completed');
      persistence.close();
    }, 40_000);

    it('records the Worker runtime error code and diagnostic on the attempt without retrying a billing failure', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Billing failure');
      const diagnostics: TeamDiagnosticEvent[] = [];
      const userMessage = 'billing-user-message-canary';
      const assignment = 'assignment-content-canary';
      let executeCount = 0;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          executeCount += 1;
          throw new WorkerRuntimeFailureError(
            { code: 'RUNTIME_BILLING_REQUIRED', userMessage, retryable: false },
            'grok',
            'runtime-turn-billing',
            grokFailureDiagnostic('billing_error', 402),
          );
        },
        async stop() {},
      };
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        (event) => diagnostics.push(event),
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'billing worker',
        objective: 'prove billing is not retried',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: assignment,
        doneCriteria: ['never satisfied'],
      });

      await waitFor(() => persistence.getTeamExecution(submission.executionId).state === 'failed');
      const attempts = persistence.listTeamAttempts(submission.executionId);
      expect(executeCount).toBe(1);
      expect(attempts).toEqual([
        expect.objectContaining({ state: 'failed', terminalReason: 'runtime_failure' }),
      ]);
      const attempt = attempts[0];
      if (attempt === undefined) throw new Error('expected one attempt');
      const record = persistence.getTeamAttemptFailureDiagnostic(attempt.id);
      expect(record).toMatchObject({
        errorCode: 'RUNTIME_BILLING_REQUIRED',
        runtimeKind: 'grok',
        diagnostic: { failureStage: 'billing_error', httpStatus: 402 },
      });
      expect(persistence.getRuntimeFailureDiagnostic({ taskId: task.id })).toMatchObject({
        attemptId: attempt.id,
        errorCode: 'RUNTIME_BILLING_REQUIRED',
        httpStatus: 402,
      });
      expect(diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: 'team.attempt.runtime_failed',
            result: 'RUNTIME_BILLING_REQUIRED',
          }),
        ]),
      );
      expect(JSON.stringify(record)).not.toContain(userMessage);
      expect(JSON.stringify(record)).not.toContain(assignment);
      expect(JSON.stringify(diagnostics)).not.toContain(userMessage);
      expect(JSON.stringify(diagnostics)).not.toContain(assignment);
      persistence.close();
    });

    it('does not retry a read-only execution whose runtime observed a side effect before failing', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Side effect then failure');
      let executeCount = 0;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          executeCount += 1;
          const failure = new WorkerRuntimeFailureError(
            {
              code: 'RUNTIME_FAILED',
              userMessage: 'failed after a Team operation',
              retryable: true,
            },
            'claude',
            'runtime-turn-1',
            undefined,
          );
          Object.assign(failure, { safeToRetry: false });
          throw failure;
        },
        async stop() {},
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'side effect worker',
        objective: 'prove no replay',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'act then fail',
        doneCriteria: ['never satisfied'],
      });

      await waitFor(() => persistence.getTeamExecution(submission.executionId).state === 'failed');
      expect(executeCount).toBe(1);
      expect(persistence.listTeamAttempts(submission.executionId)).toHaveLength(1);
      persistence.close();
    });

    it('does not retry a read-only Manager that already hired a Worker', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Manager failure after hiring');
      const team = persistence.promoteTaskToTeam(task.id);
      let executeCount = 0;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          executeCount += 1;
          throw new WorkerRuntimeFailureError(
            { code: 'RUNTIME_PROTOCOL_ERROR', userMessage: 'manager crashed', retryable: true },
            'claude',
            'runtime-turn-1',
            undefined,
          );
        },
        async stop() {},
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      const manager = await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: 'Manager',
          objective: 'delegate',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        },
        team.leaderAgentId,
        { maxDirectChildren: 2, maxDelegationLevels: 1, allowManagerChildren: false },
      );
      await coordinator.hireWorkerAs(
        {
          taskId: task.id,
          role: 'Reader',
          objective: 'read',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        },
        manager.id,
      );
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: manager.id,
        content: 'delegate then crash',
        doneCriteria: ['never satisfied'],
      });

      await waitFor(() => persistence.getTeamExecution(submission.executionId).state === 'failed');
      expect(executeCount).toBe(1);
      expect(persistence.listTeamAttempts(submission.executionId)).toHaveLength(1);
      persistence.close();
    });

    it('still retries a read-only Worker once after a non-billing runtime failure and records each attempt', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Retryable runtime failure');
      const failures = [
        new WorkerRuntimeFailureError(
          { code: 'RUNTIME_FAILED', userMessage: 'first runtime failed', retryable: false },
          'grok',
          'runtime-turn-1',
          grokFailureDiagnostic('protocol_error'),
        ),
        new WorkerRuntimeFailureError(
          {
            code: 'RUNTIME_PROTOCOL_ERROR',
            userMessage: 'second runtime failed',
            retryable: true,
          },
          'grok',
          'runtime-turn-2',
          undefined,
        ),
      ];
      let executeCount = 0;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          const failure = failures[executeCount];
          executeCount += 1;
          if (failure === undefined) throw new Error('unexpected third execution');
          throw failure;
        },
        async stop() {},
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'retry worker',
        objective: 'prove one safe retry',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'fail then fail again',
        doneCriteria: ['never satisfied'],
      });

      await waitFor(() => persistence.getTeamExecution(submission.executionId).state === 'failed');
      const attempts = persistence.listTeamAttempts(submission.executionId);
      expect(attempts).toMatchObject([
        { state: 'failed', startReason: 'initial', terminalReason: 'runtime_failure' },
        { state: 'failed', startReason: 'automatic_retry', terminalReason: 'runtime_failure' },
      ]);
      const first = attempts[0];
      const second = attempts[1];
      if (first === undefined || second === undefined) throw new Error('expected two attempts');
      expect(persistence.getTeamAttemptFailureDiagnostic(first.id)).toMatchObject({
        errorCode: 'RUNTIME_FAILED',
        diagnostic: { failureStage: 'protocol_error' },
      });
      expect(persistence.getTeamAttemptFailureDiagnostic(second.id)).toMatchObject({
        errorCode: 'RUNTIME_PROTOCOL_ERROR',
        diagnostic: null,
      });
      persistence.close();
    });

    it('still retries and terminalizes a Worker when recording its runtime failure throws', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Unrecorded runtime failure');
      const diagnostics: TeamDiagnosticEvent[] = [];
      let executeCount = 0;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          executeCount += 1;
          throw new WorkerRuntimeFailureError(
            { code: 'RUNTIME_FAILED', userMessage: 'runtime failed', retryable: false },
            'grok',
            `runtime-turn-${executeCount}`,
            undefined,
          );
        },
        async stop() {},
      };
      const record = vi
        .spyOn(persistence, 'recordTeamAttemptFailureDiagnostic')
        .mockImplementation(() => {
          throw new Error('diagnostic store unavailable');
        });
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        (event) => diagnostics.push(event),
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'unrecorded worker',
        objective: 'prove recording failures do not stop retry or terminal handling',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'fail twice',
        doneCriteria: ['never satisfied'],
      });

      await waitFor(() => persistence.getTeamExecution(submission.executionId).state === 'failed');
      expect(executeCount).toBe(2);
      expect(record).toHaveBeenCalledTimes(2);
      expect(persistence.listTeamAttempts(submission.executionId)).toMatchObject([
        { state: 'failed', startReason: 'initial', terminalReason: 'runtime_failure' },
        { state: 'failed', startReason: 'automatic_retry', terminalReason: 'runtime_failure' },
      ]);
      expect(
        diagnostics
          .filter(({ event }) => event.startsWith('team.attempt.'))
          .map(({ event, result }) => ({ event, result })),
      ).toEqual([
        { event: 'team.attempt.failure_diagnostic_unrecorded', result: 'RUNTIME_FAILED' },
        { event: 'team.attempt.runtime_failed', result: 'RUNTIME_FAILED' },
        { event: 'team.attempt.failure_diagnostic_unrecorded', result: 'RUNTIME_FAILED' },
        { event: 'team.attempt.runtime_failed', result: 'RUNTIME_FAILED' },
      ]);
      expect(JSON.stringify(diagnostics)).not.toContain('diagnostic store unavailable');
      persistence.close();
    });

    it('records the failed Turn diagnostic without retrying when that Turn exit is then unconfirmed', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Billing failure with an unconfirmed exit');
      let executeCount = 0;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          executeCount += 1;
          throw new WorkerRuntimeExitUnconfirmedError(
            'Runtime process tree exit was not confirmed within 30 seconds',
            {
              originalError: new WorkerRuntimeFailureError(
                { code: 'RUNTIME_BILLING_REQUIRED', userMessage: 'billing', retryable: false },
                'grok',
                'runtime-turn-billing',
                grokFailureDiagnostic('billing_error', 402),
              ),
            },
          );
        },
        async stop() {},
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'unconfirmed billing worker',
        objective: 'keep the billing diagnostic',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'fail on billing',
        doneCriteria: ['never satisfied'],
      });

      await waitFor(() => persistence.getTeamExecution(submission.executionId).state === 'failed');
      expect(executeCount).toBe(1);
      const attempts = persistence.listTeamAttempts(submission.executionId);
      expect(attempts).toEqual([
        expect.objectContaining({ state: 'failed', terminalReason: 'runtime_failure' }),
      ]);
      expect(persistence.getTeamAttemptFailureDiagnostic(attempts[0]!.id)).toMatchObject({
        runtimeKind: 'grok',
        runtimeTurnId: 'runtime-turn-billing',
        errorCode: 'RUNTIME_BILLING_REQUIRED',
        diagnostic: { failureStage: 'billing_error', httpStatus: 402 },
      });
      persistence.close();
    });

    it.each<[string, ConstructorParameters<typeof WorkerRuntimeExitUnconfirmedError>[1]]>([
      ['after a completed Turn', undefined],
      [
        'after a non-billing Turn failure',
        {
          originalError: new WorkerRuntimeFailureError(
            { code: 'RUNTIME_FAILED', userMessage: 'runtime failed', retryable: false },
            'grok',
            'runtime-turn-failed',
            undefined,
          ),
        },
      ],
      ['when it was refused before starting', { startRefused: true }],
    ])(
      'does not retry a read-only Worker whose Turn exit is unconfirmed %s',
      async (_label, options) => {
        const persistence = createPersistence();
        const task = persistence.createTask('Unconfirmed read-only exit');
        let executeCount = 0;
        const runtime: TeamWorkerRuntime = {
          async start() {
            return { pid: null };
          },
          async execute() {
            executeCount += 1;
            throw new WorkerRuntimeExitUnconfirmedError(
              'Runtime process tree exit was not confirmed within 30 seconds',
              options,
            );
          },
          async stop() {},
        };
        const coordinator = new TeamCoordinator(persistence, runtime);
        const worker = await coordinator.hireWorker({
          taskId: task.id,
          role: 'unconfirmed reader',
          objective: 'never run a second CLI beside the first',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });
        const submission = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'read without a confirmed exit',
          doneCriteria: ['never satisfied'],
        });

        await waitFor(
          () => persistence.getTeamExecution(submission.executionId).state === 'failed',
        );
        expect(executeCount).toBe(1);
        expect(persistence.listTeamAttempts(submission.executionId)).toEqual([
          expect.objectContaining({ state: 'failed', startReason: 'initial' }),
        ]);
        persistence.close();
      },
    );

    it('records the failed Turn diagnostic for a Graph step whose Turn exit is then unconfirmed', async () => {
      const persistence = createPersistence();
      persistence.setRuntime('codex');
      persistence.setModel('gpt-5.6-terra');
      const task = persistence.createTask('Graph unconfirmed exit');
      const team = persistence.promoteTaskToTeam(task.id);
      persistence.transitionTeamState(team.id, 'forming');
      // A Graph plan needs two steps; only the first one runs, and it fails.
      const keys = ['a', 'b'];
      const workers = keys.map((role) => {
        const worker = persistence.registerTeamWorker({
          teamId: team.id,
          role,
          objective: role,
          contextInheritancePolicy: 'summary',
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          writeCapable: false,
        });
        persistence.transitionWorkerState(worker.id, 'spawning');
        persistence.transitionWorkerState(worker.id, 'ready');
        return worker;
      });
      persistence.transitionTeamState(team.id, 'active');
      const plan: GraphMissionPlan = {
        mode: 'graph',
        objective: 'Review',
        doneCriteria: ['Reviewed'],
        steps: workers.map((worker, index) => ({
          key: keys[index]!,
          nodeId: keys[index]!,
          workerId: worker.id,
          objective: worker.role,
          doneCriteria: ['Reviewed'],
          access: 'read-only',
          dependsOn: index === 0 ? [] : ['a'],
          writeClaims: [],
          resourceClaims: [],
        })),
      };
      const diagram = {
        schema_version: 2,
        diagram_type: 'workflow',
        meta: { title: 'Review' },
        lanes: [{ id: 'work', label: 'Work' }],
        nodes: keys.map((id, col) => ({ id, col, lane: 'work', label: id, type: 'backend' })),
        edges: [{ id: 'ab', from: 'a', to: 'b' }],
      };
      const document = nextGraphDocument(task.id, diagram, null, [], [], plan);
      persistence.saveGraphDocument(document, 0);
      const context = graphMissionContextFor(persistence, task.id);
      let executeCount = 0;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute() {
          executeCount += 1;
          throw new WorkerRuntimeExitUnconfirmedError(
            'Runtime process tree exit was not confirmed within 30 seconds',
            {
              originalError: new WorkerRuntimeFailureError(
                { code: 'RUNTIME_BILLING_REQUIRED', userMessage: 'billing', retryable: false },
                'grok',
                'runtime-turn-graph',
                grokFailureDiagnostic('billing_error', 402),
              ),
            },
          );
        },
        async stop() {},
      };
      const scheduler = new TeamExecutionScheduler(1);
      const coordinator = new TeamCoordinator(
        persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
      );

      const mission = await coordinator.startGraphMission(task.id, async () => ({
        taskId: task.id,
        graphId: document.id,
        renderRevision: 1,
        semanticRevision: document.semanticRevision,
        semanticDigest: document.semanticDigest,
        workspaceDigest: context.workspace.digest,
        policyEpoch: context.policyEpoch,
        contextDigest: graphMissionContextDigest(context, new Set(workers.map(({ id }) => id))),
        consentId: randomUUID(),
        now: new Date().toISOString(),
      }));
      const executionId = persistence.getTeamMission(mission.id).steps[0]!.executionId;
      await waitFor(
        () =>
          persistence
            .listTeamAttempts(executionId)
            .some(({ state }) => ['failed', 'interrupted', 'canceled'].includes(state)),
        15_000,
      );
      await waitFor(() => scheduler.snapshot().activeCount === 0, 15_000);

      expect(executeCount).toBe(1);
      const attempts = persistence.listTeamAttempts(executionId);
      expect(attempts).toEqual([expect.objectContaining({ state: 'interrupted' })]);
      // The CLI may still be running, so its step keeps the reservation (issue #556).
      expect(persistence.listGraphResourceReservations(mission.id)).toEqual([
        expect.objectContaining({ executionId, state: 'quarantined' }),
      ]);
      expect(persistence.getTeamAttemptFailureDiagnostic(attempts[0]!.id)).toMatchObject({
        runtimeKind: 'grok',
        runtimeTurnId: 'runtime-turn-graph',
        errorCode: 'RUNTIME_BILLING_REQUIRED',
        diagnostic: { failureStage: 'billing_error', httpStatus: 402 },
      });
      persistence.close();
    }, 40_000);

    it('terminalizes Task, Execution, and Delivery when preflight fails before an Attempt starts', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Preflight failure state');
      const coordinator = new TeamCoordinator(
        persistence,
        new TestWorkerRuntime(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => {
          throw new Error('deliberate preflight failure');
        },
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'preflight worker',
        objective: 'prove terminal state',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'fail before runtime',
        doneCriteria: ['never reached'],
      });

      await waitFor(() => persistence.getTeamExecution(submission.executionId).state === 'failed');
      const dispatch = persistence.getTeamExecutionDispatch(submission.executionId);
      expect(persistence.listTeamAttempts(submission.executionId)).toHaveLength(0);
      expect(persistence.getTeamTask(dispatch.teamTaskId)).toMatchObject({
        status: 'failed',
      });
      expect(persistence.getTeamDelivery(dispatch.messageId)).toMatchObject({
        state: 'failed',
        lastError: 'deliberate preflight failure',
      });
      expect(coordinator.get(task.id)?.workers.find(({ id }) => id === worker.id)?.state).toBe(
        'failed',
      );
      expect(
        coordinator
          .get(task.id)
          ?.messages.some(
            (message) =>
              message.sourceAgentId === worker.id &&
              message.content.includes('deliberate preflight failure'),
          ),
      ).toBe(true);
      persistence.close();
    });

    it('terminalizes a Mission when preflight fails before its first Attempt starts', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Mission preflight failure state');
      const coordinator = new TeamCoordinator(
        persistence,
        new TestWorkerRuntime(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => {
          throw new Error('deliberate Mission preflight failure');
        },
      );
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'Mission preflight worker',
        objective: 'prove terminal Mission state',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const mission = await coordinator.assignMission({
        taskId: task.id,
        objective: 'fail Mission before runtime',
        doneCriteria: ['never reached'],
        steps: [
          {
            workerId: worker.id,
            objective: 'first step',
            doneCriteria: ['never reached'],
            access: 'read-only',
          },
          {
            workerId: worker.id,
            objective: 'second step',
            doneCriteria: ['never reached'],
            access: 'read-only',
          },
        ],
      });
      const executionId = mission.steps[0]!.executionId;

      await waitFor(() => persistence.getTeamExecution(executionId).state === 'failed');
      const dispatch = persistence.getTeamExecutionDispatch(executionId);
      expect(persistence.listTeamAttempts(executionId)).toHaveLength(0);
      expect(persistence.getTeamTask(dispatch.teamTaskId).status).toBe('failed');
      expect(persistence.getTeamMission(mission.id).state).toBe('failed');
      expect(persistence.getTeamDelivery(dispatch.messageId)).toMatchObject({
        state: 'failed',
        lastError: 'deliberate Mission preflight failure',
      });
      persistence.close();
    });

    it('interrupts running executions for steer or cancel without changing execution identity', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Running execution control');
      const runtime = new InterruptibleWorkerRuntime();
      const coordinator = new TeamCoordinator(persistence, runtime);
      const workers = [];
      for (const role of ['steered', 'canceled'])
        workers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role,
            objective: role,
            contextInheritancePolicy: 'summary',
            writeCapable: false,
          }),
        );
      const [steeredWorker, canceledWorker] = workers;
      if (steeredWorker === undefined || canceledWorker === undefined)
        throw new Error('Expected two workers');
      const reserveBudget = vi.spyOn(persistence, 'reserveTeamBudget');
      const settleBudget = vi.spyOn(persistence, 'settleTeamBudget');
      const releaseBudget = vi.spyOn(persistence, 'releaseTeamBudget');
      const [steered, canceled] = await Promise.all([
        coordinator.assignTask({
          taskId: task.id,
          targetAgentId: steeredWorker.id,
          content: 'initial-steered',
          doneCriteria: ['runtime completes'],
        }),
        coordinator.assignTask({
          taskId: task.id,
          targetAgentId: canceledWorker.id,
          content: 'initial-canceled',
          doneCriteria: ['runtime completes'],
        }),
      ]);
      await waitFor(() => runtime.contents.length === 2);

      await expect(
        coordinator.steerExecution(task.id, steered.executionId, 'revised-running'),
      ).resolves.toMatchObject({ executionId: steered.executionId, state: 'queued' });
      await waitFor(
        () => runtime.contents.filter(({ agentId }) => agentId === steeredWorker.id).length === 2,
      );
      await expect(
        coordinator.cancelExecution(task.id, canceled.executionId),
      ).resolves.toMatchObject({ executionId: canceled.executionId, state: 'canceled' });

      expect(persistence.listTeamAttempts(steered.executionId)).toMatchObject([
        { ordinal: 1, state: 'interrupted', terminalReason: 'steered' },
        { ordinal: 2, state: 'running', terminalReason: null },
      ]);
      expect(persistence.listTeamAttempts(canceled.executionId)).toMatchObject([
        { ordinal: 1, state: 'canceled', terminalReason: 'user_canceled' },
      ]);
      expect(
        runtime.contents
          .filter(({ agentId }) => agentId === steeredWorker.id)
          .map(({ content }) => content),
      ).toEqual(['initial-steered', 'revised-running']);

      runtime.complete(steeredWorker.id);
      await waitFor(() => persistence.getTeamExecution(steered.executionId).state === 'completed');
      expect(persistence.listTeamAttempts(steered.executionId)).toMatchObject([
        { ordinal: 1, state: 'interrupted' },
        { ordinal: 2, state: 'completed' },
      ]);
      expect(persistence.getTeamExecution(canceled.executionId).state).toBe('canceled');
      const messagesByContent = new Map(
        coordinator.get(task.id)?.messages.map((message) => [message.content, message]) ?? [],
      );
      expect(messagesByContent.get('initial-steered')?.deliveryState).toBe('acked');
      expect(messagesByContent.get('revised-running')?.deliveryState).toBe('acked');
      expect(messagesByContent.get('initial-canceled')?.deliveryState).toBe('failed');
      expect(reserveBudget).toHaveBeenCalledTimes(3);
      expect(
        reserveBudget.mock.calls.filter(
          ([input]) => input.purpose === `team-execution:${steered.executionId}`,
        ),
      ).toHaveLength(2);
      const reservedIds = reserveBudget.mock.results.flatMap((result) =>
        result.value.map(({ id }: { id: string }) => id),
      );
      expect(new Set(reservedIds).size).toBe(24);
      expect(settleBudget).toHaveBeenCalledTimes(1);
      expect(releaseBudget).toHaveBeenCalledTimes(2);
      expect(
        persistence
          .getTeamBudgetStatus(steeredWorker.teamId)
          .every(({ reserved }) => reserved === 0),
      ).toBe(true);
      persistence.close();
    });

    it.each(['retry', 'stop'])('recovers a read-only 429 wait after restart (%s)', async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-team-429-'));
      cleanup.push(directory);
      const path = join(directory, 'test.sqlite3');
      const first = new SqlitePersistenceClient(path);
      let now = Date.now();
      const clock = () => new Date(now);
      const scheduler = new TeamExecutionScheduler(1);
      const runtime = new TestWorkerRuntime();
      vi.spyOn(runtime, 'execute').mockRejectedValue(new ProviderRateLimitedError('429', 45_000));
      const coordinator = new TeamCoordinator(
        first,
        runtime,
        undefined,
        clock,
        undefined,
        scheduler,
      );
      const task = first.createTask('Restart during Retry-After');
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reader',
        objective: 'read',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const { executionId } = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'read',
        doneCriteria: ['done'],
      });
      await waitFor(() => first.getTeamExecution(executionId).state === 'waiting_rate_limit');
      const attempt = first.listTeamAttempts(executionId)[0]!;
      const dispatch = first.getTeamExecutionDispatch(executionId);
      expect(attempt).toMatchObject({ state: 'waiting_rate_limit', providerCallOrdinal: 1 });
      expect(first.getTeamDelivery(dispatch.messageId)).toMatchObject({
        state: 'timedOut',
        attempt: 1,
      });
      expect(first.getTeamBudgetStatus(worker.teamId).every(({ reserved }) => reserved === 0)).toBe(
        true,
      );
      if (mode === 'stop') await coordinator.stopWorker(task.id, worker.id, { byUser: true });
      else expect(scheduler.cancelQueued(executionId)).toBe(true);
      first.close();

      now += 20_000;
      const reopened = new SqlitePersistenceClient(path);
      try {
        reopened.initializeMutationRecovery('restart', clock().toISOString());
        const reserve = vi.spyOn(reopened, 'reserveTeamBudget');
        const settle = vi.spyOn(reopened, 'settleTeamBudget');
        const second = new TestWorkerRuntime();
        const execute = vi.spyOn(second, 'execute');
        const jobs = new TeamExecutionScheduler(1, undefined, undefined, () => now);
        new TeamCoordinator(reopened, second, undefined, clock, undefined, jobs).recoverOnStartup();
        await new Promise((resolve) => setImmediate(resolve));
        expect(reserve).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        now += 25_000;
        jobs.notifyReadinessChanged();
        await new Promise((resolve) => setImmediate(resolve));
        if (mode === 'stop') {
          expect(reopened.getTeamExecution(executionId).state).toBe('canceled');
          expect(execute).not.toHaveBeenCalled();
          expect(reserve).not.toHaveBeenCalled();
          return;
        }
        expect(reopened.getTeamExecution(executionId).state).toBe('completed');
        expect(execute).toHaveBeenCalledOnce();
        expect(reopened.listTeamAttempts(executionId)).toMatchObject([
          { id: attempt.id, state: 'completed', ordinal: 1, providerCallOrdinal: 1 },
        ]);
        expect(reopened.getTeamExecutionDispatch(executionId)).toEqual(dispatch);
        expect(reopened.getTeamTask(dispatch.teamTaskId).status).toBe('completed');
        expect(reopened.getTeamDelivery(dispatch.messageId)).toMatchObject({
          state: 'acked',
          attempt: 2,
        });
        expect(reserve).toHaveBeenCalledOnce();
        expect(settle).toHaveBeenCalledOnce();
        expect(
          reopened.getTeamBudgetStatus(worker.teamId).every(({ reserved }) => reserved === 0),
        ).toBe(true);
      } finally {
        reopened.close();
      }
    });

    it('keeps a writable 429 wait on manual resume after restart', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask('Restart a rate-limited write');
      const coordinator = new TeamCoordinator(persistence, new TestWorkerRuntime());
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'writer',
        objective: 'write',
        contextInheritancePolicy: 'none',
        writeCapable: true,
      });
      const now = new Date().toISOString();
      const mission = persistence.createTeamMission({
        teamId: worker.teamId,
        createdByAgentId: persistence.getTaskLeader(task.id).id,
        objective: 'write and check',
        doneCriteria: ['done'],
        steps: [
          {
            workerId: worker.id,
            objective: 'write',
            access: 'workspace-write',
            doneCriteria: ['done'],
          },
          { workerId: worker.id, objective: 'check', access: 'read-only', doneCriteria: ['done'] },
        ],
        now,
      });
      persistence.transitionTeamMission(mission.id, 'running', now);
      const { executionId } = mission.steps[0]!;
      persistence.transitionTeamExecution({
        executionId,
        to: 'queued',
        queueReason: 'global_concurrency',
        now,
      });
      persistence.transitionTeamExecution({ executionId, to: 'running', now });
      const attempt = persistence.createTeamAttempt(executionId, now);
      persistence.transitionTeamAttempt({ attemptId: attempt.id, to: 'running', now });
      persistence.recordTeamAttemptRateLimited(attempt.id, now);
      persistence.initializeMutationRecovery('restart', now);
      coordinator.recoverOnStartup();
      expect(persistence.getTeamExecution(executionId).state).toBe('waiting_resume');
      expect(persistence.getTeamMission(mission.id).state).toBe('waiting_resume');
      persistence.prepareTeamMissionResume({ missionId: mission.id, executionId, now });
      expect(persistence.getTeamAttempt(attempt.id)).toMatchObject({
        state: 'canceled',
        terminalReason: 'superseded_by_resume',
      });
      persistence.close();
    });

    it('rehydrates an interrupted attempt into the Scheduler after app restart', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-team-rehydrate-'));
      cleanup.push(directory);
      const path = join(directory, 'test.sqlite3');
      const firstPersistence = new SqlitePersistenceClient(path);
      const task = firstPersistence.createTask('Restart execution recovery');
      const firstRuntime = new InterruptibleWorkerRuntime();
      const firstCoordinator = new TeamCoordinator(firstPersistence, firstRuntime);
      const worker = await firstCoordinator.hireWorker({
        taskId: task.id,
        role: 'recoverable',
        objective: 'resume after restart',
        contextInheritancePolicy: 'summary',
        writeCapable: false,
      });
      const submission = await firstCoordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'continue this exact instruction',
        doneCriteria: ['runtime completes after restart'],
      });
      await waitFor(() => firstRuntime.contents.length === 1);
      const firstAttempt = firstPersistence.listTeamAttempts(submission.executionId)[0];
      expect(firstAttempt?.state).toBe('running');
      firstPersistence.close();

      const reopened = new SqlitePersistenceClient(path);
      reopened.initializeMutationRecovery('replacement-instance', '2026-07-28T12:00:00.000Z');
      const reserveBudget = vi.spyOn(reopened, 'reserveTeamBudget');
      const settleBudget = vi.spyOn(reopened, 'settleTeamBudget');
      const secondRuntime = new InterruptibleWorkerRuntime();
      const secondCoordinator = new TeamCoordinator(reopened, secondRuntime);
      secondCoordinator.recoverOnStartup();
      await waitFor(() => secondRuntime.contents.length === 1);
      expect(reserveBudget).toHaveBeenCalledTimes(1);
      expect(
        reopened
          .getTeamBudgetStatus(worker.teamId)
          .find((entry) => entry.scope === 'team' && entry.kind === 'tokens')?.reserved,
      ).toBe(20_000);

      expect(reopened.getTeam(worker.teamId).state).toBe('active');
      expect(reopened.listTeamAttempts(submission.executionId)).toMatchObject([
        { id: firstAttempt?.id, ordinal: 1, state: 'interrupted', terminalReason: 'app_restart' },
        { ordinal: 2, state: 'running', terminalReason: null },
      ]);
      expect(secondRuntime.contents[0]).toMatchObject({
        agentId: worker.id,
        content: expect.stringMatching(/取り消せない操作[^]*continue this exact instruction$/u),
      });
      secondRuntime.complete(worker.id);
      await waitFor(() => reopened.getTeamExecution(submission.executionId).state === 'completed');
      expect(reopened.listTeamAttempts(submission.executionId)).toMatchObject([
        { ordinal: 1, state: 'interrupted' },
        { ordinal: 2, state: 'completed' },
      ]);
      expect(settleBudget).toHaveBeenCalledTimes(1);
      expect(
        reopened.getTeamBudgetStatus(worker.teamId).every(({ reserved }) => reserved === 0),
      ).toBe(true);
      reopened.close();
    });

    it('rejects runtime identity spoofing and fails the delivery closed', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask();
      const runtime = new TestWorkerRuntime();
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'worker',
        objective: 'work',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      runtime.spoofClaims = true;

      await expect(
        coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: worker.id,
          content: 'spoof attempt',
        }),
      ).rejects.toThrow('identity mismatch');
      const detail = coordinator.get(task.id);
      expect(detail?.workers.find(({ id }) => id === worker.id)?.state).toBe('failed');
      expect(detail?.messages[0]?.deliveryState).toBe('failed');
      persistence.close();
    });

    it('preserves a failed Worker report as failed instead of promoting it to completed', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask();
      const runtime = new TestWorkerRuntime();
      runtime.completionStatus = 'failed';
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'reviewer',
        objective: 'find a blocker',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });

      await coordinator.sendToWorker({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'report failure',
      });

      expect(coordinator.get(task.id)?.workers.find(({ id }) => id === worker.id)?.state).toBe(
        'failed',
      );
      persistence.close();
    });

    it('hasBusyWorkers reflects an in-flight dispatch and clears once it settles', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask();
      let releaseExecute: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        releaseExecute = resolve;
      });
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          await gate;
          return {
            claims: {
              deliveryId: input.envelope.deliveryId,
              sourceAgentId: input.envelope.sourceAgentId,
              targetAgentId: input.envelope.targetAgentId,
            },
            completion: {
              status: 'succeeded',
              summary: 'done',
              artifacts: [],
              verification: [],
              risks: [],
              criteria: allCriteriaDone(input.doneCriteria, 'done'),
            },
          };
        },
        async stop() {
          /* not exercised in this test */
        },
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'worker',
        objective: 'work',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      expect(coordinator.hasBusyWorkers(task.id)).toBe(false);

      const dispatch = coordinator.sendToWorker({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'go',
      });
      // Give sendToWorker's synchronous prefix (queued via the Task mailbox) a tick to actually
      // transition the Worker to 'busy' before asserting.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(coordinator.hasBusyWorkers(task.id)).toBe(true);

      releaseExecute?.();
      await dispatch;
      expect(coordinator.hasBusyWorkers(task.id)).toBe(false);
      persistence.close();
    });

    it('seals a manual Team execution at dispatch and passes its durable execution ID', async () => {
      const persistence = createPersistence();
      const project = persistence.createProject('Manual dispatch context');
      persistence.setProjectInstruction({
        projectId: project.id,
        expectedRevision: project.revision,
        instruction: 'Seal this at Team dispatch.',
      });
      const task = persistence.createTask('manual Team dispatch', false, project.id);
      let dispatchedExecutionId: string | undefined;
      let dispatchedInstruction: string | undefined;
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          dispatchedExecutionId = input.executionId;
          dispatchedInstruction =
            input.executionId === undefined
              ? undefined
              : persistence.prepareTeamExecutionContext(task.id, input.executionId).projectItems[0]
                  ?.content;
          return {
            claims: {
              deliveryId: input.envelope.deliveryId,
              sourceAgentId: input.envelope.sourceAgentId,
              targetAgentId: input.envelope.targetAgentId,
            },
            completion: {
              status: 'succeeded',
              summary: 'done',
              artifacts: [],
              verification: [],
              risks: [],
              criteria: allCriteriaDone(input.doneCriteria, 'done'),
            },
          };
        },
        async stop() {},
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'worker',
        objective: 'work',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });

      const submission = await coordinator.assignTask({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'dispatch now',
        doneCriteria: ['done'],
      });
      await waitFor(() => dispatchedExecutionId !== undefined);

      expect(dispatchedExecutionId).toBe(submission.executionId);
      expect(dispatchedInstruction).toBe('Seal this at Team dispatch.');
      await waitFor(
        () => persistence.getTeamExecution(submission.executionId).state === 'completed',
      );
      persistence.close();
    });

    it('pushes accepted, stage, reasoning, and batched output into the live Worker snapshot', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask();
      let releaseExecute: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        releaseExecute = resolve;
      });
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          input.onEvent?.({ type: 'accepted', at: '2026-07-26T00:00:00.000Z' });
          input.onEvent?.({
            type: 'activity',
            phase: 'planning',
            label: '方針を検討中',
            at: '2026-07-26T00:00:01.000Z',
          });
          input.onEvent?.({ type: 'reasoningPresence', active: true });
          input.onEvent?.({ type: 'outputDelta', text: '途中出力' });
          await gate;
          input.onEvent?.({ type: 'completed' });
          return {
            claims: {
              deliveryId: input.envelope.deliveryId,
              sourceAgentId: input.envelope.sourceAgentId,
              targetAgentId: input.envelope.targetAgentId,
            },
            completion: {
              status: 'succeeded',
              summary: '完了',
              artifacts: [],
              verification: [],
              risks: [],
              criteria: allCriteriaDone(input.doneCriteria, '完了'),
            },
          };
        },
        async stop() {},
      };
      const snapshots: ReturnType<TeamCoordinator['get']>[] = [];
      const coordinator = new TeamCoordinator(persistence, runtime, (_taskId, detail) => {
        snapshots.push(detail);
      });
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'worker',
        objective: 'stream',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });

      const dispatch = coordinator.sendToWorker({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'go',
      });
      // Progress is coalesced (issue #863), so the live state arrives with the trailing publish.
      const liveWorker = () => snapshots.at(-1)?.workers.find(({ id }) => id === worker.id);
      await waitFor(() => liveWorker()?.liveOutput === '途中出力');
      expect(liveWorker()).toMatchObject({
        state: 'busy',
        currentActivity: '方針を検討中',
        reasoningActive: true,
        liveOutput: '途中出力',
      });

      releaseExecute?.();
      await dispatch;
      expect(coordinator.get(task.id)?.workers.find(({ id }) => id === worker.id)).toMatchObject({
        state: 'done',
        reasoningActive: false,
        liveOutput: '',
      });
      persistence.close();
    });

    it('shows a silent Worker and names it to whoever waits, without recording progress', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask();
      let report: ((event: WorkerActivityEvent) => void) | undefined;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const coordinator = new TeamCoordinator(persistence, {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          report = input.onEvent;
          input.onEvent?.({ type: 'accepted', at: '2026-07-26T00:00:00.000Z' });
          await gate;
          return {
            claims: {
              deliveryId: input.envelope.deliveryId,
              sourceAgentId: input.envelope.sourceAgentId,
              targetAgentId: input.envelope.targetAgentId,
            },
            completion: {
              status: 'succeeded',
              summary: '完了',
              artifacts: [],
              verification: [],
              risks: [],
              criteria: allCriteriaDone(input.doneCriteria, '完了'),
            },
          };
        },
        async stop() {},
      });
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'worker',
        objective: 'stay silent',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const live = () => coordinator.get(task.id)?.workers.find(({ id }) => id === worker.id);
      const dispatch = coordinator.sendToWorker({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'go',
      });
      await waitFor(() => report !== undefined);
      const before = live();
      expect(before?.quietSinceMs).toBeUndefined();
      expect(coordinator.quietWorkers(task.id)).toEqual([]);

      report?.({ type: 'quiet', sinceMs: 1_000 });
      expect(live()).toMatchObject({
        state: 'busy',
        quietSinceMs: 1_000,
        currentActivity: before?.currentActivity,
        activityLog: before?.activityLog,
      });
      expect(coordinator.quietWorkers(task.id)).toEqual([
        { workerId: worker.id, role: 'worker', sinceMs: 1_000 },
      ]);
      expect(coordinator.quietWorkers(task.id, 'another-manager')).toEqual([]);

      report?.({ type: 'quiet', sinceMs: null });
      expect(live()?.quietSinceMs).toBeUndefined();

      report?.({ type: 'quiet', sinceMs: 2_000 });
      release();
      await dispatch;
      expect(live()?.quietSinceMs).toBeUndefined();
      expect(coordinator.quietWorkers(task.id)).toEqual([]);
      persistence.close();
    });

    // Issue #863: a Worker that streams thousands of progress events must not publish the whole
    // Team detail once per event, and the screen must still end on the latest progress.
    function streamingRuntime(
      stream: (onEvent: (event: WorkerActivityEvent) => void) => Promise<void>,
    ): { runtime: TeamWorkerRuntime; release(): void } {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          await stream((event) => input.onEvent?.(event));
          await gate;
          input.onEvent?.({ type: 'completed' });
          return {
            claims: {
              deliveryId: input.envelope.deliveryId,
              sourceAgentId: input.envelope.sourceAgentId,
              targetAgentId: input.envelope.targetAgentId,
            },
            completion: {
              status: 'succeeded',
              summary: '完了',
              artifacts: [],
              verification: [],
              risks: [],
              criteria: allCriteriaDone(input.doneCriteria, '完了'),
            },
          };
        },
        async stop() {},
      };
      return { runtime, release: () => release() };
    }

    it('coalesces a burst of Worker progress into a bounded number of publishes ending on the latest state', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask();
      const snapshots: TeamDetail[] = [];
      let streamStartIndex = -1;
      let streamEndIndex = -1;
      let streamedMs = 0;
      const { runtime, release } = streamingRuntime(async (onEvent) => {
        streamStartIndex = snapshots.length;
        const startedAt = performance.now();
        // 2,000 progress events spread over about one second, like many busy Workers.
        for (let batch = 0; batch < 20; batch += 1) {
          for (let index = 0; index < 100; index += 1) {
            const n = batch * 100 + index;
            onEvent({ type: 'outputDelta', text: `${n},` });
            if (index % 10 === 0)
              onEvent({ type: 'activity', phase: 'executing', label: `step ${n}`, at: '' });
            if (index % 25 === 0)
              onEvent({ type: 'fileChange', changes: [{ path: `f${n}.txt`, kind: 'add' }] });
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        streamedMs = performance.now() - startedAt;
        streamEndIndex = snapshots.length;
      });
      const coordinator = new TeamCoordinator(persistence, runtime, (_taskId, detail) => {
        snapshots.push(detail);
      });
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'worker',
        objective: 'stream',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const dispatch = coordinator.sendToWorker({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'go',
      });
      await waitFor(() => streamEndIndex >= 0, 10_000);

      // At most one publish per interval while streaming, plus the leading one.
      const published = streamEndIndex - streamStartIndex;
      expect(published).toBeGreaterThan(0);
      expect(published).toBeLessThanOrEqual(
        Math.ceil(streamedMs / TEAM_PROGRESS_PUBLISH_INTERVAL_MS) + 1,
      );
      // The trailing publish always delivers the latest progress.
      const liveWorker = () => snapshots.at(-1)?.workers.find(({ id }) => id === worker.id);
      await waitFor(() => liveWorker()?.liveOutput.endsWith('1999,') === true);
      expect(liveWorker()).toMatchObject({ state: 'busy', currentActivity: 'step 1990' });

      release();
      await dispatch;
      persistence.close();
    });

    it('publishes a Worker state change at once and drops the pending progress publish', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask();
      const snapshots: TeamDetail[] = [];
      let publishedByTerminal = -1;
      let afterTerminal = -1;
      let progressPending = false;
      let release: () => void = () => undefined;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const runtime: TeamWorkerRuntime = {
        async start() {
          return { pid: null };
        },
        async execute(input) {
          input.onEvent?.({ type: 'outputDelta', text: 'a' });
          input.onEvent?.({ type: 'outputDelta', text: 'b' });
          const beforeBurstEnd = snapshots.length;
          input.onEvent?.({ type: 'outputDelta', text: 'c' });
          progressPending = snapshots.length === beforeBurstEnd;
          const beforeTerminal = snapshots.length;
          input.onEvent?.({ type: 'completed' });
          publishedByTerminal = snapshots.length - beforeTerminal;
          afterTerminal = snapshots.length;
          await hold;
          return {
            claims: {
              deliveryId: input.envelope.deliveryId,
              sourceAgentId: input.envelope.sourceAgentId,
              targetAgentId: input.envelope.targetAgentId,
            },
            completion: {
              status: 'succeeded',
              summary: '完了',
              artifacts: [],
              verification: [],
              risks: [],
              criteria: allCriteriaDone(input.doneCriteria, '完了'),
            },
          };
        },
        async stop() {},
      };
      const coordinator = new TeamCoordinator(persistence, runtime, (_taskId, detail) => {
        snapshots.push(detail);
      });
      const worker = await coordinator.hireWorker({
        taskId: task.id,
        role: 'worker',
        objective: 'stream',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });
      const dispatch = coordinator.sendToWorker({
        taskId: task.id,
        targetAgentId: worker.id,
        content: 'go',
      });
      await waitFor(() => afterTerminal >= 0);

      // Progress right after a publish waits, but the completion goes out synchronously.
      expect(progressPending).toBe(true);
      expect(publishedByTerminal).toBe(1);
      expect(snapshots.at(-1)?.workers.find(({ id }) => id === worker.id)?.liveOutput).toBe('');
      // The wait for the earlier progress was dropped: nothing more is published on its timer.
      await new Promise((resolve) => setTimeout(resolve, TEAM_PROGRESS_PUBLISH_INTERVAL_MS * 2));
      expect(snapshots.length).toBe(afterTerminal);

      release();
      await dispatch;
      persistence.close();
    });

    it('stops every owned Worker through the runtime and completes the Team', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask();
      const runtime = new TestWorkerRuntime();
      const coordinator = new TeamCoordinator(persistence, runtime);
      const workers = [];
      for (const role of ['one', 'two', 'three'])
        workers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role,
            objective: role,
            contextInheritancePolicy: 'none',
            writeCapable: false,
          }),
        );

      const detail = await coordinator.stopAll(task.id);
      expect(new Set(runtime.stopped)).toEqual(new Set(workers.map(({ id }) => id)));
      expect(detail.team.state).toBe('completed');
      expect(
        detail.workers
          .filter(({ kind }) => kind === 'worker')
          .every(({ state }) => state === 'stopped'),
      ).toBe(true);
      persistence.close();
    });

    it('keeps stopping the remaining Workers when one Worker stop is unconfirmed', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask();
      const stopped: string[] = [];
      let failingId = '';
      const runtime: TeamWorkerRuntime = {
        start: async () => ({ pid: null }),
        stop: async (agentId) => {
          stopped.push(agentId);
          if (agentId === failingId) throw new Error('CLIの停止を確認できませんでした。');
        },
        execute: async () => {
          throw new Error('not used');
        },
      };
      const coordinator = new TeamCoordinator(persistence, runtime);
      const workers = [];
      for (const role of ['one', 'two', 'three'])
        workers.push(
          await coordinator.hireWorker({
            taskId: task.id,
            role,
            objective: role,
            contextInheritancePolicy: 'none',
            writeCapable: false,
          }),
        );
      failingId = workers[0]!.id;

      await expect(coordinator.stopAll(task.id)).rejects.toThrow(
        'CLIの停止を確認できませんでした。',
      );
      expect(new Set(stopped)).toEqual(new Set(workers.map(({ id }) => id)));
      const detail = coordinator.get(task.id)!;
      const state = (id: string) => detail.workers.find((worker) => worker.id === id)?.state;
      expect(state(workers[1]!.id)).toBe('stopped');
      expect(state(workers[2]!.id)).toBe('stopped');
      // The Worker whose stop is unconfirmed is not reported as stopped, and the Team stays open.
      expect(state(workers[0]!.id)).not.toBe('stopped');
      expect(detail.team.state).not.toBe('completed');
      persistence.close();
    });

    it('re-forms a completed Team when a later turn explicitly hires a fresh Worker', async () => {
      const persistence = createPersistence();
      const task = persistence.createTask();
      const runtime = new TestWorkerRuntime();
      const coordinator = new TeamCoordinator(persistence, runtime);
      const previous = await coordinator.hireWorker({
        taskId: task.id,
        role: 'previous greeting worker',
        objective: 'greet once',
        contextInheritancePolicy: 'none',
        writeCapable: false,
      });

      await coordinator.sendToWorker({
        taskId: task.id,
        targetAgentId: previous.id,
        content: 'first greeting',
      });
      expect(coordinator.get(task.id)?.workers.find(({ id }) => id === previous.id)?.state).toBe(
        'done',
      );
      const historicalMessageSeq = coordinator.latestTeamMessageSeq(task.id);
      expect(historicalMessageSeq).toBeGreaterThan(0);
      await expect(
        coordinator.hireWorkerAs(
          {
            taskId: task.id,
            role: 'invalid child',
            objective: 'must not reopen the Team',
            contextInheritancePolicy: 'none',
            writeCapable: false,
          },
          previous.id,
        ),
      ).rejects.toThrow('A terminal Agent cannot hire child Agents');
      expect(coordinator.get(task.id)?.team.state).toBe('completed');

      vi.spyOn(runtime, 'start').mockRejectedValueOnce(new Error('runtime unavailable'));
      await expect(
        coordinator.hireWorker({
          taskId: task.id,
          role: 'failed replacement',
          objective: 'must not reopen before runtime startup',
          contextInheritancePolicy: 'none',
          writeCapable: false,
        }),
      ).rejects.toThrow('runtime unavailable');
      expect(coordinator.get(task.id)?.team.state).toBe('completed');
      const failedReplacement = coordinator
        .get(task.id)
        ?.workers.find(({ role }) => role === 'failed replacement');
      expect(failedReplacement?.state).toBe('failed');

      const fresh = await coordinator.hireWorker({
        taskId: task.id,
        role: 'fresh greeting worker',
        objective: 'greet again',
        contextInheritancePolicy: 'summary',
        writeCapable: false,
      });

      const detail = coordinator.get(task.id);
      expect(detail?.team.state).toBe('active');
      expect(detail?.workers.find(({ id }) => id === previous.id)?.state).toBe('stopped');
      expect(detail?.workers.find(({ id }) => id === failedReplacement?.id)?.state).toBe('stopped');
      expect(detail?.workers.find(({ id }) => id === fresh.id)?.state).toBe('ready');
      expect(coordinator.latestTeamMessageSeq(task.id)).toBe(historicalMessageSeq);
      persistence.close();
    });

    describe('hiring into a failed Team (issue #1269)', () => {
      const hire = (coordinator: TeamCoordinator, taskId: string, role: string) =>
        coordinator.hireWorker({
          taskId,
          role,
          objective: `${role} の作業`,
          contextInheritancePolicy: 'none',
          writeCapable: false,
        });

      async function failedTeam(runtime: TestWorkerRuntime) {
        const persistence = createPersistence();
        const task = persistence.createTask('failed Team');
        const coordinator = new TeamCoordinator(persistence, runtime);
        const previous = await hire(coordinator, task.id, 'failing worker');
        runtime.completionStatus = 'failed';
        await coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: previous.id,
          content: 'x',
        });
        runtime.completionStatus = 'succeeded';
        expect(coordinator.get(task.id)?.team.state).toBe('failed');
        expect(coordinator.get(task.id)?.workers.find(({ id }) => id === previous.id)?.state).toBe(
          'failed',
        );
        return { persistence, task, coordinator, previous };
      }

      it('re-forms it, keeping the failed Worker as history, and the new Worker works', async () => {
        const runtime = new TestWorkerRuntime();
        const { persistence, task, coordinator, previous } = await failedTeam(runtime);
        // A Worker that failed stays unable to hire.
        await expect(
          coordinator.hireWorkerAs(
            {
              taskId: task.id,
              role: 'child',
              objective: 'must not reopen the Team',
              contextInheritancePolicy: 'none',
              writeCapable: false,
            },
            previous.id,
          ),
        ).rejects.toThrow('A terminal Agent cannot hire child Agents');
        expect(coordinator.get(task.id)?.team.state).toBe('failed');

        const fresh = await hire(coordinator, task.id, 'fresh worker');
        const detail = coordinator.get(task.id);
        expect(detail?.team.state).toBe('active');
        expect(detail?.workers.find(({ id }) => id === previous.id)?.state).toBe('stopped');
        expect(detail?.workers.find(({ id }) => id === fresh.id)?.state).toBe('ready');

        await coordinator.sendToWorker({ taskId: task.id, targetAgentId: fresh.id, content: 'y' });
        expect(coordinator.get(task.id)?.team.state).toBe('completed');
        persistence.close();
      });

      it('refuses while the failed run still has work recorded, and the Team stays failed', async () => {
        const persistence = createPersistence();
        const task = persistence.createTask('failed Team with work left');
        let release!: () => void;
        const hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        const runtime = new (class extends TestWorkerRuntime {
          override async execute(
            input: Parameters<TestWorkerRuntime['execute']>[0],
          ): Promise<WorkerRuntimeResult> {
            await hold;
            return super.execute(input);
          }
        })();
        const coordinator = new TeamCoordinator(persistence, runtime);
        const busy = await hire(coordinator, task.id, 'busy worker');
        const submission = await coordinator.assignTask({
          taskId: task.id,
          targetAgentId: busy.id,
          content: 'long work',
          doneCriteria: ['return a result'],
        });
        await waitFor(
          () => persistence.getTeamExecution(submission.executionId).state === 'running',
        );
        // The Team failed while the work is still recorded as running.
        const team = persistence.getTeamByTask(task.id)!;
        persistence.transitionTeamState(team.id, 'failed');

        const refusal = await hire(coordinator, task.id, 'new worker').catch(
          (error: unknown) => error,
        );
        expect(refusal).toBeInstanceOf(TeamRehireBlockedError);
        expect((refusal as Error).message).toBe(
          'このタスクの Team は失敗で終わりましたが、失敗した Team の残りが片付いていないため、新しい Worker を雇えません（Team は失敗のままです）。残っているもの: 止まっていない Worker 1 人、終わっていない Worker の作業 1 件（再開待ちを含む）。Team の画面で、再開待ちの作業を再開して終わらせるか、「すべて停止」で止めてください。片付いてから、もう一度 Worker を雇ってください。',
        );
        const detail = coordinator.get(task.id);
        expect(detail?.team.state).toBe('failed');
        expect(detail?.workers.map(({ role }) => role)).not.toContain('new worker');

        release();
        await waitFor(() =>
          ['completed', 'failed', 'canceled'].includes(
            persistence.getTeamExecution(submission.executionId).state,
          ),
        );
        persistence.close();
      });

      it('refuses while a failed Worker’s process may still run, naming it', async () => {
        const runtime = new (class extends TestWorkerRuntime {
          unsettled = new Set<string>();
          hasUnsettledWorker(agentId: string): boolean {
            return this.unsettled.has(agentId);
          }
        })();
        const { persistence, task, coordinator, previous } = await failedTeam(runtime);
        runtime.unsettled.add(previous.id);
        await expect(hire(coordinator, task.id, 'new worker')).rejects.toThrow(
          'このタスクの Team は失敗で終わりましたが、失敗した Team の残りが片付いていないため、新しい Worker を雇えません（Team は失敗のままです）。残っているもの: 終了を確かめられていない Worker の AI 1 人。Worker の AI が終わったと確かめられるまで待つか、アプリを再起動してください。片付いてから、もう一度 Worker を雇ってください。',
        );
        expect(coordinator.get(task.id)?.team.state).toBe('failed');
        expect(coordinator.get(task.id)?.workers.map(({ role }) => role)).not.toContain(
          'new worker',
        );

        runtime.unsettled.clear();
        await hire(coordinator, task.id, 'new worker');
        expect(coordinator.get(task.id)?.team.state).toBe('active');
        persistence.close();
      });

      it('stops the started runtime when a leftover appears while the new Worker starts', async () => {
        const runtime = new TestWorkerRuntime();
        const { persistence, task, coordinator } = await failedTeam(runtime);
        const blockers = vi.spyOn(persistence, 'listFailedTeamRehireBlockers');
        // Clear when the hire is checked and registered; a leftover when the Team is re-formed.
        blockers
          .mockReturnValueOnce([])
          .mockReturnValueOnce([])
          .mockReturnValueOnce([{ kind: 'executions', count: 1 }]);
        await expect(hire(coordinator, task.id, 'raced worker')).rejects.toThrow(
          TeamRehireBlockedError,
        );
        const raced = coordinator.get(task.id)?.workers.find(({ role }) => role === 'raced worker');
        expect(raced?.state).toBe('failed');
        expect(runtime.stopped).toContain(raced?.id);
        expect(coordinator.get(task.id)?.team.state).toBe('failed');
        blockers.mockRestore();
        persistence.close();
      });

      // The Leader may call the hire tool several times in one reply. The Task's queue runs each
      // hire, its runtime start and the re-form included, before the next one starts, so a later
      // hire never sees an earlier one's Worker still starting as a leftover of the failed run.
      /** Once armed, holds the next start until released (and may fail it); others run freely. */
      class HeldStartRuntime extends TestWorkerRuntime {
        readonly startedRoles: string[] = [];
        private held: { promise: Promise<void>; release: () => void } | null = null;
        failFirstStart = false;
        arm(): void {
          let release!: () => void;
          const promise = new Promise<void>((resolve) => {
            release = resolve;
          });
          this.held = { promise, release };
          this.startedRoles.length = 0;
        }
        override async start(worker: AgentRecord): Promise<{ pid: null }> {
          this.startedRoles.push(worker.role);
          const held = this.held;
          if (held !== null && this.startedRoles.length === 1) {
            await held.promise;
            if (this.failFirstStart) throw new Error('first runtime unavailable');
          }
          return super.start(worker);
        }
        release(): void {
          this.held?.release();
          this.held = null;
        }
      }

      const concurrentHires = async (
        coordinator: TeamCoordinator,
        runtime: HeldStartRuntime,
        taskId: string,
      ) => {
        runtime.arm();
        const hires = ['one', 'two', 'three'].map((role) =>
          hire(coordinator, taskId, role).then(
            (worker) => ({ ok: true as const, worker }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
        );
        await waitFor(() => runtime.startedRoles.length === 1);
        // While the first Worker is still starting, the others wait in the queue: none started.
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(runtime.startedRoles).toEqual(['one']);
        runtime.release();
        return Promise.all(hires);
      };

      it('hires every Worker the Leader asks for at once into a failed Team, one after another', async () => {
        const runtime = new HeldStartRuntime();
        const { persistence, task, coordinator, previous } = await failedTeam(runtime);
        const results = await concurrentHires(coordinator, runtime, task.id);
        expect(results.map(({ ok }) => ok)).toEqual([true, true, true]);
        expect(runtime.startedRoles).toEqual(['one', 'two', 'three']);
        expect(runtime.maxActiveStarts).toBe(1);
        const detail = coordinator.get(task.id);
        expect(detail?.team.state).toBe('active');
        expect(detail?.workers.find(({ id }) => id === previous.id)?.state).toBe('stopped');
        expect(
          detail?.workers
            .filter(({ role }) => ['one', 'two', 'three'].includes(role))
            .map(({ state }) => state),
        ).toEqual(['ready', 'ready', 'ready']);
        persistence.close();
      });

      it('refuses every one of hires asked for at once while the failed run left a Worker at work', async () => {
        const runtime = new HeldStartRuntime();
        const persistence = createPersistence();
        const task = persistence.createTask('failed Team with a Worker left');
        const coordinator = new TeamCoordinator(persistence, runtime);
        const lingering = await hire(coordinator, task.id, 'lingering');
        persistence.transitionTeamState(persistence.getTeamByTask(task.id)!.id, 'failed');
        const results = await Promise.all(
          ['one', 'two', 'three'].map((role) =>
            hire(coordinator, task.id, role).catch((error: unknown) => error),
          ),
        );
        for (const result of results) {
          expect(result).toBeInstanceOf(TeamRehireBlockedError);
          expect((result as TeamRehireBlockedError).blockers).toEqual([
            { kind: 'workers', count: 1 },
          ]);
        }
        const detail = coordinator.get(task.id);
        expect(detail?.team.state).toBe('failed');
        expect(detail?.workers.filter(({ kind }) => kind === 'worker').map(({ id }) => id)).toEqual(
          [lingering.id],
        );
        persistence.close();
      });

      it('lets the next hire re-form the Team when the first one asked for at once fails to start', async () => {
        const runtime = new HeldStartRuntime();
        const { persistence, task, coordinator, previous } = await failedTeam(runtime);
        runtime.failFirstStart = true;
        const results = await concurrentHires(coordinator, runtime, task.id);
        expect(results[0]).toMatchObject({ ok: false });
        expect((results[0] as { error: Error }).error.message).toBe('first runtime unavailable');
        expect(results.slice(1).map(({ ok }) => ok)).toEqual([true, true]);
        const detail = coordinator.get(task.id);
        expect(detail?.team.state).toBe('active');
        // The failed start is history of the run before the re-form, like the earlier failure.
        expect(detail?.workers.find(({ id }) => id === previous.id)?.state).toBe('stopped');
        expect(detail?.workers.find(({ role }) => role === 'one')?.state).toBe('stopped');
        expect(
          detail?.workers
            .filter(({ role }) => ['two', 'three'].includes(role))
            .map(({ state }) => state),
        ).toEqual(['ready', 'ready']);
        persistence.close();
      });

      it('hires at once into a completed Team the same way (the behaviour before issue #1269)', async () => {
        const runtime = new HeldStartRuntime();
        const persistence = createPersistence();
        const task = persistence.createTask('completed Team');
        const coordinator = new TeamCoordinator(persistence, runtime);
        const previous = await hire(coordinator, task.id, 'previous');
        await coordinator.sendToWorker({
          taskId: task.id,
          targetAgentId: previous.id,
          content: 'x',
        });
        expect(coordinator.get(task.id)?.team.state).toBe('completed');
        const results = await concurrentHires(coordinator, runtime, task.id);
        expect(results.map(({ ok }) => ok)).toEqual([true, true, true]);
        expect(runtime.maxActiveStarts).toBe(1);
        expect(coordinator.get(task.id)?.team.state).toBe('active');
        persistence.close();
      });
    });

    describe('hiring a writing Worker checks the Workspace first (issue #1241)', () => {
      const hire = (coordinator: TeamCoordinator, taskId: string, writeCapable: boolean) =>
        coordinator.hireWorker({
          taskId,
          role: writeCapable ? 'Writer' : 'Reader',
          objective: 'one small file',
          contextInheritancePolicy: 'none',
          writeCapable,
        });

      it('refuses a Git operation in progress before any Team or Worker exists', async () => {
        const persistence = createPersistence();
        const task = persistence.createTask('merge in progress');
        const folder = mkdtempSync(join(tmpdir(), 'sprint-coder-team-plain-'));
        const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-worktrees-'));
        cleanup.push(folder, worktreesRoot);
        expect(spawnSync('git', ['init', '-q', folder]).status).toBe(0);
        writeFileSync(join(folder, '.git', 'MERGE_HEAD'), 'in progress\n');
        persistence.setWorkspace(task.id, folder);
        const coordinator = coordinatorWithWorktrees(
          persistence,
          new TestWorkerRuntime(),
          new WorkerWorktreeManager({ worktreesRoot }),
        );

        const refused = await hire(coordinator, task.id, true).catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(TeamWorkspaceRepositoryError);
        expect(refused).toMatchObject({ code: 'workspace_git_operation' });
        expect((refused as Error).message).toContain('Git の操作');
        expect(persistence.getTeamByTask(task.id)).toBeNull();
        // Remembered, so a requested Team Turn that ends with no Worker reports this reason.
        expect(coordinator.workspaceRefusalSince(task.id, '1970-01-01T00:00:00.000Z')).toBe(
          refused,
        );
        expect(coordinator.workspaceRefusalSince(task.id, '9999-01-01T00:00:00.000Z')).toBeNull();
        // What the Leader receives from team_hire_worker: the same fixed message and its code.
        expect(teamToolError(refused)).toMatchObject({
          ok: false,
          code: 'workspace_git_operation',
          message: teamWorkspaceRepositoryMessage('workspace_git_operation'),
        });

        const stepKeys = ['write', 'review'];
        const plan: GraphMissionPlan = {
          mode: 'graph',
          objective: 'Write a file',
          doneCriteria: ['File written'],
          steps: stepKeys.map((key) => ({
            key,
            nodeId: key,
            workerId: randomUUID(),
            objective: key,
            doneCriteria: ['File written'],
            access: key === 'write' ? 'workspace-write' : 'read-only',
            dependsOn: key === 'write' ? [] : ['write'],
            writeClaims: [],
            resourceClaims: [],
          })),
        };
        const document = nextGraphDocument(
          task.id,
          {
            schema_version: 2,
            diagram_type: 'workflow',
            meta: { title: 'Write a file' },
            lanes: [{ id: 'work', label: 'Work' }],
            nodes: stepKeys.map((id, col) => ({
              id,
              col,
              lane: 'work',
              label: id,
              type: 'backend',
            })),
            edges: [{ id: 'next', from: 'write', to: 'review' }],
          },
          null,
          [],
          [],
          plan,
        );
        persistence.saveGraphDocument(document, 0);
        const prepare = vi.fn(async () => {
          throw new Error('The workspace should have been refused');
        });
        await expect(coordinator.startGraphMission(task.id, prepare)).rejects.toMatchObject({
          code: 'workspace_git_operation',
          message: teamWorkspaceRepositoryMessage('workspace_git_operation'),
        });
        expect(prepare).not.toHaveBeenCalled();

        // A read-only Worker needs no worktree, so it is hired as before.
        const reader = await hire(coordinator, task.id, false);
        expect(reader.writeCapable).toBe(false);
        persistence.close();
      });

      it.each(['plain', 'unborn', 'dirty'])(
        'hires and integrates an isolated edit in a %s folder',
        async (kind) => {
          const persistence = createPersistence();
          const task = persistence.createTask('local edits');
          const folder = mkdtempSync(join(tmpdir(), 'sprint-coder-edit-'));
          const worktreesRoot = mkdtempSync(join(tmpdir(), 'sprint-coder-team-worktrees-'));
          cleanup.push(folder, worktreesRoot);
          const binding = await workspaceMutationBinding(folder);
          persistence.setWorkspaceBinding(task.id, { path: binding.canonicalPath, ...binding });
          const file = join(folder, 'README.md');
          const git = (...args: string[]) => {
            const result = spawnSync(
              'git',
              ['-C', folder, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
              { encoding: 'utf8' },
            );
            expect(result.status).toBe(0);
            return result.stdout;
          };
          if (kind !== 'plain') {
            git('init', '-q');
            if (kind === 'dirty') git('commit', '--allow-empty', '-qm', 'base');
            writeFileSync(file, 'staged\n');
            git('add', 'README.md');
          }
          const head = kind === 'dirty' ? git('rev-parse', 'HEAD') : null;
          writeFileSync(file, 'user edit\n');
          writeFileSync(join(folder, 'local.txt'), 'keep\n');
          class LocalRuntime extends TestWorkerRuntime {
            override async execute(input: Parameters<TeamWorkerRuntime['execute']>[0]) {
              const path = input.workspacePath!;
              expect(path).not.toBe(folder);
              expect(readFileSync(join(path, 'local.txt'), 'utf8')).toBe('keep\n');
              const before = readFileSync(join(path, 'README.md'), 'utf8');
              writeFileSync(join(path, 'README.md'), before + 'worker\n');
              mkdirSync(join(path, 'src'));
              writeFileSync(join(path, 'src', 'new.txt'), 'new\n');
              expect(readFileSync(file, 'utf8')).toBe('user edit\n');
              return super.execute(input);
            }
          }
          const coordinator = coordinatorWithWorktrees(
            persistence,
            new LocalRuntime(),
            new WorkerWorktreeManager({ worktreesRoot }),
          );
          await coordinator.requireWorkspaceWriteReady(task.id);
          const writer = await hire(coordinator, task.id, true);
          expect(writer.writeCapable).toBe(true);
          const submission = await coordinator.assignTask({
            taskId: task.id,
            targetAgentId: writer.id,
            content: 'edit',
            doneCriteria: ['written'],
            accessMode: 'workspace-write',
          });
          const execution = () => persistence.getTeamExecution(submission.executionId);
          await waitFor(
            () => ['completed', 'failed', 'waiting_resume'].includes(execution().state),
            25_000,
          );
          expect(
            execution().state,
            persistence.getTeamExecutionIsolation(submission.executionId)?.reason ?? undefined,
          ).toBe('completed');
          expect(readFileSync(file, 'utf8')).toBe('user edit\nworker\n');
          expect(readFileSync(join(folder, 'src', 'new.txt'), 'utf8')).toBe('new\n');
          expect(readFileSync(join(folder, 'local.txt'), 'utf8')).toBe('keep\n');
          if (kind === 'plain') expect(existsSync(join(folder, '.git'))).toBe(false);
          else {
            expect(git('show', ':README.md')).toBe('staged\n');
            if (head) expect(git('rev-parse', 'HEAD')).toBe(head);
            else expect(git('rev-list', '--all')).toBe('');
          }
          await waitFor(
            () =>
              persistence.getTeamExecutionIsolation(submission.executionId)?.repositories[0]
                ?.state === 'cleaned',
            5_000,
          );
          expect(await readdir(worktreesRoot)).toEqual([]);
          persistence.close();
        },
        40_000,
      );

      /**
       * A Workspace check that does not answer until released, so a stop can land while a hire
       * waits on it outside the Team's queue.
       */
      function heldCheck(worktreesRoot: string) {
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const waiting = new Promise<void>((resolve) => (entered = resolve));
        let holding = false;
        class HeldCheckManager extends WorkerWorktreeManager {
          override async requireCleanRepositorySet(
            ...args: Parameters<WorkerWorktreeManager['requireCleanRepositorySet']>
          ) {
            if (holding) {
              entered();
              await gate;
            }
            return super.requireCleanRepositorySet(...args);
          }
        }
        return {
          manager: new HeldCheckManager({ worktreesRoot }),
          hold: () => (holding = true),
          release,
          waiting,
        };
      }

      it('lets Stop all win over a hire still checking the Workspace: no Worker, no reopened Team', async () => {
        const persistence = createPersistence();
        const task = persistence.createTask('stop during the check');
        const { worktreesRoot } = configureGitWorkspace(persistence, task.id);
        const held = heldCheck(worktreesRoot);
        const coordinator = coordinatorWithWorktrees(
          persistence,
          new TestWorkerRuntime(),
          held.manager,
        );
        await hire(coordinator, task.id, true);
        const workersBefore = coordinator.get(task.id)!.workers.length;

        held.hold();
        const pending = hire(coordinator, task.id, true).catch((error: unknown) => error);
        await held.waiting;
        const stopped = await coordinator.stopAll(task.id);
        held.release();

        const refused = await pending;
        expect(refused).toBeInstanceOf(TeamHireRevokedError);
        expect(teamToolError(refused)).toMatchObject({ ok: false, code: 'hire_revoked' });
        const after = coordinator.get(task.id)!;
        expect(after.workers).toHaveLength(workersBefore);
        expect(after.team.state).toBe(stopped.team.state);
        expect(after.team.state).not.toBe('active');
        persistence.close();
      });

      it.each(['the Leader Turn stopped', 'the Task archived'])(
        'cancels a first hire still checking the Workspace when %s',
        async () => {
          const persistence = createPersistence();
          const task = persistence.createTask('first hire, then stop');
          const { worktreesRoot } = configureGitWorkspace(persistence, task.id);
          const held = heldCheck(worktreesRoot);
          const coordinator = coordinatorWithWorktrees(
            persistence,
            new TestWorkerRuntime(),
            held.manager,
          );

          held.hold();
          const pending = hire(coordinator, task.id, true).catch((error: unknown) => error);
          await held.waiting;
          // What Main does on stopping the Leader's Turn and on archiving the Task.
          coordinator.revokePendingHires(task.id);
          held.release();

          expect(await pending).toBeInstanceOf(TeamHireRevokedError);
          expect(persistence.getTeamByTask(task.id)).toBeNull();
          persistence.close();
        },
      );

      it('hires as before when nothing stops while the Workspace is checked', async () => {
        const persistence = createPersistence();
        const task = persistence.createTask('no stop');
        const { worktreesRoot } = configureGitWorkspace(persistence, task.id);
        const held = heldCheck(worktreesRoot);
        const coordinator = coordinatorWithWorktrees(
          persistence,
          new TestWorkerRuntime(),
          held.manager,
        );

        held.hold();
        const pending = hire(coordinator, task.id, true);
        await held.waiting;
        held.release();
        const worker = await pending;
        expect(worker.writeCapable).toBe(true);
        expect(coordinator.get(task.id)!.workers.map(({ id }) => id)).toContain(worker.id);
        persistence.close();
      });
    });
  });
else
  describe('TeamCoordinator Electron ABI bridge', () => {
    const file = 'src/main/team-coordinator.test.ts';
    let directory: string;
    let groups: string[][];
    const childEnv = () => ({
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      SPRINT_CODER_ELECTRON_DB_TEST: '1',
    });

    beforeAll(async () => {
      directory = mkdtempSync(join(tmpdir(), 'coordinator-shards-'));
      const collection = join(directory, 'collection.json');
      await execFileAsync(
        electronTestExecutablePath(),
        [
          join(process.cwd(), '../../node_modules/vitest/vitest.mjs'),
          'list',
          file,
          '--json',
          collection,
        ],
        { cwd: process.cwd(), env: childEnv(), timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
      );
      groups = partitionTestNames(
        collectedTestNames(
          JSON.parse(readFileSync(collection, 'utf8')),
          process.cwd(),
          resolve(file),
        ),
        4,
      );
    }, 65_000);

    afterAll(() => {
      if (directory) removeTemporaryDirectory(directory);
    });

    it.each(
      electronBridgeShardIndices(process.env.SPRINT_CODER_ELECTRON_BRIDGE_SHARD, process.env.CI),
    )(
      'runs integration shard %i with Electron',
      async (index) => {
        const group = groups[index];
        if (!group) throw new Error('Missing Electron integration shard');
        const report = join(directory, `report-${index}.json`);
        const config = join(directory, `config-${index}.mjs`);
        // Keep the existing workspace configuration and time budgets. Put the pattern in a
        // file so growing test names cannot exhaust Windows' command-line length limit.
        writeFileSync(
          config,
          `import config from ${JSON.stringify(
            pathToFileURL(resolve('vitest.config.ts')).href,
          )};\nexport default {...config,root:${JSON.stringify(process.cwd())},test:{...config.test,testNamePattern:${JSON.stringify(testNamesPattern(group))}}};\n`,
        );
        const result = await execFileAsync(
          electronTestExecutablePath(),
          [
            join(process.cwd(), '../../node_modules/vitest/vitest.mjs'),
            'run',
            file,
            '--config',
            config,
            '--reporter=json',
            '--outputFile',
            report,
          ],
          {
            cwd: process.cwd(),
            encoding: 'utf8',
            env: childEnv(),
            timeout: 420_000,
            maxBuffer: 10 * 1024 * 1024,
          },
        ).catch((error: unknown) => {
          // The JSON reporter keeps the failing tests out of the console, so name them here or a
          // CI failure shows only "Command failed".
          throw new Error(`${failedShardTests(report)}\n${String(error)}`.slice(0, 20_000));
        });
        expect(result.stderr, result.stdout).not.toContain('Failed Tests');
        assertShardReport(JSON.parse(readFileSync(report, 'utf8')), group);
      },
      430_000,
    );
  });
