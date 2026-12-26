// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  StageGraph as StageGraphModel,
  StageGraphEdge,
  StageGraphNode,
  StageNodeResume,
  StageResumeHow,
} from '../../lib/live-stage-graph';
import { StageGraph, type StageGraphProps } from './StageGraph';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t0 = new Date(2026, 11, 22, 13, 20).getTime();
const MINUTE = 60_000;
const SIZE = { width: 1392, height: 664 };

const node = (
  id: string,
  kind: StageGraphNode['kind'],
  rest: Partial<StageGraphNode> = {},
): StageGraphNode => ({
  id,
  kind,
  title: id,
  text: null,
  laneId: kind === 'request' ? null : id,
  who: null,
  role: kind === 'leader' ? 'leader' : kind === 'agent' ? 'worker' : null,
  state: kind === 'request' ? null : 'running',
  assignedAt: null,
  startedAt: t0,
  endedAt: null,
  line: null,
  quietSince: null,
  approvalIds: [],
  files: null,
  waitReason: null,
  queueReason: null,
  blockedBy: null,
  resume: null,
  executionIds: [],
  artifact: null,
  parentId: kind === 'request' ? null : kind === 'leader' ? 'request' : 'leader',
  afterIds: [],
  ...rest,
});
const parked = (how: StageResumeHow | null): StageNodeResume => ({
  how,
  executionId: 'e',
  missionId: 'm',
  stepKey: null,
  generation: null,
  reviewRequired: false,
});
const assigned = (from: string, to: string, at = t0): StageGraphEdge => ({
  id: `assigned:${from}>${to}`,
  kind: 'assigned',
  from,
  to,
  records: [{ source: 'execution', id: `e-${to}`, at }],
});
const reported = (from: string, at: number, failed = false): StageGraphEdge => ({
  id: `reported:${from}>leader`,
  kind: 'reported',
  from,
  to: 'leader',
  records: [
    {
      source: 'team-message',
      id: `m-${from}`,
      at,
      executionId: `e-${from}`,
      executionState: failed ? 'failed' : 'completed',
      status: failed ? 'failed' : 'succeeded',
    },
  ],
});
const graphOf = (
  nodes: StageGraphNode[],
  edges: StageGraphEdge[],
  rest: Partial<StageGraphModel> = {},
): StageGraphModel => ({
  mode: 'workers',
  nodes,
  edges,
  undrawn: [],
  unplacedApprovalIds: [],
  unplacedArtifactIds: [],
  key: JSON.stringify(nodes.map(({ id, parentId, afterIds }) => [id, parentId, afterIds])),
  ...rest,
});
const base = () => [
  node('request', 'request', { title: 'ボス戦を足す' }),
  node('leader', 'leader', { title: 'Leader' }),
  node('動き', 'agent', { line: '編集 game/boss/attacks.ts' }),
  node('判定', 'agent', { state: 'completed', endedAt: t0 + 20 * MINUTE }),
];
const baseEdges = () => [
  assigned('request', 'leader'),
  assigned('leader', '動き'),
  assigned('leader', '判定'),
];

describe('StageGraph', () => {
  let host: HTMLDivElement;
  let root: Root;
  const onSelect = vi.fn<(id: string | null) => void>();
  const render = (graph: StageGraphModel, props: Partial<StageGraphProps> = {}) =>
    act(() =>
      root.render(
        <StageGraph
          graph={graph}
          motion="full"
          now={t0 + 30 * MINUTE}
          selectedId={null}
          onSelect={onSelect}
          size={SIZE}
          {...props}
        />,
      ),
    );
  const all = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];
  const wire = (name: string) => host.querySelector(`[data-wire="${name}"]`);

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    onSelect.mockClear();
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('draws every thing as a button and every record as a line, with nothing selected', () => {
    render(graphOf(base(), baseEdges()));
    expect(all('.sg-node').map((item) => item.tagName)).toEqual(Array(4).fill('BUTTON'));
    expect(all('.sg-wire[data-wire]')).toHaveLength(3);
    expect(host.querySelector('.sg-wires')?.getAttribute('aria-hidden')).toBe('true');
    // Nothing is selected at first, so no line is told apart from the others.
    expect(all('[aria-pressed="true"]')).toHaveLength(0);
    expect(all('.sg-wire.is-on')).toHaveLength(0);
    expect(host.querySelector('[data-testid="stage-graph-detail"]')).toBeNull();
    // A state is its word as well as its colour, and the Leader is named as the product names it.
    expect(host.querySelector('[data-node="判定"]')?.textContent).toContain('終了');
    expect(host.querySelector('[data-node="leader"]')?.textContent).toContain('まとめ役');
    // A box is read out as what it shows: its state, its name and what it says.
    const box = host.querySelector('[data-node="動き"]')!;
    expect(box.getAttribute('aria-label')).toBeNull();
    expect(box.textContent).toContain('進行中');
    expect(box.textContent).toContain('編集 game/boss/attacks.ts');
  });

  it('draws a line that passes other columns only for what is selected', () => {
    // 判定 was handed its work by 動き, and reports past it to the Leader.
    const nodes = [
      ...base().slice(0, 3),
      node('判定', 'agent', { parentId: '動き', state: 'completed', endedAt: t0 + 20 * MINUTE }),
    ];
    const edges = [
      assigned('request', 'leader'),
      assigned('leader', '動き'),
      assigned('動き', '判定'),
      reported('判定', t0 + 20 * MINUTE),
    ];
    const graph = graphOf(nodes, edges);
    render(graph);
    expect(wire('reported:判定>leader')).toBeNull();
    expect(all('.sg-wire[data-wire]')).toHaveLength(3);
    // No word about what is not drawn.
    expect(host.textContent).not.toMatch(/線にしていない|省略|ノード/u);
    expect(host.querySelector('.sg-legend')?.textContent).not.toContain('報告が届いた');
    render(graph, { selectedId: '判定' });
    expect(wire('reported:判定>leader')?.classList.contains('is-on')).toBe(true);
    expect(host.querySelector('.sg-legend')?.textContent).toContain('報告が届いた');
    render(graph, { selectedId: '動き' });
    expect(wire('reported:判定>leader')).toBeNull();
  });

  it('closes the details with Escape and gives the focus back to the box', () => {
    const graph = graphOf(base(), baseEdges());
    render(graph, { selectedId: '動き' });
    const box = host.querySelector<HTMLElement>('[data-node="動き"]')!;
    act(() => {
      host
        .querySelector<HTMLElement>('[data-testid="stage-graph-detail"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onSelect).toHaveBeenLastCalledWith(null);
    expect(document.activeElement).toBe(box);
  });

  it('strengthens the lines of what is selected and leaves the others as they are', () => {
    const graph = graphOf(base(), baseEdges());
    render(graph);
    act(() => host.querySelector<HTMLElement>('[data-node="動き"]')?.click());
    expect(onSelect).toHaveBeenLastCalledWith('動き');

    render(graph, { selectedId: '動き' });
    expect(wire('assigned:leader>動き')?.classList.contains('is-on')).toBe(true);
    expect(wire('assigned:leader>判定')?.getAttribute('class')).toBe('sg-wire is-assigned');
    expect(host.querySelector('[data-node="動き"]')?.getAttribute('aria-pressed')).toBe('true');
    // Pressing it again lets go of it.
    act(() => host.querySelector<HTMLElement>('[data-node="動き"]')?.click());
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it('runs a light along a line once when its record arrives, and replays nothing on opening', () => {
    const now = t0 + 30 * MINUTE;
    const done = [...baseEdges(), reported('判定', t0 + 20 * MINUTE)];
    render(graphOf(base(), done), { now });
    // Opened on work already reported: that is history.
    expect(all('.sg-pulse')).toHaveLength(0);
    expect(all('.is-new')).toHaveLength(0);

    render(graphOf(base(), [...done, reported('動き', now)]), { now });
    expect(all('.sg-pulse')).toHaveLength(1);
    expect(wire('reported:動き>leader')?.classList.contains('is-lit')).toBe(true);
    // The same records again, as every update brings them: still the one light.
    render(graphOf(base(), [...done, reported('動き', now)]), { now: now + 1_000 });
    expect(all('.sg-pulse')).toHaveLength(1);
    // And it is let go of.
    render(graphOf(base(), [...done, reported('動き', now)]), { now: now + 10_000 });
    expect(all('.sg-pulse')).toHaveLength(0);
  });

  it('does not light a record that arrives late about something long past', () => {
    const now = t0 + 30 * MINUTE;
    render(graphOf(base(), baseEdges()), { now });
    render(graphOf(base(), [...baseEdges(), reported('判定', t0 + 20 * MINUTE)]), { now });
    expect(all('.sg-pulse')).toHaveLength(0);
  });

  it('lets a new Worker grow out of whoever handed it its work', () => {
    const now = t0 + 30 * MINUTE;
    render(graphOf(base(), baseEdges()), { now });
    const hired = node('効果音', 'agent', { parentId: '動き', assignedAt: now, startedAt: now });
    render(graphOf([...base(), hired], [...baseEdges(), assigned('動き', '効果音', now)]), { now });
    const box = host.querySelector<HTMLElement>('[data-node="効果音"]');
    expect(box?.classList.contains('is-new')).toBe(true);
    // From where its giver is: to the left of its own place.
    expect(Number.parseFloat(box?.style.getPropertyValue('--fx') ?? '0')).toBeLessThan(0);
    expect(all('.sg-node.is-new')).toHaveLength(1);
    expect(wire('assigned:動き>効果音')?.classList.contains('is-lit')).toBe(true);
  });

  it('hands the motion setting to the style sheet, which holds every movement', () => {
    const graph = graphOf(base(), baseEdges());
    for (const motion of ['full', 'calm', 'none'] as const) {
      render(graph, { motion });
      expect(host.querySelector('.stage-graph')?.getAttribute('data-motion')).toBe(motion);
    }
  });

  it('keeps approval lines hidden for the CSS glide duration after the last move', () => {
    vi.useFakeTimers();
    try {
      const initial = graphOf(base(), baseEdges());
      const joined = graphOf(
        [...base(), node('音', 'agent')],
        [...baseEdges(), assigned('leader', '音')],
      );
      render(initial);
      const graph = host.querySelector<HTMLElement>('.stage-graph')!;
      const gliding = () => graph.classList.contains('is-gliding');
      for (const motion of ['none', 'calm'] as const) {
        render(joined, { motion });
        expect(gliding()).toBe(false);
        render(initial, { motion });
      }
      render(joined);
      expect(gliding()).toBe(true);
      const duration = graph.style.getPropertyValue('--sg-glide-duration');
      expect(duration).toMatch(/^\d+ms$/u);
      const ms = Number.parseInt(duration, 10);
      act(() => void vi.advanceTimersByTime(ms));
      render(initial);
      act(() => void vi.advanceTimersByTime(ms + 79));
      expect(gliding()).toBe(true);
      act(() => void vi.advanceTimersByTime(1));
      expect(gliding()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says on the box and in the details that a file is gone, and what is only counted', () => {
    const files = {
      total: 4,
      shown: ['app › old.ts', 'app › a.ts'],
      removed: ['app › old.ts'],
      partial: true,
      atLeast: true as const,
    };
    const nodes = [...base(), node('job:s1', 'job', { who: '申請画面', files })];
    render(graphOf(nodes, [...baseEdges(), assigned('leader', 'job:s1')]), {
      selectedId: 'job:s1',
    });
    const detail = host.querySelector('[data-testid="stage-graph-detail"]')!;
    expect(detail.querySelector('h4')!.textContent).toBe('変わったファイル 4以上途中の記録');
    expect(all('.sg-filelist li').map((item) => item.textContent)).toEqual([
      'old.ts削除 · app ›',
      'a.tsapp ›',
      'ほか 2 件以上',
    ]);
    // One AI alone: the file stands on the picture itself.
    const alone = node('file:leader:r:old.ts', 'artifact', {
      title: 'app › old.ts',
      artifact: {
        id: 'file:leader:r:old.ts',
        kind: 'file',
        label: 'app › old.ts',
        by: 'leader',
        at: null,
        ok: null,
        exitCode: null,
        deleted: true,
      },
    });
    render(graphOf([...base().slice(0, 2), alone], [baseEdges()[0]!], { mode: 'solo' }));
    expect(host.querySelector('[data-node="file:leader:r:old.ts"] em')!.textContent).toBe(
      '削除したファイル',
    );
  });

  it('says in the details what a box has no room for: three files, then how many more', () => {
    const files = { total: 5, shown: ['src/pages/Form.tsx', 'src/a.ts', 'b.ts'], partial: false };
    const long = '経費の申請画面に、領収書を付ける欄を足す。'.repeat(20);
    const nodes = [
      ...base(),
      node('job:s1', 'job', { title: long.slice(0, 40), text: long, who: '申請画面', files }),
    ];
    const graph = graphOf(nodes, [...baseEdges(), assigned('leader', 'job:s1')]);
    render(graph, { selectedId: 'job:s1' });
    const detail = host.querySelector('[data-testid="stage-graph-detail"]');
    expect(detail?.querySelector('.sg-text')?.textContent).toBe(long);
    const listed = [...(detail?.querySelectorAll('.sg-filelist li') ?? [])].map((item) => [
      ...item.querySelectorAll('b, small'),
    ]);
    expect(listed).toHaveLength(4);
    // The name comes first, its folder small after it.
    expect(listed[0]?.map((item) => `${item.tagName}:${item.textContent}`)).toEqual([
      'B:Form.tsx',
      'SMALL:src/pages/',
    ]);
    expect(detail?.querySelector('.sg-more')?.textContent).toBe('ほか 2 件');
    expect(detail?.textContent).toContain('任された');
    // The box itself keeps to its lines: the style sheet clamps the title to two.
    expect(host.querySelector('[data-node="job:s1"] .sg-title')?.textContent).toBe(
      long.slice(0, 40),
    );
  });

  it('puts the details where the parent says, with what the parent adds', () => {
    const slot = document.createElement('aside');
    document.body.append(slot);
    render(graphOf(base(), baseEdges()), {
      selectedId: '動き',
      detailContainer: slot,
      renderDetail: (selection) =>
        selection.kind === 'node' ? <p data-testid="more">{selection.node.id} の記録</p> : null,
    });
    expect(host.querySelector('[data-testid="stage-graph-detail"]')).toBeNull();
    expect(slot.querySelector('[data-testid="more"]')?.textContent).toBe('動き の記録');
    slot.remove();
  });

  it('上限で止まった工程の詳細には、再開のボタンの代わりに知らせを出す', () => {
    const nodes = [
      ...base().slice(0, 2),
      node('表示', 'agent', { state: 'resume', resume: parked('mission') }),
      node('音', 'agent', { state: 'resume', resume: parked('mission') }),
    ];
    const graph = graphOf(nodes, [
      ...baseEdges(),
      assigned('leader', '表示'),
      assigned('leader', '音'),
    ]);
    const nodeNotice = (shown: StageGraphNode) =>
      shown.id === '表示' ? <p data-testid="limit-sample">上限の知らせ</p> : null;
    render(graph, { onResume: vi.fn(), nodeNotice, selectedId: '表示' });
    const detail = host.querySelector('[data-testid="stage-graph-detail"]')!;
    expect(detail.querySelector('[data-testid="limit-sample"]')).not.toBeNull();
    expect(all('.sg-act').some((button) => button.textContent === '再開する')).toBe(false);
    // 知らせの無い工程は、前と同じ再開を出す。
    render(graph, { onResume: vi.fn(), nodeNotice, selectedId: '音' });
    expect(all('.sg-act').some((button) => button.textContent === '再開する')).toBe(true);
  });

  it('says at once how many approvals wait and whose, also one no box is credited with', () => {
    const onOpenApproval = vi.fn();
    const nodes = [
      ...base().slice(0, 2),
      node('動き', 'agent', { state: 'approval', approvalIds: ['ap1', 'ap2'] }),
      node('判定', 'agent', { state: 'failed' }),
      node('音', 'agent', { quietSince: t0 + 25 * MINUTE }),
      node('表示', 'agent', {
        state: 'resume',
        resume: parked('mission'),
      }),
    ];
    const graph = graphOf(
      nodes,
      [...baseEdges(), assigned('leader', '音'), assigned('leader', '表示')],
      { unplacedApprovalIds: ['ap3'] },
    );
    const onResume = vi.fn();
    render(graph, {
      onOpenApproval,
      onResume,
      selectedId: '表示',
      approvals: [
        {
          id: 'ap3',
          by: null,
          requester: '一覧の画面',
          label: '',
          target: '',
          at: null,
          expiresAt: null,
        },
      ],
    });
    expect(host.querySelector('.sg-count')?.textContent).toBe('承認待ち 3件');
    // Every approval first, then silence, failure and what waits to be resumed.
    expect(all('.sg-attention .sg-chip').map((chip) => chip.textContent)).toEqual([
      '承認待ち動き',
      '承認待ち一覧の画面',
      '反応なし 5分音',
      '失敗判定',
      '再開待ち表示',
    ]);
    expect(host.querySelector('[data-node="動き"]')?.textContent).toContain('承認待ち 2件');
    act(() => all('.sg-attention .sg-chip')[1]?.click());
    expect(onOpenApproval).toHaveBeenCalledWith('ap3');
    // Whoever asks is selected, and the first thing it asks is opened.
    act(() => all('.sg-attention .sg-chip')[0]?.click());
    expect(onSelect).toHaveBeenLastCalledWith('動き');
    expect(onOpenApproval).toHaveBeenLastCalledWith('ap1');
    // Silence and failure have no card to open.
    act(() => all('.sg-attention .sg-chip')[2]?.click());
    expect(onSelect).toHaveBeenLastCalledWith('音');
    expect(onOpenApproval).toHaveBeenCalledTimes(2);
    // What waits for a person can be resumed from here, when the parent can.
    const resume = all('.sg-act').find((button) => button.textContent === '再開する');
    act(() => resume?.click());
    expect(onResume).toHaveBeenCalledWith(
      expect.objectContaining({ id: '表示' }),
      parked('mission'),
    );
  });

  it('draws the line to an approval card only where no other box is in its way', async () => {
    const frame = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      return this.hasAttribute('data-card') ? frame(1300, 40, 300, 200) : frame(0, 0, 1280, 700);
    });
    const card = document.createElement('div');
    card.setAttribute('data-card', '');
    document.body.append(card);
    const frames = () =>
      act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
      });
    try {
      // A Worker in the last column: nothing between it and the card.
      const worker = [
        ...base().slice(0, 2),
        node('動き', 'agent', { state: 'approval', approvalIds: ['ap1'] }),
      ];
      render(graphOf(worker, [assigned('request', 'leader'), assigned('leader', '動き')]), {
        approvalAnchor: () => card,
      });
      await frames();
      expect(all('.sg-approval-lines g')).toHaveLength(1);

      // The Leader asks, and its Workers stand between it and the card: a line from behind them
      // would read as theirs.
      const lead = [
        base()[0]!,
        node('leader', 'leader', { title: 'Leader', state: 'approval', approvalIds: ['ap1'] }),
        ...base().slice(2),
      ];
      render(graphOf(lead, baseEdges()), { approvalAnchor: () => card });
      await frames();
      expect(all('.sg-approval-lines g')).toHaveLength(0);
      expect(host.querySelector('.sg-count')?.textContent).toBe('承認待ち 1件');
    } finally {
      rect.mockRestore();
      card.remove();
    }
  });

  it('does not name twice the one file a line names already', () => {
    const files = (total: number) => ({ shown: ['game/boss/attacks.ts'], total, partial: false });
    render(
      graphOf(
        [
          ...base().slice(0, 2),
          node('動き', 'agent', { line: '編集 game/boss/attacks.ts', files: files(1) }),
          node('判定', 'agent', { line: '編集 game/boss/attacks.ts', files: files(3) }),
          node('音', 'agent', { line: '音を合わせています', files: files(1) }),
        ],
        [...baseEdges(), assigned('leader', '音')],
      ),
    );
    const foot = (id: string) => host.querySelector(`[data-node="${id}"] .sg-files`)?.textContent;
    expect(foot('動き')).toBeUndefined();
    expect(foot('判定')).toBe('attacks.ts ほか 2 件');
    expect(foot('音')).toBe('attacks.ts');
  });

  it('offers no resume that would be refused', () => {
    const nodes = [...base(), node('表示', 'agent', { state: 'resume', resume: parked(null) })];
    render(graphOf(nodes, baseEdges()), { selectedId: '表示', onResume: vi.fn() });
    expect(host.querySelector('[data-testid="stage-graph-detail"]')?.textContent).toContain(
      '再開待ち',
    );
    expect(all('.sg-act')).toHaveLength(0);
  });

  it('says why a job waits for its turn, and that a report was of a failure', () => {
    const nodes = [
      ...base(),
      node('待ち', 'agent', { state: 'queued', queueReason: 'rate_limit', line: '前の報告' }),
    ];
    const edges = [...baseEdges(), reported('判定', t0, true), reported('動き', t0)];
    render(graphOf(nodes, edges), { selectedId: '判定' });
    expect(host.querySelector('[data-node="待ち"]')?.textContent).toContain(
      '接続先の利用制限が解けるのを待っています',
    );
    const links = () => all('.sg-links-list em').map((item) => item.textContent);
    expect(links()).toEqual(['任された', '失敗を報告した']);
    render(graphOf(nodes, edges), { selectedId: 'leader' });
    expect(links()).toContain('失敗の報告が届いた');
    expect(links()).toContain('報告が届いた');
  });

  it('says a job cannot begin behind one that failed or was canceled, and counts it apart', () => {
    const waits = { state: 'queued', waitReason: 'dependencies' } as const;
    const nodes = [
      ...base().slice(0, 2),
      node('元', 'job', { state: 'failed', endedAt: t0 + MINUTE }),
      node('次', 'job', { ...waits, blockedBy: 'failed', afterIds: ['元'] }),
      node('取消の後', 'job', { ...waits, blockedBy: 'canceled' }),
      node('順番', 'job', waits),
    ];
    render(graphOf(nodes, [assigned('request', 'leader')]), { selectedId: '次' });
    const box = (id: string) => host.querySelector(`[data-node="${id}"]`);
    expect(box('次')?.textContent).toContain('始められません');
    expect(box('次')?.textContent).toContain('手前の仕事が失敗したため、始められません');
    expect(box('次')?.textContent).not.toContain('待っています');
    expect(box('次')?.textContent).not.toContain('順番待ち');
    expect(box('次')?.classList.contains('is-blocked')).toBe(true);
    expect(box('取消の後')?.textContent).toContain('手前の仕事が取り消されたため、始められません');
    // One that only waits for its turn keeps its words.
    expect(box('順番')?.textContent).toContain('順番待ち');
    expect(box('順番')?.textContent).toContain('前の仕事を待っています');
    expect(host.querySelector('[data-testid="stage-graph-detail"]')?.textContent).toContain(
      '手前の仕事が失敗したため、始められません',
    );
    // In a box that holds many, they are not counted with those that wait for their turn.
    const crowd = Array.from({ length: 60 }, (_, index) =>
      node(`j${index}`, 'job', index < 2 ? { ...waits, blockedBy: 'failed' } : waits),
    );
    render(graphOf([...base().slice(0, 2), ...crowd], [assigned('request', 'leader')]), {
      size: { width: 868, height: 520 },
    });
    const head = host.querySelector('.sg-group-head')?.textContent ?? '';
    expect(head).toContain('始められません 2');
    expect(head).toContain('順番待ち 58');
  });

  it('names those who need eyes first in a box that holds many', () => {
    const states: StageGraphNode['state'][] = [
      'completed',
      'running',
      'resume',
      'failed',
      'approval',
    ];
    const crowd = Array.from({ length: 100 }, (_, index) =>
      node(`w${index}`, 'agent', {
        state: states[index] ?? (index % 2 === 0 ? 'running' : 'completed'),
        approvalIds: index === 4 ? ['ap'] : [],
        quietSince: index === 6 ? t0 : null,
      }),
    );
    const graph = graphOf(
      [...base().slice(0, 2), ...crowd],
      [assigned('request', 'leader'), ...crowd.map(({ id }) => assigned('leader', id))],
    );
    render(graph, { size: { width: 868, height: 520 } });
    const group = host.querySelector('.sg-group');
    expect(group?.classList.contains('has-approval')).toBe(true);
    expect(group?.querySelector('.sg-group-head')?.textContent).toContain('担当 100');
    expect(group?.querySelector('.sg-group-head')?.textContent).toContain('承認待ち 1');
    expect(all('.sg-dot')).toHaveLength(100);
    // One stop for the keyboard, however many are in it.
    expect(all('.sg-dot').filter((dot) => dot.tabIndex === 0)).toHaveLength(1);
    const named = all('.sg-group > .sg-named').map((row) => row.querySelector('em')?.textContent);
    expect(named.slice(0, 5)).toEqual(['承認待ち', '動きなし 30分', '失敗', '再開待ち', '進行中']);
    // Every one of them can be reached: the box opens as a list.
    act(() => host.querySelector<HTMLElement>('.sg-group-head')?.click());
    const id = onSelect.mock.lastCall?.[0];
    render(graph, { size: { width: 868, height: 520 }, selectedId: id ?? null });
    expect(all('.sg-members li')).toHaveLength(100);
  });

  it('tells who did part of the work apart from who finished, in every size of box', () => {
    const partial = { state: 'completed', partial: true, endedAt: t0 + MINUTE } as const;
    const half = node('半分', 'agent', { ...partial, line: '一部まで：半分できました' });
    const edges = [...baseEdges(), assigned('leader', '半分')];
    const few = graphOf([...base(), half], edges);
    const shows = (selector: string, state: string, word: string) => {
      const box = host.querySelector(selector);
      expect(box?.classList.contains(`is-${state}`)).toBe(true);
      expect(box?.querySelector(`.sg-mark.is-${state}`)).not.toBeNull();
      expect(box?.querySelector('em')?.textContent).toBe(word);
    };
    for (const [form, size] of [
      ['large', SIZE],
      ['compact', { width: 420, height: 300 }],
    ] as const) {
      render(few, { size });
      shows(`.sg-node.is-${form}[data-node="半分"]`, 'partial', '一部まで');
      shows('.sg-node[data-node="判定"]', 'completed', '終了');
    }
    render(few, { selectedId: '半分' });
    shows('.sg-detail .sg-state', 'partial', '一部まで');

    // An approval that waits is said first, whatever was answered before.
    render(graphOf([...base(), { ...half, state: 'approval', approvalIds: ['ap'] }], edges));
    shows('.sg-node[data-node="半分"]', 'approval', '承認待ち');

    const crowd = Array.from({ length: 40 }, (_, index) =>
      node(
        `w${index}`,
        'agent',
        index === 30 ? partial : { state: 'completed', endedAt: t0 + MINUTE },
      ),
    );
    const many = graphOf(
      [...base().slice(0, 2), ...crowd],
      [assigned('request', 'leader'), ...crowd.map(({ id }) => assigned('leader', id))],
    );
    render(many, { size: { width: 868, height: 520 } });
    expect(host.querySelector('.sg-group-head > span')?.textContent).toBe('一部まで 1 · 終了 39');
    shows('.sg-group > .sg-named', 'partial', '一部まで');
    const dot = (id: string) => host.querySelector(`.sg-dot[data-node="${id}"]`);
    expect(dot('w30')?.getAttribute('aria-label')).toBe('一部まで、w30');
    expect(dot('w30')?.querySelector('.sg-mark.is-partial')).not.toBeNull();
    expect(dot('w1')?.getAttribute('aria-label')).toBe('終了、w1');
  });

  it('keeps to the records: no promise of an end, and no word of its own making', () => {
    const nodes = [
      ...base(),
      node('job:s2', 'job', {
        state: 'queued',
        startedAt: null,
        waitReason: 'dependencies',
        afterIds: ['動き'],
      }),
    ];
    const after: StageGraphEdge = {
      id: 'after',
      kind: 'after',
      from: '動き',
      to: 'job:s2',
      records: [
        { source: 'mission-step', id: 'e', missionId: 'm', stepKey: 's2', dependsOn: 's1' },
      ],
    };
    render(graphOf(nodes, [...baseEdges(), after, reported('判定', t0, true)]), {
      selectedId: 'job:s2',
    });
    const text = host.textContent ?? '';
    expect(text).not.toMatch(/ノード|%|％|完成予定|あと\s*\d+\s*分/u);
    expect(text).toContain('前の仕事を待っています');
    // What each line means is said for the kinds that are drawn, and only those.
    expect(all('.sg-legend > span').map((item) => item.textContent)).toEqual([
      '任せた',
      '報告が届いた',
      'これが終わったら始まる',
    ]);
    // A failed job reports too: its line is a report like any other, never a mark of success.
    expect(wire('reported:判定>leader')?.getAttribute('class')).toBe('sg-wire is-reported');
  });

  it('keeps the keyboard in the picture when the button it pressed to go on leaves at the end', () => {
    render(graphOf(base(), baseEdges()));
    const view = host.querySelector<HTMLElement>('.sg-view')!;
    // A room narrower than the picture: only what is within 300px of where it stands is in sight.
    Object.defineProperty(view, 'clientWidth', { value: 300 });
    Object.defineProperty(view, 'scrollWidth', { value: 4000 });
    const scrollTo = (left: number) =>
      act(() => {
        view.scrollLeft = left;
        view.dispatchEvent(new Event('scroll'));
      });
    const more = (side: 'left' | 'right') => host.querySelector<HTMLElement>(`.sg-more.is-${side}`);
    const press = (type: 'keydown' | 'keyup', key: string, repeat = false) =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent(type, { key, repeat, bubbles: true, cancelable: true }),
      );
    scrollTo(0);
    expect(more('left')).toBeNull();
    more('right')!.focus();
    expect(document.activeElement).toBe(more('right'));
    expect(press('keydown', 'Enter', true)).toBe(true);

    // The last box comes into sight: there is nothing further, and the button goes.
    scrollTo(4000);
    expect(more('right')).toBeNull();
    // No box is in sight here, so the button that is left has it.
    expect(document.activeElement).toBe(more('left'));

    // The same on the way back.
    more('left')!.focus();
    scrollTo(0);
    expect(more('left')).toBeNull();
    // The box at that edge has it, when one is in sight.
    expect((document.activeElement as HTMLElement).dataset.node).toBe('request');
    // jsdom does not issue native button clicks. Only repeated Enter should lose its default action.
    expect(press('keydown', 'Enter', true)).toBe(false);
    expect(press('keyup', 'Enter')).toBe(true);
    expect(press('keydown', 'Enter')).toBe(true);
    expect(press('keydown', ' ')).toBe(true);
    expect(press('keydown', ' ', true)).toBe(true);
    expect(press('keyup', ' ')).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
    act(() => (document.activeElement as HTMLElement).click());
    expect(onSelect).toHaveBeenCalledWith('request');

    // A button that leaves without having the keyboard takes nothing with it.
    const other = document.createElement('button');
    document.body.append(other);
    other.focus();
    scrollTo(4000);
    expect(document.activeElement).toBe(other);

    // Nor does one that has it, once the person has gone on to something else.
    more('left')!.focus();
    act(() => {
      view.scrollLeft = 0;
      view.dispatchEvent(new Event('scroll'));
      other.focus();
    });
    expect(more('left')).toBeNull();
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('keeps what lies over the picture off 手前, and the line to an approval off a box that moves', () => {
    const graphCss = readFileSync(resolve(__dirname, 'stage-graph.css'), 'utf8');
    const stageCss = readFileSync(resolve(__dirname, 'live-stage.css'), 'utf8');
    // The notices stand at the same corner as 手前: with both there, the notices stand above it.
    const more = /\.sg-more \{[^}]*bottom: (\d+)px;[^}]*height: (\d+)px;/u.exec(graphCss)!;
    const lifted =
      /\n:where\(\.live-stage:has\(\.sg-more\.is-left\)\) \.ls-bars\.is-over-picture \{\s*bottom: (\d+)px;/u.exec(
        stageCss,
      )!;
    expect(Number(lifted[1])).toBeGreaterThanOrEqual(Number(more[1]) + Number(more[2]) + 6);
    // On a narrow stage they stand in the flow, and are not moved from there: that rule weighs the
    // same (`:where` adds nothing) and comes later. Moved, they would cover what is above them.
    const inFlow = /\n {2}\.ls-bars\.is-over-picture \{[^}]*bottom: auto;/u.exec(stageCss)!;
    expect(inFlow.index).toBeGreaterThan(lifted.index);
    // The line to an approval card is out of sight for as long as the boxes glide, however often
    // they are moved on the way: not for a time of its own, which would run out before they stand.
    expect(graphCss).toMatch(/\.is-gliding \.sg-approval-lines \{\s*visibility: hidden;\s*\}/u);
    expect(graphCss).toContain('transition-duration: var(--sg-glide-duration, 0.42s)');
  });
});
