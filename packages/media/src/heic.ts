import libheifFactory, {
  type HeifContext,
  type HeifDecodedImage,
  type HeifError,
  type HeifImageHandle,
  type LibheifModule,
} from 'libheif-js/libheif-wasm/libheif-bundle.mjs';

import { MEDIA_ERROR_CODES, MediaError } from './errors.js';
import { MAX_INPUT_PIXELS } from './sharp-config.js';

export type IsobmffBrand = 'heic' | 'avif' | 'cr3';

export interface HeicMeta {
  readonly width: number;
  readonly height: number;
  readonly hasAlpha: boolean;
  readonly hasExif: boolean;
  readonly space?: string;
}

export interface DecodedHeicRgba {
  readonly width: number;
  readonly height: number;
  readonly rgba: Buffer;
  readonly iccProfile?: Buffer;
}

interface HeicNclxProfile {
  readonly colorPrimaries: number;
  readonly transferCharacteristics: number;
  readonly matrixCoefficients: number;
}

const HEIC_CODEC_BRANDS: ReadonlySet<string> = new Set(['heic', 'heix', 'hevc', 'hevx']);
const HEIF_CONTAINER_BRANDS: ReadonlySet<string> = new Set(['mif1', 'msf1']);
const AVIF_BRANDS: ReadonlySet<string> = new Set(['avif', 'avis']);
const ALLOWED_HEIC_ITEM_TYPES: ReadonlySet<string> = new Set(['hvc1', 'grid', 'iden', 'iovl']);
const DERIVED_HEIC_ITEM_TYPES: ReadonlySet<string> = new Set(['grid', 'iden', 'iovl']);
const EXIF_HEADER = Buffer.from('Exif\0\0', 'ascii');
const EXIF_TYPE_FILTER_BYTES = [0x45, 0x78, 0x69, 0x66, 0x00] as const;
const MAX_FTYP_SCAN_BYTES = 4096;
const MAX_HEIC_DIMENSION = 32_768;
const MAX_HEIC_PIXELS = MAX_INPUT_PIXELS;
const MAX_HEIC_ICC_BYTES = 16 * 1024 * 1024;
const MIN_HEIC_ICC_BYTES = 128;
const MAX_HEIC_TILES = 4096n;
const MAX_HEIC_MEMORY_BLOCK_BYTES = 256n * 1024n * 1024n;
const MAX_HEIC_TOTAL_MEMORY_BYTES = 512n * 1024n * 1024n;
const MAX_HEIC_SECURITY_LIMITS_BYTES = 112;
const MAX_HEIC_REF_DEPTH_ITEMS = 256;
const MAX_HEIC_REF_SLOTS = 64;
const HEIC_HEAP_HIGH_WATER_BYTES = 128 * 1024 * 1024;
const NCLX_PRIMARIES_BT2020 = 9;
const NCLX_PRIMARIES_DISPLAY_P3 = 12;

let cachedLibheif: LibheifModule | undefined;
let cachedDisplayP3Icc: Buffer | undefined;
/** 串行化全部 libheif WASM 操作（含元数据读取与像素解码），避免并发调用触发 memory.grow 分离 HEAPU8。 */
let heicDecodeQueue: Promise<void> = Promise.resolve();
let pendingHeicTasks = 0;

function resetLibheif(): void {
  cachedLibheif = undefined;
}

function maybeResetLibheifAfterDrain(): void {
  if (pendingHeicTasks !== 0 || cachedLibheif === undefined) {
    return;
  }
  const heapBytes = cachedLibheif.HEAPU8?.byteLength ?? 0;
  if (heapBytes > HEIC_HEAP_HIGH_WATER_BYTES) {
    resetLibheif();
  }
}

function isWasmTrapError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'RuntimeError') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /runtimeerror|memory access out of bounds|unreachable|wasm|abort/iu.test(message);
}

function safeRelease(fn: () => void): void {
  try {
    fn();
  } catch {
    resetLibheif();
  }
}

function safeFree(libheif: LibheifModule, ptr: number): void {
  if (ptr !== 0 && typeof libheif._free === 'function') {
    safeRelease(() => libheif._free?.(ptr));
  }
}

function fourccFromU32(value: number): string {
  return String.fromCharCode(
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  );
}

function assertHeicDimensions(width: number, height: number, absPath: string): void {
  if (
    !Number.isInteger(width) ||
    width <= 0 ||
    !Number.isInteger(height) ||
    height <= 0 ||
    width > MAX_HEIC_DIMENSION ||
    height > MAX_HEIC_DIMENSION ||
    width * height > MAX_HEIC_PIXELS
  ) {
    throw new MediaError(
      MEDIA_ERROR_CODES.decodeFailed,
      `HEIC 主图像尺寸超限或非法（${width}x${height}，${absPath}）`,
      { path: absPath },
    );
  }
}

function runHeicSerialized<T>(task: () => T | Promise<T>): Promise<T> {
  pendingHeicTasks += 1;
  const wrapped = async (): Promise<T> => {
    try {
      return await task();
    } finally {
      pendingHeicTasks -= 1;
      maybeResetLibheifAfterDrain();
    }
  };
  const next = heicDecodeQueue.then(wrapped, wrapped);
  heicDecodeQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function s15Fixed16(value: number): number {
  return Math.round(value * 65536);
}

function buildXyzTag(x: number, y: number, z: number): Buffer {
  const buf = Buffer.alloc(20);
  buf.write('XYZ ', 0, 'ascii');
  buf.writeInt32BE(s15Fixed16(x), 8);
  buf.writeInt32BE(s15Fixed16(y), 12);
  buf.writeInt32BE(s15Fixed16(z), 16);
  return buf;
}

function buildDescTag(text: string): Buffer {
  const asciiLen = text.length + 1;
  const rawLen = 12 + asciiLen + 8 + 3 + 67;
  const paddedLen = Math.ceil(rawLen / 4) * 4;
  const buf = Buffer.alloc(paddedLen);
  buf.write('desc', 0, 'ascii');
  buf.writeUInt32BE(asciiLen, 8);
  buf.write(text, 12, 'ascii');
  return buf;
}

function buildTextTag(text: string): Buffer {
  const rawLen = 8 + text.length + 1;
  const paddedLen = Math.ceil(rawLen / 4) * 4;
  const buf = Buffer.alloc(paddedLen);
  buf.write('text', 0, 'ascii');
  buf.write(text, 8, 'ascii');
  return buf;
}

function buildSrgbCurvTag(): Buffer {
  // 256-entry exact sRGB transfer curve (ICC v2 `curv` type), shared by rTRC/gTRC/bTRC.
  const entries = 256;
  const buf = Buffer.alloc(12 + entries * 2);
  buf.write('curv', 0, 'ascii');
  buf.writeUInt32BE(entries, 8);
  for (let i = 0; i < entries; i += 1) {
    const x = i / (entries - 1);
    const linear = x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    buf.writeUInt16BE(Math.min(65535, Math.max(0, Math.round(linear * 65535))), 12 + i * 2);
  }
  return buf;
}

/**
 * 构造最小合法 ICC v2 Display P3 配置文件（D65 经 Bradford 适配至 D50 PCS + 精确 sRGB 传输曲线），
 * 用于仅有 `nclx`（`color_primaries === 12`）而无 `rICC`/`prof` 的广色域 HEIC 保留色域。
 */
function getDisplayP3IccProfile(): Buffer {
  if (cachedDisplayP3Icc !== undefined) {
    return cachedDisplayP3Icc;
  }

  const descTag = buildDescTag('Display P3');
  const cprtTag = buildTextTag('CC0');
  const wtptTag = buildXyzTag(0.950455, 1.0, 1.08905);
  // Display P3 Bradford-adapted to D50 PCS (standard Apple/W3C Display P3 primaries)
  const rXyzTag = buildXyzTag(0.515121, 0.241196, -0.001053);
  const gXyzTag = buildXyzTag(0.291977, 0.692245, 0.041885);
  const bXyzTag = buildXyzTag(0.157104, 0.066574, 0.784073);
  const trcTag = buildSrgbCurvTag();

  const headerSize = 128;
  const tagCount = 9;
  const tagTableSize = 4 + tagCount * 12;
  let cursor = headerSize + tagTableSize;

  const uniqueChunks: Buffer[] = [];
  const allocChunk = (chunk: Buffer): { readonly offset: number; readonly size: number } => {
    const offset = cursor;
    const padded =
      chunk.byteLength % 4 === 0
        ? chunk
        : Buffer.concat([chunk, Buffer.alloc(4 - (chunk.byteLength % 4))]);
    uniqueChunks.push(padded);
    cursor += padded.byteLength;
    return { offset, size: chunk.byteLength };
  };

  const descLoc = allocChunk(descTag);
  const cprtLoc = allocChunk(cprtTag);
  const wtptLoc = allocChunk(wtptTag);
  const rXyzLoc = allocChunk(rXyzTag);
  const gXyzLoc = allocChunk(gXyzTag);
  const bXyzLoc = allocChunk(bXyzTag);
  const trcLoc = allocChunk(trcTag);

  const tags: readonly { readonly sig: string; readonly offset: number; readonly size: number }[] =
    [
      { sig: 'desc', ...descLoc },
      { sig: 'cprt', ...cprtLoc },
      { sig: 'wtpt', ...wtptLoc },
      { sig: 'rXYZ', ...rXyzLoc },
      { sig: 'gXYZ', ...gXyzLoc },
      { sig: 'bXYZ', ...bXyzLoc },
      { sig: 'rTRC', ...trcLoc },
      { sig: 'gTRC', ...trcLoc },
      { sig: 'bTRC', ...trcLoc },
    ];

  const totalSize = cursor;
  const profile = Buffer.alloc(totalSize);
  profile.writeUInt32BE(totalSize, 0);
  profile.write('lcms', 4, 'ascii');
  profile.writeUInt32BE(0x02400000, 8); // ICC v2.4.0
  profile.write('mntr', 12, 'ascii');
  profile.write('RGB ', 16, 'ascii');
  profile.write('XYZ ', 20, 'ascii');
  profile.writeUInt16BE(2026, 24);
  profile.writeUInt16BE(1, 26);
  profile.writeUInt16BE(1, 28);
  profile.write('acsp', 36, 'ascii');
  profile.write('APPL', 40, 'ascii');
  // PCS illuminant D50
  profile.writeInt32BE(s15Fixed16(0.9642), 68);
  profile.writeInt32BE(s15Fixed16(1.0), 72);
  profile.writeInt32BE(s15Fixed16(0.8249), 76);

  profile.writeUInt32BE(tagCount, headerSize);
  tags.forEach((tag, idx) => {
    const pos = headerSize + 4 + idx * 12;
    profile.write(tag.sig, pos, 'ascii');
    profile.writeUInt32BE(tag.offset, pos + 4);
    profile.writeUInt32BE(tag.size, pos + 8);
  });

  let writePos = headerSize + tagTableSize;
  for (const chunk of uniqueChunks) {
    chunk.copy(profile, writePos);
    writePos += chunk.byteLength;
  }

  cachedDisplayP3Icc = profile;
  return profile;
}

/**
 * 懒加载并缓存内嵌 WASM 的 `libheif` 实例，避免重复实例化开销。
 */
export function getLibheif(): LibheifModule {
  if (cachedLibheif === undefined) {
    cachedLibheif = libheifFactory();
  }
  return cachedLibheif;
}

/**
 * 从 ISOBMFF `ftyp` 盒识别容器品牌，严格区分 `heic`、`avif` 与佳能 `cr3`。
 *
 * - 含 `'crx '` → `'cr3'`；
 * - 含 `'avif'`/`'avis'` 且不含 `'heic'`/`'heix'`/`'hevc'`/`'hevx'` → `'avif'`；
 * - 含 `'heic'`/`'heix'`/`'hevc'`/`'hevx'`/`'mif1'`/`'msf1'`（且排除 `'avif'`/`'avis'`）→ `'heic'`；
 * - 其余（非 `ftyp`、越界或未知品牌）→ `null`。
 */
export function inspectIsobmffBrand(header: Buffer): IsobmffBrand | null {
  if (header.byteLength < 12) {
    return null;
  }
  if (header.subarray(4, 8).toString('ascii') !== 'ftyp') {
    return null;
  }

  const rawSize = header.readUInt32BE(0);
  let majorStart = 8;
  let compatStart = 16;
  let boxEnd: number;

  if (rawSize === 1) {
    if (header.byteLength < 20) {
      return null;
    }
    const largeSize = header.readBigUInt64BE(8);
    if (largeSize < 20n) {
      return null;
    }
    majorStart = 16;
    compatStart = 24;
    const capped = largeSize < BigInt(header.byteLength) ? Number(largeSize) : header.byteLength;
    boxEnd = Math.min(capped, MAX_FTYP_SCAN_BYTES);
  } else {
    if (rawSize < 12) {
      return null;
    }
    boxEnd = Math.min(header.byteLength, rawSize, MAX_FTYP_SCAN_BYTES);
  }

  if (majorStart + 4 > boxEnd) {
    return null;
  }

  const majorBrand = header.subarray(majorStart, majorStart + 4).toString('ascii');
  const brands = new Set<string>([majorBrand]);
  for (let offset = compatStart; offset + 4 <= boxEnd; offset += 4) {
    brands.add(header.subarray(offset, offset + 4).toString('ascii'));
  }

  if (brands.has('crx ')) {
    return 'cr3';
  }
  if (AVIF_BRANDS.has(majorBrand)) {
    return 'avif';
  }

  let hasHeicCodecBrand = false;
  let hasHeifContainerBrand = false;
  let hasAvifBrand = false;
  for (const brand of brands) {
    if (HEIC_CODEC_BRANDS.has(brand)) {
      hasHeicCodecBrand = true;
    }
    if (HEIF_CONTAINER_BRANDS.has(brand)) {
      hasHeifContainerBrand = true;
    }
    if (AVIF_BRANDS.has(brand)) {
      hasAvifBrand = true;
    }
  }

  if (hasAvifBrand && !HEIC_CODEC_BRANDS.has(majorBrand)) {
    return 'avif';
  }
  if (hasHeicCodecBrand || (hasHeifContainerBrand && !hasAvifBrand)) {
    return 'heic';
  }
  return null;
}

function isHeifError(value: unknown): value is HeifError {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    typeof (value as { code?: { value?: unknown } }).code?.value === 'number'
  );
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function describeHeifError(err: HeifError): string {
  const msg = err.message;
  if (typeof msg === 'string') {
    return msg;
  }
  if (msg instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(msg));
  }
  return new TextDecoder().decode(new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength));
}

function applyHeicSecurityLimits(libheif: LibheifModule, ctx: HeifContext): void {
  const ctxPtr = ctx.$$?.ptr;
  if (typeof ctxPtr !== 'number' || !Number.isInteger(ctxPtr) || ctxPtr <= 0) {
    return;
  }

  const getLimits = libheif._heif_context_get_security_limits;
  const setLimits = libheif._heif_context_set_security_limits;
  if (
    typeof getLimits === 'function' &&
    typeof setLimits === 'function' &&
    typeof libheif._malloc === 'function' &&
    typeof libheif._free === 'function'
  ) {
    const existingPtr = getLimits(ctxPtr);
    if (existingPtr > 0 && libheif.HEAPU8 instanceof Uint8Array) {
      const version = libheif.HEAPU8[existingPtr] ?? 0;
      if (version >= 1) {
        const copyPtr = libheif._malloc(MAX_HEIC_SECURITY_LIMITS_BYTES);
        const sretPtr = libheif._malloc(16);
        try {
          if (copyPtr !== 0 && sretPtr !== 0 && libheif.HEAPU8 instanceof Uint8Array) {
            const heapU8 = libheif.HEAPU8;
            heapU8.set(
              heapU8.subarray(existingPtr, existingPtr + MAX_HEIC_SECURITY_LIMITS_BYTES),
              copyPtr,
            );
            const dv = new DataView(
              heapU8.buffer,
              heapU8.byteOffset + copyPtr,
              MAX_HEIC_SECURITY_LIMITS_BYTES,
            );
            dv.setBigUint64(8, BigInt(MAX_HEIC_PIXELS), true);
            dv.setBigUint64(16, MAX_HEIC_TILES, true);
            dv.setUint32(32, MAX_HEIC_ICC_BYTES, true);
            dv.setBigUint64(40, MAX_HEIC_MEMORY_BLOCK_BYTES, true);
            if (version >= 2) {
              dv.setBigUint64(64, MAX_HEIC_TOTAL_MEMORY_BYTES, true);
            }
            setLimits(sretPtr, ctxPtr, copyPtr);
            return;
          }
        } finally {
          safeFree(libheif, sretPtr);
          safeFree(libheif, copyPtr);
        }
      }
    }
  }

  if (typeof libheif._heif_context_set_maximum_image_size_limit === 'function') {
    libheif._heif_context_set_maximum_image_size_limit(
      ctxPtr,
      Math.floor(Math.sqrt(MAX_HEIC_PIXELS)),
    );
  }
}

function detectHeicExif(libheif: LibheifModule, handle: HeifImageHandle, bytes: Buffer): boolean {
  const getMetaCount =
    libheif._heif_image_handle_get_number_of_metadata_blocks ??
    libheif.heif_image_handle_get_number_of_metadata_blocks;
  const handlePtr = handle.$$?.ptr;

  if (
    typeof getMetaCount === 'function' &&
    typeof handlePtr === 'number' &&
    Number.isInteger(handlePtr) &&
    handlePtr > 0 &&
    typeof libheif._malloc === 'function' &&
    typeof libheif._free === 'function'
  ) {
    const filterPtr = libheif._malloc(EXIF_TYPE_FILTER_BYTES.length);
    if (filterPtr !== 0) {
      try {
        if (libheif.HEAPU8 instanceof Uint8Array) {
          libheif.HEAPU8.set(EXIF_TYPE_FILTER_BYTES, filterPtr);
          const count = getMetaCount(handlePtr, filterPtr);
          return count > 0;
        }
      } finally {
        safeFree(libheif, filterPtr);
      }
    }
  }

  return bytes.includes(EXIF_HEADER);
}

function verifyPrimaryItemCodec(libheif: LibheifModule, ctx: HeifContext, absPath: string): void {
  const ctxPtr = ctx.$$?.ptr;
  const getPrimaryId = libheif._heif_context_get_primary_image_ID;
  const getItemType = libheif._heif_item_get_item_type;
  if (
    typeof ctxPtr !== 'number' ||
    !Number.isInteger(ctxPtr) ||
    ctxPtr <= 0 ||
    typeof getPrimaryId !== 'function' ||
    typeof getItemType !== 'function' ||
    typeof libheif._malloc !== 'function' ||
    typeof libheif._free === 'undefined'
  ) {
    return;
  }

  const sretPtr = libheif._malloc(16);
  const outIdPtr = libheif._malloc(4);
  let primaryId: number | undefined;
  try {
    if (
      sretPtr === 0 ||
      outIdPtr === 0 ||
      !(libheif.HEAP32 instanceof Int32Array) ||
      !(libheif.HEAPU32 instanceof Uint32Array)
    ) {
      return;
    }
    getPrimaryId(sretPtr, ctxPtr, outIdPtr);
    const errCode = libheif.HEAP32[sretPtr >> 2];
    if (errCode !== 0) {
      return;
    }
    primaryId = libheif.HEAPU32[outIdPtr >> 2];
  } finally {
    safeFree(libheif, outIdPtr);
    safeFree(libheif, sretPtr);
  }

  if (primaryId === undefined) {
    return;
  }

  const getItemRefs = libheif._heif_context_get_item_references;
  const releaseItemRefs = libheif._heif_release_item_references;
  const canInspectRefs = typeof getItemRefs === 'function' && typeof releaseItemRefs === 'function';

  const outRefTypePtr = canInspectRefs ? libheif._malloc(4) : 0;
  const outToItemsPtrPtr = canInspectRefs ? libheif._malloc(4) : 0;

  try {
    const visited = new Set<number>();
    const queue: number[] = [primaryId];

    while (queue.length > 0 && visited.size < MAX_HEIC_REF_DEPTH_ITEMS) {
      const currentId = queue.shift();
      if (currentId === undefined || visited.has(currentId)) {
        continue;
      }
      visited.add(currentId);

      const rawType = getItemType(ctxPtr, currentId);
      if (rawType === 0) {
        continue;
      }
      const itemType = fourccFromU32(rawType);
      if (!ALLOWED_HEIC_ITEM_TYPES.has(itemType)) {
        throw new MediaError(
          MEDIA_ERROR_CODES.unsupportedFormat,
          `不支持的 HEIF 图像编码类型：${itemType}（${absPath}）`,
          { path: absPath },
        );
      }

      if (
        DERIVED_HEIC_ITEM_TYPES.has(itemType) &&
        canInspectRefs &&
        outRefTypePtr !== 0 &&
        outToItemsPtrPtr !== 0
      ) {
        for (let refIdx = 0; refIdx < MAX_HEIC_REF_SLOTS; refIdx += 1) {
          if (!(libheif.HEAPU32 instanceof Uint32Array)) {
            break;
          }
          libheif.HEAPU32[outRefTypePtr >> 2] = 0;
          libheif.HEAPU32[outToItemsPtrPtr >> 2] = 0;
          const refCount = getItemRefs(ctxPtr, currentId, refIdx, outRefTypePtr, outToItemsPtrPtr);
          try {
            if (refCount <= 0 || !(libheif.HEAPU32 instanceof Uint32Array)) {
              break;
            }
            const refFourcc = fourccFromU32(libheif.HEAPU32[outRefTypePtr >> 2] ?? 0);
            const itemsArrPtr = libheif.HEAPU32[outToItemsPtrPtr >> 2] ?? 0;
            if (refFourcc === 'dimg' && itemsArrPtr !== 0) {
              const limit = Math.min(refCount, MAX_HEIC_REF_DEPTH_ITEMS);
              const baseIdx = itemsArrPtr >> 2;
              for (let j = 0; j < limit; j += 1) {
                const targetId = libheif.HEAPU32[baseIdx + j];
                if (targetId !== undefined && !visited.has(targetId)) {
                  queue.push(targetId);
                }
              }
            }
          } finally {
            if (
              libheif.HEAPU32 instanceof Uint32Array &&
              (libheif.HEAPU32[outToItemsPtrPtr >> 2] ?? 0) !== 0
            ) {
              safeRelease(() => releaseItemRefs(ctxPtr, outToItemsPtrPtr));
            }
          }
        }
      }
    }
  } finally {
    safeFree(libheif, outToItemsPtrPtr);
    safeFree(libheif, outRefTypePtr);
  }
}

function extractHeicNclxProfile(
  libheif: LibheifModule,
  handle: HeifImageHandle,
): HeicNclxProfile | undefined {
  const handlePtr = handle.$$?.ptr;
  const getNclx = libheif._heif_image_handle_get_nclx_color_profile;
  const freeNclx = libheif._heif_nclx_color_profile_free;
  if (
    typeof handlePtr !== 'number' ||
    !Number.isInteger(handlePtr) ||
    handlePtr <= 0 ||
    typeof getNclx !== 'function' ||
    typeof freeNclx !== 'function' ||
    typeof libheif._malloc !== 'function' ||
    typeof libheif._free !== 'function'
  ) {
    return undefined;
  }

  const sretPtr = libheif._malloc(16);
  const outPtrPtr = libheif._malloc(4);
  if (sretPtr === 0 || outPtrPtr === 0) {
    safeFree(libheif, outPtrPtr);
    safeFree(libheif, sretPtr);
    return undefined;
  }

  let nclxPtr = 0;
  try {
    if (!(libheif.HEAP32 instanceof Int32Array) || !(libheif.HEAPU32 instanceof Uint32Array)) {
      return undefined;
    }
    libheif.HEAPU32[outPtrPtr >> 2] = 0;
    getNclx(sretPtr, handlePtr, outPtrPtr);
    const errCode = libheif.HEAP32[sretPtr >> 2];
    if (errCode !== 0) {
      return undefined;
    }
    nclxPtr = libheif.HEAPU32[outPtrPtr >> 2] ?? 0;
    if (nclxPtr === 0) {
      return undefined;
    }
    const u32Base = nclxPtr >> 2;
    const colorPrimaries = libheif.HEAPU32[u32Base + 1] ?? 0;
    const transferCharacteristics = libheif.HEAPU32[u32Base + 2] ?? 0;
    const matrixCoefficients = libheif.HEAPU32[u32Base + 3] ?? 0;
    return { colorPrimaries, transferCharacteristics, matrixCoefficients };
  } catch (error) {
    if (isWasmTrapError(error)) {
      resetLibheif();
    }
    return undefined;
  } finally {
    if (nclxPtr !== 0) {
      safeRelease(() => freeNclx(nclxPtr));
    }
    safeFree(libheif, outPtrPtr);
    safeFree(libheif, sretPtr);
  }
}

function detectHeicSpace(libheif: LibheifModule, handle: HeifImageHandle): string {
  const nclx = extractHeicNclxProfile(libheif, handle);
  if (nclx?.colorPrimaries === NCLX_PRIMARIES_DISPLAY_P3) {
    return 'display-p3';
  }
  if (nclx?.colorPrimaries === NCLX_PRIMARIES_BT2020) {
    return 'bt2020';
  }
  const handlePtr = handle.$$?.ptr;
  if (
    typeof handlePtr === 'number' &&
    Number.isInteger(handlePtr) &&
    handlePtr > 0 &&
    typeof libheif._heif_image_handle_get_luma_bits_per_pixel === 'function'
  ) {
    try {
      const bits = libheif._heif_image_handle_get_luma_bits_per_pixel(handlePtr);
      if (Number.isInteger(bits) && bits > 8) {
        return 'rgb16';
      }
    } catch {
      // 忽略位深读取异常，回退 srgb。
    }
  }
  return 'srgb';
}

function extractHeicIccProfile(
  libheif: LibheifModule,
  handle: HeifImageHandle,
): Buffer | undefined {
  const handlePtr = handle.$$?.ptr;
  const getType = libheif._heif_image_handle_get_color_profile_type;
  const getSize = libheif._heif_image_handle_get_raw_color_profile_size;
  const getRaw = libheif._heif_image_handle_get_raw_color_profile;
  if (
    typeof handlePtr !== 'number' ||
    !Number.isInteger(handlePtr) ||
    handlePtr <= 0 ||
    typeof getSize !== 'function' ||
    typeof getRaw !== 'function' ||
    typeof libheif._malloc !== 'function' ||
    typeof libheif._free !== 'function'
  ) {
    return undefined;
  }

  if (typeof getType === 'function') {
    const profileType = fourccFromU32(getType(handlePtr));
    if (profileType !== 'rICC' && profileType !== 'prof') {
      return undefined;
    }
  }

  const profSize = getSize(handlePtr);
  if (
    !Number.isInteger(profSize) ||
    profSize < MIN_HEIC_ICC_BYTES ||
    profSize > MAX_HEIC_ICC_BYTES
  ) {
    return undefined;
  }

  const sretPtr = libheif._malloc(16);
  const outPtr = libheif._malloc(profSize);
  if (sretPtr === 0 || outPtr === 0) {
    safeFree(libheif, outPtr);
    safeFree(libheif, sretPtr);
    return undefined;
  }

  try {
    if (!(libheif.HEAPU8 instanceof Uint8Array) || !(libheif.HEAP32 instanceof Int32Array)) {
      return undefined;
    }
    getRaw(sretPtr, handlePtr, outPtr);
    const errCode = libheif.HEAP32[sretPtr >> 2];
    if (errCode !== 0) {
      return undefined;
    }
    const copy = Buffer.allocUnsafe(profSize);
    copy.set(libheif.HEAPU8.subarray(outPtr, outPtr + profSize));
    return copy;
  } catch (error) {
    if (isWasmTrapError(error)) {
      resetLibheif();
    }
    return undefined;
  } finally {
    safeFree(libheif, outPtr);
    safeFree(libheif, sretPtr);
  }
}

interface OpenedHeicHandle {
  readonly libheif: LibheifModule;
  readonly ctx: HeifContext;
  readonly handle: HeifImageHandle;
}

function openPrimaryHandle(bytes: Buffer, absPath: string): OpenedHeicHandle {
  if (bytes.byteLength === 0) {
    throw new MediaError(MEDIA_ERROR_CODES.decodeFailed, `HEIC 文件为空（${absPath}）`, {
      path: absPath,
    });
  }

  const libheif = getLibheif();
  const ctx = libheif.heif_context_alloc();
  try {
    applyHeicSecurityLimits(libheif, ctx);

    const readError = libheif.heif_context_read_from_memory(ctx, bytes);
    if (readError.code.value !== libheif.heif_error_code.heif_error_Ok.value) {
      throw new MediaError(
        MEDIA_ERROR_CODES.decodeFailed,
        `无法解析 HEIC 容器（${absPath}）：${describeHeifError(readError)}`,
        { path: absPath },
      );
    }

    verifyPrimaryItemCodec(libheif, ctx, absPath);

    const handleOrError = libheif.heif_js_context_get_primary_image_handle(ctx);
    if (isHeifError(handleOrError)) {
      throw new MediaError(
        MEDIA_ERROR_CODES.decodeFailed,
        `HEIC 缺少主图像（${absPath}）：${describeHeifError(handleOrError)}`,
        { path: absPath },
      );
    }

    return { libheif, ctx, handle: handleOrError };
  } catch (error) {
    if (isWasmTrapError(error)) {
      resetLibheif();
    }
    safeRelease(() => libheif.heif_context_free(ctx));
    throw error;
  }
}

function readHeicMetaSerial(bytes: Buffer, absPath: string): HeicMeta {
  const { libheif, ctx, handle } = openPrimaryHandle(bytes, absPath);
  try {
    const width = libheif.heif_image_handle_get_width(handle);
    const height = libheif.heif_image_handle_get_height(handle);
    assertHeicDimensions(width, height, absPath);
    const hasAlpha = libheif.heif_image_handle_has_alpha_channel(handle) !== 0;
    const hasExif = detectHeicExif(libheif, handle, bytes);
    const space = detectHeicSpace(libheif, handle);
    return { width, height, hasAlpha, hasExif, space };
  } catch (error) {
    if (isWasmTrapError(error)) {
      resetLibheif();
    }
    throw error;
  } finally {
    safeRelease(() => libheif.heif_image_handle_release(handle));
    safeRelease(() => libheif.heif_context_free(ctx));
  }
}

/**
 * 使用 `libheif-js` 低层 API 串行读取 HEIC 显示宽高（已应用 `irot`/`imir`）、alpha、EXIF 与色彩空间。
 * 与 `decodeHeicToRgba` 共用同一串行队列，避免并发触发 WASM 线性内存扩容导致 `HEAPU8` 分离。
 */
export async function readHeicMeta(bytes: Buffer, absPath: string): Promise<HeicMeta> {
  return runHeicSerialized(() => readHeicMetaSerial(bytes, absPath));
}

function isDecodedImage(value: unknown): value is HeifDecodedImage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'image' in value &&
    'channels' in value &&
    Array.isArray((value as { channels?: unknown }).channels)
  );
}

/**
 * 将 HEIC 主图像解码为紧致连续的 RGBA 像素缓冲（大小严格为 `width * height * 4`）。
 * 像素已在 `libheif` 内部按 `irot`/`imir` 旋正。
 */
export async function decodeHeicToRgba(bytes: Buffer, absPath: string): Promise<DecodedHeicRgba> {
  return runHeicSerialized(() => decodeHeicToRgbaSerial(bytes, absPath));
}

function copyDecodedRgba(
  libheif: LibheifModule,
  decodedOrError: HeifDecodedImage | HeifError,
  iccProfile: Buffer | undefined,
  absPath: string,
): DecodedHeicRgba {
  if (isHeifError(decodedOrError)) {
    throw new MediaError(
      MEDIA_ERROR_CODES.decodeFailed,
      `HEIC 像素解码失败（${absPath}）：${describeHeifError(decodedOrError)}`,
      { path: absPath },
    );
  }

  if (!isDecodedImage(decodedOrError)) {
    throw new MediaError(MEDIA_ERROR_CODES.decodeFailed, `HEIC 解码返回结构无效（${absPath}）`, {
      path: absPath,
    });
  }

  try {
    const interleavedId = libheif.heif_channel.heif_channel_interleaved.value;
    const channel = decodedOrError.channels.find((item) => item.id.value === interleavedId);
    if (channel === undefined) {
      throw new MediaError(
        MEDIA_ERROR_CODES.decodeFailed,
        `HEIC 解码缺少 RGBA 交织平面（${absPath}）`,
        { path: absPath },
      );
    }

    const { width, height, stride, data } = channel;
    assertHeicDimensions(width, height, absPath);

    const rowBytes = width * 4;
    if (!Number.isInteger(stride) || stride < rowBytes) {
      throw new MediaError(
        MEDIA_ERROR_CODES.decodeFailed,
        `HEIC 解码步幅非法（stride=${stride}, rowBytes=${rowBytes}，${absPath}）`,
        { path: absPath },
      );
    }

    const requiredSourceBytes = (height - 1) * stride + rowBytes;
    if (data.byteLength < requiredSourceBytes) {
      throw new MediaError(
        MEDIA_ERROR_CODES.decodeFailed,
        `HEIC 解码像素数据被截断（${absPath}）`,
        { path: absPath },
      );
    }

    // Embind 解码平面直接指向 WASM 线性内存视图，必须在同一同步栈内独立拷贝后再释放。
    const rgba = Buffer.allocUnsafe(width * height * 4);
    if (stride === rowBytes) {
      rgba.set(data.subarray(0, width * height * 4));
    } else {
      for (let row = 0; row < height; row += 1) {
        const srcStart = row * stride;
        rgba.set(data.subarray(srcStart, srcStart + rowBytes), row * rowBytes);
      }
    }

    return iccProfile === undefined ? { width, height, rgba } : { width, height, rgba, iccProfile };
  } finally {
    safeRelease(() => libheif.heif_image_release(decodedOrError.image));
  }
}

async function decodeHeicToRgbaSerial(bytes: Buffer, absPath: string): Promise<DecodedHeicRgba> {
  const { libheif, ctx, handle } = openPrimaryHandle(bytes, absPath);
  try {
    const declaredWidth = libheif.heif_image_handle_get_width(handle);
    const declaredHeight = libheif.heif_image_handle_get_height(handle);
    assertHeicDimensions(declaredWidth, declaredHeight, absPath);

    let iccProfile = extractHeicIccProfile(libheif, handle);
    if (iccProfile === undefined) {
      const nclx = extractHeicNclxProfile(libheif, handle);
      if (nclx?.colorPrimaries === NCLX_PRIMARIES_DISPLAY_P3) {
        iccProfile = getDisplayP3IccProfile();
      }
    }

    // libheif-js 的 heif_js_decode_image2 实际同步返回；避免无意义的 await 让出微任务导致 HEAPU8 分离。
    const decodedRaw = libheif.heif_js_decode_image2(
      handle,
      libheif.heif_colorspace.heif_colorspace_RGB,
      libheif.heif_chroma.heif_chroma_interleaved_RGBA,
    );
    if (!isPromiseLike(decodedRaw)) {
      return copyDecodedRgba(libheif, decodedRaw, iccProfile, absPath);
    }
    const awaited = await decodedRaw;
    return copyDecodedRgba(libheif, awaited, iccProfile, absPath);
  } catch (error) {
    if (isWasmTrapError(error)) {
      resetLibheif();
    }
    throw error;
  } finally {
    safeRelease(() => libheif.heif_image_handle_release(handle));
    safeRelease(() => libheif.heif_context_free(ctx));
  }
}
