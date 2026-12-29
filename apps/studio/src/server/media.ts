/**
 * 只读取图通道（studio-http.md §3 / §5，ADR-0047 的 B1 前置 P2）。
 *
 * 两条路由同一原则：**只认 id / sha，不接受路径**。
 * - `/api/asset/:id/image`：id → `content/assets.json` 的 sha256 → 项目派生目录
 *   `assets/public/<sha>/<w>.webp`；缺档取不大于请求宽度的最大档，再缺回原件。
 *   派生目录可重建，读不到只回退，不在这里补渲染（渲染归导入与构建）。
 * - `/api/import/thumb/:sha`：sha 必须出现在**本次扫描会话**里；用 `renderVariants`
 *   以单档 128px/WebP 渲染到系统临时目录，读入内存后删目录，内存 LRU 上限 256。
 *
 * 鉴权与来路门在路由分发之前（auth.ts），本文件不重复判定。
 */

import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AssetSchema, effectiveAssetDimensions, type Asset } from '@psb/core-schema';
import {
  VARIANT_ENCODER_VERSION,
  planVariants,
  protectionParamsDigest,
  readDirectoryDigest,
  readImageMeta,
  renderVariants,
  sha256Hex,
  type VariantPlan,
  type VariantProtectionConfig,
} from '@psb/media';
import {
  assetsIndexFilePath,
  publicDirPath,
  readProjectDocument,
  resolveSafeOriginalPath,
  rmWithRetry,
} from '@psb/project-io';
import { loadContentTolerant, resolveProjectAssetProtection } from '@psb/skill-cli';

import { DERIVE_POOL } from './import.js';
import { failureOf, ioFailure } from './state.js';
import type { StudioFailure } from './types.js';

/** 契约白名单（studio-http.md §3）：默认 480，其它值按 usage 拒收。 */
export const IMAGE_WIDTHS = [480, 960, 1440, 2160] as const;
export type ImageWidth = (typeof IMAGE_WIDTHS)[number];

export function isImageWidth(value: number): value is ImageWidth {
  return (IMAGE_WIDTHS as readonly number[]).includes(value);
}

/** `/api/import/thumb/:sha` 允许的宽度白名单（P3-05 / ImportLightbox 1440px 支持）。 */
export const IMPORT_THUMB_WIDTHS = [128, 480, 960, 1440] as const;
export type ImportThumbWidth = (typeof IMPORT_THUMB_WIDTHS)[number];

export function isImportThumbWidth(value: number): value is ImportThumbWidth {
  return (IMPORT_THUMB_WIDTHS as readonly number[]).includes(value);
}

/** 未启用保护的常规派生图与原件：路径内容寻址不可变（studio-http.md §3）。 */
const IMAGE_CACHE_CONTROL = 'private, max-age=86400, immutable';

/** 已启用水印 / EXIF 底框保护的派生图：使用内容哈希 ETag + no-cache 确保重绘后立即可见新像素。 */
const PROTECTED_IMAGE_CACHE_CONTROL = 'private, no-cache';

/** 导入缩略图属于一次扫描会话，不跨会话缓存。 */
const THUMB_CACHE_CONTROL = 'no-store';

const THUMB_WIDTH: ImportThumbWidth = 128;
const THUMB_LRU_CAPACITY = 256;
const SCAN_SESSION_CAPACITY = 5_000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

/** 并发按需 WebP 回退渲染去重表，避免同一素材 50 路并发重复解码（V-15）。 */
const inFlightFallbackRenders = new Map<string, Promise<MediaResult<BinaryPayload> | null>>();
/** 并发导入缩略图渲染去重表（V-15）。 */
const inFlightThumbRenders = new Map<string, Promise<MediaResult<Buffer>>>();

export interface BinaryPayload {
  readonly bytes: Buffer;
  readonly contentType: string;
  readonly cacheControl: string;
  readonly etag?: string;
}

export type MediaResult<T> = { readonly ok: true; readonly value: T } | StudioFailure;

/** 扫描会话里一条候选的最小信息：缩略图渲染要原图路径与尺寸。 */
export interface ScanSessionEntry {
  readonly path: string;
  readonly width: number;
  readonly height: number;
}

/**
 * 扫描会话 + 缩略图 LRU。
 *
 * 会话只保留**最近一次成功扫描**的 sha 表（重新扫描即替换）；LRU 是内容寻址的，
 * 但命中前仍先查会话——旧扫描的缓存不能绕过「本次扫描没出现过」这条门。
 */
export class MediaSession {
  private scan = new Map<string, ScanSessionEntry>();
  private readonly thumbs = new Map<string, Buffer>();

  constructor(
    private readonly thumbCapacity = THUMB_LRU_CAPACITY,
    private readonly scanCapacity = SCAN_SESSION_CAPACITY,
  ) {}

  replaceScan(entries: Iterable<readonly [string, ScanSessionEntry]>): void {
    this.scan = new Map();
    this.mergeScan(entries);
  }

  mergeScan(entries: Iterable<readonly [string, ScanSessionEntry]>): void {
    for (const [sha, entry] of entries) {
      this.scan.delete(sha);
      this.scan.set(sha, entry);
      while (this.scan.size > this.scanCapacity) {
        const oldest = this.scan.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        this.scan.delete(oldest);
      }
    }
  }

  clear(): void {
    this.scan.clear();
    this.thumbs.clear();
  }

  scanEntry(sha: string): ScanSessionEntry | undefined {
    const entry = this.scan.get(sha);
    if (entry !== undefined) {
      this.scan.delete(sha);
      this.scan.set(sha, entry);
    }
    return entry;
  }

  private thumbKey(sha: string, width: ImportThumbWidth): string {
    return width === THUMB_WIDTH ? sha : `${sha}:${String(width)}`;
  }

  getThumb(sha: string, width: ImportThumbWidth = THUMB_WIDTH): Buffer | undefined {
    const key = this.thumbKey(sha, width);
    const cached = this.thumbs.get(key);
    if (cached !== undefined) {
      // Map 的插入顺序即 LRU 顺序：命中后移到末尾。
      this.thumbs.delete(key);
      this.thumbs.set(key, cached);
    }
    return cached;
  }

  setThumb(sha: string, bytes: Buffer, width: ImportThumbWidth = THUMB_WIDTH): void {
    const key = this.thumbKey(sha, width);
    this.thumbs.delete(key);
    this.thumbs.set(key, bytes);
    while (this.thumbs.size > this.thumbCapacity) {
      const oldest = this.thumbs.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.thumbs.delete(oldest);
    }
  }

  /** 只给测试断言容量用。 */
  get thumbCount(): number {
    return this.thumbs.size;
  }

  /** 只给测试断言扫描表上限用。 */
  get scanCount(): number {
    return this.scan.size;
  }
}

async function resolveAssetProtection(
  root: string,
  asset: Asset,
): Promise<MediaResult<VariantProtectionConfig | undefined>> {
  let doc;
  try {
    doc = await readProjectDocument(root);
  } catch {
    return { ok: true, value: undefined };
  }
  if (!doc.ok || doc.value.kind !== 'v2') {
    return { ok: true, value: undefined };
  }
  const mp = doc.value.value.settings.mediaProtection;
  if (mp?.watermark?.enabled !== true && mp?.exifFrame?.enabled !== true) {
    return { ok: true, value: undefined };
  }
  const content = await loadContentTolerant(root, {
    skipPages: true,
    includeAssetBytes: false,
  }).catch(() => null);
  try {
    const protection = await resolveProjectAssetProtection(
      root,
      doc.value.value,
      asset,
      content?.value.assets ?? [asset],
      content?.value.works ?? [],
    );
    return { ok: true, value: protection };
  } catch (error) {
    return ioFailure(error);
  }
}

function isDegradedVariantWidth(
  asset: Asset,
  rotation: 0 | 90 | 180 | 270,
  requested: ImageWidth,
  actual: number,
): boolean {
  if (asset.width <= 0 || asset.height <= 0) {
    return false;
  }
  const effective = effectiveAssetDimensions({
    width: asset.width,
    height: asset.height,
    rotation,
  });
  const planned = planVariants({
    absPath: asset.originalPath,
    format: 'webp',
    width: effective.width,
    height: effective.height,
    storageWidth: effective.width,
    storageHeight: effective.height,
    orientation: 1,
    hasAlpha: false,
    space: 'srgb',
    hasExif: false,
    bytes: asset.bytes,
  });
  const expectedWidth = planned.widths.filter((w) => w <= requested).at(-1);
  return expectedWidth !== undefined && actual < expectedWidth;
}

/** `GET /api/asset/:id/image?width=`。 */
export async function readAssetImage(
  root: string,
  rawId: string,
  width: ImageWidth,
): Promise<MediaResult<BinaryPayload>> {
  const asset = await findAsset(root, rawId);
  if (asset === null) {
    return notFound('content/assets.json');
  }

  const rotation = asset.rotation ?? 0;
  const protectionResult = await resolveAssetProtection(root, asset);
  if (!protectionResult.ok) {
    return protectionResult;
  }
  const protection = protectionResult.value;
  const protectionActive = protection !== undefined;
  const sidecarActive = protectionActive || rotation !== 0;
  const expectedDigest = sidecarActive ? protectionParamsDigest(protection, rotation) : null;
  const variant = await findVariant(root, asset.sha256, width);
  // 严格比对 `.psb-digest` 实际内容与 `protectionParamsDigest(protection, rotation)`（V-06）：
  // - 开启保护或旋转时，摘要缺失或不相等一律拒绝命中缓存；
  // - 未开启保护且未旋转时，目录残留旧 `.psb-digest` 同样拒绝命中（防止关闭水印/复位旋转后继续吐出旧图）。
  const digestMatches =
    variant !== null &&
    (sidecarActive
      ? variant.actualDigest !== null && variant.actualDigest === expectedDigest
      : !variant.hasDigestFile && variant.actualDigest === null);

  if (variant !== null && digestMatches) {
    const degraded = isDegradedVariantWidth(asset, rotation, width, variant.width);
    if (sidecarActive) {
      const contentTag = sha256Hex(variant.bytes).slice(0, 12);
      return {
        ok: true,
        value: {
          bytes: variant.bytes,
          contentType: 'image/webp',
          cacheControl: PROTECTED_IMAGE_CACHE_CONTROL,
          etag: `"${asset.sha256}-${String(variant.width)}-${contentTag}"`,
        },
      };
    }
    return {
      ok: true,
      value: {
        bytes: variant.bytes,
        contentType: 'image/webp',
        cacheControl: degraded ? PROTECTED_IMAGE_CACHE_CONTROL : IMAGE_CACHE_CONTROL,
        etag: `"${asset.sha256}-${String(variant.width)}"`,
      },
    };
  }

  const staleSidecarMismatch = variant !== null && !digestMatches;
  if (sidecarActive || staleSidecarMismatch || isNonBrowserRenderableMime(asset.mime)) {
    const renderedFallback = await renderAssetWebpFallbackDedup(
      root,
      asset,
      width,
      protection,
      expectedDigest,
    );
    if (renderedFallback !== null) {
      return renderedFallback;
    }
    if (sidecarActive) {
      // rotation 非 0 或保护开启时严禁将未旋转/未加保护的原片字节直接原样吐给前端！
      return ioFailure(new Error(`无法实时渲染受保护预览图：${asset.originalPath}`));
    }
  }

  const original = await readOriginal(root, asset);
  if (!original.ok) {
    return original;
  }
  return {
    ok: true,
    value: {
      bytes: original.value,
      contentType: asset.mime,
      cacheControl: PROTECTED_IMAGE_CACHE_CONTROL,
      etag: `"${asset.sha256}-original"`,
    },
  };
}

/** `GET /api/import/thumb/:sha`（支持可选 `?width=128|480|960|1440`，默认 128）。 */
export async function readImportThumb(
  session: MediaSession,
  rawSha: string,
  width: ImportThumbWidth = THUMB_WIDTH,
): Promise<MediaResult<BinaryPayload>> {
  if (!SHA256_PATTERN.test(rawSha)) {
    return notFound();
  }
  const entry = session.scanEntry(rawSha);
  if (entry === undefined) {
    return notFound();
  }

  const cached = session.getThumb(rawSha, width);
  if (cached !== undefined) {
    return {
      ok: true,
      value: { bytes: cached, contentType: 'image/webp', cacheControl: THUMB_CACHE_CONTROL },
    };
  }

  const dedupKey = `${rawSha}:${String(width)}:${entry.path}`;
  let inflight = inFlightThumbRenders.get(dedupKey);
  if (inflight === undefined) {
    inflight = renderImportThumb(entry, rawSha, width).finally(() => {
      if (inFlightThumbRenders.get(dedupKey) === inflight) {
        inFlightThumbRenders.delete(dedupKey);
      }
    });
    inFlightThumbRenders.set(dedupKey, inflight);
  }
  const rendered = await inflight;
  if (!rendered.ok) {
    return rendered;
  }
  session.setThumb(rawSha, rendered.value, width);
  return {
    ok: true,
    value: {
      bytes: rendered.value,
      contentType: 'image/webp',
      cacheControl: THUMB_CACHE_CONTROL,
    },
  };
}

/** `assets.json` 里按 id 找一条；单条坏数据跳过，整份读不出按 not-found（读路由不修数据）。 */
async function findAsset(root: string, rawId: string): Promise<Asset | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(assetsIndexFilePath(root), 'utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) {
    return null;
  }
  for (const entry of parsed) {
    const result = AssetSchema.safeParse(entry);
    if (result.success && result.data.id === rawId) {
      return result.data;
    }
  }
  return null;
}

/**
 * 在 `assets/public/<sha>/` 里挑不大于请求宽度的最大 WebP 档。
 * 目录不存在、没有可用档位、单档读失败都返回 null，由调用方回退原件。
 */
async function findVariant(
  root: string,
  sha256: string,
  requested: ImageWidth,
): Promise<{
  readonly bytes: Buffer;
  readonly width: number;
  readonly actualDigest: string | null;
  readonly hasDigestFile: boolean;
} | null> {
  const dir = join(publicDirPath(root), sha256);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const hasDigestFile = names.includes('.psb-digest');
  const actualDigest = hasDigestFile ? await readDirectoryDigest(dir) : null;
  const widths = [
    ...new Set(
      names
        .map((name) => /^(\d+)\.webp$/u.exec(name)?.[1])
        .filter((raw): raw is string => raw !== undefined)
        .map((raw) => Number(raw))
        .filter((width) => Number.isInteger(width) && width > 0 && width <= requested),
    ),
  ].sort((left, right) => right - left);

  for (const width of widths) {
    try {
      return {
        bytes: await readFile(join(dir, `${String(width)}.webp`)),
        width,
        actualDigest,
        hasDigestFile,
      };
    } catch {
      // 这一档读不出来就试下一档；全部失败回原件。
    }
  }
  return null;
}

async function readOriginal(root: string, asset: Asset): Promise<MediaResult<Buffer>> {
  const resolved = await resolveSafeOriginalPath(root, asset.originalPath);
  if (!resolved.ok) {
    if (resolved.reason === 'missing') {
      return notFound(asset.originalPath);
    }
    if (resolved.reason === 'unreadable') {
      return ioFailure(new Error(resolved.detail ?? 'original unreadable'));
    }
    return notFound('content/assets.json');
  }
  try {
    return { ok: true, value: await readFile(resolved.realPath) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return notFound(asset.originalPath);
    }
    return ioFailure(error);
  }
}

function isNonBrowserRenderableMime(mime: string): boolean {
  return mime === 'image/heic' || mime === 'image/tiff' || mime.startsWith('image/x-');
}

function renderAssetWebpFallbackDedup(
  root: string,
  asset: Asset,
  width: ImageWidth,
  protection: VariantProtectionConfig | undefined,
  expectedDigest: string | null,
): Promise<MediaResult<BinaryPayload> | null> {
  const key = `${root}\0${asset.id}\0${String(width)}\0${expectedDigest ?? 'plain'}\0${asset.sha256}`;
  const existing = inFlightFallbackRenders.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const promise = renderAssetWebpFallback(root, asset, width, protection).finally(() => {
    if (inFlightFallbackRenders.get(key) === promise) {
      inFlightFallbackRenders.delete(key);
    }
  });
  inFlightFallbackRenders.set(key, promise);
  return promise;
}

/**
 * 浏览器不可直渲格式（HEIC / TIFF / 相机 RAW）或开启旋转/保护/摘要失配时按需临时生成单档 WebP 回退。
 * 单次读盘共享 `sourceBuffer` 并走 `DERIVE_POOL` 并发上限（V-15）；原件不存在先返回 `not-found`。
 */
async function renderAssetWebpFallback(
  root: string,
  asset: Asset,
  width: ImageWidth,
  protection?: VariantProtectionConfig,
): Promise<MediaResult<BinaryPayload> | null> {
  const resolved = await resolveSafeOriginalPath(root, asset.originalPath);
  if (!resolved.ok) {
    if (resolved.reason === 'missing') {
      return notFound(asset.originalPath);
    }
    if (resolved.reason === 'unreadable') {
      return ioFailure(new Error(resolved.detail ?? 'original unreadable'));
    }
    return notFound('content/assets.json');
  }
  const target = resolved.realPath;

  let dir: string | null = null;
  try {
    const rotation = asset.rotation ?? 0;
    const sourceBuffer = await readFile(target);
    const meta = await readImageMeta(target, { sourceBuffer });
    const effective = effectiveAssetDimensions({
      width: meta.width,
      height: meta.height,
      rotation,
    });
    const renderWidth = Math.max(1, Math.min(width, Math.floor(effective.width)));
    const plan: VariantPlan = {
      sourceWidth: effective.width,
      sourceHeight: effective.height,
      widths: [renderWidth],
      formats: ['webp'],
      maxWidth: renderWidth,
      encoderVersion: VARIANT_ENCODER_VERSION,
    };
    dir = await mkdtemp(join(tmpdir(), 'psb-asset-fallback-'));
    const rendered = await renderVariants(
      {
        absPath: target,
        sha256: asset.sha256,
        outDir: dir,
        naming: 'public',
        sourceBuffer,
        ...(protection === undefined ? {} : { protection }),
        ...(rotation === 0 ? {} : { rotation }),
      },
      plan,
      DERIVE_POOL,
    );
    const variant = rendered.variants[0];
    if (variant === undefined) {
      return null;
    }
    const bytes = await readFile(variant.path);
    if (rotation !== 0 || protection !== undefined) {
      const contentTag = sha256Hex(bytes).slice(0, 12);
      return {
        ok: true,
        value: {
          bytes,
          contentType: 'image/webp',
          cacheControl: PROTECTED_IMAGE_CACHE_CONTROL,
          etag: `"${asset.sha256}-${String(width)}-${contentTag}"`,
        },
      };
    }
    return {
      ok: true,
      value: {
        bytes,
        contentType: 'image/webp',
        cacheControl: PROTECTED_IMAGE_CACHE_CONTROL,
        etag: `"${asset.sha256}-${String(width)}-fallback"`,
      },
    };
  } catch {
    return null;
  } finally {
    if (dir !== null) {
      await rmWithRetry(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * 单档 WebP 缩略图：临时目录 → renderVariants（走共享 DERIVE_POOL）→ 读入内存 → 删目录。
 * 源图比目标窄时不放大（withoutEnlargement 在 media 里），宽度取源宽。
 */
async function renderImportThumb(
  entry: ScanSessionEntry,
  sha256: string,
  targetWidth: ImportThumbWidth,
): Promise<MediaResult<Buffer>> {
  const width = Math.max(1, Math.min(targetWidth, Math.floor(entry.width)));
  const plan: VariantPlan = {
    sourceWidth: entry.width,
    sourceHeight: entry.height,
    widths: [width],
    formats: ['webp'],
    maxWidth: targetWidth,
    encoderVersion: VARIANT_ENCODER_VERSION,
  };

  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), 'psb-thumb-'));
    const rendered = await renderVariants(
      { absPath: entry.path, sha256, outDir: dir, naming: 'public' },
      plan,
      DERIVE_POOL,
    );
    const variant = rendered.variants[0];
    if (variant === undefined) {
      return failureOf({ errorKind: 'internal', params: { stage: 'import-thumb' } });
    }
    return { ok: true, value: await readFile(variant.path) };
  } catch (error) {
    return ioFailure(error);
  } finally {
    if (dir !== null) {
      await rmWithRetry(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function notFound(path?: string): StudioFailure {
  return failureOf({
    errorKind: 'precondition',
    precondition: path === undefined ? { reason: 'not-found' } : { reason: 'not-found', path },
  });
}
