import { beforeEach, describe, expect, it } from 'vitest';
import { appendReasoning, readReasoning, resetReasoningBuffer } from '../lib/reasoning-buffer';
import { handleTurnEvent, useAppStore } from './appStore';

function accept(taskId: string, turnId: string, seq: number) {
  handleTurnEvent(
    taskId,
    {
      type: 'turn.accepted',
      taskId,
      turnId,
      seq,
      userMessage: {
        id: `message-${turnId}`,
        taskId,
        turnId,
        author: 'user',
        content: 'go',
        attachments: [],
        createdAt: '2026-08-05T00:00:00.000Z',
      },
    },
    (update) => useAppStore.setState((state) => update(state)),
  );
}

describe('reasoning buffer across Tasks (issue #1593)', () => {
  beforeEach(() => resetReasoningBuffer());

  it('keeps the reasoning of another Task when a new turn starts', () => {
    accept('task-a', 'turn-a1', 1);
    appendReasoning('turn-a1', 'thinking in A', false);
    accept('task-b', 'turn-b1', 1);
    expect(readReasoning('turn-a1').text).toBe('thinking in A');
  });

  it('still drops the previous turn of the same Task', () => {
    accept('task-c', 'turn-c1', 1);
    appendReasoning('turn-c1', 'old', false);
    accept('task-c', 'turn-c2', 2);
    expect(readReasoning('turn-c1').text).toBe('');
  });
});
