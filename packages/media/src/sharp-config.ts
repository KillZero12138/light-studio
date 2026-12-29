import { availableParallelism } from 'node:os';

import sharp, { type Sharp, type SharpInput, type SharpOptions } from 'sharp';

/**
 * 像素上限（128 MP），与 HEIC 解码像素上限对齐，防止 268 MP 级 PNG/JPEG 解压炸弹打爆内存。
 */
export const MAX_INPUT_PIXELS = 128_000_000;

/**
 * 单张原图读入内存前的安全大小上限（512 MiB），避免超大文件在 `readFile` 阶段触发 OOM 或
 * `ERR_FS_FILE_TOO_LARGE`。
 */
export const MAX_SOURCE_FILE_BYTES = 512 * 1024 * 1024;

let sharpConcurrencyConfigured = false;

/**
 * 为 libvips 设置有界线程数（仅初始化一次），防止高核心主机上 32 线程默认配置叠加多并发任务导致 RSS 暴涨。
 */
export function ensureSharpConfigured(): void {
  if (sharpConcurrencyConfigured) {
    return;
  }
  sharpConcurrencyConfigured = true;
  const cpus = typeof availableParallelism === 'function' ? availableParallelism() : 4;
  const bounded = Math.min(4, Math.max(1, Math.ceil(cpus / 4)));
  sharp.concurrency(bounded);
}

function isSharpOptionsOnly(
  value: SharpInput | Array<SharpInput> | SharpOptions,
): value is SharpOptions {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !Buffer.isBuffer(value) &&
    !ArrayBuffer.isView(value) &&
    !(value instanceof ArrayBuffer)
  );
}

/**
 * 统一创建带 `limitInputPixels` 上限与有界并发配置的 `sharp` 实例。
 */
export function openSharp(options: SharpOptions): Sharp;
export function openSharp(input: SharpInput | Array<SharpInput>, options?: SharpOptions): Sharp;
export function openSharp(
  inputOrOptions: SharpInput | Array<SharpInput> | SharpOptions,
  options?: SharpOptions,
): Sharp {
  ensureSharpConfigured();
  if (options === undefined && isSharpOptionsOnly(inputOrOptions)) {
    return sharp({ limitInputPixels: MAX_INPUT_PIXELS, ...inputOrOptions });
  }
  const mergedOptions: SharpOptions =
    options === undefined
      ? { limitInputPixels: MAX_INPUT_PIXELS }
      : { limitInputPixels: MAX_INPUT_PIXELS, ...options };
  return sharp(inputOrOptions as SharpInput | Array<SharpInput>, mergedOptions);
}

const SHARP_DECODE_FAILURE_RE =
  /vipsjpeg|unsupported jpeg|corrupt|premature end|unsupported image format|exceeds pixel limit|invalid image|bad seek|truncated|not a jpeg|not a png|not a webp|not a tiff|heif|decompression|input buffer is empty|input file contains unsupported image format|vips2|png2vips|webp2vips|tiff2vips/iu;

/**
 * 判断 libvips/sharp 抛出的异常信息是否属于输入图像解码失败（而非输出编码失败）。
 */
export function isSharpDecodeErrorMessage(message: string): boolean {
  return SHARP_DECODE_FAILURE_RE.test(message);
}
