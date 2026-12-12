import { turnEventSchema } from '@sprint-coder/contracts';
import { describe, expect, it } from 'vitest';
import { MESSAGE_DELTA_MAX_LENGTH, splitProviderOutputDelta } from './provider-output-delta';

describe('splitProviderOutputDelta', () => {
  it('drops empty fragments', () => {
    expect(splitProviderOutputDelta('')).toEqual([]);
  });

  it('keeps a short fragment whole', () => {
    expect(splitProviderOutputDelta('hello')).toEqual(['hello']);
  });

  it('splits an oversized fragment into pieces the Turn event contract accepts', () => {
    const text = 'a'.repeat(MESSAGE_DELTA_MAX_LENGTH * 2 + 5);
    const pieces = splitProviderOutputDelta(text);
    expect(pieces).toHaveLength(3);
    expect(pieces.join('')).toBe(text);
    for (const delta of pieces)
      expect(() =>
        turnEventSchema.parse({
          type: 'message.delta',
          taskId: '00000000-0000-4000-8000-000000000001',
          turnId: '00000000-0000-4000-8000-000000000002',
          messageId: '00000000-0000-4000-8000-000000000003',
          seq: 1,
          delta,
        }),
      ).not.toThrow();
  });

  it('does not split a surrogate pair at the boundary', () => {
    const text = 'a'.repeat(MESSAGE_DELTA_MAX_LENGTH - 1) + '😀tail';
    const pieces = splitProviderOutputDelta(text);
    expect(pieces.join('')).toBe(text);
    expect(pieces[0]).toBe('a'.repeat(MESSAGE_DELTA_MAX_LENGTH - 1));
    expect(pieces[1]).toBe('😀tail');
  });
});
