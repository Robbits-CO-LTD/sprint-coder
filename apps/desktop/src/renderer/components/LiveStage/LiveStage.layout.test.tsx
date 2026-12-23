// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { LiveStage as LiveStageState } from '../../lib/live-stage';
import { LiveStage } from './LiveStage';

// The canvas draws each lane's line at the row height it last measured: what is checked here is
// that it is asked to measure again once the rows are on screen.
const invalidate = vi.hoisted(() => vi.fn());
vi.mock('./StageCanvas', async () => {
  const { useImperativeHandle } = await import('react');
  return {
    StageCanvas: ({ ref }: { ref: React.Ref<{ invalidate(): void }> }) => {
      useImperativeHandle(ref, () => ({ invalidate }), []);
      return null;
    },
  };
});

const stage: LiveStageState = {
  title: 't',
  startedAt: 0,
  endedAt: null,
  phase: 'running',
  failureReason: null,
  deadlineReached: false,
  followUp: false,
  lanes: [],
  artifacts: [],
  unnamedFiles: [],
  approvals: [],
  counts: {
    lanes: 0,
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
};

it('measures the rows again when the view over time is first shown', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  const noop = () => {};
  act(() =>
    root.render(
      <LiveStage
        stage={stage}
        approvals={[]}
        resolving={{}}
        theme="black"
        motion="calm"
        canStop
        onDecision={noop}
        onStop={noop}
        onBack={noop}
        onContinue={noop}
        onResume={noop}
      />,
    ),
  );
  invalidate.mockClear();
  act(() => container.querySelector<HTMLElement>('[data-testid="live-stage-mode-time"]')!.click());
  expect(invalidate).toHaveBeenCalled();
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
