import { describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@sprint-coder/domain';
import type { CanonicalProviderEvent, ProviderExecutionRequest } from '@sprint-coder/contracts';
import { IpcRouter } from './ipc';
import { LIST_WORKSPACE_TOOL } from './provider-workspace-tools';
import { MANAGED_EXEC_COMMAND_TOOL } from './default-tools';
import {
  WEB_SEARCH_NOT_RUN_NOTICE,
  WEB_SEARCH_UNAVAILABLE_GUIDANCE,
  WEB_SEARCH_VIA_COMMAND_GUIDANCE,
  providerCommandCanFetch,
  requestsWebSearch,
} from './provider-web-search';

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

/** Drives the real `startProviderTurn` for a local OpenAI-compatible connection (issue #1640). */
async function runLocalTurn(
  userText: string,
  options: { preset?: 'full'; command?: boolean; revoked?: readonly string[] } = {},
) {
  const taskId = 'task-1640';
  const turnId = 'turn-1640';
  const registry = new ToolRegistry();
  registry.register(LIST_WORKSPACE_TOOL);
  if (options.command) registry.register(MANAGED_EXEC_COMMAND_TOOL);
  const toolSnapshot = registry.createSnapshot({
    providerId: 'localai',
    workspaceId: 'workspace-digest',
  });
  const connection = {
    id: 'profile:localai',
    providerId: 'localai',
    runtimeKind: 'openai_compatible',
    displayName: 'local',
    enabled: true,
    secretReference: null,
    verification: {
      status: 'verified',
      verifiedAt: new Date(Date.now() - 1_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      message: null,
    },
    rateLimit: {
      mode: 'auto',
      maxConcurrentRequests: null,
      requestsPerMinute: null,
      tokensPerMinute: null,
      lastObservedRateLimitHeaders: null,
    },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
  const requests: ProviderExecutionRequest[] = [];
  const execute = vi.fn((_connection: unknown, request: ProviderExecutionRequest) => {
    requests.push(structuredClone(request));
    return (async function* (): AsyncGenerator<CanonicalProviderEvent> {
      yield { type: 'output_delta', text: '学習済みの知識での回答です。' };
      yield { type: 'completed', stopReason: 'completed' };
    })();
  });
  let activeTurn: string | null = turnId;
  const persistence = {
    getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
    getProviderConnection: () => connection,
    getPermissionPolicy: () => ({
      policyEpoch: 1,
      preset: options.preset,
      revokedCapabilities: options.revoked ?? [],
    }),
    hasAcknowledgedFullAccessRisk: () => options.preset === 'full',
    getActiveTurnId: () => activeTurn,
    changeStage: vi.fn(() => ({ type: 'stage.changed' })),
    appendDelta: vi.fn((_taskId: string, _turnId: string, _messageId: string, _text: string) => ({
      type: 'message.delta',
    })),
    recordTurnToolsDisabled: vi.fn(),
    recordRuntimeFailureDiagnostic: vi.fn(() => ({ diagnosticId: 'fixture' })),
  };
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
  Object.assign(router, {
    canceledRuntimeTurns: new Set<string>(),
    quarantinedRuntimeTasks: new Set<string>(),
    turnRuntimes: new Map([[turnId, 'provider']]),
    providerAbortByTurn: new Map(),
    providerExecutionIdByTurn: new Map(),
    turnMessageIds: new Map(),
    providerVerification: { requireVerifiedForExecution: vi.fn().mockResolvedValue(connection) },
    providerRegistry: { resolve: vi.fn(() => ({ execute, cancel: vi.fn() })) },
    modelCatalog: { find: vi.fn(() => ({ toolCalling: { value: true } })) },
    managedCodingHarness: { startTurn: () => toolSnapshot, finishTurn: vi.fn() },
    permissionBroker: {
      evaluate: vi.fn(() => ({
        decision: 'allow',
        reason: 'test_allow',
        policyEpoch: 1,
        evaluationTrace: ['test-allow'],
        permit: { id: 'test-permit' },
      })),
      revalidate: vi.fn(() => ({ valid: true, reason: 'test_valid' })),
    },
    persistence,
    mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
    publish: vi.fn(),
    ensureProviderEndpointConsent: vi.fn().mockResolvedValue(undefined),
    prepareContext: vi.fn(() => ({
      fragments: [
        {
          id: 'current',
          taskId,
          source: 'history',
          trust: 'user',
          tokenEstimate: 1,
          content: userText,
          createdAt: new Date(0).toISOString(),
          messageId: 'message-1640',
        },
      ],
      projectItems: [],
      projectSnapshotDigest: null,
    })),
    acknowledgeRuntimeContext: vi.fn(),
    prepareProviderTurnImageAttachments: vi.fn(() => undefined),
    providerImageAttachmentStillValid: vi.fn().mockResolvedValue(true),
    providerEgressTrustForConnection: () => 'trusted-local',
    teamCoordinator: { hasUnfinishedTeamWork: () => false },
    applyProviderTurnEvent: vi.fn(),
    captureProviderToolImageBinding: vi.fn().mockResolvedValue(null),
    beginProviderSynthesis: vi.fn().mockResolvedValue(undefined),
    completeProviderTeamTurn: vi.fn(async () => {
      activeTurn = null;
      return 'completed';
    }),
    finishAndAdvance: vi.fn(() => {
      activeTurn = null;
    }),
    cancelProviderExecution: vi.fn().mockResolvedValue(undefined),
  });
  const startProviderTurn = Reflect.get(IpcRouter.prototype, 'startProviderTurn') as (
    this: typeof router,
    started: unknown,
    connectionId: string,
    teamTurn: boolean,
    autoSkills: readonly unknown[],
  ) => Promise<void>;
  try {
    await startProviderTurn.call(
      router,
      {
        turnId,
        text: userText,
        skills: [],
        event: {
          type: 'turn.accepted',
          taskId,
          userMessage: { id: 'message-1640', content: userText },
        },
        modelSelection: {
          connectionId: connection.id,
          requestedProvider: 'localai',
          requestedModel: 'qwen4',
        },
        workspaceSet: {
          digest: 'workspace-digest',
          roots: [{ rootId: 'root', label: 'fixture', path: '/fixture', role: 'primary' }],
        },
      },
      connection.id,
      false,
      [],
    );
    return {
      requests,
      shownText: persistence.appendDelta.mock.calls.map(([, , , value]) => value).join(''),
      outsideRequests: fetchSpy.mock.calls.length,
    };
  } finally {
    fetchSpy.mockRestore();
  }
}

describe('web search on a local model (issue #1640)', () => {
  it('tells the model it has no web search, shows the user none ran, and contacts no one', async () => {
    const turn = await runLocalTurn('Webで検索して、最新のNode.jsのLTSを教えて');

    expect(turn.requests).toHaveLength(1);
    const systemText = turn.requests[0]!.messages.filter((message) => message.role === 'system')
      .map((message) => message.content)
      .join('\n');
    expect(systemText).toContain(WEB_SEARCH_UNAVAILABLE_GUIDANCE);
    expect(turn.requests[0]!.tools?.map((tool) => tool.name)).not.toContain('web_search');
    // The app's own fact leads the reply, so the answer cannot pass for a search result.
    expect(turn.shownText.startsWith(WEB_SEARCH_NOT_RUN_NOTICE)).toBe(true);
    expect(turn.shownText).toContain('学習済みの知識での回答です。');
    expect(turn.outsideRequests).toBe(0);
  });

  it('states the fact to the model but adds nothing to the screen when no search was asked for', async () => {
    const turn = await runLocalTurn('README.md を要約して');

    expect(JSON.stringify(turn.requests[0]!.messages)).toContain('no web search');
    expect(turn.shownText).toBe('学習済みの知識での回答です。');
    expect(turn.outsideRequests).toBe(0);
  });

  it('lets a Full Access Turn fetch through a command, without the "no search" notice', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const turn = await runLocalTurn('Webで検索して、最新のNode.jsのLTSを教えて', {
        preset: 'full',
        command: true,
      });

      const systemText = JSON.stringify(turn.requests[0]!.messages);
      expect(systemText).toContain('exec_command may reach the network');
      expect(systemText).not.toContain('answer only from the conversation');
      expect(turn.shownText).toBe('学習済みの知識での回答です。');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});

describe('providerCommandCanFetch', () => {
  const base = {
    toolNames: ['list_workspace', 'exec_command'],
    preset: 'full',
    revokedCapabilities: [],
    platform: 'win32',
  } as const;

  it('is true only for a macOS or Windows Full Access Turn with exec_command and network', () => {
    expect(providerCommandCanFetch(base)).toBe(true);
    expect(providerCommandCanFetch({ ...base, platform: 'darwin' })).toBe(true);
    expect(providerCommandCanFetch({ ...base, platform: 'linux' })).toBe(false);
    expect(providerCommandCanFetch({ ...base, preset: 'workspace-write' })).toBe(false);
    expect(providerCommandCanFetch({ ...base, toolNames: ['list_workspace'] })).toBe(false);
    expect(providerCommandCanFetch({ ...base, revokedCapabilities: ['network.fetch'] })).toBe(
      false,
    );
    expect(WEB_SEARCH_VIA_COMMAND_GUIDANCE).not.toBe(WEB_SEARCH_UNAVAILABLE_GUIDANCE);
  });
});

describe('requestsWebSearch', () => {
  it.each([
    'Webで検索して',
    'ネットで調べてください',
    'インターネットで探して',
    'ウェブ検索で最新版を確認して',
    'ググって',
    'search the web for the latest release',
    'Please do a web search',
  ])('recognizes an explicit request: %s', (text) => {
    expect(requestsWebSearch(text)).toBe(true);
  });

  it.each(['このファイルを検索して', 'README を調べて', 'grep で関数を探して', 'search this repo'])(
    'does not guess from a local search: %s',
    (text) => {
      expect(requestsWebSearch(text)).toBe(false);
    },
  );
});
