import { spawnSync, execFile } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  renameSync,
  existsSync,
  linkSync,
  lstatSync,
  statSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { ConnectionAdmissionController } from './connection-admission';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  teamMissionSummarySchema,
  type GraphMissionPlan,
  type TeamDetail,
} from '@sprint-coder/contracts';
import { ToolRegistry, createToolDefinition, createToolId } from '@sprint-coder/domain';
import {
  SqlitePersistenceClient,
  type ApprovalRequestInput,
  type TeamExecutionIsolationRecord,
  type TeamTaskRecord,
} from './persistence';
import { RetiredManagedLocalError } from './retired-managed-local';
import { ApprovalCoordinator } from './approval-coordinator';
import { ToolBroker } from './tool-broker';
import { nextGraphDocument } from './graph-document';
import {
  graphMissionContextFor,
  graphMissionContextDigest,
  reviewGraphMission,
} from './graph-mission-review';
import type { GraphWriteFootprint } from './graph-write-conflicts';
import { electronTestExecutablePath } from './electron-test-runtime';
import {
  assertShardReport,
  collectedTestNames,
  electronBridgeShardIndices,
  partitionTestNames,
  testNamesPattern,
} from './electron-test-shards';
import { workspaceMutationBinding } from './path-guard';
import { TeamExecutionScheduler } from './team-execution-scheduler';
import { WorkerWorktreeManager } from './worker-worktree';
import {
  TeamCoordinator,
  DeterministicTeamWorkerRuntime,
  WorkerEgressDeniedError,
  WorkerRuntimeExitUnconfirmedError,
  type TeamDiagnosticEvent,
  type TeamWorkerRuntime,
} from './team-coordinator';
import { authorizationTurnIsActive, workerManagedCatalogOwner } from './ipc';
import { assertGraphWriteCoverage } from './graph-write-coverage';
import { loadNativeSafeFs, prepareNativeSafeFsLockDirectory } from './native-safe-fs';
import {
  LOCAL_PROVIDER_TEST_SELECTION,
  localProviderTestConnection,
} from './provider-connection-test-fixture';
import {
  createGraphBridgeProgressTracker,
  GRAPH_BRIDGE_PROGRESS_MAX_BYTES,
  graphBridgeRealDateNow,
  parseGraphBridgeProgress,
} from './graph-bridge-progress';

const roots: string[] = [];
const caseProgress = createGraphBridgeProgressTracker(
  process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1' &&
    process.env.SPRINT_CODER_GRAPH_BRIDGE_MARKER_DIR
    ? join(process.env.SPRINT_CODER_GRAPH_BRIDGE_MARKER_DIR, 'case-progress.json')
    : null,
);
beforeEach(({ task }) => {
  const names = [task.name];
  for (let suite = task.suite; suite && suite !== task.file; suite = suite.suite)
    names.unshift(suite.name);
  // Match the verbose reporter's case identity, omitting only the fixed root suite title.
  caseProgress.start(names.slice(1).join(' > '));
});
afterEach(async () => {
  caseProgress.cleanup();
  try {
    await Promise.all(
      roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 3 })),
    );
  } finally {
    caseProgress.finish();
  }
});
const now = '2026-09-11T00:00:00.000Z';
// mainpc: three real guarded Git/native-image reads take 25.4s; write continuation uses four
// images plus integration. These are fixture I/O allowances, not production lifecycle deadlines.
//
// Only the win32 column was ever measured; the rest were sized against a developer Mac, and that
// is what broke. Measured here on an M-series Mac: the two-root dispatch below waits 101-106 ms,
// the write-branch re-agreement case costs 616 ms and the two-repository integration case 2.21 s.
// The hosted macOS runners of jobs 104616511378 and 104603430488 ran this same child at 94.4 s and
// 106.9 s against 14.6 s locally — 6.5x and 7.3x — and degraded harder than the pure-SQLite bridge
// beside them in those same jobs (4.2x, 5.1x), because real `git` spawns and fsyncs lose the most
// under runner contention. Both CI failures were this margin and nothing else: the 1 s dispatch
// wait expired at line 512 with only `['a']` dispatched, and the 2.21 s case reached the 20 s
// ceiling at ~16 s of projected cost. Every wait here is already state-based (`vi.waitFor`, never a
// fixed sleep), so the allowance is the only lever. Each one now covers its measured local cost
// times that contention factor with room for the tail, and `graphBridgeTimeout` still bounds a
// genuine hang at 180 s — well above the 107 s this suite has actually needed.
const gitCheckpointTimeout = process.platform === 'win32' ? 60_000 : 30_000;
const gitPreflightTimeout = process.platform === 'win32' ? 60_000 : 15_000;
const gitScenarioTimeout = process.platform === 'win32' ? 120_000 : 60_000;
// The bridge child runs this whole suite, real Git worktrees and native image reads included, so
// its budget tracks hosted-runner speed rather than anything the suite itself decides. On an M-
// series Mac the child takes 14.6 s; on the hosted macOS runner of job 104595667383 the comparable
// SQLite bridge child needed 52.6 s for a suite that costs 14.2 s on that same Mac — a 3.7x
// contention factor that leaves a 60 s budget under 10% of headroom, which is why that run was
// killed at 60.1 s after a 38.4 s pass on a faster runner. `persistenceBridgeTimeoutMs` met this
// exact wall first and answered it with 180 s for every platform; a suite of the same measured
// cost gets the same allowance. Windows keeps its own larger measured budget.
const graphBridgeTimeout = process.platform === 'win32' ? 300_000 : 180_000;
// These Graph persistence fixtures assert LF bytes after checkout and integration. Give each
// repository (including secondary Project roots) that policy without changing the host config.
function initLfRepository(workspace: string): void {
  expect(spawnSync('git', ['init', '-q', workspace]).status).toBe(0);
  expect(
    spawnSync('git', ['-C', workspace, 'config', '--local', 'core.autocrlf', 'false']).status,
  ).toBe(0);
}

function fixture(
  existing?: { persistence: SqlitePersistenceClient; path: string },
  writeCapable = false,
  keys: string[] = ['a', 'b'],
  projectId?: string,
) {
  const root = existing ? null : mkdtempSync(join(tmpdir(), 'sc-graph-mission-db-'));
  if (root) roots.push(root);
  const path = existing?.path ?? join(root!, 'state.sqlite3');
  const persistence = existing?.persistence ?? new SqlitePersistenceClient(path);
  persistence.setRuntime('codex');
  persistence.setModel('gpt-5.6-terra');
  const task = persistence.createTask('Graph Mission', false, projectId);
  const team = persistence.promoteTaskToTeam(task.id);
  persistence.transitionTeamState(team.id, 'forming');
  const workers = keys.map((role) => {
    const worker = persistence.registerTeamWorker({
      teamId: team.id,
      role,
      objective: role,
      contextInheritancePolicy: 'summary',
      parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
      writeCapable,
    });
    persistence.transitionWorkerState(worker.id, 'spawning');
    persistence.transitionWorkerState(worker.id, 'ready');
    return worker;
  });
  persistence.transitionTeamState(team.id, 'active');
  const plan: GraphMissionPlan = {
    mode: 'graph',
    objective: 'Review',
    doneCriteria: ['Both reviewed'],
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
  const input = {
    taskId: task.id,
    graphId: document.id,
    renderRevision: 1,
    semanticRevision: document.semanticRevision,
    semanticDigest: document.semanticDigest,
    workspaceDigest: context.workspace.digest,
    policyEpoch: context.policyEpoch,
    contextDigest: graphMissionContextDigest(context, new Set(workers.map((worker) => worker.id))),
    consentId: randomUUID(),
    now,
  };
  return { persistence, path, task, team, workers, plan, diagram, document, input };
}

function resourceMission(f: ReturnType<typeof fixture>, key = 'shared-db') {
  const plan = structuredClone(f.plan);
  plan.steps[0]!.resourceClaims = [{ scope: 'machine', key, rootId: null }];
  const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
  f.persistence.saveGraphDocument(document, 1);
  return f.persistence.createGraphTeamMission({
    ...f.input,
    renderRevision: document.renderRevision,
    semanticRevision: document.semanticRevision,
    semanticDigest: document.semanticDigest,
  });
}
function nextGraphMission(f: ReturnType<typeof fixture>) {
  const previous = f.persistence.getGraphDocument(f.task.id)!;
  const plan = { ...structuredClone(f.plan), objective: 'Second review' };
  const document = nextGraphDocument(f.task.id, f.diagram, previous, [], [], plan);
  f.persistence.saveGraphDocument(document, previous.renderRevision);
  const context = graphMissionContextFor(f.persistence, f.task.id);
  return f.persistence.createGraphTeamMission({
    ...f.input,
    graphId: document.id,
    renderRevision: document.renderRevision,
    semanticRevision: document.semanticRevision,
    semanticDigest: document.semanticDigest,
    workspaceDigest: context.workspace.digest,
    policyEpoch: context.policyEpoch,
    contextDigest: graphMissionContextDigest(context, new Set(f.workers.map(({ id }) => id))),
    consentId: randomUUID(),
    now: '2026-09-11T00:00:01.000Z',
  });
}
function reserve(
  f: ReturnType<typeof fixture>,
  missionId: string,
  stepKey = 'a',
  generation = 1,
  writeFootprints?: readonly GraphWriteFootprint[],
) {
  const result = f.persistence.acquireGraphResources({
    missionId,
    stepKey,
    expectedGeneration: generation,
    ...(writeFootprints === undefined ? {} : { writeFootprints }),
    now,
  });
  expect(result.acquired).toBe(true);
  if (!result.acquired) throw new Error('Expected resource acquisition');
  return result.reservation;
}
function begin(
  f: ReturnType<typeof fixture>,
  missionId: string,
  key: string,
  writeFootprints?: readonly GraphWriteFootprint[],
) {
  const reservation = reserve(f, missionId, key, 1, writeFootprints);
  const result = f.persistence.beginGraphAttempt({
    missionId,
    stepKey: key,
    generation: 1,
    reservationId: reservation.id,
    now,
  });
  const dispatch = f.persistence.getTeamExecutionDispatch(result.execution.id);
  f.persistence.transitionTeamAttempt({ attemptId: result.attempt.id, to: 'running', now });
  f.persistence.transitionTeamTask(dispatch.teamTaskId, 'running', now);
  return { ...result, dispatch };
}
/** The flags the plan panel reads to decide which resume — if any — it may offer for a step. */
function stepResumeFlags(
  coordinator: TeamCoordinator,
  taskId: string,
  missionId: string,
  key: string,
) {
  const mission = coordinator.get(taskId)?.missions.find((item) => item.id === missionId);
  const step = mission?.steps.find((item) => item.graph?.key === key);
  if (!step?.graph) throw new Error('Expected a graph step summary');
  return step.graph;
}
function completion(missionId: string, key: string, run: ReturnType<typeof begin>) {
  const doneEvidence = [{ criterion: 'Reviewed', evidence: 'Main fixture verified the result' }];
  return {
    missionId,
    stepKey: key,
    generation: 1,
    reservationId: run.reservation.id,
    attemptId: run.attempt.id,
    agentId: run.execution.assigneeAgentId,
    teamTaskId: run.dispatch.teamTaskId,
    report: {
      status: 'completed',
      summary: key,
      findings: [],
      changedFiles: [],
      artifacts: [],
      verification: [{ name: 'fixture', outcome: 'pass' }],
      risks: [],
      nextActions: [],
      doneEvidence,
    },
    doneEvidence,
    checkpoint: {
      summary: key,
      changedFiles: [],
      gitHead: null,
      workspaceDigest: null,
      recordedAt: now,
    },
    confirmation: { kind: 'attempt-stopped' as const, attemptId: run.attempt.id },
    now,
  };
}

async function writeMission(
  f: ReturnType<typeof fixture>,
  workspace: string,
  paths: (string | null)[] = ['shared.ts'],
  resource?: string,
) {
  mkdirSync(workspace, { recursive: true });
  const binding = await workspaceMutationBinding(workspace);
  f.persistence.setWorkspaceBinding(f.task.id, {
    path: binding.canonicalPath,
    workspaceKey: binding.workspaceKey,
    rootIdentityDigest: binding.rootIdentityDigest,
  });
  const context = graphMissionContextFor(f.persistence, f.task.id);
  const plan = structuredClone(f.plan);
  plan.steps[0]!.access = 'workspace-write';
  plan.steps[0]!.writeClaims = paths.map((path) => ({
    rootId: context.workspace.primaryRootId!,
    path,
    semanticKeys: [],
  }));
  plan.steps[0]!.resourceClaims = resource
    ? [{ scope: 'machine', key: resource, rootId: null }]
    : [];
  const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
  f.persistence.saveGraphDocument(document, 1);
  const review = await reviewGraphMission(
    { taskId: f.task.id, instanceId: randomUUID(), renderRevision: document.renderRevision },
    document,
    () => graphMissionContextFor(f.persistence, f.task.id),
  );
  if (!review.summary.matched || review.writeFootprints === null)
    throw new Error('Expected prepared write Mission');
  const mission = f.persistence.createGraphTeamMission({
    ...f.input,
    renderRevision: document.renderRevision,
    semanticRevision: document.semanticRevision,
    semanticDigest: document.semanticDigest,
    workspaceDigest: context.workspace.digest,
    contextDigest: graphMissionContextDigest(
      context,
      new Set(f.workers.map((worker) => worker.id)),
    ),
  });
  const acquisition = {
    missionId: mission.id,
    stepKey: 'a',
    expectedGeneration: 1,
    writeFootprints: review.writeFootprints,
    now,
  };
  return { mission, acquisition, review, workspace: binding.canonicalPath };
}

async function retiredWorkspaceFixture(mode: 'graph' | 'sequential') {
  const f = fixture(undefined, true);
  const workerId = f.workers[0]!.id;
  f.persistence.createProviderConnection({
    ...localProviderTestConnection(),
    id: 'managed-local:runtime',
    providerId: 'sprint-managed-local',
  });
  // A pre-upgrade Worker and its thread already carry this selection; no retired runtime is started.
  const raw = new Database(f.path);
  for (const table of ['agents', 'agent_threads'])
    raw
      .prepare(
        `UPDATE ${table} SET connection_id = 'managed-local:runtime', requested_provider = 'sprint-managed-local', requested_model = ? WHERE id = ?`,
      )
      .run('a'.repeat(64), table === 'agents' ? workerId : f.workers[0]!.threadId);
  raw.close();
  const workspace = join(dirname(f.path), 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'shared.ts'), 'base\n');
  initLfRepository(workspace);
  for (const args of [
    ['-C', workspace, 'add', 'shared.ts'],
    [
      '-C',
      workspace,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-qm',
      'base',
    ],
  ])
    expect(spawnSync('git', args).status).toBe(0);
  const binding = await workspaceMutationBinding(workspace);
  f.persistence.setWorkspaceBinding(f.task.id, {
    path: binding.canonicalPath,
    workspaceKey: binding.workspaceKey,
    rootIdentityDigest: binding.rootIdentityDigest,
  });
  const graphWrite = mode === 'graph' ? await writeMission(f, workspace) : null;
  const mission =
    graphWrite?.mission ??
    f.persistence.createTeamMission({
      teamId: f.team.id,
      createdByAgentId: f.team.leaderAgentId,
      objective: 'saved write',
      doneCriteria: ['saved'],
      steps: [
        { workerId, objective: 'write', doneCriteria: ['saved'], access: 'workspace-write' },
        {
          workerId: f.workers[1]!.id,
          objective: 'read',
          doneCriteria: ['read'],
          access: 'read-only',
        },
      ],
      now,
    });
  const executionId = mission.steps[0]!.executionId;
  let previousAttemptId: string;
  if (graphWrite !== null)
    previousAttemptId = begin(f, mission.id, 'a', graphWrite.acquisition.writeFootprints).attempt
      .id;
  else {
    f.persistence.transitionTeamMission(mission.id, 'running', now);
    f.persistence.transitionTeamExecution({
      executionId,
      to: 'queued',
      queueReason: 'recovery',
      now,
    });
    f.persistence.transitionTeamExecution({ executionId, to: 'running', now });
    previousAttemptId = f.persistence.createTeamAttempt(executionId, now, 'initial').id;
    f.persistence.transitionTeamAttempt({ attemptId: previousAttemptId, to: 'running', now });
    f.persistence.transitionTeamTask(
      f.persistence.getTeamExecutionDispatch(executionId).teamTaskId,
      'running',
      now,
    );
  }
  const runtime = new DeterministicTeamWorkerRuntime();
  const execute = vi.spyOn(runtime, 'execute').mockRejectedValue(new RetiredManagedLocalError());
  const scheduler = new TeamExecutionScheduler(1);
  const manager = new WorkerWorktreeManager({ worktreesRoot: join(dirname(f.path), 'worktrees') });
  const coordinator = new TeamCoordinator(
    f.persistence,
    runtime,
    undefined,
    undefined,
    undefined,
    scheduler,
    undefined,
    undefined,
    manager,
  );
  const prepare = Reflect.get(TeamCoordinator.prototype, 'prepareExecutionIsolation') as (
    this: TeamCoordinator,
    taskId: string,
    executionId: string,
    agentId: string,
  ) => Promise<TeamExecutionIsolationRecord>;
  const isolation = await prepare.call(coordinator, f.task.id, executionId, workerId);
  const preservedFile = join(isolation.roots[0]!.isolatedPath, 'shared.ts');
  writeFileSync(preservedFile, 'saved user changes\n');
  if (mode === 'graph') {
    const owner = f.persistence
      .listGraphResourceReservations(mission.id)
      .find(({ executionId: id }) => id === executionId)!;
    f.persistence.interruptGraphStep({
      missionId: mission.id,
      stepKey: 'a',
      generation: 1,
      reservationId: owner.id,
      attemptId: previousAttemptId,
      outcome: 'failed',
      reason: 'saved before upgrade',
      confirmation: { kind: 'attempt-stopped', attemptId: previousAttemptId },
      now,
    });
  } else {
    f.persistence.transitionTeamAttempt({
      attemptId: previousAttemptId,
      to: 'failed',
      terminalReason: 'runtime_failure',
      now,
    });
    f.persistence.transitionTeamExecution({ executionId, to: 'waiting_resume', now });
    f.persistence.transitionTeamMission(mission.id, 'waiting_resume', now);
  }
  f.persistence.updateTeamExecutionIsolation({
    executionId,
    phase: 'quarantined',
    resumeKind: null,
    reason: 'saved before upgrade',
    repositories: isolation.repositories.map((repository) => ({
      ...repository,
      state: 'quarantined',
    })),
    now,
  });
  await installNativeGraphObserver(f.persistence, dirname(f.path));
  return {
    f,
    mission,
    graphWrite,
    executionId,
    workerId,
    coordinator,
    scheduler,
    execute,
    preservedFile,
    before: f.persistence.getTeamExecutionIsolation(executionId),
    create: vi.spyOn(manager, 'create'),
    cleanup: vi.spyOn(manager, 'cleanup'),
    seal: vi.spyOn(f.persistence, 'sealTeamExecutionContext'),
  };
}

async function retainedWriteFixture(independent = false) {
  const f = fixture(undefined, true);
  if (independent) {
    f.plan.steps[1]!.dependsOn = [];
    f.diagram.edges = [];
  }
  const workspace = join(dirname(f.path), 'workspace');
  mkdirSync(workspace);
  initLfRepository(workspace);
  writeFileSync(join(workspace, 'shared.ts'), 'base\n');
  expect(spawnSync('git', ['-C', workspace, 'add', 'shared.ts']).status).toBe(0);
  expect(
    spawnSync('git', [
      '-C',
      workspace,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-qm',
      'base',
    ]).status,
  ).toBe(0);
  const a = await writeMission(f, workspace);
  const run = begin(f, a.mission.id, 'a', a.acquisition.writeFootprints);
  const manager = new WorkerWorktreeManager({ worktreesRoot: join(dirname(f.path), 'worktrees') });
  const worker = {
    agentId: run.execution.assigneeAgentId,
    worktreeId: run.execution.id,
    repoPath: a.workspace,
  };
  const worktree = await manager.create(worker);
  f.persistence.recordTeamMissionWorktree({
    ...worktree,
    executionId: run.execution.id,
    agentId: worker.agentId,
    repoPath: a.workspace,
    now,
  });
  f.persistence.updateTeamMissionWorktree({ executionId: run.execution.id, to: 'active', now });
  writeFileSync(join(worktree.path, 'shared.ts'), 'integrated\n');
  return { f, a, run, manager, worker, worktree };
}

async function sealedWriteFixture(independent = false) {
  const { f, a, run, manager, worker, worktree } = await retainedWriteFixture(independent);
  const sealed = await manager.finalizeChanges({
    ...worker,
    baseHead: worktree.baseHead,
    commitMessage: 'write shared file',
  });
  f.persistence.updateTeamMissionWorktree({
    executionId: run.execution.id,
    to: 'ready',
    workerHead: sealed.workerHead,
    changedFiles: sealed.changedFiles,
    now,
  });
  return { f, a, run, manager, worker, worktree, sealed };
}

async function installNativeGraphObserver(persistence: SqlitePersistenceClient, directory: string) {
  const native = loadNativeSafeFs({
    lockDirectoryPath: await prepareNativeSafeFsLockDirectory(directory),
  });
  persistence.setSealedPostImageObserver((binding) => {
    const identity = lstatSync(binding.workspacePath, { bigint: true });
    const session = native.openReadSession({
      ...binding,
      rootDev: String(identity.dev),
      rootIno: String(identity.ino),
    });
    return {
      rootIdentityDigest: session.rootIdentityDigest,
      observe: (segments) => native.observeSealedPostImage(session, segments),
      close: () => native.closeReadSession(session),
    };
  });
}

/**
 * A Graph Mission whose step `a` claims `shared-db` and whose first Turn fails with an exit Main
 * could not confirm, run by a runtime shaped like `RuntimeHostTeamWorkerRuntime` (issue #556): that
 * Turn has already left the runtime, so a stop returns without stopping anything, and until
 * `confirmExit()` the runtime counts it as possibly running and refuses the same execution before
 * starting it. Once the exit is confirmed, Turns complete like the deterministic runtime.
 */
async function unconfirmedExitGraph(limitedConnection = false) {
  const f = fixture();
  const settleBudget = vi.spyOn(f.persistence, 'settleTeamBudget');
  const releaseBudget = vi.spyOn(f.persistence, 'releaseTeamBudget');
  const plan = structuredClone(f.plan);
  const connection = limitedConnection ? localProviderTestConnection() : null;
  if (connection !== null) {
    connection.rateLimit = { ...connection.rateLimit, mode: 'auto', tokensPerMinute: 20_000 };
    f.persistence.createProviderConnection(connection);
    const worker = f.persistence.registerTeamWorker({
      teamId: f.team.id,
      role: 'limited',
      objective: 'limited',
      contextInheritancePolicy: 'summary',
      parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
      writeCapable: false,
      modelSelection: LOCAL_PROVIDER_TEST_SELECTION,
    });
    f.persistence.transitionWorkerState(worker.id, 'spawning');
    f.persistence.transitionWorkerState(worker.id, 'ready');
    plan.steps[0]!.workerId = worker.id;
  }
  plan.steps[0]!.resourceClaims = [{ scope: 'machine', key: 'shared-db', rootId: null }];
  const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
  f.persistence.saveGraphDocument(document, 1);
  const unsettled = new Set<string>();
  const executed: string[] = [];
  const deterministic = new DeterministicTeamWorkerRuntime();
  const stop = vi.fn(async (_agentId: string) => undefined);
  const runtime: TeamWorkerRuntime = {
    async start() {
      return { pid: null };
    },
    async execute(input) {
      const executionId = input.executionId!;
      executed.push(executionId);
      if (unsettled.has(executionId))
        throw new WorkerRuntimeExitUnconfirmedError('previous Turn exit is unconfirmed');
      if (executed.length > 1) return deterministic.execute(input);
      unsettled.add(executionId);
      throw new WorkerRuntimeExitUnconfirmedError(
        'Runtime process tree exit was not confirmed within 30 seconds',
        { originalError: new Error('runtime failed') },
      );
    },
    stop,
    hasUnsettledTurn: (_agentId, executionId) => unsettled.has(executionId),
  };
  const scheduler = new TeamExecutionScheduler(
    1,
    limitedConnection ? new ConnectionAdmissionController() : undefined,
  );
  const coordinator = new TeamCoordinator(
    f.persistence,
    runtime,
    undefined,
    undefined,
    undefined,
    scheduler,
  );
  const mission = await coordinator.startGraphMission(f.task.id, async () => ({
    ...f.input,
    renderRevision: document.renderRevision,
    semanticRevision: document.semanticRevision,
    semanticDigest: document.semanticDigest,
    contextDigest: graphMissionContextDigest(
      graphMissionContextFor(f.persistence, f.task.id),
      new Set(plan.steps.map((step) => step.workerId)),
    ),
  }));
  const executionId = mission.steps[0]!.executionId;
  const reservations = () =>
    f.persistence
      .listGraphResourceReservations(mission.id)
      .filter((owner) => owner.executionId === executionId)
      .map(({ state }) => state);
  await vi.waitFor(() =>
    expect(f.persistence.getTeamExecution(executionId).state).toBe('waiting_resume'),
  );
  await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
  expect(reservations()).toEqual(['quarantined']);
  expect(f.persistence.getTeamBudgetStatus(f.team.id).every(({ reserved }) => reserved === 0)).toBe(
    true,
  );
  expect(settleBudget).not.toHaveBeenCalled();
  expect(releaseBudget).toHaveBeenCalledTimes(1);
  return {
    f,
    plan,
    document,
    coordinator,
    mission,
    executionId,
    executed,
    stop,
    connection,
    scheduler,
    reservations,
    confirmExit: () => unsettled.clear(),
    /** Whether another Mission's step that claims the same resource could be admitted now. */
    otherMissionAcquires: () => {
      const other = fixture({ persistence: f.persistence, path: f.path });
      return f.persistence.acquireGraphResources({
        missionId: resourceMission(other).id,
        stepKey: 'a',
        expectedGeneration: 1,
        now,
      });
    },
    async close() {
      await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
      f.persistence.close();
    },
  };
}

if (process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1')
  describe('durable graph Mission definitions', () => {
    it.each(['manual', 'admission', 're-agreement'] as const)(
      'preserves retired Managed Local graph workspace before %s admission',
      async (route) => {
        const run = await retiredWorkspaceFixture('graph');
        const { f, coordinator, executionId, mission } = run;
        try {
          const reviewed = await coordinator.reviewGraphPreservedWorkspace(
            f.task.id,
            mission.id,
            'a',
          );
          expect(reviewed.files).toEqual([{ repository: 1, path: 'shared.ts' }]);
          let failure: unknown;
          if (route === 'manual') {
            failure = await coordinator
              .resumeGraphStep(f.task.id, mission.id, 'a', reviewed.digest)
              .catch((error: unknown) => error);
          } else if (route === 'admission') {
            const owner = reserve(
              f,
              mission.id,
              'a',
              1,
              run.graphWrite!.acquisition.writeFootprints,
            );
            const dispatch = Reflect.get(TeamCoordinator.prototype, 'runGraphExecution') as (
              this: TeamCoordinator,
              graph: NonNullable<ReturnType<SqlitePersistenceClient['getGraphTeamMission']>>,
              stepKey: string,
              reservation: typeof owner,
              budget: unknown,
              reason: 'manual_resume',
            ) => Promise<void>;
            const reserveBudget = Reflect.get(
              TeamCoordinator.prototype,
              'reserveExecutionBudget',
            ) as (this: TeamCoordinator, execution: unknown) => unknown;
            await dispatch.call(
              coordinator,
              f.persistence.getGraphTeamMission(mission.id)!,
              'a',
              owner,
              reserveBudget.call(coordinator, f.persistence.getTeamExecution(executionId)),
              'manual_resume',
            );
          } else {
            const current = f.persistence.getGraphDocument(f.task.id)!;
            const plan = structuredClone(current.missionPlan!);
            plan.steps[0]!.writeClaims.push({
              ...plan.steps[0]!.writeClaims[0]!,
              path: 'added.ts',
            });
            const proposed = nextGraphDocument(f.task.id, f.diagram, current, [], [], plan);
            f.persistence.saveGraphDocument(proposed, current.renderRevision);
            const input = {
              taskId: f.task.id,
              missionId: mission.id,
              instanceId: randomUUID(),
              renderRevision: proposed.renderRevision,
              expectedSemanticRevision: current.semanticRevision,
            };
            const review = await coordinator.requestGraphConstraintUpdate(
              input,
              randomUUID(),
              () => undefined,
            );
            failure = await coordinator
              .agreeGraphConstraintUpdate(
                { ...input, requestId: review.requestId, contextDigest: review.contextDigest },
                randomUUID(),
                () => undefined,
              )
              .catch((error: unknown) => error);
          }
          await vi.waitFor(() => expect(run.scheduler.snapshot().activeCount).toBe(0), {
            timeout: gitPreflightTimeout,
          });
          expect(run.create).not.toHaveBeenCalled();
          expect(run.cleanup).not.toHaveBeenCalled();
          expect(run.seal).not.toHaveBeenCalled();
          expect(run.execute).not.toHaveBeenCalled();
          expect(f.persistence.getTeamMissionWorktree(executionId)).toBeNull();
          expect(f.persistence.getTeamExecutionIsolation(executionId)).toEqual(run.before);
          expect(f.persistence.listTeamAttempts(executionId)).toHaveLength(1);
          expect(readFileSync(run.preservedFile, 'utf8')).toBe('saved user changes\n');
          expect(
            (await coordinator.reviewGraphPreservedWorkspace(f.task.id, mission.id, 'a')).files,
          ).toEqual(reviewed.files);
          expect((await coordinator.listRetainedWorktrees(f.task.id)).total).toBe(1);
          const activity = f.persistence
            .getTeamSnapshot(f.team.id)
            .agents.find(({ id }) => id === run.workerId)?.currentActivity;
          expect([failure instanceof Error ? failure.message : '', activity].join(' ')).toContain(
            new RetiredManagedLocalError().message,
          );
        } finally {
          await vi.waitFor(() => expect(run.scheduler.snapshot().activeCount).toBe(0), {
            timeout: gitPreflightTimeout,
          });
          f.persistence.close();
        }
      },
      gitScenarioTimeout,
    );

    it.each(['manual', 'scheduled'] as const)(
      'preserves retired Managed Local sequential workspace before %s admission',
      async (route) => {
        const run = await retiredWorkspaceFixture('sequential');
        const { f, coordinator, executionId, mission } = run;
        try {
          const originalDispatch = f.persistence.getTeamExecutionDispatch(executionId);
          let failure: unknown;
          if (route === 'manual')
            failure = await coordinator
              .resumeMission(f.task.id, mission.id)
              .catch((error: unknown) => error);
          else {
            f.persistence.prepareTeamMissionResume({ missionId: mission.id, executionId, now });
            const dispatch = f.persistence.getTeamExecutionDispatch(executionId);
            const execute = Reflect.get(TeamCoordinator.prototype, 'runScheduledExecution') as (
              this: TeamCoordinator,
              input: {
                taskId: string;
                teamId: string;
                leaderId: string;
                workerId: string;
                messageId: string;
                messageSeq: number;
                teamTaskId: string;
                executionId: string;
                doneCriteria: readonly string[];
              },
            ) => Promise<void>;
            failure = await execute
              .call(coordinator, {
                taskId: f.task.id,
                teamId: f.team.id,
                leaderId: f.team.leaderAgentId,
                workerId: run.workerId,
                executionId,
                ...dispatch,
              })
              .catch((error: unknown) => error);
          }
          await vi.waitFor(() => expect(run.scheduler.snapshot().activeCount).toBe(0), {
            timeout: gitPreflightTimeout,
          });
          expect(run.create).not.toHaveBeenCalled();
          expect(failure).toBeInstanceOf(RetiredManagedLocalError);
          expect(run.cleanup).not.toHaveBeenCalled();
          expect(run.seal).not.toHaveBeenCalled();
          expect(run.execute).not.toHaveBeenCalled();
          expect(f.persistence.getTeamMissionWorktree(executionId)).toBeNull();
          expect(f.persistence.getTeamExecutionIsolation(executionId)).toEqual(run.before);
          expect(f.persistence.listTeamAttempts(executionId)).toHaveLength(1);
          expect(readFileSync(run.preservedFile, 'utf8')).toBe('saved user changes\n');
          expect((await coordinator.listRetainedWorktrees(f.task.id)).total).toBe(1);
          if (route === 'manual')
            expect(f.persistence.getTeamExecutionDispatch(executionId)).toEqual(originalDispatch);
        } finally {
          await vi.waitFor(() => expect(run.scheduler.snapshot().activeCount).toBe(0), {
            timeout: gitPreflightTimeout,
          });
          f.persistence.close();
        }
      },
      gitScenarioTimeout,
    );

    it('parks impossible connection capacity before Graph dependencies without creating attempts', async () => {
      const f = fixture();
      const connection = localProviderTestConnection();
      connection.rateLimit = { ...connection.rateLimit, mode: 'auto', tokensPerMinute: 19_999 };
      f.persistence.createProviderConnection(connection);
      const plan = structuredClone(f.plan);
      for (const step of plan.steps) {
        const worker = f.persistence.registerTeamWorker({
          teamId: f.team.id,
          role: step.key,
          objective: step.key,
          contextInheritancePolicy: 'summary',
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          writeCapable: false,
          modelSelection: LOCAL_PROVIDER_TEST_SELECTION,
        });
        f.persistence.transitionWorkerState(worker.id, 'spawning');
        f.persistence.transitionWorkerState(worker.id, 'ready');
        step.workerId = worker.id;
      }
      const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
      f.persistence.saveGraphDocument(document, 1);
      const runtime = new DeterministicTeamWorkerRuntime();
      const execute = vi.spyOn(runtime, 'execute');
      const scheduler = new TeamExecutionScheduler(1, new ConnectionAdmissionController());
      const coordinator = new TeamCoordinator(
        f.persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
      );
      const context = graphMissionContextFor(f.persistence, f.task.id);
      const mission = await coordinator.startGraphMission(f.task.id, async () => ({
        ...f.input,
        renderRevision: document.renderRevision,
        semanticRevision: document.semanticRevision,
        semanticDigest: document.semanticDigest,
        contextDigest: graphMissionContextDigest(
          context,
          new Set(plan.steps.map((step) => step.workerId)),
        ),
      }));
      await vi.waitFor(() => expect(scheduler.snapshot().queuedExecutionIds).toEqual([]));
      for (const step of mission.steps) {
        expect(f.persistence.getTeamExecution(step.executionId).state).toBe('waiting_resume');
        expect(f.persistence.listTeamAttempts(step.executionId)).toEqual([]);
        expect(
          f.persistence
            .getTeamSnapshot(f.team.id)
            .agents.find(
              (worker) =>
                worker.id === f.persistence.getTeamExecution(step.executionId).assigneeAgentId,
            )?.currentActivity,
        ).toContain('1分あたりに使える量');
      }
      expect(execute).not.toHaveBeenCalled();
      expect(f.persistence.listGraphResourceReservations(mission.id)).toEqual([]);
      await expect(coordinator.resumeGraphStep(f.task.id, mission.id, 'a')).rejects.toThrow(
        '1分あたりに使える量',
      );
      expect(scheduler.snapshot().queuedExecutionIds).toEqual([]);
      expect(f.persistence.listTeamAttempts(mission.steps[0]!.executionId)).toEqual([]);
      f.persistence.close();
    });

    it('publishes a queued wait-reason change from dependencies to resources without requiring a UI refresh', async () => {
      const holder = fixture();
      const heldMission = resourceMission(holder, 'display-resource');
      const held = begin(holder, heldMission.id, 'a');
      const f = fixture({ persistence: holder.persistence, path: holder.path }, false, [
        'a',
        'b',
        'c',
      ]);
      const plan = structuredClone(f.plan);
      plan.steps[1]!.dependsOn = [];
      plan.steps[2]!.dependsOn = ['a', 'b'];
      plan.steps[2]!.resourceClaims = [{ scope: 'machine', rootId: null, key: 'display-resource' }];
      const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
      f.persistence.saveGraphDocument(document, 1);
      const runtime = new DeterministicTeamWorkerRuntime();
      const execute = runtime.execute.bind(runtime);
      const releases = new Map<string, () => void>();
      vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
        if (input.worker.role !== 'c')
          await new Promise<void>((resolve) => releases.set(input.worker.role, resolve));
        return execute(input);
      });
      const published: TeamDetail[] = [];
      const scheduler = new TeamExecutionScheduler(2);
      const coordinator = new TeamCoordinator(
        f.persistence,
        runtime,
        (taskId, detail) => {
          if (taskId === f.task.id) published.push(structuredClone(detail));
        },
        undefined,
        undefined,
        scheduler,
      );
      let missionId: string | undefined;
      const reason = (detail: TeamDetail | null | undefined) =>
        detail?.missions.find((mission) => mission.id === missionId)?.steps[2]?.graph?.waitReason;
      try {
        const mission = await coordinator.startGraphMission(f.task.id, async () => ({
          ...f.input,
          renderRevision: document.renderRevision,
          semanticRevision: document.semanticRevision,
          semanticDigest: document.semanticDigest,
        }));
        missionId = mission.id;
        await vi.waitFor(() => expect(releases.size).toBe(2));
        // The summary carries the agreed plan's own dependencies, and the contract accepts it.
        const summary = coordinator.get(f.task.id)!.missions.find(({ id }) => id === missionId)!;
        expect(summary.steps.map(({ graph }) => graph?.dependsOn)).toEqual([[], [], ['a', 'b']]);
        expect(teamMissionSummarySchema.parse(summary)).toEqual(summary);
        releases.get('a')!();
        await vi.waitFor(() => expect(reason(coordinator.get(f.task.id))).toBe('dependencies'));
        releases.get('b')!();
        await vi.waitFor(() => expect(reason(coordinator.get(f.task.id))).toBe('resources'));
        expect(reason(published.at(-1))).toBe('resources');
        const count = published.length;
        scheduler.notifyReadinessChanged();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(published).toHaveLength(count);
      } finally {
        for (const release of releases.values()) release();
        holder.persistence.completeGraphStep(completion(heldMission.id, 'a', held));
        scheduler.notifyReadinessChanged();
        if (missionId)
          await vi.waitFor(() =>
            expect(f.persistence.getTeamMission(missionId!).state).toBe('completed'),
          );
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
        f.persistence.close();
      }
    });
    it.each([
      ['Worker', false],
      // A Manager that assigned nothing wrote nothing either (issue #587).
      ['Manager', true],
    ] as const)(
      'fails a WRITE step whose worktree did not change, whatever its %s reported, and integrates nothing',
      async (_label, asManager) => {
        const f = fixture(undefined, true);
        const workspace = join(dirname(f.path), 'workspace');
        mkdirSync(workspace);
        writeFileSync(join(workspace, 'a.ts'), 'before\n');
        initLfRepository(workspace);
        for (const args of [
          ['-C', workspace, 'add', 'a.ts'],
          [
            '-C',
            workspace,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-qm',
            'base',
          ],
        ])
          expect(spawnSync('git', args).status).toBe(0);
        const binding = await workspaceMutationBinding(workspace);
        f.persistence.setWorkspaceBinding(f.task.id, {
          path: binding.canonicalPath,
          workspaceKey: binding.workspaceKey,
          rootIdentityDigest: binding.rootIdentityDigest,
        });
        const plan = structuredClone(f.plan);
        if (asManager) {
          const manager = f.persistence.registerTeamWorker({
            teamId: f.team.id,
            role: 'manager',
            objective: 'manager',
            contextInheritancePolicy: 'summary',
            parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
            writeCapable: true,
            canDelegate: true,
            managerPolicy: {
              maxDirectChildren: 2,
              maxDelegationDepth: 2,
              allowManagerChildren: false,
            },
          });
          f.persistence.transitionWorkerState(manager.id, 'spawning');
          f.persistence.transitionWorkerState(manager.id, 'ready');
          plan.steps[0]!.workerId = manager.id;
        }
        const context = graphMissionContextFor(f.persistence, f.task.id);
        plan.steps[0]!.access = 'workspace-write';
        plan.steps[0]!.writeClaims = [
          { rootId: context.workspace.primaryRootId!, path: 'a.ts', semanticKeys: [] },
        ];
        const initial = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
        f.persistence.saveGraphDocument(initial, 1);
        const runtime = new DeterministicTeamWorkerRuntime();
        const original = runtime.execute.bind(runtime);
        // A Worker that reports every criterion done but writes nothing, and is not the simulation
        // that Main exempts from the check.
        const execute = vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
          const { simulated: _simulated, ...result } = await original(input);
          return result;
        });
        const scheduler = new TeamExecutionScheduler(1);
        const coordinator = new TeamCoordinator(
          f.persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          scheduler,
          undefined,
          undefined,
          new WorkerWorktreeManager({ worktreesRoot: join(dirname(f.path), 'worktrees') }),
        );
        const mission = await coordinator.startGraphMission(f.task.id, async () => ({
          ...f.input,
          renderRevision: initial.renderRevision,
          semanticRevision: initial.semanticRevision,
          semanticDigest: initial.semanticDigest,
          workspaceDigest: context.workspace.digest,
          policyEpoch: context.policyEpoch,
          contextDigest: graphMissionContextDigest(
            context,
            new Set(plan.steps.map(({ workerId }) => workerId)),
          ),
        }));
        const executionId = mission.steps[0]!.executionId;
        await vi.waitFor(
          () =>
            expect(f.persistence.listTeamAttempts(executionId).map(({ state }) => state)).toEqual([
              'failed',
            ]),
          { timeout: gitPreflightTimeout },
        );
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));

        expect(execute).toHaveBeenCalledTimes(1);
        expect(execute.mock.calls[0]![0].worker.canDelegate).toBe(asManager);
        const writer = f.persistence
          .getTeamSnapshot(f.persistence.getTeamByTask(f.task.id)!.id)
          .agents.find(({ id }) => id === plan.steps[0]!.workerId);
        expect(writer?.currentActivity).toContain('ファイルが1つも変わらないまま');
        expect(f.persistence.getTeamExecution(executionId).state).not.toBe('completed');
        expect(f.persistence.getTeamMission(mission.id).state).not.toBe('completed');
        expect(readFileSync(join(workspace, 'a.ts'), 'utf8')).toBe('before\n');
        f.persistence.close();
      },
      gitScenarioTimeout,
    );
    it.each([
      ['steer', 'outside', 'write', false, false],
      ['resume', 'outside', 'write', false, false],
      ['resume', 'outside', 'later-write', false, false],
      ['steer', 'same', 'write', false, true],
      ['resume', 'same', 'write', false, true],
      ['steer', 'outside', 'read', false, true],
      ['resume', 'outside', 'read', false, true],
      ['steer', 'outside', 'write', true, true],
      ['resume', 'outside', 'write', true, true],
    ] as const)(
      'bounds Manager %s by Graph scope: %s / %s / Leader=%s (issue #613)',
      async (operation, scope, access, asLeader, allowed) => {
        const f = fixture(undefined, true);
        const manager = f.workers[0]!;
        const child = f.workers[1]!;
        const graph = await writeMission(f, join(dirname(f.path), 'workspace'), ['allowed.ts']);
        if (scope === 'same') begin(f, graph.mission.id, 'a', graph.acquisition.writeFootprints);
        // Outside work predates the Graph attempt. Same-scope work is assigned during it; the
        // ordered assignment log, not a changed instruction, determines the child's Graph owner.
        const earlier = f.persistence.createTeamMission({
          teamId: f.team.id,
          createdByAgentId: manager.id,
          objective: 'earlier work',
          doneCriteria: ['written'],
          steps: [0, 1].map((index) => ({
            workerId: child.id,
            objective: 'earlier instruction',
            doneCriteria: ['written'],
            access:
              (access === 'write' && index === 0) || (access === 'later-write' && index === 1)
                ? ('workspace-write' as const)
                : ('read-only' as const),
          })),
          now,
        });
        const target = earlier.steps[0]!.executionId;
        f.persistence.transitionTeamExecution({
          executionId: target,
          to: operation === 'resume' ? 'waiting_resume' : 'queued',
          ...(operation === 'steer' ? { queueReason: 'global_concurrency' as const } : {}),
          now,
        });
        if (operation === 'resume') {
          f.persistence.transitionTeamMission(earlier.id, 'running', now);
          f.persistence.transitionTeamMission(earlier.id, 'waiting_resume', now);
        }
        if (scope === 'outside') begin(f, graph.mission.id, 'a', graph.acquisition.writeFootprints);
        const scheduler = new TeamExecutionScheduler(1);
        const submit = vi.spyOn(scheduler, 'submit').mockImplementation(() => {});
        const runtime = new DeterministicTeamWorkerRuntime();
        const execute = vi.spyOn(runtime, 'execute');
        const coordinator = new TeamCoordinator(
          f.persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          scheduler,
        );
        const before = f.persistence.getTeamExecution(target);
        const missionBefore = f.persistence.getTeamMission(earlier.id);
        try {
          const action =
            operation === 'steer'
              ? coordinator.steerExecution(
                  f.task.id,
                  target,
                  'write outside.ts',
                  asLeader ? null : manager.id,
                  'workspace-write',
                )
              : coordinator.resumeMission(
                  f.task.id,
                  earlier.id,
                  asLeader ? null : manager.id,
                  'workspace-write',
                );
          if (allowed) {
            await expect(action).resolves.toBeDefined();
            expect(f.persistence.getTeamExecution(target).state).toBe('queued');
            if (operation === 'steer')
              expect(f.persistence.getTeamExecution(target).instruction.revision).toBe(
                before.instruction.revision + 1,
              );
            else expect(submit).toHaveBeenCalledOnce();
          } else {
            await expect(action).rejects.toThrow(
              'Graph Manager cannot change work from another Graph scope',
            );
            expect(f.persistence.getTeamExecution(target)).toEqual(before);
            expect(f.persistence.getTeamMission(earlier.id)).toEqual(missionBefore);
            expect(submit).not.toHaveBeenCalled();
          }
          expect(execute).not.toHaveBeenCalled();
        } finally {
          f.persistence.close();
        }
      },
      gitScenarioTimeout,
    );
    /**
     * A Graph write step claiming `a.ts` and `b.ts`, run by a Manager that has its Workers write the
     * way the Team tools do (issues #587, #606), and waits for them. The Manager writes nothing
     * itself, except in `late`: there it writes `a.ts` and does not wait, and its Worker writes
     * `b.ts` only once the step has completed. `nested` goes through a Manager the Manager hired,
     * and `mission` through a Mission the Manager assigned. The Worker writes into its own worktree.
     */
    async function runDelegatedGraphWrite(
      scenario: 'inside' | 'outside' | 'nested' | 'mission' | 'late',
    ) {
      const f = fixture(undefined, true);
      const workspace = join(dirname(f.path), 'workspace');
      mkdirSync(workspace);
      writeFileSync(join(workspace, 'a.ts'), 'before\n');
      writeFileSync(join(workspace, 'b.ts'), 'before\n');
      initLfRepository(workspace);
      for (const args of [
        ['-C', workspace, 'add', 'a.ts', 'b.ts'],
        [
          '-C',
          workspace,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-qm',
          'base',
        ],
      ])
        expect(spawnSync('git', args).status).toBe(0);
      const head = () =>
        spawnSync('git', ['-C', workspace, 'rev-parse', 'HEAD']).stdout.toString().trim();
      const baseHead = head();
      const binding = await workspaceMutationBinding(workspace);
      f.persistence.setWorkspaceBinding(f.task.id, {
        path: binding.canonicalPath,
        workspaceKey: binding.workspaceKey,
        rootIdentityDigest: binding.rootIdentityDigest,
      });
      const hire = (role: string, parentAgentId?: string, allowManagerChildren?: boolean) => {
        const agent = f.persistence.registerTeamWorker({
          teamId: f.team.id,
          role,
          objective: role,
          contextInheritancePolicy: 'summary',
          parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          writeCapable: true,
          ...(parentAgentId === undefined ? {} : { parentAgentId }),
          ...(allowManagerChildren === undefined
            ? {}
            : {
                canDelegate: true,
                managerPolicy: {
                  maxDirectChildren: 2,
                  maxDelegationDepth: 3,
                  allowManagerChildren,
                },
              }),
        });
        f.persistence.transitionWorkerState(agent.id, 'spawning');
        f.persistence.transitionWorkerState(agent.id, 'ready');
        return agent;
      };
      const manager = hire('manager', undefined, scenario === 'nested');
      const subManager = scenario === 'nested' ? hire('sub-manager', manager.id, false) : null;
      const child = hire('child', (subManager ?? manager).id);
      const plan = structuredClone(f.plan);
      plan.steps[0]!.workerId = manager.id;
      const context = graphMissionContextFor(f.persistence, f.task.id);
      plan.steps[0]!.access = 'workspace-write';
      plan.steps[0]!.writeClaims = ['a.ts', 'b.ts'].map((path) => ({
        rootId: context.workspace.primaryRootId!,
        path,
        semanticKeys: [],
      }));
      const initial = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
      f.persistence.saveGraphDocument(initial, 1);
      const runtime = new DeterministicTeamWorkerRuntime();
      const original = runtime.execute.bind(runtime);
      let coordinator: TeamCoordinator | null = null;
      let stepExecutionId: string | null = null;
      // Every execution a Manager assigned, in order; the last one is the Worker that writes.
      const delegated: string[] = [];
      const settled = (executionId: string) =>
        vi.waitFor(
          () =>
            expect(['completed', 'failed', 'canceled', 'waiting_resume']).toContain(
              f.persistence.getTeamExecution(executionId).state,
            ),
          { timeout: gitCheckpointTimeout },
        );
      const assign = async (requesterId: string, owner: string, targetAgentId: string) => {
        const { executionId } = await coordinator!.assignTaskAs(
          {
            taskId: f.task.id,
            targetAgentId,
            content: 'write the file',
            doneCriteria: ['file written'],
            accessMode: 'workspace-write',
          },
          requesterId,
          { type: 'team_execution', id: owner },
        );
        delegated.push(executionId);
        return executionId;
      };
      vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
        const executionId = input.executionId!;
        if (input.worker.id === manager.id) {
          stepExecutionId = executionId;
          if (scenario === 'mission') {
            const mission = await coordinator!.assignMission(
              {
                taskId: f.task.id,
                objective: 'write the file',
                doneCriteria: ['file written'],
                steps: [
                  {
                    workerId: child.id,
                    objective: 'write the file',
                    doneCriteria: ['file written'],
                    access: 'workspace-write',
                  },
                  {
                    workerId: child.id,
                    objective: 'check the file',
                    doneCriteria: ['file checked'],
                    access: 'read-only',
                  },
                ],
              },
              manager.id,
              { type: 'team_execution', id: executionId },
            );
            const step = f.persistence.getTeamMission(mission.id).steps[0]!.executionId;
            delegated.push(step);
            await settled(step);
          } else if (scenario === 'late') {
            writeFileSync(join(input.workspacePath!, 'a.ts'), 'written by the Manager\n');
            await assign(manager.id, executionId, child.id);
          } else await settled(await assign(manager.id, executionId, (subManager ?? child).id));
        } else if (input.worker.id === subManager?.id)
          await settled(await assign(subManager.id, executionId, child.id));
        else if (input.worker.id === child.id && input.worker.writeCapable) {
          if (scenario === 'late')
            await vi.waitFor(
              () =>
                expect(f.persistence.getTeamExecution(stepExecutionId!).state).toBe('completed'),
              { timeout: gitCheckpointTimeout },
            );
          const file = scenario === 'inside' ? 'a.ts' : scenario === 'late' ? 'b.ts' : 'child.ts';
          writeFileSync(join(input.workspacePath!, file), 'written by the Worker\n');
        }
        const { simulated: _simulated, ...result } = await original(input);
        return result;
      });
      // In `nested` the Manager, the Manager it hired and their Worker all run at once.
      const scheduler = new TeamExecutionScheduler(3);
      coordinator = new TeamCoordinator(
        f.persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
        undefined,
        undefined,
        new WorkerWorktreeManager({ worktreesRoot: join(dirname(f.path), 'worktrees') }),
      );
      const mission = await coordinator.startGraphMission(f.task.id, async () => ({
        ...f.input,
        renderRevision: initial.renderRevision,
        semanticRevision: initial.semanticRevision,
        semanticDigest: initial.semanticDigest,
        workspaceDigest: context.workspace.digest,
        policyEpoch: context.policyEpoch,
        contextDigest: graphMissionContextDigest(
          context,
          new Set(plan.steps.map(({ workerId }) => workerId)),
        ),
      }));
      const executionId = mission.steps[0]!.executionId;
      await vi.waitFor(
        () =>
          expect(['completed', 'failed', 'interrupted']).toContain(
            f.persistence.listTeamAttempts(executionId).at(-1)?.state,
          ),
        { timeout: gitCheckpointTimeout },
      );
      for (const id of delegated) await settled(id);
      await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0), {
        timeout: gitCheckpointTimeout,
      });
      // Why the writing Worker's changes were held, from whichever worktree it wrote into.
      const heldReason = (id: string) =>
        f.persistence.getTeamExecutionIsolation(id)?.reason ??
        f.persistence.getTeamMissionWorktree(id)?.reason ??
        null;
      return {
        f,
        workspace,
        manager,
        executionId,
        missionId: mission.id,
        delegated,
        head,
        baseHead,
        heldReason,
      };
    }
    it(
      'completes a WRITE step whose Manager had its Worker write, though the Manager wrote nothing',
      async () => {
        const run = await runDelegatedGraphWrite('inside');
        const { f } = run;
        expect(f.persistence.listTeamAttempts(run.executionId).map(({ state }) => state)).toEqual([
          'completed',
        ]);
        await vi.waitFor(
          () => expect(f.persistence.getTeamMission(run.missionId).state).toBe('completed'),
          { timeout: gitCheckpointTimeout },
        );
        expect(run.delegated).toHaveLength(1);
        expect(f.persistence.getTeamExecution(run.delegated[0]!)).toMatchObject({
          createdByAgentId: run.manager.id,
          accessMode: 'workspace-write',
          state: 'completed',
        });
        expect(f.persistence.getTeamExecution(run.executionId).state).toBe('completed');
        expect(readFileSync(join(run.workspace, 'a.ts'), 'utf8')).toBe('written by the Worker\n');
        f.persistence.close();
      },
      gitScenarioTimeout,
    );
    it.each(['outside', 'nested', 'mission'] as const)(
      "holds a Manager's Worker write outside the Graph step's write scope (%s)",
      async (scenario) => {
        const run = await runDelegatedGraphWrite(scenario);
        const { f } = run;
        const writer = run.delegated.at(-1)!;
        expect(run.delegated).toHaveLength(scenario === 'nested' ? 2 : 1);
        expect(f.persistence.getTeamExecution(writer).state).toBe('waiting_resume');
        expect(run.heldReason(writer)).toContain('outside the declared write scope');
        expect(existsSync(join(run.workspace, 'child.ts'))).toBe(false);
        expect(run.head()).toBe(run.baseHead);
        // The held write is not the step's, and its Manager wrote nothing itself.
        expect(f.persistence.getTeamExecution(run.executionId).state).not.toBe('completed');
        expect(f.persistence.getTeamMission(run.missionId).state).not.toBe('completed');
        f.persistence.close();
      },
      gitScenarioTimeout,
    );
    it(
      "holds a Manager's Worker write that arrives after its Graph step has ended",
      async () => {
        const run = await runDelegatedGraphWrite('late');
        const { f } = run;
        expect(f.persistence.getTeamExecution(run.executionId).state).toBe('completed');
        const [writer] = run.delegated;
        expect(f.persistence.getTeamExecution(writer!).state).toBe('waiting_resume');
        // Inside the claim, but no running step's agreement covers it any more.
        expect(run.heldReason(writer!)).toMatch(
          /^Graph integration (is not active|ownership or authority changed)$/,
        );
        expect(readFileSync(join(run.workspace, 'a.ts'), 'utf8')).toBe('written by the Manager\n');
        expect(readFileSync(join(run.workspace, 'b.ts'), 'utf8')).toBe('before\n');
        f.persistence.close();
      },
      gitScenarioTimeout,
    );
    it(
      'keeps a running independent WRITE branch on its original owner consent through sealed integration after re-agreement',
      async () => {
        const f = fixture(undefined, true, ['a', 'b', 'c']);
        const workspace = join(dirname(f.path), 'workspace');
        mkdirSync(workspace);
        writeFileSync(join(workspace, 'b.ts'), 'before\n');
        initLfRepository(workspace);
        for (const args of [
          ['-C', workspace, 'add', 'b.ts'],
          [
            '-C',
            workspace,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-qm',
            'base',
          ],
        ])
          expect(spawnSync('git', args).status).toBe(0);
        const binding = await workspaceMutationBinding(workspace);
        f.persistence.setWorkspaceBinding(f.task.id, {
          path: binding.canonicalPath,
          workspaceKey: binding.workspaceKey,
          rootIdentityDigest: binding.rootIdentityDigest,
        });
        const context = graphMissionContextFor(f.persistence, f.task.id);
        const plan = structuredClone(f.plan);
        plan.steps[1]!.dependsOn = [];
        plan.steps[1]!.access = 'workspace-write';
        plan.steps[1]!.writeClaims = [
          { rootId: context.workspace.primaryRootId!, path: 'b.ts', semanticKeys: [] },
        ];
        plan.steps[2]!.dependsOn = ['a', 'b'];
        const initial = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
        f.persistence.saveGraphDocument(initial, 1);
        const runtime = new DeterministicTeamWorkerRuntime();
        const original = runtime.execute.bind(runtime);
        const starts: string[] = [];
        const releases = new Map<string, () => void>();
        let draining = false;
        const failures: unknown[] = [];
        vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
          const first = !starts.includes(input.worker.role);
          starts.push(input.worker.role);
          if (input.worker.role === 'b')
            writeFileSync(join(input.workspacePath!, 'b.ts'), 'sealed independent B\n');
          if (first && input.worker.role !== 'c' && !draining)
            await new Promise<void>((resolve) => releases.set(input.worker.role, resolve));
          return original(input);
        });
        const stop = vi
          .spyOn(runtime, 'stop')
          .mockImplementation(async (id) =>
            releases.get(f.workers.find((worker) => worker.id === id)!.role)?.(),
          );
        const scheduler = new TeamExecutionScheduler(2);
        const manager = new WorkerWorktreeManager({
          worktreesRoot: join(dirname(f.path), 'worktrees'),
        });
        const coordinator = new TeamCoordinator(
          f.persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          scheduler,
          undefined,
          undefined,
          manager,
        );
        try {
          const mission = await coordinator.startGraphMission(f.task.id, async () => ({
            ...f.input,
            renderRevision: initial.renderRevision,
            semanticRevision: initial.semanticRevision,
            semanticDigest: initial.semanticDigest,
            workspaceDigest: context.workspace.digest,
            policyEpoch: context.policyEpoch,
            contextDigest: graphMissionContextDigest(
              context,
              new Set(f.workers.map((worker) => worker.id)),
            ),
          }));
          await vi.waitFor(() => expect(starts).toEqual(['a', 'b']), {
            timeout: gitPreflightTimeout,
          });
          const bExecution = mission.steps[1]!.executionId;
          const owner = f.persistence
            .listGraphResourceReservations(mission.id)
            .find((owner) => owner.executionId === bExecution)!;
          const originalConsent = f.persistence.getGraphStepAgreement(
            mission.id,
            'b',
            1,
            owner.id,
          ).consentId;
          const next = structuredClone(plan);
          next.steps[0]!.dependsOn = ['b'];
          const proposed = nextGraphDocument(f.task.id, f.diagram, initial, [], [], next);
          f.persistence.saveGraphDocument(proposed, initial.renderRevision);
          expect(stop).not.toHaveBeenCalled();
          const input = {
            taskId: f.task.id,
            missionId: mission.id,
            instanceId: randomUUID(),
            renderRevision: proposed.renderRevision,
            expectedSemanticRevision: initial.semanticRevision,
          };
          const review = await coordinator.requestGraphConstraintUpdate(
            input,
            randomUUID(),
            () => undefined,
          );
          await coordinator.agreeGraphConstraintUpdate(
            { ...input, requestId: review.requestId, contextDigest: review.contextDigest },
            randomUUID(),
            () => undefined,
          );
          expect(stop).toHaveBeenCalledExactlyOnceWith(f.workers[0]!.id);
          expect(f.persistence.getGraphTeamMission(mission.id)!.consentId).not.toBe(
            originalConsent,
          );
          expect(f.persistence.getGraphStepAgreement(mission.id, 'b', 1, owner.id).consentId).toBe(
            originalConsent,
          );
          expect(
            f.persistence
              .listGraphResourceReservations(mission.id)
              .find((row) => row.id === owner.id)?.state,
          ).toBe('active');
          releases.get('b')!();
          await vi.waitFor(
            () => expect(f.persistence.getTeamMission(mission.id).state).toBe('completed'),
            { timeout: gitCheckpointTimeout },
          );
          expect(readFileSync(join(binding.canonicalPath, 'b.ts'), 'utf8')).toBe(
            'sealed independent B\n',
          );
          expect(f.persistence.getTeamMissionWorktree(bExecution)?.workerHead).not.toBe(
            f.persistence.getTeamMissionWorktree(bExecution)?.baseHead,
          );
          expect(f.persistence.listTeamAttempts(bExecution)).toHaveLength(1);
          expect(
            f.persistence
              .listGraphResourceReservations(mission.id)
              .find((row) => row.id === owner.id),
          ).toMatchObject({ state: 'released', generation: 1 });
          expect(starts).toEqual(['a', 'b', 'a', 'c']);
          expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
        } catch (error) {
          failures.push(error);
        } finally {
          draining = true;
          for (const release of releases.values()) release();
          try {
            await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0), {
              timeout: gitCheckpointTimeout,
            });
          } catch (cleanupError) {
            failures.push(cleanupError);
          } finally {
            f.persistence.close();
          }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(failures, 'Graph fixture and cleanup both failed', {
            cause: failures[0],
          });
      },
      gitScenarioTimeout,
    );

    it('migrates public v90 owner data to immutable consent bindings without changing its identity', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const owner = reserve(f, mission.id);
      f.persistence.close();
      const legacy = new Database(f.path);
      legacy.exec(`DROP TRIGGER graph_owner_consent_immutable;
        ALTER TABLE team_graph_resource_reservations DROP COLUMN agreement_consent_id;
        DROP TABLE team_graph_pending_updates; DROP TABLE team_graph_agreement_history;
        DELETE FROM schema_migrations WHERE version=91;`);
      legacy.close();
      const restored = new SqlitePersistenceClient(f.path);
      try {
        expect(restored.listGraphResourceReservations(mission.id)[0]!.id).toBe(owner.id);
        expect(restored.getGraphStepAgreement(mission.id, 'a', 1, owner.id).consentId).toBe(
          f.input.consentId,
        );
        expect(() => restored.getGraphStepAgreement(mission.id, 'b', 1, owner.id)).toThrow(
          'unavailable',
        );
        const database = new Database(f.path);
        try {
          expect(() =>
            database
              .prepare(
                'UPDATE team_graph_resource_reservations SET agreement_consent_id=? WHERE id=?',
              )
              .run(randomUUID(), owner.id),
          ).toThrow('immutable');
        } finally {
          database.close();
        }
      } finally {
        restored.close();
      }
    });
    it('resolves the consent actually captured by an owner acquired after a constraint update', () => {
      const f = fixture();
      try {
        const plan = structuredClone(f.plan);
        plan.steps[1]!.dependsOn = [];
        const initial = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
        f.persistence.saveGraphDocument(initial, 1);
        const mission = f.persistence.createGraphTeamMission({
          ...f.input,
          renderRevision: initial.renderRevision,
          semanticRevision: initial.semanticRevision,
          semanticDigest: initial.semanticDigest,
        });
        const changed = structuredClone(plan);
        changed.steps[0]!.resourceClaims = [
          { scope: 'machine', rootId: null, key: 'new-resource' },
        ];
        const proposed = nextGraphDocument(f.task.id, f.diagram, initial, [], [], changed);
        f.persistence.saveGraphDocument(proposed, initial.renderRevision);
        const pending = f.persistence.stageGraphConstraintUpdate({
          taskId: f.task.id,
          missionId: mission.id,
          expectedSemanticRevision: initial.semanticRevision,
          renderRevision: proposed.renderRevision,
          requestId: randomUUID(),
          now,
        });
        f.persistence.transitionTeamExecution({
          executionId: mission.steps[0]!.executionId,
          to: 'waiting_resume',
          now,
        });
        const consentId = randomUUID();
        f.persistence.commitGraphConstraintUpdate({
          taskId: f.task.id,
          missionId: mission.id,
          requestId: pending.requestId,
          consentId,
          now,
        });
        const owner = reserve(f, mission.id, 'b');
        const agreement = f.persistence.getGraphStepAgreement(mission.id, 'b', 1, owner.id);
        expect(agreement.consentId).toBe(consentId);
      } finally {
        f.persistence.close();
      }
    });
    it.each(['agree', 'cancel', 'policy', 'proposal', 'delayed-stop'] as const)(
      'requests stopping only affected runtime steps before fresh re-agreement: %s',
      async (action) => {
        const f = fixture(undefined, false, ['a', 'b', 'c']);
        const plan = structuredClone(f.plan);
        plan.steps[1]!.dependsOn = [];
        plan.steps[2]!.dependsOn = ['a', 'b'];
        const initial = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
        f.persistence.saveGraphDocument(initial, 1);
        const runtime = new DeterministicTeamWorkerRuntime();
        const original = runtime.execute.bind(runtime);
        const starts: string[] = [];
        const releases = new Map<string, () => void>();
        vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
          const role = input.worker.role;
          const first = !starts.includes(role);
          starts.push(role);
          if (first && role !== 'c')
            await new Promise<void>((resolve) => releases.set(role, resolve));
          return original(input);
        });
        let acknowledgeStop: (() => void) | undefined;
        const stop = vi.spyOn(runtime, 'stop').mockImplementation(async (id) => {
          if (action === 'delayed-stop')
            await new Promise<void>((resolve) => {
              acknowledgeStop = resolve;
            });
          releases.get(f.workers.find((worker) => worker.id === id)!.role)?.();
        });
        const scheduler = new TeamExecutionScheduler(2);
        const coordinator = new TeamCoordinator(
          f.persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          scheduler,
        );
        try {
          const mission = await coordinator.startGraphMission(f.task.id, async () => ({
            ...f.input,
            renderRevision: initial.renderRevision,
            semanticRevision: initial.semanticRevision,
            semanticDigest: initial.semanticDigest,
          }));
          await vi.waitFor(() => expect(starts).toEqual(['a', 'b']));
          const next = structuredClone(plan);
          next.steps[0]!.dependsOn = ['b'];
          const proposed = nextGraphDocument(f.task.id, f.diagram, initial, [], [], next);
          f.persistence.saveGraphDocument(proposed, initial.renderRevision);
          expect(stop).not.toHaveBeenCalled();
          expect(f.persistence.getTeamExecution(mission.steps[0]!.executionId).state).toBe(
            'running',
          );
          let input = {
            taskId: f.task.id,
            missionId: mission.id,
            instanceId: randomUUID(),
            renderRevision: proposed.renderRevision,
            expectedSemanticRevision: initial.semanticRevision,
          };
          const requested = coordinator.requestGraphConstraintUpdate(
            input,
            randomUUID(),
            () => undefined,
          );
          if (action === 'delayed-stop') {
            await vi.waitFor(() =>
              expect(f.persistence.getGraphPendingUpdate(mission.id)).not.toBeNull(),
            );
            await expect(coordinator.reviewGraphConstraintUpdate(input)).rejects.toThrow(
              'not confirmed stopping',
            );
            acknowledgeStop!();
          }
          let review = await requested;
          expect(review.affectedKeys).toEqual(['a', 'c']);
          expect(stop).toHaveBeenCalledExactlyOnceWith(f.workers[0]!.id);
          expect(f.persistence.getTeamExecution(mission.steps[1]!.executionId).state).toBe(
            'running',
          );
          expect(f.persistence.getGraphTeamMission(mission.id)!.semanticRevision).toBe(
            initial.semanticRevision,
          );
          if (action !== 'agree' && action !== 'delayed-stop') {
            if (action === 'cancel')
              await coordinator.cancelExecution(f.task.id, mission.steps[0]!.executionId);
            if (action === 'policy') f.persistence.setAccessPreset(f.task.id, 'ask');
            if (action === 'proposal') {
              const newer = nextGraphDocument(f.task.id, f.diagram, proposed, [], [], next);
              f.persistence.saveGraphDocument(newer, proposed.renderRevision);
            }
            await expect(
              coordinator.agreeGraphConstraintUpdate(
                { ...input, requestId: review.requestId, contextDigest: review.contextDigest },
                randomUUID(),
                () => undefined,
              ),
            ).rejects.toThrow();
            expect(f.persistence.getGraphTeamMission(mission.id)!.semanticRevision).toBe(
              initial.semanticRevision,
            );
            expect(starts).toEqual(['a', 'b']);
            if (action !== 'proposal') return;
            input = {
              ...input,
              renderRevision: f.persistence.getGraphDocument(f.task.id)!.renderRevision,
            };
            const oldRequest = review.requestId;
            review = await coordinator.requestGraphConstraintUpdate(
              input,
              randomUUID(),
              () => undefined,
            );
            expect(review.requestId).not.toBe(oldRequest);
          }
          await coordinator.agreeGraphConstraintUpdate(
            { ...input, requestId: review.requestId, contextDigest: review.contextDigest },
            randomUUID(),
            () => undefined,
          );
          const bOwner = f.persistence
            .listGraphResourceReservations(mission.id)
            .find((owner) => owner.executionId === mission.steps[1]!.executionId)!;
          expect(f.persistence.getGraphStepAgreement(mission.id, 'b', 1, bOwner.id).consentId).toBe(
            f.input.consentId,
          );
          expect(starts).toEqual(['a', 'b']);
          releases.get('b')!();
          await vi.waitFor(() =>
            expect(f.persistence.getTeamMission(mission.id).state).toBe('completed'),
          );
          expect(starts).toEqual(['a', 'b', 'a', 'c']);
          expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
        } finally {
          acknowledgeStop?.();
          for (const release of releases.values()) release();
          await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
          f.persistence.close();
        }
      },
    );

    it.each(['shrink', 'undeclared'] as const)(
      'holds a constraint update when retained writes violate %s coverage',
      async (mode) => {
        const { f, a, run, manager, worktree } = await retainedWriteFixture();
        const runtime = new DeterministicTeamWorkerRuntime();
        const execute = vi.spyOn(runtime, 'execute');
        const coordinator = new TeamCoordinator(
          f.persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          manager,
        );
        try {
          await installNativeGraphObserver(f.persistence, dirname(f.path));
          f.persistence.interruptGraphStep({
            missionId: a.mission.id,
            stepKey: 'a',
            generation: 1,
            reservationId: run.reservation.id,
            attemptId: run.attempt.id,
            outcome: 'failed',
            reason: 'interrupted',
            confirmation: { kind: 'unconfirmed' },
            now,
          });
          f.persistence.updateTeamMissionWorktree({
            executionId: run.execution.id,
            to: 'quarantined',
            now,
          });
          const current = f.persistence.getGraphDocument(f.task.id)!;
          const plan = structuredClone(current.missionPlan!);
          plan.steps[0]!.writeClaims[0]!.path = mode === 'shrink' ? 'different.ts' : null;
          if (mode === 'undeclared') writeFileSync(join(worktree.path, 'outside.ts'), 'unapproved');
          const proposed = nextGraphDocument(f.task.id, f.diagram, current, [], [], plan);
          f.persistence.saveGraphDocument(proposed, current.renderRevision);
          const input = {
            taskId: f.task.id,
            missionId: a.mission.id,
            instanceId: randomUUID(),
            renderRevision: proposed.renderRevision,
            expectedSemanticRevision: current.semanticRevision,
          };
          await expect(
            coordinator.requestGraphConstraintUpdate(input, randomUUID(), () => undefined),
          ).rejects.toThrow('outside the declared');
          expect(execute).not.toHaveBeenCalled();
          expect(f.persistence.getGraphTeamMission(a.mission.id)!.semanticRevision).toBe(
            current.semanticRevision,
          );
          expect(f.persistence.getGraphPendingUpdate(a.mission.id)).not.toBeNull();
          expect(readFileSync(join(worktree.path, 'shared.ts'), 'utf8')).toBe('integrated\n');
        } finally {
          f.persistence.close();
        }
      },
    );

    // Re-agreement reads the retained workspace once to review it, then commits, then reads it
    // again to decide what to resume. Nothing in that second read re-checks the retained paths
    // against the write scope the owner actually held, so whatever lands in the window between the
    // two reads would be resumed unexamined: an edit nobody reviewed, or a file that only the
    // widened scope covers and the original owner was never allowed to touch.
    it.each(['edited', 'widened'] as const)(
      'refuses to resume a retained workspace %s between the reviewed agreement and its commit',
      async (tamper) => {
        const { f, a, run, manager, worktree } = await retainedWriteFixture();
        const runtime = new DeterministicTeamWorkerRuntime();
        const execute = vi.spyOn(runtime, 'execute');
        const coordinator = new TeamCoordinator(
          f.persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          manager,
        );
        try {
          await installNativeGraphObserver(f.persistence, dirname(f.path));
          f.persistence.interruptGraphStep({
            missionId: a.mission.id,
            stepKey: 'a',
            generation: 1,
            reservationId: run.reservation.id,
            attemptId: run.attempt.id,
            outcome: 'failed',
            reason: 'interrupted',
            confirmation: { kind: 'unconfirmed' },
            now,
          });
          f.persistence.updateTeamMissionWorktree({
            executionId: run.execution.id,
            to: 'quarantined',
            now,
          });
          const current = f.persistence.getGraphDocument(f.task.id)!;
          const plan = structuredClone(current.missionPlan!);
          // A legitimate widening: the retained `shared.ts` stays covered by the scope the owner
          // held and by the proposed one, so the update itself passes every coverage check.
          plan.steps[0]!.writeClaims = [
            ...plan.steps[0]!.writeClaims,
            { ...plan.steps[0]!.writeClaims[0]!, path: 'widened.ts' },
          ];
          const proposed = nextGraphDocument(f.task.id, f.diagram, current, [], [], plan);
          f.persistence.saveGraphDocument(proposed, current.renderRevision);
          const input = {
            taskId: f.task.id,
            missionId: a.mission.id,
            instanceId: randomUUID(),
            renderRevision: proposed.renderRevision,
            expectedSemanticRevision: current.semanticRevision,
          };
          const review = await coordinator.requestGraphConstraintUpdate(
            input,
            randomUUID(),
            () => undefined,
          );
          expect(review.affectedKeys).toContain('a');
          // `agreeGraphConstraintUpdate` re-validates once the review is in hand and before it
          // commits, which is precisely the window an external editor would write into.
          let checks = 0;
          const editDuringCommit = () => {
            if (++checks !== 2) return;
            if (tamper === 'edited') writeFileSync(join(worktree.path, 'shared.ts'), 'tampered\n');
            else writeFileSync(join(worktree.path, 'widened.ts'), 'never reviewed\n');
          };
          await expect(
            coordinator.agreeGraphConstraintUpdate(
              { ...input, requestId: review.requestId, contextDigest: review.contextDigest },
              randomUUID(),
              editDuringCommit,
            ),
          ).rejects.toThrow('could not resume after the update: a');
          expect(checks).toBe(2);
          // Reaching the aggregated refusal at all proves the loop kept going after the step that
          // failed instead of abandoning the rest of the affected closure mid-way.
          expect(execute).not.toHaveBeenCalled();
          expect(f.persistence.getTeamExecution(run.execution.id).state).toBe('waiting_resume');
          expect(
            f.persistence
              .getTeamSnapshot(a.mission.teamId)
              .agents.find((agent) => agent.id === run.execution.assigneeAgentId)?.currentActivity,
          ).toContain('changed during re-agreement');
        } finally {
          f.persistence.close();
        }
      },
    );

    it.each([false, true])(
      'fences only a requested update and preserves independent completion (complete before commit: %s)',
      (completeBeforeCommit) => {
        const f = fixture(undefined, false, ['a', 'b', 'c']);
        try {
          const plan = structuredClone(f.plan);
          plan.steps[1]!.dependsOn = [];
          plan.steps[2]!.dependsOn = ['a', 'b'];
          const initial = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
          f.persistence.saveGraphDocument(initial, 1);
          const mission = f.persistence.createGraphTeamMission({
            ...f.input,
            renderRevision: initial.renderRevision,
            semanticRevision: initial.semanticRevision,
            semanticDigest: initial.semanticDigest,
          });
          const a = begin(f, mission.id, 'a');
          const b = begin(f, mission.id, 'b');
          const changed = structuredClone(plan);
          changed.steps[0]!.dependsOn = ['b'];
          const proposed = nextGraphDocument(f.task.id, f.diagram, initial, [], [], changed);
          f.persistence.saveGraphDocument(proposed, initial.renderRevision);
          expect(f.persistence.getGraphPendingUpdate(mission.id)).toBeNull();
          expect(f.persistence.getTeamExecution(a.execution.id).state).toBe('running');
          const request = f.persistence.stageGraphConstraintUpdate({
            taskId: f.task.id,
            missionId: mission.id,
            expectedSemanticRevision: initial.semanticRevision,
            renderRevision: proposed.renderRevision,
            requestId: randomUUID(),
            now,
          });
          expect(request.affectedKeys).toEqual(['a', 'c']);
          expect(() =>
            f.persistence.inspectGraphResources({
              missionId: mission.id,
              stepKey: 'c',
              expectedGeneration: 1,
            }),
          ).toThrow('awaiting');
          expect(() => f.persistence.completeGraphStep(completion(mission.id, 'a', a))).toThrow(
            'awaiting',
          );
          const commit = {
            taskId: f.task.id,
            missionId: mission.id,
            requestId: request.requestId,
            consentId: randomUUID(),
            now,
          };
          expect(() => f.persistence.commitGraphConstraintUpdate(commit)).toThrow('stop');
          f.persistence.interruptGraphStep({
            missionId: mission.id,
            stepKey: 'a',
            generation: 1,
            reservationId: a.reservation.id,
            attemptId: a.attempt.id,
            outcome: 'canceled',
            reason: 'requested update',
            confirmation: { kind: 'attempt-stopped', attemptId: a.attempt.id },
            now,
          });
          f.persistence.transitionTeamExecution({
            executionId: mission.steps[2]!.executionId,
            to: 'waiting_resume',
            now,
          });
          if (completeBeforeCommit) f.persistence.completeGraphStep(completion(mission.id, 'b', b));
          const checkpoint = f.persistence.getTeamMission(mission.id).steps[1]!.checkpoint;
          expect(() =>
            f.persistence.commitGraphConstraintUpdate({ ...commit, consentId: f.input.consentId }),
          ).toThrow();
          expect(f.persistence.getGraphTeamMission(mission.id)!.semanticRevision).toBe(
            initial.semanticRevision,
          );
          expect(f.persistence.getGraphPendingUpdate(mission.id)).not.toBeNull();
          const updated = f.persistence.commitGraphConstraintUpdate(commit);
          expect(updated.steps.map((step) => step.generation)).toEqual([2, 1, 2]);
          expect(
            f.persistence.getGraphStepAgreement(mission.id, 'b', 1, b.reservation.id).consentId,
          ).toBe(f.input.consentId);
          expect(() =>
            f.persistence.getGraphStepAgreement(mission.id, 'a', 1, a.reservation.id),
          ).toThrow('generation');
          expect(f.persistence.getTeamMission(mission.id).steps[1]!.checkpoint).toEqual(checkpoint);
          if (!completeBeforeCommit) {
            f.persistence.completeGraphStep(completion(mission.id, 'b', b));
            expect(f.persistence.getTeamExecution(b.execution.id).state).toBe('completed');
            expect(f.persistence.listTeamAttempts(b.execution.id)).toHaveLength(1);
          }
          expect(() => f.persistence.completeGraphStep(completion(mission.id, 'b', b))).toThrow(
            'owner mismatch',
          );
          expect(f.persistence.getGraphPendingUpdate(mission.id)).toBeNull();
          expect(() => f.persistence.commitGraphConstraintUpdate(commit)).toThrow('changed');
          expect(() => f.persistence.completeGraphStep(completion(mission.id, 'a', a))).toThrow(
            'generation',
          );
          expect(() =>
            f.persistence.releaseGraphResources({
              reservationId: a.reservation.id,
              executionId: a.execution.id,
              generation: 2,
              confirmation: { kind: 'attempt-stopped', attemptId: a.attempt.id },
              now,
            }),
          ).toThrow();
          expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
        } finally {
          f.persistence.close();
        }
      },
    );

    it('restores pending updates without treating a proposal or restart as re-agreement', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const plan = structuredClone(f.plan);
      plan.steps[1]!.dependsOn = [];
      const proposed = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
      f.persistence.saveGraphDocument(proposed, 1);
      const pending = f.persistence.stageGraphConstraintUpdate({
        taskId: f.task.id,
        missionId: mission.id,
        expectedSemanticRevision: 1,
        renderRevision: proposed.renderRevision,
        requestId: randomUUID(),
        now,
      });
      f.persistence.close();
      const restored = new SqlitePersistenceClient(f.path);
      try {
        restored.recoverInterruptedTeamExecutions(now);
        expect(restored.getGraphPendingUpdate(mission.id)).toEqual(pending);
        expect(restored.getGraphTeamMission(mission.id)!.semanticRevision).toBe(1);
        expect(() =>
          restored.acquireGraphResources({
            missionId: mission.id,
            stepKey: 'b',
            expectedGeneration: 1,
            now,
          }),
        ).toThrow('awaiting');
        expect(
          restored.inspectGraphResources({
            missionId: mission.id,
            stepKey: 'a',
            expectedGeneration: 1,
          }).available,
        ).toBe(true);
      } finally {
        restored.close();
      }
    });
    it.each(['continue', 'changed', 'unconfirmed'] as const)(
      'reviews a retained write workspace before resume: %s',
      async (scenario) => {
        const { f, a, run, manager, worktree } = await retainedWriteFixture();
        f.persistence.interruptGraphStep({
          missionId: a.mission.id,
          stepKey: 'a',
          generation: 1,
          reservationId: run.reservation.id,
          attemptId: run.attempt.id,
          outcome: 'failed',
          reason: 'interrupted fixture',
          confirmation: { kind: 'unconfirmed' },
          now,
        });
        f.persistence.updateTeamMissionWorktree({
          executionId: run.execution.id,
          to: 'quarantined',
          now,
        });
        const native = loadNativeSafeFs({
          lockDirectoryPath: await prepareNativeSafeFsLockDirectory(dirname(f.path)),
        });
        f.persistence.setSealedPostImageObserver((binding) => {
          const identity = lstatSync(binding.workspacePath, { bigint: true });
          const session = native.openReadSession({
            ...binding,
            rootDev: String(identity.dev),
            rootIno: String(identity.ino),
          });
          return {
            rootIdentityDigest: session.rootIdentityDigest,
            observe: (segments) => native.observeSealedPostImage(session, segments),
            close: () => native.closeReadSession(session),
          };
        });
        const runtime = new DeterministicTeamWorkerRuntime();
        const execute = vi.spyOn(runtime, 'execute');
        const stop = vi.spyOn(runtime, 'stop');
        const scheduler = new TeamExecutionScheduler(2);
        const coordinator = new TeamCoordinator(
          f.persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          scheduler,
          undefined,
          undefined,
          manager,
        );
        try {
          const review = await coordinator.reviewGraphPreservedWorkspace(
            f.task.id,
            a.mission.id,
            'a',
          );
          expect(review.files).toEqual([{ repository: 1, path: 'shared.ts' }]);
          expect(execute).not.toHaveBeenCalled();
          await expect(coordinator.resumeGraphStep(f.task.id, a.mission.id, 'a')).rejects.toThrow(
            'requires review',
          );
          if (scenario === 'changed')
            writeFileSync(join(worktree.path, 'shared.ts'), 'changed after review');
          if (scenario === 'unconfirmed') stop.mockRejectedValue(new Error('stop unconfirmed'));
          if (scenario !== 'continue') {
            await expect(
              coordinator.resumeGraphStep(f.task.id, a.mission.id, 'a', review.digest),
            ).rejects.toThrow(scenario === 'changed' ? 'workspace changed' : 'stop unconfirmed');
            expect(execute).not.toHaveBeenCalled();
            expect(f.persistence.listGraphResourceReservations(a.mission.id)[0]?.state).toBe(
              'quarantined',
            );
            expect(existsSync(worktree.path)).toBe(true);
            return;
          }
          await coordinator.resumeGraphStep(f.task.id, a.mission.id, 'a', review.digest);
          await expect(
            coordinator.resumeGraphStep(f.task.id, a.mission.id, 'a', review.digest),
          ).rejects.toThrow('not waiting');
          await vi.waitFor(
            () => expect(f.persistence.getTeamExecution(run.execution.id).state).toBe('completed'),
            { timeout: gitCheckpointTimeout },
          );
          expect(execute).toHaveBeenCalledTimes(1);
          expect(execute.mock.calls[0]?.[0].workspacePath).toBe(worktree.path);
          expect(stop).toHaveBeenCalledWith(run.execution.assigneeAgentId);
          expect(readFileSync(join(a.workspace, 'shared.ts'), 'utf8')).toBe('integrated\n');
          expect(f.persistence.listTeamAttempts(run.execution.id)).toHaveLength(2);
        } finally {
          await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0), {
            timeout: gitPreflightTimeout,
          });
          f.persistence.close();
        }
      },
      gitScenarioTimeout,
    );
    it.each([false, true])(
      'dispatches independent graph steps without serializing siblings (cancel first: %s)',
      async (cancelFirst) => {
        const f = fixture(undefined, false, ['a', 'b', 'c']);
        const plan = structuredClone(f.plan);
        plan.steps[1]!.dependsOn = [];
        plan.steps[2]!.dependsOn = ['a', 'b'];
        const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
        f.persistence.saveGraphDocument(document, 1);
        const scheduler = new TeamExecutionScheduler(2);
        const runtime = new DeterministicTeamWorkerRuntime();
        const execute = runtime.execute.bind(runtime);
        const started: string[] = [];
        const releases = new Map<string, () => void>();
        vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
          started.push(input.worker.role);
          await new Promise<void>((resolve) => releases.set(input.worker.role, resolve));
          return execute(input);
        });
        vi.spyOn(runtime, 'stop').mockImplementation(async (workerId) => {
          const worker = f.workers.find(({ id }) => id === workerId);
          if (worker) releases.get(worker.role)?.();
        });
        const coordinator = new TeamCoordinator(
          f.persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          scheduler,
        );
        try {
          const mission = await coordinator.startGraphMission(f.task.id, async () => ({
            ...f.input,
            renderRevision: document.renderRevision,
            semanticRevision: document.semanticRevision,
            semanticDigest: document.semanticDigest,
          }));
          await vi.waitFor(() => expect(started).toEqual(['a', 'b']));
          await expect(
            coordinator.steerExecution(f.task.id, mission.steps[0]!.executionId, 'different'),
          ).rejects.toThrow('require agreement');
          expect(runtime.stop).not.toHaveBeenCalled();
          if (cancelFirst) {
            await expect(
              coordinator.cancelExecution(f.task.id, mission.steps[0]!.executionId),
            ).resolves.toMatchObject({ state: 'canceled' });
          } else releases.get('a')!();
          await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(1));
          expect(started).toEqual(['a', 'b']);
          releases.get('b')!();
          if (cancelFirst) {
            await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
            expect(started).toEqual(['a', 'b']);
            expect(f.persistence.getTeamExecution(mission.steps[1]!.executionId).state).toBe(
              'completed',
            );
            await coordinator.cancelExecution(f.task.id, mission.steps[2]!.executionId);
            return;
          }
          await vi.waitFor(() => expect(started).toEqual(['a', 'b', 'c']));
          releases.get('c')!();
          await vi.waitFor(() =>
            expect(f.persistence.getTeamMission(mission.id).state).toBe('completed'),
          );
          expect(
            f.persistence
              .listGraphResourceReservations(mission.id)
              .every(({ state }) => state === 'released'),
          ).toBe(true);
          expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
        } finally {
          for (const release of releases.values()) release();
          await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
          f.persistence.close();
        }
      },
    );

    it('parks a step the egress gate denied with its reason and the scan codes in diagnostics (issue #841)', async () => {
      const f = fixture();
      const scheduler = new TeamExecutionScheduler(2);
      const runtime = new DeterministicTeamWorkerRuntime();
      vi.spyOn(runtime, 'execute').mockRejectedValue(
        new WorkerEgressDeniedError('codex', 'parent_ceiling', ['high-entropy-value']),
      );
      const diagnostics: TeamDiagnosticEvent[] = [];
      const coordinator = new TeamCoordinator(
        f.persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        (event) => diagnostics.push(event),
      );
      try {
        const mission = await coordinator.startGraphMission(f.task.id, async () => f.input);
        const first = mission.steps[0]!.executionId;
        await vi.waitFor(() =>
          expect(f.persistence.getTeamExecution(first).state).toBe('waiting_resume'),
        );
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
        const reason =
          'codex Team Worker egress was denied: 送信前の秘密情報検査が送信を止めました（検出: high-entropy-value）';
        expect(f.persistence.listTeamAttempts(first).at(-1)?.terminalReason).toBe(reason);
        // The step's summary carries the same reason to the Graph panel.
        const detail = coordinator.get(f.task.id)!;
        expect(detail.executions.find(({ id }) => id === first)?.terminalReason).toBe(reason);
        // The parked step reports its failure to the Leader, so a report wait does not stay
        // empty while the step waits for a person to resume it (issue #852).
        const reports = coordinator.listWorkerReports(f.task.id, 0);
        expect(reports.map(({ executionId }) => executionId)).toContain(first);
        expect(
          JSON.parse(reports.find(({ executionId }) => executionId === first)!.content),
        ).toMatchObject({ status: 'failed', summary: reason });
        expect(diagnostics).toContainEqual(
          expect.objectContaining({
            event: 'team.attempt.egress_denied',
            missionId: mission.id,
            status: 'denied',
            result: 'secret_scan:high-entropy-value',
          }),
        );
      } finally {
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
        f.persistence.close();
      }
    });

    it('runs every graph step through the real Worker catalog preflight without a chat Turn', async () => {
      const f = fixture(undefined, false, ['a', 'b', 'c']);
      const reserveBudget = vi.spyOn(f.persistence, 'reserveTeamBudget');
      const settleBudget = vi.spyOn(f.persistence, 'settleTeamBudget');
      const releaseBudget = vi.spyOn(f.persistence, 'releaseTeamBudget');
      const scheduler = new TeamExecutionScheduler(2);
      const runtime = new DeterministicTeamWorkerRuntime();
      const execute = runtime.execute.bind(runtime);
      const owners: string[] = [];
      // `RuntimeHostTeamWorkerRuntime` awaits `deps.catalogFor` before it spawns the CLI, and that
      // preflight is where a Graph Mission used to die: it demanded an active chat Turn that a
      // Mission started from a trusted control never has. Run the same resolution here so a
      // regression fails as a stalled Mission rather than only in a billed real-AI E2E.
      vi.spyOn(runtime, 'execute').mockImplementation(async (input) => {
        owners.push(
          workerManagedCatalogOwner(
            f.persistence,
            (taskId) => graphMissionContextFor(f.persistence, taskId),
            f.task.id,
            input.executionId,
          ).parentTurnId,
        );
        input.onEvent?.({
          type: 'usage',
          toolCalls: 1,
          providerUsage: {
            inputTokens: 5,
            outputTokens: 1,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: null,
            providerCost: null,
            source: 'runtime_observed',
          },
        });
        return execute(input);
      });

      const coordinator = new TeamCoordinator(
        f.persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
      );
      try {
        expect(f.persistence.getActiveTurnId(f.task.id)).toBeNull();
        const mission = await coordinator.startGraphMission(f.task.id, async () => f.input);
        await vi.waitFor(() =>
          expect(f.persistence.getTeamMission(mission.id).state).toBe('completed'),
        );
        expect(owners).toEqual([
          `graph-mission:${mission.id}`,
          `graph-mission:${mission.id}`,
          `graph-mission:${mission.id}`,
        ]);
        // The Mission session Turn is durable but terminal, so it never becomes the Task's active
        // Turn and never blocks the composer.
        expect(f.persistence.getActiveTurnId(f.task.id)).toBeNull();
        expect(
          f.persistence.getTeamMission(mission.id).steps.map(({ executionId }) => executionId),
        ).toHaveLength(3);
        expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
        expect(reserveBudget).toHaveBeenCalledTimes(3);
        expect(settleBudget).toHaveBeenCalledTimes(3);
        expect(releaseBudget).not.toHaveBeenCalled();
        expect(
          settleBudget.mock.calls.flatMap(([input]) => [...input.reservationIds]).sort(),
        ).toEqual(
          reserveBudget.mock.results
            .flatMap((result) => result.value.map(({ id }: { id: string }) => id))
            .sort(),
        );
        expect(
          f.persistence.getTeamBudgetStatus(f.team.id).every(({ reserved }) => reserved === 0),
        ).toBe(true);
        expect(f.workers.every(({ id }) => f.persistence.getWorkerUsageTotals(id).tokens > 0)).toBe(
          true,
        );
      } finally {
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
        f.persistence.close();
      }
    });

    it('releases Graph budget once after a settlement transaction fails', async () => {
      const f = fixture();
      const scheduler = new TeamExecutionScheduler(1);
      const settle = vi.spyOn(f.persistence, 'settleTeamBudget').mockImplementationOnce(() => {
        throw new Error('Graph budget settlement rejected');
      });
      const release = vi.spyOn(f.persistence, 'releaseTeamBudget');
      const coordinator = new TeamCoordinator(
        f.persistence,
        new DeterministicTeamWorkerRuntime(),
        undefined,
        undefined,
        undefined,
        scheduler,
      );
      try {
        const mission = await coordinator.startGraphMission(f.task.id, async () => f.input);
        await vi.waitFor(() =>
          expect(f.persistence.getTeamExecution(mission.steps[0]!.executionId).state).toBe(
            'waiting_resume',
          ),
        );
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
        expect(settle).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledTimes(1);
        expect(
          f.persistence
            .getTeamBudgetStatus(f.team.id)
            .every(({ reserved, committed }) => reserved === 0 && committed === 0),
        ).toBe(true);
      } finally {
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
        f.persistence.close();
      }
    });

    it('refuses a sequential Mission Worker catalog while no chat Turn is active', async () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      try {
        expect(f.persistence.getTeamMissionForExecution('missing-execution')).toBeNull();
        expect(() =>
          workerManagedCatalogOwner(
            f.persistence,
            (taskId) => graphMissionContextFor(f.persistence, taskId),
            f.task.id,
            undefined,
          ),
        ).toThrow('no active parent Turn');
        expect(
          workerManagedCatalogOwner(
            f.persistence,
            (taskId) => graphMissionContextFor(f.persistence, taskId),
            f.task.id,
            f.persistence.getTeamMission(mission.id).steps[0]!.executionId,
          ).parentTurnId,
        ).toBe(`graph-mission:${mission.id}`);
      } finally {
        f.persistence.close();
      }
    });

    it('keeps one acceptance contract from the recorded Graph Mission objective across restarts', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const sessionTurnId = f.persistence.ensureGraphMissionSessionTurn(f.task.id, mission.id);
      const contractsFor = (turnId: string) => {
        const database = new Database(f.path, { readonly: true });
        const rows = database
          .prepare('SELECT 1 FROM acceptance_contracts WHERE turn_id = ?')
          .all(turnId);
        database.close();
        return rows.length;
      };
      try {
        expect(f.persistence.getAcceptanceContract(f.task.id, sessionTurnId).objective).toBe(
          mission.objective,
        );
        f.persistence.close();
        // The system notice is never used as an objective on restart.
        for (let start = 0; start < 2; start += 1) new SqlitePersistenceClient(f.path).close();
        expect(contractsFor(sessionTurnId)).toBe(1);
      } finally {
        const reopened = new SqlitePersistenceClient(f.path);
        expect(reopened.getTeamMission(mission.id).mode).toBe('graph');
        reopened.close();
      }
    });

    function graphMissionWithWorkspace(f: ReturnType<typeof fixture>) {
      const workspace = join(dirname(f.path), 'graph-session-workspace');
      mkdirSync(workspace);
      f.persistence.setWorkspace(f.task.id, workspace);
      const context = graphMissionContextFor(f.persistence, f.task.id);
      const mission = f.persistence.createGraphTeamMission({
        ...f.input,
        workspaceDigest: context.workspace.digest,
        contextDigest: graphMissionContextDigest(
          context,
          new Set(f.workers.map((worker) => worker.id)),
        ),
      });
      return { mission, context };
    }

    it('seals the agreed Workspace for a Graph Mission session Turn', () => {
      const f = fixture();
      try {
        const { mission, context } = graphMissionWithWorkspace(f);
        const turnId = f.persistence.ensureGraphMissionSessionTurn(f.task.id, mission.id);
        expect(f.persistence.readTurnWorkspaceSetForTask(f.task.id, turnId)).toEqual(
          context.workspace,
        );
      } finally {
        f.persistence.close();
      }
    });

    it('restores a legacy Graph Mission session snapshot only for the agreed Workspace', () => {
      const f = fixture();
      const { mission, context } = graphMissionWithWorkspace(f);
      const turnId = f.persistence.ensureGraphMissionSessionTurn(f.task.id, mission.id);
      f.persistence.close();
      const db = new Database(f.path);
      try {
        db.prepare('DELETE FROM turn_workspace_roots WHERE turn_id = ?').run(turnId);
        db.prepare('DELETE FROM turn_workspace_sets WHERE turn_id = ?').run(turnId);
      } finally {
        db.close();
      }
      const reopened = new SqlitePersistenceClient(f.path);
      try {
        expect(reopened.readTurnWorkspaceSetForTask(f.task.id, turnId)).toBeNull();
        expect(reopened.ensureGraphMissionSessionTurn(f.task.id, mission.id)).toBe(turnId);
        expect(reopened.readTurnWorkspaceSetForTask(f.task.id, turnId)).toEqual(context.workspace);
      } finally {
        reopened.close();
      }
    });

    it('refuses a Graph Mission session when its agreed Workspace has changed', () => {
      const f = fixture();
      try {
        const { mission } = graphMissionWithWorkspace(f);
        const changedWorkspace = join(dirname(f.path), 'other-graph-session-workspace');
        mkdirSync(changedWorkspace);
        f.persistence.setWorkspace(f.task.id, changedWorkspace);
        expect(() => f.persistence.ensureGraphMissionSessionTurn(f.task.id, mission.id)).toThrow(
          'Graph Mission Workspace snapshot changed',
        );
        const db = new Database(f.path, { readonly: true });
        try {
          expect(
            db
              .prepare('SELECT COUNT(*) AS count FROM turns WHERE id = ?')
              .get(`graph-mission:${mission.id}`),
          ).toEqual({ count: 0 });
        } finally {
          db.close();
        }
      } finally {
        f.persistence.close();
      }
    });

    function graphTurnState(f: ReturnType<typeof fixture>, turnId: string): string {
      const db = new Database(f.path, { readonly: true });
      try {
        return (db.prepare('SELECT state FROM turns WHERE id = ?').get(turnId) as { state: string })
          .state;
      } finally {
        db.close();
      }
    }

    function graphApproval(taskId: string, turnId: string): ApprovalRequestInput {
      const id = randomUUID();
      return {
        id,
        taskId,
        turnId,
        itemId: id,
        callId: id,
        runtimeInstanceId: `runtime:${turnId}`,
        subjectId: 'tool:builtin:provider-workspace:read@1',
        providerName: 'read_file',
        toolId: 'builtin:provider-workspace:read@1',
        toolCatalogDigest: 'a'.repeat(64),
        schemaDigest: 'b'.repeat(64),
        specDigest: 'c'.repeat(64),
        policyEpoch: 0,
        capability: 'workspace.read',
        resource: { kind: 'path-prefix', canonicalPath: '/workspace' },
        operation: 'read',
        providerEgress: 'none',
        sandboxProfile: 'read-only',
        risk: 'low',
        reasonUntrusted: 'Read fixture',
        display: { target: 'README.md', impact: 'read', execution: 'Read README.md' },
        challenge: randomUUID(),
        requestedAt: now,
        expiresAt: '2026-09-11T01:00:00.000Z',
      };
    }

    function sequentialMission(f: ReturnType<typeof fixture>) {
      return f.persistence.createTeamMission({
        teamId: f.team.id,
        createdByAgentId: f.team.leaderAgentId,
        objective: 'Sequential work',
        doneCriteria: ['Both steps completed'],
        steps: f.workers.map((worker) => ({
          workerId: worker.id,
          objective: worker.role,
          doneCriteria: ['Done'],
          access: 'read-only' as const,
        })),
        now,
      });
    }

    it('seals a Task-owned sequential Mission session and refuses another Task or mode', async () => {
      const f = fixture();
      const graph = f.persistence.createGraphTeamMission(f.input);
      const workspace = join(dirname(f.path), 'sequential-workspace');
      mkdirSync(workspace);
      const binding = await workspaceMutationBinding(workspace);
      f.persistence.setWorkspaceBinding(f.task.id, {
        path: binding.canonicalPath,
        workspaceKey: binding.workspaceKey,
        rootIdentityDigest: binding.rootIdentityDigest,
      });
      const mission = sequentialMission(f);
      f.persistence.transitionTeamMission(mission.id, 'running', now);
      const otherTask = f.persistence.createTask('Other Task');
      try {
        expect(() =>
          f.persistence.ensureSequentialMissionSessionTurn(otherTask.id, mission.id),
        ).toThrow('Task mismatch');
        expect(() => f.persistence.ensureSequentialMissionSessionTurn(f.task.id, graph.id)).toThrow(
          'sequential mode',
        );
        const turnId = f.persistence.ensureSequentialMissionSessionTurn(f.task.id, mission.id);
        expect(turnId).toBe(`team-mission:${mission.id}`);
        expect(f.persistence.ensureSequentialMissionSessionTurn(f.task.id, mission.id)).toBe(
          turnId,
        );
        expect(f.persistence.getActiveTurnId(f.task.id)).toBeNull();
        expect(graphTurnState(f, turnId)).toBe('completed');
        expect(f.persistence.readTurnWorkspaceSetForTask(f.task.id, turnId)?.roots).toHaveLength(1);
        expect(f.persistence.getAcceptanceContract(f.task.id, turnId).objective).toBe(
          mission.objective,
        );
        expect(
          workerManagedCatalogOwner(
            f.persistence,
            (taskId) => graphMissionContextFor(f.persistence, taskId),
            f.task.id,
            mission.steps[0]!.executionId,
          ).parentTurnId,
        ).toBe(turnId);
      } finally {
        f.persistence.close();
      }
    });

    it('restores a missing contract for an existing sequential Mission session', () => {
      const f = fixture();
      const mission = sequentialMission(f);
      const turnId = f.persistence.ensureSequentialMissionSessionTurn(f.task.id, mission.id);
      f.persistence.close();
      const database = new Database(f.path);
      database.prepare('DELETE FROM acceptance_contracts WHERE turn_id = ?').run(turnId);
      database.close();
      const reopened = new SqlitePersistenceClient(f.path);
      try {
        expect(() => reopened.getAcceptanceContract(f.task.id, turnId)).toThrow(
          'Acceptance Contract not found',
        );
        expect(reopened.ensureSequentialMissionSessionTurn(f.task.id, mission.id)).toBe(turnId);
        expect(reopened.getAcceptanceContract(f.task.id, turnId).objective).toBe(mission.objective);
        expect(reopened.ensureSequentialMissionSessionTurn(f.task.id, mission.id)).toBe(turnId);
        expect(reopened.getAcceptanceContract(f.task.id, turnId).revision).toBe(1);
      } finally {
        reopened.close();
      }
    });

    it('allows sequential session approval only for its current running attempt, then cancels it on restart', () => {
      const f = fixture();
      const mission = sequentialMission(f);
      const turnId = f.persistence.ensureSequentialMissionSessionTurn(f.task.id, mission.id);
      try {
        expect(() => f.persistence.requestApproval(graphApproval(f.task.id, turnId))).toThrow(
          'not eligible',
        );
        f.persistence.transitionTeamMission(mission.id, 'running', now);
        const executionId = mission.steps[0]!.executionId;
        f.persistence.transitionTeamExecution({
          executionId,
          to: 'queued',
          queueReason: 'global_concurrency',
          now,
        });
        f.persistence.transitionTeamExecution({ executionId, to: 'running', now });
        expect(() => f.persistence.requestApproval(graphApproval(f.task.id, turnId))).toThrow(
          'not eligible',
        );
        const attempt = f.persistence.createTeamAttempt(executionId, now);
        f.persistence.transitionTeamAttempt({ attemptId: attempt.id, to: 'running', now });
        const otherTask = f.persistence.createTask('Unrelated approval requester');
        expect(() => f.persistence.requestApproval(graphApproval(otherTask.id, turnId))).toThrow();
        expect(() =>
          f.persistence.requestApproval({
            ...graphApproval(f.task.id, turnId),
            policyEpoch: 1,
          }),
        ).toThrow('policy epoch is stale');
        const card = f.persistence.requestApproval(graphApproval(f.task.id, turnId)).approval;
        expect(card.state).toBe('pending');
        f.persistence.transitionTeamAttempt({
          attemptId: attempt.id,
          to: 'failed',
          terminalReason: 'fixture_stop',
          now,
        });
        expect(() => f.persistence.requestApproval(graphApproval(f.task.id, turnId))).toThrow(
          'not eligible',
        );
        f.persistence.close();
        const reopened = new SqlitePersistenceClient(f.path);
        try {
          reopened.recoverInterruptedTeamExecutions(now);
          expect(reopened.getApproval(f.task.id, card.id)).toMatchObject({
            state: 'canceled',
            decision: null,
          });
          expect(reopened.listPendingApprovals(f.task.id)).toEqual([]);
          expect(() =>
            reopened.resolveApproval({
              taskId: f.task.id,
              approvalId: card.id,
              expectedTurnId: turnId,
              expectedRevision: card.revision,
              challenge: card.challenge,
              decision: 'allow_once',
              operationId: randomUUID(),
              decidedAt: now,
            }),
          ).toThrow('no longer pending');
          const db = new Database(f.path, { readonly: true });
          try {
            expect(
              db
                .prepare('SELECT COUNT(*) AS count FROM acceptance_contracts WHERE turn_id = ?')
                .get(turnId),
            ).toEqual({ count: 1 });
          } finally {
            db.close();
          }
        } finally {
          reopened.close();
        }
      } finally {
        // The first client is already closed before restart; close is idempotent.
        f.persistence.close();
      }
    });

    it('keeps Graph session approval cards independent of the chat Turn state', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      begin(f, mission.id, 'a');
      const turnId = f.persistence.ensureGraphMissionSessionTurn(f.task.id, mission.id);
      try {
        const first = f.persistence.requestApproval(graphApproval(f.task.id, turnId)).approval;
        const second = f.persistence.requestApproval(graphApproval(f.task.id, turnId)).approval;
        expect(graphTurnState(f, turnId)).toBe('completed');
        expect(f.persistence.getActiveTurnId(f.task.id)).toBeNull();
        expect(f.persistence.listPendingApprovals(f.task.id)).toHaveLength(2);
        const resolved = f.persistence.resolveApproval({
          taskId: f.task.id,
          approvalId: first.id,
          expectedTurnId: turnId,
          expectedRevision: first.revision,
          challenge: first.challenge,
          decision: 'allow_once',
          operationId: randomUUID(),
          decidedAt: now,
        });
        expect(resolved.approval.decision).toBe('allow_once');
        expect(resolved.oneTimePermitToken).toBeDefined();
        expect(
          f.persistence.consumePermissionOneTimeToken(
            f.task.id,
            resolved.oneTimePermitToken!,
            0,
            now,
            {
              approvalId: first.id,
              turnId,
              callId: first.callId,
              subjectId: first.subjectId,
              specDigest: first.specDigest,
            },
          ),
        ).toBe(true);
        expect(
          f.persistence.consumePermissionOneTimeToken(
            f.task.id,
            resolved.oneTimePermitToken!,
            0,
            now,
          ),
        ).toBe(false);
        expect(f.persistence.listPendingApprovals(f.task.id).map((card) => card.id)).toEqual([
          second.id,
        ]);
        f.persistence.cancelPendingApprovalForCall({
          taskId: f.task.id,
          turnId,
          approvalId: second.id,
          callId: second.callId,
          canceledAt: now,
        });
        expect(f.persistence.listPendingApprovals(f.task.id)).toHaveLength(0);
        expect(f.persistence.getApproval(f.task.id, second.id)).toMatchObject({
          state: 'canceled',
          decision: null,
        });
        expect(() =>
          f.persistence.resolveApproval({
            taskId: f.task.id,
            approvalId: second.id,
            expectedTurnId: turnId,
            expectedRevision: second.revision,
            challenge: second.challenge,
            decision: 'allow_once',
            operationId: randomUUID(),
            decidedAt: now,
          }),
        ).toThrow('no longer pending');
        expect(graphTurnState(f, turnId)).toBe('completed');
        expect(f.persistence.getActiveTurnId(f.task.id)).toBeNull();
      } finally {
        f.persistence.close();
      }
    });

    it('admits Graph session approvals only while a real attempt is running', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const turnId = f.persistence.ensureGraphMissionSessionTurn(f.task.id, mission.id);
      try {
        expect(() => f.persistence.requestApproval(graphApproval(f.task.id, turnId))).toThrow(
          'not eligible',
        );
        const run = begin(f, mission.id, 'a');
        const stale = graphApproval(f.task.id, turnId);
        expect(() => f.persistence.requestApproval({ ...stale, policyEpoch: 1 })).toThrow(
          'policy epoch is stale',
        );
        const otherTask = f.persistence.createTask('Other task');
        expect(() => f.persistence.requestApproval(graphApproval(otherTask.id, turnId))).toThrow();
        f.persistence.interruptGraphStep({
          missionId: mission.id,
          stepKey: 'a',
          generation: 1,
          reservationId: run.reservation.id,
          attemptId: run.attempt.id,
          outcome: 'failed',
          reason: 'Stopped fixture',
          confirmation: { kind: 'attempt-stopped', attemptId: run.attempt.id },
          now,
        });
        expect(() => f.persistence.requestApproval(graphApproval(f.task.id, turnId))).toThrow(
          'not eligible',
        );
        expect(f.persistence.listPendingApprovals(f.task.id)).toHaveLength(0);
        expect(graphTurnState(f, turnId)).toBe('completed');
      } finally {
        f.persistence.close();
      }
    });

    it('keeps a real chat independent of Graph session approvals and refuses its terminal state', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      begin(f, mission.id, 'a');
      const turnId = f.persistence.ensureGraphMissionSessionTurn(f.task.id, mission.id);
      try {
        const card = f.persistence.requestApproval(graphApproval(f.task.id, turnId)).approval;
        const chat = f.persistence.startTurn(f.task.id, 'Read the progress');
        for (const stage of ['understanding', 'planning', 'executing'] as const)
          f.persistence.changeStage(f.task.id, chat.turnId, stage);
        f.persistence.resolveApproval({
          taskId: f.task.id,
          approvalId: card.id,
          expectedTurnId: turnId,
          expectedRevision: card.revision,
          challenge: card.challenge,
          decision: 'deny',
          operationId: randomUUID(),
          decidedAt: now,
        });
        expect(f.persistence.getActiveTurnId(f.task.id)).toBe(chat.turnId);
        expect(graphTurnState(f, chat.turnId)).toBe('executing');
        expect(graphTurnState(f, turnId)).toBe('completed');
        f.persistence.changeStage(f.task.id, chat.turnId, 'synthesizing');
        f.persistence.completeTurn(f.task.id, chat.turnId, 'completed');
        expect(() => f.persistence.requestApproval(graphApproval(f.task.id, chat.turnId))).toThrow(
          'not eligible',
        );
        // The Graph remains live, but cannot lend that exception to an unrelated chat Turn.
        expect(f.persistence.getTeamMission(mission.id).state).toBe('running');
        f.persistence.transitionTeamMission(mission.id, 'canceled', now);
        expect(() => f.persistence.requestApproval(graphApproval(f.task.id, turnId))).toThrow(
          'not eligible',
        );
      } finally {
        f.persistence.close();
      }
    });

    it('cancels Graph session approval on Worker release through the real approval coordinator', async () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      begin(f, mission.id, 'a');
      const turnId = f.persistence.ensureGraphMissionSessionTurn(f.task.id, mission.id);
      const owners = new Map([
        ['worker', { taskId: f.task.id, parentTurnId: turnId }],
        ['sibling', { taskId: f.task.id, parentTurnId: turnId }],
      ]);
      const released = new AbortController();
      const coordinator = new ApprovalCoordinator({
        persistence: f.persistence,
        now: () => now,
        expiresAt: () => '2026-09-11T01:00:00.000Z',
        getCurrentPolicyEpoch: () => 0,
        isTurnActive: (task, turn) => authorizationTurnIsActive(null, task, turn, owners.values()),
        evaluatePermission: () => 'approval_required',
        publish: () => {},
      });
      const registry = new ToolRegistry();
      const definition = createToolDefinition({
        toolId: createToolId({
          provider: 'builtin',
          namespace: 'approval',
          name: 'graph',
          version: '1',
        }),
        providerName: 'graph_approval_fixture',
        kind: 'network',
        schemaVersion: 1,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'string' },
        sideEffect: 'network',
        risk: 'medium',
        requiredCapabilities: ['network.fetch'],
        executionTarget: 'main',
        implementationKind: 'built-in',
        priority: 1,
        workspaceBinding: { kind: 'none' },
        providerCompatibility: ['mock'],
      });
      registry.register(definition);
      const broker = new ToolBroker(
        registry,
        () => 0,
        coordinator.authorizeTool.bind(coordinator),
        () => {},
      );
      const execute = vi.fn(() => 'ok');
      broker.registerImplementation({
        toolId: definition.toolId,
        implementationKind: 'built-in',
        execute,
      });
      broker.startTurn({ taskId: f.task.id, turnId, workspaceId: null, policyEpoch: 0 }, 'mock');
      const call = broker.dispatch({
        taskId: f.task.id,
        turnId,
        callId: 'graph-call',
        providerName: definition.providerName,
        input: {},
        signal: released.signal,
      });
      const rejected = expect(call).rejects.toThrow();
      try {
        await vi.waitFor(() =>
          expect(f.persistence.listPendingApprovals(f.task.id)).toHaveLength(1),
        );
        const card = f.persistence.listPendingApprovals(f.task.id)[0]!;
        expect(f.persistence.getActiveTurnId(f.task.id)).toBeNull();
        owners.delete('worker');
        released.abort(new Error('Worker released'));
        await rejected;
        expect(authorizationTurnIsActive(null, f.task.id, turnId, owners.values())).toBe(true);
        expect(f.persistence.getApproval(f.task.id, card.id)).toMatchObject({
          state: 'canceled',
          decision: null,
        });
        expect(() =>
          coordinator.resolve({
            taskId: f.task.id,
            turnId,
            approvalId: card.id,
            decision: 'allow_once',
            expectedRevision: card.revision,
            challenge: card.challenge,
            operationId: randomUUID(),
          }),
        ).toThrow();
        expect(execute).not.toHaveBeenCalled();
        expect(graphTurnState(f, turnId)).toBe('completed');
        const db = new Database(f.path, { readonly: true });
        try {
          expect(
            db.prepare('SELECT COUNT(*) AS count FROM permission_one_time_permits').get(),
          ).toEqual({ count: 0 });
          expect(db.prepare('SELECT COUNT(*) AS count FROM permission_grants').get()).toEqual({
            count: 0,
          });
        } finally {
          db.close();
        }
      } finally {
        owners.clear();
        released.abort();
        await rejected;
        f.persistence.close();
      }
    });

    it('cancels stale Graph session approvals during restart recovery without granting access', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      begin(f, mission.id, 'a');
      const turnId = f.persistence.ensureGraphMissionSessionTurn(f.task.id, mission.id);
      const card = f.persistence.requestApproval(graphApproval(f.task.id, turnId)).approval;
      f.persistence.close();
      const reopened = new SqlitePersistenceClient(f.path);
      try {
        reopened.recoverInterruptedTeamExecutions(now);
        expect(reopened.getApproval(f.task.id, card.id)).toMatchObject({
          state: 'canceled',
          decision: null,
          revision: 1,
        });
        expect(reopened.listPendingApprovals(f.task.id)).toEqual([]);
        expect(() =>
          reopened.resolveApproval({
            taskId: f.task.id,
            approvalId: card.id,
            expectedTurnId: turnId,
            expectedRevision: card.revision,
            challenge: card.challenge,
            decision: 'allow_task',
            operationId: randomUUID(),
            decidedAt: now,
          }),
        ).toThrow('no longer pending');
        expect(graphTurnState(f, turnId)).toBe('completed');
        expect(reopened.getActiveTurnId(f.task.id)).toBeNull();
        expect(reopened.getTeamMission(mission.id).state).toBe('waiting_resume');
        const db = new Database(f.path, { readonly: true });
        try {
          expect(
            db.prepare('SELECT COUNT(*) AS count FROM permission_one_time_permits').get(),
          ).toEqual({ count: 0 });
          expect(db.prepare('SELECT COUNT(*) AS count FROM permission_grants').get()).toEqual({
            count: 0,
          });
        } finally {
          db.close();
        }
      } finally {
        reopened.close();
      }
    });

    it('restores interrupted graph steps without dispatch and resumes only the requested step', async () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const run = begin(f, mission.id, 'a');
      f.persistence.transitionTeamAttempt({ attemptId: run.attempt.id, to: 'running', now });
      f.persistence.interruptGraphStep({
        missionId: mission.id,
        stepKey: 'a',
        generation: 1,
        reservationId: run.reservation.id,
        attemptId: run.attempt.id,
        outcome: 'failed',
        reason: 'fixture interruption',
        confirmation: { kind: 'unconfirmed' },
        now,
      });
      f.persistence.close();
      const restored = new SqlitePersistenceClient(f.path);
      restored.recoverInterruptedTeamExecutions(now);
      const runtime = new DeterministicTeamWorkerRuntime();
      const execute = vi.spyOn(runtime, 'execute');
      const stop = vi.spyOn(runtime, 'stop');
      const scheduler = new TeamExecutionScheduler(2);
      const coordinator = new TeamCoordinator(
        restored,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
      );
      try {
        coordinator.recoverOnStartup();
        expect(execute).not.toHaveBeenCalled();
        // The Mission is parked next to its steps, and the UI offers the step resume — not the
        // integration one, because this Worker never sealed a result.
        expect(restored.getTeamMission(mission.id).state).toBe('waiting_resume');
        expect(stepResumeFlags(coordinator, f.task.id, mission.id, 'a')).toMatchObject({
          stepResumeAvailable: true,
          stepResumePending: false,
          integrationResumeAvailable: false,
        });
        await coordinator.resumeGraphStep(f.task.id, mission.id, 'a');
        await vi.waitFor(() =>
          expect(restored.getTeamExecution(run.execution.id).state).toBe('completed'),
        );
        expect(stop).toHaveBeenCalledWith(run.execution.assigneeAgentId);
        expect(execute).toHaveBeenCalledTimes(1);
        const second = restored.getTeamMission(mission.id).steps[1]!;
        expect(restored.getTeamExecution(second.executionId).state).toBe('waiting_resume');
        await coordinator.resumeGraphStep(f.task.id, mission.id, 'b');
        await vi.waitFor(() => expect(restored.getTeamMission(mission.id).state).toBe('completed'));
        expect(execute).toHaveBeenCalledTimes(2);
        expect(restored.listTeamAttempts(run.execution.id)).toHaveLength(2);
        expect(restored.checkTeamIntegrity().inconsistencies).toEqual([]);
      } finally {
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
        restored.close();
      }
    });

    it('keeps a manually resumed step waiting until its dependency completes', async () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const [first, second] = f.persistence.getTeamMission(mission.id).steps;
      f.persistence.close();
      const restored = new SqlitePersistenceClient(f.path);
      restored.recoverInterruptedTeamExecutions(now);
      const runtime = new DeterministicTeamWorkerRuntime();
      const execute = vi.spyOn(runtime, 'execute');
      const scheduler = new TeamExecutionScheduler(2);
      const coordinator = new TeamCoordinator(
        restored,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
      );
      try {
        coordinator.recoverOnStartup();
        // An agreement that never reached dispatch is parked too, so nothing restarts by itself.
        expect(restored.getTeamExecution(first!.executionId).state).toBe('waiting_resume');
        expect(restored.getTeamExecution(second!.executionId).state).toBe('waiting_resume');
        // A Mission that never admitted a step stays `queued`: `queued -> waiting_resume` is not a
        // legal Mission transition, and the steps already hold the restart on their own gate.
        expect(restored.getTeamMission(mission.id).state).toBe('queued');
        await coordinator.resumeGraphStep(f.task.id, mission.id, 'b');
        await expect(coordinator.resumeGraphStep(f.task.id, mission.id, 'b')).rejects.toThrow(
          'not waiting for manual resume',
        );
        expect(execute).not.toHaveBeenCalled();
        expect(restored.getTeamExecution(second!.executionId).state).toBe('waiting_resume');
        // Resumed but still behind its dependency: the UI says so instead of offering the button.
        await vi.waitFor(() =>
          expect(stepResumeFlags(coordinator, f.task.id, mission.id, 'b')).toMatchObject({
            stepResumePending: true,
            stepResumeAvailable: false,
            waitReason: 'dependencies',
          }),
        );
        await coordinator.resumeGraphStep(f.task.id, mission.id, 'a');
        await vi.waitFor(() => expect(restored.getTeamMission(mission.id).state).toBe('completed'));
        expect(execute).toHaveBeenCalledTimes(2);
        expect(restored.checkTeamIntegrity().inconsistencies).toEqual([]);
      } finally {
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
        restored.close();
      }
    });

    it('refuses to re-run a graph step whose sealed result is waiting on integration', async () => {
      const { f, a, run } = await sealedWriteFixture();
      const hold = f.persistence.holdGraphIntegration({
        ...completion(a.mission.id, 'a', run),
        reason: 'Integration requires retry',
      });
      const runtime = new DeterministicTeamWorkerRuntime();
      const execute = vi.spyOn(runtime, 'execute');
      const stop = vi.spyOn(runtime, 'stop');
      const coordinator = new TeamCoordinator(
        f.persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        new TeamExecutionScheduler(2),
      );
      try {
        expect(f.persistence.getTeamExecution(run.execution.id).state).toBe('waiting_resume');
        // The UI offers only the integration resume, matching what the call below enforces.
        expect(stepResumeFlags(coordinator, f.task.id, a.mission.id, 'a')).toMatchObject({
          stepResumeAvailable: false,
          stepResumePending: false,
          integrationResumeAvailable: true,
        });
        await expect(coordinator.resumeGraphStep(f.task.id, a.mission.id, 'a')).rejects.toThrow(
          'Completed graph work must resume integration',
        );
        expect(execute).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
        expect(f.persistence.getTeamExecution(run.execution.id).state).toBe('waiting_resume');
        expect(f.persistence.getGraphIntegrationHold(hold.reservationId)).toMatchObject({
          integrationActive: false,
        });
      } finally {
        f.persistence.close();
      }
    });

    it('parks a graph step that was queued before any Attempt and resumes it by hand', async () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const [first, second] = f.persistence.getTeamMission(mission.id).steps;
      // `queueGraphStep` queues the step on its own; the crash lands before `beginGraphAttempt`
      // mints the Attempt, so no Attempt row exists for the recovery sweep to find.
      const queued = f.persistence.queueGraphStep(mission.id, 'a', 1, now);
      expect(queued.state).toBe('queued');
      expect(f.persistence.listTeamAttempts(first!.executionId)).toEqual([]);
      f.persistence.close();
      const restored = new SqlitePersistenceClient(f.path);
      expect(restored.recoverInterruptedTeamExecutions(now)).toBe(2);
      const runtime = new DeterministicTeamWorkerRuntime();
      const execute = vi.spyOn(runtime, 'execute');
      const stop = vi.spyOn(runtime, 'stop');
      const scheduler = new TeamExecutionScheduler(2);
      const coordinator = new TeamCoordinator(
        restored,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
      );
      try {
        coordinator.recoverOnStartup();
        expect(restored.getTeamExecution(first!.executionId).state).toBe('waiting_resume');
        expect(execute).not.toHaveBeenCalled();
        expect(stepResumeFlags(coordinator, f.task.id, mission.id, 'a')).toMatchObject({
          stepResumeAvailable: true,
          integrationResumeAvailable: false,
        });
        await coordinator.resumeGraphStep(f.task.id, mission.id, 'a');
        await vi.waitFor(() =>
          expect(restored.getTeamExecution(first!.executionId).state).toBe('completed'),
        );
        // Nothing was dispatched before the restart, so Main has no runner to stop.
        expect(stop).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledTimes(1);
        // The sibling stays parked: finishing a step never restarts the rest of the graph.
        expect(restored.getTeamExecution(second!.executionId).state).toBe('waiting_resume');
        expect(restored.checkTeamIntegrity().inconsistencies).toEqual([]);
      } finally {
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
        restored.close();
      }
    });

    it('refuses a step resume once its Mission is no longer resumable', async () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const [first] = f.persistence.getTeamMission(mission.id).steps;
      f.persistence.close();
      const restored = new SqlitePersistenceClient(f.path);
      restored.recoverInterruptedTeamExecutions(now);
      const runtime = new DeterministicTeamWorkerRuntime();
      const execute = vi.spyOn(runtime, 'execute');
      const scheduler = new TeamExecutionScheduler(2);
      const coordinator = new TeamCoordinator(
        restored,
        runtime,
        undefined,
        undefined,
        undefined,
        scheduler,
      );
      try {
        coordinator.recoverOnStartup();
        restored.transitionTeamMission(mission.id, 'canceled', now);
        await expect(coordinator.resumeGraphStep(f.task.id, mission.id, 'a')).rejects.toThrow(
          'Graph Mission is not resumable',
        );
        expect(execute).not.toHaveBeenCalled();
        expect(restored.getTeamExecution(first!.executionId).state).toBe('waiting_resume');
        expect(restored.listTeamAttempts(first!.executionId)).toEqual([]);
      } finally {
        await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
        restored.close();
      }
    });

    it('resumes a sealed graph integration without starting another Worker attempt', async () => {
      const { f, a, run, manager } = await sealedWriteFixture();
      const input = { ...completion(a.mission.id, 'a', run), reason: 'Integration requires retry' };
      const hold = f.persistence.holdGraphIntegration(input);
      expect(hold).toMatchObject({ integrationActive: false, resumeOrdinal: 0 });
      expect(f.persistence.getTeamAttempt(run.attempt.id).state).toBe('completed');
      expect(f.persistence.getTeamExecution(run.execution.id).state).toBe('waiting_resume');
      expect(() =>
        f.persistence.holdGraphIntegration({
          ...input,
          report: { ...input.report, summary: 'different result' },
        }),
      ).toThrow('immutable');
      const prepared = f.persistence.prepareGraphIntegrationResume(hold.reservationId, now);
      expect(prepared.resumeOrdinal).toBe(1);
      expect(() => f.persistence.prepareGraphIntegrationResume(hold.reservationId, now)).toThrow(
        'unconfirmed',
      );
      f.persistence.pauseGraphIntegrationResume(
        hold.reservationId,
        1,
        'Runner settled with a conflict',
        now,
      );
      const runtime = new DeterministicTeamWorkerRuntime();
      const execute = vi.spyOn(runtime, 'execute');
      const coordinator = new TeamCoordinator(
        f.persistence,
        runtime,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        manager,
      );
      vi.spyOn(manager, 'integrate').mockRejectedValueOnce(new Error('Integration conflict'));
      await expect(
        coordinator.resumeGraphIntegration(f.task.id, a.mission.id, 'a'),
      ).rejects.toThrow('Integration conflict');
      expect(f.persistence.getGraphIntegrationHold(hold.reservationId)).toMatchObject({
        integrationActive: false,
        resumeOrdinal: 2,
      });
      expect(f.persistence.getTeamExecution(run.execution.id).state).toBe('waiting_resume');
      expect(readFileSync(join(a.workspace, 'shared.ts'), 'utf8')).toBe('base\n');
      await coordinator.resumeGraphIntegration(f.task.id, a.mission.id, 'a');
      expect(execute).not.toHaveBeenCalled();
      expect(f.persistence.listTeamAttempts(run.execution.id)).toHaveLength(1);
      expect(f.persistence.getTeamExecution(run.execution.id).state).toBe('completed');
      expect(f.persistence.getGraphIntegrationHold(hold.reservationId)).toBeNull();
      expect(f.persistence.listGraphResourceReservations(a.mission.id)[0]?.state).toBe('released');
      expect(readFileSync(join(a.workspace, 'shared.ts'), 'utf8')).toBe('integrated\n');
      expect(f.persistence.getTeamByTask(f.task.id)?.state).toBe('active');
      expect(
        f.persistence
          .getTeamSnapshot(f.team.id)
          .agents.filter(({ kind }) => kind === 'worker')
          .every(({ state }) => state !== 'done'),
      ).toBe(true);
      await coordinator.resumeGraphIntegration(f.task.id, a.mission.id, 'a');
      expect(execute).not.toHaveBeenCalled();
      expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
      f.persistence.close();
    });

    it.each(
      ['complete', 'other-execution', 'other-worker', 'ready-participant'].flatMap((mode) =>
        ['creation-order', 'reverse-order'].map((order) => ({ mode, order })),
      ),
    )(
      'finishes participating Workers when the last integration resumes ($mode, $order)',
      async ({ mode, order }) => {
        const { f, a, run, manager } = await sealedWriteFixture(true);
        // Snapshot order is depth/createdAt/id, not Worker registration order.
        const orderDb = new Database(f.path);
        try {
          const orderedWorkers = order === 'creation-order' ? f.workers : [...f.workers].reverse();
          for (const [index, worker] of orderedWorkers.entries())
            orderDb
              .prepare('UPDATE agents SET created_at = ? WHERE id = ?')
              .run(`2026-09-11T00:00:0${index}.000Z`, worker.id);
          expect(
            f.persistence
              .getTeamSnapshot(f.team.id)
              .agents.filter(({ kind }) => kind === 'worker')
              .map(({ id }) => id),
          ).toEqual(orderedWorkers.map(({ id }) => id));
        } finally {
          orderDb.close();
        }
        const expectedWorkerStates = new Map([
          [f.workers[0]!.id, 'done'],
          [
            f.workers[1]!.id,
            mode === 'other-execution'
              ? 'waiting'
              : mode === 'ready-participant'
                ? 'ready'
                : 'done',
          ],
        ]);
        f.persistence.holdGraphIntegration({
          ...completion(a.mission.id, 'a', run),
          reason: 'Integration requires retry',
        });
        const sibling = begin(f, a.mission.id, 'b');
        f.persistence.completeGraphStep(completion(a.mission.id, 'b', sibling));
        if (mode === 'other-execution')
          f.persistence.createTeamExecution({
            teamId: f.team.id,
            assigneeAgentId: f.workers[1]!.id,
            createdByAgentId: f.persistence
              .getTeamSnapshot(f.team.id)
              .agents.find(({ kind }) => kind === 'leader')!.id,
            instruction: 'unrelated pending work',
            accessMode: 'read-only',
            now,
          });
        if (mode === 'other-worker') {
          const other = f.persistence.registerTeamWorker({
            teamId: f.team.id,
            role: 'other',
            objective: 'other work',
            contextInheritancePolicy: 'none',
            parentCapabilityCeiling: { entries: [], maxWorkerDepth: 0, maxConcurrentWorkers: 0 },
          });
          f.persistence.transitionWorkerState(other.id, 'spawning');
          f.persistence.transitionWorkerState(other.id, 'ready');
          expectedWorkerStates.set(other.id, 'ready');
        }
        for (const worker of f.workers) {
          if (mode === 'ready-participant' && worker.id === f.workers[1]!.id) continue;
          f.persistence.transitionWorkerState(worker.id, 'busy');
          f.persistence.transitionWorkerState(worker.id, 'waiting');
        }
        f.persistence.setWorkerCurrentActivity(
          run.execution.assigneeAgentId,
          'Integration requires retry',
          now,
        );
        const runtime = new DeterministicTeamWorkerRuntime();
        const execute = vi.spyOn(runtime, 'execute');
        const coordinator = new TeamCoordinator(
          f.persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          manager,
        );
        await coordinator.resumeGraphIntegration(f.task.id, a.mission.id, 'a');
        expect(f.persistence.getTeamMission(a.mission.id).state).toBe('completed');
        const completedWorkers = f.persistence
          .getTeamSnapshot(f.team.id)
          .agents.filter(({ kind }) => kind === 'worker');
        expect(completedWorkers).toHaveLength(expectedWorkerStates.size);
        expect(new Map(completedWorkers.map(({ id, state }) => [id, state]))).toEqual(
          expectedWorkerStates,
        );
        expect(
          f.persistence
            .getTeamSnapshot(f.team.id)
            .agents.find(({ id }) => id === run.execution.assigneeAgentId)?.currentActivity,
        ).toBeNull();
        expect(f.persistence.getTeamByTask(f.task.id)?.state).toBe(
          mode === 'complete' ? 'completed' : 'active',
        );
        expect(coordinator.hasUnfinishedTeamWork(f.task.id)).toBe(mode !== 'complete');
        if (mode === 'ready-participant') {
          await coordinator.resumeGraphIntegration(f.task.id, a.mission.id, 'a');
          expect(
            f.persistence
              .getTeamSnapshot(f.team.id)
              .agents.find(({ id }) => id === f.workers[1]!.id)?.state,
          ).toBe('ready');
          expect(f.persistence.getTeamByTask(f.task.id)?.state).toBe('active');
        }
        expect(execute).not.toHaveBeenCalled();
        f.persistence.close();
      },
      gitScenarioTimeout,
    );

    it('does not treat restart as proof that an interrupted integration runner stopped', async () => {
      const { f, a, run } = await sealedWriteFixture();
      const hold = f.persistence.holdGraphIntegration({
        ...completion(a.mission.id, 'a', run),
        reason: 'Waiting integration',
      });
      f.persistence.prepareGraphIntegrationResume(hold.reservationId, now);
      f.persistence.close();
      const restored = new SqlitePersistenceClient(f.path);
      restored.recoverInterruptedTeamExecutions('2026-09-11T00:01:00.000Z');
      expect(restored.getGraphIntegrationHold(hold.reservationId)).toMatchObject({
        integrationActive: true,
        resumeOrdinal: 1,
      });
      expect(restored.getTeamExecution(run.execution.id).state).toBe('waiting_resume');
      expect(() => restored.prepareGraphIntegrationResume(hold.reservationId, now)).toThrow(
        'unconfirmed',
      );
      expect(() =>
        restored.pauseGraphIntegrationResume(hold.reservationId, 0, 'stale stop', now),
      ).toThrow('mismatch');
      restored.pauseGraphIntegrationResume(
        hold.reservationId,
        1,
        'Main observed the runner stopped',
        now,
      );
      expect(restored.prepareGraphIntegrationResume(hold.reservationId, now).resumeOrdinal).toBe(2);
      restored.close();
    });

    it('retains ownership when an active integration execution is marked canceled', async () => {
      const { f, a, run } = await sealedWriteFixture();
      const hold = f.persistence.holdGraphIntegration({
        ...completion(a.mission.id, 'a', run),
        reason: 'Waiting integration',
      });
      f.persistence.prepareGraphIntegrationResume(hold.reservationId, now);
      f.persistence.transitionTeamExecution({ executionId: run.execution.id, to: 'canceled', now });
      expect(() =>
        f.persistence.releaseGraphResources({
          reservationId: hold.reservationId,
          executionId: run.execution.id,
          generation: 1,
          confirmation: { kind: 'attempt-stopped', attemptId: run.attempt.id },
          now,
        }),
      ).toThrow();
      expect(f.persistence.listGraphResourceReservations(a.mission.id)[0]?.state).toBe('active');
      expect(f.persistence.getGraphIntegrationHold(hold.reservationId)?.integrationActive).toBe(
        true,
      );
      f.persistence.close();
    });

    it.each([false, true])(
      'checks sealed rename endpoints in the actual integration queue (declared=%s)',
      async (declared) => {
        const f = fixture(undefined, true);
        const workspace = join(dirname(f.path), 'workspace');
        mkdirSync(join(workspace, 'allowed'), { recursive: true });
        writeFileSync(join(workspace, 'outside.ts'), 'outside\n');
        writeFileSync(join(workspace, 'allowed/original.ts'), 'inside\n');
        initLfRepository(workspace);
        expect(spawnSync('git', ['-C', workspace, 'add', '.']).status).toBe(0);
        expect(
          spawnSync('git', [
            '-C',
            workspace,
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            'commit',
            '-qm',
            'base',
          ]).status,
        ).toBe(0);
        const a = await writeMission(f, workspace, ['allowed']);
        const run = begin(f, a.mission.id, 'a', a.acquisition.writeFootprints);
        const manager = new WorkerWorktreeManager({
          worktreesRoot: join(dirname(f.path), 'worktrees'),
        });
        const worker = {
          agentId: run.execution.assigneeAgentId,
          worktreeId: run.execution.id,
          repoPath: a.workspace,
        };
        const worktree = await manager.create(worker);
        f.persistence.recordTeamMissionWorktree({
          ...worktree,
          executionId: run.execution.id,
          agentId: worker.agentId,
          repoPath: a.workspace,
          now,
        });
        f.persistence.updateTeamMissionWorktree({
          executionId: run.execution.id,
          to: 'active',
          now,
        });
        renameSync(
          join(worktree.path, declared ? 'allowed/original.ts' : 'outside.ts'),
          join(worktree.path, 'allowed/moved.ts'),
        );
        const sealed = await manager.finalizeChanges({
          ...worker,
          baseHead: worktree.baseHead,
          commitMessage: 'rename',
        });
        const record = f.persistence.updateTeamMissionWorktree({
          executionId: run.execution.id,
          to: 'ready',
          workerHead: sealed.workerHead,
          // A incomplete report must not hide the undeclared deletion from the integration gate.
          changedFiles: ['allowed/moved.ts'],
          now,
        });
        const coordinator = new TeamCoordinator(
          f.persistence,
          new DeterministicTeamWorkerRuntime(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          manager,
        );
        const integration = coordinator['queueMissionWorktreeIntegration'](record);
        if (declared) {
          await expect(integration).resolves.toMatchObject({ state: 'integrated' });
          expect(readFileSync(join(a.workspace, 'allowed/moved.ts'), 'utf8')).toBe('inside\n');
        } else {
          await expect(integration).rejects.toMatchObject({
            name: 'GraphWriteScopeError',
            undeclaredPaths: ['outside.ts'],
          });
          expect(
            spawnSync('git', ['-C', a.workspace, 'rev-parse', 'HEAD']).stdout.toString().trim(),
          ).toBe(worktree.baseHead);
          expect(existsSync(join(a.workspace, 'allowed/moved.ts'))).toBe(false);
          expect(f.persistence.getTeamMissionWorktree(run.execution.id)).toMatchObject({
            state: 'ready',
            workerHead: sealed.workerHead,
          });
        }
        expect(readFileSync(join(a.workspace, 'outside.ts'), 'utf8')).toBe('outside\n');
        expect(f.persistence.listGraphResourceReservations(a.mission.id)[0]?.state).toBe('active');
        f.persistence.close();
      },
    );

    it.each([false, true])(
      'checks every Project repository before integrating any of them (resume: %s)',
      async (resume) => {
        const base = fixture();
        const rootPaths = ['primary', 'secondary'].map((name) => join(dirname(base.path), name));
        const bindings = [];
        for (const root of rootPaths) {
          mkdirSync(join(root, 'allowed'), { recursive: true });
          writeFileSync(join(root, 'allowed/file.ts'), 'base\n');
          writeFileSync(join(root, 'outside.ts'), 'outside\n');
          initLfRepository(root);
          expect(spawnSync('git', ['-C', root, 'add', '.']).status).toBe(0);
          expect(
            spawnSync('git', [
              '-C',
              root,
              '-c',
              'user.name=Test',
              '-c',
              'user.email=test@example.com',
              'commit',
              '-qm',
              'base',
            ]).status,
          ).toBe(0);
          bindings.push(await workspaceMutationBinding(root));
        }
        const project = base.persistence.createProject({
          name: 'Two repositories',
          folders: bindings.map((binding, i) => ({
            id: randomUUID(),
            path: binding.canonicalPath,
            canonicalPath: binding.canonicalPath,
            label: `root-${i}`,
            role: i === 0 ? ('primary' as const) : ('secondary' as const),
            workspaceKey: binding.workspaceKey,
            rootIdentityDigest: binding.rootIdentityDigest,
          })),
        });
        const f = fixture(
          { persistence: base.persistence, path: base.path },
          true,
          ['a', 'b'],
          project.id,
        );
        const context = graphMissionContextFor(f.persistence, f.task.id);
        const plan = structuredClone(f.plan);
        plan.steps[0]!.access = 'workspace-write';
        plan.steps[0]!.writeClaims = context.workspace.roots.map((root) => ({
          rootId: root.rootId,
          path: 'allowed',
          semanticKeys: [],
        }));
        const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
        f.persistence.saveGraphDocument(document, 1);
        const review = await reviewGraphMission(
          { taskId: f.task.id, instanceId: randomUUID(), renderRevision: document.renderRevision },
          document,
          () => graphMissionContextFor(f.persistence, f.task.id),
        );
        if (!review.writeFootprints) throw new Error('Expected Project claims');
        const mission = f.persistence.createGraphTeamMission({
          ...f.input,
          renderRevision: document.renderRevision,
          semanticRevision: document.semanticRevision,
          semanticDigest: document.semanticDigest,
        });
        const run = begin(f, mission.id, 'a', review.writeFootprints);
        const manager = new WorkerWorktreeManager({
          worktreesRoot: join(dirname(f.path), 'worktrees'),
        });
        const coordinator = new TeamCoordinator(
          f.persistence,
          new DeterministicTeamWorkerRuntime(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          manager,
        );
        const isolation = await coordinator['prepareExecutionIsolation'](
          f.task.id,
          run.execution.id,
          run.execution.assigneeAgentId,
        );
        if (resume) {
          await installNativeGraphObserver(f.persistence, dirname(f.path));
          for (const repository of isolation.repositories)
            writeFileSync(
              join(repository.worktreePath, 'allowed/file.ts'),
              'retained project bytes\n',
            );
          f.persistence.interruptGraphStep({
            missionId: mission.id,
            stepKey: 'a',
            generation: 1,
            reservationId: run.reservation.id,
            attemptId: run.attempt.id,
            outcome: 'failed',
            reason: 'interrupted project fixture',
            confirmation: { kind: 'unconfirmed' },
            now,
          });
          coordinator['quarantineExecutionIsolation'](run.execution.id, new Error('interrupted'));
          const review = await coordinator.reviewGraphPreservedWorkspace(
            f.task.id,
            mission.id,
            'a',
          );
          expect(review.files).toHaveLength(2);
          await coordinator.resumeGraphStep(f.task.id, mission.id, 'a', review.digest);
          await vi.waitFor(
            () => {
              const execution = f.persistence.getTeamExecution(run.execution.id);
              const scheduler = coordinator['executionScheduler'].snapshot();
              const worker = f.persistence
                .getTeamSnapshot(f.team.id)
                .agents.find((agent) => agent.id === execution.assigneeAgentId);
              // Keep diagnostics to states and fixed reasons; currentActivity can contain instructions.
              const preflightFailure =
                [
                  'Graph Worker is not ready',
                  'Preserved workspace changed before admission; review it again',
                  'Graph admission changed during preflight',
                  'Preserved workspace changed before dispatch; review it again',
                  'Graph execution canceled before dispatch',
                ].find((reason) => reason === worker?.currentActivity) ?? null;
              expect(
                execution.state,
                JSON.stringify({
                  state: execution.state,
                  workerState: worker?.state ?? null,
                  queued: scheduler.queuedExecutionIds.includes(execution.id),
                  active: scheduler.activeExecutionIds.includes(execution.id),
                  waitReason: coordinator['graphWaitReasons'].get(execution.id) ?? null,
                  preflightFailure,
                  attemptStates: f.persistence
                    .listTeamAttempts(execution.id)
                    .map(({ state }) => state),
                }),
              ).toBe('completed');
            },
            // A two-repository resume performs guarded preflight while still waiting_resume.
            // Use the existing bounded checkpoint allowance, also used by the other write cases.
            { timeout: gitCheckpointTimeout },
          );
          for (const repository of isolation.repositories)
            expect(readFileSync(join(repository.repoPath, 'allowed/file.ts'), 'utf8')).toBe(
              'retained project bytes\n',
            );
          expect(f.persistence.listTeamAttempts(run.execution.id)).toHaveLength(2);
          await vi.waitFor(
            () => expect(coordinator['executionScheduler'].snapshot().activeCount).toBe(0),
            { timeout: gitPreflightTimeout },
          );
          f.persistence.close();
          return;
        }
        for (const repository of isolation.repositories) {
          const primary = isolation.roots.some(
            (root) => root.role === 'primary' && root.repositoryOrdinal === repository.ordinal,
          );
          writeFileSync(
            join(repository.worktreePath, primary ? 'outside.ts' : 'allowed/file.ts'),
            'worker\n',
          );
        }
        const sealed = await coordinator['finalizeIsolation']({
          isolation,
          agentId: run.execution.assigneeAgentId,
          teamTaskId: f.persistence.getTeamExecutionDispatch(run.execution.id).teamTaskId,
          missionId: mission.id,
          stepOrdinal: 1,
        });
        await expect(coordinator['queueIsolationIntegration'](sealed.isolation)).rejects.toThrow(
          'outside the declared write scope',
        );
        for (const repository of isolation.repositories)
          expect(
            spawnSync('git', ['-C', repository.repoPath, 'rev-parse', 'HEAD'])
              .stdout.toString()
              .trim(),
          ).toBe(repository.baseHead);
        expect(f.persistence.getTeamExecutionIsolation(run.execution.id)?.phase).toBe(
          'waiting_resume',
        );
        expect(f.persistence.listGraphResourceReservations(mission.id)[0]?.state).toBe('active');
        f.persistence.close();
      },
      gitScenarioTimeout,
    );

    it('requires containment rather than mere overlap or hard-link identity for write permission', async () => {
      const f = fixture(undefined, true);
      const workspace = join(dirname(f.path), 'workspace');
      mkdirSync(workspace);
      writeFileSync(join(workspace, 'first.ts'), 'shared inode');
      linkSync(join(workspace, 'first.ts'), join(workspace, 'second.ts'));
      const a = await writeMission(f, workspace, ['first.ts']);
      const graph = f.persistence.getGraphTeamMission(a.mission.id);
      if (!graph) throw new Error('Expected graph');
      await expect(
        assertGraphWriteCoverage(graph, 'a', a.acquisition.writeFootprints, a.workspace, [
          { status: 'M', path: 'first.ts' },
        ]),
      ).resolves.toBeUndefined();
      for (const path of ['first.ts/child', 'second.ts'])
        await expect(
          assertGraphWriteCoverage(graph, 'a', a.acquisition.writeFootprints, a.workspace, [
            { status: 'M', path },
          ]),
        ).rejects.toMatchObject({ undeclaredPaths: [path] });
      f.persistence.close();
    });

    it('does not promote prospective case-expansion collisions to write permission', async () => {
      const f = fixture(undefined, true);
      const a = await writeMission(f, join(dirname(f.path), 'workspace'), ['\u00df.ts']);
      const graph = f.persistence.getGraphTeamMission(a.mission.id);
      if (!graph) throw new Error('Expected graph');
      await expect(
        assertGraphWriteCoverage(graph, 'a', a.acquisition.writeFootprints, a.workspace, [
          { status: 'A', path: 'SS.ts' },
        ]),
      ).rejects.toMatchObject({ undeclaredPaths: ['SS.ts'] });
      f.persistence.close();
    });

    it('rejects traversal, repository control data and replaced roots even under a whole-root claim', async () => {
      const f = fixture(undefined, true);
      const a = await writeMission(f, join(dirname(f.path), 'workspace'), [null]);
      const graph = f.persistence.getGraphTeamMission(a.mission.id);
      if (!graph) throw new Error('Expected graph');
      for (const path of ['../outside.ts', '.git/config', '.\u200cgit/config'])
        await expect(
          assertGraphWriteCoverage(graph, 'a', a.acquisition.writeFootprints, a.workspace, [
            { status: 'A', path },
          ]),
        ).rejects.toThrow();
      renameSync(a.workspace, `${a.workspace}-old`);
      mkdirSync(a.workspace);
      await expect(
        assertGraphWriteCoverage(graph, 'a', a.acquisition.writeFootprints, a.workspace, [
          { status: 'A', path: 'file.ts' },
        ]),
      ).rejects.toThrow('root changed');
      f.persistence.close();
    });

    it('acquires physical writes and resources atomically across Teams while allowing disjoint writers', async () => {
      const f = fixture(undefined, true);
      const second = fixture({ persistence: f.persistence, path: f.path }, true);
      const third = fixture({ persistence: f.persistence, path: f.path }, true);
      const workspace = join(dirname(f.path), 'workspace');
      const a = await writeMission(f, workspace, ['shared.ts'], 'first-device');
      const b = await writeMission(second, workspace, ['shared.ts'], 'second-device');
      const c = await writeMission(third, workspace, ['independent.ts'], 'second-device');
      const first = f.persistence.acquireGraphResources(a.acquisition);
      if (!first.acquired) throw new Error('Expected first write owner');
      expect(f.persistence.acquireGraphResources(b.acquisition)).toMatchObject({
        acquired: false,
        reason: 'write-conflicts',
        blockedKeys: [a.mission.steps[0]!.executionId],
      });
      expect(f.persistence.listGraphResourceReservations(b.mission.id)).toEqual([]);
      const independent = f.persistence.acquireGraphResources(c.acquisition);
      if (!independent.acquired) throw new Error('Independent write/resource should remain free');
      const running = begin(f, a.mission.id, 'a');
      f.persistence.interruptGraphStep({
        missionId: a.mission.id,
        stepKey: 'a',
        generation: 1,
        reservationId: running.reservation.id,
        attemptId: running.attempt.id,
        outcome: 'failed',
        reason: 'runtime_stop_unconfirmed',
        confirmation: { kind: 'unconfirmed' },
        now,
      });
      expect(f.persistence.listGraphResourceReservations(a.mission.id)[0]?.state).toBe(
        'quarantined',
      );
      expect(f.persistence.acquireGraphResources(b.acquisition)).toMatchObject({
        acquired: false,
        reason: 'write-conflicts',
      });
      expect(first.reservation.writeFootprints).toHaveLength(1);
      const db = new Database(f.path);
      expect(() =>
        db
          .prepare("UPDATE team_graph_resource_reservations SET write_claims_json='[]' WHERE id=?")
          .run(first.reservation.id),
      ).toThrow('immutable');
      expect(() =>
        db
          .prepare('DELETE FROM team_graph_resource_reservations WHERE id=?')
          .run(first.reservation.id),
      ).toThrow('not released');
      db.close();
      f.persistence.releaseGraphResources({
        reservationId: first.reservation.id,
        executionId: first.reservation.executionId,
        generation: 1,
        confirmation: { kind: 'attempt-stopped', attemptId: running.attempt.id },
        now,
      });
      expect(f.persistence.acquireGraphResources(b.acquisition)).toMatchObject({
        acquired: false,
        reason: 'resources',
      });
      expect(f.persistence.listGraphResourceReservations(b.mission.id)).toEqual([]);
      f.persistence.releaseGraphResources({
        reservationId: independent.reservation.id,
        executionId: independent.reservation.executionId,
        generation: 1,
        confirmation: { kind: 'not-dispatched' },
        now,
      });
      expect(f.persistence.acquireGraphResources(b.acquisition).acquired).toBe(true);
      expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
      f.persistence.close();
    });

    it('retains write ownership after restart and target creation without promoting stored evidence to fresh admission', async () => {
      const f = fixture(undefined, true);
      const workspace = join(dirname(f.path), 'workspace');
      const a = await writeMission(f, workspace);
      const held = f.persistence.acquireGraphResources(a.acquisition);
      if (!held.acquired) throw new Error('Expected write owner');
      f.persistence.close();
      writeFileSync(join(workspace, 'shared.ts'), 'created after reservation');
      const restored = new SqlitePersistenceClient(f.path);
      restored.recoverInterruptedTeamExecutions('2026-09-11T00:01:00.000Z');
      const saved = restored.listGraphResourceReservations(a.mission.id)[0]!;
      expect(saved.state).toBe('quarantined');
      expect(saved.writeFootprints).toHaveLength(1);
      const second = fixture({ persistence: restored, path: f.path }, true);
      const b = await writeMission(second, workspace);
      expect(restored.acquireGraphResources(b.acquisition)).toMatchObject({
        acquired: false,
        reason: 'write-conflicts',
      });
      restored.releaseGraphResources({
        reservationId: held.reservation.id,
        executionId: held.reservation.executionId,
        generation: 1,
        confirmation: { kind: 'not-dispatched' },
        now,
      });
      expect(() =>
        restored.acquireGraphResources({
          ...b.acquisition,
          writeFootprints: saved.writeFootprints,
        }),
      ).toThrow('Fresh graph write preparation');
      expect(restored.acquireGraphResources(b.acquisition).acquired).toBe(true);
      expect(restored.checkTeamIntegrity().inconsistencies).toEqual([]);
      restored.close();
    });

    it('rejects missing claims and rolls write ownership back with resource insertion failure', async () => {
      const f = fixture(undefined, true);
      const a = await writeMission(
        f,
        join(dirname(f.path), 'workspace'),
        ['a.ts', 'b.ts'],
        'device',
      );
      expect(() =>
        f.persistence.acquireGraphResources({
          missionId: a.mission.id,
          stepKey: 'a',
          expectedGeneration: 1,
          now,
        }),
      ).toThrow('Fresh graph write preparation');
      expect(() =>
        f.persistence.acquireGraphResources({
          ...a.acquisition,
          writeFootprints: a.acquisition.writeFootprints.slice(0, 1),
        }),
      ).toThrow('declarations do not match');
      const db = new Database(f.path);
      db.exec(
        "CREATE TRIGGER fail_write_acquisition BEFORE INSERT ON team_graph_resource_leases WHEN NEW.scope='worker' BEGIN SELECT RAISE(ABORT,'simulated acquisition failure'); END;",
      );
      expect(() => f.persistence.acquireGraphResources(a.acquisition)).toThrow(
        'simulated acquisition failure',
      );
      expect(f.persistence.listGraphResourceReservations(a.mission.id)).toEqual([]);
      expect(db.prepare('SELECT COUNT(*) AS count FROM team_graph_resource_leases').get()).toEqual({
        count: 0,
      });
      db.exec('DROP TRIGGER fail_write_acquisition');
      db.close();
      expect(f.persistence.acquireGraphResources(a.acquisition).acquired).toBe(true);
      f.persistence.close();
    });

    it('holds a write scope until real Git integration and its durable checkpoint complete', async () => {
      const f = fixture(undefined, true);
      const workspace = join(dirname(f.path), 'workspace');
      mkdirSync(workspace);
      initLfRepository(workspace);
      writeFileSync(join(workspace, 'shared.ts'), 'base\n');
      expect(spawnSync('git', ['-C', workspace, 'add', 'shared.ts']).status).toBe(0);
      expect(
        spawnSync('git', [
          '-C',
          workspace,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-qm',
          'base',
        ]).status,
      ).toBe(0);
      const a = await writeMission(f, workspace);
      const run = begin(f, a.mission.id, 'a', a.acquisition.writeFootprints);
      const manager = new WorkerWorktreeManager({
        worktreesRoot: join(dirname(f.path), 'worktrees'),
      });
      const worker = {
        agentId: run.execution.assigneeAgentId,
        worktreeId: run.execution.id,
        repoPath: a.workspace,
      };
      const worktree = await manager.create(worker);
      f.persistence.recordTeamMissionWorktree({
        ...worktree,
        executionId: run.execution.id,
        agentId: worker.agentId,
        repoPath: a.workspace,
        now,
      });
      f.persistence.updateTeamMissionWorktree({ executionId: run.execution.id, to: 'active', now });
      writeFileSync(join(worktree.path, 'shared.ts'), 'integrated\n');
      const sealed = await manager.finalizeChanges({
        ...worker,
        baseHead: worktree.baseHead,
        commitMessage: 'write shared file',
      });
      f.persistence.updateTeamMissionWorktree({
        executionId: run.execution.id,
        to: 'ready',
        workerHead: sealed.workerHead,
        changedFiles: sealed.changedFiles,
        now,
      });
      expect(() => f.persistence.completeGraphStep(completion(a.mission.id, 'a', run))).toThrow(
        'integration is not confirmed',
      );
      const integrated = await manager.integrate({
        repoPath: a.workspace,
        baseHead: worktree.baseHead,
        workerHead: sealed.workerHead,
      });
      expect(readFileSync(join(a.workspace, 'shared.ts'), 'utf8')).toBe('integrated\n');
      const second = fixture({ persistence: f.persistence, path: f.path }, true);
      const b = await writeMission(second, workspace);
      expect(f.persistence.acquireGraphResources(b.acquisition)).toMatchObject({
        acquired: false,
        reason: 'write-conflicts',
      });
      expect(() => f.persistence.completeGraphStep(completion(a.mission.id, 'a', run))).toThrow(
        'integration is not confirmed',
      );
      f.persistence.updateTeamMissionWorktree({
        executionId: run.execution.id,
        to: 'integrated',
        integratedHead: integrated.integratedHead,
        now,
      });
      const complete = completion(a.mission.id, 'a', run);
      f.persistence.completeGraphStep({
        ...complete,
        checkpoint: {
          ...complete.checkpoint,
          gitHead: integrated.integratedHead,
          changedFiles: [...sealed.changedFiles],
          workspaceDigest: f.persistence.getEffectiveWorkspaceSet(f.task.id).digest,
        },
      });
      expect(f.persistence.listGraphResourceReservations(a.mission.id)[0]?.state).toBe('released');
      expect(f.persistence.acquireGraphResources(b.acquisition).acquired).toBe(true);
      expect(await manager.cleanup(worker)).toMatchObject({ outcome: 'removed' });
      f.persistence.updateTeamMissionWorktree({
        executionId: run.execution.id,
        to: 'cleaned',
        now,
      });
      expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
      f.persistence.close();
    });

    it('migrates older write reservations to recovery without inferring an empty write scope', async () => {
      const f = fixture(undefined, true);
      const workspace = join(dirname(f.path), 'workspace');
      const a = await writeMission(f, workspace);
      const held = f.persistence.acquireGraphResources(a.acquisition);
      if (!held.acquired) throw new Error('Expected write reservation');
      f.persistence.close();
      const old = new Database(f.path);
      old.exec(
        'DROP TRIGGER graph_write_inventory_immutable; ALTER TABLE team_graph_resource_reservations DROP COLUMN write_claims_digest; ALTER TABLE team_graph_resource_reservations DROP COLUMN write_claims_json; DELETE FROM schema_migrations WHERE version=88;',
      );
      old.close();
      const restored = new SqlitePersistenceClient(f.path);
      expect(restored.listGraphResourceReservations(a.mission.id)[0]).toMatchObject({
        state: 'quarantined',
        writeFootprints: [],
      });
      const second = fixture({ persistence: restored, path: f.path }, true);
      const b = await writeMission(second, workspace);
      expect(() => restored.acquireGraphResources(b.acquisition)).toThrow(
        'write owner requires recovery',
      );
      const reader = fixture({ persistence: restored, path: f.path });
      const readMission = resourceMission(reader);
      expect(reserve(reader, readMission.id).state).toBe('reserved');
      restored.releaseGraphResources({
        reservationId: held.reservation.id,
        executionId: held.reservation.executionId,
        generation: 1,
        confirmation: { kind: 'not-dispatched' },
        now,
      });
      expect(restored.acquireGraphResources(b.acquisition).acquired).toBe(true);
      restored.close();
      const again = new SqlitePersistenceClient(f.path);
      expect(again.checkTeamIntegrity().inconsistencies).toEqual([]);
      again.close();
    });

    it('uses real graph ownership to keep resource and dependency waiters out of Scheduler slots', async () => {
      const f = fixture(undefined, false, ['a', 'b', 'c']);
      const plan = structuredClone(f.plan);
      plan.steps[0]!.resourceClaims = [{ scope: 'machine', key: 'shared-db', rootId: null }];
      plan.steps[1]!.dependsOn = [];
      plan.steps[2]!.dependsOn = ['a', 'b'];
      const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
      f.persistence.saveGraphDocument(document, 1);
      const mission = f.persistence.createGraphTeamMission({
        ...f.input,
        renderRevision: document.renderRevision,
        semanticRevision: document.semanticRevision,
        semanticDigest: document.semanticDigest,
      });
      const other = fixture({ persistence: f.persistence, path: f.path });
      const ownerMission = resourceMission(other);
      expect(
        f.persistence.inspectGraphResources({
          missionId: mission.id,
          stepKey: 'a',
          expectedGeneration: 1,
        }),
      ).toEqual({ available: true, reservation: null });
      expect(f.persistence.listGraphResourceReservations(mission.id)).toEqual([]);
      const owner = begin(other, ownerMission.id, 'a');
      // Readiness is only an observation: acquisition must see the newly occupied resource.
      expect(
        f.persistence.acquireGraphResources({
          missionId: mission.id,
          stepKey: 'a',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'resources' });
      const scheduler = new TeamExecutionScheduler(2);
      const started: string[] = [];
      const release = new Map<string, () => void>();
      const failures: unknown[] = [];
      for (const [index, step] of mission.steps.entries()) {
        const key = ['a', 'b', 'c'][index]!;
        scheduler.submit({
          executionId: step.executionId,
          workerId: plan.steps[index]!.workerId,
          teamId: f.team.id,
          teamLimit: 2,
          isReady: () =>
            f.persistence.inspectGraphResources({
              missionId: mission.id,
              stepKey: key,
              expectedGeneration: 1,
            }).available,
          onReadinessError: (error) => failures.push(error),
          run: async () => {
            try {
              const run = begin(f, mission.id, key);
              started.push(key);
              await new Promise<void>((resolve) => release.set(key, resolve));
              f.persistence.completeGraphStep(completion(mission.id, key, run));
            } catch (error) {
              failures.push(error);
            }
          },
        });
      }
      await vi.waitFor(() => expect(started).toEqual(['b']));
      expect(scheduler.snapshot().activeCount).toBe(1);
      expect(f.persistence.listGraphResourceReservations(mission.id)).toHaveLength(1);
      release.get('b')!();
      await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
      expect(started).toEqual(['b']);
      f.persistence.interruptGraphStep({
        missionId: ownerMission.id,
        stepKey: 'a',
        generation: 1,
        reservationId: owner.reservation.id,
        attemptId: owner.attempt.id,
        outcome: 'canceled',
        reason: 'user_canceled',
        confirmation: { kind: 'attempt-stopped', attemptId: owner.attempt.id },
        now,
      });
      scheduler.notifyReadinessChanged();
      await vi.waitFor(() => expect(started).toEqual(['b', 'a']));
      release.get('a')!();
      await vi.waitFor(() => expect(started).toEqual(['b', 'a', 'c']));
      release.get('c')!();
      await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
      expect(f.persistence.getTeamMission(mission.id).state).toBe('completed');
      expect(failures).toEqual([]);
      expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
      f.persistence.close();
    });

    it.each([
      ...[128, 129, 2_000].map((length) => {
        const reason = '合意範囲外の変更を保留しました。'.repeat(150).slice(0, length);
        return {
          label: `${length} code units`,
          reason,
          preview: length <= 128 ? reason : `${reason.slice(0, 127)}…`,
        };
      }),
      {
        label: 'emoji across preview boundary',
        reason: `${'あ'.repeat(126)}🛑xx`,
        preview: `${'あ'.repeat(126)}…`,
      },
      {
        label: 'emoji within preview boundary',
        reason: `${'あ'.repeat(125)}🛑xx`,
        preview: `${'あ'.repeat(125)}🛑…`,
      },
    ])(
      'keeps Team details available after a Graph failure reason with $label',
      ({ reason, preview }) => {
        const f = fixture();
        try {
          const mission = f.persistence.createGraphTeamMission(f.input);
          const run = begin(f, mission.id, 'a');
          f.persistence.interruptGraphStep({
            missionId: mission.id,
            stepKey: 'a',
            generation: 1,
            reservationId: run.reservation.id,
            attemptId: run.attempt.id,
            outcome: 'failed',
            reason,
            confirmation: { kind: 'attempt-stopped', attemptId: run.attempt.id },
            now,
          });
          const coordinator = new TeamCoordinator(f.persistence);
          const execution = coordinator
            .get(f.task.id)
            ?.executions.find(({ id }) => id === run.execution.id);
          expect(execution).toMatchObject({ state: 'waiting_resume' });
          expect(execution?.terminalReason).toBe(preview);
          expect(f.persistence.getTeamAttempt(run.attempt.id).terminalReason).toBe(reason);
          expect(f.persistence.getTeamMission(mission.id).state).not.toBe('completed');
          expect(f.persistence.getTeamMission(mission.id).steps[0]?.checkpoint).toBeNull();
          expect(
            coordinator
              .get(f.task.id)
              ?.executions.find(({ id }) => id === mission.steps[1]!.executionId)?.terminalReason,
          ).toBeNull();
        } finally {
          f.persistence.close();
        }
      },
    );

    type TaskStatus = TeamTaskRecord['status'];
    const oldTaskOutcomes = {
      created: ['canceled', 'canceled'],
      assigned: ['canceled', 'canceled'],
      running: ['blocked', 'canceled'],
      waiting: ['canceled', 'canceled'],
      blocked: ['canceled', 'canceled'],
      completed: ['completed', 'completed'],
      failed: ['failed', 'failed'],
      canceled: ['canceled', 'canceled'],
    } satisfies Record<TaskStatus, [paused: TaskStatus, retired: TaskStatus]>;

    describe.each(Object.entries(oldTaskOutcomes))(
      'old Graph TeamTask in %s',
      (status, [paused, retired]) => {
        let f: ReturnType<typeof fixture>;
        let missionId: string;
        let executionId: string;
        let taskId: string;

        beforeEach(() => {
          f = fixture();
          const mission = f.persistence.createGraphTeamMission(f.input);
          missionId = mission.id;
          executionId = mission.steps[0]!.executionId;
          taskId = f.persistence.getTeamExecutionDispatch(executionId).teamTaskId;
        });
        afterEach(() => f.persistence.close());

        // Seed each persisted state independently of the Attempt, including pre-assignment.
        function seedOldTask() {
          const db = new Database(f.path);
          try {
            db.prepare('UPDATE team_tasks SET status = ? WHERE id = ?').run(status, taskId);
          } finally {
            db.close();
          }
        }

        function start(reason: 'initial' | 'manual_resume' = 'initial') {
          return f.persistence.beginGraphAttempt({
            missionId,
            stepKey: 'a',
            generation: 1,
            reservationId: reserve(f, missionId).id,
            reason,
            now,
          });
        }

        function interrupt({ attempt, reservation }: ReturnType<typeof start>) {
          f.persistence.transitionTeamAttempt({ attemptId: attempt.id, to: 'running', now });
          f.persistence.interruptGraphStep({
            missionId,
            stepKey: 'a',
            generation: 1,
            reservationId: reservation.id,
            attemptId: attempt.id,
            outcome: 'failed',
            reason: 'runtime_failure',
            confirmation: { kind: 'attempt-stopped', attemptId: attempt.id },
            now,
          });
        }

        it('handles interruption', () => {
          seedOldTask();
          interrupt(start());
          expect(f.persistence.getTeamTask(taskId).status).toBe(paused);
        });

        it.each(['undispatched', 'created', 'running'])('recovers on restart (%s)', (phase) => {
          if (phase !== 'undispatched') {
            const { attempt } = start();
            if (phase === 'running')
              f.persistence.transitionTeamAttempt({ attemptId: attempt.id, to: 'running', now });
          }
          seedOldTask();
          f.persistence.recoverInterruptedTeamExecutions(now);
          expect(f.persistence.getTeamExecution(executionId).state).toBe('waiting_resume');
          expect(f.persistence.getTeamTask(taskId).status).toBe(paused);
        });

        it('retires the old request on manual resume and assigns a new one', () => {
          f.persistence.transitionTeamExecution({ executionId, to: 'waiting_resume', now });
          seedOldTask();
          start('manual_resume');
          const latest = f.persistence.getTeamExecutionDispatch(executionId);
          expect(latest.teamTaskId).not.toBe(taskId);
          expect(f.persistence.getTeamTask(latest.teamTaskId).status).toBe('assigned');
          expect(f.persistence.getTeamDelivery(latest.messageId)?.state).toBe('persisted');
          expect(f.persistence.getTeamTask(taskId).status).toBe(retired);
        });

        it('checks both the old and latest requests on final cancellation', () => {
          f.persistence.transitionTeamExecution({ executionId, to: 'waiting_resume', now });
          const resumed = start('manual_resume');
          const latest = f.persistence.getTeamExecutionDispatch(executionId);
          f.persistence.transitionTeamTask(latest.teamTaskId, 'running', now);
          interrupt(resumed);
          seedOldTask();
          f.persistence.cancelQueuedTeamExecution(executionId, now);
          expect(f.persistence.getTeamTask(taskId).status).toBe(retired);
          expect(f.persistence.getTeamTask(latest.teamTaskId).status).toBe('canceled');
        });
      },
    );

    it.each([true, false])('pauses only the failed branch, with stop confirmed=%s', (stopped) => {
      const f = fixture(undefined, false, ['a', 'b', 'c']);
      const plan = structuredClone(f.plan);
      plan.steps[0]!.resourceClaims = [{ scope: 'machine', key: 'shared-db', rootId: null }];
      plan.steps[1]!.dependsOn = [];
      plan.steps[2]!.dependsOn = ['a', 'b'];
      const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
      f.persistence.saveGraphDocument(document, 1);
      const mission = f.persistence.createGraphTeamMission({
        ...f.input,
        renderRevision: document.renderRevision,
        semanticRevision: document.semanticRevision,
        semanticDigest: document.semanticDigest,
      });
      const a = begin(f, mission.id, 'a');
      const b = begin(f, mission.id, 'b');
      const interruption = {
        missionId: mission.id,
        stepKey: 'a',
        generation: 1,
        reservationId: a.reservation.id,
        attemptId: a.attempt.id,
        outcome: 'failed' as const,
        reason: 'runtime_failure',
        now,
        confirmation: stopped
          ? { kind: 'attempt-stopped' as const, attemptId: a.attempt.id }
          : { kind: 'unconfirmed' as const },
      };
      expect(f.persistence.interruptGraphStep(interruption).state).toBe(
        stopped ? 'released' : 'quarantined',
      );
      expect(f.persistence.getTeamExecution(a.execution.id).state).toBe('waiting_resume');
      expect(f.persistence.getTeamAttempt(a.attempt.id).state).toBe(
        stopped ? 'failed' : 'interrupted',
      );
      expect(f.persistence.getTeamExecution(b.execution.id).state).toBe('running');
      expect(f.persistence.getTeamTask(a.dispatch.teamTaskId).status).toBe('blocked');
      expect(f.persistence.getTeamMission(mission.id).steps[0]?.checkpoint).toBeNull();
      expect(f.persistence.completeGraphStep(completion(mission.id, 'b', b))).toMatchObject({
        mission: { state: 'running' },
        dependencyReadyStepKeys: [],
      });
      expect(
        f.persistence.acquireGraphResources({
          missionId: mission.id,
          stepKey: 'c',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'dependencies' });
      const other = fixture({ persistence: f.persistence, path: f.path });
      const otherMission = resourceMission(other);
      const otherAcquired = f.persistence.acquireGraphResources({
        missionId: otherMission.id,
        stepKey: 'a',
        expectedGeneration: 1,
        now,
      });
      expect(otherAcquired.acquired).toBe(stopped);
      if (otherAcquired.acquired)
        f.persistence.releaseGraphResources({
          reservationId: otherAcquired.reservation.id,
          executionId: otherAcquired.reservation.executionId,
          generation: 1,
          confirmation: { kind: 'not-dispatched' },
          now,
        });
      else {
        expect(otherAcquired).toMatchObject({ reason: 'resources' });
        f.persistence.releaseGraphResources({
          reservationId: a.reservation.id,
          executionId: a.execution.id,
          generation: 1,
          confirmation: { kind: 'attempt-stopped', attemptId: a.attempt.id },
          now,
        });
      }
      const held = reserve(f, mission.id);
      const resumed = f.persistence.beginGraphAttempt({
        missionId: mission.id,
        stepKey: 'a',
        generation: 1,
        reservationId: held.id,
        reason: 'manual_resume',
        now,
      });
      expect(resumed.attempt.id).not.toBe(a.attempt.id);
      expect(f.persistence.getTeamTask(a.dispatch.teamTaskId).status).toBe('canceled');
      expect(() => f.persistence.interruptGraphStep(interruption)).toThrow('owner mismatch');
      expect(
        f.persistence.listGraphResourceReservations(mission.id).find((row) => row.id === held.id)
          ?.state,
      ).toBe('active');
      const dispatch = f.persistence.getTeamExecutionDispatch(a.execution.id);
      f.persistence.transitionTeamAttempt({ attemptId: resumed.attempt.id, to: 'running', now });
      f.persistence.transitionTeamTask(dispatch.teamTaskId, 'running', now);
      expect(
        f.persistence.completeGraphStep(completion(mission.id, 'a', { ...resumed, dispatch }))
          .dependencyReadyStepKeys,
      ).toEqual(['c']);
      const c = begin(f, mission.id, 'c');
      expect(f.persistence.completeGraphStep(completion(mission.id, 'c', c)).mission.state).toBe(
        'completed',
      );
      expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
      f.persistence.close();
    });

    const unconfirmedExit = () =>
      new WorkerRuntimeExitUnconfirmedError(
        'Runtime process tree exit was not confirmed within 30 seconds',
        { originalError: new Error('runtime failed') },
      );
    it.each<[string, () => Error, boolean, 0 | 1, 'quarantined' | 'released']>([
      ['an unconfirmed Turn exit', unconfirmedExit, false, 0, 'quarantined'],
      [
        'an unconfirmed Turn exit the runtime still counts',
        unconfirmedExit,
        true,
        0,
        'quarantined',
      ],
      [
        'a failed Turn the runtime still counts',
        () => new Error('runtime failed'),
        true,
        1,
        'quarantined',
      ],
      [
        'a refusal before anything started',
        () =>
          new WorkerRuntimeExitUnconfirmedError('previous Turn exit is unconfirmed', {
            startRefused: true,
          }),
        false,
        1,
        'released',
      ],
      [
        'a failed Turn whose stop was confirmed',
        () => new Error('runtime failed'),
        false,
        1,
        'released',
      ],
    ])(
      'keeps a failed graph step resources reserved while its Worker may still run: %s',
      async (_label, failure, unsettled, stops, reservation) => {
        const f = fixture();
        const plan = structuredClone(f.plan);
        plan.steps[0]!.resourceClaims = [{ scope: 'machine', key: 'shared-db', rootId: null }];
        const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
        f.persistence.saveGraphDocument(document, 1);
        const executed: string[] = [];
        // Like `RuntimeHostTeamWorkerRuntime` after a Turn failed: that Turn has already left the
        // runtime, so a stop returns without stopping anything (issue #556). Only the runtime's own
        // record of the Turn says whether its CLI may still be running.
        const stop = vi.fn(async (_agentId: string) => undefined);
        const runtime: TeamWorkerRuntime = {
          async start() {
            return { pid: null };
          },
          async execute(input) {
            executed.push(input.executionId!);
            throw failure();
          },
          stop,
          hasUnsettledTurn: (_agentId, executionId) => unsettled && executed.includes(executionId),
        };
        const scheduler = new TeamExecutionScheduler(1);
        const coordinator = new TeamCoordinator(
          f.persistence,
          runtime,
          undefined,
          undefined,
          undefined,
          scheduler,
        );
        try {
          const mission = await coordinator.startGraphMission(f.task.id, async () => ({
            ...f.input,
            renderRevision: document.renderRevision,
            semanticRevision: document.semanticRevision,
            semanticDigest: document.semanticDigest,
          }));
          const executionId = mission.steps[0]!.executionId;
          await vi.waitFor(() =>
            expect(f.persistence.getTeamExecution(executionId).state).toBe('waiting_resume'),
          );
          await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
          expect(executed).toEqual([executionId]);
          expect(f.persistence.listTeamAttempts(executionId)).toMatchObject([
            { state: reservation === 'quarantined' ? 'interrupted' : 'failed' },
          ]);
          expect(f.persistence.listGraphResourceReservations(mission.id)).toMatchObject([
            { executionId, state: reservation },
          ]);
          // Another Mission's step that needs the same resource gets it only after a confirmed stop.
          const other = fixture({ persistence: f.persistence, path: f.path });
          expect(
            f.persistence.acquireGraphResources({
              missionId: resourceMission(other).id,
              stepKey: 'a',
              expectedGeneration: 1,
              now,
            }),
          ).toMatchObject(
            reservation === 'quarantined'
              ? { acquired: false, reason: 'resources' }
              : { acquired: true },
          );
          // No stop is asked for after an unconfirmed exit, since none could confirm it.
          expect(stop).toHaveBeenCalledTimes(stops);
        } finally {
          await vi.waitFor(() => expect(scheduler.snapshot().activeCount).toBe(0));
          f.persistence.close();
        }
      },
    );

    it('rejects capacity after Graph restart with null queue metadata while retaining an existing Attempt and owner', async () => {
      const g = await unconfirmedExitGraph(true);
      try {
        const attempts = g.f.persistence.listTeamAttempts(g.executionId);
        const owners = g.f.persistence.listGraphResourceReservations(g.mission.id);
        g.confirmExit();
        g.coordinator.recoverOnStartup();
        const db = new Database(g.f.path);
        try {
          db.prepare(
            'UPDATE team_executions SET queue_ordinal=NULL, queued_at=NULL WHERE id=?',
          ).run(g.executionId);
        } finally {
          db.close();
        }
        const connection = g.f.persistence.lowerProviderConnectionRateLimits(g.connection!.id, {
          tokensPerMinute: 19_999,
        });
        g.coordinator.refreshConnectionAdmission(connection);
        await expect(g.coordinator.resumeGraphStep(g.f.task.id, g.mission.id, 'a')).rejects.toThrow(
          '1分あたりに使える量',
        );
        expect(g.f.persistence.listTeamAttempts(g.executionId)).toEqual(attempts);
        expect(g.f.persistence.listGraphResourceReservations(g.mission.id)).toEqual(owners);
        expect(g.reservations()).toEqual(['quarantined']);
        expect(g.executed).toEqual([g.executionId]);
        expect(g.stop).not.toHaveBeenCalled();
        expect(g.scheduler.snapshot().queuedExecutionIds).not.toContain(g.executionId);
      } finally {
        await g.close();
      }
    });

    it('refuses to resume a graph step, keeping its reservation, while its Worker exit is unconfirmed', async () => {
      const g = await unconfirmedExitGraph();
      try {
        await expect(g.coordinator.resumeGraphStep(g.f.task.id, g.mission.id, 'a')).rejects.toThrow(
          'Graph Worker stop is unconfirmed',
        );
        // The reservation was never released, so no other Mission's step got in between.
        expect(g.reservations()).toEqual(['quarantined']);
        expect(g.otherMissionAcquires()).toMatchObject({ acquired: false, reason: 'resources' });
        expect(g.f.persistence.getTeamExecution(g.executionId).state).toBe('waiting_resume');
        expect(g.executed).toEqual([g.executionId]);
        expect(g.stop).toHaveBeenCalledTimes(1);

        g.confirmExit();
        await g.coordinator.resumeGraphStep(g.f.task.id, g.mission.id, 'a');
        await vi.waitFor(() =>
          expect(g.f.persistence.getTeamExecution(g.executionId).state).toBe('completed'),
        );
        // Step `a` ran once more; its dependent step `b` then ran too.
        expect(g.executed.filter((id) => id === g.executionId)).toHaveLength(2);
        expect(g.reservations()).toEqual(['released', 'released']);
      } finally {
        await g.close();
      }
    });

    it('does not release an unconfirmed graph step reservation for a constraint update', async () => {
      const g = await unconfirmedExitGraph();
      try {
        const next = structuredClone(g.plan);
        next.steps[0]!.resourceClaims = [
          ...next.steps[0]!.resourceClaims,
          { scope: 'machine', key: 'second-db', rootId: null },
        ];
        const proposed = nextGraphDocument(g.f.task.id, g.f.diagram, g.document, [], [], next);
        g.f.persistence.saveGraphDocument(proposed, g.document.renderRevision);
        const input = {
          taskId: g.f.task.id,
          missionId: g.mission.id,
          instanceId: randomUUID(),
          renderRevision: proposed.renderRevision,
          expectedSemanticRevision: g.document.semanticRevision,
        };
        await expect(
          g.coordinator.requestGraphConstraintUpdate(input, randomUUID(), () => undefined),
        ).rejects.toThrow('Graph Worker stop is unconfirmed');
        expect(g.reservations()).toEqual(['quarantined']);
        expect(g.otherMissionAcquires()).toMatchObject({ acquired: false, reason: 'resources' });
        expect(g.f.persistence.getTeamExecution(g.executionId).state).toBe('waiting_resume');
        expect(g.stop).toHaveBeenCalledTimes(1);

        g.confirmExit();
        await g.coordinator.requestGraphConstraintUpdate(input, randomUUID(), () => undefined);
        expect(g.reservations()).toEqual(['released']);
        expect(g.stop).toHaveBeenCalledTimes(2);
      } finally {
        await g.close();
      }
    });

    it('keeps a graph step waiting to resume, with its reservation, when its cancel cannot confirm the Worker stopped', async () => {
      const g = await unconfirmedExitGraph();
      try {
        // Like a running step whose stop is unconfirmed, the cancel leaves it waiting to resume.
        await expect(g.coordinator.cancelExecution(g.f.task.id, g.executionId)).resolves.toEqual({
          executionId: g.executionId,
          state: 'waiting_resume',
        });
        expect(g.reservations()).toEqual(['quarantined']);
        expect(g.otherMissionAcquires()).toMatchObject({ acquired: false, reason: 'resources' });
        expect(g.f.persistence.getTeamExecution(g.executionId).state).toBe('waiting_resume');
        expect(g.f.persistence.listTeamAttempts(g.executionId)).toMatchObject([
          { state: 'interrupted' },
        ]);
        expect(g.stop).toHaveBeenCalledTimes(1);

        g.confirmExit();
        await expect(g.coordinator.cancelExecution(g.f.task.id, g.executionId)).resolves.toEqual({
          executionId: g.executionId,
          state: 'canceled',
        });
        expect(g.reservations()).toEqual(['released']);
        expect(g.executed).toEqual([g.executionId]);
      } finally {
        await g.close();
      }
    });

    it('cancels a Graph Mission after stopping every Worker while preserving a completed step (issue #628)', async () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const writer = begin(f, mission.id, 'a');
      f.persistence.completeGraphStep(completion(mission.id, 'a', writer));
      const reader = begin(f, mission.id, 'b');
      f.persistence.interruptGraphStep({
        missionId: mission.id,
        stepKey: 'b',
        generation: 1,
        reservationId: reader.reservation.id,
        attemptId: reader.attempt.id,
        outcome: 'failed',
        reason: 'fixture interruption before Team stop',
        confirmation: { kind: 'unconfirmed' },
        now,
      });
      const coordinator = new TeamCoordinator(f.persistence, new DeterministicTeamWorkerRuntime());
      try {
        expect(f.persistence.getTeamExecution(writer.execution.id).state).toBe('completed');
        expect(f.persistence.getTeamExecution(reader.execution.id).state).toBe('waiting_resume');
        const detail = await coordinator.stopAll(f.task.id);
        expect(detail.team.state).toBe('completed');
        expect(f.persistence.getTeamExecution(writer.execution.id).state).toBe('completed');
        expect(f.persistence.getTeamExecution(reader.execution.id).state).toBe('canceled');
        expect(f.persistence.getTeamMission(mission.id).state).toBe('canceled');
        expect(
          f.persistence
            .listGraphResourceReservations(mission.id)
            .every(({ state }) => state === 'released'),
        ).toBe(true);
      } finally {
        f.persistence.close();
      }
    });

    it('does not finish a Team or Graph Mission while a stopped Worker may still be running (issue #628)', async () => {
      const g = await unconfirmedExitGraph();
      const missionStateBeforeStop = g.f.persistence.getTeamMission(g.mission.id).state;
      try {
        await expect(g.coordinator.stopAll(g.f.task.id)).rejects.toThrow(
          'Graph Worker stop is unconfirmed',
        );
        expect(g.f.persistence.getTeam(g.mission.teamId).state).toBe('active');
        expect(g.f.persistence.getTeamMission(g.mission.id).state).toBe(missionStateBeforeStop);
        expect(g.f.persistence.getTeamExecution(g.executionId).state).toBe('waiting_resume');
        expect(g.reservations()).toEqual(['quarantined']);
      } finally {
        await g.close();
      }
    });

    it('does not record a Graph Worker as stopped when another Worker stop also failed', async () => {
      const g = await unconfirmedExitGraph();
      try {
        const hire = (role: string) =>
          g.coordinator.hireWorker({
            taskId: g.f.task.id,
            role,
            objective: role,
            contextInheritancePolicy: 'none',
            writeCapable: false,
          });
        const failing = await hire('failing');
        const idle = await hire('idle');
        g.stop.mockImplementation(async (agentId: string) => {
          if (agentId === failing.id) throw new Error('CLIの停止を確認できませんでした。');
        });
        await expect(g.coordinator.stopAll(g.f.task.id)).rejects.toMatchObject({
          message: expect.stringContaining('Graph Worker stop is unconfirmed'),
          errors: [
            expect.objectContaining({ message: 'CLIの停止を確認できませんでした。' }),
            expect.objectContaining({ message: 'Graph Worker stop is unconfirmed' }),
          ],
        });
        const state = (id: string) =>
          g.f.persistence.getTeamSnapshot(g.mission.teamId).agents.find((agent) => agent.id === id)
            ?.state;
        const graphWorkerId = g.f.persistence.getTeamExecution(g.executionId).assigneeAgentId;
        expect(g.f.persistence.getTeamExecution(g.executionId).state).toBe('waiting_resume');
        expect(state(graphWorkerId)).not.toBe('stopped');
        expect(state(failing.id)).not.toBe('stopped');
        expect(state(idle.id)).toBe('stopped');
      } finally {
        await g.close();
      }
    });

    it('does not finish a Team while a Graph integration hold still owns resources (issue #628)', async () => {
      const { f, a, run } = await sealedWriteFixture();
      const hold = f.persistence.holdGraphIntegration({
        ...completion(a.mission.id, 'a', run),
        reason: 'Waiting integration',
      });
      f.persistence.prepareGraphIntegrationResume(hold.reservationId, now);
      f.persistence.transitionTeamExecution({ executionId: run.execution.id, to: 'canceled', now });
      const coordinator = new TeamCoordinator(f.persistence, new DeterministicTeamWorkerRuntime());
      try {
        await expect(coordinator.stopAll(f.task.id)).rejects.toThrow(
          'Graph resources remain active',
        );
        expect(f.persistence.getTeam(a.mission.teamId).state).toBe('active');
        expect(f.persistence.getTeamMission(a.mission.id).state).toBe('running');
        expect(f.persistence.getGraphIntegrationHold(hold.reservationId)?.integrationActive).toBe(
          true,
        );
        expect(f.persistence.listGraphResourceReservations(a.mission.id)[0]?.state).toBe('active');
      } finally {
        f.persistence.close();
      }
    });

    it('does not let a terminal Mission with quarantined history block stopping a later Mission (issue #628)', async () => {
      const f = fixture();
      const previous = f.persistence.createGraphTeamMission(f.input);
      const run = begin(f, previous.id, 'a');
      f.persistence.interruptGraphStep({
        missionId: previous.id,
        stepKey: 'a',
        generation: 1,
        reservationId: run.reservation.id,
        attemptId: run.attempt.id,
        outcome: 'failed',
        reason: 'historical unconfirmed stop',
        confirmation: { kind: 'unconfirmed' },
        now,
      });
      f.persistence.cancelQueuedTeamExecution(run.execution.id, now);
      f.persistence.cancelQueuedTeamExecution(previous.steps[1]!.executionId, now);
      f.persistence.transitionTeamMission(previous.id, 'failed', now);
      const current = nextGraphMission(f);
      const coordinator = new TeamCoordinator(f.persistence, new DeterministicTeamWorkerRuntime());
      try {
        expect(f.persistence.listGraphResourceReservations(previous.id)[0]?.state).toBe(
          'quarantined',
        );
        const detail = await coordinator.stopAll(f.task.id);
        expect(detail.team.state).toBe('completed');
        expect(f.persistence.getTeamMission(previous.id).state).toBe('failed');
        expect(f.persistence.getTeamMission(current.id).state).toBe('canceled');
        expect(f.persistence.listGraphResourceReservations(previous.id)[0]?.state).toBe(
          'quarantined',
        );
      } finally {
        f.persistence.close();
      }
    });

    it('settles a safe Mission even when another Mission cannot confirm Worker stop (issue #628)', async () => {
      const f = fixture();
      const safe = f.persistence.createGraphTeamMission(f.input);
      for (const step of safe.steps) f.persistence.cancelQueuedTeamExecution(step.executionId, now);
      const blocked = nextGraphMission(f);
      const run = begin(f, blocked.id, 'a');
      f.persistence.interruptGraphStep({
        missionId: blocked.id,
        stepKey: 'a',
        generation: 1,
        reservationId: run.reservation.id,
        attemptId: run.attempt.id,
        outcome: 'failed',
        reason: 'second Mission stop unconfirmed',
        confirmation: { kind: 'unconfirmed' },
        now,
      });
      class UnsettledRuntime extends DeterministicTeamWorkerRuntime {
        hasUnsettledTurn(_agentId: string, executionId: string) {
          return executionId === run.execution.id;
        }
      }
      const coordinator = new TeamCoordinator(f.persistence, new UnsettledRuntime());
      try {
        expect(f.persistence.getTeamMission(safe.id).state).toBe('queued');
        await expect(coordinator.stopAll(f.task.id)).rejects.toThrow(
          'Graph Worker stop is unconfirmed',
        );
        expect(f.persistence.getTeamMission(safe.id).state).toBe('canceled');
        expect(f.persistence.getTeamMission(blocked.id).state).not.toBe('canceled');
        expect(f.persistence.getTeam(blocked.teamId).state).toBe('active');
      } finally {
        f.persistence.close();
      }
    });

    it('rejects stale interruption ownership and rolls back every row when release fails', () => {
      const f = fixture();
      const mission = resourceMission(f);
      const a = begin(f, mission.id, 'a');
      const input = {
        missionId: mission.id,
        stepKey: 'a',
        generation: 1,
        reservationId: a.reservation.id,
        attemptId: a.attempt.id,
        outcome: 'canceled' as const,
        reason: 'user_canceled',
        now,
        confirmation: { kind: 'attempt-stopped' as const, attemptId: a.attempt.id },
      };
      expect(() => f.persistence.interruptGraphStep({ ...input, generation: 2 })).toThrow(
        'generation mismatch',
      );
      expect(() =>
        f.persistence.interruptGraphStep({
          ...input,
          confirmation: { kind: 'attempt-stopped', attemptId: randomUUID() },
        }),
      ).toThrow('Invalid graph interruption');
      expect(() =>
        f.persistence.interruptGraphStep({ ...input, reservationId: randomUUID() }),
      ).toThrow('owner mismatch');
      const db = new Database(f.path);
      db.exec(
        "CREATE TRIGGER fail_graph_release BEFORE UPDATE OF state ON team_graph_resource_reservations WHEN NEW.state='released' BEGIN SELECT RAISE(ABORT,'simulated release failure'); END;",
      );
      expect(() => f.persistence.interruptGraphStep(input)).toThrow('simulated release failure');
      expect(f.persistence.getTeamExecution(a.execution.id).state).toBe('running');
      expect(f.persistence.getTeamAttempt(a.attempt.id).state).toBe('running');
      expect(f.persistence.getTeamTask(a.dispatch.teamTaskId).status).toBe('running');
      expect(f.persistence.listGraphResourceReservations(mission.id)[0]?.state).toBe('active');
      db.exec('DROP TRIGGER fail_graph_release');
      db.close();
      expect(f.persistence.interruptGraphStep(input).state).toBe('released');
      expect(f.persistence.getTeamAttempt(a.attempt.id).state).toBe('canceled');
      expect(f.persistence.getTeamExecution(mission.steps[1]!.executionId).state).toBe('assigned');
      expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
      f.persistence.close();
    });

    it('holds an unconfirmed pre-dispatch Attempt without making a checkpoint', () => {
      const f = fixture();
      const mission = resourceMission(f);
      const reservation = reserve(f, mission.id);
      const run = f.persistence.beginGraphAttempt({
        missionId: mission.id,
        stepKey: 'a',
        generation: 1,
        reservationId: reservation.id,
        now,
      });
      expect(
        f.persistence.interruptGraphStep({
          missionId: mission.id,
          stepKey: 'a',
          generation: 1,
          reservationId: reservation.id,
          attemptId: run.attempt.id,
          outcome: 'failed',
          reason: 'runtime_start_unconfirmed',
          confirmation: { kind: 'unconfirmed' },
          now,
        }).state,
      ).toBe('quarantined');
      expect(f.persistence.getTeamAttempt(run.attempt.id).state).toBe('canceled');
      expect(f.persistence.getTeamMission(mission.id).steps[0]?.checkpoint).toBeNull();
      expect(
        f.persistence.acquireGraphResources({
          missionId: mission.id,
          stepKey: 'a',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'owner-active' });
      expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
      f.persistence.close();
    });

    it('starts independent A/B and confirms the join C only after both complete, without seeded execution rows', () => {
      const f = fixture(undefined, false, ['a', 'b', 'c']);
      const plan = structuredClone(f.plan);
      plan.steps[1]!.dependsOn = [];
      plan.steps[2]!.dependsOn = ['a', 'b'];
      const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
      f.persistence.saveGraphDocument(document, 1);
      const mission = f.persistence.createGraphTeamMission({
        ...f.input,
        renderRevision: document.renderRevision,
        semanticRevision: document.semanticRevision,
        semanticDigest: document.semanticDigest,
      });
      const a = begin(f, mission.id, 'a');
      const b = begin(f, mission.id, 'b');
      expect(
        f.persistence.listTeamExecutions(f.team.id).filter((row) => row.state === 'running'),
      ).toHaveLength(2);
      expect(
        f.persistence.acquireGraphResources({
          missionId: mission.id,
          stepKey: 'c',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'dependencies' });
      expect(f.persistence.completeGraphStep(completion(mission.id, 'a', a))).toMatchObject({
        mission: { state: 'running' },
        dependencyReadyStepKeys: [],
      });
      expect(f.persistence.completeGraphStep(completion(mission.id, 'b', b))).toMatchObject({
        mission: { state: 'running' },
        dependencyReadyStepKeys: ['c'],
      });
      const c = begin(f, mission.id, 'c');
      expect(f.persistence.completeGraphStep(completion(mission.id, 'c', c))).toMatchObject({
        mission: { state: 'completed' },
        dependencyReadyStepKeys: [],
      });
      expect(
        f.persistence
          .listGraphResourceReservations(mission.id)
          .every((row) => row.state === 'released'),
      ).toBe(true);
      expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
      expect(() => f.persistence.completeGraphStep(completion(mission.id, 'c', c))).toThrow(
        'owner mismatch',
      );
      f.persistence.close();
    });

    it('rolls back Attempt creation and completion as whole transactions', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const reserved = reserve(f, mission.id);
      const db = new Database(f.path);
      db.exec(
        "CREATE TRIGGER fail_graph_attempt BEFORE INSERT ON team_attempts BEGIN SELECT RAISE(ABORT,'attempt insert failed'); END;",
      );
      expect(() =>
        f.persistence.beginGraphAttempt({
          missionId: mission.id,
          stepKey: 'a',
          generation: 1,
          reservationId: reserved.id,
          now,
        }),
      ).toThrow('attempt insert failed');
      expect(f.persistence.getTeamMission(mission.id).state).toBe('queued');
      expect(f.persistence.getTeamExecution(reserved.executionId).state).toBe('assigned');
      expect(f.persistence.listTeamAttempts(reserved.executionId)).toEqual([]);
      db.exec('DROP TRIGGER fail_graph_attempt;');
      const a = begin(f, mission.id, 'a');
      const input = completion(mission.id, 'a', a);
      expect(() => f.persistence.completeGraphStep({ ...input, generation: 2 })).toThrow(
        'generation mismatch',
      );
      expect(() =>
        f.persistence.completeGraphStep({
          ...input,
          confirmation: { kind: 'attempt-stopped', attemptId: randomUUID() },
        }),
      ).toThrow('acknowledgement mismatch');
      expect(() =>
        f.persistence.completeGraphStep({ ...input, agentId: f.workers[1]!.id }),
      ).toThrow('dispatch mismatch');
      expect(() => f.persistence.completeGraphStep({ ...input, doneEvidence: [] })).toThrow(
        'evidence',
      );
      db.exec(
        "CREATE TRIGGER fail_graph_checkpoint BEFORE UPDATE OF checkpoint_generation ON team_graph_mission_steps BEGIN SELECT RAISE(ABORT,'checkpoint failed'); END;",
      );
      expect(() => f.persistence.completeGraphStep(input)).toThrow('checkpoint failed');
      expect(f.persistence.getTeamExecution(a.execution.id).state).toBe('running');
      expect(f.persistence.getTeamAttempt(a.attempt.id).state).toBe('running');
      expect(f.persistence.listGraphResourceReservations(mission.id)[0]?.state).toBe('active');
      expect(db.prepare('SELECT COUNT(*) AS count FROM team_reports').get()).toEqual({ count: 0 });
      db.exec('DROP TRIGGER fail_graph_checkpoint;');
      db.close();
      expect(f.persistence.completeGraphStep(input).dependencyReadyStepKeys).toEqual(['b']);
      f.persistence.close();
    });

    it('quarantines a crash before runtime acceptance and resumes with a new Attempt only after release', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const held = reserve(f, mission.id);
      const first = f.persistence.beginGraphAttempt({
        missionId: mission.id,
        stepKey: 'a',
        generation: 1,
        reservationId: held.id,
        now,
      });
      const oldTask = f.persistence.getTeamExecutionDispatch(first.execution.id).teamTaskId;
      f.persistence.close();
      const restored = new SqlitePersistenceClient(f.path);
      restored.recoverInterruptedTeamExecutions('2026-09-11T00:01:00.000Z');
      expect(restored.getTeamExecution(first.execution.id).state).toBe('waiting_resume');
      expect(restored.getTeamAttempt(first.attempt.id).state).toBe('canceled');
      expect(restored.listGraphResourceReservations(mission.id)[0]?.state).toBe('quarantined');
      expect(restored.getTeamTask(oldTask).status).toBe('canceled');
      expect(() =>
        restored.beginGraphAttempt({
          missionId: mission.id,
          stepKey: 'a',
          generation: 1,
          reservationId: held.id,
          reason: 'manual_resume',
          now,
        }),
      ).toThrow('reservation mismatch');
      restored.releaseGraphResources({
        reservationId: held.id,
        executionId: first.execution.id,
        generation: 1,
        confirmation: { kind: 'attempt-stopped', attemptId: first.attempt.id },
        now,
      });
      const acquired = restored.acquireGraphResources({
        missionId: mission.id,
        stepKey: 'a',
        expectedGeneration: 1,
        now,
      });
      if (!acquired.acquired) throw new Error('Expected reacquisition');
      const resumed = restored.beginGraphAttempt({
        missionId: mission.id,
        stepKey: 'a',
        generation: 1,
        reservationId: acquired.reservation.id,
        reason: 'manual_resume',
        now,
      });
      expect(resumed.attempt).toMatchObject({ ordinal: 2, startReason: 'manual_resume' });
      expect(resumed.attempt.id).not.toBe(first.attempt.id);
      expect(restored.getTeamExecutionDispatch(resumed.execution.id).teamTaskId).not.toBe(oldTask);
      expect(restored.checkTeamIntegrity().inconsistencies).toEqual([]);
      restored.close();
    });
    it('does not accept a never-dispatched release while an unbound Attempt is still awaiting verification', () => {
      const f = fixture();
      const mission = resourceMission(f);
      const held = reserve(f, mission.id);
      const db = new Database(f.path);
      db.prepare("UPDATE team_executions SET state='running' WHERE id=?").run(held.executionId);
      db.close();
      const attempt = f.persistence.createTeamAttempt(held.executionId, now);
      f.persistence.transitionTeamAttempt({
        attemptId: attempt.id,
        to: 'waiting_verification',
        now,
      });
      f.persistence.transitionTeamExecution({
        executionId: held.executionId,
        to: 'waiting_resume',
        now,
      });
      const release = {
        reservationId: held.id,
        executionId: held.executionId,
        generation: 1,
        confirmation: { kind: 'not-dispatched' as const },
        now,
      };
      expect(() => f.persistence.releaseGraphResources(release)).toThrow('acknowledgement');
      f.persistence.transitionTeamAttempt({
        attemptId: attempt.id,
        to: 'canceled',
        now,
        terminalReason: 'preflight_canceled',
      });
      expect(f.persistence.releaseGraphResources(release)).toBe(true);
      f.persistence.close();
    });
    it('does not unlock dependents of a write step before repository integration is confirmed', async () => {
      const f = fixture(undefined, true);
      const workspace = join(dirname(f.path), 'workspace');
      mkdirSync(workspace);
      const binding = await workspaceMutationBinding(workspace);
      f.persistence.setWorkspaceBinding(f.task.id, {
        path: binding.canonicalPath,
        workspaceKey: binding.workspaceKey,
        rootIdentityDigest: binding.rootIdentityDigest,
      });
      const context = graphMissionContextFor(f.persistence, f.task.id);
      const plan = structuredClone(f.plan);
      plan.steps[0]!.access = 'workspace-write';
      plan.steps[0]!.writeClaims = [
        { rootId: context.workspace.primaryRootId!, path: null, semanticKeys: [] },
      ];
      const document = nextGraphDocument(f.task.id, f.diagram, f.document, [], [], plan);
      f.persistence.saveGraphDocument(document, 1);
      const review = await reviewGraphMission(
        { taskId: f.task.id, instanceId: randomUUID(), renderRevision: document.renderRevision },
        document,
        () => graphMissionContextFor(f.persistence, f.task.id),
      );
      if (!review.writeFootprints) throw new Error('Expected prepared writes');
      const mission = f.persistence.createGraphTeamMission({
        ...f.input,
        renderRevision: document.renderRevision,
        semanticRevision: document.semanticRevision,
        semanticDigest: document.semanticDigest,
        workspaceDigest: context.workspace.digest,
        contextDigest: graphMissionContextDigest(
          context,
          new Set(f.workers.map((worker) => worker.id)),
        ),
      });
      const run = begin(f, mission.id, 'a', review.writeFootprints);
      const held = run.reservation;
      const attempt = run.attempt;
      expect(() => f.persistence.completeGraphStep(completion(mission.id, 'a', run))).toThrow(
        'integration is not confirmed',
      );
      const db = new Database(f.path);
      f.persistence.transitionTeamAttempt({ attemptId: attempt.id, to: 'completed', now });
      const checkpoint = JSON.stringify({
        summary: 'not integrated',
        changedFiles: [],
        gitHead: null,
        workspaceDigest: context.workspace.digest,
        recordedAt: now,
      });
      db.prepare("UPDATE team_executions SET state='completed' WHERE id=?").run(held.executionId);
      db.prepare(
        'UPDATE team_mission_steps SET checkpoint_json=?,checkpoint_digest=? WHERE execution_id=?',
      ).run(checkpoint, createHash('sha256').update(checkpoint).digest('hex'), held.executionId);
      db.prepare(
        'UPDATE team_graph_mission_steps SET checkpoint_generation=generation,checkpoint_attempt_id=? WHERE execution_id=?',
      ).run(attempt.id, held.executionId);
      db.close();
      expect(() =>
        f.persistence.releaseGraphResources({
          reservationId: held.id,
          executionId: held.executionId,
          generation: 1,
          confirmation: { kind: 'attempt-stopped', attemptId: attempt.id },
          now,
        }),
      ).toThrow('integration is not confirmed');
      expect(
        f.persistence.acquireGraphResources({
          missionId: mission.id,
          stepKey: 'b',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'dependencies' });
      f.persistence.close();
    });
    it('rolls back partial lease acquisition and release failures', () => {
      const f = fixture();
      const mission = resourceMission(f);
      const db = new Database(f.path);
      db.exec(
        "CREATE TRIGGER fail_resource_acquire BEFORE INSERT ON team_graph_resource_leases WHEN NEW.scope='worker' BEGIN SELECT RAISE(ABORT,'lease insert failed'); END;",
      );
      expect(() => reserve(f, mission.id)).toThrow('lease insert failed');
      expect(f.persistence.listGraphResourceReservations(mission.id)).toEqual([]);
      expect(db.prepare('SELECT COUNT(*) AS count FROM team_graph_resource_leases').get()).toEqual({
        count: 0,
      });
      db.exec('DROP TRIGGER fail_resource_acquire;');
      const held = reserve(f, mission.id);
      db.exec(
        "CREATE TRIGGER fail_resource_release BEFORE DELETE ON team_graph_resource_leases WHEN OLD.scope='worker' BEGIN SELECT RAISE(ABORT,'lease delete failed'); END;",
      );
      const release = {
        reservationId: held.id,
        executionId: held.executionId,
        generation: 1,
        confirmation: { kind: 'not-dispatched' as const },
        now,
      };
      expect(() => f.persistence.releaseGraphResources(release)).toThrow('lease delete failed');
      expect(f.persistence.listGraphResourceReservations(mission.id)[0]).toMatchObject({
        state: 'reserved',
        resources: held.resources,
      });
      db.exec('DROP TRIGGER fail_resource_release;');
      db.close();
      f.persistence.releaseGraphResources(release);
      f.persistence.close();
    });

    it('requires a current checkpoint generation and rechecks dependencies before Attempt binding', () => {
      graphBridgeBodyMarker('checkpoint-generation', 'entry');
      const f = fixture();
      const mission = resourceMission(f);
      const predecessor = mission.steps[0]!.executionId;
      const previousLease = reserve(f, mission.id);
      const checkpoint = JSON.stringify({
        summary: 'verified',
        changedFiles: [],
        gitHead: null,
        workspaceDigest: null,
        recordedAt: now,
      });
      const db = new Database(f.path);
      db.prepare("UPDATE team_executions SET state='running' WHERE id=?").run(predecessor);
      const previousAttempt = f.persistence.createTeamAttempt(predecessor, now);
      f.persistence.bindGraphResourcesToAttempt({
        reservationId: previousLease.id,
        executionId: predecessor,
        generation: 1,
        attemptId: previousAttempt.id,
      });
      f.persistence.transitionTeamAttempt({ attemptId: previousAttempt.id, to: 'running', now });
      f.persistence.transitionTeamAttempt({ attemptId: previousAttempt.id, to: 'completed', now });
      db.prepare("UPDATE team_executions SET state='completed' WHERE id=?").run(predecessor);
      db.prepare(
        'UPDATE team_mission_steps SET checkpoint_json=?,checkpoint_digest=? WHERE execution_id=?',
      ).run(checkpoint, createHash('sha256').update(checkpoint).digest('hex'), predecessor);
      expect(
        f.persistence.acquireGraphResources({
          missionId: mission.id,
          stepKey: 'b',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'dependencies' });
      db.prepare(
        'UPDATE team_graph_mission_steps SET checkpoint_generation=generation, checkpoint_attempt_id=? WHERE execution_id=?',
      ).run(previousAttempt.id, predecessor);
      expect(
        f.persistence.acquireGraphResources({
          missionId: mission.id,
          stepKey: 'b',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'dependencies' });
      f.persistence.releaseGraphResources({
        reservationId: previousLease.id,
        executionId: predecessor,
        generation: 1,
        confirmation: { kind: 'attempt-stopped', attemptId: previousAttempt.id },
        now,
      });
      const held = reserve(f, mission.id, 'b');
      db.prepare(
        'UPDATE team_graph_mission_steps SET generation=generation+1 WHERE execution_id=?',
      ).run(predecessor);
      expect(
        f.persistence.acquireGraphResources({
          missionId: mission.id,
          stepKey: 'b',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'dependencies' });
      db.prepare("UPDATE team_executions SET state='running' WHERE id=?").run(held.executionId);
      db.close();
      const attempt = f.persistence.createTeamAttempt(held.executionId, now);
      expect(() =>
        f.persistence.bindGraphResourcesToAttempt({
          reservationId: held.id,
          executionId: held.executionId,
          generation: 1,
          attemptId: attempt.id,
        }),
      ).toThrow('admission changed');
      f.persistence.transitionTeamAttempt({
        attemptId: attempt.id,
        to: 'canceled',
        now,
        terminalReason: 'preflight_canceled',
      });
      f.persistence.transitionTeamExecution({
        executionId: held.executionId,
        to: 'waiting_resume',
        now,
      });
      f.persistence.releaseGraphResources({
        reservationId: held.id,
        executionId: held.executionId,
        generation: 1,
        confirmation: { kind: 'not-dispatched' },
        now,
      });
      f.persistence.close();
      graphBridgeBodyMarker('checkpoint-generation', 'return');
    });
    it('arbitrates resources across Teams atomically and keeps dependency waiters unreserved', () => {
      const first = fixture();
      const second = fixture(first);
      const a = resourceMission(first);
      const b = resourceMission(second);
      const held = reserve(first, a.id);
      expect(held.resources.map((resource) => resource.scope).sort()).toEqual([
        'machine',
        'worker',
      ]);
      expect(
        first.persistence.acquireGraphResources({
          missionId: b.id,
          stepKey: 'a',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'resources' });
      expect(first.persistence.listGraphResourceReservations(b.id)).toEqual([]);
      expect(
        first.persistence.acquireGraphResources({
          missionId: a.id,
          stepKey: 'b',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'dependencies', blockedKeys: ['a'] });
      expect(first.persistence.listGraphResourceReservations(a.id)).toHaveLength(1);
      const release = {
        reservationId: held.id,
        executionId: held.executionId,
        generation: held.generation,
        confirmation: { kind: 'not-dispatched' as const },
        now,
      };
      expect(first.persistence.releaseGraphResources(release)).toBe(true);
      const next = reserve(second, b.id);
      expect(next.id).not.toBe(held.id);
      expect(first.persistence.releaseGraphResources(release)).toBe(false);
      expect(second.persistence.listGraphResourceReservations(b.id)[0]?.state).toBe('reserved');
      second.persistence.releaseGraphResources({
        ...release,
        reservationId: next.id,
        executionId: next.executionId,
      });
      first.persistence.close();
    });

    it('quarantines reservations on restart and prevents deletion until explicit release', () => {
      graphBridgeBodyMarker('restart-quarantine', 'entry');
      const f = fixture();
      const mission = resourceMission(f);
      const held = reserve(f, mission.id);
      f.persistence.close();
      const restored = new SqlitePersistenceClient(f.path);
      restored.recoverInterruptedTeamExecutions('2099-01-01T00:00:00.000Z');
      expect(restored.listGraphResourceReservations(mission.id)[0]?.state).toBe('quarantined');
      expect(
        restored.acquireGraphResources({
          missionId: mission.id,
          stepKey: 'a',
          expectedGeneration: 1,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'owner-active' });
      const db = new Database(f.path);
      db.pragma('foreign_keys = ON');
      expect(() =>
        db.prepare('DELETE FROM team_graph_resource_reservations WHERE id=?').run(held.id),
      ).toThrow('not released');
      expect(() =>
        db.prepare('DELETE FROM team_graph_resource_leases WHERE reservation_id=?').run(held.id),
      ).toThrow('not released');
      expect(() => db.prepare('DELETE FROM team_missions WHERE id=?').run(mission.id)).toThrow(
        'not released',
      );
      db.close();
      expect(() =>
        restored.releaseGraphResources({
          reservationId: held.id,
          executionId: held.executionId,
          generation: 2,
          confirmation: { kind: 'not-dispatched' },
          now,
        }),
      ).toThrow('owner mismatch');
      restored.releaseGraphResources({
        reservationId: held.id,
        executionId: held.executionId,
        generation: 1,
        confirmation: { kind: 'not-dispatched' },
        now,
      });
      expect(restored.listGraphResourceReservations(mission.id)[0]?.state).toBe('released');
      restored.close();
      graphBridgeBodyMarker('restart-quarantine', 'return');
    });

    it('binds an Attempt before dispatch and refuses premature or stale generation releases', () => {
      const f = fixture();
      const mission = resourceMission(f);
      const held = reserve(f, mission.id);
      const db = new Database(f.path);
      db.prepare("UPDATE team_executions SET state='running' WHERE id=?").run(held.executionId);
      db.prepare("UPDATE team_missions SET state='running' WHERE id=?").run(mission.id);
      db.close();
      const attempt = f.persistence.createTeamAttempt(held.executionId, now);
      f.persistence.bindGraphResourcesToAttempt({
        reservationId: held.id,
        executionId: held.executionId,
        generation: 1,
        attemptId: attempt.id,
      });
      expect(() =>
        f.persistence.releaseGraphResources({
          reservationId: held.id,
          executionId: held.executionId,
          generation: 1,
          confirmation: { kind: 'not-dispatched' },
          now,
        }),
      ).toThrow('acknowledgement');
      expect(() =>
        f.persistence.releaseGraphResources({
          reservationId: held.id,
          executionId: held.executionId,
          generation: 1,
          confirmation: { kind: 'attempt-stopped', attemptId: attempt.id },
          now,
        }),
      ).toThrow('not stopped');
      f.persistence.transitionTeamAttempt({ attemptId: attempt.id, to: 'running', now });
      f.persistence.recoverInterruptedTeamExecutions(now);
      const update = new Database(f.path);
      update
        .prepare('UPDATE team_graph_mission_steps SET generation=2 WHERE execution_id=?')
        .run(held.executionId);
      update.close();
      expect(
        f.persistence.acquireGraphResources({
          missionId: mission.id,
          stepKey: 'a',
          expectedGeneration: 2,
          now,
        }),
      ).toMatchObject({ acquired: false, reason: 'owner-active' });
      const release = {
        reservationId: held.id,
        executionId: held.executionId,
        generation: 1,
        confirmation: { kind: 'attempt-stopped' as const, attemptId: attempt.id },
        now,
      };
      f.persistence.releaseGraphResources(release);
      const next = reserve(f, mission.id, 'a', 2);
      expect(next.id).not.toBe(held.id);
      expect(f.persistence.releaseGraphResources(release)).toBe(false);
      expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
      f.persistence.releaseGraphResources({
        reservationId: next.id,
        executionId: next.executionId,
        generation: 2,
        confirmation: { kind: 'not-dispatched' },
        now,
      });
      f.persistence.close();
    });
    it('retains interrupted graph work for graph-aware recovery instead of automatically queueing it', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const executionId = mission.steps[0]!.executionId;
      // Seed an interrupted graph run; the graph-aware dispatcher is a later implementation slice.
      const db = new Database(f.path);
      db.prepare("UPDATE team_missions SET state='running' WHERE id=?").run(mission.id);
      db.prepare(
        "UPDATE team_executions SET state='running', queued_at=?, started_at=? WHERE id=?",
      ).run(now, now, executionId);
      db.close();
      const attempt = f.persistence.createTeamAttempt(executionId, now);
      f.persistence.transitionTeamAttempt({ attemptId: attempt.id, to: 'running', now });
      f.persistence.transitionTeamTask(
        f.persistence.getTeamExecutionDispatch(executionId).teamTaskId,
        'running',
        now,
      );
      f.persistence.close();
      const restored = new SqlitePersistenceClient(f.path);
      restored.recoverInterruptedTeamExecutions('2026-09-11T00:01:00.000Z');
      expect(restored.getTeamExecution(executionId).state).toBe('waiting_resume');
      expect(restored.getTeamMission(mission.id).state).toBe('waiting_resume');
      expect(restored.getTeamAttempt(attempt.id).state).toBe('interrupted');
      expect(restored.getGraphTeamMission(mission.id)?.steps[0]?.generation).toBe(1);
      expect(restored.checkTeamIntegrity().inconsistencies).toEqual([]);
      restored.close();
    });
    it('atomically commits the agreement and existing Mission/Execution rows, then restores them', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      expect(mission).toMatchObject({ mode: 'graph', state: 'queued' });
      expect(
        f.persistence.listTeamExecutions(f.team.id).map((execution) => execution.state),
      ).toEqual(['assigned', 'assigned']);
      const graph = f.persistence.getGraphTeamMission(mission.id)!;
      expect(graph).toMatchObject({
        graphId: f.document.id,
        semanticDigest: f.document.semanticDigest,
        contextDigest: f.input.contextDigest,
        consentId: f.input.consentId,
        plan: f.plan,
      });
      expect(graph.steps.map((step) => [step.key, step.generation])).toEqual([
        ['a', 1],
        ['b', 1],
      ]);
      expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
      expect(() => f.persistence.createGraphTeamMission(f.input)).toThrow();
      expect(f.persistence.listTeamMissions(f.team.id)).toHaveLength(1);
      f.persistence.close();
      const restored = new SqlitePersistenceClient(f.path);
      expect(restored.getGraphTeamMission(mission.id)).toEqual(graph);
      expect(restored.getTeamMission(mission.id).mode).toBe('graph');
      expect(restored.checkTeamIntegrity().inconsistencies).toEqual([]);
      restored.close();
    });
    it('accepts presentation-only revisions but rejects semantic/context mismatches without partial rows', () => {
      const f = fixture();
      const redraw = nextGraphDocument(
        f.task.id,
        { ...f.diagram, meta: { title: 'Review', animation: 'none' } },
        f.document,
        [],
        [],
        f.plan,
      );
      expect(redraw.semanticRevision).toBe(f.document.semanticRevision);
      f.persistence.saveGraphDocument(redraw, 1);
      for (const input of [
        { ...f.input, semanticDigest: 'f'.repeat(64) },
        { ...f.input, contextDigest: 'f'.repeat(64) },
        { ...f.input, policyEpoch: f.input.policyEpoch + 1 },
        { ...f.input, graphId: randomUUID() },
      ]) {
        expect(() => f.persistence.createGraphTeamMission(input)).toThrow();
        expect(f.persistence.listTeamMissions(f.team.id)).toEqual([]);
        expect(f.persistence.listTeamExecutions(f.team.id)).toEqual([]);
      }
      expect(f.persistence.createGraphTeamMission(f.input).mode).toBe('graph');
      f.persistence.close();
    });
    it('refuses legacy queue, resume, instruction and checkpoint paths for graph records', () => {
      const f = fixture();
      const mission = f.persistence.createGraphTeamMission(f.input);
      const executionId = mission.steps[0]!.executionId;
      expect(() =>
        f.persistence.transitionTeamExecution({
          executionId,
          to: 'queued',
          queueReason: 'global_concurrency',
          now,
        }),
      ).toThrow('graph admission');
      expect(() => f.persistence.transitionTeamMission(mission.id, 'running', now)).toThrow(
        'graph admission',
      );
      expect(() =>
        f.persistence.prepareTeamMissionResume({ missionId: mission.id, executionId, now }),
      ).toThrow('graph admission');
      expect(() =>
        f.persistence.reviseQueuedTeamExecution({
          executionId,
          createdByAgentId: f.team.leaderAgentId,
          instruction: 'Bypass',
          now,
        }),
      ).toThrow('agreement');
      expect(() =>
        f.persistence.recordTeamMissionCheckpoint({
          executionId,
          checkpoint: {
            summary: 'Fake',
            changedFiles: [],
            gitHead: null,
            workspaceDigest: null,
            recordedAt: now,
          },
          now,
        }),
      ).toThrow('graph admission');
      expect(f.persistence.getTeamExecution(executionId).state).toBe('assigned');
      f.persistence.close();
    });
    it('rolls back the whole graph commit if a graph-step insert fails after base rows are written', () => {
      const f = fixture();
      const db = new Database(f.path);
      db.exec(
        "CREATE TRIGGER reject_graph_step BEFORE INSERT ON team_graph_mission_steps WHEN NEW.step_key = 'b' BEGIN SELECT RAISE(ABORT, 'test graph failure'); END;",
      );
      db.close();
      expect(() => f.persistence.createGraphTeamMission(f.input)).toThrow('test graph failure');
      expect(f.persistence.listTeamMissions(f.team.id)).toEqual([]);
      expect(f.persistence.listTeamExecutions(f.team.id)).toEqual([]);
      expect(f.persistence.getTeamSnapshot(f.team.id).messages).toEqual([]);
      f.persistence.close();
      const check = new Database(f.path);
      expect(check.prepare('SELECT COUNT(*) AS count FROM team_graph_missions').get()).toEqual({
        count: 0,
      });
      check.close();
    });
    it('migrates v85 sequential Missions without changing their mode, and detects corrupt graph bindings', () => {
      const f = fixture();
      const legacy = f.persistence.createTeamMission({
        teamId: f.team.id,
        createdByAgentId: f.team.leaderAgentId,
        objective: f.plan.objective,
        doneCriteria: f.plan.doneCriteria,
        steps: f.plan.steps,
        now,
      });
      f.persistence.close();
      const old = new Database(f.path);
      old.exec(
        'DROP TABLE team_graph_pending_updates; DROP TABLE team_graph_agreement_history; DROP TABLE team_graph_resource_leases; DROP TABLE team_graph_resource_reservations; DROP TABLE team_graph_mission_steps; DROP TABLE team_graph_missions; ALTER TABLE team_missions DROP COLUMN mode; DELETE FROM schema_migrations WHERE version IN (86, 87, 88, 91);',
      );
      old.close();
      const migrated = new SqlitePersistenceClient(f.path);
      expect(migrated.getTeamMission(legacy.id).mode).toBe('sequential');
      expect(migrated.getGraphTeamMission(legacy.id)).toBeNull();
      const added = fixture({ persistence: migrated, path: f.path });
      const graphMission = migrated.createGraphTeamMission(added.input);
      expect(reserve(added, graphMission.id).writeFootprints).toEqual([]);
      expect(migrated.checkTeamIntegrity().inconsistencies).toEqual([]);
      migrated.close();
      const clean = fixture();
      const mission = clean.persistence.createGraphTeamMission(clean.input);
      clean.persistence.close();
      const corrupt = new Database(clean.path);
      corrupt
        .prepare(
          "UPDATE team_graph_mission_steps SET node_id='missing' WHERE mission_id=? AND step_key='a'",
        )
        .run(mission.id);
      corrupt.close();
      const reopened = new SqlitePersistenceClient(clean.path);
      expect(() => reopened.getGraphTeamMission(mission.id)).toThrow('binding mismatch');
      expect(() =>
        reopened.cancelQueuedTeamExecution(mission.steps[0]!.executionId, now),
      ).not.toThrow();
      expect(reopened.checkTeamIntegrity().inconsistencies).toContain(
        `graph_mission_snapshot:${mission.id}`,
      );
      reopened.close();
    });

    describe('last Graph integration resume after a post-completion failure (#662)', () => {
      it.each(['delete-hold', 'worker-done', 'team-winding-down', 'team-completed'])(
        'reconciles Workers and the Team when the resume is repeated after a failure at %s',
        async (stage) => {
          const { f, a, run, manager } = await sealedWriteFixture(true);
          f.persistence.holdGraphIntegration({
            ...completion(a.mission.id, 'a', run),
            reason: 'Integration requires retry',
          });
          const sibling = begin(f, a.mission.id, 'b');
          f.persistence.completeGraphStep(completion(a.mission.id, 'b', sibling));
          for (const worker of f.workers) {
            f.persistence.transitionWorkerState(worker.id, 'busy');
            f.persistence.transitionWorkerState(worker.id, 'waiting');
          }
          f.persistence.setWorkerCurrentActivity(
            run.execution.assigneeAgentId,
            'Integration requires retry',
            now,
          );
          const reservationId = f.persistence
            .listGraphResourceReservations(a.mission.id)
            .find((row) => row.executionId === run.execution.id)!.id;
          const runtime = new DeterministicTeamWorkerRuntime();
          const execute = vi.spyOn(runtime, 'execute');
          const diagnostics: string[] = [];
          const coordinator = new TeamCoordinator(
            f.persistence,
            runtime,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            manager,
            undefined,
            undefined,
            (event) => diagnostics.push(event.event),
          );
          const failure = new Error(`injected failure at ${stage}`);
          const spies: { mockRestore(): void }[] = [];
          if (stage === 'delete-hold')
            spies.push(
              vi.spyOn(f.persistence, 'deleteGraphIntegrationHold').mockImplementation(() => {
                throw failure;
              }),
            );
          const transitionWorker = f.persistence.transitionWorkerState.bind(f.persistence);
          const transitionTeam = f.persistence.transitionTeamState.bind(f.persistence);
          if (stage === 'worker-done')
            spies.push(
              vi
                .spyOn(f.persistence, 'transitionWorkerState')
                .mockImplementation((id, to, ...rest) => {
                  if (to === 'done') throw failure;
                  return transitionWorker(id, to, ...rest);
                }),
            );
          if (stage === 'team-winding-down' || stage === 'team-completed')
            spies.push(
              vi
                .spyOn(f.persistence, 'transitionTeamState')
                .mockImplementation((id, to, ...rest) => {
                  if (to === (stage === 'team-completed' ? 'completed' : 'winding_down'))
                    throw failure;
                  return transitionTeam(id, to, ...rest);
                }),
            );
          await expect(
            coordinator.resumeGraphIntegration(f.task.id, a.mission.id, 'a'),
          ).rejects.toThrow(failure.message);
          expect(f.persistence.listGraphResourceReservations(a.mission.id)[0]?.state).toBe(
            'released',
          );
          for (const spy of spies) spy.mockRestore();
          await coordinator.resumeGraphIntegration(f.task.id, a.mission.id, 'a');
          expect(f.persistence.getTeamMission(a.mission.id).state).toBe('completed');
          expect(
            f.persistence
              .getTeamSnapshot(f.team.id)
              .agents.filter(({ kind }) => kind === 'worker')
              .map(({ state }) => state),
          ).toEqual(f.workers.map(() => 'done'));
          expect(f.persistence.getTeamByTask(f.task.id)?.state).toBe('completed');
          expect(f.persistence.getGraphIntegrationHold(reservationId)).toBeNull();
          expect(coordinator.hasUnfinishedTeamWork(f.task.id)).toBe(false);
          expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
          expect(execute).not.toHaveBeenCalled();
          expect(diagnostics.filter((event) => event === 'team.completed')).toHaveLength(1);
          f.persistence.close();
        },
        gitScenarioTimeout,
      );

      it(
        'drops the hold of the newest reservation when an earlier one of the step was released',
        async () => {
          const { f, a, run, manager } = await sealedWriteFixture(true);
          const hold = f.persistence.holdGraphIntegration({
            ...completion(a.mission.id, 'a', run),
            reason: 'Integration requires retry',
          });
          // A step resumed after an interruption owns one row per owner: R1 released, then R2.
          const db = new Database(f.path);
          try {
            const columns = (
              db.prepare('PRAGMA table_info(team_graph_resource_reservations)').all() as {
                name: string;
              }[]
            ).map(({ name }) => name);
            const overrides: Record<string, string> = {
              id: "'earlier-released-reservation'",
              attempt_id: 'NULL',
              state: "'released'",
              created_at: "'2026-09-10T00:00:00.000Z'",
              released_at: "'2026-09-10T00:00:01.000Z'",
            };
            db.prepare(
              `INSERT INTO team_graph_resource_reservations(${columns.join(',')}) SELECT ${columns
                .map((name) => overrides[name] ?? name)
                .join(',')} FROM team_graph_resource_reservations WHERE id=?`,
            ).run(hold.reservationId);
          } finally {
            db.close();
          }
          for (const worker of f.workers) {
            f.persistence.transitionWorkerState(worker.id, 'busy');
            f.persistence.transitionWorkerState(worker.id, 'waiting');
          }
          const sibling = begin(f, a.mission.id, 'b');
          f.persistence.completeGraphStep(completion(a.mission.id, 'b', sibling));
          const runtime = new DeterministicTeamWorkerRuntime();
          const execute = vi.spyOn(runtime, 'execute');
          const diagnostics: string[] = [];
          const coordinator = new TeamCoordinator(
            f.persistence,
            runtime,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            manager,
            undefined,
            undefined,
            (event) => diagnostics.push(event.event),
          );
          const failure = new Error('injected hold delete failure');
          const spy = vi
            .spyOn(f.persistence, 'deleteGraphIntegrationHold')
            .mockImplementationOnce(() => {
              throw failure;
            });
          await expect(
            coordinator.resumeGraphIntegration(f.task.id, a.mission.id, 'a'),
          ).rejects.toThrow(failure.message);
          spy.mockRestore();
          expect(f.persistence.getGraphIntegrationHold(hold.reservationId)).not.toBeNull();
          await coordinator.resumeGraphIntegration(f.task.id, a.mission.id, 'a');
          expect(f.persistence.getGraphIntegrationHold(hold.reservationId)).toBeNull();
          expect(f.persistence.getTeamByTask(f.task.id)?.state).toBe('completed');
          expect(execute).not.toHaveBeenCalled();
          expect(diagnostics.filter((event) => event === 'team.completed')).toHaveLength(1);
          expect(f.persistence.checkTeamIntegrity().inconsistencies).toEqual([]);
          f.persistence.close();
        },
        gitScenarioTimeout,
      );
    });
  });
else
  describe('graph Mission persistence Electron ABI bridge', () => {
    it('retains bounded child and assertion metadata without private output', () => {
      const directory = mkdtempSync(join(tmpdir(), 'sc-graph-report-test-'));
      roots.push(directory);
      const reportFile = join(directory, 'report.json');
      writeFileSync(
        reportFile,
        JSON.stringify({
          numTotalTests: 122,
          numPassedTests: 121,
          numFailedTests: 1,
          failureMessages: ['PRIVATE_REPORT_FAILURE'],
        }),
      );
      const failure = graphBridgeFailure(
        {
          code: 1,
          killed: false,
          signal: null,
          message: 'PRIVATE_CHILD_MESSAGE [vitest-worker]: Timeout calling "onTaskUpdate"',
          stdout:
            ' \u001b[32m✓\u001b[39m src/main/graph-mission-persistence.test.ts > durable graph Mission definitions > PRIVATE_CASE 10ms\n \u001b[31m×\u001b[39m src/main/graph-mission-persistence.test.ts > durable graph Mission definitions > PRIVATE_FAILED_CASE 20ms\nPRIVATE_STDOUT',
          stderr: 'PRIVATE_STDERR',
        },
        reportFile,
      );
      expect(failure.message).toContain('"code":1');
      expect(failure.message).toContain('"rpcTimeout":true');
      expect(failure.message).toContain('"passed":1,"failed":1');
      expect(failure.message).toContain('"numFailedTests":1');
      expect(failure.message).toContain('lastCompletedCaseDigest');
      expect(failure.message).not.toContain('PRIVATE_');
      expect(failure.message).not.toContain(directory);
      expect(failure.cause).toBeUndefined();
      expect(Object.keys(failure)).toEqual([]);
    });

    it('reports progress of an unmarked case when the child report is missing', () => {
      const directory = mkdtempSync(join(tmpdir(), 'sc-graph-progress-test-'));
      roots.push(directory);
      const caseDigest = createHash('sha256').update('PRIVATE_UNMARKED_CASE').digest('hex');
      const slowestDigest = createHash('sha256').update('PRIVATE_SLOWEST_CASE').digest('hex');
      writeFileSync(
        join(directory, 'case-progress.json'),
        JSON.stringify({
          version: 2,
          started: 124,
          completed: 123,
          caseDigest,
          phase: 'running',
          caseStartedAtMs: Date.now() - 100,
          updatedAtMs: Date.now() - 100,
          caseDurationMs: 0,
          maxCaseDurationMs: 28_908,
          maxCaseDigest: slowestDigest,
          elapsedMs: 179_000,
        }),
      );
      const message = graphBridgeFailure(
        { code: 143, killed: true, stdout: 'PRIVATE_STDOUT', stderr: 'PRIVATE_STDERR' },
        join(directory, 'report.json'),
      ).message;
      expect(message).toContain('report=missing');
      expect(message).toContain('caseProgress=');
      expect(message).toContain('"started":124,"completed":123');
      expect(message).toContain(caseDigest);
      expect(message).toContain(`"maxCaseDurationMs":28908,"maxCaseDigest":"${slowestDigest}"`);
      expect(message).toContain('"phase":"running"');
      expect(message).toMatch(/caseAgeMs=\d+/u);
      expect(message).not.toContain('PRIVATE_');
      expect(message).not.toContain(directory);
    });

    it.each([
      [
        'requires a current checkpoint generation and rechecks dependencies before Attempt binding',
        'checkpoint-generation',
      ],
      [
        'quarantines reservations on restart and prevents deletion until explicit release',
        'restart-quarantine',
      ],
    ] as const)(
      'reports only the fixed entry/return bools of active case "%s"',
      (after, target) => {
        const directory = mkdtempSync(join(tmpdir(), 'sc-graph-marker-test-'));
        roots.push(directory);
        const reportFile = join(directory, 'report.json');
        const progressFile = join(directory, 'case-progress.json');
        writeFileSync(
          progressFile,
          JSON.stringify({
            version: 2,
            started: 1,
            completed: 0,
            caseDigest: createHash('sha256').update(after).digest('hex'),
            phase: 'running',
            caseStartedAtMs: Date.now() - 100,
            updatedAtMs: Date.now(),
            caseDurationMs: 1,
            maxCaseDurationMs: 1,
            maxCaseDigest: 'a'.repeat(64),
            elapsedMs: 100,
          }),
        );
        const stdout = ` \u001b[32m✓\u001b[39m src/main/graph-mission-persistence.test.ts > durable graph Mission definitions > ${after} 10ms`;
        const summary = (): string => graphBridgeFailure({ code: 143, stdout }, reportFile).message;
        const marker = (bools: [boolean, boolean]): string =>
          `firstUnfinishedBody={"target":"${target}","entry":${bools[0]},"return":${bools[1]}}`;
        expect(summary()).toContain(marker([false, false]));
        // Private bytes in marker files and unrelated files in the directory are never read.
        writeFileSync(join(directory, `${target}.entry`), 'PRIVATE_MARKER_BYTES');
        writeFileSync(join(directory, 'PRIVATE_EXTRA_FILE'), 'PRIVATE_EXTRA_BYTES');
        expect(summary()).toContain(marker([true, false]));
        writeFileSync(join(directory, `${target}.return`), 'PRIVATE_MARKER_BYTES');
        const message = summary();
        expect(message).toContain(marker([true, true]));
        expect(message).not.toContain('PRIVATE_');
        expect(message).not.toContain(directory);
        // An unrelated last completed case does not identify the active body.
        writeFileSync(
          progressFile,
          JSON.stringify({
            version: 2,
            started: 1,
            completed: 0,
            caseDigest: createHash('sha256').update('unrelated').digest('hex'),
            phase: 'running',
            caseStartedAtMs: Date.now() - 100,
            updatedAtMs: Date.now(),
            caseDurationMs: 1,
            maxCaseDurationMs: 1,
            maxCaseDigest: 'a'.repeat(64),
            elapsedMs: 100,
          }),
        );
        const other = graphBridgeFailure(
          {
            code: 143,
            stdout: ` \u001b[32m✓\u001b[39m src/main/graph-mission-persistence.test.ts > durable graph Mission definitions > some other case 10ms`,
          },
          reportFile,
        ).message;
        expect(other).not.toContain('firstUnfinishedBody');
      },
    );

    it('keeps the body markers inert without a marker directory and pinned to the fixed case bodies', () => {
      const previous = process.env.SPRINT_CODER_GRAPH_BRIDGE_MARKER_DIR;
      delete process.env.SPRINT_CODER_GRAPH_BRIDGE_MARKER_DIR;
      try {
        expect(() => graphBridgeBodyMarker('restart-quarantine', 'entry')).not.toThrow();
        const directory = mkdtempSync(join(tmpdir(), 'sc-graph-marker-test-'));
        roots.push(directory);
        process.env.SPRINT_CODER_GRAPH_BRIDGE_MARKER_DIR = join(directory, 'missing');
        expect(() => graphBridgeBodyMarker('restart-quarantine', 'entry')).not.toThrow();
        process.env.SPRINT_CODER_GRAPH_BRIDGE_MARKER_DIR = directory;
        graphBridgeBodyMarker('checkpoint-generation', 'return');
        expect(readFileSync(join(directory, 'checkpoint-generation.return'), 'utf8')).toBe('');
      } finally {
        if (previous === undefined) delete process.env.SPRINT_CODER_GRAPH_BRIDGE_MARKER_DIR;
        else process.env.SPRINT_CODER_GRAPH_BRIDGE_MARKER_DIR = previous;
      }
      // Each target's first and last statements stay inside the case that follows its "after" case.
      const source = readFileSync(
        join(process.cwd(), 'src/main/graph-mission-persistence.test.ts'),
        'utf8',
      );
      const caseTitles = [
        [
          'checkpoint-generation',
          'rolls back partial lease acquisition and release failures',
          'requires a current checkpoint generation and rechecks dependencies before Attempt binding',
        ],
        [
          'restart-quarantine',
          'arbitrates resources across Teams atomically and keeps dependency waiters unreserved',
          'quarantines reservations on restart and prevents deletion until explicit release',
        ],
      ] as const;
      for (const [target, after, title] of caseTitles) {
        const start = source.indexOf(`it('${title}', () => {`);
        const next = source.indexOf('\n    it(', start + 1);
        const body = source.slice(start, next);
        expect(start).toBeGreaterThan(-1);
        expect(body.split(`graphBridgeBodyMarker('${target}', 'entry')`)).toHaveLength(2);
        expect(body.split(`graphBridgeBodyMarker('${target}', 'return')`)).toHaveLength(2);
        expect(body.indexOf(`'entry')`)).toBeLessThan(body.indexOf('fixture()'));
        expect(
          body.trimEnd().endsWith(`graphBridgeBodyMarker('${target}', 'return');\n    });`),
        ).toBe(true);
        // The preceding case in the source is the digest-bound "after" case.
        const previousCase = source.lastIndexOf('\n    it(', start - 6);
        expect(source.slice(previousCase, start)).toContain(after);
      }
    });

    it('classifies missing, malformed and oversized reports without exposing report bytes', () => {
      const directory = mkdtempSync(join(tmpdir(), 'sc-graph-report-test-'));
      roots.push(directory);
      const reportFile = join(directory, 'report.json');
      expect(graphBridgeFailure('PRIVATE_UNKNOWN_ERROR', reportFile).message).toContain(
        'report=missing',
      );
      writeFileSync(reportFile, 'PRIVATE_INVALID_JSON');
      expect(graphBridgeFailure({}, reportFile).message).toContain('report=unreadable');
      writeFileSync(reportFile, 'x'.repeat(2 * 1024 * 1024 + 1));
      expect(graphBridgeFailure({}, reportFile).message).toContain('report=oversized');
      writeFileSync(
        reportFile,
        JSON.stringify({ numTotalTests: 'PRIVATE_COUNT', numFailedTests: -1 }),
      );
      expect(graphBridgeFailure({}, reportFile).message).toContain('report={}');
    });

    it.each(['exit', 'timeout'])(
      'keeps a real child %s authoritative and redacts its private stderr',
      async (mode) => {
        const directory = mkdtempSync(join(tmpdir(), 'sc-graph-report-test-'));
        roots.push(directory);
        let childError: unknown;
        try {
          await promisify(execFile)(
            process.execPath,
            [
              '-e',
              mode === 'exit'
                ? "process.stderr.write('PRIVATE_REAL_CHILD'); process.exit(7)"
                : "process.stderr.write('PRIVATE_REAL_CHILD'); setInterval(() => {}, 1000)",
            ],
            { encoding: 'utf8', timeout: mode === 'exit' ? 10_000 : 500 },
          );
        } catch (error) {
          childError = error;
        }
        expect(childError).toBeDefined();
        const failure = graphBridgeFailure(childError, join(directory, 'report.json'));
        expect(failure.message).toContain(mode === 'exit' ? '"code":7' : '"killed":true');
        expect(failure.message).toContain('report=missing');
        expect(failure.message).not.toContain('PRIVATE_');
        expect(failure.cause).toBeUndefined();
      },
    );

    const file = 'src/main/graph-mission-persistence.test.ts';
    let collectionDirectory: string;
    let groups: string[][];
    const childEnv = () => ({
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      SPRINT_CODER_ELECTRON_DB_TEST: '1',
    });
    beforeAll(async () => {
      collectionDirectory = mkdtempSync(join(tmpdir(), 'sc-graph-collection-'));
      const collection = join(collectionDirectory, 'collection.json');
      try {
        await promisify(execFile)(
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
      } catch (error) {
        throw graphBridgeFailure(error, collection);
      }
    }, 65_000);
    afterAll(async () => {
      if (collectionDirectory)
        await rm(collectionDirectory, { recursive: true, force: true }).catch(() => {});
    });
    it.each(
      electronBridgeShardIndices(process.env.SPRINT_CODER_ELECTRON_BRIDGE_SHARD, process.env.CI),
    )(
      'runs graph Mission integration shard %i with Electron',
      async (index) => {
        const reportDirectory = mkdtempSync(join(tmpdir(), 'sc-graph-bridge-report-'));
        const reportFile = join(reportDirectory, 'report.json');
        try {
          const group = groups[index];
          if (!group) throw new Error('Missing graph Electron integration shard');
          const config = join(reportDirectory, 'config.mjs');
          writeFileSync(
            config,
            `import config from ${JSON.stringify(pathToFileURL(resolve('vitest.config.ts')).href)};\nexport default {...config,root:${JSON.stringify(process.cwd())},test:{...config.test,testNamePattern:${JSON.stringify(testNamesPattern(group))}}};\n`,
          );
          await promisify(execFile)(
            electronTestExecutablePath(),
            [
              join(process.cwd(), '../../node_modules/vitest/vitest.mjs'),
              'run',
              file,
              '--config',
              config,
              '--reporter=verbose',
              '--reporter=json',
              `--outputFile.json=${reportFile}`,
            ],
            {
              cwd: process.cwd(),
              encoding: 'utf8',
              env: { ...childEnv(), SPRINT_CODER_GRAPH_BRIDGE_MARKER_DIR: reportDirectory },
              timeout: graphBridgeTimeout,
              maxBuffer: 10 * 1024 * 1024,
            },
          );
          assertShardReport(JSON.parse(readFileSync(reportFile, 'utf8')), group);
        } catch (error) {
          throw graphBridgeFailure(error, reportFile);
        } finally {
          await rm(reportDirectory, { recursive: true, force: true }).catch(() => {});
        }
      },
      graphBridgeTimeout + 5_000,
    );
  });

// Issue #716: the hosted child was killed at 180 s twice, after two different completed cases. Each
// binding has a fixed target case whose actual running-case digest identifies its body; it writes
// an entry and a return marker (empty files with fixed names) when the bridge parent asked for them.
// The parent only turns the two existence bits of the matching target into the failure message.
const graphBridgeMarkerTargets = [
  {
    id: 'checkpoint-generation',
    title:
      'requires a current checkpoint generation and rechecks dependencies before Attempt binding',
  },
  {
    id: 'restart-quarantine',
    title: 'quarantines reservations on restart and prevents deletion until explicit release',
  },
] as const;
type GraphBridgeMarkerTarget = (typeof graphBridgeMarkerTargets)[number]['id'];

function graphBridgeBodyMarker(target: GraphBridgeMarkerTarget, edge: 'entry' | 'return'): void {
  const directory = process.env.SPRINT_CODER_GRAPH_BRIDGE_MARKER_DIR;
  if (!directory) return;
  try {
    writeFileSync(join(directory, `${target}.${edge}`), '');
  } catch {
    // A diagnostic marker must never change the outcome of the case it observes.
  }
}

function graphBridgeBodySummary(directory: string): string {
  try {
    const file = join(directory, 'case-progress.json');
    if (!existsSync(file) || statSync(file).size > GRAPH_BRIDGE_PROGRESS_MAX_BYTES) return '';
    const snapshot = parseGraphBridgeProgress(readFileSync(file, 'utf8'));
    if (!snapshot || snapshot.phase === 'completed') return '';
    const target = graphBridgeMarkerTargets.find(
      (candidate) =>
        createHash('sha256').update(candidate.title).digest('hex') === snapshot.caseDigest,
    );
    if (!target) return '';
    const entry = existsSync(join(directory, `${target.id}.entry`));
    const returned = existsSync(join(directory, `${target.id}.return`));
    return `; firstUnfinishedBody=${JSON.stringify({ target: target.id, entry, return: returned })}`;
  } catch {
    return '';
  }
}

function graphBridgeFailure(error: unknown, reportFile: string): Error {
  const child: Record<string, number | string | boolean> = {};
  const progress: { passed: number; failed: number; lastCompletedCaseDigest?: string } = {
    passed: 0,
    failed: 0,
  };
  if (typeof error === 'object' && error !== null) {
    const code: unknown = Reflect.get(error, 'code');
    if (
      (typeof code === 'number' && Number.isSafeInteger(code)) ||
      (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/u.test(code))
    )
      child['code'] = code;
    const killed: unknown = Reflect.get(error, 'killed');
    if (typeof killed === 'boolean') child['killed'] = killed;
    const signal: unknown = Reflect.get(error, 'signal');
    if (typeof signal === 'string' && /^SIG[A-Z]{1,16}$/u.test(signal)) child['signal'] = signal;
    const message: unknown = Reflect.get(error, 'message');
    child['rpcTimeout'] =
      typeof message === 'string' &&
      message.includes('[vitest-worker]: Timeout calling "onTaskUpdate"');
    const stdout: unknown = Reflect.get(error, 'stdout');
    if (typeof stdout === 'string') {
      for (const line of stripVTControlCharacters(stdout).split('\n')) {
        const completed =
          /^\s*([✓×]) src[\\/]main[\\/]graph-mission-persistence\.test\.ts > durable graph Mission definitions > (.+)$/u.exec(
            line,
          );
        if (!completed) continue;
        if (completed[1] === '✓') progress.passed += 1;
        else progress.failed += 1;
        const caseName = completed[2]!.replace(/\s+\d+(?:\.\d+)?ms\s*$/u, '');
        progress.lastCompletedCaseDigest = createHash('sha256').update(caseName).digest('hex');
      }
    }
  }
  // execFile's error/cause includes raw stderr and paths. Expose only typed metadata and counts.
  return new Error(
    `Graph Electron bridge failed; child=${JSON.stringify(child)}; progress=${JSON.stringify(progress)}; ${graphBridgeReportSummary(reportFile)}${graphBridgeBodySummary(dirname(reportFile))}; ${graphBridgeProgressSummary(dirname(reportFile))}`,
  );
}

function graphBridgeProgressSummary(directory: string): string {
  const file = join(directory, 'case-progress.json');
  try {
    if (!existsSync(file)) return 'caseProgress=missing';
    if (statSync(file).size > GRAPH_BRIDGE_PROGRESS_MAX_BYTES) return 'caseProgress=oversized';
    const snapshot = parseGraphBridgeProgress(readFileSync(file, 'utf8'));
    if (snapshot === null) return 'caseProgress=invalid';
    const caseAgeMs = Math.max(0, graphBridgeRealDateNow() - snapshot.caseStartedAtMs);
    const progressAgeMs = Math.max(0, graphBridgeRealDateNow() - snapshot.updatedAtMs);
    return `caseProgress=${JSON.stringify(snapshot)}; caseAgeMs=${caseAgeMs}; progressAgeMs=${progressAgeMs}`;
  } catch {
    return 'caseProgress=unreadable';
  }
}

function graphBridgeReportSummary(reportFile: string): string {
  try {
    if (!existsSync(reportFile)) return 'report=missing';
    if (statSync(reportFile).size > 2 * 1024 * 1024) return 'report=oversized';
    const report: unknown = JSON.parse(readFileSync(reportFile, 'utf8'));
    if (typeof report !== 'object' || report === null || Array.isArray(report))
      return 'report=invalid';
    const counts: Record<string, number> = {};
    for (const key of [
      'numTotalTests',
      'numPassedTests',
      'numFailedTests',
      'numPendingTests',
      'numRuntimeErrorTestSuites',
    ]) {
      const value: unknown = Reflect.get(report, key);
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
        counts[key] = value;
    }
    return `report=${JSON.stringify(counts)}`;
  } catch {
    return 'report=unreadable';
  }
}
