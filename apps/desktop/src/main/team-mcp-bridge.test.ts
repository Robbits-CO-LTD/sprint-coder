import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TeamMcpBridge as ProductionTeamMcpBridge,
  MAX_CONCURRENT_CONNECTIONS,
  defaultSocketPathFactory,
  type TeamMcpRegistration,
} from './team-mcp-bridge';
import type { TeamCoordinator } from './team-coordinator';
import { whenToolResultDelivered } from './tool-result-delivery';
import { queryNativeProcessIdentity } from './native-process-identity';
import {
  PROJECT_MEMORY_MCP_TOOL_NAMES,
  TEAM_ASSIGN_TASKS_MAX_BYTES,
  TEAM_ASSIGN_TASKS_TOO_LARGE_MESSAGE,
  TEAM_BRIDGE_MAX_REQUEST_BYTES,
  TEAM_CORE_MCP_TOOL_NAMES,
  WORKER_TEAM_MCP_TOOL_NAMES,
} from '../runtime-host/team-mcp-tool-contract';
import { TEAM_MCP_SERVER_SOURCE } from '../runtime-host/team-mcp-server-source';

class TeamMcpBridge extends ProductionTeamMcpBridge {
  override register(turnId: string, registration: TeamMcpRegistration): void {
    super.register(turnId, registration);
    const identity = queryNativeProcessIdentity(process.pid);
    if (identity === null || !this.bindRuntimeProcess(turnId, identity)) {
      throw new Error('Native process identity is required by Team MCP tests');
    }
  }
}

function fakeCoordinator(overrides: Partial<TeamCoordinator> = {}): TeamCoordinator {
  return {
    hireWorker: vi.fn(async () => ({ id: 'worker-1', role: 'role', state: 'ready' }) as never),
    hireWorkerAs: vi.fn(async () => ({ id: 'worker-1', role: 'role', state: 'ready' }) as never),
    sendToWorker: vi.fn(async () => {
      throw new Error('not used in this test');
    }),
    listWorkerReports: vi.fn(() => []),
    assignTask: vi.fn(async () => ({ executionId: 'execution-1', state: 'queued' }) as never),
    assignTaskAs: vi.fn(async () => ({ executionId: 'execution-1', state: 'queued' }) as never),
    assignTasks: vi.fn(
      async (_taskId: string, assignments: readonly unknown[]) =>
        assignments.map((_, index) => ({
          ok: true,
          submission: { executionId: `execution-batch-${index}`, state: 'queued' },
        })) as never,
    ),
    listAgentMessages: vi.fn(() => []),
    hasBusyWorkers: vi.fn(() => false),
    quietWorkers: vi.fn(() => []),
    takeOverdueWork: vi.fn(() => []),
    stopWorker: vi.fn(async () => ({ id: 'worker-1', state: 'stopped' }) as never),
    runWorkerTool: (_workerId: string, action: () => Promise<unknown>) => action(),
    teamLimitNotice: () => null,
    ...overrides,
  } as unknown as TeamCoordinator;
}

const bridges: TeamMcpBridge[] = [];
let nextRequestId = 1;
afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.dispose();
});

function testSocketPath(): () => string {
  return defaultSocketPathFactory(tmpdir());
}

function isExpectedWindowsPipeClose(error: Error & { code?: string }): boolean {
  return process.platform === 'win32' && ['EPIPE', 'ECONNRESET'].includes(error.code ?? '');
}

/** Upper bound for a roundTrip that must receive its framed response. A healthy response still
 * resolves as soon as its line arrives, so this only bounds how long a broken bridge takes to fail.
 * On Windows every request crosses the PowerShell named-pipe broker, which keeps one pending pipe
 * listener and creates the next one only after an accept; concurrent clients therefore queue, and
 * on a loaded runner the slowest of four exceeded the 300ms default (CI run 36172446329). 5s
 * matches the bridge's default authentication deadline, by which it closes any connection whose
 * request it has not handled yet. The tools called here answer right after that handling, except
 * the Leader report wait, which answers within one 500ms poll once no Worker is busy.
 *
 * Tests that expect the bridge to close without responding keep their short grace: it must stay
 * well below that authentication deadline, or a missing immediate rejection would be masked by
 * the deadline's own close. */
const RESPONSE_TIMEOUT_MS = 5_000;

/** Sends one line and collects every line the server writes back before the socket closes (or a
 * short grace period elapses with no more data), then closes the connection. */
function roundTrip(
  socketPath: string,
  payload: unknown,
  graceMs = 300,
): Promise<{ lines: string[]; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = '';
    const lines: string[] = [];
    let closed = false;
    const finish = () => {
      clearTimeout(graceTimer);
      resolve({ lines, closed });
    };
    const graceTimer = setTimeout(() => {
      socket.destroy();
      finish();
    }, graceMs);
    const request =
      typeof payload === 'object' && payload !== null && !Array.isArray(payload)
        ? { requestId: `test-${nextRequestId++}`, ...payload }
        : payload;
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        lines.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        // Every request in this suite has exactly one response. Resolve as soon as that framed
        // response arrives instead of waiting out the grace window; callers that expect a response
        // pass RESPONSE_TIMEOUT_MS so a slow runner does not end with an empty `lines` array.
        socket.destroy();
        finish();
        return;
      }
    });
    socket.once('close', () => {
      closed = true;
      finish();
    });
    socket.once('error', (error: Error & { code?: string }) => {
      if (!isExpectedWindowsPipeClose(error)) {
        reject(error);
        return;
      }
      closed = true;
      finish();
    });
  });
}

describe('defaultSocketPathFactory', () => {
  it('only returns candidates whose byte length fits the platform sun_path limit', () => {
    const factory = defaultSocketPathFactory(
      '/some/long/looking/app-user-data/directory/path',
      'darwin',
    );
    const path = factory();
    expect(Buffer.byteLength(path, 'utf8')).toBeLessThanOrEqual(100);
  });

  it('returns a named-pipe endpoint on Windows', () => {
    const factory = defaultSocketPathFactory('C:\\ignored', 'win32');
    expect(factory()).toMatch(/^\\\\\.\\pipe\\sc-team-[0-9a-f]{32}$/);
  });

  it('generates a fresh path on every call', () => {
    const factory = defaultSocketPathFactory('/tmp');
    expect(factory()).not.toBe(factory());
  });
});

describe('TeamMcpBridge', () => {
  it.each(['native', 'managed'])(
    'counts a %s result as handed to the Leader only while its connection is there',
    async (path) => {
      const delivered = vi.fn();
      const waiting = vi.fn();
      let ready = true;
      const coordinator = fakeCoordinator({
        listWorkerReports: vi.fn(() => (ready ? [{ seq: 1, content: 'done' } as never] : [])),
        hasBusyWorkers: vi.fn(() => {
          waiting();
          return true;
        }),
      });
      let release = (): void => undefined;
      const bridge = new TeamMcpBridge(
        coordinator,
        testSocketPath(),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => {
          if (!ready) {
            await new Promise<void>((resolve) => {
              release = resolve;
              waiting();
            });
          }
          return whenToolResultDelivered({ ok: true }, delivered);
        },
      );
      bridges.push(bridge);
      const socketPath = (await bridge.ensureStarted()) as string;
      const token = TeamMcpBridge.generateToken();
      const register = () =>
        bridge.register('turn-delivery', {
          taskId: 'task-1',
          token,
          onOutcomesSurfaced: delivered,
          ...(path === 'native'
            ? {}
            : {
                managedTools: [
                  { name: 'team_wait_reports', description: '', inputSchema: { type: 'object' } },
                ],
                managedToolCatalogDigest: 'a'.repeat(64),
              }),
        });
      const payload = { token, tool: 'team_wait_reports', args: {} };
      register();
      await roundTrip(socketPath, payload, RESPONSE_TIMEOUT_MS);
      expect(delivered).toHaveBeenCalledOnce();

      ready = false;
      bridge.unregister('turn-delivery');
      register();
      const open = (bridge as unknown as { sockets: Set<unknown> }).sockets;
      const socket = createConnection(socketPath);
      socket.on('error', () => undefined);
      socket.write(`${JSON.stringify({ requestId: 'gone', ...payload })}\n`);
      await vi.waitFor(() => expect(waiting).toHaveBeenCalled(), RESPONSE_TIMEOUT_MS);
      socket.destroy();
      await vi.waitFor(() => expect(open.size).toBe(0), RESPONSE_TIMEOUT_MS);
      ready = true;
      release();
      // native の待ちは 0.5 秒ごとに見直す。
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(delivered).toHaveBeenCalledOnce();
    },
  );

  it('authenticates and dispatches a catalog-bound managed coding tool', async () => {
    const executeManaged = vi.fn(async (input, context) => ({ input, context }));
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      executeManaged,
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-managed', {
      taskId: 'task-managed',
      token,
      allowTeamTools: false,
      allowedTools: [],
      managedTools: [
        {
          name: 'read_file',
          description: 'Read a managed file',
          inputSchema: { type: 'object' },
        },
      ],
      managedToolCatalogDigest: 'a'.repeat(64),
    });

    const authentication = await roundTrip(
      socketPath as string,
      {
        token,
        tool: '__authenticate__',
        args: {},
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(authentication.lines[0] as string)).toMatchObject({
      ok: true,
      result: {
        allowedTools: [],
        managedTools: [{ name: 'read_file' }],
        toolCatalogDigest: 'a'.repeat(64),
      },
    });

    const response = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'read_file',
        args: { path: 'README.md' },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(response.lines[0] as string)).toMatchObject({
      ok: true,
      result: { input: { path: 'README.md' } },
    });
    expect(executeManaged).toHaveBeenCalledWith(
      { path: 'README.md' },
      expect.objectContaining({
        taskId: 'task-managed',
        turnId: 'turn-managed',
        toolName: 'read_file',
        catalogDigest: 'a'.repeat(64),
      }),
    );
  });

  it('reports the start and end of each tool, a failed one too, but not of authentication', async () => {
    const steps: string[] = [];
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async (input) => {
        steps.push('run');
        if ((input as { fail?: boolean }).fail) throw new Error('refused');
        return {};
      },
      (turnId) => {
        steps.push(`start ${turnId}`);
        return () => steps.push('end');
      },
    );
    bridges.push(bridge);
    const socketPath = (await bridge.ensureStarted()) as string;
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-tools', {
      taskId: 'task-tools',
      token,
      allowTeamTools: false,
      allowedTools: [],
      managedTools: [{ name: 'read_file', description: 'read', inputSchema: { type: 'object' } }],
      managedToolCatalogDigest: 'c'.repeat(64),
    });
    await roundTrip(socketPath, { token, tool: '__authenticate__', args: {} }, RESPONSE_TIMEOUT_MS);
    expect(steps).toEqual([]);
    for (const fail of [false, true]) {
      steps.length = 0;
      const { lines } = await roundTrip(
        socketPath,
        { token, tool: 'read_file', args: { fail } },
        RESPONSE_TIMEOUT_MS,
      );
      expect(JSON.parse(lines[0] as string)).toMatchObject({ ok: !fail });
      expect(steps).toEqual(['start turn-tools', 'run', 'end']);
    }
  });

  it('aborts the signal handed to a managed long-poll tool when the Turn registration ends (Issue #753)', async () => {
    let seen: AbortSignal | undefined;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const executeManaged = vi.fn(
      (_input: unknown, context: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          seen = context.signal;
          entered();
          context.signal.addEventListener('abort', () => resolve({ aborted: true }), {
            once: true,
          });
        }),
    );
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      executeManaged,
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    // A Leader's Team Turn: only it is given the managed Team tools (a Turn without Team is refused).
    bridge.register('turn-wait', {
      taskId: 'task-wait',
      token,
      role: 'leader',
      allowTeamTools: true,
      allowedTools: [],
      managedTools: [
        { name: 'team_wait_reports', description: 'wait', inputSchema: { type: 'object' } },
      ],
      managedToolCatalogDigest: 'b'.repeat(64),
    });
    const pending = roundTrip(
      socketPath as string,
      { token, tool: 'team_wait_reports', args: {} },
      RESPONSE_TIMEOUT_MS,
    );
    await started;
    expect(seen?.aborted).toBe(false);
    // Turn cancel / finish / failure all end in unregister.
    bridge.unregister('turn-wait');
    expect(seen?.aborted).toBe(true);
    const response = await pending;
    expect(JSON.parse(response.lines[0] as string)).toMatchObject({
      ok: true,
      result: { aborted: true },
    });
  });

  it('dispatches both auxiliary names through the managed executor, never native callbacks', async () => {
    const installSkill = vi.fn(async () => ({ unsafe: true }));
    const queueCandidate = vi.fn(async () => ({ unsafe: true }));
    const executeManaged = vi.fn(async (_input: unknown, context: { toolName: string }) => ({
      managed: context.toolName,
    }));
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      undefined,
      installSkill,
      queueCandidate,
      undefined,
      undefined,
      executeManaged,
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    const digest = 'a'.repeat(64);
    bridge.register('turn-auxiliary', {
      taskId: 'task-1',
      token,
      allowSkillInstall: true,
      allowProjectMemory: true,
      allowTeamTools: false,
      managedTools: ['project_memory_remember', 'skill_install'].map((name) => ({
        name,
        description: name,
        inputSchema: { type: 'object' },
      })),
      managedToolCatalogDigest: digest,
    });
    for (const tool of ['project_memory_remember', 'skill_install']) {
      const response = await roundTrip(
        socketPath as string,
        { token, tool, args: { marker: tool } },
        RESPONSE_TIMEOUT_MS,
      );
      expect(JSON.parse(response.lines[0] as string)).toMatchObject({
        ok: true,
        result: { managed: tool },
      });
    }
    expect(executeManaged).toHaveBeenCalledTimes(2);
    expect(executeManaged).toHaveBeenCalledWith(
      { marker: 'project_memory_remember' },
      expect.objectContaining({
        taskId: 'task-1',
        turnId: 'turn-auxiliary',
        toolName: 'project_memory_remember',
        catalogDigest: digest,
      }),
    );
    expect(installSkill).not.toHaveBeenCalled();
    expect(queueCandidate).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'catalog digest', digest: false, executor: true },
    { name: 'managed executor', digest: true, executor: false },
  ])('rejects an auxiliary call without its $name', async ({ digest, executor }) => {
    const nativeCandidate = vi.fn(async () => ({ unsafe: true }));
    const executeManaged = vi.fn(async () => ({ managed: true }));
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      undefined,
      undefined,
      nativeCandidate,
      undefined,
      undefined,
      executor ? executeManaged : undefined,
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-incomplete-auxiliary', {
      taskId: 'task-1',
      token,
      allowProjectMemory: true,
      allowTeamTools: false,
      managedTools: [
        {
          name: 'project_memory_remember',
          description: 'Project memory',
          inputSchema: { type: 'object' },
        },
      ],
      ...(digest ? { managedToolCatalogDigest: 'a'.repeat(64) } : {}),
    });
    const response = await roundTrip(
      socketPath as string,
      { token, tool: 'project_memory_remember', args: { content: 'synthetic' } },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(response.lines[0] as string)).toMatchObject({ ok: false });
    expect(executeManaged).not.toHaveBeenCalled();
    expect(nativeCandidate).not.toHaveBeenCalled();
  });

  it('waits within the authentication deadline for a delayed runtime process binding', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new ProductionTeamMcpBridge(coordinator, testSocketPath(), 1_000);
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = ProductionTeamMcpBridge.generateToken();
    bridge.register('turn-delayed', { taskId: 'task-delayed', token });

    const authentication = roundTrip(
      socketPath as string,
      {
        token,
        tool: '__authenticate__',
        args: {},
      },
      1_500,
    );
    await new Promise((resolve) => setTimeout(resolve, 75));
    const identity = queryNativeProcessIdentity(process.pid);
    expect(identity).not.toBeNull();
    expect(bridge.bindRuntimeProcess('turn-delayed', identity!)).toBe(true);

    const { lines } = await authentication;
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      ok: true,
      result: { authenticated: true },
    });
    if (process.platform === 'win32') expect(socketPath).toMatch(/^\\\\\.\\pipe\\/);
  });

  it('keeps an invalid token fail-closed while a valid token is waiting for process binding', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new ProductionTeamMcpBridge(coordinator, testSocketPath(), 1_000);
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = ProductionTeamMcpBridge.generateToken();
    bridge.register('turn-valid-pending', { taskId: 'task-valid', token });

    const validAuthentication = roundTrip(
      socketPath as string,
      { token, tool: '__authenticate__', args: {} },
      1_500,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const invalidAuthentication = await roundTrip(
      socketPath as string,
      { token: 'invalid-token', tool: '__authenticate__', args: {} },
      500,
    );
    expect(invalidAuthentication.lines).toHaveLength(0);
    expect(invalidAuthentication.closed).toBe(true);

    const identity = queryNativeProcessIdentity(process.pid);
    expect(identity).not.toBeNull();
    expect(bridge.bindRuntimeProcess('turn-valid-pending', identity!)).toBe(true);
    const validResult = await validAuthentication;
    expect(JSON.parse(validResult.lines[0] as string)).toMatchObject({
      ok: true,
      result: { authenticated: true },
    });
  });

  it('rejects a copied bearer token when runtime binding misses the existing deadline', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new ProductionTeamMcpBridge(coordinator, testSocketPath(), 100);
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = ProductionTeamMcpBridge.generateToken();
    bridge.register('turn-unbound', { taskId: 'task-victim', token });

    const { lines, closed } = await roundTrip(
      socketPath as string,
      { token, tool: '__authenticate__', args: {} },
      1_000,
    );

    expect(lines).toHaveLength(0);
    expect(closed).toBe(true);
  });

  it('releases a pending process-binding authentication when the turn is unregistered', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new ProductionTeamMcpBridge(coordinator, testSocketPath(), 1_000);
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = ProductionTeamMcpBridge.generateToken();
    bridge.register('turn-unregister-wait', { taskId: 'task-victim', token });

    const authentication = roundTrip(
      socketPath as string,
      { token, tool: '__authenticate__', args: {} },
      1_500,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    bridge.unregister('turn-unregister-wait');

    const { lines, closed } = await authentication;
    expect(lines).toHaveLength(0);
    expect(closed).toBe(true);
  });

  it("rejects a valid token used from another turn's process tree", async () => {
    const coordinator = fakeCoordinator();
    const bridge = new ProductionTeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = ProductionTeamMcpBridge.generateToken();
    const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      stdio: 'ignore',
    });
    await new Promise<void>((resolve, reject) => {
      victim.once('spawn', resolve);
      victim.once('error', reject);
    });
    try {
      const victimIdentity = queryNativeProcessIdentity(victim.pid!);
      expect(victimIdentity).not.toBeNull();
      bridge.register('turn-victim', { taskId: 'task-victim', token });
      expect(bridge.bindRuntimeProcess('turn-victim', victimIdentity!)).toBe(true);
      const attackerIdentity = queryNativeProcessIdentity(process.pid);
      expect(attackerIdentity).not.toBeNull();
      bridge.register('turn-attacker', {
        taskId: 'task-attacker',
        token: ProductionTeamMcpBridge.generateToken(),
      });
      expect(bridge.bindRuntimeProcess('turn-attacker', attackerIdentity!)).toBe(true);

      // The test process is strongly bound to a different turn and owns the copied victim token,
      // but it is the victim CLI's parent rather than one of its descendants.
      const { lines, closed } = await roundTrip(socketPath as string, {
        token,
        tool: '__authenticate__',
        args: {},
      });
      expect(lines).toHaveLength(0);
      expect(closed).toBe(true);
    } finally {
      victim.kill();
      await new Promise<void>((resolve) => victim.once('exit', () => resolve()));
    }
  });

  it('rejects stale and PID-reused runtime identities before registration is activated', async () => {
    const bridge = new ProductionTeamMcpBridge(fakeCoordinator(), testSocketPath());
    bridges.push(bridge);
    const current = queryNativeProcessIdentity(process.pid);
    expect(current).not.toBeNull();
    bridge.register('turn-reused', {
      taskId: 'task-reused',
      token: ProductionTeamMcpBridge.generateToken(),
    });
    expect(
      bridge.bindRuntimeProcess('turn-reused', {
        ...current!,
        startIdentity: `${current!.startIdentity}-reused`,
      }),
    ).toBe(false);

    const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      exited.once('exit', () => resolve());
      exited.once('error', reject);
    });
    expect(
      bridge.bindRuntimeProcess('turn-reused', {
        pid: exited.pid!,
        parentPid: process.pid,
        startIdentity: 'already-exited',
      }),
    ).toBe(false);
  });

  it('accepts a legitimate MCP client that is a descendant of the bound CLI process', async () => {
    const bridge = new TeamMcpBridge(fakeCoordinator(), testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-child', { taskId: 'task-child', token });
    const script = String.raw`
const { createConnection } = require('node:net');
const socket = createConnection(process.env.TEST_TEAM_SOCKET);
const timer = setTimeout(() => process.exit(2), 5000);
socket.once('connect', () => socket.write(process.env.TEST_TEAM_REQUEST + '\n'));
socket.once('data', (chunk) => {
  clearTimeout(timer);
  process.stdout.write(chunk);
  socket.destroy();
});
socket.once('error', (error) => {
  clearTimeout(timer);
  process.stderr.write(error.message);
  process.exit(1);
});
`;
    const request = JSON.stringify({
      requestId: 'legitimate-child',
      token,
      tool: '__authenticate__',
      args: {},
    });
    const child = spawn(process.execPath, ['-e', script], {
      env: {
        ...process.env,
        TEST_TEAM_SOCKET: socketPath as string,
        TEST_TEAM_REQUEST: request,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
        child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
        child.once('error', reject);
        child.once('exit', (code) => resolve({ code, stdout, stderr }));
      },
    );

    expect(result, result.stderr).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(result.stdout)).toMatchObject({
      requestId: 'legitimate-child',
      ok: true,
      result: { authenticated: true },
    });
  });

  it('returns registered tool capabilities during authentication', async () => {
    const bridge = new TeamMcpBridge(fakeCoordinator(), testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-project-memory', {
      taskId: 'task-1',
      token,
      allowProjectMemory: true,
      allowTeamTools: false,
    });

    const response = await roundTrip(
      socketPath as string,
      {
        token,
        tool: '__authenticate__',
        args: {},
      },
      RESPONSE_TIMEOUT_MS,
    );

    expect(JSON.parse(response.lines[0] as string)).toMatchObject({
      ok: true,
      result: {
        authenticated: true,
        capabilities: { projectMemory: true, skillInstall: false, teamTools: false },
        allowedTools: PROJECT_MEMORY_MCP_TOOL_NAMES,
      },
    });
  });

  it('returns the exact Worker role inventory without the Manager-only hire tool', async () => {
    const bridge = new TeamMcpBridge(fakeCoordinator(), testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-worker-inventory', {
      taskId: 'task-1',
      token,
      role: 'worker',
      allowTeamTools: true,
      allowedTools: WORKER_TEAM_MCP_TOOL_NAMES,
    });

    const response = await roundTrip(
      socketPath as string,
      {
        token,
        tool: '__authenticate__',
        args: {},
      },
      RESPONSE_TIMEOUT_MS,
    );

    const result = JSON.parse(response.lines[0] as string).result as {
      allowedTools: string[];
    };
    expect(result.allowedTools).toEqual(WORKER_TEAM_MCP_TOOL_NAMES);
    expect(result.allowedTools).not.toContain('team_hire_worker');
  });

  it('closes accepted sockets during dispose instead of hanging app shutdown', async () => {
    const bridge = new TeamMcpBridge(fakeCoordinator(), testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    expect(socketPath).not.toBeNull();
    const socket = createConnection(socketPath as string);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const clientClosed = new Promise<string>((resolve) =>
      socket.once('close', () => resolve('closed')),
    );

    await expect(
      Promise.race([
        bridge.dispose().then(() => 'disposed'),
        new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 500)),
      ]),
    ).resolves.toBe('disposed');
    await expect(
      Promise.race([
        clientClosed,
        new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 500)),
      ]),
    ).resolves.toBe('closed');
    expect(socket.destroyed).toBe(true);
  });

  it('closes an unauthenticated connection after a bounded grace period', async () => {
    const bridge = new TeamMcpBridge(fakeCoordinator(), testSocketPath(), 25);
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    expect(socketPath).not.toBeNull();

    const socket = createConnection(socketPath as string);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('connection was not closed')), 500);
      socket.once('error', (error: Error & { code?: string }) => {
        if (isExpectedWindowsPipeClose(error)) {
          clearTimeout(timeout);
          resolve();
        } else reject(error);
      });
      socket.once('close', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    expect(socket.destroyed).toBe(true);
  });

  it('closes a connection whose pending request exceeds the input limit', async () => {
    const bridge = new TeamMcpBridge(fakeCoordinator(), testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    expect(socketPath).not.toBeNull();

    const socket = createConnection(socketPath as string);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('oversized connection was not closed')),
        500,
      );
      socket.once('connect', () => socket.write(Buffer.alloc(1024 * 1024 + 1, 'x')));
      socket.once('error', (error: Error & { code?: string }) => {
        if (isExpectedWindowsPipeClose(error)) {
          clearTimeout(timeout);
          resolve();
        } else reject(error);
      });
      socket.once('close', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    expect(socket.destroyed).toBe(true);
  });

  it('forwards a call authenticated with the registered token to executeTeamTool', async () => {
    // team_stop_worker (not team_hire_worker) deliberately: executeTeamTool's hire branch pauses
    // for HIRE_PACING_MS (production-default 1200ms, a deliberate anti-"instant burst" cadence —
    // see team-tools.ts) before resolving, which would make this a slow, timing-fragile test for
    // a property team-tools-execute.test.ts already covers directly. Auth/forwarding is
    // tool-agnostic, so any tool proves the same thing here.
    const coordinator = fakeCoordinator();
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    expect(socketPath).not.toBeNull();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-1', { taskId: 'task-1', token });

    const { lines, closed } = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_stop_worker',
        args: { workerId: 'worker-1' },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(closed).toBe(false);
    expect(lines).toHaveLength(1);
    const response = JSON.parse(lines[0] as string) as {
      ok: boolean;
      result: { workerId: string };
    };
    expect(response.ok).toBe(true);
    expect(response.result.workerId).toBe('worker-1');
    expect(coordinator.stopWorker).toHaveBeenCalledWith('task-1', 'worker-1');
  });

  it('rejects a leaf Worker that calls hire directly through the bridge', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-worker', {
      taskId: 'task-1',
      token,
      requesterAgentId: 'worker-1',
      role: 'worker',
      allowedTools: ['team_send_message', 'team_get_status'],
    });

    const { lines, closed } = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_hire_worker',
        args: { role: 'unauthorized', objective: 'escalate privileges' },
      },
      RESPONSE_TIMEOUT_MS,
    );

    expect(closed).toBe(false);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      ok: false,
      error: 'Tool is not allowed for this Team MCP role',
    });
    expect(coordinator.hireWorker).not.toHaveBeenCalled();
    expect(coordinator.hireWorkerAs).not.toHaveBeenCalled();
  });

  it('fails closed when a registration omits its role', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-missing-role', {
      taskId: 'task-1',
      token,
      requesterAgentId: 'worker-1',
      allowedTools: ['team_hire_worker', 'team_get_status'],
    });

    const { lines } = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_hire_worker',
        args: { role: 'unauthorized', objective: 'exploit a missing role' },
      },
      RESPONSE_TIMEOUT_MS,
    );

    expect(JSON.parse(lines[0] as string)).toMatchObject({
      ok: false,
      error: 'Tool is not allowed for this Team MCP role',
    });
    expect(coordinator.hireWorkerAs).not.toHaveBeenCalled();
  });

  it('starts a new Turn report wait after the messages that already existed at registration', async () => {
    const listWorkerReports = vi.fn(
      () =>
        [
          {
            sourceAgentId: 'fresh-worker',
            seq: 8,
            content: 'fresh report',
            executionId: 'execution-2',
            attemptId: 'attempt-2',
          },
        ] as never,
    );
    const coordinator = fakeCoordinator({ listWorkerReports } as Partial<TeamCoordinator>);
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-follow-up', {
      taskId: 'task-1',
      token,
      initialWaitCursor: 7,
    });

    await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_wait_reports',
        args: {},
      },
      RESPONSE_TIMEOUT_MS,
    );

    expect(listWorkerReports).toHaveBeenCalledWith('task-1', 7, undefined);
  });

  it('rejects unmanaged Skill installation even for a turn bound to skill-creator', async () => {
    const installSkill = vi.fn(async (input: unknown) => ({
      id: 'draft-1',
      skillId: 'reviewer',
      kind: 'chat',
      files: [{ path: 'SKILL.md', content: 'x' }],
      input,
    }));
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      undefined,
      installSkill,
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const deniedToken = TeamMcpBridge.generateToken();
    bridge.register('turn-denied', { taskId: 'task-1', token: deniedToken });
    const denied = await roundTrip(
      socketPath as string,
      {
        token: deniedToken,
        tool: 'skill_install',
        args: { kind: 'chat', skillId: 'reviewer', files: [] },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(denied.lines[0] as string)).toMatchObject({ ok: false });

    const allowedToken = TeamMcpBridge.generateToken();
    bridge.register('turn-allowed', {
      taskId: 'task-1',
      token: allowedToken,
      allowSkillInstall: true,
    });
    const unmanaged = await roundTrip(
      socketPath as string,
      {
        token: allowedToken,
        tool: 'skill_install',
        args: { kind: 'chat', skillId: 'reviewer', files: [{ path: 'SKILL.md', content: 'x' }] },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(unmanaged.lines[0] as string)).toMatchObject({ ok: false });
    expect(installSkill).not.toHaveBeenCalled();
  });

  it.skip('allows prepared Skill installation only for a turn explicitly bound to import-skill', async () => {
    const digest = 'a'.repeat(64);
    const installPreparedSkill = vi.fn(async (input: unknown) => ({
      enabled: true,
      input,
    }));
    const readImportSkillSource = vi.fn(async () => ({ digest, files: [] }));
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      undefined,
      undefined,
      undefined,
      installPreparedSkill,
      readImportSkillSource,
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const deniedToken = TeamMcpBridge.generateToken();
    bridge.register('turn-denied', { taskId: 'task-1', token: deniedToken });
    const denied = await roundTrip(socketPath as string, {
      token: deniedToken,
      tool: 'skill_import_install',
      args: { kind: 'chat', skillId: 'writer', files: [] },
    });
    expect(JSON.parse(denied.lines[0] as string)).toMatchObject({ ok: false });

    const allowedToken = TeamMcpBridge.generateToken();
    bridge.register('turn-allowed', {
      taskId: 'task-1',
      token: allowedToken,
      // @ts-expect-error removed legacy capability fixture
      allowSkillImports: true,
      skillImportUserText: 'IMPORT_SKILL claude writer',
    });
    const read = await roundTrip(socketPath as string, {
      token: allowedToken,
      tool: 'skill_import_read',
      args: { cli: 'claude', skillId: 'writer' },
    });
    expect(JSON.parse(read.lines[0] as string)).toMatchObject({ ok: true });
    const mismatched = await roundTrip(socketPath as string, {
      token: allowedToken,
      tool: 'skill_import_install',
      args: {
        source: { cli: 'claude', skillId: 'writer', digest: 'f'.repeat(64) },
        kind: 'chat',
        skillId: 'writer',
        files: [{ path: 'SKILL.md', content: 'prepared' }],
      },
    });
    expect(JSON.parse(mismatched.lines[0] as string)).toMatchObject({ ok: false });
    const allowed = await roundTrip(socketPath as string, {
      token: allowedToken,
      tool: 'skill_import_install',
      args: {
        source: { cli: 'claude', skillId: 'writer', digest },
        kind: 'chat',
        skillId: 'writer',
        files: [{ path: 'SKILL.md', content: 'prepared' }],
      },
    });
    expect(JSON.parse(allowed.lines[0] as string)).toMatchObject({
      ok: true,
      result: { enabled: true },
    });
    const repeated = await roundTrip(socketPath as string, {
      token: allowedToken,
      tool: 'skill_import_install',
      args: {
        source: { cli: 'claude', skillId: 'writer', digest },
        kind: 'chat',
        skillId: 'another-writer',
        files: [{ path: 'SKILL.md', content: 'another prepared skill' }],
      },
    });
    expect(JSON.parse(repeated.lines[0] as string)).toMatchObject({ ok: false });
    expect(installPreparedSkill).toHaveBeenCalledOnce();
  });

  it.skip('allows safe source reading only for a turn explicitly bound to import-skill', async () => {
    const readImportSkillSource = vi.fn(async (input: unknown) => ({
      digest: 'b'.repeat(64),
      files: [],
      input,
    }));
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      readImportSkillSource,
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-import', {
      taskId: 'task-1',
      token,
      // @ts-expect-error removed legacy capability fixture
      allowSkillImports: true,
      skillImportUserText: 'IMPORT_SKILL claude writer',
    });

    const response = await roundTrip(socketPath as string, {
      token,
      tool: 'skill_import_read',
      args: { cli: 'claude', skillId: 'writer' },
    });

    expect(JSON.parse(response.lines[0] as string)).toMatchObject({
      ok: true,
      result: { files: [] },
    });
    expect(readImportSkillSource).toHaveBeenCalledWith(
      { cli: 'claude', skillId: 'writer' },
      { taskId: 'task-1', turnId: 'turn-import' },
    );
    const repeated = await roundTrip(socketPath as string, {
      token,
      tool: 'skill_import_read',
      args: { cli: 'claude', skillId: 'writer' },
    });
    expect(JSON.parse(repeated.lines[0] as string)).toMatchObject({ ok: false });
    expect(readImportSkillSource).toHaveBeenCalledOnce();
  });

  it('rejects Skill source access when the current user message is ambiguous', async () => {
    const readImportSkillSource = vi.fn(async () => ({ digest: 'c'.repeat(64), files: [] }));
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      readImportSkillSource,
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-import', {
      taskId: 'task-1',
      token,
      // @ts-expect-error removed legacy capability fixture
      allowSkillImports: true,
      skillImportUserText: 'Claude の skill は import しないで',
    });

    const response = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'skill_import_read',
        args: { cli: 'claude', skillId: 'skill' },
      },
      RESPONSE_TIMEOUT_MS,
    );

    expect(JSON.parse(response.lines[0] as string)).toMatchObject({ ok: false });
    expect(readImportSkillSource).not.toHaveBeenCalled();
  });

  it('rejects unmanaged Project memory even for an eligible Leader turn', async () => {
    const queueCandidate = vi.fn(async () => ({ queued: true }));
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      undefined,
      undefined,
      queueCandidate,
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const deniedToken = TeamMcpBridge.generateToken();
    bridge.register('turn-denied', { taskId: 'task-1', token: deniedToken });
    const denied = await roundTrip(
      socketPath as string,
      {
        token: deniedToken,
        tool: 'project_memory_remember',
        args: { content: 'stable fact' },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(denied.lines[0] as string)).toMatchObject({ ok: false });

    const allowedToken = TeamMcpBridge.generateToken();
    bridge.register('turn-allowed', {
      taskId: 'task-1',
      token: allowedToken,
      allowProjectMemory: true,
      allowTeamTools: false,
    });
    const unmanaged = await roundTrip(
      socketPath as string,
      {
        token: allowedToken,
        tool: 'project_memory_remember',
        args: { content: 'stable fact' },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(unmanaged.lines[0] as string)).toMatchObject({ ok: false });
    expect(queueCandidate).not.toHaveBeenCalled();
  });

  it('does not expose Team tools to a Skill Creator-only turn', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-skill-creator', {
      taskId: 'task-1',
      token,
      allowSkillInstall: true,
      allowTeamTools: false,
    });
    const response = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_stop_worker',
        args: { workerId: 'worker-1' },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(response.lines[0] as string)).toMatchObject({ ok: false });
    expect(coordinator.stopWorker).not.toHaveBeenCalled();
  });

  it('binds model catalog lookup to the registered Task instead of model arguments', async () => {
    const listModelCandidates = vi.fn(async (input: unknown) => ({
      revision: 1,
      total: 1,
      items: [{ connectionId: 'builtin:codex-cli', modelId: 'gpt-5.6-sol' }],
      nextCursor: null,
      query: input,
    }));
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      testSocketPath(),
      undefined,
      listModelCandidates,
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-models', { taskId: 'task-trusted', token });

    const { lines } = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_list_models',
        args: { capabilities: ['reasoning'], limit: 20 },
      },
      RESPONSE_TIMEOUT_MS,
    );

    expect(JSON.parse(lines[0] as string)).toMatchObject({
      ok: true,
      result: { total: 1 },
    });
    expect(listModelCandidates).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-trusted',
        capabilities: ['reasoning'],
        limit: 20,
      }),
    );
  });

  it('binds Manager authority to the registered token rather than request arguments', async () => {
    const coordinator = fakeCoordinator({ workspaceWriteLimits: null });
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-manager', {
      taskId: 'task-1',
      token,
      requesterAgentId: 'manager-1',
      contextOwner: { type: 'team_execution', id: 'parent-execution-1' },
    });

    const { lines } = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_assign_task',
        args: { workerId: 'worker-1', objective: '実装する', doneCriteria: ['完了'] },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      ok: true,
      result: { executionId: 'execution-1', state: 'queued' },
    });
    expect(coordinator.assignTaskAs).toHaveBeenCalledWith(
      {
        taskId: 'task-1',
        targetAgentId: 'worker-1',
        content: '実装する',
        doneCriteria: ['完了'],
        accessMode: 'read-only',
      },
      'manager-1',
      { type: 'team_execution', id: 'parent-execution-1' },
    );

    const blockedWrite = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_assign_task',
        args: {
          workerId: 'worker-1',
          objective: '書き込む',
          doneCriteria: ['完了'],
          access: 'workspace-write',
        },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(blockedWrite.lines[0] as string)).toMatchObject({
      ok: true,
      result: {
        ok: false,
        code: 'execution_access_ceiling',
        message: expect.stringContaining('親Agent'),
        details: {
          accessCeiling: 'read-only',
          requestedAccess: 'workspace-write',
          requiredManagerWriteCapable: true,
          requiredManagerAccess: 'workspace-write',
          recovery: 'notify_parent',
        },
      },
    });
    expect(coordinator.assignTaskAs).toHaveBeenCalledTimes(1);

    const forgedWrite = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_assign_task',
        args: {
          workerId: 'worker-1',
          objective: '書き込む',
          doneCriteria: ['完了'],
          access: 'workspace-write',
          accessCeiling: 'workspace-write',
        },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(forgedWrite.lines[0] as string)).toMatchObject({ ok: false });
    expect(coordinator.assignTaskAs).toHaveBeenCalledTimes(1);

    const writeToken = TeamMcpBridge.generateToken();
    bridge.register('turn-write-manager', {
      taskId: 'task-1',
      token: writeToken,
      requesterAgentId: 'manager-1',
      accessCeiling: 'workspace-write',
      contextOwner: { type: 'team_execution', id: 'write-parent-execution' },
    });
    const allowedWrite = await roundTrip(
      socketPath as string,
      {
        token: writeToken,
        tool: 'team_assign_task',
        args: {
          workerId: 'worker-1',
          objective: '書き込む',
          doneCriteria: ['完了'],
          access: 'workspace-write',
        },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(allowedWrite.lines[0] as string)).toMatchObject({
      ok: true,
      result: { ok: true, executionId: 'execution-1' },
    });
    expect(coordinator.assignTaskAs).toHaveBeenLastCalledWith(
      expect.objectContaining({ accessMode: 'workspace-write' }),
      'manager-1',
      { type: 'team_execution', id: 'write-parent-execution' },
    );
  });

  it('routes a native Leader team_assign_tasks call as one batch bound to the token (issue #864)', async () => {
    const coordinator = fakeCoordinator({ workspaceWriteLimits: null } as never);
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-leader', {
      taskId: 'task-1',
      token,
      role: 'leader',
      allowedTools: TEAM_CORE_MCP_TOOL_NAMES,
      contextOwner: { type: 'turn', id: 'turn-leader' },
    });

    const { lines } = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_assign_tasks',
        args: {
          assignments: [
            { workerId: 'worker-1', objective: 'one', doneCriteria: ['done'] },
            {
              workerId: 'worker-2',
              objective: 'two',
              doneCriteria: ['done'],
              access: 'workspace-write',
            },
          ],
        },
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      ok: true,
      result: {
        ok: true,
        assigned: 2,
        failed: 0,
        results: [
          { index: 0, workerId: 'worker-1', ok: true, executionId: 'execution-batch-0' },
          { index: 1, workerId: 'worker-2', ok: true, executionId: 'execution-batch-1' },
        ],
      },
    });
    expect(coordinator.assignTasks).toHaveBeenCalledTimes(1);
    expect(coordinator.assignTasks).toHaveBeenCalledWith(
      'task-1',
      [
        expect.objectContaining({ targetAgentId: 'worker-1', accessMode: 'read-only' }),
        expect.objectContaining({ targetAgentId: 'worker-2', accessMode: 'workspace-write' }),
      ],
      null,
      { type: 'turn', id: 'turn-leader' },
    );
    expect(coordinator.assignTask).not.toHaveBeenCalled();
  });

  describe('a team_assign_tasks batch too large for the bridge (issue #864)', () => {
    const leaderBridge = async () => {
      const coordinator = fakeCoordinator({ workspaceWriteLimits: null } as never);
      const bridge = new TeamMcpBridge(coordinator, testSocketPath());
      bridges.push(bridge);
      const socketPath = (await bridge.ensureStarted()) as string;
      const token = TeamMcpBridge.generateToken();
      bridge.register('turn-leader', {
        taskId: 'task-1',
        token,
        role: 'leader',
        allowedTools: TEAM_CORE_MCP_TOOL_NAMES,
        contextOwner: { type: 'turn', id: 'turn-leader' },
      });
      return { coordinator, socketPath, token };
    };

    it('answers a batch between the batch limit and the bridge buffer instead of being dropped', async () => {
      const { coordinator, socketPath, token } = await leaderBridge();
      const args = {
        assignments: Array.from({ length: 25 }, (_, index) => ({
          workerId: `worker-${index}`,
          objective: 'あ'.repeat(9_000),
          doneCriteria: ['done'],
        })),
      };
      const bytes = Buffer.byteLength(JSON.stringify(args), 'utf8');
      expect(bytes).toBeGreaterThan(TEAM_ASSIGN_TASKS_MAX_BYTES);
      expect(bytes).toBeLessThan(TEAM_BRIDGE_MAX_REQUEST_BYTES - 1_024);

      const { lines } = await roundTrip(
        socketPath,
        { token, tool: 'team_assign_tasks', args },
        RESPONSE_TIMEOUT_MS,
      );
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toMatchObject({
        ok: true,
        result: {
          ok: false,
          code: 'request_too_large',
          message: TEAM_ASSIGN_TASKS_TOO_LARGE_MESSAGE,
        },
      });
      expect(coordinator.assignTasks).not.toHaveBeenCalled();
    });

    it('is refused by the real MCP server before the bridge, which stays connected', async () => {
      const { coordinator, socketPath, token } = await leaderBridge();
      const directory = mkdtempSync(join(tmpdir(), 'team-mcp-server-'));
      const scriptPath = join(directory, 'server.cjs');
      writeFileSync(scriptPath, TEAM_MCP_SERVER_SOURCE);
      const child = spawn(process.execPath, [scriptPath], {
        env: { ...process.env, TEAM_BRIDGE_SOCKET: socketPath, TEAM_BRIDGE_TOKEN: token },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stderr.resume();
      const replies = new Map<unknown, Record<string, unknown>>();
      const waiters = new Map<unknown, (reply: Record<string, unknown>) => void>();
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (line.trim() === '') return;
        const reply = JSON.parse(line) as Record<string, unknown>;
        const waiter = waiters.get(reply['id']);
        if (waiter === undefined) replies.set(reply['id'], reply);
        else waiter(reply);
      });
      const call = (id: number, name: string, args: unknown) => {
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`,
        );
        return new Promise<Record<string, unknown>>((resolve) => {
          const ready = replies.get(id);
          if (ready !== undefined) resolve(ready);
          else waiters.set(id, resolve);
        });
      };
      const text = (reply: Record<string, unknown>) =>
        (reply['result'] as { content: { text: string }[] }).content[0]!.text;
      try {
        // Fifty 7,000-character objectives in a 3-byte script: over 1 MiB of UTF-8.
        const refused = await call(1, 'team_assign_tasks', {
          assignments: Array.from({ length: 50 }, (_, index) => ({
            workerId: `worker-${index}`,
            objective: 'あ'.repeat(7_000),
            doneCriteria: ['done'],
          })),
        });
        expect(refused['result']).toMatchObject({ isError: true });
        expect(JSON.parse(text(refused))).toMatchObject({
          ok: false,
          code: 'request_too_large',
          message: TEAM_ASSIGN_TASKS_TOO_LARGE_MESSAGE,
        });
        // Any other request too big for the bridge is answered too, not sent to be dropped.
        const huge = await call(2, 'team_send_to_worker', {
          workerId: 'worker-1',
          content: 'あ'.repeat(400_000),
        });
        expect(huge['result']).toMatchObject({ isError: true });
        expect(text(huge)).toContain('too large');
        // The connection survived both, so the next call still goes through the bridge.
        const batch = await call(3, 'team_assign_tasks', {
          assignments: [{ workerId: 'worker-1', objective: 'one', doneCriteria: ['done'] }],
        });
        expect(batch['result']).not.toMatchObject({ isError: true });
        expect(JSON.parse(text(batch))).toMatchObject({ ok: true, assigned: 1 });
        expect(coordinator.assignTasks).toHaveBeenCalledTimes(1);
      } finally {
        child.kill();
        rmSync(directory, { recursive: true, force: true });
      }
    }, 20_000);
  });

  it('closes the connection without responding to an unknown token', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    bridge.register('turn-1', { taskId: 'task-1', token: TeamMcpBridge.generateToken() });

    const { lines, closed } = await roundTrip(socketPath as string, {
      token: 'attacker-guessed-token-that-is-wrong',
      tool: 'team_hire_worker',
      args: { role: 'x', objective: 'y' },
    });
    expect(lines).toHaveLength(0);
    expect(closed).toBe(true);
    expect(coordinator.hireWorker).not.toHaveBeenCalled();
  });

  it('rejects a token whose length differs from any registered token (no timingSafeEqual crash)', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    bridge.register('turn-1', { taskId: 'task-1', token: TeamMcpBridge.generateToken() });

    const { lines, closed } = await roundTrip(socketPath as string, {
      token: 'short',
      tool: 'team_hire_worker',
      args: {},
    });
    expect(lines).toHaveLength(0);
    expect(closed).toBe(true);
  });

  it('rejects calls for a turn that was already unregistered', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-1', { taskId: 'task-1', token });
    bridge.unregister('turn-1');

    const { lines, closed } = await roundTrip(socketPath as string, {
      token,
      tool: 'team_hire_worker',
      args: { role: 'x', objective: 'y' },
    });
    expect(lines).toHaveLength(0);
    expect(closed).toBe(true);
    expect(coordinator.hireWorker).not.toHaveBeenCalled();
  });

  it('reports an unregistered tool as {ok:false} rather than crashing the connection', async () => {
    const coordinator = fakeCoordinator();
    const bridge = new TeamMcpBridge(coordinator, testSocketPath());
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-1', { taskId: 'task-1', token });

    const { lines, closed } = await roundTrip(
      socketPath as string,
      {
        token,
        tool: 'team_not_a_real_tool',
        args: {},
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(closed).toBe(false);
    const response = JSON.parse(lines[0] as string) as { ok: false; error: string };
    expect(response.ok).toBe(false);
    expect(response.error).toContain('Tool is not allowed');
  });

  it('ensureStarted is idempotent and returns the same socket across calls', async () => {
    const bridge = new TeamMcpBridge(fakeCoordinator(), testSocketPath());
    bridges.push(bridge);
    const first = await bridge.ensureStarted();
    const second = await bridge.ensureStarted();
    expect(first).toBe(second);
  });
});

describe.runIf(process.platform === 'win32')('TeamMcpBridge Windows DACL', () => {
  it('serves authenticated requests through the user-scoped named pipe', async () => {
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      defaultSocketPathFactory('C:\\ignored', 'win32'),
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    expect(socketPath).not.toBeNull();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-windows', { taskId: 'task-windows', token });
    const response = await roundTrip(
      socketPath as string,
      {
        token,
        tool: '__authenticate__',
        args: {},
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(response.lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        ok: true,
        result: expect.objectContaining({ authenticated: true }),
      }),
    );
  });

  it('accepts rapid sequential reconnects on the same named pipe', async () => {
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      defaultSocketPathFactory('C:\\ignored', 'win32'),
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-windows-reconnect', { taskId: 'task-windows', token });

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await roundTrip(
        socketPath as string,
        {
          token,
          tool: '__authenticate__',
          args: {},
        },
        RESPONSE_TIMEOUT_MS,
      );
      expect(response.lines.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          ok: true,
          result: expect.objectContaining({ authenticated: true }),
        }),
      );
    }
  }, 60_000);

  it('accepts a Leader and three Workers concurrently', async () => {
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      defaultSocketPathFactory('C:\\ignored', 'win32'),
    );
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const registrations = ['leader', 'worker-1', 'worker-2', 'worker-3'].map((name) => {
      const token = TeamMcpBridge.generateToken();
      bridge.register(`turn-${name}`, {
        taskId: 'task-windows',
        token,
        ...(name === 'leader' ? {} : { requesterAgentId: name }),
      });
      return token;
    });

    const responses = await Promise.all(
      registrations.map((token) =>
        roundTrip(
          socketPath as string,
          {
            token,
            tool: '__authenticate__',
            args: {},
          },
          RESPONSE_TIMEOUT_MS,
        ),
      ),
    );
    for (const response of responses)
      expect(JSON.parse(response.lines[0] as string)).toMatchObject({
        ok: true,
        result: { authenticated: true },
      });
  });

  it('caps active pipe instances and accepts another client after a slot is released', async () => {
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      defaultSocketPathFactory('C:\\ignored', 'win32'),
    );
    bridges.push(bridge);
    const socketPath = (await bridge.ensureStarted()) as string;
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-windows-capacity', { taskId: 'task-windows', token });
    const sockets: ReturnType<typeof createConnection>[] = [];

    try {
      // Enough for 100 concurrent Workers plus their Leaders and Managers.
      expect(MAX_CONCURRENT_CONNECTIONS).toBeGreaterThan(100);
      for (let index = 0; index < MAX_CONCURRENT_CONNECTIONS; index += 1) {
        const socket = createConnection(socketPath);
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', resolve);
          socket.once('error', reject);
        });
        sockets.push(socket);
      }

      const waitingSocket = createConnection(socketPath);
      sockets.push(waitingSocket);
      let connected = false;
      const connectedAfterRelease = new Promise<void>((resolve, reject) => {
        waitingSocket.once('connect', () => {
          connected = true;
          resolve();
        });
        waitingSocket.once('error', reject);
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(connected).toBe(false);

      sockets[0]?.destroy();
      await Promise.race([
        connectedAfterRelease,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('waiting pipe client was not accepted')), 2_000),
        ),
      ]);

      const response = new Promise<string>((resolve, reject) => {
        let buffer = '';
        waitingSocket.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const newline = buffer.indexOf('\n');
          if (newline >= 0) resolve(buffer.slice(0, newline));
        });
        waitingSocket.once('error', reject);
      });
      waitingSocket.write(
        `${JSON.stringify({
          requestId: 'windows-capacity',
          token,
          tool: '__authenticate__',
          args: {},
        })}\n`,
      );
      await expect(response.then((line) => JSON.parse(line))).resolves.toMatchObject({
        ok: true,
        result: { authenticated: true },
      });
    } finally {
      for (const socket of sockets) socket.destroy();
    }
  });

  it('invalidates and restarts the named-pipe broker after an unexpected exit', async () => {
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      defaultSocketPathFactory('C:\\ignored', 'win32'),
    );
    bridges.push(bridge);
    const firstSocketPath = await bridge.ensureStarted();
    const firstBroker = (bridge as unknown as { windowsBroker: ChildProcess | null }).windowsBroker;
    expect(firstBroker).not.toBeNull();
    const exited = new Promise<void>((resolve) => firstBroker?.once('exit', () => resolve()));
    firstBroker?.kill();
    await exited;

    expect(bridge.socketPath).toBeNull();
    const secondSocketPath = await bridge.ensureStarted();
    expect(secondSocketPath).not.toBeNull();
    expect(secondSocketPath).not.toBe(firstSocketPath);
    const token = TeamMcpBridge.generateToken();
    bridge.register('turn-windows-restarted', { taskId: 'task-windows', token });
    const response = await roundTrip(
      secondSocketPath as string,
      {
        token,
        tool: '__authenticate__',
        args: {},
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(response.lines[0] as string)).toMatchObject({
      ok: true,
      result: { authenticated: true },
    });
  });

  it('does not let a disposed broker close connections owned by its replacement', async () => {
    const bridge = new TeamMcpBridge(
      fakeCoordinator(),
      defaultSocketPathFactory('C:\\ignored', 'win32'),
    );
    bridges.push(bridge);
    const firstSocketPath = await bridge.ensureStarted();
    const firstBroker = (bridge as unknown as { windowsBroker: ChildProcess | null }).windowsBroker;
    if (firstBroker === null) throw new Error('expected the first Windows pipe broker');
    const killFirstBroker = firstBroker.kill.bind(firstBroker);
    vi.spyOn(firstBroker, 'kill').mockReturnValue(true);
    const firstBrokerExited = new Promise<void>((resolve) =>
      firstBroker.once('exit', () => resolve()),
    );

    await bridge.dispose();
    const staleSocket = createConnection(firstSocketPath as string);
    await new Promise<void>((resolve, reject) => {
      staleSocket.once('connect', resolve);
      staleSocket.once('error', reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const staleConnectionCount = (bridge as unknown as { windowsConnections: Map<string, unknown> })
      .windowsConnections.size;
    staleSocket.destroy();

    const secondSocketPath = await bridge.ensureStarted();
    const socket = createConnection(secondSocketPath as string);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });

      killFirstBroker();
      await firstBrokerExited;
      expect(staleConnectionCount).toBe(0);

      const token = TeamMcpBridge.generateToken();
      bridge.register('turn-windows-replacement', { taskId: 'task-windows', token });
      const response = new Promise<string>((resolve, reject) => {
        let buffer = '';
        socket.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const newline = buffer.indexOf('\n');
          if (newline >= 0) resolve(buffer.slice(0, newline));
        });
        socket.once('close', () => reject(new Error('replacement broker connection closed')));
        socket.once('error', reject);
      });
      socket.write(
        `${JSON.stringify({
          requestId: 'windows-replacement',
          token,
          tool: '__authenticate__',
          args: {},
        })}\n`,
      );
      await expect(response.then((line) => JSON.parse(line))).resolves.toMatchObject({
        ok: true,
        result: { authenticated: true },
      });
    } finally {
      socket.destroy();
    }
  });

  it('serves Worker messages while the Leader is waiting for reports', async () => {
    let busy = true;
    const coordinator = fakeCoordinator({
      hasBusyWorkers: vi.fn(() => busy),
      listAgentMessages: vi.fn(() => []),
    });
    const bridge = new TeamMcpBridge(coordinator, defaultSocketPathFactory('C:\\ignored', 'win32'));
    bridges.push(bridge);
    const socketPath = await bridge.ensureStarted();
    const leaderToken = TeamMcpBridge.generateToken();
    const workerToken = TeamMcpBridge.generateToken();
    bridge.register('turn-leader-wait', { taskId: 'task-windows', token: leaderToken });
    bridge.register('turn-worker-read', {
      taskId: 'task-windows',
      token: workerToken,
      requesterAgentId: 'worker-1',
    });

    const leaderWait = roundTrip(
      socketPath as string,
      {
        token: leaderToken,
        tool: 'team_wait_reports',
        args: {},
      },
      RESPONSE_TIMEOUT_MS,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const workerRead = await roundTrip(
      socketPath as string,
      {
        token: workerToken,
        tool: 'team_read_messages',
        args: {},
      },
      RESPONSE_TIMEOUT_MS,
    );
    expect(JSON.parse(workerRead.lines[0] as string)).toMatchObject({
      ok: true,
      result: { ok: true, messages: [] },
    });
    busy = false;
    await expect(leaderWait).resolves.toMatchObject({ lines: [expect.any(String)] });
  });
});
