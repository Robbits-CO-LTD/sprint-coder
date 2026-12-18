import { describe, expect, it } from 'vitest';
import { checkWebAnswerBudget } from './provider-web-budget';

type Budget = Parameters<typeof checkWebAnswerBudget>[0];
const base: Budget = {
  generation: 7,
  context: { runtime: 4096 },
  input: { runtime: 3584 },
  output: { runtime: 512 },
  finalInput: { kind: 'exact', tokens: 3328 + 128 },
  separateReservation: 128,
  enforcedOutput: 512,
};

function check(change: Partial<Budget>) {
  return checkWebAnswerBudget({ ...base, ...change }, 7);
}

describe('checkWebAnswerBudget', () => {
  it.each([
    [3456, 'fits', 'fits'],
    [3457, 'exceeded', 'uncertain-bound'],
    [3455, 'fits', 'fits'],
  ] as const)(
    'checks the final input of %i including template and citations',
    (tokens, exact, bound) => {
      expect(check({ finalInput: { kind: 'exact', tokens } })).toBe(exact);
      expect(check({ finalInput: { kind: 'upper-bound', tokens } })).toBe(bound);
    },
  );

  it('recalculates after reducing a citation without changing the output request', () => {
    const before = { ...base, finalInput: { kind: 'exact', tokens: 3457 } } as const;
    expect(checkWebAnswerBudget(before, 7)).toBe('exceeded');
    expect(check({ ...before, finalInput: base.finalInput })).toBe('fits');
    expect(before.enforcedOutput).toBe(512);
  });

  it.each([
    { input: { runtime: 3455 } },
    { output: { runtime: 511 } },
    { context: { runtime: 8192, connection: 4095, user: 9000 } },
    { input: { runtime: 4000, user: 3455, connection: 3600 } },
    { output: { runtime: 'none', user: 511 } },
    { context: { runtime: 4095, user: 8192 } },
  ] as const)('honors the strictest applicable limit %o', (change) => {
    expect(check(change)).toBe('exceeded');
  });

  it('allows explicitly absent independent caps and a proven zero reservation', () => {
    expect(
      check({ input: { runtime: 'none' }, output: { runtime: 'none' }, separateReservation: 0 }),
    ).toBe('fits');
  });

  it('distinguishes an uncertain input overflow from an independent definite failure', () => {
    const finalInput = { kind: 'upper-bound', tokens: 3456 } as const;
    expect(check({ finalInput, input: { runtime: 3455 } })).toBe('uncertain-bound');
    expect(check({ finalInput, output: { runtime: 511 } })).toBe('exceeded');
    expect(check({ finalInput, context: { runtime: 639 } })).toBe('exceeded');
  });

  it.each([
    { generation: 6 },
    { generation: -1 },
    { context: { runtime: null, user: 4096 } },
    { context: { runtime: 'none', connection: 4096 } },
    { input: { runtime: null, connection: 3584 } },
    { output: { runtime: null, user: 512 } },
    { output: { runtime: 'none', user: null } },
    { input: { runtime: 3584, connection: null } },
    { finalInput: null },
    { separateReservation: null },
    { enforcedOutput: null },
    { enforcedOutput: 0 },
    { separateReservation: -1 },
    { context: { runtime: 0 } },
    { input: { runtime: 1.5 } },
    { output: { runtime: Infinity } },
    { context: { runtime: 4096, user: NaN } },
    { finalInput: { kind: 'exact', tokens: -1 } },
    { finalInput: { kind: 'upper-bound', tokens: Number.MAX_SAFE_INTEGER + 1 } },
  ] as const)('stops on missing, stale or invalid evidence %o', (change) => {
    expect(check(change)).toBe('unknown');
  });

  it('does not round a sum above the safe integer boundary', () => {
    const max = Number.MAX_SAFE_INTEGER;
    const limits = {
      context: { runtime: max },
      input: { runtime: 'none' },
      enforcedOutput: 1,
      separateReservation: 0,
    } as const;
    expect(check({ ...limits, finalInput: { kind: 'exact', tokens: max - 1 } })).toBe('fits');
    expect(check({ ...limits, finalInput: { kind: 'exact', tokens: max } })).toBe('unknown');
  });
});
