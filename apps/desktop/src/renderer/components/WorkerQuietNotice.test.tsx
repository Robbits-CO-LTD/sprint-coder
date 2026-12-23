// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerQuietNotice } from './WorkerQuietNotice';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const quietFor = (minutes: number) => ({
  role: '当たり判定',
  quietSinceMs: Date.now() - minutes * 60_000 - 1_000,
});

describe('黙った担当の知らせ', () => {
  it('30 分より前は、前と同じ文で、止めるボタンを出さない', async () => {
    const onStop = vi.fn();
    await act(async () => root.render(<WorkerQuietNotice worker={quietFor(7)} onStop={onStop} />));
    expect(container.textContent).toBe(
      '7分間、新しい反応がありません。待つことも、解雇して止めることもできます。',
    );
    expect(container.querySelector('button')).toBeNull();
  });

  it('30 分たつと、同じ知らせの中で「動きがありません」と言い、止めるを出す', async () => {
    const onStop = vi.fn();
    await act(async () => root.render(<WorkerQuietNotice worker={quietFor(34)} onStop={onStop} />));

    expect(container.querySelectorAll('[data-testid="team-worker-quiet"]')).toHaveLength(1);
    expect(container.textContent).toContain('34分間、動きがありません。');
    expect(container.textContent).not.toContain('新しい反応');
    const stop = container.querySelector<HTMLButtonElement>(
      '[data-testid="team-worker-quiet-stop"]',
    )!;
    expect(stop.textContent).toBe('止める');
    expect(stop.getAttribute('aria-label')).toBe('当たり判定を止める');
    await act(async () => stop.click());
    expect(onStop).toHaveBeenCalledOnce();
  });

  it('止める手段が無い所では、ボタンを出さない', async () => {
    await act(async () => root.render(<WorkerQuietNotice worker={quietFor(40)} />));
    expect(container.querySelector('button')).toBeNull();
  });

  it('黙っていない担当には何も出さない', async () => {
    await act(async () => root.render(<WorkerQuietNotice worker={{ role: '当たり判定' }} />));
    expect(container.textContent).toBe('');
  });
});
