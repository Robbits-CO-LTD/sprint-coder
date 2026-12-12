import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as GithubIssue from './github-issue';
import type * as GithubPush from './github-push-transport';
import { IpcRouter } from './ipc';
import { EXTERNAL_ACP_AGENTS } from './external-acp-profile';

const mocks = vi.hoisted(() => ({
  dialog: vi.fn(async () => ({ response: 0 })),
  write: vi.fn(async () => 'https://example.test/issues/1'),
  push: vi.fn(async () => 'https://example.test/commit/1'),
}));
vi.mock('electron', () => ({
  app: { getPath: () => 'synthetic-home' },
  dialog: { showMessageBox: mocks.dialog },
}));
vi.mock('./github-issue', async (original) => ({
  ...(await original<typeof GithubIssue>()),
  writeGithubContent: mocks.write,
}));
vi.mock('./github-push-transport', async (original) => ({
  ...(await original<typeof GithubPush>()),
  pushApprovedGithubCommit: mocks.push,
}));

const started = { event: { taskId: 'task' }, turnId: 'turn', text: '' };
const call = { policyEpoch: 1 };
const issue = {
  kind: 'create',
  request: { action: 'issue', repository: 'org/repo', title: 'test', body: 'test' },
};
const push = { kind: 'push', repository: 'org/repo', branch: 'main', commitOid: 'a'.repeat(40) };
type Binding = { identity: string; fullAccess: boolean };
type GithubAction = (
  turn: typeof started,
  input: typeof issue | typeof push,
  tool: typeof call,
) => Promise<unknown>;
function fixture(preset: 'ask' | 'auto' | 'full', cloud = false) {
  const policy = { preset, policyEpoch: 1, revokedCapabilities: new Array<string>() };
  const task = { localOnly: false };
  const agent = EXTERNAL_ACP_AGENTS[0]!;
  const connection = {
    id: cloud ? 'api-test' : agent.connectionId,
    providerId: cloud ? 'api' : agent.providerId,
    enabled: true,
    runtimeKind: cloud ? 'official_api' : 'builtin_cli',
    secretReference: 'fixture',
    verification: {
      status: 'verified',
      verifiedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    },
  };
  const model = {
    modelId: 'test',
    providerId: connection.providerId,
    connectionId: connection.id,
    imageInput: { value: true, source: 'provider_api' },
    available: true,
    multimodalInput: { value: true, source: 'runtime_metadata' },
  };
  const selection = {
    connectionId: connection.id,
    requestedProvider: connection.providerId,
    requestedModel: model.modelId,
  };
  const prepare = vi.fn(async () => ({
    prepared: {
      paths: ['file.txt'],
      commit: { parent: 'b'.repeat(40) },
      commitOid: push.commitOid,
    },
    isStillAuthorized: () => true,
  }));
  const router: {
    runGithubWrite: GithubAction;
    runGithubPush: GithubAction;
    cloudScreenshotBinding(turn: unknown, connection: unknown, model: string): Binding | null;
    approveCloudScreenshot(
      binding: Binding,
      connection: unknown,
      model: string,
      picture: unknown,
      signal: AbortSignal,
    ): Promise<boolean>;
  } = Object.create(IpcRouter.prototype);
  Object.assign(router, {
    githubActions: new Map(),
    pendingTaskTitles: new Map(),
    canceledRuntimeTurns: new Set(),
    window: { isDestroyed: () => false },
    persistence: {
      getActiveTurnId: () => 'turn',
      getTask: () => task,
      getPermissionPolicy: () => policy,
      getProviderConnection: () => connection,
      getTaskModelSelection: () => selection,
      readTurnWorkspaceSetForTask: () => ({
        primaryRootId: 'root',
        roots: [{ rootId: 'root', path: 'workspace' }],
      }),
    },
    modelCatalog: { find: () => model },
    providerRegistry: { resolve: () => ({ cloudScreenshotUrl: 'https://example.test' }) },
    providerSecrets: { get: () => null },
    permissionBroker: { prepareLocalGithubPush: prepare },
  });
  const bind = () =>
    router.cloudScreenshotBinding(
      { ...started, modelSelection: selection },
      connection,
      model.modelId,
    );
  const approve = (binding: Binding) =>
    router.approveCloudScreenshot(
      binding,
      connection,
      model.modelId,
      { mimeType: 'image/png', byteLength: 42 },
      new AbortController().signal,
    );
  return { router, policy, task, bind, approve, prepare };
}

describe('task permission dialogs', () => {
  beforeEach(() => vi.clearAllMocks());
  it.each(['ask', 'auto', 'full'] as const)(
    'checks GitHub and screenshot dialogs in %s',
    async (preset) => {
      const { router, bind, approve } = fixture(preset);
      await router.runGithubWrite(started, issue, call);
      await router.runGithubPush(started, push, call);
      expect(mocks.write).toHaveBeenCalledTimes(preset === 'full' ? 1 : 0);
      expect(mocks.push).toHaveBeenCalledTimes(preset === 'full' ? 1 : 0);
      await expect(approve(bind()!)).resolves.toBe(preset === 'full');
      const api = fixture(preset, true);
      await expect(api.approve(api.bind()!)).resolves.toBe(preset === 'full');
      expect(mocks.dialog).toHaveBeenCalledTimes(preset === 'full' ? 0 : 4);
    },
  );
  it('invalidates pending image and push decisions when the task leaves Full', async () => {
    const { router, bind, policy } = fixture('full');
    const previous = bind()!;
    const pending = router.runGithubPush(started, push, call);
    policy.preset = 'ask';
    policy.policyEpoch++;
    await pending;
    expect(bind()?.identity).not.toBe(previous.identity);
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.dialog).not.toHaveBeenCalled();
  });
  it('respects local-only and revoked network permissions under Full', async () => {
    const { router, policy, task, bind, prepare } = fixture('full');
    for (const localOnly of [true, false]) {
      task.localOnly = localOnly;
      if (!localOnly) policy.revokedCapabilities.push('network.fetch');
      expect(bind()).toBeNull();
      await router.runGithubWrite(started, issue, call);
      await router.runGithubPush(started, push, call);
    }
    expect(mocks.dialog).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });
});
