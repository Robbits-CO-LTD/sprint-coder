import type * as Undici from 'undici';
import { IpcRouter } from './ipc';
import { modelSupplementRowsSchema, modelSupplementStartSchema } from '@sprint-coder/contracts';
const { confirmNative } = vi.hoisted(() => ({ confirmNative: vi.fn() }));
vi.mock('electron', () => ({ dialog: { showMessageBox: confirmNative } }));
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProviderConnection, ProviderProfile } from '@sprint-coder/contracts';
import { MainProviderProfileRegistry } from './provider-profile';
import { OpenAICompatibleProviderClient } from './openai-compatible-provider-client';
import { ProviderEndpointPolicy } from './provider-endpoint-policy';
import { expandAccessPreset } from '@sprint-coder/domain';
import { PermissionBroker } from './permission-broker';
import { sendModelSupplement, type SupplementPreview } from './model-supplement';
import { SupplementHistory } from './supplement-history';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('undici', async (original) => ({
  ...(await original<typeof Undici>()),
  fetch: post,
}));
const now = '2026-12-21T00:00:00.000Z';
const base = 'http://127.0.0.1:8080/v1';
const digest = new ProviderEndpointPolicy().digestForBaseUrl(base);
const connection: ProviderConnection = {
  id: 'example:connection',
  providerId: 'example',
  runtimeKind: 'openai_compatible',
  displayName: 'untrusted-label',
  enabled: true,
  secretReference: 'provider-secret:00000000-0000-4000-8000-000000000000',
  verification: {
    status: 'verified',
    verifiedAt: '2020-01-01T00:00:00.000Z',
    expiresAt: '2099-12-31T00:00:00.000Z',
    message: null,
  },
  rateLimit: {
    mode: 'auto',
    maxConcurrentRequests: 2,
    requestsPerMinute: null,
    tokensPerMinute: null,
    lastObservedRateLimitHeaders: null,
  },
  createdAt: now,
  updatedAt: now,
};
const owner = {
  taskId: 'task',
  generation: '00000000-0000-4000-8000-000000000001',
  projectId: null,
};
const opened: DatabaseSync[] = [];
afterEach(() => {
  post.mockReset();
  for (const db of opened.splice(0)) db.close();
});
function fixture(protocol: ProviderProfile['protocol'] = 'chat_completions') {
  const db = new DatabaseSync(':memory:');
  opened.push(db);
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,archived INTEGER DEFAULT 0,draft TEXT DEFAULT '',updated_at TEXT); INSERT INTO tasks(id) VALUES('task'); CREATE TABLE messages(id TEXT PRIMARY KEY,task_id TEXT,author TEXT, content TEXT);",
  );
  const history = new SupplementHistory(db);
  const profiles = new MainProviderProfileRegistry();
  profiles.register({
    id: 'example',
    displayName: 'Example',
    computeLocation: 'local',
    baseUrl: base,
    baseUrlConfigurable: true,
    protocol,
    modelsPath: '/models',
    curatedModels: [],
    verificationModel: null,
    authentication: { headerName: 'Authorization', scheme: 'Bearer' },
    requiredCredentialFields: [],
    errorOverrides: [],
    sourceReference: 'https://docs.example.com',
    reviewedAt: now,
  });
  const audit = vi.fn();
  const policy = {
    preset: 'auto',
    policyEpoch: 1,
    expandedPolicy: expandAccessPreset('auto'),
    revokedCapabilities: [] as string[],
  };
  const broker = new PermissionBroker({
    getPermissionPolicy: () => policy,
    listPermissionGrants: () => [],
    recordPermissionAudit: audit,
    commitPermissionEvaluation: audit,
  } as unknown as ConstructorParameters<typeof PermissionBroker>[0]);
  const state = {
    task: {
      id: 'task',
      title: 'ordinary',
      archived: false,
      createdAt: now,
      updatedAt: now,
      pinned: false,
      projectId: null,
      localOnly: true,
      workspacePath: null,
      goal: null,
      goalState: null,
      activeTurnId: null,
      runningWork: null,
    },
    context: {
      fragments: [],
      projectItems: [],
      projectSnapshotDigest: null,
      usageEvents: [],
      compacted: false,
    },
    knownWorkspaceRoots: [],
    knownWorkspaceLabels: [],
    owner,
    selectionEpoch: 1,
    connection: { ...connection },
    baseUrl: base,
    protocol,
    modelId: 'alias-a',
    messages: [{ role: 'user' as const, content: 'question' }],
    ordinaryTask: true,
    direct: true,
  };
  const credential = vi.fn(async () => ({ endpointDigest: digest, localConsentDigest: digest }));
  const client = new OpenAICompatibleProviderClient(profiles, credential);
  const controller = new AbortController();
  const check = vi.fn(async () => true);
  const consent = vi.fn<(preview: SupplementPreview) => Promise<boolean>>().mockResolvedValue(true);

  const send = () =>
    sendModelSupplement({
      current: () => state,
      history,
      client,
      check,
      consent,
      broker,
      signal: controller.signal,
    });
  return {
    db,
    history,
    state,
    credential,
    controller,
    check,
    consent,
    audit,
    policy,
    send,
    broker,
    client,
    profiles,
  };
}
function events(...frames: unknown[]) {
  return new Response(
    frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
  );
}
const text = { choices: [{ index: 0, delta: { content: 'fragment' }, finish_reason: null }] };
const end = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
it.each(['chat_completions', 'responses'] as const)(
  'persists before direct %s dispatch, never through regular messages',
  async (protocol) => {
    const { db, history, state, send, consent } = fixture(protocol);
    let pending = false;
    post.mockImplementationOnce(async () => {
      pending = history.timeline('task')[0]?.state === 'pending';
      return protocol === 'responses'
        ? events(
            { type: 'response.output_text.delta', delta: 'fragment' },
            { type: 'response.completed', response: { id: 'res', model: 'served' } },
          )
        : events({ ...text, model: 'served' }, end);
    });
    expect(await send()).toBe('completed');
    expect(pending).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    const request = post.mock.calls[0]![1];
    expect(request.redirect).toBe('manual');
    const body = JSON.parse(request.body);
    expect(body.tools).toBeUndefined();
    expect(body.model).toBe(state.modelId);
    expect(request.body).not.toContain(connection.displayName);
    const messages = body.messages ?? body.input;
    expect(
      messages.filter((item: { content: string }) => item.content.includes(state.modelId)),
    ).toHaveLength(1);
    expect(messages[0].content).toBe(consent.mock.calls[0]?.[0]?.addition);
    expect(state.messages).toHaveLength(1);
    expect(history.timeline('task')).toMatchObject([
      { state: 'completed', answer: 'fragment', selected: 'alias-a', reported: 'served' },
    ]);
    expect(db.prepare('SELECT * FROM messages').all()).toEqual([]);
    expect(new SupplementHistory(db).timeline('other')).toEqual([]);
    db.exec('DELETE FROM tasks');
    expect(history.timeline('task')).toEqual([]);
  },
);
it.each([
  'management',
  'consent',
  'ordinary',
  'unknown',
  'unsafe',
  'changed',
  'aba',
  'storage',
  'cancel',
] as const)('no supplement for %s', async (kind) => {
  const { send, state, controller, check, consent, policy, credential, db } = fixture();
  if (kind === 'management') check.mockResolvedValue(false);
  if (kind === 'consent') consent.mockResolvedValue(false);
  if (kind === 'ordinary') policy.revokedCapabilities.push('provider.egress');
  if (kind === 'unknown') state.direct = false;
  if (kind === 'unsafe') state.modelId = 'sk-hidden';
  if (kind === 'changed')
    consent.mockImplementation(async () => {
      state.messages[0]!.content = 'edit';
      return true;
    });
  if (kind === 'aba')
    credential.mockImplementation(async () => {
      state.selectionEpoch += 2;
      return { endpointDigest: digest, localConsentDigest: digest };
    });
  if (kind === 'storage') db.exec('PRAGMA query_only=ON');
  if (kind === 'cancel') controller.abort();
  const result = await send();
  expect(post).not.toHaveBeenCalled();
  if (kind === 'management') expect(consent).not.toHaveBeenCalled();
  expect(result).toBe(['ordinary', 'cancel'].includes(kind) ? 'blocked' : 'ordinary');
});
it('keeps partial text on failure without a comparison or second request', async () => {
  const { send, history } = fixture();
  post.mockResolvedValueOnce(
    events(text, {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'tool',
                type: 'function',
                function: { name: 'unexpected', arguments: '{}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    }),
  );
  expect(await send()).toBe('failed');
  expect(history.timeline('task')).toMatchObject([
    { answer: 'fragment', state: 'failed', selected: null, reported: null },
  ]);
  expect(post).toHaveBeenCalledTimes(1);
});
it.each([
  'denied',
  'unverified',
  'secret',
  'stale',
  'outer',
  'fk',
  'credential',
  'redirect',
] as const)('fails closed at %s boundary', async (kind) => {
  const { send, state, credential, db, policy, history } = fixture();
  if (kind === 'unverified')
    state.connection.verification = {
      ...state.connection.verification,
      status: 'invalid_credentials',
    };
  if (kind === 'secret') state.messages[0]!.content = 'password="not-for-a-provider"';
  if (kind === 'outer') db.exec('BEGIN');
  if (kind === 'fk') db.exec('PRAGMA foreign_keys=OFF');
  credential.mockImplementation(async () => {
    if (kind === 'denied') policy.revokedCapabilities.push('provider.egress');
    if (kind === 'stale') state.connection.updatedAt = '2026-12-21T01:00:00.000Z';
    return { endpointDigest: digest, localConsentDigest: kind === 'credential' ? '' : digest };
  });
  post.mockResolvedValueOnce(
    new Response(null, { status: 307, headers: { Location: '/elsewhere' } }),
  );
  expect(await send()).toBe(
    kind === 'redirect'
      ? 'failed'
      : ['unverified', 'denied', 'secret'].includes(kind)
        ? 'blocked'
        : 'ordinary',
  );
  expect(post).toHaveBeenCalledTimes(kind === 'redirect' ? 1 : 0);
  expect(history.timeline('task')).toHaveLength(kind === 'redirect' ? 1 : 0);
});
it('preserves the original on interruption, never reopens a consumed turn and omits missing reports', async () => {
  const { send, history, db, audit } = fixture();
  const pending = history.begin(owner, 'interrupted', 'original');
  pending.append('partial');
  const restored = new SupplementHistory(db);
  restored.interruptPending();
  expect(() => pending.complete('alias-a', 'other')).toThrow();
  expect(() => restored.begin(owner, 'interrupted', 'retry')).toThrow();
  post.mockResolvedValueOnce(events(text, end));
  expect(await send()).toBe('completed');
  expect(restored.timeline('task')).toMatchObject([
    { question: 'original', answer: 'partial', state: 'interrupted', selected: null },
    { state: 'completed', reported: null },
  ]);
  expect(audit).toHaveBeenCalled();
  expect(JSON.stringify(audit.mock.calls).includes('alias-a')).toBe(false);
  expect(JSON.stringify(audit.mock.calls).includes('"fragment"')).toBe(false);
});
it('separates unanchored history on old-reader reuse and binds only current-session first messages', () => {
  const { history, db } = fixture();
  db.exec("UPDATE tasks SET draft='first'");
  history.begin(owner, 'first', 'first').fail('failed');
  expect(db.prepare('SELECT draft FROM tasks').get()).toMatchObject({ draft: '' });
  expect(history.timeline('task')).toMatchObject([{ detached: false, question: 'first' }]);
  const next = new SupplementHistory(db);
  expect(next.timeline('task')).toMatchObject([{ detached: true, question: 'first' }]);
  const fresh = next.owner('task');
  if (!fresh) throw Error('missing owner');
  next.begin(fresh, 'second', 'second').complete('alias-a', null);
  db.exec("INSERT INTO messages VALUES ('user1','task','user','normal')");
  next.bindFirstMessage('task', 'user1');
  const restarted = new SupplementHistory(db);
  expect(restarted.timeline('task')).toMatchObject([{ detached: true }, { detached: false }]);
  db.exec("UPDATE tasks SET project_id='elsewhere'");
  expect(restarted.timeline('task')).toEqual([]);
  db.exec('UPDATE tasks SET project_id=NULL');
  expect(restarted.timeline('task')).toMatchObject([{ detached: true }, { detached: true }]);
  db.exec('DELETE FROM tasks');
  expect(restarted.timeline('task')).toEqual([]);
});
it('rolls back draft consumption when provenance cannot be committed', () => {
  const { history, db } = fixture();
  db.exec(
    "UPDATE tasks SET draft='original';CREATE TRIGGER refuse BEFORE INSERT ON model_supplement_history BEGIN SELECT RAISE(ABORT,'disabled'); END",
  );
  expect(() => history.begin(owner, 'turn', 'original')).toThrow();
  expect(db.prepare('SELECT draft FROM tasks').get()).toMatchObject({ draft: 'original' });
  expect(history.timeline('task')).toEqual([]);
});
it.each([
  'isolated',
  'late-isolation',
  'credential-isolation',
  'other-task',
  'local',
  'conflict',
  'decline',
  'cancel',
  'aba',
  'unsafe',
  'tools',
  'retired',
] as const)('binds the Router preview and confirmation to one request: %s', async (kind) => {
  const { history, state, client, broker, controller, profiles, db, credential } = fixture();
  db.exec("UPDATE tasks SET draft='question'");
  const textInput = 'question';
  let revision = 0;
  const input = modelSupplementStartSchema.parse({
    taskId: 'task',
    connectionId: connection.id,
    modelId: state.modelId,
    text: textInput,
    generation: 1,
    attempt: crypto.randomUUID(),
  });
  expect(modelSupplementStartSchema.safeParse({ ...input, confirmed: true }).success).toBe(false);
  const router = Object.assign(Object.create(IpcRouter.prototype) as Record<string, unknown>, {
    window: { isDestroyed: () => false },
    quarantinedRuntimeTasks: new Set(kind === 'isolated' ? ['task'] : ['other']),
    pendingPermissionChanges: new Set(),
    selectionEpoch: 1,
    modelCatalog: { revision: 1, find: () => null },
    sendContextInput: vi.fn(),
    providerRegistry: { resolve: () => client },
    compatibleRuntime: client,
    providerProfiles: profiles,
    permissionBroker: broker,
    providerEndpointPolicy: new ProviderEndpointPolicy(),
    providerEgressTrustForConnection: () => (kind === 'retired' ? 'untrusted' : 'trusted-local'),
    providerSecrets: {
      get: () => JSON.stringify({ endpointDigest: digest, localConsentDigest: digest }),
    },
    persistence: {
      supplements: history,
      canStartSupplement: () => true,
      getDraft: () => textInput,
      getDraftSkillSelections: () => [],
      listDraftImageAttachments: () => [],
      getTask: () => state.task,
      getTaskModelSelection: () => ({
        connectionId: connection.id,
        requestedProvider: connection.providerId,
        requestedModel: state.modelId,
      }),
      getProviderConnection: () => state.connection,
      getPermissionPolicy: () => ({ policyEpoch: 1 }),
      previewTurn: () => ({
        workspaceSet: { roots: [], digest: 'workspace' },
        skills: [],
        currentMessageId: 'preview:message',
        teamTurn: kind === 'tools',
        context: {
          ...state.context,
          fragments: [
            {
              id: 'preview-' + ++revision,
              source: 'history',
              trust: 'user',
              messageId: 'preview:message',
              content: textInput,
              createdAt: new Date().toISOString(),
            },
          ],
        },
      }),
    },
  });
  if (kind === 'credential-isolation')
    credential.mockImplementation(async () => {
      router.quarantinedRuntimeTasks.add('task');
      return { endpointDigest: digest, localConsentDigest: digest };
    });
  if (kind === 'unsafe') state.modelId = 'auto' + '-different';
  confirmNative
    .mockReset()
    .mockResolvedValueOnce({ response: kind === 'decline' ? 1 : 2 })
    .mockImplementationOnce(async () => {
      if (kind === 'late-isolation') router.quarantinedRuntimeTasks.add('task');
      if (kind === 'aba') router.selectionEpoch += 2;
      return { response: kind === 'cancel' ? 0 : 2 };
    });
  const accepted = kind === 'local' || kind === 'conflict' || kind === 'other-task';
  post.mockResolvedValueOnce(
    events(kind === 'conflict' ? { ...text, model: 'served' } : text, {
      ...end,
      model: 'alias-a',
      usage: { prompt_tokens: 27, completion_tokens: 3 },
    }),
  );
  const start = Reflect.get(IpcRouter.prototype, 'startSupplement') as (
    input: unknown,
    controller: AbortController,
  ) => Promise<unknown>;
  const result = await start.call(router, input, controller);
  expect(result).toEqual(
    accepted
      ? { completed: history.timeline('task')[0]?.turnId }
      : ['cancel', 'isolated', 'late-isolation', 'credential-isolation'].includes(kind)
        ? 'blocked'
        : 'ordinary',
  );
  expect(post).toHaveBeenCalledTimes(accepted ? 1 : 0);
  expect(confirmNative).toHaveBeenCalledTimes(
    ['isolated', 'unsafe', 'tools', 'retired'].includes(kind) ? 0 : kind === 'decline' ? 1 : 2,
  );
  expect(router.sendContextInput).toHaveBeenCalledTimes(kind === 'conflict' ? 1 : accepted ? 2 : 0);
  if (accepted) {
    const stored = db.prepare('SELECT usage_json FROM model_supplement_history').get();
    const usage = JSON.parse(String(stored?.usage_json));
    expect(usage.inputTokens).toBe(27);
    expect(usage.inputMeasurement).toBeUndefined();
    if (kind === 'local')
      expect(router.sendContextInput).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: 'complete',
          inputTokens: 27,
          turnId: history.timeline('task')[0]?.turnId,
        }),
      );
  }
  expect(modelSupplementRowsSchema.parse(history.timeline('task'))).toHaveLength(accepted ? 1 : 0);
});
it.each(['expired', 'unknown', 'missing', 'consent', 'credential', 'permanent'] as const)(
  'checks stored verification without a probe at %s',
  async (kind) => {
    const { state, send, credential, consent, check, history } = fixture();
    const before = Date.parse('2027-01-01T00:00:00.000Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(before);
    try {
      state.connection.verification = {
        ...state.connection.verification,
        expiresAt:
          kind === 'unknown'
            ? 'invalid'
            : kind === 'missing'
              ? null
              : new Date(before + (kind === 'expired' ? 0 : 100)).toISOString(),
      };
      if (kind === 'permanent')
        state.connection.verification = {
          status: 'not_required',
          verifiedAt: null,
          expiresAt: null,
          message: null,
        };
      if (kind === 'consent')
        consent.mockImplementation(async () => {
          clock.mockReturnValue(before + 100);
          return true;
        });
      if (kind === 'credential')
        credential.mockImplementation(async () => {
          clock.mockReturnValue(before + 100);
          return { endpointDigest: digest, localConsentDigest: digest };
        });
      post.mockResolvedValueOnce(events(text, end));
      expect(await send()).toBe(kind === 'permanent' ? 'completed' : 'blocked');
      expect(post).toHaveBeenCalledTimes(kind === 'permanent' ? 1 : 0);
      expect(history.timeline('task')).toHaveLength(kind === 'permanent' ? 1 : 0);
      if (['expired', 'unknown', 'missing'].includes(kind)) expect(check).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  },
);
it('keeps a partial answer, confirms cancellation and never retries', async () => {
  const { history, controller, send } = fixture();
  const begin = history.begin.bind(history);
  vi.spyOn(history, 'begin').mockImplementation((...args) => {
    const row = begin(...args);
    return {
      ...row,
      append: (delta) => {
        row.append(delta);
        controller.abort();
      },
    };
  });
  post.mockResolvedValueOnce(events(text, end));
  expect(await send()).toBe('canceled');
  expect(history.timeline('task')).toMatchObject([
    { state: 'canceled', answer: 'fragment', selected: null },
  ]);
  expect(post).toHaveBeenCalledTimes(1);
});
it('keeps a committed answer on a late cancellation', async () => {
  const { history, controller, send } = fixture();
  post.mockResolvedValueOnce(events(text, end));
  expect(await send()).toBe('completed');
  controller.abort();
  expect(history.timeline('task')).toMatchObject([{ state: 'completed', answer: 'fragment' }]);
});
it('rejects ordinary runtime startup for the same task before any provider activity', async () => {
  const started = {
    event: { taskId: 'task' },
    turnId: 'turn',
    modelSelection: {
      connectionId: connection.id,
      requestedProvider: connection.providerId,
      requestedModel: 'alias-a',
    },
    runtimeKind: 'provider',
    skills: [],
    text: 'question',
  };
  const router = Object.assign(Object.create(IpcRouter.prototype) as Record<string, unknown>, {
    canceledRuntimeTurns: new Set(),
    attachmentCapabilityByTurn: new Map(),
    quarantinedRuntimeTasks: new Set(['task']),
    persistence: { getActiveTurnId: () => started.turnId },
    finishQuarantinedRuntimeStart: vi.fn(),
    assertTurnWorkspaceHealthy: vi.fn(),
    startProviderTurn: vi.fn(),
  });
  const start = Reflect.get(IpcRouter.prototype, 'startSelectedRuntime') as (
    started: unknown,
    chat: boolean,
  ) => Promise<void>;
  await start.call(router, started, true);
  expect(router.finishQuarantinedRuntimeStart).toHaveBeenCalledExactlyOnceWith(started);
  expect(router.assertTurnWorkspaceHealthy).not.toHaveBeenCalled();
  expect(router.startProviderTurn).not.toHaveBeenCalled();
});
