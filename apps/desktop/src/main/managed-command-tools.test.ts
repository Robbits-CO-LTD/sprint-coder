import { existsSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolBroker, type ManagedToolLifecycleEvent } from './tool-broker';
import {
  ToolRegistry,
  transitionBackgroundActivity,
  type BackgroundActivityState,
  type Capability,
} from '@sprint-coder/domain';
import {
  COMMAND_RUNNER_TOOL,
  MANAGED_EXEC_COMMAND_TOOL,
  POLL_COMMAND_TOOL,
  TERMINATE_COMMAND_TOOL,
  WRITE_STDIN_TOOL,
  commandResultScope,
  desktopControlWorkerWaitMs,
  registerCommandRunnerTool,
  registerManagedCommandControlTools,
  type CommandToolBoundary,
} from './default-tools';
import { MANAGED_STDIN_MAX_CHARACTERS } from './managed-command-stdin';
import { CommandRunner, CommandRunnerError, type CommandResult } from './command-runner';
import * as commandRunnerModule from './command-runner';
import * as desktopControlModule from './desktop-control';
import {
  configureDesktopControlTeamCursors,
  endDesktopControlSession,
  endDesktopControlSessions,
  markDesktopControlWorker,
  resetDesktopControlSessions,
} from './desktop-control-session';
import {
  DESKTOP_CONTROL_QUEUE_WAIT_MS,
  DesktopControlQueueError,
  desktopControlQueueState,
} from './desktop-control-queue';
import { registerTeamTools, TEAM_TOOLS } from './team-tools';
import type { TeamCoordinator } from './team-coordinator';
import { ManagedCommandSessions } from './managed-command-sessions';
import { probeSandboxRunner } from './sandbox-runner';
import { ProviderWorkspaceTools } from './provider-workspace-tools';
import { getTrustedWindowsSystemDirectory } from './prepared-execution-image';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function createCommandBoundary(workspace: string) {
  const commandRows = new Map<
    string,
    {
      state: string;
      outputBytes: number;
      pid: number | null;
      startedAt: string | null;
      finishedAt: string | null;
    }
  >();
  const backgroundTransitions: string[] = [];
  const backgroundCompletions: Parameters<
    CommandToolBoundary['persistence']['completeBackgroundActivity']
  >[0][] = [];
  const publish = vi.fn();
  const boundary = {
    persistence: {
      readTurnWorkspaceSet: () => ({
        source: 'task' as const,
        projectId: null,
        primaryRootId: 'root-a',
        roots: [
          {
            rootId: 'root-a',
            path: workspace,
            label: 'Workspace',
            role: 'primary' as const,
            status: 'available' as const,
          },
        ],
        digest: 'a'.repeat(64),
      }),
      getTurnWorkspaceRootIdentities: () => new Map(),
      prepareCommand: (input: { id: string }) => {
        const row = {
          state: 'prepared',
          outputBytes: 0,
          pid: null,
          startedAt: null,
          finishedAt: null,
        };
        commandRows.set(input.id, row);
        return { id: input.id, ...row } as never;
      },
      beginCommand: (id: string) => {
        commandRows.get(id)!.state = 'starting';
        return { id, ...commandRows.get(id)! } as never;
      },
      startCommand: vi.fn(
        ({
          commandId,
          pid,
          startedAt,
        }: Parameters<CommandToolBoundary['persistence']['startCommand']>[0]) => {
          const row = commandRows.get(commandId)!;
          row.state = 'running';
          row.pid = pid;
          row.startedAt = startedAt;
          return { command: {} as never, event: {} as never };
        },
      ),
      appendCommandOutput: () => ({}) as never,
      appendCommandOutputBatch: ({
        commandId,
        chunks,
      }: {
        commandId: string;
        chunks: readonly { byteLength: number }[];
      }) => {
        commandRows.get(commandId)!.outputBytes += chunks.reduce(
          (sum, chunk) => sum + chunk.byteLength,
          0,
        );
        return [];
      },
      completeCommand: vi.fn(
        ({
          commandId,
          state,
          finishedAt,
        }: Parameters<CommandToolBoundary['persistence']['completeCommand']>[0]) => {
          const row = commandRows.get(commandId)!;
          row.state = state;
          row.finishedAt = finishedAt;
          return { command: {} as never, event: { type: 'command.completed' } as never };
        },
      ),
      getCommand: (id: string) => ({ id, ...commandRows.get(id)! }) as never,
      createBackgroundActivity: () => ({}) as never,
      transitionBackgroundActivity: (_id: string, state: string) => {
        backgroundTransitions.push(state);
        return {} as never;
      },
      completeBackgroundActivity: vi.fn(
        (
          input: Parameters<CommandToolBoundary['persistence']['completeBackgroundActivity']>[0],
        ) => {
          backgroundCompletions.push(input);
          backgroundTransitions.push(input.outcome);
          return {} as never;
        },
      ),
    },
    publish,
  } as unknown as CommandToolBoundary;
  return { boundary, commandRows, backgroundTransitions, backgroundCompletions, publish };
}

describe('managed command delivery and Windows Git approval (#1625)', () => {
  const owner = { taskId: 'task', turnId: 'turn', workspaceId: 'workspace', policyEpoch: 1 };
  async function setup(mode = 'managed', executionRunner?: CommandRunner) {
    const workspace = await mkdtemp(join(tmpdir(), 'sc-managed-'));
    roots.push(workspace);
    const fixture = createCommandBoundary(workspace);
    const boundary: CommandToolBoundary = {
      ...fixture.boundary,
      canUseFullAccessCommand: () => mode === 'full' || mode === 'external cwd',
      workerFor: () => (mode === 'worker' ? { workerId: 'worker', roots: [workspace] } : undefined),
    };
    const prepare = vi.spyOn(boundary.persistence, 'prepareCommand');
    const append = vi.spyOn(boundary.persistence, 'appendCommandOutputBatch');
    const runner = new CommandRunner({ sandboxed: mode !== 'unsandboxed' });
    const sessions = new ManagedCommandSessions(executionRunner ?? runner);
    const start = vi.spyOn(sessions, 'start');
    const registry = new ToolRegistry();
    registry.register(MANAGED_EXEC_COMMAND_TOOL);
    registry.register(COMMAND_RUNNER_TOOL);
    const approvals = new Map<string, unknown>();
    const events: ManagedToolLifecycleEvent[] = [];
    const broker = new ToolBroker(
      registry,
      () => 1,
      ({ input, callId }) => {
        approvals.set(callId, input);
        return { decision: 'allow', reason: 'test' };
      },
      (event) => events.push(event),
    );
    registerCommandRunnerTool(broker, runner, boundary, MANAGED_EXEC_COMMAND_TOOL, sessions);
    registerCommandRunnerTool(broker, runner, boundary, COMMAND_RUNNER_TOOL);
    broker.startTurn(owner, 'grok');
    const dispatch = (
      callId: string,
      executable: string,
      argv: string[],
      providerName = 'exec_command',
      cwd?: string,
    ) => {
      const consume = vi.fn((output: unknown) => output);
      const result = broker.dispatch(
        {
          ...owner,
          callId,
          providerName,
          input: { executable, argv, purpose: 'test', ...(cwd ? { cwd } : {}) },
        },
        consume,
      );
      return { result, consume };
    };
    return {
      ...fixture,
      workspace,
      runner,
      sessions,
      approvals,
      prepare,
      append,
      start,
      events,
      dispatch,
    };
  }

  it
    .runIf(process.platform === 'win32')
    .each(['direct', 'unsandboxed', 'full', 'multiple roots', 'worker', 'external cwd'])(
    'does not issue the opt-in for %s',
    async (mode) => {
      const { boundary, sessions, dispatch } = await setup(mode);
      const external = await mkdtemp(join(process.cwd(), '.sc-external-'));
      roots.push(external);
      const single = boundary.persistence.readTurnWorkspaceSet('turn')!;
      if (mode === 'multiple roots')
        boundary.persistence.readTurnWorkspaceSet = () => ({
          ...single,
          roots: [
            ...single.roots,
            { ...single.roots[0]!, path: external, rootId: 'b', role: 'secondary' },
          ],
        });
      const prepare = vi
        .spyOn(commandRunnerModule, 'prepareExecutionSpec')
        .mockRejectedValueOnce(new Error('observed prepare'));
      try {
        const { result } = dispatch(
          mode,
          'git',
          ['--version'],
          mode === 'direct' ? 'run_command' : 'exec_command',
          mode === 'external cwd' ? external : undefined,
        );
        await expect(result).rejects.toThrow('observed prepare');
        expect(
          prepare.mock.calls[0]![0].allowProtectedWindowsSingleLinkGitVersionProbe,
        ).toBeUndefined();
        // Network is part of the sandbox; a run outside it needs no such grant.
        expect(prepare.mock.calls[0]![0].allowOutboundNetwork).toBe(mode === 'multiple roots');
      } finally {
        prepare.mockRestore();
        await sessions.dispose();
      }
    },
  );

  it('does not opt in on a desktop launch prepared again by name', async () => {
    const { dispatch, sessions } = await setup();
    const original = commandRunnerModule.prepareExecutionSpec;
    const prepare = vi.spyOn(commandRunnerModule, 'prepareExecutionSpec');
    const desktop = vi
      .spyOn(desktopControlModule, 'isDesktopControlExecutable')
      .mockReturnValue(true);
    const launch = vi
      .spyOn(desktopControlModule, 'desktopControlLaunchByName')
      .mockReturnValue({ argv: ['launch', process.execPath] });
    try {
      prepare
        .mockImplementationOnce(original)
        .mockRejectedValueOnce(new Error('observed second prepare'));
      await expect(
        dispatch('desktop', process.execPath, ['launch', 'Test']).result,
      ).rejects.toThrow('observed second prepare');
      expect(
        prepare.mock.calls[1]![0].allowProtectedWindowsSingleLinkGitVersionProbe,
      ).toBeUndefined();
    } finally {
      prepare.mockRestore();
      desktop.mockRestore();
      launch.mockRestore();
      await sessions.dispose();
    }
  });

  const installed =
    process.platform === 'win32' && process.env['SPRINT_CODER_TEST_PROTECTED_WINDOWS_GIT'] === '1'
      ? ['Program Files', 'Program Files (x86)']
          .map((dir) =>
            join(parse(getTrustedWindowsSystemDirectory()).root, dir, 'Git', 'cmd', 'git.exe'),
          )
          .find((path) => existsSync(path) && statSync(path).nlink === 1)
      : undefined;
  it.runIf(installed !== undefined).each(['git', installed!] as const)(
    'binds the approval for %s and refuses non-sandboxed sessions before launch',
    async (executable) => {
      const other = new CommandRunner({ sandboxed: false });
      const { workspace, boundary, approvals, prepare, sessions, dispatch, start } = await setup(
        'managed',
        other,
      );
      vi.stubEnv('PATH', dirname(installed!));
      const begin = vi.spyOn(boundary.persistence, 'beginCommand');
      try {
        const base = { executable, argv: ['--version'], workspacePath: workspace };
        const ordinary = await commandRunnerModule.prepareExecutionSpec(base);
        const probe = await commandRunnerModule.prepareExecutionSpec({
          ...base,
          allowProtectedWindowsSingleLinkGitVersionProbe: true,
        });
        expect(probe.executionIdentityDigest).not.toBe(ordinary.executionIdentityDigest);
        await expect(dispatch('version', executable, base.argv).result).rejects.toThrow(
          'original sandbox',
        );
        const approved = approvals.get('version');
        expect(approved).toBe(prepare.mock.calls[0]![0].spec);
        expect(approved).toBe(start.mock.calls[0]![0]);
        expect(approved).toMatchObject({ executionIdentityDigest: probe.executionIdentityDigest });
        expect(begin).not.toHaveBeenCalled();
        expect(boundary.persistence.startCommand).not.toHaveBeenCalled();
        expect(sessions.activeTaskSessionCount(owner.taskId)).toBe(0);
      } finally {
        vi.unstubAllEnvs();
        await sessions.dispose();
      }
    },
  );

  it('delivers each foreground result once and keeps queued, running, canceled and failed calls distinct', async () => {
    const {
      runner,
      sessions,
      prepare,
      start,
      dispatch,
      append,
      publish,
      commandRows,
      events,
      boundary,
    } = await setup();
    const settled = vi.fn();
    sessions.onSessionSettled(settled);
    let finish = () => {};
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(runner, 'run').mockImplementation(async (spec, options = {}) => {
      const id = spec.argv[1]!;
      if (id === 'failure') throw new Error('launch failed');
      options.beforeSpawn?.();
      options.onStarted?.({
        executionId: id,
        pid: 123,
        startedAt: Date.now(),
        processStartIdentity: id,
        executionImageDigest: 'a'.repeat(64),
        executionImageIdentity: id,
      });
      if (id === 'stop') await gate;
      const text = id === 'empty' ? '' : id;
      if (text)
        await options.onBatch?.([{ seq: 1, stream: 'stdout', text, byteLength: text.length }]);
      const canceled = options.signal?.aborted === true;
      return {
        executionId: id,
        exitCode: id === 'nonzero' ? 7 : 0,
        signal: null,
        canceled,
        termination: canceled ? 'cooperative' : 'natural',
        durationMs: 1,
        outputBytes: text.length,
        truncated: false,
      };
    });
    const run = (id: string) => dispatch(id, process.execPath, ['-e', id]);
    const verify = (id: string, state: string, exitCode: number | null, stdout: string) => {
      const row = prepare.mock.calls.find(([input]) => input.callId === id)![0];
      const sessionId = start.mock.calls.find(([spec]) => spec === row.spec)![3]!;
      expect(sessions.poll(sessionId, owner).state).toBe(state);
      expect(commandRows.get(row.id)?.state).toBe(state);
      expect(
        append.mock.calls
          .filter(([batch]) => batch.commandId === row.id)
          .flatMap(([batch]) => batch.chunks.map((chunk) => chunk.text))
          .join(''),
      ).toBe(stdout);
      const complete = vi.mocked(boundary.persistence.completeCommand).mock;
      const index = complete.calls.findIndex(([input]) => input.commandId === row.id);
      expect(complete.calls[index]![0]).toMatchObject({
        state,
        exitCode,
        outputBytes: stdout.length,
      });
      const event = complete.results[index]!.value.event;
      expect(event.type).toBe('command.completed');
      expect(publish.mock.calls.filter(([published]) => published === event)).toHaveLength(1);
    };
    try {
      for (const id of ['version', 'second', 'nonzero', 'empty']) {
        const { result, consume } = run(id);
        const exitCode = id === 'nonzero' ? 7 : 0;
        const stdout = id === 'empty' ? '' : id;
        await expect(result).resolves.toMatchObject({ stdout, exitCode, canceled: false });
        expect(consume).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ stdout, exitCode }),
        );
        verify(id, 'exited', exitCode, stdout);
        expect(sessions.activeTaskSessionCount(owner.taskId)).toBe(0);
      }
      const stopping = run('stop');
      await vi.waitFor(() => expect(boundary.persistence.startCommand).toHaveBeenCalledTimes(5));
      const failure = run('failure');
      const failed = expect(failure.result).rejects.toThrow('launch failed');
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({ callId: 'failure', state: 'queued' }),
        ),
      );
      expect(commandRows.get(prepare.mock.calls[4]![0].id)?.state).toBe('running');
      expect(commandRows.get(prepare.mock.calls[5]![0].id)?.state).toBe('prepared');
      expect(start).toHaveBeenCalledTimes(5);
      const stopped = sessions.terminateTaskCommands(owner.taskId);
      finish();
      await stopped;
      await expect(stopping.result).resolves.toMatchObject({ canceled: true, exitCode: 0 });
      expect(stopping.consume).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ canceled: true, stdout: 'stop' }),
      );
      await failed;
      verify('stop', 'canceled', 0, 'stop');
      verify('failure', 'failed', null, '');
      expect(failure.consume).not.toHaveBeenCalled();
      expect(settled).toHaveBeenCalledTimes(6);
      expect(boundary.persistence.completeCommand).toHaveBeenCalledTimes(6);
      expect(sessions.activeTaskSessionCount(owner.taskId)).toBe(0);
    } finally {
      finish();
      await sessions.dispose();
    }
  });
});

describe('managed command policy changes (issue #885)', () => {
  it.skipIf(process.platform !== 'win32')(
    'writes across directories outside AppContainer in Windows Full Access',
    async () => {
      expect((await probeSandboxRunner()).available).toBe(true);
      // On Windows the OS temporary directory is normally inside protected AppData.
      const fixture = await mkdtemp(join(process.cwd(), '.sprint-coder-full-command-'));
      roots.push(fixture);
      const workspace = join(fixture, 'workspace');
      const external = join(fixture, 'external');
      await Promise.all([mkdir(workspace), mkdir(external)]);
      const { boundary } = createCommandBoundary(workspace);
      let fullAccess = false;
      const tools = new ProviderWorkspaceTools({
        workspaceFor: () => boundary.persistence.readTurnWorkspaceSet('turn-full-command'),
        rootIdentityFor: () => undefined,
        policyEpochFor: () => 1,
        authorizer: () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
        command: { ...boundary, canUseFullAccessCommand: () => fullAccess },
      });
      tools.setCommandSandboxAvailable(true);
      const owner = {
        taskId: 'task-full-command',
        turnId: 'turn-full-command',
        workspaceId: 'a'.repeat(64),
        policyEpoch: 1,
      };
      tools.startTurn(owner, 'claude');
      const execute = (callId: string, destination: string) =>
        tools.broker.dispatch({
          ...owner,
          callId,
          providerName: 'exec_command',
          input: {
            cwd: external,
            executable: process.execPath,
            argv: [
              '-e',
              'require("node:fs").writeFileSync(process.argv[1], "scope-ok");',
              destination,
            ],
            purpose: 'Verify external command directory on Windows',
          },
        });
      try {
        await expect(execute('outside-denied', 'scoped.txt')).rejects.toThrow();
        fullAccess = true;
        await expect(execute('outside-allowed', 'scoped.txt')).resolves.toMatchObject({
          exitCode: 0,
        });
        expect(await readFile(join(external, 'scoped.txt'), 'utf8')).toBe('scope-ok');
        const sibling = join(workspace, 'unscoped.txt');
        expect(await execute('sibling-allowed', sibling)).toMatchObject({ exitCode: 0 });
        expect(await readFile(sibling, 'utf8')).toBe('scope-ok');
      } finally {
        await tools.dispose();
      }
    },
  );

  it.skipIf(process.platform !== 'darwin')(
    'permits sandbox network but keeps credential denies until Full Access',
    async () => {
      expect((await probeSandboxRunner()).available).toBe(true);
      const fixture = await mkdtemp(join(tmpdir(), 'sprint-coder-full-command-'));
      roots.push(fixture);
      const workspace = join(fixture, 'workspace');
      const external = join(fixture, 'external');
      const protectedDirectory = join(fixture, '.codex');
      await Promise.all([mkdir(workspace), mkdir(external), mkdir(protectedDirectory)]);
      await writeFile(join(workspace, 'source.txt'), 'Skill fixture');
      const credentialFixtures = [
        join(external, '.ENV.local'),
        join(external, '.npmrc'),
        join(external, '.config', 'gcloud', 'adc.json'),
        join(fixture, 'protected', 'token'),
        join(fixture, 'protected', 'service-account.example.json'),
        join(fixture, 'protected', 'Library', 'Keychains', 'login.keychain-db'),
      ];
      for (const path of credentialFixtures) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, 'Synthetic protected file');
      }
      await mkdir(join(external, 'node_modules', 'js-tokens'), { recursive: true });
      await writeFile(
        join(external, 'node_modules', 'js-tokens', 'index.js'),
        'Dependency fixture',
      );
      await mkdir(join(external, 'src', 'token'), { recursive: true });
      await writeFile(join(external, 'src', 'token', 'lexer.rs'), 'Source fixture');
      const server = createServer((_request, response) => response.end('network-ok'));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a test port');
      const url = `http://127.0.0.1:${address.port}/`;
      const { boundary } = createCommandBoundary(workspace);
      let fullAccess = false;
      const tools = new ProviderWorkspaceTools({
        workspaceFor: () => boundary.persistence.readTurnWorkspaceSet('turn-full-command'),
        rootIdentityFor: () => undefined,
        policyEpochFor: () => 1,
        authorizer: () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
        command: { ...boundary, canUseFullAccessCommand: () => fullAccess },
      });
      tools.setCommandSandboxAvailable(true);
      const owner = {
        taskId: 'task-full-command',
        turnId: 'turn-full-command',
        workspaceId: 'a'.repeat(64),
        policyEpoch: 1,
      };
      tools.startTurn(owner, 'claude');
      const execute = (callId: string, cwd: string, executable: string, argv: string[]) =>
        tools.broker.dispatch({
          ...owner,
          callId,
          providerName: 'exec_command',
          input: { cwd, executable, argv, purpose: 'Verify command scope' },
        });
      const copyArgs = [join(workspace, 'source.txt'), 'copied.txt'];
      const curlArgs = ['--silent', '--show-error', '--max-time', '3', url];
      try {
        await expect(execute('outside-denied', external, '/bin/cp', copyArgs)).rejects.toThrow();
        await expect(
          execute('network-sandbox', workspace, '/usr/bin/curl', curlArgs),
        ).resolves.toMatchObject({ exitCode: 0, stdout: 'network-ok' });
        for (const [index, path] of credentialFixtures.entries()) {
          const blocked = await execute(`credential-denied-${index}`, workspace, '/bin/cat', [
            path,
          ]);
          expect(blocked).not.toMatchObject({ exitCode: 0 });
          expect(blocked).toMatchObject({
            stdout: '',
            hint: expect.stringContaining('escalate:true'),
          });
        }
        fullAccess = true;
        await expect(
          execute('outside-allowed', external, '/bin/cp', copyArgs),
        ).resolves.toMatchObject({ exitCode: 0 });
        expect(await readFile(join(external, 'copied.txt'), 'utf8')).toBe('Skill fixture');
        await expect(
          execute('network-allowed', external, '/usr/bin/curl', curlArgs),
        ).resolves.toMatchObject({
          exitCode: 0,
          stdout: 'network-ok',
        });
        await expect(
          execute('credential-full', external, '/bin/cat', [credentialFixtures[0]!]),
        ).resolves.toMatchObject({ exitCode: 0, stdout: 'Synthetic protected file' });
        await expect(
          execute('dependency-allowed', external, '/bin/cat', ['node_modules/js-tokens/index.js']),
        ).resolves.toMatchObject({ exitCode: 0, stdout: 'Dependency fixture' });
        await expect(
          execute('token-directory-allowed', external, '/bin/cat', ['src/token/lexer.rs']),
        ).resolves.toMatchObject({ exitCode: 0, stdout: 'Source fixture' });
        await expect(
          execute('token-directory-writable', external, '/bin/cp', [
            'src/token/lexer.rs',
            'src/token/second.rs',
          ]),
        ).resolves.toMatchObject({ exitCode: 0 });
        await expect(
          execute('protected-allowed', protectedDirectory, '/bin/cp', copyArgs),
        ).resolves.toMatchObject({ exitCode: 0 });
        const siblingWrite = await execute('sibling-allowed', external, '/bin/cp', [
          'copied.txt',
          join(workspace, 'unscoped.txt'),
        ]);
        expect(siblingWrite).toMatchObject({ exitCode: 0 });
        expect(await readFile(join(workspace, 'unscoped.txt'), 'utf8')).toBe('Skill fixture');
      } finally {
        await tools.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it('executes a real command with output and exit status after changing policy during the Turn', async ({
    skip,
  }) => {
    const sandbox = await probeSandboxRunner();
    if (
      process.platform === 'linux' &&
      sandbox.reason === 'bubblewrap_landlock_seccomp_probe_failed'
    )
      skip('Linux host does not support the sandbox filesystem boundary probe');
    expect(sandbox.available).toBe(true);
    const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-policy-command-'));
    roots.push(workspace);
    const { boundary, commandRows } = createCommandBoundary(workspace);
    let epoch = 1;
    const authorizedEpochs: number[] = [];
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => boundary.persistence.readTurnWorkspaceSet('turn-policy-command'),
      rootIdentityFor: () => undefined,
      policyEpochFor: () => epoch,
      authorizer: ({ context }) => {
        authorizedEpochs.push(context.policyEpoch);
        return { decision: 'allow', reason: 'test', beforeExecute: () => true };
      },
      command: boundary,
    });
    tools.setCommandSandboxAvailable(true);
    const owner = {
      taskId: 'task-policy-command',
      turnId: 'turn-policy-command',
      workspaceId: 'a'.repeat(64),
      policyEpoch: 1,
    };
    tools.startTurn(owner, 'codex');
    const call = (callId: string) =>
      tools.broker.dispatch({
        ...owner,
        callId,
        providerName: 'exec_command',
        input: {
          executable:
            process.platform === 'win32'
              ? join(getTrustedWindowsSystemDirectory(), 'cmd.exe')
              : process.platform === 'linux'
                ? '/bin/sh'
                : '/bin/echo',
          argv:
            process.platform === 'win32'
              ? ['/d', '/s', '/c', 'echo policy-command-ok']
              : process.platform === 'linux'
                ? ['-c', "printf 'policy-command-ok\\n'"]
                : ['policy-command-ok'],
          purpose: 'verify command execution after a policy change',
        },
      });
    try {
      await expect(call('before-change')).resolves.toMatchObject({
        exitCode: 0,
        stdout: expect.stringContaining('policy-command-ok'),
      });
      epoch = 2;
      await tools.policyEpochChanged(owner.taskId);
      await expect(call('after-change')).resolves.toMatchObject({
        exitCode: 0,
        stdout: expect.stringContaining('policy-command-ok'),
      });
      expect(authorizedEpochs).toEqual([1, 2]);
      expect([...commandRows.values()].map(({ state }) => state)).toEqual(['exited', 'exited']);
    } finally {
      await tools.dispose();
    }
  });
});

describe('managed command root selection (issue #840)', () => {
  it('runs in the secondary root when cwd is an absolute path inside it and rootId is omitted', async () => {
    const primary = await mkdtemp(join(tmpdir(), 'sprint-coder-command-root-a-'));
    const secondary = await mkdtemp(join(tmpdir(), 'sprint-coder-command-root-b-'));
    roots.push(primary, secondary);
    const registry = new ToolRegistry();
    registry.register(MANAGED_EXEC_COMMAND_TOOL);
    const { boundary } = createCommandBoundary(primary);
    const single = boundary.persistence.readTurnWorkspaceSet('turn')!;
    boundary.persistence.readTurnWorkspaceSet = () => ({
      ...single,
      roots: [
        single.roots[0]!,
        {
          rootId: 'root-b',
          path: secondary,
          label: 'b',
          role: 'secondary',
          status: 'available',
        },
      ],
    });
    const runner = new CommandRunner();
    const sessions = new ManagedCommandSessions(runner);
    const prepare = vi
      .spyOn(commandRunnerModule, 'prepareExecutionSpec')
      .mockRejectedValueOnce(new Error('stop after root selection'));
    const broker = new ToolBroker(
      registry,
      () => 1,
      () => ({ decision: 'allow', reason: 'test' }),
    );
    registerCommandRunnerTool(broker, runner, boundary, MANAGED_EXEC_COMMAND_TOOL, sessions);
    const owner = {
      taskId: 'task-command-root',
      turnId: 'turn-command-root',
      workspaceId: 'workspace-command-root',
      policyEpoch: 1,
    };
    broker.startTurn(owner, 'grok');
    try {
      await expect(
        broker.dispatch({
          ...owner,
          callId: 'exec-secondary',
          providerName: 'exec_command',
          input: {
            executable: process.execPath,
            argv: ['-e', ''],
            cwd: secondary,
            purpose: 'secondary root cwd',
          },
        }),
      ).rejects.toThrow('stop after root selection');
      expect(prepare).toHaveBeenCalledWith(
        expect.objectContaining({ rootId: 'root-b', workspacePath: secondary, cwd: secondary }),
      );
    } finally {
      prepare.mockRestore();
      await sessions.dispose();
    }
  });
});

describe('desktop control Workspace roots', () => {
  it('hands the Turn roots to the runner only for desktop control allowed on its card, by Full access or touching no other app', async () => {
    const primary = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-roots-a-'));
    const secondary = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-roots-b-'));
    roots.push(primary, secondary);
    const registry = new ToolRegistry();
    registry.register(MANAGED_EXEC_COMMAND_TOOL);
    registry.register(COMMAND_RUNNER_TOOL);
    const { boundary } = createCommandBoundary(primary);
    const single = boundary.persistence.readTurnWorkspaceSet('turn')!;
    boundary.persistence.readTurnWorkspaceSet = () => ({
      ...single,
      roots: [
        single.roots[0]!,
        { rootId: 'root-b', path: secondary, label: 'b', role: 'secondary', status: 'available' },
      ],
    });
    const result: CommandResult = {
      executionId: 'execution',
      exitCode: 0,
      signal: null,
      canceled: false,
      termination: 'natural',
      durationMs: 1,
      outputBytes: 0,
      truncated: false,
    };
    const managedRunner = new CommandRunner({ sandboxed: true });
    const directRunner = new CommandRunner({ sandboxed: true });
    const managedRun = vi.spyOn(managedRunner, 'run').mockResolvedValue(result);
    const directRun = vi.spyOn(directRunner, 'run').mockResolvedValue(result);
    const sessions = new ManagedCommandSessions(managedRunner);
    // What the person chose on the card; `undefined` is a preset or policy allow with no card.
    let approvalDecision: 'allow_once' | 'allow_task' | undefined = 'allow_once';
    // Set by the ApprovalCoordinator for a desktop-control run the Full access preset allowed.
    let fullAccess = false;
    const broker = new ToolBroker(
      registry,
      () => 1,
      () => ({
        decision: 'allow',
        reason: 'test',
        beforeExecute: () => true,
        ...(approvalDecision === undefined ? {} : { approvalDecision }),
        ...(fullAccess ? { desktopControlAuthority: 'access_preset_full' as const } : {}),
      }),
    );
    registerCommandRunnerTool(broker, managedRunner, boundary, MANAGED_EXEC_COMMAND_TOOL, sessions);
    registerCommandRunnerTool(broker, directRunner, boundary, COMMAND_RUNNER_TOOL);
    const owner = {
      taskId: 'task-desktop-roots',
      turnId: 'turn-desktop-roots',
      workspaceId: 'workspace-desktop-roots',
      policyEpoch: 1,
    };
    broker.startTurn(owner, 'grok');
    let input = { executable: process.execPath, argv: ['list-windows'], purpose: 'desktop roots' };
    const expected = expect.objectContaining({
      desktopControlWorkspaceRoots: [primary, secondary],
    });
    const dispatchAll = async (suffix: string) => {
      for (const [callId, providerName, background] of [
        ['exec-foreground', 'exec_command', false],
        ['exec-background', 'exec_command', true],
        ['run-command', 'run_command', false],
      ] as const)
        await broker.dispatch({
          ...owner,
          callId: `${callId}-${suffix}`,
          providerName,
          input: { ...input, ...(background ? { background } : {}) },
        });
      await vi.waitFor(() => expect(managedRun).toHaveBeenCalledTimes(2));
    };
    // Prepared as the shipped desktop control (by its sealed bytes); the runner is mocked here.
    const desktop = vi
      .spyOn(desktopControlModule, 'isDesktopControlExecutable')
      .mockReturnValue(true);
    try {
      await dispatchAll('once');
      expect(desktop).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringMatching(/^[a-f0-9]{64}$/u),
      );
      expect(managedRun.mock.calls.map(([, options]) => options)).toEqual([expected, expected]);
      expect(directRun).toHaveBeenCalledExactlyOnceWith(expect.anything(), expected);

      approvalDecision = 'allow_task';
      managedRun.mockClear();
      directRun.mockClear();
      await dispatchAll('task');
      expect(directRun).toHaveBeenCalledExactlyOnceWith(expect.anything(), expected);

      // Any other preset or policy allow never lets a command out of the sandbox.
      approvalDecision = undefined;
      managedRun.mockClear();
      directRun.mockClear();
      await dispatchAll('preset');
      for (const [, options] of [...managedRun.mock.calls, ...directRun.mock.calls])
        expect(options).not.toHaveProperty('desktopControlWorkspaceRoots');

      // The Full access preset's allow of a desktop-control run does, with no card.
      fullAccess = true;
      managedRun.mockClear();
      directRun.mockClear();
      await dispatchAll('full');
      expect(managedRun.mock.calls.map(([, options]) => options)).toEqual([expected, expected]);
      expect(directRun).toHaveBeenCalledExactlyOnceWith(expect.anything(), expected);
      fullAccess = false;

      // A run that only prints the guides or the status needs no card, and runs outside the
      // sandbox with the roots, judged again on the sealed argv.
      for (const argv of [['status'], ['skills', 'get', 'desktop']]) {
        input = { ...input, argv };
        managedRun.mockClear();
        directRun.mockClear();
        await dispatchAll(`inert-${argv.join('-')}`);
        expect(managedRun.mock.calls.map(([, options]) => options)).toEqual([expected, expected]);
        expect(directRun).toHaveBeenCalledExactlyOnceWith(expect.anything(), expected);
      }

      // Any other command never gets the roots, even when the person allowed it on its card, or
      // when it has the same arguments as a desktop-control status check.
      desktop.mockReturnValue(false);
      for (const decision of ['allow_once', 'allow_task', undefined, 'full'] as const) {
        approvalDecision = decision === 'full' ? undefined : decision;
        fullAccess = decision === 'full';
        managedRun.mockClear();
        directRun.mockClear();
        await dispatchAll(`ordinary-${decision ?? 'preset'}`);
        expect(directRun).toHaveBeenCalledOnce();
        for (const [, options] of [...managedRun.mock.calls, ...directRun.mock.calls])
          expect(options).not.toHaveProperty('desktopControlWorkspaceRoots');
      }
    } finally {
      desktop.mockRestore();
      await broker.dispose();
      await sessions.dispose();
      managedRun.mockRestore();
      directRun.mockRestore();
    }
  });

  // Not on macOS: there `launch` keeps the name it was given (the executable resolves it) and
  // refuses a path, so no argument is replaced. `desktop-control.test.ts` covers that lookup.
  it.skipIf(process.platform === 'darwin')(
    'seals a launch by name with the Start menu path before the card, and runs that path',
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-launch-name-'));
      roots.push(workspace);
      const registry = new ToolRegistry();
      registry.register(COMMAND_RUNNER_TOOL);
      const { boundary } = createCommandBoundary(workspace);
      const result: CommandResult = {
        executionId: 'execution',
        exitCode: 0,
        signal: null,
        canceled: false,
        termination: 'natural',
        durationMs: 1,
        outputBytes: 0,
        truncated: false,
      };
      const runner = new CommandRunner({ sandboxed: true });
      const run = vi.spyOn(runner, 'run').mockResolvedValue(result);
      // What the card is raised for: the input the authorizer sees.
      const carded: unknown[] = [];
      const broker = new ToolBroker(
        registry,
        () => 1,
        (request) => {
          carded.push(request.input);
          return {
            decision: 'allow',
            reason: 'test',
            beforeExecute: () => true,
            approvalDecision: 'allow_once',
          };
        },
      );
      registerCommandRunnerTool(broker, runner, boundary, COMMAND_RUNNER_TOOL);
      const owner = {
        taskId: 'task-launch-name',
        turnId: 'turn-launch-name',
        workspaceId: 'workspace-launch-name',
        policyEpoch: 1,
      };
      broker.startTurn(owner, 'grok');
      // An absolute path outside the Workspace as this OS reads one, since the replaced arguments
      // are judged again with the checks of an absolute path.
      const path =
        process.platform === 'win32'
          ? 'C:\\Program Files\\RabbitMail\\rabbitmail-desktop.exe'
          : '/opt/RabbitMail/rabbitmail-desktop';
      const desktop = vi
        .spyOn(desktopControlModule, 'isDesktopControlExecutable')
        .mockReturnValue(true);
      const byName = vi
        .spyOn(desktopControlModule, 'desktopControlLaunchByName')
        .mockImplementation((argv) =>
          argv[1] === 'RabbitMail'
            ? { argv: ['launch', path] }
            : argv[1] === 'Missing'
              ? { refusal: 'デスクトップ操作の実行を拒否した: 見つからない。' }
              : null,
        );
      try {
        await broker.dispatch({
          ...owner,
          callId: 'launch-name',
          providerName: 'run_command',
          input: { executable: process.execPath, argv: ['launch', 'RabbitMail'], purpose: 'open' },
        });
        expect(carded).toEqual([expect.objectContaining({ argv: ['launch', path] })]);
        expect(run).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ argv: ['launch', path] }),
          expect.anything(),
        );
        expect(run.mock.calls[0]![0]).toBe(carded[0]);

        // A name the Start menu does not settle is refused before any card.
        await expect(
          broker.dispatch({
            ...owner,
            callId: 'launch-missing',
            providerName: 'run_command',
            input: { executable: process.execPath, argv: ['launch', 'Missing'], purpose: 'open' },
          }),
        ).rejects.toThrow('見つからない');
        expect(carded).toHaveLength(1);
      } finally {
        desktop.mockRestore();
        byName.mockRestore();
        run.mockRestore();
        await broker.dispose();
      }
    },
  );

  it.skipIf(
    process.platform !== 'win32' || desktopControlModule.resolveDesktopControlCommand() === null,
  )(
    'runs the shipped guides and status outside the sandbox without a decision of the person',
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-inert-'));
      roots.push(workspace);
      const registry = new ToolRegistry();
      registry.register(COMMAND_RUNNER_TOOL);
      const { boundary } = createCommandBoundary(workspace);
      // What the ApprovalCoordinator returns for such a run: an allow with no card behind it.
      const broker = new ToolBroker(
        registry,
        () => 1,
        () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
      );
      registerCommandRunnerTool(
        broker,
        new CommandRunner({ sandboxed: true }),
        boundary,
        COMMAND_RUNNER_TOOL,
      );
      const owner = {
        taskId: 'task-desktop-inert',
        turnId: 'turn-desktop-inert',
        workspaceId: 'workspace-desktop-inert',
        policyEpoch: 1,
      };
      broker.startTurn(owner, 'grok');
      const executable = desktopControlModule.resolveDesktopControlCommand()!;
      const dispatch = (callId: string, argv: string[]) =>
        broker.dispatch({
          ...owner,
          callId,
          providerName: 'run_command',
          input: { executable, argv, purpose: 'desktop guides' },
        }) as Promise<{ exitCode: number; stdout: string }>;
      try {
        // Both guides at once, as the agent asks for them at the start of a Turn, and the status,
        // which fails inside the sandbox (no home folder there).
        const results = await Promise.all([
          dispatch('guide-desktop', ['skills', 'get', 'desktop']),
          dispatch('guide-platform', ['skills', 'get', 'platform']),
          dispatch('status', ['status']),
        ]);
        for (const result of results) {
          expect(result.exitCode).toBe(0);
          expect(JSON.parse(result.stdout)).toMatchObject({ ok: true });
        }
      } finally {
        await broker.dispose();
      }
    },
    60_000,
  );

  it('with the Task’s cursors on, starts the Task’s session once and runs the Leader in it', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-session-'));
    roots.push(workspace);
    const registry = new ToolRegistry();
    registry.register(COMMAND_RUNNER_TOOL);
    const { boundary, commandRows } = createCommandBoundary(workspace);
    const runner = new CommandRunner({ sandboxed: true });
    let startExit = 0;
    const run = vi.spyOn(runner, 'run').mockImplementation(async (spec, options = {}) => {
      if (spec.argv[0] === 'session' && spec.argv[1] === 'start')
        await options.onBatch?.([
          {
            seq: 0,
            stream: 'stdout',
            text: JSON.stringify({ ok: true, data: { session_id: 'run-77' } }),
            byteLength: 1,
          },
        ]);
      return {
        executionId: 'execution',
        exitCode: spec.argv[1] === 'start' ? startExit : 0,
        signal: null,
        canceled: false,
        termination: 'natural',
        durationMs: 1,
        outputBytes: 0,
        truncated: false,
      };
    });
    const authorize = vi.fn(() => ({
      decision: 'allow' as const,
      reason: 'test',
      beforeExecute: () => true,
      approvalDecision: 'allow_once' as const,
    }));
    const broker = new ToolBroker(registry, () => 1, authorize);
    registerCommandRunnerTool(broker, runner, boundary, COMMAND_RUNNER_TOOL);
    const owner = {
      taskId: 'task-desktop-session',
      turnId: 'turn-desktop-session',
      workspaceId: 'workspace-desktop-session',
      policyEpoch: 1,
    };
    broker.startTurn(owner, 'grok');
    const dispatch = (callId: string, argv: string[]) =>
      broker.dispatch({
        ...owner,
        callId,
        providerName: 'run_command',
        input: { executable: process.execPath, argv, purpose: 'desktop session' },
      });
    const calls = () =>
      run.mock.calls.map(([spec, options]) => ({
        argv: spec.argv,
        session: options?.desktopControlSession,
        roots: options?.desktopControlWorkspaceRoots,
      }));
    const desktop = vi
      .spyOn(desktopControlModule, 'isDesktopControlExecutable')
      .mockReturnValue(true);
    const leader = { id: 'run-77', agentId: 'leader' };
    try {
      // Off: the runs are exactly as before, `--session` included, and Main runs nothing itself.
      await dispatch('off', ['--session', 'mine', 'list-windows']);
      expect(calls()).toEqual([
        { argv: ['--session', 'mine', 'list-windows'], session: undefined, roots: [workspace] },
      ]);
      // How long the cursors stay drawn is Main's alone, with the cursors off as well.
      await expect(
        dispatch('off-linger', ['cursor-overlay', 'enable', '--linger-ms', '30000']),
      ).rejects.toThrow('--linger-ms は付けない');
      expect(calls()).toHaveLength(1);
      run.mockClear();

      configureDesktopControlTeamCursors(true);
      // A run whose session cannot be started does not start, and its command is failed.
      startExit = 1;
      await expect(dispatch('no-session', ['list-windows'])).rejects.toThrow('実行しなかった');
      expect(calls().map(({ argv }) => argv[0])).toEqual(['session', 'session']);
      expect([...commandRows.values()].at(-1)?.state).toBe('failed');
      run.mockClear();
      startExit = 0;

      await dispatch('first', ['list-windows']);
      await dispatch('second', ['click', '@s1:e1']);
      expect(calls()).toEqual([
        {
          argv: [
            'session',
            'start',
            '--name',
            'sprint-coder',
            '--cursor',
            '--multi-agent',
            '--no-trace',
          ],
          session: undefined,
          roots: [workspace],
        },
        {
          argv: [
            'cursor-overlay',
            'enable',
            '--label',
            'Leader',
            '--accent',
            '#2563EB',
            '--linger-ms',
            '30000',
          ],
          session: leader,
          roots: [workspace],
        },
        { argv: ['list-windows'], session: leader, roots: [workspace] },
        { argv: ['click', '@s1:e1'], session: leader, roots: [workspace] },
      ]);
      // A run that only prints stays out of the session.
      run.mockClear();
      await dispatch('inert', ['status']);
      expect(calls()).toEqual([{ argv: ['status'], session: undefined, roots: [workspace] }]);

      // The agent may not choose a session or agent id, nor manage sessions or cursors itself.
      run.mockClear();
      authorize.mockClear();
      for (const argv of [
        ['click', '@s1:e1', '--session', 'run-77'],
        ['--agent-id', 'w1', 'click', '@s1:e1'],
        ['session', 'end'],
        ['cursor-overlay', 'disable'],
        ['cursor-overlay', 'enable', '--linger-ms', '30000'],
      ])
        await expect(dispatch(`refused-${argv.join('-')}`, argv)).rejects.toThrow(
          'デスクトップ操作の実行を拒否した',
        );
      expect(authorize).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();

      // Quitting ends the Task's session through the same runner.
      await endDesktopControlSessions();
      expect(calls()).toEqual([
        { argv: ['session', 'end', 'run-77'], session: undefined, roots: [workspace] },
      ]);
    } finally {
      desktop.mockRestore();
      resetDesktopControlSessions();
      run.mockRestore();
      await broker.dispose();
    }
  });

  it('runs only desktop control for a Team Worker the Leader marked, as that Worker’s cursor', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-worker-'));
    roots.push(workspace);
    const registry = new ToolRegistry();
    registry.register(COMMAND_RUNNER_TOOL);
    const { boundary, commandRows } = createCommandBoundary(workspace);
    // The Worker's isolated worktree: outside the parent's Workspace, and writable by the Worker.
    const worktree = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-worktree-'));
    roots.push(worktree);
    // A worktree whose root is given through a link (a junction on Windows, a symlink elsewhere),
    // as macOS's temp folder is (`/var` → `/private/var`), and a link from outside every root into
    // a worktree. Neither may make an executable in the worktree read as outside it.
    const linkBase = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-links-'));
    roots.push(linkBase);
    const realWorktree = join(linkBase, 'real-worktree');
    await mkdir(realWorktree);
    await writeFile(join(realWorktree, 'tool.exe'), '');
    const linkedRoot = join(linkBase, 'linked-worktree');
    const outsideLink = join(linkBase, 'outside-link');
    for (const link of [linkedRoot, outsideLink])
      symlinkSync(realWorktree, link, process.platform === 'win32' ? 'junction' : 'dir');
    // A link inside the worktree to a folder outside every root: as written, it is in the worktree.
    const elsewhere = join(linkBase, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, 'outside.exe'), '');
    const insideLink = join(realWorktree, 'to-elsewhere');
    symlinkSync(elsewhere, insideLink, process.platform === 'win32' ? 'junction' : 'dir');
    // Main's binding of each call: these call ids are a Worker's, any other the Leader's.
    const workers = new Map<string, { workerId: string; roots: readonly string[] }>([
      ['marked', { workerId: 'agent-1', roots: [worktree] }],
      ['linked', { workerId: 'agent-1', roots: [linkedRoot] }],
      ['real', { workerId: 'agent-1', roots: [realWorktree] }],
      ['unmarked', { workerId: 'agent-2', roots: [worktree] }],
      // A Worker call whose Workspace Main could not tell (`managedWorkerOf`).
      ['unbound', { workerId: '', roots: [] }],
    ]);
    // The Worker calls whose run started something that may have taken effect.
    const sideEffects: string[] = [];
    const withWorkers = {
      ...boundary,
      workerFor: (_turnId: string, callId: string) => workers.get(callId.split(':')[0]!),
      workerSideEffect: (_turnId: string, callId: string) => void sideEffects.push(callId),
    } as CommandToolBoundary;
    const runner = new CommandRunner({ sandboxed: true });
    const run = vi.spyOn(runner, 'run').mockImplementation(async (spec, options = {}) => {
      options.beforeSpawn?.();
      if (spec.argv[1] === 'start')
        await options.onBatch?.([
          {
            seq: 0,
            stream: 'stdout',
            text: JSON.stringify({ ok: true, data: { session_id: 'run-9' } }),
            byteLength: 1,
          },
        ]);
      return {
        executionId: 'execution',
        exitCode: 0,
        signal: null,
        canceled: false,
        termination: 'natural',
        durationMs: 1,
        outputBytes: 0,
        truncated: false,
      };
    });
    const authorize = vi.fn(() => ({
      decision: 'allow' as const,
      reason: 'test',
      beforeExecute: () => true,
      approvalDecision: 'allow_once' as const,
    }));
    const broker = new ToolBroker(registry, () => 1, authorize);
    registerCommandRunnerTool(broker, runner, withWorkers, COMMAND_RUNNER_TOOL);
    const owner = {
      taskId: 'task-desktop-worker',
      turnId: 'turn-desktop-worker',
      workspaceId: 'workspace-desktop-worker',
      policyEpoch: 1,
    };
    broker.startTurn(owner, 'grok');
    let n = 0;
    const dispatch = (who: string, argv: string[], extra: Record<string, unknown> = {}) =>
      broker.dispatch({
        ...owner,
        callId: `${who}:${(n += 1)}`,
        providerName: 'run_command',
        input: { executable: process.execPath, argv, purpose: 'desktop worker', ...extra },
      });
    const desktop = vi
      .spyOn(desktopControlModule, 'isDesktopControlExecutable')
      .mockReturnValue(true);
    try {
      configureDesktopControlTeamCursors(true);
      markDesktopControlWorker(owner.taskId, 'agent-1', 'Checker');
      await dispatch('marked', ['click', '@s1:e1']);
      await dispatch('marked', ['snapshot', '-i']);
      await dispatch('marked', ['click', '@s1:e2']);
      await dispatch('leader', ['click', '@s1:e3']);
      // Each of the Worker's operations, and not its read or the Leader's run, stops its request
      // from being run again from the start (recorded as the run starts).
      expect(sideEffects).toEqual(['marked:1', 'marked:3']);
      expect(
        run.mock.calls.map(([spec, options]) => [
          spec.argv.join(' '),
          options?.desktopControlSession?.agentId,
        ]),
      ).toEqual([
        ['session gc --ended', undefined],
        ['session start --name sprint-coder --cursor --multi-agent --no-trace', undefined],
        ['cursor-overlay enable --label Leader --accent #2563EB --linger-ms 30000', 'leader'],
        ['cursor-overlay enable --label Checker --accent #16A34A --linger-ms 30000', 'agent-1'],
        ['click @s1:e1', 'agent-1'],
        ['snapshot -i', 'agent-1'],
        ['click @s1:e2', 'agent-1'],
        ['click @s1:e3', 'leader'],
      ]);
      // A Worker's run is kept from its own worktree as well as from the parent's Workspace.
      expect(run.mock.calls.at(-2)![1]?.desktopControlWorkspaceRoots).toEqual([
        workspace,
        worktree,
      ]);
      expect(run.mock.calls.at(-1)![1]?.desktopControlWorkspaceRoots).toEqual([workspace]);
      run.mockClear();
      authorize.mockClear();
      if (process.platform === 'darwin') {
        // macOS: `launch` takes an app's name or bundle id only, so a path is refused before any
        // card wherever it points, in the Worker's worktree, in the parent's Workspace or outside.
        for (const path of [
          join(worktree, 'app.exe'),
          join(workspace, 'app.exe'),
          '/usr/bin/xcalc',
          '/opt/RabbitMail/rabbitmail',
        ]) {
          await expect(dispatch('marked', ['launch', path])).rejects.toThrow('パスは渡せない');
          await expect(dispatch('leader', ['launch', path])).rejects.toThrow('パスは渡せない');
        }
        expect(authorize).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
      } else {
        // `launch`: an executable in the Worker's worktree or in the parent's Workspace is refused
        // before any card, and so would the runner refuse it with the roots it is given; one
        // outside both goes on to its card, for the Worker as for the Leader.
        const outside =
          process.platform === 'win32'
            ? [
                'C:\\Windows\\System32\\charmap.exe',
                'C:\\Program Files\\RabbitMail\\rabbitmail.exe',
              ]
            : ['/usr/bin/xcalc', '/opt/RabbitMail/rabbitmail'];
        for (const inside of [join(worktree, 'app.exe'), join(workspace, 'app.exe')]) {
          await expect(dispatch('marked', ['launch', inside])).rejects.toThrow(
            'Workspace の中の実行ファイルは起動できない',
          );
          expect(
            desktopControlModule.desktopControlArgvRefusal(
              ['launch', inside],
              [workspace, worktree],
            ),
          ).toContain('Workspace の中の実行ファイルは起動できない');
        }
        // Without the Worker's roots, its worktree would read as outside: what the fix closes.
        expect(
          desktopControlModule.desktopControlArgvRefusal(
            ['launch', join(worktree, 'app.exe')],
            [workspace],
          ),
        ).toBeNull();
        expect(authorize).not.toHaveBeenCalled();
        for (const path of outside) {
          await dispatch('marked', ['launch', path]);
          await dispatch('leader', ['launch', path]);
        }
        expect(authorize).toHaveBeenCalledTimes(4);
        expect(run.mock.calls.map(([spec]) => spec.argv[0])).toEqual([
          'launch',
          'launch',
          'launch',
          'launch',
        ]);
        run.mockClear();
        authorize.mockClear();
        // Through links: a root given through a link, with the executable named through the link or
        // by its real path, existing or not yet written; and a link from outside into the worktree.
        // Refused before any card, and by the runner's check with the roots it would be given.
        for (const [who, root, inside] of [
          ['linked', linkedRoot, join(linkedRoot, 'app.exe')],
          ['linked', linkedRoot, join(realWorktree, 'app.exe')],
          ['linked', linkedRoot, join(linkedRoot, 'tool.exe')],
          ['linked', linkedRoot, join(realWorktree, 'tool.exe')],
          ['real', realWorktree, join(outsideLink, 'app.exe')],
          ['real', realWorktree, join(outsideLink, 'tool.exe')],
          ['real', realWorktree, join(insideLink, 'outside.exe')],
          ['linked', linkedRoot, join(linkedRoot, 'to-elsewhere', 'outside.exe')],
        ] as const) {
          for (const argv of [
            ['launch', inside],
            ['batch', JSON.stringify([{ command: 'launch', args: { app: inside } }])],
          ]) {
            await expect(dispatch(who, argv)).rejects.toThrow(
              'Workspace の中の実行ファイルは起動できない',
            );
            expect(
              desktopControlModule.desktopControlArgvRefusal(argv, [workspace, root]),
            ).toContain('Workspace の中の実行ファイルは起動できない');
          }
        }
        // The folder the inner link points at is itself outside every root, named by its own path.
        expect(
          desktopControlModule.desktopControlArgvRefusal(
            ['launch', join(elsewhere, 'outside.exe')],
            [workspace, realWorktree],
          ),
        ).toBeNull();
        expect(authorize).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
      }
      // A Worker whose mark is gone by the time its run would start never runs, least of all as
      // the Leader.
      authorize.mockImplementationOnce(() => {
        markDesktopControlWorker(owner.taskId, 'agent-9', 'other', new Set(['agent-9']));
        return {
          decision: 'allow' as const,
          reason: 'test',
          beforeExecute: () => true,
          approvalDecision: 'allow_once' as const,
        };
      });
      await expect(dispatch('marked', ['click', '@s1:e1'])).rejects.toThrow('任されていません');
      expect(run).not.toHaveBeenCalled();
      expect([...commandRows.values()].at(-1)?.state).toBe('failed');
      markDesktopControlWorker(owner.taskId, 'agent-1', 'Checker');
      // Nor does one whose binding lost its Workspace by then (`managedWorkerOf` reads it as an
      // unknown Worker), though the Worker it was prepared for still holds its mark.
      workers.set('rebound', { workerId: 'agent-1', roots: [worktree] });
      authorize.mockImplementationOnce(() => {
        workers.set('rebound', { workerId: '', roots: [] });
        return {
          decision: 'allow' as const,
          reason: 'test',
          beforeExecute: () => true,
          approvalDecision: 'allow_once' as const,
        };
      });
      await expect(dispatch('rebound', ['click', '@s1:e1'])).rejects.toThrow('任されていません');
      expect(run).not.toHaveBeenCalled();
      expect([...commandRows.values()].at(-1)?.state).toBe('failed');
      expect(sideEffects.filter((id) => id.startsWith('rebound:'))).toEqual([]);
      authorize.mockClear();
      // Refused before any card: an unmarked or unbound Worker, a background run, a session the
      // Worker chose, and every other executable.
      for (const [who, argv, extra, reason] of [
        ['unmarked', ['click', '@s1:e1'], {}, '任されていません'],
        ['unbound', ['click', '@s1:e1'], {}, '任されていません'],
        ['unbound', ['snapshot', '-i'], {}, '任されていません'],
        ['unbound', ['status'], {}, '任されていません'],
        ['marked', ['click', '@s1:e1'], { background: true }, 'background'],
        ['marked', ['--session', 'x', 'click', '@s1:e1'], {}, '--session'],
      ] as const)
        await expect(dispatch(who, [...argv], extra)).rejects.toThrow(reason);
      desktop.mockReturnValue(false);
      await expect(dispatch('marked', ['-e', '1'])).rejects.toThrow(
        'デスクトップ操作の実行ファイルだけ',
      );
      // With the cursors off (`=0`), even a marked Worker runs nothing.
      desktop.mockReturnValue(true);
      configureDesktopControlTeamCursors(false);
      await expect(dispatch('marked', ['click', '@s1:e1'])).rejects.toThrow('任されていません');
      expect(authorize).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally {
      desktop.mockRestore();
      resetDesktopControlSessions();
      run.mockRestore();
      await broker.dispose();
    }
  });

  it('waits a Team Worker’s long desktop-control run to its end, and still backgrounds the Leader’s', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-worker-wait-'));
    roots.push(workspace);
    const registry = new ToolRegistry();
    registry.register(MANAGED_EXEC_COMMAND_TOOL);
    const { boundary } = createCommandBoundary(workspace);
    const withWorkers = {
      ...boundary,
      workerFor: (_turnId: string, callId: string) =>
        callId.startsWith('worker:') ? { workerId: 'agent-1', roots: [] } : undefined,
    } as CommandToolBoundary;
    const runner = new CommandRunner({ sandboxed: true });
    // Every run lasts longer than the 50 ms after which a run goes on in the background.
    vi.spyOn(runner, 'run').mockImplementation(async (spec, options = {}) => {
      options.beforeSpawn?.();
      options.onStarted?.({
        executionId: 'execution',
        pid: 1,
        startedAt: Date.now(),
        processStartIdentity: 'identity',
        executionImageDigest: 'a'.repeat(64),
        executionImageIdentity: 'identity',
      });
      const text =
        spec.argv[1] === 'start' ? JSON.stringify({ ok: true, data: { session_id: 'run-5' } }) : '';
      if (spec.argv[0] !== 'session' && spec.argv[0] !== 'cursor-overlay')
        await new Promise((resolve) => setTimeout(resolve, 300));
      await options.onBatch?.([{ seq: 0, stream: 'stdout', text, byteLength: text.length }]);
      return {
        executionId: 'execution',
        exitCode: 0,
        signal: null,
        canceled: false,
        termination: 'natural',
        durationMs: 300,
        outputBytes: 0,
        truncated: false,
      };
    });
    const sessions = new ManagedCommandSessions(runner);
    const broker = new ToolBroker(
      registry,
      () => 1,
      () => ({
        decision: 'allow',
        reason: 'test',
        beforeExecute: () => true,
        approvalDecision: 'allow_once',
      }),
    );
    registerCommandRunnerTool(broker, runner, withWorkers, MANAGED_EXEC_COMMAND_TOOL, sessions, 50);
    const owner = {
      taskId: 'task-desktop-worker-wait',
      turnId: 'turn-desktop-worker-wait',
      workspaceId: 'workspace-desktop-worker-wait',
      policyEpoch: 1,
    };
    broker.startTurn(owner, 'codex');
    const desktop = vi
      .spyOn(desktopControlModule, 'isDesktopControlExecutable')
      .mockReturnValue(true);
    const dispatch = (callId: string) =>
      broker.dispatch({
        ...owner,
        callId,
        providerName: 'exec_command',
        input: { executable: process.execPath, argv: ['click', '@s1:e1'], purpose: 'wait' },
      }) as Promise<Record<string, unknown>>;
    try {
      configureDesktopControlTeamCursors(true);
      markDesktopControlWorker(owner.taskId, 'agent-1', 'Checker');
      // The Worker gets the run's final result, which it could not poll for otherwise.
      const worker = await dispatch('worker:1');
      expect(worker).toMatchObject({ exitCode: 0 });
      expect(worker).not.toHaveProperty('sessionId');
      // The Leader's run goes on in the background as before.
      const leader = await dispatch('leader:1');
      expect(leader).toMatchObject({ state: 'running' });
      expect(leader).toHaveProperty('sessionId');
      await sessions.wait(leader['sessionId'] as string, owner);
    } finally {
      desktop.mockRestore();
      resetDesktopControlSessions();
      await broker.dispose();
      await sessions.dispose();
    }
  });

  it.each([
    ['on', true],
    ['off', false],
  ] as const)(
    'stops the Task’s desktop-control runs gone on in the background when the Task is archived (cursors %s), and leaves its other commands',
    async (_name, cursors) => {
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-archive-'));
      roots.push(workspace);
      const registry = new ToolRegistry();
      registry.register(MANAGED_EXEC_COMMAND_TOOL);
      const { boundary, commandRows } = createCommandBoundary(workspace);
      // The background activities as persistence keeps them, with the same transitions.
      const activities = new Map<string, BackgroundActivityState>();
      const persistence = boundary.persistence as unknown as Record<string, unknown>;
      persistence['createBackgroundActivity'] = ({ id }: { id: string }) => {
        activities.set(id, 'registered');
        return {} as never;
      };
      persistence['transitionBackgroundActivity'] = (
        id: string,
        state: BackgroundActivityState,
      ) => {
        activities.set(id, transitionBackgroundActivity(activities.get(id)!, state));
        return {} as never;
      };
      persistence['completeBackgroundActivity'] = ({
        activityId,
        outcome,
      }: {
        activityId: string;
        outcome: 'completed' | 'failed';
      }) => {
        if (activities.get(activityId) !== 'running')
          throw new Error('Background activity is not running');
        activities.set(activityId, outcome);
        return {} as never;
      };
      // What `setArchived` does to the Task's activities before Main stops anything
      // (`quarantineStaleBackgroundInTransaction`).
      const quarantine = () => {
        for (const [id, state] of activities)
          if (state === 'registered' || state === 'running') activities.set(id, 'canceled');
      };
      const order: string[] = [];
      const signals = new Map<string, AbortSignal>();
      const runner = new CommandRunner({ sandboxed: true });
      const run = vi.spyOn(runner, 'run').mockImplementation(async (spec, options = {}) => {
        const own = spec.argv[0] === 'session' || spec.argv[0] === 'cursor-overlay';
        if (own) {
          order.push(spec.argv.slice(0, 2).join(' '));
          const text = JSON.stringify({ ok: true, data: { session_id: 'run-archive' } });
          await options.onBatch?.([{ seq: 0, stream: 'stdout', text, byteLength: text.length }]);
          return {
            executionId: 'own',
            exitCode: 0,
            signal: null,
            canceled: false,
            termination: 'natural' as const,
            durationMs: 1,
            outputBytes: 0,
            truncated: false,
          };
        }
        options.beforeSpawn?.();
        options.onStarted?.({
          executionId: spec.argv.join(' '),
          pid: 1,
          startedAt: Date.now(),
          processStartIdentity: 'identity',
          executionImageDigest: 'a'.repeat(64),
          executionImageIdentity: 'identity',
        });
        // A long `wait` (or a build): it ends only when it is stopped.
        signals.set(spec.argv.join(' '), options.signal!);
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener('abort', () => resolve(), { once: true }),
        );
        order.push(`stopped ${spec.argv.join(' ')}`);
        return {
          executionId: spec.argv.join(' '),
          exitCode: null,
          signal: null,
          canceled: true,
          termination: 'forced' as const,
          durationMs: 1,
          outputBytes: 0,
          truncated: false,
        };
      });
      const sessions = new ManagedCommandSessions(runner);
      const events: ManagedToolLifecycleEvent[] = [];
      const broker = new ToolBroker(
        registry,
        () => 1,
        () => ({
          decision: 'allow',
          reason: 'test',
          beforeExecute: () => true,
          approvalDecision: 'allow_once',
        }),
        (event) => void events.push(event),
      );
      // A run goes on in the background after 50 ms, as the Leader's does after 10 seconds.
      registerCommandRunnerTool(broker, runner, boundary, MANAGED_EXEC_COMMAND_TOOL, sessions, 50);
      const owner = {
        taskId: `task-desktop-archive-${_name}`,
        turnId: `turn-desktop-archive-${_name}`,
        workspaceId: 'workspace-desktop-archive',
        policyEpoch: 1,
      };
      broker.startTurn(owner, 'codex');
      let desktopNow = true;
      const desktop = vi
        .spyOn(desktopControlModule, 'isDesktopControlExecutable')
        .mockImplementation(() => desktopNow);
      const dispatch = (callId: string, argv: string[]) =>
        broker.dispatch({
          ...owner,
          callId,
          providerName: 'exec_command',
          input: { executable: process.execPath, argv, purpose: 'archive' },
        }) as Promise<Record<string, unknown>>;
      const stateOf = (callId: string) =>
        events.filter((event) => event.callId === callId).map(({ state }) => state);
      try {
        configureDesktopControlTeamCursors(cursors);
        const long = await dispatch('desktop-long', [
          'wait',
          '--element',
          '@s1:e9',
          '--predicate',
          'actionable',
          '--timeout',
          '120000',
        ]);
        expect(long).toMatchObject({ state: 'running' });
        expect(stateOf('desktop-long').at(-1)).toBe('backgrounded');
        desktopNow = false;
        const build = await dispatch('build', ['-e', 'build']);
        expect(build).toMatchObject({ state: 'running' });
        desktopNow = true;
        // With the cursors on, another run of the Task waits for its turn behind the long one.
        const waiting = cursors
          ? dispatch('desktop-waiting', ['click', '@s1:e1']).then(
              () => 'started',
              (error: unknown) => (error as Error).message,
            )
          : undefined;
        if (cursors)
          await vi.waitFor(() =>
            expect(desktopControlQueueState(owner.taskId)).toEqual({ busy: true, waiting: 1 }),
          );

        // The Task is archived: persistence first, then Main (`endArchivedTaskDesktopControl`).
        quarantine();
        await endDesktopControlSession(owner.taskId, () =>
          sessions.terminateTaskDesktopControl(owner.taskId),
        );

        // The background desktop-control run was stopped, as a canceled Turn's is.
        expect(
          signals.get('wait --element @s1:e9 --predicate actionable --timeout 120000')?.aborted,
        ).toBe(true);
        const longSession = long['sessionId'] as string;
        expect(sessions.poll(longSession, owner).state).toBe('canceled');
        // The waiting run never started.
        if (waiting !== undefined) {
          await expect(waiting).resolves.toContain('session が終わったため');
          expect(signals.has('click @s1:e1')).toBe(false);
        }
        // The session ended only after the stopped run had ended.
        expect(order).toEqual(
          cursors
            ? [
                'session gc',
                'session start',
                'cursor-overlay enable',
                'stopped wait --element @s1:e9 --predicate actionable --timeout 120000',
                'session end',
              ]
            : ['stopped wait --element @s1:e9 --predicate actionable --timeout 120000'],
        );
        // Recorded once, as canceled, and the call ends canceled, not failed.
        await vi.waitFor(() => expect(stateOf('desktop-long').at(-1)).toBe('canceled'));
        expect(stateOf('desktop-long').filter((state) => state === 'canceled')).toHaveLength(1);
        const completed = vi
          .mocked(boundary.persistence.completeCommand)
          .mock.calls.filter(([{ state }]) => state === 'canceled');
        expect(completed).toHaveLength(1);
        expect([...commandRows.values()].filter(({ state }) => state === 'canceled')).toHaveLength(
          1,
        );
        expect(activities.get(longSession)).toBe('canceled');
        // The Task's other command goes on, as before.
        const buildSession = build['sessionId'] as string;
        expect(sessions.poll(buildSession, owner).state).toBe('running');
        expect(signals.get('-e build')?.aborted).toBe(false);
        sessions.terminate(buildSession, owner);
        await sessions.wait(buildSession, owner);
      } finally {
        desktop.mockRestore();
        resetDesktopControlSessions();
        run.mockRestore();
        await broker.dispose();
        await sessions.dispose();
      }
    },
  );

  it('records a background run its Turn left as canceled, once, when the person stops the Task’s commands (issue #1225)', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-stop-task-commands-'));
    roots.push(workspace);
    const registry = new ToolRegistry();
    registry.register(MANAGED_EXEC_COMMAND_TOOL);
    const { boundary, commandRows } = createCommandBoundary(workspace);
    const activities = new Map<string, BackgroundActivityState>();
    const persistence = boundary.persistence as unknown as Record<string, unknown>;
    persistence['createBackgroundActivity'] = ({ id }: { id: string }) => {
      activities.set(id, 'registered');
      return {} as never;
    };
    persistence['transitionBackgroundActivity'] = (id: string, state: BackgroundActivityState) => {
      activities.set(id, transitionBackgroundActivity(activities.get(id)!, state));
      return {} as never;
    };
    persistence['completeBackgroundActivity'] = () => {
      throw new Error('a stopped run is not recorded as completed');
    };
    const runner = new CommandRunner({ sandboxed: true });
    const run = vi.spyOn(runner, 'run').mockImplementation(async (spec, options = {}) => {
      options.beforeSpawn?.();
      options.onStarted?.({
        executionId: spec.argv.join(' '),
        pid: 1,
        startedAt: Date.now(),
        processStartIdentity: 'identity',
        executionImageDigest: 'a'.repeat(64),
        executionImageIdentity: 'identity',
      });
      // A dev server: it ends only when it is stopped.
      await new Promise<void>((resolve) =>
        options.signal!.addEventListener('abort', () => resolve(), { once: true }),
      );
      return {
        executionId: spec.argv.join(' '),
        exitCode: null,
        signal: null,
        canceled: true,
        termination: 'forced' as const,
        durationMs: 1,
        outputBytes: 0,
        truncated: false,
      };
    });
    const sessions = new ManagedCommandSessions(runner);
    const broker = new ToolBroker(
      registry,
      () => 1,
      () => ({
        decision: 'allow',
        reason: 'test',
        beforeExecute: () => true,
        approvalDecision: 'allow_once',
      }),
    );
    registerCommandRunnerTool(broker, runner, boundary, MANAGED_EXEC_COMMAND_TOOL, sessions, 50);
    const owner = {
      taskId: 'task-stop-commands',
      turnId: 'turn-left-server',
      workspaceId: 'workspace-stop-commands',
      policyEpoch: 1,
    };
    broker.startTurn(owner, 'codex');
    try {
      const server = (await broker.dispatch({
        ...owner,
        callId: 'dev-server',
        providerName: 'exec_command',
        input: { executable: process.execPath, argv: ['-e', 'serve'], purpose: 'dev server' },
      })) as Record<string, unknown>;
      expect(server).toMatchObject({ state: 'running' });
      // The Turn ends; its dev server goes on in the background.
      broker.finishTurn(owner.taskId, owner.turnId);
      const sessionId = server['sessionId'] as string;
      expect(activities.get(sessionId)).toBe('running');
      expect(sessions.activeTaskSessionCount(owner.taskId)).toBe(1);

      await sessions.terminateTaskCommands(owner.taskId);

      expect(sessions.activeTaskSessionCount(owner.taskId)).toBe(0);
      // The records follow the process: the command and its activity read canceled, once.
      await vi.waitFor(() => expect(activities.get(sessionId)).toBe('canceled'));
      expect([...commandRows.values()].map(({ state }) => state)).toEqual(['canceled']);
    } finally {
      run.mockRestore();
      await broker.dispose();
      await sessions.dispose();
    }
  });

  it('bounds the wait for a Worker’s desktop-control run by the timeouts it names', () => {
    expect(desktopControlWorkerWaitMs(['click', '@s1:e1'])).toBe(60_000);
    expect(desktopControlWorkerWaitMs(['click', '@s1:e1', '--timeout-ms', '90000'])).toBe(105_000);
    expect(desktopControlWorkerWaitMs(['wait', '--window', 'x', '--timeout', '999999'])).toBe(
      300_000,
    );
    expect(
      desktopControlWorkerWaitMs([
        'batch',
        JSON.stringify([{ command: 'wait', args: { event: 'window-opened', timeout: 120000 } }]),
      ]),
    ).toBe(135_000);
  });

  it('refuses desktop-control arguments before a command or card exists', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-refusal-'));
    roots.push(workspace);
    const registry = new ToolRegistry();
    registry.register(COMMAND_RUNNER_TOOL);
    const { boundary, commandRows } = createCommandBoundary(workspace);
    const runner = new CommandRunner({ sandboxed: true });
    const run = vi.spyOn(runner, 'run');
    const authorize = vi.fn(() => ({ decision: 'allow' as const, reason: 'test' }));
    const broker = new ToolBroker(registry, () => 1, authorize);
    registerCommandRunnerTool(broker, runner, boundary, COMMAND_RUNNER_TOOL);
    const owner = {
      taskId: 'task-desktop-refusal',
      turnId: 'turn-desktop-refusal',
      workspaceId: 'workspace-desktop-refusal',
      policyEpoch: 1,
    };
    broker.startTurn(owner, 'grok');
    const desktop = vi
      .spyOn(desktopControlModule, 'isDesktopControlExecutable')
      .mockReturnValue(true);
    try {
      await expect(
        broker.dispatch({
          ...owner,
          callId: 'desktop-mcp',
          providerName: 'run_command',
          input: { executable: process.execPath, argv: ['mcp'], purpose: 'desktop refusal' },
        }),
      ).rejects.toThrow('デスクトップ操作の実行を拒否した: mcp は使えない。');
      expect(authorize).not.toHaveBeenCalled();
      expect(commandRows.size).toBe(0);
      expect(run).not.toHaveBeenCalled();
    } finally {
      desktop.mockRestore();
      await broker.dispose();
    }
  });
});

describe('Team Workers’ desktop control under the Leader’s Turn', () => {
  /**
   * The Leader's Turn as Main binds it: the Team's tools and the command tool on one broker, so a
   * Worker's call shares the Leader's resource gate (`dispatchManagedRuntimeTool`). Runs named
   * `wait` last until the test ends them; every other run ends at once. `sandboxed: false` is a
   * runner without the command sandbox, which places no run in the Task's session or order.
   */
  async function setUp(sandboxed = true) {
    const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-team-gate-'));
    roots.push(workspace);
    const registry = new ToolRegistry();
    for (const definition of TEAM_TOOLS) registry.register(definition);
    registry.register(MANAGED_EXEC_COMMAND_TOOL);
    const { boundary } = createCommandBoundary(workspace);
    const workers = new Map([
      ['w1', 'agent-1'],
      ['w2', 'agent-2'],
    ]);
    const withWorkers = {
      ...boundary,
      workerFor: (_turnId: string, callId: string) => {
        const workerId = workers.get(callId.split(':')[0]!);
        return workerId === undefined ? undefined : { workerId, roots: [] };
      },
    } as CommandToolBoundary;
    const runner = new CommandRunner({ sandboxed });
    const holding: (() => void)[] = [];
    const operations: string[] = [];
    vi.spyOn(runner, 'run').mockImplementation(async (spec, options = {}) => {
      options.beforeSpawn?.();
      options.onStarted?.({
        executionId: 'execution',
        pid: 1,
        startedAt: Date.now(),
        processStartIdentity: 'identity',
        executionImageDigest: 'a'.repeat(64),
        executionImageIdentity: 'identity',
      });
      const own = spec.argv[0] === 'session' || spec.argv[0] === 'cursor-overlay';
      if (!own) operations.push(spec.argv.join(' '));
      if (spec.argv[0] === 'wait') await new Promise<void>((resolve) => holding.push(resolve));
      const text = own ? JSON.stringify({ ok: true, data: { session_id: 'run-gate' } }) : '{}';
      await options.onBatch?.([{ seq: 0, stream: 'stdout', text, byteLength: text.length }]);
      return {
        executionId: 'execution',
        exitCode: 0,
        signal: null,
        canceled: false,
        termination: 'natural',
        durationMs: 1,
        outputBytes: 0,
        truncated: false,
      };
    });
    const sessions = new ManagedCommandSessions(runner);
    const broker = new ToolBroker(
      registry,
      () => 1,
      () => ({
        decision: 'allow',
        reason: 'test',
        beforeExecute: () => true,
        approvalDecision: 'allow_once',
      }),
    );
    // A Team with a Worker at work and no report yet: the Leader's wait long-polls (issue #753).
    const coordinator = {
      listWorkerReports: () => [],
      hasBusyWorkers: () => true,
      quietWorkers: () => [],
      takeOverdueWork: () => [],
    } as unknown as TeamCoordinator;
    registerTeamTools(broker, coordinator, { modelSelectionRequired: () => true });
    registerCommandRunnerTool(broker, runner, withWorkers, MANAGED_EXEC_COMMAND_TOOL, sessions);
    const owner = {
      taskId: 'task-desktop-team-gate',
      turnId: 'turn-desktop-team-gate',
      workspaceId: 'a'.repeat(64),
      policyEpoch: 1,
    };
    broker.startTurn(owner, 'codex');
    vi.spyOn(desktopControlModule, 'isDesktopControlExecutable').mockReturnValue(true);
    configureDesktopControlTeamCursors(true);
    markDesktopControlWorker(owner.taskId, 'agent-1', 'Checker');
    markDesktopControlWorker(owner.taskId, 'agent-2', 'Clicker');
    // Each Worker's results are delivered in their own order, as Main dispatches them.
    const scopes = new Map<string, object>();
    const exec = (callId: string, argv: string[]) => {
      const who = callId.split(':')[0]!;
      const scope = workers.has(who) ? (scopes.get(who) ?? {}) : undefined;
      if (scope !== undefined) scopes.set(who, scope);
      return broker.dispatch({
        ...owner,
        callId,
        providerName: 'exec_command',
        input: { executable: process.execPath, argv, purpose: 'desktop team gate' },
        ...(scope === undefined ? {} : { resultOrderScope: scope }),
      });
    };
    const waitReports = (callId: string, signal: AbortSignal) =>
      broker.dispatch({ ...owner, callId, providerName: 'team_wait_reports', input: {}, signal });
    const dispose = async () => {
      for (const release of holding.splice(0)) release();
      resetDesktopControlSessions();
      vi.restoreAllMocks();
      await broker.dispose();
      await sessions.dispose();
    };
    return { owner, exec, waitReports, operations, holding, dispose };
  }

  it('starts a Worker’s desktop-control run while the Leader waits on its Team', async () => {
    const { exec, waitReports, operations, dispose } = await setUp();
    const leaderWait = new AbortController();
    try {
      const waiting = waitReports('leader:wait', leaderWait.signal).catch(
        (error: unknown) => error,
      );
      // The wait has its claim and long-polls; the Worker's run must not wait it out (~60 s).
      await new Promise((resolve) => setTimeout(resolve, 20));
      const result = await Promise.race([
        exec('w1:1', ['click', '@s1:e1']),
        new Promise((resolve) => setTimeout(() => resolve('held'), 5_000)),
      ]);
      expect(result).toMatchObject({ exitCode: 0 });
      expect(operations).toEqual(['click @s1:e1']);
      leaderWait.abort(new Error('test ends the wait'));
      await waiting;
    } finally {
      leaderWait.abort();
      await dispose();
    }
  });

  it('lets another Worker’s run reach the Task’s order, which turns it away after its wait', async () => {
    const { owner, exec, waitReports, operations, holding, dispose } = await setUp();
    const leaderWait = new AbortController();
    try {
      const waiting = waitReports('leader:wait', leaderWait.signal).catch(
        (error: unknown) => error,
      );
      // Worker 1 holds the desktop with a long `wait`.
      const long = exec('w1:1', ['wait', '150000']);
      await vi.waitFor(() => expect(holding).toHaveLength(1), { timeout: 10_000 });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      // Worker 2's snapshot gets past the Leader's Turn to Main's order, and waits there.
      const snapshot = exec('w2:1', ['snapshot', '-i']).then(
        () => {
          throw new Error('the snapshot should not have run');
        },
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(desktopControlQueueState(owner.taskId).waiting).toBe(1), {
        timeout: 10_000,
      });
      await vi.advanceTimersByTimeAsync(DESKTOP_CONTROL_QUEUE_WAIT_MS);
      const error = await snapshot;
      expect(error).toBeInstanceOf(DesktopControlQueueError);
      expect(operations).toEqual(['wait 150000']);
      vi.useRealTimers();
      holding.splice(0).forEach((release) => release());
      await expect(long).resolves.toMatchObject({ exitCode: 0 });
      leaderWait.abort(new Error('test ends the wait'));
      await waiting;
    } finally {
      vi.useRealTimers();
      leaderWait.abort();
      await dispose();
    }
  });

  it('keeps the Workspace-wide claim of every other command, and of desktop control with the cursors off', async () => {
    const { exec, waitReports, operations, holding, dispose } = await setUp();
    const leaderWait = new AbortController();
    try {
      const waiting = waitReports('leader:wait', leaderWait.signal).catch(
        (error: unknown) => error,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      const calls: Promise<unknown>[] = [];
      for (const [desktop, cursors] of [
        [false, true],
        [true, false],
      ] as const) {
        vi.mocked(desktopControlModule.isDesktopControlExecutable).mockReturnValue(desktop);
        configureDesktopControlTeamCursors(cursors);
        operations.splice(0);
        // The Team's wait holds no Workspace claim, so the Leader's command starts at once…
        calls.push(exec(`leader:${desktop}:1`, ['wait', '1']));
        await vi.waitFor(() => expect(holding).toHaveLength(1), { timeout: 5_000 });
        // …and the next one still waits for it, as every command of the Workspace always did.
        calls.push(exec(`leader:${desktop}:2`, ['click', '@s1:e1']));
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(operations).toEqual(['wait 1']);
        holding.splice(0).forEach((release) => release());
        await vi.waitFor(() => expect(operations).toEqual(['wait 1', 'click @s1:e1']), {
          timeout: 5_000,
        });
      }
      // The Leader's results come back in its calls' order, after its wait's.
      leaderWait.abort(new Error('test ends the wait'));
      await waiting;
      for (const call of calls) await expect(call).resolves.toMatchObject({ exitCode: 0 });
    } finally {
      leaderWait.abort();
      await dispose();
    }
  });

  it('keeps the Workspace-wide claim of desktop control on a runner without the sandbox, cursors on', async () => {
    const { owner, exec, operations, holding, dispose } = await setUp(false);
    try {
      configureDesktopControlTeamCursors(true);
      // Such a run starts no session and takes no turn in the Task's order…
      const first = exec('leader:1', ['wait', '1']);
      await vi.waitFor(() => expect(holding).toHaveLength(1), { timeout: 5_000 });
      expect(desktopControlQueueState(owner.taskId)).toEqual({ busy: false, waiting: 0 });
      // …so the Workspace-wide claim is what still keeps the next run of the Workspace waiting.
      const second = exec('leader:2', ['click', '@s1:e1']);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(operations).toEqual(['wait 1']);
      holding.splice(0).forEach((release) => release());
      await expect(first).resolves.toMatchObject({ exitCode: 0 });
      await expect(second).resolves.toMatchObject({ exitCode: 0 });
      expect(operations).toEqual(['wait 1', 'click @s1:e1']);
    } finally {
      await dispose();
    }
  });
});

describe('managed command startup persistence', () => {
  it.each([
    { state: 'prepared', beforeSpawn: false, background: false, terminationUnconfirmed: true },
    { state: 'starting', beforeSpawn: true, background: false, terminationUnconfirmed: false },
    { state: 'background', beforeSpawn: false, background: true, terminationUnconfirmed: false },
  ])('terminalizes a rejected $state start without spawning', async (scenario) => {
    const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-start-failure-'));
    roots.push(workspace);
    const registry = new ToolRegistry();
    registry.register(MANAGED_EXEC_COMMAND_TOOL);
    const { boundary, commandRows, backgroundTransitions, backgroundCompletions, publish } =
      createCommandBoundary(workspace);
    const runner = new CommandRunner();
    const sessions = new ManagedCommandSessions(runner);
    const run = vi.spyOn(runner, 'run').mockImplementation(async (_spec, options) => {
      if (scenario.beforeSpawn) options?.beforeSpawn?.();
      expect([...commandRows.values()][0]?.state).toBe(
        scenario.beforeSpawn ? 'starting' : 'prepared',
      );
      throw new CommandRunnerError(
        scenario.terminationUnconfirmed ? 'PROCESS_TREE_TERMINATION_FAILED' : 'SPAWN_FAILED',
        'synthetic startup failure',
      );
    });
    const startSession = sessions.start.bind(sessions);
    let startError: unknown;
    const start = vi.spyOn(sessions, 'start').mockImplementation(async (...args) => {
      try {
        return await startSession(...args);
      } catch (error) {
        startError = error;
        throw error;
      }
    });
    const broker = new ToolBroker(
      registry,
      () => 1,
      () => ({
        decision: 'allow',
        reason: 'test',
        beforeExecute: () => true,
      }),
    );
    registerCommandRunnerTool(broker, runner, boundary, MANAGED_EXEC_COMMAND_TOOL, sessions);
    const owner = {
      taskId: 'task-start-failure',
      turnId: 'turn-start-failure',
      workspaceId: 'workspace-start-failure',
      policyEpoch: 1,
    };
    broker.startTurn(owner, 'grok');
    try {
      const error = await broker
        .dispatch({
          ...owner,
          callId: 'exec-start-failure',
          providerName: 'exec_command',
          input: {
            executable: process.execPath,
            argv: ['-e', ''],
            purpose: 'startup persistence contract',
            background: scenario.background,
          },
        })
        .then(
          () => null,
          (failure: unknown) => failure,
        );
      expect(error).toBeInstanceOf(Error);
      expect(error).toBe(startError);
      expect(error).toHaveProperty('message', 'synthetic startup failure');
      expect(run).toHaveBeenCalledOnce();
      expect(commandRows.size).toBe(1);
      expect([...commandRows.values()][0]).toMatchObject({
        state: 'failed',
        outputBytes: 0,
        pid: null,
        startedAt: null,
        finishedAt: expect.any(String),
      });
      expect(Number.isFinite(Date.parse([...commandRows.values()][0]!.finishedAt!))).toBe(true);
      expect(boundary.persistence.startCommand).not.toHaveBeenCalled();
      expect(boundary.persistence.completeCommand).toHaveBeenCalledOnce();
      expect(boundary.persistence.completeCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          state: 'failed',
          exitCode: null,
          signal: null,
          outputBytes: 0,
          truncated: false,
        }),
      );
      expect(publish).toHaveBeenCalledExactlyOnceWith({ type: 'command.completed' });
      if (scenario.background) {
        expect(backgroundTransitions).toEqual(['running', 'failed']);
        expect(backgroundCompletions).toHaveLength(1);
        expect(backgroundCompletions[0]).toMatchObject({
          outcome: 'failed',
          outputCursor: 0,
          completedAt: expect.any(String),
        });
        expect(JSON.parse(backgroundCompletions[0]!.payload)).toEqual({
          sessionId: expect.any(String),
          state: 'failed',
        });
      } else {
        expect(backgroundCompletions).toHaveLength(0);
      }
      expect(sessions.hasActiveTurnSessions(owner)).toBe(scenario.terminationUnconfirmed);
      expect(
        sessions.hasActiveWorkspaceSessions([{ path: workspace, rootIdentityDigest: undefined }]),
      ).toBe(scenario.terminationUnconfirmed);
      if (scenario.terminationUnconfirmed)
        await expect(sessions.terminateTurn(owner)).rejects.toThrow('could not be confirmed');
      else await expect(sessions.terminateTurn(owner)).resolves.toBeUndefined();
    } finally {
      await broker.dispose();
      start.mockRestore();
      run.mockRestore();
    }
  });
});

describe('managed background tool completion', () => {
  it.each([
    {
      scenario: 'explicit success',
      mode: 'explicit',
      outcome: 'exited',
      exitCode: 0,
      stop: 'none',
    },
    { scenario: 'auto nonzero exit', mode: 'auto', outcome: 'exited', exitCode: 7, stop: 'none' },
    {
      scenario: 'explicit failure',
      mode: 'explicit',
      outcome: 'failed',
      exitCode: 0,
      stop: 'none',
    },
    { scenario: 'auto failure', mode: 'auto', outcome: 'failed', exitCode: 0, stop: 'none' },
    { scenario: 'Turn stop', mode: 'explicit', outcome: 'canceled', exitCode: 0, stop: 'turn' },
    { scenario: 'epoch revocation', mode: 'auto', outcome: 'canceled', exitCode: 0, stop: 'task' },
    {
      scenario: 'unconfirmed stop',
      mode: 'explicit',
      outcome: 'failed',
      exitCode: 0,
      stop: 'unconfirmed',
    },
    {
      scenario: 'foreground success',
      mode: 'foreground',
      outcome: 'exited',
      exitCode: 0,
      stop: 'none',
    },
    {
      scenario: 'foreground nonzero exit',
      mode: 'foreground',
      outcome: 'exited',
      exitCode: 7,
      stop: 'none',
    },
    {
      scenario: 'auto terminal poll',
      mode: 'auto-race',
      outcome: 'failed',
      exitCode: 0,
      stop: 'none',
    },
  ])(
    'terminalizes the original background tool after its $scenario completion',
    async (scenario) => {
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-background-completion-'));
      roots.push(workspace);
      const registry = new ToolRegistry();
      registry.register(MANAGED_EXEC_COMMAND_TOOL);
      const { boundary, backgroundTransitions } = createCommandBoundary(workspace);
      const events: ManagedToolLifecycleEvent[] = [];
      let complete!: (result: CommandResult) => void;
      let reject!: (error: Error) => void;
      const completion = new Promise<CommandResult>((resolve, fail) => {
        complete = resolve;
        reject = fail;
      });
      const runner = new CommandRunner();
      // この契約テストは実行対象の封印後から始め、OSプロセスを起動しない。
      const prepare = vi.spyOn(commandRunnerModule, 'prepareExecutionSpec').mockResolvedValueOnce(
        Object.freeze({
          absoluteExecutable: process.execPath,
          argv: Object.freeze(['-e', '']),
          cwdIdentity: Object.freeze({ canonicalPath: workspace }),
        }) as never,
      );
      const run = vi.spyOn(runner, 'run').mockImplementation(async (_spec, options) => {
        options?.beforeSpawn?.();
        await options?.onStarted?.({
          executionId: 'synthetic-execution',
          pid: 123,
          startedAt: Date.now(),
          processStartIdentity: 'synthetic-process-identity',
          executionImageDigest: 'a'.repeat(64),
          executionImageIdentity: 'synthetic-image-identity',
        });
        options?.signal?.addEventListener(
          'abort',
          () => {
            if (scenario.stop === 'unconfirmed')
              reject(
                new CommandRunnerError(
                  'PROCESS_TREE_TERMINATION_FAILED',
                  'synthetic unconfirmed stop',
                ),
              );
            else complete(result);
          },
          { once: true },
        );
        return completion;
      });
      const sessions = new ManagedCommandSessions(runner, 1);
      const waitFor =
        scenario.mode === 'auto-race'
          ? vi.spyOn(sessions, 'waitFor').mockImplementation(async (sessionId, owner) => {
              reject(new Error('synthetic post-start failure'));
              await sessions.wait(sessionId, owner);
              return null;
            })
          : undefined;
      const broker = new ToolBroker(
        registry,
        () => 1,
        () => ({ decision: 'allow', reason: 'test' }),
        (event) => {
          if (event.state === 'succeeded' || event.state === 'failed' || event.state === 'canceled')
            expect(boundary.persistence.completeCommand).toHaveBeenCalledOnce();
          events.push(event);
        },
      );
      registerCommandRunnerTool(broker, runner, boundary, MANAGED_EXEC_COMMAND_TOOL, sessions, 1);
      const owner = {
        taskId: 'task-background-completion',
        turnId: 'turn-background-completion',
        workspaceId: 'workspace-background-completion',
        policyEpoch: 1,
      };
      broker.startTurn(owner, 'grok');
      const result: CommandResult = {
        executionId: 'synthetic-execution',
        exitCode: scenario.exitCode,
        signal: null,
        canceled: scenario.outcome === 'canceled',
        termination: scenario.outcome === 'canceled' ? 'forced' : 'natural',
        durationMs: 1,
        outputBytes: 0,
        truncated: false,
      };
      try {
        if (scenario.mode === 'foreground') complete(result);
        const output = await broker.dispatch({
          ...owner,
          callId: 'original-background-call',
          providerName: 'exec_command',
          input: {
            executable: process.execPath,
            argv: ['-e', ''],
            purpose: 'background completion contract',
            background: scenario.mode === 'explicit',
          },
        });
        if (scenario.mode === 'foreground') {
          expect(output).toMatchObject({ exitCode: scenario.exitCode });
        } else if (scenario.mode !== 'auto-race') {
          expect(output).toMatchObject({ state: 'running' });
          expect(events.at(-1)?.state).toBe('backgrounded');
          broker.finishTurn(owner.taskId, owner.turnId);
          if (scenario.stop === 'turn') await sessions.terminateTurn(owner);
          else if (scenario.stop === 'task') await sessions.terminateTask(owner.taskId);
          else if (scenario.stop === 'unconfirmed')
            await expect(sessions.terminateTurn(owner)).rejects.toThrow('could not be confirmed');
          else if (scenario.outcome === 'failed') reject(new Error('synthetic post-start failure'));
          else complete(result);
        } else expect(output).toMatchObject({ state: 'failed' });
        await vi.waitFor(() => expect(boundary.persistence.completeCommand).toHaveBeenCalledOnce());
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(backgroundTransitions).toEqual(
          scenario.mode === 'foreground'
            ? []
            : ['running', scenario.outcome === 'exited' ? 'completed' : scenario.outcome],
        );
        expect(events.map(({ state }) => state)).toEqual([
          'requested',
          'prepared',
          'awaiting_approval',
          'queued',
          'running',
          ...(['foreground', 'auto-race'].includes(scenario.mode) ? [] : ['backgrounded']),
          scenario.outcome === 'exited' ? 'succeeded' : scenario.outcome,
        ]);
        if (scenario.stop === 'unconfirmed') {
          expect(sessions.hasActiveTurnSessions(owner)).toBe(true);
          await expect(
            sessions.start({} as never, { taskId: 'another-task', turnId: 'another-turn' }),
          ).rejects.toThrow('session limit reached');
          await expect(sessions.terminateTurn(owner)).rejects.toThrow('could not be confirmed');
        } else expect(sessions.hasActiveTurnSessions(owner)).toBe(false);
      } finally {
        complete(result);
        await broker.dispose();
        prepare.mockRestore();
        run.mockRestore();
        waitFor?.mockRestore();
      }
    },
  );
});

describe.runIf(process.platform === 'darwin' || process.platform === 'linux')(
  'managed command tool contract',
  () => {
    it('executes, writes, polls, and enforces Turn ownership through one Broker', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-tools-'));
      roots.push(workspace);
      const registry = new ToolRegistry();
      for (const definition of [
        MANAGED_EXEC_COMMAND_TOOL,
        POLL_COMMAND_TOOL,
        WRITE_STDIN_TOOL,
        TERMINATE_COMMAND_TOOL,
      ])
        registry.register(definition);
      const { boundary, commandRows, backgroundTransitions } = createCommandBoundary(workspace);
      const sessions = new ManagedCommandSessions();
      const broker = new ToolBroker(
        registry,
        () => 1,
        () => ({
          decision: 'allow',
          reason: 'test',
          beforeExecute: () => true,
        }),
      );
      registerCommandRunnerTool(
        broker,
        new CommandRunner({ sandboxed: true }),
        boundary,
        MANAGED_EXEC_COMMAND_TOOL,
        sessions,
        10,
      );
      registerManagedCommandControlTools(broker, sessions, boundary);
      const owner = {
        taskId: 'task-1',
        turnId: 'turn-1',
        workspaceId: 'workspace-1',
        policyEpoch: 1,
      };
      broker.startTurn(owner, 'codex');
      await expect(
        broker.dispatch({
          ...owner,
          callId: 'legacy-boolean-verification-denied',
          providerName: 'exec_command',
          input: {
            executable: '/bin/sh',
            argv: ['-c', 'exit 0'],
            purpose: 'legacy model assertion is not a verification plan',
            verification: true,
          },
        }),
      ).rejects.toThrow('input does not match');
      const started = (await broker.dispatch({
        ...owner,
        callId: 'exec-1',
        providerName: 'exec_command',
        input: {
          executable: '/bin/sh',
          argv: ['-c', 'IFS= read -r value; printf "%s\\n" "$value"'],
          purpose: 'stdin contract',
          background: true,
        },
      })) as { sessionId: string };
      await broker.dispatch({
        ...owner,
        callId: 'stdin-1',
        providerName: 'write_stdin',
        input: { sessionId: started.sessionId, chars: 'hello\n', close: true },
      });
      let snapshot: { state: string; chunks: { text: string }[] };
      do {
        await new Promise((resolve) => setTimeout(resolve, 10));
        snapshot = (await broker.dispatch({
          ...owner,
          callId: `poll-${Date.now()}`,
          providerName: 'poll_command',
          input: { sessionId: started.sessionId },
        })) as typeof snapshot;
      } while (snapshot.state === 'running');
      expect(snapshot.state).toBe('exited');
      expect(snapshot.chunks.map(({ text }) => text).join('')).toContain('hello');
      expect(() =>
        sessions.poll(started.sessionId, { taskId: 'task-2', turnId: 'turn-2' }),
      ).toThrow('owner mismatch');

      const canceled = (await broker.dispatch({
        ...owner,
        callId: 'exec-canceled',
        providerName: 'exec_command',
        input: {
          executable: '/bin/sh',
          argv: ['-c', 'while :; do sleep 1; done'],
          purpose: 'cancel persistence contract',
          background: true,
        },
      })) as { sessionId: string };
      await broker.dispatch({
        ...owner,
        callId: 'terminate-canceled',
        providerName: 'terminate_command',
        input: { sessionId: canceled.sessionId },
      });
      await expect(sessions.wait(canceled.sessionId, owner)).resolves.toMatchObject({
        state: 'canceled',
      });
      await vi.waitFor(() => expect(backgroundTransitions).toContain('canceled'));

      const autoBackgrounded = (await broker.dispatch({
        ...owner,
        callId: 'exec-auto-background',
        providerName: 'exec_command',
        input: {
          executable: '/bin/sh',
          argv: ['-c', 'sleep 0.2; printf done'],
          purpose: 'foreground promotion contract',
        },
      })) as { sessionId: string; state: string };
      expect(autoBackgrounded).toMatchObject({ state: 'running' });
      expect(autoBackgrounded.sessionId).toBeTruthy();
      await expect(
        broker.dispatch({
          ...owner,
          callId: 'poll-prerequisite',
          providerName: 'poll_command',
          input: { sessionId: autoBackgrounded.sessionId, waitMs: 5000 },
        }),
      ).resolves.toMatchObject({
        state: 'exited',
        result: { exitCode: 0, canceled: false },
        chunks: [expect.objectContaining({ text: 'done' })],
      });

      // Providers repeat the executable as argv[0] although the tool contract forbids it (#467).
      // The call is refused before any process starts, and the provider can resend the same work.
      const commandRowsBeforeRejection = commandRows.size;
      await expect(
        broker.dispatch({
          ...owner,
          callId: 'exec-repeated-executable',
          providerName: 'exec_command',
          input: {
            executable: '/bin/sh',
            argv: ['/bin/sh', '-c', 'printf rejected'],
            purpose: 'repeated executable contract',
            background: true,
          },
        }),
      ).rejects.toMatchObject({
        name: 'CommandRunnerError',
        code: 'ARGV_REPEATS_EXECUTABLE',
        message: expect.stringContaining('resend without it'),
      });
      // Nothing was sealed: no command row, and therefore no approval card and no process.
      expect(commandRows.size).toBe(commandRowsBeforeRejection);
      // The Turn survives the rejection: the corrected call runs in the same Turn.
      const resent = (await broker.dispatch({
        ...owner,
        callId: 'exec-resent-executable',
        providerName: 'exec_command',
        input: {
          executable: '/bin/sh',
          argv: ['-c', 'printf resent'],
          purpose: 'repeated executable contract',
          background: true,
        },
      })) as { sessionId: string };
      await expect(sessions.wait(resent.sessionId, owner)).resolves.toMatchObject({
        state: 'exited',
        result: { exitCode: 0 },
      });
      const resentSnapshot = (await broker.dispatch({
        ...owner,
        callId: 'poll-resent-executable',
        providerName: 'poll_command',
        input: { sessionId: resent.sessionId },
      })) as typeof snapshot;
      expect(resentSnapshot.chunks.map(({ text }) => text).join('')).toBe('resent');
      await broker.dispose();
    });

    /**
     * Issue #473: every write to a running command's stdin is authorized like the command it
     * feeds. Polling is unchanged — it mints no new authority, so it never reaches an approval.
     */
    it('authorizes every stdin write and writes nothing when the user refuses', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-stdin-approval-'));
      roots.push(workspace);
      const registry = new ToolRegistry();
      for (const definition of [
        MANAGED_EXEC_COMMAND_TOOL,
        POLL_COMMAND_TOOL,
        WRITE_STDIN_TOOL,
        TERMINATE_COMMAND_TOOL,
      ])
        registry.register(definition);
      const { boundary } = createCommandBoundary(workspace);
      const sessions = new ManagedCommandSessions();
      const authorized: { providerName: string; capabilities: readonly Capability[] }[] = [];
      let stdinDecision: 'allow' | 'deny' = 'deny';
      const broker = new ToolBroker(
        registry,
        () => 1,
        ({ entry }) => {
          // Mirrors ApprovalCoordinator.authorizeTool: a Tool requiring no capability is allowed
          // without ever raising an approval.
          if (entry.requiredCapabilities.length === 0)
            return { decision: 'allow', reason: 'no_capability_required' };
          authorized.push({
            providerName: entry.providerName,
            capabilities: entry.requiredCapabilities,
          });
          if (entry.providerName === 'write_stdin' && stdinDecision === 'deny')
            return { decision: 'deny', reason: 'approval_deny' };
          return { decision: 'allow', reason: 'approval_allow_once', beforeExecute: () => true };
        },
      );
      registerCommandRunnerTool(
        broker,
        new CommandRunner({ sandboxed: true }),
        boundary,
        MANAGED_EXEC_COMMAND_TOOL,
        sessions,
        10,
      );
      registerManagedCommandControlTools(broker, sessions, boundary);
      const owner = {
        taskId: 'task-1',
        turnId: 'turn-1',
        workspaceId: 'workspace-1',
        policyEpoch: 1,
      };
      broker.startTurn(owner, 'codex');
      const started = (await broker.dispatch({
        ...owner,
        callId: 'exec-stdin-approval',
        providerName: 'exec_command',
        input: {
          executable: '/bin/sh',
          argv: ['-c', 'IFS= read -r value; printf "%s" "$value"'],
          purpose: 'stdin approval contract',
          background: true,
        },
      })) as { sessionId: string };

      await expect(
        broker.dispatch({
          ...owner,
          callId: 'stdin-denied',
          providerName: 'write_stdin',
          input: { sessionId: started.sessionId, chars: 'denied\n', close: true },
        }),
      ).rejects.toThrow('Tool authorization deny');
      // The refusal reaches the process as silence: it is still blocked on its own read.
      const afterDenial = (await broker.dispatch({
        ...owner,
        callId: 'poll-after-denial',
        providerName: 'poll_command',
        input: { sessionId: started.sessionId },
      })) as { state: string; chunks: { text: string }[] };
      expect(afterDenial.state).toBe('running');
      expect(afterDenial.chunks).toEqual([]);

      stdinDecision = 'allow';
      await expect(
        broker.dispatch({
          ...owner,
          callId: 'stdin-approved',
          providerName: 'write_stdin',
          input: { sessionId: started.sessionId, chars: 'approved\n', close: true },
        }),
      ).resolves.toEqual({ written: true });
      await expect(sessions.wait(started.sessionId, owner)).resolves.toMatchObject({
        state: 'exited',
      });
      const afterApproval = (await broker.dispatch({
        ...owner,
        callId: 'poll-after-approval',
        providerName: 'poll_command',
        input: { sessionId: started.sessionId },
      })) as { chunks: { text: string }[] };
      expect(afterApproval.chunks.map(({ text }) => text).join('')).toBe('approved');

      expect(authorized.map(({ providerName }) => providerName)).toEqual([
        'exec_command',
        'write_stdin',
        'write_stdin',
      ]);
      expect(authorized.every(({ capabilities }) => capabilities.includes('shell.execute'))).toBe(
        true,
      );
      await broker.dispose();
    });

    it('refuses a write larger than the approval card can show, before authorizing it', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const registry = new ToolRegistry();
      for (const definition of [POLL_COMMAND_TOOL, WRITE_STDIN_TOOL, TERMINATE_COMMAND_TOOL])
        registry.register(definition);
      const sessions = new ManagedCommandSessions();
      let authorizations = 0;
      const broker = new ToolBroker(
        registry,
        () => 1,
        () => {
          authorizations += 1;
          return { decision: 'allow', reason: 'test', beforeExecute: () => true };
        },
      );
      registerManagedCommandControlTools(broker, sessions);
      const owner = {
        taskId: 'task-1',
        turnId: 'turn-1',
        workspaceId: 'workspace-1',
        policyEpoch: 1,
      };
      broker.startTurn(owner, 'codex');

      // A card that summarises is a bypass: harmless-looking text followed by a real command would
      // be approved on the strength of the part the user could see.
      await expect(
        broker.dispatch({
          ...owner,
          callId: 'stdin-oversized',
          providerName: 'write_stdin',
          input: {
            sessionId: 'not-reached',
            chars: `# ${'x'.repeat(MANAGED_STDIN_MAX_CHARACTERS)}\nrm -rf .`,
          },
        }),
      ).rejects.toMatchObject({
        name: 'ManagedStdinRejection',
        code: 'STDIN_TOO_LARGE',
        // The provider is told the limit and how to stay inside it, so it resends as smaller
        // writes instead of treating this as an unexplained failure.
        message: expect.stringContaining('Split the input into consecutive write_stdin calls'),
      });
      expect(authorizations).toBe(0);
      await broker.dispose();
    });

    it('refuses a stdin write for a session this Turn does not own before any approval', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const registry = new ToolRegistry();
      for (const definition of [POLL_COMMAND_TOOL, WRITE_STDIN_TOOL, TERMINATE_COMMAND_TOOL])
        registry.register(definition);
      const sessions = new ManagedCommandSessions();
      let authorizations = 0;
      const broker = new ToolBroker(
        registry,
        () => 1,
        () => {
          authorizations += 1;
          return { decision: 'allow', reason: 'test', beforeExecute: () => true };
        },
      );
      registerManagedCommandControlTools(broker, sessions);
      const owner = {
        taskId: 'task-1',
        turnId: 'turn-1',
        workspaceId: 'workspace-1',
        policyEpoch: 1,
      };
      broker.startTurn(owner, 'codex');

      await expect(
        broker.dispatch({
          ...owner,
          callId: 'stdin-unknown-session',
          providerName: 'write_stdin',
          input: { sessionId: 'not-a-session', chars: 'ignored' },
        }),
      ).rejects.toThrow('Managed command session not found');
      expect(authorizations).toBe(0);
      await broker.dispose();
    });
  },
);

describe('a desktop-control run the Full access preset allowed, judged again as its process starts', () => {
  const result: CommandResult = {
    executionId: 'execution',
    exitCode: 0,
    signal: null,
    canceled: false,
    termination: 'natural',
    durationMs: 1,
    outputBytes: 0,
    truncated: false,
  };

  function deferred() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  /**
   * A broker with the command tool and a runner that does what the real one does before a process
   * exists: it calls `beforeSpawn`, and only then counts the run as spawned. A run whose argv is a
   * key of `hold` is held until released: Main's session start before `beforeSpawn` (the session
   * being prepared), any other run after it (a long run holding the Task's turn).
   */
  async function setup(
    providerName: 'run_command' | 'exec_command',
    taskId: string,
    hold: Map<string, Promise<void>>,
  ) {
    const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-desktop-full-'));
    roots.push(workspace);
    const registry = new ToolRegistry();
    const definition =
      providerName === 'run_command' ? COMMAND_RUNNER_TOOL : MANAGED_EXEC_COMMAND_TOOL;
    registry.register(definition);
    const { boundary, commandRows } = createCommandBoundary(workspace);
    const runner = new CommandRunner({ sandboxed: true });
    const spawned: string[] = [];
    // The signal that the runner was handed a run (`called`) or let it start (`spawned`), so the
    // test goes on when the run gets there, however long the preparation before it takes (each
    // run's ExecutionSpec seals the whole executable image first).
    const signals = new Map<string, ReturnType<typeof deferred>>();
    const signal = (name: string) => {
      let entry = signals.get(name);
      if (entry === undefined) {
        entry = deferred();
        signals.set(name, entry);
      }
      return entry;
    };
    const reached = (stage: 'called' | 'spawned', key: string) => signal(`${stage}:${key}`).promise;
    const run = vi.spyOn(runner, 'run').mockImplementation(async (spec, options = {}) => {
      const key = spec.argv.join(' ');
      signal(`called:${key}`).release();
      const held = hold.get(key);
      if (held !== undefined && spec.argv[0] === 'session') await held;
      options.beforeSpawn?.();
      spawned.push(key);
      signal(`spawned:${key}`).release();
      if (held !== undefined && spec.argv[0] !== 'session') await held;
      if (spec.argv[0] === 'session' && spec.argv[1] === 'start')
        await options.onBatch?.([
          {
            seq: 0,
            stream: 'stdout',
            text: JSON.stringify({ ok: true, data: { session_id: `run-${taskId}` } }),
            byteLength: 1,
          },
        ]);
      return result;
    });
    const sessions =
      providerName === 'exec_command' ? new ManagedCommandSessions(runner) : undefined;
    // The stored preset the Full access allow is judged against, as the ApprovalCoordinator does.
    const state: { preset: 'ask' | 'auto' | 'full' } = { preset: 'full' };
    const broker = new ToolBroker(
      registry,
      () => 1,
      (request) =>
        request.callId.startsWith('card-')
          ? {
              decision: 'allow' as const,
              reason: 'approval_allow_once',
              beforeExecute: () => true,
              approvalDecision: 'allow_once' as const,
            }
          : {
              decision: 'allow' as const,
              reason: 'all_capabilities_allowed',
              beforeExecute: () => state.preset === 'full',
              desktopControlAuthority: 'access_preset_full' as const,
              desktopControlAuthorityValid: () => state.preset === 'full',
            },
    );
    registerCommandRunnerTool(broker, runner, boundary, definition, sessions);
    const owner = {
      taskId,
      turnId: `turn-${taskId}`,
      workspaceId: `ws-${taskId}`,
      policyEpoch: 1,
    };
    broker.startTurn(owner, 'grok');
    const dispatch = (callId: string, argv: string[]) =>
      broker.dispatch({
        ...owner,
        callId,
        providerName,
        input: { executable: process.execPath, argv, purpose: 'desktop full access' },
      });
    const cleanup = async () => {
      run.mockRestore();
      await broker.dispose();
      await sessions?.dispose();
    };
    return { dispatch, reached, spawned, state, commandRows, cleanup };
  }

  const sessionStart = 'session start --name sprint-coder --cursor --multi-agent --no-trace';

  it.each(['run_command', 'exec_command'] as const)(
    'does not start a run whose Task left Full access while its session was being prepared (%s)',
    async (providerName) => {
      const desktop = vi
        .spyOn(desktopControlModule, 'isDesktopControlExecutable')
        .mockReturnValue(true);
      configureDesktopControlTeamCursors(true);
      const preparing = deferred();
      const t = await setup(
        providerName,
        `task-full-session-${providerName}`,
        new Map([[sessionStart, preparing.promise]]),
      );
      try {
        // Allowed by Full access, then held while the Task's session is prepared.
        const typing = t.dispatch('full-type', ['type', '@s1:e1', 'ABC']);
        // Held there: Main's session start was handed to the runner and waits to be released.
        await t.reached('called', sessionStart);
        // Back to ask while it waits; then the session is ready.
        t.state.preset = 'ask';
        preparing.release();
        await expect(typing).rejects.toThrow('フルアクセスでなくなった');
        // Main's own session runs went ahead; the operation's process never started.
        expect(t.spawned).toContain(sessionStart);
        expect(t.spawned).not.toContain('type @s1:e1 ABC');
        expect([...t.commandRows.values()].at(-1)?.state).toBe('failed');

        // Back on Full access, the same run starts.
        t.state.preset = 'full';
        await t.dispatch('full-type-again', ['type', '@s1:e1', 'ABC']);
        expect(t.spawned).toContain('type @s1:e1 ABC');
      } finally {
        desktop.mockRestore();
        resetDesktopControlSessions();
        await t.cleanup();
      }
    },
  );

  it('does not start a run whose Task left Full access while it waited for its turn in the Task’s order', async () => {
    const desktop = vi
      .spyOn(desktopControlModule, 'isDesktopControlExecutable')
      .mockReturnValue(true);
    configureDesktopControlTeamCursors(true);
    const longRun = deferred();
    const t = await setup(
      'run_command',
      'task-full-queue',
      new Map([['wait --text Done', longRun.promise]]),
    );
    try {
      // The session is there, and a long run allowed on its card holds the Task's turn.
      await t.dispatch('full-first', ['list-windows']);
      const long = t.dispatch('card-long', ['wait', '--text', 'Done']);
      await t.reached('spawned', 'wait --text Done');
      // Behind it wait a run Full access allowed and one the person allowed on its card.
      const typing = t.dispatch('full-type', ['type', '@s1:e1', 'ABC']);
      const carded = t.dispatch('card-click', ['click', '@s1:e1']);
      // The Task's order has no signal of its own: its state is read until both wait in it. Each
      // gets there only after its ExecutionSpec sealed the whole executable, so the bound is the
      // test's, not a guess of how long that takes.
      await vi.waitFor(() => expect(desktopControlQueueState('task-full-queue').waiting).toBe(2), {
        timeout: 15_000,
      });
      t.state.preset = 'ask';
      longRun.release();
      await long;
      await expect(typing).rejects.toThrow('フルアクセスでなくなった');
      // The card's run was decided by the person on its own card, and goes on as before.
      await carded;
      expect(t.spawned).not.toContain('type @s1:e1 ABC');
      expect(t.spawned).toContain('click @s1:e1');
    } finally {
      desktop.mockRestore();
      resetDesktopControlSessions();
      await t.cleanup();
    }
  });
});

describe('Stage A command dispatch', () => {
  async function setup(
    overrides: Partial<CommandToolBoundary> = {},
    authority?: () => Record<string, unknown>,
  ) {
    const workspace = await mkdtemp(join(tmpdir(), 'sc-stage-a-'));
    roots.push(workspace);
    const { boundary } = createCommandBoundary(workspace);
    const prepare = vi.spyOn(boundary.persistence, 'prepareCommand');
    const runner = new CommandRunner({ sandboxed: true });
    const registry = new ToolRegistry();
    registry.register(MANAGED_EXEC_COMMAND_TOOL);
    registry.register(POLL_COMMAND_TOOL);
    registry.register(WRITE_STDIN_TOOL);
    registry.register(TERMINATE_COMMAND_TOOL);
    registry.register(COMMAND_RUNNER_TOOL);
    const owner = { taskId: 'task', turnId: 'turn', policyEpoch: 1, workspaceId: 'a'.repeat(64) };
    const sessions = new ManagedCommandSessions(runner);
    const broker = new ToolBroker(
      registry,
      () => 1,
      () => ({
        decision: 'allow',
        reason: 'test',
        ...(authority?.() ?? { approvalDecision: 'allow_once' as const }),
        beforeExecute: () => true,
      }),
    );
    registerCommandRunnerTool(
      broker,
      runner,
      { ...boundary, ...overrides },
      MANAGED_EXEC_COMMAND_TOOL,
      sessions,
    );
    registerManagedCommandControlTools(broker, sessions);
    const edit = vi.fn(() => ({}));
    broker.registerImplementation({
      toolId: COMMAND_RUNNER_TOOL.toolId,
      implementationKind: 'command-runner',
      execute: edit,
    });
    broker.startTurn(owner, 'codex');
    let ordinal = 0;
    const call = (input: unknown, providerName = 'exec_command', signal?: AbortSignal) =>
      broker.dispatch({
        ...owner,
        ...(signal ? { signal } : {}),
        ...commandResultScope(providerName),
        callId: 'command-' + ++ordinal,
        providerName,
        input,
      });
    const result = {
      executionId: 'exec',
      exitCode: 0,
      signal: null,
      canceled: false,
      termination: 'natural' as const,
      durationMs: 0,
      outputBytes: 0,
      truncated: false,
    };
    return { call, runner, broker, prepare, workspace, sessions, edit, result };
  }

  it('starts outside the sandbox for the Auto review only while its answer still holds', async () => {
    const authority: Record<string, unknown> = {};
    const { call, runner, broker, result } = await setup(
      { commandEscalation: () => 'ask' },
      () => authority,
    );
    let started = 0;
    vi.spyOn(runner, 'run').mockImplementation(async (_spec, hooks) => {
      hooks?.beforeSpawn?.();
      started += 1;
      return result;
    });
    const run = () => call({ command: 'echo ok', escalate: true });
    try {
      await expect(run()).rejects.toThrow('実行許可を確認できませんでした');
      // An answer that names no check of its own is never valid.
      authority['commandAuthority'] = 'auto_review';
      await expect(run()).rejects.toThrow('実行していません');
      authority['commandAuthorityValid'] = () => false;
      await expect(run()).rejects.toThrow('command_review_stale');
      expect(started).toBe(0);
      authority['commandAuthorityValid'] = () => true;
      await run();
      expect(started).toBe(1);
    } finally {
      await broker.dispose();
    }
  });

  it('refuses a Team Worker outside the sandbox before any review', async () => {
    const authority = { commandAuthority: 'auto_review', commandAuthorityValid: () => true };
    const { call, runner, broker } = await setup(
      { commandEscalation: () => 'deny' },
      () => authority,
    );
    const run = vi.spyOn(runner, 'run');
    try {
      await expect(call({ command: 'echo ok', escalate: true })).rejects.toThrow();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await broker.dispose();
    }
  });

  it('resolves relative Full cwd from the selected Workspace even outside its root', async () => {
    const { call, workspace, runner, broker, result } = await setup({
      canUseFullAccessCommand: () => true,
    });
    const run = vi.spyOn(runner, 'run').mockResolvedValue(result);
    try {
      await call({ command: 'echo here', cwd: '..' });
      expect(run.mock.calls[0]![0].cwdIdentity.canonicalPath).toBe(
        await realpath(dirname(workspace)),
      );
    } finally {
      await broker.dispose();
    }
  });

  it('validates both command forms and seals Full, sandboxed and escalated runs before dispatch', async () => {
    let full = true;
    let revoke = false;
    const { call, runner, broker, prepare, result } = await setup({
      canUseFullAccessCommand: () => full,
    });
    const run = vi.spyOn(runner, 'run').mockImplementation(async (_, hooks) => {
      if (revoke) full = false;
      hooks?.beforeSpawn?.();
      return result;
    });
    const line = 'echo test';
    try {
      for (const input of [
        {},
        { command: ' ' },
        { argv: [] },
        { executable: 'echo' },
        { command: line, argv: [] },
        { command: line, executable: 'echo' },
      ])
        await expect(call(input)).rejects.toThrow('exactly one form');
      for (const waitMs of [-1, 0.5, 600001])
        await expect(call({ command: line, waitMs })).rejects.toThrow();
      await call({
        command: line,
        escalate: true,
        cwd: process.platform === 'win32' ? tmpdir() : '/',
      });
      const spec = run.mock.calls[0]![0];
      expect(prepare.mock.calls[0]![0].purpose).toMatch(/[ぁ-ん]/u);
      expect(commandRunnerModule.executionSpecSandboxMode(spec)).toBe('full');
      expect(spec.shell).toBe('none');
      expect(spec.argv).toEqual(
        process.platform === 'win32'
          ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', line]
          : ['-c', line],
      );
      expect(commandRunnerModule.projectCommandFacts(spec)?.shellLine).toBe(line);
      revoke = true;
      await expect(call({ command: line })).rejects.toThrow('フルアクセス');
      revoke = false;
      await call({ command: line, waitMs: 600000 });
      expect(commandRunnerModule.executionSpecSandboxMode(run.mock.calls[2]![0])).toBe('sandboxed');
      await call({ executable: process.execPath, argv: ['--version'], escalate: true });
      expect(commandRunnerModule.executionSpecSandboxMode(run.mock.calls[3]![0])).toBe('escalated');
    } finally {
      await broker.dispose();
    }
  });

  it('refuses Worker escalation before creating a command', async () => {
    const { call, prepare, broker } = await setup({
      workerFor: () => ({ workerId: 'worker', roots: [] }),
    });
    try {
      await expect(call({ command: 'echo ok', escalate: true })).rejects.toThrow('Worker');
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      await broker.dispose();
    }
  });

  it('releases the foreground wait on Stop while the session still owns termination', async () => {
    const { call, runner, broker, sessions, result } = await setup();
    const stop = new AbortController();
    const wait = vi.spyOn(sessions, 'waitFor');
    let finish = () => {};
    const stopped = vi.fn();
    vi.spyOn(runner, 'run').mockImplementation(async (_, hooks) => {
      hooks?.beforeSpawn?.();
      hooks?.signal?.addEventListener('abort', stopped);
      hooks?.onStarted?.({
        executionId: 'exec',
        pid: 1,
        startedAt: 1,
        processStartIdentity: 'p',
        executionImageDigest: 'a'.repeat(64),
        executionImageIdentity: 'i',
      });
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { ...result, exitCode: null, canceled: true };
    });
    try {
      const pending = call({ command: 'echo ok', waitMs: 600000 }, 'exec_command', stop.signal);
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
      stop.abort(new Error('Stop'));
      await expect(pending).rejects.toThrow('Stop');
      expect(stopped).toHaveBeenCalledOnce();
      expect(sessions.activeTaskSessionCount('task')).toBe(1);
    } finally {
      finish();
      await broker.dispose();
    }
  });

  it('keeps reads flowing, serializes edits, bounds foreground output and honors waitMs', async () => {
    const { call, runner, broker, edit, sessions, result } = await setup();
    let finish = () => {};
    const wait = vi.spyOn(sessions, 'waitFor');
    vi.spyOn(runner, 'run').mockImplementation(async (_, hooks) => {
      hooks?.beforeSpawn?.();
      hooks?.onStarted?.({
        executionId: 'exec',
        pid: 1,
        startedAt: 1,
        processStartIdentity: 'p',
        executionImageDigest: 'a'.repeat(64),
        executionImageIdentity: 'i',
      });
      const text = 'HEAD' + 'あ'.repeat(30000) + 'EPERM TAIL';
      await hooks?.onBatch?.([
        { stream: 'stdout', seq: 1, text, byteLength: Buffer.byteLength(text) },
      ]);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { ...result, exitCode: 1 };
    });
    try {
      const pending = call({ command: 'echo ok' });
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
      expect(wait.mock.calls[0]![2]).toBe(120000);
      const sessionId = wait.mock.calls[0]![0];
      expect(await call({ sessionId }, 'poll_command')).toMatchObject({
        state: 'running',
        nextCursor: 1,
      });
      const editing = call({ executable: 'echo', argv: [], purpose: 'write' }, 'run_command');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(edit).not.toHaveBeenCalled();
      finish();
      expect(await pending).toMatchObject({
        stdout: expect.stringMatching(/^HEAD.*bytes omitted.*TAIL$/su),
        hint: expect.stringContaining('escalate:true'),
        truncated: true,
      });
      await editing;
      expect(edit).toHaveBeenCalledOnce();
      const background = await call({ command: 'echo ok', waitMs: 0 });
      expect(background).toMatchObject({ state: 'running' });
      expect(wait.mock.calls.at(-1)![2]).toBe(0);
      finish();
      await expect(
        call({ sessionId: wait.mock.calls.at(-1)![0], waitMs: 600000 }, 'poll_command'),
      ).resolves.toMatchObject({ state: 'exited' });
    } finally {
      finish();
      await broker.dispose();
    }
  });
});
