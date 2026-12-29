import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MEDIA_ERROR_CODES, asMediaError } from '../../../packages/media/src/errors.js';
import {
  assetFileName,
  protectionParamsDigest,
  variantParamsDigest,
} from '../../../packages/media/src/formats.js';
import { sha256File } from '../../../packages/media/src/hash.js';
import { readImageMeta, type ImageMeta } from '../../../packages/media/src/meta.js';
import { createWorkerPool } from '../../../packages/media/src/pool.js';
import {
  inspectVariant,
  readDirectoryDigest,
  renderVariants,
} from '../../../packages/media/src/render.js';
import { planVariants, type VariantPlan } from '../../../packages/media/src/variants.js';

import { makeScratchDir, removeScratchDir, sharp, writeTestImage } from './helpers/scratch.js';

let scratch: string;
let source: string;
let sourceSha: string;
let sourceMeta: ImageMeta;
let plan: VariantPlan;

beforeAll(async () => {
  scratch = await makeScratchDir('render');
  source = path.join(scratch, 'source.jpg');
  await writeTestImage(source, { width: 800, height: 600 });
  sourceSha = await sha256File(source);
  sourceMeta = await readImageMeta(source);
  plan = planVariants(sourceMeta);
});

afterAll(async () => {
  await removeScratchDir(scratch);
});

describe('renderVariants', () => {
  it('生成 4 个派生文件并返回结构完整的结果', async () => {
    const outDir = path.join(scratch, 'out');
    const result = await renderVariants({ absPath: source, sha256: sourceSha, outDir }, plan);

    expect(result.variants.map((variant) => variant.fileName)).toEqual([
      assetFileName(sourceSha, 480, 'webp'),
      assetFileName(sourceSha, 480, 'avif'),
      assetFileName(sourceSha, 800, 'webp'),
      assetFileName(sourceSha, 800, 'avif'),
    ]);
    expect(result.cached).toBe(false);
    expect(result.paramsDigest).toBe(variantParamsDigest(plan.widths, plan.formats));

    for (const variant of result.variants) {
      expect(variant.cached).toBe(false);
      expect(variant.width).toBeLessThanOrEqual(sourceMeta.width);
      expect(variant.path).toBe(path.join(outDir, variant.fileName));
      expect(variant.bytes).toBeGreaterThan(0);
      expect((await stat(variant.path)).size).toBe(variant.bytes);
      expect(await sha256File(variant.path)).toBe(variant.sha256);
    }
    expect(result.variants[0]?.height).toBe(360);
    expect(result.variants[1]?.format).toBe('avif');
    expect(result.variants[2]?.width).toBe(800);
    expect(result.variants[2]?.height).toBe(600);
  });

  it('第二次调用全部命中缓存，不改写文件', async () => {
    const outDir = path.join(scratch, 'cached');
    const first = await renderVariants({ absPath: source, sha256: sourceSha, outDir }, plan);
    const firstMtimes = await Promise.all(
      first.variants.map(async (variant) => (await stat(variant.path)).mtimeMs),
    );

    const second = await renderVariants({ absPath: source, sha256: sourceSha, outDir }, plan);
    expect(second.cached).toBe(true);
    expect(second.variants.every((variant) => variant.cached)).toBe(true);
    const secondMtimes = await Promise.all(
      second.variants.map(async (variant) => (await stat(variant.path)).mtimeMs),
    );
    expect(secondMtimes).toEqual(firstMtimes);
  });

  it('缺一个派生文件时只重建该文件', async () => {
    const outDir = path.join(scratch, 'partial');
    const first = await renderVariants({ absPath: source, sha256: sourceSha, outDir }, plan);
    const removed = first.variants[1];
    if (removed === undefined) {
      throw new Error('派生结果缺少第二个变体');
    }
    await rm(removed.path);

    const second = await renderVariants({ absPath: source, sha256: sourceSha, outDir }, plan);
    expect(second.cached).toBe(false);
    expect(second.variants.map((variant) => variant.cached)).toEqual([true, false, true, true]);
  });

  it('项目内缓存命名只留宽度与扩展名', async () => {
    const outDir = path.join(scratch, 'public', sourceSha);
    const result = await renderVariants(
      { absPath: source, sha256: sourceSha, outDir, naming: 'public' },
      plan,
    );
    expect(result.variants.map((variant) => variant.fileName)).toEqual([
      '480.webp',
      '480.avif',
      '800.webp',
      '800.avif',
    ]);
  });

  it('传入并发池时结果一致', async () => {
    const outDir = path.join(scratch, 'pooled');
    const pool = createWorkerPool({ concurrency: 2 });
    const result = await renderVariants({ absPath: source, sha256: sourceSha, outDir }, plan, pool);
    await pool.drain();
    expect(result.variants).toHaveLength(4);
    expect(result.variants.every((variant) => variant.cached === false)).toBe(true);
  });

  it('已中止的 signal 报 MEDIA_ABORTED', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      renderVariants(
        { absPath: source, sha256: sourceSha, outDir: path.join(scratch, 'aborted') },
        plan,
        undefined,
        controller.signal,
      ),
    ).rejects.toMatchObject({ code: MEDIA_ERROR_CODES.aborted });
  });

  it('非法输入报 MEDIA_INVALID_INPUT（含 sourceWidth/sourceHeight <= 0，P3-07）', async () => {
    await expect(
      renderVariants(
        { absPath: source, sha256: 'not-a-sha', outDir: path.join(scratch, 'bad') },
        plan,
      ),
    ).rejects.toMatchObject({ code: MEDIA_ERROR_CODES.invalidInput });
    await expect(
      renderVariants({ absPath: '', sha256: sourceSha, outDir: path.join(scratch, 'bad') }, plan),
    ).rejects.toMatchObject({ code: MEDIA_ERROR_CODES.invalidInput });
    await expect(
      renderVariants(
        { absPath: source, sha256: sourceSha, outDir: path.join(scratch, 'bad') },
        { ...plan, sourceWidth: 0 },
      ),
    ).rejects.toMatchObject({ code: MEDIA_ERROR_CODES.invalidInput });
    await expect(
      renderVariants(
        { absPath: source, sha256: sourceSha, outDir: path.join(scratch, 'bad') },
        { ...plan, sourceHeight: -10 },
      ),
    ).rejects.toMatchObject({ code: MEDIA_ERROR_CODES.invalidInput });
  });

  it('公共目录局部宽度重绘在摘要变化时自动清理过期旧档并原子更新 .psb-digest（V-05）', async () => {
    const outDir = path.join(scratch, 'v05-partial-prune');
    const wmV1 = {
      watermark: { enabled: true, mode: 'text' as const, text: 'OLD-WM', opacity: 0.6 },
    };
    await renderVariants(
      { absPath: source, sha256: sourceSha, outDir, naming: 'public', protection: wmV1 },
      plan,
    );
    expect(await readDirectoryDigest(outDir)).toBe(protectionParamsDigest(wmV1, 0));
    expect((await readdir(outDir)).sort()).toContain('800.webp');

    // 模拟回收站重导（无水印、仅先渲染 [480] 缩略图）：必须清理旧 800.* 并删除 .psb-digest
    await renderVariants(
      { absPath: source, sha256: sourceSha, outDir, naming: 'public' },
      { ...plan, widths: [480] },
    );
    expect(await readDirectoryDigest(outDir)).toBeNull();
    const afterOff = await readdir(outDir);
    expect(afterOff).toContain('480.webp');
    expect(afterOff).not.toContain('800.webp');
    expect(afterOff).not.toContain('800.avif');
    expect(afterOff).not.toContain('.psb-digest');

    // 反向场景：无水印 [480, 800] -> 开启新水印仅先渲染 [480]，必须清理旧无水印 800.* 并写新摘要
    await renderVariants({ absPath: source, sha256: sourceSha, outDir, naming: 'public' }, plan);
    expect(await readdir(outDir)).toContain('800.webp');

    const wmV2 = {
      watermark: { enabled: true, mode: 'text' as const, text: 'NEW-WM', opacity: 0.7 },
    };
    await renderVariants(
      { absPath: source, sha256: sourceSha, outDir, naming: 'public', protection: wmV2 },
      { ...plan, widths: [480] },
    );
    expect(await readDirectoryDigest(outDir)).toBe(protectionParamsDigest(wmV2, 0));
    const afterOn = await readdir(outDir);
    expect(afterOn).not.toContain('800.webp');
    expect(afterOn).not.toContain('800.avif');
  });

  it('两阶段原子写入在并行任务中止或失败时不残留 .tmp 也不破坏已有 V1 缓存（V-05）', async () => {
    const outDir = path.join(scratch, 'v05-two-phase-atomic');
    const wmV1 = {
      watermark: { enabled: true, mode: 'text' as const, text: 'STABLE-V1', opacity: 0.6 },
    };
    const v1 = await renderVariants(
      { absPath: source, sha256: sourceSha, outDir, naming: 'public', protection: wmV1 },
      plan,
    );
    const v1Digest = await readDirectoryDigest(outDir);
    const v1Shas = await Promise.all(v1.variants.map((item) => sha256File(item.path)));

    // 构造 V2（无文字兜底的缺失徽标，必定在编码阶段失败）+ 并行池
    const pool = createWorkerPool({ concurrency: 2 });
    await expect(
      renderVariants(
        {
          absPath: source,
          sha256: sourceSha,
          outDir,
          naming: 'public',
          protection: {
            watermark: {
              enabled: true,
              mode: 'logo',
              text: '',
              logoAbsPath: path.join(scratch, 'does-not-exist-v2-logo.png'),
            },
          },
        },
        plan,
        pool,
      ),
    ).rejects.toMatchObject({ code: MEDIA_ERROR_CODES.decodeFailed });
    await pool.drain();

    // 目录无残留 .tmp，且 V1 摘要与全部 V1 文件字节均完好无损
    const files = await readdir(outDir);
    expect(files.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(await readDirectoryDigest(outDir)).toBe(v1Digest);
    const afterShas = await Promise.all(v1.variants.map((item) => sha256File(item.path)));
    expect(afterShas).toEqual(v1Shas);
  });

  it('naming: dist 不写入未入清单的 .psb-digest-* 侧车文件（P3-07）', async () => {
    const outDir = path.join(scratch, 'dist-no-sidecar');
    const res = await renderVariants(
      {
        absPath: source,
        sha256: sourceSha,
        outDir,
        naming: 'dist',
        rotation: 90,
        protection: {
          watermark: { enabled: true, mode: 'text', text: 'DIST-WM', opacity: 0.5 },
        },
      },
      { ...plan, sourceWidth: 600, sourceHeight: 800, widths: [480] },
    );
    expect(res.variants).toHaveLength(2);
    const files = await readdir(outDir);
    expect(files.some((name) => name.startsWith('.psb-digest'))).toBe(false);
  });

  it('errors.ts 映射扩展 errno 为 MEDIA_IO_FAILED，损坏 JPEG 解码错误分类为 MEDIA_DECODE_FAILED（V-10 / P3-07）', async () => {
    for (const errno of ['EBUSY', 'ENFILE', 'EROFS', 'EXDEV', 'ENAMETOOLONG', 'EIO'] as const) {
      const err = Object.assign(new Error(`mock ${errno}`), { code: errno });
      expect(asMediaError(err, MEDIA_ERROR_CODES.encodeFailed, 'test').code).toBe(
        MEDIA_ERROR_CODES.ioFailed,
      );
    }

    // 0 字节文件在 renderVariants 中也映射为 MEDIA_DECODE_FAILED
    const emptyPath = path.join(scratch, 'empty-render.jpg');
    await writeFile(emptyPath, Buffer.alloc(0));
    await expect(
      renderVariants(
        {
          absPath: emptyPath,
          sha256: await sha256File(emptyPath),
          outDir: path.join(scratch, 'empty-render-out'),
        },
        { ...plan, widths: [480] },
      ),
    ).rejects.toMatchObject({ code: MEDIA_ERROR_CODES.decodeFailed });

    // 保留 JPEG 头部（metadata 可通过），截断扫描主体（解码期 VipsJpeg 失败）-> 必须报 MEDIA_DECODE_FAILED 而非 MEDIA_ENCODE_FAILED
    const validJpg = await readFile(source);
    const sosIdx = validJpg.indexOf(Buffer.from([0xff, 0xda]));
    expect(sosIdx).toBeGreaterThan(0);
    const brokenJpg = Buffer.concat([validJpg.subarray(0, sosIdx + 24), Buffer.alloc(4, 0x00)]);
    const brokenPath = path.join(scratch, 'corrupt-body.jpg');
    await writeFile(brokenPath, brokenJpg);
    await expect(
      renderVariants(
        {
          absPath: brokenPath,
          sha256: await sha256File(brokenPath),
          outDir: path.join(scratch, 'corrupt-body-out'),
        },
        { ...plan, widths: [480] },
      ),
    ).rejects.toMatchObject({ code: MEDIA_ERROR_CODES.decodeFailed });
  });

  it('legacyJpeg 铺白底避免透明 PNG 变黑，多页 TIFF 渲染最高分辨率页（P2-22）', async () => {
    // 1. 透明 PNG -> legacyJpeg 铺白底 #ffffff
    const rgbaRaw = Buffer.alloc(64 * 64 * 4, 0);
    // 中心 16x16 为纯红不透明，外围全透明 alpha=0
    for (let y = 24; y < 40; y += 1) {
      for (let x = 24; x < 40; x += 1) {
        const idx = (y * 64 + x) * 4;
        rgbaRaw[idx] = 220;
        rgbaRaw[idx + 1] = 20;
        rgbaRaw[idx + 2] = 20;
        rgbaRaw[idx + 3] = 255;
      }
    }
    const alphaPngPath = path.join(scratch, 'transparent.png');
    await sharp(rgbaRaw, { raw: { width: 64, height: 64, channels: 4 } })
      .png()
      .toFile(alphaPngPath);
    const alphaMeta = await readImageMeta(alphaPngPath);
    const alphaPlan = planVariants(alphaMeta, { legacyJpeg: true });
    const alphaOut = await renderVariants(
      {
        absPath: alphaPngPath,
        sha256: await sha256File(alphaPngPath),
        outDir: path.join(scratch, 'alpha-jpeg-out'),
      },
      alphaPlan,
    );
    const jpegVar = alphaOut.variants.find((v) => v.format === 'jpeg');
    expect(jpegVar).toBeDefined();
    const { data: jpegRaw } = await sharp(await readFile(jpegVar!.path))
      .raw()
      .toBuffer({ resolveWithObject: true });
    // 左上角原透明像素必须为接近纯白 (255, 255, 255)，而非纯黑 (0, 0, 0)
    expect(jpegRaw[0]).toBeGreaterThan(240);
    expect(jpegRaw[1]).toBeGreaterThan(240);
    expect(jpegRaw[2]).toBeGreaterThan(240);

    // 2. 多页 TIFF（第 0 页 32x24，第 1 页 120x80）renderVariants 按第 1 页主图渲染
    const pages = [
      { w: 32, h: 24, rgb: [10, 20, 30] as const },
      { w: 120, h: 80, rgb: [210, 90, 40] as const },
    ];
    const chunks: Buffer[] = [];
    const hdr = Buffer.alloc(8);
    hdr.write('II', 0, 'ascii');
    hdr.writeUInt16LE(42, 2);
    hdr.writeUInt32LE(8, 4);
    chunks.push(hdr);
    let cursor = 8;
    for (let p = 0; p < pages.length; p += 1) {
      const page = pages[p]!;
      const entryCount = 10;
      const ifdSize = 2 + entryCount * 12 + 4;
      const bpsOff = cursor + ifdSize;
      const pixOff = bpsOff + 6;
      const pixBytes = page.w * page.h * 3;
      const nextOff = p + 1 < pages.length ? pixOff + pixBytes : 0;
      const ifd = Buffer.alloc(ifdSize);
      ifd.writeUInt16LE(entryCount, 0);
      const writeEntry = (i: number, tag: number, type: number, count: number, val: number) => {
        const pos = 2 + i * 12;
        ifd.writeUInt16LE(tag, pos);
        ifd.writeUInt16LE(type, pos + 2);
        ifd.writeUInt32LE(count, pos + 4);
        if (type === 3 && count === 1) ifd.writeUInt16LE(val, pos + 8);
        else ifd.writeUInt32LE(val, pos + 8);
      };
      writeEntry(0, 256, 4, 1, page.w);
      writeEntry(1, 257, 4, 1, page.h);
      writeEntry(2, 258, 3, 3, bpsOff);
      writeEntry(3, 259, 3, 1, 1);
      writeEntry(4, 262, 3, 1, 2);
      writeEntry(5, 273, 4, 1, pixOff);
      writeEntry(6, 277, 3, 1, 3);
      writeEntry(7, 278, 4, 1, page.h);
      writeEntry(8, 279, 4, 1, pixBytes);
      writeEntry(9, 284, 3, 1, 1);
      ifd.writeUInt32LE(nextOff, 2 + entryCount * 12);
      const bps = Buffer.alloc(6);
      bps.writeUInt16LE(8, 0);
      bps.writeUInt16LE(8, 2);
      bps.writeUInt16LE(8, 4);
      const pix = Buffer.alloc(pixBytes);
      for (let i = 0; i < page.w * page.h; i += 1) {
        pix[i * 3] = page.rgb[0];
        pix[i * 3 + 1] = page.rgb[1];
        pix[i * 3 + 2] = page.rgb[2];
      }
      chunks.push(ifd, bps, pix);
      cursor = pixOff + pixBytes;
    }
    const mpTiffPath = path.join(scratch, 'render-multipage.tif');
    await writeFile(mpTiffPath, Buffer.concat(chunks));
    const mpMeta = await readImageMeta(mpTiffPath);
    const mpRendered = await renderVariants(
      {
        absPath: mpTiffPath,
        sha256: await sha256File(mpTiffPath),
        outDir: path.join(scratch, 'render-multipage-out'),
      },
      planVariants(mpMeta),
    );
    expect(mpRendered.variants[0]?.width).toBe(120);
    expect(mpRendered.variants[0]?.height).toBe(80);
  });
});

describe('inspectVariant', () => {
  it('识别可复用的派生文件', async () => {
    const file = path.join(scratch, 'inspect.webp');
    await sharp({
      create: { width: 100, height: 50, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .webp()
      .toFile(file);

    const freshness = await inspectVariant(file, {
      width: 100,
      format: 'webp',
      sourceWidth: 200,
      sourceHeight: 100,
    });
    expect(freshness).toMatchObject({ fresh: true, height: 50 });
    if (freshness.fresh) {
      expect(freshness.bytes).toBeGreaterThan(0);
    }
  });

  it('按原因区分缓存失效', async () => {
    const file = path.join(scratch, 'inspect-reasons.webp');
    await sharp({
      create: { width: 100, height: 50, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .webp()
      .toFile(file);
    const expectation = {
      width: 100,
      format: 'webp' as const,
      sourceWidth: 200,
      sourceHeight: 100,
    };

    expect(await inspectVariant(path.join(scratch, 'absent.webp'), expectation)).toEqual({
      fresh: false,
      reason: 'missing',
    });
    expect(await inspectVariant(file, { ...expectation, width: 200 })).toEqual({
      fresh: false,
      reason: 'width',
    });
    expect(await inspectVariant(file, { ...expectation, format: 'avif' })).toEqual({
      fresh: false,
      reason: 'format',
    });
    expect(
      await inspectVariant(file, { ...expectation, sourceWidth: 100, sourceHeight: 100 }),
    ).toEqual({ fresh: false, reason: 'aspect' });

    const empty = path.join(scratch, 'empty.webp');
    await writeFile(empty, '');
    expect(await inspectVariant(empty, expectation)).toEqual({ fresh: false, reason: 'empty' });

    const garbage = path.join(scratch, 'garbage.webp');
    await writeFile(garbage, 'not an image');
    expect(await inspectVariant(garbage, expectation)).toEqual({
      fresh: false,
      reason: 'unreadable',
    });
  });
});
