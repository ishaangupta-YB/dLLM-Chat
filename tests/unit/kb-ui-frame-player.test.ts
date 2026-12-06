import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFramePlayer } from '@/lib/chat/frame-player';

describe('frame player lock', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = () => {
    const shown: string[] = [];
    const player = createFramePlayer({ onFrame: (t) => shown.push(t) });
    return { shown, player };
  };

  it('a noisy frame after the clean p=1 frame never replaces it', async () => {
    const { shown, player } = setup();
    player.push('noise1', 0.2);
    player.push('clean', 1);
    player.push('LATE NOISE', 0.5);
    player.end();
    await vi.runAllTimersAsync();
    await player.done;
    // Noise queued before the end plays out first; the clean text always lands last.
    expect(shown.at(-1)).toBe('clean');
    expect(shown.indexOf('LATE NOISE')).toBeLessThan(shown.indexOf('clean'));
  });

  it('frames pushed after end are ignored, including a late p=1', async () => {
    const { shown, player } = setup();
    player.push('a', 0.3);
    player.push('clean', 1);
    player.end();
    player.push('LATE', 1);
    player.push('NOISE', 0.1);
    await vi.runAllTimersAsync();
    await player.done;
    expect(shown.at(-1)).toBe('clean');
    expect(shown).not.toContain('LATE');
    expect(shown).not.toContain('NOISE');
  });

  it('without a p=1 frame the last frame is final', async () => {
    const { shown, player } = setup();
    player.push('x', 0.2);
    player.push('last', 0.9);
    player.end();
    await vi.runAllTimersAsync();
    expect(shown.at(-1)).toBe('last');
  });

  it('a second end() cannot change the final text', async () => {
    const { shown, player } = setup();
    player.push('a', 0.2);
    player.end('first');
    player.end('second');
    await vi.runAllTimersAsync();
    expect(shown.at(-1)).toBe('first');
  });
});
