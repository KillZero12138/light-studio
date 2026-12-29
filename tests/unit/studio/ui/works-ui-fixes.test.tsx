/**
 * Works Management Wave 1 UI 回归测试：
 * 覆盖全部 12 项规范问题（W-07 / W-17 / W-30 / W-31 / W-32 / W-33 / W-34 / W-35 /
 * W-47 / W-53 / W-54 / W-58）及与 Wave 2 服务端契约的对齐。
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { setUiLanguage, workEditorMessages } from '../../../../apps/studio/src/ui/app/messages.js';
import { countGraphemes, TITLE_LIMIT } from '../../../../apps/studio/src/ui/app/title.js';
import {
  resolveTrashPurgeFailureMessage,
  resolveTrashRestoreFailureMessage,
} from '../../../../apps/studio/src/ui/components/asset-trash-copy.js';
import { StudioClientContext } from '../../../../apps/studio/src/ui/data/context.js';
import type {
  AssetSummaryView,
  CollectionSummaryView,
  WorkSummaryView,
} from '../../../../apps/studio/src/ui/data/types.js';
import {
  swapSiblings,
  treeRows,
} from '../../../../apps/studio/src/ui/features/collections/collections-model.js';
import { TopicAssignmentPanel } from '../../../../apps/studio/src/ui/features/collections/CollectionsPage.js';
import { CollectionsView } from '../../../../apps/studio/src/ui/features/collections/CollectionsView.js';
import { filterAssets } from '../../../../apps/studio/src/ui/features/library/library-filter.js';
import { LibraryView } from '../../../../apps/studio/src/ui/features/library/LibraryPage.js';
import { U3_COPY_TABLES } from '../../../../apps/studio/src/ui/features/library/u3-copy.js';
import { explainStudioFailure } from '../../../../apps/studio/src/ui/features/library/use-readonly-lock.js';
import {
  buildUnifiedMediaItems,
  collectPageReferencedWorks,
  filterUnifiedMediaItems,
  parseWorkContentToMeta,
} from '../../../../apps/studio/src/ui/features/media/media-unified-model.js';
import { MediaInspectorPane } from '../../../../apps/studio/src/ui/features/media/MediaInspectorPane.js';
import { MediaThumbImage } from '../../../../apps/studio/src/ui/features/media/MediaModals.js';
import { SeriesEditorView } from '../../../../apps/studio/src/ui/features/series-editor/SeriesEditorView.js';
import { WorkEditorView } from '../../../../apps/studio/src/ui/features/work-editor/WorkEditorView.js';
import { WorkRouteDispatcher } from '../../../../apps/studio/src/ui/features/work-editor/WorkRouteDispatcher.js';
import { WorksPage } from '../../../../apps/studio/src/ui/routes/WorksPage.js';
import { createElement, renderToStaticMarkup } from '../../../../apps/studio/src/ui/testing.js';
import { createClientFixture } from './client-fixture.js';
import { withImageStore } from './image-store-fixture.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '../../../../');
const CJK_OR_KANA = /[\u4e00-\u9fff\u3040-\u30ff]/u;

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function findTagByAttr(html: string, attrName: string, attrValue: string): string {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<[^>]*${attrName}="${escaped}"[^>]*>`, 'u'));
  return match?.[0] ?? '';
}

const ASSET_1: AssetSummaryView = {
  id: '01JD8Q2W3X4Y5Z6A7B8C9DA001',
  path: 'assets/originals/harbor.jpg',
  mime: 'image/jpeg',
  width: 1600,
  height: 1000,
  sha256: 'a'.repeat(64),
  title: '港湾晨光',
  titleLocalized: { 'zh-CN': '港湾晨光', en: 'Harbor Dawn', ja: '港の朝焼け' },
  locationName: { 'zh-CN': '青岛栈桥', en: 'Qingdao Pier' },
  text: { 'zh-CN': '海面微风', en: 'Calm harbor breeze' },
  focalPoint: { x: 0.25, y: 0.75 },
};

const ASSET_2: AssetSummaryView = {
  id: '01JD8Q2W3X4Y5Z6A7B8C9DA002',
  path: 'assets/originals/series-cover.jpg',
  mime: 'image/jpeg',
  width: 1200,
  height: 1800,
  sha256: 'b'.repeat(64),
  title: '雾凇组照首张',
};

const ASSET_VIDEO: AssetSummaryView = {
  id: '01JD8Q2W3X4Y5Z6A7B8C9DA003',
  path: 'assets/originals/clip.mp4',
  mime: 'video/mp4',
  width: 1920,
  height: 1080,
  sha256: 'c'.repeat(64),
  title: '海浪短片',
};

const WORK_SINGLE: WorkSummaryView = {
  id: '01JD8Q2W3X4Y5Z6A7B8C9DW001',
  kind: 'single',
  title: '港湾晨光',
  titleLocalized: { 'zh-CN': '港湾晨光', en: 'Harbor Dawn' },
  badge: 'idle',
  coverAssetId: ASSET_1.id,
  withdrawn: true,
};

const WORK_SERIES: WorkSummaryView = {
  id: '01JD8Q2W3X4Y5Z6A7B8C9DW002',
  kind: 'series',
  title: '冬日组曲',
  titleLocalized: { 'zh-CN': '冬日组曲', en: 'Winter Suite' },
  badge: 'idle',
  coverAssetId: ASSET_2.id,
  withdrawn: false,
};

const WORK_DANGLING_COVER: WorkSummaryView = {
  id: '01JD8Q2W3X4Y5Z6A7B8C9DW003',
  kind: 'single',
  title: '孤悬封面',
  badge: 'idle',
  coverAssetId: '01JD8Q2W3X4Y5Z6A7B8C9DA999',
};

afterEach(() => {
  setUiLanguage('zh-CN');
});

describe('W-07：单图创建防重复与初始化前门禁', () => {
  it('MediaInspectorPane 与 LibraryView 在 libraryLoaded=false 时禁用转为单图作品按钮', () => {
    const rawItem = buildUnifiedMediaItems({
      works: [],
      assets: [ASSET_1],
      assetById: new Map([[ASSET_1.id, ASSET_1]]),
      usageByAssetId: {},
      collectionsByWork: new Map(),
      seriesCounts: {},
      pageRefCounts: {},
      workMetaById: {},
      sourceLocale: 'zh-CN',
    })[0]!;

    const inspectorHtml = renderToStaticMarkup(
      withImageStore(
        createElement(MediaInspectorPane, {
          item: rawItem,
          assetById: new Map([[ASSET_1.id, ASSET_1]]),
          workMeta: null,
          workMetaLoading: false,
          assetDetail: null,
          collections: [],
          pageTitleListByWork: {},
          sourceLocale: 'zh-CN',
          readOnly: false,
          canRevealInFolder: false,
          busyAction: false,
          libraryLoaded: false,
          onOpenLightbox: () => undefined,
          onRevealAsset: () => undefined,
          onCreateSingle: () => Promise.resolve(),
          onSaveAssetMeta: () => Promise.resolve(true),
          onSaveWorkMeta: () => Promise.resolve(true),
          onToggleWorkCollection: () => Promise.resolve(),
          onOpenSwapPhoto: () => undefined,
          onOpenWorkEditor: () => undefined,
          onRequestDeleteWork: () => undefined,
        }),
      ),
    );
    expect(findTagByAttr(inspectorHtml, 'data-psb', 'mi-to-single-btn')).toContain('disabled');

    const libraryHtml = renderToStaticMarkup(
      withImageStore(
        createElement(LibraryView, {
          query: '',
          onQueryChange: () => undefined,
          kind: 'all',
          onKindChange: () => undefined,
          assets: [ASSET_1],
          filtered: [ASSET_1],
          usageById: {},
          onOpen: () => undefined,
          detail: { phase: 'idle' },
          onCloseDetail: () => undefined,
          works: [],
          selectedIds: [ASSET_1.id],
          onToggleSelect: () => undefined,
          onSelectAllFiltered: () => undefined,
          coverAssetId: null,
          onCoverChange: () => undefined,
          onCreateSeries: () => undefined,
          onCreateSingle: () => undefined,
          libraryLoaded: false,
          creating: false,
          createError: null,
          onClearSelection: () => undefined,
        }),
      ),
    );
    expect(findTagByAttr(libraryHtml, 'data-psb', 'library-batch-create-single')).toContain(
      'disabled',
    );
  });

  it('MediaHostPage.handleCreateSingle 保持 busyAction 直至 refreshData 与 onImported 完成且带 libraryLoaded 门禁', () => {
    const hostSrc = readRepoFile('apps/studio/src/ui/routes/MediaHostPage.tsx');
    expect(hostSrc).toContain('if (readOnly || busyAction || !libraryLoaded)');
    expect(hostSrc).toMatch(
      /handleCreateSingle[\s\S]*?try\s*\{[\s\S]*?await refreshData\(\);[\s\S]*?await props\.onImported\(\);[\s\S]*?\}\s*finally\s*\{[\s\S]*?setBusyAction\(false\);/u,
    );
  });
});

describe('W-17：多语言空 sourceLocale 不借用次语言且保存不写空串', () => {
  it('WorkEditorPage 使用 fallbackToFirst: false 并在保存时剔除空白次语言条目', () => {
    const src = readRepoFile('apps/studio/src/ui/features/work-editor/WorkEditorPage.tsx');
    expect(src).toContain('{ allowEmpty: true, fallbackToFirst: false }');
    expect(src).toContain('delete nextText[activeLocale];');
    expect(src).toContain('delete nextText[key];');
  });
});

describe('W-30：合集多语言空格输入、20 字素校验与重命名草稿复位', () => {
  it('CollectionsPage / CollectionsView / MediaModals 移除了 UTF-16 maxLength={20}，保留原始空格草稿并按字素数校验', () => {
    expect(countGraphemes('👨‍👩‍👧‍👦'.repeat(20))).toBe(TITLE_LIMIT);
    expect(countGraphemes('👨‍👩‍👧‍👦'.repeat(21))).toBeGreaterThan(TITLE_LIMIT);

    const colPageSrc = readRepoFile('apps/studio/src/ui/features/collections/CollectionsPage.tsx');
    expect(colPageSrc).toContain('copyRawLocalizedNames(renameLocalizedDraft)');
    expect(colPageSrc).toContain('countGraphemes(name) > TITLE_LIMIT');
    expect(colPageSrc).toContain('onResetRenameDraft={handleResetRenameDraft}');

    const colViewSrc = readRepoFile('apps/studio/src/ui/features/collections/CollectionsView.tsx');
    expect(colViewSrc).not.toContain('maxLength={20}');
    expect(colViewSrc).toContain('props.onResetRenameDraft()');
    expect(colViewSrc).toContain('renameOverLimitLocales');

    const modalsSrc = readRepoFile('apps/studio/src/ui/features/media/MediaModals.tsx');
    expect(modalsSrc).not.toContain('maxLength={20}');
    expect(modalsSrc).toContain('const titleGraphemes = countGraphemes(props.titleDraft);');
    expect(modalsSrc).toContain('const titleOverLimit = titleGraphemes > TITLE_LIMIT;');
  });
});

describe('W-31：WorkEditorPage 并发输入保留、保存中禁用控件、卸载守卫与网络异常兜底', () => {
  it('WorkEditorView 在 saving=true 时禁用编辑表单控件', () => {
    const html = renderToStaticMarkup(
      withImageStore(
        createElement(WorkEditorView, {
          lang: 'zh-CN',
          state: {
            status: 'ready',
            title: '港湾晨光',
            body: '备注',
            textValue: '说明',
            customFields: [{ key: 'year', label: '年份', value: '2026' }],
            savedTitle: '港湾晨光',
            savedBody: '备注',
            savedTextValue: '说明',
            savedCustomFields: [{ key: 'year', label: '年份', value: '2026' }],
            saving: true,
            outcome: null,
          },
          onTitleChange: () => undefined,
          onBodyChange: () => undefined,
          onTextChange: () => undefined,
          onCustomFieldsChange: () => undefined,
          onSave: () => undefined,
        }),
      ),
    );
    expect(findTagByAttr(html, 'data-psb', 'work-title-input')).toContain('disabled');
    expect(findTagByAttr(html, 'data-psb', 'work-caption-input')).toContain('disabled');
    expect(findTagByAttr(html, 'data-psb', 'work-add-custom-field')).toContain('disabled');
  });

  it('WorkEditorPage.onSave 比较保存前快照、检查 aliveRef 并在 .catch() 中重置 saving', () => {
    const src = readRepoFile('apps/studio/src/ui/features/work-editor/WorkEditorPage.tsx');
    expect(src).toContain('prev === snapDraftTitleLocalized ? nextSavedTitleLocalized : prev');
    expect(src).toContain('prev === snapDraftText ? updatedMap : prev');
    expect(src).toContain('prev === snapPendingAssetId ? null : prev');
    expect(src).toContain('if (!aliveRef.current)');
    expect(src).toMatch(/\.saveWork\(props\.workId,\s*patch\)[\s\S]*?\.catch\(\(\)\s*=>/u);
  });
});

describe('W-32：WorkMetaCacheEntry 缓存多语言字段与未就绪禁用门禁', () => {
  it('parseWorkContentToMeta 解析并缓存 titleLocalized 与 sceneNotesLocalized', () => {
    const meta = parseWorkContentToMeta(
      WORK_SERIES.id,
      {
        kind: 'series',
        title: '冬日组曲',
        titleLocalized: { 'zh-CN': '冬日组曲', en: 'Winter Suite' },
        members: [ASSET_1.id, ASSET_2.id],
        sceneNotes: { [ASSET_1.id]: '第一帧' },
        sceneNotesLocalized: {
          [ASSET_1.id]: { 'zh-CN': '第一帧', en: 'Frame one' },
        },
        withdrawn: true,
      },
      '备注',
    );
    expect(meta.titleLocalized).toEqual({ 'zh-CN': '冬日组曲', en: 'Winter Suite' });
    expect(meta.sceneNotesLocalized).toEqual({
      [ASSET_1.id]: { 'zh-CN': '第一帧', en: 'Frame one' },
    });
    expect(meta.withdrawn).toBe(true);
  });

  it('MediaInspectorPane 在 workMetaLoading=true 或 workMeta=null 时禁用 + 添加字段并移除二次竞态拉取', () => {
    const workItem = buildUnifiedMediaItems({
      works: [WORK_SINGLE],
      assets: [ASSET_1],
      assetById: new Map([[ASSET_1.id, ASSET_1]]),
      usageByAssetId: { [ASSET_1.id]: { singleWorkId: WORK_SINGLE.id, seriesWorkIds: [] } },
      collectionsByWork: new Map(),
      seriesCounts: {},
      pageRefCounts: {},
      workMetaById: {},
      sourceLocale: 'zh-CN',
    })[0]!;

    const html = renderToStaticMarkup(
      withImageStore(
        createElement(MediaInspectorPane, {
          item: workItem,
          assetById: new Map([[ASSET_1.id, ASSET_1]]),
          workMeta: null,
          workMetaLoading: true,
          assetDetail: null,
          collections: [],
          pageTitleListByWork: {},
          sourceLocale: 'zh-CN',
          readOnly: false,
          canRevealInFolder: false,
          busyAction: false,
          onOpenLightbox: () => undefined,
          onRevealAsset: () => undefined,
          onCreateSingle: () => Promise.resolve(),
          onSaveAssetMeta: () => Promise.resolve(true),
          onSaveWorkMeta: () => Promise.resolve(true),
          onToggleWorkCollection: () => Promise.resolve(),
          onOpenSwapPhoto: () => undefined,
          onOpenWorkEditor: () => undefined,
          onRequestDeleteWork: () => undefined,
        }),
      ),
    );
    expect(findTagByAttr(html, 'data-psb', 'mi-cf-add-btn')).toContain('disabled');

    const src = readRepoFile('apps/studio/src/ui/features/media/MediaInspectorPane.tsx');
    expect(src).not.toContain('getWorkContent(');
    expect(src).toContain(
      'const workMetaReady = props.workMeta !== null && !props.workMetaLoading;',
    );
  });
});

describe('W-33：WorkRouteDispatcher 探测真实 kind 与外部只读锁透传', () => {
  it('WorkRouteDispatcher 在 knownKind 缺失时先进入探测态而非误挂单图编辑页，已知 series 时直达组照页', () => {
    const client = createClientFixture();
    const probingHtml = renderToStaticMarkup(
      withImageStore(
        createElement(
          StudioClientContext.Provider,
          { value: client },
          createElement(WorkRouteDispatcher, {
            workId: WORK_SERIES.id,
            assets: [ASSET_2],
            works: [],
          }),
        ),
      ),
    );
    expect(probingHtml).toContain('data-psb="work-route-probing"');
    expect(probingHtml).not.toContain('data-psb="work-editor-toolbar"');

    const seriesHtml = renderToStaticMarkup(
      withImageStore(
        createElement(
          StudioClientContext.Provider,
          { value: client },
          createElement(WorkRouteDispatcher, {
            workId: WORK_SERIES.id,
            knownKind: 'series',
            assets: [ASSET_2],
            works: [WORK_SERIES],
            sourceLocale: 'en',
            locales: ['en', 'zh-CN'],
            readOnly: true,
          }),
        ),
      ),
    );
    expect(seriesHtml).toContain('data-psb="series-editor"');
  });

  it('StudioApp 将 isAiTakeoverLocked 透传给 WorkRouteDispatcher 与 CollectionsPage 并接入 useReadOnlyLock', () => {
    const appSrc = readRepoFile('apps/studio/src/ui/app/StudioApp.tsx');
    expect(appSrc).toContain('<WorkRouteDispatcher');
    expect(appSrc).toContain('readOnly={isAiTakeoverLocked}');

    for (const rel of [
      'apps/studio/src/ui/features/work-editor/WorkEditorPage.tsx',
      'apps/studio/src/ui/features/series-editor/SeriesEditorPage.tsx',
      'apps/studio/src/ui/features/collections/CollectionsPage.tsx',
    ]) {
      expect(readRepoFile(rel), rel).toContain('useReadOnlyLock(client, props.readOnly === true)');
    }
  });
});

describe('W-34：页面引用探测、安全删除顺序、合集弹窗报错与素材库健壮性', () => {
  it('collectPageReferencedWorks 覆盖 links、blockLink、system.legacyPayload 与 v1 modules', () => {
    const frontmatter: Record<string, unknown> = {
      title: '首页',
      layout: {
        blocks: [
          {
            source: 'design',
            blockLink: { type: 'work', workId: 'W_BLOCKLINK' },
            bindings: {
              nav: {
                type: 'links',
                entries: [
                  { label: { 'zh-CN': '看图' }, target: { type: 'work', workId: 'W_LINK' } },
                ],
              },
              navLegacy: {
                type: 'links',
                items: [
                  { label: { 'zh-CN': '旧链' }, target: { type: 'work', workId: 'W_LINK_LEGACY' } },
                ],
              },
              workMeta: {
                type: 'entity-field',
                entity: 'work',
                id: 'W_ENTITY_FIELD',
                field: 'title',
              },
            },
          },
          {
            source: 'system',
            legacyPayload: { workId: 'W_LEGACY_SYS', workIds: ['W_LEGACY_LIST'] },
          },
        ],
      },
      modules: [{ kind: 'work-grid', workIds: ['W_V1_MOD'] }],
    };
    const refs = collectPageReferencedWorks(frontmatter, new Map());
    expect(refs.has('W_BLOCKLINK')).toBe(true);
    expect(refs.has('W_LINK')).toBe(true);
    expect(refs.has('W_LINK_LEGACY')).toBe(true);
    expect(refs.has('W_ENTITY_FIELD')).toBe(true);
    expect(refs.has('W_LEGACY_SYS')).toBe(true);
    expect(refs.has('W_LEGACY_LIST')).toBe(true);
    expect(refs.has('W_V1_MOD')).toBe(true);
  });

  it('TopicAssignmentPanel：single 模式不隐藏组照封面图，且在 single/series 模式排除 video/* 素材', () => {
    const html = renderToStaticMarkup(
      withImageStore(
        createElement(
          StudioClientContext.Provider,
          { value: createClientFixture() },
          createElement(TopicAssignmentPanel, {
            collectionId: '01JD8Q2W3X4Y5Z6A7B8C9DC001',
            assignedWorkIds: [],
            works: [WORK_SINGLE, WORK_SERIES],
            assets: [ASSET_1, ASSET_2, ASSET_VIDEO],
          }),
        ),
      ),
    );
    expect(html).toContain('class="col-topic-panel"');
    const colPageSrc = readRepoFile('apps/studio/src/ui/features/collections/CollectionsPage.tsx');
    expect(colPageSrc).toContain(".filter((work) => work.kind === 'single')");
    expect(colPageSrc).toContain("asset.mime.startsWith('image/')");
    // executeDeleteWithStrategy 失败封闭
    expect(colPageSrc).toContain('if (!stateRes.ok)');
  });

  it('MediaHostPage 先删单图再改合集，LibraryPage 带 detailSeqRef / boolean 返回 / 选片回滚 / assetId 直传', () => {
    const hostSrc = readRepoFile('apps/studio/src/ui/routes/MediaHostPage.tsx');
    const delIdx = hostSrc.indexOf('const delRes = await client.deleteWork(singleId)');
    const saveColIdx = hostSrc.indexOf('const colRes = await client.saveCollection(col.id,');
    expect(delIdx).toBeGreaterThan(-1);
    expect(saveColIdx).toBeGreaterThan(delIdx);

    const colViewSrc = readRepoFile('apps/studio/src/ui/features/collections/CollectionsView.tsx');
    expect(colViewSrc).toContain('removedCollectionIds');
    expect(colViewSrc).toContain('outcome.error');

    const libSrc = readRepoFile('apps/studio/src/ui/features/library/LibraryPage.tsx');
    expect(libSrc).toContain('detailSeqRef');
    expect(libSrc).toContain('cullingSeqRef');
    expect(libSrc).toContain('Promise<boolean>');
    expect(libSrc).toContain('props.onCreateSingle?.(assetId)');
    expect(libSrc).toContain('props.onCreateSingle?.(current.id)');
  });
});

describe('W-35：回收站 single-asset-conflict 恢复文案与 purge 错误映射（四语）', () => {
  it('四语覆盖 single-asset-conflict（含/不含 conflictingWorkId）及 purge locked / not-found，且 en 零中日文', () => {
    for (const loc of ['zh-CN', 'zh-TW', 'en', 'ja'] as const) {
      setUiLanguage(loc);
      const withId = resolveTrashRestoreFailureMessage(
        loc,
        'precondition',
        'single-asset-conflict',
        'W_CONFLICT_01',
      );
      const withoutId = resolveTrashRestoreFailureMessage(
        loc,
        'precondition',
        'single-asset-conflict',
      );
      const purgeLocked = resolveTrashPurgeFailureMessage(loc, 'locked', undefined);
      const purgeMissing = resolveTrashPurgeFailureMessage(loc, 'precondition', 'not-found');
      const studioConflict = explainStudioFailure({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'single-asset-conflict' },
      });

      expect(withId).toContain('W_CONFLICT_01');
      expect(withoutId.trim().length).toBeGreaterThan(0);
      expect(purgeLocked.trim().length).toBeGreaterThan(0);
      expect(purgeMissing.trim().length).toBeGreaterThan(0);
      expect(studioConflict.trim().length).toBeGreaterThan(0);

      if (loc === 'en') {
        expect(withId).not.toMatch(CJK_OR_KANA);
        expect(withoutId).not.toMatch(CJK_OR_KANA);
        expect(purgeLocked).not.toMatch(CJK_OR_KANA);
        expect(purgeMissing).not.toMatch(CJK_OR_KANA);
        expect(studioConflict).not.toMatch(CJK_OR_KANA);
      }
    }
  });
});

describe('W-47：Markdown body 字段四语明确标注为本地工作台备注（不随页面公开）', () => {
  it('u3-copy / WorkEditorView / SeriesEditorView 四语明确区分本地留档备注，且 en 零中日文', () => {
    expect(U3_COPY_TABLES['zh-CN'].editors.detailStoryLabel).toContain('仅本地留档');
    expect(U3_COPY_TABLES['zh-TW'].editors.detailStoryLabel).toContain('僅本機留檔');
    expect(U3_COPY_TABLES.en.editors.detailStoryLabel.toLowerCase()).toContain('not published');
    expect(U3_COPY_TABLES.en.editors.detailStoryLabel).not.toMatch(CJK_OR_KANA);
    expect(U3_COPY_TABLES.ja.editors.detailStoryLabel).toContain('公開ページ非表示');

    expect(workEditorMessages['zh-CN'].bodyLabel).toContain('仅本地留档');
    expect(workEditorMessages['zh-TW'].bodyLabel).toContain('僅本機留檔');
    expect(workEditorMessages.en.bodyLabel.toLowerCase()).toContain('not published');
    expect(workEditorMessages.en.bodyLabel).not.toMatch(CJK_OR_KANA);
    expect(workEditorMessages.ja.bodyLabel).toContain('公開ページ非表示');

    const workHtml = renderToStaticMarkup(
      withImageStore(
        createElement(WorkEditorView, {
          lang: 'en',
          state: {
            status: 'ready',
            title: 'Harbor',
            body: '',
            savedTitle: 'Harbor',
            savedBody: '',
            saving: false,
            outcome: null,
          },
          onTitleChange: () => undefined,
          onBodyChange: () => undefined,
          onSave: () => undefined,
        }),
      ),
    );
    expect(workHtml.toLowerCase()).toContain('not published');
    expect(workHtml).not.toMatch(CJK_OR_KANA);
  });
});

describe('W-53：组照解散守卫与真实错误、主语言透传、资产合并与焦点回退', () => {
  it('SeriesEditorView 在 dissolve failed 无 paths 时展示真实 detail 而非误报 dissolveBlocked', () => {
    const html = renderToStaticMarkup(
      withImageStore(
        createElement(SeriesEditorView, {
          assets: [{ id: ASSET_1.id, title: ASSET_1.title }],
          state: {
            status: 'ready',
            draft: { title: '冬日组曲', members: [ASSET_1.id], coverAssetId: null },
            saved: { title: '冬日组曲', members: [ASSET_1.id], coverAssetId: null },
            saving: false,
            outcome: null,
            dissolve: {
              phase: 'failed',
              errorKind: 'locked',
              detail: '当前站点已被锁定，无法解散',
            },
          },
          onTitleChange: () => undefined,
          onMoveMember: () => undefined,
          onSetCover: () => undefined,
          onCoverFollowsFirst: () => undefined,
          onRemoveMember: () => undefined,
          onSave: () => undefined,
          onArmDissolve: () => undefined,
          onCancelDissolve: () => undefined,
          onDissolve: () => undefined,
        }),
      ),
    );
    expect(html).toContain('当前站点已被锁定，无法解散');
    expect(html).not.toContain('这组作品仍被页面引用');
  });

  it('SeriesEditorPage 解散前跳过离开拦截、两端合并新增 stateAssets 且 FocalPointEditor 失败自动回退', () => {
    const seriesSrc = readRepoFile(
      'apps/studio/src/ui/features/series-editor/SeriesEditorPage.tsx',
    );
    expect(seriesSrc).toContain('skipRouteGuardRef.current = true;');
    expect(seriesSrc).toContain('for (const asset of stateAssets)');
    expect(seriesSrc).toContain('explainStudioFailure(result)');

    const workSrc = readRepoFile('apps/studio/src/ui/features/work-editor/WorkEditorPage.tsx');
    expect(workSrc).toContain('for (const asset of stateAssets)');
    expect(workSrc).toContain('explainStudioFailure(result)');

    const adjSrc = readRepoFile('apps/studio/src/ui/features/media/MediaAdjustmentControls.tsx');
    expect(adjSrc).toContain('if (aliveRef.current && ok === false)');
    expect(adjSrc).toContain('setOptimistic((prev) => (prev === entry ? null : prev))');
  });
});

describe('W-54：多语言检索、withdrawn 透传、同序重排、显式封面、模态只读与缩略图防护', () => {
  it('全部多语言搜索与 withdrawn/悬空封面/video 防护生效', () => {
    // 1. library-filter 搜索多语言标题/地点/说明
    expect(filterAssets([ASSET_1, ASSET_2], 'Harbor Dawn', 'all')).toHaveLength(1);
    expect(filterAssets([ASSET_1, ASSET_2], 'Qingdao Pier', 'all')).toHaveLength(1);
    expect(filterAssets([ASSET_1, ASSET_2], 'Calm harbor breeze', 'all')).toHaveLength(1);

    // 2. media-unified-model 搜索多语言标题、透传 WorkSummary.withdrawn、校验悬空封面
    const assetById = new Map([
      [ASSET_1.id, ASSET_1],
      [ASSET_2.id, ASSET_2],
    ]);
    const items = buildUnifiedMediaItems({
      works: [WORK_SINGLE, WORK_SERIES, WORK_DANGLING_COVER],
      assets: [ASSET_1, ASSET_2],
      assetById,
      usageByAssetId: { [ASSET_1.id]: { singleWorkId: WORK_SINGLE.id, seriesWorkIds: [] } },
      collectionsByWork: new Map(),
      seriesCounts: {},
      pageRefCounts: {},
      workMetaById: {},
      sourceLocale: 'zh-CN',
    });
    const singleItem = items.find((i) => i.work?.id === WORK_SINGLE.id)!;
    const danglingItem = items.find((i) => i.work?.id === WORK_DANGLING_COVER.id)!;
    expect(singleItem.withdrawn).toBe(true);
    expect(danglingItem.coverAssetId).toBeNull();

    const filteredByEn = filterUnifiedMediaItems(items, {
      kind: 'all',
      status: 'all',
      aspect: 'all',
      query: 'Winter Suite',
    });
    expect(filteredByEn.map((i) => i.work?.id)).toEqual([WORK_SERIES.id]);

    // 3. swapSiblings 在相同 order 时先归一化再交换（绝不跳 2 格）
    const equalOrderCols: CollectionSummaryView[] = [
      { id: 'C1', parentId: null, name: 'A', order: 0, memberCount: 0, workIds: [] },
      { id: 'C2', parentId: null, name: 'B', order: 0, memberCount: 0, workIds: [] },
      { id: 'C3', parentId: null, name: 'C', order: 0, memberCount: 0, workIds: [] },
    ];
    const patches = swapSiblings(equalOrderCols, 'C1', 'down');
    const orderById = new Map(equalOrderCols.map((c) => [c.id, c.order]));
    for (const p of patches) {
      orderById.set(p.id, p.order);
    }
    const sortedAfter = [...equalOrderCols]
      .map((c) => ({ id: c.id, order: orderById.get(c.id)! }))
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    expect(sortedAfter).toEqual([
      { id: 'C2', order: 0 },
      { id: 'C1', order: 1 },
      { id: 'C3', order: 2 },
    ]);

    // 4. MediaThumbImage 对 video/* 不渲染 <img>
    const videoThumbHtml = renderToStaticMarkup(
      withImageStore(
        createElement(MediaThumbImage, {
          assetId: ASSET_VIDEO.id,
          alt: ASSET_VIDEO.title,
          mime: ASSET_VIDEO.mime,
        }),
      ),
    );
    expect(videoThumbHtml).not.toContain('<img');
    expect(videoThumbHtml).toContain('media-card-placeholder');
  });

  it('CollectionsView 与 WorksPage 直接展示 withdrawn 徽标；编辑器超限语言标签带 is-over-limit 提示', () => {
    const col: CollectionSummaryView = {
      id: 'C_WITHDRAWN',
      parentId: null,
      name: '草稿合集',
      order: 0,
      memberCount: 1,
      workIds: [WORK_SINGLE.id],
      withdrawn: true,
    };
    const colHtml = renderToStaticMarkup(
      withImageStore(
        createElement(CollectionsView, {
          rows: treeRows([col]),
          works: [{ id: WORK_SINGLE.id, title: WORK_SINGLE.title }],
          workSummaries: [WORK_SINGLE],
          assets: [ASSET_1],
          selectedId: col.id,
          selected: {
            id: col.id,
            name: col.name,
            parentId: null,
            parentName: null,
            workIds: [WORK_SINGLE.id],
          },
          onSelect: () => undefined,
          createName: '',
          onCreateNameChange: () => undefined,
          createParentId: '',
          onCreateParentChange: () => undefined,
          createParentOptions: [],
          onCreate: () => undefined,
          creating: false,
          createError: null,
          renameDraft: col.name,
          onRenameDraftChange: () => undefined,
          onRename: () => undefined,
          reparentDraft: '',
          onReparentDraftChange: () => undefined,
          reparentOptions: [],
          onReparent: () => undefined,
          onMove: () => undefined,
          opSaving: false,
          outcome: null,
          deleteState: { phase: 'idle' },
          onArmDelete: () => undefined,
          onCancelDelete: () => undefined,
          onDelete: () => undefined,
        }),
      ),
    );
    expect(colHtml).toContain('data-psb="collection-withdrawn-badge"');
    expect(colHtml).toContain('data-psb="collection-work-withdrawn"');

    const client = createClientFixture();
    const worksHtml = renderToStaticMarkup(
      withImageStore(
        createElement(
          StudioClientContext.Provider,
          { value: client },
          createElement(WorksPage, {
            client,
            works: [WORK_SINGLE],
            total: 1,
            assets: [ASSET_1],
            onChanged: () => undefined,
          }),
        ),
      ),
    );
    expect(worksHtml).toContain('已撤下');

    const overLimitWorkHtml = renderToStaticMarkup(
      withImageStore(
        createElement(WorkEditorView, {
          lang: 'zh-CN',
          sourceLocale: 'zh-CN',
          locales: ['zh-CN', 'en'],
          activeLocale: 'zh-CN',
          onLocaleChange: () => undefined,
          titleLocalized: { en: 'A'.repeat(25) },
          state: {
            status: 'ready',
            title: '正常标题',
            body: '',
            savedTitle: '正常标题',
            savedBody: '',
            saving: false,
            outcome: null,
          },
          onTitleChange: () => undefined,
          onBodyChange: () => undefined,
          onSave: () => undefined,
        }),
      ),
    );
    expect(overLimitWorkHtml).toContain('is-over-limit');
  });

  it('关键交互防抖/防穿透/只读透传/返回守卫均已就位', () => {
    const appSrc = readRepoFile('apps/studio/src/ui/app/StudioApp.tsx');
    expect(appSrc).toContain('data-href={secondaryContext.backHash}');
    expect(appSrc).toContain('new CustomEvent(BEFORE_ROUTE_CHANGE');

    const seriesViewSrc = readRepoFile(
      'apps/studio/src/ui/features/series-editor/SeriesEditorView.tsx',
    );
    expect(seriesViewSrc).toContain("closest('input, textarea, select')");

    const colViewSrc = readRepoFile('apps/studio/src/ui/features/collections/CollectionsView.tsx');
    expect(colViewSrc).toContain(
      '!event.currentTarget.contains(event.relatedTarget as Node | null)',
    );

    const inspectorSrc = readRepoFile('apps/studio/src/ui/features/media/MediaInspectorPane.tsx');
    expect(inspectorSrc).toContain('savingMemberActionRef');

    const hostSrc = readRepoFile('apps/studio/src/ui/routes/MediaHostPage.tsx');
    expect(hostSrc).toContain('setFailedWorkIds({})');
    expect(hostSrc).toContain('const visiblePhotoAssets = useMemo');
  });
});

describe('W-58：打开弹窗响应语言切换、只读元数据跟随 activeLocale 与批量反馈', () => {
  it('WorkEditorView 与 SeriesEditorView 按 activeLocale 展示只读 locationName / assetText（空时回退 sourceLocale）', () => {
    const workEnHtml = renderToStaticMarkup(
      withImageStore(
        createElement(WorkEditorView, {
          lang: 'zh-CN',
          sourceLocale: 'zh-CN',
          locales: ['zh-CN', 'en'],
          activeLocale: 'en',
          media: {
            photo: {
              assetId: ASSET_1.id,
              width: 1600,
              height: 1000,
              mime: 'image/jpeg',
              path: ASSET_1.path,
              sha256: ASSET_1.sha256,
              locationName: { 'zh-CN': '青岛栈桥', en: 'Qingdao Pier' },
              assetText: { 'zh-CN': '海面微风', en: 'Calm harbor breeze' },
            },
            strip: [],
            usages: [],
          },
          state: {
            status: 'ready',
            title: '港湾晨光',
            body: '',
            savedTitle: '港湾晨光',
            savedBody: '',
            saving: false,
            outcome: null,
          },
          onTitleChange: () => undefined,
          onBodyChange: () => undefined,
          onSave: () => undefined,
        }),
      ),
    );
    expect(workEnHtml).toContain('Qingdao Pier');
    expect(workEnHtml).toContain('Calm harbor breeze');

    const seriesEnHtml = renderToStaticMarkup(
      withImageStore(
        createElement(SeriesEditorView, {
          sourceLocale: 'zh-CN',
          locales: ['zh-CN', 'en'],
          activeLocale: 'en',
          assets: [
            {
              id: ASSET_1.id,
              title: ASSET_1.title,
              locationName: { 'zh-CN': '青岛栈桥', en: 'Qingdao Pier' },
              path: ASSET_1.path,
              sha256: ASSET_1.sha256,
            },
          ],
          state: {
            status: 'ready',
            draft: { title: '冬日组曲', members: [ASSET_1.id], coverAssetId: null },
            saved: { title: '冬日组曲', members: [ASSET_1.id], coverAssetId: null },
            saving: false,
            outcome: null,
            dissolve: { phase: 'idle' },
          },
          onTitleChange: () => undefined,
          onMoveMember: () => undefined,
          onSetCover: () => undefined,
          onCoverFollowsFirst: () => undefined,
          onRemoveMember: () => undefined,
          onSave: () => undefined,
          onArmDissolve: () => undefined,
          onCancelDissolve: () => undefined,
          onDissolve: () => undefined,
        }),
      ),
    );
    expect(seriesEnHtml).toContain('Qingdao Pier');
  });

  it('打开中的弹窗订阅 useUiLanguage，MediaHostPage 批量撤下显示成功/失败计数且原片删除用 explainStudioFailure', () => {
    const worksSrc = readRepoFile('apps/studio/src/ui/routes/WorksPage.tsx');
    expect((worksSrc.match(/useUiLanguage\(\)/g) ?? []).length).toBeGreaterThanOrEqual(3);

    const libSrc = readRepoFile('apps/studio/src/ui/features/library/LibraryPage.tsx');
    expect((libSrc.match(/useUiLanguage\(\)/g) ?? []).length).toBeGreaterThanOrEqual(3);

    const hostSrc = readRepoFile('apps/studio/src/ui/routes/MediaHostPage.tsx');
    expect(hostSrc).toContain('batchWithdrawnPartial');
    expect(hostSrc).toContain('explainStudioFailure(result)');
  });
});
