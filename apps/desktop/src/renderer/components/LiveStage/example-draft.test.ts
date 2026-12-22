import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store/appStore';
import { offerExampleDraft } from './example-draft';

const taskId = 'task-example';
const example = '会議室の予約表を作って';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const initial = useAppStore.getState();
let saved: ReturnType<typeof vi.fn>;

function stubDraftRead(getDraft: () => Promise<string>) {
  saved = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('window', { sprintCoder: { tasks: { getDraft, setDraft: saved } } });
}

beforeEach(() => {
  vi.useFakeTimers();
  useAppStore.setState({ selectedTaskId: taskId, draftByTask: {}, draftRevisionByTask: {} });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useAppStore.setState(initial, true);
});

describe('offerExampleDraft', () => {
  it('puts the example in the input of a Task whose input is empty', async () => {
    stubDraftRead(async () => '');
    expect(await offerExampleDraft(taskId, example)).toBe(true);
    expect(useAppStore.getState().draftByTask[taskId]).toBe(example);
  });

  it('leaves text that was already waiting in the input', async () => {
    stubDraftRead(async () => '前に書いた文');
    expect(await offerExampleDraft(taskId, example)).toBe(false);
    expect(useAppStore.getState().draftByTask[taskId]).not.toBe(example);
  });

  it('never overwrites what the person wrote while the stored draft was being read', async () => {
    const read = deferred<string>();
    stubDraftRead(() => read.promise);
    const offered = offerExampleDraft(taskId, example);
    // The person writes before the read answers.
    useAppStore.getState().setDraft(taskId, '自分で書いた依頼');
    read.resolve('');
    expect(await offered).toBe(false);
    expect(useAppStore.getState().draftByTask[taskId]).toBe('自分で書いた依頼');
    // What is saved is the person's text too, never the example.
    await vi.runAllTimersAsync();
    expect(saved.mock.calls.every(([, text]) => text !== example)).toBe(true);
    expect(saved).toHaveBeenLastCalledWith(taskId, '自分で書いた依頼');
  });

  it('leaves the input alone when the person wrote and erased during the read', async () => {
    const read = deferred<string>();
    stubDraftRead(() => read.promise);
    const offered = offerExampleDraft(taskId, example);
    useAppStore.getState().setDraft(taskId, 'あ');
    useAppStore.getState().setDraft(taskId, '');
    read.resolve('');
    expect(await offered).toBe(false);
    expect(useAppStore.getState().draftByTask[taskId]).toBe('');
  });

  it('does nothing once the person has moved to another Task', async () => {
    const read = deferred<string>();
    stubDraftRead(() => read.promise);
    const offered = offerExampleDraft(taskId, example);
    useAppStore.setState({ selectedTaskId: 'other' });
    read.resolve('');
    expect(await offered).toBe(false);
    expect(useAppStore.getState().draftByTask[taskId]).toBeUndefined();
  });

  it('does nothing when the stored draft cannot be read', async () => {
    stubDraftRead(async () => {
      throw new Error('read failed');
    });
    expect(await offerExampleDraft(taskId, example)).toBe(false);
    expect(useAppStore.getState().draftByTask[taskId]).toBeUndefined();
  });
});
