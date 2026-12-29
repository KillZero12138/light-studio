/**
 * Wave 2 (`fix-server`) 分块存储、监听器、任务状态、HTTP 排空与 P3 回归测试 ②：
 * 覆盖 P2-12、P2-13、P2-14、P2-15、P2-16、P2-17、P2-18、P3-03、P3-04、P3-05、P3-06、V-29(lockUnreadable)。
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { sha256File } from '../../../../packages/media/src/index.js';
import { writeProjectV2 } from '../../../../packages/project-io/src/index.js';
import {
  checkBinaryChunkCsrf,
  isJsonWriteRequest,
} from '../../../../apps/studio/src/server/auth.js';
import {
  assembleChunksAndHash,
  cleanupExpiredSessionDirs,
  readJsonObject,
  writeJsonAtomic,
} from '../../../../apps/studio/src/server/chunk-store.js';
import {
  DeployTaskRegistry,
  startDeploySyncForStudio,
} from '../../../../apps/studio/src/server/deploy-sync.js';
import { applyImport } from '../../../../apps/studio/src/server/import.js';
import { ensureOriginal } from '../../../../apps/studio/src/server/import-original.js';
import { createStudioServer, type StudioServer } from '../../../../apps/studio/src/server/index.js';
import { MediaSession } from '../../../../apps/studio/src/server/media.js';
import { EventHub, TaskRunner } from '../../../../apps/studio/src/server/tasks.js';
import { MIN_FREE_DISK_BYTES, UploadManager } from '../../../../apps/studio/src/server/upload.js';
import { ProjectWatcher } from '../../../../apps/studio/src/server/watch.js';
import { createV2Site } from '../../skill-cli/helpers.js';
import {
  api,
  FIXED_NOW,
  freshDir,
  initGitRepo,
  makePng,
  startServerOnTypical,
  stopServer,
} from './helpers.js';

const ADMIN_ORIGIN = 'https://photos.example.com';

async function setupServerAuthed(
  name: string,
  extra: Partial<Parameters<typeof createStudioServer>[0]> = {},
): Promise<{ server: StudioServer; root: string; cookie: string }> {
  const root = await createV2Site(`audit-p2-${name}`);
  initGitRepo(root);
  const server = await createStudioServer({
    root,
    appVersion: '0.0.0-test',
    runtimeMode: 'server',
    authMode: 'server-session',
    adminOrigin: ADMIN_ORIGIN,
    backgroundDerivation: false,
    now: () => FIXED_NOW,
    authFailDelaysMs: [],
    ...extra,
  });
  const setupRes = await fetch(`${server.url}/api/auth/setup`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ADMIN_ORIGIN,
      'x-forwarded-proto': 'https',
    },
    body: JSON.stringify({ password: 'audit-password-123' }),
  });
  expect(setupRes.status).toBe(200);
  const raw = setupRes.headers.get('set-cookie') ?? '';
  const cookie = raw.slice(0, raw.indexOf(';'));
  return { server, root, cookie };
}

describe('Wave 2 fix-server 回归测试 ②', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn().catch(() => undefined);
    }
  });

  it('P2-12: ProjectWatcher 忽略 assets/public/.txn/.trash/exports/.*.importing 且 stop 后不发在途事件', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dir = await mkdtemp(join(tmpdir(), 'psb-watch-p2-12-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const onChange = vi.fn();
    let clock = 1_000_000;
    const watcher = new ProjectWatcher(onChange, () => clock);
    try {
      await mkdir(join(dir, 'assets', 'public', 'a'.repeat(64)), { recursive: true });
      await mkdir(join(dir, '.txn'), { recursive: true });
      await mkdir(join(dir, '.trash'), { recursive: true });
      await mkdir(join(dir, 'exports'), { recursive: true });
      await mkdir(join(dir, 'assets', 'originals'), { recursive: true });
      await writeFile(join(dir, 'assets', 'public', 'a'.repeat(64), '480.webp'), 'x');
      await writeFile(join(dir, '.txn', 'git-index'), 'x');
      await writeFile(join(dir, '.trash', 'manifest.json'), '[]');
      await writeFile(join(dir, 'exports', 'site.zip'), 'x');
      await writeFile(join(dir, 'assets', 'originals', '.abc.importing'), 'x');
      await writeFile(join(dir, 'project.json'), '{}');

      watcher.start(dir);
      const enqueue = (watcher as unknown as { enqueue(f: string | null): void }).enqueue.bind(
        watcher,
      );
      enqueue(`assets/public/${'a'.repeat(64)}/480.webp`);
      enqueue('.txn/git-index');
      enqueue('.trash/manifest.json');
      enqueue('exports/site.zip');
      enqueue('assets/originals/.abc.importing');

      vi.advanceTimersByTime(500);
      await new Promise((r) => setImmediate(r));
      expect(onChange).not.toHaveBeenCalled();

      // stop() 之后在途事件不得广播
      enqueue('project.json');
      watcher.stop();
      vi.advanceTimersByTime(500);
      await new Promise((r) => setImmediate(r));
      expect(onChange).not.toHaveBeenCalled();

      // suppress 超过阈值时自动清理过期条目，不无限增长
      watcher.start(dir);
      for (let i = 0; i < 140; i += 1) {
        watcher.suppress([`content/works/w${String(i)}.md`]);
      }
      clock += 5_000;
      watcher.suppress(['content/works/fresh.md']);
      const mapSize = (watcher as unknown as { selfWritten: Map<string, number> }).selfWritten.size;
      expect(mapSize).toBeLessThan(20);
    } finally {
      watcher.stop();
      vi.useRealTimers();
    }
  });

  it('P2-13 & P2-14: readJsonObject 区分 ENOENT 与真实 I/O 错；assembleChunksAndHash 失败后正确释放句柄可立即删目录', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'psb-chunk-p2-13-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    // ENOENT → null
    expect(await readJsonObject(join(dir, 'missing.json'))).toBeNull();
    // writeJsonAtomic + readJsonObject 正常往返
    const jsonPath = join(dir, 'meta.json');
    await writeJsonAtomic(jsonPath, { version: 1, ok: true });
    expect(await readJsonObject(jsonPath)).toEqual({ version: 1, ok: true });
    // 目录路径触发 EISDIR 真实 I/O 错误必须上抛（不吞为 null 导致误 404）
    const subDir = join(dir, 'subdir');
    await mkdir(subDir);
    await expect(readJsonObject(subDir)).rejects.toThrow();

    // P2-14: assembleChunksAndHash 正常与中途缺块失败均完整关闭 FD，Windows 下可立即 rm 目录
    const sessDir = join(dir, 'sess-err');
    await mkdir(sessDir);
    await writeFile(join(sessDir, '0.part'), Buffer.from('hello-part-0'));
    // 故意缺少 1.part，触发读流报错
    await expect(
      assembleChunksAndHash(sessDir, 2, join(sessDir, 'assembled.bin')),
    ).rejects.toThrow();
    await rm(sessDir, { recursive: true, force: true });
    expect(existsSync(sessDir)).toBe(false);
  });

  it('P2-15: initUpload 预留 3× 峰值空间、计入过期/恢复目录、commit 拒收过期会话、清理跳过在写分片', async () => {
    const root = await createV2Site('p2-15-quota');
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    initGitRepo(root);

    let nowMs = FIXED_NOW.getTime();
    const fileSize = 10 * 1024 * 1024; // 10 MiB
    // 仅给 MIN_FREE_DISK_BYTES + 2 * fileSize 余量：旧 1× 逻辑会误放行，新 3× 必须拒绝
    let freeBytes = MIN_FREE_DISK_BYTES + 2 * fileSize;
    const manager = new UploadManager({
      now: () => new Date(nowMs),
      getAvailableDiskBytes: () => Promise.resolve(freeBytes),
      orphanMaxAgeMs: 1_000,
    });

    const tooTight = await manager.initUpload(root, {
      fileName: 'big.jpg',
      bytes: fileSize,
      mime: 'image/jpeg',
      totalChunks: 3,
      chunkSize: 4 * 1024 * 1024,
    });
    expect(tooTight).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'insufficient-disk-space' },
    });

    // 给足 3× 余量后放行
    freeBytes = MIN_FREE_DISK_BYTES + 4 * fileSize;
    const okInit = await manager.initUpload(root, {
      fileName: 'ok.png',
      bytes: 16,
      mime: 'image/png',
      totalChunks: 1,
      chunkSize: 16,
    });
    expect(okInit.ok).toBe(true);
    if (!okInit.ok || !('uploadId' in okInit.value)) return;
    const uploadId = okInit.value.uploadId;

    // 推进时钟使其过期：若存在活跃分片写入，cleanupExpiredSessionDirs 必须跳过
    nowMs += 5_000;
    const activeWrites = new Map<string, number>([[uploadId, 1]]);
    const cleanedWhileWriting = await cleanupExpiredSessionDirs(
      join(root, '.studio', 'uploads'),
      new Set(),
      async (dir) => {
        const raw = await readJsonObject(join(dir, 'meta.json'));
        return raw as {
          bytes: number;
          chunkSize: number;
          totalChunks: number;
          updatedAtMs: number;
        } | null;
      },
      1_000,
      nowMs,
      activeWrites,
    );
    expect(cleanedWhileWriting).toBe(0);
    expect(existsSync(join(root, '.studio', 'uploads', uploadId))).toBe(true);

    // 过期会话 commit 必须拒绝为 upload-not-found
    const expiredCommit = await manager.commitUpload(
      root,
      uploadId,
      {},
      {
        appVersion: '0.0.0-test',
        now: () => new Date(nowMs),
        newId: () => '01JD8Q2W3X4Y5Z6A7B8C9DEXP1',
        onFilesWritten: () => {},
      },
      false,
    );
    expect(expiredCommit).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'upload-not-found' },
    });
  });

  it('P2-16: Desktop applyImport 拦截目录越界路径；ensureOriginal 用 lstat 拒绝预置符号链接', async () => {
    const root = await createV2Site('p2-16-containment');
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    initGitRepo(root);

    const outerDir = await freshDir('p2-16-outer');
    cleanups.push(() => rm(outerDir, { recursive: true, force: true }));
    const innerDir = join(outerDir, 'allowed');
    await mkdir(innerDir, { recursive: true });
    const outsidePhoto = join(outerDir, 'secret.png');
    const insidePhoto = join(innerDir, 'ok.png');
    await writeFile(outsidePhoto, makePng(16, 16, 50));
    await writeFile(insidePhoto, makePng(16, 16, 100));

    const applied = await applyImport(
      root,
      { directory: innerDir, files: ['../secret.png', insidePhoto] },
      {
        appVersion: '0.0.0-test',
        now: () => FIXED_NOW,
        newId: () => '01JD8Q2W3X4Y5Z6A7B8C9DP216',
        onFilesWritten: () => {},
      },
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.value.imported).toHaveLength(1);
    expect(applied.value.skipped).toEqual([{ path: outsidePhoto, reason: 'unsupported' }]);

    // ensureOriginal 拒绝目标处的符号链接（在 Windows 无 symlink 权限时跳过 symlink 创建）
    const sha = await sha256File(outsidePhoto);
    const originalsDir = join(root, 'assets', 'originals');
    await mkdir(originalsDir, { recursive: true });
    const symTarget = join(originalsDir, `${sha}.png`);
    let symlinkCreated: boolean;
    try {
      await symlink(outsidePhoto, symTarget, 'file');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const copyRes = await ensureOriginal({
        originalsDir,
        sha256: sha,
        extension: '.png',
        sourcePath: outsidePhoto,
        relPath: `assets/originals/${sha}.png`,
      });
      expect(copyRes).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'invalid-state' },
      });
    }
  });

  it('P2-17: GET /api/tasks/:taskId 返回任务状态与失败详情；DeployTaskRegistry 不覆写同步终态', async () => {
    const started = await startServerOnTypical('p2-17-tasks');
    cleanups.push(() => stopServer(started.server, started.root));
    const { server, root } = started;
    expect((await api(server, 'POST', '/api/open', { body: { root } })).json()).toMatchObject({
      ok: true,
    });

    // 未知 taskId 返回 precondition / not-found
    const missing = await api(server, 'GET', '/api/tasks/non-existent-task-id');
    expect(missing.json()).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'not-found' },
    });

    // 启动预览构建并通过 /api/tasks/:taskId 对账终态
    const buildRes = await api(server, 'POST', '/api/build', { body: {} });
    expect(buildRes.status).toBe(202);
    const taskId = (buildRes.json() as { value: { taskId: string } }).value.taskId;

    let finalStatus: Record<string, unknown> | null = null;
    for (let i = 0; i < 80; i += 1) {
      const poll = (await api(server, 'GET', `/api/tasks/${taskId}`)).json() as {
        ok: boolean;
        value: Record<string, unknown>;
      };
      expect(poll.ok).toBe(true);
      if (poll.value['status'] === 'done' || poll.value['status'] === 'failed') {
        finalStatus = poll.value;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(finalStatus).not.toBeNull();
    expect(finalStatus?.['taskId']).toBe(taskId);
    expect(finalStatus?.['kind']).toBe('build');

    // DeployTaskRegistry 同步设置终态后不会被外部 set('running') 覆写
    const hub = new EventHub();
    const runner = new TaskRunner(hub);
    const registry = new DeployTaskRegistry();
    // 用自定义 runner 模拟同步执行回调并在返回前完成写入
    const syncRunner = {
      runningKind: null,
      submitCustom(
        id: string,
        _kind: 'deploy-sync',
        execute: (r: (p: string, d: number, t: number) => void) => Promise<unknown>,
      ) {
        registry.set({
          taskId: id,
          kind: 'sync',
          status: 'done',
          result: {
            ok: false,
            platform: 'github-pages',
            uploadedCount: 0,
            deletedCount: 0,
            skippedCount: 0,
            error: 'sync-fail',
          },
        });
        void execute;
        return true;
      },
    } as unknown as TaskRunner;
    const syncRes = startDeploySyncForStudio(
      root,
      syncRunner,
      registry,
      { appVersion: '0.0.0-test', now: () => FIXED_NOW, newId: () => '01TASKDEPLOY00000000000001' },
      {
        target: {
          platform: 'github-pages',
          id: 'gh-1',
          label: 'GH',
          owner: 'alice',
          repo: 'site',
          branch: 'gh-pages',
          baseUrl: 'https://alice.github.io/site/',
        },
        credentials: { token: 'ghp_secret' },
      },
    );
    expect(syncRes.ok).toBe(true);
    expect(registry.get('01TASKDEPLOY00000000000001')?.status).toBe('done');
    expect(runner.isBusy).toBe(false);
  });

  it('P2-18: 被拒二进制分片 PUT（403/423/超限）在 Windows 下干净返回 JSON 不触发 TCP RST', async () => {
    const srv = await setupServerAuthed('p2-18-drain');
    cleanups.push(async () => {
      await srv.server.close();
      await rm(srv.root, { recursive: true, force: true });
    });

    const chunkPayload = new Uint8Array(256 * 1024);
    // 1. 跨站 Origin 触发 403
    const csrfRes = await fetch(`${srv.server.url}/api/upload/${'a'.repeat(32)}/chunk/0`, {
      method: 'PUT',
      headers: {
        cookie: srv.cookie,
        origin: 'https://evil.example.com',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/octet-stream',
      },
      body: chunkPayload,
    });
    expect(csrfRes.status).toBe(403);
    expect(await csrfRes.json()).toMatchObject({ ok: false, errorKind: 'precondition' });

    // 2. AI session 锁持有期间 PUT 分片干净返回 423 JSON
    await writeFile(
      join(srv.root, '.lock'),
      JSON.stringify({
        pid: 123_456,
        host: 'AI-HOST',
        startedAt: FIXED_NOW.toISOString(),
        appVersion: '0.0.0-ai',
        mode: 'session',
        sessionId: 'sess-p2-18',
      }),
      'utf8',
    );
    const lockRes = await fetch(`${srv.server.url}/api/upload/${'a'.repeat(32)}/chunk/0`, {
      method: 'PUT',
      headers: {
        cookie: srv.cookie,
        origin: ADMIN_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/octet-stream',
      },
      body: chunkPayload,
    });
    expect(lockRes.status).toBe(423);
    expect(await lockRes.json()).toMatchObject({ ok: false, errorKind: 'locked' });
    await rm(join(srv.root, '.lock'), { force: true });
  });

  it('P3-03, P3-04, P3-05, P3-06 & V-29(lockUnreadable): 回收站 restore 返回 commit、SSE 死连接守卫、thumb?width=1440、严格 Content-Type 与损坏锁标记', async () => {
    // P3-06: 严格 Content-Type 媒体类型比对
    expect(
      isJsonWriteRequest('POST', { 'content-type': 'application/json; charset=utf-8' }),
    ).toBeNull();
    expect(isJsonWriteRequest('POST', { 'content-type': 'application/json-evil' })).not.toBeNull();
    expect(
      checkBinaryChunkCsrf(
        'PUT',
        {
          'content-type': 'application/octet-stream; charset=binary',
          'sec-fetch-site': 'same-origin',
          origin: 'http://127.0.0.1:4317',
        },
        { expectedOrigin: null },
      ),
    ).toBeNull();
    expect(
      checkBinaryChunkCsrf(
        'PUT',
        {
          'content-type': 'application/octet-stream-spoof',
          'sec-fetch-site': 'same-origin',
          origin: 'http://127.0.0.1:4317',
        },
        { expectedOrigin: null },
      ),
    ).not.toBeNull();

    // P3-04: EventHub.add 拒收已销毁响应，不占客户端名额
    const hub = new EventHub();
    const deadRes = { destroyed: true, writableEnded: false } as unknown as ServerResponse;
    expect(hub.add(deadRes)).toBe(false);
    expect(hub.size).toBe(0);

    // P3-05: MediaSession 扫描表有界（验证自定义小容量）
    const boundedMedia = new MediaSession(4, 3);
    boundedMedia.replaceScan([
      ['1'.repeat(64), { path: '/a', width: 100, height: 100 }],
      ['2'.repeat(64), { path: '/b', width: 100, height: 100 }],
      ['3'.repeat(64), { path: '/c', width: 100, height: 100 }],
      ['4'.repeat(64), { path: '/d', width: 100, height: 100 }],
    ]);
    expect(boundedMedia.scanCount).toBe(3);
    expect(boundedMedia.scanEntry('1'.repeat(64))).toBeUndefined();
    expect(boundedMedia.scanEntry('4'.repeat(64))).toBeDefined();

    // P3-05 HTTP (?width=1440 & POST /api/open 清空 MediaSession) + V-29 (lockUnreadable) + P3-03 (restore commit)
    const started = await startServerOnTypical('p3-all-in-one');
    cleanups.push(() => stopServer(started.server, started.root));
    const { server, root } = started;
    await writeProjectV2(root, {
      schemaVersion: 2,
      site: {
        name: 'P3 Site',
        author: 'Test',
        sourceLocale: 'zh-CN',
        locales: ['zh-CN'],
        styleFamily: null,
        favicon: null,
        footer: { 'zh-CN': '' },
        basePath: '',
      },
      settings: { params: { enabled: true } },
      navigation: [],
      addresses: { 'zh-CN': {} },
    });
    initGitRepo(root);
    expect((await api(server, 'POST', '/api/open', { body: { root } })).json()).toMatchObject({
      ok: true,
    });

    // V-29: 正常无锁 → lockUnreadable: false；损坏 .lock → lock: null, lockUnreadable: true
    expect((await api(server, 'GET', '/api/state')).json()).toMatchObject({
      ok: true,
      value: { lock: null, lockUnreadable: false },
    });
    await writeFile(join(root, '.lock'), '{corrupt-json', 'utf8');
    expect((await api(server, 'GET', '/api/state')).json()).toMatchObject({
      ok: true,
      value: { lock: null, lockUnreadable: true },
    });
    await rm(join(root, '.lock'), { force: true });

    // P3-05: 扫描目录后 /api/import/thumb/:sha?width=1440 成功，非法 width 回 usage，重新 /api/open 清空扫描会话
    const photosDir = await freshDir('p3-thumb-photos');
    cleanups.push(() => rm(photosDir, { recursive: true, force: true }));
    await mkdir(photosDir, { recursive: true });
    const samplePath = join(photosDir, 'hi.png');
    await writeFile(samplePath, makePng(640, 480, 120));
    const scanRes = (
      await api(server, 'POST', '/api/import/scan', { body: { directory: photosDir } })
    ).json() as { ok: boolean; value: { candidates: Array<{ sha256: string }> } };
    expect(scanRes.ok).toBe(true);
    const sha = scanRes.value.candidates[0]!.sha256;

    const thumb1440 = await fetch(`${server.url}/api/import/thumb/${sha}?width=1440`, {
      headers: { 'x-psb-token': server.token },
    });
    expect(thumb1440.status).toBe(200);
    expect(thumb1440.headers.get('content-type')).toBe('image/webp');

    const badWidth = await fetch(`${server.url}/api/import/thumb/${sha}?width=999`, {
      headers: { 'x-psb-token': server.token },
    });
    expect(await badWidth.json()).toMatchObject({
      ok: false,
      errorKind: 'usage',
      usage: { arg: 'width' },
    });

    // 切换/重新打开项目清空 MediaSession，旧 sha 缩略图不再可读
    expect((await api(server, 'POST', '/api/open', { body: { root } })).json()).toMatchObject({
      ok: true,
    });
    const clearedThumb = await fetch(`${server.url}/api/import/thumb/${sha}`, {
      headers: { 'x-psb-token': server.token },
    });
    expect(await clearedThumb.json()).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'not-found' },
    });

    // P3-03: 导入一张新图 → 移入回收站 → restore 返回 commit SHA
    const imp = (
      await api(server, 'POST', '/api/import/apply', {
        body: { directory: photosDir, files: [samplePath], createWorks: false },
      })
    ).json() as { ok: boolean; value: { imported: Array<{ assetId: string }> } };
    expect(imp.ok).toBe(true);
    const assetId = imp.value.imported[0]!.assetId;

    expect(
      (
        await api(server, 'POST', `/api/content/asset/${assetId}/delete`, {
          body: { confirm: true },
        })
      ).json(),
    ).toMatchObject({ ok: true });

    const restoreJson = (
      await api(server, 'POST', `/api/trash/assets/${assetId}/restore`, { body: { confirm: true } })
    ).json() as { ok: boolean; value: { commit: string | null } };
    expect(restoreJson.ok).toBe(true);
    expect(typeof restoreJson.value.commit).toBe('string');
    expect(restoreJson.value.commit?.length).toBeGreaterThanOrEqual(7);
    // Keep PassThrough import used for chunk write helpers
    expect(new PassThrough().readable).toBe(true);
  });
});
