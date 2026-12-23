// @vitest-environment jsdom
import { TEAM_AUTO_CONTINUE_REQUEST, type TeamAutoContinueState } from '@sprint-coder/contracts';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store/appStore';
import { MessageBubble } from '../MessageBubble';
import { TeamAutoContinueSetting } from '../TeamAutoContinueSetting';
import { Composer } from './Composer';

let root: Root;
let container: HTMLDivElement;
let push: (state: TeamAutoContinueState) => void;
const control = vi.fn();
const setSetting = vi.fn();
const idle: TeamAutoContinueState = {
  taskId: 'task-a',
  view: 'idle',
  hold: null,
  runningWorkers: 0,
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  control.mockReset().mockResolvedValue(idle);
  setSetting.mockReset();
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      tasks: { setDraft: vi.fn().mockResolvedValue(undefined) },
      teams: {
        getAutoContinue: vi.fn().mockResolvedValue(idle),
        controlAutoContinue: control,
        onAutoContinueChanged: (listener: typeof push) => {
          push = listener;
          return () => undefined;
        },
      },
      settings: {
        getTeamAutoContinue: vi.fn().mockResolvedValue({ enabled: true }),
        setTeamAutoContinue: setSetting,
      },
    },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useAppStore.setState(useAppStore.getInitialState(), true);
  Reflect.deleteProperty(window, 'sprintCoder');
  vi.unstubAllGlobals();
});

type State = ReturnType<typeof useAppStore.getState>;
async function renderComposer(overrides: Partial<State> = {}) {
  useAppStore.setState(
    {
      ...useAppStore.getInitialState(),
      selectedTaskId: 'task-a',
      messagesByTask: {
        'task-a': [
          {
            id: 'message-1',
            taskId: 'task-a',
            turnId: 'turn-1',
            author: 'user',
            content: 'Teamで進めて',
            attachments: [],
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      },
      turnOutcomesByTask: { 'task-a': new Map([['turn-1', 'canceled']]) },
      ...overrides,
    },
    true,
  );
  await act(async () => root.render(<Composer key="task-a" taskId="task-a" />));
}
const notice = () => container.querySelector<HTMLElement>('[data-testid="team-auto-continue"]');
const button = (text: string) =>
  [...(notice()?.querySelectorAll('button') ?? [])].find((item) => item.textContent === text);
const show = (state: Partial<TeamAutoContinueState>) =>
  act(async () => push({ ...idle, ...state }));

it('Goal が担当を待つ間は、待っている事と「止める」を出す', async () => {
  await renderComposer();
  await show({ view: 'waiting', runningWorkers: 2 });
  expect(notice()?.textContent).toContain('担当の作業が終わるのを待っています');
  expect(button('続ける')).toBeUndefined();
  await act(async () => button('止める')!.click());
  expect(control).toHaveBeenCalledWith({ taskId: 'task-a', action: 'stop' });
});

it('担当がまだ動いている時は、終わったと言わない', async () => {
  await renderComposer();
  await show({ view: 'soon', runningWorkers: 1 });
  expect(notice()?.textContent).toContain('まもなく様子を確かめます');
  expect(notice()?.textContent).not.toContain('終わりました');
});

it('待ちの間は「まもなく続けます」と「止める」を出す', async () => {
  await renderComposer({ draftByTask: { 'task-a': '書きかけ' } });
  expect(notice()).toBeNull();
  await show({ view: 'soon' });
  expect(notice()?.textContent).toContain('まもなく続けます');
  control.mockResolvedValue({ ...idle, view: 'held', hold: 'user_stop' });
  await act(async () => button('止める')!.click());
  expect(control).toHaveBeenCalledExactlyOnceWith({ taskId: 'task-a', action: 'stop' });
  expect(notice()?.textContent).toContain('停止したので、自動では続けません');
});

describe('「止める」から「続ける」に変わった直後', () => {
  const held: TeamAutoContinueState = { ...idle, view: 'held', hold: 'user_stop' };
  const stop = { taskId: 'task-a', action: 'stop' };
  let now = 10_000;
  beforeEach(() => {
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    control.mockResolvedValue(held);
  });
  afterEach(() => vi.restoreAllMocks());
  /** `detail` は、続けて押した回数。キーボードで押した時は 0。 */
  const press = (text: string, detail: number) =>
    act(async () =>
      button(text)!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail })),
    );

  it('ダブルクリックしても、止めたまま再開しない', async () => {
    await renderComposer();
    await show({ view: 'soon' });
    await press('止める', 1);
    await press('続ける', 2);
    // 間が空いても、同じ続けての押下のうちは再開しない。
    now += 600;
    await press('続ける', 3);
    expect(control.mock.calls).toEqual([[stop]]);
    expect(notice()?.textContent).toContain('停止したので、自動では続けません');
  });

  it.each([
    ['少しずれたクリック', 1],
    ['Enter の連打', 0],
  ])('%sでは再開せず、間を空けた 1 回で再開する', async (_name, detail) => {
    await renderComposer();
    await show({ view: 'soon' });
    await press('止める', detail);
    for (let count = 0; count < 5; count += 1) {
      now += 200;
      await press('続ける', detail);
    }
    expect(control.mock.calls).toEqual([[stop]]);
    now += 500;
    await press('続ける', detail);
    expect(control).toHaveBeenLastCalledWith({ taskId: 'task-a', action: 'continue' });
  });

  it('Enter の押しっぱなしでは、どれだけ続いても再開しない', async () => {
    await renderComposer();
    await show({ view: 'soon' });
    const key = (text: string, repeat: boolean) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        repeat,
        bubbles: true,
        cancelable: true,
      });
      act(() => void button(text)!.dispatchEvent(event));
      // ブラウザーは、keydown が取り消されなければ click を起こす。
      return !event.defaultPrevented;
    };
    expect(key('止める', true)).toBe(true);
    await press('止める', 0);
    now += 5_000;
    expect(key('続ける', true)).toBe(false);
    expect(key('続ける', false)).toBe(true);
  });

  it('「全部止める」が消えて「続ける」が同じ場所に来た時も、続けての押下では再開しない', async () => {
    const stopAllTeamWorkers = vi.fn(async () => push(held));
    await renderComposer({ stopAllTeamWorkers });
    await show({ ...held, runningWorkers: 1 });
    await press('全部止める', 1);
    now += 200;
    await press('続ける', 1);
    expect(stopAllTeamWorkers).toHaveBeenCalledOnce();
    expect(control).not.toHaveBeenCalled();
  });

  it('止める操作は、変わった直後でも、続けての押下でも無視しない', async () => {
    const stopAllTeamWorkers = vi.fn().mockResolvedValue(undefined);
    control.mockResolvedValue({ ...held, runningWorkers: 1 });
    await renderComposer({ stopAllTeamWorkers });
    await show({ view: 'soon' });
    await press('止める', 2);
    expect(control.mock.calls).toEqual([[stop]]);
    await press('全部止める', 3);
    expect(stopAllTeamWorkers).toHaveBeenCalledExactlyOnceWith('task-a');
  });
});

it('保留中は理由と「続ける」を出し、同じ意味の「続きから再開」を並べない', async () => {
  await renderComposer();
  expect(container.querySelector('[data-testid="resume-turn"]')).not.toBeNull();
  await show({ view: 'held', hold: 'user_stop' });
  expect(container.querySelector('[data-testid="resume-turn"]')).toBeNull();
  expect(button('全部止める')).toBeUndefined();
  await act(async () => button('続ける')!.click());
  expect(control).toHaveBeenCalledExactlyOnceWith({ taskId: 'task-a', action: 'continue' });
  expect(notice()).toBeNull();
});

it('停止の後に担当が残る時は、人数と「全部止める」を出す', async () => {
  const stopAllTeamWorkers = vi.fn().mockResolvedValue(undefined);
  await renderComposer({ stopAllTeamWorkers });
  await show({ view: 'held', hold: 'user_stop', runningWorkers: 2 });
  expect(notice()?.textContent).toContain('担当 2 人は動いています');
  await act(async () => button('全部止める')!.click());
  expect(stopAllTeamWorkers).toHaveBeenCalledExactlyOnceWith('task-a');
});

it('設定が変わった時は、黙って止めずに「続ける」を出す', async () => {
  await renderComposer();
  await show({ view: 'changed' });
  expect(notice()?.textContent).toContain('設定が変わったため、自動では続けていません');
  expect(button('続ける')).toBeDefined();
});

it('ほかの Task の知らせは出さず、操作に失敗したら知らせる', async () => {
  await renderComposer();
  await show({ taskId: 'task-b', view: 'soon' });
  expect(notice()).toBeNull();
  await show({ view: 'soon' });
  control.mockRejectedValue(new Error('failed'));
  await act(async () => button('止める')!.click());
  expect(notice()?.querySelector('[role="alert"]')?.textContent).toContain('操作できませんでした');
});

it('操作の返事が Task の切り替え後に届いても、今の Task のお知らせと操作は残る', async () => {
  await renderComposer();
  await act(async () => root.render(<Composer taskId="task-a" />));
  await show({ view: 'soon' });
  let reply!: (state: TeamAutoContinueState) => void;
  control.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
  await act(async () => button('止める')!.click());
  expect(button('止める')!.disabled).toBe(true);
  await act(async () => root.render(<Composer taskId="task-b" />));
  await show({ taskId: 'task-b', view: 'soon' });
  expect(button('止める')!.disabled).toBe(false);
  await act(async () => reply({ ...idle, view: 'held', hold: 'user_stop' }));
  expect(notice()?.textContent).toContain('まもなく続けます');
  expect(button('止める')!.disabled).toBe(false);
});

it('アプリの固定の発言は、利用者の吹き出しではなく細い行にする', async () => {
  await act(async () =>
    root.render(<MessageBubble author="user" content={TEAM_AUTO_CONTINUE_REQUEST} />),
  );
  expect(container.querySelector('[data-testid="user-message"]')).toBeNull();
  expect(container.textContent).toBe('担当の作業が終わったので、自動で続けました');
  await act(async () =>
    root.render(<MessageBubble author="user" content={`${TEAM_AUTO_CONTINUE_REQUEST}追記`} />),
  );
  expect(container.querySelector('[data-testid="user-message"]')).not.toBeNull();
});

it('設定の切り替えを保存し、失敗したら元に戻す', async () => {
  await act(async () => root.render(<TeamAutoContinueSetting active />));
  const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(true);
  setSetting.mockResolvedValueOnce({ enabled: false });
  await act(async () => checkbox.click());
  expect(setSetting).toHaveBeenLastCalledWith({ enabled: false });
  expect(checkbox.checked).toBe(false);
  setSetting.mockRejectedValueOnce(new Error('failed'));
  await act(async () => checkbox.click());
  expect(checkbox.checked).toBe(false);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
});
