import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import type { Metadata, OutputInfo, OverlayOptions } from 'sharp';

import { MEDIA_ERROR_CODES, MediaError, asMediaError } from './errors.js';
import { openSharp } from './sharp-config.js';

export type ContactSheetToneTag = 'low-key' | 'mid-tone' | 'high-key';
export type ContactSheetAspect = 'landscape' | 'portrait' | 'square';

export interface ContactSheetEntry {
  readonly assetId: string;
  readonly sha256?: string;
  /** 仅允许指向 `assets/public/<sha>/<width>.webp` 派生图的路径，严禁传入 `assets/originals/`。 */
  readonly webpPath?: string;
  readonly aspect?: ContactSheetAspect;
}

export interface ContactSheetCell {
  readonly index: number;
  readonly badge: string;
  readonly assetId: string;
  readonly lumaAvg: number;
  readonly toneTag: ContactSheetToneTag;
  readonly aspect: ContactSheetAspect;
}

export interface ContactSheetResult {
  readonly webpBase64: string;
  readonly width: number;
  readonly height: number;
  readonly cells: readonly ContactSheetCell[];
}

export interface GenerateContactSheetOptions {
  readonly projectRoot?: string;
  readonly publicDir?: string;
  readonly entries: readonly ContactSheetEntry[];
  readonly columns?: number;
  readonly cellWidth?: number;
  readonly cellHeight?: number;
  readonly gap?: number;
  readonly quality?: number;
  /** 每张联系表最多渲染格数（默认 16，夹紧至 1..16；推荐 12–16）。 */
  readonly maxFrames?: number;
}

export const DEFAULT_CONTACT_SHEET_MAX_FRAMES = 16;
export const RECOMMENDED_CONTACT_SHEET_FRAMES = 12;

const SHA256_RE = /^[0-9a-f]{64}$/u;
const PUBLIC_WEBP_FILE_RE = /^(\d+)\.webp$/u;

function hasOriginalsSegment(targetPath: string): boolean {
  const normalized = targetPath.replaceAll('\\', '/').toLowerCase();
  return /(?:^|\/)assets\/originals(?:\/|$)/u.test(normalized);
}

function isWithinDirectory(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function assertSafePublicWebpPath(
  filePath: string,
  allowedPublicDir?: string,
): Promise<string> {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new MediaError(MEDIA_ERROR_CODES.invalidInput, '联系表派生图路径不能为空');
  }
  if (hasOriginalsSegment(filePath)) {
    throw new MediaError(
      MEDIA_ERROR_CODES.invalidInput,
      `隐私边界禁止联系表读取原片目录：${filePath}`,
      { path: filePath },
    );
  }
  if (path.extname(filePath).toLowerCase() !== '.webp') {
    throw new MediaError(
      MEDIA_ERROR_CODES.invalidInput,
      `联系表仅接受 .webp 派生文件：${filePath}`,
      { path: filePath },
    );
  }
  const resolved = path.resolve(filePath);
  if (allowedPublicDir !== undefined && !isWithinDirectory(allowedPublicDir, resolved)) {
    throw new MediaError(
      MEDIA_ERROR_CODES.invalidInput,
      `联系表文件路径越出 assets/public 边界：${filePath}`,
      { path: filePath },
    );
  }

  let realTarget: string | null = null;
  try {
    realTarget = await realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw asMediaError(
        error,
        MEDIA_ERROR_CODES.ioFailed,
        `校验派生图真实路径失败（${filePath}）`,
        filePath,
      );
    }
  }

  if (realTarget !== null) {
    if (hasOriginalsSegment(realTarget)) {
      throw new MediaError(
        MEDIA_ERROR_CODES.invalidInput,
        `隐私边界禁止联系表通过符号链接读取原片目录：${filePath} -> ${realTarget}`,
        { path: filePath },
      );
    }
    if (path.extname(realTarget).toLowerCase() !== '.webp') {
      throw new MediaError(
        MEDIA_ERROR_CODES.invalidInput,
        `联系表真实目标仅接受 .webp 派生文件：${filePath} -> ${realTarget}`,
        { path: filePath },
      );
    }
    if (allowedPublicDir !== undefined) {
      const realPublicDir = await realpath(allowedPublicDir).catch(() =>
        path.resolve(allowedPublicDir),
      );
      if (!isWithinDirectory(realPublicDir, realTarget)) {
        throw new MediaError(
          MEDIA_ERROR_CODES.invalidInput,
          `联系表真实路径越出 assets/public 边界：${filePath} -> ${realTarget}`,
          { path: filePath },
        );
      }
    }
  }

  return resolved;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(max, Math.max(min, raw));
}

/**
 * 在 `assets/public/<sha256>/` 下挑选最接近目标宽度的 `.webp` 派生文件。
 * 绝不访问 `assets/originals/`。
 */
export async function pickPublicWebpVariant(
  publicDir: string,
  sha256: string,
  preferredWidth = 480,
): Promise<string | null> {
  if (hasOriginalsSegment(publicDir)) {
    throw new MediaError(
      MEDIA_ERROR_CODES.invalidInput,
      `隐私边界禁止在原片目录查找派生图：${publicDir}`,
      { path: publicDir },
    );
  }
  if (!SHA256_RE.test(sha256)) {
    return null;
  }
  const resolvedPublicDir = path.resolve(publicDir);
  const realPublicDir = await realpath(resolvedPublicDir).catch(() => resolvedPublicDir);
  if (hasOriginalsSegment(realPublicDir)) {
    throw new MediaError(
      MEDIA_ERROR_CODES.invalidInput,
      `隐私边界禁止在原片目录查找派生图：${publicDir}`,
      { path: publicDir },
    );
  }
  const safePreferredWidth = clampInt(preferredWidth, 480, 1, 16_384);
  const shaDir = path.join(resolvedPublicDir, sha256);
  let names: string[];
  try {
    names = await readdir(shaDir);
  } catch {
    return null;
  }
  const candidates: Array<{ readonly width: number; readonly fileName: string }> = [];
  for (const name of names) {
    const match = PUBLIC_WEBP_FILE_RE.exec(name);
    if (match === null) {
      continue;
    }
    const width = Number.parseInt(match[1] ?? '', 10);
    if (Number.isInteger(width) && width > 0) {
      candidates.push({ width, fileName: name });
    }
  }
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((a, b) => a.width - b.width);
  const chosen =
    candidates.find((item) => item.width >= safePreferredWidth) ??
    candidates[candidates.length - 1]!;
  return assertSafePublicWebpPath(path.join(shaDir, chosen.fileName), resolvedPublicDir);
}

function classifyAspect(width: number, height: number): ContactSheetAspect {
  if (Math.abs(width - height) <= Math.max(1, Math.round(Math.min(width, height) * 0.04))) {
    return 'square';
  }
  return width > height ? 'landscape' : 'portrait';
}

function classifyToneTag(lumaAvg: number): ContactSheetToneTag {
  if (lumaAvg < 0.35) {
    return 'low-key';
  }
  if (lumaAvg > 0.65) {
    return 'high-key';
  }
  return 'mid-tone';
}

function formatBadgeLabel(index: number): string {
  return `#${String(index).padStart(2, '0')}`;
}

function buildBadgeSvg(badge: string): Buffer {
  const safe = badge.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="52" height="24" viewBox="0 0 52 24">` +
    `<rect x="0.5" y="0.5" width="51" height="23" rx="4" fill="#0b0c0e" fill-opacity="0.86" stroke="#ddc28e" stroke-opacity="0.85" stroke-width="1"/>` +
    `<text x="26" y="16" text-anchor="middle" font-family="ui-monospace, Consolas, monospace" font-size="13" font-weight="700" fill="#f0eee6">${safe}</text>` +
    `</svg>`;
  return Buffer.from(svg, 'utf8');
}

function computeLumaAvgFromRaw(
  data: Buffer,
  width: number,
  height: number,
  channels: number,
): number {
  const pixelCount = Math.max(1, width * height);
  // 稀疏均匀采样或全像素求均值（缩略图 <= 640x640，步长 2 即可兼顾精度与速度）。
  const step = pixelCount > 4096 ? 4 : 1;
  let sum = 0;
  let sampled = 0;
  for (let i = 0; i < pixelCount; i += step) {
    const offset = i * channels;
    const r = (data[offset] ?? 0) / 255;
    const g = (data[offset + 1] ?? 0) / 255;
    const b = (data[offset + 2] ?? 0) / 255;
    sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sampled += 1;
  }
  return Math.round((sum / Math.max(1, sampled)) * 1000) / 1000;
}

/**
 * 纯内存生成 1–16 格 WebP 联系表（推荐 12–16 格），绝不写任何临时文件，
 * 且严格只读 `assets/public/<sha>/<width>.webp` 派生文件（永不读取 `assets/originals/`）。
 */
export async function generateContactSheet(
  options: GenerateContactSheetOptions,
): Promise<ContactSheetResult> {
  const maxFrames = clampInt(options.maxFrames, DEFAULT_CONTACT_SHEET_MAX_FRAMES, 1, 16);
  const slice = options.entries.slice(0, maxFrames);
  if (slice.length === 0) {
    throw new MediaError(MEDIA_ERROR_CODES.invalidInput, '生成联系表至少需要 1 张照片');
  }

  const publicDir =
    options.publicDir !== undefined
      ? path.resolve(options.publicDir)
      : options.projectRoot !== undefined
        ? path.join(path.resolve(options.projectRoot), 'assets', 'public')
        : undefined;

  if (publicDir !== undefined && hasOriginalsSegment(publicDir)) {
    throw new MediaError(
      MEDIA_ERROR_CODES.invalidInput,
      `隐私边界禁止联系表使用原片目录：${publicDir}`,
      { path: publicDir },
    );
  }

  const columns = clampInt(options.columns, 4, 1, 8);
  const cellWidth = clampInt(options.cellWidth, 260, 96, 640);
  const cellHeight = clampInt(options.cellHeight, 195, 96, 640);
  const gap = clampInt(options.gap, 12, 4, 48);
  const quality = clampInt(options.quality, 80, 30, 100);

  const resolvedPaths: Array<{ readonly entry: ContactSheetEntry; readonly absPath: string }> = [];
  for (const entry of slice) {
    if (entry.webpPath !== undefined) {
      resolvedPaths.push({
        entry,
        absPath: await assertSafePublicWebpPath(entry.webpPath, publicDir),
      });
      continue;
    }
    if (publicDir === undefined || entry.sha256 === undefined) {
      throw new MediaError(
        MEDIA_ERROR_CODES.invalidInput,
        `素材 ${entry.assetId} 缺少 webpPath 或 publicDir+sha256`,
      );
    }
    const picked = await pickPublicWebpVariant(publicDir, entry.sha256);
    if (picked === null) {
      throw new MediaError(
        MEDIA_ERROR_CODES.missingFile,
        `未找到素材 ${entry.assetId} 的公开派生 WebP（assets/public/${entry.sha256}/）`,
      );
    }
    resolvedPaths.push({
      entry,
      absPath: await assertSafePublicWebpPath(picked, publicDir),
    });
  }

  const rows = Math.ceil(resolvedPaths.length / columns);
  const actualCols = Math.min(columns, resolvedPaths.length);
  const width = gap + actualCols * (cellWidth + gap);
  const height = gap + rows * (cellHeight + gap);

  const innerPad = 6;
  const thumbMaxW = Math.max(32, cellWidth - innerPad * 2);
  const thumbMaxH = Math.max(32, cellHeight - innerPad * 2);

  // 所有单元格共享同一尺寸底框，仅生成一次并复用。
  const frameBg = await openSharp({
    create: {
      width: cellWidth,
      height: cellHeight,
      channels: 4,
      background: { r: 20, g: 22, b: 26, alpha: 1 },
    },
  })
    .png({ compressionLevel: 1 })
    .toBuffer();

  const composites: OverlayOptions[] = [];
  const cells: ContactSheetCell[] = [];

  for (let i = 0; i < resolvedPaths.length; i += 1) {
    const { entry, absPath } = resolvedPaths[i]!;
    const index = i + 1;
    const badge = formatBadgeLabel(index);
    const col = i % actualCols;
    const row = Math.floor(i / actualCols);
    const cellLeft = gap + col * (cellWidth + gap);
    const cellTop = gap + row * (cellHeight + gap);

    let fileBytes: Buffer;
    try {
      fileBytes = await readFile(absPath);
    } catch (error) {
      throw asMediaError(
        error,
        MEDIA_ERROR_CODES.ioFailed,
        `读取派生图失败（${absPath}）`,
        absPath,
      );
    }

    let meta: Metadata;
    let cellThumb: { readonly data: Buffer; readonly info: OutputInfo };
    let lumaAvg: number;
    try {
      meta = await openSharp(fileBytes).metadata();
      // 单次像素解码：直接输出紧凑 sRGB raw 像素用于合成与亮度统计，避免 3 次重复解码 WebP。
      cellThumb = await openSharp(fileBytes)
        .rotate()
        .flatten({ background: { r: 20, g: 22, b: 26 } })
        .toColorspace('srgb')
        .resize({ width: thumbMaxW, height: thumbMaxH, fit: 'inside' })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      lumaAvg = computeLumaAvgFromRaw(
        cellThumb.data,
        cellThumb.info.width,
        cellThumb.info.height,
        cellThumb.info.channels,
      );
    } catch (error) {
      throw asMediaError(
        error,
        MEDIA_ERROR_CODES.decodeFailed,
        `解码联系表派生图失败（${absPath}）`,
        absPath,
      );
    }

    const orientation = meta.orientation ?? 1;
    const isTransposed = orientation >= 5 && orientation <= 8;
    const srcW =
      meta.autoOrient?.width ?? (isTransposed ? meta.height : meta.width) ?? cellThumb.info.width;
    const srcH =
      meta.autoOrient?.height ?? (isTransposed ? meta.width : meta.height) ?? cellThumb.info.height;
    const aspect = entry.aspect ?? classifyAspect(srcW, srcH);
    const toneTag = classifyToneTag(lumaAvg);

    const thumbLeft = cellLeft + Math.floor((cellWidth - cellThumb.info.width) / 2);
    const thumbTop = cellTop + Math.floor((cellHeight - cellThumb.info.height) / 2);

    composites.push({ input: frameBg, left: cellLeft, top: cellTop });
    composites.push({
      input: cellThumb.data,
      raw: {
        width: cellThumb.info.width,
        height: cellThumb.info.height,
        channels: cellThumb.info.channels,
      },
      left: thumbLeft,
      top: thumbTop,
    });
    composites.push({ input: buildBadgeSvg(badge), left: cellLeft + 6, top: cellTop + 6 });

    cells.push({
      index,
      badge,
      assetId: entry.assetId,
      lumaAvg,
      toneTag,
      aspect,
    });
  }

  try {
    const webpBuffer = await openSharp({
      create: {
        width,
        height,
        channels: 4,
        background: { r: 11, g: 12, b: 14, alpha: 1 },
      },
    })
      .composite(composites)
      .webp({ quality, effort: 4 })
      .toBuffer();

    return {
      webpBase64: webpBuffer.toString('base64'),
      width,
      height,
      cells,
    };
  } catch (error) {
    throw asMediaError(error, MEDIA_ERROR_CODES.encodeFailed, '编码联系表 WebP 失败');
  }
}

/**
 * 纯内存将已有预览图规范缩放为不超过 `maxWidth`（默认 640px）的静态无元数据 WebP。
 * 拒绝透传动图 WebP 与未剥离 EXIF/XMP/IPTC 的输入；所有异常统一封装为 `MediaError`。
 */
export async function normalizePreviewWebp(
  bytes: Uint8Array | Buffer,
  maxWidth = 640,
): Promise<Buffer> {
  const safeMaxWidth = clampInt(maxWidth, 640, 1, 16_384);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.byteLength === 0) {
    throw new MediaError(MEDIA_ERROR_CODES.decodeFailed, '规范化预览 WebP 失败：输入缓冲为空');
  }
  try {
    const meta = await openSharp(buf).metadata();
    const orientation = meta.orientation ?? 1;
    const isAnimated = (meta.pages ?? 1) > 1;
    const hasMetadata =
      meta.exif !== undefined || meta.xmp !== undefined || meta.iptc !== undefined;
    if (
      meta.format === 'webp' &&
      orientation === 1 &&
      (meta.width ?? 0) <= safeMaxWidth &&
      !isAnimated &&
      !hasMetadata
    ) {
      return buf;
    }
    return await openSharp(buf, { page: 0 })
      .rotate()
      .resize({ width: safeMaxWidth, withoutEnlargement: true })
      .webp({ quality: 82, effort: 4 })
      .toBuffer();
  } catch (error) {
    throw asMediaError(error, MEDIA_ERROR_CODES.decodeFailed, '规范化预览 WebP 失败');
  }
}
