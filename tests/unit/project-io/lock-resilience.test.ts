/**
 * Windows `.lock` 韧性回归测试（V-09）：
 * - `readLockInfo` 容忍 0 字节创建窗口与瞬时 `EPERM`/`EBUSY`/`EACCES`；
 * - `releaseLockIfMatches` 与 `releaseOwnLock` 在 `unlink` 遇到瞬时句柄占用时重试释放；
 * - `withProjectLock` 的 `finally` 块在持续占用下绝不抛错丢弃 `fn()` 的返回值或掩盖原始异常。
 */

import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  lockFilePath,
  readLockInfo,
  releaseLockIfMatches,
  withProjectLock,
  type LockInfo,
} from '../../../packages/project-io/src/index.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const faults = vi.hoisted(() => ({
  readFaultCode: 'EPERM',
  readFaultRemaining: 0,
  readCalls: 0,
  readEmptyThenWrite: null as { remainingEmpty: number; content: string } | null,
  unlinkFaultCode: 'EPERM',
  unlinkFaultRemaining: 0,
  unlinkCalls: 0,
}));

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      const target = typeof args[0] === 'string' ? args[0] : '';
      if (target.endsWith('.lock')) {
        faults.readCalls += 1;
        if (faults.readFaultRemaining > 0) {
          faults.readFaultRemaining -= 1;
          throw Object.assign(new Error(`injected transient read ${faults.readFaultCode}`), {
            code: faults.readFaultCode,
          });
        }
        if (faults.readEmptyThenWrite !== null) {
          if (faults.readEmptyThenWrite.remainingEmpty > 0) {
            faults.readEmptyThenWrite.remainingEmpty -= 1;
            return '';
          }
          return faults.readEmptyThenWrite.content;
        }
      }
      return actual.readFile(...args);
    }) as typeof actual.readFile,
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      const target = typeof args[0] === 'string' ? args[0] : '';
      if (target.endsWith('.lock')) {
        faults.unlinkCalls += 1;
        if (faults.unlinkFaultRemaining > 0) {
          faults.unlinkFaultRemaining -= 1;
          throw Object.assign(new Error(`injected transient unlink ${faults.unlinkFaultCode}`), {
            code: faults.unlinkFaultCode,
          });
        }
      }
      return actual.unlink(...args);
    },
  };
});

const created: string[] = [];

afterEach(async () => {
  faults.readFaultCode = 'EPERM';
  faults.readFaultRemaining = 0;
  faults.readCalls = 0;
  faults.readEmptyThenWrite = null;
  faults.unlinkFaultCode = 'EPERM';
  faults.unlinkFaultRemaining = 0;
  faults.unlinkCalls = 0;
  for (const dir of created.splice(0)) await removeTempDir(dir);
});

function sampleLock(overrides: Partial<LockInfo> = {}): LockInfo {
  return {
    pid: process.pid,
    host: 'WIN-BOX',
    startedAt: '2026-12-29T00:00:00.000Z',
    appVersion: '0.1.0',
    mode: 'process',
    ...overrides,
  };
}

describe('V-09：Windows .lock 读写与释放韧性', () => {
  it('readLockInfo 在刚创建 0 字节窗口内退避重试后成功解析，不误报 unparsable', async () => {
    const root = await makeTempDir('lock-zero-byte', created);
    const record = sampleLock({ mode: 'session', sessionId: 'S-WIN' });
    await writeFile(lockFilePath(root), '', 'utf8');
    faults.readEmptyThenWrite = {
      remainingEmpty: 2,
      content: `${JSON.stringify(record, null, 2)}\n`,
    };

    const result = await readLockInfo(root);
    expect(result).toEqual({ ok: true, value: record });
    expect(faults.readCalls).toBe(3);
  });

  it('readLockInfo 遇到持续 0 字节文件在重试上限后仍按 G2-14 报告 unparsable', async () => {
    const root = await makeTempDir('lock-stuck-empty', created);
    await writeFile(lockFilePath(root), '', 'utf8');

    const result = await readLockInfo(root);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics[0]?.params['holder']).toBe('unparsable');
    }
    expect(faults.readCalls).toBe(5);
  });

  it.each(['EPERM', 'EBUSY', 'EACCES'])(
    'readLockInfo 遇到瞬时 %s 错误重试后读出有效锁',
    async (code) => {
      const root = await makeTempDir('lock-read-transient', created);
      const record = sampleLock();
      await writeFile(lockFilePath(root), `${JSON.stringify(record, null, 2)}\n`, 'utf8');

      faults.readFaultCode = code;
      faults.readFaultRemaining = 2;

      const result = await readLockInfo(root);
      expect(result).toEqual({ ok: true, value: record });
      expect(faults.readCalls).toBe(3);
    },
  );

  it.each(['EPERM', 'EBUSY', 'EACCES'])(
    'releaseLockIfMatches 遇到瞬时 %s 错误经 unlinkWithRetry 重试后成功释放',
    async (code) => {
      const root = await makeTempDir('lock-release-retry', created);
      const record = sampleLock({ mode: 'session', sessionId: 'S-REL' });
      await writeFile(lockFilePath(root), `${JSON.stringify(record, null, 2)}\n`, 'utf8');

      faults.unlinkFaultCode = code;
      faults.unlinkFaultRemaining = 2;

      expect(await releaseLockIfMatches(root, record)).toBe(true);
      expect(faults.unlinkCalls).toBe(3);
      expect(existsSync(lockFilePath(root))).toBe(false);
    },
  );

  it('withProjectLock 释放时遇瞬时 EBUSY 重试成功清理 .lock 并保留返回值', async () => {
    const root = await makeTempDir('lock-finally-transient', created);
    faults.unlinkFaultCode = 'EBUSY';
    faults.unlinkFaultRemaining = 3;

    const result = await withProjectLock(root, { appVersion: '0.1.0' }, () =>
      Promise.resolve('committed-ok'),
    );
    expect(result).toEqual({ ok: true, value: 'committed-ok' });
    expect(faults.unlinkCalls).toBe(4);
    expect(existsSync(lockFilePath(root))).toBe(false);
  });

  it('withProjectLock 释放遇持续 EPERM 时不从 finally 抛错：保留 fn() 返回值与原始异常', async () => {
    const root = await makeTempDir('lock-finally-persistent', created);
    faults.unlinkFaultCode = 'EPERM';
    faults.unlinkFaultRemaining = 99;

    const okResult = await withProjectLock(root, { appVersion: '0.1.0' }, () =>
      Promise.resolve({ saved: true }),
    );
    expect(okResult).toEqual({ ok: true, value: { saved: true } });
    expect(faults.unlinkCalls).toBe(8);

    // 清理上一轮残留后，验证 fn() 抛错时原始错误不会被 finally 掩盖。
    faults.unlinkFaultRemaining = 0;
    const rootErr = await makeTempDir('lock-finally-err', created);
    faults.unlinkFaultCode = 'EPERM';
    faults.unlinkFaultRemaining = 99;

    await expect(
      withProjectLock(rootErr, { appVersion: '0.1.0' }, () =>
        Promise.reject(new Error('original-business-error')),
      ),
    ).rejects.toThrow('original-business-error');
  });
});
