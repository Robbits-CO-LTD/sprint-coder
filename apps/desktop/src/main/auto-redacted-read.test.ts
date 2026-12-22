import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EffectiveWorkspaceSet } from '@sprint-coder/contracts';
import { expandAccessPreset, type AccessPreset, type Capability } from '@sprint-coder/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalCoordinator } from './approval-coordinator';
import { AutoReviewer } from './auto-reviewer';
import { FileRevisionRegistry } from './file-revision';
import { IpcRouter } from './ipc';
import { PermissionBroker } from './permission-broker';
import { ManagedCodingHarness } from './provider-workspace-tools';
import type { ToolAuthorizationDecision, ToolAuthorizationRequest } from './tool-broker';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: {},
  dialog: {},
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
  MessageChannelMain: class {},
  BrowserWindow: class {},
  nativeImage: {},
  shell: {},
  utilityProcess: {},
  session: {},
  safeStorage: {},
  screen: {},
  globalShortcut: {},
}));

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Router = {
  evaluateToolPermission(
    request: ToolAuthorizationRequest,
    capability: Capability,
    signal?: AbortSignal,
  ): Promise<ToolAuthorizationDecision>;
};

/** The Main path of a read: harness, ApprovalCoordinator, evaluateToolPermission and the policy. */
async function setup(preset: AccessPreset, caller: 'leader' | 'worker') {
  // tmpdir() sits under AppData on Windows, which would classify every file as app-private.
  const base = await realpath(
    await mkdtemp(
      join(process.platform === 'win32' ? process.cwd() : tmpdir(), '.sprint-coder-auto-read-'),
    ),
  );
  roots.push(base);
  // A Worker's isolation really is inside the app's private directory.
  const root = caller === 'worker' ? join(base, 'AppData', 'worker') : base;
  await mkdir(root, { recursive: true });
  const workspace: EffectiveWorkspaceSet = {
    source: 'task',
    projectId: null,
    primaryRootId: 'root-a',
    roots: [{ rootId: 'root-a', path: root, label: 'app', role: 'primary', status: 'available' }],
    digest: 'e'.repeat(64),
  };
  const audits: { reason: string }[] = [];
  const autoRows: unknown[] = [];
  const cards: unknown[] = [];
  const managedWorkerCall = new Map<string, unknown>();
  const router = Object.create(IpcRouter.prototype) as Router;
  Object.assign(router, {
    managedWorkerCall,
    autoReviewer: AutoReviewer.createProduction(),
    publish: () => undefined,
    permissionBroker: new PermissionBroker({
      getPermissionPolicy: () => ({
        preset,
        policyEpoch: 1,
        expandedPolicy: expandAccessPreset(preset),
        revokedCapabilities: [],
      }),
      listPermissionGrants: () => [],
      readTurnWorkspaceSetForTask: () => workspace,
      recordPermissionAudit: () => undefined,
      commitPermissionEvaluation: (
        _task: string,
        _request: unknown,
        evaluation: { reason: string },
        auto: unknown,
      ) => {
        audits.push(evaluation);
        if (auto !== undefined) autoRows.push(auto);
        return undefined;
      },
    } as never),
  });
  let beforeRun: (() => Promise<void>) | undefined;
  const coordinator = new ApprovalCoordinator({
    persistence: {
      requestApproval: (input: unknown) => {
        cards.push(input);
        throw new Error('CARD_RAISED');
      },
    } as never,
    now: () => new Date().toISOString(),
    expiresAt: () => new Date(Date.now() + 60_000).toISOString(),
    getCurrentPolicyEpoch: () => 1,
    isTurnActive: () => true,
    accessPresetFor: () => preset,
    evaluatePermission: ({ capability, request, signal }) =>
      router.evaluateToolPermission(request, capability, signal),
    publish: () => undefined,
  });
  const harness = new ManagedCodingHarness({
    workspaceFor: () => workspace,
    rootIdentityFor: () => undefined,
    policyEpochFor: () => 1,
    authorizer: async (request, control) => {
      const decision = await coordinator.authorizeTool(request, control);
      await beforeRun?.();
      return decision;
    },
    workspaceEdit: {
      turnWorkspaceSetFor: () => workspace,
      turnRootMutationBindingsFor: () => new Map(),
      revisions: new FileRevisionRegistry(),
      apply: async () => {
        throw new Error('no edit in this test');
      },
      policyEpochFor: () => 1,
    },
  });
  const context = {
    taskId: 'task-1',
    turnId: 'turn-1',
    workspaceId: workspace.digest,
    policyEpoch: 1,
  } as const;
  harness.startTurn(context, 'codex');
  let calls = 0;
  return {
    audits,
    autoRows,
    cards,
    onAuthorized: (action: () => Promise<void>) => {
      beforeRun = action;
    },
    write: (path: string, content: string) => writeFile(join(root, path), content),
    read: (path: string) => {
      const callId = `call-${(calls += 1)}`;
      if (caller === 'worker')
        managedWorkerCall.set(JSON.stringify([context.turnId, callId]), { workspace });
      return harness.broker.dispatch({
        ...context,
        callId,
        providerName: 'read_file',
        input: { path },
      }) as Promise<Record<string, unknown>>;
    },
  };
}

const SOURCE = 'type Login = { password: string };\nconst password = "hunter22";\n';

describe.each(['leader', 'worker'] as const)('reading a file with a secret (%s)', (caller) => {
  it('raises no card under Auto and hands over the masked copy with a note', async () => {
    const main = await setup('auto', caller);
    await main.write('login.ts', SOURCE);
    const result = await main.read('login.ts');
    expect(result).toMatchObject({
      content: 'type Login = { password: string };\nconst password = [REDACTED];\n',
      redacted: true,
      redactionNote: expect.stringContaining('書き戻さず'),
    });
    expect(main.cards).toEqual([]);
    expect(main.audits.map(({ reason }) => reason)).toEqual(['preset_auto_redacted_read']);
    expect(main.autoRows).toEqual([
      expect.objectContaining({ source: 'narrow_allow', decision: 'allow' }),
    ]);
  });

  it('adds no note to a file that only declares a password', async () => {
    const main = await setup('auto', caller);
    await main.write('types.ts', 'type Login = { password: string };\n');
    const result = await main.read('types.ts');
    expect(result).not.toHaveProperty('redacted');
    expect(result['content']).toBe('type Login = { password: string };\n');
    expect(main.cards).toEqual([]);
  });

  it('withholds a file named like a credential and says so', async () => {
    const main = await setup('auto', caller);
    await main.write('service.account.json', '{"region":"tokyo"}\n');
    const result = await main.read('service.account.json');
    expect(JSON.stringify(result)).not.toContain('tokyo');
    expect(result).toMatchObject({
      redacted: true,
      redactionNote: expect.stringContaining('中身を渡していません'),
    });
  });

  it('still asks under Ask', async () => {
    const main = await setup('ask', caller);
    await main.write('login.ts', SOURCE);
    await expect(main.read('login.ts')).rejects.toThrow('CARD_RAISED');
    expect(main.cards).toHaveLength(1);
  });

  it.each(['.env', 'id_rsa'])('still refuses %s without a card', async (name) => {
    const main = await setup('auto', caller);
    await main.write(name, 'PASSWORD=hunter22\n');
    await expect(main.read(name)).rejects.toThrow('immutable_protected_resource');
    expect(main.cards).toEqual([]);
  });

  it('hands nothing over when the file changed after it was judged', async () => {
    const main = await setup('auto', caller);
    await main.write('login.ts', SOURCE);
    main.onAuthorized(() => main.write('login.ts', 'const password = "changed99";\n'));
    await expect(main.read('login.ts')).rejects.toThrow();
  });
});
