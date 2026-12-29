import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MEDIA_ERROR_CODES, MediaError } from '../../../packages/media/src/errors.js';
import { readImageMeta } from '../../../packages/media/src/meta.js';

import { makeScratchDir, removeScratchDir, sharp, writeTestImage } from './helpers/scratch.js';

let scratch: string;

beforeAll(async () => {
  scratch = await makeScratchDir('meta');
});

afterAll(async () => {
  await removeScratchDir(scratch);
});

async function expectMediaError(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MediaError);
    expect((error as MediaError).code).toBe(code);
    return;
  }
  throw new Error('预期抛出 MediaError，但调用成功返回');
}

describe('readImageMeta', () => {
  it('读取 jpeg 的格式、显示尺寸与字节数', async () => {
    const file = path.join(scratch, 'plain.jpg');
    await writeTestImage(file, { width: 600, height: 400 });

    const meta = await readImageMeta(file);
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(600);
    expect(meta.height).toBe(400);
    expect(meta.storageWidth).toBe(600);
    expect(meta.storageHeight).toBe(400);
    expect(meta.orientation).toBe(1);
    expect(meta.hasAlpha).toBe(false);
    expect(meta.hasExif).toBe(false);
    expect(meta.bytes).toBeGreaterThan(0);
    expect(meta.absPath).toBe(file);
  });

  it('读取 png', async () => {
    const file = path.join(scratch, 'plain.png');
    await writeTestImage(file, { width: 100, height: 50, format: 'png' });

    const meta = await readImageMeta(file);
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(100);
    expect(meta.height).toBe(50);
    expect(meta.space).toBe('srgb');
  });

  it('EXIF 方向 6 交换显示宽高，存储宽高保持不变', async () => {
    const file = path.join(scratch, 'rotated.jpg');
    await writeTestImage(file, { width: 100, height: 60, orientation: 6 });

    const meta = await readImageMeta(file);
    expect(meta.orientation).toBe(6);
    expect(meta.storageWidth).toBe(100);
    expect(meta.storageHeight).toBe(60);
    expect(meta.width).toBe(60);
    expect(meta.height).toBe(100);
    expect(meta.hasExif).toBe(true);
  });

  it('文件不存在 → MEDIA_MISSING_FILE', async () => {
    await expectMediaError(
      readImageMeta(path.join(scratch, 'nope.jpg')),
      MEDIA_ERROR_CODES.missingFile,
    );
  });

  it('不是图片 → MEDIA_UNSUPPORTED_FORMAT', async () => {
    const file = path.join(scratch, 'not-an-image.txt');
    await writeFile(file, '这不是图片', 'utf8');
    await expectMediaError(readImageMeta(file), MEDIA_ERROR_CODES.unsupportedFormat);
  });

  it('截断的 png → MEDIA_DECODE_FAILED', async () => {
    const file = path.join(scratch, 'truncated.png');
    await writeFile(file, Buffer.from('\x89PNG\r\n\x1a\nbroken', 'binary'));
    await expectMediaError(readImageMeta(file), MEDIA_ERROR_CODES.decodeFailed);
  });

  it('目录不是输入文件 → MEDIA_INVALID_INPUT', async () => {
    await expectMediaError(readImageMeta(scratch), MEDIA_ERROR_CODES.invalidInput);
  });

  it('0 字节空文件统一映射 MEDIA_DECODE_FAILED（P3-07）', async () => {
    const emptyFile = path.join(scratch, 'empty.jpg');
    await writeFile(emptyFile, Buffer.alloc(0));
    await expectMediaError(readImageMeta(emptyFile), MEDIA_ERROR_CODES.decodeFailed);
    await expectMediaError(
      readImageMeta(emptyFile, { sourceBuffer: Buffer.alloc(0) }),
      MEDIA_ERROR_CODES.decodeFailed,
    );
  });

  it('拦截超过 128 MP 的解压炸弹 PNG 与超过 512 MiB 的超大原图（V-15）', async () => {
    // 构造 IHDR 声明 15000x10000 (150 MP > 128 MP) 的合法 PNG 头（带正确 CRC32），零大内存开销。
    const basePng = await sharp({
      create: { width: 2, height: 2, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .png()
      .toBuffer();
    const bombPng = Buffer.from(basePng);
    bombPng.writeUInt32BE(15_000, 16);
    bombPng.writeUInt32BE(10_000, 20);
    // 重算 IHDR chunk (type + 13-byte data = bytes 12..29) 的标准 IEEE CRC32
    let crc = 0xffff_ffff;
    for (let i = 12; i < 29; i += 1) {
      crc ^= bombPng[i] ?? 0;
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb8_8320 : crc >>> 1;
      }
    }
    bombPng.writeUInt32BE((crc ^ 0xffff_ffff) >>> 0, 29);

    const bombPath = path.join(scratch, 'bomb-150mp.png');
    await writeFile(bombPath, bombPng);
    await expectMediaError(readImageMeta(bombPath), MEDIA_ERROR_CODES.decodeFailed);

    // 模拟 >512 MiB 缓冲边界而不实际分配 512 MiB 物理内存
    const fakeHuge = Buffer.alloc(16);
    Object.defineProperty(fakeHuge, 'byteLength', { value: 512 * 1024 * 1024 + 1 });
    await expectMediaError(
      readImageMeta(path.join(scratch, 'huge.raw'), { sourceBuffer: fakeHuge }),
      MEDIA_ERROR_CODES.decodeFailed,
    );
  });

  it('动图 WebP 拒绝入库（MEDIA_UNSUPPORTED_FORMAT），多页 TIFF 自动挑选最高分辨率页（P2-22）', async () => {
    const frame1 = Buffer.alloc(32 * 32 * 4);
    for (let i = 0; i < frame1.length; i += 4) {
      frame1[i] = 240;
      frame1[i + 3] = 255;
    }
    const frame2 = Buffer.alloc(32 * 32 * 4);
    for (let i = 0; i < frame2.length; i += 4) {
      frame2[i + 2] = 240;
      frame2[i + 3] = 255;
    }
    const animWebp = await (
      sharp as unknown as (
        input: Buffer,
        opts: Record<string, unknown>,
      ) => {
        webp(opts: Record<string, unknown>): { toBuffer(): Promise<Buffer> };
      }
    )(Buffer.concat([frame1, frame2]), {
      raw: { width: 32, height: 64, channels: 4, pageHeight: 32 },
    })
      .webp({ delay: [100, 100], loop: 0 })
      .toBuffer();
    const animPath = path.join(scratch, 'animated.webp');
    await writeFile(animPath, animWebp);
    await expectMediaError(readImageMeta(animPath), MEDIA_ERROR_CODES.unsupportedFormat);

    // 构造 2 页 TIFF：第 0 页 32x24 低清缩略图，第 1 页 120x80 主图
    const pages = [
      { w: 32, h: 24, rgb: [10, 20, 30] as const },
      { w: 120, h: 80, rgb: [210, 80, 40] as const },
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
    const multiPageTiffPath = path.join(scratch, 'multipage.tif');
    await writeFile(multiPageTiffPath, Buffer.concat(chunks));

    const tiffMeta = await readImageMeta(multiPageTiffPath);
    expect(tiffMeta.format).toBe('tiff');
    expect(tiffMeta.width).toBe(120);
    expect(tiffMeta.height).toBe(80);
  });
});
