import { describe, expect, it } from 'vitest';
import {
  AUTO_PRESET_WORKSPACE_EDIT_AUDIT_REASON,
  AUTO_SYSTEM_READ_AUDIT_REASON,
  FULL_PRESET_AUDIT_REASON,
  COMMAND_REVIEW_ALLOW_REASONS,
  COMMAND_REVIEW_TEMPLATE_VERSION,
  PROTECTED_EXTERNAL_READ_APPROVAL_REASON,
  PermissionBroker,
  createSessionGrant,
  evaluatePermissionPolicy,
  evaluateShellSegments,
  expandAccessPreset,
  parseShellSegments,
  permissionRequestFingerprint,
  revalidateExecutionPermit,
  resourceContains,
  revokeCapability,
  type AccessPreset,
  type PermissionPolicy,
  type PermissionRequest,
  type CapabilityCeiling,
  type PermissionRule,
} from './index';

const NOW = '2026-07-22T12:00:00.000Z';
const PATH_DIGEST = 'a'.repeat(64);
const EXECUTION_DIGEST = 'b'.repeat(64);
const REVIEWER_INPUT_DIGEST = 'c'.repeat(64);

const workspaceWriteRequest = {
  taskId: 'task-1',
  subjectId: 'leader',
  capability: 'workspace.write',
  resource: {
    kind: 'workspace-path',
    workspaceId: 'workspace-1',
    canonicalPath: '/workspace/src/app.ts',
    identityDigest: PATH_DIGEST,
    classification: 'workspace',
  },
  operation: 'write',
  providerEgress: 'none',
  sandboxProfile: 'workspace-write',
  executionSpecDigest: EXECUTION_DIGEST,
  reviewerInputDigest: REVIEWER_INPUT_DIGEST,
  risk: 'low',
} as const;

const permissiveCeiling = {
  entries: [
    {
      capability: 'workspace.read',
      resourceSet: { kind: 'workspace', workspaceId: 'workspace-1' },
      operations: ['read'],
      expiresAt: '2026-07-22T13:00:00.000Z',
      providerEgress: ['none'],
      sandboxProfiles: ['read-only', 'workspace-write'],
    },
    {
      capability: 'workspace.write',
      resourceSet: { kind: 'workspace', workspaceId: 'workspace-1' },
      operations: ['write'],
      expiresAt: '2026-07-22T13:00:00.000Z',
      providerEgress: ['none'],
      sandboxProfiles: ['workspace-write'],
    },
    {
      capability: 'shell.execute',
      resourceSet: { kind: 'workspace', workspaceId: 'workspace-1' },
      operations: ['execute'],
      expiresAt: '2026-07-22T13:00:00.000Z',
      providerEgress: ['none'],
      sandboxProfiles: ['workspace-write'],
    },
  ],
  maxWorkerDepth: 2,
  maxConcurrentWorkers: 4,
} as const;

function basePolicy() {
  return {
    managedDeny: [],
    projectDeny: [],
    parentCeiling: permissiveCeiling,
    modeCeiling: permissiveCeiling,
    sandbox: { feasible: true, profile: 'workspace-write' },
    rememberedGrants: [],
    allowRules: [],
    approvalPolicy: 'ask',
    policyEpoch: 4,
  } as const;
}

function reviewerAllow(request: PermissionRequest = workspaceWriteRequest) {
  return {
    reviewRequestId: 'review-request-1',
    turnId: 'turn-1',
    callId: 'call-1',
    decision: 'allow_once',
    reason: 'reviewer_safe',
    requestFingerprint: permissionRequestFingerprint(request),
    executionSpecDigest: request.executionSpecDigest,
    policyEpoch: 4,
    model: 'reviewer-v1',
    templateVersion: '1',
    inputDigest: request.reviewerInputDigest,
    decisionNonce: 'decision-nonce-0001',
  } as const;
}

describe('PermissionBroker policy evaluation', () => {
  it('evaluates every policy stage in the specified order and records an audit reason', () => {
    const result = evaluatePermissionPolicy({
      request: workspaceWriteRequest,
      policy: basePolicy(),
      now: NOW,
    });

    expect(result).toMatchObject({
      decision: 'approval_required',
      reason: 'approval_policy_ask',
      policyEpoch: 4,
      evaluationTrace: [
        'managed-deny',
        'project-deny',
        'parent-ceiling',
        'mode-ceiling',
        'sandbox',
        'remembered-grant',
        'narrow-allow',
        'approval-policy',
      ],
    });
  });

  it.each([
    ['managedDeny', 'managed_deny'],
    ['projectDeny', 'project_deny'],
  ] as const)(
    '%s is stronger than a remembered grant, allow rule, and reviewer allow',
    (stage, reason) => {
      const exactRule = {
        capability: 'workspace.write',
        resourceSet: { kind: 'path-exact', canonicalPath: '/workspace/src/app.ts' },
        operations: ['write'],
      } as const;
      const grant = createSessionGrant({
        id: 'grant-1',
        subjectId: 'leader',
        capability: 'workspace.write',
        resourceSet: exactRule.resourceSet,
        operations: ['write'],
        scope: 'task',
        expiresAt: '2026-07-22T13:00:00.000Z',
        policyEpoch: 4,
        providerEgress: ['none'],
        sandboxProfiles: ['workspace-write'],
      });

      const result = evaluatePermissionPolicy({
        request: workspaceWriteRequest,
        policy: {
          ...basePolicy(),
          [stage]: [exactRule],
          rememberedGrants: [grant],
          allowRules: [exactRule],
          approvalPolicy: 'auto',
          reviewerDecision: reviewerAllow(),
        },
        now: NOW,
      });

      expect(result).toMatchObject({ decision: 'deny', reason });
    },
  );

  it.each([
    ['resource set', { resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace/docs' } }],
    ['operation', { operations: ['read'] }],
    ['expiry', { expiresAt: '2026-07-22T11:59:59.999Z' }],
    ['provider egress', { providerEgress: ['trusted-local'] }],
    ['sandbox profile', { sandboxProfiles: ['read-only'] }],
  ] as const)(
    'parent capability lattice rejects a request outside its %s dimension',
    (_dimension, override) => {
      const result = evaluatePermissionPolicy({
        request: workspaceWriteRequest,
        policy: {
          ...basePolicy(),
          parentCeiling: {
            ...permissiveCeiling,
            entries: permissiveCeiling.entries.map((entry) =>
              entry.capability === 'workspace.write' ? { ...entry, ...override } : entry,
            ),
          },
          allowRules: [
            {
              capability: 'workspace.write',
              resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace' },
              operations: ['write'],
            },
          ],
        },
        now: NOW,
      });

      expect(result).toMatchObject({ decision: 'deny', reason: 'parent_ceiling' });
    },
  );

  it('does not let an allow rule or auto reviewer cross the mode or sandbox ceiling', () => {
    const allowRule = {
      capability: 'workspace.write',
      resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace' },
      operations: ['write'],
    } as const;

    const modeDenied = evaluatePermissionPolicy({
      request: workspaceWriteRequest,
      policy: {
        ...basePolicy(),
        modeCeiling: {
          ...permissiveCeiling,
          entries: permissiveCeiling.entries.filter(
            ({ capability }) => capability === 'workspace.read',
          ),
        },
        allowRules: [allowRule],
        approvalPolicy: 'auto',
        reviewerDecision: reviewerAllow(),
      },
      now: NOW,
    });
    const sandboxDenied = evaluatePermissionPolicy({
      request: workspaceWriteRequest,
      policy: {
        ...basePolicy(),
        sandbox: { feasible: false, profile: 'workspace-write' },
        allowRules: [allowRule],
        approvalPolicy: 'auto',
        reviewerDecision: reviewerAllow(),
      },
      now: NOW,
    });

    expect(modeDenied).toMatchObject({ decision: 'deny', reason: 'mode_ceiling' });
    expect(sandboxDenied).toMatchObject({ decision: 'deny', reason: 'sandbox_infeasible' });
  });

  it('reaches the reviewer only after routing and only accepts allow-once', () => {
    const result = evaluatePermissionPolicy({
      request: workspaceWriteRequest,
      policy: {
        ...basePolicy(),
        approvalPolicy: 'auto',
        reviewerDecision: reviewerAllow(),
      },
      now: NOW,
    });

    expect(result).toMatchObject({
      decision: 'allow_once',
      reason: 'reviewer_safe',
      evaluationTrace: [
        'managed-deny',
        'project-deny',
        'parent-ceiling',
        'mode-ceiling',
        'sandbox',
        'remembered-grant',
        'narrow-allow',
        'approval-policy',
        'reviewer',
      ],
    });
    const consumed = new Set<string>();
    const consume = (token: string): boolean => {
      if (consumed.has(token)) return false;
      consumed.add(token);
      return true;
    };
    expect(
      revalidateExecutionPermit({
        permit: result.permit!,
        request: workspaceWriteRequest,
        policyEpoch: 4,
        now: NOW,
        consumeOneTimeToken: consume,
      }),
    ).toEqual({ valid: true });
    expect(
      revalidateExecutionPermit({
        permit: result.permit!,
        request: workspaceWriteRequest,
        policyEpoch: 4,
        now: NOW,
        consumeOneTimeToken: consume,
      }),
    ).toEqual({ valid: false, reason: 'one_time_permit_unavailable_or_consumed' });
  });

  it('uses a fixed-size path-free reviewer request fingerprint', () => {
    const fingerprint = permissionRequestFingerprint(workspaceWriteRequest);
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(fingerprint).not.toContain(workspaceWriteRequest.resource.canonicalPath);
    const variants: PermissionRequest[] = [
      { ...workspaceWriteRequest, taskId: 'task-2' },
      { ...workspaceWriteRequest, subjectId: 'worker' },
      { ...workspaceWriteRequest, risk: 'medium' },
      { ...workspaceWriteRequest, reviewerInputDigest: 'd'.repeat(64) },
      {
        ...workspaceWriteRequest,
        resource: { ...workspaceWriteRequest.resource, identityDigest: 'e'.repeat(64) },
      },
    ];
    expect(variants.map(permissionRequestFingerprint)).not.toContain(fingerprint);
    expect(new Set(variants.map(permissionRequestFingerprint)).size).toBe(variants.length);
  });

  it('refuses a stdin write under the auto preset and allows it under full access', () => {
    // write_stdin carries shell.execute at high risk (Issue #473), so the preset outcome is the
    // same one exec_command gets: a card under ask, an automatic refusal under auto, a narrow
    // allow under full access.
    const stdinCeiling = {
      entries: [
        {
          capability: 'shell.execute',
          resourceSet: { kind: 'all' },
          operations: ['execute'],
          expiresAt: '2026-07-22T13:00:00.000Z',
          providerEgress: ['none'],
          sandboxProfiles: ['full'],
        },
      ],
      maxWorkerDepth: 0,
      maxConcurrentWorkers: 0,
    } as const satisfies CapabilityCeiling;
    const stdinWriteRequest = {
      taskId: 'task-1',
      subjectId: 'tool:builtin/command/write-stdin@1',
      capability: 'shell.execute',
      resource: { kind: 'external', target: 'stdin → /usr/bin/tee out.txt (session session-1)' },
      operation: 'execute',
      providerEgress: 'none',
      sandboxProfile: 'full',
      executionSpecDigest: EXECUTION_DIGEST,
      reviewerInputDigest: REVIEWER_INPUT_DIGEST,
      risk: 'high',
    } as const satisfies PermissionRequest;
    const policyFor = (preset: AccessPreset) => ({
      managedDeny: [],
      projectDeny: [],
      parentCeiling: stdinCeiling,
      modeCeiling: stdinCeiling,
      sandbox: { feasible: true, profile: 'full' as const },
      rememberedGrants: [],
      policyEpoch: 4,
      ...expandAccessPreset(preset),
    });

    expect(
      evaluatePermissionPolicy({ request: stdinWriteRequest, policy: policyFor('ask'), now: NOW }),
    ).toMatchObject({ decision: 'approval_required' });
    expect(
      evaluatePermissionPolicy({
        request: stdinWriteRequest,
        policy: {
          ...policyFor('auto'),
          reviewerDecision: reviewerAllow(stdinWriteRequest),
        },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'reviewer_binding_invalid_or_high_risk' });
    expect(
      evaluatePermissionPolicy({ request: stdinWriteRequest, policy: policyFor('full'), now: NOW }),
    ).toMatchObject({ decision: 'allow', reason: 'preset_full' });
  });

  it('never lets the reviewer allow a high-risk request', () => {
    const request = { ...workspaceWriteRequest, risk: 'high' } as const;
    const result = evaluatePermissionPolicy({
      request,
      policy: {
        ...basePolicy(),
        approvalPolicy: 'auto',
        reviewerDecision: reviewerAllow(request),
      },
      now: NOW,
    });

    expect(result).toMatchObject({
      decision: 'deny',
      reason: 'reviewer_binding_invalid_or_high_risk',
    });
  });

  describe('the review of a command outside the sandbox', () => {
    const command = {
      ...workspaceWriteRequest,
      capability: 'shell.execute',
      operation: 'execute',
      risk: 'high',
    } as const satisfies PermissionRequest;
    const reviewed = {
      ...reviewerAllow(command),
      templateVersion: COMMAND_REVIEW_TEMPLATE_VERSION,
    };
    const decide = (reviewerDecision: NonNullable<PermissionPolicy['reviewerDecision']>) =>
      evaluatePermissionPolicy({
        request: command,
        policy: { ...basePolicy(), approvalPolicy: 'auto', reviewerDecision },
        now: NOW,
      });

    it('allows a high-risk command once, only by its own version and reasons', () => {
      for (const reason of COMMAND_REVIEW_ALLOW_REASONS)
        expect(decide({ ...reviewed, reason })).toMatchObject({
          decision: 'allow_once',
          reason,
          permit: { source: 'reviewer_allow_once' },
        });
      for (const other of [
        { ...reviewed, reason: 'command_allow_everything' },
        { ...reviewed, reason: 'command_allow_local', templateVersion: '2' },
        { ...reviewed, reason: 'command_allow_local', executionSpecDigest: '0'.repeat(64) },
      ])
        expect(decide(other)).toMatchObject({
          decision: 'deny',
          reason: 'reviewer_binding_invalid_or_high_risk',
        });
    });

    it('gives the person only a request that cannot be undone or is sensitive', () => {
      const { decisionNonce: _nonce, reason: _reason, ...facts } = reviewed;
      const denied = (reason: string) => decide({ ...facts, decision: 'deny', reason });
      for (const reason of ['command_ask_irreversible', 'command_ask_sensitive'])
        expect(denied(reason)).toMatchObject({
          decision: 'approval_required',
          reason: `reviewer_escalated_${reason}`,
        });
      for (const reason of ['command_redirect_publish', 'command_review_stale'])
        expect(denied(reason)).toMatchObject({ decision: 'deny', reason });
      expect(decide({ ...facts, decision: 'timeout' })).toMatchObject({
        decision: 'deny',
        reason: 'reviewer_timeout',
      });
    });
  });

  // Issue #825: under Auto every command was refused for good, while Ask asked about it.
  it.each(['high_risk', 'sandbox_full', 'side_effect', 'unsupported_operation', 'provider_egress'])(
    'hands a reviewer deny for %s to the person instead of refusing it',
    (reason) => {
      const { decisionNonce: _nonce, ...facts } = reviewerAllow();
      const result = evaluatePermissionPolicy({
        request: workspaceWriteRequest,
        policy: {
          ...basePolicy(),
          approvalPolicy: 'auto',
          reviewerDecision: { ...facts, decision: 'deny', reason },
        },
        now: NOW,
      });
      expect(result).toMatchObject({
        decision: 'approval_required',
        reason: `reviewer_escalated_${reason}`,
        reviewerAudit: { decision: 'deny' },
      });
      expect(result.permit).toBeUndefined();
      expect(result.evaluationTrace.at(-1)).toBe('reviewer');
    },
  );

  it.each([
    ['deny', 'input_digest_mismatch', 'input_digest_mismatch'],
    ['deny', 'review_request_conflict', 'review_request_conflict'],
    ['deny', 'reviewer_invented_reason', 'reviewer_invented_reason'],
    ['timeout', undefined, 'reviewer_timeout'],
    ['schema_failure', undefined, 'reviewer_schema_failure'],
    ['model_failure', undefined, 'reviewer_model_failure'],
  ] as const)('keeps a reviewer %s (%s) final', (decision, reason, expected) => {
    const { decisionNonce: _nonce, ...facts } = reviewerAllow();
    const result = evaluatePermissionPolicy({
      request: workspaceWriteRequest,
      policy: {
        ...basePolicy(),
        approvalPolicy: 'auto',
        reviewerDecision:
          decision === 'deny'
            ? { ...facts, decision, reason: reason ?? '' }
            : { ...facts, decision },
      },
      now: NOW,
    });
    expect(result).toMatchObject({ decision: 'deny', reason: expected });
  });

  it('asks the person when automatic review of a workspace read times out', () => {
    const request: PermissionRequest = {
      ...workspaceWriteRequest,
      capability: 'workspace.read',
      operation: 'read',
    };
    const { decisionNonce: _nonce, ...facts } = reviewerAllow(request);
    const policy = {
      ...basePolicy(),
      approvalPolicy: 'auto' as const,
      reviewerDecision: { ...facts, decision: 'timeout' as const },
    };

    const result = evaluatePermissionPolicy({ request, policy, now: NOW });
    expect(result).toMatchObject({
      decision: 'approval_required',
      reason: 'reviewer_escalated_timeout',
      reviewerAudit: { decision: 'timeout' },
    });
    expect(result.permit).toBeUndefined();

    expect(
      evaluatePermissionPolicy({
        request,
        policy: {
          ...policy,
          projectDeny: [
            {
              capability: 'workspace.read',
              resourceSet: { kind: 'all' },
              operations: ['read'],
              auditReason: 'project_deny',
            },
          ],
        },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'project_deny' });
  });

  it('lets a hard deny win before a reviewer deny could reach the person', () => {
    const { decisionNonce: _nonce, ...facts } = reviewerAllow();
    const result = evaluatePermissionPolicy({
      request: workspaceWriteRequest,
      policy: {
        ...basePolicy(),
        approvalPolicy: 'auto',
        projectDeny: [
          {
            capability: 'workspace.write',
            resourceSet: { kind: 'all' },
            operations: ['write'],
            auditReason: 'project_deny',
          },
        ],
        reviewerDecision: { ...facts, decision: 'deny', reason: 'side_effect' },
      },
      now: NOW,
    });
    expect(result).toMatchObject({ decision: 'deny', reason: 'project_deny' });
  });

  it.each([
    ['different input digest', { inputDigest: 'd'.repeat(64) }],
    ['malformed input digest', { inputDigest: 'not-a-digest' }],
    ['short decision nonce', { decisionNonce: 'short' }],
  ] as const)('rejects reviewer authority with %s', (_case, reviewerOverride) => {
    const result = evaluatePermissionPolicy({
      request: workspaceWriteRequest,
      policy: {
        ...basePolicy(),
        approvalPolicy: 'auto',
        reviewerDecision: { ...reviewerAllow(), ...reviewerOverride },
      },
      now: NOW,
    });
    expect(result).toMatchObject({
      decision: 'deny',
      reason: 'reviewer_binding_invalid_or_high_risk',
    });
  });

  it('binds an allow decision to the exact spec digest and current policy epoch', () => {
    const result = evaluatePermissionPolicy({
      request: workspaceWriteRequest,
      policy: {
        ...basePolicy(),
        allowRules: [
          {
            capability: 'workspace.write',
            resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace' },
            operations: ['write'],
          },
        ],
      },
      now: NOW,
    });

    expect(result.decision).toBe('allow');
    expect(result.permit).toBeDefined();
    expect(
      revalidateExecutionPermit({
        permit: result.permit!,
        request: workspaceWriteRequest,
        policyEpoch: 4,
        now: NOW,
      }),
    ).toEqual({ valid: true });
    expect(
      revalidateExecutionPermit({
        permit: result.permit!,
        request: { ...workspaceWriteRequest, executionSpecDigest: 'c'.repeat(64) },
        policyEpoch: 4,
        now: NOW,
      }),
    ).toEqual({ valid: false, reason: 'execution_spec_changed' });
    expect(
      revalidateExecutionPermit({
        permit: result.permit!,
        request: workspaceWriteRequest,
        policyEpoch: 5,
        now: NOW,
      }),
    ).toEqual({ valid: false, reason: 'policy_epoch_changed' });
    expect(
      revalidateExecutionPermit({
        permit: result.permit!,
        request: workspaceWriteRequest,
        policyEpoch: 4,
        now: 'invalid-time',
      }),
    ).toEqual({ valid: false, reason: 'invalid_time' });
  });

  it('does not confuse a sibling path with a path-prefix resource set', () => {
    const result = evaluatePermissionPolicy({
      request: {
        ...workspaceWriteRequest,
        resource: {
          ...workspaceWriteRequest.resource,
          canonicalPath: '/workspace-evil/app.ts',
        },
      },
      policy: {
        ...basePolicy(),
        parentCeiling: {
          ...permissiveCeiling,
          entries: permissiveCeiling.entries.map((entry) =>
            entry.capability === 'workspace.write'
              ? {
                  ...entry,
                  resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace' },
                }
              : entry,
          ),
        },
      },
      now: NOW,
    });

    expect(result).toMatchObject({ decision: 'deny', reason: 'parent_ceiling' });
  });

  it('compares canonical Windows paths case-insensitively without allowing siblings', () => {
    const request = {
      ...workspaceWriteRequest,
      resource: { ...workspaceWriteRequest.resource, canonicalPath: 'c:\\workspace\\src\\app.ts' },
    } as const;
    const windowsCeiling = {
      ...permissiveCeiling,
      entries: permissiveCeiling.entries.map((entry) =>
        entry.capability === 'workspace.write'
          ? {
              ...entry,
              resourceSet: { kind: 'path-prefix' as const, canonicalPath: 'C:\\Workspace' },
            }
          : entry,
      ),
    };
    expect(
      evaluatePermissionPolicy({
        request,
        policy: {
          ...basePolicy(),
          parentCeiling: windowsCeiling,
          modeCeiling: windowsCeiling,
          allowRules: [
            {
              capability: 'workspace.write',
              resourceSet: { kind: 'path-prefix', canonicalPath: 'C:\\Workspace' },
              operations: ['write'],
            },
          ],
        },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'allow' });
  });

  it('never combines resource and operation axes from different ceiling entries', () => {
    const crossProductCeiling = {
      ...permissiveCeiling,
      entries: [
        {
          ...permissiveCeiling.entries[0],
          capability: 'workspace.write',
          resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace/src' },
          operations: ['read'],
        },
        {
          ...permissiveCeiling.entries[1],
          capability: 'workspace.write',
          resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace/docs' },
          operations: ['write'],
        },
      ],
    } as const;

    expect(
      evaluatePermissionPolicy({
        request: workspaceWriteRequest,
        policy: { ...basePolicy(), parentCeiling: crossProductCeiling },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'parent_ceiling' });
  });

  it.each([
    { taskId: '' },
    { subjectId: '' },
    { executionSpecDigest: 'not-a-digest' },
    { risk: undefined },
    {
      resource: {
        ...workspaceWriteRequest.resource,
        canonicalPath: '/workspace/../outside/file.txt',
      },
    },
  ])('fails closed for malformed runtime permission facts %#', (override) => {
    expect(
      evaluatePermissionPolicy({
        request: { ...workspaceWriteRequest, ...override } as PermissionRequest,
        policy: basePolicy(),
        now: NOW,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'invalid_request_facts' });
  });
});

describe('access preset expansion', () => {
  it('expands Ask, Auto, and Full into individual policies rather than persisting a preset flag', () => {
    const ask = expandAccessPreset('ask');
    const auto = expandAccessPreset('auto');
    const full = expandAccessPreset('full');

    for (const expanded of [ask, auto, full]) {
      expect(expanded).not.toHaveProperty('preset');
      expect(expanded).toHaveProperty('approvalPolicy');
      expect(expanded).toHaveProperty('allowRules');
      expect(expanded).toHaveProperty('immutableDeny');
    }

    expect(ask).toMatchObject({ approvalPolicy: 'ask', allowRules: [] });
    expect(auto).toMatchObject({ approvalPolicy: 'auto' });
    expect(auto.allowRules).toContainEqual(
      expect.objectContaining({ capability: 'workspace.read', auditReason: 'preset_auto_safe' }),
    );
    expect(full.allowRules).toContainEqual(
      expect.objectContaining({ capability: 'workspace.write', auditReason: 'preset_full' }),
    );
    expect(full.allowRules).not.toContainEqual(
      expect.objectContaining({ capability: 'secret.use' }),
    );
    expect(full.allowRules).not.toContainEqual(
      expect.objectContaining({ capability: 'provider.egress' }),
    );
    expect(new Set(full.allowRules.map((rule) => rule.capability))).toEqual(
      new Set([
        'workspace.read',
        'workspace.write',
        'filesystem.external.read',
        'filesystem.external.write',
        'shell.execute',
        'network.fetch',
        'external.open',
        'project.memory.write',
        'skill.draft.write',
      ]),
    );
    expect(full.immutableDeny).toContainEqual(
      expect.objectContaining({ auditReason: 'immutable_protected_resource' }),
    );
  });

  // issue #842: 「確認する」の説明は、Workspace内の読み取りも実行前に確認すると書く（「Task中許可」を
  // 選んだ操作はそのTaskでは確認なしで続く）。説明が前提にしている挙動（許可が無ければ読み取りも
  // 承認カードになる）をここで固定する。
  it('asks before a Workspace read under Ask, as its description says (issue #842)', () => {
    const ask = expandAccessPreset('ask');
    expect(ask.allowRules.some((rule) => rule.capability === 'workspace.read')).toBe(false);
    const result = evaluatePermissionPolicy({
      request: { ...workspaceWriteRequest, capability: 'workspace.read', operation: 'read' },
      policy: { ...basePolicy(), ...ask },
      now: NOW,
    });
    expect(result).toMatchObject({ decision: 'approval_required' });
  });

  it('routes an operation not proven safe by Auto to approval', () => {
    // A Workspace file edit is auto-allowed since issue #526, so a command stands in for "not
    // proven safe" here.
    const result = evaluatePermissionPolicy({
      request: { ...workspaceWriteRequest, capability: 'shell.execute', operation: 'execute' },
      policy: {
        ...basePolicy(),
        ...expandAccessPreset('auto'),
      },
      now: NOW,
    });

    expect(result).toMatchObject({
      decision: 'approval_required',
      reason: 'preset_auto_unknown',
    });
  });

  // issue #526: 「自動モード」は Workspace 内のファイルの作成・編集（Edit Saga の workspace.write）
  // だけを自動許可し、コマンド・Workspace 外への書き込みは自動レビューのまま。
  describe('Workspace file edits under Auto (issue #526)', () => {
    const PROTECTED = [
      'app-private',
      'os-protected',
      'credential',
      'signing-key',
      'update-key',
      'unclassified',
    ] as const;
    // The expansions as they stood before #526 (commit e0fa25c), key order included: persistence
    // compares stored rows by their JSON, so "unchanged" has to mean byte-identical.
    const PRE_526_IMMUTABLE_DENY = [
      {
        capability: 'workspace.read',
        resourceSet: { kind: 'path-classification', classifications: PROTECTED },
        operations: ['read'],
        auditReason: 'immutable_protected_resource',
      },
      {
        capability: 'filesystem.external.read',
        resourceSet: { kind: 'path-classification', classifications: PROTECTED },
        operations: ['read'],
        auditReason: 'immutable_protected_resource',
      },
      {
        capability: 'workspace.write',
        resourceSet: { kind: 'path-classification', classifications: PROTECTED },
        operations: ['write'],
        auditReason: 'immutable_protected_resource',
      },
      {
        capability: 'filesystem.external.write',
        resourceSet: { kind: 'path-classification', classifications: PROTECTED },
        operations: ['write'],
        auditReason: 'immutable_protected_resource',
      },
      {
        capability: 'workspace.read',
        resourceSet: {
          kind: 'provider-disclosure',
          pathClassifications: PROTECTED,
          classifications: ['sensitive', 'uncertain'],
        },
        operations: ['read'],
        auditReason: 'immutable_protected_resource',
      },
    ];
    // Since then the only change to the deny set: a read outside the Workspace asks about app data
    // and OS folders instead of refusing them (protected external read ask).
    const CURRENT_IMMUTABLE_DENY = PRE_526_IMMUTABLE_DENY.map((rule) =>
      rule.capability === 'filesystem.external.read'
        ? {
            ...rule,
            resourceSet: {
              kind: 'path-classification',
              classifications: PROTECTED.filter(
                (classification) =>
                  classification !== 'app-private' && classification !== 'os-protected',
              ),
            },
          }
        : rule,
    );
    const PRE_526_AUTO_READ = {
      capability: 'workspace.read',
      resourceSet: { kind: 'path-classification', classifications: ['workspace'] },
      operations: ['read'],
      auditReason: 'preset_auto_safe',
    };
    const PRE_526_ASK = {
      approvalPolicy: 'ask',
      approvalReason: 'approval_policy_ask',
      allowRules: [],
      immutableDeny: PRE_526_IMMUTABLE_DENY,
    };
    const policyFor = (preset: AccessPreset) => ({
      ...basePolicy(),
      ...expandAccessPreset(preset),
    });

    it('leaves the Ask expansion as before #526 apart from the external-read deny', () => {
      expect(JSON.stringify(expandAccessPreset('ask'))).toBe(
        JSON.stringify({ ...PRE_526_ASK, immutableDeny: CURRENT_IMMUTABLE_DENY }),
      );
    });

    it('only adds the Workspace edit allow to the Auto expansion', () => {
      expect(JSON.stringify(expandAccessPreset('auto'))).toBe(
        JSON.stringify({
          approvalPolicy: 'auto',
          approvalReason: 'preset_auto_unknown',
          allowRules: [
            PRE_526_AUTO_READ,
            {
              capability: 'workspace.write',
              resourceSet: { kind: 'path-classification', classifications: ['workspace'] },
              operations: ['write'],
              auditReason: 'preset_auto_safe_edit',
            },
          ],
          immutableDeny: CURRENT_IMMUTABLE_DENY,
        }),
      );
      expect(AUTO_PRESET_WORKSPACE_EDIT_AUDIT_REASON).toBe('preset_auto_safe_edit');
    });

    it('allows a Workspace file write under Auto without the reviewer', () => {
      const result = evaluatePermissionPolicy({
        request: workspaceWriteRequest,
        policy: policyFor('auto'),
        now: NOW,
      });

      expect(result).toMatchObject({
        decision: 'allow',
        reason: 'preset_auto_safe_edit',
        permit: { source: 'narrow_allow', capability: 'workspace.write' },
      });
      expect(result.evaluationTrace.at(-1)).toBe('narrow-allow');
    });

    it.each(PROTECTED)('still denies a write to a %s path under Auto', (classification) => {
      expect(
        evaluatePermissionPolicy({
          request: {
            ...workspaceWriteRequest,
            resource: { ...workspaceWriteRequest.resource, classification },
          },
          policy: policyFor('auto'),
          now: NOW,
        }),
      ).toMatchObject({ decision: 'deny', reason: 'immutable_protected_resource' });
    });

    it('leaves a write that is not classified as Workspace to the reviewer', () => {
      const external = {
        ...workspaceWriteRequest,
        capability: 'filesystem.external.write',
        resource: {
          kind: 'external-path',
          canonicalPath: '/outside/notes.txt',
          identityDigest: PATH_DIGEST,
          classification: 'external',
        },
      } as const satisfies PermissionRequest;
      const externalCeiling = {
        ...permissiveCeiling,
        entries: [
          ...permissiveCeiling.entries,
          {
            capability: 'filesystem.external.write',
            resourceSet: { kind: 'all' },
            operations: ['write'],
            expiresAt: '2026-07-22T13:00:00.000Z',
            providerEgress: ['none'],
            sandboxProfiles: ['workspace-write'],
          },
        ],
      } as const satisfies CapabilityCeiling;
      const misclassified = {
        ...workspaceWriteRequest,
        resource: { ...workspaceWriteRequest.resource, classification: 'external' },
      } as const satisfies PermissionRequest;

      for (const request of [external, misclassified]) {
        const result = evaluatePermissionPolicy({
          request,
          policy: {
            ...policyFor('auto'),
            parentCeiling: externalCeiling,
            modeCeiling: externalCeiling,
          },
          now: NOW,
        });
        expect(result).toMatchObject({
          decision: 'approval_required',
          reason: 'preset_auto_unknown',
        });
        expect(result.evaluationTrace.at(-1)).toBe('reviewer');
      }
    });

    it('leaves a command under Auto to the reviewer, which still cannot allow a high-risk one', () => {
      const shell = {
        ...workspaceWriteRequest,
        capability: 'shell.execute',
        operation: 'execute',
      } as const satisfies PermissionRequest;
      const pending = evaluatePermissionPolicy({
        request: shell,
        policy: policyFor('auto'),
        now: NOW,
      });
      expect(pending).toMatchObject({
        decision: 'approval_required',
        reason: 'preset_auto_unknown',
      });
      expect(pending.evaluationTrace.at(-1)).toBe('reviewer');

      const highRisk = { ...shell, risk: 'high' } as const;
      expect(
        evaluatePermissionPolicy({
          request: highRisk,
          policy: { ...policyFor('auto'), reviewerDecision: reviewerAllow(highRisk) },
          now: NOW,
        }),
      ).toMatchObject({ decision: 'deny', reason: 'reviewer_binding_invalid_or_high_risk' });
    });

    it('keeps asking under Ask and keeps the Full allow unchanged', () => {
      expect(
        evaluatePermissionPolicy({
          request: workspaceWriteRequest,
          policy: policyFor('ask'),
          now: NOW,
        }),
      ).toMatchObject({ decision: 'approval_required', reason: 'approval_policy_ask' });
      expect(
        evaluatePermissionPolicy({
          request: workspaceWriteRequest,
          policy: policyFor('full'),
          now: NOW,
        }),
      ).toMatchObject({ decision: 'allow', reason: 'preset_full' });
    });

    it('allows a command, as the desktop-control executable is run, only under Full and as its own reason', () => {
      // Main lets a desktop-control run go without a card on this reason alone (with the stored
      // preset `full`), so no other preset may ever allow a command with it.
      const shell = {
        ...workspaceWriteRequest,
        capability: 'shell.execute',
        operation: 'execute',
      } as const satisfies PermissionRequest;
      expect(
        evaluatePermissionPolicy({ request: shell, policy: policyFor('full'), now: NOW }),
      ).toMatchObject({ decision: 'allow', reason: FULL_PRESET_AUDIT_REASON });
      for (const preset of ['ask', 'auto'] as const) {
        const evaluated = evaluatePermissionPolicy({
          request: shell,
          policy: policyFor(preset),
          now: NOW,
        });
        expect(evaluated.decision, preset).toBe('approval_required');
        expect(evaluated.reason, preset).not.toBe(FULL_PRESET_AUDIT_REASON);
      }
      for (const preset of ['ask', 'auto', 'full'] as const)
        for (const rule of expandAccessPreset(preset).allowRules)
          if (rule.auditReason === FULL_PRESET_AUDIT_REASON) expect(preset).toBe('full');
    });
  });

  describe('Provider disclosure of a Workspace file', () => {
    const disclosureResource = {
      kind: 'provider-disclosure',
      providerId: 'openai',
      canonicalPath: '/workspace/src/notes.txt',
      sourceDigest: 'd'.repeat(64),
      disclosedDigest: 'e'.repeat(64),
      classification: 'sensitive',
      pathClassification: 'workspace',
      reasons: ['known-secret-pattern'],
      classifierVersion: 'provider-disclosure-v4',
    } as const satisfies Extract<PermissionRequest['resource'], { kind: 'provider-disclosure' }>;

    const disclosureRequestFor = (
      resource: Extract<PermissionRequest['resource'], { kind: 'provider-disclosure' }>,
    ) =>
      ({
        taskId: 'task-1',
        subjectId: 'tool:builtin/provider-workspace/read@1',
        capability: 'workspace.read',
        resource,
        operation: 'read',
        providerEgress: 'none',
        sandboxProfile: 'read-only',
        executionSpecDigest: EXECUTION_DIGEST,
        reviewerInputDigest: REVIEWER_INPUT_DIGEST,
        risk: 'low',
      }) as const satisfies PermissionRequest;

    // Main builds the ceiling from the exact disclosure facts, so the preset rule is the only
    // stage that can separate Full from Auto/Ask here.
    const disclosureCeiling = (
      resource: Extract<PermissionRequest['resource'], { kind: 'provider-disclosure' }>,
    ) =>
      ({
        entries: [
          {
            capability: 'workspace.read',
            resourceSet: {
              kind: 'provider-disclosure-exact',
              providerId: resource.providerId,
              canonicalPath: resource.canonicalPath,
              sourceDigest: resource.sourceDigest,
              disclosedDigest: resource.disclosedDigest,
              classifierVersion: resource.classifierVersion,
            },
            operations: ['read'],
            expiresAt: '2026-07-22T13:00:00.000Z',
            providerEgress: ['none'],
            sandboxProfiles: ['read-only'],
          },
        ],
        maxWorkerDepth: 0,
        maxConcurrentWorkers: 0,
      }) as const satisfies CapabilityCeiling;

    const disclosurePolicy = (
      preset: AccessPreset,
      resource: Extract<PermissionRequest['resource'], { kind: 'provider-disclosure' }>,
    ) => ({
      managedDeny: [],
      projectDeny: [],
      parentCeiling: disclosureCeiling(resource),
      modeCeiling: disclosureCeiling(resource),
      sandbox: { feasible: true, profile: 'read-only' as const },
      rememberedGrants: [],
      policyEpoch: 4,
      ...expandAccessPreset(preset),
    });

    it('discloses a sensitive Workspace file under Full without asking again', () => {
      expect(
        evaluatePermissionPolicy({
          request: disclosureRequestFor(disclosureResource),
          policy: disclosurePolicy('full', disclosureResource),
          now: NOW,
        }),
      ).toMatchObject({ decision: 'allow', reason: 'preset_full_disclosure' });
    });

    it('discloses an uncertain Workspace file under Full without asking again', () => {
      const uncertain = { ...disclosureResource, classification: 'uncertain' } as const;
      expect(
        evaluatePermissionPolicy({
          request: disclosureRequestFor(uncertain),
          policy: disclosurePolicy('full', uncertain),
          now: NOW,
        }),
      ).toMatchObject({ decision: 'allow', reason: 'preset_full_disclosure' });
    });

    it('still asks under Auto and Ask', () => {
      expect(
        evaluatePermissionPolicy({
          request: disclosureRequestFor(disclosureResource),
          policy: disclosurePolicy('auto', disclosureResource),
          now: NOW,
        }),
      ).toMatchObject({ decision: 'approval_required', reason: 'preset_auto_unknown' });
      expect(
        evaluatePermissionPolicy({
          request: disclosureRequestFor(disclosureResource),
          policy: disclosurePolicy('ask', disclosureResource),
          now: NOW,
        }),
      ).toMatchObject({ decision: 'approval_required', reason: 'approval_policy_ask' });
    });

    it('does not reuse a v4 exact disclosure grant for v5 with the same content digests', () => {
      const oldSet = disclosureCeiling(disclosureResource).entries[0]!.resourceSet;
      const updated = { ...disclosureResource, classifierVersion: 'provider-disclosure-v5' };
      expect(resourceContains(oldSet, disclosureResource)).toBe(true);
      expect(resourceContains(oldSet, updated)).toBe(false);
      const oldRequest = disclosureRequestFor(disclosureResource);
      const grant = createSessionGrant({
        id: 'disclosure-v4-grant',
        subjectId: oldRequest.subjectId,
        capability: 'workspace.read',
        resourceSet: oldSet,
        operations: ['read'],
        scope: 'task',
        expiresAt: '2026-07-22T12:05:00.000Z',
        policyEpoch: 4,
        providerEgress: ['none'],
        sandboxProfiles: ['read-only'],
      });
      const policy = { ...disclosurePolicy('auto', disclosureResource), rememberedGrants: [grant] };
      expect(evaluatePermissionPolicy({ request: oldRequest, policy, now: NOW })).toMatchObject({
        decision: 'allow',
        reason: 'remembered_grant',
      });
      expect(
        evaluatePermissionPolicy({
          request: disclosureRequestFor(updated),
          policy: { ...disclosurePolicy('auto', updated), rememberedGrants: [grant] },
          now: NOW,
        }),
      ).toMatchObject({ decision: 'approval_required' });
    });

    // The disclosure resource carries the guard's path classification precisely so the immutable
    // deny cannot be bypassed by routing a protected file through the disclosure lane.
    it('allows only app and OS folder disclosures under Full among protected paths', () => {
      for (const pathClassification of [
        'app-private',
        'os-protected',
        'credential',
        'signing-key',
        'update-key',
        'unclassified',
      ] as const) {
        const resource = { ...disclosureResource, pathClassification } as const;
        for (const preset of ['ask', 'auto', 'full'] as const)
          expect(
            evaluatePermissionPolicy({
              request: disclosureRequestFor(resource),
              policy: disclosurePolicy(preset, resource),
              now: NOW,
            }),
          ).toMatchObject(
            preset === 'full' &&
              (pathClassification === 'app-private' || pathClassification === 'os-protected')
              ? { decision: 'allow', reason: 'preset_full_disclosure' }
              : { decision: 'deny', reason: 'immutable_protected_resource' },
          );
      }
    });

    it('rejects a disclosure request whose path classification is missing or invalid', () => {
      const { pathClassification: _omitted, ...withoutClassification } = disclosureResource;
      for (const resource of [
        withoutClassification,
        { ...disclosureResource, pathClassification: 'not-a-classification' },
      ])
        expect(
          evaluatePermissionPolicy({
            request: disclosureRequestFor(
              resource as Extract<PermissionRequest['resource'], { kind: 'provider-disclosure' }>,
            ),
            policy: disclosurePolicy('full', disclosureResource),
            now: NOW,
          }),
        ).toMatchObject({ decision: 'deny', reason: 'invalid_request_facts' });
    });

    it('binds the Full disclosure rule to disclosure resources only', () => {
      const disclosureSet = expandAccessPreset('full').allowRules.find(
        (rule) => rule.auditReason === 'preset_full_disclosure',
      )?.resourceSet;
      expect(disclosureSet).toMatchObject({ kind: 'provider-disclosure' });
      expect(resourceContains(disclosureSet!, disclosureResource)).toBe(true);
      expect(
        resourceContains(disclosureSet!, {
          ...disclosureResource,
          pathClassification: 'credential',
        }),
      ).toBe(false);
      expect(resourceContains(disclosureSet!, workspaceWriteRequest.resource)).toBe(false);
      expect(
        resourceContains(disclosureSet!, {
          kind: 'external-path',
          canonicalPath: '/Users/example/notes.txt',
          identityDigest: PATH_DIGEST,
          classification: 'external',
        }),
      ).toBe(false);
    });

    it('leaves the Full external filesystem read rule unchanged', () => {
      const externalRead = {
        ...workspaceWriteRequest,
        capability: 'filesystem.external.read',
        operation: 'read',
        resource: {
          kind: 'external-path',
          canonicalPath: '/Users/example/notes.txt',
          identityDigest: PATH_DIGEST,
          classification: 'external',
        },
      } as const satisfies PermissionRequest;
      const externalCeiling = {
        entries: [
          {
            capability: 'filesystem.external.read',
            resourceSet: { kind: 'path-classification', classifications: ['external'] },
            operations: ['read'],
            expiresAt: '2026-07-22T13:00:00.000Z',
            providerEgress: ['none'],
            sandboxProfiles: ['workspace-write'],
          },
        ],
        maxWorkerDepth: 0,
        maxConcurrentWorkers: 0,
      } as const satisfies CapabilityCeiling;

      expect(
        evaluatePermissionPolicy({
          request: externalRead,
          policy: {
            ...basePolicy(),
            parentCeiling: externalCeiling,
            modeCeiling: externalCeiling,
            ...expandAccessPreset('full'),
          },
          now: NOW,
        }),
      ).toMatchObject({ decision: 'allow', reason: 'preset_full' });
    });
  });

  describe('protected places outside the Workspace', () => {
    const externalReadCeiling = {
      entries: [
        {
          capability: 'filesystem.external.read',
          resourceSet: { kind: 'all' },
          operations: ['read'],
          expiresAt: '2026-07-22T13:00:00.000Z',
          providerEgress: ['none'],
          sandboxProfiles: ['workspace-write'],
        },
      ],
      maxWorkerDepth: 0,
      maxConcurrentWorkers: 0,
    } as const satisfies CapabilityCeiling;
    const protectedRead = (classification: 'app-private' | 'os-protected' | 'credential') =>
      ({
        ...workspaceWriteRequest,
        capability: 'filesystem.external.read',
        operation: 'read',
        resource: {
          kind: 'external-path',
          canonicalPath: '/Users/example/.codex/skills/review/SKILL.md',
          identityDigest: PATH_DIGEST,
          classification,
        },
      }) as const satisfies PermissionRequest;

    it.each(['ask', 'auto', 'full'] as const)('checks protected reads under %s', (preset) => {
      for (const classification of ['app-private', 'os-protected'] as const)
        expect(
          evaluatePermissionPolicy({
            request: protectedRead(classification),
            policy: {
              ...basePolicy(),
              parentCeiling: externalReadCeiling,
              modeCeiling: externalReadCeiling,
              ...expandAccessPreset(preset),
            },
            now: NOW,
          }),
        ).toMatchObject(
          preset === 'full'
            ? { decision: 'allow', reason: 'preset_full' }
            : {
                decision: 'approval_required',
                reason: PROTECTED_EXTERNAL_READ_APPROVAL_REASON,
              },
        );
    });

    it('lets Main open one exact system place under Auto, and nothing wider', () => {
      const path = 'C:\\Program Files\\nodejs';
      const systemRead = {
        ...protectedRead('os-protected'),
        resource: { ...protectedRead('os-protected').resource, canonicalPath: path },
      } as const satisfies PermissionRequest;
      const rule = {
        capability: 'filesystem.external.read',
        resourceSet: { kind: 'path-exact', canonicalPath: path },
        operations: ['read'],
        auditReason: AUTO_SYSTEM_READ_AUDIT_REASON,
      } as const satisfies PermissionRule;
      const decide = (
        preset: 'ask' | 'auto',
        allow: PermissionRule = rule,
        request: PermissionRequest = systemRead,
        extra: Partial<PermissionPolicy> = {},
      ) =>
        evaluatePermissionPolicy({
          request,
          policy: {
            ...basePolicy(),
            parentCeiling: externalReadCeiling,
            modeCeiling: externalReadCeiling,
            ...expandAccessPreset(preset),
            allowRules: [allow],
            ...extra,
          },
          now: NOW,
        }).decision;
      expect(decide('auto')).toBe('allow');
      expect(decide('ask')).toBe('approval_required');
      // Neither another reason, a wider rule, another path nor another kind of place.
      expect(decide('auto', { ...rule, auditReason: 'preset_auto_external_read' })).toBe(
        'approval_required',
      );
      expect(decide('auto', { ...rule, resourceSet: { kind: 'all' } })).toBe('approval_required');
      expect(decide('auto', rule, protectedRead('os-protected'))).toBe('approval_required');
      for (const [classification, decision] of [
        ['app-private', 'approval_required'],
        ['credential', 'deny'],
      ] as const)
        expect(
          decide('auto', rule, {
            ...systemRead,
            resource: { ...systemRead.resource, classification },
          }),
        ).toBe(decision);
      // A deny still comes first.
      expect(decide('auto', rule, systemRead, { projectDeny: [rule] })).toBe('deny');
    });

    it('is not answered by a remembered grant, an allow rule or the Auto reviewer', () => {
      const request = protectedRead('app-private');
      const resourceSet = { kind: 'all' } as const;
      const grant = createSessionGrant({
        id: 'grant-protected',
        subjectId: request.subjectId,
        capability: 'filesystem.external.read',
        resourceSet,
        operations: ['read'],
        scope: 'task',
        expiresAt: '2026-07-22T13:00:00.000Z',
        policyEpoch: 4,
        providerEgress: ['none'],
        sandboxProfiles: ['workspace-write'],
      });
      expect(
        evaluatePermissionPolicy({
          request,
          policy: {
            ...basePolicy(),
            parentCeiling: externalReadCeiling,
            modeCeiling: externalReadCeiling,
            rememberedGrants: [grant],
            allowRules: [
              { capability: 'filesystem.external.read', resourceSet, operations: ['read'] },
            ],
            approvalPolicy: 'auto',
            reviewerDecision: reviewerAllow(request),
          },
          now: NOW,
        }),
      ).toMatchObject({
        decision: 'approval_required',
        reason: PROTECTED_EXTERNAL_READ_APPROVAL_REASON,
      });
    });

    it.each(['ask', 'auto', 'full'] as const)(
      'still refuses a credential read under %s',
      (preset) => {
        expect(
          evaluatePermissionPolicy({
            request: protectedRead('credential'),
            policy: {
              ...basePolicy(),
              parentCeiling: externalReadCeiling,
              modeCeiling: externalReadCeiling,
              ...expandAccessPreset(preset),
            },
            now: NOW,
          }),
        ).toMatchObject({ decision: 'deny', reason: 'immutable_protected_resource' });
      },
    );

    it('only allows app data inside the Workspace and writing it outside in Full', () => {
      for (const request of [
        {
          ...workspaceWriteRequest,
          capability: 'workspace.read',
          operation: 'read',
          resource: { ...workspaceWriteRequest.resource, classification: 'app-private' },
        },
        {
          ...protectedRead('app-private'),
          capability: 'filesystem.external.write',
          operation: 'write',
        },
      ] as const satisfies readonly PermissionRequest[]) {
        const ceiling = {
          ...externalReadCeiling,
          entries: [
            {
              ...externalReadCeiling.entries[0],
              capability: request.capability,
              operations: [request.operation],
            },
          ],
        };
        for (const preset of ['ask', 'auto', 'full'] as const)
          expect(
            evaluatePermissionPolicy({
              request,
              policy: {
                ...basePolicy(),
                parentCeiling: ceiling,
                modeCeiling: ceiling,
                ...expandAccessPreset(preset),
              },
              now: NOW,
            }),
          ).toMatchObject(
            preset === 'full'
              ? { decision: 'allow', reason: 'preset_full' }
              : { decision: 'deny', reason: 'immutable_protected_resource' },
          );
      }
    });
  });

  it('keeps protected resources and provider egress denied even under Full', () => {
    const protectedWrite = {
      ...workspaceWriteRequest,
      capability: 'filesystem.external.write',
      resource: {
        kind: 'external-path',
        canonicalPath: '/Users/example/.ssh/config',
        identityDigest: PATH_DIGEST,
        classification: 'credential',
      },
    } as const;
    const providerEgress = {
      ...workspaceWriteRequest,
      capability: 'provider.egress',
      operation: 'egress',
      providerEgress: 'trusted-remote',
      resource: {
        kind: 'provider',
        providerId: 'cloud-model',
        fragmentKind: 'workspace-file',
        byteCount: 100,
        providerTrust: 'trusted-remote',
        dataResidency: 'jp',
        provenanceTrust: 'workspace',
        secretScan: 'clean',
        knownRootsDigest: null,
        localOnlyTask: false,
        attachmentManifestDigest: null,
        attachmentByteCount: 0,
      },
    } as const;

    expect(
      evaluatePermissionPolicy({
        request: protectedWrite,
        policy: { ...basePolicy(), ...expandAccessPreset('full') },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'immutable_protected_resource' });
    expect(
      evaluatePermissionPolicy({
        request: providerEgress,
        policy: { ...basePolicy(), ...expandAccessPreset('full') },
        now: NOW,
      }).decision,
    ).not.toBe('allow');
  });

  it('never permits remote provider egress for a local-only Task', () => {
    const request = {
      ...workspaceWriteRequest,
      capability: 'provider.egress',
      operation: 'egress',
      providerEgress: 'trusted-remote',
      resource: {
        kind: 'provider',
        providerId: 'cloud-model',
        fragmentKind: 'workspace-file',
        byteCount: 100,
        providerTrust: 'trusted-remote',
        dataResidency: 'jp',
        provenanceTrust: 'workspace',
        secretScan: 'clean',
        knownRootsDigest: null,
        localOnlyTask: true,
        attachmentManifestDigest: null,
        attachmentByteCount: 0,
      },
    } as const;
    const providerRule = {
      capability: 'provider.egress',
      resourceSet: {
        kind: 'provider-egress',
        providerIds: ['cloud-model'],
        fragmentKinds: ['workspace-file'],
        maxBytes: 1000,
        allowedProviderTrust: ['trusted-remote'],
        allowedResidencies: ['jp'],
        allowedProvenance: ['workspace'],
        requireSecretScanClean: true,
        allowLocalOnlyTaskRemote: true,
        attachmentManifestDigest: null,
        attachmentByteCount: 0,
      },
      operations: ['egress'],
    } as const;
    const providerCeiling: CapabilityCeiling = {
      entries: [
        {
          ...providerRule,
          expiresAt: '2026-07-22T13:00:00.000Z',
          providerEgress: ['trusted-remote'],
          sandboxProfiles: ['workspace-write'],
        },
      ],
      maxWorkerDepth: 0,
      maxConcurrentWorkers: 0,
    };
    expect(
      evaluatePermissionPolicy({
        request,
        policy: {
          ...basePolicy(),
          parentCeiling: providerCeiling,
          modeCeiling: providerCeiling,
          allowRules: [providerRule],
        },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'parent_ceiling' });
  });

  it('requires an exact attachment manifest in provider egress resource sets', () => {
    const manifestDigest = 'a'.repeat(64);
    const request = {
      ...workspaceWriteRequest,
      capability: 'provider.egress',
      operation: 'egress',
      providerEgress: 'trusted-remote',
      resource: {
        kind: 'provider',
        providerId: 'cloud-model',
        fragmentKind: 'prompt',
        byteCount: 112,
        providerTrust: 'trusted-remote',
        dataResidency: 'jp',
        provenanceTrust: 'user',
        secretScan: 'clean',
        knownRootsDigest: null,
        localOnlyTask: false,
        attachmentManifestDigest: manifestDigest,
        attachmentByteCount: 12,
      },
    } as const;
    const providerRule = {
      capability: 'provider.egress',
      resourceSet: {
        kind: 'provider-egress',
        providerIds: ['cloud-model'],
        fragmentKinds: ['prompt'],
        maxBytes: 112,
        allowedProviderTrust: ['trusted-remote'],
        allowedResidencies: ['jp'],
        allowedProvenance: ['user'],
        requireSecretScanClean: true,
        allowLocalOnlyTaskRemote: false,
        attachmentManifestDigest: manifestDigest,
        attachmentByteCount: 12,
      },
      operations: ['egress'],
    } as const;
    const ceiling: CapabilityCeiling = {
      entries: [
        {
          ...providerRule,
          expiresAt: '2026-07-22T13:00:00.000Z',
          providerEgress: ['trusted-remote'],
          sandboxProfiles: ['workspace-write'],
        },
      ],
      maxWorkerDepth: 0,
      maxConcurrentWorkers: 0,
    };
    const policy = {
      ...basePolicy(),
      parentCeiling: ceiling,
      modeCeiling: ceiling,
      allowRules: [providerRule],
    };

    expect(evaluatePermissionPolicy({ request, policy, now: NOW })).toMatchObject({
      decision: 'allow',
    });
    expect(
      evaluatePermissionPolicy({
        request: {
          ...request,
          resource: { ...request.resource, attachmentManifestDigest: 'b'.repeat(64) },
        },
        policy,
        now: NOW,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'parent_ceiling' });
  });

  it.each(['credential', 'signing-key', 'update-key'] as const)(
    'denies Workspace-contained %s resources under Full',
    (classification) => {
      expect(
        evaluatePermissionPolicy({
          request: {
            ...workspaceWriteRequest,
            resource: { ...workspaceWriteRequest.resource, classification },
          },
          policy: { ...basePolicy(), ...expandAccessPreset('full') },
          now: NOW,
        }),
      ).toMatchObject({ decision: 'deny', reason: 'immutable_protected_resource' });
    },
  );
});

describe('session grants, expiry, and revocation', () => {
  it('accepts only an exact, unexpired grant for the same subject and policy epoch', () => {
    const grant = createSessionGrant({
      id: 'grant-1',
      subjectId: 'leader',
      capability: 'workspace.write',
      resourceSet: { kind: 'path-exact', canonicalPath: '/workspace/src/app.ts' },
      operations: ['write'],
      scope: 'task',
      expiresAt: '2026-07-22T12:05:00.000Z',
      policyEpoch: 4,
      providerEgress: ['none'],
      sandboxProfiles: ['workspace-write'],
    });
    const policy = { ...basePolicy(), rememberedGrants: [grant] };

    expect(
      evaluatePermissionPolicy({ request: workspaceWriteRequest, policy, now: NOW }),
    ).toMatchObject({ decision: 'allow', reason: 'remembered_grant' });
    expect(
      evaluatePermissionPolicy({
        request: { ...workspaceWriteRequest, subjectId: 'child-worker' },
        policy,
        now: NOW,
      }),
    ).toMatchObject({ decision: 'approval_required' });
    expect(
      evaluatePermissionPolicy({
        request: workspaceWriteRequest,
        policy,
        now: '2026-07-22T12:05:00.001Z',
      }),
    ).toMatchObject({ decision: 'approval_required' });
    expect(
      evaluatePermissionPolicy({
        request: workspaceWriteRequest,
        policy: { ...policy, policyEpoch: 5 },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'approval_required' });
  });

  it('does not let a remembered grant widen provider egress or sandbox authority', () => {
    const grant = createSessionGrant({
      id: 'bounded-grant',
      subjectId: 'leader',
      capability: 'workspace.write',
      resourceSet: { kind: 'path-exact', canonicalPath: '/workspace/src/app.ts' },
      operations: ['write'],
      scope: 'task',
      expiresAt: '2026-07-22T12:05:00.000Z',
      policyEpoch: 4,
      providerEgress: ['none'],
      sandboxProfiles: ['workspace-write'],
    });
    expect(
      evaluatePermissionPolicy({
        request: { ...workspaceWriteRequest, sandboxProfile: 'full' },
        policy: {
          ...basePolicy(),
          sandbox: { feasible: true, profile: 'full' },
          parentCeiling: {
            ...permissiveCeiling,
            entries: permissiveCeiling.entries.map((entry) => ({
              ...entry,
              sandboxProfiles: ['read-only', 'workspace-write', 'full'],
            })),
          },
          modeCeiling: {
            ...permissiveCeiling,
            entries: permissiveCeiling.entries.map((entry) => ({
              ...entry,
              sandboxProfiles: ['read-only', 'workspace-write', 'full'],
            })),
          },
          rememberedGrants: [grant],
        },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'approval_required' });
  });

  it('limits a remembered permit to the grant expiry and ignores unconsumed once grants', () => {
    const taskGrant = createSessionGrant({
      id: 'short-grant',
      subjectId: 'leader',
      capability: 'workspace.write',
      resourceSet: { kind: 'workspace', workspaceId: 'workspace-1' },
      operations: ['write'],
      scope: 'task',
      expiresAt: '2026-07-22T12:01:00.000Z',
      policyEpoch: 4,
      providerEgress: ['none'],
      sandboxProfiles: ['workspace-write'],
    });
    const onceGrant = createSessionGrant({ ...taskGrant, id: 'once-grant', scope: 'once' });

    const allowed = evaluatePermissionPolicy({
      request: workspaceWriteRequest,
      policy: { ...basePolicy(), rememberedGrants: [taskGrant] },
      now: NOW,
    });
    const onceResult = evaluatePermissionPolicy({
      request: workspaceWriteRequest,
      policy: { ...basePolicy(), rememberedGrants: [onceGrant] },
      now: NOW,
    });

    expect(allowed.permit?.expiresAt).toBe(taskGrant.expiresAt);
    expect(onceResult).toMatchObject({ decision: 'approval_required' });
  });

  it('never treats a shell grant without the exact execution digest as remembered authority', () => {
    const shellRequest = {
      ...workspaceWriteRequest,
      capability: 'shell.execute',
      operation: 'execute',
      executionSpecDigest: 'd'.repeat(64),
    } as const;
    const grant = createSessionGrant({
      id: 'shell-grant',
      subjectId: 'leader',
      capability: 'shell.execute',
      resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace' },
      operations: ['execute'],
      scope: 'task',
      expiresAt: '2026-07-22T13:00:00.000Z',
      policyEpoch: 4,
      executionSpecDigest: 'e'.repeat(64),
      providerEgress: ['none'],
      sandboxProfiles: ['workspace-write'],
    });

    expect(
      evaluatePermissionPolicy({
        request: shellRequest,
        policy: { ...basePolicy(), rememberedGrants: [grant] },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'approval_required' });
  });

  it('revokes matching grants, advances policyEpoch, and stops affected child/background work', () => {
    const matchingGrant = createSessionGrant({
      id: 'grant-write',
      subjectId: 'leader',
      capability: 'workspace.write',
      resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace' },
      operations: ['write'],
      scope: 'task',
      expiresAt: '2026-07-22T13:00:00.000Z',
      policyEpoch: 7,
      providerEgress: ['none'],
      sandboxProfiles: ['workspace-write'],
    });
    const unrelatedGrant = createSessionGrant({
      id: 'grant-read',
      subjectId: 'leader',
      capability: 'workspace.read',
      resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace' },
      operations: ['read'],
      scope: 'task',
      expiresAt: '2026-07-22T13:00:00.000Z',
      policyEpoch: 7,
      providerEgress: ['none'],
      sandboxProfiles: ['read-only', 'workspace-write'],
    });

    const result = revokeCapability({
      state: {
        policyEpoch: 7,
        grants: [matchingGrant, unrelatedGrant],
        activities: [
          { id: 'child-1', kind: 'child', requiredCapabilities: ['workspace.write'] },
          { id: 'background-1', kind: 'background', requiredCapabilities: ['workspace.write'] },
          { id: 'outbox-1', kind: 'outbox', requiredCapabilities: ['workspace.write'] },
          { id: 'background-read', kind: 'background', requiredCapabilities: ['workspace.read'] },
        ],
      },
      selector: { capability: 'workspace.write' },
      now: NOW,
    });

    expect(result.policyEpoch).toBe(8);
    expect(result.grants.map((grant: { id: string }) => grant.id)).toEqual(['grant-read']);
    expect(result.stopActivityIds).toEqual(['child-1', 'background-1']);
    expect(result.reevaluateActivityIds).toEqual(['outbox-1']);
  });

  it('a broker uses a spawn-time parent snapshot and never inherits an ambient session grant', () => {
    const broker = new PermissionBroker({
      subjectId: 'leader',
      policy: basePolicy(),
      now: () => NOW,
    });
    const grant = createSessionGrant({
      id: 'ambient-leader-grant',
      subjectId: 'leader',
      capability: 'workspace.write',
      resourceSet: { kind: 'path-prefix', canonicalPath: '/workspace' },
      operations: ['write'],
      scope: 'task',
      expiresAt: '2026-07-22T13:00:00.000Z',
      policyEpoch: 4,
      providerEgress: ['none'],
      sandboxProfiles: ['workspace-write'],
    });
    broker.rememberGrant(grant);
    const child = broker.spawnChild({
      subjectId: 'child-worker',
      parentSubjectId: 'leader',
      parentCeiling: permissiveCeiling,
      policyEpoch: 4,
    });

    expect(child.evaluate({ ...workspaceWriteRequest, subjectId: 'child-worker' })).toMatchObject({
      decision: 'approval_required',
    });
    expect(
      child.evaluate({ ...workspaceWriteRequest, subjectId: 'different-worker' }),
    ).toMatchObject({ decision: 'deny', reason: 'subject_mismatch' });
  });

  it('rejects a child ceiling that exceeds its parent snapshot', () => {
    const broker = new PermissionBroker({
      subjectId: 'leader',
      policy: basePolicy(),
      now: () => NOW,
    });
    const escalated = {
      ...permissiveCeiling,
      entries: [
        ...permissiveCeiling.entries,
        {
          capability: 'filesystem.external.write',
          resourceSet: { kind: 'all' },
          operations: ['write'],
          expiresAt: '2026-07-22T13:00:00.000Z',
          providerEgress: ['none'],
          sandboxProfiles: ['full'],
        },
      ],
    } as const;

    expect(() =>
      broker.spawnChild({
        subjectId: 'child-worker',
        parentSubjectId: 'leader',
        parentCeiling: escalated,
        policyEpoch: 4,
      }),
    ).toThrow('Child ceiling exceeds parent ceiling');
  });

  it('rejects stale and future child policy epochs', () => {
    const broker = new PermissionBroker({
      subjectId: 'leader',
      policy: basePolicy(),
      now: () => NOW,
    });
    for (const policyEpoch of [3, 5])
      expect(() =>
        broker.spawnChild({
          subjectId: 'child-worker',
          parentSubjectId: 'leader',
          parentCeiling: permissiveCeiling,
          policyEpoch,
        }),
      ).toThrow('Child policy epoch must match');
  });

  it('keeps broker and child snapshots immutable after caller mutation', () => {
    const mutablePolicy = structuredClone(basePolicy()) as ReturnType<typeof basePolicy> & {
      allowRules: PermissionRule[];
    };
    const broker = new PermissionBroker({
      subjectId: 'leader',
      policy: mutablePolicy,
      now: () => NOW,
    });
    mutablePolicy.allowRules.push({
      capability: 'workspace.write',
      resourceSet: { kind: 'all' },
      operations: ['write'],
    });
    expect(broker.evaluate(workspaceWriteRequest)).toMatchObject({
      decision: 'approval_required',
    });

    const childCeiling = structuredClone({
      ...permissiveCeiling,
      entries: [permissiveCeiling.entries[0]],
    }) as CapabilityCeiling & { entries: CapabilityCeiling['entries'][number][] };
    const child = broker.spawnChild({
      subjectId: 'child-worker',
      parentSubjectId: 'leader',
      parentCeiling: childCeiling,
      policyEpoch: 4,
    });
    childCeiling.entries.push(structuredClone(permissiveCeiling.entries[1]));

    expect(child.evaluate({ ...workspaceWriteRequest, subjectId: 'child-worker' })).toMatchObject({
      decision: 'deny',
      reason: 'parent_ceiling',
    });
  });
});

/**
 * Adding to a Project's memory and creating a Skill package are asked about on every call, whatever
 * the preset, and nothing but a deny decides them before the person does (Issue #546).
 */
describe('per-call human approval capabilities', () => {
  const memoryRequest = {
    taskId: 'task-1',
    subjectId: 'tool:builtin/auxiliary/project-memory-remember@1',
    capability: 'project.memory.write',
    resource: { kind: 'external', target: 'project-memory:project-1' },
    operation: 'write',
    providerEgress: 'none',
    sandboxProfile: 'read-only',
    executionSpecDigest: EXECUTION_DIGEST,
    reviewerInputDigest: REVIEWER_INPUT_DIGEST,
    risk: 'medium',
  } as PermissionRequest;
  const otherSkillRequest = {
    ...memoryRequest,
    subjectId: 'tool:other:auxiliary:skill-install@1',
    capability: 'skill.draft.write',
    resource: { kind: 'external', target: 'skill-install:task-1' },
  } as PermissionRequest;
  const ceilingFor = (request: PermissionRequest) => ({
    entries: [
      {
        capability: request.capability,
        resourceSet: {
          kind: 'external-exact' as const,
          target: (request.resource as { target: string }).target,
        },
        operations: [request.operation],
        expiresAt: '2026-07-22T13:00:00.000Z',
        providerEgress: ['none' as const],
        sandboxProfiles: ['read-only' as const],
      },
    ],
    maxWorkerDepth: 0,
    maxConcurrentWorkers: 0,
  });
  const policyFor = (request: PermissionRequest, preset: AccessPreset) => {
    const expanded = expandAccessPreset(preset);
    return {
      ...basePolicy(),
      parentCeiling: ceilingFor(request),
      modeCeiling: ceilingFor(request),
      sandbox: { feasible: true, profile: 'read-only' as const },
      ...expanded,
    };
  };
  it.each(['ask', 'auto'] as const)(
    'allows only a task-bound managed install after denies under %s',
    (preset) => {
      const request = { ...otherSkillRequest, subjectId: 'tool:builtin:auxiliary:skill-install@1' };
      const policy = policyFor(request, preset);
      expect(evaluatePermissionPolicy({ request, policy, now: NOW })).toMatchObject({
        decision: 'allow',
        reason: 'requested_skill_install',
        permit: { source: 'narrow_allow' },
      });
      expect(
        evaluatePermissionPolicy({
          request,
          policy: {
            ...policy,
            projectDeny: [
              {
                capability: request.capability,
                resourceSet: { kind: 'all' },
                operations: ['write'],
              },
            ],
          },
          now: NOW,
        }),
      ).toMatchObject({ decision: 'deny' });
      expect(
        evaluatePermissionPolicy({ request: { ...request, taskId: 'task-2' }, policy, now: NOW }),
      ).toMatchObject({ decision: 'deny' });
    },
  );

  const cases = [
    { name: 'Project memory', request: memoryRequest },
    { name: 'Skill package', request: otherSkillRequest },
  ];

  it.each(cases)('asks about every $name call except under Full', ({ request }) => {
    expect(
      evaluatePermissionPolicy({ request, policy: policyFor(request, 'full'), now: NOW }),
    ).toMatchObject({ decision: 'allow', reason: 'preset_full' });
    for (const preset of ['ask', 'auto'] as const)
      expect(
        evaluatePermissionPolicy({ request, policy: policyFor(request, preset), now: NOW }),
      ).toMatchObject({
        decision: 'approval_required',
        reason: 'per_call_human_approval_required',
      });
  });

  it.each(cases)(
    'lets no allow rule, remembered grant, old external.open grant, or reviewer stand in for the person on a $name call',
    ({ request }) => {
      const target = (request.resource as { target: string }).target;
      // Written into the policy directly: createSessionGrant itself refuses a Task-scoped one.
      const grant = {
        id: 'grant-1',
        subjectId: request.subjectId,
        capability: request.capability,
        resourceSet: { kind: 'all' as const },
        operations: ['write' as const],
        scope: 'task' as const,
        expiresAt: '2026-07-22T13:00:00.000Z',
        policyEpoch: 4,
        providerEgress: ['none' as const],
        sandboxProfiles: ['read-only' as const],
      };
      const legacyGrant = {
        ...grant,
        id: 'grant-legacy',
        capability: 'external.open' as const,
        operations: ['open' as const],
      };
      const result = evaluatePermissionPolicy({
        request,
        policy: {
          ...policyFor(request, 'full'),
          rememberedGrants: [grant, legacyGrant],
          allowRules: [
            {
              capability: request.capability,
              resourceSet: { kind: 'external-exact', target },
              operations: ['write'],
              auditReason: 'user_rule',
            },
            {
              capability: 'external.open',
              resourceSet: { kind: 'all' },
              operations: ['open'],
              auditReason: 'preset_full',
            },
          ],
          approvalPolicy: 'auto',
          reviewerDecision: reviewerAllow(request),
        },
        now: NOW,
      });
      expect(result).toMatchObject({
        decision: 'approval_required',
        reason: 'per_call_human_approval_required',
      });
      expect(result.permit).toBeUndefined();
      expect(result.evaluationTrace).not.toContain('remembered-grant');
      expect(result.evaluationTrace).not.toContain('reviewer');
    },
  );

  it.each(cases)('still lets a deny refuse a $name call before anyone is asked', ({ request }) => {
    const deny = {
      capability: request.capability,
      resourceSet: { kind: 'all' as const },
      operations: ['write' as const],
      auditReason: 'capability_revoked',
    };
    expect(
      evaluatePermissionPolicy({
        request,
        policy: { ...policyFor(request, 'full'), projectDeny: [deny] },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'capability_revoked' });
    expect(
      evaluatePermissionPolicy({
        request,
        policy: { ...policyFor(request, 'full'), managedDeny: [deny] },
        now: NOW,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'capability_revoked' });
  });

  it.each([
    {
      name: 'a memory without a Project',
      request: { ...memoryRequest, resource: { kind: 'external', target: 'project-memory:' } },
    },
    {
      name: 'a memory aimed at another resource kind',
      request: { ...memoryRequest, resource: { kind: 'external', target: 'https://example.test' } },
    },
    {
      name: 'a draft for another Task',
      request: {
        ...otherSkillRequest,
        resource: { kind: 'external', target: 'skill-install:task-2' },
      },
    },
    { name: 'an open instead of a write', request: { ...memoryRequest, operation: 'open' } },
  ])('fails closed for $name', ({ request }) => {
    expect(
      evaluatePermissionPolicy({
        request: request as PermissionRequest,
        policy: policyFor(request as PermissionRequest, 'full'),
        now: NOW,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'invalid_request_facts' });
  });

  it.each(['project.memory.write', 'skill.draft.write'] as const)(
    'never writes down a %s grant that could cover a later call',
    (capability) => {
      const grant = {
        id: 'grant-1',
        subjectId: 'tool:synthetic',
        capability,
        resourceSet: { kind: 'external-exact' as const, target: 'skill-install:task-1' },
        operations: ['write' as const],
        expiresAt: '2026-07-22T13:00:00.000Z',
        policyEpoch: 4,
        providerEgress: ['none' as const],
        sandboxProfiles: ['read-only' as const],
      };
      expect(() => createSessionGrant({ ...grant, scope: 'task' })).toThrow(
        'Project memory and Skill package grants must be per call',
      );
      expect(createSessionGrant({ ...grant, scope: 'once' })).toMatchObject({ scope: 'once' });
    },
  );
});

describe('shell segment parsing', () => {
  it('returns every executable segment so a later segment cannot hide behind an allowed prefix', () => {
    const parsed = parseShellSegments(
      'git status; rm -rf build && curl https://example.test | tee result.txt',
    );

    expect(parsed).toEqual({
      ok: true,
      autoAllowEligible: false,
      segments: [
        { executable: 'git', argv: ['status'] },
        { executable: 'rm', argv: ['-rf', 'build'] },
        { executable: 'curl', argv: ['https://example.test'] },
        { executable: 'tee', argv: ['result.txt'] },
      ],
    });
  });

  it.each(['echo $(cat /etc/passwd)', 'echo `cat /etc/passwd`', 'echo "unterminated'])(
    'never treats an unsafe or unparseable command as an automatically allowed prefix: %s',
    (command) => {
      const parsed = parseShellSegments(command);

      expect(parsed).toMatchObject({ ok: false, autoAllowEligible: false });
    },
  );

  it('fails closed on redirection because the parser is not the execution boundary', () => {
    expect(parseShellSegments('echo secret > output.txt')).toMatchObject({
      ok: false,
      autoAllowEligible: false,
    });
  });

  it('separates newline-delimited commands and never marks shell text auto-allowable', () => {
    expect(parseShellSegments('git status\nrm -rf build')).toEqual({
      ok: true,
      autoAllowEligible: false,
      segments: [
        { executable: 'git', argv: ['status'] },
        { executable: 'rm', argv: ['-rf', 'build'] },
      ],
    });
  });

  it.each(['echo $HOME', 'echo *.txt', 'echo ~/secret', 'echo {a,b}'])(
    'fails closed for dynamic shell expansion: %s',
    (command) => {
      expect(parseShellSegments(command)).toMatchObject({
        ok: false,
        autoAllowEligible: false,
      });
    },
  );

  it('aggregates every segment and makes any later deny terminal', () => {
    const result = evaluateShellSegments('git status; rm -rf build', (_segment, index) => ({
      decision: index === 0 ? 'allow' : 'deny',
      reason: index === 0 ? 'allowed' : 'dangerous_later_segment',
      policyEpoch: 4,
      evaluationTrace: [],
    }));

    expect(result).toMatchObject({
      ok: true,
      decision: 'deny',
      reason: 'dangerous_later_segment',
      evaluations: [{ decision: 'allow' }, { decision: 'deny' }],
    });
  });
});
