import { describe, expect, it } from 'vitest';
import { AssetSchema } from '../../../packages/core-schema/src/asset.js';
import { assetFixture } from './fixtures.js';

// U- 用例：覆盖 docs/specs/data-model.md §4 的字段形状与边界，不断言文案。
describe('AssetSchema', () => {
  it('接受最小合法样例', () => {
    expect(AssetSchema.safeParse(assetFixture).success).toBe(true);
  });

  it('mime 接受 data-model.md §4 与 §13 列出的全部 13 种图片及相机 RAW 格式', () => {
    for (const mime of [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/tiff',
      'image/heic',
      'image/x-adobe-dng',
      'image/x-canon-cr2',
      'image/x-canon-cr3',
      'image/x-nikon-nef',
      'image/x-sony-arw',
      'image/x-fuji-raf',
      'image/x-olympus-orf',
      'image/x-panasonic-rw2',
    ]) {
      expect(AssetSchema.safeParse({ ...assetFixture, mime }).success).toBe(true);
    }
    expect(AssetSchema.safeParse({ ...assetFixture, mime: 'image/gif' }).success).toBe(false);
    expect(AssetSchema.safeParse({ ...assetFixture, mime: 'image/avif' }).success).toBe(false);
  });

  it('bytes / width / height 必须是正整数', () => {
    expect(AssetSchema.safeParse({ ...assetFixture, bytes: 0 }).success).toBe(false);
    expect(AssetSchema.safeParse({ ...assetFixture, bytes: 1.5 }).success).toBe(false);
    expect(AssetSchema.safeParse({ ...assetFixture, width: -1 }).success).toBe(false);
    expect(AssetSchema.safeParse({ ...assetFixture, height: 0 }).success).toBe(false);
  });

  it('id 与 sha256 受基础类型约束', () => {
    expect(AssetSchema.safeParse({ ...assetFixture, id: 'not-a-ulid' }).success).toBe(false);
    expect(AssetSchema.safeParse({ ...assetFixture, sha256: 'A'.repeat(64) }).success).toBe(false);
    expect(AssetSchema.safeParse({ ...assetFixture, sha256: 'a'.repeat(63) }).success).toBe(false);
  });

  it('title 只做契约里的 200 字符上限，20 显示字符由校验器 I-03 负责', () => {
    expect(AssetSchema.safeParse({ ...assetFixture, title: 'a'.repeat(200) }).success).toBe(true);
    expect(AssetSchema.safeParse({ ...assetFixture, title: 'a'.repeat(201) }).success).toBe(false);
    // 21 个显示字符在 schema 层仍然通过：I-03 不是 schema 保证（data-model.md §7）
    expect(AssetSchema.safeParse({ ...assetFixture, title: 'a'.repeat(21) }).success).toBe(true);
  });

  it('exif 允许 null，但存在时 readOk 必填', () => {
    expect(AssetSchema.safeParse({ ...assetFixture, exif: null }).success).toBe(true);

    const exif = assetFixture.exif;
    if (exif === null) throw new Error('fixture shape changed');
    const { readOk: _readOk, ...exifWithoutReadOk } = exif;
    expect(AssetSchema.safeParse({ ...assetFixture, exif: exifWithoutReadOk }).success).toBe(false);
  });

  it('text 按语言存，缺语言键合法（渲染层回退 sourceLocale）', () => {
    expect(AssetSchema.safeParse({ ...assetFixture, text: {} }).success).toBe(true);
    expect(AssetSchema.safeParse({ ...assetFixture, text: { zh: '海边' } }).success).toBe(true);
    expect(AssetSchema.safeParse({ ...assetFixture, text: { 'zh-cn': '海边' } }).success).toBe(
      false,
    );
  });

  it('importedAt 只接受带 Z 的 ISO 时间', () => {
    expect(
      AssetSchema.safeParse({ ...assetFixture, importedAt: '2026-10-18T10:00:00+08:00' }).success,
    ).toBe(false);
    expect(
      AssetSchema.safeParse({ ...assetFixture, importedAt: '2026-10-18 10:00:00' }).success,
    ).toBe(false);
  });

  it('exif.capturedAt 同时接受 UTC Z 与 RFC 3339 时区偏移（P2-19）', () => {
    const baseExif = assetFixture.exif;
    if (baseExif === null) throw new Error('fixture shape changed');

    for (const capturedAt of [
      null,
      '2026-10-18T09:00:00Z',
      '2026-10-18T09:00:00.250Z',
      '2026-10-18T17:00:00+08:00',
      '2026-10-18T05:00:00-04:00',
      '2026-10-18T17:00:00.500+08:00',
      '2026-10-18T14:30:00+05:30',
    ]) {
      expect(
        AssetSchema.safeParse({ ...assetFixture, exif: { ...baseExif, capturedAt } }).success,
      ).toBe(true);
    }

    for (const invalidCapturedAt of [
      '2026-10-18T09:00:00',
      '2026-10-18 09:00:00+08:00',
      '2026/10/18 09:00:00',
      'not-a-timestamp',
    ]) {
      expect(
        AssetSchema.safeParse({
          ...assetFixture,
          exif: { ...baseExif, capturedAt: invalidCapturedAt },
        }).success,
      ).toBe(false);
    }
  });

  it('originalPath 仅接受安全 POSIX 相对路径并拒绝越界、盘符、反斜杠与控制字符（V-01）', () => {
    for (const validPath of [
      'assets/originals/01ARZ3NDEKTSV4RRFFQ69G5FAV.jpg',
      'assets/originals/2026/01/海边 (1).heic',
      'assets/originals/foo..bar.cr3',
      'assets/originals/..hidden.jpg',
      'photos/2026/shot.png',
    ]) {
      expect(AssetSchema.safeParse({ ...assetFixture, originalPath: validPath }).success).toBe(
        true,
      );
    }

    for (const unsafePath of [
      '',
      '   ',
      'assets/originals/a\0b.jpg',
      'assets/originals/a\nb.jpg',
      'assets/originals/a\rb.jpg',
      'assets/originals/a\tb.jpg',
      'assets/originals/a\x7fb.jpg',
      'assets\\originals\\a.jpg',
      '/etc/passwd',
      '/assets/originals/a.jpg',
      'assets/originals/',
      'assets//originals/a.jpg',
      'C:/windows/system32/cmd.exe',
      'D:photo.jpg',
      'c:/a.jpg',
      '../secrets.txt',
      'assets/originals/../../secrets.txt',
      'assets/originals/..',
      './assets/originals/a.jpg',
      'assets/./a.jpg',
    ]) {
      expect(AssetSchema.safeParse({ ...assetFixture, originalPath: unsafePath }).success).toBe(
        false,
      );
    }
  });
});
