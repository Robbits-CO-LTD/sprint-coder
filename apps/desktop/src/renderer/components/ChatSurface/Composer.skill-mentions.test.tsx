// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  skillSourceSchema,
  type SkillCatalogItem,
  type TurnSkillSelection,
} from '@sprint-coder/contracts';
import { Composer } from './Composer';
import { useAppStore } from '../../store/appStore';
import { mentionText, skillMentions } from './skill-mentions';

function item(id: string, source: SkillCatalogItem['ref']['source']): SkillCatalogItem {
  return {
    ref: { skillId: id, source, digest: 'a'.repeat(64) },
    name: id,
    description: id,
    kind: 'chat',
    enabled: true,
    removable: false,
    exportable: false,
    activationPolicy: 'manual',
    compatibility: {
      profile: 'portable',
      runtimeSupport: { codex: 'full', claude: 'full', grok: 'full', provider: 'full' },
      features: [],
      requestedTools: [],
      warnings: [],
      blockers: [],
      requiresConversion: false,
      nativeModeConsentRequired: false,
    },
  };
}
const first = item('outline', 'created');
const second = item('review', 'agents');
it('distinguishes same-name skills from different sources without adding inline text', () => {
  const other = item('outline', 'agents');
  const selections = [first, other].map(({ ref, kind }) => ({ ref, kind }));
  const text = '本文 $created:outline $agents:outline ';
  expect(skillMentions('本文', selections)).toEqual([]);
  expect(skillMentions(text, selections).map((m) => m.selection)).toEqual(selections);
  expect(mentionText(first.ref, [first.ref])).toBe('$outline');
  expect(skillMentions('$review is literal', [])).toHaveLength(0);
});
it('reads qualified mentions from every contracted source and leaves unknown qualifiers literal', () => {
  const selections = skillSourceSchema.options.map((source) => item('review', source));
  const refs = selections.map(({ ref }) => ref);
  for (const skill of selections) {
    const token = mentionText(skill.ref, refs);
    expect(skillMentions(token + '.', selections)).toEqual([
      { start: 0, end: token.length, selection: skill },
    ]);
    expect(
      skillMentions(
        token,
        selections.filter((other) => other !== skill),
      ),
    ).toEqual([]);
  }
  expect(skillMentions('$unknown:review', [...selections, item('unknown', 'created')])).toEqual([]);
});
const taskId = 'inline-skills';
const completedReply = {
  id: 'reply',
  taskId,
  turnId: 'previous-turn',
  author: 'assistant' as const,
  attachments: [],
  createdAt: '2026-11-22T00:00:00Z',
};

it('continues the same conversation with the enabled Skill the user approves', async () => {
  const creator = item('skill-creator', 'builtin');
  await withComposer(
    '',
    [first, creator],
    [firstSelection],
    async ({ container, send, change, key }) => {
      const button = () =>
        [...container.querySelectorAll('button')].find(
          (element) => element.textContent === 'builtin/skill-creator を使って続ける',
        );
      await act(async () =>
        useAppStore.setState({
          messagesByTask: {
            [taskId]: [{ ...completedReply, content: '使用するSkill「builtin/skill-creator」' }],
          },
          skillCatalog: [first, { ...creator, enabled: false }],
        }),
      );
      expect(button()).toBeUndefined();
      await act(async () => useAppStore.setState({ skillCatalog: [first, creator] }));
      expect(send).not.toHaveBeenCalled();
      await act(async () => button()!.click());
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId,
          skills: [firstSelection, { kind: creator.kind, ref: creator.ref }],
        }),
      );
      const retained = [firstSelection, { kind: creator.kind, ref: creator.ref }];
      expect(window.sprintCoder!.skills.setDraftSelection).toHaveBeenCalledExactlyOnceWith(
        taskId,
        retained,
      );
      expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual(retained);
      await change('続きの作業', 5);
      await key('Enter');
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: '続きの作業', skills: retained }),
      );
    },
  );
});

it.each(['save failure', 'deselection'])(
  'does not send after a continuation %s',
  async (scenario) => {
    const creator = item('skill-creator', 'builtin');
    await withComposer('', [creator], [], async ({ container, send }) => {
      let finish!: () => void;
      let fail!: (reason: Error) => void;
      const save = vi.fn().mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            finish = resolve;
            fail = reject;
          }),
      );
      Object.assign(window.sprintCoder!.skills, { setDraftSelection: save });
      await act(async () =>
        useAppStore.setState({
          messagesByTask: {
            [taskId]: [{ ...completedReply, content: '使用するSkill「builtin/skill-creator」' }],
          },
        }),
      );
      const button = [...container.querySelectorAll('button')].find(
        (element) => element.textContent === 'builtin/skill-creator を使って続ける',
      )!;
      await act(async () => {
        button.click();
        button.click();
      });
      expect(save).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      await act(async () => {
        if (scenario === 'save failure') fail(new Error('保存失敗'));
        else {
          const removed = useAppStore.getState().setSkillSelection(taskId, []);
          finish();
          await removed;
        }
      });
      expect(send).not.toHaveBeenCalled();
      expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([]);
    });
  },
);

it('uses recovered Task selections when a continuation retries a failed initial read', async () => {
  const creator = item('skill-creator', 'builtin');
  await withComposer('', [first, creator], [], async ({ container, send }) => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error('一時的な読み込み失敗'))
      .mockResolvedValue([firstSelection]);
    Object.assign(window.sprintCoder!.skills, { getDraftSelection: read });
    await act(async () => {
      useAppStore.setState({
        messagesByTask: {
          [taskId]: [{ ...completedReply, content: '使用するSkill「builtin/skill-creator」' }],
        },
        skillSelectionByTask: {},
      });
      expect(await useAppStore.getState().refreshSkillSelection(taskId)).toBe(false);
    });
    const button = [...container.querySelectorAll('button')].find(
      (element) => element.textContent === 'builtin/skill-creator を使って続ける',
    )!;
    await act(async () => button.click());
    expect(read.mock.calls).toEqual([[taskId], [taskId]]);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        taskId,
        skills: [firstSelection, { kind: creator.kind, ref: creator.ref }],
      }),
    );
  });
});

it('waits for a folder selection before resuming a folderless chat', async () => {
  await withComposer('', [first], [firstSelection], async ({ container, send }) => {
    const select = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ name: 'demo', path: '/demo' });
    Object.assign(window.sprintCoder!, { workspace: { select } });
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find((element) => element.textContent === label);
    await act(async () =>
      useAppStore.setState({
        tasks: [
          {
            id: taskId,
            title: 'Workspace continuation',
            projectId: null,
            pinned: false,
            archived: false,
            goal: null,
            goalState: null,
            workspacePath: null,
            localOnly: false,
            hasConversation: true,
            createdAt: completedReply.createdAt,
            updatedAt: completedReply.createdAt,
          },
        ],
        messagesByTask: {
          [taskId]: [{ ...completedReply, content: '作業フォルダーを選んでください。' }],
        },
      }),
    );
    await act(async () => button('作業フォルダーを選ぶ')!.click());
    expect(button('この作業フォルダーで続ける')).toBeUndefined();
    await act(async () => button('作業フォルダーを選ぶ')!.click());
    expect(select).toHaveBeenCalledWith(taskId);
    expect(send).not.toHaveBeenCalled();
    await act(async () => button('この作業フォルダーで続ける')!.click());
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ taskId, skills: [firstSelection] }),
    );
  });
});
const teamDraft = '/team リポジトリを並列調査して';
const firstSelection = { kind: first.kind, ref: first.ref };

it('keeps typing available while saved selections load without selecting, clearing or sending', async () => {
  await withComposer(
    '',
    [first, second],
    [firstSelection],
    async ({ container, textarea, key, send, change }) => {
      await act(async () =>
        useAppStore.setState({ skillSelectionLoadingByTask: { [taskId]: true } }),
      );
      expect(container.textContent).toContain('選択済みのSkillを読み込み中です');
      const remove = container.querySelector<HTMLButtonElement>(
        '[aria-label="Skill created/outline の選択を解除"]',
      )!;
      expect(remove.disabled).toBe(true);
      await change('本文 &review ', 11);
      expect(textarea.value).toBe('本文 &review ');
      expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([firstSelection]);
      await key('Enter');
      expect(send).not.toHaveBeenCalled();
      await act(async () => useAppStore.setState({ skillSelectionLoadingByTask: {} }));
      expect(remove.disabled).toBe(false);
      await change('続けてください', 7);
      await key('Enter');
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ text: '続けてください', skills: [firstSelection] }),
      );
    },
  );
});

it('shows a durable Skill chip without filling the editor or enabling an empty send', async () => {
  await withComposer(
    '',
    [first],
    [firstSelection],
    async ({ container, textarea, key, send, change }) => {
      expect(textarea.value).toBe('');
      expect(container.querySelector('.composer-skill-chip')?.textContent).toBe(first.name);
      await key('Enter');
      expect(send).not.toHaveBeenCalled();
      await change('次の依頼', 4);
      await key('Enter');
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ text: '次の依頼', skills: [firstSelection] }),
      );
      expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([firstSelection]);
    },
  );
});

// Issue #1638: Skills earlier Turns used stay with those replies; the input lists only what the
// next send will use.
it('shows only the Skills selected for the next send, not ones earlier Turns used', async () => {
  await withComposer('', [first, second], [], async ({ container }) => {
    await act(async () =>
      useAppStore.setState({
        activatedSkillsByTask: {
          [taskId]: [
            { turnId: 'turn-1', ref: first.ref, name: first.name },
            { turnId: 'turn-2', ref: second.ref, name: second.name },
          ],
        },
      }),
    );
    expect(container.textContent).not.toContain('使ったSkill');
    expect(container.textContent).not.toContain(first.name);
    expect(container.textContent).not.toContain(second.name);
    expect(container.querySelector('.composer-skill-chip')).toBeNull();

    await act(async () =>
      useAppStore.setState({
        skillSelectionByTask: { [taskId]: [{ kind: second.kind, ref: second.ref }] },
      }),
    );
    const chips = [...container.querySelectorAll('.composer-skill-chip')];
    expect(chips.map((chip) => chip.textContent)).toEqual([second.name]);
    expect(container.querySelector('[aria-label="次の送信で使うSkill"]')).not.toBeNull();
    expect(container.textContent).not.toContain(first.name);
  });
});

it('marks a changed digest unavailable using only the current Task catalog', async () => {
  const updated = { ...first, ref: { ...first.ref, digest: 'b'.repeat(64) } };
  await withComposer(
    '本文 $outline 続き',
    [updated],
    [firstSelection],
    async ({ container, textarea, send, key }) => {
      expect(container.textContent).toContain('選択した内容のSkillが見つかりません');
      await key('Enter');
      expect(send).not.toHaveBeenCalled();
      await act(async () => useAppStore.setState({ skillCatalogTaskId: 'different-task' }));
      expect(container.textContent).not.toContain('選択した内容のSkillが見つかりません');
      await act(async () => useAppStore.setState({ skillCatalogTaskId: taskId }));
      const remove = container.querySelector<HTMLButtonElement>(
        '[aria-label="Skill created/outline の選択を解除"]',
      )!;
      await act(async () => remove.click());
      expect(document.activeElement).toBe(textarea);
      expect(textarea.value).toBe('本文  続き');
      expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([]);
      await key('Enter');
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ skills: [] }));
    },
  );
});

it('explains a continuation Skill limit without clearing or sending the Task selections', async () => {
  const pins = Array.from({ length: 5 }, (_, index) => item(`kept-${index}`, 'created'));
  const selections = pins.map(({ kind, ref }) => ({ kind, ref }));
  await withComposer('', [...pins, first], selections, async ({ container, send }) => {
    await act(async () =>
      useAppStore.setState({
        messagesByTask: {
          [taskId]: [{ ...completedReply, content: '使用するSkill「created/outline」' }],
        },
      }),
    );
    const button = [...container.querySelectorAll('button')].find(
      (element) => element.textContent === 'created/outline を使って続ける',
    );
    expect(button?.disabled).toBe(true);
    expect(container.textContent).toContain('Chat Skillは最大5件です');
    await act(async () => button?.click());
    expect(send).not.toHaveBeenCalled();
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual(selections);
  });
});

async function withComposer(
  draft: string,
  catalog: SkillCatalogItem[],
  selections: TurnSkillSelection[],
  check: (ui: {
    container: HTMLElement;
    textarea: HTMLTextAreaElement;
    send: ReturnType<typeof vi.fn>;
    key: (key: string, options?: KeyboardEventInit) => Promise<boolean>;
    showCaret: (offset: number) => Promise<void>;
    change: (value: string, offset: number, inputType?: string) => Promise<void>;
  }) => Promise<void>,
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    window.setTimeout(callback, 0),
  );
  const send = vi.fn().mockResolvedValue({ turnId: 'accepted' });
  const saveSkills = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      tasks: { setDraft: vi.fn().mockResolvedValue(undefined) },
      skills: { setDraftSelection: saveSkills },
      turns: { start: send },
    },
  });
  useAppStore.setState(
    {
      ...useAppStore.getInitialState(),
      selectedTaskId: taskId,
      draftByTask: { [taskId]: draft },
      skillSelectionByTask: { [taskId]: selections },
      skillCatalog: catalog,
      skillCatalogRevision: '1',
      skillCatalogTaskId: taskId,
      permissionByTask: { [taskId]: { preset: 'ask', policyEpoch: 0 } },
    },
    true,
  );
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Composer taskId={taskId} />));
    const textarea = container.querySelector('textarea')!;
    const showCaret = async (offset: number) => {
      textarea.setSelectionRange(offset, offset);
      await act(async () => {
        textarea.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    };
    const key = async (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      });
      await act(async () => textarea.dispatchEvent(event));
      return event.defaultPrevented;
    };
    const change = async (value: string, offset: number, inputType = 'insertText') => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
          textarea,
          value,
        );
        textarea.setSelectionRange(offset, offset);
        textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
      });
    };
    await check({ container, textarea, send, showCaret, key, change });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useAppStore.setState(useAppStore.getInitialState(), true);
    Reflect.deleteProperty(window, 'sprintCoder');
    vi.unstubAllGlobals();
  }
}
it.each(['both', 'remove', 'ime', 'legacy-team'])(
  'submits the expected text and Skill bindings for %s',
  async (scenario) => {
    await withComposer(
      scenario === 'legacy-team' ? teamDraft : '先に $out 本文',
      [first, second],
      scenario === 'legacy-team' ? [firstSelection] : [],
      async ({ container, textarea, send, showCaret, key, change }) => {
        if (scenario === 'legacy-team') {
          expect(textarea.value).toBe(teamDraft);
          await showCaret(textarea.value.length);
          await key('Enter');
          expect(send).toHaveBeenCalledWith(
            expect.objectContaining({ text: teamDraft, skills: [firstSelection] }),
          );
          return;
        }
        await showCaret('先に $out'.length);
        expect(container.querySelector('[data-testid="slash-command-goal"]')).toBeNull();
        await key('Tab');
        expect(textarea.value).toBe('先に $outline 本文');
        await change(textarea.value + ' /rev', (textarea.value + ' /rev').length);
        await key('Enter');
        expect(textarea.value).toBe('先に $outline 本文 $review ');
        expect(
          [...container.querySelectorAll('.composer-skill-mention')].map((el) => el.textContent),
        ).toEqual(['$outline', '$review']);
        const picked = useAppStore.getState().skillSelectionByTask[taskId];
        expect(picked?.map((s) => s.ref)).toEqual([first.ref, second.ref]);
        if (scenario === 'ime') {
          const compose = (type: string) =>
            act(async () => textarea.dispatchEvent(new CompositionEvent(type, { bubbles: true })));
          await compose('compositionstart');
          await change('先に $outlined 本文 $review ', '先に $outlined'.length);
          expect(textarea.value).toBe('先に $outlined 本文 $review ');
          expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual(picked);
          await change('先に $outlineで 本文 $review ', '先に $outlineで'.length);
          await compose('compositionend');
          await key('Enter');
          expect(send).toHaveBeenCalledWith(
            expect.objectContaining({ text: '先に $outlineで 本文 $review ', skills: picked }),
          );
          return;
        }
        const removeFirst = scenario === 'remove';
        if (removeFirst) {
          await showCaret('先に $outline'.length);
          await key('Backspace');
          expect(textarea.value).toBe('先に  本文 $review ');
          expect(container.querySelectorAll('.composer-skill-mention')).toHaveLength(1);
          expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual(picked);
          await act(async () =>
            container
              .querySelector<HTMLButtonElement>(
                '[aria-label="Skill created/outline の選択を解除"]',
              )!
              .click(),
          );
        }
        await key('Enter');
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            text: removeFirst ? '先に  本文 $review ' : '先に $outline 本文 $review ',
            skills: removeFirst ? [{ kind: 'chat', ref: second.ref }] : picked,
          }),
        );
      },
    );
  },
);

it('converts two typed aliases at the edit position and sends both pinned Skills', async () => {
  await withComposer(
    '先に  本文',
    [first, second],
    [],
    async ({ textarea, change, key, send, container }) => {
      let caret = '先に '.length;
      for (const ch of '&outline &review') {
        const next = textarea.value.slice(0, caret) + ch + textarea.value.slice(caret);
        await change(next, ++caret);
      }
      expect(textarea.value).toBe('先に $outline $review 本文');
      expect(textarea.selectionStart).toBe(caret);
      expect(
        [...container.querySelectorAll('.composer-skill-mention')].map((el) => el.textContent),
      ).toEqual(['$outline', '$review']);
      await key('Enter');
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          text: '先に $outline $review 本文',
          skills: [firstSelection, { kind: second.kind, ref: second.ref }],
        }),
      );
    },
  );
});
it('selects an exact dollar mention at a typed space and warns before sending an unbound mention', async () => {
  await withComposer('', [first], [], async ({ change, key, send, textarea }) => {
    expect(textarea.placeholder).toContain('/ で Skill');
    await change('$outline', '$outline'.length);
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([]);
    await change('$outline ', '$outline '.length);
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([firstSelection]);
    await key('Enter');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ skills: [firstSelection] }));
  });
  await withComposer('', [first], [], async ({ change, key, send, container }) => {
    await change('$outline ', '$outline '.length, 'insertFromPaste');
    await key('Enter');
    expect(send).not.toHaveBeenCalled();
    expect(container.textContent).toContain('入力した名前のSkillが選択されていません');
    await key('Enter');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: '$outline ', skills: [] }));
  });
});

it('uses the Space key to bind an exact Skill even without an insertText event', async () => {
  await withComposer('', [first], [], async ({ change, key, send, textarea }) => {
    await change('$outline', '$outline'.length);
    if (!(await key(' '))) await change('$outline ', '$outline '.length, 'insertReplacementText');

    expect(textarea.value).toBe('$outline ');
    expect(textarea.selectionStart).toBe('$outline '.length);
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([firstSelection]);
    await key('Enter');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ skills: [firstSelection] }));
  });
});

it('leaves Space to the editor when no complete, unambiguous Skill may be selected', async () => {
  const longer = item('outline-extra', 'created');
  const blocked = { ...item('blocked', 'created'), enabled: false };
  await withComposer('', [first, longer, blocked], [], async ({ change, key, textarea }) => {
    for (const [value, offset, modifiers] of [
      ['ordinary', 8, {}],
      ['$blocked', 8, {}],
      ['$outline-extra', 8, {}],
      ['$outline', 8, { isComposing: true }],
      ['$outline', 8, { shiftKey: true }],
      ['$outline', 8, { ctrlKey: true }],
    ] as const) {
      await change(value, offset);
      expect(await key(' ', modifiers)).toBe(false);
      expect(textarea.value).toBe(value);
      expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([]);
    }
    await change('$outline', 8);
    textarea.setSelectionRange(3, 8);
    expect(await key(' ')).toBe(false);
  });
  await withComposer('', [first, item('outline', 'builtin')], [], async ({ change, key }) => {
    await change('$outline', 8);
    expect(await key(' ')).toBe(false);
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([]);
  });
});

it('defers shared prefixes and respects source ambiguity, availability and the selection limit', async () => {
  const duplicate = item('outline', 'builtin');
  const disabled = { ...item('off', 'created'), enabled: false };
  const blocked = item('blocked', 'created');
  for (const rt of ['codex', 'provider', 'claude', 'grok'] as const)
    blocked.compatibility.runtimeSupport[rt] = 'blocked';
  const longer = item('review-pr', 'created');
  const catalog = [first, duplicate, second, longer, disabled, blocked];
  await withComposer('', catalog, [], async ({ change, textarea }) => {
    for (const raw of [
      '&missing',
      '&outline',
      '&off',
      '&blocked',
      '&review',
      'https://x/?q=1&review',
    ]) {
      await change(raw, raw.length);
      expect(textarea.value).toBe(raw);
      expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([]);
    }
    await change('&review-pr', 10);
    expect(textarea.value).toBe('$review-pr');
    await change('&review ', 8);
    expect(textarea.value).toBe('$review ');
    await change('&review-pr', 10, 'insertFromPaste');
    expect(textarea.value).toBe('&review-pr');
    expect(
      useAppStore.getState().skillSelectionByTask[taskId]?.map(({ ref }) => ref.skillId),
    ).toEqual(['review-pr', 'review']);
  });
  const selected = Array.from({ length: 5 }, (_, i) => item('picked-' + i, 'created'));
  const raw = selected.map((s) => '$' + s.ref.skillId).join(' ') + ' &review';
  await withComposer(
    raw.slice(0, -1),
    [...selected, second],
    selected.map(({ kind, ref }) => ({ kind, ref })),
    async ({ change, textarea }) => {
      await change(raw, raw.length);
      expect(textarea.value).toBe(raw);
      expect(useAppStore.getState().skillSelectionByTask[taskId]).toHaveLength(5);
    },
  );
});

it('keeps both qualified sources when a second same-name Skill is explicitly selected', async () => {
  const older = item('review', 'created');
  const raw = '$review &agents:review';
  await withComposer(
    '$review &agents:revie',
    [older, second],
    [{ kind: older.kind, ref: older.ref }],
    async ({ change, textarea, send, key }) => {
      await change(raw, raw.length);
      expect(textarea.value).toBe('$review $agents:review');
      expect(textarea.selectionStart).toBe(textarea.value.length);
      await key('Enter');
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          skills: [
            { kind: older.kind, ref: older.ref },
            { kind: second.kind, ref: second.ref },
          ],
        }),
      );
    },
  );
});

it('keeps the selected Skill and sends punctuation after its inline name', async () => {
  await withComposer(
    '',
    [{ ...second, description: 'Run a review.' }],
    [],
    async ({ change, textarea, key, send, container }) => {
      await change('&review', 7);
      await change('$review.', 8);
      expect(container.querySelector('.composer-skill-mention')?.textContent).toBe('$review');
      expect(textarea.value).toBe('$review.');
      await key('Enter');
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          text: '$review.',
          skills: [{ kind: second.kind, ref: second.ref }],
        }),
      );
    },
  );
});
