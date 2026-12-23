import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FileRevisionRegistry } from './file-revision';
import { toolValueMatchesSchema } from '@sprint-coder/domain';
import {
  executeWorkspacePatch,
  executeWorkspacePatchBatch,
  executeWorkspaceCreateFile,
  handoffOperationId,
  type HandoffCreateCall,
  executeWorkspaceCreateDirectory,
  WorkspacePatchRejection,
  WORKSPACE_PATCH_TOOL,
  type WorkspacePatchDeps,
} from './workspace-patch-tool';
import {
  EditEffectRefusedError,
  EditSagaExecutor,
  InMemoryEditSagaStore,
  type EditSagaApplyRequest,
  type EditSagaSnapshot,
  type EditSagaStep,
} from './edit-saga';
import { createEditArtifactReference } from './edit-artifact-store';
import { createPathGuard, workspaceMutationBinding } from './path-guard';
import * as classifier from './provider-disclosure-classifier';

vi.mock('./provider-disclosure-classifier', async (importOriginal) => {
  const actual = await importOriginal<typeof classifier>();
  return { ...actual, assessProviderDisclosure: vi.fn(actual.assessProviderDisclosure) };
});

const roots: string[] = [];
const context = { taskId: 'task-1', turnId: 'turn-1' } as const;

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const SOURCE = ['function alpha(input) {', '  return input + 1;', '}', ''].join('\n');

// Exercise the real journal and commit checks with synthetic I/O and an in-memory lease.
function commitAdd(request: EditSagaApplyRequest) {
  function observe({ operation }: EditSagaStep) {
    if (!operation.postArtifact) throw new Error('Missing add post-image');
    const { contentHash, size } = operation.postArtifact;
    return {
      source: { state: 'present', revision: { identityDigest: 'a'.repeat(64), contentHash, size } },
      destination: { state: 'absent' },
    } as const;
  }
  return new EditSagaExecutor(
    new InMemoryEditSagaStore(),
    {
      apply: async (step) => observe(step),
      observe: async (step) => ({ state: 'post', observation: observe(step) }),
      restore: async () => {
        throw new Error('Unexpected restore');
      },
    },
    {
      put: async ({ owner, bytes }) => createEditArtifactReference(owner, bytes),
      read: async () => {
        throw new Error('Unexpected artifact read');
      },
      release: async () => undefined,
    },
    undefined,
    {
      acquire: async (saga) => saga.id,
      current: (lease) => lease,
      assertCurrent: async (lease, saga) => {
        expect(lease).toBe(saga.id);
      },
      release: async () => undefined,
      stop: async () => undefined,
    },
  ).apply(request);
}

// Windows refuses to rename a directory while any process holds a handle inside it without
// FILE_SHARE_DELETE. An on-access scanner briefly opening the file harness() just wrote does
// exactly that, from outside this process, and the rename fails with EPERM before the code under
// test runs. Only those transient sharing errors are retried, and only a bounded number of times;
// any other failure, or one that persists, still fails the test.
async function renameDirectoryAway(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (process.platform !== 'win32' || !transient || attempt >= 10) throw error;
      await delay(20 * attempt);
    }
  }
}

async function harness(content = SOURCE) {
  // A project root is stored canonical; macOS's tmpdir is a symlink into /private.
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'sprint-coder-patch-tool-')));
  roots.push(workspace);
  await mkdir(join(workspace, 'src'));
  await writeFile(join(workspace, 'src', 'a.txt'), content);
  const identity = await workspaceMutationBinding(workspace);
  const patchWriteGuard = await createPathGuard({
    rootId: 'root-a',
    workspacePath: workspace,
    expectedRootIdentityDigest: identity.rootIdentityDigest,
    targetPath: 'src/a.txt',
    operation: 'write',
  });
  const patchReadGuard = await createPathGuard({
    rootId: 'root-a',
    workspacePath: workspace,
    expectedRootIdentityDigest: identity.rootIdentityDigest,
    targetPath: 'src/a.txt',
    operation: 'read',
  });
  const createGuard = await createPathGuard({
    rootId: 'root-a',
    workspacePath: workspace,
    expectedRootIdentityDigest: identity.rootIdentityDigest,
    targetPath: 'src/new.txt',
    operation: 'write',
  });
  const createDirectoryGuard = await createPathGuard({
    rootId: 'root-a',
    workspacePath: workspace,
    expectedRootIdentityDigest: identity.rootIdentityDigest,
    targetPath: 'src/new-directory',
    operation: 'write',
  });
  const applied: EditSagaApplyRequest[] = [];
  const deps: WorkspacePatchDeps = {
    turnWorkspaceSetFor: () => ({
      source: 'project',
      projectId: 'project-1',
      primaryRootId: 'root-a',
      roots: [
        {
          rootId: 'root-a',
          path: workspace,
          label: 'a',
          role: 'primary',
          status: 'available',
        },
      ],
      digest: 'a'.repeat(64),
    }),
    turnRootMutationBindingsFor: () => new Map([['root-a', identity]]),
    revisions: new FileRevisionRegistry(),
    policyEpochFor: () => 1,
    apply: async (request) => {
      applied.push(request);
      return { id: request.id, state: 'committed' } as unknown as EditSagaSnapshot;
    },
  };
  return {
    workspace,
    identity,
    deps,
    applied,
    patchWriteGuard,
    patchReadGuard,
    createGuard,
    createDirectoryGuard,
  };
}

describe('the agent edit tool', () => {
  it('rejects colliding new names before starting any Edit Saga', async ({ skip }) => {
    const { workspace, identity, deps, applied, createGuard } = await harness();
    if (!(await stat(join(workspace, 'src/A.txt')).catch(() => null)))
      return skip('The fixture filesystem is case-sensitive');
    const alternateGuard = await createPathGuard({
      rootId: 'root-a',
      workspacePath: workspace,
      expectedRootIdentityDigest: identity.rootIdentityDigest,
      targetPath: 'src/New.txt',
      operation: 'write',
    });
    await expect(
      executeWorkspacePatchBatch(
        {
          operations: [
            { kind: 'add', path: 'src/new.txt', content: 'first' },
            { kind: 'add', path: 'src/New.txt', content: 'second' },
          ],
        },
        context,
        deps,
        [createGuard, alternateGuard],
      ),
    ).rejects.toMatchObject({ code: 'PATH_COLLISION' });
    expect(applied).toEqual([]);
    await expect(stat(join(workspace, 'src/new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(workspace, 'src/a.txt'), 'utf8')).toBe(SOURCE);
  });

  it('rejects case-alias batches before starting any Edit Saga', async ({ skip }) => {
    const { workspace, identity, deps, applied, patchWriteGuard, patchReadGuard } = await harness();
    if (!(await stat(join(workspace, 'src/A.txt')).catch(() => null)))
      return skip('The fixture filesystem is case-sensitive');
    const alternateGuard = await createPathGuard({
      rootId: 'root-a',
      workspacePath: workspace,
      expectedRootIdentityDigest: identity.rootIdentityDigest,
      targetPath: 'src/A.txt',
      operation: 'write',
    });
    const original = await deps.revisions.readGuarded({
      owner: context,
      guard: patchReadGuard,
      policyEpoch: 1,
    });
    const alternate = await deps.revisions.readGuarded({
      owner: context,
      guard: await createPathGuard({
        rootId: 'root-a',
        workspacePath: workspace,
        expectedRootIdentityDigest: identity.rootIdentityDigest,
        targetPath: 'src/A.txt',
        operation: 'read',
      }),
      policyEpoch: 1,
    });
    await expect(
      executeWorkspacePatchBatch(
        {
          operations: [
            {
              kind: 'update',
              path: 'src/a.txt',
              revision: original.reference,
              edits: [{ oldText: 'input + 1', newText: 'input + 2' }],
            },
            {
              kind: 'update',
              path: 'src/A.txt',
              revision: alternate.reference,
              edits: [{ oldText: 'input + 1', newText: 'input + 3' }],
            },
          ],
        },
        context,
        deps,
        [patchWriteGuard, alternateGuard],
      ),
    ).rejects.toMatchObject({ code: 'PATH_COLLISION' });
    expect(applied).toEqual([]);
    expect(await readFile(join(workspace, 'src/a.txt'), 'utf8')).toBe(SOURCE);
  });

  it('declares both capabilities used by its read-before-write behavior', () => {
    expect(WORKSPACE_PATCH_TOOL.kind).toBe('fileWrite');
    expect(WORKSPACE_PATCH_TOOL.sideEffect).toBe('write');
    expect(WORKSPACE_PATCH_TOOL.risk).toBe('high');
    expect(WORKSPACE_PATCH_TOOL.requiredCapabilities).toEqual([
      'workspace.read',
      'workspace.write',
    ]);
    expect(WORKSPACE_PATCH_TOOL.workspaceBinding.kind).toBe('any');
  });

  it('publishes the same non-empty edit constraint that execution enforces', () => {
    const schema = WORKSPACE_PATCH_TOOL.inputSchema as {
      properties: { edits: { minItems?: number } };
    };
    expect(schema.properties.edits.minItems).toBe(1);
  });

  it.each(['update', 'delete', 'rename'])(
    'requires a read revision in the published schema for a batch %s',
    (kind) => {
      const operation = {
        kind,
        path: 'src/a.txt',
        ...(kind === 'update' ? { edits: [{ oldText: 'before', newText: 'after' }] } : {}),
        ...(kind === 'rename' ? { destination: 'src/b.txt' } : {}),
      };
      expect(
        toolValueMatchesSchema(WORKSPACE_PATCH_TOOL.inputSchema, { operations: [operation] }),
      ).toBe(false);
      expect(
        toolValueMatchesSchema(WORKSPACE_PATCH_TOOL.inputSchema, {
          operations: [{ ...operation, revision: { version: 1, tokenId: 'read-revision' } }],
        }),
      ).toBe(true);
    },
  );

  it.each([
    { kind: 'add', field: 'content', value: '' },
    { kind: 'update', field: 'edits', value: [{ oldText: 'before', newText: 'after' }] },
    { kind: 'rename', field: 'destination', value: 'src/b.txt' },
  ])('requires $field for batch $kind in the published schema', ({ kind, field, value }) => {
    const operation = {
      kind,
      path: 'src/a.txt',
      ...(kind === 'add' ? {} : { revision: { version: 1, tokenId: 'read-revision' } }),
    };
    expect(
      toolValueMatchesSchema(WORKSPACE_PATCH_TOOL.inputSchema, { operations: [operation] }),
    ).toBe(false);
    expect(
      toolValueMatchesSchema(WORKSPACE_PATCH_TOOL.inputSchema, {
        operations: [{ ...operation, [field]: value }],
      }),
    ).toBe(true);
  });

  it('continues accepting single-file edits and new-file batches without a revision', () => {
    expect(
      toolValueMatchesSchema(WORKSPACE_PATCH_TOOL.inputSchema, {
        path: 'src/a.txt',
        edits: [{ oldText: 'before', newText: 'after' }],
      }),
    ).toBe(true);
    expect(
      toolValueMatchesSchema(WORKSPACE_PATCH_TOOL.inputSchema, {
        operations: [{ kind: 'add', path: 'new.txt', content: 'new' }],
      }),
    ).toBe(true);
  });

  it.each([{}, { edits: [{ oldText: 'before', newText: 'after' }] }, { path: 'src/a.txt' }])(
    'rejects incomplete single-file requests in the published schema',
    (input) => {
      expect(toolValueMatchesSchema(WORKSPACE_PATCH_TOOL.inputSchema, input)).toBe(false);
    },
  );

  it('hands a validated plan to the Saga rather than writing anything itself', async () => {
    const { workspace, identity, deps, applied, patchWriteGuard, patchReadGuard } = await harness();
    const result = await executeWorkspacePatch(
      { path: 'src/a.txt', edits: [{ oldText: '  return input + 1;', newText: '  return 42;' }] },
      context,
      deps,
      patchWriteGuard,
      patchReadGuard,
    );
    expect(result).toMatchObject({ path: 'src/a.txt', state: 'committed', edits: 1 });
    expect(applied).toHaveLength(1);
    expect(applied[0]?.plan.operations[0]).toMatchObject({
      kind: 'update',
      postImage: 'function alpha(input) {\n  return 42;\n}\n',
    });
    expect(applied[0]?.mutationBinding).toEqual({
      rootId: 'root-a',
      workspacePath: workspace,
      workspaceKey: identity.workspaceKey,
      rootIdentityDigest: identity.rootIdentityDigest,
    });
    // The tool is not an effect boundary: the file is untouched until the Saga applies the plan.
    expect(await readFile(join(workspace, 'src/a.txt'), 'utf8')).toBe(SOURCE);
  });

  it('plans add and revision-bound update as one batch Saga', async () => {
    const { deps, applied, patchWriteGuard, patchReadGuard, createGuard } = await harness();
    const revision = await deps.revisions.readGuarded({
      owner: context,
      guard: patchReadGuard,
      policyEpoch: 1,
    });
    const result = await executeWorkspacePatchBatch(
      {
        operations: [
          {
            kind: 'update',
            path: 'src/a.txt',
            revision: revision.reference,
            edits: [{ oldText: 'return input + 1', newText: 'return input + 2' }],
          },
          { kind: 'add', path: 'src/new.txt', content: 'new\n' },
        ],
      },
      context,
      deps,
      [patchWriteGuard, createGuard],
    );
    expect(result).toMatchObject({ state: 'committed', operations: 2 });
    expect(applied[0]?.plan.operations).toMatchObject([
      { kind: 'update', path: 'src/a.txt' },
      { kind: 'add', path: 'src/new.txt' },
    ]);
  });

  it('plans an exclusive add through the same Saga boundary', async () => {
    const { workspace, deps, applied, createGuard } = await harness();
    const result = await executeWorkspaceCreateFile(
      { path: 'src/new.txt', content: 'new file\n' },
      context,
      deps,
      createGuard,
    );

    expect(result).toMatchObject({ path: 'src/new.txt', state: 'committed', kind: 'add' });
    expect(result).not.toHaveProperty('absolutePath'); // The stub returns only id and state.
    expect(applied[0]?.plan.operations[0]).toMatchObject({
      kind: 'add',
      path: 'src/new.txt',
      postImage: 'new file\n',
    });
    await expect(readFile(join(workspace, 'src', 'new.txt'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  const add = { path: 'src/new.txt', content: '# SC1633-D8-NEXT\n\n- 本文は変更しません。\n' };

  function binding(): HandoffCreateCall {
    const callId = 'call-A';
    return {
      target: {
        ...context,
        callId,
        rootId: 'root-a',
        messageId: 'm',
        path: add.path,
        policyEpoch: 1,
        contentHash: createHash('sha256').update(add.content).digest('hex'),
      },
      operationId: handoffOperationId(context, callId),
      current: () => true,
      request: {
        messageId: 'm',
        prior: 'new',
        findEditSaga: () => null,
        getEditSaga: () => {
          throw new Error('Unexpected read');
        },
        approved: () => true,
      },
    };
  }

  it('binds only the explicit add to its call and preserves random operation ids for ordinary edits', async () => {
    const { deps, createGuard } = await harness();
    const call = binding();
    const ids: string[] = [];
    const edit = {
      ...deps,
      apply: async (issued: EditSagaApplyRequest) => {
        ids.push(issued.operationId);
        return commitAdd(issued);
      },
    };
    const result = await executeWorkspaceCreateFile(
      add,
      context,
      edit,
      createGuard,
      undefined,
      call,
    );
    expect(result.absolutePath).toBe(createGuard.resolvedPath);
    expect(ids[0]).toBe(
      'handoff-v1-' +
        createHash('sha256')
          .update(JSON.stringify(['task-1', 'turn-1', 'create_file', 'call-A']))
          .digest('hex'),
    );
    await executeWorkspaceCreateFile(add, context, edit, createGuard);
    expect(ids[1]).toMatch(/^[\da-f-]{36}$/);
    expect(handoffOperationId(context, 'call-B')).not.toBe(ids[0]);
    expect(handoffOperationId({ ...context, turnId: 'other' }, 'call-A')).not.toBe(ids[0]);
    expect(handoffOperationId({ ...context, taskId: 'other' }, 'call-A')).not.toBe(ids[0]);
  });

  it.each([
    'task',
    'turn',
    'message',
    'call',
    'epoch',
    'root',
    'content',
    'path',
    'operation',
    'approval',
    'expired',
  ] as const)('rejects a changed handoff %s before issuing any Saga', async (field) => {
    const { deps, applied, createGuard } = await harness();
    const call = binding();
    const updates = {
      task: { taskId: 'other' },
      turn: { turnId: 'other' },
      message: { messageId: 'other' },
      call: { callId: 'other' },
      epoch: { policyEpoch: 2 },
      root: { rootId: 'other' },
      content: { contentHash: '0'.repeat(64) },
      path: { path: 'other.md' },
      operation: {},
      approval: {},
      expired: {},
    };
    await expect(
      executeWorkspaceCreateFile(add, context, deps, createGuard, undefined, {
        ...call,
        target: { ...call.target, ...updates[field] },
        operationId: field === 'operation' ? 'wrong' : call.operationId,
        current: () => field !== 'expired',
        request: { ...call.request, approved: () => field !== 'approval' },
      }),
    ).rejects.toThrow('binding changed');
    expect(applied).toHaveLength(0);
  });

  it('does not reapply an operation that appeared while preparing the add', async () => {
    const { deps, applied, createGuard } = await harness();
    const call = binding();
    const existing = {
      ...context,
      operationId: call.operationId,
      id: 'original',
      planDigest: 'p',
      state: 'prepared',
      revision: 0,
    } as EditSagaSnapshot;
    let reads = 0,
      issued = 0;
    const lookup = vi.fn(() => existing);
    await expect(
      executeWorkspaceCreateFile(
        add,
        context,
        { ...deps, newId: () => String(++issued) },
        createGuard,
        undefined,
        {
          ...call,
          request: {
            ...call.request,
            findEditSaga: () => (++reads === 1 ? null : existing),
            getEditSaga: lookup,
          },
        },
      ),
    ).rejects.toThrow('already issued');
    expect(lookup).toHaveBeenCalledWith('original');
    expect(issued).toBe(0);
    expect(applied).toHaveLength(0);
  });

  it.each(['project', 'task'] as const)(
    'returns the approved path for a committed %s add',
    async (source) => {
      const { deps, createGuard } = await harness();
      const workspace = deps.turnWorkspaceSetFor(context.taskId, context.turnId)!;
      const result = await executeWorkspaceCreateFile(
        add,
        context,
        {
          ...deps,
          turnWorkspaceSetFor: () => ({
            ...workspace,
            source,
            projectId: source === 'task' ? null : workspace.projectId,
          }),
          apply: commitAdd,
        },
        createGuard,
      );
      expect(result).toMatchObject({
        rootId: 'root-a',
        path: add.path,
        kind: 'add',
        state: 'committed',
        absolutePath: createGuard.resolvedPath,
      });
    },
  );

  it.each([
    { state: 'restored' },
    { state: 'recovery_required' },
    { state: 'applying' },
    { id: 'other' },
    { taskId: 'other' },
    { turnId: 'other' },
    { operationId: 'other' },
    { rootId: 'other' },
    { rootId: null },
    { workspaceKey: 'other' },
    { rootIdentityDigest: 'other' },
    { planDigest: 'other' },
    { policyEpoch: 2 },
    { steps: [] },
  ] as const)('omits the success path for an unconfirmed add %j', async (change) => {
    const { deps, createGuard } = await harness();
    const result = await executeWorkspaceCreateFile(
      add,
      context,
      {
        ...deps,
        apply: async (request) => ({ ...(await commitAdd(request)), ...change }),
      },
      createGuard,
    );
    expect(result).not.toHaveProperty('absolutePath');
  });

  it.each([
    { canonicalPath: 'other' },
    { path: 'other' },
    { kind: 'update' },
    { postHash: 'other' },
  ] as const)('omits the path when the journal operation differs %j', async (change) => {
    const { deps, createGuard } = await harness();
    const result = await executeWorkspaceCreateFile(
      add,
      context,
      {
        ...deps,
        apply: async (request) => {
          const saga = await commitAdd(request);
          const step = saga.steps[0]!;
          return { ...saga, steps: [{ ...step, operation: { ...step.operation, ...change } }] };
        },
      },
      createGuard,
    );
    expect(result).not.toHaveProperty('absolutePath');
  });

  it('omits the path when another root has a guard for the same file', async () => {
    const { workspace, deps } = await harness();
    const other = await createPathGuard({
      rootId: 'root-b',
      workspacePath: workspace,
      targetPath: add.path,
      operation: 'write',
    });
    const result = await executeWorkspaceCreateFile(
      add,
      context,
      { ...deps, apply: commitAdd },
      other,
    );
    expect(result).not.toHaveProperty('absolutePath');
  });

  it('keeps project binding and apply failures as errors', async () => {
    const { deps, createGuard, applied } = await harness();
    await expect(
      executeWorkspaceCreateFile(
        add,
        context,
        { ...deps, turnRootMutationBindingsFor: () => new Map() },
        createGuard,
      ),
    ).rejects.toThrow('identity is incomplete');
    expect(applied).toHaveLength(0);
    const error = new Error('unknown effect');
    await expect(
      executeWorkspaceCreateFile(
        add,
        context,
        {
          ...deps,
          apply: async () => {
            throw error;
          },
        },
        createGuard,
      ),
    ).rejects.toBe(error);
  });

  it('rejects a different approved target and a name collision before applying an add', async () => {
    const { workspace, deps, createGuard, createDirectoryGuard, applied } = await harness();
    await expect(
      executeWorkspaceCreateFile(add, context, deps, createDirectoryGuard),
    ).rejects.toThrow('target changed');
    await writeFile(join(workspace, add.path), 'existing');
    await expect(executeWorkspaceCreateFile(add, context, deps, createGuard)).rejects.toThrow();
    expect(applied).toHaveLength(0);
    expect(await readFile(join(workspace, add.path), 'utf8')).toBe('existing');
  });

  // Issue #1633: a save that did not commit gives no path to report, and an existing file is
  // never overwritten by create_file.
  it('gives no saved path for an uncommitted save and refuses to replace an existing file', async () => {
    const { workspace, identity, deps, createGuard } = await harness();
    const failing: WorkspacePatchDeps = {
      ...deps,
      apply: async (request) =>
        ({ id: request.id, state: 'failed' }) as unknown as EditSagaSnapshot,
    };
    const result = await executeWorkspaceCreateFile(
      { path: 'src/new.txt', content: 'new file\n' },
      context,
      failing,
      createGuard,
    );
    expect(result.state).toBe('failed');
    expect(result).not.toHaveProperty('absolutePath');

    const existingGuard = await createPathGuard({
      rootId: 'root-a',
      workspacePath: workspace,
      expectedRootIdentityDigest: identity.rootIdentityDigest,
      targetPath: 'src/a.txt',
      operation: 'write',
    });
    await expect(
      executeWorkspaceCreateFile(
        { path: 'src/a.txt', content: 'replaced\n' },
        context,
        deps,
        existingGuard,
      ),
    ).rejects.toThrow();
    expect(await readFile(join(workspace, 'src/a.txt'), 'utf8')).toBe(SOURCE);
  });

  it('plans mkdir as a distinct durable Saga operation', async () => {
    const { workspace, deps, applied, createDirectoryGuard } = await harness();
    const result = await executeWorkspaceCreateDirectory(
      { path: 'src/new-directory' },
      context,
      deps,
      createDirectoryGuard,
    );

    expect(result).toMatchObject({
      path: 'src/new-directory',
      state: 'committed',
      kind: 'mkdir',
    });
    expect(applied[0]?.plan.operations[0]).toMatchObject({
      kind: 'mkdir',
      path: 'src/new-directory',
      preImage: null,
      postImage: null,
    });
    await expect(readFile(join(workspace, 'src', 'new-directory'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('selects a Secondary by rootId and never falls through to the Primary', async () => {
    const { workspace: primary, deps, applied } = await harness('primary only\n');
    const primaryIdentity = await workspaceMutationBinding(primary);
    const secondary = await mkdtemp(join(tmpdir(), 'sprint-coder-patch-tool-secondary-'));
    roots.push(secondary);
    await mkdir(join(secondary, 'src'));
    await writeFile(join(secondary, 'src', 'a.txt'), SOURCE);
    const secondaryIdentity = await workspaceMutationBinding(secondary);
    const secondaryWriteGuard = await createPathGuard({
      rootId: 'root-b',
      workspacePath: secondary,
      expectedRootIdentityDigest: secondaryIdentity.rootIdentityDigest,
      targetPath: 'src/a.txt',
      operation: 'write',
    });
    const secondaryReadGuard = await createPathGuard({
      rootId: 'root-b',
      workspacePath: secondary,
      expectedRootIdentityDigest: secondaryIdentity.rootIdentityDigest,
      targetPath: 'src/a.txt',
      operation: 'read',
    });
    const result = await executeWorkspacePatch(
      {
        rootId: 'root-b',
        path: 'src/a.txt',
        edits: [{ oldText: '  return input + 1;', newText: '  return 42;' }],
      },
      context,
      {
        ...deps,
        turnWorkspaceSetFor: () => ({
          source: 'project',
          projectId: 'project-1',
          primaryRootId: 'root-a',
          roots: [
            {
              rootId: 'root-a',
              path: primary,
              label: 'a',
              role: 'primary',
              status: 'available',
            },
            {
              rootId: 'root-b',
              path: secondary,
              label: 'b',
              role: 'secondary',
              status: 'available',
            },
          ],
          digest: 'b'.repeat(64),
        }),
        turnRootMutationBindingsFor: () =>
          new Map([
            ['root-a', primaryIdentity],
            ['root-b', secondaryIdentity],
          ]),
      },
      secondaryWriteGuard,
      secondaryReadGuard,
    );
    expect(result.rootId).toBe('root-b');
    expect(applied[0]?.plan.operations[0]?.canonicalPath).toBe(
      join(await realpath(secondary), 'src/a.txt'),
    );
    expect(await readFile(join(primary, 'src/a.txt'), 'utf8')).toBe('primary only\n');
  });

  it('rejects an unknown rootId before reading a same-relative-path file', async () => {
    const { deps, patchWriteGuard, patchReadGuard } = await harness();
    await expect(
      executeWorkspacePatch(
        {
          rootId: 'forged-root',
          path: 'src/a.txt',
          edits: [{ oldText: 'x', newText: 'y' }],
        },
        context,
        deps,
        patchWriteGuard,
        patchReadGuard,
      ),
    ).rejects.toThrow('valid Workspace rootId');
  });

  it('rejects a replacement directory at the sealed root path', async () => {
    const { workspace, deps, patchWriteGuard, patchReadGuard } = await harness();
    const original = `${workspace}-original`;
    await renameDirectoryAway(workspace, original);
    roots.push(original);
    await mkdir(join(workspace, 'src'), { recursive: true });
    await writeFile(join(workspace, 'src', 'a.txt'), SOURCE);

    await expect(
      executeWorkspacePatch(
        {
          path: 'src/a.txt',
          edits: [{ oldText: '  return input + 1;', newText: '  return 42;' }],
        },
        context,
        deps,
        patchWriteGuard,
        patchReadGuard,
      ),
    ).rejects.toMatchObject({ code: 'IDENTITY_CHANGED' });
  });

  it('reports the Saga state instead of claiming success for a patch that did not commit', async () => {
    const { deps, patchWriteGuard, patchReadGuard } = await harness();
    const result = await executeWorkspacePatch(
      { path: 'src/a.txt', edits: [{ oldText: '}', newText: '};' }] },
      context,
      { ...deps, apply: async (request) => ({ id: request.id, state: 'restored' }) as never },
      patchWriteGuard,
      patchReadGuard,
    );
    expect(result.state).toBe('restored');
  });

  it('fails closed when a caller omits the issued write guard', async () => {
    const { deps, applied, patchReadGuard } = await harness();
    await expect(
      executeWorkspacePatch(
        { path: 'src/a.txt', edits: [{ oldText: '}', newText: '};' }] },
        context,
        deps,
        undefined as never,
        patchReadGuard,
      ),
    ).rejects.toThrow('Workspace mutation target changed after authorization');
    expect(applied).toEqual([]);
  });
});

describe('what the model is told when a patch is rejected', () => {
  it('returns the anchor diagnosis, not a bare validation message', async () => {
    const { deps, patchWriteGuard, patchReadGuard } = await harness();
    const failure = await executeWorkspacePatch(
      { path: 'src/a.txt', edits: [{ oldText: '    return input + 1;', newText: 'x' }] },
      context,
      deps,
      patchWriteGuard,
      patchReadGuard,
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WorkspacePatchRejection);
    expect((failure as Error).message).toContain('indentation');
    expect((failure as Error).message).toContain('Do not re-read');
  });

  it('hands back the current text when the region drifted', async () => {
    const { deps, patchWriteGuard, patchReadGuard } = await harness();
    const failure = await executeWorkspacePatch(
      {
        path: 'src/a.txt',
        edits: [{ oldText: 'function alpha(input) {\n  return 0;\n}' }].map((edit) => ({
          ...edit,
          newText: 'x',
        })),
      },
      context,
      deps,
      patchWriteGuard,
      patchReadGuard,
    ).catch((error: unknown) => error);
    expect((failure as Error).message).toContain('return input + 1;');
    expect((failure as Error).message).toContain('verbatim');
    expect((failure as WorkspacePatchRejection).withoutFileText).toMatch(/\d+ 行目.*read_file/u);
  });

  it('tells the model why the Saga refused a change it could not undo, for a patch and a batch', async () => {
    const { deps, patchWriteGuard, patchReadGuard } = await harness();
    const reason = 'このファイルは独自のアクセス制御を持つため、Windows では削除できません';
    const refusing = {
      ...deps,
      apply: async () => {
        throw new EditEffectRefusedError(reason);
      },
    };
    const single = await executeWorkspacePatch(
      { path: 'src/a.txt', edits: [{ oldText: '}', newText: '};' }] },
      context,
      refusing,
      patchWriteGuard,
      patchReadGuard,
    ).catch((error: unknown) => error);
    expect(single).toBeInstanceOf(WorkspacePatchRejection);
    expect((single as Error).message).toContain(reason);
    // The reason alone made the model try the same edit again. Say what did not happen and what to do.
    expect((single as Error).message).toContain('何も変更されていません');
    expect((single as Error).message).toContain('exec_command');
    const revision = await deps.revisions.readGuarded({
      owner: context,
      guard: patchReadGuard,
      policyEpoch: 1,
    });
    const batch = await executeWorkspacePatchBatch(
      {
        operations: [
          {
            kind: 'update',
            path: 'src/a.txt',
            revision: revision.reference,
            edits: [{ oldText: 'return input + 1', newText: 'return input + 2' }],
          },
        ],
      },
      context,
      refusing,
      [patchWriteGuard],
    ).catch((error: unknown) => error);
    expect(batch).toBeInstanceOf(WorkspacePatchRejection);
    expect((batch as Error).message).toBe((single as Error).message);
  });

  it('does not run the Saga for a patch that failed validation', async () => {
    const { deps, applied, patchWriteGuard, patchReadGuard } = await harness();
    await executeWorkspacePatch(
      { path: 'src/a.txt', edits: [{ oldText: 'nowhere at all', newText: 'x' }] },
      context,
      deps,
      patchWriteGuard,
      patchReadGuard,
    ).catch(() => undefined);
    expect(applied).toEqual([]);
  });
});

describe('refusing malformed or unsupported requests', () => {
  it('requires a selected Workspace', async () => {
    const { deps, patchWriteGuard, patchReadGuard } = await harness();
    await expect(
      executeWorkspacePatch(
        { path: 'src/a.txt', edits: [{ oldText: 'a', newText: 'b' }] },
        context,
        {
          ...deps,
          turnWorkspaceSetFor: () => ({
            source: 'none',
            projectId: null,
            primaryRootId: null,
            roots: [],
            digest: '0'.repeat(64),
          }),
        },
        patchWriteGuard,
        patchReadGuard,
      ),
    ).rejects.toThrow('requires a selected Workspace');
  });

  it.each([
    ['a non-object', 'nope'],
    ['a missing path', { edits: [{ oldText: 'a', newText: 'b' }] }],
    ['an empty edit list', { path: 'src/a.txt', edits: [] }],
    ['an edit missing newText', { path: 'src/a.txt', edits: [{ oldText: 'a' }] }],
  ])('rejects %s', async (_label, input) => {
    const { deps, patchWriteGuard, patchReadGuard } = await harness();
    await expect(
      executeWorkspacePatch(input, context, deps, patchWriteGuard, patchReadGuard),
    ).rejects.toBeInstanceOf(Error);
  });

  it('refuses a path outside the Workspace', async () => {
    const { deps, patchWriteGuard, patchReadGuard } = await harness();
    await expect(
      executeWorkspacePatch(
        { path: '../escape.txt', edits: [{ oldText: 'a', newText: 'b' }] },
        context,
        deps,
        patchWriteGuard,
        patchReadGuard,
      ),
    ).rejects.toBeInstanceOf(Error);
  });
});

describe('writing a mask back', () => {
  const SECRET = 'password=hunter22\nregion=tokyo\n';
  const message =
    '伏せ字 [REDACTED…] を書き込もうとしたため、変更していません。その行を編集範囲から外してやり直してください。';

  it('refuses a patch that adds a mask to a file whose secrets were hidden', async () => {
    const { deps, applied, patchWriteGuard, patchReadGuard } = await harness(SECRET);
    await expect(
      executeWorkspacePatch(
        {
          path: 'src/a.txt',
          edits: [
            {
              oldText: 'password=hunter22\nregion=tokyo',
              newText: 'password=[REDACTED]\nregion=osaka',
            },
          ],
        },
        context,
        deps,
        patchWriteGuard,
        patchReadGuard,
      ),
    ).rejects.toMatchObject({ name: 'WorkspacePatchRejection', message });
    expect(applied).toEqual([]);
  });

  it('refuses to trade a mask the file really holds for a hidden value', async () => {
    const { deps, applied, patchWriteGuard, patchReadGuard } = await harness(
      `# note: [REDACTED] is a mask\n${SECRET}`,
    );
    await expect(
      executeWorkspacePatch(
        {
          path: 'src/a.txt',
          edits: [
            {
              oldText: '# note: [REDACTED] is a mask\npassword=hunter22',
              newText: '# note\npassword=[REDACTED]',
            },
          ],
        },
        context,
        deps,
        patchWriteGuard,
        patchReadGuard,
      ),
    ).rejects.toMatchObject({ name: 'WorkspacePatchRejection', message });
    expect(applied).toEqual([]);
  });

  it('does not answer a masked anchor with the real line', async () => {
    const { deps, patchWriteGuard, patchReadGuard } = await harness(
      '# settings of the service\npassword=hunter22\nregion=tokyo\nzone=first\n',
    );
    const failure = await executeWorkspacePatch(
      {
        path: 'src/a.txt',
        edits: [
          {
            oldText: '# settings of the service\npassword=[REDACTED]\nregion=tokyo\nzone=first',
            newText: 'x',
          },
        ],
      },
      context,
      deps,
      patchWriteGuard,
      patchReadGuard,
    ).catch((error: unknown) => error as Error);
    expect(failure).toMatchObject({ name: 'WorkspacePatchRejection' });
    expect((failure as Error).message).toContain('その行を編集範囲から外して');
    expect((failure as Error).message).not.toContain('hunter22');
  });

  it('refuses it in a batch as well', async () => {
    const { deps, applied, patchWriteGuard, patchReadGuard } = await harness(SECRET);
    const { reference } = await deps.revisions.readGuarded({
      owner: context,
      guard: patchReadGuard,
      policyEpoch: 1,
    });
    await expect(
      executeWorkspacePatchBatch(
        {
          operations: [
            {
              kind: 'update',
              path: 'src/a.txt',
              revision: reference,
              edits: [{ oldText: 'tokyo', newText: '[REDACTED_TOKEN]' }],
            },
          ],
        },
        context,
        deps,
        [patchWriteGuard],
      ),
    ).rejects.toMatchObject({ name: 'WorkspacePatchRejection', message });
    expect(applied).toEqual([]);
  });

  it.each([
    ['another line of that file', SECRET, 'tokyo', 'osaka'],
    ['a safe file that already holds the text', 'a [REDACTED] b\n', 'b', '[REDACTED] c'],
    [
      'a line that removes a mask',
      `${SECRET}[REDACTED]\n`,
      'region=tokyo\n[REDACTED]\n',
      'region=tokyo\n',
    ],
  ])('still edits %s', async (_label, content, oldText, newText) => {
    const { deps, applied, patchWriteGuard, patchReadGuard } = await harness(content);
    await executeWorkspacePatch(
      { path: 'src/a.txt', edits: [{ oldText, newText }] },
      context,
      deps,
      patchWriteGuard,
      patchReadGuard,
    );
    expect(applied).toHaveLength(1);
  });

  it.each([
    ['refuses', 'password=[REDACTED]\nregion=tokyo\n', SECRET, 0],
    ['allows a mask the file holds in', '# a [REDACTED] b\n', '# a [REDACTED] b\n' + SECRET, 1],
    ['allows no mask in', 'region=tokyo\n', SECRET, 1],
    ['allows a file shown as it is in', 'a [REDACTED]\n', 'region=tokyo\n', 1],
  ])('%s a new file that replaces a deleted one', async (_label, content, original, count) => {
    const { deps, applied, createGuard, patchWriteGuard, patchReadGuard } = await harness(original);
    const { reference } = await deps.revisions.readGuarded({
      owner: context,
      guard: patchReadGuard,
      policyEpoch: 1,
    });
    const run = executeWorkspacePatchBatch(
      {
        operations: [
          { kind: 'add', path: 'src/new.txt', content },
          { kind: 'delete', path: 'src/a.txt', revision: reference },
        ],
      },
      context,
      deps,
      [createGuard, patchWriteGuard],
    );
    if (count === 0)
      await expect(run).rejects.toMatchObject({
        name: 'WorkspacePatchRejection',
        message: expect.stringContaining('削除'),
      });
    else await run;
    expect(applied).toHaveLength(count);
  });

  it.each([
    ['refuses, after a copy', 'src/a.txt', SECRET, 'password=[REDACTED]\nregion=tokyo\n', false],
    [
      'refuses, after one in another form',
      'src/a.txt',
      SECRET,
      '{"password": "[REDACTED]"}\n',
      false,
    ],
    [
      'refuses, after one of a name with more words',
      'src/a.txt',
      'db_password = hunter22\n',
      'DB_PASSWORD: [REDACTED]\n',
      false,
    ],
    ['allows, after a file without a mask', 'src/a.txt', SECRET, 'region=tokyo\n', true],
    ['allows, after one with a comment', 'src/a.txt', SECRET, '# [REDACTED]\n', true],
    [
      'allows, of a file shown as it is',
      'src/a.txt',
      'region=tokyo\n',
      'token: [REDACTED]\n',
      true,
    ],
    ['allows, after a mask of another value', 'src/a.txt', SECRET, 'api_key: [REDACTED]\n', true],
  ])(
    '%s, to delete the original in a later call',
    async (_label, path, original, copy, allowed) => {
      const { workspace, identity, deps, applied, createGuard } = await harness(original);
      const created = await executeWorkspaceCreateFile(
        { path: 'src/new.txt', content: copy },
        context,
        deps,
        createGuard,
      );
      if (copy.includes('[REDACTED')) expect(created.note).toContain('元のファイルを消さないで');
      else expect(created).not.toHaveProperty('note');
      await writeFile(join(workspace, 'src', 'new.txt'), copy);
      // Another Turn of the same Task, and then one of another Task.
      const remove = async (owner: { taskId: string; turnId: string }) => {
        const guard = (operation: 'read' | 'write') =>
          createPathGuard({
            rootId: 'root-a',
            workspacePath: workspace,
            expectedRootIdentityDigest: identity.rootIdentityDigest,
            targetPath: path,
            operation,
          });
        const { reference } = await deps.revisions.readGuarded({
          owner,
          guard: await guard('read'),
          policyEpoch: 1,
        });
        return executeWorkspacePatchBatch(
          { operations: [{ kind: 'delete', path, revision: reference }] },
          owner,
          deps,
          [await guard('write')],
        );
      };
      const later = { taskId: 'task-1', turnId: 'turn-2' };
      if (allowed) {
        await remove(later);
        expect(applied).toHaveLength(2);
        return;
      }
      const refused = await remove(later).catch((error: unknown) => error as Error);
      expect(refused).toMatchObject({ name: 'WorkspacePatchRejection' });
      expect((refused as Error).message).toContain('src/new.txt');
      expect((refused as Error).message).toContain('rename');
      expect((refused as Error).message).not.toContain('hunter22');
      expect(applied).toHaveLength(1);
      await remove({ taskId: 'task-2', turnId: 'turn-1' });
      expect(applied).toHaveLength(2);
      // Once the copy says where the value comes from, nothing is lost any more.
      await writeFile(join(workspace, 'src', 'new.txt'), 'password=${DB_PASSWORD}\n');
      await remove(later);
      expect(applied).toHaveLength(3);
    },
  );

  it.each([
    [
      'a file that holds both a mask and a value of its own',
      '{"env": "dev", "password": "hunter22"}\n{"env": "prod", "password": "[REDACTED]"}\n',
      ['src/new.txt'],
    ],
    [
      'the copy together with the original',
      '{"password": "[REDACTED]"}\n',
      ['src/new.txt', 'src/a.txt'],
    ],
  ])('deletes %s', async (_label, copy, paths) => {
    const { workspace, identity, deps, applied, createGuard } = await harness(SECRET);
    await executeWorkspaceCreateFile(
      { path: 'src/new.txt', content: copy },
      context,
      deps,
      createGuard,
    );
    await writeFile(join(workspace, 'src', 'new.txt'), copy);
    const guard = (targetPath: string, operation: 'read' | 'write') =>
      createPathGuard({
        rootId: 'root-a',
        workspacePath: workspace,
        expectedRootIdentityDigest: identity.rootIdentityDigest,
        targetPath,
        operation,
      });
    const operations = await Promise.all(
      paths.map(async (path) => {
        const { reference } = await deps.revisions.readGuarded({
          owner: context,
          guard: await guard(path, 'read'),
          policyEpoch: 1,
        });
        return { kind: 'delete' as const, path, revision: reference };
      }),
    );
    await executeWorkspacePatchBatch(
      { operations },
      context,
      deps,
      await Promise.all(paths.map((path) => guard(path, 'write'))),
    );
    expect(applied).toHaveLength(2);
  });

  const MASK_LINE = '# a [REDACTED] b\n';
  it.each([
    ['refuses one deleted mask in two new files', 0, 'region=osaka\n', ['new.txt', 'b.txt']],
    [
      'refuses one deleted mask in a new file and a file that lacks it',
      0,
      'region=osaka\n',
      ['new.txt', 'c.txt'],
    ],
    ['counts the mask a file already holds as its own', 1, MASK_LINE, ['new.txt', 'c.txt']],
  ] as const)('%s, in any order', async (_label, count, held, targets) => {
    const outcomes = new Set<string>();
    for (const order of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]) {
      const { workspace, identity, deps, applied } = await harness(MASK_LINE + SECRET);
      await writeFile(join(workspace, 'src', 'c.txt'), `${held}zone=first\n`);
      const guard = (name: string, operation: 'read' | 'write') =>
        createPathGuard({
          rootId: 'root-a',
          workspacePath: workspace,
          expectedRootIdentityDigest: identity.rootIdentityDigest,
          targetPath: `src/${name}`,
          operation,
        });
      const revision = async (name: string) =>
        (
          await deps.revisions.readGuarded({
            owner: context,
            guard: await guard(name, 'read'),
            policyEpoch: 1,
          })
        ).reference;
      const operations = [
        { kind: 'delete', path: 'src/a.txt', revision: await revision('a.txt') },
        ...(await Promise.all(
          targets.map(async (name) =>
            name === 'c.txt'
              ? {
                  kind: 'update',
                  path: 'src/c.txt',
                  revision: await revision(name),
                  edits: [
                    {
                      oldText: `${held}zone=first`,
                      newText: `${MASK_LINE}zone=second`,
                    },
                  ],
                }
              : { kind: 'add', path: `src/${name}`, content: MASK_LINE },
          ),
        )),
      ];
      const guards = await Promise.all(['a.txt', ...targets].map((name) => guard(name, 'write')));
      outcomes.add(
        await executeWorkspacePatchBatch(
          { operations: order.map((index) => operations[index]) },
          context,
          deps,
          guards,
        ).then(
          () => 'applied',
          (error: Error) => `${error.name}: ${error.message}`,
        ),
      );
      expect(applied).toHaveLength(count);
    }
    expect([...outcomes]).toEqual([
      count === 1 ? 'applied' : expect.stringMatching(/^WorkspacePatchRejection: .*削除/u),
    ]);
  });

  const SECTIONS =
    '[example]\nhost=[REDACTED]\n[production]\nhost=db.internal\npassword=hunter22\n';
  const strict = { assessFile: classifier.assessStrictProviderDisclosure };
  const APART =
    'region=tokyo\n[example]\npassword=[REDACTED]\n[production]\npassword=hunter22\nzone=first\n';
  it.each([
    // The copy that was read shows both hosts alike.
    ['the one that is hidden', '[production]\nhost=[REDACTED]\n', SECTIONS, 0],
    ['either of them', '[example]\nhost=[REDACTED]\n', SECTIONS, 0],
    [
      'the file itself, where nothing else reads like it',
      '# a [REDACTED] b\n',
      `# a [REDACTED] b\n${SECTIONS}`,
      1,
    ],
  ])('moves no mask that may stand for %s', async (_label, content, original, count) => {
    const { workspace, identity, deps, applied } = await harness();
    await writeFile(join(workspace, 'src', 'a.ini'), original);
    const guard = (name: string, operation: 'read' | 'write') =>
      createPathGuard({
        rootId: 'root-a',
        workspacePath: workspace,
        expectedRootIdentityDigest: identity.rootIdentityDigest,
        targetPath: `src/${name}`,
        operation,
      });
    const { reference } = await deps.revisions.readGuarded({
      owner: context,
      guard: await guard('a.ini', 'read'),
      policyEpoch: 1,
    });
    const run = executeWorkspacePatchBatch(
      {
        operations: [
          { kind: 'add', path: 'src/new.ini', content },
          { kind: 'delete', path: 'src/a.ini', revision: reference },
        ],
      },
      context,
      { ...deps, ...strict },
      [await guard('new.ini', 'write'), await guard('a.ini', 'write')],
    );
    if (count === 0)
      await expect(run).rejects.toMatchObject({
        name: 'WorkspacePatchRejection',
        message: expect.stringContaining('削除'),
      });
    else await run;
    expect(applied).toHaveLength(count);
  });

  const VALUES = 'password=hunter2hunter\n';
  const OWN = 'password=[REDACTED]\ntoken=abcdefgh12345\n';
  const PRODUCTION = '[production]\nhost=db.internal\npassword=hunter22\n';
  it.each([
    [
      'refuses the mask of one deleted file that may stand for the value of another',
      { 'a.ini': OWN, 'b.ini': VALUES },
      { 'a.ini': null, 'b.ini': null, 'new.ini': 'password=[REDACTED]\n' },
      '削除',
    ],
    [
      'refuses to move a section as it was shown',
      { 'a.ini': `[staging]\nhost=st.internal\n${PRODUCTION}` },
      {
        'a.ini': [PRODUCTION, ''],
        'new.ini': '[production]\nhost=[REDACTED]\npassword=[REDACTED]\n',
      },
      '値の行',
    ],
    [
      'moves a section with its values',
      { 'a.ini': `[example]\nhost=[REDACTED]\n${PRODUCTION}` },
      { 'a.ini': [PRODUCTION, ''], 'new.ini': PRODUCTION },
      undefined,
    ],
    [
      'moves a whole file with its masks and its values',
      { 'a.ini': OWN + VALUES },
      { 'a.ini': null, 'new.ini': OWN + VALUES },
      undefined,
    ],
    [
      'writes a mask of its own beside another change',
      { 'a.ini': `${VALUES}region=tokyo\n` },
      { 'a.ini': ['tokyo', 'osaka'], 'new.ini': 'password=[REDACTED]\n' },
      undefined,
    ],
  ] as [
    string,
    Record<string, string>,
    Record<string, string | null | [string, string]>,
    string | undefined,
  ][])('%s, in any order', async (_label, files, changes, refusal) => {
    for (const reversed of [false, true]) {
      const { workspace, identity, deps, applied } = await harness();
      const guard = (name: string, operation: 'read' | 'write') =>
        createPathGuard({
          rootId: 'root-a',
          workspacePath: workspace,
          expectedRootIdentityDigest: identity.rootIdentityDigest,
          targetPath: `src/${name}`,
          operation,
        });
      for (const [name, text] of Object.entries(files))
        await writeFile(join(workspace, 'src', name), text);
      const names = Object.keys(changes);
      if (reversed) names.reverse();
      const operations = await Promise.all(
        names.map(async (name) => {
          const path = `src/${name}`;
          const change = changes[name]!;
          if (typeof change === 'string') return { kind: 'add', path, content: change };
          const { reference: revision } = await deps.revisions.readGuarded({
            owner: context,
            guard: await guard(name, 'read'),
            policyEpoch: 1,
          });
          return change === null
            ? { kind: 'delete', path, revision }
            : {
                kind: 'update',
                path,
                revision,
                edits: [{ oldText: change[0], newText: change[1] }],
              };
        }),
      );
      const run = executeWorkspacePatchBatch(
        { operations },
        context,
        { ...deps, ...strict },
        await Promise.all(names.map((name) => guard(name, 'write'))),
      );
      if (refusal === undefined) await run;
      else
        await expect(run).rejects.toMatchObject({
          name: 'WorkspacePatchRejection',
          message: expect.stringContaining(refusal),
        });
      expect(applied).toHaveLength(refusal === undefined ? 1 : 0);
    }
  });

  it.each([
    [
      'refuses to put the mask of another section in place of a value',
      '[example]\nhost=[REDACTED]\n[production]\nhost=db.internal\n',
      '[production]\nhost=[REDACTED]\n',
      0,
    ],
    ['still edits the line beside such a mask', 'password=hunter22', 'password=other', 1],
    ['still removes the section of the value', '[production]\nhost=db.internal\n', '', 1],
    // Both copies mask the value in its line, which is one line all the same.
    [
      'edits two places apart that touch neither the mask nor the value',
      [
        ['region=tokyo', 'region=osaka'],
        ['zone=first', 'zone=second'],
      ],
      '',
      1,
      APART,
    ],
    [
      'renames the field of a value on the other side of such a mask',
      [
        ['region=tokyo', 'region=osaka'],
        ['[production]\npassword=', '[production]\ndb_password='],
      ],
      '',
      1,
      APART,
    ],
    [
      'renames it with the value in the edit',
      [
        ['region=tokyo', 'region=osaka'],
        ['password=hunter22', 'db_password=hunter22'],
      ],
      '',
      1,
      APART,
    ],
    [
      'refuses to leave such a mask in the place of a value',
      [
        ['[example]', '[production]'],
        ['[production]\npassword=hunter22\n', ''],
      ],
      '',
      0,
      APART,
    ],
    [
      'refuses to trade such a mask for a value that gets another name',
      [
        ['[example]\npassword=[REDACTED]\n', ''],
        ['[production]\npassword=', '[production]\npassword=[REDACTED]\nold='],
      ],
      '',
      0,
      APART,
    ],
    [
      'refuses the mask in place of one of two equal values',
      [
        ['region=tokyo', 'region=osaka'],
        ['[third]\npassword=hunter22\n', '[third]\npassword=[REDACTED]\n'],
      ],
      '',
      0,
      `${APART}[third]\npassword=hunter22\n`,
    ],
  ] as [string, string | [string, string][], string, number, string?][])(
    '%s in one file',
    async (_label, oldText, newText, count, original = SECTIONS) => {
      const { workspace, identity, deps, applied } = await harness();
      await writeFile(join(workspace, 'src', 'a.ini'), original);
      const guard = (operation: 'read' | 'write') =>
        createPathGuard({
          rootId: 'root-a',
          workspacePath: workspace,
          expectedRootIdentityDigest: identity.rootIdentityDigest,
          targetPath: 'src/a.ini',
          operation,
        });
      const run = executeWorkspacePatch(
        {
          path: 'src/a.ini',
          edits: (typeof oldText === 'string' ? [[oldText, newText]] : oldText).map(
            ([from, to]) => ({ oldText: from, newText: to }),
          ),
        },
        context,
        { ...deps, ...strict },
        await guard('write'),
        await guard('read'),
      );
      if (count === 0)
        await expect(run).rejects.toMatchObject({ name: 'WorkspacePatchRejection', message });
      else await run;
      expect(applied).toHaveLength(count);
    },
  );

  // The strict copy, and for a password either copy, shows the value just like the example.
  const PASSWORDS =
    '[example]\npassword=[REDACTED]\nport=1\n[production]\npassword=hunter22\nport=2\n';
  const KEY = '-----BEGIN PRIVATE KEY-----\nabcd\nefgh\n-----END PRIVATE KEY-----\n';
  it.each([
    ['refuses it by its line alone', SECTIONS, [['host=[REDACTED]', 'host=new.internal']], 0],
    ['refuses a part of the line', SECTIONS, [['=[REDACTED', '=new']], 0],
    ['refuses it in the ordinary copy', PASSWORDS, [['password=[REDACTED]', 'password=x']], 0],
    [
      'refuses it beside a sound edit',
      PASSWORDS,
      [
        ['port=2', 'port=3'],
        ['password=[REDACTED]\n', ''],
      ],
      0,
    ],
    [
      'edits it by the line before',
      SECTIONS,
      [['[example]\nhost=[REDACTED]', '[example]\nhost=new.internal']],
      1,
    ],
    [
      'edits it by the line after',
      PASSWORDS,
      [['password=[REDACTED]\nport=1', 'password=\nport=1']],
      1,
    ],
    [
      'edits it by the name on the line after, where that is a value',
      'password=[REDACTED]\npassword=hunter22\n',
      [['password=[REDACTED]\npassword=', 'password=x\npassword=']],
      1,
    ],
    [
      'edits it between two keys that are masked as one line each',
      `${KEY}${SECTIONS}${KEY}`,
      [['[example]\nhost=[REDACTED]', '[example]\nhost=new.internal']],
      1,
    ],
    [
      'edits it where nothing else reads like it',
      `# a [REDACTED] b\n${SECTIONS}`,
      [['a [REDACTED] b', 'c']],
      1,
    ],
    ['edits it in a safe file', 'a [REDACTED]\nb=1\n', [['[REDACTED]', 'c']], 1],
  ] as [string, string, [string, string][], number][])(
    'anchors to a mask the file holds: %s',
    async (_label, original, pairs, count) => {
      for (const batch of [false, true]) {
        const { workspace, identity, deps, applied } = await harness();
        await writeFile(join(workspace, 'src', 'a.ini'), original);
        const guard = (operation: 'read' | 'write') =>
          createPathGuard({
            rootId: 'root-a',
            workspacePath: workspace,
            expectedRootIdentityDigest: identity.rootIdentityDigest,
            targetPath: 'src/a.ini',
            operation,
          });
        const path = 'src/a.ini';
        const edits = pairs.map(([oldText, newText]) => ({ oldText, newText }));
        const { reference: revision } = await deps.revisions.readGuarded({
          owner: context,
          guard: await guard('read'),
          policyEpoch: 1,
        });
        const run = batch
          ? executeWorkspacePatchBatch(
              {
                operations: [
                  { kind: 'mkdir', path: 'src/new-directory' },
                  { kind: 'update', path, revision, edits },
                ],
              },
              context,
              { ...deps, ...strict },
              [
                await createPathGuard({
                  rootId: 'root-a',
                  workspacePath: workspace,
                  expectedRootIdentityDigest: identity.rootIdentityDigest,
                  targetPath: 'src/new-directory',
                  operation: 'write',
                }),
                await guard('write'),
              ],
            )
          : executeWorkspacePatch(
              { path, edits },
              context,
              { ...deps, ...strict },
              await guard('write'),
              await guard('read'),
            );
        if (count === 0)
          await expect(run).rejects.toMatchObject({
            name: 'WorkspacePatchRejection',
            message: expect.stringContaining('前後の行を目印'),
          });
        else await run;
        expect(applied).toHaveLength(count);
      }
    },
  );

  it.each([
    ['a safe file', 'region=tokyo\n', 1],
    ['a file with a secret', SECRET, 0],
  ])('judges %s once, however many lines are added', async (_label, content, count) => {
    const calls: number[] = [];
    for (const lines of [1, 300]) {
      const { deps, applied, patchWriteGuard, patchReadGuard } = await harness(content);
      const judge = vi.mocked(classifier.assessProviderDisclosure);
      judge.mockClear();
      await executeWorkspacePatch(
        {
          path: 'src/a.txt',
          edits: [
            {
              oldText: 'region=tokyo',
              newText: Array.from({ length: lines }, (_, at) => `${at} [REDACTED]`).join('\n'),
            },
          ],
        },
        context,
        deps,
        patchWriteGuard,
        patchReadGuard,
      ).catch(() => undefined);
      expect(applied).toHaveLength(count);
      calls.push(judge.mock.calls.length);
    }
    expect(calls).toEqual([1, 1]);
  });

  it('still creates a new file that holds the text', async () => {
    const { deps, applied, createGuard } = await harness();
    await executeWorkspaceCreateFile(
      { path: 'src/new.txt', content: 'password=[REDACTED]\n' },
      context,
      deps,
      createGuard,
    );
    expect(applied).toHaveLength(1);
  });
});
