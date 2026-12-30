/**
 * ABG-01 回归测试：`gitRestoreCommitForward` 在 `checkout-index` 失败时，
 * 必须回退 HEAD、索引与工作区至还原前状态，并保留可操作错误信息。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as RunModule from '../../../packages/git-service/src/run.js';

const fault = vi.hoisted(() => ({
  failCheckoutIndex: false,
  failMergeBackOnce: false,
  failRollbackHead: false,
  sawCheckoutFail: false,
}));

vi.mock('../../../packages/git-service/src/run.js', async (original) => {
  const actual = await original<typeof RunModule>();
  return {
    ...actual,
    runGit: async (...args: Parameters<typeof actual.runGit>) => {
      const cmdArgs = args[1];
      if (fault.failCheckoutIndex && cmdArgs[0] === 'checkout-index') {
        fault.failCheckoutIndex = false;
        fault.sawCheckoutFail = true;
        return {
          exitCode: 128,
          stdout: '',
          stderr: 'fatal: unable to create file assets/originals/blocked.png: Permission denied',
        };
      }
      if (
        fault.sawCheckoutFail &&
        fault.failMergeBackOnce &&
        cmdArgs[0] === 'read-tree' &&
        cmdArgs[1] === '-m' &&
        cmdArgs[2] === '-u'
      ) {
        fault.failMergeBackOnce = false;
        return {
          exitCode: 128,
          stdout: '',
          stderr: 'fatal: injected read-tree merge rollback failure',
        };
      }
      if (
        fault.sawCheckoutFail &&
        fault.failRollbackHead &&
        cmdArgs[0] === 'update-ref' &&
        cmdArgs[1] === 'HEAD' &&
        cmdArgs.length === 4
      ) {
        fault.failRollbackHead = false;
        return {
          exitCode: 128,
          stdout: '',
          stderr: 'fatal: injected rollback update-ref failure',
        };
      }
      return actual.runGit(...args);
    },
  };
});

import {
  APP_GIT_IDENTITY,
  gitAdd,
  gitInit,
  gitRestoreCommitForward,
  runGit,
} from '../../../packages/git-service/src/index.js';
import { makeOutsideRepoDir, removeOutsideRepoDir } from '../../support/scene.js';

const dirs: string[] = [];
afterEach(async () => {
  fault.failCheckoutIndex = false;
  fault.failMergeBackOnce = false;
  fault.failRollbackHead = false;
  fault.sawCheckoutFail = false;
  for (const dir of dirs.splice(0)) {
    await removeOutsideRepoDir(dir);
  }
});

async function setupHistory(name: string): Promise<{ root: string; c1: string; c2: string }> {
  const root = await makeOutsideRepoDir(`git-restore-rollback-${name}`);
  dirs.push(root);
  await gitInit(root, { initialBranch: 'main' });
  await runGit(root, ['config', 'user.name', 'Test Author']);
  await runGit(root, ['config', 'user.email', 'test@example.com']);
  await runGit(root, ['config', 'commit.gpgsign', 'false']);
  await runGit(root, ['config', 'core.autocrlf', 'false']);

  await mkdir(join(root, 'assets', 'originals'), { recursive: true });
  await writeFile(join(root, 'assets', 'originals', 'blocked.png'), 'ORIGINAL\n', 'utf8');
  await writeFile(join(root, 'a.txt'), 'v1\n', 'utf8');
  await writeFile(join(root, 'c.txt'), 'keep-in-v1\n', 'utf8');
  await gitAdd(root, []);
  await runGit(root, ['commit', '--quiet', '-m', 'feat: v1']);
  const c1 = (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim();

  await writeFile(join(root, 'a.txt'), 'v2\n', 'utf8');
  await writeFile(join(root, 'b.txt'), 'added-in-v2\n', 'utf8');
  await runGit(root, ['rm', '--quiet', 'c.txt']);
  await gitAdd(root, []);
  await runGit(root, ['commit', '--quiet', '-m', 'feat: v2']);
  const c2 = (await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim();

  // Delete tracked original so ls-files --deleted lists it and triggers checkout-index.
  await rm(join(root, 'assets', 'originals', 'blocked.png'), { force: true });
  return { root, c1, c2 };
}

describe('ABG-01: gitRestoreCommitForward rollback on checkout-index failure', () => {
  it('restores HEAD, index, and working tree to pre-restore commit and preserves stderr detail', async () => {
    const { root, c1, c2 } = await setupHistory('basic');
    fault.failCheckoutIndex = true;

    const outcome = await gitRestoreCommitForward(root, c1, APP_GIT_IDENTITY);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('git-failed');
      expect(outcome.detail).toContain('Permission denied');
    }

    expect((await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(c2);
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('v2\n');
    expect(await readFile(join(root, 'b.txt'), 'utf8')).toBe('added-in-v2\n');
    expect(existsSync(join(root, 'c.txt'))).toBe(false);
    expect((await runGit(root, ['diff', '--cached', '--name-only'])).stdout.trim()).toBe('');
  });

  it('falls back to read-tree --reset -u when two-tree merge rollback fails', async () => {
    const { root, c1, c2 } = await setupHistory('reset-fallback');
    fault.failCheckoutIndex = true;
    fault.failMergeBackOnce = true;

    const outcome = await gitRestoreCommitForward(root, c1, APP_GIT_IDENTITY);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('git-failed');
      expect(outcome.detail).toContain('Permission denied');
    }

    expect((await runGit(root, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(c2);
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('v2\n');
    expect(await readFile(join(root, 'b.txt'), 'utf8')).toBe('added-in-v2\n');
    expect(existsSync(join(root, 'c.txt'))).toBe(false);
    expect((await runGit(root, ['diff', '--cached', '--name-only'])).stdout.trim()).toBe('');
  });

  it('reports rollback HEAD failure explicitly without clobbering a concurrently moved HEAD', async () => {
    const { root, c1 } = await setupHistory('head-rollback-fail');
    fault.failCheckoutIndex = true;
    fault.failRollbackHead = true;

    const outcome = await gitRestoreCommitForward(root, c1, APP_GIT_IDENTITY);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('git-failed');
      expect(outcome.detail).toContain('Permission denied');
      expect(outcome.detail).toContain('rollback HEAD failed');
    }
  });
});
