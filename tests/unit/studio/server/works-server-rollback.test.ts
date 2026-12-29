/**
 * W-06 & W-48 原子回滚专项回归测试：
 * 验证 `createWork` 与 `batchCreateWorks` 在 `project.json` 或批内作品文件落盘失败时，
 * 通过 `unlinkWithRetry` 完整回滚本轮新建的 `content/works/<id>.md`，不留下孤儿作品也不误触发 `onFilesWritten`。
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ProjectIoModule from '../../../../packages/project-io/src/index.js';

const mocks = vi.hoisted(() => ({
  failNextWriteProjectV2: false,
  failWriteTextAtomicOnCall: 0,
  writeTextAtomicCalls: 0,
}));

vi.mock('../../../../packages/project-io/src/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectIoModule>();
  return {
    ...actual,
    writeProjectV2: vi.fn(async (...args: Parameters<typeof actual.writeProjectV2>) => {
      if (mocks.failNextWriteProjectV2) {
        mocks.failNextWriteProjectV2 = false;
        throw new Error('simulated-project-v2-write-failure');
      }
      return actual.writeProjectV2(...args);
    }),
    writeTextAtomic: vi.fn(async (...args: Parameters<typeof actual.writeTextAtomic>) => {
      mocks.writeTextAtomicCalls += 1;
      if (
        mocks.failWriteTextAtomicOnCall > 0 &&
        mocks.writeTextAtomicCalls === mocks.failWriteTextAtomicOnCall
      ) {
        mocks.failWriteTextAtomicOnCall = 0;
        throw new Error('simulated-work-md-write-failure');
      }
      return actual.writeTextAtomic(...args);
    }),
  };
});

import { writeProjectV2 } from '../../../../packages/project-io/src/index.js';
import { batchCreateWorks, createWork } from '../../../../apps/studio/src/server/content.js';
import type { ImportDeps } from '../../../../apps/studio/src/server/import.js';
import { FIXED_NOW, freshDir, makePng } from './helpers.js';

const A1 = '01JD8Q2W3X4Y5Z6A7B8C9DR101';
const A2 = '01JD8Q2W3X4Y5Z6A7B8C9DR102';
const W1 = '01JD8Q2W3X4Y5Z6A7B8C9DW901';
const W2 = '01JD8Q2W3X4Y5Z6A7B8C9DW902';
const HOME_ID = '01JD8Q2W3X4Y5Z6A7B8C9DP901';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function seedMinimalV2Project(root: string): Promise<void> {
  await mkdir(join(root, 'assets', 'originals'), { recursive: true });
  await mkdir(join(root, 'content', 'works'), { recursive: true });
  await mkdir(join(root, 'content', 'pages'), { recursive: true });

  const makeAsset = async (id: string, fill: number, title: string) => {
    const bytes = makePng(8, 8, fill);
    const hash = sha256(bytes);
    const rel = `assets/originals/${hash}.png`;
    await writeFile(join(root, rel), bytes);
    return {
      id,
      sha256: hash,
      bytes: bytes.length,
      mime: 'image/png',
      width: 8,
      height: 8,
      originalPath: rel,
      importedAt: '2026-12-01T00:00:00.000Z',
      title,
      text: {},
      exif: null,
      params: [],
    };
  };

  await writeFile(
    join(root, 'content', 'assets.json'),
    JSON.stringify(
      [await makeAsset(A1, 50, '回滚素材一'), await makeAsset(A2, 100, '回滚素材二')],
      null,
      2,
    ),
    'utf8',
  );
  await writeFile(join(root, 'content', 'collections.json'), '[]\n', 'utf8');
  await writeProjectV2(root, {
    schemaVersion: 2,
    site: {
      name: 'Rollback Test',
      author: 'Tester',
      sourceLocale: 'zh-CN',
      locales: ['zh-CN', 'en'],
      styleFamily: { id: 'legacy', version: '1.0.0', digest: '0'.repeat(64) },
      favicon: null,
      footer: { 'zh-CN': '', en: '' },
      basePath: '',
    },
    navigation: [],
    settings: { params: { enabled: true } },
    addresses: {
      'zh-CN': { [HOME_ID]: 'index' },
      en: { [HOME_ID]: 'index' },
    },
  });
}

function makeDeps(ids: readonly string[], written: string[]): ImportDeps {
  let index = 0;
  return {
    appVersion: '0.0.0-test',
    now: () => FIXED_NOW,
    newId: () => ids[index++] ?? W2,
    onFilesWritten: (paths) => {
      written.push(...paths);
    },
  };
}

describe('W-06 & W-48: createWork 与 batchCreateWorks 写失败原子回滚', () => {
  afterEach(() => {
    mocks.failNextWriteProjectV2 = false;
    mocks.failWriteTextAtomicOnCall = 0;
    mocks.writeTextAtomicCalls = 0;
  });

  it('createWork 在 project.json 写失败时回滚新建作品文件且不通知 onFilesWritten', async () => {
    const root = await freshDir('w06-create-work-rollback');
    await seedMinimalV2Project(root);
    const written: string[] = [];
    mocks.failNextWriteProjectV2 = true;

    const result = await createWork(root, { kind: 'single', assetId: A1 }, makeDeps([W1], written));
    expect(result).toMatchObject({ ok: false, errorKind: 'env' });
    expect(existsSync(join(root, 'content', 'works', `${W1}.md`))).toBe(false);
    expect(await readdir(join(root, 'content', 'works'))).toEqual([]);
    expect(written).toEqual([]);
  });

  it('batchCreateWorks 在第二篇作品写盘失败时回滚第一篇已落盘作品文件', async () => {
    const root = await freshDir('w48-batch-mid-rollback');
    await seedMinimalV2Project(root);
    const written: string[] = [];
    mocks.writeTextAtomicCalls = 0;
    mocks.failWriteTextAtomicOnCall = 2;

    const result = await batchCreateWorks(
      root,
      { mode: 'single', assetIds: [A1, A2] },
      makeDeps([W1, W2], written),
    );
    expect(result).toMatchObject({ ok: false, errorKind: 'env' });
    expect(existsSync(join(root, 'content', 'works', `${W1}.md`))).toBe(false);
    expect(existsSync(join(root, 'content', 'works', `${W2}.md`))).toBe(false);
    expect(await readdir(join(root, 'content', 'works'))).toEqual([]);
    expect(written).toEqual([]);
  });

  it('batchCreateWorks 在 project.json 写失败时回滚本批全部新建作品文件', async () => {
    const root = await freshDir('w48-batch-project-rollback');
    await seedMinimalV2Project(root);
    const written: string[] = [];
    mocks.failNextWriteProjectV2 = true;

    const result = await batchCreateWorks(
      root,
      { mode: 'single', assetIds: [A1, A2] },
      makeDeps([W1, W2], written),
    );
    expect(result).toMatchObject({ ok: false, errorKind: 'env' });
    expect(existsSync(join(root, 'content', 'works', `${W1}.md`))).toBe(false);
    expect(existsSync(join(root, 'content', 'works', `${W2}.md`))).toBe(false);
    expect(await readdir(join(root, 'content', 'works'))).toEqual([]);
    expect(written).toEqual([]);
  });
});
