/**
 * 图片导入全链路前端与桌面契约专项回归测试：
 * 完整覆盖 V-12, V-23, V-24, V-25, V-26, V-27, V-29, P2-06, P2-07, P2-08, P2-10, P2-11, P3-02
 * 以及 Wave 2 服务端约定（UploadCommitPayload.duplicate、DELETE /api/upload/:id、
 * assets.variants_ready SSE、GET /api/tasks/:taskId）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createElement, renderToStaticMarkup } from '../../../../apps/studio/src/ui/testing.js';
import { setUiLanguage } from '../../../../apps/studio/src/ui/app/messages.js';
import { createHttpClient } from '../../../../apps/studio/src/ui/data/client.js';
import { ImageStoreContext } from '../../../../apps/studio/src/ui/data/image-context.js';
import { createImageStore } from '../../../../apps/studio/src/ui/data/images.js';
import type {
  ApiFailure,
  ImportCandidateView,
  ImportScanPayload,
  UploadCommitPayload,
} from '../../../../apps/studio/src/ui/data/types.js';
import {
  ImportView,
  ServerUploadView,
} from '../../../../apps/studio/src/ui/features/import/ImportPage.js';
import { ImportBottomBar } from '../../../../apps/studio/src/ui/features/import/ImportBottomBar.js';
import {
  applyScanCandidateFilter,
  createBatchedDimensionProber,
  extractDroppedFiles,
  isNonRetryableUploadFailure,
  parentDirectoryOf,
  runPostImportWorks,
  UPLOAD_CHUNK_SIZE,
  uploadFailureMessage,
  uploadSingleFile,
  validateUploadFile,
} from '../../../../apps/studio/src/ui/features/import/import-model.js';
import { createClientFixture } from './client-fixture.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '../../../../');
const NOOP = (): void => {};

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function makeCandidate(overrides: Partial<ImportCandidateView> = {}): ImportCandidateView {
  return {
    path: 'D:/Photos/IMG_0001.jpg',
    fileName: 'IMG_0001.jpg',
    bytes: 1024,
    mime: 'image/jpeg',
    width: 1200,
    height: 800,
    sha256: 'a'.repeat(64),
    duplicateOf: null,
    ...overrides,
  };
}

afterEach(() => {
  setUiLanguage('zh-CN');
});

describe('V-12：uploadCommit duplicate 契约与去重', () => {
  it('commit 返回 duplicate: true 时 uploadSingleFile 返回 duplicate 而非 done（局域网纯 HTTP / 竞态去重）', async () => {
    const base = createClientFixture();
    const client = {
      ...base,
      uploadCommit: async (uploadId: string) => {
        const res = await base.uploadCommit(uploadId);
        if (!res.ok) return res;
        return {
          ok: true as const,
          value: { ...res.value, duplicate: true } satisfies UploadCommitPayload,
        };
      },
    };
    const file = Object.assign(new Blob(['img-bytes']), { name: 'lan-dup.jpg' });
    const outcome = await uploadSingleFile({
      client,
      file,
      mime: 'image/jpeg',
      // 模拟纯 HTTP 局域网无 crypto.subtle，跳过预检 sha256
      hashFn: () => Promise.resolve(undefined),
    });
    expect(outcome.status).toBe('duplicate');
    if (outcome.status === 'duplicate') {
      expect(outcome.assetId.length).toBeGreaterThan(0);
    }
  });
});

describe('V-23 & P2-07：parentDirectoryOf 与扫描候选路径过滤', () => {
  it('parentDirectoryOf 正确处理 Windows 盘符根、POSIX 根、多级目录与 UNC 路径', () => {
    expect(parentDirectoryOf('D:\\photo.jpg')).toBe('D:\\');
    expect(parentDirectoryOf('D:/photo.jpg')).toBe('D:/');
    expect(parentDirectoryOf('/photo.jpg')).toBe('/');
    expect(parentDirectoryOf('D:\\photos\\2026\\shot.cr3')).toBe('D:\\photos\\2026');
    expect(parentDirectoryOf('/Users/me/photos/shot.heic')).toBe('/Users/me/photos');
    expect(parentDirectoryOf('\\\\server\\share\\shot.jpg')).toBe('\\\\server\\share');
    expect(parentDirectoryOf('shot.jpg')).toBe('');
  });

  it('P2-07：单选 2 张散落文件时只展示被选文件，不混入同目录 500 张无关兄弟文件且不误报跳过数', () => {
    const candidates: ImportCandidateView[] = Array.from({ length: 50 }, (_, idx) =>
      makeCandidate({
        path: `D:\\Shoot\\IMG_${String(idx).padStart(4, '0')}.jpg`,
        fileName: `IMG_${String(idx).padStart(4, '0')}.jpg`,
        sha256: String(idx).padStart(64, '0'),
      }),
    );
    const payload: ImportScanPayload = {
      directory: 'D:\\Shoot',
      candidates,
      total: 50,
    };
    const filtered = applyScanCandidateFilter(payload, {
      restrictToPaths: ['D:\\Shoot\\IMG_0003.jpg', 'D:\\Shoot\\IMG_0017.jpg'],
    });
    expect(filtered.candidates.map((c) => c.fileName)).toEqual(['IMG_0003.jpg', 'IMG_0017.jpg']);
    expect(filtered.total).toBe(2);
  });

  it('V-23：文件夹 + 散落单图混合拖入仅保留显式文件夹内照片和指定散落单图（含盘符根边界）', () => {
    const payload: ImportScanPayload = {
      directory: 'D:\\FolderA',
      candidates: [
        makeCandidate({ path: 'D:\\FolderA\\sub\\in-a.jpg', fileName: 'in-a.jpg' }),
        makeCandidate({ path: 'D:\\FolderB\\picked.jpg', fileName: 'picked.jpg' }),
        makeCandidate({ path: 'D:\\FolderB\\unrelated.jpg', fileName: 'unrelated.jpg' }),
        makeCandidate({ path: 'D:\\root-picked.jpg', fileName: 'root-picked.jpg' }),
        makeCandidate({ path: 'D:\\root-unrelated.jpg', fileName: 'root-unrelated.jpg' }),
      ],
      total: 5,
    };
    const filtered = applyScanCandidateFilter(payload, {
      explicitDirectories: ['D:\\FolderA'],
      restrictToPaths: ['D:\\FolderB\\picked.jpg', 'D:\\root-picked.jpg'],
    });
    expect(filtered.candidates.map((c) => c.fileName)).toEqual([
      'in-a.jpg',
      'picked.jpg',
      'root-picked.jpg',
    ]);
    expect(filtered.total).toBe(3);

    const importSrc = readRepoFile('apps/studio/src/ui/features/import/ImportPage.tsx');
    expect(importSrc).toContain('options?.recursiveToggle === true');
    expect(importSrc).toContain('setRecursive(options.recursiveOverride)');
  });
});

describe('V-24 & Wave 2 Contract #2：上传取消、AbortSignal、cancelUpload 与路由离开保护', () => {
  it('uploadSingleFile 透传 AbortSignal，中止时返回 cancelled 并尽力调用 cancelUpload', async () => {
    const base = createClientFixture();
    const controller = new AbortController();
    const cancelledIds: string[] = [];
    let chunkCalls = 0;

    const client = {
      ...base,
      uploadChunk: (
        _uploadId: string,
        _index: number,
        _chunk: Blob | ArrayBuffer | Uint8Array,
        opts?: { readonly signal?: AbortSignal },
      ) => {
        chunkCalls += 1;
        expect(opts?.signal).toBe(controller.signal);
        controller.abort();
        return Promise.resolve({
          ok: false as const,
          errorKind: 'env' as const,
          reason: 'aborted',
        });
      },
      cancelUpload: (uploadId: string) => {
        cancelledIds.push(uploadId);
        return Promise.resolve({ ok: true as const, value: { uploadId, cancelled: true } });
      },
    };

    const file = Object.assign(new Blob([new Uint8Array(UPLOAD_CHUNK_SIZE * 2)]), {
      name: 'cancel-me.jpg',
    });
    const outcome = await uploadSingleFile({
      client,
      file,
      mime: 'image/jpeg',
      signal: controller.signal,
      hashFn: () => Promise.resolve(undefined),
    });

    expect(outcome).toEqual({ status: 'cancelled' });
    expect(chunkCalls).toBeGreaterThanOrEqual(1);
    expect(cancelledIds).toHaveLength(1);
  });

  it('createHttpClient.cancelUpload 调用 DELETE /api/upload/:id，忽略 404 与网络异常', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetch404 = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method ?? 'GET' });
      return Promise.resolve(new Response('Not Found', { status: 404 }));
    }) as unknown as typeof fetch;

    const client404 = createHttpClient({ fetchImpl: fetch404, token: 't1' });
    const res404 = await client404.cancelUpload?.('up-123');
    expect(calls).toEqual([{ url: '/api/upload/up-123', method: 'DELETE' }]);
    expect(res404).toEqual({ ok: true, value: { uploadId: 'up-123', cancelled: false } });

    const fetchErr = vi.fn(() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    const clientErr = createHttpClient({ fetchImpl: fetchErr });
    await expect(clientErr.cancelUpload?.('up-999')).resolves.toEqual({
      ok: true,
      value: { uploadId: 'up-999', cancelled: false },
    });
  });

  it('ImportBottomBar 在 running 阶段渲染可见的「取消导入」按钮并在 canceling 时禁用', () => {
    const html = renderToStaticMarkup(
      createElement(ImportBottomBar, {
        phase: 'running',
        summaryContent: null,
        progressLabel: '正在上传（1/3）…',
        progressPercent: 33,
        ctaDisabled: true,
        onStart: NOOP,
        onCancel: NOOP,
        copy: {
          modeLibraryOnly: '不建作品',
          modeCreateSingles: '每张建单作',
          modeCreateSeries: '合并建组照',
          modeGroupAria: '导入后处理方式',
          startLabel: '开始导入',
          runningLabel: '正在导入…',
          cancelLabel: '取消导入',
          cancelingLabel: '正在取消…',
          continueNextLabel: '继续导入下一批',
          goMediaLabel: '前往照片与作品',
          goPreviewLabel: '去预览',
          retryFailedLabel: '重试失败项',
          clearDoneLabel: '清空已完成',
          openSeriesEditorLabel: '打开组照编排',
        },
      }),
    );
    expect(html).toContain('data-psb="import-cancel"');
    expect(html).toContain('取消导入');
    expect(html).toContain('<svg');

    const cancelingHtml = renderToStaticMarkup(
      createElement(ImportBottomBar, {
        phase: 'running',
        summaryContent: null,
        ctaDisabled: true,
        onStart: NOOP,
        onCancel: NOOP,
        canceling: true,
        copy: {
          modeLibraryOnly: '不建作品',
          modeCreateSingles: '每张建单作',
          modeCreateSeries: '合并建组照',
          modeGroupAria: '导入后处理方式',
          startLabel: '开始导入',
          runningLabel: '正在导入…',
          cancelLabel: '取消导入',
          cancelingLabel: '正在取消…',
          continueNextLabel: '继续导入下一批',
          goMediaLabel: '前往照片与作品',
          goPreviewLabel: '去预览',
          retryFailedLabel: '重试失败项',
          clearDoneLabel: '清空已完成',
          openSeriesEditorLabel: '打开组照编排',
        },
      }),
    );
    expect(cancelingHtml).toContain('正在取消…');
    expect(cancelingHtml).toMatch(/data-psb="import-cancel"[^>]*disabled=""/);
    expect(cancelingHtml).toContain('data-indeterminate="true"');
  });

  it('ImportPage 为双模式接入 BEFORE_ROUTE_CHANGE / beforeunload、卸载后仍调用 onImported 与挂载存活守卫', () => {
    const src = readRepoFile('apps/studio/src/ui/features/import/ImportPage.tsx');
    expect(src).toContain('window.addEventListener(BEFORE_ROUTE_CHANGE, onBeforeRouteChange)');
    expect(src).toContain("window.addEventListener('beforeunload', onBeforeUnload)");
    expect(src).toContain('if (!viewAliveRef.current)');
    expect(src).toMatch(/pickDirectory[\s\S]*if\s*\(!desktopAliveRef\.current\)/);
    // V-26: clear selected immediately upon done before rescan
    expect(src).toMatch(
      /setApply\(\{\s*phase:\s*'done',\s*payload:\s*result\.value,\s*requested,\s*paths\s*\}\);\s*setSelected\(\[\]\);/,
    );
  });
});

describe('V-27：大批量尺寸探测限流合并与缩略图懒加载', () => {
  it('createBatchedDimensionProber 严格限流 <=4 路并发并合并多次探测为少量批量 flush', async () => {
    let active = 0;
    let maxActive = 0;
    const flushes: Array<Record<string, Readonly<{ width: number; height: number }>>> = [];

    const prober = createBatchedDimensionProber({
      concurrency: 4,
      flushDelayMs: 25,
      probeUrl: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 8));
        active -= 1;
        return { width: 4000, height: 3000 };
      },
      onFlush: (batch) => {
        flushes.push({ ...batch });
      },
    });

    prober.enqueue(
      Array.from({ length: 16 }, (_, i) => ({ id: `img-${String(i)}`, url: `blob:${String(i)}` })),
    );

    await new Promise((r) => setTimeout(r, 150));
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(flushes.length).toBeGreaterThanOrEqual(1);
    expect(flushes.length).toBeLessThan(16);
    const totalKeys = flushes.reduce((sum, batch) => sum + Object.keys(batch).length, 0);
    expect(totalKeys).toBe(16);
  });

  it('DesktopCandidateCard 使用 IntersectionObserver 懒加载并按 URL 派生重置失败态', () => {
    const src = readRepoFile('apps/studio/src/ui/features/import/ImportPage.tsx');
    expect(src).toContain('new IntersectionObserver(');
    expect(src).toContain('useSafeImportThumbUrl(inView ? candidate.sha256 : null)');
    expect(src).toContain(
      'const imgFailed = thumbnailUrl !== null && failedThumbUrl === thumbnailUrl;',
    );
  });
});

describe('V-29：ImportPage 只读接管锁透传、损坏 .lock 判定与无条件阻止拖拽导航', () => {
  it('StudioApp 透传 readOnly={isAiTakeoverLocked} 给 ImportPage，并识别 lockUnreadable', () => {
    const appSrc = readRepoFile('apps/studio/src/ui/app/StudioApp.tsx');
    expect(appSrc).toMatch(/<ImportPage[\s\S]*readOnly=\{isAiTakeoverLocked\}/);
    expect(appSrc).toContain('data.lockUnreadable === true');

    const lockSrc = readRepoFile('apps/studio/src/ui/features/library/use-readonly-lock.ts');
    expect(lockSrc).toContain('isCorruptLockState');
    expect(lockSrc).toContain("result.errorKind === 'locked' || result.errorKind === 'readonly'");
  });

  it('ServerUploadView 与 ImportView 在 onDragOver 首行即调用 event.preventDefault()', () => {
    const src = readRepoFile('apps/studio/src/ui/features/import/ImportPage.tsx');
    const dragOverBlocks = [...src.matchAll(/onDragOver=\{\(event\)\s*=>\s*\{([\s\S]*?)\}\}/g)].map(
      (m) => m[1] ?? '',
    );
    expect(dragOverBlocks.length).toBeGreaterThanOrEqual(2);
    for (const block of dragOverBlocks) {
      const trimmed = block.trim();
      expect(trimmed.startsWith('event.preventDefault();')).toBe(true);
    }
  });
});

describe('P2-06：extractDroppedFiles 同步快照与文件夹非图片静默跳过', () => {
  it('extractDroppedFiles 在首个 await 前同步快照 dataTransfer.files，即使后续被浏览器清空也不丢失', async () => {
    const photo = Object.assign(new Blob(['x']), { name: 'a.jpg' }) as File;
    const mutableFiles: File[] = [photo];
    const fakeEntry: Partial<FileSystemFileEntry> = {
      isFile: true,
      isDirectory: false,
      file: (success) => {
        // 模拟浏览器在异步阶段清空 dataTransfer.files，且条目读取为空
        mutableFiles.length = 0;
        setTimeout(() => {
          success(null as unknown as File);
        }, 5);
      },
    };
    // 测试条目回调走 error 分支回退 fallbackFiles 的真实场景
    const failingEntry: Partial<FileSystemFileEntry> = {
      isFile: true,
      isDirectory: false,
      file: (_ok, err) => {
        mutableFiles.length = 0;
        setTimeout(() => {
          err?.(new DOMException('blocked'));
        }, 5);
      },
    };
    void fakeEntry;
    const dt = {
      files: mutableFiles,
      items: [
        {
          webkitGetAsEntry: () => failingEntry as FileSystemEntry,
        },
      ],
    } as unknown as DataTransfer;

    const extracted = await extractDroppedFiles(dt);
    expect(extracted.files).toHaveLength(1);
    expect(extracted.files[0]?.name).toBe('a.jpg');
    expect(extracted.fromDirectory).toBe(false);
  });

  it('ServerUploadView 展示跳过的非图片计数，且非重试失败项不拉高上传进度条', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(ServerUploadView, {
        queue: [],
        dragging: false,
        uploading: false,
        skippedNonImageCount: 7,
        onDragOverChange: NOOP,
        onAddFiles: NOOP,
        onStartUpload: NOOP,
        onRetryFailed: NOOP,
        onClearDone: NOOP,
        onRemoveItem: NOOP,
      }),
    );
    expect(emptyHtml).toContain('data-psb="upload-skipped-non-image"');
    expect(emptyHtml).toContain('已跳过 7 个非图片文件');

    const dummyFile = Object.assign(new Blob(['x']), { name: 'x.jpg' }) as File;
    const runningHtml = renderToStaticMarkup(
      createElement(ServerUploadView, {
        queue: [
          {
            id: 'bad-1',
            file: dummyFile,
            fileName: 'sidecar.xmp',
            bytes: 100,
            mime: '',
            previewUrl: null,
            status: 'failed',
            uploadedChunks: 0,
            totalChunks: 1,
            retryable: false,
            error: '格式不支持',
          },
          {
            id: 'good-1',
            file: dummyFile,
            fileName: 'real.jpg',
            bytes: 1024,
            mime: 'image/jpeg',
            previewUrl: null,
            status: 'uploading',
            uploadedChunks: 0,
            totalChunks: 2,
            retryable: true,
          },
        ],
        dragging: false,
        uploading: true,
        skippedNonImageCount: 3,
        onDragOverChange: NOOP,
        onAddFiles: NOOP,
        onStartUpload: NOOP,
        onRetryFailed: NOOP,
        onClearDone: NOOP,
        onRemoveItem: NOOP,
      }),
    );
    // 永久失败的 bad-1 绝不能把刚启动、0/2 分片的上传进度条虚高到 33%+
    expect(runningHtml).toContain('aria-valuenow="0"');
  });
});

describe('P2-08：错误映射、确定性错误不重试、文件名校验与组照标题保存告警', () => {
  it('createHttpClient 将 HTTP 413 映射为 payload-too-large，将 423 映射为 locked', async () => {
    const client413 = createHttpClient({
      fetchImpl: vi.fn(() =>
        Promise.resolve(new Response('Too Large', { status: 413 })),
      ) as unknown as typeof fetch,
    });
    const r413 = await client413.uploadChunk('u1', 0, new Uint8Array(4));
    expect(r413).toEqual({ ok: false, errorKind: 'usage', reason: 'payload-too-large' });

    const client423 = createHttpClient({
      fetchImpl: vi.fn(() =>
        Promise.resolve(new Response('Locked', { status: 423 })),
      ) as unknown as typeof fetch,
    });
    const r423 = await client423.uploadCommit('u1', {});
    expect(r423).toEqual({ ok: false, errorKind: 'locked', reason: 'locked' });
  });

  it('uploadFailureMessage 在四语下清晰映射全部服务端错误原因', () => {
    const reasons = [
      'invalid-state',
      'csrf-origin',
      'csrf-sec-fetch-site',
      'origin',
      'locked',
      'payload-too-large',
      'unauthorized',
      'forbidden',
    ];
    for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja'] as const) {
      for (const reason of reasons) {
        const failure: ApiFailure = {
          ok: false,
          errorKind: reason === 'locked' ? 'locked' : 'precondition',
          precondition: { reason },
        };
        const msg = uploadFailureMessage(failure, locale);
        expect(msg.trim().length, `${locale}:${reason}`).toBeGreaterThan(4);
      }
    }
  });

  it('uploadSingleFile 对确定性错误（401/403/413/423/upload-not-found）绝不重试，并在永久失败后尽力 cancelUpload', async () => {
    const nonRetryables: ApiFailure[] = [
      { ok: false, errorKind: 'precondition', reason: 'unauthorized' },
      { ok: false, errorKind: 'precondition', reason: 'forbidden' },
      { ok: false, errorKind: 'usage', reason: 'payload-too-large' },
      { ok: false, errorKind: 'locked', reason: 'locked' },
      { ok: false, errorKind: 'precondition', precondition: { reason: 'upload-not-found' } },
    ];
    for (const f of nonRetryables) {
      expect(isNonRetryableUploadFailure(f)).toBe(true);
    }
    expect(isNonRetryableUploadFailure({ ok: false, errorKind: 'env' })).toBe(false);

    const base = createClientFixture();
    let chunkAttempts = 0;
    const cancelled: string[] = [];
    const client = {
      ...base,
      uploadChunk: () => {
        chunkAttempts += 1;
        return Promise.resolve({
          ok: false as const,
          errorKind: 'usage' as const,
          reason: 'payload-too-large',
        });
      },
      cancelUpload: (uploadId: string) => {
        cancelled.push(uploadId);
        return Promise.resolve({ ok: true as const, value: { uploadId, cancelled: true } });
      },
    };
    const file = Object.assign(new Blob(['abc']), { name: 'too-big-proxy.jpg' });
    const outcome = await uploadSingleFile({
      client,
      file,
      mime: 'image/jpeg',
      retryDelaysMs: [0, 0],
      hashFn: () => Promise.resolve(undefined),
    });
    expect(outcome.status).toBe('failed');
    expect(chunkAttempts).toBe(1);
    expect(cancelled).toHaveLength(1);
  });

  it('validateUploadFile 提前拦截含冒号或超过 255 字符的文件名', () => {
    expect(validateUploadFile({ name: 'bad:name.jpg', size: 1024, type: 'image/jpeg' })).toEqual({
      ok: false,
      reason: 'invalid-name',
    });
    expect(
      validateUploadFile({ name: `${'a'.repeat(252)}.jpg`, size: 1024, type: 'image/jpeg' }),
    ).toEqual({
      ok: false,
      reason: 'invalid-name',
    });
  });

  it('runPostImportWorks 检查 saveWork 返回值，标题保存失败时上报 titleSaveFailed 并在底栏提示', async () => {
    const base = createClientFixture();
    const state = await base.state();
    if (!state.ok) throw new Error('state failed');
    const assetIds = (state.value.assets ?? []).slice(0, 2).map((a) => a.id);

    const client = {
      ...base,
      saveWork: () => Promise.resolve({ ok: false as const, errorKind: 'locked' as const }),
    };
    const summary = await runPostImportWorks(client, assetIds, 'create-series', '京都夜拍', {
      skippedDuplicates: 1,
    });
    expect(summary.createdSeriesId).not.toBeNull();
    expect(summary.titleSaveFailed).toBe(true);
    expect(summary.failedCount).toBe(1);
    expect(summary.skippedDuplicates).toBe(1);

    const barHtml = renderToStaticMarkup(
      createElement(ImportBottomBar, {
        phase: 'done',
        summaryContent: null,
        doneContent: '已导入 2 张照片',
        postSummary: summary,
        ctaDisabled: false,
        onStart: NOOP,
        copy: {
          modeLibraryOnly: '不建作品',
          modeCreateSingles: '每张建单作',
          modeCreateSeries: '合并建组照',
          modeGroupAria: '导入后处理方式',
          startLabel: '开始导入',
          runningLabel: '正在导入…',
          continueNextLabel: '继续导入下一批',
          goMediaLabel: '前往照片与作品',
          goPreviewLabel: '去预览',
          retryFailedLabel: '重试失败项',
          clearDoneLabel: '清空已完成',
          openSeriesEditorLabel: '打开组照编排',
        },
      }),
    );
    expect(barHtml).toContain('data-psb="import-series-title-warning"');
    expect(barHtml).toContain('data-psb="import-series-dup-warning"');
  });
});

describe('P2-11, P2-10, P3-02 & Wave 2 Contracts #3/#4：全链路体验与契约对齐', () => {
  it('ImportView 区分「已入库」与「已存在跳过」，重复卡片提供照片库跳转链接，且桌面导入不虚构 56%/88%', () => {
    const store = createImageStore({
      assetImage: () => Promise.resolve(null),
      importThumb: () => Promise.resolve(null),
    });
    const payload: ImportScanPayload = {
      directory: 'D:/Shoot',
      total: 3,
      candidates: [
        makeCandidate({ path: 'D:/Shoot/new1.jpg', fileName: 'new1.jpg' }),
        makeCandidate({
          path: 'D:/Shoot/dup1.jpg',
          fileName: 'dup1.jpg',
          duplicateOf: '01JD8Q2W3X4Y5Z6A7B8C9DA001',
        }),
        makeCandidate({ path: 'D:/Shoot/fresh2.jpg', fileName: 'fresh2.jpg' }),
      ],
    };

    const html = renderToStaticMarkup(
      createElement(
        ImageStoreContext.Provider,
        { value: store },
        createElement(ImportView, {
          directory: 'D:/Shoot',
          onDirectoryChange: NOOP,
          scanning: false,
          onScan: NOOP,
          payload,
          scanError: null,
          selected: ['D:/Shoot/fresh2.jpg'],
          onToggle: NOOP,
          applying: false,
          onApply: NOOP,
          applyResult: {
            imported: [
              {
                assetId: '01JD8Q2W3X4Y5Z6A7B8C9NEW01',
                sha256: 'a'.repeat(64),
                originalPath: 'assets/originals/a.jpg',
                workId: null,
              },
            ],
            skipped: [],
          },
          applyRequested: 1,
          appliedPaths: ['D:/Shoot/new1.jpg'],
          applyError: null,
        }),
      ),
    );
    expect(html).toContain('data-psb="import-just-imported-summary"');
    expect(html).toContain('data-psb="import-dup-summary"');
    expect(html).toContain('data-psb="import-duplicate-link"');

    const applyingHtml = renderToStaticMarkup(
      createElement(
        ImageStoreContext.Provider,
        { value: store },
        createElement(ImportView, {
          directory: 'D:/Shoot',
          onDirectoryChange: NOOP,
          scanning: false,
          onScan: NOOP,
          payload,
          scanError: null,
          selected: ['D:/Shoot/fresh2.jpg'],
          onToggle: NOOP,
          applying: true,
          onApply: NOOP,
          applyResult: null,
          applyRequested: 1,
          appliedPaths: ['D:/Shoot/fresh2.jpg'],
          applyError: null,
        }),
      ),
    );
    expect(applyingHtml).toContain('data-indeterminate="true"');
    expect(applyingHtml).not.toContain('56%');
    expect(applyingHtml).not.toContain('88%');
  });

  it('StudioApp 监听 assets.variants_ready 失效图片缓存、重连查 taskStatus，SettingsPage 回收站变更刷新全局快照', async () => {
    const appSrc = readRepoFile('apps/studio/src/ui/app/StudioApp.tsx');
    expect(appSrc).toContain("sseEvent.type === 'assets.variants_ready'");
    expect(appSrc).toContain('imageStoreRef.current?.invalidateAsset?.(id)');
    expect(appSrc).toMatch(/client[\s\S]*\.taskStatus\(activeBuildId\)/);
    expect(appSrc).toMatch(/res\.errorKind === 'precondition'[\s\S]*setBuild\(initialBuildView\)/);
    expect(appSrc).toMatch(/<SettingsPage[\s\S]*onAssetsChanged=/);

    const settingsSrc = readRepoFile('apps/studio/src/ui/routes/SettingsPage.tsx');
    expect(settingsSrc).toContain('props.onAssetsChanged?.()');

    const publishSrc = readRepoFile('apps/studio/src/ui/features/publish/PublishPanel.tsx');
    expect(publishSrc).toMatch(/client[\s\S]*\.taskStatus\(activeId\)/);
    expect(publishSrc).toMatch(
      /res\.errorKind === 'precondition'[\s\S]*setAction\(initialPublishAction\)/,
    );

    const importSrc = readRepoFile('apps/studio/src/ui/features/import/ImportPage.tsx');
    expect(importSrc).not.toContain('createSafetyClient');
    expect(importSrc).toContain('client.importScan(');

    const lightboxSrc = readRepoFile('apps/studio/src/ui/features/import/ImportLightbox.tsx');
    expect(lightboxSrc).toContain(
      'useSafeAssetImageUrl(needAssetPreview ? current.assetId : null, 1440)',
    );
    expect(lightboxSrc).toMatch(
      /useSafeImportThumbUrl\(\s*needImportHighRes \? current\.thumbSha256 : null,\s*1440,/,
    );

    const dropzoneSrc = readRepoFile('apps/studio/src/ui/features/import/dropzone.tsx');
    expect(dropzoneSrc).toContain("case 'symlink':");
    expect(dropzoneSrc).toContain("case 'unsupported':");
    expect(dropzoneSrc).toContain('.catch(() => {');

    const modalSrc = readRepoFile('apps/studio/src/ui/features/media/MediaModals.tsx');
    const libSrc = readRepoFile('apps/studio/src/ui/features/library/LibraryPage.tsx');
    expect(modalSrc).toContain('store.invalidateAsset(id)');
    expect(libSrc).toContain('store.invalidateAsset(props.asset.id)');

    // #18/#19: AssetReferenceKindView 与 MediaHostPage 四语支持 series-scene-note
    const safetySrc = readRepoFile('apps/studio/src/ui/data/safety-client.ts');
    const mediaHostSrc = readRepoFile('apps/studio/src/ui/routes/MediaHostPage.tsx');
    expect(safetySrc).toContain("'series-scene-note'");
    expect(mediaHostSrc.match(/'series-scene-note':/g)).toHaveLength(4);

    // 验证 client.importThumb(sha, 1440) 与 client.taskStatus(taskId) 请求 URL
    const requestedUrls: string[] = [];
    const client = createHttpClient({
      fetchImpl: vi.fn((input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        if (url.startsWith('/api/tasks/')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ ok: true, value: { taskId: 't-1', status: 'done', ok: true } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(new Response(new Blob(['img']), { status: 200 }));
      }) as unknown as typeof fetch,
    });
    await client.importThumb('sha-abc', 1440);
    const taskRes = await client.taskStatus?.('t-1');
    expect(requestedUrls).toEqual(['/api/import/thumb/sha-abc?width=1440', '/api/tasks/t-1']);
    expect(taskRes).toEqual({
      ok: true,
      value: { taskId: 't-1', status: 'done', ok: true },
    });
  });
});
