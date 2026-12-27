import { Component, lazy, Suspense, type ReactNode } from 'react';

const Visual = lazy(() => import('./Visual'));

export class VisualBoundary extends Component<{
  children: ReactNode;
  fallback?: ReactNode;
  onError?: () => void;
}> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onError?.();
  }
  render() {
    return this.state.failed ? (this.props.fallback ?? null) : this.props.children;
  }
}

export function VisualBlock({
  source,
  code,
  overBudget,
}: {
  source: string;
  code: ReactNode;
  overBudget: boolean;
}) {
  const fallback = (reason: string) => (
    <div className="md-pre-wrap">
      <div className="visual-reason">{reason}</div>
      <pre>{code}</pre>
    </div>
  );
  if (overBudget) return fallback('この回答で表示できる図の上限を超えています。');
  return (
    <VisualBoundary key={source} fallback={fallback('図を表示できません。')}>
      <Suspense fallback={<p>図を準備しています</p>}>
        <Visual source={source} fallback={fallback} />
      </Suspense>
    </VisualBoundary>
  );
}
