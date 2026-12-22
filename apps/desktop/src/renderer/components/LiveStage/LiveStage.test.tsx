// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  LiveStage as LiveStageState,
  LiveStageLane,
  LiveStagePhase,
} from '../../lib/live-stage';
import type { ApprovalSummary } from '../../types/sprint-coder';
import { LiveStage, type LiveStageProps } from './LiveStage';
import { StageStart } from './StageStart';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MINUTE = 60_000;
const t0 = new Date(2026, 11, 22, 13, 20).getTime();

const lane = (id: string, overrides: Partial<LiveStageLane> = {}): LiveStageLane => ({
  id,
  parentId: id === 'leader' ? null : 'leader',
  name: id === 'leader' ? 'Leader' : id,
  role: id === 'leader' ? 'leader' : 'worker',
  provider: null,
  model: 'Codex',
  status: 'running',
  startedAt: t0,
  endedAt: null,
  latest: `${id} の作業`,
  marks: [],
  ...overrides,
});

function stage(phase: LiveStagePhase, overrides: Partial<LiveStageState> = {}): LiveStageState {
  const lanes = overrides.lanes ?? [
    lane('leader'),
    lane('読み取り', { status: 'completed', endedAt: t0 + 52 * MINUTE }),
    lane('通知', {
      marks: [{ kind: 'file', at: t0 + 30 * MINUTE, label: '編集 src/mail.ts', ok: null }],
    }),
  ];
  const artifacts = overrides.artifacts ?? [
    {
      id: 'file:通知::src/mail.ts',
      kind: 'file' as const,
      label: 'src/mail.ts',
      by: '通知',
      at: t0 + 30 * MINUTE,
      ok: null,
    },
    {
      id: 'check:1',
      kind: 'check' as const,
      label: 'npm test',
      by: null,
      at: t0 + 40 * MINUTE,
      ok: true,
    },
  ];
  return {
    title: '経費の申請に承認依頼を足す',
    startedAt: t0,
    endedAt: null,
    phase,
    lanes,
    artifacts,
    approvals: [],
    counts: {
      lanes: lanes.length,
      running: 0,
      waiting: 0,
      paused: 0,
      completed: 0,
      failed: 0,
      stopped: 0,
      assignments: 2,
      assignmentsCompleted: 1,
      files: artifacts.filter(({ kind }) => kind === 'file').length,
      checks: artifacts.filter(({ kind }) => kind === 'check').length,
      checksPassed: artifacts.filter(({ kind, ok }) => kind === 'check' && ok === true).length,
      checksFailed: artifacts.filter(({ kind, ok }) => kind === 'check' && ok === false).length,
      images: 0,
      approvals: 0,
    },
    ...overrides,
  };
}

const approval = {
  id: 'approval-1',
  taskId: 'task',
  turnId: 'turn-1',
  callId: 'call-1',
  toolName: 'run_command',
  state: 'pending',
  decision: null,
  revision: 0,
  policyEpoch: 1,
  risk: 'medium',
  impact: 'workspace',
  capability: 'command.run',
  challenge: 'challenge',
  reason: 'メールを送る部品を入れます',
  target: 'npm install nodemailer',
  execution: 'npm install nodemailer',
  createdAt: new Date(t0 + 44 * MINUTE).toISOString(),
  expiresAt: new Date(Date.now() + 60 * MINUTE).toISOString(),
  requester: { label: '通知' },
} as unknown as ApprovalSummary;

let root: Root;
let container: HTMLDivElement;
const handlers = {
  onDecision: vi.fn(),
  onStop: vi.fn(),
  onBack: vi.fn(),
  onContinue: vi.fn(),
  onResume: vi.fn(),
};

function render(state: LiveStageState, overrides: Partial<LiveStageProps> = {}) {
  act(() =>
    root.render(
      <LiveStage
        stage={state}
        approvals={[]}
        resolving={{}}
        theme="black"
        motion="calm"
        canStop
        {...handlers}
        {...overrides}
      />,
    ),
  );
}

const text = () => container.textContent ?? '';
const click = (selector: string) =>
  act(() => container.querySelector<HTMLElement>(selector)!.click());

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  for (const handler of Object.values(handlers)) handler.mockClear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('LiveStage', () => {
  it('shows running work from the records, with no percentage and no finish time', () => {
    render(stage('running'));
    expect(container.querySelector('[data-testid="live-stage"]')!.getAttribute('data-phase')).toBe(
      'running',
    );
    expect(container.querySelectorAll('[data-stage-row]')).toHaveLength(3);
    expect(text()).toContain('終わった担当1/ 2');
    expect(text()).toContain('届いた成果2');
    expect(text()).toContain('画像 0 · ファイル 1 · コマンド 1');
    expect(text()).toContain('変わったファイル · 通知 · 13:50');
    expect(text()).toContain('空の明るさ ＝ 終わった担当の割合（1 / 2）');
    expect(text()).not.toMatch(/%|％|完成予定|残り時間|file|命令/u);
    // The picture is decoration; the list of lanes carries the same facts as text.
    expect(container.querySelector('canvas')!.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('[role="status"]')!.textContent).toContain(
      '担当 2 のうち 1 が終了',
    );
  });

  it('stops through the caller, and goes back to the conversation in one step', () => {
    render(stage('running'));
    click('[data-testid="live-stage-stop"]');
    expect(handlers.onStop).toHaveBeenCalledTimes(1);
    click('[data-testid="live-stage-back"]');
    expect(handlers.onBack).toHaveBeenCalledTimes(1);
    act(() => {
      container
        .querySelector<HTMLElement>('[data-testid="live-stage"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(handlers.onBack).toHaveBeenCalledTimes(2);
    render(stage('running'), { canStop: false });
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="live-stage-stop"]')!.disabled,
    ).toBe(true);
  });

  it("answers an approval on the app's own card, allow and deny side by side", () => {
    render(
      stage('waiting', {
        approvals: [
          {
            id: 'approval-1',
            by: '通知',
            requester: '通知',
            label: approval.reason,
            target: approval.target,
            at: t0 + 44 * MINUTE,
            expiresAt: null,
          },
        ],
      }),
      { approvals: [approval] },
    );
    const card = container.querySelector('[data-testid="approval-card"]')!;
    expect(card).not.toBeNull();
    expect(card.closest('[data-stage-approval]')).not.toBeNull();
    expect(text()).toContain('承認待ち 1件');
    const actions = card.querySelector('.approval-card__actions')!;
    expect(actions.querySelector('[data-testid="approval-deny"]')).not.toBeNull();
    expect(actions.querySelector('[data-testid="approval-allow-once"]')).not.toBeNull();
    click('[data-testid="approval-deny"]');
    expect(handlers.onDecision).toHaveBeenCalledWith('approval-1', 'deny', undefined, undefined);
    click('[data-testid="approval-allow-once"]');
    expect(handlers.onDecision).toHaveBeenLastCalledWith(
      'approval-1',
      'allow_once',
      undefined,
      undefined,
    );
  });

  it('opens one lane for its recent activity, and a solo Turn has it open from the start', () => {
    render(stage('running'));
    expect(container.querySelector('.ls-log')).toBeNull();
    act(() => container.querySelectorAll<HTMLElement>('[data-stage-row]')[2]!.click());
    expect(container.querySelector('.ls-log')!.textContent).toContain(
      '13:50ファイル 編集 src/mail.ts',
    );
    expect(container.querySelectorAll('[data-stage-row]')[2]!.getAttribute('aria-expanded')).toBe(
      'true',
    );

    render(stage('running', { lanes: [lane('leader')] }));
    expect(container.querySelector('.ls-log')).not.toBeNull();
    expect(text()).toContain('空は、作業が終わると明けます');
    expect(text()).toContain('実行したコマンド1すべて合格');
  });

  it('sums up completed work and offers the way back', () => {
    render(stage('completed', { endedAt: t0 + 96 * MINUTE }));
    expect(text()).toContain('完了 · 14:56');
    expect(text()).toContain('かかった時間1時間36分');
    expect(text()).toContain('確認（実行したコマンド）1件すべて合格');
    expect(text()).toContain('合格npm test');
    click('.ls-nexts .ls-btn:not(.is-primary)');
    expect(handlers.onContinue).toHaveBeenCalledTimes(1);
    click('.ls-nexts .ls-btn.is-primary');
    expect(handlers.onBack).toHaveBeenCalledTimes(1);
  });

  it('says where failed work stopped and leads back to resuming it', () => {
    render(
      stage('failed', {
        endedAt: t0 + 50 * MINUTE,
        lanes: [
          lane('leader', { status: 'failed' }),
          lane('読み取り', { status: 'completed', endedAt: t0 + 30 * MINUTE }),
          lane('確認', { status: 'failed', latest: 'テストが落ちました' }),
        ],
        artifacts: [
          {
            id: 'check:9',
            kind: 'check',
            label: 'npm test',
            by: null,
            at: t0 + 49 * MINUTE,
            ok: false,
          },
        ],
      }),
    );
    expect(text()).toContain('失敗で停止 · 14:10');
    expect(text()).toContain('Leader、確認が失敗して終わりました。');
    expect(text()).toContain('npm test\n不合格');
    expect(text()).toContain('確認失敗テストが落ちました');
    expect(text()).toContain('終わった担当1 / 2');
    click('[data-testid="live-stage-resume"]');
    expect(handlers.onResume).toHaveBeenCalledTimes(1);

    render(stage('stopped'));
    expect(text()).toContain('この作業は、終わる前に止まりました。');
  });

  it('says which Workers fell short of a completed Turn', () => {
    render(
      stage('completed', {
        endedAt: t0 + 96 * MINUTE,
        lanes: [
          lane('leader', { status: 'completed' }),
          lane('読み取り', { status: 'completed', endedAt: t0 + 30 * MINUTE }),
          lane('確認', { status: 'failed' }),
          lane('通知', { status: 'stopped' }),
        ],
      }),
    );
    expect(text()).not.toContain('完了 · 14:56');
    expect(text()).toContain('終了 · 14:56');
    expect(container.querySelector('[data-testid="live-stage-shortfall"]')!.textContent).toContain(
      '失敗した担当 1 · 止まった担当 1',
    );
    expect(container.querySelector('[role="status"]')!.textContent).toBe(
      '終了しました。失敗した担当 1 · 止まった担当 1。',
    );
    expect(text()).toContain('終わった担当1 / 3');
    const crew = [...container.querySelectorAll('.ls-crew li')].map((item) => [
      item.querySelector('b')!.textContent,
      item.querySelector('em')!.textContent,
    ]);
    expect(crew).toEqual([
      ['確認', '失敗'],
      ['通知', '停止'],
      ['Leader', '終了'],
      ['読み取り', '終了'],
    ]);
  });

  it('says parked work waits for a resume, and leads to where it is resumed', () => {
    const onOpenTeam = vi.fn();
    vi.useFakeTimers();
    try {
      render(
        stage('paused', {
          lanes: [
            lane('leader', { status: 'completed', endedAt: t0 + 20 * MINUTE }),
            lane('通知', { status: 'paused', latest: '再開待ち' }),
          ],
        }),
        { onOpenTeam },
      );
      expect(text()).toContain('再開を待っています');
      expect(text()).toContain('通知は、再開されるまで進みません。いまは誰も作業していません。');
      expect(container.querySelector('[data-testid="live-stage-stop"]')).toBeNull();
      // Nothing is going on, so no clock runs: the length stays where the records end.
      const before = text();
      act(() => vi.advanceTimersByTime(5 * MINUTE));
      expect(text()).toBe(before);
      click('[data-testid="live-stage-resume-team"]');
      expect(onOpenTeam).toHaveBeenCalledTimes(1);
      click('[data-testid="live-stage-back"]');
      expect(handlers.onBack).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows short lines for a hundred lanes', () => {
    render(
      stage('running', {
        lanes: [
          lane('leader'),
          ...Array.from({ length: 100 }, (_, index) => lane(`担当-${index}`)),
        ],
      }),
    );
    expect(container.querySelectorAll('[data-stage-row]')).toHaveLength(101);
    expect(container.querySelector('.ls-rows')!.classList.contains('is-compact')).toBe(true);
  });
});

describe('StageStart', () => {
  it('offers four examples that only hand their text over', () => {
    const onPick = vi.fn();
    act(() => root.render(<StageStart kind="workspace" lead="頼んでください。" onPick={onPick} />));
    expect(container.querySelector('h2')!.textContent).toBe('何を任せますか');
    const examples = container.querySelectorAll<HTMLButtonElement>('[data-testid="stage-example"]');
    expect(examples).toHaveLength(4);
    act(() => examples[0]!.click());
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0]![0]).toContain('不具合');
    expect(text()).toContain('選ぶと入力欄に入ります。送信はされません。');
    // The product's own mark, not a redrawn one.
    expect(container.querySelector('.stage-start-mark img')).not.toBeNull();
  });
});
