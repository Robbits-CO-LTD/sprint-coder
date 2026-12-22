import { describe, expect, it } from 'vitest';
import { contrastRatio, parseHexColor } from './contrast';
import type { LiveStage, LiveStageLane, LiveStagePhase } from './live-stage';
import { stageBandTop, laneTimeX } from './live-stage-paint';
import {
  STAGE_EXAMPLES,
  STAGE_INK,
  STAGE_SKY,
  axisTicks,
  clockText,
  laneRowHeight,
  laneStatusText,
  laneTimeText,
  mixRgb,
  spanText,
  shortfallText,
  stageAxisEnd,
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
  marks: [],
  ...overrides,
});

const stage = (phase: LiveStagePhase, lanes: LiveStageLane[]): LiveStage => ({
  title: '題',
  startedAt: t0,
  endedAt: null,
  phase,
  lanes,
  artifacts: [],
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
    expect(stageShortfall(none)).toEqual({ failed: 2, stopped: 0, paused: 0 });
    const some = stage('completed', [
      leader,
      lane('a', { status: 'completed' }),
      lane('b', { status: 'stopped' }),
      lane('c', { status: 'paused' }),
    ]);
    expect(stageSkyLight(some).sun).toBe(0);
    expect(stageSkyLight(some).light).toBeLessThan(0.6);
    expect(shortfallText(stageShortfall(some)!)).toBe('止まった担当 1 · 再開待ちの担当 1');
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
