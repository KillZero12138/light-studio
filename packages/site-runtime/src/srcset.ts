import type { AssetArtifactFile } from '@psb/core-schema';

/** 属性值转义：属性串会被内联进 HTML，路径与 `sizes` 都按属性值转义。 */
function escapeAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

const FORMAT_PRIORITY: Readonly<Record<AssetArtifactFile['format'], number>> = {
  webp: 0,
  jpeg: 1,
  avif: 2,
};

/**
 * 将同图多格式派生档位拆分为 AVIF（供 `<picture><source>`）与回退格式（WebP/JPEG，供 `<img>`）。
 * 仅存在 AVIF 时回退集合退回自身，避免漏图。
 */
export function splitResponsiveFiles(files: readonly AssetArtifactFile[]): {
  readonly avifFiles: AssetArtifactFile[];
  readonly fallbackFiles: AssetArtifactFile[];
} {
  const avifFiles = files.filter((file) => file.format === 'avif').sort((a, b) => a.w - b.w);
  const nonAvif = files
    .filter((file) => file.format !== 'avif')
    .sort((a, b) => a.w - b.w || FORMAT_PRIORITY[a.format] - FORMAT_PRIORITY[b.format]);
  return {
    avifFiles,
    fallbackFiles: nonAvif.length > 0 ? nonAvif : avifFiles,
  };
}

/**
 * 由一张图的 `files` 生成 `<img>` 或 `<source>` 的属性串（`build-output.md` §3.2 / §7）。
 *
 * 契约没有规定返回格式，这里约定为可直接内联的 `srcset="…" sizes="…"`（A-04）；
 * `files` 为空返回空串——调用方据此**不输出**这两个属性，而不是输出空 `srcset`。
 * 档位按 `w` 升序；若同一 `w` 混入多种格式，仅保留优先级最高的一个，防止产生非法重复宽度描述符。
 */
export function buildSrcset(input: { files: AssetArtifactFile[]; sizes: string }): string {
  if (input.files.length === 0) {
    return '';
  }

  const byWidth = new Map<number, AssetArtifactFile>();
  for (const file of input.files) {
    const existing = byWidth.get(file.w);
    if (existing === undefined || FORMAT_PRIORITY[file.format] < FORMAT_PRIORITY[existing.format]) {
      byWidth.set(file.w, file);
    }
  }
  const sorted = [...byWidth.values()].sort((left, right) => left.w - right.w);
  const candidates = sorted.map((file) => `${escapeAttribute(file.path)} ${file.w}w`).join(', ');
  return `srcset="${candidates}" sizes="${escapeAttribute(input.sizes)}"`;
}
