// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { useAppStore } from '../store/appStore';
import { TeamPolicyDialog } from './TeamPolicyDialog';
import { LEGACY_LIMITS, limitTeam, teamLimits } from './TeamLimitNotice.fixture';
import type { TeamDetail } from '../types/sprint-coder';

let container: HTMLDivElement;
let root: Root;
let teams: Record<'updatePolicy' | 'switchLimitRule', Mock>;
const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');

beforeAll(() => {
  // jsdom has no modal dialogs; open and close them the way the browser reflects it.
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement): void {
      this.setAttribute('open', '');
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement): void {
      this.removeAttribute('open');
    },
  });
});

afterAll(() => {
  for (const [name, descriptor] of [
    ['showModal', originalShowModal],
    ['close', originalClose],
  ] as const) {
    if (descriptor === undefined) Reflect.deleteProperty(HTMLDialogElement.prototype, name);
    else Object.defineProperty(HTMLDialogElement.prototype, name, descriptor);
  }
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  teams = {
    updatePolicy: vi.fn(async () => useAppStore.getState().teamByTask['task-1']),
    switchLimitRule: vi.fn(async () => {
      const switched = limitTeam([], teamLimits());
      return { ...switched, team: { ...switched.team, revision: 8 } };
    }),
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

/** store の Team をそのまま渡す。切り替えの後は、新しい Team で描き直される。 */
function Shown() {
  const detail = useAppStore((state) => state.teamByTask['task-1']);
  return detail == null ? null : (
    <TeamPolicyDialog open taskId="task-1" detail={detail} onClose={() => undefined} />
  );
}

async function open(team: TeamDetail): Promise<void> {
  useAppStore.setState({
    selectedTaskId: 'task-1',
    teamByTask: { 'task-1': team },
    teamBusyByTask: {},
    teamBusy: false,
  });
  await act(async () => root.render(<Shown />));
}

function byTestId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return container.querySelector<T>(`[data-testid="${id}"]`);
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => element.click());
  await act(async () => {});
}

const cells = (kind: string) =>
  [...byTestId(`team-policy-limit-${kind}`)!.children].map((cell) => cell.textContent);

describe('ポリシーの画面の上限', () => {
  it('上限の数字と使用済みの量を出し、分からない量を 0 と書かない', async () => {
    await open(limitTeam([], teamLimits({ incomplete: true })));

    expect(cells('tokens')).toEqual(['使う量', '2 億', '少なくとも 6,124 万', '2,000 万']);
    expect(cells('toolCalls')).toEqual([
      '道具を使う回数',
      '20,000 回',
      '少なくとも 5,312 回',
      '2,000 回',
    ]);
    expect(cells('costCents')).toEqual(['費用', '$200', '記録なし', '$50']);
    expect(container.textContent).toContain('量の分からない作業があるため');
    expect(byTestId('team-policy-switch')).toBeNull();
    expect(byTestId('team-policy-count-past')).toBeNull();
  });

  it('上限の無い Team の記録では、表を出さない', async () => {
    await open(limitTeam([], null));
    expect(byTestId('team-policy-limits')).toBeNull();
  });

  it('前の数え方の Team は、新旧の数字を見せて切り替え、続けて保存できる', async () => {
    await open(limitTeam([], LEGACY_LIMITS));

    expect(byTestId('team-policy-switch')!.textContent).toContain('数え方が変わりました。');
    expect(byTestId('team-limit-rule-lines')!.textContent).toContain('375 分');
    await click(byTestId('team-policy-switch-rule')!);
    expect(teams.switchLimitRule).toHaveBeenCalledExactlyOnceWith({
      taskId: 'task-1',
      expectedRevision: 7,
    });
    expect(byTestId('team-policy-switch')).toBeNull();
    expect(cells('tokens')[1]).toBe('2 億');

    await click(byTestId('team-policy-save')!);
    expect(teams.updatePolicy.mock.calls[0]![0]).toMatchObject({ expectedRevision: 8 });
  });

  it('「決めない」から「決める」に戻す時だけ、前の分を含めるかを選べる。既定は含めない', async () => {
    await open(limitTeam([], teamLimits({ bounded: false }), 'unlimited'));
    expect(byTestId('team-policy-count-past')).toBeNull();
    expect(container.textContent).toContain('「上限を決めない」の間は、この上限では止めません。');

    await click(byTestId('team-policy-budget-bounded')!.querySelector('input')!);
    const box = byTestId<HTMLInputElement>('team-policy-count-past')!;
    expect(box.checked).toBe(false);
    await click(box);
    await click(byTestId('team-policy-save')!);
    expect(teams.updatePolicy).toHaveBeenCalledExactlyOnceWith({
      taskId: 'task-1',
      policy: expect.objectContaining({ budgetMode: 'bounded' }),
      expectedRevision: 7,
      countPastUsage: true,
    });
  });

  it('含めるを選ばなければ、保存の内容は前と同じ', async () => {
    await open(limitTeam([], teamLimits({ bounded: false }), 'unlimited'));
    await click(byTestId('team-policy-budget-bounded')!.querySelector('input')!);
    await click(byTestId('team-policy-save')!);
    expect(teams.updatePolicy.mock.calls[0]![0]).not.toHaveProperty('countPastUsage');
  });
});
