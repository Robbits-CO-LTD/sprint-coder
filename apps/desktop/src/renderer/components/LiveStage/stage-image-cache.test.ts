import { describe, expect, it } from 'vitest';
import { createStageImageCache } from './stage-image-cache';

describe('stage image cache', () => {
  it('keeps the total size of what it holds within its limit, letting go of the oldest first', () => {
    const cache = createStageImageCache(100);
    cache.set('a', 'x'.repeat(40));
    cache.set('b', 'x'.repeat(40));
    cache.set('c', 'x'.repeat(40));
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toHaveLength(40);
    expect(cache.get('c')).toHaveLength(40);
    expect(cache.size()).toBe(80);
  });

  it('keeps an image that was just looked at over one that was not', () => {
    const cache = createStageImageCache(100);
    cache.set('a', 'x'.repeat(40));
    cache.set('b', 'x'.repeat(40));
    expect(cache.get('a')).toHaveLength(40);
    cache.set('c', 'x'.repeat(40));
    expect(cache.get('a')).toHaveLength(40);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.size()).toBe(80);
  });

  it('does not keep an image larger than the whole limit, nor empty the rest for it', () => {
    const cache = createStageImageCache(100);
    cache.set('a', 'x'.repeat(40));
    cache.set('big', 'x'.repeat(101));
    expect(cache.get('big')).toBeUndefined();
    expect(cache.get('a')).toHaveLength(40);
    expect(cache.size()).toBe(40);
  });

  it('counts an image set again once', () => {
    const cache = createStageImageCache(100);
    cache.set('a', 'x'.repeat(40));
    cache.set('a', 'x'.repeat(60));
    expect(cache.size()).toBe(60);
    cache.clear();
    expect(cache.size()).toBe(0);
    expect(cache.get('a')).toBeUndefined();
  });

  it('stays within the limit however many Tasks the images come from', () => {
    const cache = createStageImageCache(1000);
    for (let task = 0; task < 20; task++)
      for (let image = 0; image < 5; image++) {
        cache.set(`task-${task}:image-${image}`, 'x'.repeat(90));
        expect(cache.size()).toBeLessThanOrEqual(1000);
      }
    expect(cache.get('task-19:image-4')).toHaveLength(90);
  });
});
