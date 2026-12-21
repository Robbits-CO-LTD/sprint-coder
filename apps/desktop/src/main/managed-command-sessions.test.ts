import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandRunner, CommandRunnerError, prepareExecutionSpec } from './command-runner';
import { ManagedCommandSessions } from './managed-command-sessions';
import { createManagedStdinRequest } from './managed-command-stdin';
import { probeSandboxRunner } from './sandbox-runner';
import { workspaceMutationBinding } from './path-guard';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Managed command Workspace observation', () => {
  it.runIf(process.platform === 'win32')(
    'keeps a user stop when the process then exits zero',
    async () => {
      const workspacePath = await mkdtemp(join(tmpdir(), 'sc-late-exit-'));
      roots.push(workspacePath);
      const spec = await prepareExecutionSpec({
        workspacePath,
        executable: process.execPath,
        argv: ['-e', 'process.stdin.once("data", () => process.exit(0))'],
      });
      const owner = { taskId: 'stop-task', turnId: 'stop-turn' };
      const sessions = new ManagedCommandSessions(
        new CommandRunner({ sandboxed: true, cancelGraceMs: 5000 }),
      );
      const settled = vi.fn();
      sessions.onSessionSettled(settled);
      try {
        const { sessionId, state } = await sessions.start(spec, owner);
        expect(state).toBe('running');
        const stopped = sessions.terminateTaskCommands(owner.taskId);
        expect(sessions.writeStdin(sessionId, owner, 'finish\n', true)).toBe(true);
        await stopped;
        const terminal = { sessionId, state: 'canceled', result: { exitCode: 0, canceled: true } };
        expect(await sessions.wait(sessionId, owner)).toMatchObject(terminal);
        expect(sessions.poll(sessionId, owner)).toMatchObject(terminal);
        expect(sessions.activeTaskSessionCount(owner.taskId)).toBe(0);
        expect(settled).toHaveBeenCalledExactlyOnceWith(owner.taskId);
      } finally {
        await sessions.dispose();
      }
    },
  );

  it('pins the root before startup and observes nested or renamed roots without blocking siblings', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'sprint-coder-session-roots-'));
    roots.push(parent);
    const workspace = join(parent, 'workspace');
    const nested = join(workspace, 'nested');
    const sibling = join(parent, 'workspace-other');
    await mkdir(nested, { recursive: true });
    await mkdir(sibling);
    const binding = await workspaceMutationBinding(workspace);
    const spec = await prepareExecutionSpec({
      rootId: 'second',
      workspacePath: workspace,
      cwd: 'nested',
      executable: process.execPath,
      argv: ['-e', ''],
    });
    const runner = new CommandRunner();
    let failStart = (): void => undefined;
    const run = vi.spyOn(runner, 'run').mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          failStart = () => reject(new CommandRunnerError('SPAWN_FAILED', 'test startup settled'));
        }),
    );
    const sessions = new ManagedCommandSessions(runner);
    const owner = { taskId: 'writer-task', turnId: 'writer-turn' };
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const started = sessions.start(spec, owner, {}, sessionId);
    const settled = expect(started).rejects.toThrow('test startup settled');
    const observes = (path: string, rootIdentityDigest?: string) =>
      sessions.hasActiveWorkspaceSessions([{ path, rootIdentityDigest }]);
    try {
      const stdin = createManagedStdinRequest({
        chars: '',
        close: true,
        command: sessions.commandIdentity(sessionId, owner),
      });
      expect(stdin.command.rootId).toBe('second');
      expect(observes(workspace, binding.rootIdentityDigest)).toBe(true);
      expect(observes(nested)).toBe(true);
      expect(observes(parent)).toBe(true);
      expect(observes(sibling)).toBe(false);
      expect(sessions.hasActiveWorkspaceSessions([])).toBe(false);

      const moved = join(parent, 'moved');
      await rename(workspace, moved);
      // Path spelling alone no longer finds this writer. Its sealed root identity survives.
      expect(observes(moved, binding.rootIdentityDigest)).toBe(true);
      expect(observes(sibling)).toBe(false);
      failStart();
      await settled;
      expect(observes(moved, binding.rootIdentityDigest)).toBe(false);
    } finally {
      failStart();
      await settled;
      await sessions.dispose();
      run.mockRestore();
    }
  });
});

describe('Task permission cleanup confirmation', () => {
  it.each(['before', 'during'] as const)(
    'retains an unconfirmed stop that fails %s revocation',
    async (timing) => {
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-task-stop-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: process.execPath,
        argv: ['-e', ''],
      });
      const runner = new CommandRunner();
      let failRun = (): void => undefined;
      const run = vi.spyOn(runner, 'run').mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            failRun = () =>
              reject(new CommandRunnerError('PROCESS_TREE_TERMINATION_FAILED', 'stop unconfirmed'));
          }),
      );
      const sessions = new ManagedCommandSessions(runner);
      const started = expect(
        sessions.start(spec, { taskId: 'task-1', turnId: 'turn-1' }),
      ).rejects.toThrow('stop unconfirmed');
      try {
        if (timing === 'before') {
          failRun();
          await started;
        }
        const stopped = expect(sessions.terminateTask('task-1')).rejects.toThrow(
          'could not be confirmed',
        );
        failRun();
        await started;
        await stopped;
        await expect(sessions.terminateTask('task-1')).rejects.toThrow('could not be confirmed');
        await expect(sessions.terminateTask('other-task')).resolves.toBeUndefined();
        expect(
          sessions.hasActiveWorkspaceSessions([{ path: workspace, rootIdentityDigest: undefined }]),
        ).toBe(true);
      } finally {
        failRun();
        await started;
        await sessions.dispose();
        run.mockRestore();
      }
    },
  );
});

it('keeps captured unconfirmed sessions without canceling later commands', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-retained-stop-'));
  roots.push(workspace);
  const spec = await prepareExecutionSpec({
    workspacePath: workspace,
    executable: process.execPath,
    argv: ['-e', ''],
  });
  const runner = new CommandRunner();
  const run = vi
    .spyOn(runner, 'run')
    .mockRejectedValueOnce(
      new CommandRunnerError('PROCESS_TREE_TERMINATION_FAILED', 'unconfirmed'),
    );
  const sessions = new ManagedCommandSessions(runner);
  await expect(sessions.start(spec, { taskId: 'task-1', turnId: 'old' })).rejects.toThrow(
    'unconfirmed',
  );
  const confirm = sessions.beginTaskTermination('task-1');
  let finishNew = (): void => undefined;
  let newSignal: AbortSignal | undefined;
  run.mockImplementationOnce(
    (_spec, options) =>
      new Promise((_resolve, reject) => {
        newSignal = options?.signal;
        finishNew = () => reject(new CommandRunnerError('SPAWN_FAILED', 'settled test'));
      }),
  );
  const newStart = expect(
    sessions.start(spec, { taskId: 'task-1', turnId: 'new' }),
  ).rejects.toThrow('settled test');
  try {
    await expect(confirm()).rejects.toThrow('could not be confirmed');
    await expect(confirm()).rejects.toThrow('could not be confirmed');
    expect(newSignal?.aborted).toBe(false);
    expect(
      sessions.hasActiveWorkspaceSessions([{ path: workspace, rootIdentityDigest: undefined }]),
    ).toBe(true);
  } finally {
    finishNew();
    await newStart;
    await sessions.dispose();
    run.mockRestore();
  }
});

it('bounds the kept chunks of a command whose output went past the durable limit', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-overflow-'));
  roots.push(workspace);
  const spec = await prepareExecutionSpec({
    workspacePath: workspace,
    executable: process.execPath,
    argv: ['-e', ''],
  });
  const runner = new CommandRunner();
  const run = vi.spyOn(runner, 'run').mockImplementation(async (_spec, options) => {
    options?.onStarted?.({ executionId: 'run' } as never);
    for (let seq = 1; seq <= 10; seq++)
      options?.onOverflow?.({ seq, stream: 'stdout', text: String(seq) } as never);
    return { exitCode: 0, canceled: false } as never;
  });
  const owner = { taskId: 'task', turnId: 'turn' };
  const sessions = new ManagedCommandSessions(runner, 100, 3);
  try {
    const { sessionId } = await sessions.start(spec, owner);
    expect(sessions.poll(sessionId, owner, 1).chunks.map(({ seq }) => seq)).toEqual([8, 9, 10]);
  } finally {
    await sessions.dispose();
    run.mockRestore();
  }
});

describe('stopping a Task’s desktop-control runs (when the Task is archived)', () => {
  /** Whether the process with this id is still there. */
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  };

  // Not on macOS: there the runner refuses to start a mutable executable such as the test's Node,
  // and desktop control runs on Windows only. Windows and Linux run it.
  it.skipIf(process.platform === 'darwin')(
    'stops the Task’s desktop-control processes and leaves its other commands and other Tasks’',
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-archive-'));
      roots.push(workspace);
      // A process that runs until it is stopped (a long `wait`, a dev server).
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: process.execPath,
        argv: ['-e', 'setInterval(() => undefined, 1000)'],
      });
      const sessions = new ManagedCommandSessions(new CommandRunner());
      const owner = { taskId: 'task-1', turnId: 'turn-1' };
      const otherOwner = { taskId: 'task-2', turnId: 'turn-2' };
      const pids: number[] = [];
      const start = (on: typeof owner, desktopControl: boolean) => {
        let pid = 0;
        return sessions
          .start(spec, on, {
            desktopControl,
            onStarted: (started) => {
              pid = started.pid;
              pids.push(pid);
            },
          })
          .then((snapshot) => ({ snapshot, pid }));
      };
      try {
        const desktop = await start(owner, true);
        const build = await start(owner, false);
        const otherDesktop = await start(otherOwner, true);
        expect([desktop, build, otherDesktop].map(({ snapshot }) => snapshot.state)).toEqual([
          'running',
          'running',
          'running',
        ]);
        expect(alive(desktop.pid)).toBe(true);

        await sessions.terminateTaskDesktopControl('task-1');
        expect(sessions.poll(desktop.snapshot.sessionId, owner)).toMatchObject({
          state: 'canceled',
          result: { canceled: true },
        });
        // Resolved only once its process had ended: none is left behind.
        expect(alive(desktop.pid)).toBe(false);
        expect(sessions.poll(build.snapshot.sessionId, owner).state).toBe('running');
        expect(sessions.poll(otherDesktop.snapshot.sessionId, otherOwner).state).toBe('running');
        expect(alive(build.pid)).toBe(true);
        expect(alive(otherDesktop.pid)).toBe(true);
        // Again, with nothing left to stop.
        await expect(sessions.terminateTaskDesktopControl('task-1')).resolves.toBeUndefined();
      } finally {
        await sessions.dispose();
      }
      for (const pid of pids) expect(alive(pid)).toBe(false);
    },
  );
});

describe('counting a Task’s running commands (an archive is refused while one runs, issue #1225)', () => {
  it.skipIf(process.platform === 'darwin')(
    'counts every run of the Task, a background one after its Turn included, until it ends',
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-count-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: process.execPath,
        argv: ['-e', 'setInterval(() => undefined, 1000)'],
      });
      const sessions = new ManagedCommandSessions(new CommandRunner());
      try {
        expect(sessions.activeTaskSessionCount('task-1')).toBe(0);
        // A dev server the first Turn left in the background, and a build of the next Turn.
        const server = await sessions.start(spec, { taskId: 'task-1', turnId: 'turn-1' });
        await sessions.start(spec, { taskId: 'task-1', turnId: 'turn-2' });
        await sessions.start(spec, { taskId: 'task-2', turnId: 'turn-3' });
        expect(sessions.activeTaskSessionCount('task-1')).toBe(2);
        expect(sessions.activeTaskSessionCount('task-2')).toBe(1);
        await sessions.terminateTurn({ taskId: 'task-1', turnId: 'turn-2' });
        expect(sessions.activeTaskSessionCount('task-1')).toBe(1);
        sessions.terminate(server.sessionId, { taskId: 'task-1', turnId: 'turn-1' });
        await sessions.wait(server.sessionId, { taskId: 'task-1', turnId: 'turn-1' });
        expect(sessions.activeTaskSessionCount('task-1')).toBe(0);
        expect(sessions.activeTaskSessionCount('task-2')).toBe(1);
      } finally {
        await sessions.dispose();
      }
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'tells the Task when a run its Turn left in the background ends by itself',
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-settled-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: process.execPath,
        argv: ['-e', 'setTimeout(() => undefined, 1500)'],
      });
      const sessions = new ManagedCommandSessions(new CommandRunner());
      const settled: { taskId: string; running: number }[] = [];
      sessions.onSessionSettled((taskId) =>
        settled.push({ taskId, running: sessions.activeTaskSessionCount(taskId) }),
      );
      try {
        const owner = { taskId: 'task-1', turnId: 'turn-1' };
        const run = await sessions.start(spec, owner);
        // Its Turn has ended; nothing waits for the run.
        expect(sessions.activeTaskSessionCount('task-1')).toBe(1);
        expect(settled).toEqual([]);
        await sessions.wait(run.sessionId, owner);
        // Told once, with the run already counted as ended.
        expect(settled).toEqual([{ taskId: 'task-1', running: 0 }]);
      } finally {
        await sessions.dispose();
      }
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'stops every run of the Task as the person asked, an earlier Turn’s included, not another Task’s',
    async () => {
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-stop-task-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: process.execPath,
        argv: ['-e', 'setInterval(() => undefined, 1000)'],
      });
      const sessions = new ManagedCommandSessions(new CommandRunner());
      const pids: number[] = [];
      const onStarted = (started: { pid: number }) => void pids.push(started.pid);
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'EPERM';
        }
      };
      try {
        const first = { taskId: 'task-1', turnId: 'turn-1' };
        const second = { taskId: 'task-1', turnId: 'turn-2' };
        const other = { taskId: 'task-2', turnId: 'turn-3' };
        const server = await sessions.start(spec, first, { onStarted });
        const build = await sessions.start(spec, second, { onStarted });
        const elsewhere = await sessions.start(spec, other, { onStarted });
        await sessions.terminateTaskCommands('task-1');
        expect(sessions.poll(server.sessionId, first).state).toBe('canceled');
        expect(sessions.poll(build.sessionId, second).state).toBe('canceled');
        expect(sessions.poll(elsewhere.sessionId, other).state).toBe('running');
        expect(sessions.activeTaskSessionCount('task-1')).toBe(0);
        // Resolved only once their processes had ended.
        expect(alive(pids[0]!)).toBe(false);
        expect(alive(pids[1]!)).toBe(false);
        expect(alive(pids[2]!)).toBe(true);
        await expect(sessions.terminateTaskCommands('task-1')).resolves.toBeUndefined();
      } finally {
        await sessions.dispose();
      }
    },
  );

  it('rejects when a run’s end could not be confirmed, and keeps counting it', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-stop-unconfirmed-'));
    roots.push(workspace);
    const spec = await prepareExecutionSpec({
      workspacePath: workspace,
      executable: process.execPath,
      argv: ['-e', ''],
    });
    const runner = new CommandRunner();
    const run = vi
      .spyOn(runner, 'run')
      .mockRejectedValueOnce(
        new CommandRunnerError('PROCESS_TREE_TERMINATION_FAILED', 'unconfirmed'),
      );
    const sessions = new ManagedCommandSessions(runner);
    try {
      await expect(sessions.start(spec, { taskId: 'task-1', turnId: 'turn-1' })).rejects.toThrow(
        'unconfirmed',
      );
      expect(sessions.activeTaskSessionCount('task-1')).toBe(1);
      await expect(sessions.terminateTaskCommands('task-1')).rejects.toThrow(
        'could not be confirmed',
      );
    } finally {
      await sessions.dispose();
      run.mockRestore();
    }
  });
});

describe.runIf(process.platform === 'darwin' || process.platform === 'linux')(
  'ManagedCommandSessions',
  () => {
    it('backgrounds, polls, writes stdin, and returns the terminal result', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-session-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: '/bin/sh',
        argv: [
          '-c',
          'IFS= read -r value; printf "%s\\n" "$value"; printf "%s\\n" "$value" > done.txt',
        ],
      });
      const sessions = new ManagedCommandSessions();
      const owner = { taskId: 'task-1', turnId: 'turn-1' };
      const started = await sessions.start(spec, owner);
      expect(started.state).toBe('running');
      expect(sessions.writeStdin(started.sessionId, owner, 'hello\n', true)).toBe(true);
      const completed = await sessions.wait(started.sessionId, owner);
      expect(completed.state).toBe('exited');
      expect(completed.chunks.map(({ text }) => text).join('')).toContain('hello');
      await expect(readFile(join(workspace, 'done.txt'), 'utf8')).resolves.toBe('hello\n');
      await sessions.dispose();
    });

    it('terminates one owned background session without affecting another', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-terminate-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: '/bin/sh',
        argv: ['-c', 'while :; do sleep 1; done'],
      });
      const sessions = new ManagedCommandSessions();
      const owner = { taskId: 'task-1', turnId: 'turn-1' };
      const first = await sessions.start(spec, owner);
      expect(sessions.terminate(first.sessionId, owner)).toBe(true);
      await expect(sessions.wait(first.sessionId, owner)).resolves.toMatchObject({
        state: 'canceled',
      });
      await sessions.dispose();
    });

    it('propagates the tool call abort signal to its running command', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-abort-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: '/bin/sh',
        argv: ['-c', 'while :; do sleep 1; done'],
      });
      const sessions = new ManagedCommandSessions();
      const owner = { taskId: 'task-1', turnId: 'turn-1' };
      const controller = new AbortController();
      const hooks = { signal: controller.signal, beforeSpawn: () => undefined };
      try {
        const started = await sessions.start(spec, owner, hooks);
        controller.abort();
        // A loaded CI runner can take several seconds to retire the sandboxed process; stay under
        // the 20s test timeout.
        await expect(sessions.waitFor(started.sessionId, owner, 15_000)).resolves.toMatchObject({
          state: 'canceled',
        });
      } finally {
        await sessions.dispose();
      }
    });

    it('does not spawn an already canceled command', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-preabort-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: '/bin/sh',
        argv: ['-c', 'printf unexpected > spawned.txt'],
      });
      const sessions = new ManagedCommandSessions();
      const owner = { taskId: 'task-1', turnId: 'turn-1' };
      const controller = new AbortController();
      controller.abort();
      try {
        const started = await sessions.start(spec, owner, { signal: controller.signal });
        expect(started.state).toBe('canceled');
        expect(started.executionId).toBe(null);
        await expect(readFile(join(workspace, 'spawned.txt'))).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } finally {
        await sessions.dispose();
      }
    });

    it('terminates only the selected Task and Turn after a command has returned a session', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-turn-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: '/bin/sh',
        argv: ['-c', 'while :; do sleep 1; done'],
      });
      const sessions = new ManagedCommandSessions();
      const firstOwner = { taskId: 'task-1', turnId: 'turn-1' };
      const secondOwner = { taskId: 'task-1', turnId: 'turn-2' };
      const thirdOwner = { taskId: 'task-2', turnId: 'turn-1' };
      try {
        const first = await sessions.start(spec, firstOwner);
        const second = await sessions.start(spec, secondOwner);
        const third = await sessions.start(spec, thirdOwner);
        await sessions.terminateTurn(firstOwner);
        expect(sessions.poll(first.sessionId, firstOwner).state).toBe('canceled');
        expect(sessions.poll(second.sessionId, secondOwner).state).toBe('running');
        expect(sessions.poll(third.sessionId, thirdOwner).state).toBe('running');
      } finally {
        await sessions.dispose();
      }
    });

    it.each([
      'SPAWN_FAILED',
      'EXECUTION_SPEC_INVALID',
      'EXECUTION_IDENTITY_CHANGED',
      'OUTPUT_OVERFLOW',
    ] as const)('does not quarantine a Turn after a settled %s command error', async (code) => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-settled-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: '/bin/sh',
        argv: ['-c', 'exit 0'],
      });
      const runner = new CommandRunner();
      const run = vi
        .spyOn(runner, 'run')
        .mockRejectedValueOnce(new CommandRunnerError(code, 'settled failure'));
      const sessions = new ManagedCommandSessions(runner, 1);
      const owner = { taskId: 'task-1', turnId: 'turn-1' };
      try {
        await expect(sessions.start(spec, owner)).rejects.toThrow('settled failure');
        expect(
          sessions.hasActiveWorkspaceSessions([{ path: workspace, rootIdentityDigest: undefined }]),
        ).toBe(false);
        await expect(sessions.terminateTurn(owner)).resolves.toBeUndefined();
        run.mockRestore();
        const nextOwner = { taskId: 'task-1', turnId: 'turn-2' };
        const next = await sessions.start(spec, nextOwner);
        await expect(sessions.wait(next.sessionId, nextOwner)).resolves.toMatchObject({
          state: 'exited',
        });
      } finally {
        run.mockRestore();
        await sessions.dispose();
      }
    });

    it('retains termination failure before onStarted even when the caller aborted', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-unconfirmed-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: '/bin/sh',
        argv: ['-c', 'exit 0'],
      });
      const controller = new AbortController();
      const runner = new CommandRunner();
      const run = vi.spyOn(runner, 'run').mockImplementation(async () => {
        controller.abort();
        throw new CommandRunnerError(
          'PROCESS_TREE_TERMINATION_FAILED',
          'pre-start process remains',
        );
      });
      const sessions = new ManagedCommandSessions(runner, 1);
      const owner = { taskId: 'task-1', turnId: 'turn-1' };
      try {
        await expect(
          sessions.start(
            spec,
            owner,
            { signal: controller.signal },
            '00000000-0000-4000-8000-000000000001',
          ),
        ).rejects.toThrow('pre-start process remains');
        expect(sessions.poll('00000000-0000-4000-8000-000000000001', owner).state).toBe('failed');
        expect(
          sessions.hasActiveWorkspaceSessions([{ path: workspace, rootIdentityDigest: undefined }]),
        ).toBe(true);
        await expect(sessions.start(spec, { taskId: 'task-2', turnId: 'turn-2' })).rejects.toThrow(
          'session limit reached',
        );
        await expect(sessions.terminateTurn(owner)).rejects.toThrow('could not be confirmed');
        await expect(sessions.terminateTurn(owner)).rejects.toThrow('could not be confirmed');
      } finally {
        run.mockRestore();
        await sessions.dispose();
      }
    });

    it('stops every session owned by a Task when its policy epoch changes', async () => {
      if (process.platform === 'linux' && !(await probeSandboxRunner()).available) return;
      const workspace = await mkdtemp(join(tmpdir(), 'sprint-coder-managed-policy-'));
      roots.push(workspace);
      const spec = await prepareExecutionSpec({
        workspacePath: workspace,
        executable: '/bin/sh',
        argv: ['-c', 'while :; do sleep 1; done'],
      });
      const sessions = new ManagedCommandSessions();
      const first = await sessions.start(spec, { taskId: 'task-1', turnId: 'turn-1' });
      const second = await sessions.start(spec, { taskId: 'task-2', turnId: 'turn-2' });
      await sessions.terminateTask('task-1');
      expect(sessions.poll(first.sessionId, { taskId: 'task-1', turnId: 'turn-1' }).state).toBe(
        'canceled',
      );
      expect(sessions.poll(second.sessionId, { taskId: 'task-2', turnId: 'turn-2' }).state).toBe(
        'running',
      );
      sessions.terminate(second.sessionId, { taskId: 'task-2', turnId: 'turn-2' });
      await sessions.dispose();
    });
  },
);

describe('managed command polling', () => {
  it('bounds both streams, keeps the tail, advances past omitted chunks and stops waiting immediately', async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), 'sc-poll-'));
    roots.push(workspacePath);
    const spec = await prepareExecutionSpec({
      workspacePath,
      executable: process.execPath,
      argv: [],
      mode: 'sandboxed',
    });
    const runner = new CommandRunner({ sandboxed: true });
    let finish = () => {};
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(runner, 'run').mockImplementation(async (_, options) => {
      const chunks = Array.from({ length: 2020 }, (_, i) => {
        const text = i === 0 ? 'FIRST' : i === 2019 ? 'LAST' : '日本語'.repeat(15);
        return { seq: i + 1, stream: 'stdout' as const, text, byteLength: Buffer.byteLength(text) };
      });
      const error = 'EPERM';
      await options?.onBatch?.([
        ...chunks,
        { seq: 2021, stream: 'stderr', text: error, byteLength: error.length },
      ]);
      options?.onStarted?.({
        executionId: 'exec',
        pid: 1,
        startedAt: 1,
        processStartIdentity: 'p',
        executionImageDigest: 'a'.repeat(64),
        executionImageIdentity: 'i',
      });
      await waiting;
      return {
        executionId: 'exec',
        exitCode: 1,
        canceled: false,
        termination: 'natural',
        signal: null,
        durationMs: 1,
        truncated: false,
        outputBytes: 1,
      };
    });
    const sessions = new ManagedCommandSessions(runner);
    const owner = { taskId: 'task', turnId: 'turn' };
    const { sessionId } = await sessions.start(spec, owner);
    try {
      const stop = new AbortController();
      const pending = sessions.waitFor(sessionId, owner, 600000, 0, stop.signal);
      stop.abort(new Error('stopped'));
      await expect(pending).rejects.toThrow('stopped');
      const completed = sessions.waitFor(sessionId, owner, 600000);
      finish();
      const snapshot = (await completed)!;
      const output = snapshot.chunks.map((c) => c.text).join('');
      expect(output).toMatch(/^FIRST.*bytes omitted.*LASTEPERM$/su);
      expect(output).not.toContain('�');
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(65536);
      expect(Buffer.byteLength(output)).toBeGreaterThan(65000);
      expect(snapshot.nextCursor).toBe(2021);
      expect(snapshot.hint).toContain('escalate:true');
      expect(sessions.poll(sessionId, owner, snapshot.nextCursor).chunks).toEqual([]);
      expect(sessions.poll(sessionId, owner, 2020).chunks.map((c) => c.text)).toEqual(['EPERM']);
      expect(sessions.commandIdentity(sessionId, owner).mode).toBe('sandboxed');
    } finally {
      finish();
      await sessions.dispose();
    }
  });
});
