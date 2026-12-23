import { describe, expect, it } from 'vitest';
import { contrastRatio, parseHexColor } from './contrast';
import type { LiveStage, LiveStageArtifact, LiveStageLane, LiveStagePhase } from './live-stage';
import { stageBandTop, laneTimeX } from './live-stage-paint';
import {
  STAGE_EXAMPLES,
  STAGE_INK,
  STAGE_SKY,
  activeLanesText,
  crewCount,
  stageBeforeFollowUp,
  axisLabelBox,
  axisLabels,
  axisTicks,
  clockText,
  commandCountsText,
  commandResultText,
  laneRowHeight,
  laneStatusText,
  laneTimeText,
  mixRgb,
  spanText,
  shortfallText,
  splitPath,
  stageAxisEnd,
  stageFileGroups,
  stageInViewOrder,
  stageShortfall,
  stageSkyLight,
  stageSkyStops,
} from './live-stage-view';
import type { StageSkyTheme } from './live-stage-view';

const MINUTE = 60_000;
const t0 = new Date(2026, 11, 22, 13, 20).getTime();

const lane = (id: string, overrides: Partial<LiveStageLane> = {}): LiveStageLane => ({
  id,
  parentId: null,
  name: id,
  role: 'worker',
  provider: null,
  model: null,
  status: 'running',
  startedAt: t0,
  endedAt: null,
  latest: null,
  quietSince: null,
  marks: [],
  ...overrides,
});

const stage = (phase: LiveStagePhase, lanes: LiveStageLane[]): LiveStage => ({
  title: '題',
  startedAt: t0,
  endedAt: null,
  phase,
  failureReason: null,
  deadlineReached: false,
  followUp: false,
  lanes,
  artifacts: [],
  unnamedFiles: [],
  approvals: [],
  counts: {
    lanes: lanes.length,
    running: 0,
    waiting: 0,
    paused: 0,
    completed: 0,
    failed: 0,
    stopped: 0,
    assignments: 0,
    assignmentsCompleted: 0,
    files: 0,
    checks: 0,
    checksPassed: 0,
    checksFailed: 0,
    images: 0,
    approvals: 0,
  },
});

const team = (done: number, total: number, phase: LiveStagePhase = 'running') =>
  stage(phase, [
    lane('leader', { role: 'leader' }),
    ...Array.from({ length: total }, (_, index) =>
      lane(`w${index}`, { status: index < done ? 'completed' : 'running' }),
    ),
  ]);

describe('the sky of the live stage', () => {
  it('keeps every text colour at WCAG AA on every sky painted behind text', () => {
    for (const theme of Object.keys(STAGE_SKY) as StageSkyTheme[]) {
      const palette = STAGE_SKY[theme];
      const inks = Object.entries(STAGE_INK[palette.scheme]);
      for (let step = 0; step <= 20; step += 1) {
        const stops = stageSkyStops(palette, step / 20);
        // Text sits anywhere between the top of the sky and the start of the bright band, and on
        // the ground under the horizon.
        const behindText = [
          stops.top,
          stops.mid,
          stops.low,
          mixRgb(stops.top, stops.mid, 0.5),
          mixRgb(stops.mid, stops.low, 0.5),
          stops.ground,
        ];
        for (const [name, hex] of inks)
          for (const sky of behindText)
            expect(
              contrastRatio(parseHexColor(hex)!, sky),
              `${theme} ${name} at light ${step / 20}`,
            ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('never lets the bright band rise over the text', () => {
    for (const light of [0, 0.5, 1]) {
      expect(stageBandTop({ height: 800, horizonY: 760, textBottom: 700 }, light)).toBe(700);
      expect(stageBandTop({ height: 800, horizonY: 760, textBottom: 900 }, light)).toBe(759);
    }
    // With room under the text, the band grows as the sky gets lighter.
    const room = { height: 800, horizonY: 760, textBottom: 300 };
    expect(stageBandTop(room, 0.5)).toBeLessThan(stageBandTop(room, 0));
    expect(stageBandTop(room, 1)).toBeLessThan(stageBandTop(room, 0.5));
  });

  it('is past half the way to dawn once half the Workers have finished', () => {
    const none = stageSkyLight(team(0, 6));
    const half = stageSkyLight(team(3, 6));
    const all = stageSkyLight(team(6, 6));
    expect(none.light).toBeLessThan(0.1);
    expect(half.light).toBeGreaterThan(0.5);
    expect(half.light - none.light).toBeGreaterThan(0.4);
    expect(all.light).toBeLessThan(1);
    expect(half.finished).toEqual({ done: 3, total: 6 });
    // The colours themselves move visibly by then, not only the number.
    const night = stageSkyStops(STAGE_SKY.black, none.light);
    const dawn = stageSkyStops(STAGE_SKY.black, half.light);
    expect(dawn.horizon[0] - night.horizon[0]).toBeGreaterThan(80);
    expect(dawn.mid[2] - night.mid[2]).toBeGreaterThan(35);
  });

  it('raises the sun only over completed work, and gives a solo Turn no fraction', () => {
    expect(stageSkyLight(team(6, 6, 'completed'))).toMatchObject({ light: 1, sun: 1 });
    const solo = stageSkyLight(stage('running', [lane('leader', { role: 'leader' })]));
    expect(solo).toEqual({ light: 0.06, sun: 0, finished: null });
    const stopped = stageSkyLight(team(3, 6, 'stopped'));
    expect(stopped.sun).toBe(0);
    expect(stopped.light).toBeLessThan(stageSkyLight(team(3, 6)).light);
  });

  it('keeps the sun down over a completion some Worker fell short of', () => {
    const leader = lane('leader', { role: 'leader', status: 'completed' });
    const failed = (id: string) => lane(id, { status: 'failed' });
    const none = stage('completed', [leader, failed('a'), failed('b')]);
    expect(stageSkyLight(none)).toEqual({ light: 0.06, sun: 0, finished: { done: 0, total: 2 } });
    expect(stageShortfall(none)).toEqual({
      failed: 2,
      stopped: 0,
      partial: 0,
      unverified: 0,
      paused: 0,
      blocked: 0,
    });
    const some = stage('completed', [
      leader,
      lane('a', { status: 'completed' }),
      lane('b', { status: 'stopped' }),
      lane('c', { status: 'paused' }),
    ]);
    expect(stageSkyLight(some).sun).toBe(0);
    expect(stageSkyLight(some).light).toBeLessThan(0.6);
    expect(shortfallText(stageShortfall(some)!)).toBe('止まった担当 1 · 再開待ちの担当 1');
    // An answer that did part of it has ended, and is neither a failure nor the whole of it.
    const part = lane('a', { status: 'completed', partial: true });
    const partly = stage('completed', [leader, part]);
    expect(stageSkyLight(partly).sun).toBe(0);
    expect(shortfallText(stageShortfall(partly)!)).toBe('一部まで終えた担当 1');
    expect(laneStatusText(part, false)).toBe('一部まで');
    // Finished work nobody could check is told as that, not as completed.
    const unchecked = lane('a', { status: 'completed', unverified: 2 });
    const open = stage('completed', [leader, unchecked]);
    expect(stageSkyLight(open).sun).toBe(0);
    expect(shortfallText(stageShortfall(open)!)).toBe('担当が確かめられなかった条件 2');
    expect(laneStatusText(unchecked, false)).toBe('終了（未確認あり）');
    // A Worker standing by with nothing to do takes nothing from the completion.
    const idle = stage('completed', [
      leader,
      lane('a', { status: 'completed' }),
      lane('b', { status: 'waiting' }),
    ]);
    expect(stageShortfall(idle)).toBeNull();
    expect(stageSkyLight(idle)).toMatchObject({ light: 1, sun: 1 });
    // Parked work is not going on: its sky does not keep rising, and no clock runs for it.
    const parked = stage('paused', [leader, lane('a', { status: 'paused' })]);
    expect(stageSkyLight(parked).sun).toBe(0);
    expect(laneStatusText(lane('a', { status: 'paused' }), false)).toBe('再開待ち');
    expect(stageAxisEnd(parked, t0 + 999 * MINUTE)).toBe(t0);
  });
});

describe('the words and the axis of the live stage', () => {
  it('writes times and lengths without inventing precision', () => {
    expect(clockText(t0)).toBe('13:20');
    expect(spanText(20_000)).toBe('1分未満');
    expect(spanText(52 * MINUTE)).toBe('52分');
    expect(spanText(96 * MINUTE)).toBe('1時間36分');
  });

  it('ends the axis at the clock while work goes on and at the records after it', () => {
    expect(stageAxisEnd(team(1, 2), t0 + 5 * MINUTE)).toBe(t0 + 5 * MINUTE);
    const ended = { ...team(2, 2, 'completed'), endedAt: t0 + 30 * MINUTE };
    expect(stageAxisEnd(ended, t0 + 500 * MINUTE)).toBe(t0 + 30 * MINUTE);
    const undated = stage('stopped', [
      lane('a', { status: 'stopped', endedAt: t0 + 12 * MINUTE }),
      lane('b', {
        status: 'stopped',
        marks: [{ kind: 'file', at: t0 + 18 * MINUTE, label: 'a.ts', ok: null }],
      }),
    ]);
    expect(stageAxisEnd(undated, t0 + 500 * MINUTE)).toBe(t0 + 18 * MINUTE);
  });

  it('puts round clock times between the ends of the axis', () => {
    const ticks = axisTicks(t0, t0 + 96 * MINUTE, 5);
    expect(ticks.map(({ at }) => clockText(at))).toEqual(['14:00', '14:30']);
    for (const { fraction } of ticks) {
      expect(fraction).toBeGreaterThan(0.22);
      expect(fraction).toBeLessThan(0.8);
    }
    expect(axisTicks(t0, t0 + 96 * MINUTE, 2).length).toBeLessThanOrEqual(2);
  });

  it('maps a time to the same place on a lane as on the axis', () => {
    const lanes = { trackX: 100, trackWidth: 422 };
    const axis = { start: t0, end: t0 + 100 * MINUTE };
    expect(laneTimeX(lanes, axis, t0)).toBe(106);
    expect(laneTimeX(lanes, axis, t0 + 100 * MINUTE)).toBe(506);
    expect(laneTimeX(lanes, axis, t0 + 50 * MINUTE)).toBe(306);
    // Work resumed from before the stage began starts at the left edge, not outside it.
    expect(laneTimeX(lanes, axis, t0 - 999 * MINUTE)).toBe(106);
  });

  it('says how a lane stands and when it worked, as far as the records go', () => {
    const waiting = lane('a', { status: 'waiting' });
    expect(laneStatusText(waiting, true)).toBe('承認待ち');
    expect(laneStatusText(waiting, false)).toBe('待機中');
    expect(laneStatusText(lane('a', { status: null }), false)).toBe('記録なし');
    expect(laneTimeText(lane('a'), t0 + 62 * MINUTE)).toBe('13:20 から · 1時間2分');
    expect(laneTimeText(lane('a', { status: 'completed', endedAt: t0 + 52 * MINUTE }), t0)).toBe(
      '13:20–14:12 · 52分',
    );
    expect(laneTimeText(lane('a', { startedAt: null }), t0)).toBe('');
  });

  it('gives few lanes tall rows and many lanes short ones', () => {
    expect(laneRowHeight(1, 600)).toBe(128);
    expect(laneRowHeight(6, 600)).toBe(100);
    expect(laneRowHeight(6, 200)).toBe(52);
    expect(laneRowHeight(100, 600)).toBe(34);
  });

  it('offers four everyday ways to ask, in the words the app uses', () => {
    for (const examples of Object.values(STAGE_EXAMPLES)) {
      expect(examples).toHaveLength(4);
      expect(new Set(examples.map(({ title }) => title)).size).toBe(4);
      for (const { title, text } of examples) {
        expect(`${title}${text}`).not.toMatch(/file|命令|ゲーム|ボス/u);
        expect(text.length).toBeGreaterThan(10);
      }
    }
  });
});

describe('the labels along the time axis', () => {
  const lengths = [
    0, 0.5, 1, 3, 7, 9.5, 10, 12, 20, 33, 47, 59, 60, 61, 90, 135, 240, 600, 1500, 4000,
  ];
  const widths = [0, 30, 60, 90, 120, 150, 200, 260, 320, 480, 700, 1100];
  const starts = [t0, t0 + 7 * MINUTE, new Date(2026, 11, 22, 23, 51).getTime()];

  it('never lets two labels touch, or one leave the track, whatever the length and the width', () => {
    for (const start of starts)
      for (const minutes of lengths)
        for (const width of widths) {
          const labels = axisLabels(start, start + minutes * MINUTE, width);
          const boxes = labels
            .map((label) => axisLabelBox(label, width))
            .sort((a, b) => a.left - b.left);
          const where = `${minutes}分 / ${width}px: ${labels.map(({ text }) => text).join(' | ')}`;
          for (const box of boxes) {
            expect(box.left, where).toBeGreaterThanOrEqual(0);
            expect(box.right, where).toBeLessThanOrEqual(width);
          }
          for (let index = 1; index < boxes.length; index += 1)
            expect(boxes[index]!.left - boxes[index - 1]!.right, where).toBeGreaterThanOrEqual(12);
        }
  });

  it('is the approval screen that used to overlap: 47 minutes on a 200px track', () => {
    const start = new Date(2026, 11, 22, 20, 24).getTime();
    const labels = axisLabels(start, start + 47 * MINUTE, 200);
    expect(labels.map(({ text }) => text)).toEqual(['20:24 開始', 'いま 21:11']);
    // The same work with room: round times come back between the two ends.
    expect(axisLabels(start, start + 47 * MINUTE, 520).map(({ text }) => text)).toEqual([
      '20:24 開始',
      '20:40',
      '20:50',
      '21:00',
      'いま 21:11',
    ]);
  });

  it('keeps the present before the start when only one of them fits', () => {
    const start = new Date(2026, 11, 22, 20, 24).getTime();
    expect(axisLabels(start, start + 47 * MINUTE, 140).map(({ text }) => text)).toEqual([
      '20:24',
      'いま 21:11',
    ]);
    expect(axisLabels(start, start + 47 * MINUTE, 90).map(({ text }) => text)).toEqual([
      'いま 21:11',
    ]);
    expect(axisLabels(start, start + 47 * MINUTE, 40)).toEqual([]);
    // In the first minutes the present is near the left edge: it is written right of its line.
    expect(axisLabels(start, start + MINUTE, 400)).toEqual([
      { kind: 'now', text: 'いま 20:25', fraction: 0.1, align: 'start' },
    ]);
  });
});

describe('what was made, and who is at work', () => {
  const file = (id: string, by: string | null, label: string): LiveStageArtifact => ({
    id,
    kind: 'file',
    label,
    by,
    at: null,
    ok: null,
    exitCode: null,
  });

  it("gathers the changed files under the lane that changed them, in the lanes' order", () => {
    const made = {
      ...stage('completed', [lane('leader', { role: 'leader' }), lane('a'), lane('b'), lane('c')]),
      artifacts: [
        file('1', 'b', 'src/b.ts'),
        file('2', 'a', 'src/a.ts'),
        { ...file('3', null, 'npm test'), kind: 'check' as const },
        file('4', 'b', 'src/b2.ts'),
        file('5', null, 'loose.ts'),
        file('6', 'gone', 'old.ts'),
      ],
    };
    expect(
      stageFileGroups(made).map(({ by, files }) => [by, files.map(({ label }) => label)]),
    ).toEqual([
      ['a', ['src/a.ts']],
      ['b', ['src/b.ts', 'src/b2.ts']],
      [null, ['loose.ts', 'old.ts']],
    ]);
    expect(stageFileGroups(stage('completed', [lane('leader', { role: 'leader' })]))).toEqual([]);
    expect(splitPath('src/pages/Form.tsx')).toEqual({ dir: 'src/pages/', name: 'Form.tsx' });
    expect(splitPath('C:\\w\\a.ts')).toEqual({ dir: 'C:\\w\\', name: 'a.ts' });
    // The workspace folder stands with the folders, also over a file at its top.
    expect(splitPath('web › src/a.ts')).toEqual({ dir: 'web › src/', name: 'a.ts' });
    expect(splitPath('web › a.ts')).toEqual({ dir: 'web ›', name: 'a.ts' });
    expect(splitPath('README.md')).toEqual({ dir: '', name: 'README.md' });
  });

  it('leads many lanes with the ones that need eyes, and leaves few lanes where they are', () => {
    const few = stage('running', [
      lane('leader', { role: 'leader' }),
      lane('a', { status: 'completed' }),
      lane('b'),
    ]);
    expect(stageInViewOrder(few)).toBe(few);

    const many = {
      ...stage('waiting', [
        lane('leader', { role: 'leader' }),
        ...Array.from({ length: 20 }, (_, index) => lane(`done-${index}`, { status: 'completed' })),
        lane('failed', { status: 'failed' }),
        lane('running-1'),
        lane('silent', { quietSince: t0 }),
        lane('running-2'),
        lane('asking', { status: 'waiting' }),
      ]),
      approvals: [
        {
          id: 'x',
          by: 'asking',
          requester: 'asking',
          label: '',
          target: '',
          at: t0,
          expiresAt: null,
        },
      ],
    };
    const ordered = stageInViewOrder(many);
    expect(ordered.lanes.slice(0, 7).map(({ id }) => id)).toEqual([
      'leader',
      'asking',
      'silent',
      'running-1',
      'running-2',
      'failed',
      'done-0',
    ]);
    expect(ordered.lanes).toHaveLength(many.lanes.length);
    expect(new Set(ordered.lanes)).toEqual(new Set(many.lanes));
    // Already in order: the same object, so nothing is rebuilt for it.
    expect(stageInViewOrder(ordered)).toBe(ordered);
  });

  it('says how a command ended as a fact, never as a verdict on the work', () => {
    expect(commandResultText(true, 0)).toBe('正常終了');
    expect(commandResultText(false, 2)).toBe('エラー終了（コード 2）');
    expect(commandResultText(false, null)).toBe('エラー終了');
    expect(commandResultText(null, null)).toBe('結果なし');
    const counted = (checks: number, checksPassed: number, checksFailed: number) => {
      const base = stage('running', [lane('leader', { role: 'leader' })]);
      return commandCountsText({
        ...base,
        counts: { ...base.counts, checks, checksPassed, checksFailed },
      });
    };
    expect(counted(0, 0, 0)).toBe('');
    expect(counted(3, 3, 0)).toBe('すべて正常終了');
    expect(counted(3, 2, 0)).toBe('正常終了 2');
    expect(counted(3, 1, 2)).toBe('エラー終了 2');
    for (const text of [counted(3, 3, 0), counted(3, 1, 2), commandResultText(true, 0)])
      expect(text).not.toMatch(/合格|確認/u);
    const leader = lane('leader', { role: 'leader' });
    const crew = stage('running', [
      leader,
      lane('a'),
      lane('b'),
      lane('c'),
      lane('d', { status: 'waiting' }),
      lane('e', { status: 'completed' }),
    ]);
    // 「担当」 are the Workers: the one that leads them is not one of them, at work or not.
    expect(crewCount(crew)).toBe(5);
    expect(activeLanesText(crew)).toBe('進行中 3 · 待機中 1');
    const leaderOnly = stage('running', [leader, lane('a', { status: 'completed' })]);
    expect(crewCount(leaderOnly)).toBe(1);
    expect(activeLanesText(leaderOnly)).toBe('');
    // One that cannot begin is not counted with those that wait for their turn, and says so.
    const held = stage('running', [
      leader,
      lane('a'),
      lane('b', { status: 'waiting', blocked: true }),
    ]);
    expect(activeLanesText(held)).toBe('進行中 1 · 始められません 1');
    expect(laneStatusText(held.lanes[2]!, false)).toBe('始められません');
    expect(laneStatusText(lane('d', { status: 'waiting' }), false)).toBe('待機中');
    // One AI working alone is the one 担当 there is.
    expect(crewCount(stage('running', [leader]))).toBe(1);
    expect(crewCount(stage('idle', []))).toBe(0);
  });
});

describe('work the app has not gone on with yet', () => {
  const leader = lane('leader', { role: 'leader', status: 'completed', endedAt: t0 + 9 * MINUTE });
  const worker = lane('a', { status: 'completed', endedAt: t0 + 5 * MINUTE });
  const done = { ...stage('completed', [leader, worker]), endedAt: t0 + 9 * MINUTE };

  it('is not over, and has no morning sky, while the app is about to go on', () => {
    expect(stageSkyLight(done)).toMatchObject({ light: 1, sun: 1 });
    const soon = stageBeforeFollowUp(done, 'soon');
    expect(soon).toMatchObject({ phase: 'waiting', endedAt: null });
    expect(stageSkyLight(soon).sun).toBe(0);
    expect(stageSkyLight(soon).light).toBeLessThan(1);
    // The clock runs on: the work is still going.
    expect(stageAxisEnd(soon, t0 + 30 * MINUTE)).toBe(t0 + 30 * MINUTE);
  });

  it.each(['held', 'changed'] as const)('waits for a person while it is %s', (view) => {
    const held = stageBeforeFollowUp(done, view);
    expect(held).toMatchObject({ phase: 'paused', endedAt: t0 + 9 * MINUTE });
    expect(stageSkyLight(held).sun).toBe(0);
    expect(stageSkyLight(held).light).toBeLessThan(stageSkyLight(done).light);
  });

  it('leaves every other stage as its records have it', () => {
    expect(stageBeforeFollowUp(done, 'idle')).toBe(done);
    expect(stageBeforeFollowUp(done, null)).toBe(done);
    for (const phase of ['running', 'waiting', 'idle'] as const) {
      const other = stage(phase, [leader, worker]);
      expect(stageBeforeFollowUp(other, 'soon')).toBe(other);
      expect(stageBeforeFollowUp(other, 'held')).toBe(other);
    }
    // Held back, what failed or stopped says so itself: nothing here calls it complete.
    for (const phase of ['paused', 'failed', 'stopped'] as const) {
      const other = stage(phase, [leader, worker]);
      expect(stageBeforeFollowUp(other, 'held')).toBe(other);
      expect(stageBeforeFollowUp(other, 'changed')).toBe(other);
    }
  });

  it.each(['paused', 'failed', 'stopped'] as const)(
    'goes on by itself after work that %s, so it waits for no person',
    (phase) => {
      const soon = stageBeforeFollowUp(
        { ...stage(phase, [leader, worker]), endedAt: t0 + 9 * MINUTE },
        'soon',
      );
      expect(soon).toMatchObject({ phase: 'waiting', endedAt: null });
      // Each lane still says how it ended.
      expect(soon.lanes).toEqual([leader, worker]);
    },
  );
});

describe('the right end of the time axis of work that is over', () => {
  it('is called the end, or nothing where no record says when it ended', () => {
    const start = new Date(2026, 11, 22, 20, 24).getTime();
    const texts = (endWord: string) =>
      axisLabels(start, start + 47 * MINUTE, 200, endWord).map(({ text }) => text);
    expect(texts('終了')).toEqual(['20:24 開始', '終了 21:11']);
    expect(texts('')).toEqual(['20:24 開始', '21:11']);
  });
});
