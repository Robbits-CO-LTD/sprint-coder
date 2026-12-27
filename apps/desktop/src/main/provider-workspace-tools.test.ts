import { createHash, randomBytes } from 'node:crypto';
import type * as FsPromises from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { linkSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import {
  appendFile,
  link,
  mkdir,
  mkdtemp,
  realpath,
  open,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { formatProviderToolResult, providerWorkspaceToolFailure } from './provider-tool-result';
import { runtimeToolResultFits } from '../runtime-host/protocol';
import { codexDynamicToolResponseFromManaged } from '../runtime-host/codex-adapter';
import {
  SKILL_INSTALL_INPUT_JSON_SCHEMA,
  type EffectiveWorkspaceSet,
} from '@sprint-coder/contracts';
import {
  PROJECT_MEMORY_TOOL,
  PROVIDER_WORKSPACE_GUIDANCE,
  SKILL_INSTALL_TOOL,
  providerWorkspaceGuidance,
  providerTurnToolGuidance,
  HANDOFF_FILE_GUIDANCE,
  HANDOFF_WITHOUT_FILE_GUIDANCE,
  ProviderWorkspaceTools,
  projectMemoryAuthorizationFacts,
  providerDisclosureAuthorizationFacts,
  providerToolsFromSnapshot,
  workspaceToolAuthorizationGuard,
  workspaceToolAuthorizationGuards,
} from './provider-workspace-tools';
import {
  WORKSPACE_CREATE_FILE_TOOL,
  WORKSPACE_CREATE_DIRECTORY_TOOL,
  handoffOperationId,
  type HandoffCreateRequest,
} from './workspace-patch-tool';
import type { EditSagaApplyRequest, EditSagaSnapshot } from './edit-saga';
import { FileRevisionRegistry } from './file-revision';
import { REQUEST_USER_INPUT_TOOL, commandToolTruncated } from './default-tools';
import { normalizeTrustedWindowsCmdArgv } from './command-runner';
import { approvalFactsForTool } from './approval-coordinator';
import { workspaceMutationBinding } from './path-guard';
import { nativeWorkspaceEditSupport, type NativeSafeFsProbe } from './native-safe-fs';
import { ManagedCommandSessions } from './managed-command-sessions';

const roots: string[] = [];

it('explains the actual limits when a folder, model tools, or command execution is unavailable', () => {
  const root = { rootId: 'root', label: 'root', path: '/root', role: 'primary' as const };
  const guidance = (roots: (typeof root)[], toolCalling: boolean | undefined, names: string[]) =>
    providerTurnToolGuidance({
      platform: 'linux',
      roots,
      toolCalling,
      tools: names.map((name) => ({ name })),
    });
  expect(guidance([], undefined, [])).toContain('作業フォルダーがありません');
  expect(guidance([], false, [])).toContain('モデルはツール呼び出しに対応していません');
  expect(guidance([root], undefined, ['list_workspace'])).toContain('コマンド実行の準備');
  expect(guidance([root], true, ['list_workspace', 'exec_command'])).not.toContain(
    'コマンド実行の準備',
  );
  const auxiliaryOnly = guidance([], true, ['skill_install']);
  expect(auxiliaryOnly).toContain('ファイル操作とコマンドは使えません');
  expect(auxiliaryOnly).toContain('依頼されたSkillは skill_install で直接登録');
  expect(auxiliaryOnly).not.toContain('モデルはツール呼び出しに対応していません');
});

// Issue #1633: a handoff is saved as a new file and reported by its real path only once saved.
it('tells the model to save a handoff as a new file, or that it cannot be saved this time', () => {
  const root = { rootId: 'root', label: 'root', path: '/root', role: 'primary' as const };
  const guidance = (names: string[], toolCalling: boolean | undefined = true) =>
    providerTurnToolGuidance({
      platform: 'linux',
      roots: [root],
      toolCalling,
      tools: names.map((name) => ({ name })),
    });
  const writable = guidance(['list_workspace', 'exec_command', 'create_file']);
  expect(writable).toContain(HANDOFF_FILE_GUIDANCE);
  expect(writable).toContain('既存のファイルは上書きしない');
  expect(writable).toContain('state が committed のときだけ');
  expect(writable).toContain('absolutePath');
  expect(writable).not.toContain(HANDOFF_WITHOUT_FILE_GUIDANCE);
  const readOnly = guidance(['list_workspace', 'exec_command']);
  expect(readOnly).toContain(HANDOFF_WITHOUT_FILE_GUIDANCE);
  expect(readOnly).not.toContain(HANDOFF_FILE_GUIDANCE);
  expect(guidance([], false)).not.toContain(HANDOFF_WITHOUT_FILE_GUIDANCE);
});
const searchRace = vi.hoisted(() => ({
  simulatedFiles: 0,
  beforeReaddir: null as (() => void) | null,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof FsPromises>();
  return {
    ...original,
    readdir: async (...args: Parameters<typeof original.readdir>) => {
      const callback = searchRace.beforeReaddir;
      searchRace.beforeReaddir = null;
      callback?.();
      if (searchRace.simulatedFiles)
        return Array.from({ length: searchRace.simulatedFiles }, (_, i) => ({
          name: 'item-' + i + '.txt',
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
        }));
      return original.readdir(...args);
    },
  };
});

describe('provider command output', () => {
  it('reports truncation when either output boundary truncated', () => {
    expect(commandToolTruncated(true, false)).toBe(true);
    expect(commandToolTruncated(false, true)).toBe(true);
    expect(commandToolTruncated(false, false)).toBe(false);
  });
});

describe('Skill package Provider tool contract', () => {
  it('publishes the shared required input schema', () => {
    expect(SKILL_INSTALL_TOOL.inputSchema).toEqual(SKILL_INSTALL_INPUT_JSON_SCHEMA);
    expect(SKILL_INSTALL_TOOL.inputSchema).toMatchObject({
      required: ['kind', 'skillId', 'files'],
      properties: { files: expect.any(Object) },
    });
  });
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * A Workspace root for a test that asserts what a path classifies as. Windows temp lives under
 * `AppData`, which `classifyWorkspacePath` deliberately calls app-private, so a fixture there
 * would never classify as an ordinary Workspace file; the CI checkout is the ordinary path on
 * Windows. POSIX uses the system temp because local worktrees may themselves sit under a
 * protected directory such as `~/.codex`. Same idiom as path-guard.test.ts and
 * permission-broker.test.ts. Tests that do not assert a classification keep using `tmpdir()`.
 */
async function classifiablePathFixtureRoot(prefix: string): Promise<string> {
  const fixtureBase = process.platform === 'win32' ? process.cwd() : tmpdir();
  const root = await mkdtemp(join(fixtureBase, prefix));
  roots.push(root);
  return root;
}

describe('external Read restrictions at execution', () => {
  it('rechecks approved reads and directory access and filters denied entry names', async () => {
    const root = await classifiablePathFixtureRoot('sprint-external-rules-');
    await writeFile(join(root, 'notes.txt'), 'ordinary notes');
    await writeFile(join(root, 'denied.txt'), 'ordinary hidden notes');
    let denyAll = false;
    const beforeExecute = vi.fn(() => true);
    let epoch = 1;
    let revokeWhileReading = false;
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => epoch,
      externalReadFilter: () => (path) => {
        if (revokeWhileReading) epoch = 2;
        return !denyAll && !path.endsWith('denied.txt');
      },
      authorizer: () => ({ decision: 'allow', reason: 'test approval', beforeExecute }),
    });
    const context = {
      taskId: 'external',
      turnId: 'external-turn',
      workspaceId: null,
      policyEpoch: 1,
    };
    const dispatch = (providerName: string, path: string, callId: string) =>
      tools.broker.dispatch({ ...context, providerName, input: { path }, callId });
    tools.startTurn(context, 'codex', { externalRead: true });
    try {
      await expect(
        dispatch('read_external_file', join(root, 'notes.txt'), 'allowed'),
      ).resolves.toMatchObject({ content: 'ordinary notes' });
      await expect(dispatch('list_external_directory', root, 'listed')).resolves.toMatchObject({
        entries: [{ name: 'notes.txt', type: 'file' }],
      });
      for (const [tool, path] of [
        ['read_external_file', join(root, 'notes.txt')],
        ['list_external_directory', root],
      ] as const) {
        beforeExecute.mockImplementationOnce(() => {
          revokeWhileReading = true;
          return true;
        });
        await expect(dispatch(tool, path, 'revoke-' + tool)).rejects.toThrow(
          'External read authority expired',
        );
        revokeWhileReading = false;
        epoch = 1;
      }
      beforeExecute.mockImplementationOnce(() => {
        denyAll = true;
        return true;
      });
      await expect(
        dispatch('read_external_file', join(root, 'notes.txt'), 'changed'),
      ).rejects.toThrow('Project settings');
      await expect(dispatch('list_external_directory', root, 'denied-directory')).rejects.toThrow(
        'Project settings',
      );
    } finally {
      await tools.dispose();
    }
  });
});

it.each(['codex', 'claude', 'grok', 'ollama'])(
  'dispatches a settings proposal only from the authorized catalog for %s',
  async (runtime) => {
    const propose = vi.fn().mockResolvedValue('declined');
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: () => ({ decision: 'allow', reason: 'test' }),
      proposeSettingsChange: propose,
    });
    const context = { taskId: 'task', turnId: 'turn', policyEpoch: 1, workspaceId: null };
    const call = {
      taskId: context.taskId,
      turnId: context.turnId,
      providerName: 'propose_settings_change',
      callId: 'settings-call',
      input: { action: 'check_github_login' },
    };
    try {
      const withoutProposal = tools.startTurn(context, runtime);
      expect(providerToolsFromSnapshot(withoutProposal).map(({ name }) => name)).not.toContain(
        call.providerName,
      );
      await expect(tools.broker.dispatch(call)).rejects.toThrow();
      expect(propose).not.toHaveBeenCalled();
      tools.finishTurn(context.taskId, context.turnId);

      const withProposal = tools.startTurn(context, runtime, { settingsProposals: true });
      const proposalTool = providerToolsFromSnapshot(withProposal).find(
        ({ name }) => name === call.providerName,
      );
      expect(proposalTool?.inputSchema).toEqual({
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['check_github_login'],
          },
        },
        required: ['action'],
        additionalProperties: false,
      });
      await expect(
        tools.broker.dispatch({
          ...call,
          callId: 'invalid-check_github_login',
          input: { action: 'check_github_login', draftId: 'unrelated-qa-draft' },
        }),
      ).rejects.toMatchObject({
        name: 'ToolInputSchemaMismatchError',
      });
      expect(propose).not.toHaveBeenCalled();
      await expect(tools.broker.dispatch(call)).resolves.toEqual({ outcome: 'declined' });
      expect(propose).toHaveBeenCalledTimes(1);
      await expect(
        tools.broker.dispatch({
          ...call,
          callId: 'install-reviewed-draft',
          input: { action: 'install_skill_draft', draftId: 'reviewed-qa-draft' },
        }),
      ).rejects.toMatchObject({ name: 'ToolInputSchemaMismatchError' });
      expect(propose).toHaveBeenCalledTimes(1);
    } finally {
      await tools.dispose();
    }
  },
);

function solidPicture(): Promise<Buffer> {
  return sharp({ create: { width: 32, height: 32, channels: 3, background: '#204060' } })
    .png()
    .toBuffer();
}

async function harness(
  options: {
    imageLimit?: 'count' | 'bytes';
    beforeExecute?: (root: string) => boolean;
    project?: boolean;
    mayRead?: (path: string) => boolean;
    policyEpochFor?: () => number;
    onRunning?: () => void;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-workspace-'));
  roots.push(root);
  const workspace: EffectiveWorkspaceSet = {
    source: options.project ? 'project' : 'task',
    projectId: options.project ? 'project-1' : null,
    primaryRootId: 'root-a',
    roots: [
      {
        rootId: 'root-a',
        path: root,
        label: 'Workspace',
        role: 'primary',
        status: 'available',
      },
    ],
    digest: 'a'.repeat(64),
  };
  const authorizationGuards: unknown[] = [];
  const disclosureFacts: ReturnType<typeof providerDisclosureAuthorizationFacts>[] = [];
  const rootIdentity = options.project
    ? (await workspaceMutationBinding(root)).rootIdentityDigest
    : undefined;
  const showImage = vi.fn(
    (_input: { taskId: string; turnId: string; bytes: Buffer; caption: string | null }) =>
      options.imageLimit
        ? { limit: options.imageLimit }
        : { id: 'a974a22d-34f8-45ae-9ab0-13fbfc990ce4' },
  );
  const tools = new ProviderWorkspaceTools({
    showImage,
    workspaceFor: () => workspace,
    ...(options.mayRead === undefined ? {} : { workspaceReadFilter: () => options.mayRead! }),
    rootIdentityFor: () => (options.project ? rootIdentity : undefined),
    policyEpochFor: options.policyEpochFor ?? (() => 1),
    lifecycle: ({ state }) => {
      if (state === 'running') options.onRunning?.();
    },
    authorizer: (request) => {
      authorizationGuards.push(workspaceToolAuthorizationGuard(request.input));
      disclosureFacts.push(providerDisclosureAuthorizationFacts(request.input));
      return {
        decision: 'allow',
        reason: 'test',
        beforeExecute: () => options.beforeExecute?.(root) ?? true,
      };
    },
  });
  const context = {
    taskId: 'task-1',
    turnId: 'turn-1',
    workspaceId: workspace.digest,
    policyEpoch: 1,
  } as const;
  const snapshot = tools.startTurn(context, 'ollama');
  return { root, tools, context, snapshot, authorizationGuards, disclosureFacts, showImage };
}

it.each(['web_search', 'web_read'])('never exposes or dispatches %s', async (providerName) => {
  const { tools, context, snapshot, authorizationGuards } = await harness();
  try {
    const fake = { ...snapshot.entries[0]!, providerName };
    expect(providerToolsFromSnapshot({ ...snapshot, entries: [fake] })).toEqual([]);
    expect(snapshot.entries.some((entry) => entry.providerName === providerName)).toBe(false);
    await expect(
      tools.broker.dispatch({ ...context, callId: 'web', providerName, input: {} }),
    ).rejects.toThrow();
    expect(authorizationGuards).toEqual([]);
  } finally {
    await tools.dispose();
  }
});

describe('managed create_file results', () => {
  const context = { taskId: 'r', turnId: 'turn', workspaceId: 'b'.repeat(64), policyEpoch: 1 };
  const owner = {
    taskId: context.taskId,
    turnId: context.turnId,
    callId: 'call',
    messageId: 'message',
    operationId: handoffOperationId(context, 'call'),
    sagaId: 'saga',
  };
  const input = {
    path: 'sc1633-retry.md',
    content: '# SC1633-D8-NEXT\n\n- 本文は変更しません。\n',
  };
  const response = {
    rootId: 'r',
    path: input.path,
    kind: 'add',
    sagaId: owner.sagaId,
    state: 'committed',
  };
  async function setup(
    options: {
      ordinary?: boolean;
      worker?: boolean;
      prior?: HandoffCreateRequest['prior'];
      stored?: EditSagaSnapshot;
      other?: EditSagaSnapshot;
      approval?: 'allow_task' | 'deny';
      approved?: boolean;
      change?: Partial<EditSagaSnapshot>;
      failure?: Error;
    } = {},
  ) {
    const root = await mkdtemp(join(tmpdir(), 'handoff-'));
    roots.push(root);
    const { canonicalPath, workspaceKey, rootIdentityDigest } =
      await workspaceMutationBinding(root);
    const seal = { workspaceKey, rootIdentityDigest };
    const bindings = vi.fn(() => new Map([['r', seal]]));
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'r',
      digest: context.workspaceId,
      roots: [
        {
          rootId: 'r',
          role: 'primary',
          status: 'available',
          path: canonicalPath,
          label: 'Workspace',
        },
      ],
    };
    const find = vi.fn(() => options.stored ?? null);
    const get = vi.fn(() => options.other ?? options.stored!);
    const approved = vi.fn(() => options.approved ?? true);
    const workspaceFor = vi.fn(() => workspace);
    const owned = vi.fn((taskId: string, turnId: string): EffectiveWorkspaceSet | null =>
      taskId === context.taskId && turnId === context.turnId ? workspace : null,
    );
    const newId = vi.fn(() => owner.sagaId);
    const apply = vi.fn(async (req: EditSagaApplyRequest) => {
      if (options.failure) throw options.failure;
      return {
        ...req,
        state: 'committed',
        recovery: null,
        planDigest: req.plan.digest,
        policyEpoch: req.plan.policyEpoch,
        rootId: options.worker ? 'r' : null,
        workspaceKey,
        rootIdentityDigest,
        steps: [{ state: 'effect_observed', operation: req.plan.operations[0] }],
        ...options.change,
      } as unknown as EditSagaSnapshot;
    });
    const tools = new ProviderWorkspaceTools({
      workspaceFor,
      rootIdentityFor: () => undefined,
      mutationBindingFor: () => (options.worker ? seal : undefined),
      policyEpochFor: () => 1,
      authorizer: () => ({
        decision: options.approval === 'deny' ? 'deny' : 'allow',
        reason: 'test',
        approvalDecision: options.approval ?? 'allow_once',
        beforeExecute: () => true,
      }),
      handoffFor: () =>
        options.ordinary
          ? null
          : {
              messageId: owner.messageId,
              prior: options.prior ?? 'new',
              getEditSaga: get,
              findEditSaga: find,
              approved,
            },
      workspaceEdit: {
        turnWorkspaceSetFor: owned,
        turnRootMutationBindingsFor: bindings,
        policyEpochFor: () => 1,
        newId,
        apply,
        revisions: new FileRevisionRegistry(),
      },
    });
    tools.startTurn(context, 'codex');
    const dispatch = (callId = owner.callId, path = input.path, signal?: AbortSignal) =>
      tools.broker.dispatch({
        ...context,
        providerName: 'create_file',
        callId,
        input: { ...input, path },
        ...(signal ? { signal } : {}),
      });
    return {
      root,
      tools,
      find,
      get,
      workspaceFor,
      newId,
      approved,
      apply,
      dispatch,
      bindings,
      seal,
      owned,
    };
  }

  it('matches a sealed standalone Task without changing the apply request', async () => {
    const { tools, dispatch, apply, root } = await setup();
    await expect(dispatch()).resolves.toStrictEqual(response);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]?.[0]).not.toHaveProperty('mutationBinding');
    expect(tools.takeHandoffResult(owner)?.result).toStrictEqual({
      ...response,
      absolutePath: join(await realpath(root), input.path),
    });
    expect(tools.takeHandoffResult(owner)).toBeNull();
  });

  it.each([
    { workspaceKey: null, rootIdentityDigest: null },
    { workspaceKey: null },
    { rootIdentityDigest: null },
    { workspaceKey: '0'.repeat(64) },
    { rootIdentityDigest: '0'.repeat(64) },
    { rootId: 'r' },
  ])('rejects a different persisted Task binding %j', async (change) => {
    const { dispatch, tools, apply } = await setup({ change });
    await expect(dispatch()).rejects.toMatchObject({ code: 'CREATE_UNCONFIRMED' });
    expect(tools.takeHandoffResult(owner)).toBeNull();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it.each(['absent', 'partial', 'identity', 'other root', 'changed during prepare'])(
    'stops before issuing a Task add when the seal is %s',
    async (fault) => {
      const { dispatch, apply, bindings, seal } = await setup();
      if (fault === 'absent') bindings.mockReturnValue(new Map());
      if (fault === 'partial') seal.workspaceKey = '';
      if (fault === 'identity') seal.rootIdentityDigest = '0'.repeat(64);
      if (fault === 'other root') bindings.mockReturnValue(new Map([['other', seal]]));
      if (fault === 'changed during prepare')
        bindings
          .mockReturnValueOnce(new Map([['r', seal]]))
          .mockReturnValue(new Map([['r', { ...seal, workspaceKey: '0'.repeat(64) }]]));
      await expect(dispatch()).rejects.toMatchObject({ code: 'CREATE_UNCONFIRMED' });
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it('does not derive the expected key from a seal changed after issuance', async () => {
    const { dispatch, apply, seal, tools } = await setup();
    const original = apply.getMockImplementation()!;
    apply.mockImplementationOnce(async (req) => {
      seal.workspaceKey = '0'.repeat(64);
      return { ...(await original(req)), workspaceKey: seal.workspaceKey };
    });
    await expect(dispatch()).rejects.toMatchObject({ code: 'CREATE_UNCONFIRMED' });
    expect(tools.takeHandoffResult(owner)).toBeNull();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('keeps an explicit Worker binding instead of the parent Task seal', async () => {
    const { dispatch, bindings, owned, apply, seal } = await setup({ worker: true });
    await expect(dispatch()).resolves.toStrictEqual(response);
    expect(bindings).not.toHaveBeenCalled();
    expect(owned).not.toHaveBeenCalled();
    expect(apply.mock.calls[0]?.[0].mutationBinding).toMatchObject({ ...seal, rootId: 'r' });
  });

  it.each(['owner', 'digest', 'primary', 'path', 'extra root', 'late owner'])(
    'does not issue a Task handoff when the Turn changes: %s',
    async (fault) => {
      const { dispatch, owned, workspaceFor, apply } = await setup();
      const workspace = workspaceFor();
      const root = workspace.roots[0]!;
      if (fault === 'owner') owned.mockReturnValue(null);
      if (fault === 'late owner') owned.mockReturnValueOnce(workspace).mockReturnValue(null);
      if (fault === 'digest') owned.mockReturnValue({ ...workspace, digest: '0'.repeat(64) });
      if (fault === 'primary') owned.mockReturnValue({ ...workspace, primaryRootId: 'other' });
      if (fault === 'path')
        owned.mockReturnValue({ ...workspace, roots: [{ ...root, path: 'other' }] });
      if (fault === 'extra root')
        owned.mockReturnValue({ ...workspace, roots: [root, { ...root, rootId: 'other' }] });
      await expect(dispatch()).rejects.toMatchObject({ code: 'CREATE_UNCONFIRMED' });
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it('keeps the actual committed result for its owner once, projecting only five fields before the broker', async () => {
    const { root, tools, dispatch, apply, approved } = await setup();
    const first = dispatch();
    await expect(dispatch()).rejects.toThrow('Duplicate');
    await expect(dispatch('another', 'elsewhere.md')).rejects.toMatchObject({
      code: 'HANDOFF_RESERVED',
    });
    const output = await first;
    expect(output).toStrictEqual(response);
    expect(runtimeToolResultFits(output)).toBe(true);
    const delivered = codexDynamicToolResponseFromManaged({ success: true, output }, 'not_given');
    expect(delivered.contentItems).toStrictEqual([
      { type: 'inputText', text: JSON.stringify(output) },
    ]);
    expect(JSON.stringify(delivered)).not.toContain('absolutePath');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]?.[0].operationId).toBe(owner.operationId);
    expect(approved).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: owner.callId,
        rootId: 'r',
        path: input.path,
        contentHash: createHash('sha256').update(input.content).digest('hex'),
      }),
    );
    for (const key of Object.keys(owner))
      expect(tools.takeHandoffResult({ ...owner, [key]: 'different' })).toBeNull();
    expect(tools.takeHandoffResult(owner)?.result).toStrictEqual({
      ...response,
      absolutePath: join(await realpath(root), input.path),
    });
    expect(tools.takeHandoffResult(owner)).toBeNull();
    await expect(dispatch()).rejects.toThrow('Duplicate');
    await expect(dispatch('again')).rejects.toMatchObject({ code: 'HANDOFF_RESERVED' });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('does not downgrade an existing reservation to an ordinary edit if identification is lost', async () => {
    const options = { ordinary: false };
    const { dispatch, apply, newId } = await setup(options);
    const first = dispatch();
    options.ordinary = true;
    await expect(dispatch('other', 'alternate.md')).rejects.toMatchObject({
      code: 'HANDOFF_RESERVED',
    });
    await expect(first).resolves.toStrictEqual(response);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(newId).toHaveBeenCalledTimes(1);
  });

  it('transfers the live receipt before turn cleanup and cannot rebuild it afterwards', async () => {
    const { tools, dispatch, root } = await setup();
    await dispatch();
    const pending = tools.takeHandoffResult(owner);
    tools.finishTurn(context.taskId, context.turnId);
    expect(pending?.result.absolutePath).toBe(join(await realpath(root), input.path));
    expect(tools.takeHandoffResult(owner)).toBeNull();
  });

  it('does not publish a late result after cleanup', async () => {
    const { tools, dispatch, apply } = await setup();
    const original = apply.getMockImplementation()!;
    apply.mockImplementationOnce(async (req) => {
      const result = await original(req);
      tools.finishTurn(context.taskId, context.turnId);
      return result;
    });
    await expect(dispatch()).rejects.toThrow();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(tools.takeHandoffResult(owner)).toBeNull();
  });

  it('keeps the ordinary generic failure classification without exception text', async () => {
    const { dispatch } = await setup({ ordinary: true, failure: new Error('D:/private/secret') });
    await expect(dispatch()).rejects.toMatchObject({
      code: 'TOOL_EXECUTION_FAILED',
      message: 'Workspace tool execution failed',
    });
  });

  it.each(['abort', 'finish', 'dispose'] as const)(
    'drops private results on %s',
    async (action) => {
      const { tools, dispatch } = await setup();
      const abort = new AbortController();
      await dispatch('call', input.path, abort.signal);
      if (action === 'abort') abort.abort();
      if (action === 'finish') tools.finishTurn(context.taskId, context.turnId);
      if (action === 'dispose') await tools.dispose();
      expect(tools.takeHandoffResult(owner)).toBeNull();
    },
  );

  it('returns the same public contract for an ordinary edit without claiming a handoff', async () => {
    const { tools, dispatch, root, find, apply } = await setup({ ordinary: true });
    await expect(dispatch()).resolves.toStrictEqual(response);
    await expect(dispatch('second', join(root, 'other.md'))).resolves.toStrictEqual({
      ...response,
      path: 'other.md',
    });
    expect(tools.takeHandoffResult(owner)).toBeNull();
    expect(find).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it.each([
    'prepared',
    'applying',
    'compensating',
    'committed',
    'restored',
    'recovery_required',
  ] as const)(
    'looks up the original %s Saga before even preparing a second write',
    async (state) => {
      const prior = {
        turnId: 'previous',
        callId: 'prior',
        sagaId: 'previous-saga',
        planDigest: 'old',
      };
      const operationId = handoffOperationId({ ...context, turnId: prior.turnId }, prior.callId);
      const stored = {
        id: prior.sagaId,
        taskId: context.taskId,
        turnId: prior.turnId,
        operationId,
        planDigest: 'old',
        revision: 1,
        state,
      } as EditSagaSnapshot;
      const { tools, dispatch, find, get, workspaceFor, apply, newId } = await setup({
        prior,
        stored,
      });
      await expect(dispatch()).rejects.toMatchObject({ code: 'CREATE_UNCONFIRMED' });
      expect(find).toHaveBeenCalledWith(context.taskId, prior.turnId, operationId);
      expect(get).toHaveBeenCalledWith(prior.sagaId);
      expect(workspaceFor).not.toHaveBeenCalled();
      expect(newId).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(tools.takeHandoffResult(owner)).toBeNull();
    },
  );

  it('refuses missing, old, contradictory and mismatched operation records', async () => {
    const prior = {
      turnId: context.turnId,
      callId: owner.callId,
      sagaId: owner.sagaId,
      planDigest: 'plan',
    };
    const stored = {
      ...context,
      id: owner.sagaId,
      operationId: owner.operationId,
      planDigest: 'plan',
      state: 'committed',
      revision: 1,
    } as unknown as EditSagaSnapshot;
    for (const options of [
      { prior: 'unknown' as const },
      { prior },
      { prior, stored: { ...stored, operationId: 'legacy' } },
      { prior, stored: { ...stored, planDigest: 'other' } },
      { prior, stored, other: { ...stored, revision: 2 } },
      { stored },
    ]) {
      const { tools, dispatch, workspaceFor, apply, newId } = await setup(options);
      await expect(dispatch()).rejects.toMatchObject({ code: 'CREATE_UNCONFIRMED' });
      expect(workspaceFor).not.toHaveBeenCalled();
      expect(newId).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(tools.takeHandoffResult(owner)).toBeNull();
    }
  });

  it.each([
    { approval: 'deny' as const },
    { approval: 'allow_task' as const },
    { approved: false },
  ])('requires a matching one-time decision %j', async (options) => {
    const { tools, dispatch, apply } = await setup(options);
    await expect(dispatch()).rejects.toThrow();
    expect(apply).not.toHaveBeenCalled();
    expect(tools.takeHandoffResult(owner)).toBeNull();
  });

  it('does not treat an unrelated rollback as the outcome of this call', async () => {
    const { dispatch } = await setup({ change: { state: 'restored', id: 'another' } });
    await expect(dispatch()).rejects.toMatchObject({ code: 'CREATE_UNCONFIRMED' });
  });

  it.each([
    { name: 'same issuance', change: {}, confirmed: true },
    { name: 'another Saga', change: { id: 'other' }, confirmed: false },
    { name: 'another operation', change: { operationId: 'other' }, confirmed: false },
    { name: 'another plan', change: { planDigest: 'other' }, confirmed: false },
    { name: 'another binding', change: { rootId: 'other' }, confirmed: false },
  ])('reports recovery only for a verified handoff: $name', async ({ change, confirmed }) => {
    const { tools, dispatch, apply, newId } = await setup({
      change: {
        ...change,
        state: 'recovery_required',
        recovery: {
          reason: 'effect_outcome_unknown',
          ordinal: 0,
          message: 'D:/private/secret ' + input.content,
          observed: null,
        },
      },
    });
    const error = await dispatch().then(
      () => null,
      (e: unknown) => e,
    );
    const expected = confirmed
      ? {
          code: 'CREATE_RECOVERY_REQUIRED',
          message: 'File creation requires recovery. Do not retry or create another file.',
        }
      : {
          code: 'CREATE_UNCONFIRMED',
          message: 'File creation could not be confirmed. Do not retry or choose a different name.',
        };
    expect(error).toMatchObject(expected);
    expect(JSON.parse(providerWorkspaceToolFailure(error))).toStrictEqual({
      ok: false,
      error: expected,
    });
    expect(tools.takeHandoffResult(owner)).toBeNull();
    await expect(dispatch('new', 'other.md')).rejects.toMatchObject({ code: 'HANDOFF_RESERVED' });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(newId).toHaveBeenCalledTimes(1);
  });

  it('keeps the ordinary failure classification without handoff verification', async () => {
    const { dispatch } = await setup({ ordinary: true, change: { state: 'recovery_required' } });
    await expect(dispatch()).rejects.toMatchObject({ code: 'CREATE_UNCONFIRMED' });
  });

  it('never forwards an exception or promotes an unconfirmed result to a receipt', async () => {
    for (const options of [
      { failure: new Error('D:/private/secret') },
      { change: { state: 'restored' as const } },
      { change: { state: 'applying' as const } },
      { change: { id: 'different' } },
      { change: { steps: [] } },
    ]) {
      const { tools, dispatch, apply } = await setup(options);
      const error = await dispatch().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toMatchObject({
        code: options.change?.state === 'restored' ? 'CREATE_RESTORED' : 'CREATE_UNCONFIRMED',
      });
      expect(String(error)).not.toContain('private');
      expect(tools.takeHandoffResult(owner)).toBeNull();
      await expect(dispatch('new', 'other.md')).rejects.toThrow();
      expect(apply).toHaveBeenCalledTimes(1);
    }
  });
});

describe('Provider workspace read tools', () => {
  it.each(['read_file', 'list_workspace'])(
    'discards %s when permissions change during the read',
    async (providerName) => {
      let epoch = 1;
      const { root, tools, context } = await harness({
        policyEpochFor: () => epoch,
        onRunning: () => {
          epoch = 2;
        },
      });
      await writeFile(join(root, 'file.txt'), 'example');
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: 'changed',
          providerName,
          input: { path: providerName === 'read_file' ? 'file.txt' : '.' },
        }),
      ).rejects.toThrow('Workspace read authority expired');
    },
  );
  it.each(['text', 'files'])(
    'discards %s search results when authority changes while collecting files',
    async (mode) => {
      let epoch = 1;
      const { root, tools, context } = await harness({
        policyEpochFor: () => epoch,
        mayRead: () => {
          epoch = 2;
          return true;
        },
      });
      await mkdir(join(root, '.codex'));
      await writeFile(join(root, '.codex', 'needle.txt'), 'needle');
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: 'changed',
          providerName: 'search_workspace',
          input: { mode, query: 'needle', path: '.codex' },
        }),
      ).rejects.toThrow('Workspace read authority expired');
    },
  );
  it('withholds a denied file during preparation, directory listings, and both search modes', async () => {
    const { root, tools, context } = await harness({
      mayRead: (path) => !path.endsWith('hidden.txt'),
    });
    await writeFile(join(root, 'hidden.txt'), 'needle');
    await writeFile(join(root, 'visible.txt'), 'needle');
    const invoke = (providerName: string, input: unknown, callId = providerName) =>
      tools.broker.dispatch({ ...context, callId, providerName, input });
    await expect(invoke('read_file', { path: 'hidden.txt' })).rejects.toMatchObject({
      code: 'PROJECT_SETTINGS_DENY',
    });
    await expect(invoke('list_workspace', { path: '.' })).resolves.toMatchObject({
      entries: [{ name: 'visible.txt' }],
    });
    await expect(invoke('search_workspace', { query: 'needle' })).resolves.toMatchObject({
      matches: [{ path: 'visible.txt', text: 'needle' }],
    });
    await expect(
      invoke('search_workspace', { mode: 'files', query: '.txt' }, 'files'),
    ).resolves.toMatchObject({
      files: ['visible.txt'],
    });
  });

  it('filters a listed child under both its requested directory alias and its resolved path', async () => {
    const { root, tools, context } = await harness({
      mayRead: (path) =>
        !path.endsWith(join('alias', 'sub', 'hidden-by-alias')) &&
        !path.endsWith(join('original', 'sub', 'hidden-by-target')),
    });
    const directory = join(root, 'original', 'sub');
    await mkdir(directory, { recursive: true });
    await symlink(
      join(root, 'original'),
      join(root, 'alias'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    for (const name of ['hidden-by-alias', 'hidden-by-target', 'visible'])
      await writeFile(join(directory, name), '');
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'list-through-alias',
        providerName: 'list_workspace',
        input: { path: 'alias/sub' },
      }),
    ).resolves.toMatchObject({ entries: [{ name: 'visible' }] });
  });

  it('authorizes new calls with the current policy after a mid-Turn settings change (issue #885)', async () => {
    let epoch = 1;
    const authorizer = vi.fn(() => ({ decision: 'allow' as const, reason: 'test' }));
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => epoch,
      authorizer,
      recordPlan: () => ({ revision: 1 }),
    });
    const owner = {
      taskId: 'task-policy',
      turnId: 'turn-policy',
      workspaceId: null,
      policyEpoch: 1,
    };
    const snapshot = tools.startTurn(owner, 'codex');
    epoch = 2;
    await tools.policyEpochChanged(owner.taskId);
    try {
      await expect(
        tools.broker.dispatch({
          ...owner,
          callId: 'after-policy-change',
          providerName: 'update_plan',
          input: { items: [{ step: 'verify command execution', status: 'in_progress' }] },
        }),
      ).resolves.toMatchObject({ revision: 1 });
      expect(authorizer).toHaveBeenCalledWith(
        expect.objectContaining({ context: { ...owner, policyEpoch: 2 } }),
        undefined,
      );
      expect(tools.broker.getTurnSnapshot(owner.taskId, owner.turnId)).toBe(snapshot);
    } finally {
      await tools.dispose();
    }
  });

  it('does not return data from a transient replacement root during a search', async () => {
    const { root, tools, context } = await harness({ project: true });
    const replacement = `${root}.replacement`;
    const previous = `${root}.previous`;
    roots.push(replacement, previous);
    await mkdir(join(root, 'a/b'), { recursive: true });
    await mkdir(join(replacement, 'a/b'), { recursive: true });
    await writeFile(join(root, 'a/b/result.txt'), 'needle original\n');
    await writeFile(join(replacement, 'a/b/result.txt'), 'needle replacement\n');
    const originalRead = FileRevisionRegistry.prototype.readGuarded;
    const read = vi
      .spyOn(FileRevisionRegistry.prototype, 'readGuarded')
      .mockImplementation(async function (this: FileRevisionRegistry, input) {
        const result = await originalRead.call(this, input);
        renameSync(root, replacement);
        renameSync(previous, root);
        return result;
      });
    searchRace.beforeReaddir = () => {
      renameSync(root, previous);
      renameSync(replacement, root);
    };
    try {
      await expect(
        tools.broker.dispatch({
          taskId: context.taskId,
          turnId: context.turnId,
          callId: 'transient-search-root-swap',
          providerName: 'search_workspace',
          input: { query: 'needle', path: 'a/b' },
        }),
      ).rejects.toMatchObject({ code: 'IDENTITY_CHANGED' });
    } finally {
      searchRace.beforeReaddir = null;
      read.mockRestore();
    }
  });
  it('rejects a substituted Project root even when the approved nested directory is moved intact', async () => {
    const { root, tools, context } = await harness({
      project: true,
      beforeExecute: (path) => {
        const previous = `${path}.previous`;
        roots.push(previous);
        renameSync(path, previous);
        mkdirSync(path);
        renameSync(join(previous, 'a'), join(path, 'a'));
        writeFileSync(join(path, 'a/b/result.txt'), 'needle replacement\n');
        return true;
      },
    });
    await mkdir(join(root, 'a/b'), { recursive: true });
    await writeFile(join(root, 'a/b/result.txt'), 'needle original\n');
    await expect(
      tools.broker.dispatch({
        taskId: context.taskId,
        turnId: context.turnId,
        callId: 'search-root-swap',
        providerName: 'search_workspace',
        input: { query: 'needle', path: 'a/b' },
      }),
    ).rejects.toMatchObject({ code: 'IDENTITY_CHANGED' });
  });
  it.each(['replaced', 'unreadable'])(
    'keeps the other matches and says so when one file is %s during a search',
    async (kind) => {
      const { root, tools, context } = await harness();
      await writeFile(join(root, 'a.txt'), 'needle a\n');
      await writeFile(join(root, 'b.txt'), 'needle b\n');
      const originalRead = FileRevisionRegistry.prototype.readGuarded;
      const read = vi
        .spyOn(FileRevisionRegistry.prototype, 'readGuarded')
        .mockImplementation(async function (this: FileRevisionRegistry, input) {
          if (input.guard.resolvedPath.endsWith('a.txt')) {
            if (kind === 'unreadable')
              throw Object.assign(new Error('read failed'), { code: 'EIO' });
            await writeFile(join(root, 'new'), 'needle new\n');
            renameSync(join(root, 'new'), join(root, 'a.txt'));
          }
          return originalRead.call(this, input);
        });
      try {
        await expect(
          tools.broker.dispatch({
            ...context,
            callId: `search-${kind}`,
            providerName: 'search_workspace',
            input: { query: 'needle' },
          }),
        ).resolves.toMatchObject({
          matches: [{ path: 'b.txt', line: 1 }],
          unreadableFiles: 1,
          truncated: true,
          reason: 'some files could not be read',
        });
      } finally {
        read.mockRestore();
      }
    },
  );
  it('exposes legacy Mock fixtures only to the exact Mock fixture Turn', async () => {
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
    });
    const base = {
      taskId: 'task-fixture',
      workspaceId: null,
      policyEpoch: 1,
    } as const;
    const approval = tools.startTurn({ ...base, turnId: 'turn-mock-approval' }, 'mock', {
      mockFixture: 'approval',
    });
    expect(approval.entries.map(({ providerName }) => providerName)).toContain('approval_probe');
    tools.finishTurn(base.taskId, 'turn-mock-approval');

    const realProvider = tools.startTurn({ ...base, turnId: 'turn-real-provider' }, 'codex', {
      mockFixture: 'approval',
    });
    expect(realProvider.entries.map(({ providerName }) => providerName)).not.toContain(
      'approval_probe',
    );
    await tools.dispose();
  });

  it('reads references only for explicitly selected created Skill revisions', async () => {
    const readSkillReference = vi.fn(async () => ({ content: 'test reference' }));
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
      auxiliary: {
        projectMemoryTarget: () => ({ projectId: 'project', projectName: 'test' }),
        queueProjectMemory: vi.fn(),
        installSkill: vi.fn(),
        activateSkill: vi.fn(),
        readSkillReference,
      },
    });
    const context = {
      taskId: 'task',
      turnId: 'selected',
      workspaceId: null,
      policyEpoch: 1,
    } as const;
    const ref = { source: 'created', skillId: 'example', digest: 'a'.repeat(64) } as const;
    expect(
      tools.startTurn({ ...context, turnId: 'empty' }, 'codex').entries.map((e) => e.providerName),
    ).not.toContain('read_skill_reference');
    tools.startTurn(context, 'codex', { selectedSkillRefs: [ref] });
    const read = (skillId: string) =>
      tools.broker.dispatch({
        ...context,
        callId: skillId,
        providerName: 'read_skill_reference',
        input: { skillId, path: 'references/a.md' },
      });
    await expect(read('other')).rejects.toThrow();
    expect(readSkillReference).not.toHaveBeenCalled();
    await expect(read('example')).resolves.toEqual({ content: 'test reference' });
    expect(readSkillReference).toHaveBeenCalledWith(ref, 'references/a.md', 0);
    await tools.dispose();
  });

  // Issue #1637: an installed Skill picked for a Skill Creator Turn can be improved in place.
  it('offers skill_update only for a picked created Skill and puts the prepared diff on the card', async () => {
    const authorized: unknown[] = [];
    const plan = Object.freeze({
      skillId: 'example',
      expectedDigest: 'a'.repeat(64),
      nextDigest: 'b'.repeat(64),
      files: Object.freeze([Object.freeze({ path: 'SKILL.md', content: 'new' })]),
      changes: Object.freeze([
        Object.freeze({ path: 'SKILL.md', status: 'changed', diff: '- old\n+ new' }),
      ]),
    });
    const prepareSkillUpdate = vi.fn(async () => plan);
    const applySkillUpdate = vi.fn(async () => ({ status: 'updated' }));
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: (request) => {
        authorized.push(request.input);
        return { decision: 'allow', reason: 'test', beforeExecute: () => true };
      },
      auxiliary: {
        projectMemoryTarget: () => ({ projectId: 'project', projectName: 'test' }),
        queueProjectMemory: vi.fn(),
        installSkill: vi.fn(),
        activateSkill: vi.fn(),
        prepareSkillUpdate,
        applySkillUpdate,
      },
    });
    const ref = { source: 'created', skillId: 'example', digest: 'a'.repeat(64) } as const;
    const builtin = {
      source: 'builtin',
      skillId: 'skill-creator',
      digest: 'c'.repeat(64),
    } as const;
    const base = { taskId: 'task-update', workspaceId: null, policyEpoch: 1 } as const;
    const offered = (turnId: string, options: Parameters<typeof tools.startTurn>[2]) =>
      tools
        .startTurn({ ...base, turnId }, 'codex', options)
        .entries.map(({ providerName }) => providerName);
    expect(offered('no-pick', { skillInstall: true, selectedSkillRefs: [builtin] })).not.toContain(
      'skill_update',
    );
    expect(offered('no-creator', { selectedSkillRefs: [ref] })).not.toContain('skill_update');
    expect(offered('update', { skillInstall: true, selectedSkillRefs: [ref, builtin] })).toContain(
      'skill_update',
    );

    const call = (callId: string, skillId: string) =>
      tools.broker.dispatch({
        ...base,
        turnId: 'update',
        callId,
        providerName: 'skill_update',
        input: { skillId, kind: 'chat', files: [{ path: 'SKILL.md', content: 'new' }] },
      });
    // A Skill not picked for the Turn, even an existing one, is never prepared or written.
    await expect(call('other', 'other-skill')).rejects.toThrow('選ばれていません');
    await expect(call('builtin', 'skill-creator')).rejects.toThrow('created');
    expect(prepareSkillUpdate).not.toHaveBeenCalled();

    await call('picked', 'example');
    expect(prepareSkillUpdate).toHaveBeenCalledWith(
      ref,
      expect.objectContaining({ skillId: 'example' }),
    );
    expect(authorized).toEqual([plan]);
    expect(applySkillUpdate).toHaveBeenCalledWith(plan, expect.anything(), expect.anything());
    // The card is built from the prepared plan, never from a look-alike.
    const request = (input: unknown) => ({
      context: { ...base, turnId: 'update' },
      callId: 'picked',
      entry: { providerName: 'skill_update', toolId: 'tool:builtin:auxiliary:skill-update@1' },
      input,
    });
    const facts = approvalFactsForTool(request(plan) as never, 'skill.draft.write');
    expect(facts).toMatchObject({ resource: { target: 'skill-install:task-update' } });
    expect(approvalFactsForTool(request({ ...plan }) as never, 'skill.draft.write')).toMatchObject({
      resource: { target: 'per-call-approval:unbound' },
    });
    await tools.dispose();
  });

  it('exposes Project Memory and Skill activation but rejects removed import tools', async () => {
    const calls: string[] = [];
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
      auxiliary: {
        projectMemoryTarget: () => ({ projectId: 'project-aux', projectName: 'Synthetic' }),
        queueProjectMemory: async () => {
          calls.push('memory');
          return { queued: true };
        },
        installSkill: async () => ({ draft: true }),
        activateSkill: async () => {
          calls.push('activate');
          return { instructions: 'Follow the pinned Skill.' };
        },
      },
    });
    const context = {
      taskId: 'task-aux',
      turnId: 'turn-aux',
      workspaceId: null,
      policyEpoch: 1,
    } as const;
    const snapshot = tools.startTurn(context, 'codex', {
      projectMemory: true,
      skillActivation: true,
    });
    expect(snapshot.entries.map(({ providerName }) => providerName)).toEqual(
      expect.arrayContaining(['project_memory_remember', 'skill_activate']),
    );
    expect(snapshot.entries.map(({ providerName }) => providerName)).not.toContain('skill_install');
    await tools.broker.dispatch({
      ...context,
      callId: 'memory',
      providerName: 'project_memory_remember',
      input: { content: 'durable fact' },
    });
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'import-read',
        providerName: 'skill_import_read',
        input: { cli: 'claude', skillId: 'writer' },
      }),
    ).rejects.toThrow();
    await tools.broker.dispatch({
      ...context,
      callId: 'activate',
      providerName: 'skill_activate',
      input: { skillId: 'writer', digest: 'a'.repeat(64) },
    });
    expect(calls).toEqual(['memory', 'activate']);
    await tools.dispose();
  });

  it.each([
    { name: 'project_memory_remember', input: { content: 'synthetic fact' } },
    {
      name: 'github_submit',
      input: {
        command: 'https://github.com/example/repo に Issue を起票して\nタイトル: Test\n本文: Test',
      },
    },
    { name: 'github_skill_install', input: { repo: 'example/skills', path: 'writer/SKILL.md' } },
    {
      name: 'skill_install',
      input: { kind: 'chat', skillId: 'synthetic', files: [{ path: 'SKILL.md', content: 'x' }] },
    },
  ])(
    'authorizes $name through the Turn broker and rejects revoked or stale policy',
    async ({ name, input }) => {
      const effect = vi.fn(async () => ({ accepted: true }));
      let policyEpoch = 1;
      let decision: 'allow' | 'deny' = 'deny';
      let executionValid = true;
      const authorizer = vi.fn(() => ({
        decision,
        reason: decision === 'allow' ? 'test_allow' : 'test_revoke',
        beforeExecute: () => executionValid,
      }));
      const tools = new ProviderWorkspaceTools({
        workspaceFor: () => null,
        rootIdentityFor: () => undefined,
        policyEpochFor: () => policyEpoch,
        authorizer,
        auxiliary: {
          projectMemoryTarget: () => ({ projectId: 'project-aux', projectName: 'Synthetic' }),
          queueProjectMemory: effect,
          installSkill: effect,
          installGithubSkill: effect,
          submitGithub: effect,
          activateSkill: effect,
        },
      });
      const context = {
        taskId: 'task-aux-policy',
        turnId: 'turn-aux-policy',
        workspaceId: null,
        policyEpoch: 1,
      } as const;
      const snapshot = tools.startTurn(context, 'codex', {
        projectMemory: true,
        skillInstall: true,
        githubSkillInstall: true,
        githubSubmit: true,
      });
      expect(snapshot.entries.map(({ providerName }) => providerName)).toContain(name);
      const call = (callId: string) =>
        tools.broker.dispatch({ ...context, callId, providerName: name, input });
      await expect(call('denied')).rejects.toThrow();
      expect(effect).not.toHaveBeenCalled();
      decision = 'allow';
      await expect(call('allowed')).resolves.toEqual({ accepted: true });
      expect(effect).toHaveBeenCalledTimes(1);
      if (name === 'github_submit') {
        await expect(call('provider-replay')).resolves.toEqual({ accepted: true });
        expect(effect).toHaveBeenCalledTimes(1);
      }
      executionValid = false;
      await expect(call('revalidated-deny')).rejects.toThrow();
      expect(effect).toHaveBeenCalledTimes(1);
      executionValid = true;
      policyEpoch = 2;
      await expect(call('stale-policy')).rejects.toThrow('policy epoch changed');
      expect(effect).toHaveBeenCalledTimes(1);
      expect(authorizer).toHaveBeenCalledTimes(name === 'github_submit' ? 4 : 3);
      await tools.dispose();
    },
  );

  it('gives Project memory and Skill packages their own capabilities and leaves request_user_input alone', () => {
    // Issue #546: neither is an external.open any more, so no external.open rule or grant reaches them.
    expect(PROJECT_MEMORY_TOOL.requiredCapabilities).toEqual(['project.memory.write']);
    expect(SKILL_INSTALL_TOOL.requiredCapabilities).toEqual(['skill.draft.write']);
    expect(REQUEST_USER_INPUT_TOOL.requiredCapabilities).toEqual(['external.open']);
  });

  it('prepares a Project memory from the trusted Project and validated content before authorization', async () => {
    const queued: unknown[] = [];
    const authorized: unknown[] = [];
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: (request) => {
        authorized.push(request.input);
        return { decision: 'allow', reason: 'test', beforeExecute: () => true };
      },
      auxiliary: {
        projectMemoryTarget: () => ({
          projectId: 'project-trusted',
          projectName: 'Trusted Project',
        }),
        queueProjectMemory: async (input, _context, target) => {
          queued.push({ input, target });
          return { queued: true };
        },
        installSkill: async () => ({ draft: true }),
        activateSkill: async () => ({ instructions: 'unused' }),
      },
    });
    const context = {
      taskId: 'task-memory-prepare',
      turnId: 'turn-memory-prepare',
      workspaceId: null,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'codex', { projectMemory: true });

    await tools.broker.dispatch({
      ...context,
      callId: 'memory-1',
      providerName: 'project_memory_remember',
      input: { content: '  Use pnpm for installs  ' },
    });
    // The card is built from what was prepared: the Project the Turn belongs to, and the trimmed
    // content that will actually be kept.
    expect(projectMemoryAuthorizationFacts(authorized[0])).toEqual({
      content: 'Use pnpm for installs',
      projectId: 'project-trusted',
      projectName: 'Trusted Project',
    });
    expect(projectMemoryAuthorizationFacts({ ...(authorized[0] as object) })).toBeUndefined();
    expect(queued).toEqual([
      { input: { content: 'Use pnpm for installs' }, target: { projectId: 'project-trusted' } },
    ]);

    // Content that could never be kept is refused before any approval could be asked for.
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'memory-secret',
        providerName: 'project_memory_remember',
        input: { content: 'password=synthetic-value' },
      }),
    ).rejects.toThrow();
    // No Project, no memory, and again nothing to approve.
    const noProject = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: (request) => {
        authorized.push(request.input);
        return { decision: 'allow', reason: 'test', beforeExecute: () => true };
      },
      auxiliary: {
        projectMemoryTarget: () => {
          throw new Error('Projectに所属しないTurnではProject Memoryを利用できません');
        },
        queueProjectMemory: async () => ({ queued: true }),
        installSkill: async () => ({ draft: true }),
        activateSkill: async () => ({ instructions: 'unused' }),
      },
    });
    noProject.startTurn(context, 'codex', { projectMemory: true });
    await expect(
      noProject.broker.dispatch({
        ...context,
        callId: 'memory-no-project',
        providerName: 'project_memory_remember',
        input: { content: 'synthetic' },
      }),
    ).rejects.toThrow('Projectに所属しない');
    expect(authorized).toHaveLength(1);
    expect(queued).toHaveLength(1);
    await Promise.all([tools.dispose(), noProject.dispose()]);
  });

  it('omits command tools until the OS sandbox probe succeeds', async () => {
    const { tools, context } = await harness();
    const disposeSessions = vi.spyOn(ManagedCommandSessions.prototype, 'dispose');
    const commandTools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: () => ({ decision: 'deny', reason: 'test' }),
      command: { persistence: {} as never, publish: () => undefined },
    });
    const unavailable = commandTools.startTurn(
      { ...context, turnId: 'turn-command-unavailable' },
      'codex',
    );
    expect(unavailable.entries.map(({ providerName }) => providerName)).not.toContain(
      'exec_command',
    );
    // What the Team's hire asks before marking a Worker for desktop control: the same judgment.
    expect(commandTools.commandToolsOffered()).toBe(false);
    commandTools.finishTurn(context.taskId, 'turn-command-unavailable');
    commandTools.setCommandSandboxAvailable(true);
    expect(commandTools.commandToolsOffered()).toBe(true);
    const available = commandTools.startTurn(
      { ...context, turnId: 'turn-command-available' },
      'codex',
    );
    expect(available.entries.map(({ providerName }) => providerName)).toContain('exec_command');
    expect(available.entries.map(({ providerName }) => providerName)).not.toContain('run_command');
    const description = providerToolsFromSnapshot(available).find(
      ({ name }) => name === 'exec_command',
    )?.description;
    for (const word of ['command', 'waitMs', 'escalate']) expect(description).toContain(word);
    expect(description).not.toContain('Shell syntax');
    commandTools.finishTurn(context.taskId, 'turn-command-available');
    const mockFixture = commandTools.startTurn(
      { ...context, turnId: 'turn-command-mock-fixture' },
      'mock',
      { mockFixture: 'command' },
    );
    expect(mockFixture.entries.map(({ providerName }) => providerName)).toContain('run_command');
    commandTools.finishTurn(context.taskId, 'turn-command-mock-fixture');
    await commandTools.dispose();
    expect(disposeSessions).toHaveBeenCalledTimes(1);
    disposeSessions.mockRestore();
    await tools.dispose();
  });

  it('publishes a deterministic immutable catalog for API Providers', async () => {
    const { tools, context, snapshot } = await harness();
    expect(providerToolsFromSnapshot(snapshot).map(({ name }) => name)).toEqual([
      'list_workspace',
      'read_file',
      'request_user_input',
      'search_workspace',
      'show_image',
      'update_plan',
      'view_image',
    ]);
    expect(Object.isFrozen(snapshot)).toBe(true);
    tools.finishTurn(context.taskId, context.turnId);
    const projected = tools.previewCatalog(context, 'ollama');
    const actual = tools.startTurn(context, 'ollama');
    expect(providerToolsFromSnapshot(projected)).toEqual(providerToolsFromSnapshot(actual));
    tools.finishTurn(context.taskId, context.turnId);
  });

  it('returns the durable approval decision as a user-input choice', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sprint-coder-user-input-tool-'));
    roots.push(root);
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: root, label: 'Workspace', role: 'primary', status: 'available' },
      ],
      digest: '9'.repeat(64),
    };
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: ({ entry }) => ({
        decision: 'allow',
        reason: 'test-choice',
        ...(entry.providerName === 'request_user_input'
          ? { userInputSelection: 1 }
          : { approvalDecision: 'allow_once' as const }),
        beforeExecute: () => true,
      }),
    });
    const context = {
      taskId: 'task-choice',
      turnId: 'turn-choice',
      workspaceId: workspace.digest,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'codex');
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'choice-call',
        providerName: 'request_user_input',
        input: { question: 'Choose', choices: ['one', 'two', 'three'] },
      }),
    ).resolves.toEqual({ question: 'Choose', selectedIndex: 1, selected: 'two' });
  });

  it('publishes and dispatches the native directory tool only when mutation is available', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-mutation-'));
    roots.push(root);
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: root, label: 'Workspace', role: 'primary', status: 'available' },
      ],
      digest: 'b'.repeat(64),
    };
    const created: string[] = [];
    const tools = new ProviderWorkspaceTools({
      workspaceFor: (_taskId, _turnId, callId) => {
        if (callId !== undefined) expect(callId).toBe('call-mkdir');
        return workspace;
      },
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 2,
      authorizer: () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
      workspaceEdit: {
        turnWorkspaceSetFor: () => workspace,
        turnRootMutationBindingsFor: () => new Map(),
        revisions: new FileRevisionRegistry(),
        apply: async () => {
          throw new Error('not used');
        },
        createDirectory: async ({ path, guard, boundary }) => {
          expect(workspaceToolAuthorizationGuard({})).toBeUndefined();
          expect(guard.operation).toBe('write');
          expect(boundary?.workspace).toEqual(workspace);
          created.push(path);
          return {
            rootId: 'root-a',
            path,
            sagaId: 'mkdir-saga',
            state: 'committed',
            kind: 'mkdir',
          };
        },
        policyEpochFor: () => 2,
      },
    });
    const context = {
      taskId: 'task-2',
      turnId: 'turn-2',
      workspaceId: workspace.digest,
      policyEpoch: 2,
    } as const;
    const snapshot = tools.startTurn(context, 'ollama');
    expect(providerToolsFromSnapshot(snapshot).map(({ name }) => name)).toEqual(
      expect.arrayContaining(['create_directory', 'create_file', 'apply_patch']),
    );
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-mkdir',
        providerName: 'create_directory',
        input: { path: 'discord-mcp' },
      }),
    ).resolves.toEqual({
      rootId: 'root-a',
      path: 'discord-mcp',
      state: 'committed',
      kind: 'mkdir',
      sagaId: 'mkdir-saga',
    });
    expect(created).toEqual(['discord-mcp']);
  });

  it('publishes only create_file when the native mutation scope is add-only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-add-only-'));
    roots.push(root);
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: root, label: 'Workspace', role: 'primary', status: 'available' },
      ],
      digest: 'c'.repeat(64),
    };
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 3,
      authorizer: () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
      workspaceEdit: {
        turnWorkspaceSetFor: () => workspace,
        turnRootMutationBindingsFor: () => new Map(),
        revisions: new FileRevisionRegistry(),
        apply: async () => {
          throw new Error('not used');
        },
        supportsPatch: false,
        policyEpochFor: () => 3,
      },
    });
    const snapshot = tools.startTurn(
      {
        taskId: 'task-add-only',
        turnId: 'turn-add-only',
        workspaceId: workspace.digest,
        policyEpoch: 3,
      },
      'ollama',
    );

    const names = providerToolsFromSnapshot(snapshot).map(({ name }) => name);
    expect(names).toContain('create_file');
    expect(names).not.toContain('apply_patch');
    expect(names).not.toContain('create_directory');
  });

  it.each([
    ['full', 'workspace-probed', true],
    ['add-only', false, false],
  ] as const)(
    'publishes apply_patch and create_directory to Main and Worker calls only for a %s / %s backend',
    async (mutationScope, directoryOwnership, published) => {
      const parentRoot = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-capability-parent-'));
      const workerRoot = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-capability-worker-'));
      roots.push(parentRoot, workerRoot);
      const makeWorkspace = (path: string, digest: string): EffectiveWorkspaceSet => ({
        source: 'task',
        projectId: null,
        primaryRootId: 'root-a',
        roots: [
          { rootId: 'root-a', path, label: 'Workspace', role: 'primary', status: 'available' },
        ],
        digest,
      });
      const parent = makeWorkspace(parentRoot, '3'.repeat(64));
      const worker = makeWorkspace(workerRoot, '4'.repeat(64));
      const binding = await workspaceMutationBinding(workerRoot);
      const probe: NativeSafeFsProbe = {
        available: true,
        apiVersion: 1,
        platform: process.platform,
        capabilities: {
          rootSession: true,
          workspaceLock: true,
          durableFence: true,
          synchronousInvalidation: true,
          mutation: true,
          mutationScope,
          directoryOwnership,
        },
        unavailableReason: null,
      };
      // The same mapping index.ts applies to the live probe.
      const support = nativeWorkspaceEditSupport(probe);
      expect(support).toEqual({ supportsPatch: published, createDirectory: published });
      const created: { path: string; workspace: string | undefined }[] = [];
      const workerCall = (callId: string | undefined) => callId?.startsWith('worker-') === true;
      const tools = new ProviderWorkspaceTools({
        workspaceFor: (_taskId, _turnId, callId) => (workerCall(callId) ? worker : parent),
        rootIdentityFor: () => undefined,
        mutationBindingFor: (_turnId, _rootId, callId) =>
          workerCall(callId) ? binding : undefined,
        policyEpochFor: () => 4,
        authorizer: () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
        workspaceEdit: {
          turnWorkspaceSetFor: () => parent,
          turnRootMutationBindingsFor: () => new Map(),
          revisions: new FileRevisionRegistry(),
          apply: async () => {
            throw new Error('not used');
          },
          supportsPatch: support.supportsPatch,
          ...(support.createDirectory
            ? {
                createDirectory: async ({ path, boundary }) => {
                  created.push({ path, workspace: boundary?.workspace.digest });
                  return {
                    rootId: 'root-a',
                    path,
                    sagaId: 'capability-saga',
                    state: 'committed' as const,
                    kind: 'mkdir' as const,
                  };
                },
              }
            : {}),
          policyEpochFor: () => 4,
        },
      });
      const context = {
        taskId: 'task-capability',
        turnId: 'turn-capability',
        workspaceId: parent.digest,
        policyEpoch: 4,
      } as const;
      const names = providerToolsFromSnapshot(tools.startTurn(context, 'codex')).map(
        ({ name }) => name,
      );

      // Main: the catalog every Turn (and, filtered by write scope, every Worker) is built from.
      expect(names.includes('apply_patch')).toBe(published);
      expect(names.includes('create_directory')).toBe(published);
      expect(names).toContain('create_file');
      // Worker: calls bound to the Worker's isolated Workspace reach the same tools.
      const mkdir = tools.broker.dispatch({
        ...context,
        callId: 'worker-mkdir',
        providerName: 'create_directory',
        input: { path: 'worker-directory' },
      });
      const patch = tools.broker.dispatch({
        ...context,
        callId: 'worker-patch',
        providerName: 'apply_patch',
        input: {},
      });
      if (published) {
        await expect(mkdir).resolves.toMatchObject({ state: 'committed', kind: 'mkdir' });
        expect(created).toEqual([{ path: 'worker-directory', workspace: worker.digest }]);
        // Published: the empty input reaches apply_patch's pinned schema instead of the catalog gate.
        await expect(patch).rejects.toThrow('Tool input does not match the pinned');
      } else {
        await expect(mkdir).rejects.toThrow('Tool name is not present in the Turn catalog');
        await expect(patch).rejects.toThrow('Tool name is not present in the Turn catalog');
        expect(created).toEqual([]);
      }
      await tools.dispose();
    },
  );

  // Issue #840: an absolute path into the secondary folder used to fall back to the primary root
  // and fail its containment check, so the agent could never write there.
  it('resolves an absolute path inside the secondary root to that root and refuses one outside all roots', async () => {
    const primary = await mkdtemp(join(tmpdir(), 'sprint-coder-multi-root-a-'));
    const secondary = await mkdtemp(join(tmpdir(), 'sprint-coder-multi-root-b-'));
    const outside = await mkdtemp(join(tmpdir(), 'sprint-coder-multi-root-out-'));
    roots.push(primary, secondary, outside);
    await writeFile(join(secondary, 'existing.txt'), 'from b\n');
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: primary, label: 'a', role: 'primary', status: 'available' },
        { rootId: 'root-b', path: secondary, label: 'b', role: 'secondary', status: 'available' },
      ],
      digest: 'c'.repeat(64),
    };
    const created: { rootId: string; path: string; resolvedPath: string }[] = [];
    const authorized: unknown[] = [];
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 3,
      authorizer: (request) => {
        authorized.push(workspaceToolAuthorizationGuard(request.input));
        return { decision: 'allow', reason: 'test', beforeExecute: () => true };
      },
      workspaceEdit: {
        turnWorkspaceSetFor: () => workspace,
        turnRootMutationBindingsFor: () => new Map(),
        revisions: new FileRevisionRegistry(),
        apply: async () => {
          throw new Error('not used');
        },
        createDirectory: async ({ rootId, path, guard }) => {
          created.push({ rootId, path, resolvedPath: guard.resolvedPath });
          return { rootId, path, sagaId: 'mkdir-saga', state: 'committed', kind: 'mkdir' };
        },
        policyEpochFor: () => 3,
      },
    });
    const context = {
      taskId: 'task-840',
      turnId: 'turn-840',
      workspaceId: workspace.digest,
      policyEpoch: 3,
    } as const;
    tools.startTurn(context, 'ollama');
    try {
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: 'call-mkdir-b',
          providerName: 'create_directory',
          input: { path: join(secondary, 'made-in-b') },
        }),
      ).resolves.toMatchObject({ rootId: 'root-b', state: 'committed' });
      expect(created).toEqual([
        expect.objectContaining({ rootId: 'root-b', path: join(secondary, 'made-in-b') }),
      ]);
      expect(authorized.at(-1)).toMatchObject({ rootId: 'root-b' });
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: 'call-read-b',
          providerName: 'read_file',
          input: { path: join(secondary, 'existing.txt') },
        }),
      ).resolves.toMatchObject({ rootId: 'root-b', content: 'from b\n' });
      const authorizedBeforeRefusal = authorized.length;
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: 'call-mkdir-outside',
          providerName: 'create_directory',
          input: { path: join(outside, 'escaped') },
        }),
      ).rejects.toThrow(/escapes the canonical workspace/);
      expect(authorized).toHaveLength(authorizedBeforeRefusal);
      expect(created).toHaveLength(1);
    } finally {
      await tools.dispose();
    }
  });

  it('tells Provider API models how to address each folder of a multi-folder Turn', () => {
    const folders = [
      { rootId: 'root-a', path: '/work/a', label: 'a', role: 'primary' as const },
      { rootId: 'root-b', path: '/work/b', label: 'b', role: 'secondary' as const },
    ];
    const guidance = providerWorkspaceGuidance('linux', folders);
    expect(guidance.startsWith(PROVIDER_WORKSPACE_GUIDANCE)).toBe(true);
    expect(guidance).toContain('rootId=root-b');
    expect(guidance).toContain('/work/b');
    expect(providerWorkspaceGuidance('linux', folders.slice(0, 1))).toBe(
      PROVIDER_WORKSPACE_GUIDANCE,
    );
  });

  it('describes the five workspace tools in both the catalog and Provider projection', async () => {
    const { snapshot } = await harness();
    for (const [name, hint] of [
      ['list_workspace', '500'],
      ['read_file', 'nextLineStart'],
      ['search_workspace', 'caseSensitive'],
    ]) {
      const entry = snapshot.entries.find((tool) => tool.providerName === name);
      expect(entry?.description).toContain(hint);
      expect(
        providerToolsFromSnapshot(snapshot).find((tool) => tool.name === name)?.description,
      ).toBe(entry?.description);
    }
    expect(WORKSPACE_CREATE_FILE_TOOL.description).toContain('1 MiB');
    expect(WORKSPACE_CREATE_DIRECTORY_TOOL.description).toContain('existing parent');
  });

  it('guides autonomous verification within host permissions on all platforms', () => {
    const guidance = PROVIDER_WORKSPACE_GUIDANCE.replace(/\s+/gu, ' ');
    for (const phrase of [
      'Search and read first',
      'preserve uncommitted work',
      'read_file',
      'lineStart: 1',
      'Never expose secrets',
      'Full access runs without sandbox or confirmation',
      'no network on Linux',
      'escalate:true',
      'first try another way inside it',
      "Auto has an AI check it against the user's request",
      'Team Workers',
      'Never claim unobserved results',
      'lint and build',
      'try another approach',
    ])
      expect(guidance).toContain(phrase);
    expect(guidance).not.toMatch(/do not call a tool|unknown or downloaded code/iu);
    expect(providerWorkspaceGuidance('win32')).toContain('Windows shell syntax');
    expect(providerWorkspaceGuidance('linux')).toBe(PROVIDER_WORKSPACE_GUIDANCE);
  });

  it('normalizes Unix switches only after Windows cmd.exe is sealed in trusted System32', () => {
    const request = {
      executable: 'C:\\Windows\\System32\\cmd.exe',
      argv: ['-c', 'echo ollama-ok > ollama.txt'],
      purpose: 'create fixture',
    };
    const trustedSystemDirectory = 'C:\\Windows\\System32';
    expect(
      normalizeTrustedWindowsCmdArgv(
        request.executable,
        trustedSystemDirectory,
        request.argv,
        'win32',
      ),
    ).toEqual(['/d', '/s', '/c', 'echo ollama-ok > ollama.txt']);
    expect(
      normalizeTrustedWindowsCmdArgv(
        request.executable,
        trustedSystemDirectory,
        ['-e', 'echo ok'],
        'win32',
      ),
    ).toEqual(['/d', '/s', '/c', 'echo ok']);
    expect(
      normalizeTrustedWindowsCmdArgv(
        request.executable,
        trustedSystemDirectory,
        ['/C', 'echo native'],
        'win32',
      ),
    ).toEqual(['/d', '/s', '/c', 'echo native']);
    expect(
      normalizeTrustedWindowsCmdArgv(
        request.executable,
        trustedSystemDirectory,
        ['/K', 'echo persistent'],
        'win32',
      ),
    ).toEqual(['/d', '/K', 'echo persistent']);
    expect(
      normalizeTrustedWindowsCmdArgv(
        request.executable,
        trustedSystemDirectory,
        ['/d', '/c', 'echo guarded'],
        'win32',
      ),
    ).toEqual(['/d', '/c', 'echo guarded']);
    expect(
      normalizeTrustedWindowsCmdArgv(
        request.executable,
        trustedSystemDirectory,
        request.argv,
        'linux',
      ),
    ).toBe(request.argv);
    expect(
      normalizeTrustedWindowsCmdArgv(
        'C:\\workspace\\cmd.exe',
        trustedSystemDirectory,
        request.argv,
        'win32',
      ),
    ).toBe(request.argv);
    expect(
      normalizeTrustedWindowsCmdArgv(
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\cmd.exe',
        trustedSystemDirectory,
        request.argv,
        'win32',
      ),
    ).toBe(request.argv);
    expect(
      normalizeTrustedWindowsCmdArgv(request.executable, undefined, request.argv, 'win32'),
    ).toBe(request.argv);
  });

  it('lists one directory in bytewise order without following symlinks', async () => {
    const { root, tools, context, authorizationGuards } = await harness();
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'z.txt'), 'z\n');
    await writeFile(join(root, 'a.txt'), 'a\n');
    if (process.platform !== 'win32') await symlink('/tmp', join(root, 'outside-link'));

    const result = await tools.broker.dispatch({
      ...context,
      callId: 'call-list',
      providerName: 'list_workspace',
      input: { path: '.' },
    });

    expect(result).toMatchObject({
      path: '.',
      truncated: false,
      entries: [
        { name: 'a.txt', kind: 'file' },
        ...(process.platform === 'win32'
          ? []
          : [{ name: 'outside-link', kind: 'symlink' as const }]),
        { name: 'src', kind: 'directory' },
        { name: 'z.txt', kind: 'file' },
      ],
    });
    expect(authorizationGuards).toHaveLength(1);
    expect(authorizationGuards[0]).toMatchObject({ operation: 'read' });
  });

  it('reads UTF-8 content and returns a Turn-bound revision', async () => {
    const { root, tools, context } = await harness();
    await writeFile(join(root, 'hello.txt'), 'こんにちは\n');

    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-read',
        providerName: 'read_file',
        input: { path: 'hello.txt' },
      }),
    ).resolves.toMatchObject({
      path: 'hello.txt',
      content: 'こんにちは\n',
      encoding: 'utf-8',
      byteLength: Buffer.byteLength('こんにちは\n'),
      truncated: false,
      range: { unit: 'byte', start: 0, end: Buffer.byteLength('こんにちは\n') },
      revision: { version: 1, tokenId: expect.any(String) },
    });
  });

  it('continues a bounded default UTF-8 read on a whole line and permits a full evidence read', async () => {
    const { root, tools, context } = await harness();
    const prefix = ('日'.repeat(100) + '\n').repeat(870);
    const tail = '続'.repeat(500) + '\nend';
    await writeFile(join(root, 'large.txt'), prefix + tail);
    const read = (callId: string, lineStart?: number) =>
      tools.broker.dispatch({
        ...context,
        callId,
        providerName: 'read_file',
        input: { path: 'large.txt', ...(lineStart ? { lineStart } : {}) },
      });
    await expect(read('first')).resolves.toMatchObject({
      content: prefix,
      truncated: true,
      nextLineStart: 871,
      byteLength: Buffer.byteLength(prefix + tail),
      range: { unit: 'byte', end: Buffer.byteLength(prefix) },
    });
    await expect(read('more', 871)).resolves.toMatchObject({ content: tail });
    await expect(read('full', 1)).resolves.toMatchObject({
      content: prefix + tail,
      truncated: false,
    });
  });

  it('continues beyond a serialized MiB without losing whole lines to the broker limit', async () => {
    const { root, tools, context } = await harness();
    const line = '"'.repeat(1000) + '\n';
    await writeFile(join(root, 'escaped.txt'), line.repeat(1300));
    const result = await tools.broker.dispatch({
      ...context,
      callId: 'escaped',
      providerName: 'read_file',
      input: { path: 'escaped.txt', lineStart: 2 },
    });
    expect(result).toMatchObject({ truncated: true, nextLineStart: expect.any(Number) });
    expect(runtimeToolResultFits(result)).toBe(true);
    const { content, nextLineStart } = result as { content: string; nextLineStart: number };
    expect(content + '\n' + line.repeat(1301 - nextLineStart)).toBe(line.repeat(1299));
  });

  it('offers byte continuation when even the first line exceeds the default limit', async () => {
    const { root, tools, context } = await harness();
    await writeFile(join(root, 'long.txt'), '行'.repeat(100_000));
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'long',
        providerName: 'read_file',
        input: { path: 'long.txt' },
      }),
    ).resolves.toMatchObject({ truncated: true, nextLineStart: 1, nextByteStart: 262143 });
  });

  it('returns explicit line and UTF-8 byte ranges with truncation metadata', async () => {
    const { root, tools, context } = await harness();
    await writeFile(join(root, 'ranges.txt'), 'one\ntwo\n三\n');
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'line-range',
        providerName: 'read_file',
        input: { path: 'ranges.txt', lineStart: 2, lineEnd: 3 },
      }),
    ).resolves.toMatchObject({
      content: 'two\n三',
      truncated: true,
      range: { unit: 'line', start: 2, end: 3 },
      encoding: 'utf-8',
    });
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'byte-range',
        providerName: 'read_file',
        input: { path: 'ranges.txt', byteStart: 0, byteEnd: 3 },
      }),
    ).resolves.toMatchObject({
      content: 'one',
      truncated: true,
      range: { unit: 'byte', start: 0, end: 3 },
    });
  });

  it.each(['codex', 'claude', 'grok', 'ollama', 'openai'])(
    'offers show_image to %s without a vision or write capability',
    async (provider) => {
      const { tools, context } = await harness();
      const catalog = tools.previewCatalog(context, provider);
      const show = catalog.entries.find((entry) => entry.providerName === 'show_image');
      expect(show).toMatchObject({ sideEffect: 'read', requiredCapabilities: ['workspace.read'] });
      expect(
        providerToolsFromSnapshot(catalog).find((t) => t.name === 'show_image')?.description,
      ).toContain('view_image');
    },
  );

  it.each(['png', 'jpeg', 'webp'] as const)(
    'shows a guarded %s as a canonical PNG and returns only a marker',
    async (format) => {
      const { root, tools, context, showImage, authorizationGuards } = await harness();
      const source = await sharp(await solidPicture())
        .toFormat(format)
        .toBuffer();
      await writeFile(
        join(root, 'diagram'),
        Buffer.concat([source, Buffer.from('trailing-metadata')]),
      );
      const result = await tools.broker.dispatch({
        ...context,
        callId: 'show',
        providerName: 'show_image',
        input: { path: 'diagram', rootId: 'root-a', caption: '図' },
      });
      expect(result).toEqual({
        shown: true,
        marker: '![画像](sprint-image:a974a22d-34f8-45ae-9ab0-13fbfc990ce4)',
      });
      expect(JSON.parse(formatProviderToolResult('openai', 'show_image', result))).toEqual({
        ok: true,
        result,
      });
      expect(
        codexDynamicToolResponseFromManaged({ success: true, output: result }, 'not_given')
          .contentItems,
      ).toEqual([{ type: 'inputText', text: JSON.stringify(result) }]);
      expect(authorizationGuards).toHaveLength(1);
      expect(showImage).toHaveBeenCalledTimes(1);
      const [input] = showImage.mock.calls[0]!;
      expect(input).toMatchObject({
        taskId: context.taskId,
        turnId: context.turnId,
        caption: '図',
      });
      expect(input.bytes.includes('trailing-metadata')).toBe(false);
      expect((await sharp(input.bytes).metadata()).format).toBe('png');
    },
  );

  it.each(['bytes', 'count'] as const)(
    'explains the show_image %s limit to the model',
    async (imageLimit) => {
      const { root, tools, context } = await harness({ imageLimit });
      await writeFile(join(root, 'diagram.png'), await solidPicture());
      const error = await tools.broker
        .dispatch({
          ...context,
          callId: 'show',
          providerName: 'show_image',
          input: { path: 'diagram.png' },
        })
        .catch(providerWorkspaceToolFailure);
      expect(error).toContain('SHOW_IMAGE_LIMIT');
      expect(error).toContain(imageLimit === 'bytes' ? '16 MiB' : '4 枚');
    },
  );

  it('never stores invalid, oversized, withheld or outside Workspace images', async () => {
    const { root, tools, context, showImage } = await harness({
      mayRead: (path) => !path.endsWith('blocked.png'),
    });
    const outside = await mkdtemp(join(tmpdir(), 'sprint-outside-'));
    roots.push(outside);
    await writeFile(join(outside, 'ok.png'), await solidPicture());
    await writeFile(join(root, 'bad.png'), Buffer.from('<svg/>'));
    await writeFile(join(root, 'big.png'), Buffer.alloc(5 * 1024 * 1024 + 1));
    await writeFile(join(root, 'blocked.png'), await solidPicture());
    await writeFile(join(root, 'secrets.png'), await solidPicture());
    for (const [path, code] of [
      ['bad.png', 'IMAGE_FORMAT_UNSUPPORTED'],
      ['big.png', 'IMAGE_SIZE_UNSUPPORTED'],
      ['blocked.png', 'PROJECT_SETTINGS_DENY'],
      ['secrets.png', 'SENSITIVE_IMAGE'],
      [join(outside, 'ok.png'), 'PATH_ESCAPE'],
    ] as const)
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: code,
          providerName: 'show_image',
          input: { path },
        }),
      ).rejects.toMatchObject({ code });
    expect(showImage).not.toHaveBeenCalled();
  });

  it('refuses show_image through a linked directory even inside the Workspace', async ({
    skip,
  }) => {
    const { root, tools, context, showImage } = await harness();
    await mkdir(join(root, 'real'));
    await writeFile(join(root, 'real', 'image.png'), await solidPicture());
    const outside = await mkdtemp(join(tmpdir(), 'sprint-image-alias-'));
    roots.push(outside);
    try {
      await symlink(
        root,
        join(outside, 'alias'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      await symlink(
        join(root, 'real'),
        join(root, 'link'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM')
        return skip('Cannot create links');
      throw error;
    }
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'link',
        providerName: 'show_image',
        input: { path: 'link/image.png' },
      }),
    ).rejects.toMatchObject({ code: 'IMAGE_LINK_DENIED' });
    expect(showImage).not.toHaveBeenCalled();
    // The same Workspace named through an alias above its root is not a link inside it.
    await tools.broker.dispatch({
      ...context,
      callId: 'alias',
      providerName: 'show_image',
      input: { path: join(outside, 'alias', 'real', 'image.png') },
    });
    expect(showImage).toHaveBeenCalledTimes(1);
  });

  it('canonicalizes a supported image before returning it through a guarded handle', async () => {
    const { root, tools, context } = await harness();
    const metadataSentinel = 'VIEW_IMAGE_METADATA_SENTINEL';
    const trailingSentinel = Buffer.from('VIEW_IMAGE_TRAILING_SENTINEL');
    const encoded = await sharp({
      create: {
        width: 900,
        height: 700,
        channels: 3,
        background: { r: 20, g: 40, b: 60 },
      },
    })
      .png({ compressionLevel: 0 })
      .withMetadata({ exif: { IFD0: { ImageDescription: metadataSentinel } } })
      .toBuffer();
    const source = Buffer.concat([encoded, trailingSentinel]);
    await writeFile(join(root, 'pixel.png'), source);

    const result = await tools.broker.dispatch({
      ...context,
      callId: 'view-image',
      providerName: 'view_image',
      input: { path: 'pixel.png' },
    });
    const image = result as {
      path: string;
      mimeType: string;
      byteLength: number;
      sha256: string;
      dataUrl: string;
    };
    const canonical = Buffer.from(image.dataUrl.replace(/^data:image\/png;base64,/u, ''), 'base64');

    expect(image).toMatchObject({
      path: 'pixel.png',
      mimeType: 'image/png',
      byteLength: canonical.byteLength,
      sha256: createHash('sha256').update(canonical).digest('hex'),
      dataUrl: `data:image/png;base64,${canonical.toString('base64')}`,
    });
    expect(canonical.equals(source)).toBe(false);
    expect(canonical.includes(Buffer.from(metadataSentinel))).toBe(false);
    expect(canonical.includes(trailingSentinel)).toBe(false);
    const metadata = await sharp(canonical).metadata();
    expect(metadata).toMatchObject({
      format: 'png',
      width: 900,
      height: 700,
    });
    expect(metadata.exif).toBeUndefined();
  });

  it('keeps an image the Project settings withhold unread', async () => {
    const { root, tools, context } = await harness({
      mayRead: (path) => !path.endsWith('blocked.png'),
    });
    await writeFile(join(root, 'blocked.png'), await solidPicture());
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'view-image-blocked',
        providerName: 'view_image',
        input: { path: 'blocked.png' },
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_SETTINGS_DENY' });
  });

  it('refuses a picture that is a hard link, as read_file does', async () => {
    const { root, tools, context } = await harness();
    await writeFile(join(root, 'one.png'), await solidPicture());
    linkSync(join(root, 'one.png'), join(root, 'two.png'));
    for (const providerName of ['view_image', 'show_image', 'read_file'])
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: `linked-${providerName}`,
          providerName,
          input: { path: 'two.png' },
        }),
      ).rejects.toMatchObject({ code: 'HARDLINK_READ_DENIED' });
  });

  it('refuses a picture whose name says it holds a credential', async () => {
    const { root, tools, context } = await harness();
    await writeFile(join(root, 'secrets.png'), await solidPicture());
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'view-image-secret',
        providerName: 'view_image',
        input: { path: 'secrets.png' },
      }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_IMAGE' });
  });

  it('makes a photo smaller when its PNG would be over the limit', async () => {
    const { root, tools, context } = await harness();
    const photo = await sharp(randomBytes(1800 * 1800 * 3), {
      raw: { width: 1800, height: 1800, channels: 3 },
    })
      .jpeg({ quality: 60 })
      .toBuffer();
    expect(photo.byteLength).toBeLessThan(5 * 1024 * 1024);
    await writeFile(join(root, 'photo.jpg'), photo);
    const result = (await tools.broker.dispatch({
      ...context,
      callId: 'view-image-photo',
      providerName: 'view_image',
      input: { path: 'photo.jpg' },
    })) as { byteLength: number; mimeType: string };
    expect(result.mimeType).toBe('image/png');
    expect(result.byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
  });

  it('rejects a magic-byte lookalike instead of treating it as an image', async () => {
    const { root, tools, context } = await harness();
    await writeFile(
      join(root, 'pixel.bin'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    );
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'view-image',
        providerName: 'view_image',
        input: { path: 'pixel.bin' },
      }),
    ).rejects.toMatchObject({ code: 'IMAGE_FORMAT_UNSUPPORTED' });
  });

  it.each(['jpeg', 'webp'] as const)('canonicalizes a guarded %s source to PNG', async (format) => {
    const { root, tools, context } = await harness();
    const pipeline = sharp({
      create: {
        width: 96,
        height: 64,
        channels: 3,
        background: { r: 120, g: 40, b: 60 },
      },
    });
    const source =
      format === 'jpeg' ? await pipeline.jpeg().toBuffer() : await pipeline.webp().toBuffer();
    await writeFile(join(root, `pixel.${format}`), source);

    const result = (await tools.broker.dispatch({
      ...context,
      callId: `view-image-${format}`,
      providerName: 'view_image',
      input: { path: `pixel.${format}` },
    })) as { mimeType: string; dataUrl: string };

    expect(result.mimeType).toBe('image/png');
    expect(result.dataUrl).toMatch(/^data:image\/png;base64,/u);
    await expect(
      sharp(
        Buffer.from(result.dataUrl.replace(/^data:image\/png;base64,/u, ''), 'base64'),
      ).metadata(),
    ).resolves.toMatchObject({ format: 'png', width: 96, height: 64 });
  });

  it.each([
    { name: 'empty', bytes: Buffer.alloc(0) },
    { name: 'over-limit', bytes: Buffer.alloc(5 * 1024 * 1024 + 1) },
  ])('rejects an $name image before decoding', async ({ name, bytes }) => {
    const { root, tools, context } = await harness();
    await writeFile(join(root, `${name}.png`), bytes);

    await expect(
      tools.broker.dispatch({
        ...context,
        callId: `view-image-${name}`,
        providerName: 'view_image',
        input: { path: `${name}.png` },
      }),
    ).rejects.toMatchObject({ code: 'IMAGE_SIZE_UNSUPPORTED' });
  });

  it('rejects a path replaced after authorization but before the guarded open', async () => {
    let replace = false;
    const { root, tools, context } = await harness({
      beforeExecute: (workspaceRoot) => {
        if (!replace) return true;
        renameSync(join(workspaceRoot, 'pixel.png'), join(workspaceRoot, 'original.png'));
        renameSync(join(workspaceRoot, 'replacement.png'), join(workspaceRoot, 'pixel.png'));
        return true;
      },
    });
    const original = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 20, g: 40, b: 60 },
      },
    })
      .png()
      .toBuffer();
    const replacement = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 220, g: 40, b: 60 },
      },
    })
      .png()
      .toBuffer();
    await writeFile(join(root, 'pixel.png'), original);
    await writeFile(join(root, 'replacement.png'), replacement);
    replace = true;

    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'view-image-replaced',
        providerName: 'view_image',
        input: { path: 'pixel.png' },
      }),
    ).rejects.toThrow();
  });

  it('rejects a real image file that grows while its guarded handle is being read', async () => {
    const { root, tools, context } = await harness();
    const path = join(root, 'growing.png');
    const source = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 20, g: 40, b: 60 },
      },
    })
      .png()
      .toBuffer();
    await writeFile(path, source);
    const probe = await open(path, 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    const originalRead = prototype.read;
    await probe.close();
    let grew = false;
    const readSpy = vi.spyOn(prototype, 'read').mockImplementation(async function (
      this: typeof probe,
      ...args
    ) {
      const result = await originalRead.apply(this, args);
      if (!grew) {
        grew = true;
        await appendFile(path, Buffer.from('MID_READ_GROWTH'));
      }
      return result;
    });

    try {
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: 'view-image-growing',
          providerName: 'view_image',
          input: { path: 'growing.png' },
        }),
      ).rejects.toThrow();
      expect(grew).toBe(true);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('skips generated trees once by name and allows explicit paths and brace globs', async () => {
    const { root, tools, context } = await harness();
    const names = [
      '.git',
      'node_modules',
      'dist',
      'build',
      'out',
      '.next',
      '.venv',
      'venv',
      '__pycache__',
      'target',
      '.turbo',
      'coverage',
      'vendor/bundle',
      '.gradle',
      'Pods',
      'DerivedData',
    ];
    for (const name of [...names, 'src/dist', 'src']) {
      await mkdir(join(root, name), { recursive: true });
      await writeFile(join(root, name, 'a.ts'), 'needle');
    }
    await writeFile(join(root, 'b.js'), 'needle');
    const search = (callId: string, input: Record<string, unknown>) =>
      tools.broker.dispatch({
        ...context,
        callId,
        providerName: 'search_workspace',
        input: { query: '.', mode: 'files', ...input },
      });
    await expect(search('base', { glob: '?.{ts,js}' })).resolves.toMatchObject({
      files: ['b.js', 'src/a.ts'],
      skippedDirectories: names.sort(),
      truncated: false,
    });
    await expect(search('glob', { glob: '**/{dist,build}/?.ts' })).resolves.toMatchObject({
      files: ['build/a.ts', 'dist/a.ts', 'src/dist/a.ts'],
    });
    await expect(search('path', { path: 'vendor/bundle', glob: '**/*.ts' })).resolves.toMatchObject(
      {
        files: ['vendor/bundle/a.ts'],
      },
    );
    await expect(search('root', { glob: '**/b.js' })).resolves.toMatchObject({ files: ['b.js'] });
    await expect(
      search('names', { query: '^SRC/A[.]TS$', regex: true, caseSensitive: false }),
    ).resolves.toMatchObject({ files: ['src/a.ts'] });
  });

  it('matches literal or regex lines, limits context, and withholds denied paths', async () => {
    const { root, tools, context } = await harness({
      mayRead: (path) => !path.endsWith('blocked.txt'),
    });
    for (const name of ['allowed.txt', 'blocked.txt'])
      await writeFile(join(root, name), 'before\r\nNeedle 42\r\nafter\r\nlast');
    const search = (callId: string, input: Record<string, unknown>) =>
      tools.broker.dispatch({
        ...context,
        callId,
        providerName: 'search_workspace',
        input: { query: 'needle', ...input },
      });
    await expect(search('case', {})).resolves.toMatchObject({ matches: [] });
    await expect(search('literal', { caseSensitive: false })).resolves.toMatchObject({
      matches: [{ line: 2 }],
    });
    await expect(
      search('regex', { query: '^needle \\d+$', caseSensitive: false, regex: true, context: 1 }),
    ).resolves.toMatchObject({
      matches: [
        { path: 'allowed.txt', line: 2, text: 'Needle 42', before: ['before'], after: ['after'] },
      ],
    });
    await expect(search('invalid', { query: '[', regex: true })).rejects.toThrow(/regex/u);
    await expect(search('range', { context: 11 })).rejects.toThrow();
    await expect(search('negative', { context: -1 })).rejects.toThrow();
  });

  it('terminates pathological regex work off Main and retains earlier matches', async () => {
    const { root, tools, context } = await harness();
    await writeFile(join(root, 'a.txt'), 'aaa');
    await writeFile(join(root, 'b.txt'), 'a'.repeat(1000) + '!');
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'regex',
        providerName: 'search_workspace',
        input: { query: '^(a+)+$', regex: true },
      }),
    ).resolves.toMatchObject({
      truncated: true,
      reason: expect.stringContaining('regex'),
      matches: [{ path: 'a.txt' }],
    });
  });

  it('honors abort while the regex worker is busy', async () => {
    const controller = new AbortController();
    const { root, tools, context } = await harness({
      mayRead: () => {
        setTimeout(() => controller.abort(new Error('stop search')), 50);
        return true;
      },
    });
    await writeFile(join(root, 'test.txt'), 'a'.repeat(1000) + '!');
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'abort',
        providerName: 'search_workspace',
        signal: controller.signal,
        input: { query: '^(a+)+$', regex: true },
      }),
    ).rejects.toThrow('stop search');
  });

  it('visits up to 20,000 candidates and reports the file limit', async () => {
    const { tools, context } = await harness();
    searchRace.simulatedFiles = 20_001;
    try {
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: 'limits',
          providerName: 'search_workspace',
          input: { mode: 'files', query: 'never-matches' },
        }),
      ).resolves.toMatchObject({
        searchedFiles: 20_000,
        truncated: true,
        reason: '20,000 file limit',
      });
    } finally {
      searchRace.simulatedFiles = 0;
    }
  });

  it('returns partial results on deadline even during traversal', async () => {
    let delayed = false;
    const now = performance.now();
    const clock = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => now + (delayed ? 11_000 : 0));
    try {
      const { root, tools, context } = await harness({
        mayRead: (path) => {
          if (path.endsWith('b.txt')) delayed = true;
          return true;
        },
      });
      await writeFile(join(root, 'a.txt'), 'needle');
      await writeFile(join(root, 'b.txt'), 'needle');
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: 'deadline',
          providerName: 'search_workspace',
          input: { query: 'needle' },
        }),
      ).resolves.toMatchObject({
        truncated: true,
        reason: expect.stringContaining('time budget'),
        matches: [{ path: 'a.txt' }],
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('bounds serialized results including escaped context and skips heavy binary and oversize reads', async () => {
    const { root, tools, context } = await harness();
    await writeFile(join(root, 'a.bin'), Buffer.alloc(100_000));
    await writeFile(join(root, 'b.txt'), Buffer.alloc(4 * 1024 * 1024 + 1, 65));
    await writeFile(join(root, 'c.txt'), ('needle' + '日"'.repeat(800) + '\n').repeat(100));
    const read = vi.spyOn(FileRevisionRegistry.prototype, 'readGuarded');
    try {
      const result = await tools.broker.dispatch({
        ...context,
        callId: 'cap',
        providerName: 'search_workspace',
        input: { query: 'needle', context: 2 },
      });
      expect(result).toMatchObject({
        truncated: true,
        reason: expect.stringContaining('64 KiB'),
        searchedFiles: 1,
      });
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(65536);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
    }
  });

  it('searches bounded UTF-8 files without following symlinks or disclosing secrets', async () => {
    const { root, tools, context } = await harness();
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'one.ts'), 'first\nneedle here\n');
    await writeFile(join(root, 'src', 'two.txt'), 'needle ignored by glob\n');
    await writeFile(
      join(root, 'src', 'secret.ts'),
      'API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456\nneedle\n',
    );
    if (process.platform !== 'win32') await symlink('/tmp', join(root, 'src', 'outside'));

    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-search',
        providerName: 'search_workspace',
        input: { path: 'src', query: 'needle', glob: '**/*.ts', maxResults: 20 },
      }),
    ).resolves.toMatchObject({
      path: 'src',
      matches: [{ path: 'src/one.ts', line: 2, text: 'needle here' }],
      withheldFiles: 1,
    });
  });

  it('searches file paths without reading file contents', async () => {
    const { root, tools, context } = await harness();
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'managed-harness.ts'), Buffer.from([0xff, 0xfe]));
    await writeFile(join(root, 'src', 'other.ts'), 'text');
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'file-search',
        providerName: 'search_workspace',
        input: { mode: 'files', query: 'harness', glob: '**/*.ts' },
      }),
    ).resolves.toMatchObject({
      files: ['src/managed-harness.ts'],
      matches: [],
      withheldFiles: 0,
    });
  });

  it('rejects traversal, symlink targets, and multiply-linked files', async () => {
    const { root, tools, context } = await harness();
    const outside = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-outside-'));
    roots.push(outside);
    await writeFile(join(outside, 'secret.txt'), 'outside\n');
    await link(join(outside, 'secret.txt'), join(root, 'hardlink.txt'));
    if (process.platform !== 'win32')
      await symlink(join(outside, 'secret.txt'), join(root, 'symlink.txt'));

    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-traversal',
        providerName: 'read_file',
        input: { path: '../secret.txt' },
      }),
    ).rejects.toThrow();
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-hardlink',
        providerName: 'read_file',
        input: { path: 'hardlink.txt' },
      }),
    ).rejects.toMatchObject({ code: 'HARDLINK_READ_DENIED' });
    if (process.platform !== 'win32')
      await expect(
        tools.broker.dispatch({
          ...context,
          callId: 'call-symlink',
          providerName: 'read_file',
          input: { path: 'symlink.txt' },
        }),
      ).rejects.toThrow();
  });

  it('binds secret-bearing content to disclosure facts and returns only the redacted result', async () => {
    const { root, tools, context } = await harness();
    await writeFile(join(root, 'notes.txt'), 'password=hunter2\n');

    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-secret',
        providerName: 'read_file',
        input: { path: 'notes.txt' },
      }),
    ).resolves.toMatchObject({ content: 'password=[REDACTED]\n' });
  });

  it('preserves document identifiers through read_file without requesting extra disclosure', async () => {
    const { root, tools, context, disclosureFacts } = await harness();
    const content =
      'See https://github.com/Robbits-CO-LTD/sprint-coder/actions/workflows/ci.yml\n' +
      'The identifier `quickBrownFoxJumpsOverLazyDog` is documented here.\n';
    await writeFile(join(root, 'README.md'), content);
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'ordinary-document',
        providerName: 'read_file',
        input: { path: 'README.md' },
      }),
    ).resolves.toMatchObject({ content });
    expect(disclosureFacts).toEqual([undefined]);

    const secret = '8Jv2mQp7Zx4Lk9Wd6Tn3Rs5Yc1Ua0BfH';
    await writeFile(join(root, 'secret-notes.md'), `${content}\n\`${secret}\``);
    const result = await tools.broker.dispatch({
      ...context,
      callId: 'secret-document',
      providerName: 'read_file',
      input: { path: 'secret-notes.md' },
    });
    expect(result).toMatchObject({ content: expect.stringContaining('[REDACTED_HIGH_ENTROPY]') });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(disclosureFacts.at(-1)).toMatchObject({
      providerId: 'ollama',
      classification: 'sensitive',
      classifierVersion: 'provider-disclosure-v7',
      canonicalPath: expect.stringContaining('secret-notes.md'),
      sourceDigest: expect.any(String),
      disclosedDigest: expect.any(String),
    });
  });

  it('rejects document contents changed after disclosure preparation', async () => {
    const { root, tools, context } = await harness({
      beforeExecute: (path) => {
        writeFileSync(join(path, 'README.md'), 'password=hunter2\n');
        return true;
      },
    });
    await writeFile(join(root, 'README.md'), 'The identifier `quickBrownFoxJumpsOverLazyDog`.\n');
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'changed-document',
        providerName: 'read_file',
        input: { path: 'README.md' },
      }),
      // The existing path guard detects this mutation before the disclosure comparison can run.
    ).rejects.toMatchObject({ code: 'IDENTITY_CHANGED' });
  });

  it('presents only a bounded redacted disclosure preview to the authorizer', async () => {
    const root = await classifiablePathFixtureRoot('.sprint-coder-provider-disclosure-');
    await writeFile(join(root, '.env'), 'DATABASE_URL=postgres://alice:hunter2@example.com/db\n');
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: root, label: 'Workspace', role: 'primary', status: 'available' },
      ],
      digest: 'd'.repeat(64),
    };
    let facts: ReturnType<typeof providerDisclosureAuthorizationFacts>;
    let permissionFacts: ReturnType<typeof approvalFactsForTool> | undefined;
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: (request) => {
        const { input } = request;
        facts = providerDisclosureAuthorizationFacts(input);
        permissionFacts = approvalFactsForTool(request, 'workspace.read');
        return { decision: 'deny', reason: 'user_denied' };
      },
    });
    const context = {
      taskId: 'task-disclosure',
      turnId: 'turn-disclosure',
      workspaceId: workspace.digest,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'openai');

    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-denied-disclosure',
        providerName: 'read_file',
        input: { path: '.env' },
      }),
    ).rejects.toThrow(/authorization deny/u);
    expect(facts).toMatchObject({
      classification: 'sensitive',
      reasons: expect.arrayContaining(['credential-prone-filename', 'uri-userinfo']),
    });
    expect(facts?.preview).not.toContain('hunter2');
    expect(permissionFacts).toMatchObject({
      resource: {
        kind: 'provider-disclosure',
        sourceDigest: facts?.sourceDigest,
        disclosedDigest: facts?.disclosedDigest,
        // `.env` is a credential path: the disclosure resource must carry that classification so
        // the immutable protected-path deny still applies on this lane.
        pathClassification: 'credential',
      },
      resourceSet: { kind: 'provider-disclosure-exact' },
    });
  });

  it('classifies the disclosure of an ordinary Workspace file as a Workspace path', async () => {
    const root = await classifiablePathFixtureRoot('.sprint-coder-disclosure-workspace-');
    await writeFile(join(root, 'notes.txt'), 'password=hunter2\n');
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: root, label: 'Workspace', role: 'primary', status: 'available' },
      ],
      digest: 'e'.repeat(64),
    };
    let permissionFacts: ReturnType<typeof approvalFactsForTool> | undefined;
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: (request) => {
        permissionFacts = approvalFactsForTool(request, 'workspace.read');
        return { decision: 'deny', reason: 'user_denied' };
      },
    });
    const context = {
      taskId: 'task-disclosure-workspace',
      turnId: 'turn-disclosure-workspace',
      workspaceId: workspace.digest,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'openai');

    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-workspace-disclosure',
        providerName: 'read_file',
        input: { path: 'notes.txt' },
      }),
    ).rejects.toThrow(/authorization deny/u);
    expect(permissionFacts).toMatchObject({
      resource: {
        kind: 'provider-disclosure',
        classification: 'sensitive',
        pathClassification: 'workspace',
      },
    });
  });

  it('classifies a sealed Team Worker disclosure by its isolation-relative path', async () => {
    const root = await classifiablePathFixtureRoot('.sprint-coder-disclosure-sealed-');
    // A managed Worker Workspace lives under the app's own private directory, so without the
    // sealed-isolation authority every file in it would classify as app-private and be denied.
    // The `AppData` segment is the fixture's own on every platform, so the sealed and unsealed
    // answers come from this path rather than from where the platform happens to put temp files.
    const sealedRoot = join(root, 'AppData', 'team-worker');
    await mkdir(sealedRoot, { recursive: true });
    await writeFile(join(sealedRoot, 'notes.txt'), 'password=hunter2\n');
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        {
          rootId: 'root-a',
          path: sealedRoot,
          label: 'Worker',
          role: 'primary',
          status: 'available',
        },
      ],
      digest: 'f'.repeat(64),
    };
    let sealedFacts: ReturnType<typeof approvalFactsForTool> | undefined;
    let unsealedFacts: ReturnType<typeof approvalFactsForTool> | undefined;
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: (request) => {
        sealedFacts = approvalFactsForTool(request, 'workspace.read', 'sealed-team-isolation');
        unsealedFacts = approvalFactsForTool(request, 'workspace.read');
        return { decision: 'deny', reason: 'user_denied' };
      },
    });
    const context = {
      taskId: 'task-disclosure-sealed',
      turnId: 'turn-disclosure-sealed',
      workspaceId: workspace.digest,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'openai');

    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-sealed-disclosure',
        providerName: 'read_file',
        input: { path: 'notes.txt' },
      }),
    ).rejects.toThrow(/authorization deny/u);
    expect(sealedFacts).toMatchObject({
      resource: { kind: 'provider-disclosure', pathClassification: 'workspace' },
    });
    expect(unsealedFacts).toMatchObject({
      resource: { kind: 'provider-disclosure', pathClassification: 'app-private' },
    });
  });

  it('rejects a file identity substituted while authorization is pending', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-substitution-'));
    roots.push(root);
    await writeFile(join(root, 'target.txt'), 'safe\n');
    await writeFile(join(root, 'replacement.txt'), 'password=hunter2\n');
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: root, label: 'Workspace', role: 'primary', status: 'available' },
      ],
      digest: 'c'.repeat(64),
    };
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: async () => {
        await rename(join(root, 'target.txt'), join(root, 'old.txt'));
        await rename(join(root, 'replacement.txt'), join(root, 'target.txt'));
        return { decision: 'allow', reason: 'test', beforeExecute: () => true };
      },
    });
    const context = {
      taskId: 'task-3',
      turnId: 'turn-3',
      workspaceId: workspace.digest,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'ollama');

    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-substitution',
        providerName: 'read_file',
        input: { path: 'target.txt' },
      }),
    ).rejects.toThrow(/identity changed/i);
  });

  it('carries distinct read/write guards through apply_patch and reaches Edit Saga', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-patch-'));
    roots.push(root);
    await writeFile(join(root, 'bot.py'), 'before\n');
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: root, label: 'Workspace', role: 'primary', status: 'available' },
      ],
      digest: 'e'.repeat(64),
    };
    let applied = false;
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: ({ input }) => {
        expect(workspaceToolAuthorizationGuard(input, 'read')?.operation).toBe('read');
        expect(workspaceToolAuthorizationGuard(input, 'write')?.operation).toBe('write');
        return { decision: 'allow', reason: 'test', beforeExecute: () => true };
      },
      workspaceEdit: {
        turnWorkspaceSetFor: () => workspace,
        turnRootMutationBindingsFor: () => new Map(),
        revisions: new FileRevisionRegistry(),
        apply: async () => {
          applied = true;
          return { id: 'saga-1', state: 'committed' } as never;
        },
        policyEpochFor: () => 1,
      },
    });
    const context = {
      taskId: 'task-4',
      turnId: 'turn-4',
      workspaceId: workspace.digest,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'ollama');
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'call-patch',
        providerName: 'apply_patch',
        input: {
          rootId: 'workspace',
          path: 'bot.py',
          edits: [{ oldText: 'before', newText: 'after' }],
        },
      }),
    ).resolves.toMatchObject({ state: 'committed', kind: 'update' });
    expect(applied).toBe(true);
  });

  it('executes a Worker mutation against its call-bound isolated Workspace', async () => {
    const parentRoot = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-parent-'));
    const workerRoot = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-worker-'));
    roots.push(parentRoot, workerRoot);
    const makeWorkspace = (path: string, digest: string): EffectiveWorkspaceSet => ({
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [{ rootId: 'root-a', path, label: 'Workspace', role: 'primary', status: 'available' }],
      digest,
    });
    const parent = makeWorkspace(parentRoot, '1'.repeat(64));
    const worker = makeWorkspace(workerRoot, '2'.repeat(64));
    const binding = await workspaceMutationBinding(workerRoot);
    const applied: unknown[] = [];
    const tools = new ProviderWorkspaceTools({
      workspaceFor: (_taskId, _turnId, callId) => (callId === 'worker-create' ? worker : parent),
      rootIdentityFor: () => undefined,
      mutationBindingFor: (_turnId, _rootId, callId) =>
        callId === 'worker-create' ? binding : undefined,
      policyEpochFor: () => 1,
      authorizer: () => ({ decision: 'allow', reason: 'test', beforeExecute: () => true }),
      workspaceEdit: {
        turnWorkspaceSetFor: () => parent,
        turnRootMutationBindingsFor: () => new Map(),
        revisions: new FileRevisionRegistry(),
        apply: async (request) => {
          applied.push(request);
          return { id: 'worker-saga', state: 'committed' } as never;
        },
        policyEpochFor: () => 1,
      },
    });
    const context = {
      taskId: 'task-worker',
      turnId: 'turn-parent',
      workspaceId: parent.digest,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'codex');
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'worker-create',
        providerName: 'create_file',
        input: { path: 'worker-only.txt', content: 'isolated\n' },
      }),
    ).resolves.toMatchObject({ state: 'committed', kind: 'add' });
    expect(applied[0]).toMatchObject({
      mutationBinding: {
        workspaceKey: binding.workspaceKey,
        rootIdentityDigest: binding.rootIdentityDigest,
      },
      plan: {
        operations: [
          expect.objectContaining({
            canonicalPath: join(binding.canonicalPath, 'worker-only.txt'),
          }),
        ],
      },
    });
  });

  it('dispatches a revision-bound multi-file apply_patch batch through one Saga', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sprint-coder-provider-batch-'));
    roots.push(root);
    await writeFile(join(root, 'one.txt'), 'prefix\n'.repeat(40000) + 'before\n');
    const workspace: EffectiveWorkspaceSet = {
      source: 'task',
      projectId: null,
      primaryRootId: 'root-a',
      roots: [
        { rootId: 'root-a', path: root, label: 'Workspace', role: 'primary', status: 'available' },
      ],
      digest: 'f'.repeat(64),
    };
    const revisions = new FileRevisionRegistry();
    const applied: unknown[] = [];
    let readAuthorizationFacts: ReturnType<typeof approvalFactsForTool> | undefined;
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => workspace,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer: (request) => {
        const { input } = request;
        if (request.entry.providerName === 'apply_patch') {
          expect(workspaceToolAuthorizationGuards(input, 'write')).toHaveLength(2);
          expect(workspaceToolAuthorizationGuards(input, 'read')).toHaveLength(2);
          readAuthorizationFacts = approvalFactsForTool(request, 'workspace.read');
        }
        return { decision: 'allow', reason: 'test', beforeExecute: () => true };
      },
      workspaceEdit: {
        turnWorkspaceSetFor: () => workspace,
        turnRootMutationBindingsFor: () => new Map(),
        revisions,
        apply: async (request) => {
          applied.push(request);
          return { id: 'batch-saga', state: 'committed' } as never;
        },
        policyEpochFor: () => 1,
      },
    });
    const context = {
      taskId: 'task-batch',
      turnId: 'turn-batch',
      workspaceId: workspace.digest,
      policyEpoch: 1,
    } as const;
    tools.startTurn(context, 'ollama');
    const read = (await tools.broker.dispatch({
      ...context,
      callId: 'batch-read',
      providerName: 'read_file',
      input: { path: 'one.txt' },
    })) as { revision: { version: 1; tokenId: string } };
    expect(read).toMatchObject({ truncated: true });
    await expect(
      tools.broker.dispatch({
        ...context,
        callId: 'batch-patch',
        providerName: 'apply_patch',
        input: {
          operations: [
            {
              kind: 'update',
              path: 'one.txt',
              revision: read.revision,
              edits: [{ oldText: 'before', newText: 'after' }],
            },
            { kind: 'add', path: 'two.txt', content: 'new\n' },
          ],
        },
      }),
    ).resolves.toMatchObject({ state: 'committed', operations: 2 });
    expect(applied).toHaveLength(1);
    expect(readAuthorizationFacts).toMatchObject({
      resource: { kind: 'workspace-path' },
      operation: 'read',
    });
  });
});
