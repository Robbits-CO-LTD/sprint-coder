import type * as Undici from 'undici';
import { IpcRouter, teamUsageOfferAvailable } from './ipc';
import { SqlitePersistenceClient } from './persistence';
import { SkillSettingsService } from './skill-settings-service';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IPC_CHANNELS,
  modelSupplementCancelSchema,
  modelSupplementRowsSchema,
  modelSupplementStartSchema,
} from '@sprint-coder/contracts';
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
    questionIndex: 0,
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
  expect(result).toBe('blocked');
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
  expect(await send()).toBe(kind === 'redirect' ? 'failed' : 'blocked');
  expect(post).toHaveBeenCalledTimes(kind === 'redirect' ? 1 : 0);
  expect(history.timeline('task')).toHaveLength(kind === 'redirect' ? 1 : 0);
});
it('appends only chunks until completion and cascades pending chunks on task deletion', () => {
  const { history, db } = fixture();
  const record = history.begin(owner, 'first', 'question');
  const chunks = () => db.prepare('SELECT chunk FROM model_supplement_chunks ORDER BY seq').all();
  record.append('one');
  record.append('・two');
  expect(db.prepare('SELECT answer FROM model_supplement_history').get()).toEqual({ answer: '' });
  expect(chunks()).toEqual([{ chunk: 'one' }, { chunk: '・two' }]);
  expect(history.timeline('task')[0]?.answer).toBe('one・two');
  record.complete('alias-a', null);
  expect(db.prepare('SELECT answer FROM model_supplement_history').get()).toEqual({
    answer: 'one・two',
  });
  expect(chunks()).toEqual([]);
  expect(() => record.append('late')).toThrow('Supplement no longer pending');
  history.begin(owner, 'second', 'next').append('partial');
  expect(chunks()).toHaveLength(1);
  db.exec('DELETE FROM tasks');
  expect(chunks()).toEqual([]);
  expect(db.prepare('SELECT * FROM model_supplement_history').all()).toEqual([]);
});
it('recovers pending chunks if finalization fails before cleanup', () => {
  const { history, db } = fixture();
  const record = history.begin(owner, 'turn', 'question');
  record.append('partial');
  db.exec(`CREATE TRIGGER refuse_cleanup BEFORE DELETE ON model_supplement_chunks
    BEGIN SELECT RAISE(ABORT,'cleanup failed'); END`);
  expect(() => record.complete('alias-a', null)).toThrow('cleanup failed');
  expect(history.timeline('task')).toMatchObject([{ state: 'pending', answer: 'partial' }]);
  db.exec('DROP TRIGGER refuse_cleanup');
  history.interruptPending();
  expect(history.timeline('task')).toMatchObject([{ state: 'interrupted', answer: 'partial' }]);
});
it('preserves the original on interruption, never reopens a consumed turn and omits missing reports', async () => {
  const { send, history, db, audit } = fixture();
  const pending = history.begin(owner, 'interrupted', 'original');
  db.exec("UPDATE model_supplement_history SET answer='legacy '");
  pending.append('part');
  pending.append('ial');
  const restored = new SupplementHistory(db);
  restored.interruptPending();
  expect(db.prepare('SELECT answer FROM model_supplement_history').get()).toEqual({
    answer: 'legacy partial',
  });
  expect(db.prepare('SELECT * FROM model_supplement_chunks').all()).toEqual([]);
  expect(() => pending.complete('alias-a', 'other')).toThrow();
  expect(() => restored.begin(owner, 'interrupted', 'retry')).toThrow();
  post.mockResolvedValueOnce(events(text, end));
  expect(await send()).toBe('completed');
  expect(restored.timeline('task')).toMatchObject([
    { question: 'original', answer: 'legacy partial', state: 'interrupted', selected: null },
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
const startSupplement = Reflect.get(IpcRouter.prototype, 'startSupplement') as (
  input: unknown,
  controller: AbortController,
) => Promise<unknown>;

function routerFixture({ client, profiles, broker }: ReturnType<typeof fixture>) {
  return Object.assign(Object.create(IpcRouter.prototype) as Record<string, unknown>, {
    window: { isDestroyed: () => false, webContents: { once: vi.fn() } },
    quarantinedRuntimeTasks: new Set<string>(),
    supplementAttempts: new Map(),
    webSearchAttempts: new Map(),
    pendingPermissionChanges: new Set(),
    selectionEpoch: 1,
    modelCatalog: { revision: 1, find: () => null },
    sendContextInput: vi.fn(),
    providerRegistry: { resolve: () => client },
    compatibleRuntime: client,
    providerProfiles: profiles,
    permissionBroker: broker,
    providerEndpointPolicy: new ProviderEndpointPolicy(),
    providerEgressTrustForConnection: () => 'trusted-local',
    providerSecrets: {
      get: () => JSON.stringify({ endpointDigest: digest, localConsentDigest: digest }),
    },
  });
}

it.each(['clock', 'instruction', 'memory'])(
  'rechecks SQLite project context after confirmation: %s',
  async (change) => {
    const setup = fixture();
    const homePath = mkdtempSync(join(tmpdir(), 'sc-supplement-'));
    const persistence = new SqlitePersistenceClient(join(homePath, 'test.sqlite3'));
    try {
      const { id: projectId } = persistence.createProject('Project');
      persistence.setProjectInstruction({
        projectId,
        expectedRevision: persistence.getProjectInstruction(projectId).revision,
        instruction: 'Project instruction',
      });
      const source = persistence.createTask('Source', true, projectId);
      const { turnId } = persistence.startTurn(source.id, 'request');
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        persistence.changeStage(source.id, turnId, stage);
      persistence.appendDelta(source.id, turnId, crypto.randomUUID(), 'answer');
      persistence.completeTurn(source.id, turnId, 'completed');
      const memory = persistence.createProjectMemoryFromTurn({
        projectId,
        sourceTurnId: turnId,
        content: 'Project memory',
      });
      const { id: taskId } = persistence.createTask('Supplement', true, projectId);
      const modelId = setup.state.modelId;
      persistence.createProviderConnection(connection);
      persistence.setTaskModelSelection(taskId, {
        connectionId: connection.id,
        requestedProvider: connection.providerId,
        requestedModel: modelId,
      });
      persistence.setDraft(taskId, 'question');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
      expect(
        persistence.previewTurn(taskId, 'question', [], [], 'supplement').context.projectItems,
      ).toMatchObject([
        { kind: 'instruction', capturedAt: now },
        { kind: 'memory', capturedAt: now },
      ]);
      confirmNative
        .mockReset()
        .mockResolvedValueOnce({ response: 2 })
        .mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 1000);
          if (change === 'instruction')
            persistence.setProjectInstruction({
              projectId,
              expectedRevision: persistence.getProjectInstruction(projectId).revision,
              instruction: 'Changed',
            });
          if (change === 'memory')
            persistence.updateProjectMemory({
              memoryId: memory.id,
              expectedRevision: memory.revision,
              content: 'Changed',
            });
          return { response: 2 };
        });
      post.mockResolvedValueOnce(events(text, end));
      const result = await startSupplement.call(
        Object.assign(routerFixture(setup), { persistence }),
        modelSupplementStartSchema.parse({
          taskId,
          connectionId: connection.id,
          modelId,
          text: 'question',
          generation: 1,
          attempt: crypto.randomUUID(),
        }),
        setup.controller,
      );
      expect(confirmNative).toHaveBeenCalledTimes(2);
      expect(result).toEqual(change === 'clock' ? { completed: expect.any(String) } : 'blocked');
      expect(post).toHaveBeenCalledTimes(change === 'clock' ? 1 : 0);
    } finally {
      vi.useRealTimers();
      persistence.close();
      rmSync(homePath, { recursive: true, force: true });
    }
  },
);

it('sends one tool-free SQLite preview despite the ordinary Skill catalog and Team offer', async () => {
  const setup = fixture();
  const { state } = setup;
  const homePath = mkdtempSync(join(tmpdir(), 'sc-supplement-'));
  const persistence = new SqlitePersistenceClient(join(homePath, 'test.sqlite3'));
  try {
    const { id: taskId } = persistence.createTask('Supplement');
    persistence.createProviderConnection(connection);
    persistence.setTaskModelSelection(taskId, {
      connectionId: connection.id,
      requestedProvider: connection.providerId,
      requestedModel: state.modelId,
    });
    persistence.setDraft(taskId, 'question');
    const skills = new SkillSettingsService({ homePath });
    // Main's built-in startup catalog needs no user Skill store on disk.
    skills.markContextCatalogUnavailable();
    persistence.setSkillCatalogContextProvider(skills.contextCatalogForTurn.bind(skills));
    persistence.setTeamUsageMode('auto');
    persistence.setTeamUsageOfferProvider((runtime) =>
      teamUsageOfferAvailable({
        ...runtime,
        providerToolsAvailable: true,
        leaderMcpEnabled: true,
        teamSkillReady: true,
        teamMcpBridgeReady: true,
        workspaceRepositoryReady: true,
      }),
    );
    const ordinary = persistence.previewTurn(taskId, 'question', [], []);
    expect(ordinary.teamUsageOffer).toBe('auto');
    expect(ordinary.context.fragments.at(-1)?.id).toBe('turn:preview:skill-catalog');
    const handle = vi.fn();
    const router = Object.assign(routerFixture(setup), {
      persistence,
      handle,
      handleMutation: vi.fn(),
      mailbox: { run: (_id: string, run: () => unknown) => run() },
      updateInstallMutationGate: { run: (run: () => unknown) => run() },
    });
    IpcRouter.prototype.register.call(router);
    const handler = (name: string) => handle.mock.calls.find(([channel]) => channel === name)![3];
    const cancel = handler(IPC_CHANNELS.modelSupplementCancel);
    confirmNative.mockReset().mockResolvedValue({ response: 2 });
    const input = modelSupplementStartSchema.parse({
      taskId,
      connectionId: connection.id,
      modelId: state.modelId,
      text: 'question',
      generation: 1,
      attempt: crypto.randomUUID(),
    });
    const attempt = input.attempt;
    router.webSearchAttempts.set(taskId, { attempt, controller: setup.controller, started: false });
    expect(await handler(IPC_CHANNELS.modelSupplementStart)(input)).toBe('blocked');
    router.webSearchAttempts.delete(taskId);
    router.supplementAttempts.set(taskId, {
      attempt,
      controller: setup.controller,
      started: false,
    });
    expect(await handler(IPC_CHANNELS.webSearchStart)(input)).toBe('blocked');
    router.supplementAttempts.delete(taskId);
    expect(confirmNative).not.toHaveBeenCalled();
    // Simulate an invalidation already in transit when Main commits the dispatch.
    post.mockImplementationOnce(async () => {
      cancel(modelSupplementCancelSchema.parse({ taskId, attempt, beforeStartOnly: true }));
      return events(text, end);
    });
    const result = await handler(IPC_CHANNELS.modelSupplementStart)(input);
    expect(result).toEqual({ completed: expect.any(String) });
    expect(router.supplementAttempts.has(taskId)).toBe(false);
    expect(router.sendContextInput).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'start', taskId, supplementAttempt: input.attempt }),
    );
    expect(confirmNative).toHaveBeenCalledTimes(2);
    expect(confirmNative.mock.calls[1]?.[1].detail).toMatch(/質問\nquestion$/);
    expect(post).toHaveBeenCalledTimes(1);
    const body = JSON.parse(post.mock.calls[0]![1].body);
    expect(body.tools).toBeUndefined();
    expect(body.messages.filter((m: { role: string }) => m.role === 'user')).toEqual([
      { role: 'user', content: 'question' },
    ]);
    expect(persistence.supplements?.timeline(taskId)).toMatchObject([
      { question: 'question', state: 'completed' },
    ]);
  } finally {
    persistence.close();
    rmSync(homePath, { recursive: true, force: true });
  }
});

it.each([
  'isolated',
  'late-isolation',
  'credential-isolation',
  'other-task',
  'local',
  'conflict',
  'decline',
  'decline-second',
  'changed-connection',
  'changed-source',
  'cloud',
  'trailing-background',
  'cancel',
  'aba',
  'unsafe',
  'tools',
  'retired',
] as const)('binds the Router preview and confirmation to one request: %s', async (kind) => {
  const setup = fixture();
  const { history, state, controller, profiles, db, credential } = setup;
  db.exec("UPDATE tasks SET draft='question'");
  const textInput = 'question';
  let sourceTaskId = 'original';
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
  const router = Object.assign(routerFixture(setup), {
    quarantinedRuntimeTasks: new Set(kind === 'isolated' ? ['task'] : ['other']),
    providerEgressTrustForConnection: () => (kind === 'retired' ? 'untrusted' : 'trusted-local'),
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
          projectItems:
            kind === 'changed-source'
              ? [
                  {
                    id: 'memory',
                    kind: 'memory',
                    authority: 'user',
                    content: 'same',
                    sealedDigest: digest,
                    sourceTaskId,
                    localOnly: true,
                    capturedAt: now,
                  },
                ]
              : [],
          fragments: [
            {
              id: 'preview-' + ++revision,
              source: 'history',
              trust: 'user',
              messageId: 'preview:message',
              content: textInput,
              createdAt: new Date().toISOString(),
            },
            ...(kind === 'trailing-background'
              ? [{ source: 'background', messageId: null, content: 'other' }]
              : []),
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
  if (kind === 'cloud')
    vi.spyOn(profiles, 'get').mockReturnValue({
      ...profiles.get(connection.providerId),
      computeLocation: 'cloud',
    });
  confirmNative
    .mockReset()
    .mockResolvedValueOnce({ response: kind === 'decline' ? 1 : 2 })
    .mockImplementationOnce(async () => {
      if (kind === 'late-isolation') router.quarantinedRuntimeTasks.add('task');
      if (kind === 'aba') router.selectionEpoch += 2;
      if (kind === 'changed-connection') state.connection = { ...connection, enabled: false };
      if (kind === 'changed-source') sourceTaskId = 'other';
      return { response: kind === 'cancel' ? 0 : kind === 'decline-second' ? 1 : 2 };
    });
  const accepted = ['local', 'conflict', 'other-task', 'trailing-background'].includes(kind);
  post.mockResolvedValueOnce(
    events(kind === 'conflict' ? { ...text, model: 'served' } : text, {
      ...end,
      model: 'alias-a',
      usage: { prompt_tokens: 27, completion_tokens: 3 },
    }),
  );
  const result = await startSupplement.call(router, input, controller);
  expect(result).toEqual(
    accepted
      ? { completed: history.timeline('task')[0]?.turnId }
      : ['decline', 'decline-second'].includes(kind)
        ? 'ordinary'
        : 'blocked',
  );
  expect(post).toHaveBeenCalledTimes(accepted ? 1 : 0);
  expect(confirmNative).toHaveBeenCalledTimes(
    ['isolated', 'unsafe', 'tools', 'retired', 'cloud'].includes(kind)
      ? 0
      : kind === 'decline'
        ? 1
        : 2,
  );
  expect(router.sendContextInput).toHaveBeenCalledTimes(kind === 'conflict' ? 1 : accepted ? 2 : 0);
  if (accepted) {
    expect(history.timeline('task')[0]?.question).toBe(textInput);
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
