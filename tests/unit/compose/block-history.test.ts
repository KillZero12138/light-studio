import { describe, expect, it } from 'vitest';
import {
  blockHistoryViews,
  createBlockPageView,
  finalizeBlockManifest,
  resolvePageBlocks,
} from '../../../packages/compose/src/index.js';
import type {
  BlockSourceSnapshot,
  SiteManifestV2,
} from '../../../packages/core-schema/src/index.js';
import { hash, page, snapshot, review } from './block-helpers.js';
function fixture() {
  const source = snapshot([page([])]);
  const resolved = resolvePageBlocks(source.pages[0]!, source, review);
  return { source, current: [createBlockPageView(source, resolved)] };
}
describe('S5 historical neutral views', () => {
  it('carries old aliases and new moves without duplicating an occupied path', () => {
    const { source, current } = fixture();
    const previous = {
      pages: [
        { id: 'P1', kind: 'page', address: 'before', path: 'before/index.html' },
        { id: 'P1', kind: 'moved-alias', address: 'older', path: 'older/index.html' },
      ],
    } as SiteManifestV2;
    const views = blockHistoryViews({
      snapshot: source,
      current,
      previous,
      locale: 'zh',
      sha256Hex: hash,
    });
    expect(views.map((view) => view.path)).toEqual(['before/index.html', 'older/index.html']);
    expect(views.every((view) => view.movedTo === 'index.html')).toBe(true);
    const conflict = {
      ...previous,
      pages: [...previous.pages, { ...previous.pages[0]!, path: 'index.html', address: 'index' }],
    };
    expect(
      blockHistoryViews({
        snapshot: source,
        current,
        previous: conflict,
        locale: 'zh',
        sha256Hex: hash,
      }),
    ).toHaveLength(2);
  });
  it('uses trash metadata for withdrawn landings and deleted work destinations while excluding private content', () => {
    const { source, current } = fixture();
    source.project.addresses.zh!['D1'] = 'deleted-page';
    source.project.addresses.zh!['D2'] = 'deleted-work';
    source.project.addresses.zh!['W2'] = 'series';
    const detail = {
      ...current[0]!,
      id: 'W2',
      kind: 'detail' as const,
      path: 'series/index.html',
      address: 'series',
    };
    const views = blockHistoryViews({
      snapshot: source,
      current: [...current, detail],
      history: {
        deletedPages: [{ id: 'D1', title: 'Removed' }],
        deletedWorks: [{ id: 'D2', title: 'Removed work', assetId: 'A2', collectionIds: [] }],
      },
      locale: 'zh',
      sha256Hex: hash,
    });
    expect(views.map((view) => view.kind)).toEqual(['withdrawn', 'moved-alias']);
    expect(views[1]?.movedTo).toBe('series/index.html');
    expect(views.every((view) => view.resolved.dependencies.assetIds.length === 0)).toBe(true);
    expect(JSON.stringify(views)).not.toContain('private-A2');
    expect(
      views[0]?.resolved.dependencies.entries.some((entry) => entry.path === '.trash/landings'),
    ).toBe(true);
  });

  it('W-11 & W-42: namespaces history dependencies cleanly, skips withdrawn current targets, caps carried aliases at 2, and skips withdrawn collections', () => {
    const LIVE_ID = '01JD8Q2W3X4Y5Z6A7B8C9DP001';
    const base = snapshot([page([], LIVE_ID)]);
    const source: BlockSourceSnapshot = {
      ...base,
      project: {
        ...base.project,
        addresses: {
          zh: { ...base.project.addresses.zh, [LIVE_ID]: 'index' },
          en: { ...base.project.addresses.en, [LIVE_ID]: 'index' },
        },
      },
    };
    const resolved = resolvePageBlocks(source.pages[0]!, source, review);
    const current = [createBlockPageView(source, resolved)];
    const previous = {
      pages: [
        { id: LIVE_ID, kind: 'page', address: 'slug-c', path: 'slug-c/index.html' },
        { id: LIVE_ID, kind: 'moved-alias', address: 'slug-b', path: 'slug-b/index.html' },
        { id: LIVE_ID, kind: 'moved-alias', address: 'slug-a', path: 'slug-a/index.html' },
      ],
    } as SiteManifestV2;

    const views = blockHistoryViews({
      snapshot: source,
      current,
      previous,
      locale: 'zh',
      sha256Hex: hash,
    });
    // D-034 cap: max 2 moved-alias pages per entity (keeps slug-c and slug-b, drops oldest slug-a)
    expect(views.map((view) => view.path)).toEqual(['slug-c/index.html', 'slug-b/index.html']);
    // Namespaced history dependencies never collide with live content/pages/<id>/layout or each other
    expect(
      views.every((view) =>
        view.resolved.dependencies.entries.every(
          (e) => e.path !== `content/pages/${LIVE_ID}/layout`,
        ),
      ),
    ).toBe(true);
    expect(
      views[0]?.resolved.dependencies.entries.some((e) =>
        e.path.startsWith('history/slug-c__index.html/'),
      ),
    ).toBe(true);
    expect(
      views[1]?.resolved.dependencies.entries.some((e) =>
        e.path.startsWith('history/slug-b__index.html/'),
      ),
    ).toBe(true);

    // Finalizing manifest with live + history preserves live page layout fingerprint
    const liveView = current[0]!;
    const manifestWithHistory = finalizeBlockManifest({
      snapshot: source,
      pages: [liveView, ...views].map((view) => ({
        view,
        html: '<html></html>',
        blocks: [],
        resources: [],
      })),
      resources: [],
      assets: [],
      buildId: '01JD8Q2W3X4Y5Z6A7B8C9D0E2G',
      locale: 'zh',
      builtAt: '2026-12-28T00:00:00.000Z',
      purpose: 'review',
      sha256Hex: hash,
    });
    const editedSource = {
      ...source,
      pages: source.pages.map((p) =>
        p.id === LIVE_ID ? { ...p, title: 'Updated Live Title' } : p,
      ),
    };
    const editedLive = createBlockPageView(
      editedSource,
      resolvePageBlocks(editedSource.pages[0]!, editedSource, review),
    );
    const editedHistory = blockHistoryViews({
      snapshot: editedSource,
      current: [editedLive],
      previous,
      locale: 'zh',
      sha256Hex: hash,
    });
    const editedManifest = finalizeBlockManifest({
      snapshot: editedSource,
      pages: [editedLive, ...editedHistory].map((view) => ({
        view,
        html: '<html></html>',
        blocks: [],
        resources: [],
      })),
      resources: [],
      assets: [],
      buildId: '01JD8Q2W3X4Y5Z6A7B8C9D0E2H',
      locale: 'zh',
      builtAt: '2026-12-28T00:00:00.000Z',
      purpose: 'review',
      sha256Hex: hash,
    });
    expect(editedManifest.sourceFingerprints.content).not.toBe(
      manifestWithHistory.sourceFingerprints.content,
    );

    // Withdrawn current page must NOT get moved-alias pages
    const withdrawnViews = blockHistoryViews({
      snapshot: source,
      current: [{ ...liveView, kind: 'withdrawn' }],
      previous,
      locale: 'zh',
      sha256Hex: hash,
    });
    expect(withdrawnViews).toEqual([]);

    // Deleted work skips withdrawn collections during fallback landing resolution
    source.project.addresses.zh!['D3'] = 'deleted-work-col';
    const withdrawnColSnapshot = {
      ...source,
      collections: source.collections.map((c) => (c.id === 'C1' ? { ...c, withdrawn: true } : c)),
    };
    const colFallbackViews = blockHistoryViews({
      snapshot: withdrawnColSnapshot,
      current,
      history: {
        deletedPages: [],
        deletedWorks: [{ id: 'D3', title: 'Deleted', assetId: null, collectionIds: ['C1'] }],
      },
      locale: 'zh',
      sha256Hex: hash,
    });
    expect(colFallbackViews[0]?.kind).toBe('withdrawn');
    expect(colFallbackViews[0]?.movedTo).toBeUndefined();
  });

  it('W-57: createBlockPageView rejects empty string address and filters empty alternate/nav addresses', () => {
    const source = snapshot([page([])]);
    const resolved = resolvePageBlocks(source.pages[0]!, source, review);
    const emptySelf = {
      ...source,
      project: { ...source.project, addresses: { zh: { P1: '' }, en: { P1: 'en-home' } } },
    };
    expect(() => createBlockPageView(emptySelf, resolved)).toThrow('Unpublished block page');

    const emptyAlt = {
      ...source,
      project: { ...source.project, addresses: { zh: { P1: 'index' }, en: { P1: '' } } },
    };
    const view = createBlockPageView(emptyAlt, resolved);
    expect(view.hreflang).toEqual([{ locale: 'zh', address: 'index' }]);
  });
});
