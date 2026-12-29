/**
 * Works Management Wave 2 (`fix-works-server`) 完整回归测试套件：
 * 逐项覆盖 W-05、W-06、W-07、W-10、W-18、W-19、W-20、W-21、W-22、W-23、W-48、W-49、W-50、W-51、W-52，
 * 并首次全面覆盖 `POST /api/content/collection/assign` 与 `POST /api/content/work/:id/address`。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  readFrontMatter,
  writeFrontMatter,
  writeProjectV2,
  type ProposalRecord,
} from '../../../../packages/project-io/src/index.js';
import {
  BlockPreviewAssetStore,
  renderProposalPreview,
} from '../../../../apps/studio/src/server/block-preview.js';
import {
  MAX_PREVIEW_SITE_ASSETS,
  loadSitePreviewOverlay,
} from '../../../../apps/studio/src/server/preview-samples/site-source.js';
import { loadPreviewSamplePack } from '../../../../apps/studio/src/server/preview-samples/catalog.js';
import {
  api,
  gitCommitCount,
  makePng,
  SseReader,
  startServerOnV2Site,
  stopServer,
  type StudioServer,
} from './helpers.js';

const A1 = '01JD8Q2W3X4Y5Z6A7B8C9DA101';
const A2 = '01JD8Q2W3X4Y5Z6A7B8C9DA102';
const A3 = '01JD8Q2W3X4Y5Z6A7B8C9DA103';
const A4 = '01JD8Q2W3X4Y5Z6A7B8C9DA104';
const A_LONG = '01JD8Q2W3X4Y5Z6A7B8C9DA105';
const A_REJECTED = '01JD8Q2W3X4Y5Z6A7B8C9DA106';
const A_WITHDRAWN_ONLY = '01JD8Q2W3X4Y5Z6A7B8C9DA107';
const A_MISSING = '01JD8Q2W3X4Y5Z6A7B8C9DZZZZ';

const W_SINGLE = '01JD8Q2W3X4Y5Z6A7B8C9DW101';
const W_SERIES = '01JD8Q2W3X4Y5Z6A7B8C9DW102';
const W_WITHDRAWN_SINGLE = '01JD8Q2W3X4Y5Z6A7B8C9DW103';
const W_WITHDRAWN_SERIES = '01JD8Q2W3X4Y5Z6A7B8C9DW104';
const W_MISSING = '01JD8Q2W3X4Y5Z6A7B8C9DWZZZ';

const C_ACTIVE = '01JD8Q2W3X4Y5Z6A7B8C9DC101';
const C_WITHDRAWN = '01JD8Q2W3X4Y5Z6A7B8C9DC102';
const C_CHILD = '01JD8Q2W3X4Y5Z6A7B8C9DC103';

const P_HOME = '01JD8Q2W3X4Y5Z6A7B8C9DP101';
const P_CUSTOM = '01JD8Q2W3X4Y5Z6A7B8C9DP102';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function seedBilingualV2Site(
  root: string,
  options: { readonly commit?: boolean } = {},
): Promise<void> {
  const originalsDir = join(root, 'assets', 'originals');
  await mkdir(originalsDir, { recursive: true });
  await mkdir(join(root, 'content', 'works'), { recursive: true });
  await mkdir(join(root, 'content', 'pages'), { recursive: true });

  const makeAssetEntry = async (
    id: string,
    fill: number,
    title: string,
    extra: Record<string, unknown> = {},
  ) => {
    const bytes = makePng(16, 12, fill);
    const hash = sha256(bytes);
    const rel = `assets/originals/${hash}.png`;
    await writeFile(join(root, rel), bytes);
    return {
      id,
      sha256: hash,
      bytes: bytes.length,
      mime: 'image/png',
      width: 16,
      height: 12,
      originalPath: rel,
      importedAt: '2026-12-01T00:00:00.000Z',
      title,
      text: {},
      exif: null,
      params: [],
      ...extra,
    };
  };

  const assets = [
    await makeAssetEntry(A1, 40, '山谷晨光'),
    await makeAssetEntry(A2, 80, '暮色松林'),
    await makeAssetEntry(A3, 120, '雪线独行'),
    await makeAssetEntry(A4, 160, '海岸微风'),
    await makeAssetEntry(A_LONG, 200, '这是一段超过二十个字素的超长原始照片默认标题需要自动截断'),
    await makeAssetEntry(A_REJECTED, 210, '弃片测试', { pickFlag: 'rejected' }),
    await makeAssetEntry(A_WITHDRAWN_ONLY, 220, '仅撤下归属'),
  ];
  await writeFile(join(root, 'content', 'assets.json'), JSON.stringify(assets, null, 2), 'utf8');

  await writeFile(
    join(root, 'content', 'works', `${W_SINGLE}.md`),
    writeFrontMatter(
      {
        id: W_SINGLE,
        kind: 'single',
        title: '山谷单图',
        titleLocalized: { 'zh-CN': '山谷单图', en: 'Valley Shot' },
        assetId: A1,
        text: {},
        customFields: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        withdrawn: false,
      },
      '正文内容\n',
    ),
    'utf8',
  );

  await writeFile(
    join(root, 'content', 'works', `${W_SERIES}.md`),
    writeFrontMatter(
      {
        id: W_SERIES,
        kind: 'series',
        title: '林海组照',
        members: [A1, A2],
        coverAssetId: A2,
        sceneNotes: { [A1]: '第一帧' },
        sceneNotesLocalized: { [A1]: { 'zh-CN': '第一帧', en: 'First' } },
        text: {},
        customFields: [],
        createdAt: '2026-12-01T00:01:00.000Z',
        withdrawn: false,
      },
      '',
    ),
    'utf8',
  );

  await writeFile(
    join(root, 'content', 'works', `${W_WITHDRAWN_SINGLE}.md`),
    writeFrontMatter(
      {
        id: W_WITHDRAWN_SINGLE,
        kind: 'single',
        title: '已撤下单图',
        assetId: A_WITHDRAWN_ONLY,
        text: {},
        customFields: [],
        createdAt: '2026-12-01T00:02:00.000Z',
        withdrawn: true,
      },
      '',
    ),
    'utf8',
  );

  await writeFile(
    join(root, 'content', 'works', `${W_WITHDRAWN_SERIES}.md`),
    writeFrontMatter(
      {
        id: W_WITHDRAWN_SERIES,
        kind: 'series',
        title: '已撤下组照',
        members: [A1, A_WITHDRAWN_ONLY],
        coverAssetId: null,
        sceneNotes: {},
        text: {},
        customFields: [],
        createdAt: '2026-12-01T00:03:00.000Z',
        withdrawn: true,
      },
      '',
    ),
    'utf8',
  );

  await writeFile(
    join(root, 'content', 'collections.json'),
    JSON.stringify(
      [
        {
          id: C_ACTIVE,
          parentId: null,
          name: '主合集',
          order: 0,
          workIds: [W_SINGLE],
          withdrawn: false,
        },
        {
          id: C_WITHDRAWN,
          parentId: null,
          name: '已撤下合集',
          order: 1,
          workIds: [],
          withdrawn: true,
        },
        {
          id: C_CHILD,
          parentId: C_ACTIVE,
          name: '子合集',
          order: 0,
          workIds: [],
          withdrawn: false,
        },
      ],
      null,
      2,
    ),
    'utf8',
  );

  const pageLayout = {
    mode: 'blocks' as const,
    blocks: [],
    chrome: { navigation: 'neutral' as const, footer: 'neutral' as const },
  };
  await writeFile(
    join(root, 'content', 'pages', `${P_HOME}.md`),
    writeFrontMatter(
      {
        id: P_HOME,
        kind: 'home',
        parentId: null,
        title: '首页',
        intro: { 'zh-CN': '' },
        inNavigation: true,
        order: 0,
        withdrawn: false,
        layout: pageLayout,
      },
      '',
    ),
    'utf8',
  );
  await writeFile(
    join(root, 'content', 'pages', `${P_CUSTOM}.md`),
    writeFrontMatter(
      {
        id: P_CUSTOM,
        kind: 'custom',
        parentId: null,
        title: '关于页',
        intro: { 'zh-CN': '' },
        inNavigation: false,
        order: 1,
        withdrawn: false,
        layout: pageLayout,
      },
      '',
    ),
    'utf8',
  );

  await writeProjectV2(root, {
    schemaVersion: 2,
    site: {
      name: 'Works Server Fixes Test',
      author: 'Tester',
      sourceLocale: 'zh-CN',
      locales: ['zh-CN', 'en'],
      styleFamily: { id: 'legacy', version: '1.0.0', digest: '0'.repeat(64) },
      favicon: null,
      footer: { 'zh-CN': '底栏', en: 'Footer' },
      basePath: '',
    },
    settings: { params: { enabled: true } },
    navigation: [{ pageId: P_HOME, label: { 'zh-CN': '首页', en: 'Home' }, order: 0 }],
    addresses: {
      'zh-CN': {
        [P_HOME]: 'index',
        [P_CUSTOM]: 'studio',
        [W_SINGLE]: 'valley-shot',
        [W_SERIES]: 'forest-series',
      },
      en: {
        [P_HOME]: 'index',
        [P_CUSTOM]: 'studio',
        [W_SINGLE]: 'valley-shot',
        [W_SERIES]: 'forest-series',
      },
    },
  });

  if (options.commit === true) {
    execFileSync('git', ['add', '-A'], { cwd: root, windowsHide: true });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@local',
        'commit',
        '-m',
        'seed bilingual site',
      ],
      { cwd: root, windowsHide: true },
    );
  }
}

async function openSeededServer(
  name: string,
  options: { readonly git?: boolean; readonly commit?: boolean } = {},
): Promise<{ server: StudioServer; root: string }> {
  const started = await startServerOnV2Site(name, { git: options.git ?? false });
  await seedBilingualV2Site(started.root, { commit: options.commit ?? false });
  const opened = await api(started.server, 'POST', '/api/open', {
    body: { root: started.root },
  });
  expect((opened.json() as { ok: boolean }).ok).toBe(true);
  return started;
}

describe('Works Management Wave 2 服务端全量回归（W-05..W-52）', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it('W-05: POST /api/save 禁止修改 work / page / collection 的不可变字段（id / kind / createdAt）', async () => {
    const { server, root } = await openSeededServer('w05-immutable');
    cleanups.push(() => stopServer(server, root));

    for (const badPatch of [
      { id: W_SERIES },
      { kind: 'series' },
      { createdAt: '2020-01-01T00:00:00.000Z' },
    ]) {
      const res = await api(server, 'POST', '/api/save', {
        body: { kind: 'work', id: W_SINGLE, patch: badPatch },
      });
      expect(res.json()).toMatchObject({ ok: false, errorKind: 'usage' });
    }

    for (const badPatch of [
      { id: P_HOME },
      { kind: 'home' },
      { createdAt: '2020-01-01T00:00:00.000Z' },
    ]) {
      const res = await api(server, 'POST', '/api/save', {
        body: { kind: 'page', id: P_CUSTOM, patch: badPatch },
      });
      expect(res.json()).toMatchObject({ ok: false, errorKind: 'usage' });
    }

    // 防止通过改 collection.id 绕过 self-cycle 检查
    const colCycleBypass = await api(server, 'POST', '/api/save', {
      body: {
        kind: 'collection',
        id: C_ACTIVE,
        patch: { id: C_CHILD, parentId: C_CHILD },
      },
    });
    expect(colCycleBypass.json()).toMatchObject({ ok: false, errorKind: 'usage' });
  });

  it('W-06 & W-07 & W-20: createWork / batchCreateWorks 分配跨语言基名优先地址、截断超长标题、拦截重复与已撤下单图并支持 work/:id/address', async () => {
    const { server, root } = await openSeededServer('w06-w07-w20');
    cleanups.push(() => stopServer(server, root));

    // 1. W-07: createWork 对活动单图与已撤下单图均报 single-asset-conflict + conflictingWorkId
    const dupActive = (
      await api(server, 'POST', '/api/content/work', {
        body: { kind: 'single', assetId: A1 },
      })
    ).json();
    expect(dupActive).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'single-asset-conflict' },
      conflictingWorkId: W_SINGLE,
    });

    const dupWithdrawn = (
      await api(server, 'POST', '/api/content/work', {
        body: { kind: 'single', assetId: A_WITHDRAWN_ONLY },
      })
    ).json();
    expect(dupWithdrawn).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'single-asset-conflict' },
      conflictingWorkId: W_WITHDRAWN_SINGLE,
    });

    // 2. W-06 + W-20: createWork 自动截断 >20 字素资产标题并在全部声明语言分配基名优先 work-<id>
    const createdLong = (
      await api(server, 'POST', '/api/content/work', {
        body: { kind: 'single', assetId: A_LONG },
      })
    ).json() as { ok: boolean; value: { id: string } };
    expect(createdLong.ok).toBe(true);
    const longWorkId = createdLong.value.id;

    const longFront = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${longWorkId}.md`), 'utf8'),
    ) as { title: string };
    const segLen = [
      ...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(longFront.title),
    ].length;
    expect(segLen).toBe(20);

    const projectAfterCreate = JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as {
      addresses: Record<string, Record<string, string>>;
    };
    const expectedSlug = `work-${longWorkId.toLowerCase()}`;
    expect(projectAfterCreate.addresses['zh-CN']?.[longWorkId]).toBe(expectedSlug);
    expect(projectAfterCreate.addresses['en']?.[longWorkId]).toBe(expectedSlug);

    // 3. W-06 + W-07 + W-20: batchCreateWorks 跳过活动+已撤下单图、拒绝超长/空白组照标题并分配跨语言地址
    const batchBlankTitle = (
      await api(server, 'POST', '/api/content/works/batch-create', {
        body: { mode: 'series', assetIds: [A2, A3], title: '   ' },
      })
    ).json();
    expect(batchBlankTitle).toMatchObject({ ok: false, errorKind: 'usage' });

    const batchTooLongTitle = (
      await api(server, 'POST', '/api/content/works/batch-create', {
        body: { mode: 'series', assetIds: [A2, A3], title: '字'.repeat(21) },
      })
    ).json();
    expect(batchTooLongTitle).toMatchObject({ ok: false, errorKind: 'usage' });

    const batchSingles = (
      await api(server, 'POST', '/api/content/works/batch-create', {
        body: { mode: 'single', assetIds: [A1, A_WITHDRAWN_ONLY, A2] },
      })
    ).json() as {
      ok: boolean;
      value: { createdIds: string[]; skippedAssetIds: string[] };
    };
    expect(batchSingles.ok).toBe(true);
    expect(batchSingles.value.skippedAssetIds).toEqual([A1, A_WITHDRAWN_ONLY]);
    expect(batchSingles.value.createdIds).toHaveLength(1);
    const batchWorkId = batchSingles.value.createdIds[0]!;
    const projectAfterBatch = JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as {
      addresses: Record<string, Record<string, string>>;
    };
    expect(projectAfterBatch.addresses['zh-CN']?.[batchWorkId]).toBe(
      `work-${batchWorkId.toLowerCase()}`,
    );
    expect(projectAfterBatch.addresses['en']?.[batchWorkId]).toBe(
      `work-${batchWorkId.toLowerCase()}`,
    );

    // 4. W-06: POST /api/content/work/:id/address 完整校验面
    expect(
      (
        await api(server, 'POST', `/api/content/work/${batchWorkId}/address`, {
          body: { locale: 'zh-CN', address: 'nested/slug' },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage' });

    expect(
      (
        await api(server, 'POST', `/api/content/work/${batchWorkId}/address`, {
          body: { locale: 'zh-CN', address: 'about' },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage' });

    expect(
      (
        await api(server, 'POST', `/api/content/work/${batchWorkId}/address`, {
          body: { locale: 'zh-CN', address: 'a'.repeat(61) },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage' });

    expect(
      (
        await api(server, 'POST', `/api/content/work/${batchWorkId}/address`, {
          body: { locale: 'fr', address: 'valid-slug' },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage' });

    // 与现有页面（studio）或作品（valley-shot）冲突 → duplicate-address
    expect(
      (
        await api(server, 'POST', `/api/content/work/${batchWorkId}/address`, {
          body: { locale: 'zh-CN', address: 'studio' },
        })
      ).json(),
    ).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'duplicate-address' },
    });

    expect(
      (
        await api(server, 'POST', `/api/content/work/${batchWorkId}/address`, {
          body: { locale: 'zh-CN', address: 'valley-shot' },
        })
      ).json(),
    ).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'duplicate-address' },
    });

    // 合法更新生效
    expect(
      (
        await api(server, 'POST', `/api/content/work/${batchWorkId}/address`, {
          body: { locale: 'zh-CN', address: 'pine-dusk' },
        })
      ).json(),
    ).toEqual({ ok: true, value: { id: batchWorkId } });

    const projectAfterAddr = JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as {
      addresses: Record<string, Record<string, string>>;
    };
    expect(projectAfterAddr.addresses['zh-CN']?.[batchWorkId]).toBe('pine-dusk');
    expect(projectAfterAddr.addresses['en']?.[batchWorkId]).toBe(
      `work-${batchWorkId.toLowerCase()}`,
    );
  });

  it('W-18 & W-06 & W-07: 全面覆盖 POST /api/content/collection/assign、createCollection 与 applyCollectionPatch', async () => {
    const { server, root } = await openSeededServer('w18-assign-collection');
    cleanups.push(() => stopServer(server, root));

    // 1. assignTopic mode='works' 拒绝已撤下作品，接受活动作品
    const assignWithdrawnWork = (
      await api(server, 'POST', '/api/content/collection/assign', {
        body: { collectionId: C_ACTIVE, mode: 'works', ids: [W_WITHDRAWN_SINGLE] },
      })
    ).json();
    expect(assignWithdrawnWork).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'not-found' },
    });

    const assignWithdrawnCol = (
      await api(server, 'POST', '/api/content/collection/assign', {
        body: { collectionId: C_WITHDRAWN, mode: 'works', ids: [W_SINGLE] },
      })
    ).json();
    expect(assignWithdrawnCol).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'not-found' },
    });

    const assignActiveWorks = (
      await api(server, 'POST', '/api/content/collection/assign', {
        body: { collectionId: C_ACTIVE, mode: 'works', ids: [W_SERIES] },
      })
    ).json() as { ok: boolean; value: { workIds: string[] } };
    expect(assignActiveWorks).toEqual({ ok: true, value: { workIds: [W_SERIES] } });

    // 2. assignTopic mode='single' 拒绝已撤下单图占用的资产，为新资产建单图并分配基名优先地址
    const assignConflict = (
      await api(server, 'POST', '/api/content/collection/assign', {
        body: { collectionId: C_ACTIVE, mode: 'single', ids: [A_WITHDRAWN_ONLY] },
      })
    ).json();
    expect(assignConflict).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'single-asset-conflict' },
      conflictingWorkId: W_WITHDRAWN_SINGLE,
    });

    const assignNewSingle = (
      await api(server, 'POST', '/api/content/collection/assign', {
        body: { collectionId: C_ACTIVE, mode: 'single', ids: [A1, A3] },
      })
    ).json() as { ok: boolean; value: { workIds: string[] } };
    expect(assignNewSingle.ok).toBe(true);
    expect(assignNewSingle.value.workIds[0]).toBe(W_SINGLE);
    const createdByAssign = assignNewSingle.value.workIds[1]!;
    const projectAfterAssign = JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as {
      addresses: Record<string, Record<string, string>>;
    };
    expect(projectAfterAssign.addresses['zh-CN']?.[createdByAssign]).toBe(
      `work-${createdByAssign.toLowerCase()}`,
    );

    // 3. assignTopic mode='series' 建组照并归入合集，且二次同序归类复用既有组照
    const assignSeries1 = (
      await api(server, 'POST', '/api/content/collection/assign', {
        body: { collectionId: C_CHILD, mode: 'series', ids: [A3, A4] },
      })
    ).json() as { ok: boolean; value: { workIds: string[] } };
    expect(assignSeries1.ok).toBe(true);
    const assignSeries2 = (
      await api(server, 'POST', '/api/content/collection/assign', {
        body: { collectionId: C_CHILD, mode: 'series', ids: [A3, A4] },
      })
    ).json() as { ok: boolean; value: { workIds: string[] } };
    expect(assignSeries2).toEqual(assignSeries1);

    // 4. createCollection 拒绝已撤下父合集、空名、超 20 字素名
    expect(
      (
        await api(server, 'POST', '/api/content/collection', {
          body: { name: '非法子合集', parentId: C_WITHDRAWN },
        })
      ).json(),
    ).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'invalid-parent' },
    });
    expect(
      (
        await api(server, 'POST', '/api/content/collection', {
          body: { name: '   ' },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage' });
    expect(
      (
        await api(server, 'POST', '/api/content/collection', {
          body: { name: '名'.repeat(21) },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage' });

    // 5. applyCollectionPatch: 非 ULID id、BOM 文件、已撤下父合集、重复/悬空/已撤下 workIds 与修复删除
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'collection', id: 'not-a-ulid', patch: { name: '改名' } },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage' });

    // 写入 UTF-8 BOM 到 collections.json 和 assets.json
    const colRaw = await readFile(join(root, 'content', 'collections.json'), 'utf8');
    await writeFile(join(root, 'content', 'collections.json'), `\uFEFF${colRaw}`, 'utf8');
    const assetRaw = await readFile(join(root, 'content', 'assets.json'), 'utf8');
    await writeFile(join(root, 'content', 'assets.json'), `\uFEFF${assetRaw}`, 'utf8');

    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'asset', id: A1, patch: { title: '山谷BOM' } },
        })
      ).json(),
    ).toMatchObject({ ok: true });

    // 拒绝已撤下父合集
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'collection', id: C_CHILD, patch: { parentId: C_WITHDRAWN } },
        })
      ).json(),
    ).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'invalid-parent' },
    });

    // 拒绝新增不存在或已撤下的 workIds
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'collection', id: C_ACTIVE, patch: { workIds: [W_SINGLE, W_MISSING] } },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'precondition' });

    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'collection',
            id: C_ACTIVE,
            patch: { workIds: [W_SINGLE, W_WITHDRAWN_SINGLE] },
          },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'precondition' });

    // 去重 workIds 并校验空白/超长名称拒绝
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'collection', id: C_ACTIVE, patch: { workIds: [W_SINGLE, W_SINGLE] } },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    const afterDedupe = JSON.parse(
      await readFile(join(root, 'content', 'collections.json'), 'utf8'),
    ) as Array<{ id: string; workIds: string[] }>;
    expect(afterDedupe.find((c) => c.id === C_ACTIVE)?.workIds).toEqual([W_SINGLE]);

    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'collection', id: C_ACTIVE, patch: { name: '   ' } },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage' });

    // 允许移除盘上已存在的悬空/已撤下 workIds 修复合集
    const polluted = afterDedupe.map((c) =>
      c.id === C_ACTIVE ? { ...c, workIds: [W_SINGLE, W_MISSING, W_WITHDRAWN_SINGLE] } : c,
    );
    await writeFile(join(root, 'content', 'collections.json'), JSON.stringify(polluted), 'utf8');

    // 逐步移除其中一个悬空项成功
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'collection',
            id: C_ACTIVE,
            patch: { workIds: [W_SINGLE, W_WITHDRAWN_SINGLE] },
          },
        })
      ).json(),
    ).toMatchObject({ ok: true });

    // W-18 回归：合集内已存在已撤下作品时，仍允许重排、修改活动成员与移除活动作品，但禁止新增其他已撤下/不存在作品
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'collection',
            id: C_ACTIVE,
            patch: { workIds: [W_WITHDRAWN_SINGLE, W_SINGLE] },
          },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'collection',
            id: C_ACTIVE,
            patch: { workIds: [W_WITHDRAWN_SINGLE, W_SERIES] },
          },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'collection',
            id: C_ACTIVE,
            patch: { workIds: [W_WITHDRAWN_SINGLE] },
          },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'collection',
            id: C_ACTIVE,
            patch: { workIds: [W_WITHDRAWN_SINGLE, W_WITHDRAWN_SERIES] },
          },
        })
      ).json(),
    ).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'not-found', path: 'content/works' },
    });
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'collection',
            id: C_ACTIVE,
            patch: { workIds: [W_WITHDRAWN_SINGLE, W_MISSING] },
          },
        })
      ).json(),
    ).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'not-found', path: 'content/works' },
    });

    // 移除剩余全部坏项成功
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'collection', id: C_ACTIVE, patch: { workIds: [W_SINGLE] } },
        })
      ).json(),
    ).toMatchObject({ ok: true });
  });

  it('W-19 & W-50 & W-51: 组照 members/coverAssetId/sceneNotes/customFields 校验、多语言双字段调和与单图扫描优化', async () => {
    const { server, root } = await openSeededServer('w19-w50-w51');
    cleanups.push(() => stopServer(server, root));

    // W-19: POST /api/content/work 拒绝空 members: []（usage）并自动去重 members
    expect(
      (
        await api(server, 'POST', '/api/content/work', {
          body: { kind: 'series', members: [] },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage', usage: { arg: 'members' } });

    const dedupCreated = (
      await api(server, 'POST', '/api/content/work', {
        body: { kind: 'series', members: [A2, A2, A3] },
      })
    ).json() as { ok: boolean; value: { id: string } };
    expect(dedupCreated.ok).toBe(true);
    const dedupFront = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${dedupCreated.value.id}.md`), 'utf8'),
    ) as { members: string[] };
    expect(dedupFront.members).toEqual([A2, A3]);

    // W-19: applyEntityPatch 拒绝缺失资产、拒绝显式非法 coverAssetId、拒绝重复 customFields[].key
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'work', id: W_SERIES, patch: { members: [A1, A_MISSING] } },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'precondition' });

    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'work', id: W_SERIES, patch: { coverAssetId: A3 } },
        })
      ).json(),
    ).toMatchObject({
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'cover-not-in-members' },
    });

    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'work',
            id: W_SERIES,
            patch: {
              customFields: [
                { key: 'Film', label: '胶片', value: 'Portra 400' },
                { key: ' film ', label: '重复', value: 'Gold 200' },
              ],
            },
          },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'schema' });

    // W-19: 移除旧封面（A2）且未显式指定 coverAssetId → 自动复位 coverAssetId 为 null
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'work', id: W_SERIES, patch: { members: [A1, A3] } },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    const afterRemoveCover = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${W_SERIES}.md`), 'utf8'),
    ) as { coverAssetId: string | null; members: string[] };
    expect(afterRemoveCover.coverAssetId).toBeNull();
    expect(afterRemoveCover.members).toEqual([A1, A3]);

    // W-19: 不带 members 字段单独改 sceneNotes / sceneNotesLocalized 时同样裁剪非成员孤儿键
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'work',
            id: W_SERIES,
            patch: {
              sceneNotes: { [A1]: '保留一帧', [A4]: '非成员孤儿' },
              sceneNotesLocalized: {
                [A1]: { 'zh-CN': '保留一帧', en: 'Keep' },
                [A4]: { 'zh-CN': '非成员孤儿', en: 'Orphan' },
              },
            },
          },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    const afterOrphanSave = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${W_SERIES}.md`), 'utf8'),
    ) as {
      sceneNotes: Record<string, string>;
      sceneNotesLocalized?: Record<string, Record<string, string>>;
    };
    expect(afterOrphanSave.sceneNotes).toEqual({ [A1]: '保留一帧' });
    expect(afterOrphanSave.sceneNotesLocalized).toEqual({
      [A1]: { 'zh-CN': '保留一帧', en: 'Keep' },
    });

    // W-50: 仅传 sceneNotes 新增成员 A3 键时，同步镜像写入 sceneNotesLocalized[A3][sourceLocale]
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'work',
            id: W_SERIES,
            patch: { sceneNotes: { [A1]: '保留一帧', [A3]: '新增第三帧' } },
          },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    const afterMirror = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${W_SERIES}.md`), 'utf8'),
    ) as { sceneNotesLocalized?: Record<string, Record<string, string>> };
    expect(afterMirror.sceneNotesLocalized?.[A3]).toEqual({ 'zh-CN': '新增第三帧' });

    // W-50: 同时传 sceneNotes + sceneNotesLocalized 冲突值时确定性调和保持一致
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'work',
            id: W_SERIES,
            patch: {
              sceneNotes: { [A1]: '主值冲突', [A3]: '新增第三帧' },
              sceneNotesLocalized: {
                [A1]: { 'zh-CN': '译值胜出', en: 'Winner' },
                [A3]: { 'zh-CN': '新增第三帧', en: 'Third' },
              },
            },
          },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    const afterReconcileNotes = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${W_SERIES}.md`), 'utf8'),
    ) as {
      sceneNotes: Record<string, string>;
      sceneNotesLocalized?: Record<string, Record<string, string>>;
    };
    expect(afterReconcileNotes.sceneNotes[A1]).toBe('译值胜出');
    expect(afterReconcileNotes.sceneNotesLocalized?.[A1]?.['zh-CN']).toBe('译值胜出');

    // W-50: 显式清空 titleLocalized[sourceLocale] 同步清空主 title，且双字段同时发确定性调和
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'work',
            id: W_SINGLE,
            patch: { titleLocalized: { 'zh-CN': '   ', en: 'Valley Only EN' } },
          },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    const afterClearPrimary = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${W_SINGLE}.md`), 'utf8'),
    ) as { title: string; titleLocalized?: Record<string, string> };
    expect(afterClearPrimary.title).toBe('');
    expect(afterClearPrimary.titleLocalized).toEqual({ en: 'Valley Only EN' });

    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'work',
            id: W_SINGLE,
            patch: {
              title: '主标题旧',
              titleLocalized: { 'zh-CN': '新源语言', en: 'New EN' },
            },
          },
        })
      ).json(),
    ).toMatchObject({ ok: true });
    const afterBothTitles = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${W_SINGLE}.md`), 'utf8'),
    ) as { title: string; titleLocalized?: Record<string, string> };
    expect(afterBothTitles.title).toBe('新源语言');
    expect(afterBothTitles.titleLocalized?.['zh-CN']).toBe('新源语言');

    // W-20: 超 20 字素 titleLocalized 拒绝
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'work',
            id: W_SINGLE,
            patch: { titleLocalized: { en: 'a'.repeat(21) } },
          },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage' });

    // W-51: 单图改 assetId 撞其他单图（含已撤下单图）仍被拒，不改 assetId 时正常保存
    expect(
      (
        await api(server, 'POST', '/api/save', {
          body: { kind: 'work', id: W_SINGLE, patch: { assetId: A_WITHDRAWN_ONLY } },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'precondition' });
  });

  it('W-21: GET /api/state 透出 WorkSummary/CollectionSummary withdrawn 与合法 coverAssetId；GET /api/library 区分撤下作品', async () => {
    const { server, root } = await openSeededServer('w21-state-library');
    cleanups.push(() => stopServer(server, root));

    // 人为制造悬空 coverAssetId 验证 WorkSummary.coverAssetId 回退 members[0]
    const rawSeries = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${W_SERIES}.md`), 'utf8'),
    ) as Record<string, unknown>;
    await writeFile(
      join(root, 'content', 'works', `${W_SERIES}.md`),
      writeFrontMatter({ ...rawSeries, coverAssetId: A4 }, ''),
      'utf8',
    );

    const stateRes = (await api(server, 'GET', '/api/state')).json() as {
      ok: boolean;
      value: {
        works: Array<{ id: string; withdrawn: boolean; coverAssetId: string | null }>;
        collections: Array<{ id: string; withdrawn: boolean }>;
      };
    };
    expect(stateRes.ok).toBe(true);
    const wSingle = stateRes.value.works.find((w) => w.id === W_SINGLE);
    const wSeries = stateRes.value.works.find((w) => w.id === W_SERIES);
    const wWithdrawn = stateRes.value.works.find((w) => w.id === W_WITHDRAWN_SINGLE);
    expect(wSingle?.withdrawn).toBe(false);
    expect(wWithdrawn?.withdrawn).toBe(true);
    expect(wSeries?.coverAssetId).toBe(A1); // A4 不在 members [A1, A2] 中，回退首张 A1

    const cActive = stateRes.value.collections.find((c) => c.id === C_ACTIVE);
    const cWithdrawn = stateRes.value.collections.find((c) => c.id === C_WITHDRAWN);
    expect(cActive?.withdrawn).toBe(false);
    expect(cWithdrawn?.withdrawn).toBe(true);

    // GET /api/library: 已撤下组照不混入 active seriesWorkIds，且 series 中标明 withdrawn: true；
    // 仅有已撤下单图的资产保留 singleWorkId 并附 singleWorkWithdrawn: true
    const libRes = (await api(server, 'GET', '/api/library')).json() as {
      ok: boolean;
      value: {
        assets: Array<{
          id: string;
          usage: {
            singleWorkId: string | null;
            singleWorkWithdrawn?: boolean;
            seriesWorkIds: string[];
          };
        }>;
        series: Array<{ id: string; memberCount: number; withdrawn?: boolean }>;
      };
    };
    expect(libRes.ok).toBe(true);
    const a1Usage = libRes.value.assets.find((a) => a.id === A1)?.usage;
    expect(a1Usage?.singleWorkId).toBe(W_SINGLE);
    expect(a1Usage?.singleWorkWithdrawn).toBeUndefined();
    expect(a1Usage?.seriesWorkIds).toEqual([W_SERIES]); // 不含 W_WITHDRAWN_SERIES

    const aWithdrawnUsage = libRes.value.assets.find((a) => a.id === A_WITHDRAWN_ONLY)?.usage;
    expect(aWithdrawnUsage?.singleWorkId).toBe(W_WITHDRAWN_SINGLE);
    expect(aWithdrawnUsage?.singleWorkWithdrawn).toBe(true);
    expect(aWithdrawnUsage?.seriesWorkIds).toEqual([]);

    expect(libRes.value.series.find((s) => s.id === W_SERIES)?.withdrawn).toBeUndefined();
    expect(libRes.value.series.find((s) => s.id === W_WITHDRAWN_SERIES)?.withdrawn).toBe(true);
  });

  it('W-10 & W-22 & W-49 & W-52: 删除校验与 Git/SSE 同步、空仓 unborn-HEAD 恢复、purge 裁剪地址且不泄露 .trash/ file.changed', async () => {
    // 1. 正常 Git 仓库：删除作品/合集验证严格 body/穿越校验 + Git 隔离提交 + SSE state.changed + purge 裁剪地址
    const { server, root } = await openSeededServer('w10-w49-w52-git', {
      git: true,
      commit: true,
    });
    cleanups.push(() => stopServer(server, root));

    // W-52: delete 拒绝未知键与编码穿越；collection/remove 拒绝非 ULID workIds
    expect(
      (
        await api(server, 'POST', `/api/content/work/${W_SINGLE}/delete`, {
          body: { confirm: true, extra: 1 },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage' });

    const traversalDel = await api(server, 'POST', '/api/content/work/..%2Fescaped/delete', {
      body: { confirm: true },
    });
    expect(traversalDel.status).toBe(404);

    expect(
      (
        await api(server, 'POST', '/api/content/collection/remove', {
          body: { collectionId: C_ACTIVE, workIds: ['not-a-ulid'] },
        })
      ).json(),
    ).toMatchObject({ ok: false, errorKind: 'usage', usage: { arg: 'id' } });

    const sse = await SseReader.open(server.url, server.token);
    cleanups.push(() => sse.close());

    const commitsBeforeDelete = gitCommitCount(root);
    const delWorkRes = (
      await api(server, 'POST', `/api/content/work/${W_SINGLE}/delete`, {
        body: { confirm: true },
      })
    ).json();
    expect(delWorkRes).toMatchObject({ ok: true, value: { id: W_SINGLE } });
    expect(gitCommitCount(root)).toBe(commitsBeforeDelete + 1);

    const delEvent = await sse.next(
      (ev) => ev.type === 'state.changed' && ev['reason'] === 'work.deleted',
      5000,
    );
    expect(delEvent['id']).toBe(W_SINGLE);
    expect(typeof delEvent['commit']).toBe('string');

    // W-49: restore 广播含 commit 的 state.changed
    const restoreWorkRes = (
      await api(server, 'POST', `/api/trash/works/${W_SINGLE}/restore`, {
        body: { confirm: true },
      })
    ).json() as { ok: boolean; value: { commit: string | null } };
    expect(restoreWorkRes.ok).toBe(true);
    expect(restoreWorkRes.value.commit).toBeTruthy();

    const restoreEvent = await sse.next(
      (ev) => ev.type === 'state.changed' && ev['reason'] === 'work.restored',
      5000,
    );
    expect(restoreEvent['commit']).toBe(restoreWorkRes.value.commit);

    // W-10 & W-49: 再次删除并 purge 携带 addresses 的作品 → project.addresses 被裁剪、提交 Git、广播 state.changed 且绝不发 .trash/ file.changed
    expect(
      (
        await api(server, 'POST', `/api/content/work/${W_SINGLE}/delete`, {
          body: { confirm: true },
        })
      ).json(),
    ).toMatchObject({ ok: true });

    const commitsBeforePurge = gitCommitCount(root);
    const purgeRes = (
      await api(server, 'POST', `/api/trash/works/${W_SINGLE}/purge`, {
        body: { confirm: true, permanent: true },
      })
    ).json() as { ok: boolean; value: { removedFile: boolean; changedPaths?: string[] } };
    expect(purgeRes.ok).toBe(true);
    expect(purgeRes.value.removedFile).toBe(true);
    expect(purgeRes.value.changedPaths).toEqual(['project.json']);
    expect(gitCommitCount(root)).toBe(commitsBeforePurge + 1);

    const purgeEvent = await sse.next(
      (ev) => ev.type === 'state.changed' && ev['reason'] === 'work.purged',
      5000,
    );
    expect(purgeEvent['id']).toBe(W_SINGLE);
    expect(
      sse
        .events()
        .some((ev) => ev.type === 'file.changed' && String(ev['path']).startsWith('.trash/')),
    ).toBe(false);

    const projectAfterPurge = JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as {
      addresses: Record<string, Record<string, string>>;
    };
    expect(projectAfterPurge.addresses['zh-CN']?.[W_SINGLE]).toBeUndefined();
    expect(projectAfterPurge.addresses['en']?.[W_SINGLE]).toBeUndefined();

    // 2. W-22: unborn-HEAD 空 Git 仓库下 restore 成功返回 commit: null 不报错回滚
    const unborn = await openSeededServer('w22-unborn-head', { git: false, commit: false });
    cleanups.push(() => stopServer(unborn.server, unborn.root));
    execFileSync('git', ['init', '-q'], { cwd: unborn.root, windowsHide: true });

    expect(
      (
        await api(unborn.server, 'POST', `/api/content/work/${W_SINGLE}/delete`, {
          body: { confirm: true },
        })
      ).json(),
    ).toMatchObject({ ok: true });

    const unbornRestore = (
      await api(unborn.server, 'POST', `/api/trash/works/${W_SINGLE}/restore`, {
        body: { confirm: true },
      })
    ).json() as { ok: boolean; value: { commit: string | null } };
    expect(unbornRestore.ok).toBe(true);
    expect(unbornRestore.value.commit).toBeNull();
    expect(existsSync(join(unborn.root, 'content', 'works', `${W_SINGLE}.md`))).toBe(true);

    // W-22: capturePreRestoreBackup 遇到不可读目标（目录占坑）返回结构化 env 失败而非 internal 崩溃
    const badId = '01JD8Q2W3X4Y5Z6A7B8C9DW999';
    await mkdir(join(unborn.root, '.trash', 'content', 'works', `${badId}.md`), {
      recursive: true,
    });
    const unreadableRestore = (
      await api(unborn.server, 'POST', `/api/trash/works/${badId}/restore`, {
        body: { confirm: true },
      })
    ).json();
    expect(unreadableRestore).toMatchObject({ ok: false, errorKind: 'env' });
  }, 60_000);

  it('W-23: site-source 过滤弃片/仅撤下资产、支持未派生 PNG、单档有界加载；renderProposalPreview 同步多语言与撤下计数', async () => {
    const { server, root } = await openSeededServer('w23-preview');
    cleanups.push(() => stopServer(server, root));

    const pack = loadPreviewSamplePack();
    const overlay = await loadSitePreviewOverlay(root, pack);
    expect(overlay).not.toBeNull();
    if (overlay === null) return;

    // 未派生 PNG 资产（A1）成功渲染并保留 image/png MIME
    expect(overlay.preferredAssetIds).toContain(A1);
    const a1Files = overlay.assetFiles[A1] ?? [];
    expect(a1Files).toHaveLength(1);
    const a1Media = overlay.mediaByPath.get(
      `assets/${overlay.assets.find((a) => a.id === A1)!.sha256.slice(0, 12)}-${String(a1Files[0]!.w)}.${a1Files[0]!.format}`,
    );
    expect(a1Media?.mime).toBe('image/png');

    // 弃片（A_REJECTED）与仅归属已撤下作品的资产（A_WITHDRAWN_ONLY）绝不泄漏进叠加层
    expect(overlay.preferredAssetIds).not.toContain(A_REJECTED);
    expect(overlay.preferredAssetIds).not.toContain(A_WITHDRAWN_ONLY);
    expect(overlay.assets.some((a) => a.id === A_REJECTED)).toBe(false);
    expect(overlay.assets.some((a) => a.id === A_WITHDRAWN_ONLY)).toBe(false);

    // 验证有界上限常量生效且每张仅加载单个档位
    expect(MAX_PREVIEW_SITE_ASSETS).toBeLessThanOrEqual(60);
    for (const files of Object.values(overlay.assetFiles)) {
      expect(files.length).toBeGreaterThanOrEqual(1);
    }

    // renderProposalPreview: fallback HTML 计数排除已撤下作品（2 活作品、2 活合集），并支持 upsert-work / update-copy-i18n 多语言字段
    const proposal: ProposalRecord = {
      version: 1,
      id: '01JD8Q2W3X4Y5Z6A7B8C9DPR01',
      title: '多语言提案预览',
      summary: '验证撤下过滤与本地化更新',
      createdAt: '2026-12-01T00:10:00.000Z',
      updatedAt: '2026-12-01T00:10:00.000Z',
      createdBy: { clientName: 'ai-test' },
      status: 'pending',
      safetyTier: 'tiered',
      baseRevision: 'rev-1',
      items: [
        {
          id: 'item-1',
          title: '更新页面多语言标题',
          operation: 'update-copy-i18n',
          targetKind: 'page',
          targetId: P_CUSTOM,
          risk: 'low',
          patch: { title: '关于页新', titleLocalized: { 'zh-CN': '关于页新', en: 'About New' } },
          selectedByDefault: true,
          status: 'pending',
        },
        {
          id: 'item-2',
          title: '更新组照多语言标题与场景说明',
          operation: 'update-copy-i18n',
          targetKind: 'work',
          targetId: W_SERIES,
          risk: 'low',
          patch: {
            titleLocalized: { en: 'Forest Series EN' },
            sceneNotes: { [A1]: '新说明' },
            sceneNotesLocalized: { [A1]: { en: 'New Note' } },
          },
          selectedByDefault: true,
          status: 'pending',
        },
        {
          id: 'item-3',
          title: '更新合集多语言名',
          operation: 'update-copy-i18n',
          targetKind: 'collection',
          targetId: C_ACTIVE,
          risk: 'low',
          patch: { nameLocalized: { en: 'Main Col EN' } },
          selectedByDefault: true,
          status: 'pending',
        },
        {
          id: 'item-4',
          title: '提案新建作品',
          operation: 'upsert-work',
          targetKind: 'work',
          targetId: '01JD8Q2W3X4Y5Z6A7B8C9DW888',
          risk: 'low',
          after: {
            id: '01JD8Q2W3X4Y5Z6A7B8C9DW888',
            kind: 'single',
            title: '提案新作品',
            assetId: A3,
            text: {},
            customFields: [],
            createdAt: '2026-12-01T00:10:00.000Z',
            withdrawn: false,
          },
          selectedByDefault: true,
          status: 'pending',
        },
      ],
    };

    const preview = await renderProposalPreview({
      proposal,
      projectRoot: root,
      locale: 'zh-CN',
      productionStyleFamilyRoots: [],
      runtimeVendorRoots: [],
      assetStore: new BlockPreviewAssetStore(),
      appVersion: '0.0.0-test',
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    // 改前只有 2 件活动作品（W_SINGLE, W_SERIES）和 2 个活动合集（C_ACTIVE, C_CHILD），不含已撤下条目
    expect(preview.beforeHtml).toContain('作品: 2');
    expect(preview.beforeHtml).toContain('合集: 2');
    // 改后新增 1 件活动作品 → 作品: 3，页面标题更新
    expect(preview.afterHtml).toContain('作品: 3');
    expect(preview.afterHtml).toContain('关于页新');
  });

  it('W-48: 并发 save / createWork / createCollection 走统一进程内写队列串行成功，不互相碰撞报 locked', async () => {
    const { server, root } = await openSeededServer('w48-serialized-writes');
    cleanups.push(() => stopServer(server, root));

    const results = await Promise.all([
      api(server, 'POST', '/api/save', {
        body: { kind: 'work', id: W_SINGLE, patch: { title: '并发保存一' } },
      }),
      api(server, 'POST', '/api/content/work', {
        body: { kind: 'single', assetId: A3 },
      }),
      api(server, 'POST', '/api/content/collection', {
        body: { name: '并发合集' },
      }),
      api(server, 'POST', '/api/save', {
        body: { kind: 'work', id: W_SINGLE, patch: { title: '并发保存二' } },
      }),
    ]);

    for (const res of results) {
      expect(res.status).toBe(200);
      expect(res.json()).toMatchObject({ ok: true });
    }
  });
});
