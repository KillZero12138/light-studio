import { open, readFile, stat } from 'node:fs/promises';

import exifr from 'exifr';

import { inspectIsobmffBrand } from './heic.js';
import { detectRawFormat, extractRawExifBuffers } from './raw.js';
import { MAX_SOURCE_FILE_BYTES, openSharp } from './sharp-config.js';

/**
 * 相机 EXIF 摘要（与 `@psb/core-schema` 的 `ExifSummary` 结构保持一致；
 * 本包 L1 不依赖 `core-schema`，因此在此声明结构化同构类型）。
 *
 * 隐私边界（M08-R05 / ADR-0094 D-283）：绝不解析也不输出 GPS 经纬度，`location` 恒为 `null`。
 */
export interface ExifSummary {
  readonly capturedAt: string | null;
  readonly camera: string | null;
  readonly lens: string | null;
  readonly focalLength: string | null;
  readonly aperture: string | null;
  readonly shutter: string | null;
  readonly iso: number | null;
  readonly location: null;
  readonly readOk: boolean;
}

/** 从 EXIF 生成的可读参数条目（对应 `Asset.params` 中 `source: 'exif'` 项）。 */
export interface ExifParamItem {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly source: 'exif';
}

export interface ExtractedImageExif {
  readonly exif: ExifSummary;
  readonly params: readonly ExifParamItem[];
}

const EXIFR_PARSE_OPTIONS = {
  ifd0: {
    translateKeys: true,
    translateValues: true,
    reviveValues: false,
  },
  ifd1: false,
  exif: true,
  gps: false,
  interop: false,
  xmp: false,
  icc: false,
  iptc: false,
  jfif: false,
  ihdr: false,
  makerNote: false,
  userComment: false,
  translateKeys: true,
  translateValues: true,
  reviveValues: false,
  sanitize: true,
  mergeOutput: true,
} as const;

const HEADER_PROBE_BYTES = 4096;

function emptyExifSummary(): ExifSummary {
  return {
    capturedAt: null,
    camera: null,
    lens: null,
    focalLength: null,
    aperture: null,
    shutter: null,
    iso: null,
    location: null,
    readOk: false,
  };
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.replaceAll('\0', '').trim();
  return normalized.length > 0 ? normalized : null;
}

function positiveFiniteNumber(value: unknown): number | null {
  if (Array.isArray(value)) {
    return value.length > 0 ? positiveFiniteNumber(value[0]) : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function joinBrandAndModel(make: string | null, model: string | null): string | null {
  if (make === null && model === null) {
    return null;
  }
  if (make === null) {
    return model;
  }
  if (model === null) {
    return make;
  }
  const makeLower = make.toLowerCase();
  const modelLower = model.toLowerCase();
  const firstWord = makeLower.split(/\s+/u)[0] ?? makeLower;
  if (
    modelLower.startsWith(makeLower) ||
    (firstWord.length > 1 && modelLower.startsWith(firstWord))
  ) {
    return model;
  }
  return `${make} ${model}`;
}

function formatNumberTrimmed(value: number): string {
  return String(Number(value.toFixed(1)));
}

function formatLensSpec(raw: unknown): string | null {
  if (typeof raw === 'string') {
    return cleanText(raw);
  }
  if (!Array.isArray(raw) || raw.length < 2) {
    return null;
  }
  const nums = raw.map((item) => positiveFiniteNumber(item));
  const minFocal = nums[0] ?? null;
  const maxFocal = nums[1] ?? null;
  const minFAtMin = nums[2] ?? null;
  const minFAtMax = nums[3] ?? null;
  if (minFocal === null) {
    return null;
  }
  const focalPart =
    maxFocal !== null && Math.abs(maxFocal - minFocal) > 0.05
      ? `${formatNumberTrimmed(minFocal)}-${formatNumberTrimmed(maxFocal)}mm`
      : `${formatNumberTrimmed(minFocal)}mm`;

  let aperturePart = '';
  if (minFAtMin !== null) {
    aperturePart =
      minFAtMax !== null && Math.abs(minFAtMax - minFAtMin) > 0.05
        ? ` f/${formatNumberTrimmed(minFAtMin)}-${formatNumberTrimmed(minFAtMax)}`
        : ` f/${formatNumberTrimmed(minFAtMin)}`;
  }
  return `${focalPart}${aperturePart}`;
}

function formatLens(tags: Record<string, unknown>): string | null {
  const lensMake = cleanText(tags['LensMake']);
  const lensModel = cleanText(tags['LensModel']);
  if (lensModel !== null) {
    return joinBrandAndModel(lensMake, lensModel);
  }
  const spec = formatLensSpec(tags['LensSpecification'] ?? tags['LensInfo']);
  if (spec !== null) {
    return joinBrandAndModel(lensMake, spec);
  }
  return null;
}

function formatFocalLength(tags: Record<string, unknown>): string | null {
  const value =
    positiveFiniteNumber(tags['FocalLength']) ??
    positiveFiniteNumber(tags['FocalLengthIn35mmFormat']);
  return value === null ? null : `${formatNumberTrimmed(value)}mm`;
}

function formatAperture(tags: Record<string, unknown>): string | null {
  let value = positiveFiniteNumber(tags['FNumber']);
  if (value === null) {
    const apex = tags['ApertureValue'];
    if (typeof apex === 'number' && Number.isFinite(apex)) {
      const converted = 2 ** (apex / 2);
      if (Number.isFinite(converted) && converted > 0) {
        value = converted;
      }
    }
  }
  return value === null ? null : `f/${formatNumberTrimmed(value)}`;
}

function formatShutter(tags: Record<string, unknown>): string | null {
  let seconds = positiveFiniteNumber(tags['ExposureTime']);
  if (seconds === null) {
    const sv = tags['ShutterSpeedValue'];
    if (typeof sv === 'number' && Number.isFinite(sv)) {
      const converted = 2 ** -sv;
      if (Number.isFinite(converted) && converted > 0) {
        seconds = converted;
      }
    }
  }
  if (seconds === null) {
    return null;
  }
  if (seconds >= 1) {
    return `${formatNumberTrimmed(seconds)}s`;
  }
  const denominator = Math.round(1 / seconds);
  if (!Number.isSafeInteger(denominator)) {
    return null;
  }
  // 始终要求倒数误差 < 2%，确保 0.4s (2/5s)、0.3s、0.6s 等常见小数快门不被错算成 1/3s 或 1/2s。
  if (denominator >= 2 && Math.abs(1 / denominator - seconds) / seconds < 0.02) {
    return `1/${denominator}s`;
  }
  return `${formatNumberTrimmed(seconds)}s`;
}

function formatIso(tags: Record<string, unknown>): number | null {
  const baseIso =
    positiveFiniteNumber(tags['ISO']) ??
    positiveFiniteNumber(tags['ISOSpeedRatings']) ??
    positiveFiniteNumber(tags['PhotographicSensitivity']);
  const extendedIso =
    positiveFiniteNumber(tags['RecommendedExposureIndex']) ??
    positiveFiniteNumber(tags['ISOSpeed']) ??
    positiveFiniteNumber(tags['StandardOutputSensitivity']);
  // EXIF 0x8827 为 uint16，ISO > 65535 时会饱和在 65535，优先读取 RecommendedExposureIndex / StandardOutputSensitivity。
  const value = baseIso !== null && baseIso < 65535 ? baseIso : (extendedIso ?? baseIso);
  if (value === null) {
    return null;
  }
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : null;
}

function normalizeTimezoneOffset(raw: unknown): string | null {
  const text = cleanText(raw);
  if (text === null) {
    return null;
  }
  if (text === 'Z' || text === 'z') {
    return 'Z';
  }
  const match = /^([+-])(\d{2}):?(\d{2})$/u.exec(text);
  if (match === null) {
    return null;
  }
  const [, sign, hhStr, mmStr] = match;
  const hh = Number(hhStr);
  const mm = Number(mmStr);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return `${sign}${hhStr}:${mmStr}`;
}

function normalizeSubsecDigits(raw: unknown): string | null {
  const text =
    typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
      ? String(Math.trunc(raw))
      : cleanText(raw);
  if (text === null || !/^\d+$/u.test(text)) {
    return null;
  }
  return text.slice(0, 3).padEnd(3, '0');
}

function normalizeDateString(raw: string, offsetTag?: unknown, subsecTag?: unknown): string | null {
  const trimmed = raw.replaceAll('\0', '').trim();
  if (trimmed === '') {
    return null;
  }
  const exifMatch =
    /^(\d{4})[:-](\d{2})[:-](\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?)?$/u.exec(
      trimmed,
    );
  if (exifMatch === null) {
    return null;
  }
  const [
    ,
    yearStr,
    monthStr,
    dayStr,
    hourStr = '00',
    minuteStr = '00',
    secondStr = '00',
    inlineSubsec,
    inlineZone,
  ] = exifMatch;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  const second = Number(secondStr);
  if (
    year < 1 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  // 使用 UTC 往返校验公历日期合法性，拒绝 2026:02:31 等自动进位脏值。
  const calendarCheck = new Date(Date.UTC(2000, month - 1, day));
  calendarCheck.setUTCFullYear(year);
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  let tz: string | null = null;
  if (inlineZone !== undefined) {
    tz = normalizeTimezoneOffset(inlineZone);
    if (tz === null) {
      return null;
    }
  } else if (offsetTag !== undefined) {
    tz = normalizeTimezoneOffset(offsetTag);
  }
  const finalTz = tz ?? 'Z';

  const normalizedSubsec =
    inlineSubsec !== undefined
      ? inlineSubsec.slice(0, 3).padEnd(3, '0')
      : normalizeSubsecDigits(subsecTag);

  const msPart = normalizedSubsec !== null ? `.${normalizedSubsec}` : finalTz === 'Z' ? '.000' : '';
  const rfc3339 = `${yearStr}-${monthStr}-${dayStr}T${hourStr}:${minuteStr}:${secondStr}${msPart}${finalTz}`;

  const candidate = new Date(rfc3339);
  if (Number.isNaN(candidate.getTime())) {
    return null;
  }
  const utcYear = candidate.getUTCFullYear();
  if (utcYear < 1 || utcYear > 9999) {
    return null;
  }
  return rfc3339;
}

function formatCapturedAt(tags: Record<string, unknown>): string | null {
  const fallbackOffset =
    tags['OffsetTimeOriginal'] ?? tags['OffsetTimeDigitized'] ?? tags['OffsetTime'];
  const candidates: readonly (readonly [string, string, string])[] = [
    ['DateTimeOriginal', 'OffsetTimeOriginal', 'SubSecTimeOriginal'],
    ['CreateDate', 'OffsetTimeDigitized', 'SubSecTimeDigitized'],
    ['ModifyDate', 'OffsetTime', 'SubSecTime'],
  ];

  for (const [dateKey, offsetKey, subsecKey] of candidates) {
    const raw = tags[dateKey];
    const offsetRaw = tags[offsetKey] ?? fallbackOffset;
    const subsecRaw = tags[subsecKey];
    if (raw instanceof Date) {
      const utcYear = raw.getUTCFullYear();
      if (!Number.isNaN(raw.getTime()) && utcYear >= 1 && utcYear <= 9999) {
        return raw.toISOString();
      }
      continue;
    }
    if (typeof raw === 'string') {
      const normalized = normalizeDateString(raw, offsetRaw, subsecRaw);
      if (normalized !== null) {
        return normalized;
      }
    }
  }
  return null;
}

function formatWallClockCapturedAt(capturedAt: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/u.exec(capturedAt.trim());
  if (match !== null) {
    return `${match[1]} ${match[2]}`;
  }
  return capturedAt.slice(0, 19).replace('T', ' ');
}

/**
 * 根据 EXIF 摘要生成可读的参数条目数组（全部标记 `source: 'exif'`）。
 * 绝不输出 `location` 或任何 GPS 坐标；拍摄时间保持本地挂钟时间，不做 UTC 偏移。
 */
export function buildExifParamItems(exif: ExifSummary): ExifParamItem[] {
  const items: ExifParamItem[] = [];
  if (exif.camera !== null) {
    items.push({ key: 'camera', label: '相机', value: exif.camera, source: 'exif' });
  }
  if (exif.lens !== null) {
    items.push({ key: 'lens', label: '镜头', value: exif.lens, source: 'exif' });
  }
  if (exif.focalLength !== null) {
    items.push({ key: 'focalLength', label: '焦距', value: exif.focalLength, source: 'exif' });
  }
  if (exif.aperture !== null) {
    items.push({ key: 'aperture', label: '光圈', value: exif.aperture, source: 'exif' });
  }
  if (exif.shutter !== null) {
    items.push({ key: 'shutter', label: '快门', value: exif.shutter, source: 'exif' });
  }
  if (exif.iso !== null) {
    items.push({ key: 'iso', label: 'ISO', value: String(exif.iso), source: 'exif' });
  }
  if (exif.capturedAt !== null) {
    items.push({
      key: 'capturedAt',
      label: '拍摄时间',
      value: formatWallClockCapturedAt(exif.capturedAt),
      source: 'exif',
    });
  }
  return items;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isGpsFieldName(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower.startsWith('gps') || lower === 'latitude' || lower === 'longitude' || lower === 'altitude'
  );
}

function mergeCameraTags(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || isGpsFieldName(key) || target[key] !== undefined) {
      continue;
    }
    target[key] = value;
  }
}

function hasCompleteCameraTags(tags: Record<string, unknown>): boolean {
  const hasCamera = tags['Make'] !== undefined || tags['Model'] !== undefined;
  const hasLens =
    tags['LensModel'] !== undefined ||
    tags['LensSpecification'] !== undefined ||
    tags['LensInfo'] !== undefined;
  const hasFocal =
    tags['FocalLength'] !== undefined || tags['FocalLengthIn35mmFormat'] !== undefined;
  const hasAperture = tags['FNumber'] !== undefined || tags['ApertureValue'] !== undefined;
  const hasShutter = tags['ExposureTime'] !== undefined || tags['ShutterSpeedValue'] !== undefined;
  const hasIso =
    tags['ISO'] !== undefined ||
    tags['ISOSpeedRatings'] !== undefined ||
    tags['PhotographicSensitivity'] !== undefined ||
    tags['RecommendedExposureIndex'] !== undefined ||
    tags['StandardOutputSensitivity'] !== undefined;
  const hasDate =
    tags['DateTimeOriginal'] !== undefined ||
    tags['CreateDate'] !== undefined ||
    tags['ModifyDate'] !== undefined;
  return hasCamera && hasLens && hasFocal && hasAperture && hasShutter && hasIso && hasDate;
}

type ExifContainerHint = 'webp' | 'non-exifr-raw' | 'tiff-or-raw' | 'standard';

function classifyContainerHeader(header: Buffer): ExifContainerHint {
  if (
    header.byteLength >= 12 &&
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  if (header.byteLength >= 16 && header.subarray(0, 16).toString('ascii') === 'FUJIFILMCCD-RAW ') {
    return 'non-exifr-raw';
  }
  if (inspectIsobmffBrand(header) === 'cr3') {
    return 'non-exifr-raw';
  }
  if (header.byteLength >= 4) {
    const magic4 = header.subarray(0, 4).toString('latin1');
    if (magic4 === 'IIRO' || magic4 === 'IIRS' || magic4 === 'MMOR' || magic4 === 'IIU\0') {
      return 'non-exifr-raw';
    }
    if (magic4 === 'II*\0' || magic4 === 'MM\0*') {
      return 'tiff-or-raw';
    }
  }
  return 'standard';
}

async function readHeaderPrefix(absPath: string, sourceBuffer?: Buffer): Promise<Buffer | null> {
  if (sourceBuffer !== undefined) {
    return sourceBuffer.subarray(0, Math.min(sourceBuffer.byteLength, HEADER_PROBE_BYTES));
  }
  let handle;
  try {
    handle = await open(absPath, 'r');
    const buf = Buffer.allocUnsafe(HEADER_PROBE_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEADER_PROBE_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readBoundedFileBytes(
  absPath: string,
  sourceBuffer?: Buffer,
): Promise<Buffer | null> {
  if (sourceBuffer !== undefined) {
    return sourceBuffer.byteLength <= MAX_SOURCE_FILE_BYTES ? sourceBuffer : null;
  }
  try {
    const info = await stat(absPath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_SOURCE_FILE_BYTES) {
      return null;
    }
    return await readFile(absPath);
  } catch {
    return null;
  }
}

export interface ExtractImageExifOptions {
  /** 可选预读字节缓冲（例如导入后对已落盘副本只读盘一次），避免重复读大文件。 */
  readonly sourceBuffer?: Buffer;
}

async function parseRawExifTags(
  absPath: string,
  sourceBuffer?: Buffer,
): Promise<Record<string, unknown> | null> {
  const header = await readHeaderPrefix(absPath, sourceBuffer);
  if (header === null || header.byteLength === 0) {
    return null;
  }

  const containerHint = classifyContainerHeader(header);
  const merged: Record<string, unknown> = {};

  // WebP 不直接受 exifr 识别：仅对真正的 WebP 调用 sharp.metadata() 提取 EXIF 块（走缓冲输入避免 Windows mmap 占句柄）。
  if (containerHint === 'webp') {
    const webpBytes = await readBoundedFileBytes(absPath, sourceBuffer);
    if (webpBytes === null) {
      return null;
    }
    try {
      const metadata = await openSharp(webpBytes).metadata();
      const raw = metadata.exif;
      if (raw === undefined || raw.byteLength === 0) {
        return null;
      }
      const tiffSlice =
        raw.byteLength >= 6 && raw.subarray(0, 6).toString('ascii') === 'Exif\0\0'
          ? raw.subarray(6)
          : raw;
      const parsed: unknown = await exifr.parse(tiffSlice, EXIFR_PARSE_OPTIONS);
      if (isPlainRecord(parsed)) {
        mergeCameraTags(merged, parsed);
        return Object.keys(merged).length > 0 ? merged : null;
      }
      return null;
    } catch {
      return null;
    }
  }

  // 非标准 TIFF 封装的相机 RAW（CR3 / RAF / ORF / RW2）直接走 RAW EXIF 切片通道，不先跑无意义的 exifr 文件嗅探。
  if (containerHint === 'non-exifr-raw') {
    const bytes = await readBoundedFileBytes(absPath, sourceBuffer);
    if (bytes === null) {
      return null;
    }
    try {
      const rawFormat = detectRawFormat(bytes, absPath);
      if (rawFormat === null) {
        return null;
      }
      const rawBuffers = extractRawExifBuffers(bytes, rawFormat);
      for (const buf of rawBuffers) {
        try {
          const parsed: unknown = await exifr.parse(buf, EXIFR_PARSE_OPTIONS);
          if (isPlainRecord(parsed)) {
            mergeCameraTags(merged, parsed);
            if (hasCompleteCameraTags(merged)) {
              break;
            }
          }
        } catch {
          // 单个片段解析失败不影响后续备用预览 JPEG。
        }
      }
    } catch {
      return Object.keys(merged).length > 0 ? merged : null;
    }
    return Object.keys(merged).length > 0 ? merged : null;
  }

  // JPEG / PNG / HEIC / 标准 TIFF 或 TIFF 类 RAW：先走 exifr（对路径按块读取，不将整文件载入内存）。
  let directParsed = false;
  try {
    const direct: unknown = await exifr.parse(sourceBuffer ?? absPath, EXIFR_PARSE_OPTIONS);
    directParsed = true;
    if (isPlainRecord(direct)) {
      mergeCameraTags(merged, direct);
    }
  } catch {
    // 解析失败或容器不含 EXIF。
  }

  // 非 TIFF/RAW 容器（JPEG / PNG / HEIC 等）无需再整文件读入内存或调用 sharp.metadata()。
  if (containerHint === 'standard' || hasCompleteCameraTags(merged)) {
    return Object.keys(merged).length > 0 ? merged : null;
  }

  // 标准 TIFF 魔数（普通 TIFF 或 DNG / CR2 / NEF / ARW）：仅在缺少核心标签时再检查是否为 RAW 并补扫内嵌预览。
  const bytes = await readBoundedFileBytes(absPath, sourceBuffer);
  if (bytes === null) {
    return Object.keys(merged).length > 0 ? merged : null;
  }

  let rawFormat: ReturnType<typeof detectRawFormat>;
  let rawBuffers: readonly Buffer[] = [];
  try {
    rawFormat = detectRawFormat(bytes, absPath);
    if (rawFormat !== null) {
      rawBuffers = extractRawExifBuffers(bytes, rawFormat);
    }
  } catch {
    return Object.keys(merged).length > 0 ? merged : null;
  }

  if (rawFormat === null) {
    return Object.keys(merged).length > 0 ? merged : null;
  }

  for (const buf of rawBuffers) {
    // 跳过已由上方 exifr.parse 解析过的完整原始缓冲，避免对同一份 RAW 重复解析 2 次。
    if (directParsed && buf === bytes) {
      continue;
    }
    try {
      const parsed: unknown = await exifr.parse(buf, EXIFR_PARSE_OPTIONS);
      if (isPlainRecord(parsed)) {
        mergeCameraTags(merged, parsed);
        if (hasCompleteCameraTags(merged)) {
          break;
        }
      }
    } catch {
      // 单个片段解析失败不影响后续备用预览 JPEG。
    }
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

/**
 * 提取单张图片的基础相机 EXIF 摘要与可读参数条目。
 *
 * - 关闭 GPS 段解析，且 `location` 强制保持 `null`；
 * - 文件不存在、无 EXIF 或坏 EXIF 头部时安全返回 `readOk: false` 与空 `params: []`，绝不抛错。
 */
export async function extractImageExif(
  absPath: string,
  options?: ExtractImageExifOptions,
): Promise<ExtractedImageExif> {
  const tags = await parseRawExifTags(absPath, options?.sourceBuffer);
  if (tags === null) {
    return { exif: emptyExifSummary(), params: [] };
  }

  const camera = joinBrandAndModel(cleanText(tags['Make']), cleanText(tags['Model']));
  const lens = formatLens(tags);
  const focalLength = formatFocalLength(tags);
  const aperture = formatAperture(tags);
  const shutter = formatShutter(tags);
  const iso = formatIso(tags);
  const capturedAt = formatCapturedAt(tags);

  const readOk =
    capturedAt !== null ||
    camera !== null ||
    lens !== null ||
    focalLength !== null ||
    aperture !== null ||
    shutter !== null ||
    iso !== null;

  const exif: ExifSummary = {
    capturedAt,
    camera,
    lens,
    focalLength,
    aperture,
    shutter,
    iso,
    location: null,
    readOk,
  };
  return {
    exif,
    params: readOk ? buildExifParamItems(exif) : [],
  };
}
