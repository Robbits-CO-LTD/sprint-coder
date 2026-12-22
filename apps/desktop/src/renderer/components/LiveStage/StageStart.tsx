import { useCallback, useRef } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import './live-stage.css';
import sprintCoderIcon from '../../../../assets/sprint-coder-icon-master-v1.png';
import { StageCanvas } from './StageCanvas';
import { themeDefinition } from '../../../window-theme';
import type { StageGeometry } from '../../lib/live-stage-paint';
import { useStageMotion } from '../../lib/live-stage-preference';
import { STAGE_EXAMPLES, STAGE_INK } from '../../lib/live-stage-view';
import { useTheme } from '../../lib/theme';

/** The ground under the start's horizon. */
const GROUND = 36;

/**
 * The stage before any work: what to ask, and four ways to ask it. Shown where a Task is still
 * empty and where no Task is selected. Choosing an example hands its text to `onPick`, which only
 * ever puts it in the input — sending stays the person's own step.
 */
export function StageStart({
  kind,
  lead,
  onPick,
  children,
  actions,
}: {
  kind: 'workspace' | 'chat';
  lead: string;
  onPick: (text: string) => void;
  /** Notes under the lead (the workspace folder, for one). */
  children?: ReactNode;
  /** Buttons under the examples. */
  actions?: ReactNode;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const theme = useTheme();
  // The start is a still picture, so only "none" (no picture at all) changes anything here.
  const motion = useStageMotion();
  const ink = STAGE_INK[themeDefinition(theme).scheme];
  const measure = useCallback((): StageGeometry | null => {
    const root = rootRef.current;
    if (root === null) return null;
    const box = root.getBoundingClientRect();
    const body = root.querySelector('[data-stage-text]')?.getBoundingClientRect();
    return {
      width: box.width,
      height: box.height,
      horizonY: box.height - GROUND,
      textBottom: body === undefined ? 0 : body.bottom - box.top + 12,
      sunX: box.width * 0.62,
      lanes: null,
      approval: null,
    };
  }, []);
  return (
    <section
      ref={rootRef}
      className="stage-start"
      data-testid="stage-start"
      data-motion={motion}
      aria-labelledby="stage-start-title"
      style={
        {
          '--ls-ink': motion === 'none' ? 'var(--text-primary)' : ink.ink,
          '--ls-mute': motion === 'none' ? 'var(--text-secondary)' : ink.mute,
        } as CSSProperties
      }
    >
      {motion !== 'none' && (
        <div className="stage-start-sky">
          {/* Still on purpose: an empty screen has nothing moving to show. */}
          <StageCanvas stage={null} theme={theme} motion="calm" now={0} measure={measure} />
        </div>
      )}
      <div className="stage-start-body" data-stage-text>
        <div className="stage-start-mark" aria-hidden="true">
          <img src={sprintCoderIcon} alt="" draggable={false} />
        </div>
        <h2 id="stage-start-title">何を任せますか</h2>
        <p>{lead}</p>
        {children != null && <div className="stage-start-extra">{children}</div>}
        <div className="stage-start-examples">
          <span id="stage-start-examples-label">頼み方の例</span>
          <div
            className="stage-start-grid"
            role="group"
            aria-labelledby="stage-start-examples-label"
          >
            {STAGE_EXAMPLES[kind].map(({ title, text }) => (
              <button
                key={title}
                type="button"
                className="stage-example"
                data-testid="stage-example"
                aria-describedby="stage-start-hint"
                onClick={() => onPick(text)}
              >
                <b>{title}</b>
                <span>{text}</span>
              </button>
            ))}
          </div>
          <p className="stage-start-hint" id="stage-start-hint">
            選ぶと入力欄に入ります。送信はされません。
          </p>
        </div>
        {actions != null && <div className="stage-start-actions">{actions}</div>}
      </div>
    </section>
  );
}
