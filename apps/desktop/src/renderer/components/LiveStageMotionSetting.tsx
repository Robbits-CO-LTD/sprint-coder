import './LiveStage/live-stage.css';
import {
  useReducedStageMotion,
  STAGE_MOTIONS,
  setStageMotion,
  useStageMotion,
} from '../lib/live-stage-preference';

/**
 * Settings' 「進行画面の演出」: how much of a show the live stage puts on. Native radio buttons, so
 * the arrow keys move between them. The stage makes no sound at any of the three.
 */
export function LiveStageMotionSetting() {
  const motion = useStageMotion();
  const reduced = useReducedStageMotion();
  return (
    <fieldset className="settings-group" data-testid="settings-stage-motion">
      <legend>進行画面の演出</legend>
      <div className="stage-motion-options">
        {STAGE_MOTIONS.map(({ id, label, hint }) => (
          <label key={id} className="stage-motion-option">
            <input
              type="radio"
              name="settings-stage-motion"
              value={id}
              checked={motion === id}
              data-testid={`settings-stage-motion-${id}`}
              onChange={() => setStageMotion(id)}
            />
            <b>{label}</b>
            <span>{hint}</span>
          </label>
        ))}
      </div>
      <p className="settings-hint">
        {reduced
          ? 'OS の「動きを減らす」が入っているため、どれを選んでも進行画面は動きません。'
          : '選ぶとすぐに切り替わります。OS の「動きを減らす」が入っている時は、そちらを優先します。'}
      </p>
    </fieldset>
  );
}
