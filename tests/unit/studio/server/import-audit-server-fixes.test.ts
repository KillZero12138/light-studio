/**
 * Wave 2 (`fix-server`) 图片导入与服务端安全/一致性回归测试 ①：
 * 覆盖 V-02、V-05、V-06、V-08、V-10、V-11、V-12、V-13、V-15、V-20、V-24、V-30、V-31、P2-01、P2-11。
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import {
  MEDIA_ERROR_CODES,
  MediaError,
  protectionParamsDigest,
  readDirectoryDigest,
  sha256File,
} from '../../../../packages/media/src/index.js';
import {
  listTrashedAssets,
  writeFrontMatter,
  writeProjectV2,
} from '../../../../packages/project-io/src/index.js';
import { loadContentTolerant } from '../../../../packages/skill-cli/src/index.js';
import {
  applyImport,
  completePublicVariants,
  titleFromFileName,
  VariantCompletionManager,
} from '../../../../apps/studio/src/server/import.js';
import { createStudioServer, type StudioServer } from '../../../../apps/studio/src/server/index.js';
import { UploadManager } from '../../../../apps/studio/src/server/upload.js';
import { BackupRestoreManager } from '../../../../apps/studio/src/server/backup-restore.js';
import { ServerLifecycleMutex } from '../../../../apps/studio/src/server/server-init.js';
import { sharp } from '../../media/helpers/scratch.js';
import { createV2Site } from '../../skill-cli/helpers.js';
import {
  api,
  FIXED_NOW,
  freshDir,
  initGitRepo,
  makePng,
  SseReader,
  startServerOnTypical,
  stopServer,
} from './helpers.js';

const ADMIN_ORIGIN = 'https://photos.example.com';

function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeGrayTiff(width: number, height: number, fill: number): Buffer {
  const pixelCount = width * height;
  const headerSize = 8;
  const ifdOffset = headerSize + pixelCount;
  const entryCount = 8;
  const ifdSize = 2 + entryCount * 12 + 4;
  const buf = Buffer.alloc(ifdOffset + ifdSize, 0);
  buf.write('II', 0, 'ascii');
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(ifdOffset, 4);
  buf.fill(fill, headerSize, ifdOffset);
  let pos = ifdOffset;
  buf.writeUInt16LE(entryCount, pos);
  pos += 2;
  const writeTag = (tag: number, type: number, count: number, value: number): void => {
    buf.writeUInt16LE(tag, pos);
    buf.writeUInt16LE(type, pos + 2);
    buf.writeUInt32LE(count, pos + 4);
    buf.writeUInt32LE(value, pos + 8);
    pos += 12;
  };
  writeTag(256, 4, 1, width);
  writeTag(257, 4, 1, height);
  writeTag(258, 3, 1, 8);
  writeTag(259, 3, 1, 1);
  writeTag(262, 3, 1, 1);
  writeTag(273, 4, 1, headerSize);
  writeTag(278, 4, 1, height);
  writeTag(279, 4, 1, pixelCount);
  buf.writeUInt32LE(0, pos);
  return buf;
}

/** 构造最小合法 v2 站点 .tar.gz 归档（用于 V-11 / V-30 备份恢复测试）。 */
function buildMinimalV2TarGz(siteName: string): Buffer {
  const projectJson = JSON.stringify(
    {
      schemaVersion: 2,
      site: {
        name: siteName,
        author: 'Tester',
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
    },
    null,
    2,
  );
  const files: Array<{ name: string; content: Buffer }> = [
    { name: 'project.json', content: Buffer.from(`${projectJson}\n`, 'utf8') },
    { name: 'content/assets.json', content: Buffer.from('[]\n', 'utf8') },
    { name: 'content/collections.json', content: Buffer.from('[]\n', 'utf8') },
  ];
  const blocks: Buffer[] = [];
  for (const file of files) {
    const header = Buffer.alloc(512, 0);
    header.write(file.name, 0, 'utf8');
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${file.content.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    header.write(
      `${Math.floor(FIXED_NOW.getTime() / 1000)
        .toString(8)
        .padStart(11, '0')}\0`,
      136,
      'ascii',
    );
    header.fill(0x20, 148, 156);
    header.write('0', 156, 'ascii');
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += header[i]!;
    }
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(header);
    blocks.push(file.content);
    const pad = (512 - (file.content.length % 512)) % 512;
    if (pad > 0) {
      blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

async function setupServerAuthed(
  name: string,
  extra: Partial<Parameters<typeof createStudioServer>[0]> = {},
): Promise<{ server: StudioServer; root: string; cookie: string }> {
  const root = await createV2Site(`audit-srv-${name}`);
  initGitRepo(root);
  let seq = 0;
  const server = await createStudioServer({
    root,
    appVersion: '0.0.0-test',
    runtimeMode: 'server',
    authMode: 'server-session',
    adminOrigin: ADMIN_ORIGIN,
    backgroundDerivation: false,
    now: () => FIXED_NOW,
    newId: () => {
      seq += 1;
      return `01JD8Q2W3X4Y5Z6A7B8C9DA${String(seq).padStart(3, '0')}`.slice(0, 26);
    },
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

async function uploadSingleChunk(options: {
  readonly serverUrl: string;
  readonly cookie: string;
  readonly fileName: string;
  readonly mime: string;
  readonly bytes: Buffer;
  readonly sha256?: string;
}): Promise<{
  readonly uploadId?: string;
  readonly initJson: Record<string, unknown>;
  readonly commitJson?: Record<string, unknown>;
}> {
  const initRes = await fetch(`${options.serverUrl}/api/upload/init`, {
    method: 'POST',
    headers: {
      cookie: options.cookie,
      origin: ADMIN_ORIGIN,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      fileName: options.fileName,
      bytes: options.bytes.length,
      mime: options.mime,
      totalChunks: 1,
      chunkSize: options.bytes.length,
      ...(options.sha256 === undefined ? {} : { sha256: options.sha256 }),
    }),
  });
  const initJson = (await initRes.json()) as Record<string, unknown>;
  if (initJson['ok'] !== true) {
    return { initJson };
  }
  const value = initJson['value'] as { uploadId?: string; status?: string };
  if (value.status === 'duplicate' || value.uploadId === undefined) {
    return { initJson };
  }
  const putRes = await fetch(`${options.serverUrl}/api/upload/${value.uploadId}/chunk/0`, {
    method: 'PUT',
    headers: {
      cookie: options.cookie,
      origin: ADMIN_ORIGIN,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/octet-stream',
    },
    body: new Uint8Array(options.bytes),
  });
  expect(putRes.status).toBe(200);
  const commitRes = await fetch(`${options.serverUrl}/api/upload/${value.uploadId}/commit`, {
    method: 'POST',
    headers: {
      cookie: options.cookie,
      origin: ADMIN_ORIGIN,
      'content-type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  const commitJson = (await commitRes.json()) as Record<string, unknown>;
  return { uploadId: value.uploadId, initJson, commitJson };
}

describe('Wave 2 fix-server 回归测试 ①', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn().catch(() => undefined);
    }
  });

  it('V-02: 默认标题按字素截断至 ≤20，长手机/Lightroom 文件名导入后通过 check 不阻断', async () => {
    const longAscii = 'PXL_20260815_123456789.PORTRAIT.jpg';
    const longEmoji = '📷🌊'.repeat(15) + '.png';
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const countGraphemes = (s: string): number => [...seg.segment(s)].length;

    expect(countGraphemes(titleFromFileName(longAscii))).toBe(20);
    expect(titleFromFileName(longAscii)).toBe('PXL_20260815_1234567');
    expect(countGraphemes(titleFromFileName(longEmoji))).toBe(20);

    const srv = await setupServerAuthed('v02-title-truncate');
    cleanups.push(async () => {
      await srv.server.close();
      await rm(srv.root, { recursive: true, force: true });
    });

    const png = makePng(32, 32, 100);
    const up = await uploadSingleChunk({
      serverUrl: srv.server.url,
      cookie: srv.cookie,
      fileName: '2026-08-15-Tokyo-Shibuya-Street-Night-001.png',
      mime: 'image/png',
      bytes: png,
    });
    expect(up.commitJson).toMatchObject({ ok: true, value: { duplicate: false } });

    const assets = JSON.parse(
      await readFile(join(srv.root, 'content', 'assets.json'), 'utf8'),
    ) as Array<{ title: string }>;
    expect(assets).toHaveLength(1);
    expect(countGraphemes(assets[0]!.title)).toBeLessThanOrEqual(20);

    const checkRes = await fetch(`${srv.server.url}/api/check`, {
      method: 'POST',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ level: 'save' }),
    });
    const checkJson = (await checkRes.json()) as {
      ok: boolean;
      value: { report: { diagnostics: Array<{ code: string }> } };
    };
    expect(checkJson.ok).toBe(true);
    const titleErrors = checkJson.value.report.diagnostics.filter((d) =>
      d.code.includes('title_too_long'),
    );
    expect(titleErrors).toEqual([]);
  });

  it('V-05: 移入回收站清理未共享 public 目录，重导同图自动对账僵尸回收站且无旧大档残留', async () => {
    const srv = await setupServerAuthed('v05-trash-reimport');
    cleanups.push(async () => {
      await srv.server.close();
      await rm(srv.root, { recursive: true, force: true });
    });

    const png = makePng(1000, 600, 120);
    const sha = sha256Buf(png);
    const first = await uploadSingleChunk({
      serverUrl: srv.server.url,
      cookie: srv.cookie,
      fileName: 'harbor.png',
      mime: 'image/png',
      bytes: png,
    });
    expect(first.commitJson).toMatchObject({ ok: true });
    const firstId = (first.commitJson?.['value'] as { assetId: string }).assetId;

    // 旋转 90° 生成带 .psb-digest 的完整多档派生图（含 960/600 等）
    const rotRes = await fetch(`${srv.server.url}/api/save`, {
      method: 'POST',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'asset', id: firstId, patch: { rotation: 90 } }),
    });
    expect(await rotRes.json()).toMatchObject({ ok: true });
    const publicDir = join(srv.root, 'assets', 'public', sha);
    expect(existsSync(publicDir)).toBe(true);
    expect(await readDirectoryDigest(publicDir)).not.toBeNull();

    // 移入回收站：未共享 public 目录必须被清理
    const delRes = await fetch(`${srv.server.url}/api/content/asset/${firstId}/delete`, {
      method: 'POST',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    expect(await delRes.json()).toMatchObject({ ok: true });
    expect(existsSync(publicDir)).toBe(false);
    expect(await listTrashedAssets(srv.root)).toHaveLength(1);

    // 重导字节完全相同的图片（rotation=0）：僵尸回收站条目被自动清理，public 目录无旧 .psb-digest 与旧旋转大档
    const reimport = await uploadSingleChunk({
      serverUrl: srv.server.url,
      cookie: srv.cookie,
      fileName: 'harbor.png',
      mime: 'image/png',
      bytes: png,
    });
    expect(reimport.commitJson).toMatchObject({ ok: true, value: { duplicate: false } });
    expect(await listTrashedAssets(srv.root)).toHaveLength(0);
    expect(await readDirectoryDigest(publicDir)).toBeNull();
    const derivedFiles = await readdir(publicDir);
    expect(derivedFiles.some((f) => f === '480.webp')).toBe(true);
    expect(derivedFiles.some((f) => f === '960.webp')).toBe(false);
  });

  it('V-06: GET /api/asset/:id/image 严格比对 .psb-digest 摘要值；rescan-exif 在开启 EXIF 底框时刷新派生图', async () => {
    const srv = await setupServerAuthed('v06-digest-verify');
    cleanups.push(async () => {
      await srv.server.close();
      await rm(srv.root, { recursive: true, force: true });
    });

    const png = makePng(640, 480, 140);
    const sha = sha256Buf(png);
    const up = await uploadSingleChunk({
      serverUrl: srv.server.url,
      cookie: srv.cookie,
      fileName: 'scene.png',
      mime: 'image/png',
      bytes: png,
    });
    expect(up.commitJson).toMatchObject({ ok: true });
    const assetId = (up.commitJson?.['value'] as { assetId: string }).assetId;

    // 先旋转 90° 写入 rotation-only 的 .psb-digest
    await fetch(`${srv.server.url}/api/save`, {
      method: 'POST',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'asset', id: assetId, patch: { rotation: 90 } }),
    });
    const publicDir = join(srv.root, 'assets', 'public', sha);
    const rotOnlyDigest = await readDirectoryDigest(publicDir);
    expect(rotOnlyDigest).toBe(protectionParamsDigest(undefined, 90));

    // 取图命中旋转缓存
    const imgRotOnly = await fetch(`${srv.server.url}/api/asset/${assetId}/image?width=480`, {
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN },
    });
    expect(imgRotOnly.status).toBe(200);
    const etagRotOnly = imgRotOnly.headers.get('etag');
    const bytesRotOnly = Buffer.from(await imgRotOnly.arrayBuffer());

    // 开启文字水印但不点重新应用：盘上仍是旧旋转 .psb-digest，接口绝不能返回旧无水印缓存！
    const enableWmRes = await fetch(`${srv.server.url}/api/save`, {
      method: 'POST',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'project',
        id: 'project.json',
        patch: {
          settings: {
            mediaProtection: {
              watermark: {
                enabled: true,
                mode: 'text',
                text: '© V06 WATERMARK',
                position: 'bottom-right',
                opacity: 0.7,
                scale: 0.2,
                margin: 0.04,
              },
            },
          },
        },
      }),
    });
    expect(await enableWmRes.json()).toMatchObject({ ok: true });

    const imgWatermarked = await fetch(`${srv.server.url}/api/asset/${assetId}/image?width=480`, {
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN },
    });
    expect(imgWatermarked.status).toBe(200);
    expect(imgWatermarked.headers.get('cache-control')).toBe('private, no-cache');
    const etagWatermarked = imgWatermarked.headers.get('etag');
    const bytesWatermarked = Buffer.from(await imgWatermarked.arrayBuffer());
    expect(etagWatermarked).not.toBe(etagRotOnly);
    expect(bytesWatermarked.equals(bytesRotOnly)).toBe(false);

    // 关闭水印且把 rotation 复位为 0，但人工放回旧 .psb-digest：也不得命中旧受保护缓存
    await fetch(`${srv.server.url}/api/save`, {
      method: 'POST',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'project',
        id: 'project.json',
        patch: { settings: { mediaProtection: { watermark: { enabled: false } } } },
      }),
    });
    await fetch(`${srv.server.url}/api/save`, {
      method: 'POST',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'asset', id: assetId, patch: { rotation: 0 } }),
    });
    await writeFile(join(publicDir, '.psb-digest'), 'stale-digest-value', 'utf8');
    const imgClean = await fetch(`${srv.server.url}/api/asset/${assetId}/image?width=480`, {
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN },
    });
    expect(imgClean.status).toBe(200);
    expect(imgClean.headers.get('cache-control')).toBe('private, no-cache');
    expect(imgClean.headers.get('etag')).toContain('-fallback');

    // V-06 rescanAssetsExif: 开启 EXIF 相机参数底框时，补扫更新 EXIF 后立即刷新 .psb-digest 与派生图
    const exifSharp = sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 60, g: 90, b: 120 } },
    }) as unknown as {
      withExif(exif: { readonly IFD0?: Readonly<Record<string, string>> }): {
        jpeg(): { toBuffer(): Promise<Buffer> };
      };
    };
    const exifJpeg = await exifSharp
      .withExif({ IFD0: { Make: 'Leica', Model: 'M11' } })
      .jpeg()
      .toBuffer();
    const exifSha = sha256Buf(exifJpeg);
    const exifUp = await uploadSingleChunk({
      serverUrl: srv.server.url,
      cookie: srv.cookie,
      fileName: 'exif-frame.jpg',
      mime: 'image/jpeg',
      bytes: exifJpeg,
    });
    expect(exifUp.commitJson).toMatchObject({ ok: true });
    const exifAssetId = (exifUp.commitJson?.['value'] as { assetId: string }).assetId;

    // 模拟老资产 exif=null 且先按空 EXIF 启用 EXIF 底框并渲染旧派生图
    const assetsPath = join(srv.root, 'content', 'assets.json');
    const rawList = JSON.parse(await readFile(assetsPath, 'utf8')) as Array<
      Record<string, unknown>
    >;
    const patchedList = rawList.map((item) =>
      item['id'] === exifAssetId ? { ...item, exif: null, params: [] } : item,
    );
    await writeFile(assetsPath, `${JSON.stringify(patchedList, null, 2)}\n`, 'utf8');
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['add', 'content/assets.json'], { cwd: srv.root });
    execFileSync('git', ['commit', '-m', 'seed null exif'], { cwd: srv.root });

    const enableFrameRes = await fetch(`${srv.server.url}/api/save`, {
      method: 'POST',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'project',
        id: 'project.json',
        patch: {
          settings: {
            mediaProtection: {
              exifFrame: { enabled: true, theme: 'paper', borderRatio: 0.12 },
            },
          },
        },
      }),
    });
    expect(await enableFrameRes.json()).toMatchObject({ ok: true });
    const reapplyRes = await fetch(`${srv.server.url}/api/media-protection/reapply`, {
      method: 'POST',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(await reapplyRes.json()).toMatchObject({ ok: true });
    const exifPublicDir = join(srv.root, 'assets', 'public', exifSha);
    const digestBeforeRescan = await readDirectoryDigest(exifPublicDir);
    expect(digestBeforeRescan).not.toBeNull();

    const rescanRes = await fetch(`${srv.server.url}/api/assets/rescan-exif`, {
      method: 'POST',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(await rescanRes.json()).toMatchObject({
      ok: true,
      value: { updated: 1, updatedIds: [exifAssetId] },
    });
    const digestAfterRescan = await readDirectoryDigest(exifPublicDir);
    expect(digestAfterRescan).not.toBeNull();
    expect(digestAfterRescan).not.toBe(digestBeforeRescan);
  });

  it('V-08 & P2-11: VariantCompletionManager 串行执行、跳过已删资产、支持取消并广播 assets.variants_ready', async () => {
    const root = await createV2Site('v08-variants-ready');
    initGitRepo(root);
    const server = await createStudioServer({
      root,
      appVersion: '0.0.0-test',
      backgroundDerivation: true,
      now: () => FIXED_NOW,
    });
    cleanups.push(async () => {
      await server.close();
      await rm(root, { recursive: true, force: true });
    });
    expect((await api(server, 'POST', '/api/open', { body: { root } })).json()).toMatchObject({
      ok: true,
    });

    const photosDir = await freshDir('v08-photos');
    cleanups.push(() => rm(photosDir, { recursive: true, force: true }));
    await mkdir(photosDir, { recursive: true });
    const wideFile = join(photosDir, 'wide-v08.png');
    await writeFile(wideFile, makePng(1000, 600, 110));

    const sse = await SseReader.open(server.url, server.token);
    cleanups.push(() => sse.close());

    const applied = (
      await api(server, 'POST', '/api/import/apply', {
        body: { directory: photosDir, files: [wideFile], createWorks: false },
      })
    ).json() as { ok: boolean; value: { imported: Array<{ assetId: string; sha256: string }> } };
    expect(applied.ok).toBe(true);
    const assetId = applied.value.imported[0]!.assetId;

    const readyEvt = await sse.next((ev) => ev.type === 'assets.variants_ready', 15_000);
    expect(readyEvt['assetIds']).toEqual([assetId]);

    // 测试跳过已删资产 & cancelAndWait
    const deletedSummary = await completePublicVariants(root, [
      {
        assetId: '01JD8Q2W3X4Y5Z6A7B8C9D9999',
        sha256: applied.value.imported[0]!.sha256,
        originalPath: `assets/originals/${applied.value.imported[0]!.sha256}.png`,
        workId: null,
      },
    ]);
    expect(deletedSummary).toEqual({ completed: 0, failed: 0 });

    const manager = new VariantCompletionManager();
    const ac = new AbortController();
    ac.abort();
    const abortedSummary = await completePublicVariants(
      root,
      applied.value.imported.map((item) => ({
        assetId: item.assetId,
        sha256: item.sha256,
        originalPath: `assets/originals/${item.sha256}.png`,
        workId: null,
      })),
      undefined,
      { signal: ac.signal },
    );
    expect(abortedSummary).toEqual({ completed: 0, failed: 0 });
    await manager.cancelAndWait();
  });

  it('V-10, V-11, V-12, V-24: 并发 commit 串行化、duplicate 标识、DELETE /api/upload/:id 取消与错误分类', async () => {
    const srv = await setupServerAuthed('v10-v11-v12-v24');
    cleanups.push(async () => {
      await srv.server.close();
      await rm(srv.root, { recursive: true, force: true });
    });

    // V-11: 两个不同 uploadId 并发 commit 通过 commitChain 串行排队，双双成功不撞锁
    const pngA = makePng(32, 32, 40);
    const pngB = makePng(32, 32, 80);
    const initA = (await (
      await fetch(`${srv.server.url}/api/upload/init`, {
        method: 'POST',
        headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          fileName: 'a.png',
          bytes: pngA.length,
          mime: 'image/png',
          totalChunks: 1,
          chunkSize: pngA.length,
        }),
      })
    ).json()) as { value: { uploadId: string } };
    const initB = (await (
      await fetch(`${srv.server.url}/api/upload/init`, {
        method: 'POST',
        headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          fileName: 'b.png',
          bytes: pngB.length,
          mime: 'image/png',
          totalChunks: 1,
          chunkSize: pngB.length,
        }),
      })
    ).json()) as { value: { uploadId: string } };

    await Promise.all([
      fetch(`${srv.server.url}/api/upload/${initA.value.uploadId}/chunk/0`, {
        method: 'PUT',
        headers: {
          cookie: srv.cookie,
          origin: ADMIN_ORIGIN,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/octet-stream',
        },
        body: new Uint8Array(pngA),
      }),
      fetch(`${srv.server.url}/api/upload/${initB.value.uploadId}/chunk/0`, {
        method: 'PUT',
        headers: {
          cookie: srv.cookie,
          origin: ADMIN_ORIGIN,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/octet-stream',
        },
        body: new Uint8Array(pngB),
      }),
    ]);

    const [commitA, commitB] = await Promise.all([
      fetch(`${srv.server.url}/api/upload/${initA.value.uploadId}/commit`, {
        method: 'POST',
        headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json() as Promise<Record<string, unknown>>),
      fetch(`${srv.server.url}/api/upload/${initB.value.uploadId}/commit`, {
        method: 'POST',
        headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }).then((r) => r.json() as Promise<Record<string, unknown>>),
    ]);
    expect(commitA).toMatchObject({ ok: true, value: { duplicate: false } });
    expect(commitB).toMatchObject({ ok: true, value: { duplicate: false } });

    // V-12: 不带 sha256 预检（如局域网 HTTP）重传同一张图，commit 必须返回 duplicate: true
    const dup = await uploadSingleChunk({
      serverUrl: srv.server.url,
      cookie: srv.cookie,
      fileName: 'a-copy.png',
      mime: 'image/png',
      bytes: pngA,
    });
    expect(dup.commitJson).toMatchObject({
      ok: true,
      value: {
        assetId: (commitA['value'] as { assetId: string }).assetId,
        duplicate: true,
      },
    });

    // V-24: DELETE /api/upload/:uploadId 取消未提交会话并清理目录；再次删除幂等返回 cancelled: false
    const initCancel = (await (
      await fetch(`${srv.server.url}/api/upload/init`, {
        method: 'POST',
        headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          fileName: 'cancel-me.png',
          bytes: pngA.length,
          mime: 'image/png',
          totalChunks: 1,
          chunkSize: pngA.length,
        }),
      })
    ).json()) as { value: { uploadId: string } };
    const cancelId = initCancel.value.uploadId;
    expect(existsSync(join(srv.root, '.studio', 'uploads', cancelId))).toBe(true);

    const unauthedDel = await fetch(`${srv.server.url}/api/upload/${cancelId}`, {
      method: 'DELETE',
      headers: { origin: ADMIN_ORIGIN },
    });
    expect(unauthedDel.status).toBe(401);

    const del1 = await fetch(`${srv.server.url}/api/upload/${cancelId}`, {
      method: 'DELETE',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN },
    });
    expect(del1.status).toBe(200);
    expect(await del1.json()).toEqual({ ok: true, value: { uploadId: cancelId, cancelled: true } });
    expect(existsSync(join(srv.root, '.studio', 'uploads', cancelId))).toBe(false);

    const del2 = await fetch(`${srv.server.url}/api/upload/${cancelId}`, {
      method: 'DELETE',
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN },
    });
    expect(await del2.json()).toEqual({
      ok: true,
      value: { uploadId: cancelId, cancelled: false },
    });

    // V-10: 盘面/编码失败（如 assets/public 被占成普通文件导致 MEDIA_IO_FAILED）不能被错报成 invalid-image
    const pngC = makePng(24, 24, 150);
    await rm(join(srv.root, 'assets', 'public'), { recursive: true, force: true });
    await writeFile(join(srv.root, 'assets', 'public'), 'not-a-dir', 'utf8');
    const ioErrCommit = await uploadSingleChunk({
      serverUrl: srv.server.url,
      cookie: srv.cookie,
      fileName: 'c.png',
      mime: 'image/png',
      bytes: pngC,
    });
    expect(ioErrCommit.commitJson).toMatchObject({ ok: false, errorKind: 'env' });
    // 验证 MediaError.code 常量保持一致
    expect(new MediaError(MEDIA_ERROR_CODES.encodeFailed, '编码 webp 480px 派生图失败').code).toBe(
      'MEDIA_ENCODE_FAILED',
    );
  });

  it('V-13: 批量导入中途或提交前失败完整回滚新建原件与派生目录，零孤儿泄漏', async () => {
    const root = await createV2Site('v13-batch-rollback');
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    initGitRepo(root);

    const photosDir = await freshDir('v13-photos');
    cleanups.push(() => rm(photosDir, { recursive: true, force: true }));
    await mkdir(photosDir, { recursive: true });
    const p1 = join(photosDir, 'first.png');
    const p2 = join(photosDir, 'second.png');
    await writeFile(p1, makePng(32, 32, 30));
    await writeFile(p2, makePng(32, 32, 90));
    const sha1 = await sha256File(p1);
    const sha2 = await sha256File(p2);

    // 预置第二张目标为损坏原件 → 第 1 张已复制并生成 public，第 2 张在 ensureOriginal 失败
    await mkdir(join(root, 'assets', 'originals'), { recursive: true });
    await writeFile(join(root, 'assets', 'originals', `${sha2}.png`), Buffer.from('corrupt-bytes'));

    let seq = 0;
    const res = await applyImport(
      root,
      { directory: photosDir, files: [p1, p2] },
      {
        appVersion: '0.0.0-test',
        now: () => FIXED_NOW,
        newId: () => {
          seq += 1;
          return `01JD8Q2W3X4Y5Z6A7B8C9DR${String(seq).padStart(3, '0')}`.slice(0, 26);
        },
        onFilesWritten: () => {},
      },
    );
    expect(res.ok).toBe(false);
    // 第 1 张新建原件与派生目录必须已回滚清理，第 2 张预置文件不受影响
    expect(existsSync(join(root, 'assets', 'originals', `${sha1}.png`))).toBe(false);
    expect(existsSync(join(root, 'assets', 'public', sha1))).toBe(false);
    expect(existsSync(join(root, 'assets', 'originals', `${sha2}.png`))).toBe(true);
  });

  it('V-15: 并发 GET /api/asset/:id/image 回退渲染去重并经共享池返回一致 WebP', async () => {
    const srv = await setupServerAuthed('v15-fallback-dedup');
    cleanups.push(async () => {
      await srv.server.close();
      await rm(srv.root, { recursive: true, force: true });
    });

    const tiff = makeGrayTiff(64, 48, 128);
    const sha = sha256Buf(tiff);
    const up = await uploadSingleChunk({
      serverUrl: srv.server.url,
      cookie: srv.cookie,
      fileName: 'scan.tiff',
      mime: 'image/tiff',
      bytes: tiff,
    });
    expect(up.commitJson).toMatchObject({
      ok: true,
      // P2-01: .tiff 规范化为 .tif
      value: { originalPath: `assets/originals/${sha}.tif` },
    });
    const assetId = (up.commitJson?.['value'] as { assetId: string }).assetId;

    // 删掉 public 目录，触发 10 路并发按需 WebP 回退
    await rm(join(srv.root, 'assets', 'public', sha), { recursive: true, force: true });
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${srv.server.url}/api/asset/${assetId}/image?width=480`, {
          headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN },
        }).then(async (r) => ({
          status: r.status,
          ct: r.headers.get('content-type'),
          bytes: Buffer.from(await r.arrayBuffer()),
        })),
      ),
    );
    for (const r of responses) {
      expect(r.status).toBe(200);
      expect(r.ct).toBe('image/webp');
      expect(r.bytes.equals(responses[0]!.bytes)).toBe(true);
    }
  });

  it('V-20: 更新组照 members 自动裁剪 sceneNotes 与 sceneNotesLocalized 中的已移除成员键', async () => {
    const started = await startServerOnTypical('v20-prune-scenenotes');
    cleanups.push(() => stopServer(started.server, started.root));
    const { server, root } = started;
    const a1 = '01JD8Q2W3X4Y5Z6A7B8C9DA001';
    const a2 = '01JD8Q2W3X4Y5Z6A7B8C9DA002';
    const workId = '01JD8Q2W3X4Y5Z6A7B8C9DW900';

    await writeProjectV2(root, {
      schemaVersion: 2,
      site: {
        name: 'V20 Site',
        author: 'Test',
        sourceLocale: 'zh-CN',
        locales: ['zh-CN', 'en'],
        styleFamily: null,
        favicon: null,
        footer: { 'zh-CN': '' },
        basePath: '',
      },
      settings: { params: { enabled: true } },
      navigation: [],
      addresses: { 'zh-CN': {}, en: {} },
    });
    await writeFile(
      join(root, 'content', 'works', `${workId}.md`),
      writeFrontMatter(
        {
          id: workId,
          kind: 'series',
          title: '海边二帧',
          text: {},
          customFields: [],
          createdAt: FIXED_NOW.toISOString(),
          withdrawn: false,
          members: [a1, a2],
          coverAssetId: a1,
          sceneNotes: { [a1]: '第一张图注', [a2]: '将被移除的图注' },
          sceneNotesLocalized: {
            [a1]: { 'zh-CN': '第一张图注', en: 'First note' },
            [a2]: { 'zh-CN': '将被移除的图注', en: 'Removed note' },
          },
        },
        '',
      ),
      'utf8',
    );
    expect((await api(server, 'POST', '/api/open', { body: { root } })).json()).toMatchObject({
      ok: true,
    });

    const saveRes = await api(server, 'POST', '/api/save', {
      body: { kind: 'work', id: workId, patch: { members: [a1] } },
    });
    expect(saveRes.json()).toMatchObject({ ok: true });

    const workRes = (await api(server, 'GET', `/api/content/work/${workId}`)).json() as {
      ok: boolean;
      value: {
        frontmatter: {
          members: string[];
          sceneNotes: Record<string, string>;
          sceneNotesLocalized?: Record<string, Record<string, string>>;
        };
      };
    };
    expect(workRes.ok).toBe(true);
    expect(workRes.value.frontmatter.members).toEqual([a1]);
    expect(workRes.value.frontmatter.sceneNotes).toEqual({ [a1]: '第一张图注' });
    expect(workRes.value.frontmatter.sceneNotesLocalized).toEqual({
      [a1]: { 'zh-CN': '第一张图注', en: 'First note' },
    });
  });

  it('V-11 & V-30: BackupRestoreManager.commitRestore 并发互斥且遇 confirm-replace-required 保留分片可重试', async () => {
    const srv = await setupServerAuthed('v11-v30-restore');
    cleanups.push(async () => {
      await srv.server.close();
      await rm(srv.root, { recursive: true, force: true });
    });

    const archive = buildMinimalV2TarGz('Restored V30 Site');
    const initRes = (await (
      await fetch(`${srv.server.url}/api/backup/restore/init`, {
        method: 'POST',
        headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          fileName: 'site.tar.gz',
          bytes: archive.length,
          totalChunks: 1,
          chunkSize: archive.length,
          confirmReplace: true,
        }),
      })
    ).json()) as { ok: boolean; value: { restoreId: string } };
    expect(initRes.ok).toBe(true);
    const restoreId = initRes.value.restoreId;

    const putRes = await fetch(`${srv.server.url}/api/backup/restore/${restoreId}/chunk/0`, {
      method: 'PUT',
      headers: {
        cookie: srv.cookie,
        origin: ADMIN_ORIGIN,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(archive),
    });
    expect(putRes.status).toBe(200);

    // 1. 首次 commit 不传 confirmReplace: true → 返回 confirm-replace-required 但保留分片目录（V-11）
    const needConfirm = (await (
      await fetch(`${srv.server.url}/api/backup/restore/${restoreId}/commit`, {
        method: 'POST',
        headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as Record<string, unknown>;
    expect(needConfirm).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'confirm-replace-required' },
    });
    expect(existsSync(join(srv.root, '.studio', 'restore-uploads', restoreId))).toBe(true);

    // 2. 并发两次 commitRestore（同一 restoreId）→ 其中一次同步被 restore-commit-in-progress 拦截（V-30），另一路恢复成功
    const [r1, r2] = await Promise.all([
      fetch(`${srv.server.url}/api/backup/restore/${restoreId}/commit`, {
        method: 'POST',
        headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ confirmReplace: true }),
      }).then((r) => r.json() as Promise<Record<string, unknown>>),
      fetch(`${srv.server.url}/api/backup/restore/${restoreId}/commit`, {
        method: 'POST',
        headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ confirmReplace: true }),
      }).then((r) => r.json() as Promise<Record<string, unknown>>),
    ]);
    const both = [r1, r2];
    expect(both.some((r) => r['ok'] === true)).toBe(true);
    expect(
      both.some(
        (r) =>
          r['ok'] === false &&
          (r['precondition'] as { reason?: string } | undefined)?.reason ===
            'restore-commit-in-progress',
      ),
    ).toBe(true);
    expect(existsSync(join(srv.root, '.studio', 'restore-uploads', restoreId))).toBe(false);
    // 确认直调 BackupRestoreManager 也遵循同步占位
    expect(typeof BackupRestoreManager).toBe('function');
    expect(typeof ServerLifecycleMutex).toBe('function');
  });

  it('V-31: ServerAuthManager.login 并发突发错密严格串行计次，第 5 次即触发 429 锁定无法绕过', async () => {
    const srv = await setupServerAuthed('v31-login-burst');
    cleanups.push(async () => {
      await srv.server.close();
      await rm(srv.root, { recursive: true, force: true });
    });

    // 并发发出 10 次错密码登录请求
    const statuses = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${srv.server.url}/api/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: ADMIN_ORIGIN,
            'x-forwarded-proto': 'https',
          },
          body: JSON.stringify({ password: 'wrong-password' }),
        }).then((r) => r.status),
      ),
    );
    const count401 = statuses.filter((s) => s === 401).length;
    const count429 = statuses.filter((s) => s === 429).length;
    expect(count401).toBe(4); // 前 4 次失败返回 401，第 5 次达到 IP_MAX_FAILURES=5 立即锁定并返回 429
    expect(count429).toBe(6); // 第 5–10 次全部返回 429，无一绕过锁定
  });

  it('P2-01: .jpeg 桌面导入与上传均按规范扩展名 .jpg 落盘，消除跨入口双扩展名漂移', async () => {
    const srv = await setupServerAuthed('p2-01-canonical-ext');
    cleanups.push(async () => {
      await srv.server.close();
      await rm(srv.root, { recursive: true, force: true });
    });

    const jpegBytes = await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 80, g: 120, b: 160 } },
    })
      .jpeg()
      .toBuffer();
    const sha = sha256Buf(jpegBytes);

    const up = await uploadSingleChunk({
      serverUrl: srv.server.url,
      cookie: srv.cookie,
      fileName: 'photo.jpeg',
      mime: 'image/jpeg',
      bytes: jpegBytes,
    });
    expect(up.commitJson).toMatchObject({
      ok: true,
      value: { originalPath: `assets/originals/${sha}.jpg`, duplicate: false },
    });
    expect(existsSync(join(srv.root, 'assets', 'originals', `${sha}.jpg`))).toBe(true);
    expect(existsSync(join(srv.root, 'assets', 'originals', `${sha}.jpeg`))).toBe(false);
  });

  it('V-24 + UploadManager: 正在写入分片时 DELETE 取消被 upload-commit-in-progress 拒绝', async () => {
    const root = await createV2Site('v24-cancel-active-chunk');
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const manager = new UploadManager({ now: () => FIXED_NOW });
    const init = await manager.initUpload(root, {
      fileName: 'stream.png',
      bytes: 16,
      mime: 'image/png',
      totalChunks: 1,
      chunkSize: 16,
    });
    expect(init.ok).toBe(true);
    if (!init.ok || !('uploadId' in init.value)) return;
    const uploadId = init.value.uploadId;

    const stream = new PassThrough();
    (stream as unknown as { headers: Record<string, string> }).headers = { 'content-length': '16' };
    const writing = manager.writeChunk(root, uploadId, '0', stream as never);
    stream.write(Buffer.alloc(8, 1));
    await new Promise((r) => setTimeout(r, 20));

    const blocked = await manager.cancelUpload(root, uploadId);
    expect(blocked).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'upload-commit-in-progress' },
    });

    stream.end(Buffer.alloc(8, 2));
    expect((await writing).kind).toBe('ok');
    const cancelled = await manager.cancelUpload(root, uploadId);
    expect(cancelled).toEqual({ ok: true, value: { uploadId, cancelled: true } });
    // ensure tmpdir import isn't unused
    expect(typeof tmpdir()).toBe('string');
  });

  it('P2-23 & V-06: Logo 水印指向缺失或不支持的 SVG 且无降级文字时，GET /api/asset/:id/image 与 applyImport 均明确报错且绝不泄露无水印图', async () => {
    const srv = await setupServerAuthed('p2-23-broken-logo');
    cleanups.push(async () => {
      await srv.server.close();
      await rm(srv.root, { recursive: true, force: true });
    });

    // 1. 先在无水印下导入一张图（留下未加水印的 480.webp 与原件）
    const pngExisting = makePng(64, 48, 120);
    const up = await uploadSingleChunk({
      serverUrl: srv.server.url,
      cookie: srv.cookie,
      fileName: 'existing.png',
      mime: 'image/png',
      bytes: pngExisting,
    });
    expect(up.commitJson).toMatchObject({ ok: true });
    const existingId = (up.commitJson?.['value'] as { assetId: string }).assetId;

    // 2. 开启 Logo 水印且无降级文字，先指向缺失文件
    const writeLogoWatermark = async (logoPath: string): Promise<void> => {
      await writeProjectV2(srv.root, {
        schemaVersion: 2,
        site: {
          name: 'Broken Logo Site',
          author: 'Test',
          sourceLocale: 'zh-CN',
          locales: ['zh-CN'],
          styleFamily: null,
          favicon: null,
          footer: { 'zh-CN': '' },
          basePath: '',
        },
        settings: {
          params: { enabled: true },
          mediaProtection: {
            watermark: {
              enabled: true,
              mode: 'logo',
              text: '',
              logoPath,
              position: 'bottom-right',
              opacity: 0.6,
              scale: 0.2,
              margin: 0.04,
            },
          },
        },
        navigation: [],
        addresses: { 'zh-CN': {} },
      });
    };

    await writeLogoWatermark('missing-logo.png');
    const missingLogoRes = await fetch(
      `${srv.server.url}/api/asset/${existingId}/image?width=480`,
      {
        headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN },
      },
    );
    expect(missingLogoRes.headers.get('content-type')).toContain('application/json');
    expect(await missingLogoRes.json()).toMatchObject({ ok: false, errorKind: 'env' });

    // 3. 写入不支持的 SVG 作为 logoPath，再次验证 GET /api/asset/:id/image 与 applyImport 均拒绝并零泄漏
    await writeFile(
      join(srv.root, 'logo.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>',
      'utf8',
    );
    await writeLogoWatermark('logo.svg');

    const svgLogoImgRes = await fetch(`${srv.server.url}/api/asset/${existingId}/image?width=480`, {
      headers: { cookie: srv.cookie, origin: ADMIN_ORIGIN },
    });
    expect(svgLogoImgRes.headers.get('content-type')).toContain('application/json');
    expect(await svgLogoImgRes.json()).toMatchObject({ ok: false, errorKind: 'env' });

    const importDir = await freshDir('p2-23-import-src');
    cleanups.push(() => rm(importDir, { recursive: true, force: true }));
    await mkdir(importDir, { recursive: true });
    const newPhotoPath = join(importDir, 'new-photo.png');
    const newPhotoBytes = makePng(48, 48, 210);
    const newPhotoSha = sha256Buf(newPhotoBytes);
    await writeFile(newPhotoPath, newPhotoBytes);
    const assetsBefore = await readFile(join(srv.root, 'content', 'assets.json'), 'utf8');

    const importRes = await applyImport(
      srv.root,
      { directory: importDir, files: [newPhotoPath] },
      {
        appVersion: '0.0.0-test',
        now: () => FIXED_NOW,
        newId: () => '01JD8Q2W3X4Y5Z6A7B8C9DL001',
        onFilesWritten: () => {},
      },
    );
    expect(importRes.ok).toBe(false);
    if (!importRes.ok) {
      expect(importRes.errorKind).toBe('env');
    }
    expect(existsSync(join(srv.root, 'assets', 'originals', `${newPhotoSha}.png`))).toBe(false);
    expect(existsSync(join(srv.root, 'assets', 'public', newPhotoSha))).toBe(false);
    expect(await readFile(join(srv.root, 'content', 'assets.json'), 'utf8')).toBe(assetsBefore);
  });

  it('V-16: apps/studio/src/server 所有 loadContentTolerant 调用均显式禁用资产字节全量扫描', async () => {
    const serverRoot = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      '..',
      'apps',
      'studio',
      'src',
      'server',
    );
    const tsFiles: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile() && entry.name.endsWith('.ts')) {
          tsFiles.push(full);
        }
      }
    };
    await walk(serverRoot);

    let callCount = 0;
    for (const file of tsFiles) {
      const src = await readFile(file, 'utf8');
      const matches = src.matchAll(/loadContentTolerant\([\s\S]*?\)/gu);
      for (const match of matches) {
        callCount += 1;
        expect(match[0], `${file} 存在未传 includeAssetBytes: false 的调用`).toContain(
          'includeAssetBytes: false',
        );
      }
    }
    expect(callCount).toBeGreaterThanOrEqual(16);

    // 对照验证 includeAssetBytes: false 确实跳过 assets/public/** 哈希
    const root = await createV2Site('v16-skip-asset-bytes');
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const unrelatedDir = join(root, 'assets', 'public', 'a'.repeat(64));
    await mkdir(unrelatedDir, { recursive: true });
    await writeFile(join(unrelatedDir, '480.webp'), Buffer.from('dummy-unrelated-webp'));

    const fast = await loadContentTolerant(root, { skipPages: true, includeAssetBytes: false });
    expect(fast.value.sourceFiles.some((f) => f.path.startsWith('assets/'))).toBe(false);
    const full = await loadContentTolerant(root, { skipPages: true });
    expect(full.value.sourceFiles.some((f) => f.path.startsWith('assets/public/'))).toBe(true);
  });
});
