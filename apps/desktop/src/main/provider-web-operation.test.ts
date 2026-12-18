import { describe, expect, it } from 'vitest';
import { compareWebOperations, webDispatchMismatch } from './provider-web-operation';

type Current = NonNullable<Parameters<typeof webDispatchMismatch>[1]>;
type Attempt = Current['attempt'];
const owner = { taskId: 't', turnId: 'turn', selectionId: 'selection' };
const binding = {
  callId: 'call',
  approvalId: 'approval',
  settingsGeneration: 2,
  policyEpoch: 3,
  expiresAt: 100,
};
const search = {
  ...binding,
  operation: { ...owner, kind: 'search' },
  target: {
    kind: 'search',
    originalUrl: 'https://SEARCH.invalid/',
    href: 'https://search.invalid/',
    bodyDigest: 'query',
  },
} satisfies Attempt;
const read = {
  ...binding,
  operation: { ...owner, kind: 'read', searchId: 's', candidateId: 'c' },
  target: { kind: 'read', originalUrl: 'https://PAGE.invalid/', href: 'https://page.invalid/' },
} satisfies Attempt;
const answer = {
  ...binding,
  operation: { ...owner, kind: 'answer' },
  target: {
    kind: 'answer',
    connectionId: 'conn',
    modelId: 'm',
    endpoint: 'https://model.invalid/',
    bodyDigest: 'final',
    citationRangesDigest: 'ranges',
  },
} satisfies Attempt;
const evidence = (attempt: Attempt) => ({ attempt, humanOnce: true, consumed: true });
const current = (attempt: Attempt): Current => ({
  attempt,
  now: 99,
  active: true,
  stopped: false,
  withdrawn: false,
  localOnly: false,
  policyAllows: true,
});
const check = (old: Attempt, next: Attempt) => webDispatchMismatch(evidence(old), current(next));

describe('explicit web selection and dispatch binding', () => {
  for (const a of [search, read, answer]) {
    it(a.operation.kind + ' matches an unchanged snapshot before expiry', () => {
      expect(check(a, structuredClone(a))).toBeNull();
    });
    it(a.operation.kind + ' retry is the same selection but cannot reuse the binding', () => {
      const retry = { ...a, callId: 'other' };
      expect(compareWebOperations(a.operation, retry.operation)).toBe('same');
      expect(check(a, retry)).toBe('attempt');
    });
    for (const b of [search, read, answer]) {
      if (a.operation.kind === b.operation.kind) continue;
      it(a.operation.kind + ' cannot substitute ' + b.operation.kind, () => {
        expect(check(a, b)).toBe('operation');
        expect(check(a, { ...a, target: b.target })).toBe('target');
      });
    }
  }
  it.each(['taskId', 'turnId', 'selectionId', 'candidateId', 'searchId'] as const)(
    'distinguishes %s and rejects missing identity',
    (key) => {
      const next = { ...read, operation: { ...read.operation, [key]: 'other' } };
      expect(compareWebOperations(read.operation, next.operation)).toBe('different');
      expect(check(read, next)).toBe('operation');
      const unknown = { ...read, operation: { ...read.operation, [key]: ' ' } };
      expect(compareWebOperations(unknown.operation, unknown.operation)).toBe('unknown');
      expect(check(unknown, unknown)).toBe('operation');
    },
  );
  it('compares a separately selected candidate against its own binding', () => {
    const other = {
      ...read,
      operation: { ...read.operation, candidateId: 'second', selectionId: 'second-selection' },
      callId: 'second-call',
      approvalId: 'second-approval',
    };
    expect(check(read, other)).toBe('operation');
    expect(check(other, structuredClone(other))).toBeNull();
  });
  it('cannot infer a consumed individual decision from task or policy', () => {
    const now = current(search);
    expect(webDispatchMismatch(null, now)).toBe('missing');
    expect(webDispatchMismatch(evidence(search), null)).toBe('missing');
    expect(webDispatchMismatch({ ...evidence(search), humanOnce: false }, now)).toBe('missing');
    expect(webDispatchMismatch({ ...evidence(search), consumed: false }, now)).toBe('missing');
  });
  it.each([
    [{ stopped: true }, 'inactive'],
    [{ withdrawn: true }, 'inactive'],
    [{ active: false }, 'inactive'],
    [{ localOnly: true }, 'restricted'],
    [{ policyAllows: false }, 'restricted'],
    [{ now: 100 }, 'expiry'],
    [{ now: 101 }, 'expiry'],
    [{ now: NaN }, 'expiry'],
  ] as const)('rechecks %j at dispatch', (change, reason) => {
    expect(webDispatchMismatch(evidence(read), { ...current(read), ...change })).toBe(reason);
  });
  it.each([
    [{ approvalId: 'other' }, 'attempt'],
    [{ expiresAt: 101 }, 'expiry'],
    [{ settingsGeneration: 4 }, 'generation'],
    [{ policyEpoch: 5 }, 'generation'],
  ] as const)('rejects changed %j even when payload returns to original', (change, reason) => {
    expect(check(search, { ...search, ...change })).toBe(reason);
  });
  it('rejects missing or invalid evidence even on both sides', () => {
    for (const change of [
      { callId: '' },
      { approvalId: '' },
      { settingsGeneration: -1 },
      { policyEpoch: 1.5 },
      { expiresAt: Infinity },
    ]) {
      const invalid = { ...answer, ...change };
      expect(check(invalid, invalid)).not.toBeNull();
    }
  });
  for (const a of [search, read, answer]) {
    for (const key of Object.keys(a.target).filter((k) => k !== 'kind')) {
      it(a.operation.kind + ' binds ' + key, () => {
        expect(check(a, { ...a, target: { ...a.target, [key]: 'different' } })).toBe('target');
        const invalid = { ...a, target: { ...a.target, [key]: '' } };
        expect(check(invalid, invalid)).toBe('target');
      });
    }
  }
  it('keeps original spelling distinct at the same href', () => {
    expect(
      check(read, { ...read, target: { ...read.target, originalUrl: read.target.href } }),
    ).toBe('target');
  });
});
