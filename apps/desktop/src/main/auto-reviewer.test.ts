import { describe, expect, it, vi } from 'vitest';
import {
  AutoReviewer,
  autoReviewerInputDigest,
  type AutoReviewerInput,
  type AutoReviewerModel,
  type CommandReviewCase,
  type SelectedReviewModel,
} from './auto-reviewer';
import {
  COMMAND_REVIEW_TEMPLATE_VERSION,
  REVIEWER_HUMAN_APPROVABLE_DENY_REASONS,
  type PermissionRequest,
  type ToolKind,
  type ToolRisk,
  type ToolSideEffect,
} from '@sprint-coder/domain';

const requestBase: Omit<PermissionRequest, 'reviewerInputDigest'> = {
  taskId: 'task-1',
  subjectId: 'leader',
  capability: 'workspace.read',
  resource: {
    kind: 'workspace-path',
    workspaceId: 'workspace-1',
    canonicalPath: '/workspace/readme.md',
    identityDigest: 'a'.repeat(64),
    classification: 'workspace',
  },
  operation: 'read',
  providerEgress: 'none',
  sandboxProfile: 'read-only',
  executionSpecDigest: 'b'.repeat(64),
  risk: 'low',
};
const lowTool = { kind: 'fileRead', sideEffect: 'read', risk: 'low' } as const;
const request: PermissionRequest = {
  ...requestBase,
  reviewerInputDigest: autoReviewerInputDigest({
    request: requestBase,
    tool: lowTool,
    policyEpoch: 3,
  }),
};
const reviewBinding = { turnId: 'turn-1', callId: 'call-1' } as const;

describe('AutoReviewer', () => {
  it.each(['ALLOW_ONCE', 'ASK', null] as const)(
    'reviews ordinary external reads with classification-only facts (%s)',
    async (answer) => {
      const external = {
        ...requestBase,
        capability: 'filesystem.external.read' as const,
        resource: {
          kind: 'external-path' as const,
          canonicalPath: '/outside/notes.txt',
          identityDigest: 'e'.repeat(64),
          classification: 'external' as const,
        },
      };
      const generate = vi.fn(async (_facts: string) => answer);
      const result = await AutoReviewer.createProduction(() => ({
        name: 'review-model',
        generate,
      })).review({
        reviewRequestId: 'external',
        ...reviewBinding,
        policyEpoch: 3,
        tool: lowTool,
        request: {
          ...external,
          reviewerInputDigest: autoReviewerInputDigest({
            request: external,
            tool: lowTool,
            policyEpoch: 3,
          }),
        },
      });
      expect(result.decision).toBe(
        answer === 'ALLOW_ONCE' ? 'allow_once' : answer === 'ASK' ? 'deny' : 'model_failure',
      );
      expect(generate).toHaveBeenCalledOnce();
      const facts = JSON.parse(generate.mock.calls[0]![0]!);
      expect(facts).toMatchObject({
        capability: 'filesystem.external.read',
        operation: 'read',
        resource: 'external',
        risk: 'low',
        tool: lowTool,
      });
      expect(JSON.stringify(facts)).not.toContain('/outside');
    },
  );

  it.each([
    ['filesystem.external.write', 'external', 'write'],
    ['filesystem.external.read', 'credential', 'read'],
    ['filesystem.external.read', 'app-private', 'read'],
    ['filesystem.external.read', 'os-protected', 'read'],
    ['filesystem.external.read', 'signing-key', 'read'],
    ['filesystem.external.read', 'update-key', 'read'],
    ['filesystem.external.read', 'unclassified', 'read'],
  ] as const)(
    'refuses unsupported external requests before invoking a model: %s %s',
    async (capability, classification, operation) => {
      const external = {
        ...requestBase,
        capability,
        operation,
        resource: {
          kind: 'external-path' as const,
          canonicalPath: '/outside/notes.txt',
          identityDigest: 'e'.repeat(64),
          classification,
        },
      };
      const generate = vi.fn(async () => 'ALLOW_ONCE');
      await expect(
        AutoReviewer.createProduction(() => ({ name: 'review-model', generate })).review({
          reviewRequestId: 'external-denied',
          ...reviewBinding,
          policyEpoch: 3,
          tool: lowTool,
          request: {
            ...external,
            reviewerInputDigest: autoReviewerInputDigest({
              request: external,
              tool: lowTool,
              policyEpoch: 3,
            }),
          },
        }),
      ).resolves.toMatchObject({ decision: 'deny', reason: 'unsupported_operation' });
      expect(generate).not.toHaveBeenCalled();
    },
  );

  it('aborts the selected model, discards a late reply, and never caches a canceled decision', async () => {
    const stop = new AbortController();
    let finish!: (value: string) => void;
    const generate = vi.fn(
      (_facts: string, _signal: AbortSignal): Promise<string> =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const reviewer = AutoReviewer.createProduction(() => ({ name: 'selected', generate }));
    const call = {
      reviewRequestId: 'canceled-read',
      ...reviewBinding,
      request,
      tool: lowTool,
      policyEpoch: 3,
    };
    const pending = reviewer.review(call, stop.signal);
    stop.abort(new Error('Stopped'));
    expect(generate.mock.calls[0]![1].aborted).toBe(true);
    await expect(pending).rejects.toThrow('Stopped');
    finish('ALLOW_ONCE');
    generate.mockResolvedValueOnce('ASK');
    await expect(reviewer.review(call)).resolves.toMatchObject({ decision: 'deny' });
  });
  it.each([
    ['ALLOW_ONCE', 'allow_once'],
    ['ASK', 'deny'],
    ['ALLOW_ONCE plus prose', 'schema_failure'],
    [null, 'model_failure'],
  ] as const)(
    'validates the selected model verdict %j and reveals only classification facts',
    async (output, outcome) => {
      const generate = vi.fn(async (_facts: string) => output);
      const reviewer = AutoReviewer.createProduction(() => ({ name: 'selected-model', generate }));
      const decision = await reviewer.review({
        reviewRequestId: 'review-live',
        ...reviewBinding,
        request,
        tool: lowTool,
        policyEpoch: 3,
      });
      expect(decision).toMatchObject({ decision: outcome, model: 'selected-model' });
      expect(JSON.parse(generate.mock.calls[0]![0])).toEqual({
        capability: 'workspace.read',
        operation: 'read',
        resource: 'workspace',
        providerEgress: 'none',
        sandboxProfile: 'read-only',
        risk: 'low',
        tool: lowTool,
      });
    },
  );

  it('passes only immutable policy/risk facts and returns a Main-bound allow-once decision', async () => {
    let captured: AutoReviewerInput | undefined;
    const model: AutoReviewerModel = async (input) => {
      captured = input;
      return { schemaVersion: 1, decision: 'allow_once', reasonCode: 'safe_read_only' };
    };
    const reviewer = AutoReviewer.createForTesting({ model, timeoutMs: 100 });
    const decision = await reviewer.review({
      reviewRequestId: 'review-1',
      ...reviewBinding,
      request,
      tool: lowTool,
      policyEpoch: 3,
    });

    expect(captured).toMatchObject({
      schemaVersion: 1,
      capability: 'workspace.read',
      operation: 'read',
      policyEpoch: 3,
      risk: 'low',
    });
    expect(Object.isFrozen(captured)).toBe(true);
    expect(JSON.stringify(captured)).not.toContain('/workspace/readme.md');
    expect(JSON.stringify(captured)).not.toContain('transcript');
    expect(decision).toMatchObject({
      decision: 'allow_once',
      reason: 'safe_read_only',
      policyEpoch: 3,
      inputDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      decisionNonce: expect.any(String),
    });
  });

  it('denies high risk without invoking the model', async () => {
    const model = vi.fn<AutoReviewerModel>();
    const reviewer = AutoReviewer.createForTesting({ model, timeoutMs: 100 });
    await expect(
      reviewer.review({
        reviewRequestId: 'review-high',
        ...reviewBinding,
        request: {
          ...request,
          risk: 'high',
          reviewerInputDigest: autoReviewerInputDigest({
            request: { ...requestBase, risk: 'high' },
            tool: { kind: 'shell', sideEffect: 'process', risk: 'high' },
            policyEpoch: 3,
          }),
        },
        tool: { kind: 'shell', sideEffect: 'process', risk: 'high' },
        policyEpoch: 3,
      }),
    ).resolves.toMatchObject({ decision: 'deny', reason: 'high_risk' });
    expect(model).not.toHaveBeenCalled();
  });

  describe('a command outside the sandbox', () => {
    const tool = { kind: 'shell', sideEffect: 'process', risk: 'high' } as const;
    const commandBase = { ...requestBase, risk: 'high' } as const;
    const reviewCommand = (
      generate: SelectedReviewModel['generate'],
      review: CommandReviewCase['review'] = async (ask) => {
        const raw = await ask('instructions', 'facts');
        return raw === 'bad' ? null : { allow: raw === 'yes', reason: `command_${raw}` };
      },
      timeoutMs = 100,
      signal?: AbortSignal,
    ) =>
      AutoReviewer.createForTesting({
        timeoutMs,
        selectModel: () => ({ name: 'provider/model', generate }),
      }).review(
        {
          reviewRequestId: 'review-command',
          ...reviewBinding,
          request: {
            ...commandBase,
            reviewerInputDigest: autoReviewerInputDigest({
              request: commandBase,
              tool,
              policyEpoch: 3,
              commandReviewDigest: 'd',
            }),
          },
          tool,
          policyEpoch: 3,
          command: { digest: 'd', review },
        },
        signal,
      );
    /** Two questions at once, as for a command that needs a request. */
    const both: CommandReviewCase['review'] = async (ask) => {
      const request = ask('request', 'words');
      request.catch(() => undefined);
      const raw = await ask('instructions', 'facts');
      if (raw === 'early') return { allow: false, reason: 'command_early' };
      return { allow: (await request) === 'yes', reason: 'command_both' };
    };

    it('is judged although its risk is high, under its own version', async () => {
      const generate = vi.fn(async () => 'yes');
      await expect(reviewCommand(generate)).resolves.toMatchObject({
        decision: 'allow_once',
        reason: 'command_yes',
        model: 'provider/model',
        templateVersion: COMMAND_REVIEW_TEMPLATE_VERSION,
      });
      expect(generate).toHaveBeenCalledExactlyOnceWith(
        'facts',
        expect.any(AbortSignal),
        'instructions',
      );
      await expect(reviewCommand(async () => 'no')).resolves.toMatchObject({
        decision: 'deny',
        reason: 'command_no',
      });
      await expect(reviewCommand(async () => 'bad')).resolves.toMatchObject({
        decision: 'schema_failure',
      });
    });

    it('tries once more only after a quick failure', async () => {
      const quick = vi.fn(async () => null as string | null).mockResolvedValueOnce(null);
      quick.mockResolvedValueOnce('yes');
      await expect(reviewCommand(quick)).resolves.toMatchObject({ decision: 'allow_once' });
      expect(quick).toHaveBeenCalledTimes(2);
      // A stop ends the moment waited before that.
      const stop = new AbortController();
      const busy = vi.fn(async () => {
        setTimeout(() => stop.abort(new Error('Stop')), 5);
        return null;
      });
      await expect(reviewCommand(busy, undefined, 4_000, stop.signal)).rejects.toThrow('Stop');
      expect(busy).toHaveBeenCalledOnce();
      const failing = vi.fn(async () => Promise.reject(new Error('provider failed')));
      await expect(reviewCommand(failing)).resolves.toMatchObject({ decision: 'model_failure' });
      expect(failing).toHaveBeenCalledTimes(2);
      const slow = vi.fn(() => new Promise<null>((resolve) => setTimeout(() => resolve(null), 60)));
      await expect(reviewCommand(slow)).resolves.toMatchObject({ decision: 'model_failure' });
      expect(slow).toHaveBeenCalledOnce();
      const never = vi.fn(() => new Promise<null>(() => {}));
      await expect(reviewCommand(never, undefined, 20)).resolves.toMatchObject({
        decision: 'timeout',
      });
      expect(never).toHaveBeenCalledOnce();
    });

    it('asks no model for a reason already settled', async () => {
      const generate = vi.fn(async () => 'yes');
      await expect(
        reviewCommand(generate, async () => ({ allow: false, reason: 'command_review_stopped' })),
      ).resolves.toMatchObject({ decision: 'deny', reason: 'command_review_stopped' });
      expect(generate).not.toHaveBeenCalled();
    });

    it('asks two questions at once, and all of them within the same time', async () => {
      const waiting: ((raw: string) => void)[] = [];
      const together = () =>
        new Promise<string>((resolve) => {
          if (waiting.push(resolve) === 2) for (const go of waiting) go('yes');
        });
      await expect(reviewCommand(together, both)).resolves.toMatchObject({
        decision: 'allow_once',
      });
      // One after the other they still end at twice the time of one.
      const never = vi.fn(() => new Promise<null>(() => {}));
      const chain: CommandReviewCase['review'] = async (ask) => {
        for (let i = 0; i < 9; i++) await ask('instructions', 'facts').catch(() => undefined);
        await ask('instructions', 'facts');
        return { allow: true, reason: 'command_yes' };
      };
      await expect(reviewCommand(never, chain, 40)).resolves.toMatchObject({ decision: 'timeout' });
      expect(never.mock.calls.length).toBeLessThan(12);
    });

    it.each([
      ['no answer', () => Promise.resolve(null), 'model_failure'],
      ['no answer in time', () => new Promise<null>(() => {}), 'timeout'],
    ] as const)(
      'allows nothing with %s to the second question',
      async (_what, second, decision) => {
        await expect(
          reviewCommand(
            async (_text, _signal, prompt): Promise<string | null> =>
              prompt === 'request' ? second() : 'yes',
            both,
          ),
        ).resolves.toMatchObject({ decision });
      },
    );

    it('stops the question that is no longer needed, and both when the user stops', async () => {
      const open: AbortSignal[] = [];
      const waits =
        (first: Promise<string>): SelectedReviewModel['generate'] =>
        (_text, signal, prompt) => {
          open.push(signal);
          return prompt === 'request' ? new Promise<null>(() => {}) : first;
        };
      await expect(
        reviewCommand(waits(Promise.resolve('early')), both, 10_000),
      ).resolves.toMatchObject({ reason: 'command_early' });
      expect(open.map(({ aborted }) => aborted)).toEqual([true, true]);
      open.length = 0;
      const stop = new AbortController();
      const pending = reviewCommand(waits(new Promise(() => {})), both, 10_000, stop.signal);
      const outcome = expect(pending).rejects.toThrow('Stop');
      await vi.waitFor(() => expect(open).toHaveLength(2));
      stop.abort(new Error('Stop'));
      await outcome;
      expect(open.map(({ aborted }) => aborted)).toEqual([true, true]);
    });
  });

  it.each([
    ['schema failure', async () => ({ schemaVersion: 1, decision: 'allow_task' })],
    ['model failure', async () => Promise.reject(new Error('provider failed'))],
  ])('fails closed on %s', async (_label, model) => {
    const reviewer = AutoReviewer.createForTesting({
      model: model as AutoReviewerModel,
      timeoutMs: 100,
    });
    await expect(
      reviewer.review({
        reviewRequestId: `review-${_label}`,
        ...reviewBinding,
        request,
        tool: lowTool,
        policyEpoch: 3,
      }),
    ).resolves.toMatchObject({ decision: expect.stringMatching(/schema_failure|model_failure/) });
  });

  it('fails closed on timeout and never changes the decision after the late model response', async () => {
    const reviewer = AutoReviewer.createForTesting({
      model: () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                schemaVersion: 1,
                decision: 'allow_once',
                reasonCode: 'late_allow',
              }),
            50,
          ),
        ),
      timeoutMs: 5,
    });
    const first = await reviewer.review({
      reviewRequestId: 'review-timeout',
      ...reviewBinding,
      request,
      tool: lowTool,
      policyEpoch: 3,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const replay = await reviewer.review({
      reviewRequestId: 'review-timeout',
      ...reviewBinding,
      request,
      tool: lowTool,
      policyEpoch: 3,
    });
    expect(first).toMatchObject({ decision: 'timeout' });
    expect(replay).toEqual(first);
  });

  it('denies a review request ID replay with different immutable facts', async () => {
    const reviewer = AutoReviewer.createForTesting({
      model: async () => ({
        schemaVersion: 1,
        decision: 'allow_once',
        reasonCode: 'safe_read_only',
      }),
      timeoutMs: 100,
    });
    await reviewer.review({
      reviewRequestId: 'review-conflict',
      ...reviewBinding,
      request,
      tool: lowTool,
      policyEpoch: 3,
    });
    await expect(
      reviewer.review({
        reviewRequestId: 'review-conflict',
        ...reviewBinding,
        request: { ...request, executionSpecDigest: 'd'.repeat(64) },
        tool: lowTool,
        policyEpoch: 3,
      }),
    ).resolves.toMatchObject({ decision: 'deny', reason: 'review_request_conflict' });
  });

  // Issue #825: what the production reviewer refuses on the request's own facts is a question for
  // the person, so each such reason must be one the policy engine hands to an approval card.
  it.each([
    ['a high-risk command', { sandboxProfile: 'full', risk: 'high' }, 'shell', 'process', 'high'],
    ['an unsandboxed command', { sandboxProfile: 'full' }, 'shell', 'process', 'medium'],
    ['a networked tool', {}, 'network', 'network', 'medium'],
    ['a non-read operation', { operation: 'fetch' }, 'network', 'read', 'low'],
    ['provider egress', { providerEgress: 'trusted-remote' }, 'fileRead', 'read', 'low'],
  ] as const)(
    'refuses %s only for a reason a person may still allow',
    async (label, facts, kind, sideEffect, risk) => {
      const reviewed: Omit<PermissionRequest, 'reviewerInputDigest'> = { ...requestBase, ...facts };
      const tool: { kind: ToolKind; sideEffect: ToolSideEffect; risk: ToolRisk } = {
        kind,
        sideEffect,
        risk,
      };
      const decision = await AutoReviewer.createProduction().review({
        reviewRequestId: `review-825-${label}`,
        ...reviewBinding,
        request: {
          ...reviewed,
          reviewerInputDigest: autoReviewerInputDigest({ request: reviewed, tool, policyEpoch: 3 }),
        },
        tool,
        policyEpoch: 3,
      });
      expect(decision.decision).toBe('deny');
      expect(REVIEWER_HUMAN_APPROVABLE_DENY_REASONS).toContain(
        decision.decision === 'deny' ? decision.reason : undefined,
      );
    },
  );
});
