// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { useAppStore } from '../store/appStore';
import { TeamExecutionStatus } from './TeamExecutionStatus';
import { TeamLimitNotice, TeamLimitNotices, TeamLimitTotalNotice } from './TeamLimitNotice';
import {
  LEGACY_LIMITS,
  WORK_LIMIT,
  amounts,
  executionLimit,
  limitExecution,
  limitTeam,
  stoppedAt,
  teamLimits,
} from './TeamLimitNotice.fixture';
import type { TeamDetail } from '../types/sprint-coder';

type Teams = Record<'continuePastLimit' | 'endAtLimit' | 'switchLimitRule', Mock>;

let container: HTMLDivElement;
let root: Root;
let teams: Teams;

function seed(team: TeamDetail): TeamDetail {
  useAppStore.setState({
    selectedTaskId: 'task-1',
    teamByTask: { 'task-1': team },
    teamBusyByTask: {},
    teamBusy: false,
    teamStopping: {},
    error: null,
  });
  return team;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  teams = {
    continuePastLimit: vi.fn(async () => useAppStore.getState().teamByTask['task-1']),
    endAtLimit: vi.fn(async () => useAppStore.getState().teamByTask['task-1']),
    switchLimitRule: vi.fn(async () => useAppStore.getState().teamByTask['task-1']),
  };
  Object.defineProperty(window, 'sprintCoder', { configurable: true, value: { teams } });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(window, 'sprintCoder');
  vi.unstubAllGlobals();
});

async function render(node: React.ReactNode): Promise<void> {
  await act(async () => root.render(node));
}

function byTestId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return container.querySelector<T>(`[data-testid="${id}"]`);
}

async function click(id: string): Promise<void> {
  await act(async () => byTestId(id)!.click());
  await act(async () => {});
}

describe('作業 1 件の上限の知らせ', () => {
  it('順番の決まった計画では、「ここで終える」と取り消される工程の数を先に見せる', async () => {
    const step = { missionId: 'mission-1', missionStepOrdinal: 1, missionStepCount: 3 };
    const team = seed(limitTeam([limitExecution(step)]));
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={team.executions[0]!} />);
    const note = byTestId('team-limit-end-note')!;
    expect(note.textContent).toContain('この後の工程 2 件も取り消します');
    expect(byTestId('team-limit-end')!.getAttribute('aria-describedby')).toBe(note.id);

    const last = limitExecution({ ...step, missionStepOrdinal: 3 });
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={last} />);
    expect(byTestId('team-limit-end-note')).toBeNull();
  });

  it('上がる量を押す前に見せ、1 回の操作で続ける', async () => {
    const team = seed(limitTeam([limitExecution()]));
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={team.executions[0]!} />);

    const notice = byTestId('team-limit-notice')!;
    expect(notice.getAttribute('role')).toBe('group');
    expect(document.getElementById(notice.getAttribute('aria-labelledby')!)?.textContent).toBe(
      '使う量の上限で止まりました',
    );
    const proceed = byTestId<HTMLButtonElement>('team-limit-continue')!;
    expect(proceed.textContent).toBe('上げて続ける');
    expect(document.getElementById(proceed.getAttribute('aria-describedby')!)?.textContent).toBe(
      '続けると、この作業の上限を 2,000 万から 4,000 万に上げます。',
    );
    expect(byTestId('team-limit-edit')).toBeNull();

    await click('team-limit-continue');
    expect(teams.continuePastLimit).toHaveBeenCalledExactlyOnceWith({
      taskId: 'task-1',
      executionId: 'exec-1',
      expectedRevision: 7,
    });
  });

  it('「ここで終える」は、ほかの操作の途中でも押せる', async () => {
    const team = seed(limitTeam([limitExecution()]));
    useAppStore.setState({ teamBusyByTask: { 'task-1': true } });
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={team.executions[0]!} />);

    expect(byTestId<HTMLButtonElement>('team-limit-continue')!.disabled).toBe(true);
    expect(byTestId<HTMLButtonElement>('team-limit-end')!.disabled).toBe(false);
    await click('team-limit-end');
    expect(teams.endAtLimit).toHaveBeenCalledExactlyOnceWith({
      taskId: 'task-1',
      executionId: 'exec-1',
    });
    expect(teams.continuePastLimit).not.toHaveBeenCalled();
  });

  it('続けられない理由がある時は、理由を出して続けるを押せなくする', async () => {
    const stopped = stoppedAt({ blockedReason: '担当を止めている途中です。' });
    const team = seed(limitTeam([limitExecution({ limit: executionLimit({ stopped }) })]));
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={team.executions[0]!} />);

    expect(byTestId('team-limit-blocked')!.textContent).toBe(
      'いまは続けられません。担当を止めている途中です。',
    );
    expect(byTestId('team-limit-preview')).toBeNull();
    expect(byTestId<HTMLButtonElement>('team-limit-continue')!.disabled).toBe(true);
    expect(byTestId<HTMLButtonElement>('team-limit-end')!.disabled).toBe(false);
  });

  it('止まっていない作業には何も出さない', async () => {
    const team = seed(limitTeam([limitExecution({ state: 'running' })]));
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={team.executions[0]!} />);
    expect(container.textContent).toBe('');
  });
});

describe('繰り返しで止まった作業の知らせ', () => {
  const repeat = () =>
    limitExecution({
      terminalReason: 'repeated_operation',
      limit: executionLimit({ stopped: stoppedAt({ kind: 'repeat', raiseTo: WORK_LIMIT }) }),
    });

  it('続ける・指示を変える・ここで終えるを出し、上限は上げないと言う', async () => {
    const team = seed(limitTeam([repeat()]));
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={team.executions[0]!} />);

    expect(byTestId('team-limit-continue')!.textContent).toBe('続ける');
    expect(byTestId('team-limit-preview')!.textContent).toBe('続けても、上限は変わりません。');
    expect(byTestId('team-limit-edit')).not.toBeNull();
    expect(byTestId('team-limit-end')).not.toBeNull();
  });

  it('新しい指示を書いて続ける。空のままでは送れない', async () => {
    const team = seed(limitTeam([repeat()]));
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={team.executions[0]!} />);
    await click('team-limit-edit');

    const field = byTestId<HTMLTextAreaElement>('team-limit-instruction')!;
    expect(container.querySelector(`label[for="${field.id}"]`)?.textContent).toBe('新しい指示');
    expect(byTestId<HTMLButtonElement>('team-limit-instruction-continue')!.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        field,
        '  別のファイルから調べる  ',
      );
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('team-limit-instruction-continue');
    expect(teams.continuePastLimit).toHaveBeenCalledExactlyOnceWith({
      taskId: 'task-1',
      executionId: 'exec-1',
      expectedRevision: 7,
      instruction: '別のファイルから調べる',
    });
  });

  it('指示の入力をやめると、キーボードの位置が「指示を変える」に戻る', async () => {
    const team = seed(limitTeam([repeat()]));
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={team.executions[0]!} />);
    await click('team-limit-edit');
    const field = byTestId<HTMLTextAreaElement>('team-limit-instruction')!;
    expect(document.activeElement).toBe(field);
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(byTestId('team-limit-instruction')).toBeNull();
    expect(document.activeElement).toBe(byTestId('team-limit-edit'));
    expect(teams.continuePastLimit).not.toHaveBeenCalled();
  });

  it('計画の工程では、指示を変えるボタンを出さずに計画の画面を案内する', async () => {
    const team = seed({
      ...limitTeam([{ ...repeat(), missionId: 'mission-1' }]),
      missions: [{ id: 'mission-1', mode: 'graph' }],
    } as unknown as TeamDetail);
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={team.executions[0]!} />);

    expect(byTestId('team-limit-edit')).toBeNull();
    expect(container.textContent).toContain('指示を変える時は、計画の画面で変えてください。');
    expect(byTestId('team-limit-continue')).not.toBeNull();
  });
});

describe('Team の合計の知らせ', () => {
  const reached = teamLimits({
    reached: {
      kinds: ['tokens'],
      raiseTo: amounts(400_000_000, 20_000, 20_000),
      waitingExecutions: 1,
    },
    stoppedExecutions: 1,
  });
  const totalStop = () =>
    limitExecution({
      terminalReason: 'limit_team_tokens',
      limit: executionLimit({ stopped: stoppedAt({ scope: 'team', raiseTo: WORK_LIMIT }) }),
    });

  it('Team の合計を上げて、まとめて続ける', async () => {
    const team = seed(limitTeam([totalStop()], reached));
    await render(<TeamLimitTotalNotice taskId="task-1" team={team} />);

    expect(byTestId('team-limit-preview')!.textContent).toBe(
      '続けると、Team 全体の上限を 2 億から 4 億に上げます。止まっている作業 1 件を続け、順番待ちの作業 1 件を始めます。',
    );
    await click('team-limit-continue-all');
    expect(teams.continuePastLimit).toHaveBeenCalledExactlyOnceWith({
      taskId: 'task-1',
      executionId: null,
      expectedRevision: 7,
    });
  });

  it('合計で止まった作業のカードには、終えるボタンだけを出す', async () => {
    const team = seed(limitTeam([totalStop()], reached));
    await render(<TeamLimitNotice taskId="task-1" team={team} execution={team.executions[0]!} />);

    expect(byTestId('team-limit-continue')).toBeNull();
    expect(byTestId('team-limit-end')).not.toBeNull();
    expect(byTestId('team-limit-preview')!.textContent).toContain('Team 全体の上限の知らせから');
  });

  it('前の数え方の Team では、新旧の数字を見せて切り替える', async () => {
    const team = seed(limitTeam([], LEGACY_LIMITS));
    teams.switchLimitRule.mockRejectedValueOnce(new Error('Team revision conflict'));
    await render(<TeamLimitTotalNotice taskId="task-1" team={team} />);

    expect(byTestId('team-limit-rule-lines')!.textContent).toContain('375 分');
    expect(byTestId('team-limit-rule-lines')!.textContent).toContain('2 億');
    expect(byTestId('team-limit-continue-all')).toBeNull();
    await click('team-limit-switch');
    expect(teams.switchLimitRule).toHaveBeenCalledExactlyOnceWith({
      taskId: 'task-1',
      expectedRevision: 7,
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('切り替えられません');
    expect(teams.continuePastLimit).not.toHaveBeenCalled();
  });

  it('上限に届いていない Team には何も出さない', async () => {
    const team = seed(limitTeam([limitExecution({ state: 'running' })]));
    await render(
      <>
        <TeamLimitTotalNotice taskId="task-1" team={team} />
        <TeamLimitNotices taskId="task-1" team={team} />
      </>,
    );
    expect(container.textContent).toBe('');
  });

  it('進行画面の帯には、担当の名前を付けて 2 件まで出す', async () => {
    const stops = ['exec-1', 'exec-2', 'exec-3'].map((id) => limitExecution({ id }));
    const team = seed(limitTeam(stops));
    await render(<TeamLimitNotices taskId="task-1" team={team} />);

    expect(container.querySelectorAll('[data-testid="team-limit-notice"]')).toHaveLength(2);
    expect(container.querySelector('.limit-notice-who')?.textContent).toBe('当たり判定');
    expect(container.textContent).toContain('ほかに 1 件が止まっています');
  });
});

describe('担当のカードの中', () => {
  it('上限で止まった作業は、ふつうの再開の代わりに知らせを出す', async () => {
    const team = seed(limitTeam([limitExecution()]));
    await render(
      <TeamExecutionStatus
        execution={team.executions[0]!}
        variant="list"
        onResumeExecution={() => undefined}
      />,
    );
    expect(byTestId('team-worker-resume')).toBeNull();
    expect(byTestId('team-limit-continue')).not.toBeNull();
    expect(byTestId('team-execution-terminal-reason')!.textContent).toContain('使う量の上限で停止');
    expect(byTestId('team-execution-wait')!.textContent).toContain('上限に達して停止');
  });

  it('上限で止まっていない再開待ちは、前と同じ再開を出す', async () => {
    const team = seed(
      limitTeam([limitExecution({ terminalReason: 'app_restart', limit: executionLimit() })]),
    );
    await render(
      <TeamExecutionStatus
        execution={team.executions[0]!}
        variant="list"
        onResumeExecution={() => undefined}
      />,
    );
    expect(byTestId('team-worker-resume')).not.toBeNull();
    expect(byTestId('team-limit-notice')).toBeNull();
  });
});
