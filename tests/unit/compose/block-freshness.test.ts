import { describe, expect, it } from 'vitest';

import {
  blockSnapshotDigest,
  computeBlockPageFreshness,
  resolvePageBlocks,
} from '../../../packages/compose/src/index.js';
import type { BlockSourceSnapshot } from '../../../packages/core-schema/src/index.js';
import { hash, instance, page, resource, review, snapshot } from './block-helpers.js';

describe.each(['neutral', 'auto'] as const)('%s chrome dependencies', (mode) => {
  const selected = {
    ...page(),
    layout: { ...page().layout, chrome: { navigation: mode, footer: mode } },
  };
  const base = snapshot([
    selected,
    page([], 'P2'),
    page([], 'P3'),
    { ...page([], 'P4'), withdrawn: true },
  ]);
  const input: BlockSourceSnapshot = {
    ...base,
    project: {
      ...base.project,
      site: { ...base.project.site, footer: { zh: '页脚', en: 'Footer' } },
      navigation: [
        { pageId: 'P1', label: { zh: '首页', en: 'Home' }, order: 0 },
        { pageId: 'P2', label: { zh: '作品', en: 'Works' }, order: 1 },
        { pageId: 'P4', label: { zh: '隐藏', en: 'Hidden' }, order: 2 },
      ],
      addresses: {
        ...base.project.addresses,
        en: { ...base.project.addresses['en'], P3: 'unrelated', P4: 'hidden' },
      },
    },
  };
  const digest = (content: BlockSourceSnapshot) =>
    resolvePageBlocks(selected, content, { ...review, locale: 'en' }).dependencies;

  it.each(['label', 'order', 'address', 'withdrawn', 'excluded', 'missing-target'])(
    'invalidates consumed navigation %s changes',
    (change) => {
      const changed: BlockSourceSnapshot = {
        ...input,
        ...(change === 'excluded' ? { exclude: { pageIds: ['P2'], workIds: [] } } : {}),
        pages:
          change === 'missing-target'
            ? input.pages.filter((candidate) => candidate.id !== 'P2')
            : input.pages.map((candidate) =>
                change === 'withdrawn' && candidate.id === 'P2'
                  ? { ...candidate, withdrawn: true }
                  : candidate,
              ),
        project: {
          ...input.project,
          navigation: input.project.navigation.map((item) =>
            item.pageId === 'P2'
              ? {
                  ...item,
                  ...(change === 'label' ? { label: { ...item.label, en: 'Portfolio' } } : {}),
                  ...(change === 'order' ? { order: -1 } : {}),
                }
              : item,
          ),
          addresses:
            change === 'address'
              ? {
                  ...input.project.addresses,
                  en: { ...input.project.addresses['en'], P2: 'new-works' },
                }
              : input.project.addresses,
        },
      };
      expect(digest(changed).digest).not.toBe(digest(input).digest);
      expect(computeBlockPageFreshness(digest(input), digest(changed))).toEqual({
        state: 'stale',
        scopes: ['project'],
      });
    },
  );

  it.each(['visible-footer', 'fallback-footer', 'fallback-navigation'])(
    'tracks localized %s including source-locale fallback',
    (change) => {
      const before: BlockSourceSnapshot = {
        ...input,
        project: {
          ...input.project,
          site: {
            ...input.project.site,
            footer: change === 'fallback-footer' ? { zh: '源页脚' } : input.project.site.footer,
          },
          navigation: input.project.navigation.map((item) =>
            change === 'fallback-navigation' && item.pageId === 'P2'
              ? { ...item, label: { zh: '源导航' } }
              : item,
          ),
        },
      };
      const after: BlockSourceSnapshot = {
        ...before,
        project: {
          ...before.project,
          site: {
            ...before.project.site,
            footer:
              change === 'fallback-navigation'
                ? before.project.site.footer
                : {
                    ...before.project.site.footer,
                    [change === 'fallback-footer' ? 'zh' : 'en']: 'Updated footer',
                  },
          },
          navigation: before.project.navigation.map((item) =>
            change === 'fallback-navigation' && item.pageId === 'P2'
              ? { ...item, label: { zh: '更新源导航' } }
              : item,
          ),
        },
      };
      expect(computeBlockPageFreshness(digest(before), digest(after))).toEqual({
        state: 'stale',
        scopes: ['project'],
      });
    },
  );

  it('ignores unconsumed languages, hidden labels, target content and unrelated page fields', () => {
    const changed: BlockSourceSnapshot = {
      ...input,
      pages: input.pages.map((candidate) =>
        candidate.id === selected.id
          ? candidate
          : {
              ...candidate,
              title: 'Not a navigation label',
              intro: { en: 'Unused body' },
              ...(candidate.id === 'P3' ? { withdrawn: true } : {}),
            },
      ),
      project: {
        ...input.project,
        site: { ...input.project.site, footer: { ...input.project.site.footer, zh: '未消费页脚' } },
        navigation: input.project.navigation.map((item) => ({
          ...item,
          label: {
            ...item.label,
            zh: '未消费导航',
            ...(item.pageId === 'P4' ? { en: 'Unconsumed hidden label' } : {}),
          },
        })),
        addresses: {
          ...input.project.addresses,
          en: { ...input.project.addresses['en'], P3: 'new-unrelated', P4: 'new-hidden' },
          zh: { P1: 'index', P2: 'unused-locale' },
        },
      },
    };
    expect(digest(changed).digest).toBe(digest(input).digest);
    expect(computeBlockPageFreshness(digest(input), digest(changed))).toEqual({ state: 'fresh' });
  });

  it('W-17: falls back to source-locale when localized string is explicitly empty', () => {
    const before: BlockSourceSnapshot = {
      ...input,
      project: {
        ...input.project,
        site: { ...input.project.site, footer: { en: '', zh: 'Source footer' } },
        navigation: input.project.navigation.map((item) => ({
          ...item,
          label: { en: '', zh: 'Source label' },
        })),
      },
    };
    const after: BlockSourceSnapshot = {
      ...before,
      project: {
        ...before.project,
        site: { ...before.project.site, footer: { en: '', zh: 'Changed source footer' } },
        navigation: before.project.navigation.map((item) => ({
          ...item,
          label: { en: '', zh: 'Changed source label' },
        })),
      },
    };
    expect(computeBlockPageFreshness(digest(before), digest(after))).toEqual({
      state: 'stale',
      scopes: ['project'],
    });
  });

  it('W-11: invalidates current-locale freshness when another locale address for the same live page changes', () => {
    const renamedOtherLocale: BlockSourceSnapshot = {
      ...input,
      project: {
        ...input.project,
        addresses: {
          ...input.project.addresses,
          zh: { ...input.project.addresses['zh'], P1: 'zh-home-renamed' },
        },
      },
    };
    expect(computeBlockPageFreshness(digest(input), digest(renamedOtherLocale))).toEqual({
      state: 'stale',
      scopes: ['project'],
    });
  });

  it('W-11: invalidates detail page freshness when work.customFields or settings.params.enabled changes without explicit binding', () => {
    const detailPreset = { ...page([]), id: 'W1', kind: 'detail-preset' as const };
    const before = resolvePageBlocks(detailPreset, input, { ...review, currentWorkId: 'W1' });
    const editedFields: BlockSourceSnapshot = {
      ...input,
      works: input.works.map((work) =>
        work.id === 'W1'
          ? { ...work, customFields: [{ key: 'camera', label: '相机', value: 'Leica M11' }] }
          : work,
      ),
    };
    const afterFields = resolvePageBlocks(detailPreset, editedFields, {
      ...review,
      currentWorkId: 'W1',
    });
    expect(computeBlockPageFreshness(before.dependencies, afterFields.dependencies)).toEqual({
      state: 'stale',
      scopes: ['content'],
    });

    const toggledParams: BlockSourceSnapshot = {
      ...input,
      project: { ...input.project, settings: { params: { enabled: false } } },
    };
    const afterToggle = resolvePageBlocks(detailPreset, toggledParams, {
      ...review,
      currentWorkId: 'W1',
    });
    expect(computeBlockPageFreshness(before.dependencies, afterToggle.dependencies).state).toBe(
      'stale',
    );
  });

  it('uses navigation order rather than unrelated index order and detects hidden targets becoming visible', () => {
    const reordered = {
      ...input,
      pages: [...input.pages].reverse(),
      project: { ...input.project, navigation: [...input.project.navigation].reverse() },
    };
    expect(computeBlockPageFreshness(digest(input), digest(reordered))).toEqual({ state: 'fresh' });
    const visible = {
      ...input,
      pages: input.pages.map((candidate) =>
        candidate.id === 'P4' ? { ...candidate, withdrawn: false } : candidate,
      ),
    };
    expect(computeBlockPageFreshness(digest(input), digest(visible))).toEqual({
      state: 'stale',
      scopes: ['project'],
    });
  });
});

describe('block input closure and freshness', () => {
  const fixed = page([instance({ type: 'works', workIds: ['W1'] })]);
  const cover = page([instance({ type: 'works', workIds: ['W2'] }, { instanceId: 'I2' })], 'P2');
  const input = snapshot([fixed, cover]);
  const digest = (selected: typeof fixed, content: BlockSourceSnapshot) =>
    resolvePageBlocks(selected, content, review).dependencies;

  it.each(['title', 'sha256'] as const)(
    'invalidates only the page consuming changed asset %s',
    (field) => {
      const changed = {
        ...input,
        assets: input.assets.map((asset) =>
          asset.id === 'A1'
            ? { ...asset, [field]: field === 'sha256' ? 'e'.repeat(64) : 'new alt' }
            : asset,
        ),
      };
      expect(computeBlockPageFreshness(digest(fixed, input), digest(fixed, changed)).state).toBe(
        'stale',
      );
      expect(computeBlockPageFreshness(digest(cover, input), digest(cover, changed)).state).toBe(
        'fresh',
      );
    },
  );

  it('tracks cover choice and member order without pulling unused members into a cover input', () => {
    const reordered = {
      ...input,
      works: input.works.map((work) =>
        work.kind === 'series' ? { ...work, members: ['A3', 'A2'] } : work,
      ),
    };
    expect(digest(cover, reordered).assetIds).toEqual(['A3']);
    expect(digest(cover, input).digest).not.toBe(digest(cover, reordered).digest);
    const explicit = {
      ...input,
      works: input.works.map((work) =>
        work.kind === 'series' ? { ...work, coverAssetId: 'A2' } : work,
      ),
    };
    const explicitReorder = {
      ...explicit,
      works: explicit.works.map((work) =>
        work.kind === 'series' ? { ...work, members: ['A3', 'A2'] } : work,
      ),
    };
    expect(digest(cover, explicit).digest).toBe(digest(cover, explicitReorder).digest);
    const members = {
      ...input,
      resources: [resource({ inputs: [{ ...resource().inputs[0]!, expand: 'members' }] })],
    };
    expect(digest(cover, members).digest).not.toBe(
      digest(cover, { ...members, works: reordered.works }).digest,
    );
  });

  it('tracks followed membership order and newly added descendants while ignoring unrelated collections', () => {
    const followed = page([
      instance({
        type: 'collection',
        collectionId: 'C1',
        includeDescendants: true,
        selection: 'all',
      }),
    ]);
    const combined = {
      ...input,
      collections: input.collections.map((collection) =>
        collection.id === 'C1' ? { ...collection, workIds: ['W1', 'W2'] } : collection,
      ),
    };
    const reordered = {
      ...combined,
      collections: combined.collections.map((collection) =>
        collection.id === 'C1' ? { ...collection, workIds: ['W2', 'W1'] } : collection,
      ),
    };
    expect(digest(followed, combined).digest).not.toBe(digest(followed, reordered).digest);
    const unrelated = {
      ...input,
      collections: [
        ...input.collections,
        { id: 'C3', parentId: null, name: 'unrelated', order: 0, workIds: [], withdrawn: false },
      ],
    };
    expect(digest(followed, input).digest).toBe(digest(followed, unrelated).digest);
    const child = {
      ...unrelated,
      collections: unrelated.collections.map((collection) =>
        collection.id === 'C3' ? { ...collection, parentId: 'C1' } : collection,
      ),
    };
    expect(digest(followed, input).digest).not.toBe(digest(followed, child).digest);
  });

  it('places font and adapter changes in templates scope and renderer versions in renderer scope', () => {
    const changed = {
      ...input,
      resources: [
        resource({
          adapterVersion: '2.0.0',
          files: [
            ...resource().files,
            { path: 'templates/fonts/main.woff2', sha256: 'f'.repeat(64), scope: 'templates' },
          ],
        }),
      ],
    };
    expect(computeBlockPageFreshness(digest(fixed, input), digest(fixed, changed))).toEqual({
      state: 'stale',
      scopes: ['templates'],
    });
    expect(
      computeBlockPageFreshness(
        digest(fixed, input),
        digest(fixed, { ...input, toolVersion: '0.1.0' }),
      ),
    ).toEqual({ state: 'stale', scopes: ['renderer'] });
  });

  it('ignores unreferenced blocks and photos for page freshness but detects global snapshot drift', () => {
    const unused = {
      ...input,
      resources: [...input.resources, resource({ blockId: 'unused' })],
      assets: input.assets.map((asset) =>
        asset.id === 'A4' ? { ...asset, sha256: 'f'.repeat(64) } : asset,
      ),
    };
    expect(digest(fixed, input)).toEqual(digest(fixed, unused));
    expect(blockSnapshotDigest(input, hash)).not.toBe(blockSnapshotDigest(unused, hash));
    const serialized = JSON.stringify(digest(fixed, input));
    expect(serialized).not.toMatch(/originals|private-|[A-Z]:[\\/]|A4|unused/);
  });

  it('tracks mediaProtectionLogoSha256 for in-place logo replacements while staying backward-compatible when omitted (P2-04)', () => {
    const protectedInput: BlockSourceSnapshot = {
      ...input,
      project: {
        ...input.project,
        settings: {
          ...input.project.settings,
          mediaProtection: {
            watermark: {
              enabled: true,
              mode: 'logo',
              text: '',
              position: 'bottom-right',
              opacity: 0.45,
              scale: 0.16,
              margin: 0.03,
              logoPath: 'assets/logo.png',
            },
          },
        },
      },
    };

    const legacy = resolvePageBlocks(fixed, protectedInput, review).dependencies;
    const explicitUndefined = resolvePageBlocks(
      fixed,
      { ...protectedInput, mediaProtectionLogoSha256: undefined },
      { ...review, mediaProtectionLogoSha256: undefined },
    ).dependencies;
    expect(explicitUndefined.digest).toBe(legacy.digest);

    const logoV1: BlockSourceSnapshot = {
      ...protectedInput,
      mediaProtectionLogoSha256: '1'.repeat(64),
    };
    const logoV2: BlockSourceSnapshot = {
      ...protectedInput,
      mediaProtectionLogoSha256: '2'.repeat(64),
    };
    const logoMissing: BlockSourceSnapshot = {
      ...protectedInput,
      mediaProtectionLogoSha256: null,
    };

    const dV1 = resolvePageBlocks(fixed, logoV1, review).dependencies;
    const dV2 = resolvePageBlocks(fixed, logoV2, review).dependencies;
    const dMissing = resolvePageBlocks(fixed, logoMissing, review).dependencies;

    expect(dV1.digest).not.toBe(legacy.digest);
    expect(computeBlockPageFreshness(dV1, dV1)).toEqual({ state: 'fresh' });
    expect(computeBlockPageFreshness(dV1, dV2)).toEqual({
      state: 'stale',
      scopes: ['project'],
    });
    expect(computeBlockPageFreshness(dV1, dMissing)).toEqual({
      state: 'stale',
      scopes: ['project'],
    });
    expect(blockSnapshotDigest(logoV1, hash)).not.toBe(blockSnapshotDigest(logoV2, hash));

    // ResolveBlockOptions.mediaProtectionLogoSha256 overrides snapshot value when explicitly provided.
    const dOverride = resolvePageBlocks(fixed, logoV1, {
      ...review,
      mediaProtectionLogoSha256: '2'.repeat(64),
    }).dependencies;
    expect(dOverride.digest).toBe(dV2.digest);
  });
});
