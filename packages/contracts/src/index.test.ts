import { describe, expect, expectTypeOf, it } from 'vitest';
import * as contracts from './index';
import {
  claudeEffortSchema,
  commandEnvelopeSchema,
  contextUsageSchema,
  executionResolutionSchema,
  modelCatalogQueryInputSchema,
  modelSelectionSchema,
  providerProfileConnectionCreateInputSchema,
  providerProfileSchema,
  permissionSettingsSchema,
  permissionSetInputSchema,
  providerConnectionRateLimitLowerInputSchema,
  providerConnectionSchema,
  projectAssignTaskInputSchema,
  projectCreateInputSchema,
  fileChangeSchema,
  fileEditFrameSchema,
  filePathPayloadSchema,
  fileSaveInputSchema,
  projectFoldersReplaceInputSchema,
  effectiveWorkspaceSetSchema,
  projectInstructionSetInputSchema,
  projectSummarySchema,
  projectUpdateInputSchema,
  publicErrorSchema,
  runtimeSettingsSchema,
  updateHealthSchema,
  updateCheckResultSchema,
  teamModelResearchSettingsSchema,
  teamModelRestrictionSchema,
  taskRenameInputSchema,
  teamBudgetStatusSchema,
  teamActivitySummarySchema,
  teamBlueprintSchema,
  teamDetailSchema,
  teamExecutionSummarySchema,
  teamExecutionIsolationSchema,
  teamResumeExecutionIntegrationInputSchema,
  teamRetainedWorktreeInspectionSchema,
  teamRetainedWorktreeListSchema,
  teamRetainedWorktreeRefSchema,
  TEAM_RETAINED_WORKTREE_INSPECTION_LIMIT,
  TEAM_RETAINED_WORKTREE_LIST_LIMIT,
  teamEventSchema,
  teamSubscriptionInputSchema,
  teamSubscriptionSnapshotSchema,
  teamHireWorkerInputSchema,
  teamMessageSummarySchema,
  teamAssignMissionInputSchema,
  teamMissionSummarySchema,
  teamPolicyUpdateInputSchema,
  teamSendMessageInputSchema,
  teamSummarySchema,
  teamWorkerRefSchema,
  toolCatalogSnapshotSchema,
  turnEventSchema,
  turnSnapshotSchema,
  turnDisplayOrderSchema,
  workerCompletionSchema,
  workerSummarySchema,
  SKILL_INSTALL_INPUT_JSON_SCHEMA,
  skillInstallInputSchema,
  PROJECT_FOLDER_LIMIT,
} from './index';

type Parser = { parse(value: unknown): unknown };
const approvalContracts = contracts as typeof contracts & {
  approvalDecisionSchema: Parser;
  approvalSummarySchema: Parser;
  approvalResolveInputSchema: Parser;
};

const pendingApproval = {
  id: 'approval-1',
  taskId: 'task-1',
  turnId: 'turn-1',
  callId: 'call-1',
  state: 'pending',
  decision: null,
  revision: 0,
  policyEpoch: 3,
  toolName: 'fetch_url',
  reason: 'The task requested network access.',
  target: 'https://example.com',
  impact: 'Sends a request to an external service.',
  execution: 'GET https://example.com',
  risk: 'medium',
  capability: 'network.fetch',
  challenge: 'approval-challenge-0001',
  createdAt: '2026-07-22T12:00:00.000Z',
  expiresAt: '2026-07-22T12:05:00.000Z',
} as const;

describe('public contracts', () => {
  it('tells the Turns that go on with the same work by their exact, fixed request', () => {
    const { isSameWorkContinuationRequest: same } = contracts;
    expect(same(contracts.TEAM_AUTO_CONTINUE_REQUEST)).toBe(true);
    expect(same(contracts.GOAL_AUTO_CONTINUE_REQUEST)).toBe(true);
    expect(same(contracts.RESUME_TURN_REQUEST)).toBe(true);
    // Saved conversations hold this text: it is recognized only while it stays the same.
    expect(contracts.GOAL_AUTO_CONTINUE_REQUEST).toBe(
      'Goalの自動継続：同じ目標の範囲で残作業を続けてください。',
    );
    // A person who adds to it, or asks in their own words, asks for something new.
    expect(same(`${contracts.RESUME_TURN_REQUEST}\nそれと、色も直して。`)).toBe(false);
    expect(same('Goalを続けてください:\n\n集計を直す')).toBe(false);
    expect(same('続けて')).toBe(false);
  });

  it('permits only bounded, internal progress metadata on events and snapshots', () => {
    const operation = {
      phase: 'operation',
      round: 2,
      id: '4d202f2d-fc19-4532-9e6c-1b8242b2d72f',
      kind: 'read',
      state: 'running',
    };
    const event = {
      type: 'turn.progress',
      taskId: 'task',
      turnId: 'turn',
      seq: 4,
      progress: operation,
    };
    const active = {
      turnId: 'turn',
      stage: 'executing',
      startedAtEpochMs: 0,
      messageId: null,
      streamedText: '',
    };
    const schema = turnSnapshotSchema.shape.activeTurn;
    expect(schema.safeParse(active).success).toBe(true);
    for (const progress of [
      operation,
      { round: 1, phase: 'waiting' },
      { round: 2, phase: 'generating' },
      { round: 2, phase: 'idle' },
    ]) {
      expect(turnEventSchema.safeParse({ ...event, progress }).success).toBe(true);
      expect(schema.safeParse({ ...active, progress }).success).toBe(true);
    }
    for (const change of [
      { callId: 'external' },
      { text: 'raw' },
      { arguments: {} },
      { kind: 'arbitrary' },
      { id: 'external' },
      { round: 0 },
      { state: 'unknown' },
    ]) {
      const progress = { ...operation, ...change };
      expect(turnEventSchema.safeParse({ ...event, progress }).success).toBe(false);
      expect(schema.safeParse({ ...active, progress }).success).toBe(false);
    }
  });

  const teamPolicy = {
    maxAgentDepth: 4,
    maxConcurrentExecutions: 8,
    allowWorkerDirectMessages: true,
    budgetMode: 'bounded',
  } as const;

  it('carries corrupt SQLite bundle diagnostics in startup recovery', () => {
    expect(
      contracts.databaseRecoverySchema.parse({
        corruptionDetected: true,
        restoredFromBackup: true,
        freshStart: false,
        corruptBundlePath: '/diagnostics/sprint-coder.db.corrupt-id',
        possibleCommittedDataLoss: true,
        interruptedTurns: 0,
      }),
    ).toMatchObject({
      corruptBundlePath: '/diagnostics/sprint-coder.db.corrupt-id',
      possibleCommittedDataLoss: true,
    });
  });

  it('keeps conversation image bytes out of events and scopes reads to a Task', () => {
    const taskId = 'task';
    const turnId = 'turn';
    const id = 'a974a22d-34f8-45ae-9ab0-13fbfc990ce4';
    const image = {
      id,
      taskId,
      turnId,
      caption: '図',
      byteLength: 12,
      createdAt: '2026-08-05T00:00:00.000Z',
    };
    const event = { type: 'image.shown', seq: 1, taskId, turnId, image };
    expect(turnEventSchema.parse(event)).toEqual(event);
    expect(
      turnEventSchema.safeParse({ ...event, image: { ...image, base64: 'AAAA' } }).success,
    ).toBe(false);
    expect(contracts.shownImageRefSchema.safeParse({ imageId: id }).success).toBe(false);
    expect(contracts.generatedImageRefSchema.safeParse({ imageId: 'a'.repeat(64) }).success).toBe(
      false,
    );
    expect(
      contracts.conversationImageBytesSchema.safeParse({
        id,
        mimeType: 'image/svg+xml',
        base64: 'AAAA',
      }).success,
    ).toBe(false);
  });

  it('bounds public image attachment draft metadata', () => {
    const attachment = {
      id: 'attachment-1',
      fileName: 'diagram.png',
      mimeType: 'image/png',
      byteLength: 4 * 1024 * 1024,
      createdAt: '2026-08-05T00:00:00.000Z',
    } as const;
    expect(contracts.imageAttachmentMetadataListSchema.parse([attachment])).toEqual([attachment]);
    expect(() =>
      contracts.imageAttachmentMetadataListSchema.parse([attachment, attachment]),
    ).toThrow(/unique/i);
    expect(() =>
      contracts.imageAttachmentMetadataListSchema.parse(
        Array.from({ length: 4 }, (_, index) => ({
          ...attachment,
          id: `attachment-${index}`,
          byteLength: 5 * 1024 * 1024,
        })),
      ),
    ).toThrow(/aggregate/i);
    expect(() =>
      contracts.imageAttachmentMetadataSchema.parse({
        ...attachment,
        mimeType: 'image/gif',
      }),
    ).toThrow();
  });

  it('keeps native drop paths in a bounded private input and out of the public result', () => {
    const request = {
      taskId: 'task-1',
      selectionIdentity: 'verified-selection',
      generation: 1,
      paths: ['C:\\fixtures\\diagram.png'],
    };
    expect(contracts.imageAttachmentDropInputSchema.parse(request)).toEqual(request);
    expect(
      contracts.imageAttachmentDropInputSchema.safeParse({
        ...request,
        paths: Array(contracts.IMAGE_ATTACHMENT_MAX_COUNT + 1).fill(request.paths[0]),
      }).success,
    ).toBe(false);
    expect(
      contracts.imageAttachmentDropInputSchema.safeParse({ ...request, generation: -1 }).success,
    ).toBe(false);

    const result = { taskId: request.taskId, added: 0, rejected: ['画像を読み込めませんでした'] };
    expect(contracts.imageAttachmentDropResultSchema.parse(result)).toEqual(result);
    expect(
      contracts.imageAttachmentDropResultSchema.safeParse({ ...result, paths: request.paths })
        .success,
    ).toBe(false);
  });

  describe('context preview boundary', () => {
    const input = {
      taskId: 'task',
      modelId: 'model',
      connectionId: 'local',
      generation: 3,
      text: '合成入力',
      skills: [],
      attachmentIds: [],
      contextLimit: 8192,
      desiredOutput: 0,
      outputLimit: null,
      separateReservation: null,
    };
    it('accepts explicit zero and per-field removal', () => {
      for (const separateReservation of [0, null])
        expect(
          contracts.contextPreviewInputSchema.parse({ ...input, separateReservation }),
        ).toEqual({ ...input, separateReservation });
    });
    it.each([
      { contextLimit: 0 },
      { outputLimit: -1 },
      { desiredOutput: 1.5 },
      { desiredOutput: Number.MAX_SAFE_INTEGER + 1 },
      { separateReservation: 8193 },
      { separateReservation: '1' },
      { generation: -1 },
      { outputSource: 'verified' },
      { contextSource: 'user' },
      { tools: [] },
      { path: 'example' },
      { url: 'example' },
      { history: [] },
      { text: '   ' },
      { outputLimit: Infinity },
    ])('rejects invalid conditions and authority claims %j', (patch) => {
      expect(contracts.contextPreviewInputSchema.safeParse({ ...input, ...patch }).success).toBe(
        false,
      );
    });
  });

  it.each([
    [
      'start',
      contracts.turnStartInputSchema,
      { attachmentIds: [], attachmentSelectionIdentity: null },
    ],
    ['queue', contracts.turnQueueInputSchema, {}],
    ['steer', contracts.turnSteerInputSchema, { expectedTurnId: 'turn-1' }],
    ['stop-and-send', contracts.turnStopAndSendInputSchema, {}],
  ] as const)(
    'preserves %s text while rejecting blank or oversized input',
    (_kind, schema, extra) => {
      const input = {
        taskId: 'task-1',
        text: '    担当を雇ってください。\n\nこの例文を添削してください。\n',
        ...extra,
      };
      expect(schema.parse(input).text).toBe(input.text);
      expect(schema.safeParse({ ...input, text: ' \t\r\n　' }).success).toBe(false);
      expect(schema.parse({ ...input, text: ` ${'x'.repeat(99_999)}` }).text).toHaveLength(100_000);
      expect(schema.safeParse({ ...input, text: ` ${'x'.repeat(100_000)}` }).success).toBe(false);
    },
  );

  it('preserves Goal Markdown while enforcing raw length and nonblank input', () => {
    const input = {
      taskId: 'task-1',
      objective: '    担当を雇ってください。\n\nこの例文を添削してください。\n',
    };
    expect(contracts.goalStartInputSchema.parse(input).objective).toBe(input.objective);
    expect(
      contracts.goalStartInputSchema.safeParse({ ...input, objective: ' \t\r\n　' }).success,
    ).toBe(false);
    expect(
      contracts.goalStartInputSchema.parse({ ...input, objective: ` ${'x'.repeat(3999)}` })
        .objective,
    ).toHaveLength(4000);
    expect(
      contracts.goalStartInputSchema.safeParse({ ...input, objective: ` ${'x'.repeat(4000)}` })
        .success,
    ).toBe(false);
  });

  it('keeps image IDs exclusive to direct Turn start and defaults old message outputs', () => {
    expect(
      contracts.turnStartInputSchema.parse({
        taskId: 'task-1',
        text: 'この画像を説明して',
        attachmentIds: ['attachment-1'],
        attachmentSelectionIdentity: 'selection-1',
      }),
    ).toMatchObject({
      attachmentIds: ['attachment-1'],
      attachmentSelectionIdentity: 'selection-1',
      skills: [],
    });
    expect(() =>
      contracts.turnStartInputSchema.parse({
        taskId: 'task-1',
        text: 'missing identity',
        attachmentIds: ['attachment-1'],
        attachmentSelectionIdentity: null,
      }),
    ).toThrow();
    expect(
      contracts.turnStartInputSchema.parse({
        taskId: 'task-1',
        text: 'text only',
        attachmentIds: [],
        attachmentSelectionIdentity: null,
      }),
    ).toMatchObject({ attachmentIds: [], attachmentSelectionIdentity: null });
    expect(() =>
      contracts.turnStartInputSchema.parse({ taskId: 'task-1', text: 'missing IDs' }),
    ).toThrow();
    expect(() =>
      contracts.turnQueueInputSchema.parse({
        taskId: 'task-1',
        text: 'queue',
        attachmentIds: ['attachment-1'],
      }),
    ).toThrow();
    expect(
      contracts.chatMessageSchema.parse({
        id: 'message-1',
        taskId: 'task-1',
        turnId: null,
        author: 'user',
        content: 'legacy',
        createdAt: '2026-08-05T00:00:00.000Z',
      }).attachments,
    ).toEqual([]);
  });

  it('validates Project summaries and mutation CAS inputs', () => {
    expect(projectCreateInputSchema.parse({ name: '  Project A  ' })).toEqual({
      name: 'Project A',
    });
    expect(projectCreateInputSchema.parse({ name: 'Project A', folders: [] })).toEqual({
      name: 'Project A',
      folders: [],
    });
    expect(
      projectUpdateInputSchema.parse({
        projectId: 'project-1',
        expectedRevision: 2,
        archived: true,
      }),
    ).toEqual({ projectId: 'project-1', expectedRevision: 2, archived: true });
    expect(
      projectAssignTaskInputSchema.parse({
        projectId: 'project-1',
        taskId: 'task-1',
        expectedProjectId: null,
      }),
    ).toEqual({ projectId: 'project-1', taskId: 'task-1', expectedProjectId: null });
    expect(() =>
      projectUpdateInputSchema.parse({ projectId: 'project-1', expectedRevision: 2 }),
    ).toThrow();
    expect(() => projectCreateInputSchema.parse({ name: ' '.repeat(121) })).toThrow();
    expect(
      projectSummarySchema.parse({
        id: 'project-1',
        name: 'Project A',
        archived: false,
        revision: 1,
        taskCount: 0,
        lastActivityAt: '2026-07-31T00:00:00.000Z',
        createdAt: '2026-07-31T00:00:00.000Z',
        updatedAt: '2026-07-31T00:00:00.000Z',
      }),
    ).toMatchObject({
      id: 'project-1',
      revision: 1,
      folderCount: 0,
      primaryFolder: null,
    });
    expect(
      projectFoldersReplaceInputSchema.parse({
        projectId: 'project-1',
        expectedRevision: 1,
        folders: [
          { path: '/tmp/a', role: 'primary' },
          { path: '/tmp/b', role: 'secondary' },
        ],
      }).folders,
    ).toHaveLength(2);
    expect(() =>
      projectFoldersReplaceInputSchema.parse({
        projectId: 'project-1',
        expectedRevision: 1,
        folders: [{ path: '/tmp/a', role: 'secondary' }],
      }),
    ).toThrow('Primary');
    expect(
      effectiveWorkspaceSetSchema.parse({
        source: 'none',
        projectId: 'project-1',
        primaryRootId: null,
        roots: [],
        digest: 'a'.repeat(64),
      }),
    ).toMatchObject({ source: 'none', roots: [] });
  });

  it('preserves rooted file identity and upgrades legacy Primary records', () => {
    expect(fileChangeSchema.parse({ path: 'src/index.ts', kind: 'update' })).toMatchObject({
      rootId: 'legacy-primary',
      rootLabel: 'Workspace',
      path: 'src/index.ts',
    });
    expect(
      fileEditFrameSchema.parse({
        taskId: 'task-1',
        turnId: 'turn-1',
        rootId: 'root-b',
        rootLabel: 'test2',
        path: 'src/index.ts',
        text: 'changed',
        complete: true,
        source: 'disk',
        baseline: null,
      }),
    ).toMatchObject({ rootId: 'root-b', rootLabel: 'test2' });
    expect(filePathPayloadSchema.parse({ taskId: 'task-1', path: 'src/index.ts' })).toMatchObject({
      rootId: 'legacy-primary',
    });
    expect(
      fileSaveInputSchema.parse({
        taskId: 'task-1',
        rootId: 'root-b',
        path: 'src/index.ts',
        text: 'changed',
        baseDigest: 'a'.repeat(64),
      }),
    ).toMatchObject({ rootId: 'root-b' });
  });

  it('bounds Project instruction by UTF-8 bytes and upgrades legacy usage with zero Project tokens', () => {
    expect(
      projectInstructionSetInputSchema.parse({
        projectId: 'project-1',
        expectedRevision: 1,
        instruction: 'a'.repeat(16_384),
      }).instruction,
    ).toHaveLength(16_384);
    expect(() =>
      projectInstructionSetInputSchema.parse({
        projectId: 'project-1',
        expectedRevision: 1,
        instruction: 'あ'.repeat(5_462),
      }),
    ).toThrow();
    expect(
      contextUsageSchema.parse({ usedTokens: 2, hardCapTokens: 32_000, fragments: [] }),
    ).toMatchObject({ projectTokens: 0 });
  });

  it('defaults a pre-v55 persisted TaskSummary projectId to null during operation replay', () => {
    expect(
      contracts.taskSummarySchema.parse({
        id: 'task-1',
        title: 'Legacy replay',
        pinned: false,
        archived: false,
        goal: null,
        workspacePath: null,
        localOnly: false,
        createdAt: '2026-07-31T00:00:00.000Z',
        updatedAt: '2026-07-31T00:00:00.000Z',
      }).projectId,
    ).toBeNull();
  });

  it('rejects cyclic Team Blueprint parent relationships', () => {
    const role = {
      title: 'Role',
      responsibility: 'Investigate',
      scope: [],
      nonGoals: [],
      doneCriteria: [],
      required: true,
      canDelegate: false,
    };
    expect(() =>
      teamBlueprintSchema.parse({
        version: 1,
        kind: 'team',
        policy: teamPolicy,
        leaderInstructions: 'Lead the team',
        roles: [
          { ...role, key: 'a', parentKey: 'b' },
          { ...role, key: 'b', parentKey: 'a' },
        ],
      }),
    ).toThrow(/循環/);
  });

  it('reports Team Blueprint graph errors at the invalid role fields', () => {
    const result = teamBlueprintSchema.safeParse({
      version: 1,
      kind: 'team',
      policy: teamPolicy,
      leaderInstructions: 'Lead the team',
      roles: [
        {
          key: 'reviewer',
          title: 'Reviewer',
          parentKey: 'missing-parent',
          responsibility: 'Review',
          scope: [],
          nonGoals: [],
          doneCriteria: ['Reviewed'],
          required: true,
          canDelegate: false,
        },
      ],
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Expected invalid Team Blueprint');
    expect(result.error.issues).toContainEqual(
      expect.objectContaining({
        path: ['roles', 0, 'parentKey'],
        message: expect.stringContaining('親Roleが存在しません'),
      }),
    );
  });

  it('keeps the published Skill package JSON Schema aligned with the Zod limits', () => {
    expect(SKILL_INSTALL_INPUT_JSON_SCHEMA).toEqual({
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['chat', 'team'] },
        skillId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]*$',
        },
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 256,
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', minLength: 1, maxLength: 500 },
              content: { type: 'string', maxLength: 1_048_576 },
            },
            required: ['path', 'content'],
            additionalProperties: false,
          },
        },
      },
      required: ['kind', 'skillId', 'files'],
      additionalProperties: false,
    });
    expect(
      skillInstallInputSchema.parse({
        kind: 'chat',
        skillId: 'review.helper',
        files: [{ path: 'a/b/c/d/e/f/g/h/SKILL.md', content: '' }],
      }),
    ).toBeDefined();
  });

  it('rejects Skill package paths that escape the managed package', () => {
    const input = {
      kind: 'chat',
      skillId: 'reviewer',
      files: [{ path: 'SKILL.md', content: 'safe' }],
    } as const;
    expect(skillInstallInputSchema.parse(input)).toEqual(input);
    for (const path of ['../SKILL.md', '/tmp/SKILL.md', 'team/../../SKILL.md', 'team\\SKILL.md'])
      expect(() =>
        skillInstallInputSchema.parse({
          ...input,
          files: [{ path, content: 'unsafe' }],
        }),
      ).toThrow();
  });

  it('validates optimistic Team Policy updates', () => {
    expect(
      teamPolicyUpdateInputSchema.parse({
        taskId: 'task-1',
        policy: teamPolicy,
        expectedRevision: 3,
      }),
    ).toEqual({ taskId: 'task-1', policy: teamPolicy, expectedRevision: 3 });
    expect(() =>
      teamPolicyUpdateInputSchema.parse({
        taskId: 'task-1',
        policy: { ...teamPolicy, maxConcurrentExecutions: 101 },
        expectedRevision: 3,
      }),
    ).toThrow();
    expect(() =>
      teamPolicyUpdateInputSchema.parse({
        taskId: 'task-1',
        policy: teamPolicy,
        expectedRevision: -1,
      }),
    ).toThrow();
  });

  it('validates the global Team model research setting without coercion', () => {
    expect(teamModelResearchSettingsSchema.parse({ researchBeforeHiring: true })).toEqual({
      researchBeforeHiring: true,
    });
    expect(() => teamModelResearchSettingsSchema.parse({ researchBeforeHiring: 'true' })).toThrow();
  });

  it('requires at least one unique model when Team models are restricted', () => {
    const identity = {
      connectionId: 'builtin:codex-cli',
      providerId: 'openai',
      modelId: 'gpt-5.6-sol',
    };
    expect(
      teamModelRestrictionSchema.parse({ mode: 'selected', allowedModels: [identity] }),
    ).toEqual({ mode: 'selected', allowedModels: [identity] });
    expect(() =>
      teamModelRestrictionSchema.parse({ mode: 'selected', allowedModels: [] }),
    ).toThrow();
    expect(() =>
      teamModelRestrictionSchema.parse({
        mode: 'selected',
        allowedModels: [identity, identity],
      }),
    ).toThrow();
    expect(teamModelRestrictionSchema.parse({ mode: 'all', allowedModels: [] })).toEqual({
      mode: 'all',
      allowedModels: [],
    });
  });

  it('validates a declarative OpenAI-compatible Provider Profile', () => {
    expect(
      providerProfileSchema.parse({
        id: 'example',
        displayName: 'Example API',
        baseUrl: 'https://api.example.com/v1',
        baseUrlConfigurable: false,
        computeLocation: 'cloud',
        protocol: 'chat_completions',
        modelsPath: '/models',
        curatedModels: [],
        verificationModel: null,
        authentication: { headerName: 'Authorization', scheme: 'Bearer' },
        requiredCredentialFields: ['api_key'],
        errorOverrides: [{ status: 429, category: 'rate_limited', retryable: true }],
        sourceReference: 'https://docs.example.com/openai-compatibility',
        reviewedAt: '2026-07-28T00:00:00.000Z',
      }),
    ).toMatchObject({ id: 'example', protocol: 'chat_completions', computeLocation: 'cloud' });
  });

  it('accepts all three model access filters and rejects a fourth entry', () => {
    const base = {
      taskId: 'task-1',
      text: '',
      connectionIds: [],
      providerIds: [],
      capabilities: [],
      availableOnly: true,
      cursor: null,
      limit: 50,
    };
    expect(
      modelCatalogQueryInputSchema.parse({
        ...base,
        accessTypes: ['subscription', 'api', 'local'],
      }).accessTypes,
    ).toEqual(['subscription', 'api', 'local']);
    expect(() =>
      modelCatalogQueryInputSchema.parse({
        ...base,
        accessTypes: ['subscription', 'api', 'local', 'api'],
      }),
    ).toThrow();
  });

  it('allows an OpenAI-compatible Profile Connection to omit an optional API key', () => {
    expect(
      providerProfileConnectionCreateInputSchema.parse({
        profileId: 'ollama',
        displayName: 'Local Ollama',
      }),
    ).toEqual({
      profileId: 'ollama',
      displayName: 'Local Ollama',
    });
  });

  it('keeps requested selection separate from observed execution resolution', () => {
    expect(
      modelSelectionSchema.parse({
        connectionId: 'builtin:claude-cli',
        requestedProvider: 'anthropic',
        requestedModel: 'claude-opus-5',
      }),
    ).toMatchObject({ connectionId: 'builtin:claude-cli' });
    expect(
      executionResolutionSchema.parse({
        resolvedProvider: null,
        resolvedModel: 'claude-opus-5-20260715',
      }),
    ).toMatchObject({ resolvedProvider: null });
    expect(() =>
      modelSelectionSchema.parse({
        connectionId: 'builtin:codex-cli',
        requestedProvider: null,
        requestedModel: 'gpt-5.6-sol',
      }),
    ).toThrow();
  });

  it('validates Provider Connections independently from legacy Chat runtime kinds', () => {
    expect(
      providerConnectionSchema.parse({
        id: 'builtin:claude-cli',
        providerId: 'anthropic',
        runtimeKind: 'builtin_cli',
        displayName: 'Claude CLI',
        enabled: true,
        secretReference: null,
        verification: {
          status: 'not_required',
          verifiedAt: null,
          expiresAt: null,
          message: null,
        },
        rateLimit: {
          mode: 'bypass',
          maxConcurrentRequests: null,
          requestsPerMinute: null,
          tokensPerMinute: null,
          lastObservedRateLimitHeaders: null,
        },
        createdAt: '2026-07-28T00:00:00.000Z',
        updatedAt: '2026-07-28T00:00:00.000Z',
      }),
    ).toMatchObject({ runtimeKind: 'builtin_cli' });
    expect(() =>
      providerConnectionSchema.parse({
        id: 'bad connection id',
        providerId: 'Anthropic',
        runtimeKind: 'claude',
        displayName: '',
        enabled: true,
        secretReference: null,
        verification: {
          status: 'unverified',
          verifiedAt: null,
          expiresAt: null,
          message: null,
        },
        rateLimit: {
          mode: 'auto',
          maxConcurrentRequests: 2,
          requestsPerMinute: null,
          tokensPerMinute: null,
          lastObservedRateLimitHeaders: null,
        },
        createdAt: 'invalid',
        updatedAt: 'invalid',
      }),
    ).toThrow();
  });

  it('requires a positive lower-only Provider rate-limit patch', () => {
    expect(
      providerConnectionRateLimitLowerInputSchema.parse({
        connectionId: 'connection:openai-primary',
        maxConcurrentRequests: 1,
      }),
    ).toEqual({
      connectionId: 'connection:openai-primary',
      maxConcurrentRequests: 1,
    });
    expect(() =>
      providerConnectionRateLimitLowerInputSchema.parse({
        connectionId: 'connection:openai-primary',
      }),
    ).toThrow();
    expect(() =>
      providerConnectionRateLimitLowerInputSchema.parse({
        connectionId: 'connection:openai-primary',
        maxConcurrentRequests: 0,
      }),
    ).toThrow();
  });

  it('validates the bounded Team promotion result', () => {
    expect(
      teamSummarySchema.parse({
        id: 'team-1',
        taskId: 'task-1',
        state: 'draft',
        leaderAgentId: 'agent-1',
        budget: {},
        policy: teamPolicy,
        revision: 0,
        createdAt: '2026-07-23T00:00:00.000Z',
        updatedAt: '2026-07-23T00:00:00.000Z',
      }),
    ).toMatchObject({ taskId: 'task-1', state: 'draft', leaderAgentId: 'agent-1' });
    expect(() =>
      teamSummarySchema.parse({
        id: 'team-1',
        taskId: 'task-1',
        state: 'running',
        leaderAgentId: 'agent-1',
        budget: {},
        policy: teamPolicy,
        revision: 0,
        createdAt: '2026-07-23T00:00:00.000Z',
        updatedAt: '2026-07-23T00:00:00.000Z',
      }),
    ).toThrow();
  });

  const teamUsage = { costCents: 0, tokens: 0, timeMs: 0, toolCalls: 0 };
  const worker = {
    id: 'worker-1',
    teamId: 'team-1',
    threadId: 'thread-1',
    taskId: 'task-1',
    kind: 'worker',
    role: 'implementer',
    state: 'ready',
    objective: 'Ship the feature',
    writeCapable: true,
    currentActivity: null,
    engine: 'codex',
    connectionId: null,
    requestedProvider: null,
    requestedModel: null,
    parentAgentId: 'leader-1',
    depth: 1,
    canDelegate: false,
    managerPolicy: null,
    liveOutput: '',
    reasoningActive: false,
    usage: teamUsage,
    createdAt: '2026-07-23T00:00:00.000Z',
    updatedAt: '2026-07-23T00:00:00.000Z',
  } as const;
  const teamMessage = {
    id: 'message-1',
    teamId: 'team-1',
    sourceAgentId: 'worker-1',
    targetAgentId: 'leader-1',
    sourceKind: 'worker',
    targetKind: 'leader',
    seq: 1,
    state: 'delivered',
    content: 'status update',
    executionId: null,
    attemptId: null,
    deliveryState: 'acked',
    attempt: 1,
    createdAt: '2026-07-23T00:00:00.000Z',
    updatedAt: '2026-07-23T00:00:00.000Z',
  } as const;
  const team = {
    id: 'team-1',
    taskId: 'task-1',
    state: 'active',
    leaderAgentId: 'leader-1',
    budget: {},
    policy: teamPolicy,
    revision: 1,
    createdAt: '2026-07-23T00:00:00.000Z',
    updatedAt: '2026-07-23T00:00:00.000Z',
  } as const;
  const budget = {
    scope: 'team',
    kind: 'costCents',
    cap: 1000,
    committed: 100,
    reserved: 0,
  } as const;
  const execution = {
    id: 'execution-1',
    teamId: 'team-1',
    assigneeAgentId: 'worker-1',
    createdByAgentId: 'leader-1',
    state: 'queued',
    instructionPreview: 'status update',
    instructionRevision: 1,
    queueOrdinal: 1,
    queueReason: 'global_concurrency',
    connectionId: 'builtin:claude-cli',
    requestedModel: 'claude-opus-5',
    attemptStartReason: null,
    lastProgressAt: null,
    terminalReason: null,
    missionId: null,
    missionStepOrdinal: null,
    missionStepCount: null,
    assignedAt: '2026-07-23T00:00:00.000Z',
    queuedAt: '2026-07-23T00:00:00.000Z',
    startedAt: null,
    completedAt: null,
    updatedAt: '2026-07-23T00:00:00.000Z',
  } as const;
  const teamActivity = {
    id: 'activity-1',
    teamId: 'team-1',
    seq: 1,
    type: 'worker_hired',
    actorAgentId: 'leader-1',
    actorRole: 'Leader',
    subjectAgentId: 'worker-1',
    subjectRole: 'implementer',
    executionId: null,
    attemptId: null,
    status: null,
    queueReason: null,
    attemptOrdinal: null,
    terminalReason: null,
    connectionId: null,
    requestedProvider: null,
    requestedModel: null,
    modelSelectionReason: null,
    recordedAt: '2026-07-23T00:00:00.000Z',
  } as const;

  it('validates worker summaries and rejects unknown worker states or extra fields', () => {
    expect(workerSummarySchema.parse(worker)).toMatchObject({ id: 'worker-1', state: 'ready' });
    expect(() => workerSummarySchema.parse({ ...worker, state: 'blocked' })).toThrow();
    expect(() => workerSummarySchema.parse({ ...worker, unknown: true })).toThrow();
  });

  it('carries a Worker’s desktop-control cursor as its label and color only', () => {
    expect(workerSummarySchema.parse(worker)).not.toHaveProperty('desktopControl');
    const mark = { label: '確認係', colorIndex: 1 };
    expect(workerSummarySchema.parse({ ...worker, desktopControl: mark })).toMatchObject({
      desktopControl: mark,
    });
    for (const desktopControl of [
      { ...mark, agentId: 'agent-1' },
      { ...mark, sessionId: 'run-1' },
      { label: '', colorIndex: 1 },
      { ...mark, colorIndex: -1 },
    ])
      expect(() => workerSummarySchema.parse({ ...worker, desktopControl })).toThrow();
  });

  it('keeps one palette for the desktop-control cursors, apart from the Leader’s blue', () => {
    const accents = contracts.DESKTOP_CONTROL_WORKER_ACCENTS;
    expect(Object.isFrozen(accents)).toBe(true);
    expect(new Set(accents).size).toBe(accents.length);
    expect(accents).not.toContain(contracts.DESKTOP_CONTROL_LEADER_ACCENT);
    for (const accent of [...accents, contracts.DESKTOP_CONTROL_LEADER_ACCENT])
      expect(accent).toMatch(/^#[0-9A-F]{6}$/u);
    expect(contracts.desktopControlWorkerAccent(0)).toBe(accents[0]);
    expect(contracts.desktopControlWorkerAccent(accents.length + 2)).toBe(accents[2]);
  });

  it('validates team message summaries including a nullable delivery state', () => {
    expect(teamMessageSummarySchema.parse(teamMessage)).toMatchObject({ state: 'delivered' });
    expect(
      teamMessageSummarySchema.parse({ ...teamMessage, deliveryState: null }).deliveryState,
    ).toBeNull();
    expect(() =>
      teamMessageSummarySchema.parse({ ...teamMessage, deliveryState: 'queued' }),
    ).toThrow();
    expect(() => teamMessageSummarySchema.parse({ ...teamMessage, unknown: true })).toThrow();
  });

  it('validates team budget status scopes and rejects negative amounts', () => {
    expect(teamBudgetStatusSchema.parse(budget)).toMatchObject({ scope: 'team' });
    expect(() => teamBudgetStatusSchema.parse({ ...budget, scope: 'worker-pool' })).toThrow();
    expect(() => teamBudgetStatusSchema.parse({ ...budget, cap: -1 })).toThrow();
  });

  it('validates bounded execution summaries for the Team activity surface', () => {
    expect(teamExecutionSummarySchema.parse(execution)).toMatchObject({
      state: 'queued',
      queueReason: 'global_concurrency',
    });
    expect(() =>
      teamExecutionSummarySchema.parse({ ...execution, instructionPreview: 'x'.repeat(501) }),
    ).toThrow();
    expect(() =>
      teamExecutionSummarySchema.parse({ ...execution, queueReason: 'provider_guess' }),
    ).toThrow();
    // What Main last found about a kept worktree's integration (issue #579): only a checked result.
    expect(teamExecutionSummarySchema.parse(execution)).not.toHaveProperty(
      'retainedWorktreeIntegrations',
    );
    const retainedWorktreeIntegrations = [{ repositoryOrdinal: 1, integration: 'unconfirmed' }];
    expect(
      teamExecutionSummarySchema.parse({ ...execution, retainedWorktreeIntegrations })
        .retainedWorktreeIntegrations,
    ).toEqual(retainedWorktreeIntegrations);
    for (const invalid of [
      [{ repositoryOrdinal: 1, integration: 'none' }],
      [{ repositoryOrdinal: 0, integration: 'confirmed' }],
      [{ repositoryOrdinal: 1, integration: 'confirmed', integratedHead: 'a'.repeat(40) }],
    ])
      expect(() =>
        teamExecutionSummarySchema.parse({ ...execution, retainedWorktreeIntegrations: invalid }),
      ).toThrow();
  });

  it('seals Team isolation root bindings and completion state', () => {
    expect(
      teamResumeExecutionIntegrationInputSchema.parse({
        taskId: 'task-1',
        executionId: 'execution-1',
      }),
    ).toEqual({ taskId: 'task-1', executionId: 'execution-1' });
    const isolation = {
      phase: 'running',
      resumeKind: null,
      repositories: [
        {
          ordinal: 1,
          repoPath: '/repo',
          worktreePath: '/worktree',
          baseHead: 'a'.repeat(40),
          workerHead: null,
          integratedHead: null,
          state: 'active',
          changedFiles: [],
        },
      ],
      roots: [
        {
          rootId: 'root-1',
          rootLabel: 'repo',
          role: 'primary',
          repositoryOrdinal: 1,
          sourcePath: '/repo',
          isolatedPath: '/worktree',
          identity: 'b'.repeat(64),
          mutationKey: 'c'.repeat(64),
        },
      ],
      reason: null,
    } as const;
    expect(teamExecutionIsolationSchema.parse(isolation)).toMatchObject({ phase: 'running' });
    expect(
      teamExecutionIsolationSchema.parse({
        ...isolation,
        phase: 'waiting_integration',
        repositories: [
          {
            ...isolation.repositories[0],
            workerHead: 'd'.repeat(40),
            state: 'ready',
          },
        ],
      }),
    ).toMatchObject({ phase: 'waiting_integration', resumeKind: null });
    expect(
      teamExecutionIsolationSchema.parse({
        ...isolation,
        phase: 'waiting_resume',
        resumeKind: 'integration',
        reason: 'resume finalization',
      }),
    ).toMatchObject({ phase: 'waiting_resume', repositories: [{ state: 'active' }] });
    expect(
      teamExecutionIsolationSchema.safeParse({
        ...isolation,
        roots: [isolation.roots[0], { ...isolation.roots[0], role: 'secondary' }],
      }).success,
    ).toBe(false);
    expect(
      teamExecutionIsolationSchema.safeParse({
        ...isolation,
        phase: 'completed',
        repositories: [
          {
            ...isolation.repositories[0],
            workerHead: 'd'.repeat(40),
            state: 'ready',
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('names a retained worktree and states why it cannot be discarded (issue #544)', () => {
    const ref = { taskId: 'task-1', executionId: 'execution-1', repositoryOrdinal: 2 };
    expect(teamRetainedWorktreeRefSchema.parse(ref)).toEqual(ref);
    for (const repositoryOrdinal of [0, PROJECT_FOLDER_LIMIT + 1, 1.5])
      expect(teamRetainedWorktreeRefSchema.safeParse({ ...ref, repositoryOrdinal }).success).toBe(
        false,
      );
    expect(teamRetainedWorktreeRefSchema.safeParse({ ...ref, path: '/elsewhere' }).success).toBe(
      false,
    );

    const worktree = {
      executionId: 'execution-1',
      repositoryOrdinal: 1,
      agentId: 'worker-1',
      role: 'writer',
      repoPath: '/repo',
      worktreePath: '/worktrees/worktree-execution-1-1',
      baseHead: 'a'.repeat(40),
      workerHead: null,
      integratedHead: null,
      integration: 'none',
      submodules: false,
      changedFileCount: 0,
      reason: 'Worker failed',
      executionState: 'failed',
      existsOnDisk: true,
      discardable: true,
      blockedReason: null,
    } as const;
    expect(
      teamRetainedWorktreeListSchema.parse({ worktrees: [worktree], total: 1, nextCursor: null }),
    ).toEqual({
      worktrees: [worktree],
      total: 1,
      nextCursor: null,
    });
    const blocked = {
      ...worktree,
      discardable: false,
      blockedReason: '実行がまだ終わっていません',
    };
    expect(
      teamRetainedWorktreeListSchema.parse({ worktrees: [blocked], total: 3, nextCursor: null })
        .total,
    ).toBe(3);
    const integrated = { ...worktree, integratedHead: 'b'.repeat(40) };
    for (const integration of ['confirmed', 'unconfirmed'] as const)
      expect(
        teamRetainedWorktreeListSchema.safeParse({
          worktrees: [{ ...integrated, integration }],
          total: 1,
          nextCursor: null,
        }).success,
      ).toBe(true);
    // A discardable row never carries a reason, and a blocked one always does; an integration is
    // checked exactly when a commit was integrated.
    for (const row of [
      { ...worktree, blockedReason: '理由' },
      { ...worktree, discardable: false },
      { ...worktree, integration: 'confirmed' },
      { ...integrated, integration: 'none' },
    ])
      expect(
        teamRetainedWorktreeListSchema.safeParse({ worktrees: [row], total: 1, nextCursor: null })
          .success,
      ).toBe(false);
    expect(
      teamRetainedWorktreeListSchema.safeParse({
        worktrees: [worktree],
        total: 0,
        nextCursor: null,
      }).success,
    ).toBe(false);
    expect(
      teamRetainedWorktreeListSchema.safeParse({
        worktrees: Array.from({ length: TEAM_RETAINED_WORKTREE_LIST_LIMIT + 1 }, () => worktree),
        total: TEAM_RETAINED_WORKTREE_LIST_LIMIT + 1,
        nextCursor: null,
      }).success,
    ).toBe(false);

    const inspection = {
      executionId: 'execution-1',
      repositoryOrdinal: 1,
      head: 'b'.repeat(40),
      commitsSinceBase: 1,
      status: [{ code: '??', path: 'new.txt' }],
      statusTruncated: false,
      changesFromBase: [{ status: 'M', path: 'README.md' }],
      changesFromBaseTruncated: false,
    };
    expect(teamRetainedWorktreeInspectionSchema.parse(inspection)).toEqual(inspection);
    expect(
      teamRetainedWorktreeInspectionSchema.safeParse({
        ...inspection,
        status: [{ code: '?', path: 'new.txt' }],
      }).success,
    ).toBe(false);
    expect(
      teamRetainedWorktreeInspectionSchema.safeParse({
        ...inspection,
        status: Array.from({ length: TEAM_RETAINED_WORKTREE_INSPECTION_LIMIT + 1 }, () => ({
          code: '??',
          path: 'new.txt',
        })),
      }).success,
    ).toBe(false);
  });

  it('bounds durable Missions to 2 through 12 ordered steps', () => {
    const step = {
      workerId: 'worker-1',
      objective: 'Inspect the workspace.',
      doneCriteria: ['Report findings.'],
      access: 'read-only',
    } as const;
    const input = {
      taskId: 'task-1',
      objective: 'Complete a durable change.',
      doneCriteria: ['All steps complete.'],
      steps: [step, { ...step, objective: 'Verify the change.' }],
    };
    expect(teamAssignMissionInputSchema.parse(input).steps).toHaveLength(2);
    expect(() => teamAssignMissionInputSchema.parse({ ...input, steps: [step] })).toThrow();
    expect(() =>
      teamAssignMissionInputSchema.parse({
        ...input,
        steps: Array.from({ length: 13 }, () => step),
      }),
    ).toThrow();
    expect(
      teamMissionSummarySchema.parse({
        id: 'mission-1',
        teamId: 'team-1',
        createdByAgentId: 'leader-1',
        state: 'waiting_resume',
        objective: input.objective,
        doneCriteria: input.doneCriteria,
        currentStepOrdinal: 1,
        steps: input.steps.map((missionStep, index) => ({
          ordinal: index + 1,
          executionId: `execution-${index + 1}`,
          workerId: missionStep.workerId,
          objective: missionStep.objective,
          doneCriteria: missionStep.doneCriteria,
          access: missionStep.access,
          state: index === 0 ? 'waiting_resume' : 'assigned',
          checkpoint: null,
          worktree:
            index === 0
              ? {
                  path: '/tmp/team-worktrees/execution-1',
                  baseHead: 'a'.repeat(40),
                  state: 'quarantined',
                  workerHead: 'b'.repeat(40),
                  integratedHead: null,
                  changedFiles: ['src/change.ts'],
                  reason: 'Workspace changed before integration',
                }
              : null,
        })),
        createdAt: '2026-07-28T01:00:00.000Z',
        updatedAt: '2026-07-28T01:01:00.000Z',
        completedAt: null,
      }),
    ).toMatchObject({
      state: 'waiting_resume',
      currentStepOrdinal: 1,
      steps: [{ worktree: { state: 'quarantined' } }, { worktree: null }],
    });
  });

  it('validates normalized durable Team activity summaries', () => {
    expect(teamActivitySummarySchema.parse(teamActivity)).toMatchObject({
      type: 'worker_hired',
      subjectRole: 'implementer',
    });
    expect(() =>
      teamActivitySummarySchema.parse({ ...teamActivity, queueReason: 'provider_guess' }),
    ).toThrow();
  });

  it('validates a team detail aggregate of workers, messages, executions, activities, and budgets', () => {
    const detail = {
      team,
      workers: [worker],
      messages: [teamMessage],
      executions: [execution],
      missions: [],
      activities: [teamActivity],
      budgets: [budget],
    };
    expect(teamDetailSchema.parse(detail)).toMatchObject({ team: { id: 'team-1' } });
    expect(() => teamDetailSchema.parse({ ...detail, unknown: true })).toThrow();
  });

  it('validates worker completion boundaries for summary length, artifacts, and digests', () => {
    const completion = {
      status: 'succeeded',
      summary: 'Implemented the feature end to end.',
      artifacts: [{ kind: 'file', reference: 'src/index.ts', digest: 'a'.repeat(64) }],
      verification: [{ name: 'unit tests', outcome: 'pass' }],
      risks: [],
    };
    expect(workerCompletionSchema.parse(completion)).toMatchObject({ status: 'succeeded' });
    expect(() => workerCompletionSchema.parse({ ...completion, summary: '' })).toThrow();
    expect(() =>
      workerCompletionSchema.parse({ ...completion, summary: 'x'.repeat(4_001) }),
    ).toThrow();
    expect(
      workerCompletionSchema.parse({ ...completion, summary: 'x'.repeat(4_000) }).summary.length,
    ).toBe(4_000);
    expect(() =>
      workerCompletionSchema.parse({
        ...completion,
        artifacts: [{ kind: 'file', reference: 'r', digest: 'not-a-digest' }],
      }),
    ).toThrow();
    expect(() =>
      workerCompletionSchema.parse({
        ...completion,
        artifacts: Array.from({ length: 21 }, () => ({ kind: 'note', reference: 'r' })),
      }),
    ).toThrow();
    expect(
      workerCompletionSchema.parse({
        ...completion,
        artifacts: Array.from({ length: 20 }, () => ({ kind: 'note', reference: 'r' })),
      }).artifacts,
    ).toHaveLength(20);
    expect(() =>
      workerCompletionSchema.parse({
        ...completion,
        verification: [{ name: 'x', outcome: 'inconclusive' }],
      }),
    ).toThrow();
    expect(() => workerCompletionSchema.parse({ ...completion, unknown: true })).toThrow();
    const criteria = [
      { criterion: 'file created', status: 'done', evidence: 'read it back' },
      { criterion: 'old file removed', status: 'not_done', evidence: '' },
    ];
    expect(workerCompletionSchema.parse({ ...completion, criteria }).criteria).toEqual(criteria);
    expect(() =>
      workerCompletionSchema.parse({
        ...completion,
        criteria: [{ criterion: 'file created', status: 'partial', evidence: 'x' }],
      }),
    ).toThrow();
    expect(() =>
      workerCompletionSchema.parse({
        ...completion,
        criteria: [{ criterion: 'file created', status: 'done', evidence: 'x', index: 1 }],
      }),
    ).toThrow();
  });

  it('validates team hire-worker and send-message inputs and rejects out-of-range values', () => {
    const hire = {
      taskId: 'task-1',
      role: 'reviewer',
      objective: 'Review the diff for correctness.',
      contextInheritancePolicy: 'summary',
      writeCapable: false,
    };
    expect(teamHireWorkerInputSchema.parse(hire)).toMatchObject({ role: 'reviewer' });
    expect(() => teamHireWorkerInputSchema.parse({ ...hire, role: 'x'.repeat(101) })).toThrow();
    expect(() =>
      teamHireWorkerInputSchema.parse({ ...hire, contextInheritancePolicy: 'everything' }),
    ).toThrow();
    expect(() => teamHireWorkerInputSchema.parse({ ...hire, unknown: true })).toThrow();

    const send = { taskId: 'task-1', targetAgentId: 'worker-1', content: 'hello' };
    expect(teamSendMessageInputSchema.parse(send)).toMatchObject({ targetAgentId: 'worker-1' });
    expect(() => teamSendMessageInputSchema.parse({ ...send, content: '' })).toThrow();
    expect(() =>
      teamSendMessageInputSchema.parse({ ...send, content: 'x'.repeat(20_001) }),
    ).toThrow();
    expect(() => teamSendMessageInputSchema.parse({ ...send, unknown: true })).toThrow();
  });

  it('validates the team worker reference and rejects extra fields', () => {
    const ref = { taskId: 'task-1', agentId: 'worker-1' };
    expect(teamWorkerRefSchema.parse(ref)).toEqual(ref);
    expect(() => teamWorkerRefSchema.parse({ ...ref, unknown: true })).toThrow();
  });

  it('validates the team event shape and rejects unknown event types', () => {
    const detail = {
      team,
      workers: [worker],
      messages: [teamMessage],
      executions: [execution],
      missions: [],
      activities: [teamActivity],
      budgets: [budget],
    };
    const event = { type: 'updated', seq: 1, detail };
    expect(teamEventSchema.parse(event)).toMatchObject({ type: 'updated' });
    expect(
      teamSubscriptionSnapshotSchema.parse({ type: 'snapshot', seq: 0, detail: null }),
    ).toEqual({ type: 'snapshot', seq: 0, detail: null });
    expect(
      teamSubscriptionInputSchema.parse({ taskId: 'task-1', subscriptionId: 'subscription-1' }),
    ).toEqual({ taskId: 'task-1', subscriptionId: 'subscription-1' });
    expect(() =>
      teamSubscriptionInputSchema.parse({ taskId: 'task-1', subscriptionId: '' }),
    ).toThrow();
    expect(() => teamEventSchema.parse({ ...event, type: 'deleted' })).toThrow();
    expect(() => teamEventSchema.parse({ ...event, unknown: true })).toThrow();
  });

  it('rejects unknown command fields', () => {
    expect(() =>
      commandEnvelopeSchema(taskRenameInputSchema).parse({
        requestId: 'r',
        operationId: 'o',
        payload: { taskId: 't', title: 'x' },
        unknown: true,
      }),
    ).toThrow();
  });

  it('binds live model comparisons to one successful assistant answer and keeps ports strict', () => {
    const owner = { taskId: 'task', turnId: 'turn' };
    const message = {
      ...owner,
      id: 'answer',
      author: 'assistant',
      content: 'answer',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const legacy = {
      ...owner,
      type: 'turn.completed',
      seq: 2,
      state: 'completed',
      message,
      diff: [],
      resolvedModel: 'beta',
    };
    const pair = { ...owner, messageId: message.id, selected: 'alpha', reported: 'beta' };
    const live = { ...legacy, modelComparison: pair };
    const parse = contracts.comparedTurnCompletionSchema.safeParse;
    expect(parse(live).success).toBe(true);
    expect(parse(legacy).success).toBe(false);
    expect(turnEventSchema.safeParse(legacy).success).toBe(true);
    expect(turnEventSchema.safeParse(live).success).toBe(false);
    for (const override of [
      { state: 'failed' },
      { state: 'interrupted' },
      { state: 'canceled' },
      { failureReason: 'api_timeout' },
      { message: undefined },
      { resolvedModel: 'alpha' },
      { resolvedModel: undefined },
      ...[
        { taskId: 'other' },
        { turnId: 'other' },
        { id: 'other' },
        { author: 'user' },
        { content: '  ' },
      ].map((change) => ({ message: { ...message, ...change } })),
      ...[
        { taskId: 'other' },
        { turnId: 'other' },
        { messageId: 'other' },
        { reported: undefined },
        { selected: 'sk-fixture' },
        { selected: '../fixture' },
        { reported: 'x'.repeat(129) },
        { extra: 'unexpected' },
      ].map((change) => ({ modelComparison: { ...pair, ...change } })),
    ])
      expect(parse({ ...live, ...override }).success).toBe(false);
    for (const [selected, reported] of [
      ['alpha', 'alpha'],
      ['alpha', null],
      [null, 'beta'],
      [null, null],
    ] as const) {
      const resolvedModel = reported ?? selected ?? undefined;
      expect(
        parse({ ...live, resolvedModel, modelComparison: { ...pair, selected, reported } }).success,
      ).toBe(true);
    }
  });

  it('rejects malformed turn events', () => {
    expect(() =>
      turnEventSchema.parse({
        type: 'message.delta',
        taskId: 't',
        turnId: 'u',
        seq: 0,
        messageId: 'm',
        delta: '',
      }),
    ).toThrow();
  });

  it('accepts task-scoped events and snapshots with context usage', () => {
    expect(
      turnEventSchema.parse({
        type: 'queue.changed',
        taskId: 't',
        seq: 3,
        queued: [{ ordinal: 1, text: 'next' }],
      }),
    ).toMatchObject({ type: 'queue.changed', seq: 3 });
    expect(
      turnEventSchema.parse({
        type: 'context.usage',
        taskId: 't',
        seq: 4,
        usage: {
          usedTokens: 7,
          hardCapTokens: 32_000,
          projectTokens: 0,
          fragments: [{ source: 'history', tokens: 7 }],
        },
      }),
    ).toMatchObject({ type: 'context.usage', seq: 4 });
    expect(
      turnEventSchema.parse({
        type: 'delivery.acknowledged',
        taskId: 't',
        turnId: 'u',
        seq: 5,
        deliveryId: 'a'.repeat(64),
        completionId: 'completion-1',
        fragmentId: 'completion-1',
      }),
    ).toMatchObject({ type: 'delivery.acknowledged', seq: 5 });
    expect(
      turnSnapshotSchema.parse({
        lastSeq: 3,
        activeTurn: {
          turnId: 'turn',
          stage: 'executing',
          startedAtEpochMs: 1,
          streamedText: 'partial',
          messageId: 'message',
        },
        queued: [{ ordinal: 1, text: 'next' }],
        contextUsage: {
          usedTokens: 7,
          hardCapTokens: 32_000,
          projectTokens: 0,
          fragments: [
            { source: 'history', tokens: 6 },
            { source: 'background', tokens: 1 },
          ],
        },
      }).lastSeq,
    ).toBe(3);
  });

  it('validates runtime settings and the runtime error codes', () => {
    expect(
      runtimeSettingsSchema.parse({
        kind: 'codex',
        codexAvailable: true,
        codexReadiness: 'ready',
        claudeAvailable: false,
        claudeReadiness: 'unavailable',
        model: 'gpt-5.6-terra',
        models: [
          {
            id: 'gpt-5.6-terra',
            displayName: 'GPT-5.6-Terra',
            description: 'Balanced model',
          },
        ],
        effort: 'medium',
        codexEffort: 'high',
        modelFallbackNotice: null,
      }),
    ).toMatchObject({
      kind: 'codex',
      model: 'gpt-5.6-terra',
      effort: 'medium',
      codexEffort: 'high',
    });
    expect(() => claudeEffortSchema.parse('bogus')).toThrow();
    expect(
      runtimeSettingsSchema.parse({
        kind: 'codex',
        codexAvailable: true,
        codexReadiness: 'ready',
        claudeAvailable: false,
        claudeReadiness: 'unavailable',
        model: 'auto',
        models: [],
        effort: 'medium',
        codexEffort: '',
        modelFallbackNotice: {
          changes: [{ runtimeKind: 'codex', migratedCount: 1, resetCount: 2 }],
        },
      }).modelFallbackNotice,
    ).not.toBeNull();
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'])
      expect(claudeEffortSchema.parse(effort)).toBe(effort);
    expect(
      updateHealthSchema.parse({
        successfulChecks: 2,
        failedChecks: 3,
        consecutiveFailures: 3,
        lastSuccessAt: '2026-08-12T00:00:00.000Z',
        lastFailureAt: '2026-08-12T01:00:00.000Z',
        lastErrorCategory: 'decryption',
      }).lastErrorCategory,
    ).toBe('decryption');
    expect(() =>
      updateHealthSchema.parse({
        successfulChecks: 0,
        failedChecks: 1,
        consecutiveFailures: 1,
        lastSuccessAt: null,
        lastFailureAt: 'C:\\Users\\alice\\Squirrel-Update.log',
        lastErrorCategory: 'CryptUnprotectData failed',
      }),
    ).toThrow();
    expect(updateCheckResultSchema.parse({ status: 'up_to_date' })).toEqual({
      status: 'up_to_date',
    });
    expect(updateCheckResultSchema.parse({ status: 'update_available', version: '0.4.1' })).toEqual(
      { status: 'update_available', version: '0.4.1' },
    );
    expect(updateCheckResultSchema.parse({ status: 'failed', errorCategory: 'network' })).toEqual({
      status: 'failed',
      errorCategory: 'network',
    });
    expect(() =>
      updateCheckResultSchema.parse({
        status: 'failed',
        errorCategory: 'network',
        rawError: '/Users/alice/private/update.log',
      }),
    ).toThrow();
    for (const code of [
      'STEER_UNSUPPORTED',
      'USER_CANCELED',
      'RUNTIME_RATE_LIMIT',
      'RUNTIME_BILLING_REQUIRED',
    ] as const)
      expect(
        publicErrorSchema.parse({
          code,
          userMessage: 'public error',
          retryable: false,
        }).code,
      ).toBe(code);
  });

  describe('Provider Profile connection creation result', () => {
    const resultSchema = contracts.providerProfileConnectionCreateResultSchema;
    const guidanceSchema = contracts.providerProfileConnectionCreateGuidanceErrorSchema;
    const generalResultSchema = contracts.commandResultSchema(providerConnectionSchema);
    const requestId = 'provider-add-request';
    const expired = {
      code: 'PROVIDER_CONSENT_EXPIRED',
      userMessage:
        '確認画面の操作期限（2分）が切れました。接続先を確認し、もう一度追加して許可してください。承認すると、この接続先への許可が保存されます。',
      retryable: false,
    };

    it('accepts only the fixed new expiry in the dedicated result', () => {
      const result = { ok: false, requestId, error: expired };
      expect(resultSchema.parse(result)).toEqual(result);
      expect(guidanceSchema.parse(expired)).toEqual(expired);
      expect(generalResultSchema.safeParse(result).success).toBe(false);
      expect(publicErrorSchema.safeParse(expired).success).toBe(false);
      expect(contracts.publicErrorCodeSchema.safeParse(expired.code).success).toBe(false);

      for (const error of [
        { ...expired, retryable: true },
        { ...expired, userMessage: '別の案内' },
        { ...expired, retryAt: '2026-12-17T00:00:00.000Z' },
        { ...expired, detail: 'fixture' },
        { ...expired, code: 'UNKNOWN_FIXTURE_CODE' },
      ]) {
        expect(resultSchema.safeParse({ ...result, error }).success).toBe(false);
        expect(guidanceSchema.safeParse(error).success).toBe(false);
      }
      expect(resultSchema.safeParse({ ...result, requestId: '' }).success).toBe(false);
      expect(resultSchema.safeParse({ ...result, extra: true }).success).toBe(false);
    });

    it.each([
      { code: 'USER_CANCELED', userMessage: '接続先の許可をキャンセルしました。' },
      { code: 'INVALID_REQUEST', userMessage: '接続先のURLを確認してください。' },
    ])('recognizes the fixed $code guidance and preserves other messages', (fixed) => {
      const error = { ...fixed, retryable: false };
      const legacy = { ...error, userMessage: '従来の案内' };
      expect(guidanceSchema.parse(error)).toEqual(error);
      expect(guidanceSchema.safeParse(legacy).success).toBe(false);
      expect(guidanceSchema.safeParse({ ...error, retryable: true }).success).toBe(false);
      for (const entry of [error, legacy]) {
        const result = { ok: false, requestId, error: entry };
        expect(resultSchema.parse(result)).toEqual(generalResultSchema.parse(result));
      }
    });

    it('preserves ordinary errors and the ProviderConnection success and correlation fields', () => {
      expectTypeOf<
        Extract<contracts.ProviderProfileConnectionCreateResult, { ok: true }>['value']
      >().toEqualTypeOf<contracts.ProviderConnection>();
      const failure = {
        ok: false,
        requestId,
        error: { code: 'INTERNAL_ERROR', userMessage: '従来のエラー', retryable: true },
      };
      expect(resultSchema.parse(failure)).toEqual(generalResultSchema.parse(failure));
      expect(guidanceSchema.safeParse(failure.error).success).toBe(false);

      const value: contracts.ProviderConnection = {
        id: 'fixture-add',
        providerId: 'localai',
        runtimeKind: 'openai_compatible',
        displayName: 'Fixture',
        enabled: true,
        secretReference: null,
        verification: { status: 'unverified', verifiedAt: null, expiresAt: null, message: null },
        rateLimit: {
          mode: 'bypass',
          maxConcurrentRequests: null,
          requestsPerMinute: null,
          tokensPerMinute: null,
          lastObservedRateLimitHeaders: null,
        },
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
      };
      const success = { ok: true, requestId, revision: 0, value };
      expect(resultSchema.parse(success)).toEqual(generalResultSchema.parse(success));
      expect(resultSchema.parse({ ...success, requestId: 'different-request' }).requestId).toBe(
        'different-request',
      );
      expect(
        resultSchema.safeParse({ ...success, value: { ...value, displayName: '' } }).success,
      ).toBe(false);
    });
  });

  it('validates task-scoped permission preset settings', () => {
    expect(permissionSettingsSchema.parse({ preset: 'auto', policyEpoch: 3 })).toEqual({
      preset: 'auto',
      policyEpoch: 3,
    });
    expect(() => permissionSettingsSchema.parse({ preset: 'root', policyEpoch: -1 })).toThrow();
    expect(
      permissionSetInputSchema.parse({
        taskId: 'task-1',
        preset: 'full',
        expectedPolicyEpoch: 3,
      }),
    ).toMatchObject({ preset: 'full', expectedPolicyEpoch: 3 });
    expect(() => permissionSetInputSchema.parse({ taskId: 'task-1', preset: 'full' })).toThrow();
  });

  it('validates immutable Tool Catalog metadata at the runtime boundary', () => {
    const digest = 'a'.repeat(64);
    const snapshot = {
      revision: 2,
      providerId: 'codex',
      workspaceId: 'workspace-1',
      entries: [
        {
          providerName: 'read_file',
          toolId: 'builtin:workspace:read-file@1',
          version: '1',
          kind: 'fileRead',
          schemaVersion: 1,
          inputSchema: { type: 'object' },
          inputSchemaDigest: digest,
          outputSchemaDigest: digest,
          schemaDigest: digest,
          sideEffect: 'read',
          risk: 'low',
          requiredCapabilities: ['workspace.read'],
          executionTarget: 'main',
          implementationKind: 'built-in',
          description: 'Read one Workspace file',
          parallelism: 'parallel',
          maxOutputBytes: 1_048_576,
          supportsCancellation: false,
          supportsBackground: false,
        },
      ],
      digest,
    };
    expect(toolCatalogSnapshotSchema.parse(snapshot)).toMatchObject({ providerId: 'codex' });
    for (const invalid of [
      { ...snapshot, entries: [{ ...snapshot.entries[0], risk: 'root' }] },
      { ...snapshot, entries: [{ ...snapshot.entries[0], sideEffect: 'unknown' }] },
      { ...snapshot, entries: [{ ...snapshot.entries[0], schemaVersion: 0 }] },
      { ...snapshot, entries: [{ ...snapshot.entries[0], parallelism: 'unbounded' }] },
      { ...snapshot, entries: [{ ...snapshot.entries[0], maxOutputBytes: 0 }] },
      { ...snapshot, entries: [{ ...snapshot.entries[0], requiredCapabilities: ['root'] }] },
      { ...snapshot, entries: [{ ...snapshot.entries[0], version: '2' }] },
      {
        ...snapshot,
        entries: [
          {
            ...snapshot.entries[0],
            implementationKind: 'built-in',
            executionTarget: 'mcp-gateway',
          },
        ],
      },
      { ...snapshot, providerId: 'Codex\nspoof' },
    ])
      expect(() => toolCatalogSnapshotSchema.parse(invalid)).toThrow();
  });

  it('validates the three user approval decisions and rejects unknown values', () => {
    for (const decision of ['allow_once', 'allow_task', 'deny'])
      expect(approvalContracts.approvalDecisionSchema.parse(decision)).toBe(decision);
    expect(() => approvalContracts.approvalDecisionSchema.parse('allow_forever')).toThrow();
  });

  it('validates the sanitized pending Approval DTO', () => {
    expect(approvalContracts.approvalSummarySchema.parse(pendingApproval)).toEqual(pendingApproval);
  });

  it('carries the Team Worker an approval is asked for as its name and color only', () => {
    const { approvalSummarySchema } = approvalContracts;
    // The Leader's own call names nobody.
    expect(approvalSummarySchema.parse(pendingApproval)).not.toHaveProperty('requester');
    // A Worker holding desktop control has its cursor's color; any other Worker has only its name.
    for (const requester of [{ label: '確認係', colorIndex: 1 }, { label: '確認係' }])
      expect(approvalSummarySchema.parse({ ...pendingApproval, requester })).toMatchObject({
        requester,
      });
    for (const requester of [
      { label: '' },
      { label: 'x'.repeat(49) },
      { label: '確認係', colorIndex: -1 },
      { label: '確認係', colorIndex: 32 },
      { label: '確認係', colorIndex: 1.5 },
      { label: '確認係', agentId: 'agent-1' },
      { leader: true },
      '確認係',
    ])
      expect(() => approvalSummarySchema.parse({ ...pendingApproval, requester })).toThrow();
  });

  it('requires a decision only for resolved approvals', () => {
    const resolved = {
      ...pendingApproval,
      state: 'resolved',
      decision: 'deny',
      revision: 1,
      decidedAt: '2026-07-22T12:01:00.000Z',
    };
    expect(approvalContracts.approvalSummarySchema.parse(resolved)).toEqual(resolved);
    expect(() =>
      approvalContracts.approvalSummarySchema.parse({
        ...pendingApproval,
        decision: 'allow_once',
      }),
    ).toThrow();
    expect(() =>
      approvalContracts.approvalSummarySchema.parse({
        ...resolved,
        decision: null,
      }),
    ).toThrow();
  });

  it('keeps approval resolution strict and does not accept Renderer-supplied authority facts', () => {
    const resolve = {
      taskId: 'task-1',
      approvalId: 'approval-1',
      decision: 'allow_once',
      expectedRevision: 0,
      expectedPolicyEpoch: 3,
      challenge: 'approval-challenge-0001',
    };
    expect(approvalContracts.approvalResolveInputSchema.parse(resolve)).toEqual(resolve);
    expect(
      approvalContracts.approvalResolveInputSchema.parse({ ...resolve, userInputSelection: 1 }),
    ).toEqual({ ...resolve, userInputSelection: 1 });
    for (const userInputSelection of [-1, 3, 1.5])
      expect(() =>
        approvalContracts.approvalResolveInputSchema.parse({
          ...resolve,
          userInputSelection,
        }),
      ).toThrow();
    for (const forged of [
      { ...resolve, capability: 'shell.execute' },
      { ...resolve, resource: { kind: 'all' } },
      { ...resolve, executionSpecDigest: '0'.repeat(64) },
      { ...resolve, unknown: true },
    ])
      expect(() => approvalContracts.approvalResolveInputSchema.parse(forged)).toThrow();
  });

  it('validates approval lifecycle Turn events', () => {
    expect(
      turnEventSchema.parse({
        type: 'approval.requested',
        taskId: 'task-1',
        turnId: 'turn-1',
        seq: 5,
        approvalId: 'approval-1',
        approval: pendingApproval,
      }),
    ).toMatchObject({ type: 'approval.requested', approval: { state: 'pending' } });
    expect(
      turnEventSchema.parse({
        type: 'approval.resolved',
        taskId: 'task-1',
        turnId: 'turn-1',
        seq: 6,
        approvalId: 'approval-1',
        decision: 'deny',
        approval: {
          ...pendingApproval,
          state: 'resolved',
          decision: 'deny',
          revision: 1,
          decidedAt: '2026-07-22T12:01:00.000Z',
        },
      }),
    ).toMatchObject({ type: 'approval.resolved', approval: { decision: 'deny' } });
  });

  it('validates durable command lifecycle and bounded sequenced output events', () => {
    const command = {
      id: 'command-1',
      taskId: 'task-1',
      turnId: 'turn-1',
      callId: 'call-1',
      specDigest: 'a'.repeat(64),
      executable: '/usr/bin/printf',
      argv: ['ok'],
      cwd: '/workspace',
      envDelta: { PATH: '/usr/bin:/bin' },
      purpose: '変更の整合性を確認します',
      risk: 'high',
      state: 'running',
      pid: 123,
      exitCode: null,
      signal: null,
      outputBytes: 0,
      truncated: false,
      createdAt: '2026-07-23T00:00:00.000Z',
      startedAt: '2026-07-23T00:00:01.000Z',
      finishedAt: null,
    };
    expect(
      turnEventSchema.parse({
        type: 'command.started',
        taskId: 'task-1',
        turnId: 'turn-1',
        seq: 7,
        command,
      }),
    ).toMatchObject({ type: 'command.started', command: { state: 'running' } });
    // A terminal-only record can position a card, but never stand in for a
    // missing start of a command that actually ran.
    const done = {
      ...command,
      pid: null,
      startedAt: null,
      state: 'canceled',
      finishedAt: '2026-07-23T00:00:02.000Z',
    };
    const completed = (patch: Partial<contracts.CommandSummary>, seq = 10) => {
      const ev = turnEventSchema.parse({
        type: 'command.completed',
        taskId: 'task-1',
        turnId: 'turn-1',
        seq,
        command: { ...done, ...patch },
      });
      if (ev.type !== 'command.completed') throw new Error('wrong event');
      return ev;
    };
    const denied = contracts.appendDisplayEvent(undefined, completed({}));
    expect(denied?.parts).toEqual([{ kind: 'command', commandId: command.id, seq: 10 }]);
    expect(contracts.appendDisplayEvent(denied, completed({}, 11))).toBe(denied);
    // Overlapping requests resolve by notification sequence, not by call or
    // creation order. A late duplicate must not move either card.
    const parallel = contracts.appendDisplayEvent(
      denied,
      completed({ id: 'command-0', callId: 'call-0' }, 12),
    );
    expect(parallel?.parts).toEqual([
      { kind: 'command', commandId: command.id, seq: 10 },
      { kind: 'command', commandId: 'command-0', seq: 12 },
    ]);
    expect(contracts.appendDisplayEvent(parallel, completed({}, 13))).toBe(parallel);
    for (const state of ['interrupted', 'failed'] as const)
      expect(contracts.appendDisplayEvent(undefined, completed({ state }))).toEqual(denied);
    for (const patch of [
      { startedAt: command.startedAt },
      { pid: 123 },
      { exitCode: 0 },
      { signal: 'SIGTERM' },
      { outputBytes: 3 },
      { truncated: true },
      { finishedAt: null },
      { state: 'exited' as const },
      { taskId: 'other' },
      { turnId: 'other' },
    ]) {
      expect(contracts.appendDisplayEvent(undefined, completed(patch))).toBeUndefined();
    }
    expect(
      turnEventSchema.parse({
        type: 'command.output',
        taskId: 'task-1',
        turnId: 'turn-1',
        seq: 8,
        commandId: 'command-1',
        outputSeq: 1,
        stream: 'stderr',
        text: 'safe output',
        byteLength: 11,
      }),
    ).toMatchObject({ type: 'command.output', outputSeq: 1 });
  });

  it('binds Auto audit events to immutable reviewer and effective-decision facts', () => {
    const event = turnEventSchema.parse({
      type: 'permission.auto_decided',
      taskId: 'task-1',
      turnId: 'turn-1',
      seq: 9,
      autoDecision: {
        id: 'auto-1',
        taskId: 'task-1',
        turnId: 'turn-1',
        callId: 'call-1',
        reviewRequestId: 'review-1',
        capability: 'workspace.read',
        source: 'narrow_allow',
        decision: 'allow',
        outcome: 'preset_auto_safe',
        reason: 'preset_auto_safe',
        risk: 'low',
        model: 'policy-engine',
        templateVersion: 'preset-auto-v1',
        requestFingerprint: 'a'.repeat(64),
        executionSpecDigest: 'b'.repeat(64),
        inputDigest: 'c'.repeat(64),
        policyEpoch: 3,
        createdAt: '2026-07-23T00:00:00.000Z',
      },
    });
    expect(event).toMatchObject({
      type: 'permission.auto_decided',
      autoDecision: { decision: 'allow', inputDigest: 'c'.repeat(64) },
    });
    if (event.type !== 'permission.auto_decided') throw new Error('Expected Auto decision event');
    expect(() =>
      turnEventSchema.parse({
        ...event,
        autoDecision: { ...event.autoDecision, inputDigest: 'not-a-digest' },
      }),
    ).toThrow();
  });

  it('represents waiting approval in reconnect snapshots without widening Runtime stages', () => {
    const snapshot = {
      lastSeq: 5,
      activeTurn: {
        turnId: 'turn-1',
        stage: 'waiting_approval',
        startedAtEpochMs: 1,
        streamedText: '',
        messageId: null,
      },
      queued: [],
      contextUsage: { usedTokens: 0, hardCapTokens: 32_000, projectTokens: 0, fragments: [] },
    };
    expect(turnSnapshotSchema.parse(snapshot)).toMatchObject({
      activeTurn: { turnId: 'turn-1', stage: 'waiting_approval' },
    });
  });

  it('keeps legacy long Goals readable while rejecting new Goals above the Codex limit', () => {
    const legacyObjective = '旧'.repeat(4_001);
    expect(
      contracts.goalSummarySchema.parse({
        objective: legacyObjective,
        status: 'paused',
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        startedAt: '2026-08-07T00:00:00.000Z',
        updatedAt: '2026-08-07T00:00:00.000Z',
      }).objective,
    ).toBe(legacyObjective);
    expect(() =>
      contracts.goalStartInputSchema.parse({
        taskId: 'task-1',
        objective: legacyObjective,
        skills: [],
      }),
    ).toThrow();
  });
});

describe('retired external Skill import surface', () => {
  it('publishes no import IPC channel or settings API method', () => {
    for (const channel of [
      'sprint-coder:settings:skills:scan',
      'sprint-coder:settings:skills:preview',
      'sprint-coder:settings:skills:import',
      'sprint-coder:settings:skills:update',
      'sprint-coder:settings:skills:remove',
    ])
      expect(Object.values(contracts.IPC_CHANNELS)).not.toContain(channel);
  });

  it.each(['agents', 'claude'] as const)(
    'retains legacy %s Skill references for stored history',
    (source) => {
      const ref = { source, skillId: 'legacy-reviewer', digest: 'a'.repeat(64) };
      expect(contracts.skillRefSchema.parse(ref)).toEqual(ref);
    },
  );
});

describe('retired Managed Local surface', () => {
  it('exposes neither an installation API nor local-ai IPC channels', () => {
    expectTypeOf<
      'localAI' extends keyof contracts.SprintCoderApi ? true : false
    >().toEqualTypeOf<false>();
    expect(
      Object.values(contracts.IPC_CHANNELS).filter((channel) => channel.includes(':local-ai:')),
    ).toEqual([]);
  });

  it.each(['localai', 'lm-studio', 'ollama'])(
    'preserves external %s model selections and the local filter',
    (provider) => {
      const selection = {
        connectionId: `${provider}:external`,
        requestedProvider: provider,
        requestedModel: 'local-model',
      };
      expect(modelSelectionSchema.parse(selection)).toEqual(selection);
      expect(contracts.providerComputeLocationSchema.parse('local')).toBe('local');
      expect(
        modelCatalogQueryInputSchema.parse({ taskId: 'task-local', accessTypes: ['local'] })
          .accessTypes,
      ).toEqual(['local']);
    },
  );

  it('keeps stored Managed Local selection identities readable for history and explicit retirement errors', () => {
    const selection = {
      connectionId: 'managed-local:runtime',
      requestedProvider: 'sprint-managed-local',
      requestedModel: 'a'.repeat(64),
    };
    expect(modelSelectionSchema.parse(selection)).toEqual(selection);
  });
});
describe('graph inline anchor', () => {
  const reference = {
    graphId: '11111111-1111-4111-8111-111111111111',
    revision: 2,
    renderRevision: 3,
    title: 'Order flow',
    kind: 'workflow' as const,
    nodeCount: 3,
    edgeCount: 2,
  };

  it('round-trips a reference through the fenced block Main appends to a reply', () => {
    const marker = contracts.formatGraphInlineMarker(reference);
    expect(marker.startsWith('\n\n```sprint-graph\n')).toBe(true);
    expect(marker.endsWith('\n```\n\n')).toBe(true);
    const body = marker.trim().split('\n').slice(1, -1).join('\n');
    expect(contracts.parseGraphInlineReference(body)).toEqual(reference);
  });

  it('lengthens the fence when the title carries backticks, so it cannot close early', () => {
    const marker = contracts.formatGraphInlineMarker({ ...reference, title: 'a ``` b' });
    expect(marker.startsWith('\n\n````sprint-graph\n')).toBe(true);
    expect(marker.endsWith('\n````\n\n')).toBe(true);
  });

  it('rejects bodies that are not a reference', () => {
    expect(contracts.parseGraphInlineReference('not json')).toBeNull();
    expect(contracts.parseGraphInlineReference(JSON.stringify({ graphId: 'x' }))).toBeNull();
    expect(
      contracts.parseGraphInlineReference(JSON.stringify({ ...reference, extra: true })),
    ).toBeNull();
  });

  it('derives the reference from a rendered view', () => {
    expect(
      contracts.graphInlineReference({
        id: reference.graphId,
        taskId: 'task-1',
        revision: 2,
        renderRevision: 3,
        title: 'Order flow',
        kind: 'workflow',
        digest: 'a'.repeat(64),
        instanceId: '22222222-2222-4222-8222-222222222222',
        viewRevision: 1,
        artifactUrl: 'app://graph/22222222-2222-4222-8222-222222222222?theme=dark',
        nodeIds: ['client', 'api', 'store'],
        edgeIds: ['request', 'persist'],
      }),
    ).toEqual(reference);
  });
});

describe('projectFolderSchema ordinal bound', () => {
  const folder = {
    id: 'folder-1',
    projectId: 'project-1',
    path: '/work/folder',
    label: 'folder',
    role: 'primary',
    ordinal: 0,
    status: 'available',
  };

  it('accepts every ordinal up to the folder limit', () => {
    const parsed = contracts.projectFolderSchema.safeParse({
      ...folder,
      ordinal: PROJECT_FOLDER_LIMIT - 1,
    });
    expect(parsed.success).toBe(true);
    expect(
      contracts.projectFolderSchema.safeParse({ ...folder, ordinal: PROJECT_FOLDER_LIMIT }).success,
    ).toBe(false);
  });
});

it('limits the one-shot persistent token to direct text and image starts', () => {
  const input = {
    taskId: 'task-a',
    text: 'message',
    persistentToken: '442654cf-f768-4bf6-b13a-e30b42d0891a',
  };
  for (const schema of [
    contracts.turnQueueInputSchema,
    contracts.turnStopAndSendInputSchema,
    contracts.turnSteerInputSchema,
  ]) {
    const extra = schema === contracts.turnSteerInputSchema ? { expectedTurnId: 'turn-a' } : {};
    expect(schema.safeParse({ ...input, ...extra }).success).toBe(false);
  }
  const direct = { ...input, attachmentIds: [], attachmentSelectionIdentity: null };
  const limited = { ...direct, persistentTimeoutMs: 120_000 };
  expect(contracts.turnStartInputSchema.parse(limited)).toMatchObject(limited);
  expect(
    contracts.turnStartInputSchema.safeParse({ ...limited, persistentToken: undefined }).success,
  ).toBe(false);
  expect(
    contracts.turnStartInputSchema.safeParse({
      ...limited,
      officialPersistentToken: input.persistentToken,
    }).success,
  ).toBe(false);
  for (const persistentTimeoutMs of [
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '120000',
  ])
    expect(
      contracts.turnStartInputSchema.safeParse({ ...direct, persistentTimeoutMs }).success,
    ).toBe(false);
  for (const schema of [
    contracts.turnQueueInputSchema,
    contracts.turnStopAndSendInputSchema,
    contracts.turnSteerInputSchema,
  ]) {
    const extra = schema === contracts.turnSteerInputSchema ? { expectedTurnId: 'turn-a' } : {};
    expect(
      schema.safeParse({
        taskId: input.taskId,
        text: input.text,
        ...extra,
        persistentTimeoutMs: 120_000,
      }).success,
    ).toBe(false);
  }
  expect(contracts.turnStartInputSchema.parse(direct)).toMatchObject(input);
  expect(
    contracts.turnStartInputSchema.parse({
      ...input,
      attachmentIds: ['img'],
      attachmentSelectionIdentity: 'selection',
    }),
  ).toMatchObject(input);
  expect(
    contracts.turnStartInputSchema.safeParse({ ...direct, persistentToken: 'persistent' }).success,
  ).toBe(false);
});

it('binds successful turns to a single answer field and accepts legacy snapshots', () => {
  const legacy = {
    lastSeq: 1,
    activeTurn: null,
    queued: [],
    contextUsage: { usedTokens: 0, hardCapTokens: 32, projectTokens: 0, fragments: [] },
  };
  const owner = { turnId: 't', state: 'completed', assistantMessageId: 'm' };
  expect(turnSnapshotSchema.parse(legacy).terminalTurns).toBeUndefined();
  const current = { ...legacy, terminalTurns: [owner] };
  expect(turnSnapshotSchema.parse(current).terminalTurns).toEqual([owner]);
  const oldReader = turnSnapshotSchema.omit({ terminalTurns: true });
  expect(oldReader.safeParse(legacy).success).toBe(true);
  expect(oldReader.safeParse(current).success).toBe(false);
  const history = Array.from({ length: 4097 }, (_, index) => ({
    ...owner,
    turnId: 't-' + index,
    assistantMessageId: 'm-' + index,
  }));
  expect(
    turnSnapshotSchema.parse(
      JSON.parse(
        JSON.stringify({
          ...legacy,
          knownTurnIds: history.map((item) => item.turnId),
          terminalTurns: history,
        }),
      ),
    ).terminalTurns,
  ).toEqual(history);
  for (const bad of [
    { state: 'canceled' },
    { assistantMessageId: '' },
    { assistantMessageId: null },
    { content: 'body' },
    { taskId: 'foreign' },
  ]) {
    expect(
      turnSnapshotSchema.safeParse({ ...legacy, terminalTurns: [{ ...owner, ...bad }] }).success,
    ).toBe(false);
  }
});

it('checks display ownership fields, increasing seq and compact payloads', () => {
  const text = { kind: 'text', seq: 4, messageId: 'a', length: 3 };
  const command = { kind: 'command', seq: 6, commandId: 'c' };
  const order = { taskId: 't', turnId: 'r', throughSeq: 6, parts: [text, command] };
  expect(turnDisplayOrderSchema.parse(order)).toEqual(order);
  for (const parts of [
    [command, text],
    [text, text],
    [{ ...text, length: 0 }],
    [{ ...command, seq: 7 }],
    [{ ...command, payload: 'extra' }],
  ]) {
    expect(turnDisplayOrderSchema.safeParse({ ...order, parts }).success).toBe(false);
  }
});

it('encodes cancellation content as exact little-endian UTF-16 code units', () => {
  const text = '\n\r\n\r  😀e\u0301\ud800x\udfff';
  expect([...contracts.cancellationContentBytes(text)]).toEqual([
    10, 0, 13, 0, 10, 0, 13, 0, 32, 0, 32, 0, 61, 216, 0, 222, 101, 0, 1, 3, 0, 216, 120, 0, 255,
    223,
  ]);
  expect(contracts.cancellationContentBytes('文'.repeat(1_000_000)).byteLength).toBe(2_000_000);
});

it('requires a matching terminal and original stream for a cancellation suffix', () => {
  const order: contracts.TurnDisplayOrder = {
    taskId: 'task',
    turnId: 't',
    throughSeq: 3,
    parts: [
      { kind: 'text', messageId: 'a', seq: 2, length: 2 },
      { kind: 'command', commandId: 'cmd', seq: 3 },
    ],
  };
  const content = '説明\n\n通知';
  const terminal: contracts.TurnEvent = {
    type: 'turn.completed',
    taskId: 'task',
    turnId: 't',
    seq: 4,
    state: 'canceled',
    diff: [],
    message: {
      id: 'a',
      taskId: 'task',
      turnId: 't',
      author: 'assistant',
      content,
      workContent: null,
      createdAt: '2026-07-23T00:00:01.000Z',
      attachments: [],
    },
  };
  const matcher = contracts.cancellationMatcher('a', content);
  matcher.append('説明');
  const verified = matcher.finish(order, terminal);
  const proof = { kind: 'cancel', messageId: 'a', seq: 4 };
  expect(verified.conclusion).toEqual(proof);
  expect(contracts.turnDisplayOrderSchema.parse(verified)).toEqual(verified);
  const current = { ...proof, contentSha256: 'ab'.repeat(32) };
  expect(
    contracts.turnDisplayOrderSchema.parse({ ...order, conclusion: current }).conclusion,
  ).toEqual(current);
  for (const contentSha256 of [
    null,
    42,
    '',
    'a'.repeat(63),
    'a'.repeat(65),
    'A'.repeat(64),
    'g'.repeat(64),
  ])
    expect(
      contracts.turnDisplayOrderSchema.safeParse({
        ...order,
        conclusion: { ...proof, contentSha256 },
      }).success,
    ).toBe(false);
  for (const changes of [{ seq: 3 }, { messageId: 'b' }, { summary: false, retained: 1 }])
    expect(
      contracts.turnDisplayOrderSchema.safeParse({ ...order, conclusion: { ...proof, ...changes } })
        .success,
    ).toBe(false);
  for (const wrong of ['別文', '説', '説明\n\n通知']) {
    const corrupted = contracts.cancellationMatcher('a', content);
    corrupted.append(wrong);
    expect(corrupted.finish(order, terminal)).toBe(order);
  }
  expect(matcher.finish(order, { ...terminal, turnId: 'other' })).toBe(order);
  expect(matcher.finish(order, { ...terminal, state: 'completed' })).toBe(order);
});

it('requires the entire matching stream and bound report for display evidence', () => {
  const turnId = 't';
  const report =
    '```sprint-goal\n' + JSON.stringify({ turnId, status: 'achieved', summary: '要約' }) + '\n```';
  function match(raw: string, work: string, content: string, id = 'a') {
    const matcher = contracts.displayConclusionMatcher('a', work, content);
    for (let i = 0; i < raw.length; i += 3) matcher.append(raw.slice(i, i + 3));
    return matcher.finish({
      taskId: 'task',
      turnId,
      throughSeq: 2,
      parts: [
        { kind: 'command', commandId: 'cmd', seq: 1 },
        { kind: 'text', messageId: id, seq: 2, length: raw.length },
      ],
    });
  }
  const body = '説明😀\n\n結論';
  const raw = body + '\r\n' + report + ' '.repeat(17000);
  const order = match(raw, '説明😀', '結論');
  expect(order.conclusion).toEqual({ retained: body.length, summary: false });
  expect(contracts.turnDisplayOrderSchema.parse(order)).toEqual(order);
  for (const retained of [-1, 0.5, raw.length]) {
    expect(
      contracts.turnDisplayOrderSchema.safeParse({
        ...order,
        conclusion: { retained, summary: false },
      }).success,
    ).toBe(false);
  }
  expect(match(raw, '', raw).conclusion).toBeUndefined();
  expect(match(raw.replace('"t"', '"z"'), '説明😀', '結論').conclusion).toBeUndefined();
  expect(match(raw.replace('結論', '別文'), '説明😀', '結論').conclusion).toBeUndefined();
  expect(match(raw, '説明😀', '結論', 'other').conclusion).toBeUndefined();
  expect(match('説明\n\n' + report, '説明', '要約').conclusion).toEqual({
    retained: 2,
    summary: true,
  });
  expect(match(report, '', '要約').conclusion).toEqual({ retained: 0, summary: true });
  expect(match(report, '', '結論').conclusion).toBeUndefined();
});
