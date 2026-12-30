/**
 * ABG-06 回归测试：`.txn/session-write.lock` 原子 tombstone 回收，
 * 确保过期 / 空 / 损坏子锁回收时遇到并发新获锁的存活令牌不会被误删。
 */

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  sessionWriteMutexPath,
  withSessionWriteMutex,
} from '../../../packages/project-io/src/index.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const raceHook = vi.hoisted(() => ({
  onBeforeRename: null as ((src: string, dst: string) => Promise<void>) | null,
}));

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const src = typeof args[0] === 'string' ? args[0] : '';
      const dst = typeof args[1] === 'string' ? args[1] : '';
      if (src.endsWith('session-write.lock') && raceHook.onBeforeRename !== null) {
        const hook = raceHook.onBeforeRename;
        raceHook.onBeforeRename = null;
        await hook(src, dst);
      }
      return actual.rename(...args);
    },
  };
});

const created: string[] = [];

afterEach(async () => {
  raceHook.onBeforeRename = null;
  for (const dir of created.splice(0)) {
    await removeTempDir(dir);
  }
});

describe('ABG-06：session-write.lock 原子 tombstone 回收竞态防护', () => {
  it('回收陈旧令牌时若竞态替换为存活令牌，原样恢复存活令牌且不误删', async () => {
    const root = await makeTempDir('session-mutex-race-stale', created);
    const mutexFile = sessionWriteMutexPath(root);
    await mkdir(dirname(mutexFile), { recursive: true });

    const staleRecord = {
      pid: 2_147_483_647,
      host: hostname(),
      sessionId: 'S-RACE',
      token: 'stale-token-1',
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      acquiredAtMs: Date.now() - 120_000,
    };
    const livePayload = `${JSON.stringify(
      {
        pid: process.pid,
        host: hostname(),
        sessionId: 'S-RACE',
        token: 'live-token-2',
        acquiredAt: new Date().toISOString(),
        acquiredAtMs: Date.now(),
      },
      null,
      2,
    )}\n`;

    await writeFile(mutexFile, `${JSON.stringify(staleRecord, null, 2)}\n`, 'utf8');
    raceHook.onBeforeRename = async (src) => {
      await writeFile(src, livePayload, 'utf8');
    };

    const result = await withSessionWriteMutex(
      root,
      { sessionId: 'S-RACE', waitTimeoutMs: 0, staleMs: 60_000 },
      () => Promise.resolve('should-not-acquire'),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics[0]?.code).toBe('git.lock_conflict');
    }
    expect(await readFile(mutexFile, 'utf8')).toBe(livePayload);
    const entries = await readdir(dirname(mutexFile));
    expect(entries).toEqual(['session-write.lock']);
  });

  it('回收陈旧损坏子锁时若竞态替换为存活令牌，原样恢复存活令牌且无残留 tombstone', async () => {
    const root = await makeTempDir('session-mutex-race-corrupt', created);
    const mutexFile = sessionWriteMutexPath(root);
    await mkdir(dirname(mutexFile), { recursive: true });

    await writeFile(mutexFile, '{corrupt', 'utf8');
    const oldTime = new Date(Date.now() - 10_000);
    await utimes(mutexFile, oldTime, oldTime);

    const livePayload = `${JSON.stringify(
      {
        pid: process.pid,
        host: hostname(),
        sessionId: 'S-RACE',
        token: 'live-token-3',
        acquiredAt: new Date().toISOString(),
        acquiredAtMs: Date.now(),
      },
      null,
      2,
    )}\n`;

    raceHook.onBeforeRename = async (src) => {
      await writeFile(src, livePayload, 'utf8');
    };

    const result = await withSessionWriteMutex(
      root,
      { sessionId: 'S-RACE', waitTimeoutMs: 0, staleMs: 60_000 },
      () => Promise.resolve('should-not-acquire'),
    );

    expect(result.ok).toBe(false);
    expect(await readFile(mutexFile, 'utf8')).toBe(livePayload);
    expect(await readdir(dirname(mutexFile))).toEqual(['session-write.lock']);
  });

  it('回收确实陈旧的空文件时正常清理并无残留 tombstone', async () => {
    const root = await makeTempDir('session-mutex-reclaim-empty', created);
    const mutexFile = sessionWriteMutexPath(root);
    await mkdir(dirname(mutexFile), { recursive: true });

    await writeFile(mutexFile, '', 'utf8');
    const oldTime = new Date(Date.now() - 10_000);
    await utimes(mutexFile, oldTime, oldTime);

    const result = await withSessionWriteMutex(
      root,
      { sessionId: 'S-RACE', waitTimeoutMs: 0, staleMs: 60_000 },
      () => Promise.resolve('reclaimed-empty'),
    );

    expect(result).toEqual({ ok: true, value: 'reclaimed-empty' });
    expect(existsSync(mutexFile)).toBe(false);
    expect(await readdir(dirname(mutexFile))).toEqual([]);
  });
});
