import {
  ToolRegistry,
  createToolDefinition,
  createToolId,
  type ToolCatalogSnapshot,
  type ToolExecutionContext,
  type ExecutionSpec,
  type JsonValue,
} from '@sprint-coder/domain';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  describeToolDenial,
  ToolBroker,
  type ToolAuthorizer,
  type BackgroundToolCompletionState,
} from './tool-broker';
import {
  desktopControlArgvIsInert,
  desktopControlArgvMode,
  desktopControlArgvRefusal,
  desktopControlLaunchByName,
  desktopControlMainOnlyOptionRefusal,
  desktopControlSessionArgvRefusal,
  isDesktopControlExecutable,
  isDesktopControlScreenshot,
  readBatchEntries,
  readDesktopControlCommand,
  type DesktopControlSessionVariables,
} from './desktop-control';
import {
  approvalWorkerRequester,
  desktopControlSessionReadScope,
  desktopControlTeamCursors,
  desktopControlWorker,
  ensureDesktopControlSession,
  type DesktopControlOwnRun,
  type DesktopControlWorker,
} from './desktop-control-session';
import { DesktopControlQueueError, queuedDesktopControlRun } from './desktop-control-queue';
import {
  SCREENSHOT_PICTURE_UNAVAILABLE,
  SCREENSHOT_WAIT_MS,
  clipScreenshotStderr,
  holdScreenshotPicture,
  prepareScreenshotOutput,
  screenshotCallKey,
} from './desktop-control-screenshot';
import {
  commandShell,
  executionSpecSandboxMode,
  CommandRunner,
  CommandToolOutput,
  CommandRunnerError,
  executionSpecContentDigest,
  prepareExecutionSpec,
  rejectWindowsSandboxedNodeTestIsolation,
  shouldRejectWindowsSandboxedNodeTestIsolation,
  type CommandOutputChunk,
  type CommandResult,
} from './command-runner';
import {
  desktopControlApprovalAction,
  rememberDesktopControlWindows,
} from './desktop-control-display';
import { readWindowsExecutableFileVersion } from './windows-pe-version';
import type { PersistenceClient } from './persistence';
import type { DesktopApprovalAction, TurnEvent } from '@sprint-coder/contracts';
import type { TeamCoordinator } from './team-coordinator';
import type { ManagedCommandSessions } from './managed-command-sessions';
import {
  assertManagedStdinSize,
  createManagedStdinRequest,
  MANAGED_STDIN_MAX_CHARACTERS,
  type ManagedStdinRequest,
} from './managed-command-stdin';
import { registerTeamTools, TEAM_TOOLS } from './team-tools';
import { resolveWorkspaceToolRoot } from './workspace-root-resolution';
import { secureLogger } from './secure-logger';

export const MOCK_ECHO_TOOL = createToolDefinition({
  toolId: createToolId({ provider: 'builtin', namespace: 'mock', name: 'echo', version: '1' }),
  providerName: 'mock_echo',
  kind: 'search',
  schemaVersion: 1,
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  outputSchema: { type: 'string' },
  sideEffect: 'none',
  risk: 'low',
  requiredCapabilities: [],
  executionTarget: 'main',
  implementationKind: 'built-in',
  priority: 10,
  workspaceBinding: { kind: 'none' },
  providerCompatibility: ['mock'],
});

export const COMMAND_RUNNER_TOOL = createToolDefinition({
  toolId: createToolId({ provider: 'builtin', namespace: 'command', name: 'run', version: '1' }),
  providerName: 'run_command',
  kind: 'shell',
  schemaVersion: 1,
  inputSchema: {
    type: 'object',
    properties: {
      executable: { type: 'string' },
      argv: { type: 'array', items: { type: 'string' } },
      rootId: { type: 'string' },
      cwd: { type: 'string' },
      purpose: { type: 'string' },
    },
    required: ['executable', 'argv', 'purpose'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object' },
  sideEffect: 'process',
  risk: 'high',
  requiredCapabilities: ['shell.execute'],
  executionTarget: 'command-runner',
  implementationKind: 'command-runner',
  priority: 10,
  workspaceBinding: { kind: 'any' },
  providerCompatibility: ['*'],
});

// Long command waits must not hold the Turn's ordered result queue behind them.
// Worker results retain their host-owned order scope.
export function commandResultScope(name: string) {
  return name === 'exec_command' || name === 'poll_command' ? { resultOrderScope: {} } : {};
}

export function managedCommandDescription(platform: NodeJS.Platform): string {
  const shell = platform === 'win32' ? 'Windows PowerShell' : 'zsh/bash/sh';
  const sandbox =
    platform === 'linux'
      ? 'Sandboxed commands have no network access and require approval.'
      : 'Sandboxed commands can write the Workspace and normally use the network. Auto runs them without asking.';
  const windows =
    platform === 'win32'
      ? ' AppContainer can block PATH children and piped child stdio. Use an absolute .exe path and direct file I/O. Each sandboxed command gets a new, empty temp folder: keep files a later command needs in the Workspace and delete them when done. For node --test put --experimental-test-isolation=none (22.8–23.5) or --test-isolation=none (23.6+) first.'
      : '';
  return `Use command (one ${shell} line), or executable + argv (arguments only, must not repeat executable). ${sandbox} Use escalate:true to request one run outside the sandbox. Full Access already runs outside. Set waitMs (0–600000, default 120000) before backgrounding, or background:true to return immediately. If running, use poll_command with sessionId and afterSeq=nextCursor until exit. Process success never creates Edit Saga assurance.${windows}`;
}

function validateWaitMs(value: number | undefined): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 600_000))
    throw new CommandRunnerError(
      'EXECUTION_SPEC_INVALID',
      'waitMs must be an integer from 0 to 600000',
    );
}

export const MANAGED_EXEC_COMMAND_TOOL = createToolDefinition({
  ...COMMAND_RUNNER_TOOL,
  toolId: createToolId({
    provider: 'builtin',
    namespace: 'command',
    name: 'exec',
    version: '1',
  }),
  providerName: 'exec_command',
  description: managedCommandDescription(process.platform),
  parallelism: 'serial',
  maxOutputBytes: 2 * 1024 * 1024,
  supportsCancellation: true,
  supportsBackground: true,
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      escalate: { type: 'boolean' },
      waitMs: { type: 'integer', minimum: 0, maximum: 600000 },
      executable: { type: 'string' },
      argv: { type: 'array', items: { type: 'string' } },
      rootId: { type: 'string' },
      cwd: { type: 'string' },
      purpose: { type: 'string' },
      background: { type: 'boolean' },
    },
    required: [],
    additionalProperties: false,
  },
});

function managedCommandControlTool(
  name: string,
  providerName: string,
  properties: Record<string, JsonValue>,
  required: string[],
) {
  return createToolDefinition({
    toolId: createToolId({ provider: 'builtin', namespace: 'command', name, version: '1' }),
    providerName,
    // Polling output and stopping a session can only address a random, Task/Turn-bound session
    // that exec_command already authorized. Reading and stopping mint no new process authority,
    // so ownership is the boundary. Writing stdin does mint it and is defined separately
    // (WRITE_STDIN_TOOL, Issue #473).
    kind: 'search',
    schemaVersion: 1,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    outputSchema: { type: 'object' },
    sideEffect: 'none',
    risk: 'low',
    requiredCapabilities: [],
    executionTarget: 'main',
    implementationKind: 'built-in',
    priority: 10,
    workspaceBinding: { kind: 'any' },
    providerCompatibility: ['*'],
  });
}

export const POLL_COMMAND_TOOL = managedCommandControlTool(
  'poll',
  'poll_command',
  {
    sessionId: { type: 'string' },
    afterSeq: { type: 'integer', minimum: 0 },
    waitMs: { type: 'integer', minimum: 0, maximum: 600000 },
  },
  ['sessionId'],
);
export const TERMINATE_COMMAND_TOOL = managedCommandControlTool(
  'terminate',
  'terminate_command',
  { sessionId: { type: 'string' } },
  ['sessionId'],
);

/**
 * Unlike `poll_command` and `terminate_command`, writing stdin is not a read or a stop: the bytes
 * become part of what the process does, and for `tee`, `python3`, `node`, `sh -s` or `xargs` they
 * are the instructions themselves. Ownership of the session is therefore not the boundary
 * (Issue #473) — the write carries the same `shell.execute` authority as the command it feeds, so
 * Auto grants it only for a sealed sandboxed session.
 */
export const WRITE_STDIN_TOOL = createToolDefinition({
  toolId: createToolId({
    provider: 'builtin',
    namespace: 'command',
    name: 'write-stdin',
    version: '1',
  }),
  providerName: 'write_stdin',
  kind: 'shell',
  schemaVersion: 1,
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string' },
      chars: { type: 'string', maxLength: MANAGED_STDIN_MAX_CHARACTERS },
      close: { type: 'boolean' },
    },
    required: ['sessionId', 'chars'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object' },
  sideEffect: 'process',
  risk: 'high',
  requiredCapabilities: ['shell.execute'],
  executionTarget: 'main',
  implementationKind: 'built-in',
  priority: 10,
  workspaceBinding: { kind: 'any' },
  providerCompatibility: ['*'],
});

export const UPDATE_PLAN_TOOL = createToolDefinition({
  toolId: createToolId({
    provider: 'builtin',
    namespace: 'control',
    name: 'update-plan',
    version: '1',
  }),
  providerName: 'update_plan',
  kind: 'search',
  schemaVersion: 1,
  inputSchema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: {
          type: 'object',
          properties: {
            step: { type: 'string' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
          },
          required: ['step', 'status'],
          additionalProperties: false,
        },
      },
    },
    required: ['items'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object' },
  sideEffect: 'none',
  risk: 'low',
  requiredCapabilities: [],
  executionTarget: 'main',
  implementationKind: 'built-in',
  priority: 10,
  workspaceBinding: { kind: 'none' },
  providerCompatibility: ['*'],
});

export const REQUEST_USER_INPUT_TOOL = createToolDefinition({
  toolId: createToolId({
    provider: 'builtin',
    namespace: 'control',
    name: 'request-user-input',
    version: '1',
  }),
  providerName: 'request_user_input',
  kind: 'agentControl',
  schemaVersion: 1,
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string' },
      choices: { type: 'array', minItems: 2, maxItems: 3, items: { type: 'string' } },
    },
    required: ['question', 'choices'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object' },
  sideEffect: 'control',
  risk: 'low',
  requiredCapabilities: ['external.open'],
  executionTarget: 'main',
  implementationKind: 'built-in',
  priority: 10,
  workspaceBinding: { kind: 'none' },
  providerCompatibility: ['*'],
});

export function registerManagedControlTools(
  broker: ToolBroker,
  recordPlan?: (
    context: ToolExecutionContext,
    items: readonly { step: string; status: 'pending' | 'in_progress' | 'completed' }[],
  ) => { revision: number },
): void {
  const plans = new WeakMap<object, unknown>();
  broker.registerImplementation({
    toolId: UPDATE_PLAN_TOOL.toolId,
    implementationKind: 'built-in',
    execute: (input, context) => {
      const items = (input as { items: unknown[] }).items;
      plans.set(context, items);
      const persisted = recordPlan?.(
        context,
        items as { step: string; status: 'pending' | 'in_progress' | 'completed' }[],
      );
      return { updated: true, revision: persisted?.revision ?? 0, items };
    },
  });
  broker.registerImplementation({
    toolId: REQUEST_USER_INPUT_TOOL.toolId,
    implementationKind: 'built-in',
    execute: (input, _context, control) => {
      const request = input as { question: string; choices: string[] };
      if (
        !Number.isInteger(control.userInputSelection) ||
        control.userInputSelection! < 0 ||
        control.userInputSelection! >= request.choices.length
      )
        throw new Error('request_user_input requires a separately authorized choice');
      const selectedIndex = control.userInputSelection!;
      return {
        question: request.question,
        selectedIndex,
        selected: request.choices[selectedIndex],
      };
    },
  });
}

export type CommandToolBoundary = Readonly<{
  canUseCommandNetwork?: (context: ToolExecutionContext) => boolean;
  commandEscalation?: (context: ToolExecutionContext) => 'ask' | 'ignore' | 'deny';
  canUseFullAccessCommand?: (context: ToolExecutionContext, callId: string) => boolean;
  persistence: Pick<
    PersistenceClient,
    | 'readTurnWorkspaceSet'
    | 'getTurnWorkspaceRootIdentities'
    | 'prepareCommand'
    | 'beginCommand'
    | 'startCommand'
    | 'appendCommandOutput'
    | 'appendCommandOutputBatch'
    | 'completeCommand'
    | 'getCommand'
    | 'createBackgroundActivity'
    | 'transitionBackgroundActivity'
    | 'completeBackgroundActivity'
  >;
  publish(event: TurnEvent): void;
  /**
   * The Team Worker that made this call (by the Turn and the call id the broker sees), from Main's
   * own binding of the Worker's Turn; `undefined` for a call of the Leader itself.
   */
  workerFor?(
    turnId: string,
    callId: string,
  ):
    | Readonly<{
        workerId: string;
        /** Every root the Worker's own Turn reads and writes (its isolated worktree included). */
        roots: readonly string[];
      }>
    | undefined;
  /**
   * Told, as a Team Worker's desktop-control run that is not a read starts, so the Worker's request
   * is never run again from the start (`recordManagedSideEffect`).
   */
  workerSideEffect?(turnId: string, callId: string): void;
}>;

function containsCommandPath(directory: string, path: string): boolean {
  const relation = relative(directory, path);
  return relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation);
}

export const APPROVAL_PROBE_TOOL = createToolDefinition({
  toolId: createToolId({ provider: 'builtin', namespace: 'approval', name: 'probe', version: '1' }),
  providerName: 'approval_probe',
  kind: 'network',
  schemaVersion: 1,
  inputSchema: {
    type: 'object',
    properties: { origin: { type: 'string' } },
    required: ['origin'],
    additionalProperties: false,
  },
  outputSchema: { type: 'string' },
  sideEffect: 'network',
  risk: 'medium',
  requiredCapabilities: ['network.fetch'],
  executionTarget: 'main',
  implementationKind: 'built-in',
  priority: 10,
  workspaceBinding: { kind: 'none' },
  providerCompatibility: ['mock'],
});

export function createDefaultToolBroker(
  getCurrentPolicyEpoch: (taskId: string) => number,
  authorizer?: ToolAuthorizer,
  command?: CommandToolBoundary,
  // Leader team tools (Slice 5.2 / FR-TEAM-06): only registered when a TeamCoordinator is
  // supplied, i.e. only on the mock/intelligence-loop broker — real Codex/Claude adapters never
  // pass this bundle, so they stay no-tools per the current production boundary.
  team?: { coordinator: TeamCoordinator },
): ToolBroker {
  const commandRunner = new CommandRunner();
  const registry = new ToolRegistry();
  registry.register(MOCK_ECHO_TOOL);
  registry.register(COMMAND_RUNNER_TOOL);
  registry.register(APPROVAL_PROBE_TOOL);
  if (team !== undefined) for (const definition of TEAM_TOOLS) registry.register(definition);
  const defaultAuthorizer: ToolAuthorizer = ({ entry }) =>
    entry.sideEffect === 'none' && entry.requiredCapabilities.length === 0
      ? { decision: 'allow', reason: 'pure_builtin' }
      : {
          decision: 'deny',
          reason: 'capability authorization is unavailable until Slice 4.3',
        };
  const broker = new ToolBroker(registry, getCurrentPolicyEpoch, authorizer ?? defaultAuthorizer);
  registerApprovalProbeTool(broker);
  broker.registerImplementation({
    toolId: MOCK_ECHO_TOOL.toolId,
    implementationKind: 'built-in',
    execute: (input) => {
      if (
        typeof input !== 'object' ||
        input === null ||
        typeof (input as { text?: unknown }).text !== 'string'
      )
        throw new Error('mock_echo requires a string text argument');
      return (input as { text: string }).text;
    },
  });
  registerCommandRunnerTool(broker, commandRunner, command);
  if (team !== undefined) registerTeamTools(broker, team.coordinator);
  return broker;
}

export function registerApprovalProbeTool(broker: ToolBroker): void {
  broker.registerImplementation({
    toolId: APPROVAL_PROBE_TOOL.toolId,
    implementationKind: 'built-in',
    execute: (input) => {
      const origin = (input as { origin?: unknown }).origin;
      if (typeof origin !== 'string') throw new Error('approval_probe requires an origin');
      return `承認された確認対象: ${origin}（外部通信は実行していません）`;
    },
  });
}

// Reading a node.exe's file version means opening and parsing it, so this only does that work
// when the command is actually about to be rejected (Issue #549 acceptance criteria) — the cheap
// `shouldReject...` check runs first, and the version is read only on the path that is about to
// throw anyway.
export async function rejectWindowsSandboxedNodeTestIsolationWithVersion(
  absoluteExecutable: string,
  argv: readonly string[],
  sandboxed: boolean,
): Promise<void> {
  if (!shouldRejectWindowsSandboxedNodeTestIsolation(absoluteExecutable, argv, { sandboxed }))
    return;
  const nodeVersion = await readWindowsExecutableFileVersion(absoluteExecutable);
  rejectWindowsSandboxedNodeTestIsolation(absoluteExecutable, argv, { sandboxed, nodeVersion });
}

/** The least and most a Team Worker's desktop-control run is waited for, and the margin added. */
const WORKER_DESKTOP_WAIT_MIN_MS = 60_000;
const WORKER_DESKTOP_WAIT_MAX_MS = 300_000;
const WORKER_DESKTOP_WAIT_MARGIN_MS = 15_000;

/**
 * How long a Team Worker's desktop-control run is waited for before it is stopped: the longest
 * timeout its arguments give the executable (`--timeout-ms`, `--timeout`, a batch's `timeout_ms`,
 * `timeout` or `ms`) plus a margin, at least a minute and at most five. The executable bounds its
 * own waits, so this is only reached by a run that hangs.
 */
export function desktopControlWorkerWaitMs(argv: readonly string[]): number {
  return Math.min(
    WORKER_DESKTOP_WAIT_MAX_MS,
    Math.max(
      WORKER_DESKTOP_WAIT_MIN_MS,
      longestDesktopControlTimeoutMs(argv) + WORKER_DESKTOP_WAIT_MARGIN_MS,
    ),
  );
}

/** The longest timeout these desktop-control arguments give the executable, in ms (0 for none). */
function longestDesktopControlTimeoutMs(argv: readonly string[]): number {
  const read = readDesktopControlCommand(argv);
  const given: number[] = [];
  for (const name of ['--timeout-ms', '--timeout'])
    given.push(Number(read?.options.get(name) ?? Number.NaN));
  if (read?.command === 'batch')
    for (const { args } of readBatchEntries(read.positionals) ?? [])
      for (const key of ['timeout_ms', 'timeout', 'ms']) given.push(Number(args[key]));
  return Math.max(0, ...given.filter((value) => Number.isFinite(value) && value > 0));
}

/**
 * Why a Team Worker's desktop-control run may not wait as long as its arguments ask, or `null`.
 * Past the bound Main stops the run with its outcome unknown, so a run that asks to wait longer
 * than the bound leaves room for (285 s) is refused before its card, never approved and cut short.
 */
export function desktopControlWorkerWaitRefusal(argv: readonly string[]): string | null {
  const allowed = WORKER_DESKTOP_WAIT_MAX_MS - WORKER_DESKTOP_WAIT_MARGIN_MS;
  return longestDesktopControlTimeoutMs(argv) > allowed
    ? `Team の Worker のデスクトップ操作が待てるのは ${allowed / 1000} 秒まで（--timeout-ms・--timeout・batch の timeout などを ${allowed} 以下にする）。`
    : null;
}

/**
 * Main's own runs of the shipped desktop-control executable for the Task's session (see
 * `desktop-control-session.ts`): prepared and sealed as the agent's run was, in the same Workspace
 * root, judged again on the sealed bytes, and started by the same runner, which checks the bytes and
 * the argv once more and runs it outside the sandbox only as the shipped executable.
 */
function desktopControlOwnRun(
  runner: CommandRunner,
  prepare: (argv: readonly string[]) => Promise<ExecutionSpec>,
  roots: readonly string[],
): DesktopControlOwnRun {
  return async (argv, session) => {
    const spec = await prepare(argv);
    if (!isDesktopControlExecutable(spec.absoluteExecutable, executionSpecContentDigest(spec)))
      throw new CommandRunnerError(
        'EXECUTION_SPEC_INVALID',
        'デスクトップ操作の実行ファイルが準備の途中で変わった。',
      );
    let stdout = '';
    const result = await runner.run(spec, {
      desktopControlWorkspaceRoots: roots,
      ...(session === undefined ? {} : { desktopControlSession: session }),
      onBatch: (chunks) => {
        for (const chunk of chunks) if (chunk.stream === 'stdout') stdout += chunk.text;
      },
    });
    if (result.canceled || result.exitCode !== 0)
      throw new Error(`desktop control ${argv.slice(0, 2).join(' ')} exited ${result.exitCode}`);
    return stdout;
  };
}

export function registerCommandRunnerTool(
  broker: ToolBroker,
  commandRunner: CommandRunner,
  command?: CommandToolBoundary,
  definition = COMMAND_RUNNER_TOOL,
  sessions?: ManagedCommandSessions,
  foregroundToBackgroundMs = 120_000,
  disposeSessions = true,
): void {
  const commandIds = new WeakMap<object, string>();
  const resourceKeys = new WeakMap<object, string>();
  // The Turn's Workspace roots, kept only for a call prepared as the shipped desktop control.
  const desktopControlRoots = new WeakMap<object, readonly string[]>();
  // For such a call, how Main prepares its own runs of the same executable in the same Workspace
  // root (`session start` and the like, for the Task's session).
  const desktopControlOwnSpecs = new WeakMap<
    object,
    (argv: readonly string[]) => Promise<ExecutionSpec>
  >();
  // For a Team Worker's call: the Worker whose cursor the run moves.
  const desktopControlWorkers = new WeakMap<object, DesktopControlWorker>();
  const waits = new WeakMap<object, number>();
  const backgroundSpecs = new WeakSet<object>();
  broker.registerImplementation({
    toolId: definition.toolId,
    implementationKind: 'command-runner',
    dispose: async () => {
      await Promise.all([
        commandRunner.dispose(),
        ...(disposeSessions ? [sessions?.dispose()] : []),
      ]);
    },
    prepare: async (input, context, control) => {
      if (command === undefined)
        throw new Error('CommandRunner execution boundary is not configured');
      const request = input as {
        command?: string;
        executable?: string;
        argv?: string[];
        rootId?: string;
        cwd?: string;
        purpose?: string;
        background?: boolean;
        escalate?: boolean;
        waitMs?: number;
      };
      validateWaitMs(request.waitMs);
      const line = request.command;
      if (
        line !== undefined
          ? !line.trim() || request.executable !== undefined || request.argv !== undefined
          : !request.executable?.trim() || request.argv === undefined
      )
        throw new CommandRunnerError(
          'EXECUTION_SPEC_INVALID',
          'Supply exactly one form: command (a non-empty shell line), or executable and argv (use [] for no arguments). Remove the other form.',
        );
      const executable = line === undefined ? request.executable! : await commandShell();
      const args =
        line === undefined
          ? request.argv!
          : process.platform === 'win32'
            ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', line]
            : ['-c', line];
      const workspace = command.persistence.readTurnWorkspaceSet(context.turnId);
      if (workspace === null)
        throw new Error('CommandRunner requires a sealed Turn Workspace snapshot');
      const caller = command.workerFor?.(context.turnId, control.callId);
      const managed = definition.toolId === MANAGED_EXEC_COMMAND_TOOL.toolId;
      if (caller && request.escalate)
        throw new CommandRunnerError(
          'EXECUTION_SPEC_INVALID',
          'Team の Worker はサンドボックス外での実行を要求できません。',
        );
      const fullAccess =
        managed && !caller && command.canUseFullAccessCommand?.(context, control.callId) === true;
      const escalation =
        managed && !fullAccess && request.escalate === true
          ? (command.commandEscalation?.(context) ?? 'ask')
          : 'ignore';
      const escalated = escalation === 'ask';
      if (escalation === 'deny')
        throw new CommandRunnerError(
          'EXECUTION_SPEC_INVALID',
          '取り消された権限があるため、サンドボックス外では実行できません。',
        );
      const sandboxed = commandRunner.isSandboxed && (sessions?.isSandboxed ?? true);
      const mode = fullAccess
        ? 'full'
        : escalated
          ? 'escalated'
          : sandboxed
            ? 'sandboxed'
            : 'runner';
      const cwd = request.cwd;
      const selected = resolveWorkspaceToolRoot(workspace, request.rootId, [cwd]);
      if (selected === null) throw new Error('CommandRunner requires a valid Workspace rootId');
      const absoluteCwd =
        (fullAccess || escalated) && cwd ? await realpath(resolve(selected.path, cwd)) : undefined;
      const externalCwd =
        absoluteCwd && !containsCommandPath(selected.path, absoluteCwd) ? absoluteCwd : undefined;
      const root = externalCwd === undefined ? selected : { path: externalCwd, rootId: undefined };
      const expectedRootIdentityDigest =
        workspace.source === 'project' && root.rootId !== undefined
          ? command.persistence.getTurnWorkspaceRootIdentities(context.turnId).get(root.rootId)
          : undefined;
      if (
        externalCwd === undefined &&
        workspace.source === 'project' &&
        expectedRootIdentityDigest === undefined
      )
        throw new Error('CommandRunner Turn Workspace identity is incomplete');
      // A Team Worker's call reaches this tool under its parent's Turn, whose Workspace is not all
      // the agent can write: the Worker's own roots (its isolated worktree) are too. Every check
      // that keeps desktop control away from files the agent wrote (a `launch` target, the Start
      // menu's target, the run's PATH, the executable itself) uses both, from here to the runner.
      const roots = [
        ...new Set([
          ...workspace.roots.map(({ path }) => path),
          ...(caller === undefined ? [] : caller.roots),
        ]),
      ];
      const rootIdentities =
        mode === 'sandboxed' && process.platform === 'darwin' && workspace.source === 'project'
          ? command.persistence.getTurnWorkspaceRootIdentities(context.turnId)
          : undefined;
      // The Windows Git version check runs only without network; every other sandboxed command has it.
      const gitVersionProbe = (argv: readonly string[]) =>
        process.platform === 'win32' &&
        definition.toolId === MANAGED_EXEC_COMMAND_TOOL.toolId &&
        commandRunner.isSandboxed === true &&
        !fullAccess &&
        !escalated &&
        caller === undefined &&
        externalCwd === undefined &&
        workspace.roots.length === 1 &&
        roots.length === 1 &&
        argv.length === 1 &&
        argv[0] === '--version' &&
        /(?:^|[\\/])git(?:[.]exe)?$/iu.test(executable);
      const prepareSpec = (argv: readonly string[], initial = false) =>
        prepareExecutionSpec({
          rootId: selected.rootId,
          workspacePath: root.path,
          workspaceRoots: roots,
          ...(rootIdentities
            ? {
                expectedWorkspaceRoots: workspace.roots.map((other) => ({
                  path: other.path,
                  digest: rootIdentities.get(other.rootId),
                })),
              }
            : {}),
          ...(expectedRootIdentityDigest === undefined ? {} : { expectedRootIdentityDigest }),
          executable,
          mode,
          ...(line === undefined ? {} : { shellLine: line }),
          argv: [...argv],
          cwd: externalCwd === undefined ? (absoluteCwd ?? cwd) : undefined,
          allowOutboundNetwork:
            managed &&
            mode === 'sandboxed' &&
            !caller &&
            !(initial && gitVersionProbe(argv)) &&
            process.platform !== 'linux' &&
            command.canUseCommandNetwork?.(context) !== false,
          ...(initial && gitVersionProbe(argv)
            ? { allowProtectedWindowsSingleLinkGitVersionProbe: true }
            : {}),
        });
      let spec = await prepareSpec(args, true);
      await rejectWindowsSandboxedNodeTestIsolationWithVersion(
        spec.absoluteExecutable,
        spec.argv,
        sandboxed && !fullAccess && !escalated,
      );
      // Judged on the bytes sealed into this ExecutionSpec, as the card and the run are. Refused
      // before a card exists so desktop-control refusals cannot be overridden by approval.
      const desktopControl = isDesktopControlExecutable(
        spec.absoluteExecutable,
        executionSpecContentDigest(spec),
      );
      if (desktopControl && escalated)
        throw new CommandRunnerError(
          'EXECUTION_SPEC_INVALID',
          'デスクトップ操作には escalate を付けずに実行してください。',
        );
      if (desktopControl && externalCwd !== undefined)
        throw new CommandRunnerError(
          'EXECUTION_SPEC_INVALID',
          'Desktop control requires a Workspace cwd',
        );
      // A Team Worker runs only the shipped desktop-control executable, judged on the sealed bytes,
      // in the foreground of its call, and only when the Leader marked it for desktop control.
      let worker: DesktopControlWorker | undefined;
      if (caller !== undefined) {
        if (!desktopControl)
          throw new CommandRunnerError(
            'EXECUTION_SPEC_INVALID',
            'Team の Worker が実行できるのは、デスクトップ操作の実行ファイルだけです。',
          );
        worker = desktopControlWorker(context.taskId, caller.workerId);
        if (worker === undefined || !desktopControlTeamCursors())
          throw new CommandRunnerError(
            'EXECUTION_SPEC_INVALID',
            'この Worker には、デスクトップ操作が任されていません。',
          );
        if (request.background === true)
          throw new CommandRunnerError(
            'EXECUTION_SPEC_INVALID',
            'Team の Worker は、デスクトップ操作を background では実行できません。',
          );
        const waitRefusal = desktopControlWorkerWaitRefusal(spec.argv);
        if (waitRefusal !== null)
          throw new CommandRunnerError('EXECUTION_SPEC_INVALID', waitRefusal);
      }
      let desktopControlRefusal = desktopControl
        ? (desktopControlArgvRefusal(spec.argv, roots) ??
          desktopControlMainOnlyOptionRefusal(spec.argv))
        : null;
      if (desktopControlRefusal !== null)
        throw new CommandRunnerError('EXECUTION_SPEC_INVALID', desktopControlRefusal);
      // A `launch <name>` the binary would not find in the system folders is sealed with the
      // absolute path the Start menu names instead, before the card exists, so the card shows and
      // the run starts that path. The new spec is judged again as the first one was.
      const byName = desktopControl ? desktopControlLaunchByName(spec.argv, roots) : null;
      if (byName !== null && 'refusal' in byName)
        throw new CommandRunnerError('EXECUTION_SPEC_INVALID', byName.refusal);
      if (byName !== null) {
        spec = await prepareSpec(byName.argv);
        if (!isDesktopControlExecutable(spec.absoluteExecutable, executionSpecContentDigest(spec)))
          throw new CommandRunnerError(
            'EXECUTION_SPEC_INVALID',
            'デスクトップ操作の実行ファイルが準備の途中で変わった。',
          );
        desktopControlRefusal =
          desktopControlArgvRefusal(spec.argv, roots) ??
          desktopControlMainOnlyOptionRefusal(spec.argv);
        if (desktopControlRefusal !== null)
          throw new CommandRunnerError('EXECUTION_SPEC_INVALID', desktopControlRefusal);
      }
      // With the Task's cursors on, Main places the runs in its own session and keeps that
      // session, so the agent may not choose one, nor start, end or switch sessions and cursors.
      const sessionRefusal =
        desktopControl && desktopControlTeamCursors()
          ? desktopControlSessionArgvRefusal(spec.argv)
          : null;
      if (sessionRefusal !== null)
        throw new CommandRunnerError('EXECUTION_SPEC_INVALID', sessionRefusal);
      // A screenshot's picture is made fit for the model when the run ends, which a run gone on in
      // the background never does for the call that asked.
      if (desktopControl && request.background === true && isDesktopControlScreenshot(spec.argv))
        throw new CommandRunnerError(
          'EXECUTION_SPEC_INVALID',
          'デスクトップ操作の実行を拒否した: screenshot は background では実行できない。background を付けずに出し直す。',
        );
      const persisted = command.persistence.prepareCommand({
        id: randomUUID(),
        taskId: context.taskId,
        turnId: context.turnId,
        callId: control.callId,
        spec,
        purpose: request.purpose?.trim() || '作業に必要なコマンドを実行します。',
        risk: definition.risk,
        createdAt: new Date().toISOString(),
      });
      commandIds.set(spec, persisted.id);
      if (request.waitMs !== undefined) waits.set(spec, request.waitMs);
      // With the Task's cursors on, a desktop-control run takes its turn in Main's order for the
      // Task's session (`desktop-control-queue.ts`), which bounds the wait and says so to the agent.
      // It writes no Workspace file (it starts in its own folder, a screenshot path or a launch in
      // a Workspace root is refused), so it claims only itself here. A Workspace-wide write would
      // line every Worker's run up behind the Leader's long `team_wait_*` and behind each other,
      // out of that order's sight. A runner without the command sandbox never places a run in the
      // session nor in that order, so its run keeps the Workspace-wide claim. With the cursors off
      // (`=0`), and for every other command, as before.
      resourceKeys.set(
        spec,
        desktopControl && desktopControlTeamCursors() && commandRunner.isSandboxed
          ? `desktop-control-run:${persisted.id}`
          : `workspace:${workspace.digest}`,
      );
      if (desktopControl) desktopControlRoots.set(spec, roots);
      if (desktopControl && desktopControlTeamCursors())
        desktopControlOwnSpecs.set(spec, prepareSpec);
      if (worker !== undefined) desktopControlWorkers.set(spec, worker);
      if (request.background === true) backgroundSpecs.add(spec);
      return spec;
    },
    resourceClaims: (input) => {
      const key = resourceKeys.get(input as object) ?? 'workspace:unbound';
      if (
        desktopControlRoots.has(input as object) ||
        definition.toolId !== MANAGED_EXEC_COMMAND_TOOL.toolId
      )
        return [{ key, mode: 'write' }];
      // Share the Workspace with readers. Edits take its write lock and commands also exclude each other.
      return [
        { key, mode: 'read' },
        { key: `command:${key}`, mode: 'write' },
      ];
    },
    authorizationDenied: (input) => {
      if (command === undefined) return;
      const commandId = commandIds.get(input as object);
      if (commandId === undefined) return;
      const current = command.persistence.getCommand(commandId);
      if (current.state !== 'prepared') return;
      const persisted = command.persistence.completeCommand({
        commandId,
        state: 'canceled',
        exitCode: null,
        signal: null,
        outputBytes: 0,
        truncated: false,
        finishedAt: new Date().toISOString(),
      });
      command.publish(persisted.event);
    },
    execute: async (input, _context, control) => {
      if (command === undefined)
        throw new Error('CommandRunner execution boundary is not configured');
      const spec = input as ExecutionSpec;
      const commandId = commandIds.get(spec);
      if (commandId === undefined) throw new Error('Command ExecutionSpec has no durable identity');
      const toolOutput = new CommandToolOutput();
      // A desktop-control screenshot prints its whole picture as base64. That output is held here
      // instead of being stored and shown as it arrives; when the run ends, only what the picture
      // is gets stored and shown (`finishScreenshot`), and the picture goes with the tool result.
      const screenshotRun = desktopControlRoots.has(spec) && isDesktopControlScreenshot(spec.argv);
      const printed: { stdout: string[]; stderr: string[] } = { stdout: [], stderr: [] };
      const dropPrinted = (): void => {
        printed.stdout = [];
        printed.stderr = [];
      };
      // Ends a command record still open as failed (a run that threw before its record ended).
      const failOpenRecord = (): void => {
        const current = command.persistence.getCommand(commandId);
        if (
          current.state !== 'prepared' &&
          current.state !== 'starting' &&
          current.state !== 'running'
        )
          return;
        const persisted = command.persistence.completeCommand({
          commandId,
          state: 'failed',
          exitCode: null,
          signal: null,
          outputBytes: screenshotRun ? 0 : current.outputBytes,
          truncated: !screenshotRun && current.state === 'running',
          finishedAt: new Date().toISOString(),
        });
        command.publish(persisted.event);
      };
      // Only a call prepared as the shipped desktop control and allowed on its own card ("allow
      // once", or "allow for the Task" kept for exactly this command), or allowed by the Task's
      // Full access preset (the ApprovalCoordinator's `access_preset_full`, the owner's decision of
      // 2026-11-15), may start outside the command sandbox, and the runner checks the bytes again
      // before it starts. So may one that only prints the bundled guides, help, the version or its
      // own status, which the ApprovalCoordinator allows without a card. Other commands never
      // receive desktop authority and follow their own sealed sandbox mode.
      const roots =
        control.authorizationDecision === 'allow_once' ||
        control.authorizationDecision === 'allow_task' ||
        control.desktopControlAuthority === 'access_preset_full' ||
        desktopControlArgvIsInert(spec.argv)
          ? desktopControlRoots.get(spec)
          : undefined;
      // A run that never started is recorded as failed.
      const failUnstarted = (): void => {
        const current = command.persistence.getCommand(commandId);
        if (current.state !== 'prepared') return;
        const persisted = command.persistence.completeCommand({
          commandId,
          state: 'failed',
          exitCode: null,
          signal: null,
          outputBytes: 0,
          truncated: false,
          finishedAt: new Date().toISOString(),
        });
        command.publish(persisted.event);
      };
      // A Team Worker's call runs only as the Worker it was prepared for, and only while that
      // Worker still holds its mark: never as the Leader, whose cursor and agent id it would take.
      const caller = command.workerFor?.(_context.turnId, control.callId);
      if (caller !== undefined) {
        const prepared = desktopControlWorkers.get(spec);
        const current = desktopControlWorker(_context.taskId, caller.workerId);
        if (
          prepared === undefined ||
          current === undefined ||
          current.agentId !== prepared.agentId ||
          !desktopControlTeamCursors()
        ) {
          failUnstarted();
          throw new CommandRunnerError(
            'EXECUTION_SPEC_INVALID',
            'この Worker には、デスクトップ操作が任されていません。',
          );
        }
      }
      // With the Task's cursors on, a run that reads or operates the desktop runs in the Task's
      // session as the Leader, or as the Team Worker that made the call, and Main starts that
      // session (and styles that Worker's cursor) first when it is not there yet. A run whose
      // session cannot be started does not start at all.
      let desktopSession: DesktopControlSessionVariables | undefined;
      const prepareOwn = desktopControlOwnSpecs.get(spec);
      if (
        roots !== undefined &&
        prepareOwn !== undefined &&
        commandRunner.isSandboxed &&
        desktopControlTeamCursors() &&
        !desktopControlArgvIsInert(spec.argv)
      ) {
        try {
          desktopSession = await ensureDesktopControlSession(
            _context.taskId,
            desktopControlOwnRun(commandRunner, prepareOwn, roots),
            desktopControlWorkers.get(spec),
          );
        } catch (error) {
          failUnstarted();
          throw new Error(
            `デスクトップ操作の準備（カーソルの表示）に失敗したため、実行しなかった: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
      }
      // A Worker's run that reads or operates the desktop runs as that Worker in the session, or
      // not at all (one allowed by no card of the person's would otherwise run as nobody's).
      if (
        caller !== undefined &&
        !desktopControlArgvIsInert(spec.argv) &&
        desktopSession?.agentId !== desktopControlWorkers.get(spec)?.agentId
      ) {
        failUnstarted();
        throw new CommandRunnerError(
          'EXECUTION_SPEC_INVALID',
          'Team の Worker のデスクトップ操作は、承認カードかフルアクセスで許可された時だけ、その Worker として実行します。',
        );
      }
      // Whose run this is, for its timeline row (display only, decided after every check above and
      // from Main's own binding of the call, never from the argv): the Team Worker the call was
      // prepared for, named as its approval card names it, or the Leader when the run draws the
      // Leader's cursor (it runs in Main's session of the Task), as on the Leader's card.
      const runRequester: DesktopApprovalAction['requester'] =
        caller !== undefined
          ? approvalWorkerRequester(desktopControlWorkers.get(spec), undefined)
          : desktopSession === undefined
            ? undefined
            : { leader: true };
      // The windows a desktop-control run reported, as the executable printed them, name those
      // windows on the Task's later cards (display only).
      const rememberWindows = (): void => {
        if (roots !== undefined)
          rememberDesktopControlWindows(_context.taskId, spec.argv, toolOutput.text().stdout);
      };
      const hooks = {
        ...(screenshotRun ? { privateScreenshotOutput: true as const } : {}),
        ...(control.signal === undefined ? {} : { signal: control.signal }),
        ...(roots === undefined ? {} : { desktopControlWorkspaceRoots: roots }),
        // Set only by an app-wide Task grant, for the executable to check window ids against.
        ...(roots === undefined || control.desktopControlExpectedWindowOwner === undefined
          ? {}
          : { desktopControlExpectedWindowOwner: control.desktopControlExpectedWindowOwner }),
        ...(desktopSession === undefined ? {} : { desktopControlSession: desktopSession }),
        beforeSpawn: () => {
          const sandboxMode = executionSpecSandboxMode(spec);
          if (
            sandboxMode === 'full' &&
            command.canUseFullAccessCommand?.(_context, control.callId) !== true
          )
            throw new CommandRunnerError(
              'EXECUTION_SPEC_INVALID',
              'フルアクセスの権限が変更されたため、コマンドを実行しませんでした。',
            );
          if (
            sandboxMode === 'escalated' &&
            ((command.commandEscalation?.(_context) ?? 'ask') !== 'ask' ||
              (control.authorizationDecision !== 'allow_once' &&
                control.authorizationDecision !== 'allow_task' &&
                control.commandAuthority !== 'auto_review'))
          )
            throw new CommandRunnerError(
              'EXECUTION_SPEC_INVALID',
              'サンドボックス外での実行許可を確認できませんでした。',
            );
          if (control.checkProjectSettings?.() === false)
            throw new CommandRunnerError(
              'EXECUTION_SPEC_INVALID',
              'プロジェクトの権限設定が変わったため、このコマンドを停止しました。',
            );
          // A run the Full access preset allowed without a card is judged again here, just before
          // its process starts: after the Task's session was prepared and its turn in the Task's
          // order came, both of which can take long. Back to ask or auto meanwhile (or a Turn that
          // ended, a policy epoch that moved), and nothing starts; the run is recorded as failed.
          if (
            control.desktopControlAuthority === 'access_preset_full' &&
            control.desktopControlAuthorityValid?.() !== true
          )
            throw new CommandRunnerError(
              'EXECUTION_SPEC_INVALID',
              '権限がフルアクセスでなくなったため、このデスクトップ操作は実行しなかった（操作は届いていない）。',
            );
          // The Auto review judged this command by what the user said and by its files, whether it or
          // the person then allowed it. Asked again here, after every wait and every other check,
          // with nothing awaited before the process starts.
          if (
            control.commandAuthority === 'auto_review'
              ? control.commandAuthorityValid?.() !== true
              : control.commandAuthorityValid?.() === false
          )
            throw new CommandRunnerError(
              'EXECUTION_SPEC_INVALID',
              describeToolDenial('command_review_stale'),
            );
          command.persistence.beginCommand(
            commandId,
            roots === undefined
              ? undefined
              : desktopControlRunAction(_context.taskId, spec.argv, runRequester),
          );
          // Recorded as the run starts, whether or not it then succeeds: a desktop operation
          // whose outcome is unknown is the one most dangerous to repeat.
          const mode = caller === undefined ? null : desktopControlArgvMode(spec.argv);
          if (mode === 'background' || mode === 'foreground')
            command.workerSideEffect?.(_context.turnId, control.callId);
        },
        onStarted: ({
          pid,
          startedAt,
          processStartIdentity,
        }: {
          pid: number;
          startedAt: number;
          processStartIdentity: string;
        }) => {
          const persisted = command.persistence.startCommand({
            commandId,
            pid,
            processStartTime: processStartIdentity,
            startedAt: new Date(startedAt).toISOString(),
          });
          command.publish(persisted.event);
        },
        ...(screenshotRun
          ? {}
          : { onOverflow: (chunk: CommandOutputChunk) => toolOutput.append(chunk) }),
        onBatch: (chunks: readonly CommandOutputChunk[]) => {
          if (screenshotRun) {
            for (const chunk of chunks) printed[chunk.stream].push(chunk.text);
            return;
          }
          for (const chunk of chunks) toolOutput.append(chunk);
          const events = command.persistence.appendCommandOutputBatch({
            commandId,
            chunks,
            createdAt: new Date().toISOString(),
          });
          for (const event of events) command.publish(event);
        },
      };
      // A screenshot run that ended: its output is stored and shown without the picture, and the
      // picture is held beside the call (`holdScreenshotPicture`), for Main to give the
      // Turn's model where it may. The result says the model has no picture until Main adds it.
      const finishScreenshot = async (result: CommandResult): Promise<Record<string, unknown>> => {
        const stdoutText = printed.stdout.join('');
        const stderr = clipScreenshotStderr(printed.stderr.join(''));
        dropPrinted();
        const output = await prepareScreenshotOutput(stdoutText, result.truncated);
        const chunks = (
          [
            { stream: 'stdout', text: output.stdout },
            { stream: 'stderr', text: stderr },
          ] as const
        )
          .filter(({ text }) => text.length > 0)
          .map(({ stream, text }, index) => ({
            seq: index + 1,
            stream,
            text,
            byteLength: Buffer.byteLength(text, 'utf8'),
          }));
        let outputBytes = 0;
        if (chunks.length > 0 && command.persistence.getCommand(commandId).state === 'running') {
          const events = command.persistence.appendCommandOutputBatch({
            commandId,
            chunks,
            createdAt: new Date().toISOString(),
          });
          for (const event of events) command.publish(event);
          outputBytes = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
        }
        const persisted = completePersistedCommand(command.persistence, commandId, {
          ...result,
          outputBytes,
          truncated: false,
        });
        command.publish(persisted.event);
        const toolResult: Record<string, unknown> = {
          ...result,
          outputBytes,
          stdout: output.stdout,
          stderr,
          truncated: false,
          picture: SCREENSHOT_PICTURE_UNAVAILABLE,
        };
        if (output.picture !== undefined)
          holdScreenshotPicture(
            screenshotCallKey(_context.taskId, _context.turnId, control.callId),
            output.picture,
          );
        return toolResult;
      };
      if (sessions !== undefined) {
        const owner = { taskId: _context.taskId, turnId: _context.turnId };
        const sessionId = randomUUID();
        let backgroundPersisted = false;
        const persistBackground = (): void => {
          if (backgroundPersisted) return;
          backgroundPersisted = true;
          command.persistence.createBackgroundActivity({
            id: sessionId,
            taskId: owner.taskId,
            ownerThreadId: owner.turnId,
            ownerTurnId: owner.turnId,
            kind: 'command',
            wakePolicy: 'nextSafePoint',
            requiredCapabilities: ['shell.execute'],
            volumeQuotaBytes: 1_048_576,
            createdAt: new Date().toISOString(),
          });
          command.persistence.transitionBackgroundActivity(
            sessionId,
            'running',
            new Date().toISOString(),
          );
        };
        if (backgroundSpecs.has(spec)) persistBackground();
        let started: Awaited<ReturnType<ManagedCommandSessions['start']>>;
        // The session keeps only a failure's message; a run that did not get its turn is told to
        // the agent as that (`providerWorkspaceToolFailure`), so its own error is kept here.
        let notRun: DesktopControlQueueError | undefined;
        try {
          // A run of the desktop-control executable is stopped when the Task is archived
          // (`terminateTaskDesktopControl`), whether or not it runs in the Task's session.
          // A screenshot's printed output (the whole picture) is held here only, never kept in
          // the session for `poll_command`.
          const sessionHooks = desktopControlRoots.has(spec)
            ? { ...hooks, desktopControl: true, ...(screenshotRun ? { keepOutput: false } : {}) }
            : hooks;
          started = await sessions.start(
            spec,
            owner,
            desktopSession === undefined
              ? sessionHooks
              : {
                  ...sessionHooks,
                  wrapRun: (run) => {
                    const queued = queuedDesktopControlRun(_context.taskId, run);
                    return (runSpec, options) =>
                      queued(runSpec, options).catch((error: unknown) => {
                        if (error instanceof DesktopControlQueueError) notRun = error;
                        throw error;
                      });
                  },
                },
            sessionId,
          );
        } catch (caught) {
          const error = notRun ?? caught;
          dropPrinted();
          const current = command.persistence.getCommand(commandId);
          if (
            current.state === 'prepared' ||
            current.state === 'starting' ||
            current.state === 'running'
          ) {
            const persisted = command.persistence.completeCommand({
              commandId,
              state: 'failed',
              exitCode: null,
              signal: null,
              outputBytes: current.outputBytes,
              truncated: current.state === 'running',
              finishedAt: new Date().toISOString(),
            });
            command.publish(persisted.event);
          }
          if (backgroundPersisted)
            command.persistence.completeBackgroundActivity({
              activityId: sessionId,
              completionId: randomUUID(),
              outcome: 'failed',
              payload: JSON.stringify({ sessionId, state: 'failed' }),
              outputCursor: 0,
              completedAt: new Date().toISOString(),
            });
          throw error;
        }
        const finalize = (snapshot: Awaited<ReturnType<ManagedCommandSessions['wait']>>): void => {
          const persisted =
            snapshot.result === null
              ? command.persistence.completeCommand({
                  commandId,
                  state: snapshot.state === 'canceled' ? 'canceled' : 'failed',
                  exitCode: null,
                  signal: null,
                  outputBytes: command.persistence.getCommand(commandId).outputBytes,
                  truncated: false,
                  finishedAt: new Date().toISOString(),
                })
              : completePersistedCommand(command.persistence, commandId, snapshot.result);
          command.publish(persisted.event);
          if (!backgroundPersisted) return;
          if (snapshot.state === 'canceled')
            cancelBackgroundActivity(command.persistence, sessionId);
          else
            command.persistence.completeBackgroundActivity({
              activityId: sessionId,
              completionId: randomUUID(),
              outcome: snapshot.state === 'exited' ? 'completed' : 'failed',
              payload: JSON.stringify({
                sessionId: snapshot.sessionId,
                state: snapshot.state,
                result: snapshot.result,
                error: snapshot.error,
              }),
              outputCursor: snapshot.nextCursor,
              completedAt: new Date().toISOString(),
            });
        };
        const observeBackground = (): void => {
          const completion = sessions.wait(started.sessionId, owner).then((snapshot) => {
            finalize(snapshot);
            return (
              snapshot.state === 'exited'
                ? 'succeeded'
                : snapshot.state === 'canceled'
                  ? 'canceled'
                  : 'failed'
            ) satisfies BackgroundToolCompletionState;
          });
          control.onBackgroundCompletion?.(completion);
        };
        if (backgroundSpecs.has(spec)) {
          observeBackground();
          return started;
        }
        // A Team Worker cannot poll a run that went on in the background (its catalog has no
        // `poll_command`), so its desktop-control run is waited for to the end, within a bound;
        // past the bound it is stopped and reported as failed, never left running unseen.
        // A screenshot run is waited for to the end in the same way: its picture is made fit for
        // the model only as it ends, and its output is never left to `poll_command`.
        const workerRun = desktopControlWorkers.has(spec);
        let completed = await sessions
          .waitFor(
            started.sessionId,
            owner,
            screenshotRun
              ? SCREENSHOT_WAIT_MS
              : workerRun
                ? desktopControlWorkerWaitMs(spec.argv)
                : (waits.get(spec) ?? foregroundToBackgroundMs),
            0,
            desktopControlRoots.has(spec) ? undefined : control.signal,
          )
          .catch((error: unknown) => {
            // Stop already signaled the owned process tree. Release this tool's wait immediately,
            // but retain the command record until the supervisor confirms termination.
            if (control.signal?.aborted) {
              void sessions
                .wait(started.sessionId, owner)
                .then(finalize)
                .catch(() =>
                  secureLogger.warn(
                    'Canceled command finalization failed',
                    {},
                    { event: 'command_cancel_finalize_failed' },
                  ),
                );
            }
            throw error;
          });
        let overran = false;
        if (completed === null && (workerRun || screenshotRun)) {
          overran = true;
          sessions.terminate(started.sessionId, owner);
          completed = await sessions.wait(started.sessionId, owner);
        }
        if (completed === null) {
          persistBackground();
          observeBackground();
          return sessions.poll(started.sessionId, owner);
        }
        if (screenshotRun && !overran && completed.result !== null) {
          try {
            return await finishScreenshot(completed.result);
          } catch (error) {
            dropPrinted();
            failOpenRecord();
            throw error;
          }
        }
        // Whatever else ended the run, nothing of a screenshot's printed output is kept.
        if (screenshotRun) dropPrinted();
        const persisted =
          completed.result === null
            ? command.persistence.completeCommand({
                commandId,
                state: completed.state === 'canceled' ? 'canceled' : 'failed',
                exitCode: null,
                signal: null,
                outputBytes: screenshotRun
                  ? 0
                  : command.persistence.getCommand(commandId).outputBytes,
                truncated: false,
                finishedAt: new Date().toISOString(),
              })
            : completePersistedCommand(
                command.persistence,
                commandId,
                screenshotRun ? { ...completed.result, outputBytes: 0 } : completed.result,
              );
        command.publish(persisted.event);
        if (overran && screenshotRun)
          throw new Error(
            `画面を撮る操作が ${Math.round(SCREENSHOT_WAIT_MS / 1000)} 秒以内に終わらなかったため、止めた。画面の中身は snapshot で読む。`,
          );
        if (overran)
          throw new Error(
            `デスクトップ操作が ${Math.round(desktopControlWorkerWaitMs(spec.argv) / 1000)} 秒以内に終わらなかったため、止めた。操作が届いたかは分からない。snapshot で状態を確かめてから続ける。`,
          );
        if (completed.result === null)
          throw new Error(completed.error ?? 'Managed command failed before completion');
        rememberWindows();
        return {
          ...completed.result,
          ...toolOutput.text(),
          ...toolOutput.hint(spec, completed.result),
          truncated: commandToolTruncated(completed.result.truncated, toolOutput.truncated),
        };
      }
      try {
        // A run in the Task's session waits for its turn, and may run once more when it was not
        // delivered (`desktop-control-queue.ts`); every other run is as it always was.
        const result =
          desktopSession === undefined
            ? await commandRunner.run(spec, hooks)
            : await queuedDesktopControlRun(_context.taskId, (runSpec, options) =>
                commandRunner.run(runSpec, options),
              )(spec, hooks);
        if (screenshotRun) return await finishScreenshot(result);
        const persisted = completePersistedCommand(command.persistence, commandId, result);
        command.publish(persisted.event);
        rememberWindows();
        return {
          ...result,
          ...toolOutput.text(),
          ...toolOutput.hint(spec, result),
          truncated: commandToolTruncated(result.truncated, toolOutput.truncated),
        };
      } catch (error) {
        dropPrinted();
        const current = command.persistence.getCommand(commandId);
        if (
          current.state === 'prepared' ||
          current.state === 'starting' ||
          current.state === 'running'
        ) {
          const persisted = command.persistence.completeCommand({
            commandId,
            state: 'failed',
            exitCode: null,
            signal: null,
            outputBytes: current.outputBytes,
            truncated: current.state === 'running',
            finishedAt: new Date().toISOString(),
          });
          command.publish(persisted.event);
        }
        throw error;
      }
    },
  });
}

export function registerManagedCommandControlTools(
  broker: ToolBroker,
  sessions: ManagedCommandSessions,
  command?: CommandToolBoundary,
): void {
  broker.registerImplementation({
    toolId: POLL_COMMAND_TOOL.toolId,
    implementationKind: 'built-in',
    execute: async (input, context, control) => {
      const {
        sessionId,
        afterSeq = 0,
        waitMs = 0,
      } = input as { sessionId: string; afterSeq?: number; waitMs?: number };
      validateWaitMs(waitMs);
      if (waitMs > 0) {
        const completed = await sessions.waitFor(
          sessionId,
          context,
          waitMs,
          afterSeq,
          control.signal,
        );
        if (completed !== null) return completed;
      }
      return sessions.poll(sessionId, context, afterSeq);
    },
  });
  broker.registerImplementation({
    toolId: WRITE_STDIN_TOOL.toolId,
    implementationKind: 'built-in',
    // The session's command is resolved before authorization so the approval card names the
    // process the bytes reach. Ownership is checked here too: a session this Turn does not own
    // is refused before any card is raised.
    prepare: (input, context) => {
      const request = input as { sessionId: string; chars: string; close?: boolean };
      // Size first: the pinned schema advertises the cap but does not enforce string bounds, and a
      // value the card could not show in full must never reach an approval (Issue #473).
      assertManagedStdinSize(request.chars);
      return createManagedStdinRequest({
        chars: request.chars,
        close: request.close === true,
        command: sessions.commandIdentity(request.sessionId, context),
      });
    },
    // Writes to one session serialize with each other and contend with nothing else. The default
    // claim would be a Workspace-wide write, which this is not: the bytes go to one process.
    resourceClaims: (input) => [
      { key: `command-stdin:${(input as ManagedStdinRequest).sessionId}`, mode: 'write' },
    ],
    execute: (input, context) => {
      const request = input as ManagedStdinRequest;
      return {
        written: sessions.writeStdin(request.sessionId, context, request.chars, request.close),
      };
    },
  });
  broker.registerImplementation({
    toolId: TERMINATE_COMMAND_TOOL.toolId,
    implementationKind: 'built-in',
    execute: (input, context) => {
      const sessionId = (input as { sessionId: string }).sessionId;
      const terminated = sessions.terminate(sessionId, context);
      if (terminated)
        command?.persistence.transitionBackgroundActivity(
          sessionId,
          'canceled',
          new Date().toISOString(),
        );
      return { terminated };
    },
  });
}

/**
 * Records a stopped background run's activity as canceled. A permission change cancels the Task's
 * activities in persistence before it stops their runs (`quarantineBackgroundForPolicyEpoch`), so
 * the activity of a run stopped that way is already canceled; it stays as it is, and the run's end
 * is not recorded over it a second time. (The Task's archive is refused while one of its commands
 * runs, issue #1225, so it stops none; a desktop-control run that slipped through is stopped by
 * `endArchivedTaskDesktopControl` after the archive canceled its activity.)
 */
function cancelBackgroundActivity(
  persistence: CommandToolBoundary['persistence'],
  activityId: string,
): void {
  try {
    persistence.transitionBackgroundActivity(activityId, 'canceled', new Date().toISOString());
  } catch (error) {
    secureLogger.info(
      'Background activity of a stopped command had already ended',
      { error: error instanceof Error ? error.message : String(error) },
      { event: 'managed_command.background_activity_already_ended' },
    );
  }
}

export function commandToolTruncated(
  runnerTruncated: boolean,
  outputBufferTruncated: boolean,
): boolean {
  return runnerTruncated || outputBufferTruncated;
}

/**
 * What an allowed desktop-control run does, with the parts it names read from the same records its
 * card and the app-wide Task grant read (`desktopControlSessionReadScope`), for its timeline row
 * only: a run the app-wide grant allowed has no card that names them. Read as the run starts, so
 * before the run itself can change those records. Nothing decides on it; a run that only prints
 * names no part, and one whose parts cannot be read is shown as not confirmed, as before. With
 * `requester` (who asked, as Main bound the call), the row also says whose run it was, a run that
 * only prints included; without it the row is as before.
 */
export function desktopControlRunAction(
  taskId: string,
  argv: readonly string[],
  requester?: DesktopApprovalAction['requester'],
): DesktopApprovalAction | undefined {
  try {
    const whose = requester === undefined ? {} : { requester };
    if (desktopControlArgvIsInert(argv))
      return requester === undefined
        ? undefined
        : { ...desktopControlApprovalAction(argv, { names: false }), ...whose };
    const readScope = desktopControlSessionReadScope(taskId, argv);
    return {
      ...desktopControlApprovalAction(
        argv,
        readScope === null ? { taskId, names: false } : { taskId, ...readScope },
      ),
      ...whose,
    };
  } catch {
    // Never in the way of the run: its row is then described without the names, as before.
    return undefined;
  }
}

function completePersistedCommand(
  persistence: Pick<PersistenceClient, 'completeCommand'>,
  commandId: string,
  result: CommandResult,
) {
  return persistence.completeCommand({
    commandId,
    state: result.canceled ? 'canceled' : 'exited',
    exitCode: result.exitCode,
    signal: result.signal,
    outputBytes: result.outputBytes,
    truncated: result.truncated,
    finishedAt: new Date().toISOString(),
  });
}

export function startMockTurnCatalog(
  broker: ToolBroker,
  context: ToolExecutionContext,
): ToolCatalogSnapshot {
  return broker.startTurn(context, 'mock');
}

export function createEmptyToolCatalogSnapshot(
  providerId: string,
  workspaceId: string | null,
): ToolCatalogSnapshot {
  return new ToolRegistry().createSnapshot({ providerId, workspaceId });
}
