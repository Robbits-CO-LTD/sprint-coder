import type { LiveStage, LiveStageLane } from './live-stage';
import { TRACK_PAD, TRACK_TAIL, axisSpan, mixRgb, stageSkyStops } from './live-stage-view';
import type { Rgb, StageScheme, StageSkyPalette } from './live-stage-view';

// The live stage's picture: the sky, and one line per lane on the time axis. Everything here draws
// into a 2D context from numbers it is given; where things are on screen comes from the DOM.

export type StageLaneGeometry = {
  /** The scrolling list of rows, in canvas coordinates: nothing is drawn outside it. */
  clip: { x: number; y: number; width: number; height: number };
  trackX: number;
  trackWidth: number;
  rowHeight: number;
  /** The centre of the first row, scrolled. Row `i` is `i * rowHeight` below it. */
  firstCenterY: number;
};

export type StageGeometry = {
  width: number;
  height: number;
  horizonY: number;
  /** The bottom of the lowest text that sits on the sky. The bright band never rises above it. */
  textBottom: number;
  sunX: number;
  lanes: StageLaneGeometry | null;
  /** The left edge of the approval panel, for the line from the lane that waits on it. */
  approval: { x: number; y: number; height: number } | null;
};

const TAU = Math.PI * 2;

function rgba(color: Rgb, alpha = 1): string {
  return `rgba(${Math.round(color[0])},${Math.round(color[1])},${Math.round(color[2])},${alpha})`;
}

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const STARS = (() => {
  const next = seeded(3);
  return Array.from({ length: 140 }, () => ({
    x: next(),
    y: next(),
    size: 0.5 + next() * 1.1,
    phase: next() * TAU,
  }));
})();

const RIDGES = (() => {
  const next = seeded(5);
  return [0, 1].map(() => Array.from({ length: 40 }, next));
})();

/**
 * Where the sky's bright band begins. It grows with the light, into whatever room there is under
 * the text; over text the sky keeps the colours text can be read on.
 */
export function stageBandTop(
  geometry: Pick<StageGeometry, 'height' | 'horizonY' | 'textBottom'>,
  light: number,
): number {
  const horizonY = Math.min(geometry.height, Math.max(0, geometry.horizonY));
  const wanted = horizonY - (64 + 260 * Math.max(0, Math.min(1, light)));
  return Math.max(0, Math.min(horizonY - 1, Math.max(geometry.textBottom, wanted)));
}

/**
 * Paints the sky. `time` moves the stars; null paints the same sky still. Returns nothing: whether
 * to paint again is the caller's business.
 */
export function paintStageSky(
  ctx: CanvasRenderingContext2D,
  geometry: StageGeometry,
  palette: StageSkyPalette,
  sky: { light: number; sun: number },
  time: number | null,
): void {
  const { width, height } = geometry;
  const horizonY = Math.min(height, Math.max(0, geometry.horizonY));
  const { light, sun } = sky;
  const bandTop = stageBandTop(geometry, light);
  const stops = stageSkyStops(palette, light);

  const gradient = ctx.createLinearGradient(0, 0, 0, horizonY);
  const band = horizonY <= 0 ? 1 : bandTop / horizonY;
  gradient.addColorStop(0, rgba(stops.top));
  gradient.addColorStop(band * 0.6, rgba(stops.mid));
  gradient.addColorStop(band, rgba(stops.low));
  gradient.addColorStop(1, rgba(stops.horizon));
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, width, horizonY);

  if (palette.stars && light < 0.65) {
    const fade = 1 - light / 0.65;
    for (const star of STARS) {
      const y = star.y * bandTop * 0.96;
      const twinkle = time === null ? 1 : 0.75 + 0.25 * Math.sin(time / 900 + star.phase);
      const alpha = fade * (0.3 + (0.5 * star.size) / 1.6) * twinkle * (1 - (y / horizonY) * 0.5);
      ctx.fillStyle = `rgba(225,232,255,${alpha.toFixed(3)})`;
      ctx.fillRect(star.x * width, y, star.size, star.size);
    }
  }

  // The glow along the horizon, as tall as the bright band and no taller.
  const bandHeight = horizonY - bandTop;
  const glowWidth = width * (0.35 + 0.35 * light);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, horizonY);
  ctx.clip();
  ctx.translate(geometry.sunX, horizonY);
  ctx.scale(1, Math.max(0.02, (bandHeight * 0.95) / glowWidth));
  const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, glowWidth);
  glow.addColorStop(0, rgba(palette.glow, 0.14 + 0.66 * light));
  glow.addColorStop(1, rgba(palette.glow, 0));
  ctx.fillStyle = glow;
  ctx.fillRect(-glowWidth, -glowWidth, glowWidth * 2, glowWidth);
  ctx.restore();

  if (sun > 0.01) {
    // The sun is up only over finished work. It rises inside the bright band.
    const radius = Math.max(8, Math.min(width * 0.1, bandHeight / 2.4, 130));
    const centerY = horizonY + radius * (1.05 - 1.4 * sun);
    const reach = Math.max(radius * 1.05, Math.min(radius * 2.4, centerY - bandTop));
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, horizonY);
    ctx.clip();
    const halo = ctx.createRadialGradient(
      geometry.sunX,
      centerY,
      radius * 0.6,
      geometry.sunX,
      centerY,
      reach,
    );
    halo.addColorStop(0, rgba(palette.glow, 0.55 * sun));
    halo.addColorStop(1, rgba(palette.glow, 0));
    ctx.fillStyle = halo;
    ctx.fillRect(geometry.sunX - reach, centerY - reach, reach * 2, reach * 2);
    ctx.fillStyle = rgba(palette.sun);
    ctx.beginPath();
    ctx.arc(geometry.sunX, centerY, radius, 0, TAU);
    ctx.fill();
    if (palette.scheme === 'light') {
      ctx.strokeStyle = rgba(palette.glow, 0.9);
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();
  }

  RIDGES.forEach((ridge, layer) => {
    ctx.fillStyle = rgba(mixRgb(stops.horizon, stops.ground, layer === 0 ? 0.5 : 0.82));
    ctx.beginPath();
    ctx.moveTo(0, horizonY + 1);
    ridge.forEach((value, index) => {
      const rise =
        (layer === 0 ? 8 + value * 20 : 4 + value * 9) *
        (0.6 + 0.4 * Math.sin(index * 0.55 + layer * 2));
      ctx.lineTo((index / (ridge.length - 1)) * width, horizonY - Math.min(rise, bandHeight));
    });
    ctx.lineTo(width, horizonY + 1);
    ctx.fill();
  });
  ctx.fillStyle = rgba(stops.ground);
  ctx.fillRect(0, horizonY, width, height - horizonY);
  const shine = ctx.createLinearGradient(0, horizonY, 0, horizonY + 70);
  shine.addColorStop(0, rgba(stops.horizon, 0.24 * light));
  shine.addColorStop(1, rgba(stops.horizon, 0));
  ctx.fillStyle = shine;
  ctx.fillRect(0, horizonY, width, 70);
  ctx.fillStyle = rgba(mixRgb(stops.horizon, palette.sun, 0.4), 0.25 + 0.6 * light);
  ctx.fillRect(0, horizonY, width, 1 + Math.round(light * 1.5));
}

type LaneInk = Readonly<{
  lanes: readonly string[];
  base: string;
  now: string;
  wait: string;
  ok: string;
  ng: string;
  still: string;
  spark: string;
}>;

const LANE_INK: Record<StageScheme, LaneInk> = {
  dark: {
    lanes: ['#45befc', '#8aa8ff', '#cf97ff'],
    base: 'rgba(255,255,255,.12)',
    now: 'rgba(255,255,255,.6)',
    wait: '#ffcf8a',
    ok: '#8fe3b7',
    ng: '#ff8f8f',
    still: 'rgba(214,222,245,.6)',
    spark: 'rgba(255,255,255,.9)',
  },
  light: {
    lanes: ['#0b7fc2', '#3b63d8', '#8f3fd0'],
    base: 'rgba(16,24,48,.14)',
    now: 'rgba(16,24,48,.65)',
    wait: '#a86400',
    ok: '#0d7a4a',
    ng: '#c62f25',
    still: 'rgba(52,62,96,.62)',
    spark: '#131a2c',
  },
};

export function laneTimeX(
  lanes: Pick<StageLaneGeometry, 'trackX' | 'trackWidth'>,
  axis: { start: number; end: number },
  at: number,
): number {
  const span = axisSpan(axis.start, axis.end);
  const clamped = Math.max(axis.start, Math.min(at, axis.end));
  return (
    lanes.trackX +
    TRACK_PAD +
    ((clamped - axis.start) / span) * (lanes.trackWidth - 2 * TRACK_PAD - TRACK_TAIL)
  );
}

/** Where a lane's line ends: the present while it works, its recorded end, or its last record. */
function laneEnd(lane: LiveStageLane, axisEnd: number): number | null {
  if (lane.startedAt === null) return null;
  if (lane.endedAt !== null) return lane.endedAt;
  if (lane.status === 'running' || lane.status === 'waiting') return axisEnd;
  return Math.max(lane.startedAt, lane.marks.at(-1)?.at ?? lane.startedAt);
}

/**
 * Paints the lanes that are in view. `time` moves the running lanes' pulse and spark; null paints
 * them still. `pulse` false leaves the ring around a running lane's head out as well.
 */
export function paintStageLanes(
  ctx: CanvasRenderingContext2D,
  geometry: StageGeometry,
  stage: LiveStage,
  axis: { start: number; end: number },
  scheme: StageScheme,
  motion: { time: number | null; pulse: boolean },
): void {
  const lanes = geometry.lanes;
  if (lanes === null || stage.lanes.length === 0) return;
  const ink = LANE_INK[scheme];
  const { clip, rowHeight, firstCenterY } = lanes;
  const compact = rowHeight < 44;
  const x = (at: number) => laneTimeX(lanes, axis, at);
  const waitingSince = new Map<string, number>();
  for (const { by, at } of stage.approvals)
    if (by !== null && at !== null) waitingSince.set(by, Math.min(waitingSince.get(by) ?? at, at));

  const first = Math.max(0, Math.floor((clip.y - firstCenterY) / rowHeight));
  const last = Math.min(
    stage.lanes.length - 1,
    Math.ceil((clip.y + clip.height - firstCenterY) / rowHeight),
  );
  let approvalHead: { x: number; y: number } | null = null;

  ctx.save();
  ctx.beginPath();
  ctx.rect(clip.x, clip.y, clip.width, clip.height);
  ctx.clip();
  ctx.lineCap = 'round';
  for (let index = first; index <= last; index += 1) {
    const lane = stage.lanes[index]!;
    const y = firstCenterY + index * rowHeight;
    const color = ink.lanes[index % ink.lanes.length]!;
    ctx.strokeStyle = ink.base;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(lanes.trackX + TRACK_PAD, y);
    ctx.lineTo(lanes.trackX + lanes.trackWidth - TRACK_PAD, y);
    ctx.stroke();

    const end = laneEnd(lane, axis.end);
    if (lane.startedAt === null || end === null) continue;
    const startX = x(lane.startedAt);
    const endX = Math.max(startX + 0.01, x(end));
    const since = lane.status === 'waiting' ? waitingSince.get(lane.id) : undefined;
    // A silent lane is drawn as far as its last reaction; from there on nothing is known to move.
    const quiet = lane.quietSince !== null && since === undefined;
    const dashedFrom = quiet ? lane.quietSince : since;
    const solidEndX =
      dashedFrom === undefined || dashedFrom === null
        ? endX
        : Math.max(startX + 0.01, Math.min(endX, x(dashedFrom)));

    ctx.globalAlpha = lane.status === 'completed' ? (compact ? 0.5 : 0.72) : 1;
    ctx.strokeStyle = lane.status === 'stopped' ? ink.still : color;
    ctx.lineWidth = compact ? (lane.status === 'completed' ? 1.4 : 2.2) : 2.6;
    ctx.beginPath();
    ctx.moveTo(startX, y);
    ctx.lineTo(solidEndX, y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    if (solidEndX < endX) {
      ctx.strokeStyle = quiet ? ink.still : ink.wait;
      ctx.setLineDash([2, 5]);
      ctx.beginPath();
      ctx.moveTo(solidEndX, y);
      ctx.lineTo(endX, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (!compact) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(startX, y, 2.4, 0, TAU);
      ctx.fill();
      let lastMarkX = -Infinity;
      for (const mark of lane.marks) {
        if (mark.kind !== 'file' && mark.kind !== 'check' && mark.kind !== 'image') continue;
        const markX = x(mark.at);
        // Marks closer than this would be one blot.
        if (markX - lastMarkX < 3) continue;
        lastMarkX = markX;
        if (mark.kind === 'image') {
          ctx.fillStyle = ink.wait;
          ctx.beginPath();
          ctx.moveTo(markX, y - 5.5);
          ctx.lineTo(markX + 5.5, y);
          ctx.lineTo(markX, y + 5.5);
          ctx.lineTo(markX - 5.5, y);
          ctx.fill();
        } else if (mark.kind === 'file') {
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(markX, y - 5);
          ctx.lineTo(markX, y + 5);
          ctx.stroke();
        } else if (mark.ok === false) {
          // A failed check is a cross, not only another colour.
          ctx.strokeStyle = ink.ng;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(markX - 3.5, y - 3.5);
          ctx.lineTo(markX + 3.5, y + 3.5);
          ctx.moveTo(markX + 3.5, y - 3.5);
          ctx.lineTo(markX - 3.5, y + 3.5);
          ctx.stroke();
        } else {
          ctx.fillStyle = mark.ok === true ? ink.ok : ink.still;
          ctx.beginPath();
          ctx.arc(markX, y, 3.4, 0, TAU);
          ctx.fill();
        }
      }
      if (motion.time !== null && lane.status === 'running' && !quiet && endX - startX > 30) {
        const sparkX = startX + (((motion.time / 1000) * 46 + index * 53) % (endX - startX));
        ctx.fillStyle = ink.spark;
        ctx.beginPath();
        ctx.arc(sparkX, y, 1.5, 0, TAU);
        ctx.fill();
      }
    }

    const head = compact ? 3.2 : 4.6;
    if (lane.status === 'completed') {
      ctx.fillStyle = compact ? color : ink.ok;
      ctx.beginPath();
      ctx.arc(endX, y, compact ? 2 : 4, 0, TAU);
      ctx.fill();
    } else if (quiet) {
      // No pulse and no spark: an open ring where the present is, in the colour of things at rest.
      ctx.strokeStyle = ink.still;
      ctx.lineWidth = compact ? 1.5 : 2;
      ctx.beginPath();
      ctx.arc(endX, y, compact ? 3 : 5, 0, TAU);
      ctx.stroke();
    } else if (lane.status === 'running') {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(endX, y, head, 0, TAU);
      ctx.fill();
      if (!compact && motion.pulse) {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.2;
        ctx.globalAlpha = 0.5;
        ctx.beginPath();
        const swell = motion.time === null ? 0 : Math.sin(motion.time / 420 + index) * 1.8;
        ctx.arc(endX, y, 8.5 + swell, 0, TAU);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    } else if (lane.status === 'waiting') {
      ctx.fillStyle = ink.wait;
      ctx.beginPath();
      ctx.arc(endX, y, compact ? 2.6 : 5, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = ink.wait;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(endX, y, compact ? 5 : 10, 0, TAU);
      ctx.stroke();
      if (since !== undefined && approvalHead === null) approvalHead = { x: endX, y };
    } else if (lane.status === 'paused') {
      // Parked until a person resumes it: an open ring, and nothing that moves.
      ctx.strokeStyle = ink.wait;
      ctx.lineWidth = compact ? 1.5 : 2;
      ctx.beginPath();
      ctx.arc(endX, y, compact ? 3 : 5, 0, TAU);
      ctx.stroke();
    } else if (lane.status === 'failed') {
      ctx.strokeStyle = ink.ng;
      ctx.lineWidth = compact ? 2 : 2.6;
      const arm = compact ? 3.5 : 5.5;
      ctx.beginPath();
      ctx.moveTo(endX - arm, y - arm);
      ctx.lineTo(endX + arm, y + arm);
      ctx.moveTo(endX + arm, y - arm);
      ctx.lineTo(endX - arm, y + arm);
      ctx.stroke();
    } else if (lane.status === 'stopped') {
      ctx.fillStyle = ink.still;
      const half = compact ? 2 : 4;
      ctx.fillRect(endX - half, y - half, half * 2, half * 2);
    }
  }
  ctx.restore();

  const rowsBottom = Math.min(
    clip.y + clip.height,
    firstCenterY + (stage.lanes.length - 0.5) * rowHeight,
  );
  if (stage.phase === 'running' || stage.phase === 'waiting') {
    const nowX = Math.round(x(axis.end)) + 0.5;
    ctx.strokeStyle = ink.now;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(nowX, clip.y - 4);
    ctx.lineTo(nowX, rowsBottom);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // From the lane that waits, to the panel where its approval is answered.
  const head = approvalHead as { x: number; y: number } | null;
  if (head !== null && geometry.approval !== null && head.y > clip.y && head.y < rowsBottom) {
    const target = geometry.approval;
    const targetY = Math.max(target.y + 30, Math.min(target.y + target.height - 30, head.y));
    ctx.strokeStyle = ink.wait;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(head.x + 11, head.y);
    ctx.bezierCurveTo(head.x + 60, head.y, target.x - 50, targetY, target.x, targetY);
    ctx.stroke();
  }
}
