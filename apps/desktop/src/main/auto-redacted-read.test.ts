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
import { assessProviderEgressDisclosure } from './provider-disclosure-classifier';
import { providerMessagesForEgressScan, toolResultForEgressScan } from './provider-egress';
import { formatProviderToolResult } from './provider-tool-result';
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
  const plans: unknown[] = [];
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
    accessPresetFor: () => preset,
    authorizer: async (request, control) => {
      const decision = await coordinator.authorizeTool(request, control);
      await beforeRun?.();
      return decision;
    },
    workspaceEdit: {
      turnWorkspaceSetFor: () => workspace,
      turnRootMutationBindingsFor: () => new Map(),
      revisions: new FileRevisionRegistry(),
      apply: async (request) => {
        plans.push(request.plan);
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
    plans,
    onAuthorized: (action: () => Promise<void>) => {
      beforeRun = action;
    },
    write: (path: string, content: string) => writeFile(join(root, path), content),
    patch: (path: string, oldText: string, newText: string) => {
      const callId = `call-${(calls += 1)}`;
      if (caller === 'worker')
        managedWorkerCall.set(JSON.stringify([context.turnId, callId]), { workspace });
      return harness.broker.dispatch({
        ...context,
        callId,
        providerName: 'apply_patch',
        input: { path, edits: [{ oldText, newText }] },
      });
    },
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

  const LETTERS = 'staplehorse';
  it.each([
    ['a.sh', `API_TOKEN=Kx7hunter22q\ncurl -u admin:${LETTERS} https://example.com\n`],
    ['a.py', `token = "Kx7hunter22q"\np.add_argument("--db", default="${LETTERS}")\n`],
    ['a.ts', `const token = "Kx7hunter22q";\nclient.login("admin", "${LETTERS}");\n`],
    ['a.yml', `token: Kx7hunter22q\nrun: curl -u admin:${LETTERS} x\n`],
    ['a.md', `token: Kx7hunter22q\n\nLog in as admin / ${LETTERS}.\n`],
  ])('sends no value of letters alone from %s', async (path, text) => {
    const main = await setup('auto', caller);
    await main.write(path, text);
    const result = await main.read(path);
    expect(main.cards).toEqual([]);
    expect(result).toMatchObject({ redacted: true });
    for (const provider of ['openai', 'ollama', 'codex']) {
      const sent = formatProviderToolResult(provider, 'read_file', result);
      expect(sent).not.toMatch(/staplehorse|hunter22/u);
    }
  });

  const GAMES: [string, string, string][] = [
    [
      'coin.gd',
      'func add_token(token: int) -> void:\n\tcoins += token\n\tgive("staplehorse")\n',
      'func add_token(token: int) -> void:\n\tcoins += token',
    ],
    [
      'bank.lua',
      'local token = getToken(source)\nnotify("staplehorse")\n',
      'local token = getToken(source)',
    ],
    ['login.php', '<?php\n$password = "";\n$x = "staplehorse";\n', '$password = "";'],
    [
      'login.sql',
      "SELECT id FROM users WHERE token = :token;\nSELECT 'staplehorse';\n",
      'WHERE token = :token;',
    ],
    [
      'login.tscn',
      '[node name="Login" type="LineEdit"]\nsecret = true\ntext = "staplehorse"\n',
      '[node name="Login" type="LineEdit"]\nsecret = true',
    ],
  ];
  it.each(GAMES)('brings the names of %s to the model by every way', async (path, text, kept) => {
    const main = await setup('auto', caller);
    await main.write(path, text);
    const result = await main.read(path);
    // A CLI gets the result itself, as JSON.
    expect(JSON.stringify(result)).toContain(JSON.stringify(kept).slice(1, -1));
    for (const provider of ['openai', 'anthropic', 'ollama']) {
      const sent = formatProviderToolResult(provider, 'read_file', result);
      expect(sent).toContain(provider === 'ollama' ? kept : JSON.stringify(kept).slice(1, -1));
      expect(sent).not.toContain('staplehorse');
      // The next round of the Leader and of a Worker, and a persistent response.
      const message = { role: 'tool' as const, toolCallId: 'a', toolName: 'read_file' };
      for (const scanned of [
        JSON.stringify({
          messages: providerMessagesForEgressScan([{ ...message, content: sent }]),
        }),
        JSON.stringify([{ output: toolResultForEgressScan('read_file', sent) }]),
      ])
        expect(assessProviderEgressDisclosure(scanned)).toMatchObject({
          classification: 'safe',
          reasons: [],
        });
    }
  });

  it('reads the same words as values where Main did not make that copy', async () => {
    const [path, content, kept] = GAMES[0]!;
    const main = await setup('full', caller);
    await main.write(path, content);
    const ordinary = await main.read(path);
    expect(ordinary).not.toHaveProperty('copiedAs');
    const copiedAs = 'code';
    for (const [tool, result] of [
      ['read_file', { ...ordinary, content }],
      ['read_file', { path, content }],
      ['read_external_file', { path, content }],
      ['search_workspace', { matches: [{ path, text: content }] }],
      ['exec_command', { path, copiedAs, content }],
      ['team_wait_reports', { path, copiedAs, content: 'token: hunter22' }],
      ['read_file', { note: 'token: hunter22', copiedAs }],
    ] as const) {
      const raw = JSON.stringify({ ok: true, result });
      expect(
        assessProviderEgressDisclosure(JSON.stringify(toolResultForEgressScan(tool, raw)))
          .classification,
      ).toBe('sensitive');
      const sent = formatProviderToolResult('openai', tool, result);
      expect(sent).not.toContain(JSON.stringify(kept).slice(1, -1));
      expect(sent).not.toContain('hunter22');
    }
  });

  it('gives no value back where an edit misses, and takes no mask', async () => {
    const main = await setup('auto', caller);
    await main.write(
      'a.ts',
      `const token = "Kx7hunter22q";\nopen(server, options, retries);\nlogin("${LETTERS}");\nrun();\n`,
    );
    const missed = await main
      .patch('a.ts', 'open(server, options, retries);\nlogin("[REDACTED]");', 'run();')
      .catch((error: unknown) => error as Error);
    expect((missed as Error).message).toContain('編集範囲から外して');
    expect((missed as Error).message).not.toContain(LETTERS);
    await expect(main.patch('a.ts', 'run();', 'login("[REDACTED]");')).rejects.toThrow(
      '書き込もうとしたため、変更していません',
    );
    await expect(main.patch('a.ts', 'run();', 'stop();')).rejects.toThrow('no edit in this test');
  });

  it('edits what the copy shows, and keeps the values in the file', async () => {
    const main = await setup('auto', caller);
    const text = `const token = "Kx7hunter22q";\nlogin(token, "${LETTERS}");\nretry(user, limit);\n`;
    await main.write('a.ts', text);
    const { content } = await main.read('a.ts');
    const line = String(content).split('\n')[2]!;
    await main.patch('a.ts', line, 'retry(user, limit, delay);').catch(() => undefined);
    expect(main.cards).toEqual([]);
    expect(JSON.stringify(main.plans)).toContain(
      JSON.stringify(text.replace('limit', 'limit, delay')).slice(1, -1),
    );
  });

  it('still gives the copy the person allowed under Full', async () => {
    const main = await setup('full', caller);
    await main.write('a.ts', `const token = "Kx7hunter22q";\nlog("${LETTERS}");\n`);
    expect((await main.read('a.ts'))['content']).toBe(
      `const token = [REDACTED];\nlog("${LETTERS}");\n`,
    );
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
