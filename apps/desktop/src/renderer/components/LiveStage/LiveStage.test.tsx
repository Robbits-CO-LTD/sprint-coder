// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  LiveStage as LiveStageState,
  LiveStageLane,
  LiveStagePhase,
} from '../../lib/live-stage';
import type { TeamAutoContinueState } from '@sprint-coder/contracts';
import type { ApprovalSummary } from '../../types/sprint-coder';
import { LiveStage, type LiveStageProps } from './LiveStage';
import { StageStart } from './StageStart';
import { STAGE_IMAGE_CACHE_LIMIT, stageImageCache } from './stage-image-cache';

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
  quietSince: null,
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
      exitCode: null,
    },
    {
      id: 'check:1',
      kind: 'check' as const,
      label: 'npm test',
      by: null,
      at: t0 + 40 * MINUTE,
      ok: true,
      exitCode: 0,
    },
  ];
  return {
    title: '経費の申請に承認依頼を足す',
    startedAt: t0,
    endedAt: null,
    phase,
    failureReason: null,
    deadlineReached: false,
    followUp: false,
    lanes,
    artifacts,
    unnamedFiles: [],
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
/** The lanes over time: the other way to look at work in progress. */
const byTime = () => click('[data-testid="live-stage-mode-time"]');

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
    // Work in progress opens as the picture of how the work hangs together.
    expect(container.querySelector('[data-testid="live-stage"] .stage-graph')).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="live-stage-mode-graph"]')!
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(container.querySelector('.stage-graph [data-node="leader"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-stage-row]')).toHaveLength(0);
    expect(text()).toContain('終わった担当1/ 2');
    expect(text()).toContain('届いた成果2');
    expect(text()).toContain('空の明るさ ＝ 終わった担当の割合（1 / 2）');
    expect(text()).not.toMatch(/%|％|完成予定|残り時間|ノード/u);
    // What has arrived is one press away, and closes again.
    expect(container.querySelector('.ls-shelf')).toBeNull();
    click('[data-testid="live-stage-shelf-toggle"]');
    expect(text()).toContain('画像 0 · ファイル 1 · コマンド 1');
    expect(text()).toContain('変わったファイル · 通知 · 13:50');
    click('[data-testid="live-stage-shelf-toggle"]');
    expect(container.querySelector('.ls-shelf')).toBeNull();
    // The lanes over time are the other way to look at it.
    byTime();
    expect(container.querySelector('.stage-graph')).toBeNull();
    expect(container.querySelectorAll('[data-stage-row]')).toHaveLength(3);
    click('[data-testid="live-stage-shelf-toggle"]');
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
    expect(card.closest('.ls-side:not(.is-shut) .ls-approvals')).not.toBeNull();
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
    byTime();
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
    expect(text()).toContain('実行したコマンド1すべて正常終了');
  });

  it('closes what is selected in the picture before Escape leaves the stage', () => {
    render(stage('running'));
    click('.stage-graph [data-node="leader"]');
    expect(container.querySelector('.ls-detail-slot .sg-detail')).not.toBeNull();
    expect(container.querySelector('.ls-side')!.classList.contains('is-shut')).toBe(false);
    const escape = () =>
      act(() => {
        container
          .querySelector<HTMLElement>('.stage-graph [data-node="leader"]')!
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
    escape();
    expect(container.querySelector('.sg-detail')).toBeNull();
    expect(container.querySelector('.ls-side')!.classList.contains('is-shut')).toBe(true);
    expect(handlers.onBack).not.toHaveBeenCalled();
    escape();
    expect(handlers.onBack).toHaveBeenCalledTimes(1);
  });

  it.each(['completed', 'failed'] as const)(
    'keeps what was made or why it stopped first when %s, with the picture one press away',
    (phase) => {
      render(stage(phase));
      expect(container.querySelector('.stage-graph')).toBeNull();
      click('[data-testid="live-stage-show-graph"]');
      expect(container.querySelector('.stage-graph [data-node="leader"]')).not.toBeNull();
      // Ended work is not stopped, and says how it ended.
      expect(container.querySelector('[data-testid="live-stage-stop"]')).toBeNull();
      expect(container.querySelector('.ls-top .ls-eyebrow')!.textContent).toContain(
        phase === 'completed' ? '完了' : '失敗',
      );
      click('[data-testid="live-stage-hide-graph"]');
      expect(container.querySelector('.stage-graph')).toBeNull();
      expect(container.querySelector('[data-testid="live-stage-show-graph"]')).not.toBeNull();
    },
  );

  it('sums up completed work and offers the way back', () => {
    render(stage('completed', { endedAt: t0 + 96 * MINUTE }));
    expect(text()).toContain('完了 · 14:56');
    expect(text()).toContain('かかった時間1時間36分');
    expect(text()).toContain('実行したコマンド1件すべて正常終了');
    expect(text()).toContain('npm test正常終了');
    // A command that ran is a fact about the command: the stage passes no verdict on the work.
    expect(text()).not.toMatch(/合格|確認の結果|確認（/u);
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
            exitCode: 1,
          },
        ],
      }),
    );
    expect(text()).toContain('失敗で停止 · 14:10');
    // No reason is on record: the stage says so, and does not offer the failed command as one.
    const why = container.querySelector('.ls-card.is-why')!;
    expect(why.textContent).toContain(
      '止まった理由処理に失敗しました。履歴には原因の記載がありません。',
    );
    expect(why.textContent).toContain('失敗で終わった担当：確認');
    expect(why.textContent).not.toContain('npm test');
    // The command is a fact of its own, in its own place.
    expect(container.querySelector('[data-testid="live-stage-commands"]')!.textContent).toBe(
      '実行したコマンド1件npm testエラー終了（コード 1）',
    );
    expect(text()).not.toMatch(/合格/u);
    expect(text()).toContain('確認失敗テストが落ちました');
    expect(text()).toContain('終わった担当1 / 2');
    click('[data-testid="live-stage-resume"]');
    expect(handlers.onResume).toHaveBeenCalledTimes(1);

    render(stage('stopped'));
    expect(text()).toContain('この作業は、終わる前に止まりました。');
  });

  it('gives the recorded reason of a failure in the words the conversation uses', () => {
    render(
      stage('failed', {
        failureReason: 'cli_missing',
        lanes: [lane('leader', { status: 'failed' })],
        artifacts: [],
      }),
    );
    expect(container.querySelector('[data-testid="live-stage-failure"]')!.textContent).toBe(
      '選択したCLIが見つかりません。CLIをインストールして、もう一度お試しください。',
    );
    expect(text()).toContain('実行したコマンドの記録はありません。');

    // Workers failed and the Leader's Turn did not: nothing is recorded as the reason.
    render(
      stage('failed', {
        lanes: [lane('leader', { status: null }), lane('確認', { status: 'failed' })],
        artifacts: [],
      }),
    );
    expect(container.querySelector('[data-testid="live-stage-failure"]')!.textContent).toBe(
      '止まった理由は記録にありません。',
    );
  });

  it('tells a persistent-mode deadline as the conversation does, not as a failure without a cause', () => {
    render(
      stage('failed', {
        deadlineReached: true,
        lanes: [lane('leader', { status: 'failed' })],
        artifacts: [],
      }),
    );
    expect(container.querySelector('.ls-eyebrow')!.textContent).toContain(
      '持続モード · 期限に到達',
    );
    expect(container.querySelector('[data-testid="live-stage-failure"]')!.textContent).toBe(
      '持続モードの期限に到達しました。',
    );
    expect(container.querySelector('[role="status"]')!.textContent).toBe(
      '持続モード · 期限に到達。',
    );
    expect(text()).not.toContain('失敗で停止');
    expect(text()).not.toContain('履歴には原因の記載がありません');
  });

  it('opens an approval on its card, never on a button a held key would press', () => {
    const shown: Element[] = [];
    const scrollIntoView = vi.fn(function (this: Element) {
      shown.push(this);
    });
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });
    try {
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
      const card = container.querySelector<HTMLElement>('[data-testid="approval-card"]')!;
      const slot = container.querySelector<HTMLElement>('.ls-detail-slot')!;
      const enter = () =>
        act(() => {
          for (const type of ['keydown', 'keydown', 'keyup'])
            document.activeElement!.dispatchEvent(
              new KeyboardEvent(type, { key: 'Enter', bubbles: true, cancelable: true }),
            );
          // What a browser does with Enter on a button.
          if (document.activeElement instanceof HTMLButtonElement) document.activeElement.click();
        });

      // The line of things to see first: the box is selected, and its card is what is shown.
      container.querySelector<HTMLElement>('[data-testid="live-stage"]')!.focus();
      shown.length = 0;
      click('.sg-attention .sg-chip.is-approval');
      expect(container.querySelector('[data-testid="stage-graph-detail"]')).not.toBeNull();
      expect(document.activeElement).toBe(card);
      expect(shown).toEqual([card.closest('.ls-approval')]);
      enter();
      expect(handlers.onDecision).not.toHaveBeenCalled();

      // From the details the same.
      const see = [...container.querySelectorAll<HTMLElement>('.sg-act')].find((button) =>
        button.textContent!.includes('承認を見る'),
      )!;
      act(() => see.click());
      expect(document.activeElement).toBe(card);
      enter();
      expect(handlers.onDecision).not.toHaveBeenCalled();

      // A box that is pressed has its details brought into sight, under the cards.
      shown.length = 0;
      click('[data-node="leader"]');
      expect(container.querySelector('[data-testid="stage-graph-detail"]')).not.toBeNull();
      expect(shown).toEqual([slot]);
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('shows what the app failed to do over any view, where it is read out, and lets it be closed', () => {
    const onDismissError = vi.fn();
    render(stage('running'));
    expect(container.querySelector('[data-testid="live-stage-error"]')).toBeNull();
    for (const phase of ['running', 'completed', 'failed'] as const) {
      render(stage(phase), { error: '停止できませんでした。', onDismissError });
      const bar = container.querySelector<HTMLElement>('[data-testid="live-stage-error"]')!;
      expect(bar.getAttribute('role')).toBe('alert');
      expect(bar.textContent).toContain('停止できませんでした。');
      // On the stage itself, which is neither hidden nor inert.
      expect(bar.closest('[data-testid="live-stage"]')).not.toBeNull();
      // Over the picture it lies on it, so no box moves; what the work left behind makes room.
      expect(bar.classList.contains('is-over-picture')).toBe(phase === 'running');
    }
    click('[data-testid="live-stage-error"] button');
    expect(onDismissError).toHaveBeenCalledTimes(1);
    render(stage('failed'), { error: null, onDismissError });
    expect(container.querySelector('[data-testid="live-stage-error"]')).toBeNull();
  });

  it('30 分動きの無い担当には、同じ知らせの中に止めるボタンを出す', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(t0 + 60 * MINUTE);
      const onStopWorker = vi.fn();
      const quiet = (minutes: number) =>
        stage('running', {
          lanes: [lane('leader'), lane('通知', { quietSince: t0 + (60 - minutes) * MINUTE })],
        });
      render(quiet(29), { onStopWorker });
      byTime();
      expect(container.querySelector('[data-testid="live-stage-quiet-stop"]')).toBeNull();

      render(quiet(31), { onStopWorker });
      const bars = container.querySelectorAll('[data-testid="live-stage-quiet"]');
      expect(bars).toHaveLength(1);
      expect(bars[0]!.textContent).toContain('担当「通知」から31分間、動きがありません。');
      click('[data-testid="live-stage-quiet-stop"]');
      expect(onStopWorker).toHaveBeenCalledExactlyOnceWith('通知');

      // 止める手段が無ければ、ボタンは出さない。
      render(quiet(31));
      expect(container.querySelector('[data-testid="live-stage-quiet-stop"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('上限のことで人を待っている物の知らせを、ほかの知らせと同じ帯に出す', () => {
    render(stage('running'), { limitNotice: <p data-testid="limit-sample">上限の知らせ</p> });
    const sample = container.querySelector('[data-testid="limit-sample"]')!;
    expect(sample.closest('.ls-bars')).not.toBeNull();
    render(stage('running'), { limitNotice: null });
    expect(container.querySelector('.ls-bars')).toBeNull();
  });

  it('says a lane has gone silent on its row, above the lanes and to a screen reader', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(t0 + 30 * MINUTE);
      render(
        stage('running', {
          lanes: [
            lane('leader'),
            lane('読み取り', { quietSince: t0 + 25 * MINUTE }),
            lane('通知', { quietSince: t0 + 18 * MINUTE }),
          ],
        }),
      );
      // The picture says it on its line of things to see first, with no bar that would move it.
      expect(container.querySelector('[data-testid="live-stage-quiet"]')).toBeNull();
      expect(
        [...container.querySelectorAll('.sg-attention .sg-chip')].map((chip) => chip.textContent),
      ).toEqual(['反応なし 5分読み取り', '反応なし 12分通知']);
      byTime();
      // The longest silence speaks at the top, in the words the conversation uses for a Worker.
      expect(container.querySelector('[data-testid="live-stage-quiet"]')!.textContent).toBe(
        '担当「通知」から12分間、新しい反応がありません。待つことも、Team画面で止めることもできます。',
      );
      const rows = [...container.querySelectorAll<HTMLElement>('[data-stage-row]')];
      expect(rows.map((row) => row.classList.contains('is-quiet'))).toEqual([false, true, true]);
      expect(rows[1]!.textContent).toContain('5分間、新しい反応がありません。');
      expect(rows[2]!.textContent).toContain('12分間、新しい反応がありません。');
      // A silent lane is not said to be going on.
      expect(rows[2]!.querySelector('.ls-now em')!.textContent).not.toContain('進行中');
      expect(container.querySelector('[role="status"]')!.textContent).toContain(
        '担当から新しい反応がしばらくありません。待つことも、Team画面で止めることもできます。',
      );

      render(stage('running', { lanes: [lane('leader', { quietSince: t0 + 27 * MINUTE })] }));
      expect(container.querySelector('[data-testid="live-stage-quiet"]')!.textContent).toBe(
        '3分間、新しい反応がありません。待つことも、停止することもできます。',
      );
      expect(container.querySelector('[role="status"]')!.textContent).toContain(
        '新しい反応がしばらくありません。待つことも、停止することもできます。',
      );

      // A lane that waits on an approval waits on the person: its row says that, not silence.
      render(
        stage('waiting', {
          lanes: [
            lane('leader'),
            lane('通知', { status: 'waiting', quietSince: t0 + 18 * MINUTE }),
          ],
          approvals: [
            {
              id: 'approval-1',
              by: '通知',
              requester: '通知',
              label: approval.reason,
              target: approval.target,
              at: t0 + 20 * MINUTE,
              expiresAt: null,
            },
          ],
        }),
        { approvals: [approval] },
      );
      expect(container.querySelector('[data-testid="live-stage-quiet"]')).toBeNull();
      expect(
        container.querySelectorAll('[data-stage-row]')[1]!.querySelector('.ls-now em')!.textContent,
      ).toBe('承認待ち');

      render(stage('running'));
      expect(container.querySelector('[data-testid="live-stage-quiet"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes the focus back when answering an approval or a change of view drops it', () => {
    const waiting = stage('waiting', {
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
    });
    render(waiting, { approvals: [approval] });
    const root = () => container.querySelector<HTMLElement>('[data-testid="live-stage"]')!;
    const allow = container.querySelector<HTMLElement>('[data-testid="approval-allow-once"]')!;
    allow.focus();
    expect(document.activeElement).toBe(allow);
    // The answered card leaves the screen, and the focus with it.
    render(stage('running'));
    expect(document.activeElement).toBe(root());
    act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(handlers.onBack).toHaveBeenCalledTimes(1);

    // The work ends under a focused control of the running view.
    container.querySelector<HTMLElement>('[data-testid="live-stage-stop"]')!.focus();
    render(stage('completed', { endedAt: t0 + 96 * MINUTE }));
    expect(document.activeElement).toBe(root());

    // A control that still holds the focus keeps it.
    const back = container.querySelector<HTMLElement>('[data-testid="live-stage-back"]')!;
    back.focus();
    render(stage('completed', { endedAt: t0 + 97 * MINUTE }));
    expect(document.activeElement).toBe(back);
  });

  it('takes the focus back while an answer or a stop is being saved, and after it failed', () => {
    const waiting = stage('waiting', {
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
    });
    const root = () => container.querySelector<HTMLElement>('[data-testid="live-stage"]')!;
    const escape = () =>
      act(() => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
      });
    render(waiting, { approvals: [approval] });
    const deny = container.querySelector<HTMLButtonElement>('[data-testid="approval-deny"]')!;
    deny.focus();
    // Pressed: the button is disabled while the answer is saved. Neither the phase nor the
    // approval has changed.
    render(waiting, { approvals: [approval], resolving: { 'approval-1': true } });
    expect(deny.disabled).toBe(true);
    expect(document.activeElement).toBe(root());
    // The save failed: the same card is back, and the focus is still on the stage.
    render(waiting, { approvals: [approval], resolving: {} });
    expect(deny.disabled).toBe(false);
    expect(document.activeElement).toBe(root());
    escape();
    expect(handlers.onBack).toHaveBeenCalledTimes(1);

    // The same for the stop: disabled while it stops, back when stopping failed.
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="live-stage-stop"]')!;
    stop.focus();
    render(waiting, { approvals: [approval], canStop: false });
    expect(stop.disabled).toBe(true);
    expect(document.activeElement).toBe(root());
    // A browser drops the focus of a disabled control to the document.
    act(() => (document.activeElement as HTMLElement).blur());
    expect(document.activeElement).toBe(document.body);
    render(waiting, { approvals: [approval], canStop: true, error: '停止できませんでした。' });
    expect(document.activeElement).toBe(root());
    escape();
    expect(handlers.onBack).toHaveBeenCalledTimes(2);

    // Nothing is taken from a control outside the stage.
    const outside = document.createElement('input');
    document.body.append(outside);
    try {
      outside.focus();
      render(waiting, { approvals: [approval], canStop: false });
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it('says on every view what was removed, and counts what the record does not name', () => {
    const file = (by: string, label: string, deleted = false) => ({
      id: `file:${by}::${label}`,
      kind: 'file' as const,
      label,
      by,
      at: t0 + 30 * MINUTE,
      ok: null,
      exitCode: null,
      ...(deleted ? { deleted: true as const } : {}),
    });
    const solo = (phase: LiveStageState['phase'], overrides: Partial<LiveStageState>) => {
      const base = stage(phase, {
        lanes: [lane('leader', { status: phase === 'completed' ? 'completed' : 'failed' })],
        artifacts: [file('leader', 'app › old.ts', true)],
        ...overrides,
      });
      render({ ...base, counts: { ...base.counts, files: 1 } });
    };
    // Finished: the file, said to be gone, and one change.
    solo('completed', {});
    const made = container.querySelector('[data-testid="live-stage-made"]')!;
    expect(made.textContent).not.toContain('記録はありません');
    expect(made.querySelector('li')!.title).toBe('app › old.ts（削除）');
    expect(made.querySelector('li')!.textContent).toBe('old.ts削除 · app ›');
    expect(container.querySelector('.ls-stats')!.textContent).toContain('変わったファイル1');
    // Stopped: the same in its list.
    solo('failed', {});
    expect(container.querySelector('.ls-recs')!.textContent).toContain('app › old.ts');
    expect(container.querySelector('.ls-recs')!.textContent).toContain('削除したファイル');
    // Running: read out too.
    solo('running', { lanes: [lane('leader', { role: 'leader' })] });
    expect(container.querySelector('[role="status"]')!.textContent).toContain(
      '届いた成果 1件（削除したファイル 1件を含む）。',
    );

    // Counted without a name: in the number, on a line of its own, and never as a file.
    const lanes = [lane('leader', { status: 'completed' }), lane('通知', { status: 'completed' })];
    const counted = stage('completed', {
      lanes,
      artifacts: [file('通知', 'a.ts')],
      unnamedFiles: [{ by: '通知', count: 2, atLeast: true }],
    });
    render({ ...counted, counts: { ...counted.counts, files: 3 } });
    const group = container.querySelector('.ls-group')!;
    expect(group.querySelector('h4 span')!.textContent).toBe('3以上');
    expect(group.querySelectorAll('li')).toHaveLength(1);
    expect(group.querySelector('.ls-more')!.textContent).toBe(
      'ほか、名前の記録がないファイル 2件以上',
    );
    expect(container.querySelector('.ls-stats')!.textContent).toContain('変わったファイル3以上');
  });

  it('counts a removed file once, and marks unnamed files that never arrived', () => {
    const file = (by: string, label: string) => ({
      id: `file:${by}::${label}`,
      kind: 'file' as const,
      label,
      by,
      at: t0 + 30 * MINUTE,
      ok: null,
      exitCode: null,
      deleted: true as const,
    });
    const running = stage('running', {
      lanes: [lane('leader', { role: 'leader' }), lane('通知')],
      artifacts: [file('leader', 'game › old.ts'), file('通知', 'old.ts')],
    });
    render({ ...running, counts: { ...running.counts, files: 1 } });
    expect(container.querySelector('[role="status"]')!.textContent).toContain(
      '届いた成果 1件（削除したファイル 1件を含む）。',
    );

    const done = stage('completed', {
      lanes: [lane('leader', { status: 'completed' }), lane('通知', { status: 'completed' })],
      artifacts: [file('leader', 'a.ts')],
      unnamedFiles: [{ by: '通知', count: 2, atLeast: false, unmerged: true }],
    });
    render({ ...done, counts: { ...done.counts, files: 1, filesUnmerged: 2 } });
    expect(
      [...container.querySelectorAll('.ls-group .ls-more')].map((line) => line.textContent),
    ).toEqual(['ほか、名前の記録がないファイル 2件（未反映）']);
  });

  it('counts distinct files across the hidden lanes and adds their unnamed files', () => {
    const shown = Array.from({ length: 120 }, (_, i) => `visible-${i}.ts`);
    const labels = [...shown, 'app › src/a.ts', 'src\\a.ts', 'web › src/a.ts'];
    const lanes = labels.map((_, i) => lane(String(i), { status: 'completed' }));
    render(
      stage('completed', {
        lanes,
        artifacts: labels.map((label, i) => ({
          id: `file:${i}`,
          kind: 'file',
          label,
          by: lanes[i]!.id,
          at: t0,
          ok: null,
          exitCode: null,
        })),
        unnamedFiles: [
          { by: '120', count: 2, atLeast: false },
          { by: '121', count: 1, atLeast: true },
        ],
      }),
    );
    expect(container.querySelector('.ls-made-files > .ls-more')?.textContent).toBe(
      'ほか 担当 3（ファイル 5件以上）',
    );
  });

  it('makes what was made the subject of finished work: files under each lane, images first', () => {
    const file = (by: string, label: string) => ({
      id: `file:${by}::${label}`,
      kind: 'file' as const,
      label,
      by,
      at: t0 + 30 * MINUTE,
      ok: null,
      exitCode: null,
    });
    const done = [
      lane('leader', { status: 'completed' }),
      lane('読み取り', { status: 'completed', endedAt: t0 + 52 * MINUTE }),
      lane('通知', { status: 'completed', endedAt: t0 + 60 * MINUTE }),
    ];
    render(
      stage('completed', {
        endedAt: t0 + 96 * MINUTE,
        lanes: done,
        artifacts: [
          file('読み取り', 'src/receipt/scan.ts'),
          file('通知', 'src/mail/approval.ts'),
          file('読み取り', 'src/receipt/parse.ts'),
          {
            id: 'image:img-1',
            kind: 'image',
            label: '画像',
            by: 'leader',
            at: t0,
            ok: null,
            exitCode: null,
          },
        ],
      }),
    );
    const made = container.querySelector('[data-testid="live-stage-made"]')!;
    expect(made.classList.contains('has-images')).toBe(true);
    // The image comes before the files in the view.
    expect(made.firstElementChild!.classList.contains('ls-made-images')).toBe(true);
    expect(
      [...made.querySelectorAll('.ls-group')].map((group) => [
        group.querySelector('h4 b')!.textContent,
        [...group.querySelectorAll('li')].map((item) => item.getAttribute('title')),
      ]),
    ).toEqual([
      ['読み取り', ['src/receipt/scan.ts', 'src/receipt/parse.ts']],
      ['通知', ['src/mail/approval.ts']],
    ]);
    expect(made.querySelector('.ls-group code')!.textContent).toBe('scan.ts');
    // The sun keeps a strip of sky of its own under what was made.
    expect(container.querySelector('.ls-sunroom[data-stage-sun]')).not.toBeNull();

    // Nothing made: said plainly, with no empty frame and no invented result.
    render(stage('completed', { lanes: done, artifacts: [] }));
    expect(container.querySelector('[data-testid="live-stage-made"]')!.textContent).toBe(
      '変わったファイルと画像の記録はありません',
    );

    // One file by a solo Turn: no lane heading to repeat.
    render(
      stage('completed', {
        lanes: [lane('leader', { status: 'completed' })],
        artifacts: [file('leader', 'README.md')],
      }),
    );
    expect(container.querySelectorAll('.ls-group')).toHaveLength(1);
    expect(container.querySelector('.ls-group h4')).toBeNull();

    // A hundred lanes with a file each: every one is there, as short cards.
    const many = Array.from({ length: 100 }, (_, index) =>
      lane(`担当-${index}`, { status: 'completed' }),
    );
    render(
      stage('completed', {
        lanes: [lane('leader', { status: 'completed' }), ...many],
        artifacts: many.map(({ id }) => file(id, `src/pages/${id}.tsx`)),
      }),
    );
    expect(container.querySelectorAll('.ls-group')).toHaveLength(100);
    expect(container.querySelector('.ls-groups')!.classList.contains('is-dense')).toBe(true);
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
      ['まとめ役', '終了'],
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
    byTime();
    expect(container.querySelectorAll('[data-stage-row]')).toHaveLength(101);
    expect(container.querySelector('.ls-rows')!.classList.contains('is-compact')).toBe(true);
  });

  it('leads a hundred lanes with the ones at work, and keeps every name whole in its title', () => {
    const name = (index: number) => `画面 ${String(index).padStart(3, '0')} の文言を見直す`;
    render(
      stage('running', {
        lanes: [
          lane('leader'),
          ...Array.from({ length: 100 }, (_, index) =>
            lane(`w${index}`, {
              name: name(index),
              model: 'gpt-5.6-terra',
              status: index === 61 || index === 88 ? 'running' : 'completed',
            }),
          ),
        ],
      }),
    );
    byTime();
    const rows = [...container.querySelectorAll<HTMLElement>('[data-stage-row]')];
    expect(rows.slice(0, 4).map((row) => row.querySelector('.ls-who b')!.textContent)).toEqual([
      'まとめ役',
      name(61),
      name(88),
      name(0),
    ]);
    expect(rows[1]!.classList.contains('is-running')).toBe(true);
    expect(rows[1]!.querySelector('.ls-who')!.getAttribute('title')).toBe(
      `${name(61)}（担当 · gpt-5.6-terra）`,
    );
    // How each lane stands is written on its line, not only drawn.
    expect(rows[1]!.querySelector('.ls-now em')!.textContent).toBe('進行中');
    expect(rows[3]!.querySelector('.ls-now em')!.textContent).toBe('終了');
  });

  it('writes the approval card in Japanese, and an unknown value as it came', () => {
    const waiting = stage('waiting');
    render(waiting, {
      approvals: [
        {
          ...approval,
          toolName: 'exec_command',
          capability: 'shell.execute',
          impact: 'process',
          risk: 'high',
        } as unknown as ApprovalSummary,
      ],
    });
    const card = () => container.querySelector('[data-testid="approval-card"]')!;
    expect(card().querySelector('.approval-card__tool')!.textContent).toBe(
      'コマンドを実行 · コマンドの実行',
    );
    expect(card().querySelector('.approval-card__risk')!.textContent).toBe('危険度 高');
    expect(card().querySelector('.approval-card__risk')!.classList.contains('risk-high')).toBe(
      true,
    );
    expect(card().textContent).toContain('影響プロセスの実行');
    expect(card().textContent).not.toMatch(/exec_command|shell\.execute|process|high/u);

    render(waiting, { approvals: [approval] });
    expect(card().querySelector('.approval-card__tool')!.textContent).toBe(
      'コマンドを実行 · command.run',
    );
    expect(card().querySelector('.approval-card__risk')!.textContent).toBe('危険度 中');
    expect(card().textContent).toContain('影響作業フォルダー');
  });
});

describe('LiveStage between the Workers and the continuation the app begins by itself', () => {
  const control = vi.fn();
  const onAutoContinueChange = vi.fn();
  const pending = (
    view: TeamAutoContinueState['view'],
    hold: TeamAutoContinueState['hold'] = null,
    runningWorkers = 0,
  ): TeamAutoContinueState => ({ taskId: 'task', view, hold, runningWorkers });
  const done = () =>
    stage('completed', {
      endedAt: t0 + 96 * MINUTE,
      lanes: [
        lane('leader', { status: 'completed', endedAt: t0 + 96 * MINUTE }),
        lane('読み取り', { status: 'completed', endedAt: t0 + 52 * MINUTE }),
        lane('通知', { status: 'completed', endedAt: t0 + 90 * MINUTE }),
      ],
    });
  const root = () => container.querySelector('[data-testid="live-stage"]')!;
  const notice = () => container.querySelector('[data-testid="team-auto-continue"]');
  const spoken = () =>
    [...container.querySelectorAll('[role="status"]')].map((item) => item.textContent).join('\n');
  const press = async (word: string) => {
    const button = [...notice()!.querySelectorAll('button')].find(
      (item) => item.textContent === word,
    )!;
    await act(async () => button.click());
  };

  beforeEach(() => {
    control.mockReset().mockResolvedValue(pending('idle'));
    onAutoContinueChange.mockClear();
    Object.defineProperty(window, 'sprintCoder', {
      configurable: true,
      value: { teams: { controlAutoContinue: control } },
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(window, 'sprintCoder');
  });

  it('does not call the work complete while the app is about to go on, and lets it be stopped', async () => {
    render(done(), { autoContinue: pending('soon'), onAutoContinueChange });
    expect(root().getAttribute('data-phase')).toBe('waiting');
    // The picture stays: neither what was made, nor the sun of completed work.
    expect(container.querySelector('.ls-done')).toBeNull();
    expect(container.querySelector('[data-stage-sun]')).toBeNull();
    expect(container.querySelector('.stage-graph')).not.toBeNull();
    expect(container.querySelector('.ls-top .ls-eyebrow')!.textContent).toBe('まもなく続けます');
    expect(text()).not.toMatch(/完了|かかった時間/u);
    expect(spoken()).not.toMatch(/完了|進行中。/u);
    expect(spoken()).toContain('まもなく続けます。');
    // The conversation's own notice, with its own words and its own stop.
    expect(notice()!.textContent).toContain('担当の作業が終わりました。まもなく続けます。');
    // The one stop that does something is the notice's: nothing else is running.
    expect(container.querySelector('[data-testid="live-stage-stop"]')).toBeNull();
    await press('止める');
    expect(control).toHaveBeenCalledWith({ taskId: 'task', action: 'stop' });
    expect(onAutoContinueChange).toHaveBeenCalledWith(pending('idle'));
  });

  it('stays held when the stop is pressed twice, though the same button now goes on', async () => {
    const show = (autoContinue: TeamAutoContinueState) =>
      render(done(), { autoContinue, onAutoContinueChange: show });
    control.mockResolvedValue(pending('held', 'user_stop'));
    show(pending('soon'));
    for (const detail of [1, 2])
      await act(async () =>
        notice()!
          .querySelector('button')!
          .dispatchEvent(new MouseEvent('click', { bubbles: true, detail })),
      );
    expect(control.mock.calls).toEqual([[{ taskId: 'task', action: 'stop' }]]);
    expect(notice()!.textContent).toContain('停止したので、自動では続けません。');
    expect(root().getAttribute('data-phase')).toBe('paused');
  });

  it.each([
    ['user_stop', '停止したので、自動では続けません。'],
    ['restart', 'アプリを開き直したので、自動では続けていません。'],
    ['limit', '自動の続きが重なったので、いったん止めました。'],
    ['failed', '自動の続きが失敗したので、止めました。'],
  ] as const)(
    'says the continuation is held (%s) and why, and goes on when told',
    async (hold, why) => {
      render(done(), { autoContinue: pending('held', hold), onAutoContinueChange });
      expect(root().getAttribute('data-phase')).toBe('paused');
      expect(container.querySelector('.ls-done')).toBeNull();
      expect(container.querySelector('.ls-top .ls-eyebrow')!.textContent).toBe(
        '自動の続きを止めています',
      );
      expect(text()).not.toMatch(/完了|再開待ち/u);
      expect(spoken()).not.toMatch(/完了|進行中。/u);
      expect(notice()!.textContent).toContain(why);
      await press('続ける');
      expect(control).toHaveBeenCalledWith({ taskId: 'task', action: 'continue' });
    },
  );

  it('says a changed setting holds it, the same way', async () => {
    render(done(), { autoContinue: pending('changed'), onAutoContinueChange });
    expect(root().getAttribute('data-phase')).toBe('paused');
    expect(notice()!.textContent).toContain('設定が変わったため、自動では続けていません。');
    expect(text()).not.toContain('完了');
    await press('続ける');
    expect(control).toHaveBeenCalledWith({ taskId: 'task', action: 'continue' });
  });

  it('shows completed work as completed once nothing is pending', () => {
    for (const autoContinue of [pending('idle'), null, undefined]) {
      render(done(), { autoContinue });
      expect(root().getAttribute('data-phase')).toBe('completed');
      expect(container.querySelector('.ls-done')).not.toBeNull();
      expect(notice()).toBeNull();
      expect(text()).toContain('完了 · 14:56');
    }
  });

  it('keeps the notice on work that stopped or still runs, whose own view says how it stands', () => {
    render(stage('stopped', { endedAt: t0 + 96 * MINUTE }), {
      autoContinue: pending('held', 'user_stop'),
    });
    expect(root().getAttribute('data-phase')).toBe('stopped');
    expect(notice()!.textContent).toContain('停止したので、自動では続けません。');
    render(stage('running'), { autoContinue: pending('held', 'user_stop', 2) });
    expect(root().getAttribute('data-phase')).toBe('running');
    expect(notice()!.textContent).toContain('担当 2 人は動いています。');
    expect(container.querySelector('[data-testid="live-stage-stop"]')).not.toBeNull();
    expect(container.querySelector('.ls-top .ls-eyebrow')).toBeNull();
  });

  it.each(['failed', 'paused', 'stopped'] as const)(
    'asks nobody to resume work that %s while the app is about to go on by itself',
    (phase) => {
      const lanes = [
        lane('leader', { status: phase === 'paused' ? 'completed' : phase }),
        lane('読み取り', { status: 'completed', endedAt: t0 + 52 * MINUTE }),
        lane('通知', { status: phase === 'paused' ? 'paused' : 'completed' }),
      ];
      render(stage(phase, { endedAt: t0 + 96 * MINUTE, lanes }), {
        autoContinue: pending('soon'),
        onOpenTeam: vi.fn(),
      });
      expect(root().getAttribute('data-phase')).toBe('waiting');
      expect(container.querySelector('.stage-graph')).not.toBeNull();
      expect(container.querySelector('.ls-stopped')).toBeNull();
      expect(container.querySelector('.ls-top .ls-eyebrow')!.textContent).toBe('まもなく続けます');
      expect(text()).not.toMatch(/途中で止まりました|再開を待っています|会話に戻って再開する/u);
      expect(spoken()).not.toMatch(/止まりました|再開/u);
      // How it ended is not hidden: the one it happened to still says so.
      byTime();
      expect(text()).toContain({ failed: '失敗', paused: '再開待ち', stopped: '停止' }[phase]);
    },
  );

  it('offers one way to go on after a stop: the notice, not a resume the conversation hides', () => {
    const resume = () => container.querySelector('[data-testid="live-stage-resume"]');
    for (const phase of ['stopped', 'failed'] as const) {
      const ended = stage(phase, { endedAt: t0 + 96 * MINUTE });
      for (const held of [pending('held', 'user_stop'), pending('changed')]) {
        render(ended, { autoContinue: held });
        expect(root().getAttribute('data-phase')).toBe(phase);
        expect(notice()!.textContent).toContain('続ける');
        expect(resume()).toBeNull();
        expect(container.querySelector('[data-testid="live-stage-back"]')).not.toBeNull();
      }
      render(ended, { autoContinue: pending('idle') });
      expect(resume()).not.toBeNull();
    }
    // Resuming the parked work itself is another thing than going on without it.
    render(stage('paused'), { autoContinue: pending('held', 'restart'), onOpenTeam: vi.fn() });
    expect(container.querySelector('[data-testid="live-stage-resume-team"]')).not.toBeNull();
  });

  it('says the Leader goes on from the results in the Turn the app began for that', () => {
    render(stage('running', { followUp: true }));
    expect(spoken()).toContain('担当の結果を受けて、続きを進めています。');
    render(stage('running'));
    expect(spoken()).not.toContain('担当の結果');
  });
});

describe('how many are called 担当', () => {
  const crew = [
    lane('leader', { status: 'completed' }),
    lane('読み取り', { status: 'completed', endedAt: t0 + 52 * MINUTE }),
    lane('通知', { status: 'completed', endedAt: t0 + 60 * MINUTE }),
  ];

  it('never counts the one that leads them: head, summary and what is read out agree', () => {
    render(stage('running'));
    expect(container.querySelector('.ls-title p')!.textContent).toContain('担当 2 ·');
    expect(text()).toContain('終わった担当1/ 2');
    expect(container.querySelector('[role="status"]')!.textContent).toContain(
      '担当 2 のうち 1 が終了',
    );
    render(stage('completed', { endedAt: t0 + 96 * MINUTE, lanes: crew }));
    expect(container.querySelector('.ls-stats')!.textContent).toContain('担当2');
    const heads = [...container.querySelectorAll('.ls-ground h3')].map((h) => h.textContent);
    expect(heads).toContain('まとめ役と担当 2');
    expect(container.querySelectorAll('.ls-crew li')).toHaveLength(3);
  });

  it('calls one AI working alone the one 担当', () => {
    const solo = [lane('leader', { status: 'completed' })];
    render(stage('completed', { endedAt: t0 + 96 * MINUTE, lanes: solo }));
    expect(container.querySelector('.ls-stats')!.textContent).toContain('担当1');
    const heads = [...container.querySelectorAll('.ls-ground h3')].map((h) => h.textContent);
    expect(heads).toContain('担当 1');
    render(stage('running', { lanes: [lane('leader')] }));
    expect(container.querySelector('.ls-title p')!.textContent).toContain('担当 1');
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

describe('LiveStage at any width', () => {
  it('keeps stopping, going back and the count of approvals as parts of their own in the head', () => {
    render(stage('waiting', { approvals: [{ id: 'approval-1', by: '通知' }] as never }), {
      approvals: [approval],
    });
    const top = container.querySelector('.ls-top')!;
    // The actions are one group that the style sheet gives room first; the count of approvals
    // moves with the meters, and is never dropped for them.
    const actions = top.querySelector('.ls-actions')!;
    expect(actions.querySelector('[data-testid="live-stage-stop"]')).not.toBeNull();
    expect(actions.querySelector('[data-testid="live-stage-back"]')).not.toBeNull();
    const facts = top.querySelector('.ls-facts')!;
    expect(facts.querySelector('[data-testid="live-stage-approval-count"]')!.textContent).toBe(
      '承認待ち 1件',
    );
    expect(facts.querySelector('.ls-meters')).not.toBeNull();
    expect([...top.children].map(({ className }) => className)).toEqual([
      'ls-title',
      'ls-facts',
      'ls-actions',
    ]);
  });

  it('lays the head out by the width of the stage itself, never by the width of the window', () => {
    const css = readFileSync(resolve(__dirname, 'live-stage.css'), 'utf8');
    expect(css).toMatch(/\.live-stage \{[^}]*container: ls-stage \/ inline-size;/u);
    const narrow = /@container ls-stage \(max-width: (\d+)px\)/gu;
    const widths = [...css.matchAll(narrow)].map(([, width]) => Number(width));
    // A stage of 520px or less (the width reported as cut off) is in the narrowest layout.
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(520);
    expect(css).not.toMatch(/@media[^{]*\b(?:max|min)-width/u);
    // In it the actions wrap instead of running out of the stage.
    const block = css.slice(
      css.indexOf(`@container ls-stage (max-width: ${Math.min(...widths)}px)`),
    );
    expect(block).toMatch(/\.ls-top \.ls-actions,[^{]*\{\s*flex-wrap: wrap;/u);
  });
});

describe('LiveStage approval card with more fixed parts than room', () => {
  // Seen at 1182x801 with an approval that offers a whole app: the target had no line left, and
  // the refusal was drawn over the next card.
  it('never squeezes what the card says out of sight, and draws nothing outside the card', () => {
    const css = readFileSync(resolve(__dirname, 'live-stage.css'), 'utf8');
    expect(css).toMatch(/\.ls-approval \.approval-card \{[^}]*overflow: hidden auto;/u);
    expect(css).toMatch(
      /\.approval-card > \.approval-card__body \{[^}]*min-height: calc-size\(max-content, min\(size, \d+px\)\);/u,
    );
  });
});

describe('LiveStage when the updates stop', () => {
  it.each(['running', 'waiting', 'completed', 'failed', 'paused'] as const)(
    'says on the %s stage that it shows what arrived last, and offers to ask again',
    (phase) => {
      const onRefresh = vi.fn();
      render(stage(phase), { stale: true, onRefresh });
      const bar = container.querySelector<HTMLElement>('[data-testid="live-stage-stale"]')!;
      expect(bar.getAttribute('role')).toBe('alert');
      expect(bar.textContent).toContain('Team の更新が届いていません');
      expect(bar.textContent).toContain('最後に届いた時点');
      click('[data-testid="live-stage-refresh"]');
      expect(onRefresh).toHaveBeenCalledTimes(1);
      // The press is seen to be taken, and a second one while it asks asks nothing more.
      const refresh = container.querySelector('[data-testid="live-stage-refresh"]')!;
      expect(refresh.textContent).toBe('取り直しています…');
      click('[data-testid="live-stage-refresh"]');
      expect(onRefresh).toHaveBeenCalledTimes(1);
      // Stopping stays in reach while the stage is not sure of what it shows.
      if (phase === 'running' || phase === 'waiting')
        expect(
          container.querySelector<HTMLButtonElement>('[data-testid="live-stage-stop"]')!.disabled,
        ).toBe(false);

      render(stage(phase), { stale: false, onRefresh });
      expect(container.querySelector('[data-testid="live-stage-stale"]')).toBeNull();
    },
  );

  it('shows it together with an action that failed', () => {
    render(stage('running'), { stale: true, error: '停止できませんでした。' });
    expect(container.querySelector('[data-testid="live-stage-stale"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="live-stage-error"]')!.textContent).toContain(
      '停止できませんでした。',
    );
  });
});

describe('LiveStage images', () => {
  const image = (id: string) => ({
    id: `image:${id}`,
    imageTaskId: 'task-1',
    kind: 'image' as const,
    label: '画像',
    by: 'leader',
    at: t0,
    ok: null,
    exitCode: null,
  });
  const done = (ids: string[]) =>
    stage('completed', {
      endedAt: t0 + 96 * MINUTE,
      lanes: [lane('leader', { status: 'completed' })],
      artifacts: ids.map(image),
    });
  const flush = () => act(async () => void (await Promise.resolve()));

  beforeEach(() => stageImageCache.clear());
  afterEach(() => stageImageCache.clear());

  it('keeps nothing of an image whose read answers after the stage was left', async () => {
    let answer!: (bytes: { mimeType: string; base64: string }) => void;
    const read = vi.fn(() => new Promise((resolve) => (answer = resolve)));
    vi.stubGlobal('sprintCoder', { images: { read } });
    render(done(['late']));
    expect(read).toHaveBeenCalledWith('task-1', 'late');
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => answer({ mimeType: 'image/png', base64: 'AAAA' }));
    expect(stageImageCache.size()).toBe(0);
    expect(stageImageCache.get('late')).toBeUndefined();
  });

  it('reads an image once while it is kept, and shows it again from what is kept', async () => {
    const read = vi.fn(async () => ({ mimeType: 'image/png', base64: 'AAAA' }));
    vi.stubGlobal('sprintCoder', { images: { read } });
    render(done(['one']));
    await flush();
    expect(container.querySelector('.ls-frame img')!.getAttribute('src')).toBe(
      'data:image/png;base64,AAAA',
    );
    act(() => root.unmount());
    root = createRoot(container);
    render(done(['one']));
    expect(container.querySelector('.ls-frame img')).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    expect(stageImageCache.size()).toBe('data:image/png;base64,AAAA'.length);
  });

  it('holds no more than its limit across the images of many Tasks', async () => {
    const big = 'A'.repeat(STAGE_IMAGE_CACHE_LIMIT / 4);
    const read = vi.fn(async () => ({ mimeType: 'image/png', base64: big }));
    vi.stubGlobal('sprintCoder', { images: { read } });
    for (const id of ['t1', 't2', 't3', 't4', 't5', 't6']) {
      render(done([id]));
      await flush();
      expect(container.querySelector('.ls-frame img')).not.toBeNull();
      act(() => root.unmount());
      root = createRoot(container);
      expect(stageImageCache.size()).toBeLessThanOrEqual(STAGE_IMAGE_CACHE_LIMIT);
    }
    expect(read).toHaveBeenCalledTimes(6);
    expect(stageImageCache.get('t1')).toBeUndefined();
    expect(stageImageCache.get('t6')).toBeDefined();
  });
});

describe('LiveStage after a failed Worker was replaced and the work finished', () => {
  const lanes = (leader: Partial<LiveStageLane> = {}) => [
    lane('leader', { status: 'completed', endedAt: t0 + 20 * MINUTE, ...leader }),
    lane('ボス戦担当', { status: 'failed', endedAt: t0 + 5 * MINUTE, redone: { by: '後任' } }),
    lane('後任', { name: 'ボス戦担当（後任）', status: 'completed', endedAt: t0 + 12 * MINUTE }),
    lane('演出', { status: 'completed', endedAt: t0 + 9 * MINUTE }),
  ];

  it('calls the work complete, and says the failure and who made it good', () => {
    render(stage('completed', { endedAt: t0 + 20 * MINUTE, lanes: lanes() }));
    expect(container.querySelector('.ls-head .ls-eyebrow')!.textContent).toContain('完了');
    expect(container.querySelector('[data-testid="live-stage-shortfall"]')).toBeNull();
    const redone = container.querySelector('[data-testid="live-stage-redone"]')!;
    expect(redone.textContent).toBe('失敗 1（やり直して完了）：ボス戦担当 → ボス戦担当（後任）');
    expect(container.querySelector('[role="status"]')!.textContent).toBe(
      '完了しました。失敗 1（やり直して完了）。',
    );
    expect(text()).not.toContain('失敗した担当');
    expect(text()).not.toContain('2 / 3');
  });

  it('does not list it as work left when the Turn itself failed', () => {
    render(stage('failed', { endedAt: t0 + 20 * MINUTE, lanes: lanes({ status: 'failed' }) }));
    expect(text()).not.toContain('失敗で終わった担当');
    expect(container.querySelector('[data-testid="live-stage-redone"]')!.textContent).toBe(
      '失敗 1（やり直して完了）：ボス戦担当 → ボス戦担当（後任）',
    );
    // Only the Leader is left: both pieces of the Workers' work finished.
    expect(container.querySelector('.ls-left')!.textContent).not.toContain('ボス戦担当');
    expect(text()).toContain('2 / 2');
  });

  it('counts the work, not the Worker that was replaced, while the rest goes on', () => {
    render(
      stage('running', {
        lanes: [
          lane('leader'),
          lane('ボス戦担当', { status: 'failed', redone: { by: '後任' } }),
          lane('後任', { status: 'completed', endedAt: t0 + 12 * MINUTE }),
          lane('演出'),
        ],
      }),
    );
    expect(text()).toContain('1/ 2');
    expect(container.querySelector('.sg-chip.is-failed')).toBeNull();
  });
});
