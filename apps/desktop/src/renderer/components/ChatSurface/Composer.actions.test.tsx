// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { useAppStore } from '../../store/appStore';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { isTeamScenarioInput, requiresTeamWorkersInput } from '../../../main/team-tools';
import { isImageGenerationTurn } from '../../../main/imagegen-builtin';
import { IMAGEGEN_PREFIX } from './imagegen';
import {
  Composer,
  ComposerActionButtons,
  composerActionPolicy,
  composerMessageText,
  composerSubmitShortcut,
  imageRequestFailureRecovery,
} from './Composer';

const available = {
  canQueue: true,
  canStopAndSend: true,
  canCancel: true,
};

it('offers the opt-in only on a local compatible connection and blocks a changed target', async () => {
  const initial = useAppStore.getInitialState();
  const taskId = 'task';
  const start = vi.fn();
  const selection = {
    connectionId: 'example:api',
    requestedProvider: 'example',
    requestedModel: 'alias-a',
  };
  let computeLocation = 'cloud';
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('sprintCoder', {
    tasks: {},
    turns: { start },
    modelSupplement: { start },
    providers: {
      listConnections: async () => [
        {
          id: selection.connectionId,
          providerId: 'example',
          enabled: true,
          runtimeKind: 'openai_compatible',
          computeLocation,
        },
      ],
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = async (connectionId: string) =>
    act(async () => {
      useAppStore.setState({
        selectedTaskId: taskId,
        draftByTask: { [taskId]: 'question' },
        modelPicker: { ...initial.modelPicker, taskId, selection: { ...selection, connectionId } },
      });
      root.render(<Composer taskId={taskId} />);
    });
  const checkbox = () =>
    Array.from(container.querySelectorAll('label'))
      .find((label) => label.textContent?.includes('選択IDを添える'))
      ?.querySelector('input');
  try {
    await render(selection.connectionId);
    expect(checkbox()).toBeUndefined();
    computeLocation = 'local';
    await render(selection.connectionId);
    await act(async () => checkbox()!.click());
    expect(checkbox()?.checked).toBe(true);
    computeLocation = 'cloud';
    await render(selection.connectionId);
    expect(checkbox()).toBeUndefined();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')!.click(),
    );
    expect(start).not.toHaveBeenCalled();
    expect(container.textContent).toContain('入力または選択が変わりました');
    await render('builtin:codex-cli');
    expect(checkbox()).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    useAppStore.setState(initial, true);
    vi.unstubAllGlobals();
  }
});

describe('Composer action policy', () => {
  it.each([
    {
      name: 'idle and empty',
      input: { turnStatus: 'idle' as const, hasDraft: false },
      kind: 'send',
      label: '送信',
      disabled: true,
    },
    {
      name: 'idle with a draft',
      input: { turnStatus: 'idle' as const, hasDraft: true },
      kind: 'send',
      label: '送信',
      disabled: false,
    },
    {
      name: 'running and empty',
      input: { turnStatus: 'running' as const, hasDraft: false },
      kind: 'cancel',
      label: '実行を停止',
      disabled: false,
    },
    {
      name: 'running with a draft',
      input: { turnStatus: 'running' as const, hasDraft: true },
      kind: 'queue',
      label: 'キューに追加',
      disabled: false,
    },
    {
      name: 'canceling and empty',
      input: { turnStatus: 'canceling' as const, hasDraft: false },
      kind: 'cancel',
      label: '実行を停止',
      disabled: true,
      busy: true,
    },
    {
      name: 'canceling with a draft',
      input: { turnStatus: 'canceling' as const, hasDraft: true },
      kind: 'cancel',
      label: '実行を停止',
      disabled: true,
      busy: true,
    },
  ])('$name', ({ input, kind, label, disabled, busy = false }) => {
    const policy = composerActionPolicy({
      ...input,
      ...available,
      actionPending: false,
      sendBlocked: false,
    });

    expect(policy.primary).toMatchObject({ kind, label, disabled, busy });
  });

  it('keeps unsupported actions visible and explains why they are unavailable', () => {
    const policy = composerActionPolicy({
      turnStatus: 'running',
      hasDraft: true,
      canQueue: false,
      canStopAndSend: false,
      canCancel: false,
      actionPending: false,
      sendBlocked: false,
    });

    expect(policy.primary).toMatchObject({
      kind: 'queue',
      disabled: true,
      label: 'キューに追加（この環境では利用できません）',
    });
    expect(policy.interrupt).toMatchObject({
      visible: true,
      disabled: true,
      label: '割り込んで送信（この環境では利用できません）',
    });
    const html = renderToStaticMarkup(
      <ComposerActionButtons policy={policy} onPrimary={vi.fn()} onInterrupt={vi.fn()} />,
    );
    expect(html).toContain('class="composer-action-unavailable"');
    expect(html).toContain('この環境ではキュー追加を利用できません');
    expect(html).toContain('この環境では割り込み送信を利用できません');
  });

  it('renders native, distinctly named controls with cancel busy state', () => {
    const html = renderToStaticMarkup(
      <ComposerActionButtons
        policy={composerActionPolicy({
          turnStatus: 'canceling',
          hasDraft: true,
          ...available,
          actionPending: true,
          sendBlocked: false,
        })}
        onPrimary={vi.fn()}
        onInterrupt={vi.fn()}
      />,
    );

    expect(html).toContain('<button');
    expect(html).toContain('aria-label="実行を停止"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('title="実行を停止しています"');
    expect(html).toContain('data-testid="composer-interrupt-button"');
    expect(html).toContain('割り込んで送信');
    expect(html).toContain('class="send-btn stop"');
  });

  it('gives the queue state a visible label as well as an accessible name', () => {
    const html = renderToStaticMarkup(
      <ComposerActionButtons
        policy={composerActionPolicy({
          turnStatus: 'running',
          hasDraft: true,
          ...available,
          actionPending: false,
          sendBlocked: false,
        })}
        onPrimary={vi.fn()}
        onInterrupt={vi.fn()}
      />,
    );

    expect(html).toContain('aria-label="キューに追加"');
    expect(html).toContain('class="send-btn-label">キュー</span>');
  });

  it('blocks every operation while one task action is pending', () => {
    const policy = composerActionPolicy({
      turnStatus: 'running',
      hasDraft: true,
      ...available,
      actionPending: true,
      sendBlocked: false,
    });

    expect(policy.primary.disabled).toBe(true);
    expect(policy.interrupt.disabled).toBe(true);
  });

  it('submits plain Enter but preserves IME composition and Shift+Enter newline', () => {
    expect(composerSubmitShortcut({ key: 'Enter', shiftKey: false, isComposing: false })).toBe(
      'submit',
    );
    expect(composerSubmitShortcut({ key: 'Enter', shiftKey: false, isComposing: true })).toBe(
      'none',
    );
    expect(composerSubmitShortcut({ key: 'Enter', shiftKey: true, isComposing: false })).toBe(
      'none',
    );
  });

  it('uses the same image-generation modifier for every Composer send action', () => {
    expect(composerMessageText('画像を作る', false)).toBe('画像を作る');
    expect(composerMessageText('画像を作る', true)).toContain('画像を作る');
    expect(composerMessageText('画像を作る', true)).not.toBe('画像を作る');
  });

  it.each([
    ['    担当を雇ってください。\n\nこの例文を画像にしてください。', false],
    ['担当を雇ってください。', true],
  ] as const)(
    'keeps image-mode examples distinct from hiring instructions (case %#)',
    (raw, hiring) => {
      const text = composerMessageText(raw, true);
      expect(isTeamScenarioInput(text)).toBe(hiring);
      expect(requiresTeamWorkersInput(text)).toBe(hiring);
      expect(isImageGenerationTurn(text)).toBe(true);
      expect(text.startsWith(IMAGEGEN_PREFIX)).toBe(true);
      expect(text.endsWith(raw)).toBe(true);
    },
  );

  it('restores a raw image draft without double-prefixing a retry', () => {
    const sentText = composerMessageText('画像を作る', true);
    const recovery = imageRequestFailureRecovery({
      currentDraft: sentText,
      rawDraft: '画像を作る',
      imageRequested: true,
      draftRestored: true,
      imageModeUnchanged: true,
    });

    expect(recovery).toEqual({ draft: '画像を作る', rearm: true });
    expect(composerMessageText(recovery.draft, recovery.rearm)).toBe(sentText);
    expect(
      imageRequestFailureRecovery({
        currentDraft: sentText,
        rawDraft: '画像を作る',
        imageRequested: true,
        draftRestored: false,
        imageModeUnchanged: true,
      }),
    ).toEqual({ draft: sentText, rearm: false });
    expect(
      imageRequestFailureRecovery({
        currentDraft: sentText,
        rawDraft: '画像を作る',
        imageRequested: true,
        draftRestored: true,
        imageModeUnchanged: false,
      }),
    ).toEqual({ draft: sentText, rearm: false });
  });
});
it.each([false, true])(
  'provides supplement stop even with a draft until confirmed (pending %s)',
  (stopping) => {
    const policy = composerActionPolicy({
      turnStatus: 'idle',
      hasDraft: true,
      canQueue: true,
      canStopAndSend: true,
      canCancel: false,
      actionPending: true,
      sendBlocked: true,
      supplement: { stopping },
    });
    expect(policy.primary.kind).toBe('cancel');
    expect(policy.primary.disabled).toBe(stopping);
    expect(policy.interrupt.visible).toBe(false);
  },
);
