import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  effectiveAssetDimensions,
  type Asset,
  type AssetArtifactFile,
  type Collection,
  type FooterLinkItem,
  type Localized,
  type Work,
} from '@psb/core-schema';
import { sha256Hex } from '@psb/media';
import { readProjectDocument } from '@psb/project-io';
import { loadAssetFiles, loadContentTolerant } from '@psb/skill-cli';

import { readAssetImage } from '../media.js';
import type { PreviewSamplePack } from './catalog.js';

export interface PreviewOverlayMediaFile {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly sha256: string;
}

export interface SitePreviewOverlay {
  readonly siteInfo: {
    readonly name: string;
    readonly author: string;
    readonly footer: Localized<string>;
    readonly footerLinks?: readonly FooterLinkItem[];
  };
  readonly assets: readonly Asset[];
  readonly assetFiles: Readonly<Record<string, readonly AssetArtifactFile[]>>;
  readonly mediaByPath: ReadonlyMap<string, PreviewOverlayMediaFile>;
  readonly works: readonly Work[];
  readonly collections: readonly Collection[];
  readonly preferredWorkIds: readonly string[];
  readonly preferredAssetIds: readonly string[];
  readonly preferredCollectionId: string;
  readonly detailWork: Work;
}

const SYNTHETIC_SITE_COLLECTION_ID = '01JPRVSITE00000000000CT001';
/** 预览叠加层单次请求加载的站点资产上限（W-23：防止 500+ 照片站每次预览将全库读入内存）。 */
export const MAX_PREVIEW_SITE_ASSETS = 48;

const PREFERRED_FORMAT_ORDER = new Map<AssetArtifactFile['format'], number>([
  ['webp', 0],
  ['jpeg', 1],
  ['avif', 2],
]);
const PREFERRED_WIDTH_ORDER = new Map<number, number>([
  [960, 0],
  [480, 1],
  [1440, 2],
  [2160, 3],
]);

function mimeForFormat(format: AssetArtifactFile['format']): string {
  switch (format) {
    case 'webp':
      return 'image/webp';
    case 'avif':
      return 'image/avif';
    case 'jpeg':
      return 'image/jpeg';
  }
}

/**
 * 将 `readAssetImage` 返回的 MIME 映射为 `AssetArtifactFile['format']` 槽位：
 * 未派生 PNG 原件借用 `'webp'` 槽位登记并在 `PreviewOverlayMediaFile.mime` 中保留真实 `'image/png'`，
 * 使预览 LRU 按真实 Content-Type 渲染未派生 PNG（W-23）。
 */
export function previewFormatForMime(mime: string): AssetArtifactFile['format'] | null {
  switch (mime.toLowerCase()) {
    case 'image/webp':
    case 'image/png':
      return 'webp';
    case 'image/avif':
      return 'avif';
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpeg';
    default:
      return null;
  }
}

export function sortPreviewCandidates(
  candidates: readonly AssetArtifactFile[],
): AssetArtifactFile[] {
  return [...candidates].sort((left, right) => {
    const leftFormat = PREFERRED_FORMAT_ORDER.get(left.format) ?? 99;
    const rightFormat = PREFERRED_FORMAT_ORDER.get(right.format) ?? 99;
    if (leftFormat !== rightFormat) return leftFormat - rightFormat;
    const leftWidth = PREFERRED_WIDTH_ORDER.get(left.w) ?? 99;
    const rightWidth = PREFERRED_WIDTH_ORDER.get(right.w) ?? 99;
    if (leftWidth !== rightWidth) return leftWidth - rightWidth;
    return left.w - right.w;
  });
}

/**
 * 纯只读读取当前已打开 v2 项目的真实照片、作品与合集，并与内置样片包合并为叠加层：
 * - 零 `.lock`、零写盘、零外网请求；
 * - 仅优先读取活动作品/合集引用的非弃片、非仅撤下作品资产（有界上限 `MAX_PREVIEW_SITE_ASSETS`），
 *   且每张资产仅读取单个最优预览档位，避免大站点内存暴涨（W-23）；
 * - 用户尚未建站、项目为 v1、空站点或缺少可用作品/图片时返回 `null`，由调用方回退默认样片；
 * - 站点只有少量作品/照片时自动用内置样片补齐多余槽位，避免板块渲染破损空框。
 */
export async function loadSitePreviewOverlay(
  projectRoot: string | null,
  basePack: PreviewSamplePack,
): Promise<SitePreviewOverlay | null> {
  if (projectRoot === null) {
    return null;
  }

  const projectDoc = await readProjectDocument(projectRoot).catch(() => null);
  if (projectDoc === null || !projectDoc.ok || projectDoc.value.kind !== 'v2') {
    return null;
  }

  const content = await loadContentTolerant(projectRoot, {
    skipPages: true,
    includeAssetBytes: false,
  }).catch(() => null);
  if (content === null || content.value.assets.length === 0 || content.value.works.length === 0) {
    return null;
  }

  const activeWorks = content.value.works.filter((work) => !work.withdrawn);
  const withdrawnWorks = content.value.works.filter((work) => work.withdrawn);
  if (activeWorks.length === 0) {
    return null;
  }

  const activeWorkAssetIds = new Set<string>();
  const primaryActiveAssetIds: string[] = [];
  const secondaryActiveAssetIds: string[] = [];
  for (const work of activeWorks) {
    if (work.kind === 'single') {
      activeWorkAssetIds.add(work.assetId);
      primaryActiveAssetIds.push(work.assetId);
    } else {
      const cover =
        work.coverAssetId !== null && work.members.includes(work.coverAssetId)
          ? work.coverAssetId
          : work.members[0];
      if (cover !== undefined) {
        activeWorkAssetIds.add(cover);
        primaryActiveAssetIds.push(cover);
      }
      for (const memberId of work.members) {
        activeWorkAssetIds.add(memberId);
        if (memberId !== cover) {
          secondaryActiveAssetIds.push(memberId);
        }
      }
    }
  }

  const withdrawnWorkAssetIds = new Set<string>();
  for (const work of withdrawnWorks) {
    if (work.kind === 'single') {
      withdrawnWorkAssetIds.add(work.assetId);
    } else {
      for (const memberId of work.members) {
        withdrawnWorkAssetIds.add(memberId);
      }
      if (work.coverAssetId !== null) {
        withdrawnWorkAssetIds.add(work.coverAssetId);
      }
    }
  }

  // W-23：排除弃片（pickFlag === 'rejected'）与仅归属已撤下作品的资产，避免泄漏进预览槽位。
  const eligibleById = new Map<string, Asset>();
  for (const asset of content.value.assets) {
    if (asset.pickFlag === 'rejected') {
      continue;
    }
    if (withdrawnWorkAssetIds.has(asset.id) && !activeWorkAssetIds.has(asset.id)) {
      continue;
    }
    eligibleById.set(asset.id, asset);
  }
  if (eligibleById.size === 0) {
    return null;
  }

  // 有界挑选预览资产：优先活动作品封面/单图 → 活动组照成员 → 其余可用资产，上限 MAX_PREVIEW_SITE_ASSETS。
  const selectedAssets: Asset[] = [];
  const selectedIds = new Set<string>();
  const trySelect = (assetId: string): void => {
    if (selectedAssets.length >= MAX_PREVIEW_SITE_ASSETS || selectedIds.has(assetId)) {
      return;
    }
    const asset = eligibleById.get(assetId);
    if (asset !== undefined) {
      selectedIds.add(assetId);
      selectedAssets.push(asset);
    }
  };
  for (const assetId of primaryActiveAssetIds) trySelect(assetId);
  for (const assetId of secondaryActiveAssetIds) trySelect(assetId);
  for (const asset of eligibleById.values()) trySelect(asset.id);

  if (selectedAssets.length === 0) {
    return null;
  }

  const diskAssetFiles = await loadAssetFiles(projectRoot, selectedAssets).catch(
    (): Readonly<Record<string, AssetArtifactFile[]>> => ({}),
  );

  const usableAssets: Asset[] = [];
  const siteAssetFiles: Record<string, AssetArtifactFile[]> = {};
  const siteMediaByPath = new Map<string, PreviewOverlayMediaFile>();

  for (const asset of selectedAssets) {
    const candidates = sortPreviewCandidates(diskAssetFiles[asset.id] ?? []);

    // W-23：每张预览资产只读取单个最优可读档位（优先 960/480 WebP），不再全宽×全格式读入内存。
    const loadedFiles: AssetArtifactFile[] = [];
    for (const candidate of candidates) {
      try {
        const bytes = new Uint8Array(await readFile(join(projectRoot, candidate.path)));
        const mediaPath = `assets/${asset.sha256.slice(0, 12)}-${String(candidate.w)}.${candidate.format}`;
        siteMediaByPath.set(mediaPath, {
          bytes,
          mime: mimeForFormat(candidate.format),
          sha256: candidate.sha256,
        });
        loadedFiles.push(candidate);
        break;
      } catch {
        // 忽略单个不可读档位，尝试下一个档位或回退原件
      }
    }

    if (loadedFiles.length === 0) {
      const fallback = await readAssetImage(projectRoot, asset.id, 960).catch(() => null);
      if (fallback !== null && fallback.ok) {
        const format = previewFormatForMime(fallback.value.contentType);
        if (format !== null) {
          const bytes = new Uint8Array(fallback.value.bytes);
          const digest = sha256Hex(bytes);
          const effective = effectiveAssetDimensions({
            width: asset.width,
            height: asset.height,
            rotation: asset.rotation,
          });
          const fallbackWidth = Math.max(1, Math.min(960, effective.width));
          const mediaPath = `assets/${asset.sha256.slice(0, 12)}-${String(fallbackWidth)}.${format}`;
          siteMediaByPath.set(mediaPath, {
            bytes,
            mime: fallback.value.contentType,
            sha256: digest,
          });
          loadedFiles.push({
            path: `assets/public/${asset.sha256}/${String(fallbackWidth)}.${format}`,
            w: fallbackWidth,
            format,
            bytes: bytes.byteLength,
            sha256: digest,
          });
        }
      }
    }

    if (loadedFiles.length > 0) {
      loadedFiles.sort((left, right) => left.w - right.w);
      siteAssetFiles[asset.id] = loadedFiles;
      usableAssets.push(asset);
    }
  }

  if (usableAssets.length === 0) {
    return null;
  }

  const usableAssetIds = new Set(usableAssets.map((asset) => asset.id));
  const usableWorks: Work[] = [];
  for (const work of activeWorks) {
    if (work.kind === 'single') {
      if (usableAssetIds.has(work.assetId)) {
        usableWorks.push(work);
      }
      continue;
    }
    const members = work.members.filter((memberId) => usableAssetIds.has(memberId));
    if (members.length === 0) {
      continue;
    }
    const coverAssetId =
      work.coverAssetId !== null &&
      work.coverAssetId !== undefined &&
      members.includes(work.coverAssetId)
        ? work.coverAssetId
        : members[0]!;
    usableWorks.push({
      ...work,
      members,
      coverAssetId,
    });
  }

  if (usableWorks.length === 0) {
    return null;
  }

  const usableWorkIds = new Set(usableWorks.map((work) => work.id));
  const siteCollections: Collection[] = [];
  for (const collection of content.value.collections) {
    if (collection.withdrawn) {
      continue;
    }
    const workIds = collection.workIds.filter((workId) => usableWorkIds.has(workId));
    if (workIds.length === 0) {
      continue;
    }
    siteCollections.push({ ...collection, workIds });
  }
  siteCollections.sort((left, right) => left.order - right.order);

  const syntheticCollection: Collection | null =
    siteCollections.length === 0
      ? {
          id: SYNTHETIC_SITE_COLLECTION_ID,
          parentId: null,
          name: projectDoc.value.value.site.name,
          order: 0,
          workIds: usableWorks.map((work) => work.id),
          withdrawn: false,
        }
      : null;

  const mergedMediaByPath = new Map<string, PreviewOverlayMediaFile>();
  for (const [path, file] of basePack.mediaByPath.entries()) {
    mergedMediaByPath.set(path, {
      bytes: file.bytes,
      mime: file.mime,
      sha256: file.sha256,
    });
  }
  for (const [path, file] of siteMediaByPath.entries()) {
    mergedMediaByPath.set(path, file);
  }

  const uniqueIds = (ids: readonly string[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  };

  return {
    siteInfo: {
      name: projectDoc.value.value.site.name,
      author: projectDoc.value.value.site.author,
      footer: projectDoc.value.value.site.footer,
      ...(projectDoc.value.value.site.footerLinks === undefined
        ? {}
        : { footerLinks: projectDoc.value.value.site.footerLinks }),
    },
    assets: [...usableAssets, ...basePack.assets],
    assetFiles: { ...basePack.assetFiles, ...siteAssetFiles },
    mediaByPath: mergedMediaByPath,
    works: [...usableWorks, ...basePack.works],
    collections: [
      ...siteCollections,
      ...(syntheticCollection === null ? [] : [syntheticCollection]),
      ...basePack.collections,
    ],
    preferredWorkIds: uniqueIds([
      ...usableWorks.map((work) => work.id),
      ...basePack.singleWorks.map((work) => work.id),
    ]),
    preferredAssetIds: uniqueIds([
      ...usableAssets.map((asset) => asset.id),
      ...basePack.assets.map((asset) => asset.id),
    ]),
    preferredCollectionId:
      siteCollections[0]?.id ?? syntheticCollection?.id ?? basePack.collectionIds.all,
    detailWork:
      usableWorks.find((work) => work.kind === 'series') ??
      usableWorks[0] ??
      basePack.detailSeriesWork,
  };
}
