/**
 * 作品、合集与页面统一回收站 HTTP 路由（studio-http.md §8.1，ADR-0121 / D-323）：
 * - `GET  /api/trash`（可选 `?kind=asset|work|collection|page`）：只读列出四类活动回收站条目与分类计数；
 * - `POST /api/trash/:kind/:id/restore`（`:kind ∈ works | collections | pages`）：锁内 + v2 门控恢复；
 * - `POST /api/trash/:kind/:id/purge`（`:kind ∈ works | collections | pages`）：严格 `{ confirm: true, permanent: true }` 单条彻底清理。
 *
 * 所有 POST 写路由自动受 `session-routes.ts` 的 HTTP 423 AI 会话锁守卫保护。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  formatCommitMessage,
  gitCommitPathsIsolated,
  GitIsolatedCommitError,
} from '@psb/git-service';
import {
  ID_PATTERN,
  collectionsFilePath,
  listTrashedItems,
  pagesDirPath,
  projectFilePath,
  purgeTrashedContent,
  readProjectDocument,
  restoreCollectionFromTrash,
  restorePageFromTrash,
  restoreWorkFromTrash,
  trashContentEntityPath,
  trashManifestPath,
  unlinkWithRetry,
  worksDirPath,
  writeTextAtomic,
  type ContentTrashKind,
  type TrashKind,
} from '@psb/project-io';
import { withWriteLock, writePendingHistory } from '@psb/skill-cli';

import { isRecord, notFound, sendEnvelope, sendTransportFailure, usageFailure } from './http.js';
import type { AiRouteContext } from './routes-ai/types.js';
import { failureOf, ioFailure, preconditionFailure } from './state.js';
import type { StudioEnvelope, StudioFailure } from './types.js';

type RouteContentKind = 'works' | 'collections' | 'pages';

const ROUTE_TO_SINGULAR: Readonly<Record<RouteContentKind, ContentTrashKind>> = {
  works: 'work',
  collections: 'collection',
  pages: 'page',
};

const VALID_QUERY_KINDS = new Set<TrashKind>(['asset', 'work', 'collection', 'page']);

type LockTrashResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly failure: StudioEnvelope;
      readonly headUpdated?: true;
      readonly id?: string;
      readonly path?: string;
    };

interface ContentRestorePayload {
  readonly kind: ContentTrashKind;
  readonly id: string;
  readonly title: string;
  readonly changedPaths: readonly string[];
  readonly commit: string | null;
  readonly reattachedCollectionIds?: readonly string[];
  readonly skippedCollectionIds?: readonly string[];
  readonly reattachedWorkIds?: readonly string[];
  readonly skippedWorkIds?: readonly string[];
  readonly parentPromotedToRoot?: boolean;
  readonly hadNavigationSlots?: boolean;
  readonly adjustedAddresses?: Readonly<Record<string, string>>;
  readonly checkRecommended?: boolean;
}

async function v2WriteGateFailure(root: string, rejectPath: string): Promise<StudioFailure | null> {
  let document: Awaited<ReturnType<typeof readProjectDocument>>;
  try {
    document = await readProjectDocument(root);
  } catch (error) {
    return ioFailure(error);
  }
  if (!document.ok || document.value.kind !== 'v2') {
    return preconditionFailure('invalid-state', rejectPath);
  }
  return null;
}

async function lockPurposeForProject(
  root: string,
): Promise<
  | { readonly ok: true; readonly isV2: boolean }
  | { readonly ok: false; readonly failure: StudioFailure }
> {
  try {
    const document = await readProjectDocument(root);
    return { ok: true, isV2: document.ok && document.value.kind === 'v2' };
  } catch (error) {
    return { ok: false, failure: ioFailure(error) };
  }
}

function customPrecondition(
  reason: string,
  path?: string,
  extra?: Readonly<Record<string, unknown>>,
): StudioFailure {
  return {
    ok: false,
    errorKind: 'precondition',
    precondition: path === undefined ? { reason } : { reason, path },
    ...(extra ?? {}),
  } as unknown as StudioFailure;
}

function decodeIdOrNull(raw: string | undefined): string | null {
  try {
    return decodeURIComponent(raw ?? '');
  } catch {
    return null;
  }
}

function broadcastStateChanged(
  ctx: AiRouteContext,
  reason: string,
  id: string,
  path: string | undefined,
  options?: { readonly commit?: string | null; readonly emitFileChanged?: boolean },
): void {
  ctx.deps.hub.broadcast({
    type: 'state.changed',
    reason,
    id,
    ...(path === undefined ? {} : { path }),
    ...(options?.commit !== undefined && options.commit !== null ? { commit: options.commit } : {}),
  });
  if (options?.emitFileChanged === true && path !== undefined && !path.startsWith('.trash/')) {
    ctx.deps.hub.broadcast({ type: 'file.changed', path });
  }
}

interface DiskBackup {
  readonly files: ReadonlyArray<{
    readonly absPath: string;
    readonly existed: boolean;
    readonly content: string | null;
  }>;
  readonly createdTargetAbs: string | null;
}

async function readOptionalUtf8(
  absPath: string,
): Promise<{ readonly existed: boolean; readonly content: string | null }> {
  try {
    return { existed: true, content: await readFile(absPath, 'utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { existed: false, content: null };
    }
    throw error;
  }
}

async function capturePreRestoreBackup(
  root: string,
  kind: ContentTrashKind,
  id: string,
): Promise<DiskBackup> {
  const trashAbs =
    kind === 'work'
      ? join(trashContentEntityPath(root, 'works'), `${id}.md`)
      : kind === 'collection'
        ? join(trashContentEntityPath(root, 'collections'), `${id}.json`)
        : join(trashContentEntityPath(root, 'pages'), `${id}.md`);
  const createdTargetAbs =
    kind === 'work'
      ? join(worksDirPath(root), `${id}.md`)
      : kind === 'page'
        ? join(pagesDirPath(root), `${id}.md`)
        : null;
  const watchedPaths = [
    trashManifestPath(root),
    projectFilePath(root),
    collectionsFilePath(root),
    trashAbs,
  ];
  const files = await Promise.all(
    watchedPaths.map(async (absPath) => ({
      absPath,
      ...(await readOptionalUtf8(absPath)),
    })),
  );
  return { files, createdTargetAbs };
}

async function rollbackDiskBackup(backup: DiskBackup): Promise<string[]> {
  const errors: string[] = [];
  if (backup.createdTargetAbs !== null) {
    await unlinkWithRetry(backup.createdTargetAbs).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(
          `${backup.createdTargetAbs}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
  }
  for (const file of backup.files) {
    try {
      if (file.existed && file.content !== null) {
        await mkdir(dirname(file.absPath), { recursive: true });
        await writeTextAtomic(file.absPath, file.content);
      } else if (!file.existed) {
        await unlinkWithRetry(file.absPath).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
          }
        });
      }
    } catch (error) {
      errors.push(`${file.absPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return errors;
}

async function capturePrePurgeBackup(
  root: string,
  kind: ContentTrashKind,
  id: string,
): Promise<DiskBackup> {
  const trashAbs =
    kind === 'work'
      ? join(trashContentEntityPath(root, 'works'), `${id}.md`)
      : kind === 'collection'
        ? join(trashContentEntityPath(root, 'collections'), `${id}.json`)
        : join(trashContentEntityPath(root, 'pages'), `${id}.md`);
  const watchedPaths = [trashManifestPath(root), projectFilePath(root), trashAbs];
  const files = await Promise.all(
    watchedPaths.map(async (absPath) => ({
      absPath,
      ...(await readOptionalUtf8(absPath)),
    })),
  );
  return { files, createdTargetAbs: null };
}

async function commitContentTrashHistory(
  root: string,
  changedPaths: readonly string[],
  command: string,
  summary: string,
): Promise<string | null> {
  if (changedPaths.length === 0 || !existsSync(join(root, '.git'))) {
    return null;
  }
  const tempDir = join(root, '.txn', 'studio-content-trash');
  const uniquePaths = Array.from(new Set(changedPaths));
  try {
    const result = await gitCommitPathsIsolated(root, {
      message: formatCommitMessage({
        command,
        summary,
        details: { paths: uniquePaths.join(', ') },
      }),
      paths: uniquePaths,
      indexFile: join(tempDir, 'git-index'),
    });
    return result.commitId;
  } catch (error) {
    // W-22：空仓库（unborn-head）或无效 .git 占位跳过历史提交，不阻断恢复/清理（对齐 state.ts）。
    if (
      error instanceof GitIsolatedCommitError &&
      (error.reason === 'unborn-head' || error.reason === 'no-repository')
    ) {
      return null;
    }
    // W-22：HEAD 已推进但真实索引刷新失败时落盘 pendingHistory 恢复标记（对齐 asset-trash-routes.ts / state.ts）。
    if (
      error instanceof GitIsolatedCommitError &&
      error.headUpdated &&
      error.indexRefreshFailed &&
      error.commitId !== null
    ) {
      const targetPath = uniquePaths[0] ?? 'project.json';
      const indexBefore = error.indexBefore?.[targetPath];
      await writePendingHistory(root, {
        commitId: error.commitId,
        path: targetPath,
        ...(indexBefore === undefined ? {} : { indexBefore }),
      }).catch(() => undefined);
    }
    throw error;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function handleContentTrashRoutes(ctx: AiRouteContext): Promise<boolean> {
  // 1. GET /api/trash (?kind=asset|work|collection|page)
  if (ctx.pathname === '/api/trash') {
    await ctx.respondRead(async () => {
      const root = ctx.deps.service.root;
      if (root === null) {
        sendEnvelope(ctx.res, ctx.notOpen());
        return;
      }
      const rawKind = ctx.url.searchParams.get('kind');
      let filterKind: TrashKind | undefined;
      if (rawKind !== null && rawKind.trim() !== '') {
        if (!VALID_QUERY_KINDS.has(rawKind as TrashKind)) {
          sendEnvelope(ctx.res, usageFailure('kind', 'asset | work | collection | page', rawKind));
          return;
        }
        filterKind = rawKind as TrashKind;
      }
      try {
        const listed = await listTrashedItems(
          root,
          filterKind === undefined ? {} : { kind: filterKind },
        );
        sendEnvelope(ctx.res, { ok: true, value: listed });
      } catch (error) {
        sendEnvelope(ctx.res, ioFailure(error));
      }
    });
    return true;
  }

  // 2. POST /api/trash/:kind/:id/restore (works | collections | pages)
  const restoreMatch = /^\/api\/trash\/(works|collections|pages)\/([^/]+)\/restore$/u.exec(
    ctx.pathname,
  );
  if (restoreMatch !== null) {
    if (ctx.hasEncodedTraversal(ctx.rawPathname)) {
      sendTransportFailure(ctx.res, notFound(`${ctx.method} ${ctx.pathname}`));
      return true;
    }
    const routeKind = restoreMatch[1] as RouteContentKind;
    const kind = ROUTE_TO_SINGULAR[routeKind];

    await ctx.respondWrite(async (body) => {
      const root = ctx.deps.service.root;
      if (root === null) {
        sendEnvelope(ctx.res, ctx.notOpen());
        return;
      }
      if (!isRecord(body)) {
        sendEnvelope(ctx.res, usageFailure('body', '{ confirm: true }', ctx.describeType(body)));
        return;
      }
      if (body['confirm'] !== true) {
        sendEnvelope(ctx.res, usageFailure('confirm', 'true', ctx.describeType(body['confirm'])));
        return;
      }
      const extraKeys = Object.keys(body).filter((key) => key !== 'confirm');
      if (extraKeys.length > 0) {
        sendEnvelope(ctx.res, usageFailure(extraKeys[0]!, 'confirm', 'unexpected-field'));
        return;
      }
      const id = decodeIdOrNull(restoreMatch[2]);
      if (id === null) {
        sendTransportFailure(ctx.res, notFound(`${ctx.method} ${ctx.pathname}`));
        return;
      }
      if (!ID_PATTERN.test(id)) {
        sendEnvelope(ctx.res, usageFailure('id', 'ULID', id));
        return;
      }

      const purposeDoc = await lockPurposeForProject(root);
      if (!purposeDoc.ok) {
        sendEnvelope(ctx.res, purposeDoc.failure);
        return;
      }

      const trashDisplayPath =
        kind === 'collection'
          ? `.trash/content/collections/${id}.json`
          : `.trash/content/${routeKind}/${id}.md`;
      const primaryLivePath =
        kind === 'collection' ? 'content/collections.json' : `content/${routeKind}/${id}.md`;

      const outcome = await ctx.deps.service.serializeWrite(() =>
        withWriteLock<LockTrashResult<ContentRestorePayload>>(
          root,
          { appVersion: ctx.deps.service.appVersion },
          { waitSeconds: 0, ...(purposeDoc.isV2 ? { purpose: 'block-project' as const } : {}) },
          async () => {
            const gate = await v2WriteGateFailure(root, primaryLivePath);
            if (gate !== null) {
              return { ok: false, failure: gate };
            }
            const restoredAt = ctx.deps.service.importDeps.now().toISOString();
            let backup: DiskBackup;
            try {
              backup = await capturePreRestoreBackup(root, kind, id);
            } catch (error) {
              return { ok: false, failure: ioFailure(error) };
            }

            let payload: Omit<ContentRestorePayload, 'commit'>;
            if (kind === 'work') {
              const restored = await restoreWorkFromTrash(root, id, { restoredAt });
              if (!restored.ok) {
                switch (restored.reason) {
                  case 'invalid-id':
                    return { ok: false, failure: usageFailure('id', 'ULID', id) };
                  case 'not-found':
                    return {
                      ok: false,
                      failure: customPrecondition('not-found', trashDisplayPath),
                    };
                  case 'already-exists':
                    return {
                      ok: false,
                      failure: customPrecondition('already-exists', primaryLivePath),
                    };
                  case 'file-missing':
                    return {
                      ok: false,
                      failure: customPrecondition('file-missing', trashDisplayPath),
                    };
                  case 'missing-asset':
                    return {
                      ok: false,
                      failure: customPrecondition('missing-asset', primaryLivePath, {
                        missingAssetIds: restored.missingAssetIds ?? [],
                      }),
                    };
                  case 'single-asset-conflict':
                    return {
                      ok: false,
                      failure: customPrecondition('single-asset-conflict', primaryLivePath, {
                        conflictingWorkId: restored.conflictingWorkId,
                      }),
                    };
                  case 'path-escape':
                    return {
                      ok: false,
                      failure: preconditionFailure(
                        'invalid-state',
                        restored.detail ?? 'path-escape',
                      ),
                    };
                  case 'unreadable':
                    return {
                      ok: false,
                      failure: ioFailure(new Error(restored.detail ?? 'work restore failed')),
                    };
                }
              }
              payload = {
                kind: 'work',
                id: restored.id,
                title: restored.title,
                changedPaths: restored.changedPaths,
                reattachedCollectionIds: restored.reattachedCollectionIds,
                skippedCollectionIds: restored.skippedCollectionIds,
                adjustedAddresses: restored.adjustedAddresses,
              };
            } else if (kind === 'collection') {
              const restored = await restoreCollectionFromTrash(root, id, { restoredAt });
              if (!restored.ok) {
                switch (restored.reason) {
                  case 'invalid-id':
                    return { ok: false, failure: usageFailure('id', 'ULID', id) };
                  case 'not-found':
                    return {
                      ok: false,
                      failure: customPrecondition('not-found', trashDisplayPath),
                    };
                  case 'already-exists':
                    return {
                      ok: false,
                      failure: customPrecondition('already-exists', primaryLivePath),
                    };
                  case 'file-missing':
                    return {
                      ok: false,
                      failure: customPrecondition('file-missing', trashDisplayPath),
                    };
                  case 'path-escape':
                    return {
                      ok: false,
                      failure: preconditionFailure(
                        'invalid-state',
                        restored.detail ?? 'path-escape',
                      ),
                    };
                  case 'unreadable':
                    return {
                      ok: false,
                      failure: ioFailure(new Error(restored.detail ?? 'collection restore failed')),
                    };
                }
              }
              payload = {
                kind: 'collection',
                id: restored.id,
                title: restored.title,
                changedPaths: restored.changedPaths,
                parentPromotedToRoot: restored.parentPromotedToRoot,
                reattachedWorkIds: restored.reattachedWorkIds,
                skippedWorkIds: restored.skippedWorkIds,
              };
            } else {
              const restored = await restorePageFromTrash(root, id, { restoredAt });
              if (!restored.ok) {
                switch (restored.reason) {
                  case 'invalid-id':
                    return { ok: false, failure: usageFailure('id', 'ULID', id) };
                  case 'not-found':
                    return {
                      ok: false,
                      failure: customPrecondition('not-found', trashDisplayPath),
                    };
                  case 'already-exists':
                    return {
                      ok: false,
                      failure: customPrecondition('already-exists', primaryLivePath),
                    };
                  case 'file-missing':
                    return {
                      ok: false,
                      failure: customPrecondition('file-missing', trashDisplayPath),
                    };
                  case 'home-protected':
                    return {
                      ok: false,
                      failure: customPrecondition('home-protected', primaryLivePath),
                    };
                  case 'detail-preset-exists':
                    return {
                      ok: false,
                      failure: customPrecondition('detail-preset-exists', primaryLivePath),
                    };
                  case 'path-escape':
                    return {
                      ok: false,
                      failure: preconditionFailure(
                        'invalid-state',
                        restored.detail ?? 'path-escape',
                      ),
                    };
                  case 'unreadable':
                    return {
                      ok: false,
                      failure: ioFailure(new Error(restored.detail ?? 'page restore failed')),
                    };
                }
              }
              payload = {
                kind: 'page',
                id: restored.id,
                title: restored.title,
                changedPaths: restored.changedPaths,
                parentPromotedToRoot: restored.parentPromotedToRoot,
                hadNavigationSlots: restored.hadNavigationSlots,
                adjustedAddresses: restored.adjustedAddresses,
                checkRecommended: restored.checkRecommended,
              };
            }

            // W-22：在锁内、Git 提交前先抑制 ProjectWatcher，避免长 Git 操作期间产生竞态 file.changed。
            ctx.deps.service.importDeps.onFilesWritten(payload.changedPaths);

            let commitId: string | null;
            try {
              commitId = await commitContentTrashHistory(
                root,
                payload.changedPaths,
                `trash restore ${kind}`,
                payload.title.trim() === '' ? id : payload.title.trim(),
              );
            } catch (error) {
              const headUpdated = error instanceof GitIsolatedCommitError && error.headUpdated;
              if (!headUpdated) {
                const rollbackErrors = await rollbackDiskBackup(backup);
                if (rollbackErrors.length > 0) {
                  const baseMessage = error instanceof Error ? error.message : String(error);
                  return {
                    ok: false,
                    failure: ioFailure(
                      new Error(`${baseMessage} (rollback errors: ${rollbackErrors.join('; ')})`),
                    ),
                  };
                }
              }
              return {
                ok: false,
                failure: ioFailure(error),
                ...(headUpdated
                  ? { headUpdated: true as const, id: payload.id, path: primaryLivePath }
                  : {}),
              };
            }

            return {
              ok: true,
              value: {
                ...payload,
                commit: commitId,
              },
            };
          },
        ),
      );

      if (!outcome.ok) {
        sendEnvelope(ctx.res, failureOf(outcome.failure));
        return;
      }
      const inner = outcome.value;
      if (!inner.ok) {
        if (inner.headUpdated === true) {
          ctx.deps.service.bumpRevision();
          broadcastStateChanged(
            ctx,
            `${kind}.restored`,
            inner.id ?? id,
            inner.path ?? primaryLivePath,
            { emitFileChanged: true },
          );
        }
        sendEnvelope(ctx.res, inner.failure);
        return;
      }
      ctx.deps.service.bumpRevision();
      broadcastStateChanged(ctx, `${kind}.restored`, inner.value.id, primaryLivePath, {
        commit: inner.value.commit,
        emitFileChanged: true,
      });
      sendEnvelope(ctx.res, inner);
    });
    return true;
  }

  // 3. POST /api/trash/:kind/:id/purge (works | collections | pages)
  const purgeMatch = /^\/api\/trash\/(works|collections|pages)\/([^/]+)\/purge$/u.exec(
    ctx.pathname,
  );
  if (purgeMatch !== null) {
    if (ctx.hasEncodedTraversal(ctx.rawPathname)) {
      sendTransportFailure(ctx.res, notFound(`${ctx.method} ${ctx.pathname}`));
      return true;
    }
    const routeKind = purgeMatch[1] as RouteContentKind;
    const kind = ROUTE_TO_SINGULAR[routeKind];

    await ctx.respondWrite(async (body) => {
      const root = ctx.deps.service.root;
      if (root === null) {
        sendEnvelope(ctx.res, ctx.notOpen());
        return;
      }
      if (!isRecord(body)) {
        sendEnvelope(
          ctx.res,
          usageFailure('body', '{ confirm: true, permanent: true }', ctx.describeType(body)),
        );
        return;
      }
      if (body['confirm'] !== true) {
        sendEnvelope(ctx.res, usageFailure('confirm', 'true', ctx.describeType(body['confirm'])));
        return;
      }
      if (body['permanent'] !== true) {
        sendEnvelope(
          ctx.res,
          usageFailure('permanent', 'true', ctx.describeType(body['permanent'])),
        );
        return;
      }
      const extraKeys = Object.keys(body).filter((key) => key !== 'confirm' && key !== 'permanent');
      if (extraKeys.length > 0) {
        sendEnvelope(
          ctx.res,
          usageFailure(extraKeys[0]!, 'confirm | permanent', 'unexpected-field'),
        );
        return;
      }
      const id = decodeIdOrNull(purgeMatch[2]);
      if (id === null) {
        sendTransportFailure(ctx.res, notFound(`${ctx.method} ${ctx.pathname}`));
        return;
      }
      if (!ID_PATTERN.test(id)) {
        sendEnvelope(ctx.res, usageFailure('id', 'ULID', id));
        return;
      }

      const purposeDoc = await lockPurposeForProject(root);
      if (!purposeDoc.ok) {
        sendEnvelope(ctx.res, purposeDoc.failure);
        return;
      }

      const trashDisplayPath =
        kind === 'collection'
          ? `.trash/content/collections/${id}.json`
          : `.trash/content/${routeKind}/${id}.md`;

      const outcome = await ctx.deps.service.serializeWrite(() =>
        withWriteLock<
          LockTrashResult<{
            readonly kind: ContentTrashKind;
            readonly id: string;
            readonly removedFile: boolean;
            readonly changedPaths: readonly string[];
            readonly commit: string | null;
          }>
        >(
          root,
          { appVersion: ctx.deps.service.appVersion },
          { waitSeconds: 0, ...(purposeDoc.isV2 ? { purpose: 'block-project' as const } : {}) },
          async () => {
            const gate = await v2WriteGateFailure(root, trashDisplayPath);
            if (gate !== null) {
              return { ok: false, failure: gate };
            }
            let backup: DiskBackup;
            try {
              backup = await capturePrePurgeBackup(root, kind, id);
            } catch (error) {
              return { ok: false, failure: ioFailure(error) };
            }
            const purged = await purgeTrashedContent(root, kind, id);
            if (!purged.ok) {
              switch (purged.reason) {
                case 'invalid-id':
                  return { ok: false, failure: usageFailure('id', 'ULID', id) };
                case 'not-found':
                  return { ok: false, failure: customPrecondition('not-found', trashDisplayPath) };
                case 'path-escape':
                  return {
                    ok: false,
                    failure: preconditionFailure('invalid-state', purged.detail ?? 'path-escape'),
                  };
                case 'unreadable':
                  return {
                    ok: false,
                    failure: ioFailure(new Error(purged.detail ?? `${kind} purge failed`)),
                  };
              }
            }
            // W-10：若彻底清理同时裁剪了 project.addresses（changedPaths 非空），先在锁内抑制监听再做隔离提交。
            let commitId: string | null = null;
            if (purged.changedPaths.length > 0) {
              ctx.deps.service.importDeps.onFilesWritten(purged.changedPaths);
              try {
                commitId = await commitContentTrashHistory(
                  root,
                  purged.changedPaths,
                  `trash purge ${kind}`,
                  id,
                );
              } catch (error) {
                const headUpdated = error instanceof GitIsolatedCommitError && error.headUpdated;
                if (!headUpdated) {
                  const rollbackErrors = await rollbackDiskBackup(backup);
                  if (rollbackErrors.length > 0) {
                    const baseMessage = error instanceof Error ? error.message : String(error);
                    return {
                      ok: false,
                      failure: ioFailure(
                        new Error(`${baseMessage} (rollback errors: ${rollbackErrors.join('; ')})`),
                      ),
                    };
                  }
                }
                return {
                  ok: false,
                  failure: ioFailure(error),
                  ...(headUpdated
                    ? {
                        headUpdated: true as const,
                        id: purged.id,
                        path: purged.changedPaths[0],
                      }
                    : {}),
                };
              }
            }
            return {
              ok: true,
              value: {
                kind: purged.kind,
                id: purged.id,
                removedFile: purged.removedFile,
                changedPaths: purged.changedPaths,
                commit: commitId,
              },
            };
          },
        ),
      );

      if (!outcome.ok) {
        sendEnvelope(ctx.res, failureOf(outcome.failure));
        return;
      }
      const inner = outcome.value;
      if (!inner.ok) {
        if (inner.headUpdated === true) {
          ctx.deps.service.bumpRevision();
          broadcastStateChanged(ctx, `${kind}.purged`, inner.id ?? id, inner.path, {
            emitFileChanged: false,
          });
        }
        sendEnvelope(ctx.res, inner.failure);
        return;
      }
      ctx.deps.service.bumpRevision();
      // W-49：彻底清理不广播 `.trash/` 的 `file.changed`，统一改发 `state.changed`。
      broadcastStateChanged(ctx, `${kind}.purged`, inner.value.id, inner.value.changedPaths[0], {
        commit: inner.value.commit,
        emitFileChanged: false,
      });
      sendEnvelope(ctx.res, {
        ok: true,
        value: {
          kind: inner.value.kind,
          id: inner.value.id,
          removedFile: inner.value.removedFile,
          ...(inner.value.changedPaths.length > 0
            ? { changedPaths: inner.value.changedPaths }
            : {}),
        },
      });
    });
    return true;
  }

  return false;
}
