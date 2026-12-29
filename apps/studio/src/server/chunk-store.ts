/**
 * 自托管分片上传与备份恢复共用的流式落盘、字节校验、SHA-256 拼接与孤儿清理工具。
 */

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { mkdir, readdir, readFile, stat, statfs, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { renameWithRetry, rmWithRetry, unlinkWithRetry } from '@psb/project-io';

import { discardRequestBodyBounded, MAX_DISCARD_BYTES } from './http.js';
import { ioFailure, preconditionFailure, usageFailureOf, type ServiceResult } from './state.js';
import type { TransportFailure } from './types.js';

export const UPLOAD_ID_PATTERN = /^[0-9a-f]{32}$/u;
export const SHA256_PATTERN = /^[0-9a-f]{64}$/iu;
export const MAX_TOTAL_CHUNKS = 10_000;
export const DEFAULT_ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const TRANSIENT_READ_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const TRANSIENT_READ_DELAYS_MS = [20, 40, 80, 120] as const;

export interface ChunkSessionMetaBase {
  readonly bytes: number;
  readonly chunkSize: number;
  readonly totalChunks: number;
  readonly updatedAtMs: number;
}

export type ChunkWriteOutcome =
  | { readonly kind: 'ok'; readonly value: { readonly index: number; readonly bytes: number } }
  | {
      readonly kind: 'envelope';
      readonly envelope: ServiceResult<never>;
      readonly closeConnection?: boolean;
    }
  | {
      readonly kind: 'transport';
      readonly failure: TransportFailure;
      readonly closeConnection?: boolean;
    };

export function isSafeSingleFileName(raw: string): boolean {
  if (raw.length === 0 || raw.length > 255) {
    return false;
  }
  if (raw.includes('\0') || raw.includes('/') || raw.includes('\\') || raw.includes(':')) {
    return false;
  }
  if (raw === '.' || raw === '..') {
    return false;
  }
  return basename(raw) === raw;
}

export function describeUnknownValue(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

export async function defaultAvailableDiskBytes(dir: string): Promise<number> {
  const stats = await statfs(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data), 'utf8');
  try {
    await renameWithRetry(tmpPath, filePath);
  } catch (error) {
    await unlinkWithRetry(tmpPath).catch(() => undefined);
    throw error;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readJsonObject(filePath: string): Promise<Record<string, unknown> | null> {
  for (let attempt = 0; attempt <= TRANSIENT_READ_DELAYS_MS.length; attempt += 1) {
    let text: string;
    try {
      text = await readFile(filePath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return null;
      }
      const delay = TRANSIENT_READ_DELAYS_MS[attempt];
      if (code !== undefined && TRANSIENT_READ_CODES.has(code) && delay !== undefined) {
        await sleep(delay);
        continue;
      }
      throw error;
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return null;
      }
      return raw as Record<string, unknown>;
    } catch {
      const delay = TRANSIENT_READ_DELAYS_MS[attempt];
      if (attempt === 0 && delay !== undefined) {
        await sleep(delay);
        continue;
      }
      return null;
    }
  }
  return null;
}

export async function streamChunkToPartFile<TMeta extends ChunkSessionMetaBase>(options: {
  readonly sessionId: string;
  readonly rawIndex: string;
  readonly sessionDir: string;
  readonly readMeta: () => Promise<TMeta | null>;
  readonly committing: ReadonlySet<string>;
  readonly activeChunkWrites?: Map<string, number>;
  readonly orphanMaxAgeMs: number;
  readonly nowMs: number;
  readonly req: IncomingMessage;
  readonly notFoundFailure: () => TransportFailure;
}): Promise<ChunkWriteOutcome> {
  if (!UPLOAD_ID_PATTERN.test(options.sessionId) || options.committing.has(options.sessionId)) {
    const drained = discardRequestBodyBounded(options.req, MAX_DISCARD_BYTES);
    return {
      kind: 'transport',
      failure: options.notFoundFailure(),
      ...(drained ? {} : { closeConnection: true }),
    };
  }
  if (!/^(0|[1-9][0-9]*)$/u.test(options.rawIndex)) {
    const drained = discardRequestBodyBounded(options.req, MAX_DISCARD_BYTES);
    return {
      kind: 'envelope',
      envelope: usageFailureOf('index', '非负整数分片索引', options.rawIndex),
      ...(drained ? {} : { closeConnection: true }),
    };
  }
  const index = Number(options.rawIndex);
  const writes = options.activeChunkWrites;
  if (writes !== undefined) {
    writes.set(options.sessionId, (writes.get(options.sessionId) ?? 0) + 1);
  }
  try {
    let meta: TMeta | null;
    try {
      meta = await options.readMeta();
    } catch (error) {
      const drained = discardRequestBodyBounded(options.req, MAX_DISCARD_BYTES);
      return {
        kind: 'envelope',
        envelope: ioFailure(error),
        ...(drained ? {} : { closeConnection: true }),
      };
    }
    if (
      meta === null ||
      options.committing.has(options.sessionId) ||
      options.nowMs - meta.updatedAtMs > options.orphanMaxAgeMs
    ) {
      const drained = discardRequestBodyBounded(options.req, MAX_DISCARD_BYTES);
      return {
        kind: 'transport',
        failure: options.notFoundFailure(),
        ...(drained ? {} : { closeConnection: true }),
      };
    }
    if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks) {
      const drained = discardRequestBodyBounded(options.req, MAX_DISCARD_BYTES);
      return {
        kind: 'envelope',
        envelope: usageFailureOf('index', `0..${String(meta.totalChunks - 1)}`, options.rawIndex),
        ...(drained ? {} : { closeConnection: true }),
      };
    }

    const expectedBytes =
      index === meta.totalChunks - 1 ? meta.bytes - index * meta.chunkSize : meta.chunkSize;
    const rawContentLength = options.req.headers['content-length'];
    if (typeof rawContentLength === 'string') {
      const declared = Number(rawContentLength);
      if (!Number.isInteger(declared) || declared < 0 || declared > expectedBytes) {
        const drained = discardRequestBodyBounded(options.req, MAX_DISCARD_BYTES);
        return {
          kind: 'envelope',
          envelope: usageFailureOf('content-length', String(expectedBytes), rawContentLength),
          ...(drained ? {} : { closeConnection: true }),
        };
      }
    }

    if (options.committing.has(options.sessionId)) {
      const drained = discardRequestBodyBounded(options.req, MAX_DISCARD_BYTES);
      return {
        kind: 'transport',
        failure: options.notFoundFailure(),
        ...(drained ? {} : { closeConnection: true }),
      };
    }
    try {
      await mkdir(options.sessionDir, { recursive: true });
    } catch (error) {
      const drained = discardRequestBodyBounded(options.req, MAX_DISCARD_BYTES);
      return {
        kind: 'envelope',
        envelope: ioFailure(error),
        ...(drained ? {} : { closeConnection: true }),
      };
    }
    const partTmpPath = join(
      options.sessionDir,
      `${String(index)}.part.tmp.${process.pid}.${randomBytes(4).toString('hex')}`,
    );
    const partPath = join(options.sessionDir, `${String(index)}.part`);

    let writtenBytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        writtenBytes += chunk.length;
        if (writtenBytes > expectedBytes) {
          callback(new Error('CHUNK_SIZE_EXCEEDED'));
          return;
        }
        callback(null, chunk);
      },
    });

    const outStream = createWriteStream(partTmpPath);
    try {
      await pipeline(options.req, limiter, outStream);
    } catch (error) {
      await waitForStreamClose(outStream);
      await unlinkWithRetry(partTmpPath).catch(() => undefined);
      if (error instanceof Error && error.message === 'CHUNK_SIZE_EXCEEDED') {
        discardRequestBodyBounded(options.req, MAX_DISCARD_BYTES);
        return {
          kind: 'envelope',
          envelope: usageFailureOf(
            'chunk',
            `${String(expectedBytes)} bytes`,
            `>${String(expectedBytes)}`,
          ),
          closeConnection: true,
        };
      }
      return { kind: 'envelope', envelope: ioFailure(error), closeConnection: true };
    }
    await waitForStreamClose(outStream);

    if (writtenBytes !== expectedBytes) {
      await unlinkWithRetry(partTmpPath).catch(() => undefined);
      return {
        kind: 'envelope',
        envelope: usageFailureOf(
          'chunk',
          `${String(expectedBytes)} bytes`,
          `${String(writtenBytes)} bytes`,
        ),
      };
    }

    if (options.committing.has(options.sessionId)) {
      await unlinkWithRetry(partTmpPath).catch(() => undefined);
      return { kind: 'transport', failure: options.notFoundFailure() };
    }

    try {
      await renameWithRetry(partTmpPath, partPath);
    } catch (error) {
      await unlinkWithRetry(partTmpPath).catch(() => undefined);
      return { kind: 'envelope', envelope: ioFailure(error) };
    }

    if (!options.committing.has(options.sessionId)) {
      try {
        const latest = await options.readMeta();
        if (latest !== null && !options.committing.has(options.sessionId)) {
          await writeJsonAtomic(join(options.sessionDir, 'meta.json'), {
            ...latest,
            updatedAtMs: options.nowMs,
          });
        }
      } catch {
        // 并发多路分片写盘时由同批其他分片刷新时间即可。
      }
    }

    return { kind: 'ok', value: { index, bytes: writtenBytes } };
  } finally {
    if (writes !== undefined) {
      const next = (writes.get(options.sessionId) ?? 1) - 1;
      if (next <= 0) {
        writes.delete(options.sessionId);
      } else {
        writes.set(options.sessionId, next);
      }
    }
  }
}

export async function verifyChunkPartsComplete(
  sessionDir: string,
  meta: Pick<ChunkSessionMetaBase, 'bytes' | 'chunkSize' | 'totalChunks'>,
  targetLabel: string,
): Promise<ServiceResult<void>> {
  let totalSize = 0;
  for (let index = 0; index < meta.totalChunks; index += 1) {
    const partPath = join(sessionDir, `${String(index)}.part`);
    const expectedPartBytes =
      index === meta.totalChunks - 1 ? meta.bytes - index * meta.chunkSize : meta.chunkSize;
    let info;
    try {
      info = await stat(partPath);
    } catch {
      return preconditionFailure('invalid-state', targetLabel);
    }
    if (!info.isFile() || info.size !== expectedPartBytes) {
      return preconditionFailure('invalid-state', targetLabel);
    }
    totalSize += info.size;
  }
  if (totalSize !== meta.bytes) {
    return preconditionFailure('invalid-state', targetLabel);
  }
  return { ok: true, value: undefined };
}

export async function waitForStreamClose(stream: {
  readonly closed?: boolean;
  once(event: 'close', listener: () => void): unknown;
}): Promise<void> {
  if (stream.closed === true) {
    return;
  }
  await new Promise<void>((resolveClose) => {
    stream.once('close', resolveClose);
  });
}

export async function assembleChunksAndHash(
  sessionDir: string,
  totalChunks: number,
  assembledPath: string,
): Promise<string> {
  const hash = createHash('sha256');
  const out = createWriteStream(assembledPath);
  const errState: { outErr: Error | null; onOutErr: ((err: Error) => void) | null } = {
    outErr: null,
    onOutErr: null,
  };
  out.once('error', (err: unknown) => {
    const normalized = err instanceof Error ? err : new Error(String(err));
    errState.outErr = normalized;
    errState.onOutErr?.(normalized);
  });

  let currentRead: ReadStream | null = null;
  const waitDrain = (): Promise<void> =>
    new Promise<void>((resolveDrain, rejectDrain) => {
      if (errState.outErr !== null) {
        rejectDrain(errState.outErr);
        return;
      }
      const handleDrain = (): void => {
        errState.onOutErr = null;
        resolveDrain();
      };
      errState.onOutErr = (err: Error) => {
        out.off('drain', handleDrain);
        rejectDrain(err);
      };
      out.once('drain', handleDrain);
    });

  const throwIfOutError = (): void => {
    const err = errState.outErr;
    if (err !== null) {
      throw err;
    }
  };

  try {
    for (let index = 0; index < totalChunks; index += 1) {
      throwIfOutError();
      const partPath = join(sessionDir, `${String(index)}.part`);
      const readStream = createReadStream(partPath);
      currentRead = readStream;
      try {
        for await (const chunk of readStream) {
          throwIfOutError();
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hash.update(buf);
          if (!out.write(buf)) {
            await waitDrain();
          }
        }
      } finally {
        if (!readStream.closed) {
          readStream.destroy();
          await waitForStreamClose(readStream);
        }
        if (currentRead === readStream) {
          currentRead = null;
        }
      }
    }

    throwIfOutError();
    await new Promise<void>((resolveEnd, rejectEnd) => {
      if (errState.outErr !== null) {
        rejectEnd(errState.outErr);
        return;
      }
      errState.onOutErr = rejectEnd;
      out.end(() => {
        errState.onOutErr = null;
        resolveEnd();
      });
    });
    await waitForStreamClose(out);
    throwIfOutError();
    return hash.digest('hex');
  } catch (error) {
    if (currentRead !== null && !currentRead.closed) {
      currentRead.destroy();
      await waitForStreamClose(currentRead);
    }
    if (!out.closed) {
      out.destroy();
      await waitForStreamClose(out);
    }
    throw error;
  }
}

export async function computeDirTreeBytes(dirPath: string): Promise<number> {
  let total = 0;
  async function walk(current: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => null);
        if (info !== null) {
          total += info.size;
        }
      }
    }
  }
  await walk(dirPath);
  return total;
}

export interface InspectedSessionDirs {
  readonly count: number;
  readonly reservedBytes: number;
  readonly diskReservedBytes: number;
  readonly orphanDiskBytes: number;
}

export async function inspectActiveSessionDirs<TMeta extends ChunkSessionMetaBase>(
  baseDir: string,
  readMeta: (sessionDir: string) => Promise<TMeta | null>,
  orphanMaxAgeMs: number,
  nowMs: number,
  diskMultiplier = 3,
): Promise<InspectedSessionDirs> {
  let entries;
  try {
    entries = await readdir(baseDir, { withFileTypes: true });
  } catch {
    return { count: 0, reservedBytes: 0, diskReservedBytes: 0, orphanDiskBytes: 0 };
  }
  let count = 0;
  let reservedBytes = 0;
  let diskReservedBytes = 0;
  let orphanDiskBytes = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const sessionDir = join(baseDir, entry.name);
    let meta: TMeta | null;
    try {
      meta = await readMeta(sessionDir);
    } catch {
      meta = null;
    }
    if (meta !== null && nowMs - meta.updatedAtMs <= orphanMaxAgeMs) {
      count += 1;
      reservedBytes += meta.bytes;
      diskReservedBytes += meta.bytes * diskMultiplier;
    } else {
      orphanDiskBytes += await computeDirTreeBytes(sessionDir);
    }
  }
  return { count, reservedBytes, diskReservedBytes, orphanDiskBytes };
}

export async function cleanupExpiredSessionDirs<TMeta extends ChunkSessionMetaBase>(
  baseDir: string,
  committing: ReadonlySet<string>,
  readMeta: (sessionDir: string) => Promise<TMeta | null>,
  orphanMaxAgeMs: number,
  nowMs: number,
  activeChunkWrites?: ReadonlyMap<string, number>,
): Promise<number> {
  let entries;
  try {
    entries = await readdir(baseDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let cleaned = 0;
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      committing.has(entry.name) ||
      (activeChunkWrites?.get(entry.name) ?? 0) > 0
    ) {
      continue;
    }
    const sessionDir = join(baseDir, entry.name);
    let meta: TMeta | null;
    try {
      meta = await readMeta(sessionDir);
    } catch {
      meta = null;
    }
    let updatedAtMs: number | null = meta?.updatedAtMs ?? null;
    if (updatedAtMs === null) {
      const dirInfo = await stat(sessionDir).catch(() => null);
      updatedAtMs = dirInfo?.mtimeMs ?? null;
    }
    if (updatedAtMs !== null && nowMs - updatedAtMs > orphanMaxAgeMs) {
      if (committing.has(entry.name) || (activeChunkWrites?.get(entry.name) ?? 0) > 0) {
        continue;
      }
      await rmWithRetry(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      cleaned += 1;
    }
  }
  return cleaned;
}
