import { availableParallelism } from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { MEDIA_ERROR_CODES, MediaError } from '../../../packages/media/src/errors.js';
import { createWorkerPool, defaultConcurrency } from '../../../packages/media/src/pool.js';
import { sharp } from './helpers/scratch.js';

describe('createWorkerPool', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('拒绝非正整数并发与非法队列上限并抛出 MediaError(MEDIA_INVALID_INPUT)', () => {
    for (const concurrency of [0, -1, 1.5, Number.NaN]) {
      expect(() => createWorkerPool({ concurrency })).toThrow(MediaError);
      try {
        createWorkerPool({ concurrency });
      } catch (error) {
        expect((error as MediaError).code).toBe(MEDIA_ERROR_CODES.invalidInput);
      }
    }
    for (const maxQueueSize of [0, -5, 1.5, Number.NaN]) {
      expect(() => createWorkerPool({ concurrency: 1, maxQueueSize })).toThrow(MediaError);
    }
  });

  it('SemaphorePool 等待队列超过 maxQueueSize 时拒绝新任务并释放资源（P3-07）', async () => {
    const pool = createWorkerPool({ concurrency: 1, maxQueueSize: 1 });
    let releaseFirst!: () => void;
    const first = pool.run(
      () =>
        new Promise<number>((resolve) => {
          releaseFirst = () => resolve(1);
        }),
    );
    const second = pool.run(() => Promise.resolve(2));
    // 第 3 个任务超过 maxQueueSize=1 的等待队列上限
    await expect(pool.run(() => Promise.resolve(3))).rejects.toMatchObject({
      code: MEDIA_ERROR_CODES.ioFailed,
    });
    releaseFirst();
    await expect(first).resolves.toBe(1);
    await expect(second).resolves.toBe(2);
    await pool.drain();
  });

  it('初始化并发池后将 sharp.concurrency() 限制在安全有界区间 [1, 4]（V-15）', () => {
    createWorkerPool({ concurrency: 2 });
    const current = (sharp as unknown as { concurrency(): number }).concurrency();
    expect(current).toBeGreaterThanOrEqual(1);
    expect(current).toBeLessThanOrEqual(4);
  });

  it('默认并发在 1..4 之间，且 PSB_MEDIA_CONCURRENCY 严格整数钳位至 [1, 8]', () => {
    const expectedFallback = Math.min(4, Math.max(1, availableParallelism() - 1));
    vi.stubEnv('PSB_MEDIA_CONCURRENCY', '');
    const pool = createWorkerPool();
    expect(pool.concurrency).toBe(expectedFallback);
    expect(pool.concurrency).toBeGreaterThanOrEqual(1);
    expect(pool.concurrency).toBeLessThanOrEqual(4);

    vi.stubEnv('PSB_MEDIA_CONCURRENCY', '1');
    expect(defaultConcurrency()).toBe(1);
    expect(createWorkerPool().concurrency).toBe(1);

    vi.stubEnv('PSB_MEDIA_CONCURRENCY', ' 5 ');
    expect(defaultConcurrency()).toBe(5);

    vi.stubEnv('PSB_MEDIA_CONCURRENCY', '8');
    expect(defaultConcurrency()).toBe(8);

    vi.stubEnv('PSB_MEDIA_CONCURRENCY', '16');
    expect(defaultConcurrency()).toBe(8);

    vi.stubEnv('PSB_MEDIA_CONCURRENCY', '0');
    expect(defaultConcurrency()).toBe(1);

    vi.stubEnv('PSB_MEDIA_CONCURRENCY', '-3');
    expect(defaultConcurrency()).toBe(1);

    for (const invalid of ['abc', '2.5', '2px', '1e2', '   ', '99999999999999999999999']) {
      vi.stubEnv('PSB_MEDIA_CONCURRENCY', invalid);
      expect(defaultConcurrency()).toBe(expectedFallback);
    }
  });

  it('并发峰值不超过上限', async () => {
    const pool = createWorkerPool({ concurrency: 2 });
    let running = 0;
    let peak = 0;
    const task = async (): Promise<void> => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      running -= 1;
    };

    await Promise.all(Array.from({ length: 6 }, () => pool.run(task)));
    expect(peak).toBe(2);
  });

  it('任务失败后释放名额', async () => {
    const pool = createWorkerPool({ concurrency: 1 });
    await expect(pool.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(pool.run(() => Promise.resolve(42))).resolves.toBe(42);
  });

  it('已中止的 signal 直接拒绝', async () => {
    const controller = new AbortController();
    controller.abort();
    const pool = createWorkerPool({ concurrency: 1 });
    await expect(pool.run(() => Promise.resolve(1), controller.signal)).rejects.toMatchObject({
      code: MEDIA_ERROR_CODES.aborted,
    });
  });

  it('排队期间可以取消，且不占名额', async () => {
    const pool = createWorkerPool({ concurrency: 1 });
    const controller = new AbortController();
    let releaseFirst!: () => void;
    const first = pool.run(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const second = pool.run(() => Promise.resolve(2), controller.signal);
    controller.abort();
    await expect(second).rejects.toMatchObject({ code: MEDIA_ERROR_CODES.aborted });
    releaseFirst();
    await first;
    await expect(pool.run(() => Promise.resolve(3))).resolves.toBe(3);
    await pool.drain();
  });

  it('drain 等到所有任务结束', async () => {
    const pool = createWorkerPool({ concurrency: 1 });
    let finished = false;
    void pool.run(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      finished = true;
    });
    await pool.drain();
    expect(finished).toBe(true);
  });
});
