import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type * as FsPromisesModule from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

const fsReadControl = vi.hoisted(() => ({
  failCollectionsRead: false,
}));

function pathArgText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof URL) return value.pathname;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const target = pathArgText(args[0]);
      if (fsReadControl.failCollectionsRead && target.endsWith('collections.json')) {
        const err = new Error('EACCES: simulated collections read error') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return actual.readFile(...args);
    },
  };
});

import type { PageV2, ProjectV2 } from '../../../../packages/core-schema/src/index.js';
import { sha256Hex } from '../../../../packages/media/src/index.js';
import { readFrontMatter, readProjectDocument } from '../../../../packages/project-io/src/index.js';
import { runInit, systemDeps } from '../../../../packages/skill-cli/src/index.js';
import {
  executeStyleSwap,
  restoreStyleSwapSnapshot,
} from '../../../../apps/studio/src/server/style-swap.js';
import {
  addBlockVariant,
  buildBlock,
  declaredFile,
  setupFamily,
} from '../../templates/block-helpers.js';
import { FIXED_NOW, freshDir } from './helpers.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const SWISS_FAMILY_ROOT = join(
  REPO_ROOT,
  'apps',
  'site-runtime',
  'style-families',
  'swiss-editorial',
);
const SOFT_FAMILY_ROOT = join(REPO_ROOT, 'apps', 'site-runtime', 'style-families', 'soft-minimal');
const RUNTIME_VENDORS_ROOT = join(REPO_ROOT, 'apps', 'site-runtime', 'runtime-vendors');
const SAMPLE_WEBP = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64');

function makeDeps(familyRoots: readonly string[] = [SWISS_FAMILY_ROOT, SOFT_FAMILY_ROOT]) {
  let seq = 0;
  return {
    appVersion: '0.0.0-test',
    now: () => FIXED_NOW,
    newId: () => `01JSWAPF0X0000000000000${String(++seq).padStart(3, '0')}`.slice(0, 26),
    onFilesWritten: () => {},
    bumpRevision: () => {},
    productionStyleFamilyRoots: familyRoots,
    runtimeVendorRoots: [RUNTIME_VENDORS_ROOT],
  };
}

async function seedWithCollections(root: string, withdrawn: boolean): Promise<string> {
  const deps = systemDeps({
    appVersion: '0.0.0-test',
    now: () => FIXED_NOW,
    productionStyleFamilyRoots: [SWISS_FAMILY_ROOT, SOFT_FAMILY_ROOT],
    runtimeVendorRoots: [RUNTIME_VENDORS_ROOT],
    stdout: () => {},
    stderr: () => {},
  });
  const res = await runInit(
    { cwd: root, deps, json: true },
    {
      global: { root, waitSeconds: 0, noCommit: true, quiet: true },
      init: {
        name: 'Swap Audit Site',
        author: 'Lin',
        sourceLocale: 'zh-CN',
        locales: ['zh-CN', 'en'],
        preset: 'editorial',
        siteTemplate: 'swiss-editorial-portfolio',
      },
    },
  );
  if (res.kind !== 'none') {
    throw new Error(`init failed: ${JSON.stringify(res.failure)}`);
  }

  const assetSha = sha256Hex(SAMPLE_WEBP);
  await mkdir(join(root, 'assets', 'originals'), { recursive: true });
  await writeFile(join(root, 'assets', 'originals', 's.webp'), SAMPLE_WEBP);
  await mkdir(join(root, 'assets', 'public', assetSha), { recursive: true });
  await writeFile(join(root, 'assets', 'public', assetSha, '960.webp'), SAMPLE_WEBP);

  const assets = Array.from({ length: 5 }, (_, idx) => ({
    id: `01JSWAPF0X00000000000AS00${idx + 1}`,
    originalPath: 'assets/originals/s.webp',
    mime: 'image/webp',
    bytes: SAMPLE_WEBP.byteLength,
    width: 1200,
    height: 800,
    sha256: assetSha,
    title: `S${idx + 1}`,
    importedAt: '2026-12-16T00:00:00.000Z',
    text: { 'zh-CN': '' },
    exif: null,
    params: [],
  }));
  await writeFile(join(root, 'content', 'assets.json'), JSON.stringify(assets, null, 2), 'utf8');

  const workIds: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const workId = `01JSWAPF0X00000000000WK00${i + 1}`;
    workIds.push(workId);
    await writeFile(
      join(root, 'content', 'works', `${workId}.md`),
      [
        '---',
        `id: ${workId}`,
        'kind: single',
        `assetId: ${assets[i]!.id}`,
        `title: 作品${i + 1}`,
        'text: { zh-CN: "" }',
        'customFields: []',
        'createdAt: 2026-12-16T00:00:00.000Z',
        'withdrawn: false',
        '---',
        '',
      ].join('\n'),
      'utf8',
    );
  }

  const colId = '01JSWAPF0X00000000000CT001';
  const rawCollections = JSON.stringify(
    [
      {
        id: colId,
        parentId: null,
        name: withdrawn ? '已撤下合集' : '活跃合集',
        order: 0,
        workIds,
        withdrawn,
      },
    ],
    null,
    2,
  );
  await writeFile(join(root, 'content', 'collections.json'), rawCollections, 'utf8');

  const doc = await readProjectDocument(root);
  if (doc.ok && doc.value.kind === 'v2') {
    const zh = { ...(doc.value.value.addresses['zh-CN'] ?? {}) };
    const en = { ...(doc.value.value.addresses['en'] ?? {}) };
    workIds.forEach((wid, idx) => {
      zh[wid] = `w-${idx + 1}`;
      en[wid] = `w-${idx + 1}`;
    });
    await writeFile(
      join(root, 'project.json'),
      JSON.stringify({ ...doc.value.value, addresses: { 'zh-CN': zh, en } }, null, 2),
      'utf8',
    );
  }
  return rawCollections;
}

afterEach(() => {
  fsReadControl.failCollectionsRead = false;
});

describe('Style-swap audit fixes', () => {
  it('PT-02: aborts swap on non-ENOENT collections.json read error and guards restore unlink via collectionsExisted', async () => {
    const root = await freshDir('audit-pt02');
    const rawCols = await seedWithCollections(root, false);
    const deps = makeDeps();

    // Inject EACCES during all 3 swap modes -> each must fail without overwriting snapshot
    for (const req of [
      { mode: 'theme-only' as const, theme: { palette: 'darkroom' as const } },
      { mode: 'remap-blocks' as const, targetFamilyId: 'soft-minimal' },
      { mode: 'rebuild-starter' as const, starterTemplateId: 'swiss-editorial-portfolio' },
    ]) {
      fsReadControl.failCollectionsRead = true;
      const res = await executeStyleSwap(root, req, deps);
      fsReadControl.failCollectionsRead = false;
      expect(res.ok).toBe(false);
      expect(res).toMatchObject({ errorKind: 'env' });
      expect(existsSync(join(root, '.studio', 'last-style-swap.json'))).toBe(false);
    }

    // Legacy snapshot with collectionsJson: null and NO collectionsExisted -> MUST NOT unlink collections.json
    const doc = await readProjectDocument(root);
    expect(doc.ok && doc.value.kind === 'v2').toBe(true);
    await mkdir(join(root, '.studio'), { recursive: true });
    await writeFile(
      join(root, '.studio', 'last-style-swap.json'),
      JSON.stringify({
        snapshotId: '01JSWAPF0X00000000000SN001',
        createdAt: FIXED_NOW.toISOString(),
        mode: 'theme-only',
        fromFamilyId: 'swiss-editorial',
        toFamilyId: 'swiss-editorial',
        starterTemplateId: null,
        projectJson: doc.ok ? doc.value.rawText : '{}',
        collectionsJson: null,
        pages: {},
      }),
      'utf8',
    );
    const restoreLegacy = await restoreStyleSwapSnapshot(root, deps);
    expect(restoreLegacy.ok).toBe(true);
    expect(await readFile(join(root, 'content', 'collections.json'), 'utf8')).toBe(rawCols);

    // Snapshot with explicit collectionsExisted: false -> MAY unlink collections.json
    await writeFile(
      join(root, '.studio', 'last-style-swap.json'),
      JSON.stringify({
        snapshotId: '01JSWAPF0X00000000000SN002',
        createdAt: FIXED_NOW.toISOString(),
        mode: 'theme-only',
        fromFamilyId: 'swiss-editorial',
        toFamilyId: 'swiss-editorial',
        starterTemplateId: null,
        projectJson: doc.ok ? doc.value.rawText : '{}',
        collectionsJson: null,
        collectionsExisted: false,
        pages: {},
      }),
      'utf8',
    );
    const restoreAbsent = await restoreStyleSwapSnapshot(root, deps);
    expect(restoreAbsent.ok).toBe(true);
    expect(existsSync(join(root, 'content', 'collections.json'))).toBe(false);
  });

  it('PT-10: rebuild-starter strips dangling collection IDs when all existing collections are withdrawn and preserves collections.json', async () => {
    const root = await freshDir('audit-pt10');
    const withdrawnCols = await seedWithCollections(root, true);
    const deps = makeDeps();

    const swap = await executeStyleSwap(
      root,
      { mode: 'rebuild-starter', starterTemplateId: 'swiss-editorial-portfolio' },
      deps,
    );
    expect(swap.ok).toBe(true);
    expect(await readFile(join(root, 'content', 'collections.json'), 'utf8')).toBe(withdrawnCols);

    const existingColIds = new Set(
      (JSON.parse(withdrawnCols) as Array<{ id: string }>).map((c) => c.id),
    );
    if (swap.ok && swap.value.mode === 'rebuild-starter') {
      for (const pageId of swap.value.createdPageIds) {
        const text = await readFile(join(root, 'content', 'pages', `${pageId}.md`), 'utf8');
        const page = readFrontMatter(text) as PageV2;
        for (const block of page.layout.blocks) {
          if (block.source === 'system') continue;
          for (const binding of Object.values(block.bindings)) {
            if (binding.type === 'collection') {
              expect(existingColIds.has(binding.collectionId)).toBe(true);
            }
          }
        }
      }
    }
  });

  it('PT-31: remap-blocks checks all variants, contentRequirements, rejects rich->plain and works<->collection, and omits blockLink on interactive targets', async () => {
    const srcBlock = buildBlock({ id: 'src-gallery' });
    srcBlock.manifest.styleFamilyId = 'src-family';
    srcBlock.manifest.pageKinds = ['home'];
    srcBlock.manifest.inputs = [
      { name: 'items', type: 'works', required: true, role: 'content', localizable: false },
      {
        name: 'note',
        type: 'text',
        required: false,
        role: 'content',
        localizable: true,
        richText: true,
      },
    ];
    const srcFamily = await setupFamily({
      family: (m) => {
        m.id = 'src-family';
        m.provenance.status = 'approved';
      },
      blocks: [{ build: srcBlock }],
    });

    // Target block has interactive <a>, variant[0] maxItems: 1 (too small for 2 works), variant[1] maxItems: 5 (fits!)
    const tgtHtml = '<section><a href="/x">inner link</a></section>';
    const tgtBlock = buildBlock({ id: 'tgt-gallery' });
    tgtBlock.manifest.styleFamilyId = 'tgt-family';
    tgtBlock.manifest.pageKinds = ['home'];
    tgtBlock.manifest.inputs = [
      { name: 'items', type: 'works', required: true, role: 'content', localizable: false },
      {
        name: 'note',
        type: 'text',
        required: false,
        role: 'content',
        localizable: true,
        richText: true,
      },
    ];
    tgtBlock.files['index.html'] = tgtHtml;
    tgtBlock.manifest.variants[0]!.files.html = declaredFile('index.html', tgtHtml);
    tgtBlock.manifest.variants[0]!.contentRequirements = { items: { maxItems: 1 } };
    addBlockVariant(tgtBlock, { id: 'expanded' });
    tgtBlock.manifest.variants[1]!.contentRequirements = { items: { maxItems: 5 } };

    const tgtPlainColBlock = buildBlock({ id: 'tgt-bad-match' });
    tgtPlainColBlock.manifest.styleFamilyId = 'tgt-family';
    tgtPlainColBlock.manifest.pageKinds = ['home'];
    tgtPlainColBlock.manifest.inputs = [
      { name: 'items', type: 'collection', required: true, role: 'content', localizable: false },
      {
        name: 'note',
        type: 'text',
        required: false,
        role: 'content',
        localizable: true,
        richText: false,
      },
    ];

    const tgtFamily = await setupFamily({
      family: (m) => {
        m.id = 'tgt-family';
        m.provenance.status = 'approved';
      },
      blocks: [{ build: tgtBlock }, { build: tgtPlainColBlock }],
    });

    const root = await freshDir('audit-pt31');
    try {
      await mkdir(join(root, 'content', 'pages'), { recursive: true });
      await mkdir(join(root, 'content', 'works'), { recursive: true });
      await writeFile(join(root, 'content', 'assets.json'), '[]\n', 'utf8');
      await writeFile(join(root, 'content', 'collections.json'), '[]\n', 'utf8');

      const homeId = '01JPT31TST00000000000HM001';
      const w1 = '01JPT31TST00000000000WK001';
      const w2 = '01JPT31TST00000000000WK002';
      const project: ProjectV2 = {
        schemaVersion: 2,
        site: {
          name: 'Remap Test',
          author: 'T',
          sourceLocale: 'zh-CN',
          locales: ['zh-CN'],
          styleFamily: {
            id: 'src-family',
            version: srcFamily.family.version,
            digest: srcFamily.family.digest,
          },
          favicon: null,
          footer: { 'zh-CN': '' },
          basePath: '',
        },
        settings: { params: { enabled: true } },
        navigation: [],
        addresses: { 'zh-CN': { [homeId]: 'index', [w1]: 'w-1', [w2]: 'w-2' } },
      };
      await writeFile(join(root, 'project.json'), JSON.stringify(project, null, 2), 'utf8');

      const homePage: PageV2 = {
        id: homeId,
        kind: 'home',
        parentId: null,
        title: '首页',
        intro: { 'zh-CN': '' },
        inNavigation: false,
        order: 0,
        withdrawn: false,
        layout: {
          mode: 'blocks',
          chrome: { navigation: 'neutral', footer: 'neutral' },
          blocks: [
            {
              source: 'design',
              instanceId: '01JPT31TST00000000000BK001',
              blockId: 'src-gallery',
              blockVersion: '1.0.0',
              variantId: 'default',
              params: {},
              clickAction: 'link',
              blockLink: { type: 'page', pageId: homeId },
              bindings: {
                items: { type: 'works', workIds: [w1, w2] },
                note: { type: 'text', value: { 'zh-CN': '**bold**' }, format: 'rich' },
              },
            },
          ],
        },
      };
      await writeFile(
        join(root, 'content', 'pages', `${homeId}.md`),
        `---\n${Object.entries(homePage)
          .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
          .join('\n')}\n---\n`,
        'utf8',
      );

      const res = await executeStyleSwap(
        root,
        { mode: 'remap-blocks', targetFamilyId: 'tgt-family' },
        makeDeps([srcFamily.root, tgtFamily.root]),
      );
      if (!res.ok) {
        throw new Error(`PT-31 failed: ${JSON.stringify(res)}`);
      }
      expect(res).toMatchObject({ ok: true });
      if (res.ok && res.value.mode === 'remap-blocks') {
        expect(res.value.remappedCount).toBe(1);
        const afterFront = readFrontMatter(
          await readFile(join(root, 'content', 'pages', `${homeId}.md`), 'utf8'),
        ) as PageV2;
        const block = afterFront.layout.blocks[0]!;
        expect(block.blockId).toBe('tgt-gallery');
        expect(block.variantId).toBe('expanded');
        if (block.source !== 'system') {
          expect(block.clickAction).toBeUndefined();
          expect(block.blockLink).toBeUndefined();
        }
      }
    } finally {
      await srcFamily.cleanup();
      await tgtFamily.cleanup();
    }
  });

  it('PT-72: parseSnapshotJson accepts uppercase .MD page filenames during restore', async () => {
    const root = await freshDir('audit-pt72-md');
    await seedWithCollections(root, false);
    const deps = makeDeps();
    const doc = await readProjectDocument(root);
    expect(doc.ok && doc.value.kind === 'v2').toBe(true);
    const upperFile = '01JSWAPF0X00000000000VP001.MD';
    const content = [
      '---',
      'id: 01JSWAPF0X00000000000VP001',
      'kind: custom',
      'parentId: null',
      'title: "大写"',
      'intro: { zh-CN: "" }',
      'inNavigation: false',
      'order: 5',
      'withdrawn: false',
      'layout: { mode: "blocks", blocks: [], chrome: { navigation: "neutral", footer: "neutral" } }',
      '---',
      '',
    ].join('\n');
    await mkdir(join(root, '.studio'), { recursive: true });
    await writeFile(
      join(root, '.studio', 'last-style-swap.json'),
      JSON.stringify({
        snapshotId: '01JSWAPF0X00000000000SN003',
        createdAt: FIXED_NOW.toISOString(),
        mode: 'theme-only',
        fromFamilyId: 'swiss-editorial',
        toFamilyId: 'swiss-editorial',
        starterTemplateId: null,
        projectJson: doc.ok ? doc.value.rawText : '{}',
        collectionsJson: null,
        collectionsExisted: true,
        pages: { [upperFile]: content },
      }),
      'utf8',
    );
    const res = await restoreStyleSwapSnapshot(root, deps);
    expect(res.ok).toBe(true);
    expect(await readFile(join(root, 'content', 'pages', upperFile), 'utf8')).toBe(content);
  });
});
