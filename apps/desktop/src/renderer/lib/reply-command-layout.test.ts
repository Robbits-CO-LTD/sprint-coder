import { describe, expect, it } from 'vitest';
import type { CommandCardState } from '../store/appStore';
import { layoutReplyWithCommands } from './reply-command-layout';

function card(id: string, replyOffset?: number): CommandCardState {
  return {
    command: {
      id,
      taskId: 'task-1',
      turnId: 'turn-1',
      callId: `call-${id}`,
      specDigest: 'a'.repeat(64),
      executable: 'npm',
      argv: ['test'],
      cwd: '/ws',
      envDelta: {},
      purpose: 'run tests',
      risk: 'low',
      state: 'exited',
      pid: null,
      exitCode: 0,
      signal: null,
      outputBytes: 0,
      truncated: false,
      createdAt: '2026-12-14T00:00:00.000Z',
      startedAt: null,
      finishedAt: null,
      ...(replyOffset === undefined ? {} : { replyOffset }),
    },
    tail: { lines: [], lastOutputSeq: 0 },
  };
}

const order = (pieces: ReturnType<typeof layoutReplyWithCommands>) =>
  pieces?.map((piece) => (piece.kind === 'text' ? piece.text : `[${piece.card.command.id}]`));

describe('layoutReplyWithCommands (issue #1627)', () => {
  const explain1 = 'まずテストを確認します。';
  const explain2 = '\n\n次にビルドを確認します。';
  const answer = '\n\nどちらも成功しました。';
  const text = `${explain1}${explain2}${answer}`;

  it('puts each command after the explanation written before it', () => {
    const pieces = layoutReplyWithCommands(text, [
      card('cmd-1', explain1.length),
      card('cmd-2', explain1.length + explain2.length),
    ]);
    expect(order(pieces)).toEqual([
      'まずテストを確認します。',
      '[cmd-1]',
      '次にビルドを確認します。',
      '[cmd-2]',
      'どちらも成功しました。',
    ]);
  });

  it('lays out a streaming reply the same way once the text grows', () => {
    const cards = [
      card('cmd-1', explain1.length),
      card('cmd-2', explain1.length + explain2.length),
    ];
    // Live, before the final answer arrived.
    expect(order(layoutReplyWithCommands(`${explain1}${explain2}`, cards))).toEqual([
      'まずテストを確認します。',
      '[cmd-1]',
      '次にビルドを確認します。',
      '[cmd-2]',
    ]);
  });

  it('keeps cards inside the work part of a split reply', () => {
    const work = `${explain1}${explain2}`;
    const pieces = layoutReplyWithCommands(
      `${work}\n\nどちらも成功しました。`,
      [card('cmd-1', explain1.length), card('cmd-2', work.length + 2)],
      work.length,
    );
    expect(order(pieces)).toEqual([
      'まずテストを確認します。',
      '[cmd-1]',
      '次にビルドを確認します。',
      '[cmd-2]',
      'どちらも成功しました。',
    ]);
  });

  it('keeps the start order of cards at one point, and cards before any text first', () => {
    expect(order(layoutReplyWithCommands('結果です。', [card('b', 0), card('a', 0)]))).toEqual([
      '[b]',
      '[a]',
      '結果です。',
    ]);
  });

  it('falls back when nothing is positioned or a position lies past the text', () => {
    expect(layoutReplyWithCommands(text, [card('old')])).toBeNull();
    expect(layoutReplyWithCommands('短い', [card('cmd', 100)])).toBeNull();
  });
});
