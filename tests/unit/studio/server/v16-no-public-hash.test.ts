/**
 * V-16 运行时回归测试：验证 Studio 服务端的 `readAssetImage`（启用水印时）与
 * `completePublicVariants` 在调用 `loadContentTolerant` 时不会扫描或哈希
 * `assets/public/**` 下与当前资产无关的文件。
 */

import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as MediaModule from '../../../../packages/media/src/index.js';

const sha256FileSpy = vi.fn<(...args: [string]) => Promise<string>>();

vi.mock('@psb/media', async (importOriginal) => {
  const actual = await importOriginal<typeof MediaModule>();
  sha256FileSpy.mockImplementation((filePath: string) => actual.sha256File(filePath));
  return {
    ...actual,
    sha256File: sha256FileSpy,
  };
});

import { writeAssetsIndex, writeProjectV2 } from '../../../../packages/project-io/src/index.js';
import { completePublicVariants } from '../../../../apps/studio/src/server/import.js';
import { readAssetImage } from '../../../../apps/studio/src/server/media.js';
import { createV2Site } from '../../skill-cli/helpers.js';
import { FIXED_NOW, makePng } from './helpers.js';

describe('V-16 运行时无全量 public 哈希回归', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    sha256FileSpy.mockClear();
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) {
        await fn();
      }
    }
  });

  it('readAssetImage（启用文字水印）与 completePublicVariants 绝不哈希无关 assets/public 文件', async () => {
    const root = await createV2Site('v16-runtime-no-public-hash');
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const png = makePng(64, 48, 90);
    const sha = createHash('sha256').update(png).digest('hex');
    const relPath = `assets/originals/${sha}.png`;
    await mkdir(join(root, 'assets', 'originals'), { recursive: true });
    await writeFile(join(root, ...relPath.split('/')), png);

    // 放入一个无关的 assets/public/<otherSha>/480.webp：若遗漏 includeAssetBytes: false，
    // collectPublicSourceFiles 会对此路径调用 sha256File。
    const unrelatedSha = 'b'.repeat(64);
    const unrelatedDir = join(root, 'assets', 'public', unrelatedSha);
    await mkdir(unrelatedDir, { recursive: true });
    await writeFile(join(unrelatedDir, '480.webp'), Buffer.from('unrelated-public-variant'));

    await writeProjectV2(root, {
      schemaVersion: 2,
      site: {
        name: 'V16 Runtime',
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
            mode: 'text',
            text: '© Test',
            position: 'bottom-right',
            opacity: 0.5,
            scale: 0.2,
            margin: 0.04,
          },
        },
      },
      navigation: [],
      addresses: { 'zh-CN': {} },
    });

    const assetId = '01JD8Q2W3X4Y5Z6A7B8C9DV160';
    await writeAssetsIndex(root, [
      {
        id: assetId,
        sha256: sha,
        bytes: png.byteLength,
        mime: 'image/png',
        width: 64,
        height: 48,
        originalPath: relPath,
        importedAt: FIXED_NOW.toISOString(),
        title: '测试图',
        text: {},
        exif: null,
        params: [],
      },
    ]);

    sha256FileSpy.mockClear();

    const completed = await completePublicVariants(root, [
      { assetId, sha256: sha, originalPath: relPath, workId: null },
    ]);
    expect(completed).toEqual({ completed: 1, failed: 0 });

    const imgRes = await readAssetImage(root, assetId, 480);
    expect(imgRes.ok).toBe(true);

    const hashedPaths = sha256FileSpy.mock.calls.map(([p]) => p.replace(/\\/gu, '/'));
    expect(hashedPaths.some((p) => p.includes(unrelatedSha))).toBe(false);
    expect(hashedPaths.some((p) => p.includes('/assets/public/'))).toBe(false);
  });
});
