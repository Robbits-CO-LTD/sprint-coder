import { describe, expect, it } from 'vitest';
import {
  appendProjectMemoryCandidate,
  parseProjectMemoryCandidate,
  projectMemoryGuidance,
} from './project-memory-guidance';

describe('Project Memory candidate policy', () => {
  it('saves unrequested notes only in Full access, where no card stops the work', () => {
    expect(projectMemoryGuidance('full')).toContain('自分で記憶してください');
    for (const preset of ['ask', 'auto'] as const) {
      expect(projectMemoryGuidance(preset)).toContain('記憶を頼んだ場合だけ');
      expect(projectMemoryGuidance(preset)).not.toContain('自分で記憶してください');
    }
  });

  it('normalizes a self-contained candidate and rejects secrets or extra fields', () => {
    expect(parseProjectMemoryCandidate({ content: '  Stable decision.  ' })).toBe(
      'Stable decision.',
    );
    expect(() => parseProjectMemoryCandidate({ content: 'token=abcdefghijklmnop' })).toThrow(
      '秘密を含む内容',
    );
    expect(() => parseProjectMemoryCandidate({ content: 'safe', taskId: 'spoofed' })).toThrow();
  });

  it('deduplicates candidates and enforces the per-Turn cap', () => {
    const one = appendProjectMemoryCandidate([], { projectId: 'p', content: 'one' });
    expect(appendProjectMemoryCandidate(one, { projectId: 'p', content: 'one' })).toEqual(one);
    const three = [
      { projectId: 'p', content: 'one' },
      { projectId: 'p', content: 'two' },
      { projectId: 'p', content: 'three' },
    ];
    expect(() => appendProjectMemoryCandidate(three, { projectId: 'p', content: 'four' })).toThrow(
      '3件まで',
    );
  });
});
