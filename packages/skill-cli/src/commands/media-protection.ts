import { existsSync } from 'node:fs';
import { lstat, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  effectiveAssetDimensions,
  type Asset,
  type AssetAmbientColors,
  type Project,
  type ProjectV2,
  type Work,
} from '@psb/core-schema';
import {
  createWorkerPool,
  extractAmbientColors,
  hasActiveProtection,
  planVariants,
  readImageMeta,
  renderVariants,
  sha256File,
  type MediaWorkerPool,
  type VariantProtectionConfig,
} from '@psb/media';
import { publicDirPath, resolveSafeOriginalPath, writeAssetsIndex } from '@psb/project-io';

export interface ReapplyProtectionFailure {
  readonly assetId: string;
  readonly reason: string;
}

export interface ReapplyProtectionSummary {
  readonly total: number;
  readonly rebuilt: number;
  readonly cached: number;
  readonly failed: number;
  readonly failures?: readonly ReapplyProtectionFailure[];
  readonly ambientColorsUpdated?: boolean;
  readonly ambientColorsById?: Readonly<Record<string, AssetAmbientColors>>;
}

/** 仅允许光栅 Logo 格式（明确拒绝 HEIC / HEIF / 相机 RAW / SVG，避免静默剥离水印，P2-23）。 */
const SUPPORTED_LOGO_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.webp',
  '.jpg',
  '.jpeg',
  '.tif',
  '.tiff',
]);
const SUPPORTED_LOGO_FORMATS: ReadonlySet<string> = new Set(['png', 'webp', 'jpeg', 'tiff']);
const SUPPORTED_LOGO_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/webp',
  'image/jpeg',
  'image/tiff',
]);

async function assertSupportedRasterLogo(absPath: string, label: string): Promise<void> {
  const ext = extname(absPath).toLowerCase();
  if (!SUPPORTED_LOGO_EXTENSIONS.has(ext)) {
    throw new Error(
      `不支持的水印 Logo 格式（${label}）：仅支持 PNG / WebP / JPEG / TIFF，不支持 ${ext || '未知扩展名'}`,
    );
  }
  let meta;
  try {
    meta = await readImageMeta(absPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`水印 Logo 图片无法解析（${label}）：${detail}`, { cause: error });
  }
  if (!SUPPORTED_LOGO_FORMATS.has(meta.format)) {
    throw new Error(
      `不支持的水印 Logo 真实格式（${label}）：检测到 ${meta.format}，仅支持 PNG / WebP / JPEG / TIFF`,
    );
  }
}

async function resolveLogoPathChecked(
  root: string,
  assets: readonly Asset[],
  logoAssetId: string | null | undefined,
  logoPath: string | null | undefined,
  strict: boolean,
): Promise<{
  readonly absPath: string | null;
  readonly relPath: string | null;
  readonly sha256: string | null;
}> {
  const failOrNull = (message: string) => {
    if (strict) {
      throw new Error(message);
    }
    return { absPath: null, relPath: null, sha256: null };
  };

  if (typeof logoAssetId === 'string' && logoAssetId.trim().length > 0) {
    const trimmedId = logoAssetId.trim();
    const matched = assets.find((entry) => entry.id === trimmedId);
    if (matched === undefined) {
      return failOrNull(`水印 Logo 素材不存在：${trimmedId}`);
    }
    if (strict && !SUPPORTED_LOGO_MIMES.has(matched.mime)) {
      return failOrNull(
        `不支持的水印 Logo 素材格式（${matched.mime}）：仅支持 PNG / WebP / JPEG / TIFF`,
      );
    }
    const resolved = await resolveSafeOriginalPath(root, matched.originalPath);
    if (!resolved.ok) {
      return failOrNull(`水印 Logo 素材文件不可读或越界：${matched.originalPath}`);
    }
    if (strict) {
      await assertSupportedRasterLogo(resolved.realPath, matched.originalPath);
    }
    const sha256 = await sha256File(resolved.realPath);
    return { absPath: resolved.realPath, relPath: resolved.normalized, sha256 };
  }

  if (typeof logoPath === 'string' && logoPath.trim().length > 0) {
    const trimmed = logoPath.trim();
    if (isAbsolute(trimmed) || trimmed.includes('\0')) {
      return failOrNull(`水印 Logo 路径必须是站点内相对路径：${trimmed}`);
    }
    if (strict) {
      const ext = extname(trimmed).toLowerCase();
      if (!SUPPORTED_LOGO_EXTENSIONS.has(ext)) {
        return failOrNull(
          `不支持的水印 Logo 格式（${trimmed}）：仅支持 PNG / WebP / JPEG / TIFF，不支持 ${ext || '未知扩展名'}`,
        );
      }
    }
    const candidate = resolve(root, trimmed);
    try {
      const info = await lstat(candidate);
      if (info.isSymbolicLink() || !info.isFile()) {
        return failOrNull(`水印 Logo 必须是普通文件且禁止符号链接：${trimmed}`);
      }
      const realRoot = await realpath(root);
      const realTarget = await realpath(candidate);
      const rel = relative(realRoot, realTarget);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        return failOrNull(`水印 Logo 路径越界：${trimmed}`);
      }
      if (strict) {
        await assertSupportedRasterLogo(realTarget, trimmed);
      }
      const sha256 = await sha256File(realTarget);
      return { absPath: realTarget, relPath: rel.replaceAll('\\', '/'), sha256 };
    } catch (error) {
      if (strict) {
        if (error instanceof Error && error.message.includes('水印 Logo')) {
          throw error;
        }
        return failOrNull(`水印 Logo 文件不存在或不可读：${trimmed}`);
      }
      return { absPath: null, relPath: null, sha256: null };
    }
  }

  return { absPath: null, relPath: null, sha256: null };
}

async function resolveSafeLogoPath(
  root: string,
  assets: readonly Asset[],
  logoAssetId: string | null | undefined,
  logoPath: string | null | undefined,
): Promise<{ readonly absPath: string | null; readonly sha256: string | null }> {
  const resolved = await resolveLogoPathChecked(root, assets, logoAssetId, logoPath, true);
  return { absPath: resolved.absPath, sha256: resolved.sha256 };
}

/**
 * 只读计算当前站点水印 Logo 的实际文件字节 SHA-256（供构建/导出/验证新鲜度判定使用，P2-04）。
 *
 * 仅在 `mediaProtection.watermark.enabled === true && mode === 'logo'` 时读取文件字节；
 * 缺失/不可读时不抛错，返回 `undefined` 让新鲜度比对自然失效，并在正式构建保护重绘时显式报错。
 */
export async function resolveProjectWatermarkLogoDigest(
  root: string,
  project: Project | ProjectV2,
  assets: readonly Asset[],
): Promise<{ readonly sha256: string; readonly relPath: string } | undefined> {
  const wm = project.settings.mediaProtection?.watermark;
  if (wm?.enabled !== true || wm.mode !== 'logo') {
    return undefined;
  }
  const resolved = await resolveLogoPathChecked(root, assets, wm.logoAssetId, wm.logoPath, false);
  if (resolved.sha256 === null || resolved.relPath === null) {
    return undefined;
  }
  return { sha256: resolved.sha256, relPath: resolved.relPath };
}

function resolveWorkTitleForAsset(asset: Asset, works: readonly Work[]): string {
  const single = works.find(
    (work) => work.kind === 'single' && !work.withdrawn && work.assetId === asset.id,
  );
  if (single !== undefined && single.title.trim().length > 0) {
    return single.title.trim();
  }
  const series = works.find(
    (work) => work.kind === 'series' && !work.withdrawn && work.members.includes(asset.id),
  );
  if (series !== undefined && series.title.trim().length > 0) {
    return series.title.trim();
  }
  return asset.title;
}

/**
 * 为单张素材解析站点级无损保护配置（水印 + 非 GPS EXIF 底框）。
 *
 * 严格遵循 M08-R05：绝不读取或透传 GPS 经纬度。
 */
export async function resolveProjectAssetProtection(
  root: string,
  project: Project | ProjectV2,
  asset: Pick<Asset, 'id' | 'title' | 'exif'>,
  allAssets: readonly Asset[],
  works: readonly Work[],
): Promise<VariantProtectionConfig | undefined> {
  const mp = project.settings.mediaProtection;
  if (mp === undefined) {
    return undefined;
  }

  let watermark: VariantProtectionConfig['watermark'];
  if (mp.watermark?.enabled === true) {
    const logo =
      mp.watermark.mode === 'logo'
        ? await resolveSafeLogoPath(
            root,
            allAssets,
            mp.watermark.logoAssetId,
            mp.watermark.logoPath,
          )
        : { absPath: null, sha256: null };
    if (
      mp.watermark.mode === 'logo' &&
      logo.absPath === null &&
      mp.watermark.text.trim().length === 0
    ) {
      throw new Error('已启用 Logo 水印但未配置有效的 Logo 图片文件');
    }
    watermark = {
      enabled: true,
      mode: mp.watermark.mode,
      text: mp.watermark.text,
      position: mp.watermark.position,
      opacity: mp.watermark.opacity,
      scale: mp.watermark.scale,
      margin: mp.watermark.margin,
      logoAbsPath: logo.absPath,
      logoSha256: logo.sha256,
    };
  }

  let exifFrame: VariantProtectionConfig['exifFrame'];
  if (mp.exifFrame?.enabled === true) {
    exifFrame = {
      enabled: true,
      theme: mp.exifFrame.theme,
      borderRatio: mp.exifFrame.borderRatio,
      ...(mp.exifFrame.fields === undefined ? {} : { fields: mp.exifFrame.fields }),
      meta: {
        title: resolveWorkTitleForAsset(asset as Asset, works),
        author: project.site.author,
        camera: asset.exif?.camera ?? null,
        lens: asset.exif?.lens ?? null,
        focalLength: asset.exif?.focalLength ?? null,
        aperture: asset.exif?.aperture ?? null,
        shutter: asset.exif?.shutter ?? null,
        iso: asset.exif?.iso ?? null,
        capturedAt: asset.exif?.capturedAt ?? null,
      },
    };
  }

  const combined: VariantProtectionConfig = {
    ...(watermark === undefined ? {} : { watermark }),
    ...(exifFrame === undefined ? {} : { exifFrame }),
  };
  return hasActiveProtection(combined) ? combined : undefined;
}

async function pruneStalePublicVariants(
  outDir: string,
  allowedWidths: readonly number[],
): Promise<void> {
  const keep = new Set(allowedWidths);
  const names = await readdir(outDir).catch(() => [] as string[]);
  for (const name of names) {
    const match = /^(\d+)\.(?:webp|avif|jpeg)$/u.exec(name);
    if (match === null) {
      continue;
    }
    const width = Number(match[1]);
    if (!keep.has(width)) {
      await rm(join(outDir, name), { force: true }).catch(() => undefined);
    }
  }
}

/**
 * 为单张素材按当前站点保护配置与素材 `rotation` 同步重绘 `assets/public/<sha256>/` 派生图。
 *
 * - 原片 `assets/originals/` 100% 只读；
 * - 按 `effectiveAssetDimensions` 有效宽高规划档位，先旋正再缩放合成水印/EXIF 底框；
 * - 发生重绘时清理旧方向遗留的不匹配宽度档文件，并在 `rotation` 复位为 `0` 且无保护时移除 `.psb-digest`。
 */
export async function renderSingleAssetPublicVariants(
  root: string,
  project: Project | ProjectV2,
  asset: Asset,
  allAssets: readonly Asset[],
  works: readonly Work[],
  pool?: MediaWorkerPool,
): Promise<{ readonly cached: boolean; readonly skipped: boolean }> {
  const resolvedOriginal = await resolveSafeOriginalPath(root, asset.originalPath);
  if (!resolvedOriginal.ok) {
    return { cached: false, skipped: true };
  }
  const absOriginal = resolvedOriginal.realPath;

  const outDir = join(publicDirPath(root), asset.sha256);
  const rotation = asset.rotation ?? 0;
  const protection = await resolveProjectAssetProtection(root, project, asset, allAssets, works);
  const originalBytes = await readFile(absOriginal);
  const meta = await readImageMeta(absOriginal, { sourceBuffer: originalBytes });
  const effective = effectiveAssetDimensions({
    width: meta.width,
    height: meta.height,
    rotation,
  });
  const plan = planVariants({
    ...meta,
    width: effective.width,
    height: effective.height,
  });
  const rendered = await renderVariants(
    {
      absPath: absOriginal,
      sha256: asset.sha256,
      outDir,
      naming: 'public',
      sourceBuffer: originalBytes,
      ...(protection === undefined ? {} : { protection }),
      ...(rotation === 0 ? {} : { rotation }),
    },
    plan,
    pool,
  );
  if (!rendered.cached) {
    await pruneStalePublicVariants(outDir, plan.widths);
  }
  return { cached: rendered.cached, skipped: false };
}

/**
 * 保证 `assets/public/<sha>/` 与当前 `project.settings.mediaProtection` 及各照片 `rotation` 完全同步。
 *
 * - 未开启保护、无手动旋转（`rotation: 0`）且无遗留 `.psb-digest` 侧车时零 I/O 直接放行（不影响既有无保护夹具测试）；
 * - 开启保护、存在非 `0°` 旋转或曾经旋转/开启过（存在 `.psb-digest`）时按侧车摘要检测失效并原子重建；
 * - 对尚未携带 `ambientColors` 或刚因旋转/保护变化发生重绘的照片按需计算 `ambientColors`；
 * - 100% 只读 `assets/originals/`，绝不修改任何原片字节。
 */
export async function ensureProjectProtectedVariants(
  root: string,
  project: Project | ProjectV2,
  assets: readonly Asset[],
  works: readonly Work[],
  options?: {
    readonly force?: boolean;
    readonly pool?: MediaWorkerPool;
    readonly persistAmbientColors?: boolean;
  },
): Promise<ReapplyProtectionSummary> {
  const imageAssets = assets.filter((asset) => asset.mime.startsWith('image/'));
  let total = 0;
  let rebuilt = 0;
  let cached = 0;
  let failed = 0;
  const failures: ReapplyProtectionFailure[] = [];
  const ambientColorsById: Record<string, AssetAmbientColors> = {};

  const mp = project.settings.mediaProtection;
  const globalProtectionEnabled =
    mp?.watermark?.enabled === true || mp?.exifFrame?.enabled === true;
  const pool = options?.pool ?? createWorkerPool();

  for (const asset of imageAssets) {
    const outDir = join(publicDirPath(root), asset.sha256);
    const rotation = asset.rotation ?? 0;
    const hasRotation = rotation !== 0;
    const hasSidecar = existsSync(join(outDir, '.psb-digest'));
    if (!globalProtectionEnabled && !hasRotation && !hasSidecar && options?.force !== true) {
      continue;
    }
    const resolvedOriginal = await resolveSafeOriginalPath(root, asset.originalPath);
    if (!resolvedOriginal.ok) {
      continue;
    }
    const absOriginal = resolvedOriginal.realPath;
    total += 1;
    try {
      const rendered = await renderSingleAssetPublicVariants(
        root,
        project,
        asset,
        assets,
        works,
        pool,
      );
      if (rendered.cached) {
        cached += 1;
      } else {
        rebuilt += 1;
      }
      if (asset.ambientColors === undefined || !rendered.cached) {
        const sampled = await extractAmbientColors(absOriginal, { rotation }).catch(
          () => undefined,
        );
        if (sampled !== undefined) {
          ambientColorsById[asset.id] = sampled;
        }
      }
    } catch (error) {
      failed += 1;
      failures.push({
        assetId: asset.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let ambientColorsUpdated = false;
  if (options?.persistAmbientColors === true && Object.keys(ambientColorsById).length > 0) {
    let changed = false;
    const nextAssets = assets.map((asset) => {
      const nextColors = ambientColorsById[asset.id];
      if (nextColors === undefined) {
        return asset;
      }
      if (
        asset.ambientColors?.top === nextColors.top &&
        asset.ambientColors?.bottom === nextColors.bottom
      ) {
        return asset;
      }
      changed = true;
      return { ...asset, ambientColors: nextColors };
    });
    if (changed) {
      await writeAssetsIndex(root, nextAssets).catch(() => undefined);
      ambientColorsUpdated = true;
    }
  }

  return {
    total,
    rebuilt,
    cached,
    failed,
    ...(failures.length === 0 ? {} : { failures }),
    ...(ambientColorsUpdated ? { ambientColorsUpdated: true } : {}),
    ...(Object.keys(ambientColorsById).length === 0 ? {} : { ambientColorsById }),
  };
}
