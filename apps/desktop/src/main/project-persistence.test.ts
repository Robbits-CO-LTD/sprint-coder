import { AutoReviewer } from './auto-reviewer';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { IPC_CHANNELS } from '@sprint-coder/contracts';
import type { Capability } from '@sprint-coder/domain';
import type { RuntimeToolRequest } from '../runtime-host/protocol';
import { ApprovalCoordinator } from './approval-coordinator';
import { IpcRouter, TaskMailbox } from './ipc';
import { PermissionBroker } from './permission-broker';
import { ProjectPermissionTrust } from './project-permission-trust';
import { ManagedCodingHarness } from './provider-workspace-tools';
import type { RuntimeHostClient } from './runtime-host';
import type { ToolAuthorizationRequest } from './tool-broker';
import { TurnStreamingResources } from './turn-streaming-resources';
import { UpdateInstallMutationGate } from './update-install-mutation-gate';
import {
  OperationConflictError,
  ProjectArchivedError,
  ProjectConflictError,
  ProjectFolderMutationBlockedError,
  ReferenceInUseError,
  SqlitePersistenceClient,
  TaskAssignmentBlockedError,
  TurnActiveError,
} from './persistence';
import { electronTestExecutablePath } from './electron-test-runtime';
import { workspaceMutationBinding } from './path-guard';
import { lstatSync } from 'node:fs';
import { projectFolderIdentity } from './project-folder-identity';

const ipc = vi.hoisted(() => ({ handle: vi.fn(), pickFolder: vi.fn() }));
vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: {},
  dialog: { showOpenDialog: ipc.pickFolder },
  ipcMain: { handle: ipc.handle, on: vi.fn() },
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

const directories: string[] = [];
const runsWithElectronAbi = process.env.SPRINT_CODER_ELECTRON_DB_TEST === '1';
const bridgeTimeoutMs = process.platform === 'win32' ? 60_000 : 30_000;

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function createPersistence(permissionRulesHome?: string): {
  persistence: SqlitePersistenceClient;
  path: string;
} {
  const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-projects-'));
  directories.push(directory);
  const path = join(directory, 'sprint-coder.sqlite3');
  return {
    persistence: new SqlitePersistenceClient(path, undefined, undefined, permissionRulesHome),
    path,
  };
}

function folderBinding(path: string, role: 'primary' | 'secondary', identity: string, id?: string) {
  return {
    ...(id === undefined ? {} : { id }),
    path,
    canonicalPath: path,
    label: path.split('/').at(-1) ?? path,
    role,
    workspaceKey: identity.repeat(64),
    rootIdentityDigest: identity.repeat(64),
  };
}

function referenceFixtureDirectory(): string {
  // The normal Windows temp location is AppData, which reference registration must reject.
  const root = mkdtempSync(
    join(process.platform === 'win32' ? homedir() : tmpdir(), 'sprint-ref-'),
  );
  directories.push(root);
  return realpathSync.native(root);
}

function referenceTurnRouter(persistence: SqlitePersistenceClient) {
  type Evaluate = ConstructorParameters<typeof ApprovalCoordinator>[0]['evaluatePermission'];
  type RouterProbe = Pick<IpcRouter, 'register'> & {
    resolveReferenceFolder(
      taskId: string,
      referenceId: string,
    ): ReturnType<SqlitePersistenceClient['getProjectReferenceFolderRoot']>;
    evaluateToolPermission(
      request: ToolAuthorizationRequest,
      capability: Capability,
      signal?: AbortSignal,
    ): ReturnType<Evaluate>;
    dispatchManagedRuntimeTool(
      taskId: string,
      turnId: string,
      request: RuntimeToolRequest,
      signal: AbortSignal,
    ): Promise<unknown>;
  };
  const router = Object.create(IpcRouter.prototype) as RouterProbe;
  const projectPermissions = new ProjectPermissionTrust(
    persistence,
    persistence.permissionRulesHome,
  );
  const broker = new PermissionBroker(
    persistence,
    undefined,
    projectPermissions,
    (taskId, referenceId) => router.resolveReferenceFolder(taskId, referenceId),
  );
  const approvals = new ApprovalCoordinator({
    persistence,
    now: () => new Date().toISOString(),
    expiresAt: () => new Date(Date.now() + 60_000).toISOString(),
    getCurrentPolicyEpoch: (taskId) => broker.getPolicy(taskId).policyEpoch,
    isTurnActive: (taskId, turnId) => persistence.getActiveTurnId(taskId) === turnId,
    evaluatePermission: ({ request, capability, signal }) =>
      router.evaluateToolPermission(request, capability, signal),
    publish: vi.fn(),
  });
  const managed = new ManagedCodingHarness({
    workspaceFor: (taskId, turnId) => persistence.readTurnWorkspaceSetForTask(taskId, turnId),
    rootIdentityFor: (turnId, rootId) =>
      persistence.getTurnWorkspaceRootIdentities(turnId).get(rootId),
    referenceFolderRoot: ({ taskId }, id) => router.resolveReferenceFolder(taskId, id),
    externalReadFilter: ({ taskId, turnId }, guard) =>
      broker.externalReadFilter(taskId, turnId, guard),
    referenceReadFilter: ({ taskId, turnId }, guard) =>
      broker.referenceReadFilter(taskId, turnId, guard),
    policyEpochFor: (taskId) => broker.getPolicy(taskId).policyEpoch,
    authorizer: approvals.authorizeTool.bind(approvals),
  });
  const origin = 'http://localhost:5173';
  const webContents = { id: 9, once: vi.fn() };
  const frame = {
    url: origin,
    get top() {
      return this;
    },
  };
  const launched = vi.fn<RuntimeHostClient['start']>(() => true);
  const onFailure = vi.fn();
  const resources = new TurnStreamingResources(vi.fn());
  const reviewModel = vi.fn(async () => 'ALLOW_ONCE');
  Object.assign(router, {
    persistence,
    window: { webContents },
    trustedRendererOrigin: origin,
    mailbox: new TaskMailbox(),
    updateInstallMutationGate: new UpdateInstallMutationGate(),
    managedCodingHarness: managed,
    projectPermissionTrust: projectPermissions,
    permissionBroker: broker,
    autoReviewer: AutoReviewer.createProduction(() => ({
      name: 'test-reviewer',
      generate: reviewModel,
    })),
    turnStreamingResources: resources,
    codexRuntime: { start: launched },
    assertChatAiConnected: async () => undefined,
    resolveTurnSkills: async () => [],
    pushRuntimeStatus: vi.fn(),
    rememberTaskTitleRequest: vi.fn(),
    publish: vi.fn(),
    handleRuntimeFailure: onFailure,
    pendingPermissionChanges: new Set(),
    canceledRuntimeTurns: new Set(),
    quarantinedRuntimeTasks: new Set(),
    quarantinedRuntimeKinds: new Set(),
    turnLogCategoryByTurn: new Map(),
    turnLogStartedAtByTurn: new Map(),
    turnLogRuntimeByTurn: new Map(),
    turnRuntimes: new Map(),
    turnWorkspaceByTurn: new Map(),
    baselinesByTurn: new Map(),
    runtimeDiagnosticContextByTurn: new Map(),
    attachmentCapabilityByTurn: new Map(),
    managedWorkerCall: new Map(),
    managedWorkerTurn: new Map(),
    teamMcpBridge: { unregister: vi.fn() },
  });
  ipc.handle.mockClear();
  router.register();
  const invoke = (channel: string, payload: object, taskId?: string) => {
    const handler = ipc.handle.mock.calls.find(([name]) => name === channel)?.[1];
    if (!handler) throw new Error(`Missing IPC handler for ${channel}`);
    return handler(
      { sender: webContents, senderFrame: frame },
      { requestId: randomUUID(), operationId: randomUUID(), taskId, payload },
    );
  };
  return { router, invoke, launched, onFailure, resources, approvals, reviewModel };
}

if (runsWithElectronAbi)
  describe('Project persistence', () => {
    it.each(['full', 'ask', 'auto'] as const)(
      'reads outside a Project through the real %s IPC permission path',
      async (preset) => {
        const { persistence } = createPersistence();
        const outside = referenceFixtureDirectory();
        const path = join(outside, 'notes.txt');
        writeFileSync(path, 'ordinary external notes');
        const task = persistence.createTask('External reader', false);
        persistence.setRuntime('codex');
        persistence.setAccessPreset(task.id, preset);
        const h = referenceTurnRouter(persistence);
        vi.stubEnv('SPRINT_CODER_LEADER_MCP', '0');
        try {
          const started = await h.invoke(
            IPC_CHANNELS.turnsStart,
            {
              taskId: task.id,
              text: 'Read external notes.',
              attachmentIds: [],
              attachmentSelectionIdentity: null,
            },
            task.id,
          );
          expect(started.ok, JSON.stringify(started.error)).toBe(true);
          await vi.waitFor(() => expect(h.launched).toHaveBeenCalledOnce());
          const [, turnId, , workspace, , catalog] = h.launched.mock.calls[0]!;
          expect(workspace).toMatchObject({ roots: [] });
          for (const stage of ['understanding', 'planning', 'executing'] as const)
            persistence.changeStage(task.id, turnId, stage);
          expect(catalog.entries.map(({ providerName }) => providerName)).toEqual(
            expect.arrayContaining(['read_external_file', 'list_external_directory']),
          );
          const pending = h.router.dispatchManagedRuntimeTool(
            task.id,
            turnId,
            {
              toolName: 'read_external_file',
              arguments: { path },
              callId: randomUUID(),
              catalogDigest: catalog.digest,
            },
            AbortSignal.timeout(3_000),
          );
          if (preset === 'ask') {
            await vi.waitFor(() =>
              expect(persistence.listPendingApprovals(task.id)).toHaveLength(1),
            );
            const [card] = persistence.listPendingApprovals(task.id);
            expect(card).toMatchObject({
              toolName: 'read_external_file',
              capability: 'filesystem.external.read',
              target: path,
            });
            h.approvals.dispose();
            await expect(pending).rejects.toThrow();
          } else {
            await expect(pending).resolves.toMatchObject({ content: 'ordinary external notes' });
            expect(persistence.listPendingApprovals(task.id)).toEqual([]);
          }
          expect(h.reviewModel).toHaveBeenCalledTimes(preset === 'auto' ? 1 : 0);
        } finally {
          vi.unstubAllEnvs();
          h.approvals.dispose();
          h.resources.dispose();
          persistence.close();
        }
      },
    );

    it.each(
      (['full', 'auto'] as const).flatMap((preset) =>
        (['global', 'workspace'] as const).map((scope) => ({ preset, scope })),
      ),
    )(
      'denies external documents through $preset IPC with $scope Read rules',
      async ({ preset, scope }) => {
        const globalHome = referenceFixtureDirectory();
        const { persistence } = createPersistence(globalHome);
        const root = referenceFixtureDirectory();
        mkdirSync(join(root, 'src'));
        const path = join(root, 'src', 'notes.txt');
        writeFileSync(path, 'ordinary external notes');
        const binding = await workspaceMutationBinding(root);
        const project = persistence.createProject({
          name: 'External rules',
          folders: [{ ...binding, path: binding.canonicalPath, label: 'root', role: 'primary' }],
        });
        const settingsRoot = join(scope === 'global' ? globalHome : root, '.sprint-coder');
        mkdirSync(settingsRoot, { recursive: true });
        writeFileSync(
          join(settingsRoot, 'settings.json'),
          JSON.stringify({
            permissions: { deny: [scope === 'global' ? 'Read(notes.txt)' : 'Read(src/**)'] },
          }),
        );
        const task = persistence.createTask(
          'External denial',
          false,
          scope === 'workspace' ? project.id : undefined,
        );
        persistence.setRuntime('codex');
        persistence.setAccessPreset(task.id, preset);
        const h = referenceTurnRouter(persistence);
        vi.stubEnv('SPRINT_CODER_LEADER_MCP', '0');
        try {
          const started = await h.invoke(
            IPC_CHANNELS.turnsStart,
            {
              taskId: task.id,
              text: 'Read notes.',
              attachmentIds: [],
              attachmentSelectionIdentity: null,
            },
            task.id,
          );
          expect(started.ok, JSON.stringify(started.error)).toBe(true);
          await vi.waitFor(() => expect(h.launched).toHaveBeenCalledOnce());
          const [, turnId, , , , catalog] = h.launched.mock.calls[0]!;
          for (const stage of ['understanding', 'planning', 'executing'] as const)
            persistence.changeStage(task.id, turnId, stage);
          await expect(
            h.router.dispatchManagedRuntimeTool(
              task.id,
              turnId,
              {
                toolName: 'read_external_file',
                arguments: { path },
                callId: randomUUID(),
                catalogDigest: catalog.digest,
              },
              AbortSignal.timeout(3_000),
            ),
          ).rejects.toThrow();
          expect(h.reviewModel).not.toHaveBeenCalled();
          expect(persistence.listPendingApprovals(task.id)).toEqual([]);
        } finally {
          vi.unstubAllEnvs();
          h.approvals.dispose();
          h.resources.dispose();
          persistence.close();
        }
      },
    );

    it('lets the next ordinary Turn read the selected reference without using it as a workspace', async () => {
      const { persistence } = createPersistence();
      const reference = referenceFixtureDirectory();
      const notes = 'The test build starts on Monday.';
      writeFileSync(join(reference, 'notes.md'), notes);
      const project = persistence.createProject('Reference project');
      const task = persistence.createTask('Reference reader', false, project.id);
      persistence.setRuntime('codex');
      const h = referenceTurnRouter(persistence);
      vi.stubEnv('SPRINT_CODER_LEADER_MCP', '0');
      ipc.pickFolder.mockResolvedValueOnce({ canceled: false, filePaths: [reference] });
      try {
        const selected = await h.invoke(IPC_CHANNELS.projectsReferenceFoldersPick, {
          projectId: project.id,
        });
        expect(selected).toMatchObject({
          ok: true,
          value: { added: [{ id: expect.any(String) }], canceled: false },
        });
        const [registered] = persistence.listProjectReferenceFolders(project.id);
        expect(selected.value.added).toEqual([registered]);
        expect(persistence.getEffectiveWorkspaceSet(task.id).roots).toEqual([]);
        const started = await h.invoke(
          IPC_CHANNELS.turnsStart,
          {
            taskId: task.id,
            text: 'Read the selected notes.',
            attachmentIds: [],
            attachmentSelectionIdentity: null,
          },
          task.id,
        );
        expect(started.ok, JSON.stringify(started.error)).toBe(true);
        expect(started.value.turnId).toEqual(expect.any(String));
        await vi.waitFor(() => expect(h.launched).toHaveBeenCalledOnce());
        expect(h.onFailure).not.toHaveBeenCalled();
        const [, turnId, , workspace, , catalog] = h.launched.mock.calls[0]!;
        expect(turnId).toBe(started.value.turnId);
        expect(workspace).toMatchObject({ roots: [], primaryRootId: null });
        const names = catalog.entries.map(({ providerName }) => providerName);
        expect(names).toContain('read_reference_file');
        for (const outsideWorkspaceTool of [
          'read_file',
          'create_file',
          'apply_patch',
          'exec_command',
        ])
          expect(names).not.toContain(outsideWorkspaceTool);
        const call = (toolName: string, args: object) =>
          h.router.dispatchManagedRuntimeTool(
            task.id,
            turnId,
            {
              toolName,
              arguments: args,
              callId: randomUUID(),
              catalogDigest: catalog.digest,
            },
            AbortSignal.timeout(3_000),
          );
        await expect(call('list_reference_folders', {})).resolves.toEqual({
          folders: [registered],
        });
        await expect(
          call('read_reference_file', { referenceId: registered!.id, path: 'notes.md' }),
        ).resolves.toEqual({
          referenceId: registered!.id,
          path: 'notes.md',
          encoding: 'utf-8',
          content: notes,
          truncated: false,
        });
        await expect(
          call('read_reference_file', { referenceId: randomUUID(), path: 'notes.md' }),
        ).rejects.toThrow();
      } finally {
        vi.unstubAllEnvs();
        h.resources.dispose();
        persistence.close();
      }
    });

    it('migrates v110 to empty reference-folder receipts without changing existing Projects', () => {
      const { persistence, path } = createPersistence();
      const existing = persistence.createProject('Old Project');
      persistence.close();
      const legacy = new Database(path);
      try {
        legacy.exec(
          'DROP TABLE project_reference_folders; DELETE FROM schema_migrations WHERE version = 111;',
        );
      } finally {
        legacy.close();
      }
      const migrated = new SqlitePersistenceClient(path);
      try {
        expect(migrated.listProjects()).toEqual([existing]);
        expect(migrated.listProjectReferenceFolders(existing.id)).toEqual([]);
      } finally {
        migrated.close();
      }
    });

    it('persists only project-scoped read-only reference folders and revokes their old receipt', async () => {
      const { persistence, path } = createPersistence();
      const directory = referenceFixtureDirectory();
      const external = join(directory, 'external');
      const work = join(directory, 'work');
      mkdirSync(external);
      mkdirSync(work);
      const project = persistence.createProject({
        name: 'A',
        folders: [
          {
            ...(await projectFolderIdentity(work)),
            path: work,
            role: 'primary',
            label: 'work',
          },
        ],
      });
      const other = persistence.createProject('B');
      const task = persistence.createTask('Scoped', false, project.id);
      const projectsWithTask = persistence.listProjects();
      let grantedId: string;
      try {
        const original = persistence.getEffectiveWorkspaceSet(task.id);
        const originalInstruction = persistence.getProjectInstruction(project.id);
        const result = persistence.addProjectReferenceFolders(project.id, [external, external]);
        expect(result).toEqual({
          added: [{ id: expect.any(String), label: 'external' }],
          alreadyRegistered: 1,
          skipped: 0,
        });
        grantedId = result.added[0]!.id;
        expect(persistence.getProjectInstruction(project.id)).toEqual({
          ...originalInstruction,
          contextEpoch: originalInstruction.contextEpoch + 1,
        });
        expect(persistence.listProjects()).toEqual(projectsWithTask);
        expect(persistence.getEffectiveWorkspaceSet(task.id)).toEqual(original);
        expect(persistence.getProjectReferenceFolderRoot(other.id, grantedId)).toBeNull();
        expect(() => persistence.removeProjectReferenceFolder(other.id, grantedId)).toThrow(
          'Reference folder not found',
        );
      } finally {
        persistence.close();
      }
      const reopened = new SqlitePersistenceClient(path);
      try {
        expect(reopened.listProjectReferenceFolders(project.id)).toEqual([
          { id: grantedId, label: 'external' },
        ]);
        expect(reopened.getProjectReferenceFolderRoot(project.id, grantedId)).toEqual({
          path: external,
          identityDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
        });
        renameSync(external, join(directory, 'old-external'));
        mkdirSync(external);
        expect(reopened.getProjectReferenceFolderRoot(project.id, grantedId)).toBeNull();
        expect(reopened.addProjectReferenceFolders(project.id, [external])).toEqual({
          added: [],
          alreadyRegistered: 0,
          skipped: 1,
        });
        const beforeRemoval = reopened.getProjectInstruction(project.id);
        reopened.removeProjectReferenceFolder(project.id, grantedId);
        expect(reopened.getProjectInstruction(project.id)).toEqual({
          ...beforeRemoval,
          contextEpoch: beforeRemoval.contextEpoch + 1,
        });
        expect(reopened.listProjects()).toEqual(projectsWithTask);
        const next = reopened.addProjectReferenceFolders(project.id, [external]).added[0]!;
        expect(next.id).not.toBe(grantedId);
        expect(reopened.getProjectReferenceFolderRoot(project.id, grantedId)).toBeNull();
        expect(reopened.getProjectReferenceFolderRoot(project.id, next.id)?.path).toBe(external);
      } finally {
        reopened.close();
      }
    });

    it('binds a prepared reference selection to its active Task and uses it once', () => {
      const { persistence } = createPersistence();
      try {
        const folder = referenceFixtureDirectory();
        const project = persistence.createProject('Approved reference');
        const task = persistence.createTask('Approval task', false, project.id);
        const other = persistence.createTask('Other task', false, project.id);
        const turn = persistence.startTurn(task.id, 'Add a reference');
        const otherTurn = persistence.startTurn(other.id, 'Read another reference');
        const binding = {
          taskId: task.id,
          turnId: turn.turnId,
          projectId: project.id,
          expectedProjectRevision: project.revision,
          expectedPolicyEpoch: persistence.getPermissionPolicy(task.id).policyEpoch,
        };
        const selection = persistence.prepareProjectReferenceFolderSelection(
          [folder, folder, 'relative-path'],
          binding,
        );
        expect(selection.folders).toHaveLength(2);
        expect(selection.skipped).toBe(1);
        expect(persistence.listProjectReferenceFolders(project.id)).toEqual([]);
        expect(() =>
          persistence.addApprovedProjectReferenceFolders({
            ...binding,
            taskId: other.id,
            turnId: otherTurn.turnId,
            selection,
          }),
        ).toThrow(ProjectConflictError);
        expect(() =>
          persistence.addApprovedProjectReferenceFolders({
            ...binding,
            selection: { ...selection },
          }),
        ).toThrow(ProjectConflictError);
        const approved = { ...binding, selection };
        const result = persistence.addApprovedProjectReferenceFolders(approved);
        expect(result).toMatchObject({ alreadyRegistered: 1, skipped: 1 });
        expect(result.added).toHaveLength(1);
        expect(persistence.listProjectReferenceFolders(project.id)).toEqual(result.added);
        expect(() => persistence.addApprovedProjectReferenceFolders(approved)).toThrow(
          ProjectConflictError,
        );
      } finally {
        persistence.close();
      }
    });

    it.each([
      'folder replacement',
      'policy change',
      'Project change',
      'Turn cancellation',
    ] as const)('leaves no saved references when the selection is stale after %s', (change) => {
      const { persistence } = createPersistence();
      try {
        const directory = referenceFixtureDirectory();
        const first = join(directory, 'first');
        const second = join(directory, 'second');
        mkdirSync(first);
        mkdirSync(second);
        const project = persistence.createProject('Reference selection');
        const task = persistence.createTask('Approval task', false, project.id);
        const turn = persistence.startTurn(task.id, 'Add references');
        const binding = {
          taskId: task.id,
          turnId: turn.turnId,
          projectId: project.id,
          expectedProjectRevision: project.revision,
          expectedPolicyEpoch: persistence.getPermissionPolicy(task.id).policyEpoch,
        };
        const selection = persistence.prepareProjectReferenceFolderSelection(
          [first, second],
          binding,
        );
        if (change === 'folder replacement') {
          renameSync(second, join(directory, 'original'));
          mkdirSync(second);
        } else if (change === 'policy change') {
          const current = persistence.getPermissionPolicy(task.id);
          persistence.setAccessPreset(
            task.id,
            current.preset === 'ask' ? 'auto' : 'ask',
            current.policyEpoch,
          );
        } else if (change === 'Project change') {
          persistence.updateProject({
            projectId: project.id,
            expectedRevision: project.revision,
            name: 'Changed Project',
          });
        } else {
          persistence.cancelTurn(task.id, turn.turnId);
        }
        expect(() =>
          persistence.addApprovedProjectReferenceFolders({ ...binding, selection }),
        ).toThrow(ProjectConflictError);
        expect(persistence.listProjectReferenceFolders(project.id)).toEqual([]);
      } finally {
        persistence.close();
      }
    });

    it('limits reference folders and skips protected, aliased, non-directory and relative selections', () => {
      const { persistence } = createPersistence();
      const directory = referenceFixtureDirectory();
      const project = persistence.createProject('Bounded references');
      const choices = Array.from({ length: 17 }, (_, index) => join(directory, `folder-${index}`));
      for (const path of choices) mkdirSync(path);
      const protectedPath = join(directory, '.ssh');
      mkdirSync(protectedPath);
      const file = join(directory, 'file.txt');
      writeFileSync(file, 'test');
      const link = join(directory, 'alias');
      symlinkSync(choices[0]!, link, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        const first = persistence.addProjectReferenceFolders(project.id, [
          ...choices.slice(0, 15),
          protectedPath,
          file,
          link,
          'relative-folder',
        ]);
        expect(first).toMatchObject({ alreadyRegistered: 0, skipped: 4 });
        expect(first.added).toHaveLength(15);
        const partial = persistence.addProjectReferenceFolders(project.id, [
          choices[0]!,
          ...choices.slice(15),
        ]);
        expect(partial).toMatchObject({
          alreadyRegistered: 1,
          skipped: 1,
          added: [{ label: 'folder-15' }],
        });
        expect(persistence.listProjectReferenceFolders(project.id)).toEqual([
          ...first.added,
          ...partial.added,
        ]);
      } finally {
        persistence.close();
      }
    });

    it('migrates v57 databases through explicit memory and provenance schemas', () => {
      const { persistence, path } = createPersistence();
      persistence.createProject('pre-memory');
      persistence.close();
      const legacy = new Database(path);
      legacy.exec(`
        DROP INDEX project_memories_project_order_idx;
        DROP TABLE project_memories;
        DELETE FROM schema_migrations WHERE version IN (58, 59);
      `);
      legacy.close();
      const migrated = new SqlitePersistenceClient(path);
      const inspection = new Database(path, { readonly: true });
      expect(
        inspection.prepare('SELECT checksum FROM schema_migrations WHERE version = 58').get(),
      ).toEqual({ checksum: 'project-context-hub-v58-explicit-memory' });
      expect(
        inspection.prepare('SELECT checksum FROM schema_migrations WHERE version = 59').get(),
      ).toEqual({ checksum: 'project-context-hub-v59-memory-provenance' });
      expect(inspection.prepare("PRAGMA table_info('project_memories')").all()).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'created_by' })]),
      );
      inspection.close();
      migrated.close();
    });

    it('migrates v56 databases to the v57 Project reference schema', () => {
      const { persistence, path } = createPersistence();
      persistence.createProject('pre-reference');
      persistence.close();
      const legacy = new Database(path);
      legacy.exec(`
        DROP INDEX project_references_source_task_idx;
        DROP INDEX project_references_project_order_idx;
        DROP TABLE project_references;
        DELETE FROM schema_migrations WHERE version = 57;
      `);
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      const inspection = new Database(path, { readonly: true });
      expect(
        inspection.prepare('SELECT checksum FROM schema_migrations WHERE version = 57').get(),
      ).toEqual({ checksum: 'project-context-hub-v57-reference-files' });
      expect(
        inspection
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_references'",
          )
          .get(),
      ).toEqual({ name: 'project_references' });
      inspection.close();
      migrated.close();
    });

    it('migrates a v54 Task to an unassigned v55 Task', () => {
      const { persistence, path } = createPersistence();
      const legacyTask = persistence.createTask('v54 task');
      persistence.close();

      const legacy = new Database(path);
      legacy.pragma('foreign_keys = OFF');
      legacy.exec(`
      DROP INDEX tasks_project_activity_idx;
      ALTER TABLE tasks DROP COLUMN project_id;
      DROP TABLE projects;
      DELETE FROM schema_migrations WHERE version = 55;
    `);
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      expect(migrated.getTask(legacyTask.id).projectId).toBeNull();
      const versions = new Database(path, { readonly: true });
      expect(
        versions.prepare('SELECT checksum FROM schema_migrations WHERE version = 55').get(),
      ).toEqual({ checksum: 'project-context-hub-v55-project-core' });
      expect(versions.pragma('foreign_key_check')).toEqual([]);
      versions.close();
      migrated.close();
    });

    it('migrates a v59 Project without inferring roots and preserves its legacy Task Workspace', () => {
      const { persistence, path } = createPersistence();
      const project = persistence.createProject('v59 Project');
      const task = persistence.createTask('legacy Workspace', false, project.id);
      const turn = persistence.startTurn(task.id, 'legacy history');
      persistence.cancelTurn(task.id, turn.turnId);
      const team = persistence.promoteTaskToTeam(task.id);
      persistence.close();

      const legacy = new Database(path);
      legacy.pragma('foreign_keys = OFF');
      legacy
        .prepare(
          `UPDATE tasks SET workspace_path = ?, mutation_scope_key = ?,
             mutation_root_identity_digest = ? WHERE id = ?`,
        )
        .run('/tmp/legacy-project-workspace', 'a'.repeat(64), 'b'.repeat(64), task.id);
      legacy.exec(`
        DROP TABLE turn_workspace_roots;
        DROP TABLE turn_workspace_sets;
        DROP INDEX project_references_project_root_idx;
        DROP INDEX project_references_source_task_idx;
        DROP INDEX project_references_project_order_idx;
        DROP INDEX project_references_root_path_idx;
        DROP INDEX project_references_task_path_idx;
        ALTER TABLE project_references RENAME TO project_references_v60;
        CREATE TABLE project_references (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
          relative_path TEXT NOT NULL CHECK (length(relative_path) >= 1 AND length(relative_path) <= 1024),
          registered_root_identity TEXT NOT NULL CHECK (length(registered_root_identity) = 64),
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
          last_sealed_digest TEXT CHECK (last_sealed_digest IS NULL OR length(last_sealed_digest) = 64),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(project_id, source_task_id, relative_path)
        );
        INSERT INTO project_references(
          id, project_id, source_task_id, relative_path, registered_root_identity,
          enabled, revision, last_sealed_digest, created_at, updated_at
        ) SELECT id, project_id, source_task_id, relative_path, registered_root_identity,
            enabled, revision, last_sealed_digest, created_at, updated_at
          FROM project_references_v60 WHERE source_task_id IS NOT NULL;
        DROP TABLE project_references_v60;
        CREATE INDEX project_references_project_order_idx
          ON project_references(project_id, created_at, id);
        CREATE INDEX project_references_source_task_idx
          ON project_references(source_task_id, id);
        DROP INDEX project_workspace_roots_project_order_idx;
        DROP INDEX project_workspace_roots_primary_idx;
        DROP TABLE project_workspace_roots;
        ALTER TABLE tasks DROP COLUMN legacy_project_workspace_fallback;
        ALTER TABLE projects DROP COLUMN workspace_roots_configured;
        DELETE FROM schema_migrations WHERE version IN (60, 106);
      `);
      legacy.close();

      const migrated = new SqlitePersistenceClient(path);
      expect(migrated.listProjects()).toContainEqual(
        expect.objectContaining({ id: project.id, folderCount: 0, primaryFolder: null }),
      );
      expect(migrated.listProjectFolders(project.id)).toEqual([]);
      expect(migrated.getEffectiveWorkspaceSet(task.id)).toMatchObject({
        source: 'task',
        projectId: project.id,
        primaryRootId: task.id,
        roots: [expect.objectContaining({ path: '/tmp/legacy-project-workspace' })],
      });
      expect(migrated.getWorkspace(task.id)).toBe('/tmp/legacy-project-workspace');
      expect(migrated.getTaskLeader(task.id).teamId).toBe(team.id);
      expect(migrated.listMessages(task.id)).toEqual(
        expect.arrayContaining([expect.objectContaining({ turnId: turn.turnId })]),
      );
      const explicitlyEmpty = migrated.replaceProjectFolders({
        projectId: project.id,
        expectedRevision: project.revision,
        folders: [],
      });
      expect(explicitlyEmpty).toMatchObject({ folderCount: 0, primaryFolder: null });
      expect(migrated.getEffectiveWorkspaceSet(task.id)).toMatchObject({
        source: 'none',
        roots: [],
      });
      expect(migrated.getWorkspace(task.id)).toBeNull();
      const inspection = new Database(path, { readonly: true });
      expect(
        inspection.prepare('SELECT checksum FROM schema_migrations WHERE version = 60').get(),
      ).toEqual({ checksum: 'project-multi-folder-v60-foundation' });
      expect(inspection.pragma('foreign_key_check')).toEqual([]);
      inspection.close();
      migrated.close();
    });

    it('creates, updates, archives, and restores Projects with revision CAS', () => {
      const { persistence } = createPersistence();
      const created = persistence.createProject('  同名 Project  ');
      const duplicate = persistence.createProject('同名 Project');

      expect(created).toMatchObject({
        name: '同名 Project',
        archived: false,
        revision: 1,
        taskCount: 0,
      });
      expect(duplicate.id).not.toBe(created.id);

      const renamed = persistence.updateProject({
        projectId: created.id,
        expectedRevision: 1,
        name: '更新後',
      });
      expect(renamed).toMatchObject({ name: '更新後', revision: 2 });
      expect(
        persistence.updateProject({
          projectId: created.id,
          expectedRevision: 2,
          name: '更新後',
        }),
      ).toMatchObject({ revision: 2 });
      expect(() =>
        persistence.updateProject({
          projectId: created.id,
          expectedRevision: 1,
          archived: true,
        }),
      ).toThrow(ProjectConflictError);

      const archived = persistence.updateProject({
        projectId: created.id,
        expectedRevision: 2,
        archived: true,
      });
      expect(archived).toMatchObject({ archived: true, revision: 3 });
      const existingTask = persistence.createTask('existing before archive');
      persistence.assignTaskToProject({
        projectId: duplicate.id,
        taskId: existingTask.id,
        expectedProjectId: null,
      });
      const archivedDuplicate = persistence.updateProject({
        projectId: duplicate.id,
        expectedRevision: duplicate.revision,
        archived: true,
      });
      expect(
        persistence.assignTaskToProject({
          projectId: archivedDuplicate.id,
          taskId: existingTask.id,
          expectedProjectId: archivedDuplicate.id,
        }).projectId,
      ).toBe(archivedDuplicate.id);
      expect(
        persistence.updateProject({
          projectId: created.id,
          expectedRevision: 3,
          archived: false,
        }),
      ).toMatchObject({ archived: false, revision: 4 });
      persistence.close();
    });

    it('stores up to 64 folders (migration v112), seals them into a Turn, and rejects a 65th', () => {
      const { persistence, path } = createPersistence();
      const folders = (count: number) =>
        Array.from({ length: count }, (_, index) => {
          const folder = `/tmp/limit-root-${index}`;
          const digest = createHash('sha256').update(folder).digest('hex');
          return {
            path: folder,
            canonicalPath: folder,
            label: `root-${index}`,
            role: index === 0 ? ('primary' as const) : ('secondary' as const),
            workspaceKey: digest,
            rootIdentityDigest: digest,
          };
        });
      expect(() => persistence.createProject({ name: 'Too many', folders: folders(65) })).toThrow(
        'Project folder limit reached',
      );
      const project = persistence.createProject({ name: 'Many roots', folders: folders(64) });
      expect(project.folderCount).toBe(64);
      const task = persistence.createTask('Project Task', false, project.id);
      const started = persistence.startTurn(task.id, 'use all folders');
      expect(started.workspaceSet?.roots).toHaveLength(64);
      persistence.close();

      // Run v112 again over the stored rows: they survive the rebuild and every key still resolves.
      const db = new Database(path);
      try {
        db.exec('DELETE FROM schema_migrations WHERE version = 112;');
      } finally {
        db.close();
      }
      const migrated = new SqlitePersistenceClient(path);
      try {
        expect(migrated.listProjectFolders(project.id)).toHaveLength(64);
        expect(migrated.listProjectFolders(project.id).at(-1)).toMatchObject({ ordinal: 63 });
      } finally {
        migrated.close();
      }
      const check = new Database(path, { readonly: true });
      try {
        expect(check.pragma('foreign_key_check')).toEqual([]);
        expect(check.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(
          check.prepare('SELECT COUNT(*) AS n FROM turn_workspace_roots').get() as { n: number },
        ).toEqual({ n: 64 });
        const indexes = (
          check
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'project_workspace_roots' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            )
            .all() as { name: string }[]
        ).map(({ name }) => name);
        expect(indexes).toEqual([
          'project_workspace_roots_primary_idx',
          'project_workspace_roots_project_order_idx',
          'project_workspace_roots_project_path_idx',
        ]);
      } finally {
        check.close();
      }
    });

    it('stores ordered folders with one Primary and resolves them for Project Tasks', () => {
      const { persistence } = createPersistence();
      const primaryId = randomUUID();
      const secondaryId = randomUUID();
      const project = persistence.createProject({
        name: 'Multi-root',
        folders: [
          folderBinding('/tmp/project-root-a', 'primary', 'a', primaryId),
          folderBinding('/tmp/project-root-b', 'secondary', 'b', secondaryId),
        ],
      });
      const task = persistence.createTask('Project Task', false, project.id);

      expect(() =>
        persistence.setWorkspaceBinding(task.id, {
          path: '/tmp/hidden-legacy-root',
          workspaceKey: 'c'.repeat(64),
          rootIdentityDigest: 'd'.repeat(64),
        }),
      ).toThrow('Project Tasks use the Project Workspace');
      expect(persistence.getWorkspace(task.id)).toBeNull();

      expect(project).toMatchObject({
        folderCount: 2,
        primaryFolder: { id: primaryId, path: '/tmp/project-root-a' },
      });
      expect(persistence.listProjectFolders(project.id)).toEqual([
        expect.objectContaining({ id: primaryId, role: 'primary', ordinal: 0 }),
        expect.objectContaining({ id: secondaryId, role: 'secondary', ordinal: 1 }),
      ]);
      expect(persistence.getEffectiveWorkspaceSet(task.id)).toMatchObject({
        source: 'project',
        projectId: project.id,
        primaryRootId: primaryId,
        roots: [
          expect.objectContaining({ rootId: primaryId, path: '/tmp/project-root-a' }),
          expect.objectContaining({ rootId: secondaryId, path: '/tmp/project-root-b' }),
        ],
      });
      const started = persistence.startTurn(task.id, 'use the sealed multi-root runtime');
      expect(started.workspaceSet).toMatchObject({
        source: 'project',
        primaryRootId: primaryId,
        roots: [
          expect.objectContaining({ rootId: primaryId }),
          expect.objectContaining({ rootId: secondaryId }),
        ],
      });
      expect(persistence.readTurnWorkspaceSet(started.turnId)).toEqual(started.workspaceSet);
      persistence.close();
    });

    it('refreshes a remounted Project root across database reopen without relinking', async () => {
      const { persistence, path } = createPersistence();
      const original = {
        ...folderBinding('/tmp/reboot-root', 'primary', 'a'),
        persistentIdentityDigest: 'f'.repeat(64),
      };
      const project = persistence.createProject({ name: 'Reboot', folders: [original] });
      const task = persistence.createTask('After reboot', false, project.id);
      const rootId = persistence.listProjectFolders(project.id)[0]!.id;
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      const current = { ...original, ...folderBinding(original.path, 'primary', 'b') };
      await reopened.reconcileProjectFolderIdentities(async () => current);
      expect(reopened.getProjectFolderRootIdentities(project.id).get(rootId)).toBe('b'.repeat(64));
      const turn = reopened.startTurn(task.id, 'こんにちは');
      expect(reopened.getTurnWorkspaceRootIdentities(turn.turnId).get(rootId)).toBe('b'.repeat(64));
      reopened.close();
    });

    it('refreshes swapped runtime identities without transient uniqueness conflicts', async () => {
      const { persistence } = createPersistence();
      const first = {
        ...folderBinding('/tmp/swap-a', 'primary', 'a'),
        persistentIdentityDigest: 'c'.repeat(64),
      };
      const second = {
        ...folderBinding('/tmp/swap-b', 'secondary', 'b'),
        persistentIdentityDigest: 'd'.repeat(64),
      };
      const project = persistence.createProject({
        name: 'Device number swap',
        folders: [first, second],
      });
      const originalRoots = persistence.listProjectFolders(project.id);
      await persistence.reconcileProjectFolderIdentities(async (path) =>
        path === first.path
          ? {
              ...first,
              workspaceKey: second.workspaceKey,
              rootIdentityDigest: second.rootIdentityDigest,
            }
          : {
              ...second,
              workspaceKey: first.workspaceKey,
              rootIdentityDigest: first.rootIdentityDigest,
            },
      );
      expect(persistence.listProjectFolders(project.id).map(({ id }) => id)).toEqual(
        originalRoots.map(({ id }) => id),
      );
      expect([...persistence.getProjectFolderRootIdentities(project.id).values()]).toEqual([
        second.rootIdentityDigest,
        first.rootIdentityDigest,
      ]);
      persistence.close();
    });

    it('rolls back staged identities when a final registration update fails', async () => {
      const { persistence, path } = createPersistence();
      const first = {
        ...folderBinding('/tmp/rollback-a', 'primary', 'a'),
        persistentIdentityDigest: 'c'.repeat(64),
      };
      const second = {
        ...folderBinding('/tmp/rollback-b', 'secondary', 'b'),
        persistentIdentityDigest: 'd'.repeat(64),
      };
      const project = persistence.createProject({
        name: 'Atomic remount',
        folders: [first, second],
      });
      const original = [...persistence.getProjectFolderRootIdentities(project.id)];
      const inspection = new Database(path);
      inspection.exec(`CREATE TRIGGER refuse_final_identity
        BEFORE UPDATE OF root_identity_digest ON project_workspace_roots
        WHEN NEW.root_identity_digest = '${first.rootIdentityDigest}'
        BEGIN SELECT RAISE(ABORT, 'fixture_final_identity_rejected'); END;`);
      inspection.close();
      await expect(
        persistence.reconcileProjectFolderIdentities(async (folderPath) =>
          folderPath === first.path
            ? {
                ...first,
                workspaceKey: second.workspaceKey,
                rootIdentityDigest: second.rootIdentityDigest,
              }
            : {
                ...second,
                workspaceKey: first.workspaceKey,
                rootIdentityDigest: first.rootIdentityDigest,
              },
        ),
      ).rejects.toThrow('fixture_final_identity_rejected');
      expect([...persistence.getProjectFolderRootIdentities(project.id)]).toEqual(original);
      expect(persistence.listProjects()[0]!.revision).toBe(project.revision);
      persistence.close();
    });

    it.runIf(process.platform === 'darwin')(
      'refreshes actual native APFS evidence after a device-number-only change and keeps references usable',
      async () => {
        const { persistence, path } = createPersistence();
        const rootPath = mkdtempSync(join(tmpdir(), 'sc-device-reboot-'));
        directories.push(rootPath);
        writeFileSync(join(rootPath, 'README.md'), '# Still the same folder');
        const current = await projectFolderIdentity(rootPath);
        expect(current.persistentIdentityDigest).toMatch(/^[a-f0-9]{64}$/u);
        const project = persistence.createProject({
          name: 'Native reboot',
          folders: [
            {
              ...current,
              path: current.canonicalPath,
              label: 'root',
              role: 'primary',
            },
          ],
        });
        const rootId = persistence.listProjectFolders(project.id)[0]!.id;
        persistence.addProjectReference({
          projectId: project.id,
          projectRootId: rootId,
          relativePath: 'README.md',
          registeredRootIdentity: current.rootIdentityDigest,
        });
        persistence.close();
        const stat = lstatSync(current.canonicalPath, { bigint: true });
        const oldIdentity = createHash('sha256')
          .update(
            JSON.stringify([
              'workspace-root-v2',
              String(stat.dev + 1n),
              String(stat.ino),
              'directory',
            ]),
          )
          .digest('hex');
        const oldKey = createHash('sha256')
          .update(JSON.stringify(['workspace-mutation-v2', oldIdentity]))
          .digest('hex');
        const inspection = new Database(path);
        inspection
          .prepare(
            'UPDATE project_workspace_roots SET root_identity_digest = ?, workspace_key = ? WHERE id = ?',
          )
          .run(oldIdentity, oldKey, rootId);
        inspection
          .prepare(
            'UPDATE project_references SET registered_root_identity = ? WHERE project_root_id = ?',
          )
          .run(oldIdentity, rootId);
        inspection.close();
        const reopened = new SqlitePersistenceClient(path);
        expect(reopened.listProjectReferences(project.id)[0]!.status).toBe('workspace_changed');
        await reopened.reconcileProjectFolderIdentities(projectFolderIdentity);
        expect(reopened.getProjectFolderRootIdentities(project.id).get(rootId)).toBe(
          current.rootIdentityDigest,
        );
        expect(reopened.listProjectReferences(project.id)[0]).toMatchObject({
          projectRootId: rootId,
          status: 'healthy',
        });
        reopened.close();
      },
    );

    it('enrolls a healthy legacy root once, but never trusts an already stale legacy root', async () => {
      const { persistence, path } = createPersistence();
      const original = folderBinding('/tmp/legacy-reboot', 'primary', 'a');
      const project = persistence.createProject({ name: 'Legacy reboot', folders: [original] });
      const rootId = persistence.listProjectFolders(project.id)[0]!.id;
      const current = { ...original, persistentIdentityDigest: 'f'.repeat(64) };
      await persistence.reconcileProjectFolderIdentities(async () => current);
      expect(persistence.listProjects().find(({ id }) => id === project.id)!.revision).toBe(
        project.revision,
      );
      persistence.close();
      const reopened = new SqlitePersistenceClient(path);
      const remounted = { ...current, ...folderBinding(original.path, 'primary', 'b') };
      await reopened.reconcileProjectFolderIdentities(async () => remounted);
      expect(reopened.getProjectFolderRootIdentities(project.id).get(rootId)).toBe('b'.repeat(64));
      const stale = reopened.createProject({ name: 'Stale legacy', folders: [original] });
      await reopened.reconcileProjectFolderIdentities(async () => remounted);
      expect([...reopened.getProjectFolderRootIdentities(stale.id).values()]).toEqual([
        'a'.repeat(64),
      ]);
      reopened.close();
    });

    it.each([null, 'e'.repeat(64)])(
      'refuses a changed or unavailable durable witness: %s',
      async (witness) => {
        const { persistence } = createPersistence();
        const original = {
          ...folderBinding('/tmp/replaced-root', 'primary', 'a'),
          persistentIdentityDigest: 'f'.repeat(64),
        };
        const project = persistence.createProject({ name: 'Replacement', folders: [original] });
        await persistence.reconcileProjectFolderIdentities(async () => ({
          ...original,
          ...folderBinding(original.path, 'primary', 'b'),
          persistentIdentityDigest: witness,
        }));
        expect([...persistence.getProjectFolderRootIdentities(project.id).values()]).toEqual([
          'a'.repeat(64),
        ]);
        persistence.close();
      },
    );

    it('leaves active work and historical Turn snapshots sealed to their original identities', async () => {
      const { persistence } = createPersistence();
      const original = {
        ...folderBinding('/tmp/busy-reboot', 'primary', 'a'),
        persistentIdentityDigest: 'f'.repeat(64),
      };
      const project = persistence.createProject({ name: 'Busy reboot', folders: [original] });
      const task = persistence.createTask('Active', false, project.id);
      const turn = persistence.startTurn(task.id, 'original Turn');
      const current = { ...original, ...folderBinding(original.path, 'primary', 'b') };
      await persistence.reconcileProjectFolderIdentities(async () => current);
      expect([...persistence.getProjectFolderRootIdentities(project.id).values()]).toEqual([
        'a'.repeat(64),
      ]);
      persistence.cancelTurn(task.id, turn.turnId);
      await persistence.reconcileProjectFolderIdentities(async () => current);
      expect([...persistence.getProjectFolderRootIdentities(project.id).values()]).toEqual([
        'b'.repeat(64),
      ]);
      expect([...persistence.getTurnWorkspaceRootIdentities(turn.turnId).values()]).toEqual([
        'a'.repeat(64),
      ]);
      persistence.close();
    });

    it('does not bypass a quarantined Workspace after a device-number change', async () => {
      const { persistence, path } = createPersistence();
      const original = {
        ...folderBinding('/tmp/quarantined-reboot', 'primary', 'a'),
        persistentIdentityDigest: 'f'.repeat(64),
      };
      const project = persistence.createProject({
        name: 'Quarantined reboot',
        folders: [original],
      });
      const inspection = new Database(path);
      inspection
        .prepare(
          `INSERT INTO workspace_mutation_state(
        workspace_key, root_identity_digest, state, fence, revision, last_observed_at)
        VALUES (?, ?, 'quarantined', 1, 1, ?)`,
        )
        .run(original.workspaceKey, original.rootIdentityDigest, new Date().toISOString());
      inspection.close();
      await persistence.reconcileProjectFolderIdentities(async () => ({
        ...original,
        ...folderBinding(original.path, 'primary', 'b'),
      }));
      expect([...persistence.getProjectFolderRootIdentities(project.id).values()]).toEqual([
        'a'.repeat(64),
      ]);
      persistence.close();
    });

    it('never partially refreshes a multi-root Project when another root is unreadable', async () => {
      const { persistence } = createPersistence();
      const original = {
        ...folderBinding('/tmp/multi-a', 'primary', 'a'),
        persistentIdentityDigest: 'f'.repeat(64),
      };
      const other = {
        ...folderBinding('/tmp/multi-b', 'secondary', 'c'),
        persistentIdentityDigest: 'd'.repeat(64),
      };
      const project = persistence.createProject({
        name: 'Multi reboot',
        folders: [original, other],
      });
      await persistence.reconcileProjectFolderIdentities(async (path) => {
        if (path === other.path) throw new Error('unreadable');
        return { ...original, ...folderBinding(original.path, 'primary', 'b') };
      });
      expect([...persistence.getProjectFolderRootIdentities(project.id).values()]).toEqual([
        'a'.repeat(64),
        'c'.repeat(64),
      ]);
      persistence.close();
    });

    it('omits a registered project reference when a Read rule forbids it', async () => {
      const { persistence } = createPersistence();
      const rootPath = mkdtempSync(join(tmpdir(), 'sc-reference-permissions-'));
      directories.push(rootPath);
      writeFileSync(join(rootPath, 'README.md'), '# Reference');
      const binding = await workspaceMutationBinding(rootPath);
      const project = persistence.createProject({
        name: 'Project reference rules',
        folders: [{ ...binding, path: binding.canonicalPath, label: 'root', role: 'primary' }],
      });
      persistence.addProjectReference({
        projectId: project.id,
        projectRootId: persistence.listProjectFolders(project.id)[0]!.id,
        relativePath: 'README.md',
        registeredRootIdentity: binding.rootIdentityDigest,
      });
      mkdirSync(join(rootPath, '.sprint-coder'));
      writeFileSync(
        join(rootPath, '.sprint-coder', 'settings.json'),
        JSON.stringify({ permissions: { deny: ['Read(README.md)'] } }),
      );
      const task = persistence.createTask('Reference permission', false, project.id);
      const turn = persistence.startTurn(task.id, 'Use the project');
      expect(
        persistence
          .prepareContext(task.id, turn.turnId)
          .projectItems.filter(({ kind }) => kind === 'reference'),
      ).toEqual([]);
      persistence.close();
    });

    it('keeps a referenced root on explicit same-path relink without trusting its old references', async () => {
      const { persistence } = createPersistence();
      const rootPath = mkdtempSync(join(tmpdir(), 'sc-legacy-relink-'));
      directories.push(rootPath);
      writeFileSync(join(rootPath, 'README.md'), '# Legacy reference');
      const binding = await workspaceMutationBinding(rootPath);
      const original = {
        ...binding,
        path: binding.canonicalPath,
        label: 'root',
        role: 'primary' as const,
      };
      const project = persistence.createProject({ name: 'Legacy relink', folders: [original] });
      const root = persistence.listProjectFolders(project.id)[0]!;
      persistence.addProjectReference({
        projectId: project.id,
        projectRootId: root.id,
        relativePath: 'README.md',
        registeredRootIdentity: original.rootIdentityDigest,
      });
      const previousPath = `${rootPath}-old`;
      renameSync(rootPath, previousPath);
      directories.push(previousPath);
      mkdirSync(rootPath);
      writeFileSync(join(rootPath, 'README.md'), '# Different directory');
      const replacement = await workspaceMutationBinding(rootPath);
      persistence.replaceProjectFolders({
        projectId: project.id,
        expectedRevision: persistence.listProjects().find(({ id }) => id === project.id)!.revision,
        folders: [{ ...original, ...replacement, id: root.id }],
      });
      expect(persistence.listProjectFolders(project.id)[0]!.id).toBe(root.id);
      expect(persistence.listProjectReferences(project.id)[0]).toMatchObject({
        projectRootId: root.id,
        status: 'workspace_changed',
        enabled: false,
      });
      persistence.close();
    });

    it('does not revive an unverified relinked reference when a runtime identity is reused', async () => {
      const { persistence } = createPersistence();
      const rootPath = mkdtempSync(join(tmpdir(), 'sc-reference-runtime-reuse-'));
      directories.push(rootPath);
      writeFileSync(join(rootPath, 'README.md'), '# Original reference');
      const binding = await workspaceMutationBinding(rootPath);
      const original = {
        ...binding,
        path: binding.canonicalPath,
        label: 'root',
        role: 'primary' as const,
        persistentIdentityDigest: 'c'.repeat(64),
      };
      const project = persistence.createProject({ name: 'Runtime reuse', folders: [original] });
      const root = persistence.listProjectFolders(project.id)[0]!;
      const reference = persistence.addProjectReference({
        projectId: project.id,
        projectRootId: root.id,
        relativePath: 'README.md',
        registeredRootIdentity: binding.rootIdentityDigest,
      });
      const task = persistence.createTask('After remount', false, project.id);
      // Model the other volume's intermediate registration; the later observation reuses
      // the original runtime digest, while its persistent witness still names that other volume.
      const replacement = {
        ...original,
        rootIdentityDigest: '0'.repeat(64),
        workspaceKey: '0'.repeat(64),
        persistentIdentityDigest: 'd'.repeat(64),
      };
      persistence.replaceProjectFolders({
        projectId: project.id,
        expectedRevision: persistence.listProjects().find(({ id }) => id === project.id)!.revision,
        folders: [{ ...replacement, id: root.id }],
      });
      writeFileSync(join(rootPath, 'README.md'), '# Replacement volume content');
      await persistence.reconcileProjectFolderIdentities(async () => ({
        ...original,
        persistentIdentityDigest: replacement.persistentIdentityDigest,
      }));
      const turn = persistence.startTurn(task.id, 'Use the current project');
      expect(
        persistence
          .prepareContext(task.id, turn.turnId)
          .projectItems.filter(({ kind }) => kind === 'reference'),
      ).toEqual([]);
      expect(
        persistence.listProjectReferences(project.id).find(({ id }) => id === reference.id)
          ?.enabled,
      ).toBe(false);
      persistence.close();
    });

    it('keeps name-only Project creation on the legacy Workspace flow', async () => {
      const { persistence } = createPersistence();
      const rootPath = mkdtempSync(join(tmpdir(), 'sprint-coder-legacy-project-root-'));
      directories.push(rootPath);
      const project = persistence.createProject('Legacy UI Project');
      const task = persistence.createTask('Legacy Workspace Task', false, project.id);
      const binding = await workspaceMutationBinding(rootPath);

      expect(() =>
        persistence.setWorkspaceBinding(task.id, {
          path: binding.canonicalPath,
          workspaceKey: binding.workspaceKey,
          rootIdentityDigest: binding.rootIdentityDigest,
        }),
      ).not.toThrow();
      expect(persistence.getWorkspace(task.id)).toBe(binding.canonicalPath);
      expect(persistence.getEffectiveWorkspaceSet(task.id)).toMatchObject({
        source: 'task',
        roots: [expect.objectContaining({ path: binding.canonicalPath })],
      });
      persistence.close();
    });

    it('replaces folders with revision CAS, preserves IDs by physical identity, and fixes Turn snapshots', () => {
      const { persistence } = createPersistence();
      const rootA = randomUUID();
      const rootB = randomUUID();
      const project = persistence.createProject('Mutable roots');
      const task = persistence.createTask('Snapshot', false, project.id);
      const turn = persistence.startTurn(task.id, 'snapshot roots');
      persistence.cancelTurn(task.id, turn.turnId);
      const configured = persistence.replaceProjectFolders({
        projectId: project.id,
        expectedRevision: project.revision,
        folders: [
          folderBinding('/tmp/root-a', 'primary', 'a', rootA),
          folderBinding('/tmp/root-b', 'secondary', 'b', rootB),
        ],
      });
      const sealed = persistence.sealTurnWorkspaceSet(task.id, turn.turnId);
      const [configuredRootA, configuredRootB] = persistence.listProjectFolders(project.id);

      const replaced = persistence.replaceProjectFolders({
        projectId: project.id,
        expectedRevision: configured.revision,
        folders: [
          folderBinding('/tmp/root-b-relocated', 'primary', 'b'),
          folderBinding('/tmp/root-a', 'secondary', 'a'),
        ],
      });

      expect(replaced).toMatchObject({
        revision: configured.revision + 1,
        primaryFolder: { id: configuredRootB!.id, path: '/tmp/root-b-relocated' },
      });
      expect(persistence.listProjectFolders(project.id).map(({ id }) => id)).toEqual([
        configuredRootB!.id,
        configuredRootA!.id,
      ]);
      expect(persistence.readTurnWorkspaceSet(turn.turnId)).toEqual(sealed);
      expect(() =>
        persistence.replaceProjectFolders({
          projectId: project.id,
          expectedRevision: project.revision,
          folders: [],
        }),
      ).toThrow(ProjectConflictError);
      persistence.close();
    });

    it.runIf(process.platform === 'win32')(
      'treats drive-letter casing as the same active Project folder',
      async () => {
        const { persistence } = createPersistence();
        const rootPath = mkdtempSync(join(tmpdir(), 'sprint-coder-project-case-'));
        directories.push(rootPath);
        const binding = await workspaceMutationBinding(rootPath);
        const project = persistence.createProject({
          name: 'Case-stable root',
          folders: [{ ...binding, path: binding.canonicalPath, label: 'root', role: 'primary' }],
        });
        const task = persistence.createTask('active', false, project.id);
        persistence.startTurn(task.id, 'working');
        const first = binding.canonicalPath[0]!;
        const variant = `${first === first.toLowerCase() ? first.toUpperCase() : first.toLowerCase()}${binding.canonicalPath.slice(1)}`;

        const unchanged = persistence.replaceProjectFolders({
          projectId: project.id,
          expectedRevision: project.revision,
          folders: [
            {
              ...binding,
              id: persistence.listProjectFolders(project.id)[0]!.id,
              path: variant,
              canonicalPath: variant,
              label: 'root',
              role: 'primary',
            },
          ],
        });

        expect(unchanged.revision).toBe(project.revision);
        persistence.close();
      },
    );

    it.runIf(process.platform === 'win32')(
      'rejects Project folder duplicates that differ only by casing',
      () => {
        const { persistence } = createPersistence();
        expect(() =>
          persistence.createProject({
            name: 'Case duplicate',
            folders: [
              folderBinding('C:\\Workspace\\Repo', 'primary', 'a'),
              folderBinding('c:\\workspace\\repo', 'secondary', 'b'),
            ],
          }),
        ).toThrow('distinct directories');
        persistence.close();
      },
    );

    it('rejects duplicate, nested, and active-work Project folder mutations', () => {
      const { persistence } = createPersistence();
      expect(() =>
        persistence.createProject({
          name: 'Duplicate',
          folders: [
            folderBinding('/tmp/duplicate-a', 'primary', 'a'),
            folderBinding('/tmp/duplicate-b', 'secondary', 'a'),
          ],
        }),
      ).toThrow('distinct directories');
      expect(() =>
        persistence.createProject({
          name: 'Nested',
          folders: [
            folderBinding('/tmp/parent', 'primary', 'a'),
            folderBinding('/tmp/parent/child', 'secondary', 'b'),
          ],
        }),
      ).toThrow('Nested Project folders');

      const project = persistence.createProject({
        name: 'Busy',
        folders: [],
      });
      const task = persistence.createTask('Busy task', false, project.id);
      persistence.startTurn(task.id, 'working');
      expect(() =>
        persistence.replaceProjectFolders({
          projectId: project.id,
          expectedRevision: project.revision,
          folders: [folderBinding('/tmp/busy', 'primary', 'c')],
        }),
      ).toThrow(ProjectFolderMutationBlockedError);
      persistence.close();
    });

    it('binds new references to a Project root and refuses to remove a referenced root', async () => {
      const { persistence } = createPersistence();
      const rootPath = mkdtempSync(join(tmpdir(), 'sprint-coder-project-root-'));
      directories.push(rootPath);
      writeFileSync(join(rootPath, 'README.md'), '# Project root');
      const binding = await workspaceMutationBinding(rootPath);
      const project = persistence.createProject({
        name: 'Root reference',
        folders: [
          {
            path: binding.canonicalPath,
            canonicalPath: binding.canonicalPath,
            label: 'root',
            role: 'primary',
            workspaceKey: binding.workspaceKey,
            rootIdentityDigest: binding.rootIdentityDigest,
          },
        ],
      });
      const root = persistence.listProjectFolders(project.id)[0]!;
      expect(
        persistence.addProjectReference({
          projectId: project.id,
          projectRootId: root.id,
          relativePath: 'README.md',
          registeredRootIdentity: binding.rootIdentityDigest,
        }),
      ).toMatchObject({ sourceTaskId: null, projectRootId: root.id, status: 'healthy' });
      const otherRootPath = mkdtempSync(join(tmpdir(), 'sprint-coder-project-root-'));
      directories.push(otherRootPath);
      const otherBinding = await workspaceMutationBinding(otherRootPath);
      const reprioritized = persistence.replaceProjectFolders({
        projectId: project.id,
        expectedRevision: project.revision + 1,
        folders: [
          {
            path: otherBinding.canonicalPath,
            canonicalPath: otherBinding.canonicalPath,
            label: 'other',
            role: 'primary',
            workspaceKey: otherBinding.workspaceKey,
            rootIdentityDigest: otherBinding.rootIdentityDigest,
          },
          {
            id: root.id,
            path: binding.canonicalPath,
            canonicalPath: binding.canonicalPath,
            label: 'root',
            role: 'secondary',
            workspaceKey: binding.workspaceKey,
            rootIdentityDigest: binding.rootIdentityDigest,
          },
        ],
      });
      expect(persistence.listProjectReferences(project.id)[0]).toMatchObject({
        projectRootId: root.id,
        status: 'healthy',
      });
      expect(() =>
        persistence.replaceProjectFolders({
          projectId: project.id,
          expectedRevision: reprioritized.revision,
          folders: [],
        }),
      ).toThrow(ReferenceInUseError);
      persistence.close();
    });

    it('saves only explicit completed-Turn memory to its sealed Project and seals it next Turn', () => {
      const { persistence } = createPersistence();
      const projectA = persistence.createProject('A');
      const projectB = persistence.createProject('B');
      const task = persistence.createTask('source', true, projectA.id);
      const source = persistence.startTurn(task.id, 'request text');
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, source.turnId, stage);
      persistence.appendDelta(task.id, source.turnId, randomUUID(), 'answer text');
      persistence.completeTurn(task.id, source.turnId, 'completed');

      persistence.assignTaskToProject({
        projectId: projectB.id,
        taskId: task.id,
        expectedProjectId: projectA.id,
      });
      const memory = persistence.createProjectMemoryFromTurn({
        projectId: projectA.id,
        sourceTurnId: source.turnId,
        content: '  Preserve the verified API decision.  ',
      });
      expect(memory).toMatchObject({
        projectId: projectA.id,
        sourceTaskId: task.id,
        sourceTurnId: source.turnId,
        content: 'Preserve the verified API decision.',
        createdBy: 'user',
        status: 'active',
        localOnly: true,
      });
      expect(() =>
        persistence.createProjectMemoryFromTurn({
          projectId: projectB.id,
          sourceTurnId: source.turnId,
          content: 'wrong project',
        }),
      ).toThrow();

      persistence.assignTaskToProject({
        projectId: projectA.id,
        taskId: task.id,
        expectedProjectId: projectB.id,
      });
      const next = persistence.startTurn(task.id, 'next turn');
      expect(persistence.prepareContext(task.id, next.turnId).projectItems).toEqual([
        expect.objectContaining({
          kind: 'memory',
          authority: 'user',
          localOnly: true,
          content: 'Preserve the verified API decision.',
        }),
      ]);
      persistence.cancelTurn(task.id, next.turnId);

      expect(
        persistence.updateProjectMemory({
          memoryId: memory.id,
          expectedRevision: memory.revision,
          status: 'disabled',
        }),
      ).toMatchObject({ status: 'disabled', revision: 2 });
      const afterDisable = persistence.startTurn(task.id, 'after disable');
      expect(persistence.prepareContext(task.id, afterDisable.turnId).projectItems).toEqual([]);
      persistence.close();
    });

    it('stores agent-selected memory with non-user authority on the next Turn', () => {
      const { persistence } = createPersistence();
      const project = persistence.createProject('Agent memory');
      const task = persistence.createTask('source', false, project.id);
      const source = persistence.startTurn(task.id, 'verify the stable command');
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(task.id, source.turnId, stage);
      persistence.appendDelta(task.id, source.turnId, randomUUID(), 'npm run check is verified');
      persistence.completeTurn(task.id, source.turnId, 'completed');

      const memory = persistence.createAgentProjectMemoryFromTurn({
        projectId: project.id,
        sourceTurnId: source.turnId,
        content: 'The verified project check command is npm run check.',
      });
      expect(memory.createdBy).toBe('assistant');

      const next = persistence.startTurn(task.id, 'continue');
      expect(persistence.prepareContext(task.id, next.turnId).projectItems).toEqual([
        expect.objectContaining({
          kind: 'memory',
          authority: 'none',
          content: 'The verified project check command is npm run check.',
        }),
      ]);
      persistence.close();
    });

    it('rejects memory from unfinished or answer-less Turns', () => {
      const { persistence } = createPersistence();
      const project = persistence.createProject('A');
      const task = persistence.createTask('source', false, project.id);
      const turn = persistence.startTurn(task.id, 'unfinished');
      expect(() =>
        persistence.createProjectMemoryFromTurn({
          projectId: project.id,
          sourceTurnId: turn.turnId,
          content: 'must not save',
        }),
      ).toThrow();
      persistence.close();
    });

    it('creates a Project Task atomically and keeps membership and identities across restart', () => {
      const { persistence, path } = createPersistence();
      const project = persistence.createProject('A1');
      const task = persistence.createTask('Project Task', true, project.id);
      const leaderId = persistence.getTaskLeader(task.id).id;

      expect(task).toMatchObject({ projectId: project.id, localOnly: true });
      expect(persistence.listProjects()[0]).toMatchObject({ id: project.id, taskCount: 1 });
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.getTask(task.id)).toMatchObject({ projectId: project.id });
      expect(reopened.getTaskLeader(task.id).id).toBe(leaderId);
      expect(reopened.listProjects()[0]).toMatchObject({ id: project.id, taskCount: 1 });
      reopened.close();
    });

    it('lists archived Tasks and counts only non-archived Tasks in a Project', () => {
      const { persistence, path } = createPersistence();
      const project = persistence.createProject('Archive restoration');
      const active = persistence.createTask('Active', false, project.id);
      const archived = persistence.createTask('Archived', false, project.id);
      persistence.setArchived(archived.id, true);

      expect(persistence.listTasks().map(({ id }) => id)).toEqual(
        expect.arrayContaining([active.id, archived.id]),
      );
      expect(persistence.listProjects()[0]?.taskCount).toBe(1);
      persistence.close();

      const reopened = new SqlitePersistenceClient(path);
      expect(reopened.listTasks().find(({ id }) => id === archived.id)?.archived).toBe(true);
      reopened.close();
    });

    it('uses stable Project and Task ordering when activity timestamps tie', () => {
      const { persistence, path } = createPersistence();
      const projectA = persistence.createProject('A');
      const projectB = persistence.createProject('B');
      const taskA = persistence.createTask('A');
      const taskB = persistence.createTask('B');
      const tiedAt = '2026-07-31T00:00:00.000Z';
      const database = new Database(path);
      database.prepare('UPDATE projects SET updated_at = ?').run(tiedAt);
      database.prepare('UPDATE tasks SET updated_at = ?, pinned = 0').run(tiedAt);
      database.close();

      expect(persistence.listProjects().map(({ id }) => id)).toEqual(
        [projectA.id, projectB.id].sort(),
      );
      expect(persistence.listTasks().map(({ id }) => id)).toEqual([taskA.id, taskB.id].sort());

      persistence.setPinned(taskB.id, true);
      expect(persistence.listTasks()[0]?.id).toBe(taskB.id);
      persistence.close();
    });

    it('moves and unassigns by expected membership without changing the Task leader', () => {
      const { persistence } = createPersistence();
      const projectA = persistence.createProject('A');
      const projectB = persistence.createProject('B');
      const task = persistence.createTask('Movable', false, projectA.id);
      const leaderId = persistence.getTaskLeader(task.id).id;

      expect(
        persistence.assignTaskToProject({
          projectId: projectB.id,
          taskId: task.id,
          expectedProjectId: projectA.id,
        }).projectId,
      ).toBe(projectB.id);
      expect(() =>
        persistence.unassignTaskFromProject({ taskId: task.id, expectedProjectId: projectA.id }),
      ).toThrow(ProjectConflictError);
      expect(
        persistence.unassignTaskFromProject({ taskId: task.id, expectedProjectId: projectB.id })
          .projectId,
      ).toBeNull();
      expect(persistence.getTaskLeader(task.id).id).toBe(leaderId);
      persistence.close();
    });

    it('rejects new membership in archived Projects without leaving an orphan Task', () => {
      const { persistence } = createPersistence();
      const project = persistence.createProject('Archived');
      persistence.updateProject({
        projectId: project.id,
        expectedRevision: project.revision,
        archived: true,
      });

      expect(() => persistence.createTask('Rejected', false, project.id)).toThrow(
        ProjectArchivedError,
      );
      expect(persistence.listTasks()).toHaveLength(0);
      persistence.close();
    });

    it('rejects an effective move while a Turn is active, but permits an exact no-op', () => {
      const { persistence } = createPersistence();
      const projectA = persistence.createProject('A');
      const projectB = persistence.createProject('B');
      const task = persistence.createTask('Busy', false, projectA.id);
      persistence.startTurn(task.id, 'working');

      expect(
        persistence.assignTaskToProject({
          projectId: projectA.id,
          taskId: task.id,
          expectedProjectId: projectA.id,
        }).projectId,
      ).toBe(projectA.id);
      expect(() =>
        persistence.assignTaskToProject({
          projectId: projectB.id,
          taskId: task.id,
          expectedProjectId: projectA.id,
        }),
      ).toThrow(TurnActiveError);
      persistence.close();
    });

    it('rejects a move while a Team execution or Mission is non-terminal', () => {
      const { persistence, path } = createPersistence();
      const projectA = persistence.createProject('A');
      const projectB = persistence.createProject('B');
      const task = persistence.createTask('Team busy', false, projectA.id);
      const team = persistence.promoteTaskToTeam(task.id);
      persistence.transitionTeamState(team.id, 'forming');
      const execution = persistence.createTeamExecution({
        teamId: team.id,
        assigneeAgentId: team.leaderAgentId,
        createdByAgentId: team.leaderAgentId,
        instruction: 'work',
        now: new Date().toISOString(),
      });

      expect(() =>
        persistence.assignTaskToProject({
          projectId: projectB.id,
          taskId: task.id,
          expectedProjectId: projectA.id,
        }),
      ).toThrow(TaskAssignmentBlockedError);

      persistence.transitionTeamExecution({
        executionId: execution.id,
        to: 'canceled',
        now: new Date().toISOString(),
      });
      const now = new Date().toISOString();
      const database = new Database(path);
      database
        .prepare(
          `INSERT INTO team_missions(
           id, team_id, created_by_agent_id, state, objective, done_criteria_json,
           current_step_ordinal, revision, created_at, updated_at, completed_at
         ) VALUES (?, ?, ?, 'queued', ?, '[]', 1, 1, ?, ?, NULL)`,
        )
        .run(randomUUID(), team.id, team.leaderAgentId, 'queued mission', now, now);
      database.close();
      expect(() =>
        persistence.assignTaskToProject({
          projectId: projectB.id,
          taskId: task.id,
          expectedProjectId: projectA.id,
        }),
      ).toThrow(TaskAssignmentBlockedError);
      persistence.close();
    });

    it('replays Project mutations by operation identity', () => {
      const { persistence } = createPersistence();
      let calls = 0;
      const action = () => {
        calls += 1;
        return persistence.createProject('Replay');
      };
      const first = persistence.executeOperation(
        'renderer',
        'projects',
        'projects.create',
        'op',
        'a',
        action,
      );
      const replay = persistence.executeOperation(
        'renderer',
        'projects',
        'projects.create',
        'op',
        'a',
        action,
      );

      expect(replay).toEqual(first);
      expect(calls).toBe(1);
      expect(() =>
        persistence.executeOperation('renderer', 'projects', 'projects.create', 'op', 'b', action),
      ).toThrow(OperationConflictError);
      persistence.close();
    });
  });
else
  describe('Project persistence Electron ABI bridge', () => {
    it(
      'runs the Project persistence suite with the bundled Electron Node ABI',
      () => {
        const result = spawnSync(
          electronTestExecutablePath(),
          [
            join(process.cwd(), '../../node_modules/vitest/vitest.mjs'),
            'run',
            'src/main/project-persistence.test.ts',
          ],
          {
            cwd: process.cwd(),
            encoding: 'utf8',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SPRINT_CODER_ELECTRON_DB_TEST: '1' },
            timeout: bridgeTimeoutMs,
          },
        );
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      },
      bridgeTimeoutMs + 5_000,
    );
  });
