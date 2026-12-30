import { describe, expect, it } from 'vitest';

import {
  acknowledgementContentSnapshot,
  legacyCatalogMetadata,
  resolveFooterLinks,
} from '../../../packages/compose/src/block-inputs.js';
import { BlockDependencies } from '../../../packages/compose/src/block-dependencies.js';
import {
  blockHistoryViews,
  composeSite,
  createBlockPageView,
  resolvePageBlocks,
} from '../../../packages/compose/src/index.js';
import type {
  AssetArtifactFile,
  BlockSourceSnapshot,
  PageV2,
} from '../../../packages/core-schema/src/index.js';
import { sha256Hex } from '../../../packages/media/src/index.js';
import { hash, instance, page, resource, snapshot } from './block-helpers.js';
import {
  IDS,
  catalogEntry,
  catalogModule,
  defaultAssets,
  galleryModule,
  makeCollection,
  makeComposeInput,
  makePage,
  makeProject,
  makeSingleWork,
} from './helpers.js';

describe('wave1 domain compose regressions', () => {
  it('PT-54: links binding filters withdrawn/excluded targets before computing value and count', () => {
    const withdrawnPage: PageV2 = { ...page([], 'P2'), withdrawn: true };
    const linkResource = resource({
      blockId: 'links-block',
      admission: 'production-approved',
      inputs: [
        {
          name: 'links',
          type: 'links',
          required: true,
          role: 'content',
          localizable: false,
        },
      ],
      contentRequirements: { links: { minItems: 1, maxItems: 1 } },
    });
    const linkPageAllSuppressed = page(
      [
        instance(
          {
            type: 'links',
            entries: [
              { label: { zh: '已撤下' }, target: { type: 'page', pageId: 'P2' } },
              {
                label: { zh: '已排除' },
                target: { type: 'external', url: 'https://example.com/' },
              },
            ],
          },
          {
            blockId: 'links-block',
            bindings: {
              links: {
                type: 'links',
                entries: [{ label: { zh: '已撤下' }, target: { type: 'page', pageId: 'P2' } }],
              },
            },
          },
        ),
      ],
      'P1',
    );
    const snapEmpty: BlockSourceSnapshot = {
      ...snapshot([linkPageAllSuppressed, withdrawnPage]),
      resources: [linkResource],
    };
    const resolvedEmpty = resolvePageBlocks(linkPageAllSuppressed, snapEmpty, {
      locale: 'zh',
      purpose: 'production',
      sha256Hex: hash,
    });
    expect(resolvedEmpty.blocks[0]?.inputs['links']?.count).toBe(0);
    expect(resolvedEmpty.blocks[0]?.inputs['links']?.value).toEqual([]);
    expect(resolvedEmpty.blocks[0]?.inputs['links']?.status).toBe('empty');
    expect(resolvedEmpty.blocks[0]?.state).toBe('neutral-empty');

    const linkPageOneLiveOneSuppressed = page(
      [
        instance(
          { type: 'works', workIds: ['W1'] },
          {
            blockId: 'links-block',
            bindings: {
              links: {
                type: 'links',
                entries: [
                  { label: { zh: '已撤下' }, target: { type: 'page', pageId: 'P2' } },
                  {
                    label: { zh: '在线' },
                    target: { type: 'external', url: 'https://example.com/' },
                  },
                ],
              },
            },
          },
        ),
      ],
      'P1',
    );
    const snapMixed: BlockSourceSnapshot = {
      ...snapshot([linkPageOneLiveOneSuppressed, withdrawnPage]),
      resources: [linkResource],
    };
    const resolvedMixed = resolvePageBlocks(linkPageOneLiveOneSuppressed, snapMixed, {
      locale: 'zh',
      purpose: 'production',
      sha256Hex: hash,
    });
    expect(resolvedMixed.blocks[0]?.inputs['links']?.count).toBe(1);
    expect(resolvedMixed.blocks[0]?.state).toBe('ready');
    expect(resolvedMixed.diagnostics.some((d) => d.code === 'block.overflow')).toBe(false);
  });

  it('PT-57: deleted-work moved-alias walks ancestor collections with includeDescendants in v2 and v1', () => {
    // v2 design binding: P1 binds C1 with includeDescendants: true, deleted work belonged to C2 (child of C1)
    const v2Page = page(
      [
        instance({
          type: 'collection',
          collectionId: 'C1',
          includeDescendants: true,
          selection: 'all',
        }),
      ],
      'P1',
    );
    const v2Snap = snapshot([v2Page]);
    v2Snap.project.addresses.zh!['D1'] = 'deleted-child-work';
    const v2SnapWithWithdrawnParent: BlockSourceSnapshot = {
      ...v2Snap,
      collections: v2Snap.collections.map((c) => (c.id === 'C1' ? { ...c, withdrawn: true } : c)),
    };
    const v2Current = [
      createBlockPageView(
        v2SnapWithWithdrawnParent,
        resolvePageBlocks(v2Page, v2SnapWithWithdrawnParent, {
          locale: 'zh',
          purpose: 'review',
          sha256Hex: hash,
        }),
      ),
    ];
    const v2Views = blockHistoryViews({
      snapshot: v2SnapWithWithdrawnParent,
      current: v2Current,
      locale: 'zh',
      history: {
        deletedPages: [],
        deletedWorks: [{ id: 'D1', title: 'Child work', assetId: null, collectionIds: ['C2'] }],
      },
      sha256Hex: hash,
    });
    expect(v2Views[0]?.kind).toBe('moved-alias');
    expect(v2Views[0]?.movedTo).toBe('index.html');

    // v2 legacy system.legacy-module follow binding
    const legacyPage = page(
      [
        {
          source: 'system',
          instanceId: 'IL1',
          blockId: 'system.legacy-module',
          blockVersion: '1.0.0',
          variantId: 'default',
          params: {},
          bindings: {},
          legacyPayload: {
            type: 'gallery',
            source: { mode: 'follow', collectionId: 'C1', includeDescendants: true },
          },
        },
      ],
      'P1',
    );
    const legacySnap = snapshot([legacyPage]);
    legacySnap.project.addresses.zh!['D2'] = 'deleted-legacy-work';
    const legacyCurrent = [
      createBlockPageView(
        legacySnap,
        resolvePageBlocks(legacyPage, legacySnap, {
          locale: 'zh',
          purpose: 'review',
          sha256Hex: hash,
        }),
      ),
    ];
    const legacyViews = blockHistoryViews({
      snapshot: legacySnap,
      current: legacyCurrent,
      locale: 'zh',
      history: {
        deletedPages: [],
        deletedWorks: [{ id: 'D2', title: 'Legacy work', assetId: null, collectionIds: ['C2'] }],
      },
      sha256Hex: hash,
    });
    expect(legacyViews[0]?.kind).toBe('moved-alias');
    expect(legacyViews[0]?.movedTo).toBe('index.html');
  });

  it('PT-57, PT-58 & PT-59 (v1 composeSite): descendant deleted-work alias, empty hreflang for withdrawn entities, and withdrawn root catalog count', async () => {
    const withdrawnPage = makePage(IDS.pageWithdrawn, 'custom', '已撤下页', [], true);
    const withdrawnWork = makeSingleWork(IDS.workWithdrawn, IDS.assetC, '已撤下作品', true);
    const activeChildWork = makeSingleWork(IDS.workSingle, IDS.assetA, '子合集作品', false);
    const rootCol = makeCollection(IDS.collectionRoot, null, [], '已撤下父合集', true);
    const childCol = makeCollection(
      IDS.collectionChild,
      IDS.collectionRoot,
      [IDS.workSingle],
      '公开子合集',
      false,
    );
    const galleryFollowInclude = makePage(IDS.pageGallery, 'gallery', '展列包含子合集', [
      galleryModule(IDS.collectionRoot, true),
    ]);
    const galleryFollowExact = makePage(IDS.pageAbout, 'gallery', '展列仅父合集', [
      galleryModule(IDS.collectionRoot, false),
    ]);
    const catalogPage = makePage(IDS.pageHome, 'home', '首页', [
      catalogModule([
        catalogEntry({ target: { kind: 'page', pageId: IDS.pageGallery }, showCount: true }),
        catalogEntry({ target: { kind: 'page', pageId: IDS.pageAbout }, showCount: true }),
      ]),
    ]);
    const baseProject = makeProject();
    const project = {
      ...baseProject,
      addresses: {
        zh: {
          [IDS.pageHome]: 'index',
          [IDS.pageGallery]: 'gallery',
          [IDS.pageAbout]: 'about-exact',
          [IDS.pageWithdrawn]: 'retired-page',
          [IDS.workSingle]: 'single',
          [IDS.workWithdrawn]: 'retired-work',
          [IDS.buildId]: 'deleted-child-work',
        },
        en: {
          [IDS.pageHome]: 'index',
          [IDS.pageGallery]: 'gallery-en',
          [IDS.pageAbout]: 'about-exact',
          [IDS.pageWithdrawn]: 'retired-page',
          [IDS.workSingle]: 'single',
          [IDS.workWithdrawn]: 'retired-work',
        },
      },
    };
    const res = await composeSite(
      makeComposeInput({
        project,
        pages: [catalogPage, galleryFollowInclude, galleryFollowExact, withdrawnPage],
        works: [activeChildWork, withdrawnWork],
        collections: [rootCol, childCol],
        assets: defaultAssets(),
        deletedWorks: [
          {
            id: IDS.buildId,
            title: 'Deleted',
            assetId: null,
            collectionIds: [IDS.collectionChild],
          },
        ],
      }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // PT-58: withdrawn v1 page and work emit empty hreflang
    expect(res.value.pages.find((p) => p.id === IDS.pageWithdrawn)?.hreflang).toEqual([]);
    expect(res.value.pages.find((p) => p.id === IDS.workWithdrawn)?.hreflang).toEqual([]);

    // PT-57: deleted work in child collection lands on gallery page following parent with includeDescendants: true
    const alias = res.value.pages.find((p) => p.id === IDS.buildId);
    expect(alias?.kind).toBe('moved-alias');
    expect(alias?.movedTo?.address).toBe('gallery');

    // PT-59: catalog count skips withdrawn root when includeDescendants: true, returns null when false
    const home = res.value.pages.find((p) => p.id === IDS.pageHome);
    const entries = home?.moduleData[0]?.entries ?? [];
    expect(entries[0]?.count).toBe(1);
    expect(entries[1]?.count).toBeNull();
  });

  it('PT-59 (v2 legacyCatalogMetadata): counts active descendants when root collection is withdrawn', () => {
    const ROOT_COL_ID = '01ARZ3NDEKTSV4RRFFQ69G5FC1';
    const CHILD_COL_ID = '01ARZ3NDEKTSV4RRFFQ69G5FC2';
    const CHILD_WORK_ID = '01ARZ3NDEKTSV4RRFFQ69G5FW2';
    const targetPageInclude: PageV2 = page(
      [
        {
          source: 'system',
          instanceId: 'IL1',
          blockId: 'system.legacy-module',
          blockVersion: '1.0.0',
          variantId: 'default',
          params: {},
          bindings: {},
          legacyPayload: {
            type: 'gallery',
            title: '展列包含子合集',
            source: { mode: 'follow', collectionId: ROOT_COL_ID, includeDescendants: true },
          },
        },
      ],
      'P2',
    );
    const targetPageExact: PageV2 = page(
      [
        {
          source: 'system',
          instanceId: 'IL2',
          blockId: 'system.legacy-module',
          blockVersion: '1.0.0',
          variantId: 'default',
          params: {},
          bindings: {},
          legacyPayload: {
            type: 'gallery',
            title: '展列仅父合集',
            source: { mode: 'follow', collectionId: ROOT_COL_ID, includeDescendants: false },
          },
        },
      ],
      'P3',
    );
    const snap = snapshot([page([], 'P1'), targetPageInclude, targetPageExact]);
    const withdrawnRootSnap: BlockSourceSnapshot = {
      ...snap,
      works: [
        ...snap.works,
        {
          ...snap.works[0]!,
          id: CHILD_WORK_ID,
          withdrawn: false,
        },
      ],
      collections: [
        {
          id: ROOT_COL_ID,
          parentId: null,
          name: 'root',
          order: 0,
          workIds: [],
          withdrawn: true,
        },
        {
          id: CHILD_COL_ID,
          parentId: ROOT_COL_ID,
          name: 'child',
          order: 0,
          workIds: [CHILD_WORK_ID],
          withdrawn: false,
        },
      ],
    };
    const makeCtx = () => ({
      snapshot: withdrawnRootSnap,
      page: withdrawnRootSnap.pages[0]!,
      instance: instance(),
      options: { locale: 'zh', purpose: 'review' as const, sha256Hex: hash },
      inputName: 'catalog',
      dependencies: new BlockDependencies(withdrawnRootSnap, hash),
      diagnostics: [],
    });
    expect(
      legacyCatalogMetadata(
        makeCtx(),
        catalogEntry({ target: { kind: 'page', pageId: 'P2' }, showCount: true }),
      ),
    ).toEqual({ showCount: true, count: 1 });
    expect(
      legacyCatalogMetadata(
        makeCtx(),
        catalogEntry({ target: { kind: 'page', pageId: 'P3' }, showCount: true }),
      ),
    ).toEqual({ showCount: true, count: null });
    // Withdrawn root with includeDescendants: true and zero active descendants returns null
    const noActiveChildSnap: BlockSourceSnapshot = {
      ...withdrawnRootSnap,
      collections: withdrawnRootSnap.collections.map((c) => ({ ...c, withdrawn: true })),
    };
    expect(
      legacyCatalogMetadata(
        { ...makeCtx(), snapshot: noActiveChildSnap },
        catalogEntry({ target: { kind: 'page', pageId: 'P2' }, showCount: true }),
      ),
    ).toEqual({ showCount: true, count: null });
  });

  it('PT-74: resolveFooterLinks falls back strictly target -> sourceLocale -> skip (no unrelated locale)', () => {
    const items = [
      { label: { en: 'Privacy' }, url: 'https://example.com/privacy' },
      { label: { 'zh-CN': '备案号' }, url: 'https://beian.miit.gov.cn/' },
    ];
    expect(resolveFooterLinks(items, 'ja', 'zh-CN')).toEqual([
      { label: '备案号', url: 'https://beian.miit.gov.cn/', icon: 'none' },
    ]);
    expect(resolveFooterLinks(items, 'en', 'zh-CN')).toEqual([
      { label: 'Privacy', url: 'https://example.com/privacy', icon: 'none' },
      { label: '备案号', url: 'https://beian.miit.gov.cn/', icon: 'none' },
    ]);
  });

  it('PT-76: acknowledgementContentSnapshot sorts assetFiles deterministically by (w, format)', () => {
    const filesA: AssetArtifactFile[] = [
      { path: 'assets/a-960.webp', w: 960, format: 'webp', bytes: 20, sha256: 'a'.repeat(64) },
      { path: 'assets/a-480.avif', w: 480, format: 'avif', bytes: 10, sha256: 'b'.repeat(64) },
      { path: 'assets/a-480.webp', w: 480, format: 'webp', bytes: 12, sha256: 'c'.repeat(64) },
    ];
    const filesB = [...filesA].reverse();
    const base = snapshot([page([])]);
    const snapA: BlockSourceSnapshot = { ...base, assetFiles: { A1: filesA } };
    const snapB: BlockSourceSnapshot = { ...base, assetFiles: { A1: filesB } };
    const depsA = new BlockDependencies(snapA, sha256Hex);
    depsA.consume('asset', 'A1');
    const depsB = new BlockDependencies(snapB, sha256Hex);
    depsB.consume('asset', 'A1');
    const binding = { type: 'assets' as const, assetIds: ['A1'] };
    const outA = acknowledgementContentSnapshot(snapA, depsA.finish(), binding, 1);
    const outB = acknowledgementContentSnapshot(snapB, depsB.finish(), binding, 1);
    expect(JSON.stringify(outA)).toBe(JSON.stringify(outB));
  });
});
