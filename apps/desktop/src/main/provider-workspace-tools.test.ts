import { createHash } from 'node:crypto';
import type * as FsPromises from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import {
  appendFile,
  link,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  SKILL_DRAFT_CREATE_INPUT_JSON_SCHEMA,
  type EffectiveWorkspaceSet,
} from '@sprint-coder/contracts';
import {
  PROJECT_MEMORY_TOOL,
  PROVIDER_WORKSPACE_GUIDANCE,
  SKILL_DRAFT_TOOL,
  providerWorkspaceGuidance,
  providerTurnToolGuidance,
  ProviderWorkspaceTools,
  projectMemoryAuthorizationFacts,
  projectReferenceAuthorizationFacts,
  providerDisclosureAuthorizationFacts,
  providerToolsFromSnapshot,
  workspaceToolAuthorizationGuard,
  workspaceToolAuthorizationGuards,
} from './provider-workspace-tools';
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
  const auxiliaryOnly = guidance([], true, ['skill_draft_create']);
  expect(auxiliaryOnly).toContain('ファイル操作とコマンドは使えません');
  expect(auxiliaryOnly).toContain('下書きは、利用できる skill_draft_create で作成できます');
  expect(auxiliaryOnly).not.toContain('モデルはツール呼び出しに対応していません');
});
const searchRace = vi.hoisted(() => ({ beforeReaddir: null as (() => void) | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof FsPromises>();
  return {
    ...original,
    readdir: async (...args: Parameters<typeof original.readdir>) => {
      const callback = searchRace.beforeReaddir;
      searchRace.beforeReaddir = null;
      callback?.();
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

describe('Skill Draft Provider tool contract', () => {
  it('publishes the shared required input schema', () => {
    expect(SKILL_DRAFT_TOOL.inputSchema).toEqual(SKILL_DRAFT_CREATE_INPUT_JSON_SCHEMA);
    expect(SKILL_DRAFT_TOOL.inputSchema).toMatchObject({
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
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      externalReadFilter: () => (path) => !denyAll && !path.endsWith('denied.txt'),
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

describe('read-only Project reference folders', () => {
  async function referenceHarness() {
    const root = await classifiablePathFixtureRoot('sprint-coder-reference-');
    const binding = await workspaceMutationBinding(root);
    const context = {
      taskId: 'task-reference',
      turnId: 'turn-reference',
      workspaceId: null,
      policyEpoch: 1,
    };
    const referenceId = 'authorized-reference';
    const folder = { id: referenceId, label: 'Reference notes' };
    let current: { path: string; identityDigest: string } | null = {
      path: binding.canonicalPath,
      identityDigest: binding.rootIdentityDigest,
    };
    const beforeExecute = vi.fn(() => true);
    const authorizer = vi.fn<ConstructorParameters<typeof ProviderWorkspaceTools>[0]['authorizer']>(
      (request) => ({
        decision: 'allow',
        reason: 'synthetic-reference-approval',
        ...(request.entry.requiredCapabilities.length === 0 ? {} : { beforeExecute }),
      }),
    );
    const tools = new ProviderWorkspaceTools({
      workspaceFor: () => null,
      rootIdentityFor: () => undefined,
      policyEpochFor: () => 1,
      authorizer,
      referenceFolderRoot: (_context, id) => (id === referenceId ? current : null),
      referenceReadFilter: () => (path) => !path.endsWith('denied.md'),
    });
    const dispatch = (providerName: string, input: unknown, callId: string) =>
      tools.broker.dispatch({
        taskId: context.taskId,
        turnId: context.turnId,
        providerName,
        input,
        callId,
      });
    return {
      root,
      context,
      referenceId,
      folder,
      tools,
      authorizer,
      beforeExecute,
      dispatch,
      revoke: () => {
        current = null;
      },
    };
  }

  it.each(['codex', 'claude', 'grok', 'ollama'])(
    'offers reference metadata and read-only authority without a Workspace for %s',
    async (runtime) => {
      const { root, context, referenceId, folder, tools, authorizer, dispatch } =
        await referenceHarness();
      try {
        await writeFile(join(root, 'notes.md'), 'Build starts on Monday.');
        const snapshot = tools.startTurn(context, runtime, { referenceFolders: [folder] });
        const names = providerToolsFromSnapshot(snapshot).map(({ name }) => name);
        expect(names).toContain('list_reference_folders');
        expect(names).not.toContain('list_reference_directory');
        expect(names).toContain('read_reference_file');
        expect(names).not.toContain('read_file');
        expect(names).not.toContain('create_file');
        expect(names).not.toContain('exec_command');
        await expect(dispatch('list_reference_folders', {}, 'folders')).resolves.toEqual({
          folders: [folder],
        });
        expect(authorizer.mock.calls[0]![0].entry.requiredCapabilities).toEqual([]);
        await expect(
          dispatch('read_reference_file', { referenceId, path: 'notes.md' }, 'notes'),
        ).resolves.toEqual({
          referenceId,
          path: 'notes.md',
          encoding: 'utf-8',
          content: 'Build starts on Monday.',
          truncated: false,
        });
        const readAuthorization = authorizer.mock.calls[1]![0];
        expect(readAuthorization.entry.requiredCapabilities).toEqual(['filesystem.external.read']);
        expect(approvalFactsForTool(readAuthorization, 'filesystem.external.read')).toMatchObject({
          operation: 'read',
          resource: { kind: 'external-path', classification: 'external' },
          resourceSet: { kind: 'path-exact' },
        });
        expect(readAuthorization.input).toEqual({ referenceId, path: 'notes.md' });
        expect(projectReferenceAuthorizationFacts(readAuthorization.input)).toMatchObject({
          kind: 'read',
          referenceId,
          relativePath: 'notes.md',
          guard: { rootId: referenceId, operation: 'read' },
        });
        expect(
          projectReferenceAuthorizationFacts({ referenceId, path: 'notes.md' }),
        ).toBeUndefined();
        expect(workspaceToolAuthorizationGuard(readAuthorization.input)).toBeUndefined();
      } finally {
        await tools.dispose();
      }
    },
  );

  it('refuses unsealed IDs, traversals, sensitive text, hard links and directory links', async () => {
    const { root, context, referenceId, folder, tools, authorizer, dispatch } =
      await referenceHarness();
    const outside = await classifiablePathFixtureRoot('sprint-coder-reference-outside-');
    try {
      await writeFile(join(root, '.env'), 'SECRET=hidden');
      await writeFile(join(root, 'denied.md'), 'Hidden by Project settings.');
      await writeFile(join(root, 'sensitive.md'), 'password: synthetic-example-password');
      await writeFile(join(outside, 'outside.md'), 'Unregistered file.');
      await link(join(outside, 'outside.md'), join(root, 'hard-link.md'));
      await symlink(outside, join(root, 'shortcut'), 'junction');
      tools.startTurn(context, 'codex', { referenceFolders: [folder] });
      const attempts = [
        [{ referenceId: 'unknown', path: 'outside.md' }, /Reference folder is unavailable/],
        [{ referenceId, path: join(outside, 'outside.md') }, /relative path/],
        [{ referenceId, path: '..\\outside.md' }, /relative path/],
        [{ referenceId, path: '.' }, /relative path/],
        [{ referenceId, path: 'notes\u0085.md' }, /relative path/],
        [{ referenceId, path: 'notes.md:private' }, /relative path/],
        [{ referenceId, path: 'shortcut/outside.md' }, /outside|contain|escape/i],
        [{ referenceId, path: 'hard-link.md' }, /single-link regular file/],
        [{ referenceId, path: '.env' }, /protected/],
        [{ referenceId, path: 'denied.md' }, /Project settings/],
        [{ referenceId, path: 'sensitive.md' }, /Sensitive or uncertain/],
      ] as const;
      for (const [index, [input, reason]] of attempts.entries())
        await expect(dispatch('read_reference_file', input, `rejected-${index}`)).rejects.toThrow(
          reason,
        );
      expect(authorizer).not.toHaveBeenCalled();
    } finally {
      await tools.dispose();
    }
  });

  it('rechecks live removal after a read is authorized and omits revoked reference grants', async () => {
    const { root, context, referenceId, folder, tools, beforeExecute, dispatch, revoke } =
      await referenceHarness();
    try {
      await writeFile(join(root, 'notes.md'), 'Build starts on Monday.');
      tools.startTurn(context, 'codex', { referenceFolders: [folder] });
      beforeExecute.mockImplementationOnce(() => {
        revoke();
        return true;
      });
      await expect(
        dispatch('read_reference_file', { referenceId, path: 'notes.md' }, 'revoked-read'),
      ).rejects.toThrow('Reference access expired');
      await expect(dispatch('list_reference_folders', {}, 'revoked-folders')).resolves.toEqual({
        folders: [],
      });
    } finally {
      await tools.dispose();
    }
    expect(beforeExecute).toHaveBeenCalledTimes(1);
  });

  it('offers only metadata for an empty list and no reference tools without a Project snapshot', async () => {
    const { context, tools, dispatch } = await referenceHarness();
    try {
      const toolsFor = (options?: Parameters<typeof tools.startTurn>[2]) =>
        providerToolsFromSnapshot(tools.startTurn(context, 'codex', options))
          .map(({ name }) => name)
          .filter((name) => name.includes('reference'));
      expect(toolsFor()).toEqual([]);
      tools.finishTurn(context.taskId, context.turnId);
      expect(toolsFor({ referenceFolders: [] })).toEqual(['list_reference_folders']);
      await expect(dispatch('list_reference_folders', {}, 'empty')).resolves.toEqual({
        folders: [],
      });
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
            enum: ['add_reference_folder', 'install_skill_draft', 'check_github_login'],
          },
          draftId: { type: 'string', minLength: 1, maxLength: 128 },
        },
        required: ['action'],
        additionalProperties: false,
      });
      for (const action of ['add_reference_folder', 'check_github_login']) {
        await expect(
          tools.broker.dispatch({
            ...call,
            callId: `invalid-${action}`,
            input: { action, draftId: 'unrelated-qa-draft' },
          }),
        ).rejects.toMatchObject({
          name: 'ToolInputSchemaMismatchError',
          hint: expect.stringContaining('Only install_skill_draft accepts draftId'),
        });
      }
      expect(propose).not.toHaveBeenCalled();
      await expect(tools.broker.dispatch(call)).resolves.toEqual({ outcome: 'declined' });
      expect(propose).toHaveBeenCalledTimes(1);
      await expect(
        tools.broker.dispatch({
          ...call,
          callId: 'select-folder',
          input: { action: 'add_reference_folder' },
        }),
      ).resolves.toEqual({ outcome: 'declined' });
      await expect(
        tools.broker.dispatch({
          ...call,
          callId: 'install-reviewed-draft',
          input: { action: 'install_skill_draft', draftId: 'reviewed-qa-draft' },
        }),
      ).resolves.toEqual({ outcome: 'declined' });
    } finally {
      await tools.dispose();
    }
  },
);

async function harness(
  options: {
    beforeExecute?: (root: string) => boolean;
    project?: boolean;
    mayRead?: (path: string) => boolean;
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
  const tools = new ProviderWorkspaceTools({
    workspaceFor: () => workspace,
    ...(options.mayRead === undefined ? {} : { workspaceReadFilter: () => options.mayRead! }),
    rootIdentityFor: () => (options.project ? rootIdentity : undefined),
    policyEpochFor: () => 1,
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
  return { root, tools, context, snapshot, authorizationGuards, disclosureFacts };
}

describe('Provider workspace read tools', () => {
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
        createSkillDraft: vi.fn(),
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
        createSkillDraft: async () => ({ draft: true }),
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
    expect(snapshot.entries.map(({ providerName }) => providerName)).not.toContain(
      'skill_draft_create',
    );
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
      name: 'skill_draft_create',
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
          createSkillDraft: effect,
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
        skillDrafts: true,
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

  it('gives Project memory and Skill Drafts their own capabilities and leaves request_user_input alone', () => {
    // Issue #546: neither is an external.open any more, so no external.open rule or grant reaches them.
    expect(PROJECT_MEMORY_TOOL.requiredCapabilities).toEqual(['project.memory.write']);
    expect(SKILL_DRAFT_TOOL.requiredCapabilities).toEqual(['skill.draft.write']);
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
        createSkillDraft: async () => ({ draft: true }),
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
        createSkillDraft: async () => ({ draft: true }),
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
      'update_plan',
      'view_image',
    ]);
    expect(Object.isFrozen(snapshot)).toBe(true);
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

  it('states the high-impact and honesty constraints in the Provider system guidance', () => {
    expect(PROVIDER_WORKSPACE_GUIDANCE).toMatch(/Never delete or\s+overwrite data/);
    expect(PROVIDER_WORKSPACE_GUIDANCE).toMatch(/send data over a network/);
    expect(PROVIDER_WORKSPACE_GUIDANCE).toMatch(/report that accurately/);
  });

  it('tells Provider API models to use Windows command semantics on Windows', () => {
    const guidance = providerWorkspaceGuidance('win32');
    expect(guidance).toContain('The host OS is Windows');
    expect(guidance).toContain('Never\nguess /bin/bash');
    expect(guidance).toContain('never pass Unix flags such as -e');
    expect(guidance).toContain('cmd.exe echo writes CRLF');
    expect(guidance).toContain('absolute node.exe with -e and node:fs');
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
      classifierVersion: 'provider-disclosure-v6',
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
    await writeFile(join(root, 'one.txt'), 'before\n');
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
