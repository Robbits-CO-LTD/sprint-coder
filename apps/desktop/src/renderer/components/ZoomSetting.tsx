import { MAX_ZOOM, MIN_ZOOM } from '../../window-zoom';
import { changeZoom, useZoomPercent } from '../lib/window-zoom';

export function ZoomSetting() {
  const percent = useZoomPercent();
  const key =
    typeof window !== 'undefined' && window.sprintCoder?.windowControls?.platform === 'darwin'
      ? '⌘'
      : 'Ctrl';
  return (
    <fieldset className="settings-group">
      <legend>画面のズーム</legend>
      <div className="settings-zoom">
        <button
          type="button"
          className="settings-secondary-button"
          disabled={percent === MIN_ZOOM}
          onClick={() => changeZoom('out')}
          aria-label="画面を縮小"
        >
          −
        </button>
        <output aria-label="表示倍率">{percent}%</output>
        <button
          type="button"
          className="settings-secondary-button"
          disabled={percent === MAX_ZOOM}
          onClick={() => changeZoom('in')}
          aria-label="画面を拡大"
        >
          ＋
        </button>
        <button
          type="button"
          className="settings-secondary-button"
          disabled={percent === 100}
          onClick={() => changeZoom('reset')}
        >
          100% に戻す
        </button>
      </div>
      <p className="settings-hint">
        拡大 {key} ＋ · 縮小 {key} − · 等倍 {key} 0
      </p>
    </fieldset>
  );
}
