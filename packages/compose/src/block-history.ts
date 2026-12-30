import type {
  BlockSourceSnapshot,
  DeletedWorkLanding,
  PageV2,
  Sha256Hex,
  SiteManifestV2,
} from '@psb/core-schema';
import { pageArtifactPath } from '@psb/core-schema';
import { BlockDependencies } from './block-dependencies.js';
import { createBlockPageView, type BlockPageView } from './block-manifest.js';
import { resolvePageBlocks } from './resolve-blocks.js';

export interface BlockHistoryInputs {
  readonly deletedPages: readonly { readonly id: string; readonly title: string }[];
  readonly deletedWorks: readonly DeletedWorkLanding[];
}
export function blockHistoryViews(input: {
  snapshot: BlockSourceSnapshot;
  locale: string;
  current: readonly BlockPageView[];
  previous?: SiteManifestV2;
  history?: BlockHistoryInputs;
  sha256Hex: Sha256Hex;
}): BlockPageView[] {
  const { snapshot, locale, sha256Hex } = input;
  const result: BlockPageView[] = [];
  const occupied = new Set(input.current.map((page) => page.path));
  const seed = (
    id: string,
    title: string,
    address: string,
    kind: 'withdrawn' | 'moved-alias',
    path = pageArtifactPath(address),
    movedTo?: string,
  ): BlockPageView => {
    const page: PageV2 = {
      id,
      title,
      kind: 'custom',
      parentId: null,
      intro: {},
      inNavigation: false,
      order: 0,
      withdrawn: true,
      layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'neutral', footer: 'neutral' } },
    };
    const resolved = resolvePageBlocks(page, snapshot, { locale, purpose: 'review', sha256Hex });
    const historyKey = path.replaceAll('/', '__').replace(/[^a-zA-Z0-9._-]/gu, '_');
    const dependencies = new BlockDependencies(snapshot, sha256Hex);
    for (const entry of resolved.dependencies.entries) {
      if (entry.path === `content/pages/${id}/layout`) {
        dependencies.file({ ...entry, path: `history/${historyKey}/layout` });
      } else if (entry.path === `content/pages/${id}/excluded`) {
        dependencies.file({ ...entry, path: `history/${historyKey}/excluded` });
      } else {
        dependencies.file(entry);
      }
    }
    for (const ref of resolved.dependencies.references) dependencies.reference(ref);
    for (const assetId of resolved.dependencies.assetIds) dependencies.consume('asset', assetId);
    for (const workId of resolved.dependencies.workIds) dependencies.consume('work', workId);
    for (const colId of resolved.dependencies.collectionIds)
      dependencies.consume('collection', colId);
    dependencies.add('content', '.trash/landings', input.history ?? null);
    // 上一份清单只决定“生成哪些别名、旧 slug 是什么”，是缓存而非源事实；把它放进
    // 指纹会让构建（用构建前清单规划）与导出（用刚写出的清单复核）各算一套。
    dependencies.add('project', `history/${historyKey}/addresses`, {
      current: snapshot.project.addresses[locale],
      id,
      title,
      address,
      movedTo: movedTo ?? null,
    });
    return {
      ...createBlockPageView(snapshot, resolved),
      id,
      title,
      address,
      path,
      kind,
      intro: '',
      detailFields: [],
      hreflang: [],
      resolved: { ...resolved, dependencies: dependencies.finish() },
      ...(movedTo === undefined ? {} : { movedTo }),
    };
  };
  const aliasCountById = new Map<string, number>();
  const previousPages = input.previous?.pages ?? [];
  const previousOrdered = [
    ...previousPages.filter((old) => old.kind !== 'moved-alias'),
    ...previousPages.filter((old) => old.kind === 'moved-alias'),
  ];
  for (const old of previousOrdered) {
    if (occupied.has(old.path)) continue;
    const current = input.current.find((page) => page.id === old.id);
    if (!current || current.kind === 'withdrawn') continue;
    if (old.kind !== 'moved-alias' && old.address === current.address) continue;
    if ((aliasCountById.get(old.id) ?? 0) >= 2) continue;
    const path = old.kind === 'moved-alias' ? old.path : old.address + '/index.html';
    if (occupied.has(path)) continue;
    result.push(seed(old.id, current.title, old.address, 'moved-alias', path, current.path));
    occupied.add(path);
    aliasCountById.set(old.id, (aliasCountById.get(old.id) ?? 0) + 1);
  }
  const addresses = snapshot.project.addresses[locale] ?? {};
  for (const deleted of [
    ...(input.history?.deletedPages ?? []).map((page) => ({ ...page, entity: 'page' as const })),
    ...(input.history?.deletedWorks ?? []).map((work) => ({ ...work, entity: 'work' as const })),
  ]) {
    const address = addresses[deleted.id];
    if (
      !address ||
      occupied.has(pageArtifactPath(address)) ||
      snapshot.exclude?.pageIds.includes(deleted.id) ||
      snapshot.exclude?.workIds.includes(deleted.id)
    )
      continue;
    let destination: BlockPageView | undefined;
    if (deleted.entity === 'work') {
      const assetId = deleted.assetId;
      const series =
        assetId === null
          ? undefined
          : snapshot.works.find(
              (work) =>
                work.kind === 'series' &&
                !work.withdrawn &&
                !snapshot.exclude?.workIds.includes(work.id) &&
                work.members.includes(assetId) &&
                addresses[work.id],
            );
      if (series)
        destination = input.current.find((page) => page.id === series.id && page.kind === 'detail');
      if (!destination)
        for (const collectionId of deleted.collectionIds) {
          if (
            !snapshot.collections.some(
              (collection) => collection.id === collectionId && !collection.withdrawn,
            )
          )
            continue;
          const ancestorIds = new Set<string>();
          let cursor =
            snapshot.collections.find((collection) => collection.id === collectionId)?.parentId ??
            null;
          while (cursor !== null && !ancestorIds.has(cursor) && cursor !== collectionId) {
            const ancestor = snapshot.collections.find((collection) => collection.id === cursor);
            if (ancestor === undefined) break;
            ancestorIds.add(cursor);
            cursor = ancestor.parentId;
          }
          const follows = snapshot.pages.find(
            (page) =>
              !page.withdrawn &&
              page.kind !== 'detail-preset' &&
              !snapshot.exclude?.pageIds.includes(page.id) &&
              addresses[page.id] &&
              page.layout.blocks.some((block) => {
                if (block.source !== 'system') {
                  return Object.values(block.bindings).some(
                    (binding) =>
                      binding.type === 'collection' &&
                      (binding.collectionId === collectionId ||
                        (binding.includeDescendants && ancestorIds.has(binding.collectionId))),
                  );
                }
                const payload = block.legacyPayload;
                if (
                  typeof payload !== 'object' ||
                  payload === null ||
                  payload['type'] === 'catalog'
                ) {
                  return false;
                }
                const legacySource = payload['source'] as
                  | { mode?: string; collectionId?: string; includeDescendants?: boolean }
                  | undefined;
                return (
                  legacySource?.mode === 'follow' &&
                  legacySource.collectionId !== undefined &&
                  (legacySource.collectionId === collectionId ||
                    (legacySource.includeDescendants === true &&
                      ancestorIds.has(legacySource.collectionId)))
                );
              }),
          );
          if (follows) destination = input.current.find((page) => page.id === follows.id);
          if (destination) break;
        }
    }
    result.push(
      seed(
        deleted.id,
        deleted.title || deleted.id,
        address,
        destination ? 'moved-alias' : 'withdrawn',
        pageArtifactPath(address),
        destination?.path,
      ),
    );
    occupied.add(pageArtifactPath(address));
  }
  return result;
}
