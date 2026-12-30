/**
 * 最近项目（ADR-0028 / D-146）：`userData/recent.json`，壳的私有状态——只帮
 * 「双击直接进上次项目」，不是任何契约的一部分；读写失败一律静默降级。
 */
import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface RecentEntry {
  readonly root: string;
  readonly openedAt: string;
  readonly pinned?: boolean;
}

export interface WindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly maximized: boolean;
}

/** 最近站点数量上限（R2-A 放宽至 20 条）。 */
export const RECENT_LIMIT = 20;

function sortRecent(entries: readonly RecentEntry[]): RecentEntry[] {
  return [...entries].sort((left, right) => {
    const leftPinned = left.pinned === true ? 1 : 0;
    const rightPinned = right.pinned === true ? 1 : 0;
    if (leftPinned !== rightPinned) {
      return rightPinned - leftPinned;
    }
    return right.openedAt.localeCompare(left.openedAt);
  });
}

export function normalizeProjectPathKey(
  root: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = resolve(root).replace(/[\\/]+$/u, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isSameProjectRoot(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return normalizeProjectPathKey(left, platform) === normalizeProjectPathKey(right, platform);
}

function normalizeRecentKey(root: string): string {
  return normalizeProjectPathKey(root);
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  try {
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function trimRecent(entries: readonly RecentEntry[], keepRootKey?: string): RecentEntry[] {
  const sorted = sortRecent(entries);
  if (sorted.length <= RECENT_LIMIT) {
    return sorted;
  }
  const sliced = sorted.slice(0, RECENT_LIMIT);
  if (
    keepRootKey !== undefined &&
    !sliced.some((entry) => normalizeRecentKey(entry.root) === keepRootKey)
  ) {
    const mustKeep = sorted.find((entry) => normalizeRecentKey(entry.root) === keepRootKey);
    if (mustKeep !== undefined) {
      return sortRecent([...sliced.slice(0, RECENT_LIMIT - 1), mustKeep]);
    }
  }
  return sliced;
}

/**
 * 去重 + 置顶（保留已有 pinned 标记）+ 按置顶与最近打开排序 + 截断至 RECENT_LIMIT。
 */
export function addRecent(
  entries: readonly RecentEntry[],
  root: string,
  now: () => Date = () => new Date(),
): RecentEntry[] {
  const targetKey = normalizeRecentKey(root);
  const existing = entries.find((entry) => normalizeRecentKey(entry.root) === targetKey);
  const rest = entries.filter((entry) => normalizeRecentKey(entry.root) !== targetKey);
  const nextEntry: RecentEntry = {
    root,
    openedAt: now().toISOString(),
    ...(existing?.pinned === true ? { pinned: true } : {}),
  };
  return trimRecent([nextEntry, ...rest], targetKey);
}

/** 移除指定最近项目（纯函数）。 */
export function removeRecent(entries: readonly RecentEntry[], root: string): RecentEntry[] {
  const targetKey = normalizeRecentKey(root);
  return entries.filter((entry) => normalizeRecentKey(entry.root) !== targetKey);
}

/** 切换指定最近项目的置顶状态并重新排序（纯函数）。 */
export function togglePinRecent(entries: readonly RecentEntry[], root: string): RecentEntry[] {
  const targetKey = normalizeRecentKey(root);
  const exists = entries.some((entry) => normalizeRecentKey(entry.root) === targetKey);
  if (!exists) {
    return [...entries];
  }
  const updated = entries.map((entry) => {
    if (normalizeRecentKey(entry.root) !== targetKey) {
      return entry;
    }
    if (entry.pinned === true) {
      return { root: entry.root, openedAt: entry.openedAt };
    }
    return { root: entry.root, openedAt: entry.openedAt, pinned: true };
  });
  return sortRecent(updated);
}

/** 解析 recent.json：形状不对（坏 JSON / 字段缺失）一律当空表，不抛。 */
export function parseRecentFile(raw: string): RecentEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const entries: RecentEntry[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (
      typeof record.root === 'string' &&
      record.root.length > 0 &&
      typeof record.openedAt === 'string'
    ) {
      entries.push({
        root: record.root,
        openedAt: record.openedAt,
        ...(record.pinned === true ? { pinned: true } : {}),
      });
    }
  }
  return entries;
}

export type ReadRecentResult =
  | { readonly ok: true; readonly entries: RecentEntry[]; readonly missing?: boolean }
  | { readonly ok: false; readonly reason: 'unreadable' | 'corrupted'; readonly error?: unknown };

export function parseRecentFileDetailed(raw: string): ReadRecentResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    return { ok: false, reason: 'corrupted', error };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, reason: 'corrupted' };
  }
  const entries: RecentEntry[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, reason: 'corrupted' };
    }
    const record = item as Record<string, unknown>;
    if (
      typeof record.root !== 'string' ||
      record.root.length === 0 ||
      typeof record.openedAt !== 'string'
    ) {
      return { ok: false, reason: 'corrupted' };
    }
    entries.push({
      root: record.root,
      openedAt: record.openedAt,
      ...(record.pinned === true ? { pinned: true } : {}),
    });
  }
  return { ok: true, entries };
}

export async function readRecentFileDetailed(dir: string): Promise<ReadRecentResult> {
  const filePath = join(dir, 'recent.json');
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, entries: [], missing: true };
    }
    return { ok: false, reason: 'unreadable', error };
  }
  return parseRecentFileDetailed(raw);
}

export async function readRecentFile(dir: string): Promise<RecentEntry[]> {
  const res = await readRecentFileDetailed(dir);
  return res.ok ? res.entries : [];
}

/** 写失败抛给调用方（main 里忽略）：磁盘只读等情况不该挡住启动。 */
export async function writeRecentFile(dir: string, entries: readonly RecentEntry[]): Promise<void> {
  await writeJsonAtomic(join(dir, 'recent.json'), entries);
}

/**
 * 安全更新 recent.json：
 * - ENOENT 视为合法空表；
 * - 读失败（非 ENOENT）绝不覆盖或挪动原文件；
 * - 解析/形状损坏时，默认拒绝覆盖；显式传 `quarantineCorrupt: true` 时先改名为 `.corrupt-*` 备份再写入。
 */
export async function updateRecentFile(
  dir: string,
  updater: (entries: readonly RecentEntry[]) => RecentEntry[],
  options: { readonly quarantineCorrupt?: boolean } = {},
): Promise<{
  readonly ok: boolean;
  readonly entries?: RecentEntry[];
  readonly reason?: 'unreadable' | 'corrupted';
  readonly quarantinedPath?: string;
}> {
  const readRes = await readRecentFileDetailed(dir);
  let baseEntries: readonly RecentEntry[];
  let quarantinedPath: string | undefined;
  if (readRes.ok) {
    baseEntries = readRes.entries;
  } else if (readRes.reason === 'corrupted' && options.quarantineCorrupt === true) {
    const filePath = join(dir, 'recent.json');
    const backupPath = `${filePath}.corrupt-${String(Date.now())}-${randomBytes(4).toString('hex')}`;
    try {
      await rename(filePath, backupPath);
      quarantinedPath = backupPath;
      baseEntries = [];
    } catch {
      return { ok: false, reason: 'corrupted' };
    }
  } else {
    return { ok: false, reason: readRes.reason };
  }
  const next = updater(baseEntries);
  await writeRecentFile(dir, next);
  return {
    ok: true,
    entries: next,
    ...(quarantinedPath === undefined ? {} : { quarantinedPath }),
  };
}

/** 解析 window-bounds.json：任何字段无效或损坏均返回 null。 */
export function parseWindowBounds(raw: string): WindowBounds | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  const { x, y, width, height, maximized } = rec;
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    typeof y !== 'number' ||
    !Number.isFinite(y) ||
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    typeof maximized !== 'boolean'
  ) {
    return null;
  }
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    maximized,
  };
}

export async function readWindowBounds(dir: string): Promise<WindowBounds | null> {
  try {
    return parseWindowBounds(await readFile(join(dir, 'window-bounds.json'), 'utf8'));
  } catch {
    return null;
  }
}

export async function writeWindowBounds(dir: string, bounds: WindowBounds): Promise<void> {
  await writeJsonAtomic(join(dir, 'window-bounds.json'), bounds);
}
