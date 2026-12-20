import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { projectPersistentTurn } from '../store/persistent-turn-projection';
import { persistentRunParts } from './persistent-run-parts';

const turn = { taskId: 'A', turnId: 'one', state: 'running', lastSeq: 8 } as const;
const accepted = { taskId: 'A', turnId: 'one', seq: 2 };
const timed = { ...accepted, startedAtMs: 20000, deadlineAtMs: 620000 };

describe('persistent run parts', () => {
  it('renders each clock once and keeps ticking text out of the accessible label', () => {
    const render = (now: number) => {
      const parts = persistentRunParts(projectPersistentTurn(turn, timed, now), '思考中');
      return renderToStaticMarkup(
        <>
          <span>{parts?.label}</span>
          {parts?.clock}
        </>,
      );
    };
    const first = render(80000);
    expect(first.match(/持続モード/g)).toHaveLength(1);
    expect(first.match(/経過/g)).toHaveLength(1);
    expect(first.match(/期限まで残り/g)).toHaveLength(1);
    expect(first).toContain('経過 1m 00s · 期限まで残り 9m 00s');
    expect(first).not.toMatch(/aria-live|role=|<button|run-card/);
    const second = render(81000);
    expect(second).toContain('経過 1m 01s · 期限まで残り 8m 59s');
    for (const html of [first, second]) {
      expect(
        html.replace(/<span class="run-elapsed" aria-hidden="true"[^>]*>[^<]*<\/span>/, ''),
      ).toBe('<span>持続モード · 思考中</span>');
    }
  });

  it('distinguishes an untimed acceptance from an ordinary or switched turn', () => {
    expect(persistentRunParts(projectPersistentTurn(turn, accepted, 80000), '思考中')).toEqual({
      label: '持続モード · 思考中',
      clock: null,
    });
    for (const other of [undefined, { ...timed, taskId: 'B' }, { ...timed, turnId: 'two' }])
      expect(
        persistentRunParts(projectPersistentTurn(turn, other, 80000), '思考中'),
      ).toBeUndefined();
  });

  it('keeps zero elapsed time and does not invent a deadline during approval', () => {
    const display = projectPersistentTurn(
      { ...turn, state: 'waiting_approval' },
      { ...accepted, startedAtMs: 20000 },
      20000,
    );
    const parts = persistentRunParts(display, '承認待ち');
    expect(parts?.label).toBe('持続モード · 承認待ち');
    expect(renderToStaticMarkup(<>{parts?.clock}</>)).toMatch(/>経過 0s<\/span>$/);
  });

  it.each([
    [619999, '1s'],
    [620000, '0s'],
    [620001, '0s'],
  ] as const)('keeps Stop pending with only a deadline at %i', (now, expected) => {
    const display = projectPersistentTurn(
      { ...turn, state: 'canceling' },
      { ...accepted, deadlineAtMs: 620000 },
      now,
    );
    const parts = persistentRunParts(display, '停止しています…');
    expect(parts?.label).toBe('持続モード · 停止要求中');
    expect(renderToStaticMarkup(<>{parts?.clock}</>)).toContain(`>期限まで残り ${expected}</span>`);
  });

  it.each([
    ['stop_confirmed', '中止', '停止確認済み'],
    ['stop_unconfirmed', '中止', '停止未確認'],
    ['deadline_reached', '失敗', '期限到達'],
    ['completed', '完了', '完了'],
    ['failed', '失敗', '失敗'],
    ['interrupted', '中断', '中断'],
  ] as const)('shows one terminal label for %s without clocks', (state, ordinary, expected) => {
    const display = projectPersistentTurn({ ...turn, state, terminalSeq: 7 }, timed, 80000);
    expect(persistentRunParts(display, ordinary)).toEqual({
      label: `持続モード · ${expected}`,
      clock: null,
    });
  });
});
