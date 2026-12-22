import { useEffect, useId, useRef, useState } from 'react';

type SettingsApi = NonNullable<Window['sprintCoder']>['settings'];

// 古い preload にはこの設定が無い。押した時に失敗させず、選べない表示にする。
function autoContinueApi(): SettingsApi | null {
  const settings = typeof window === 'undefined' ? undefined : window.sprintCoder?.settings;
  if (
    settings === undefined ||
    typeof settings.getTeamAutoContinue !== 'function' ||
    typeof settings.setTeamAutoContinue !== 'function'
  )
    return null;
  return settings;
}

/** 担当の作業が終わった後に、アプリが自動で続けるか。選ぶとすぐ保存する。 */
export function TeamAutoContinueSetting({ active }: { active: boolean }) {
  const uid = useId();
  const [api] = useState(autoContinueApi);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  // 遅れて届いた古い返事で、新しい値を上書きしない。
  const generation = useRef(0);
  const inFlight = useRef(false);

  useEffect(() => {
    if (!active || api === null) return;
    const request = ++generation.current;
    void (async () => {
      try {
        const result = await api.getTeamAutoContinue();
        if (request !== generation.current) return;
        setEnabled(result.enabled);
        setError(null);
      } catch {
        if (request === generation.current)
          setError('設定を読み込めませんでした。設定を開き直してください。');
      }
    })();
    return () => {
      if (request === generation.current) generation.current += 1;
    };
  }, [active, api]);

  async function save(next: boolean): Promise<void> {
    if (api === null || inFlight.current) return;
    const request = ++generation.current;
    const previous = enabled;
    inFlight.current = true;
    setEnabled(next);
    setBusy(true);
    setError(null);
    setStatus('');
    try {
      const result = await api.setTeamAutoContinue({ enabled: next });
      if (request !== generation.current) return;
      setEnabled(result.enabled);
      setStatus(result.enabled ? '自動で続けるようにしました。' : '自動で続けないようにしました。');
    } catch {
      if (request !== generation.current) return;
      setEnabled(previous);
      setError('設定を保存できませんでした。直前の値に戻しました。');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const disabled = api === null || busy || enabled === null;
  return (
    <fieldset className="settings-group" aria-busy={busy}>
      <legend>作業の続き</legend>
      <label
        className={`settings-skill-row${disabled ? ' disabled' : ''}`}
        data-testid="settings-team-auto-continue"
      >
        <input
          type="checkbox"
          checked={enabled ?? false}
          disabled={disabled}
          aria-describedby={`${uid}-hint`}
          onChange={(event) => void save(event.target.checked)}
        />
        <span>担当の作業が終わったら、自動で続ける</span>
      </label>
      <p id={`${uid}-hint`} className="settings-hint">
        回答が終わった後に担当の作業が片付くと、結果の確認とまとめを自動で始めます。停止した時は、「続ける」を押すまで始めません。
      </p>
      {api === null && <p className="settings-hint">この環境では変更できません。</p>}
      {error !== null && (
        <p className="settings-skill-error" role="alert">
          {error}
        </p>
      )}
      <p className="sr-only" role="status" aria-live="polite">
        {status}
      </p>
    </fieldset>
  );
}
