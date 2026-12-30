import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  enMessages,
  jaMessages,
  setUiLanguage,
  zhCNMessages,
  zhTWMessages,
} from '../../../../apps/studio/src/ui/app/messages.js';
import type {
  BlockManifestView,
  CompositionView,
} from '../../../../apps/studio/src/ui/features/page-editor/block-editor-model.js';
import {
  acquireBlockThumbUrl,
  blockThumbCacheKey,
  clearBlockThumbCache,
  releaseBlockThumbUrl,
} from '../../../../apps/studio/src/ui/features/page-editor/block-thumb-cache.js';
import { EDITOR_COPY } from '../../../../apps/studio/src/ui/features/page-editor/block-editor-copy.js';
import {
  addressIssue,
  stepTwoReady,
} from '../../../../apps/studio/src/ui/features/page-create/page-create-model.js';
import { PageCreateWizard } from '../../../../apps/studio/src/ui/features/page-create/PageCreateWizard.js';
import { SiteFooterDialog } from '../../../../apps/studio/src/ui/features/navigation/BoardDialogs.js';
import { CreatePageFromTemplateModal } from '../../../../apps/studio/src/ui/features/template-library/CreatePageFromTemplateModal.js';
import { TargetPagePickerModal } from '../../../../apps/studio/src/ui/features/template-library/TargetPagePickerModal.js';
import { StyleSwapDialog } from '../../../../apps/studio/src/ui/features/template-library/StyleSwapDialog.js';
import { TEMPLATE_LIBRARY_TABLES } from '../../../../apps/studio/src/ui/features/template-library/template-library-messages.js';
import type {
  PageSummaryView,
  ProjectView,
  SiteTemplateSummaryView,
} from '../../../../apps/studio/src/ui/data/types.js';
import { createElement, renderToStaticMarkup } from '../../../../apps/studio/src/ui/testing.js';
import { createClientFixture } from './client-fixture.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '../../../../');
const readRepoFile = (relPath: string): string =>
  fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');

const HOME_ID = '01JH8SE0000000000000000P01';
const GALLERY_ID = '01JH8SE0000000000000000P02';
const ABOUT_ID = '01JH8SE0000000000000000P03';
const PRESET_ID = '01JH8SE0000000000000000P04';

const SAMPLE_PAGES: readonly PageSummaryView[] = [
  {
    id: HOME_ID,
    kind: 'home',
    title: '首页',
    intro: {},
    parentId: null,
    order: 0,
    inNavigation: true,
    withdrawn: false,
  },
  {
    id: GALLERY_ID,
    kind: 'gallery',
    title: '作品集',
    intro: {},
    parentId: null,
    order: 1,
    inNavigation: true,
    withdrawn: false,
  },
  {
    id: ABOUT_ID,
    kind: 'about',
    title: '关于',
    intro: {},
    parentId: null,
    order: 2,
    inNavigation: false,
    withdrawn: false,
  },
  {
    id: PRESET_ID,
    kind: 'detail-preset',
    title: '详情预设',
    intro: {},
    parentId: null,
    order: 3,
    inNavigation: false,
    withdrawn: false,
  },
];

const GALLERY_BLOCK: BlockManifestView = {
  origin: 'official',
  family: { id: 'swiss-editorial', version: '1.0.0', digest: 'd1' },
  blockId: 'gallery-grid',
  version: '1.0.0',
  digest: 'bd-1',
  manifest: {
    id: 'gallery-grid',
    version: '1.0.0',
    styleFamilyId: 'swiss-editorial',
    pageKinds: ['gallery'],
    name: { 'zh-CN': '画廊网格', en: 'Gallery Grid' },
    category: 'gallery',
    inputs: [],
    variants: [{ id: 'default', name: { 'zh-CN': '标准', en: 'Default' } }],
  },
};

const PRESET_ONLY_COMPOSITION: CompositionView = {
  family: { id: 'swiss-editorial', version: '1.0.0', digest: 'd1' },
  compositionId: '01JH8SE0000000000000000C01',
  version: '1.0.0',
  digest: 'cd-1',
  recipe: {
    schemaVersion: 1,
    id: '01JH8SE0000000000000000C01',
    version: '1.0.0',
    styleFamilyId: 'swiss-editorial',
    preview: '',
    pageKinds: ['detail-preset'],
    name: { 'zh-CN': '仅详情预设', en: 'Preset Only' },
    chrome: { navigation: 'auto', footer: 'auto' },
    entries: [],
  },
};

const SAMPLE_STARTER: SiteTemplateSummaryView = {
  id: 'starter-editorial',
  category: 'editorial',
  styleFamilyId: 'swiss-editorial',
  defaultTheme: {
    palette: 'paper',
    fontPair: 'sans-modern',
    radiusTier: 'sharp',
    buttonKit: 'minimal-rail',
    scalePreset: 'standard',
  },
  name: { 'zh-CN': '编辑风起步站', en: 'Editorial Starter' },
  description: { 'zh-CN': '适合摄影作品集', en: 'Portfolio starter' },
  pageCount: 3,
  pages: [{ kind: 'home', title: '首页', blockIds: ['gallery-grid'] }],
};

const SAMPLE_PROJECT: ProjectView = {
  schemaVersion: 2,
  site: {
    name: 'Test Studio',
    author: 'Test',
    favicon: null,
    basePath: '/',
    sourceLocale: 'zh-CN',
    locales: ['zh-CN', 'en'],
    footer: { 'zh-CN': '© 2026 测试' },
    theme: { palette: 'darkroom' },
  },
  settings: { params: { enabled: true } },
  navigation: [],
  addresses: {
    'zh-CN': {
      [HOME_ID]: 'index',
      [GALLERY_ID]: 'portfolio',
      [ABOUT_ID]: 'bio',
    },
  },
};

afterEach(() => {
  clearBlockThumbCache();
  setUiLanguage('zh-CN');
  vi.restoreAllMocks();
});

describe('Wave 2 Studio UI audit fixes (PT-19..PT-23, PT-60..PT-70, PT-77)', () => {
  it('PT-60: acquireBlockThumbUrl does not evict or return revoked blob URLs during concurrent bursts', async () => {
    const revoked = new Set<string>();
    let seq = 0;
    const origCreate = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => `blob:test-${++seq}`);
    const origRevoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revoked.add(url);
    });
    try {
      const resolvers = new Map<string, (blob: Blob | null) => void>();
      const client = {
        ...createClientFixture(),
        blockThumb: (req: { readonly blockId: string }) =>
          new Promise<Blob | null>((resolve) => {
            resolvers.set(req.blockId, resolve);
          }),
      };
      const requests = Array.from({ length: 165 }, (_, index) => ({
        familyId: 'swiss-editorial',
        blockId: `block-${index}`,
        version: '1.0.0',
        tone: 'dark' as const,
        origin: 'official' as const,
      }));
      const acquisitions = requests.map((req) => acquireBlockThumbUrl(client, req));
      for (const req of requests) {
        resolvers.get(req.blockId)?.(new Blob(['img'], { type: 'image/webp' }));
      }
      const urls = await Promise.all(acquisitions);
      expect(urls.every((url) => url !== null && !revoked.has(url))).toBe(true);
      for (const req of requests) {
        releaseBlockThumbUrl(blockThumbCacheKey(req));
      }
    } finally {
      origCreate.mockRestore();
      origRevoke.mockRestore();
    }
  });

  it('PT-66 / SRV-04: addressIssue rejects slashes on root pages, checks first-segment reserved words, and compares taken case-insensitively', () => {
    expect(addressIssue('foo/bar', [])).toBe('format');
    expect(addressIssue('foo/bar', [], { isChild: true })).toBe(null);
    expect(addressIssue('index/sub', [], { isChild: true })).toBe('reserved');
    expect(addressIssue('about/team', [], { isChild: true })).toBe('reserved');
    expect(addressIssue('works/2025', [], { isChild: true })).toBe('reserved');
    expect(addressIssue('portfolio', ['Portfolio'])).toBe('taken');
    expect(
      stepTwoReady(
        {
          kind: 'custom',
          title: 'Sub',
          address: 'parent/sub',
          addressTouched: true,
          parentId: null,
          orderText: '',
          inNavigation: false,
        },
        [],
      ),
    ).toBe(false);
    expect(
      stepTwoReady(
        {
          kind: 'custom',
          title: 'Sub',
          address: 'parent/sub',
          addressTouched: true,
          parentId: GALLERY_ID,
          orderText: '',
          inNavigation: false,
        },
        [],
      ),
    ).toBe(true);
  });

  it('PT-66: PageCreateWizard excludes home and detail-preset from parentOptions', () => {
    const html = renderToStaticMarkup(
      createElement(PageCreateWizard, {
        client: createClientFixture(),
        pages: SAMPLE_PAGES,
        addresses: SAMPLE_PROJECT.addresses,
        sourceLocale: 'zh-CN',
        open: true,
        onClose: vi.fn(),
        onCreated: vi.fn(),
      }),
    );
    expect(html).not.toContain(`value="${HOME_ID}"`);
    expect(html).not.toContain(`value="${PRESET_ID}"`);
  });

  it('PT-63: TargetPagePickerModal excludes detail-preset and incompatible pageKinds', () => {
    const html = renderToStaticMarkup(
      createElement(TargetPagePickerModal, {
        open: true,
        mode: 'add-block',
        targetName: '画廊网格',
        targetBlock: GALLERY_BLOCK,
        allBlocks: [GALLERY_BLOCK],
        pages: SAMPLE_PAGES,
        sourceLocale: 'zh-CN',
        client: createClientFixture(),
        copy: TEMPLATE_LIBRARY_TABLES['zh-CN'],
        onClose: vi.fn(),
        onApplied: vi.fn(),
        onRequestCreatePage: vi.fn(),
        onOpenPage: vi.fn(),
      }),
    );
    expect(html).toContain(`data-psb="picker-page-${GALLERY_ID}"`);
    expect(html).not.toContain(`data-psb="picker-page-${HOME_ID}"`);
    expect(html).not.toContain(`data-psb="picker-page-${ABOUT_ID}"`);
    expect(html).not.toContain(`data-psb="picker-page-${PRESET_ID}"`);
  });

  it('PT-63: CreatePageFromTemplateModal restricts kinds to compatible pageKinds and blocks incompatible targets', () => {
    const galleryHtml = renderToStaticMarkup(
      createElement(CreatePageFromTemplateModal, {
        open: true,
        targetName: '画廊网格',
        targetBlock: GALLERY_BLOCK,
        allBlocks: [GALLERY_BLOCK],
        pages: SAMPLE_PAGES,
        addresses: SAMPLE_PROJECT.addresses,
        sourceLocale: 'zh-CN',
        client: createClientFixture(),
        copy: TEMPLATE_LIBRARY_TABLES['zh-CN'],
        onClose: vi.fn(),
        onCreated: vi.fn(),
      }),
    );
    expect(galleryHtml).toContain('data-psb="create-page-kind-select"');

    const presetHtml = renderToStaticMarkup(
      createElement(CreatePageFromTemplateModal, {
        open: true,
        targetName: '仅详情预设',
        targetComposition: PRESET_ONLY_COMPOSITION,
        allBlocks: [GALLERY_BLOCK],
        pages: SAMPLE_PAGES,
        addresses: SAMPLE_PROJECT.addresses,
        sourceLocale: 'zh-CN',
        client: createClientFixture(),
        copy: TEMPLATE_LIBRARY_TABLES['zh-CN'],
        onClose: vi.fn(),
        onCreated: vi.fn(),
      }),
    );
    expect(presetHtml).not.toContain('data-psb="create-page-kind-select"');
    expect(presetHtml).toContain(
      TEMPLATE_LIBRARY_TABLES['zh-CN'].createPageModal.incompatibleKindNotice,
    );
  });

  it('PT-23: StyleSwapDialog auto-selects first starter when lazy-loaded starters arrive', () => {
    const html = renderToStaticMarkup(
      createElement(StyleSwapDialog, {
        open: true,
        initialTier: 'rebuild-starter',
        currentFamilyId: 'swiss-editorial',
        currentTheme: SAMPLE_PROJECT.site.theme,
        availableFamilies: ['swiss-editorial', 'soft-minimal'],
        starters: [SAMPLE_STARTER],
        uiLang: 'zh-CN',
        client: createClientFixture(),
        copy: TEMPLATE_LIBRARY_TABLES['zh-CN'],
        onClose: vi.fn(),
        onSwapped: vi.fn(),
      }),
    );
    expect(html).toContain('data-psb="swap-starter-starter-editorial"');
    expect(html).toContain('data-psb="swap-confirm-btn"');
    expect(html).not.toMatch(/data-psb="swap-confirm-btn"[^>]*disabled/u);
  });

  it('PT-61 / PT-77: template-library.css uses z-index 1020 for modals and min(340px, 100%) for grids', () => {
    const css = readRepoFile('apps/studio/src/ui/styles/template-library.css');
    expect(css).toMatch(/\.tl-modal-backdrop\s*\{[^}]*z-index:\s*1020;/su);
    expect(css).toContain('minmax(min(340px, 100%), 1fr)');
  });

  it('PT-68 / PT-77 / i18n parity: new UI copy keys exist across all 4 locales with zero empty strings', () => {
    for (const [locale, table] of [
      ['zh-CN', zhCNMessages],
      ['zh-TW', zhTWMessages],
      ['en', enMessages],
      ['ja', jaMessages],
    ] as const) {
      expect(table.pages.pageSettings.projectLoading.trim(), locale).not.toBe('');
      expect(EDITOR_COPY[locale].compositionInstallFailed.trim(), locale).not.toBe('');
      expect(EDITOR_COPY[locale].syncPreview.trim(), locale).not.toBe('');
      expect(TEMPLATE_LIBRARY_TABLES[locale].pagePicker.nonV2Unsupported.trim(), locale).not.toBe(
        '',
      );
      expect(
        TEMPLATE_LIBRARY_TABLES[locale].createPageModal.incompatibleKindNotice.trim(),
        locale,
      ).not.toBe('');
      for (const reason of Object.values(TEMPLATE_LIBRARY_TABLES[locale].styleSwap.reasonLabels)) {
        expect(reason.trim(), locale).not.toBe('');
      }
    }
    const pageEditorSrc = readRepoFile(
      'apps/studio/src/ui/features/page-editor/PageEditorPage.tsx',
    );
    expect(pageEditorSrc).not.toContain('项目信息仍在加载，请稍后再试。');
  });

  it('Source regression guards for PT-19, PT-20, PT-21, PT-22, PT-62, PT-64, PT-65, PT-67, PT-69, PT-70, PT-77', () => {
    const pageEditorSrc = readRepoFile(
      'apps/studio/src/ui/features/page-editor/PageEditorPage.tsx',
    );
    expect(pageEditorSrc).toContain('pruneSavedFooterOverrides');
    expect(pageEditorSrc).toContain('submittedTheme');
    expect(pageEditorSrc).toContain('if (result.value.fallbackDigests !== undefined)');

    const inspectorSrc = readRepoFile('apps/studio/src/ui/features/page-editor/BlockInspector.tsx');
    expect(inspectorSrc).toContain('updateObjectParam');
    expect(inspectorSrc).toContain(
      'resolveBindingText(binding, options, options.locale, fallbackSourceLocale)',
    );
    expect(inspectorSrc).toContain('resolveAnchorTargetOption');
    expect(inspectorSrc).toContain('Number.isFinite(numeric)');
    expect(inspectorSrc).not.toContain(
      "event.target.value === '' ? null : Number(event.target.value)",
    );

    const canvasSrc = readRepoFile(
      'apps/studio/src/ui/features/page-editor/DevicePreviewCanvas.tsx',
    );
    expect(canvasSrc).toContain('syncStageStylesRef.current?.()');
    expect(canvasSrc).toContain('remountBridgeRef.current?.()');

    const previewModalSrc = readRepoFile(
      'apps/studio/src/ui/features/template-library/DevicePreviewModal.tsx',
    );
    expect(previewModalSrc).toContain('target.block.origin');
    expect(previewModalSrc).toContain('target.block.family?.id');

    const templatePageSrc = readRepoFile(
      'apps/studio/src/ui/features/template-library/TemplateLibraryPage.tsx',
    );
    expect(templatePageSrc).toContain('locale={project.site.sourceLocale}');

    const boardDialogsSrc = readRepoFile('apps/studio/src/ui/features/navigation/BoardDialogs.tsx');
    expect(boardDialogsSrc).toContain('patch: { site: { footer: cleaned } }');
    expect(boardDialogsSrc).not.toContain('...props.site');
    expect(
      renderToStaticMarkup(
        createElement(SiteFooterDialog, {
          open: false,
          onClose: vi.fn(),
          client: createClientFixture(),
          site: SAMPLE_PROJECT.site,
          sourceLocale: 'zh-CN',
          locales: ['zh-CN'],
          readOnly: false,
          onSaved: vi.fn(),
        }),
      ),
    ).toBe('');

    const whiteboardSrc = readRepoFile('apps/studio/src/ui/features/navigation/FlowWhiteboard.tsx');
    expect(whiteboardSrc).toContain('props.projectRoot');
    expect(whiteboardSrc).toContain('refreshSeqRef');
    expect(whiteboardSrc).toContain('busyRef.current');

    const blockEditorSrc = readRepoFile(
      'apps/studio/src/ui/features/page-editor/BlockEditorView.tsx',
    );
    expect(blockEditorSrc).toContain('psb-builder-address-locale');
    expect(blockEditorSrc).toContain('formatAddressError(res)');
    expect(blockEditorSrc).toContain('formatStructureError(res)');
    expect(blockEditorSrc).toContain('confirmReplaceComposition');
    expect(blockEditorSrc).toContain('outlineLocked = readOnly || isDetailPreset');
    expect(blockEditorSrc).toContain('ui.syncPreview');
    expect(blockEditorSrc).not.toContain("lang === 'en'\n                    ? 'Sync preview'");

    const pagesPageSrc = readRepoFile('apps/studio/src/ui/routes/PagesPage.tsx');
    expect(pagesPageSrc).toContain('className="psb-navigation-page" data-psb="pages-page"');
  });
});
