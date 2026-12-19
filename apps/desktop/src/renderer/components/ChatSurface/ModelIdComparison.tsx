import { isComparisonModelId } from '@sprint-coder/contracts';

// Only for a successful turn's pre-screened IDs. A resolved model can be a fallback.
export function ModelIdComparison({
  selected,
  reported,
}: {
  selected: string | null;
  reported: string | null | undefined;
}) {
  if (reported === undefined) return null;
  const selection = isComparisonModelId(selected) ? selected : null;
  const report = isComparisonModelId(reported) ? reported : null;
  const comparison =
    selection === null || report === null
      ? '照合できず'
      : selection === report
        ? 'IDが一致'
        : 'IDが異なります';

  return (
    <p className="sys-notice" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
      送信時の選択 <bdi>{selection ?? '確認できず'}</bdi> · サーバー報告{' '}
      <bdi>{report ?? '確認できず'}</bdi> · {comparison} · 素性は未確認
    </p>
  );
}
