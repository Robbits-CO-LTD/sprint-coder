import { describe, expect, it } from 'vitest';
import { goesOnByItself, pendingFollowUp } from './live-stage-view';

describe('a Goal that waits for the Workers', () => {
  it('goes on by itself, so the stage never tells the work as over', () => {
    expect(goesOnByItself('waiting')).toBe(true);
    expect(pendingFollowUp('completed', 'waiting')).toBe('waiting');
    expect(pendingFollowUp('failed', 'waiting')).toBe('waiting');
  });

  it('leaves the stage to the Workers while they are at work', () => {
    expect(pendingFollowUp('running', 'waiting')).toBeNull();
  });
});
