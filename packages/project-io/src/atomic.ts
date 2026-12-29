/**
 * 原子写：临时文件 + `rename`。
 *
 * Windows 的 `rename` 会被杀毒/索引服务的瞬时句柄挡成 EPERM/EBUSY，这里做有界重试
 * （EPERM/EBUSY/EACCES，50ms × 5；与 ADR-0027 / D-137 的发布流水线 `renameWithRetry`
 * 同款处理）。成功路径零行为变化，持续失败仍在约 200ms 后原样抛出。
 *
 * 规格：ARCHITECTURE.md §11.4「单文件写入：临时文件 + rename（原子替换）」、
 * project-layout.md §3「写入方式必须在 `project.json` 层就定成原子替换，不做局部 patch」、
 * dev/testing.md §7.1 `F-TX-01`（内容完整、LF 落盘、无 BOM、目录里不留 `*.tmp`）与
 * `F-TX-02`（rename 之前注入异常 → 目标保持旧内容且 `*.tmp` 被清理）。
 *
 * 适用范围：锁内与锁外并发调用均可。临时文件名带进程号与随机后缀
 * （`<目标>.<pid>.<hex>.tmp`），避免同目录并发写入互相覆盖；如项目锁外写入用户级指针等场景。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/** 与目标同目录的唯一临时文件（兼容锁外并发调用，且避免跨卷退化为复制）。 */
function tempPathFor(target: string): string {
  return join(
    dirname(target),
    `${basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
}

/** Windows 瞬时句柄占用有界重试参数。 */
export interface FsRetryOptions {
  /** 最大尝试次数（含首次），默认 5。 */
  readonly maxAttempts?: number | undefined;
  /** 相邻两次尝试之间的等待毫秒数，默认 50。 */
  readonly retryDelayMs?: number | undefined;
}

/**
 * 原子写文本：UTF-8、不加 BOM、不做换行转换；写完临时文件后先 `fsync` 落盘再原子 `rename`。
 *
 * 失败时先关闭句柄再尽力带重试删掉临时文件——「目录里留半个 `.tmp`」会让下一次启动误判为残留事务。
 */
export async function writeTextAtomic(target: string, content: string): Promise<void> {
  const directory = dirname(target);
  const temp = tempPathFor(target);

  await mkdir(directory, { recursive: true });
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, 'w');
    await handle.writeFile(content, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    handle = null;
    await renameWithRetry(temp, target);
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    await unlinkWithRetry(temp).catch(() => undefined);
    throw error;
  }
}

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const DEFAULT_RETRY_MS = 50;
const DEFAULT_RETRY_LIMIT = 5;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeRetryOptions(options?: FsRetryOptions): {
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
} {
  const maxAttempts =
    options?.maxAttempts !== undefined &&
    Number.isInteger(options.maxAttempts) &&
    options.maxAttempts >= 1
      ? options.maxAttempts
      : DEFAULT_RETRY_LIMIT;
  const retryDelayMs =
    options?.retryDelayMs !== undefined &&
    Number.isFinite(options.retryDelayMs) &&
    options.retryDelayMs >= 0
      ? options.retryDelayMs
      : DEFAULT_RETRY_MS;
  return { maxAttempts, retryDelayMs };
}

/**
 * 全仓统一的 `rename` 有界重试原语（契约源自 ADR-0027 / D-137，由 `@psb/project-io` 单点导出）。
 *
 * 仅对 Windows 杀毒/索引服务的**瞬时**句柄占用错误码（`EPERM` / `EBUSY` / `EACCES`）重试：
 * 最多尝试 5 次，相邻两次之间固定等待 50ms（共 4 次等待，计划等待约 200ms，不含 `rename`
 * 本身耗时）。其余错误码立即原样抛出，达到重试上限后亦原样抛出，不掩盖真实的权限或路径问题。
 */
export async function renameWithRetry(
  from: string,
  to: string,
  options?: FsRetryOptions,
): Promise<void> {
  const { maxAttempts, retryDelayMs } = normalizeRetryOptions(options);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code === null || !RETRYABLE_FS_CODES.has(code) || attempt >= maxAttempts) {
        throw error;
      }
      await sleep(retryDelayMs);
    }
  }
}

/**
 * 全仓统一的 `unlink` 有界重试原语（镜像 `renameWithRetry`，供锁释放、临时文件清理与回收站复用）。
 *
 * 目标已不存在（`ENOENT`）视为幂等成功；仅对 `EPERM` / `EBUSY` / `EACCES` 做有界重试，
 * 其余错误码或达到上限后原样抛出。绝不删除目录。
 */
export async function unlinkWithRetry(target: string, options?: FsRetryOptions): Promise<void> {
  const { maxAttempts, retryDelayMs } = normalizeRetryOptions(options);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await unlink(target);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') {
        return;
      }
      if (code === null || !RETRYABLE_FS_CODES.has(code) || attempt >= maxAttempts) {
        throw error;
      }
      await sleep(retryDelayMs);
    }
  }
}

/**
 * 空目录 `rmdir` 有界重试原语（仅删除空目录，`ENOENT` 视作幂等成功）。
 */
export async function rmdirWithRetry(target: string, options?: FsRetryOptions): Promise<void> {
  const { maxAttempts, retryDelayMs } = normalizeRetryOptions(options);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rmdir(target);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') {
        return;
      }
      if (code === null || !RETRYABLE_FS_CODES.has(code) || attempt >= maxAttempts) {
        throw error;
      }
      await sleep(retryDelayMs);
    }
  }
}

/**
 * 带 Windows 瞬时句柄重试的 `rm` 封装（供已通过围栏校验的派生缓存目录递归清理等场景使用）。
 */
export async function rmWithRetry(
  target: string,
  options?: FsRetryOptions & {
    readonly recursive?: boolean | undefined;
    readonly force?: boolean | undefined;
  },
): Promise<void> {
  const { maxAttempts, retryDelayMs } = normalizeRetryOptions(options);
  const recursive = options?.recursive ?? false;
  const force = options?.force ?? true;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rm(target, { recursive, force });
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' && force) {
        return;
      }
      if (code === null || !RETRYABLE_FS_CODES.has(code) || attempt >= maxAttempts) {
        throw error;
      }
      await sleep(retryDelayMs);
    }
  }
}

function errorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

/** 把未知异常压成一行可读文本（只进日志/`detail`，不进用户文案）。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
