import { useEffect, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import type { Ref } from 'react';
import type { LiveStage } from '../../lib/live-stage';
import { paintStageLanes, paintStageSky } from '../../lib/live-stage-paint';
import type { StageGeometry } from '../../lib/live-stage-paint';
import type { StageMotion } from '../../lib/live-stage-preference';
import { STAGE_SKY, isLivePhase, stageAxisEnd, stageSkyLight } from '../../lib/live-stage-view';
import type { StageSkyTheme } from '../../lib/live-stage-view';

export type StageCanvasHandle = {
  /** The layout moved (a scroll, a resize): measure again and paint once. */
  invalidate(): void;
};

type Scene = {
  stage: LiveStage | null;
  theme: StageSkyTheme;
  motion: StageMotion;
  now: number;
  measure: () => StageGeometry | null;
};

/** The sky of the empty stage: night, with the first light. */
const START_LIGHT = 0.1;
const FRAME_MS = 32;

/**
 * The stage's picture. It paints when something changed, and keeps painting only while something
 * on it moves (`full` motion over running work, or the sky easing to a new light). It stops while
 * it is out of view or the window is hidden. It is decoration: everything it shows is also in the
 * text beside it.
 */
export function StageCanvas({
  stage,
  theme,
  motion,
  now,
  measure,
  ref,
}: Scene & { ref?: Ref<StageCanvasHandle> }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sceneRef = useRef<Scene>({ stage, theme, motion, now, measure });
  const requestRef = useRef<() => void>(() => undefined);
  const geometryRef = useRef<StageGeometry | null>(null);

  useImperativeHandle(
    ref,
    () => ({
      invalidate() {
        geometryRef.current = null;
        requestRef.current();
      },
    }),
    [],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    let context: CanvasRenderingContext2D | null | undefined;
    try {
      context = canvas.getContext('2d');
    } catch {
      // No 2D canvas here (a test's document): the text carries everything.
    }
    if (!context) return;
    const ctx = context;
    let frame = 0;
    let lastPaint = 0;
    let inView = true;
    const sky = { light: 0, sun: 0, started: false };

    const visible = () => inView && document.visibilityState !== 'hidden';
    const paint = (time: number): boolean => {
      const scene = sceneRef.current;
      const geometry = (geometryRef.current ??= scene.measure());
      if (geometry === null || geometry.width <= 0 || geometry.height <= 0) return false;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.round(geometry.width * ratio);
      const height = Math.round(geometry.height * ratio);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, geometry.width, geometry.height);

      const target =
        scene.stage === null ? { light: START_LIGHT, sun: 0 } : stageSkyLight(scene.stage);
      const moving = scene.motion === 'full';
      if (!sky.started || !moving) {
        sky.light = target.light;
        sky.sun = target.sun;
        sky.started = true;
      } else {
        const elapsed = Math.min(100, Math.max(0, time - lastPaint));
        sky.light += (target.light - sky.light) * (1 - Math.exp(-elapsed / 420));
        sky.sun += (target.sun - sky.sun) * (1 - Math.exp(-elapsed / 900));
      }
      const easing =
        Math.abs(target.light - sky.light) > 0.002 || Math.abs(target.sun - sky.sun) > 0.002;
      if (!easing) {
        sky.light = target.light;
        sky.sun = target.sun;
      }
      const live = scene.stage !== null && isLivePhase(scene.stage.phase);
      const animated = moving && live;
      if (scene.motion !== 'none')
        paintStageSky(ctx, geometry, STAGE_SKY[scene.theme], sky, animated ? time : null);
      if (scene.stage !== null && scene.stage.startedAt !== null)
        paintStageLanes(
          ctx,
          geometry,
          scene.stage,
          { start: scene.stage.startedAt, end: stageAxisEnd(scene.stage, scene.now) },
          STAGE_SKY[scene.theme].scheme,
          { time: animated ? time : null, pulse: scene.motion !== 'none' },
        );
      return animated || easing;
    };
    const tick = (time: number) => {
      frame = 0;
      if (!visible()) return;
      // Half the display's rate is plenty for a slow pulse.
      if (time - lastPaint < FRAME_MS && lastPaint !== 0) {
        frame = requestAnimationFrame(tick);
        return;
      }
      const again = paint(time);
      lastPaint = time;
      if (again) frame = requestAnimationFrame(tick);
    };
    const request = () => {
      if (frame === 0 && visible()) frame = requestAnimationFrame(tick);
    };
    requestRef.current = request;

    const onVisibility = () => request();
    document.addEventListener('visibilitychange', onVisibility);
    const resized = () => {
      geometryRef.current = null;
      request();
    };
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resized);
    resize?.observe(canvas);
    const intersection =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver((entries) => {
            inView = entries.at(-1)?.isIntersecting ?? true;
            request();
          });
    intersection?.observe(canvas);
    request();
    return () => {
      cancelAnimationFrame(frame);
      frame = 0;
      requestRef.current = () => undefined;
      document.removeEventListener('visibilitychange', onVisibility);
      resize?.disconnect();
      intersection?.disconnect();
    };
  }, []);

  // Every render may have moved the layout or the state: measure again and paint once.
  useLayoutEffect(() => {
    sceneRef.current = { stage, theme, motion, now, measure };
    geometryRef.current = null;
    requestRef.current();
  });

  return <canvas ref={canvasRef} className="ls-canvas" aria-hidden="true" />;
}
