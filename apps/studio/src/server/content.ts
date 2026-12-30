/**
 * `content/**` 的读写路由服务（studio-http.md §3 的 `/api/content/**` 各行）。
 *
 * 只读路由（work / page / asset）不取 `.lock`（锁拦的是写，project-layout.md §7；
 * 读盘让外部编辑器的改动当场可见）。写路由（建 work / 删 work / 建合集 / 删合集 /
 * 建页 / 复制页 / 删页面）与 save / import 同一条口径：`withWriteLock` 一次命令一把
 * 锁，锁内读盘 → 按 core-schema 校验 → project-io 原子写，**不自动提交 Git**。
 * 建页 / 复制页（ADR-0056 / D-195）：地址只写源语言、复制不复制导航、同级顺延
 * 逐页写回；首页与 `detail-preset` 不可复制（首页唯一、详情预设至多一个，I-09）。
 * 删除不是销毁：work / collection / page 走 project-io 的回收区写路径移入 `.trash/`
 * （ADR-0038 §2.2、ADR-0041 §2.3、ADR-0043 §2.2——界面与 CLI 同一条写路径，不另造
 * 第二份删除语义）；唯首页例外：`kind: 'home'` 的页面删除在路由层拒绝
 * （ADR-0044 / D-183，站点入口不提供删除出口），信封用既有 precondition 形状 +
 * `home-protected` token；有子页的删除同样拒绝（ADR-0056 / D-195，`has-children` +
 * 顶层 `children`——删父页会让子页的 I-07 地址前缀悬空）。
 *
 * 读盘一律走 `loadLayersTolerant`（ADR-0023）：坏内容文件被跳过并进 state.problems，
 * 一条坏 YAML 不许把素材引用查询或删除判定整个打挂。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import {
  AssetSchema,
  CollectionSchema,
  PageLayoutSchema,
  PageSchema,
  PageV2Schema,
  ProjectSchema,
  ProjectV2Schema,
  effectiveAssetDimensions,
  type AssetAmbientColors,
  type AssetFocalPoint,
  type AssetPickFlag,
  type AssetRating,
  type AssetRotation,
  type ExifSummary,
  type Localized,
  type ParamItem,
  type ProjectV2,
  type Binding,
  type Page,
  RESERVED_ADDRESSES,
  WorkSchema,
  type Asset,
  type PageV2,
  type StyleFamilyReference,
  type Project,
  checkAddressFormat,
  graphemeCount,
  type Work,
} from '@psb/core-schema';
import {
  formatCommitMessage,
  gitCommitPathsIsolated,
  GitIsolatedCommitError,
  resolveCommitIdentity,
  runGit,
} from '@psb/git-service';
import {
  GITIGNORE_FILE_NAME,
  ID_PATTERN,
  PROJECT_FILE_NAME,
  canonicalJson,
  collectionsFilePath,
  createProjectBlocksReader,
  pagesDirPath,
  projectFilePath,
  readFrontMatter,
  readFrontMatterBody,
  readPageDocument,
  readPageDocumentsTolerant,
  readProjectDocument,
  renameWithRetry,
  trashManifestPath,
  unlinkWithRetry,
  writeProjectV2,
  worksDirPath,
  writeFrontMatter,
  writeTextAtomic,
  moveCollectionToTrash,
  movePageToTrash,
  moveWorkToTrash,
  writeProject,
  writeAssetsIndex,
  type TrashOutcome,
  type TrashRecord,
} from '@psb/project-io';
import {
  collectOfficialBlockIds,
  computePageFallbackDigests,
  ensureProjectProtectedVariants,
  loadContentTolerant,
  loadLayersTolerant,
  loadProjectBlock,
  withWriteLock,
  writePendingHistory,
  type ReapplyProtectionSummary,
} from '@psb/skill-cli';

import { readProductionFamily } from './catalog.js';
import type { ImportDeps } from './import.js';
import {
  failureOf,
  ioFailure,
  preconditionFailure,
  schemaFailure,
  usageFailureOf,
} from './state.js';
import type { Failure } from '@psb/skill-cli';
import type { StudioFailure } from './types.js';

export interface WorkContent {
  readonly id: string;
  /** `Work` 去掉正文后的字段（studio-http.md §3 的 `frontmatter`，全小写）。 */
  readonly frontmatter: Record<string, unknown>;
  readonly body: string;
}

export interface PageContent extends WorkContent {
  /** v2 板块页只读透传各板块输入当前的真实服务端 `acknowledgementDigest`。 */
  readonly fallbackDigests?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export type ContentResult<T> = { readonly ok: true; readonly value: T } | StudioFailure;

/**
 * 删除被拦下的失败信封：`precondition` 之外按 studio-http.md §3 的 delete 行
 * 附加机器字段——被页面引用回 `paths`（引用它的页面文件），有子合集回 `children`
 * （子合集 id 列表）。字段是机器数据不是文案，翻译在界面。
 */
export interface BlockedDeleteFailure {
  readonly ok: false;
  readonly errorKind: 'precondition';
  readonly precondition: {
    readonly reason: 'referenced' | 'has-children' | 'home-protected';
    readonly path: string;
  };
  readonly paths?: readonly string[];
  readonly children?: readonly string[];
}

/**
 * 删除成功载荷：`{ id }` 之外带回回收区落点与牵连清单（ADR-0041 §2.3「返回牵连清单」）。
 * `trashPath` 是文件 / 快照在 `.trash/` 里的相对路径（人工取回就从这里搬）；
 * `detached` 是删除时一并解除的引用：work 是所属合集 id，collection 是脱管成员 id。
 */
export interface DeletedEntityPayload {
  readonly id: string;
  readonly trashPath: string;
  readonly detached: readonly string[];
}

/**
 * 页面删除成功载荷（studio-http.md §3 的 page delete 行，ADR-0043 / D-182）。
 * `detached` 按契约记牵连清单——被移除的导航槽位（数字，删除前在
 * `project.navigation` 里的下标）；**子页 id 分量自 ADR-0056 / D-195 起恒空**
 * （有子页的删除被 `has-children` 守卫拒绝，`TrashRecord.references.childPageIds`
 * 字段保留只为兼容）。机器数据，翻译在界面。
 */
export interface PageDeletedPayload {
  readonly id: string;
  readonly trashPath: string;
  readonly detached: readonly number[];
}

/** 失败半边的统一出口 `failureOf` 复用 state.ts 的导出（CLI 的 `Failure` + 信封的 `ok: false`）。 */
function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const TITLE_MAX_GRAPHEMES = 20;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function truncateTitleGraphemes(text: string, maxGraphemes = TITLE_MAX_GRAPHEMES): string {
  const trimmed = text.trim();
  let count = 0;
  let end = 0;
  for (const segment of GRAPHEME_SEGMENTER.segment(trimmed)) {
    if (count >= maxGraphemes) {
      break;
    }
    count += 1;
    end = segment.index + segment.segment.length;
  }
  return trimmed.slice(0, end);
}

function runSerialized<T>(
  deps: Pick<Partial<ImportDeps>, 'serializeWrite'>,
  fn: () => Promise<T>,
): Promise<T> {
  return deps.serializeWrite !== undefined ? deps.serializeWrite(fn) : fn();
}

function singleAssetConflictFailure(conflictingWorkId: string, path: string): StudioFailure {
  return {
    ok: false,
    errorKind: 'precondition',
    precondition: { reason: 'single-asset-conflict', path },
    conflictingWorkId,
  } as unknown as StudioFailure;
}

/**
 * 为新建作品在所有声明语言下分配无冲突的 `work-<id>` 地址（W-06）：
 * - 空闲时优先使用基名 `work-<id>`，仅冲突时追加 `-2`、`-3`……；
 * - 已存在该作品地址的语言保持不动；
 * - 返回新的 addresses 浅拷贝表；若超 60 字素返回 null。
 */
function allocateWorkAddresses(
  project: ProjectV2,
  workIds: readonly string[],
): Record<string, Record<string, string>> | null {
  const nextAddresses: Record<string, Record<string, string>> = {};
  for (const [locale, table] of Object.entries(project.addresses)) {
    nextAddresses[locale] = { ...table };
  }
  for (const locale of project.site.locales) {
    const table = (nextAddresses[locale] ??= {});
    const taken = new Set(Object.values(table));
    for (const workId of workIds) {
      if (table[workId] !== undefined) {
        continue;
      }
      const candidate = nextFreeAddress(`work-${workId.toLowerCase()}`, taken);
      if (candidate === null) {
        return null;
      }
      table[workId] = candidate;
      taken.add(candidate);
    }
  }
  return nextAddresses;
}

interface DeleteSnapshot {
  readonly absPath: string;
  readonly existed: boolean;
  readonly content: string | null;
}

async function readDeleteSnapshot(absPath: string): Promise<DeleteSnapshot> {
  try {
    return { absPath, existed: true, content: await readFile(absPath, 'utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { absPath, existed: false, content: null };
    }
    throw error;
  }
}

async function rollbackDeleteSnapshots(
  root: string,
  trashRelPath: string | null,
  originalRelPath: string | null,
  snapshots: readonly DeleteSnapshot[],
): Promise<string[]> {
  const errors: string[] = [];
  if (trashRelPath !== null && originalRelPath !== null) {
    const trashAbs = join(root, ...trashRelPath.split('/'));
    const origAbs = join(root, ...originalRelPath.split('/'));
    try {
      if (existsSync(trashAbs) && !existsSync(origAbs)) {
        await mkdir(dirname(origAbs), { recursive: true });
        await renameWithRetry(trashAbs, origAbs);
      } else if (existsSync(trashAbs) && existsSync(origAbs)) {
        await unlinkWithRetry(trashAbs).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
          }
        });
      }
    } catch (error) {
      errors.push(`trash-file: ${describe(error)}`);
    }
  } else if (trashRelPath !== null) {
    const trashAbs = join(root, ...trashRelPath.split('/'));
    await unlinkWithRetry(trashAbs).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(`trash-snapshot: ${describe(error)}`);
      }
    });
  }
  for (const snap of snapshots) {
    try {
      if (snap.existed && snap.content !== null) {
        await mkdir(dirname(snap.absPath), { recursive: true });
        await writeTextAtomic(snap.absPath, snap.content);
      } else if (!snap.existed) {
        await unlinkWithRetry(snap.absPath).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
          }
        });
      }
    } catch (error) {
      errors.push(`${snap.absPath}: ${describe(error)}`);
    }
  }
  return errors;
}

/**
 * 作品/合集移入回收站后的隔离 Git 提交（W-49）：
 * - 对全部仍存在的改动文件走 `gitCommitPathsIsolated`；
 * - 若包含被移走的作品 `.md` 文件（已从工作区删除），仅当该路径在 HEAD 中受跟踪时用独立
 *   `GIT_INDEX_FILE` 组合 `read-tree HEAD` + `add` + `rm --cached` + `commit-tree` + CAS `update-ref`
 *   提交并局部对齐真实索引，绝不夹带用户其他未提交暂存；
 * - 无 `.git`、空仓库（`unborn-head`）或无效 `.git`（`no-repository`）直接返回 `null`。
 */
async function commitContentDeleteHistory(
  root: string,
  changedPaths: readonly string[],
  command: string,
  summary: string,
): Promise<string | null> {
  if (changedPaths.length === 0 || !existsSync(join(root, '.git'))) {
    return null;
  }
  const uniquePaths = Array.from(new Set(changedPaths));
  const existingPaths = uniquePaths.filter((rel) => existsSync(join(root, ...rel.split('/'))));
  const missingPaths = uniquePaths.filter((rel) => !existsSync(join(root, ...rel.split('/'))));

  const tempDir = join(root, '.txn', 'studio-content-delete');
  const message = formatCommitMessage({
    command,
    summary,
    details: { paths: uniquePaths.join(', ') },
  });

  if (missingPaths.length === 0) {
    try {
      const committed = await gitCommitPathsIsolated(root, {
        message,
        paths: existingPaths,
        indexFile: join(tempDir, 'git-index'),
      });
      return committed.commitId;
    } catch (error) {
      if (
        error instanceof GitIsolatedCommitError &&
        (error.reason === 'unborn-head' || error.reason === 'no-repository')
      ) {
        return null;
      }
      if (
        error instanceof GitIsolatedCommitError &&
        error.headUpdated &&
        error.indexRefreshFailed &&
        error.commitId !== null
      ) {
        const targetPath = existingPaths[0] ?? 'content/collections.json';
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

  // 包含被删除路径（如移入回收站的作品文件）：先探测 HEAD 与受跟踪删除路径。
  try {
    const headRes = await runGit(root, ['rev-parse', 'HEAD']);
    if (headRes.exitCode !== 0) {
      return null;
    }
    const parentHead = headRes.stdout.trim();
    const lsTreeRes = await runGit(root, [
      'ls-tree',
      '--name-only',
      parentHead,
      '--',
      ...missingPaths,
    ]);
    const trackedMissing =
      lsTreeRes.exitCode === 0
        ? lsTreeRes.stdout
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
        : [];

    if (trackedMissing.length === 0) {
      if (existingPaths.length === 0) {
        return null;
      }
      try {
        const committed = await gitCommitPathsIsolated(root, {
          message,
          paths: existingPaths,
          indexFile: join(tempDir, 'git-index'),
        });
        return committed.commitId;
      } catch (error) {
        if (
          error instanceof GitIsolatedCommitError &&
          (error.reason === 'unborn-head' || error.reason === 'no-repository')
        ) {
          return null;
        }
        if (
          error instanceof GitIsolatedCommitError &&
          error.headUpdated &&
          error.indexRefreshFailed &&
          error.commitId !== null
        ) {
          const targetPath = existingPaths[0] ?? 'content/collections.json';
          const indexBefore = error.indexBefore?.[targetPath];
          await writePendingHistory(root, {
            commitId: error.commitId,
            path: targetPath,
            ...(indexBefore === undefined ? {} : { indexBefore }),
          }).catch(() => undefined);
        }
        throw error;
      }
    }

    const indexFile = join(tempDir, 'git-index');
    await mkdir(tempDir, { recursive: true });
    const env = { GIT_INDEX_FILE: indexFile };

    const readTree = await runGit(root, ['read-tree', parentHead], { env });
    if (readTree.exitCode !== 0) {
      throw new GitIsolatedCommitError('git-failed', 'read-tree', readTree.stderr);
    }
    if (existingPaths.length > 0) {
      const addRes = await runGit(root, ['add', '--', ...existingPaths], { env });
      if (addRes.exitCode !== 0) {
        throw new GitIsolatedCommitError('git-failed', 'add', addRes.stderr);
      }
    }
    const rmRes = await runGit(root, ['rm', '--cached', '--quiet', '--', ...trackedMissing], {
      env,
    });
    if (rmRes.exitCode !== 0) {
      throw new GitIsolatedCommitError('git-failed', 'rm --cached', rmRes.stderr);
    }
    const writeTree = await runGit(root, ['write-tree'], { env });
    if (writeTree.exitCode !== 0) {
      throw new GitIsolatedCommitError('git-failed', 'write-tree', writeTree.stderr);
    }
    const treeId = writeTree.stdout.trim();
    const identity = await resolveCommitIdentity(root);
    const define: (readonly [string, string])[] = [['commit.gpgsign', 'false']];
    if (identity !== null) {
      define.push(['user.name', identity.name], ['user.email', identity.email]);
    }
    const commitRes = await runGit(root, ['commit-tree', treeId, '-p', parentHead], {
      env,
      define,
      input: `${message.replace(/\r\n/g, '\n').replace(/\n*$/, '')}\n`,
    });
    if (commitRes.exitCode !== 0) {
      throw new GitIsolatedCommitError('git-failed', 'commit-tree', commitRes.stderr);
    }
    const commitId = commitRes.stdout.trim();
    const updateRes = await runGit(root, ['update-ref', 'HEAD', commitId, parentHead], { env });
    if (updateRes.exitCode !== 0) {
      throw new GitIsolatedCommitError('head-moved', updateRes.stderr.trim(), updateRes.stderr);
    }
    const committedPaths = [...existingPaths, ...trackedMissing];
    const alignRes = await runGit(root, ['reset', '-q', 'HEAD', '--', ...committedPaths]);
    if (alignRes.exitCode !== 0) {
      await writePendingHistory(root, {
        commitId,
        path: committedPaths[0] ?? 'content/collections.json',
      }).catch(() => undefined);
      throw new GitIsolatedCommitError('verify-failed', 'reset HEAD', alignRes.stderr, {
        headUpdated: true,
        commitId,
        indexRefreshFailed: true,
      });
    }
    return commitId;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** id 直接拼进文件路径：不是 ULID 一律拒收（路径遍历在这里就死掉，save 同款）。 */
function idShapeFailure(rawId: string): StudioFailure {
  return failureOf({
    errorKind: 'usage',
    usage: { arg: 'id', expected: 'ULID', received: rawId },
  });
}

/** `content/assets.json` / `content/collections.json` 相对项目根的路径（失败载荷的 `path`）。 */
const ASSETS_INDEX_REL = 'content/assets.json';
const COLLECTIONS_INDEX_REL = 'content/collections.json';
const WORKS_REL_PREFIX = 'content/works';
const PAGES_REL_PREFIX = 'content/pages';

/** —— GET /api/content/work/:id 与 GET /api/content/page/:id 共用的读法 —— */
async function readEntityContent(
  root: string,
  rawId: string,
  dirPath: string,
  relPrefix: string,
  frontmatterExpectation: string,
): Promise<ContentResult<WorkContent>> {
  if (!ID_PATTERN.test(rawId)) {
    return idShapeFailure(rawId);
  }
  const file = join(dirPath, `${rawId}.md`);
  const relativePath = toPosix(relative(root, file));

  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return failureOf({
        errorKind: 'precondition',
        precondition: { reason: 'not-found', path: relativePath },
      });
    }
    return failureOf({
      errorKind: 'env',
      params: { reason: 'io-error', stderrTail: describe(error) },
    });
  }

  const front = readFrontMatter(text);
  if (typeof front !== 'object' || front === null || Array.isArray(front)) {
    return failureOf({
      errorKind: 'schema',
      issues: [
        {
          path: 'frontmatter',
          expected: frontmatterExpectation,
          received: 'frontmatter 缺失或不是映射',
          sourceFile: relativePath,
        },
      ],
    });
  }
  const frontmatter = front as Record<string, unknown>;
  return {
    ok: true,
    value: { id: rawId, frontmatter, body: readFrontMatterBody(text) },
  };
}

/** GET /api/content/work/:id：编辑页要能打开「有病」的文件去修它，这里不做 schema 校验（见 readEntityContent）。 */
export async function readWorkContent(
  root: string,
  rawId: string,
): Promise<ContentResult<WorkContent>> {
  return readEntityContent(
    root,
    rawId,
    worksDirPath(root),
    WORKS_REL_PREFIX,
    'docs/specs/data-model.md §5 的 Work frontmatter 映射',
  );
}

/** GET /api/content/page/:id（studio-http.md §3）：形状同 work 那条，v2 页附带只读 fallbackDigests。 */
export async function readPageContent(
  root: string,
  rawId: string,
  options?: {
    readonly toolVersion?: string;
    readonly productionStyleFamilyRoots?: readonly string[];
    readonly skipFallbackDigests?: boolean;
  },
): Promise<ContentResult<PageContent>> {
  const result = await readEntityContent(
    root,
    rawId,
    pagesDirPath(root),
    PAGES_REL_PREFIX,
    'docs/specs/data-model.md §6.2 的 Page frontmatter 映射',
  );
  if (!result.ok || options?.skipFallbackDigests === true || options?.toolVersion === undefined) {
    return result;
  }
  let fallbackDigests: Readonly<Record<string, Readonly<Record<string, string>>>> | null;
  try {
    fallbackDigests = await computePageFallbackDigests(root, rawId, {
      toolVersion: options.toolVersion,
      ...(options.productionStyleFamilyRoots === undefined ||
      options.productionStyleFamilyRoots.length === 0
        ? {}
        : { productionStyleFamilyRoots: options.productionStyleFamilyRoots }),
    });
  } catch {
    return result;
  }
  if (fallbackDigests === null) {
    return result;
  }
  return {
    ok: true,
    value: {
      ...result.value,
      fallbackDigests,
    },
  };
}

/** POST /api/content/page/:id/fallback-digests：基于未保存草稿实时计算只读 `acknowledgementDigest`。 */
export async function readPageFallbackDigests(
  root: string,
  rawId: string,
  input: { readonly layout?: unknown; readonly locale?: string },
  options: {
    readonly toolVersion: string;
    readonly productionStyleFamilyRoots?: readonly string[];
  },
): Promise<
  ContentResult<{
    readonly digests: Readonly<Record<string, Readonly<Record<string, string>>>>;
  }>
> {
  const pageResult = await readEntityContent(
    root,
    rawId,
    pagesDirPath(root),
    PAGES_REL_PREFIX,
    'docs/specs/data-model.md §6.2 的 Page frontmatter 映射',
  );
  if (!pageResult.ok) {
    return pageResult;
  }
  if (input.layout !== undefined) {
    const parsedLayout = PageLayoutSchema.safeParse(input.layout);
    if (!parsedLayout.success) {
      return schemaFailure(`content/pages/${rawId}.md`, parsedLayout.error);
    }
  }
  let projectDoc: Awaited<ReturnType<typeof readProjectDocument>>;
  try {
    projectDoc = await readProjectDocument(root);
  } catch (error) {
    return ioFailure(error);
  }
  if (!projectDoc.ok || projectDoc.value.kind !== 'v2') {
    return preconditionFailure('invalid-state', `content/pages/${rawId}.md`);
  }
  if (input.locale !== undefined && !projectDoc.value.value.site.locales.includes(input.locale)) {
    return usageFailureOf(
      'locale',
      `site.locales 之一（${projectDoc.value.value.site.locales.join(' | ')}）`,
      input.locale,
    );
  }
  let digests: Readonly<Record<string, Readonly<Record<string, string>>>> | null;
  try {
    digests = await computePageFallbackDigests(root, rawId, {
      toolVersion: options.toolVersion,
      ...(options.productionStyleFamilyRoots === undefined ||
      options.productionStyleFamilyRoots.length === 0
        ? {}
        : { productionStyleFamilyRoots: options.productionStyleFamilyRoots }),
      ...(input.layout === undefined ? {} : { layoutOverride: input.layout }),
      ...(input.locale === undefined ? {} : { locale: input.locale }),
    });
  } catch (error) {
    return ioFailure(error);
  }
  if (digests === null) {
    return preconditionFailure('invalid-state', `content/pages/${rawId}.md`);
  }
  return {
    ok: true,
    value: {
      digests,
    },
  };
}

/**
 * GET /api/content/asset/:id：素材详情 + works 反向引用（studio-http.md §3）。
 *
 * `path` 是 Asset 的 `originalPath`（相对项目根）；素材库只读，不动 `assets.json`。
 */
export interface AssetUsage {
  readonly singleWorkId: string | null;
  readonly singleWorkWithdrawn?: true;
  readonly seriesWorkIds: readonly string[];
}

const EMPTY_ASSET_USAGE: AssetUsage = { singleWorkId: null, seriesWorkIds: [] };

/**
 * 单遍索引全部作品的素材反向引用表（W-21 / W-51，$O(W \times M)$）：
 * - 单图优先命中未撤下作品（绝不被已撤下单图遮挡）；若仅有已撤下单图，仍回传该 id 并附
 *   `singleWorkWithdrawn: true` 以保留 CHK-05 唯一性感知；
 * - 组照仅统计未撤下组照，并按作品去重。
 */
export function buildAssetUsageMap(works: readonly Work[]): ReadonlyMap<string, AssetUsage> {
  const activeSingle = new Map<string, string>();
  const withdrawnSingle = new Map<string, string>();
  const seriesByAsset = new Map<string, string[]>();

  for (const work of works) {
    if (work.kind === 'single') {
      if (work.withdrawn) {
        if (!withdrawnSingle.has(work.assetId)) {
          withdrawnSingle.set(work.assetId, work.id);
        }
      } else if (!activeSingle.has(work.assetId)) {
        activeSingle.set(work.assetId, work.id);
      }
      continue;
    }
    if (work.withdrawn) {
      continue;
    }
    const seenMembers = new Set<string>();
    for (const memberId of work.members) {
      if (seenMembers.has(memberId)) {
        continue;
      }
      seenMembers.add(memberId);
      const list = seriesByAsset.get(memberId);
      if (list === undefined) {
        seriesByAsset.set(memberId, [work.id]);
      } else {
        list.push(work.id);
      }
    }
  }

  const allAssetIds = new Set<string>([
    ...activeSingle.keys(),
    ...withdrawnSingle.keys(),
    ...seriesByAsset.keys(),
  ]);
  const out = new Map<string, AssetUsage>();
  for (const assetId of allAssetIds) {
    const activeId = activeSingle.get(assetId) ?? null;
    const withdrawnId = withdrawnSingle.get(assetId) ?? null;
    const seriesWorkIds = seriesByAsset.get(assetId) ?? [];
    if (activeId !== null) {
      out.set(assetId, { singleWorkId: activeId, seriesWorkIds });
    } else if (withdrawnId !== null) {
      out.set(assetId, {
        singleWorkId: withdrawnId,
        singleWorkWithdrawn: true,
        seriesWorkIds,
      });
    } else {
      out.set(assetId, { singleWorkId: null, seriesWorkIds });
    }
  }
  return out;
}

/**
 * works 反向引用的唯一实现（studio-http.md §3 的 `usage`）：单图看 `assetId`、
 * 组照看 `members` 含该 id。`GET /api/content/asset/:id` 与 `GET /api/library`
 * 共用同一套索引口径（红线 2）。
 */
export function assetUsageFromWorks(works: readonly Work[], assetId: string): AssetUsage {
  return buildAssetUsageMap(works).get(assetId) ?? EMPTY_ASSET_USAGE;
}

/**
 * 素材库与素材详情共用的容错读取（W16 F1-B M1：v2 只读分派）。
 *
 * v1 走 `loadLayersTolerant`（原行为不变）；v2 按 `loadStudioLayers`
 * （state.ts）同款走 `loadContentTolerant` 组装素材/作品——只读不改写面。
 * `loadBlockContentTolerant` 不在 `@psb/skill-cli` 的公开导出面上，这里不用它。
 */
async function loadLibraryLayers(
  root: string,
): Promise<
  | { ok: true; layers: { assets: readonly Asset[]; works: readonly Work[] } }
  | { ok: false; failure: Failure }
> {
  const document = await readProjectDocument(root);
  if (!document.ok) {
    return { ok: false, failure: { errorKind: 'diagnostics', diagnostics: document.diagnostics } };
  }
  if (document.value.kind === 'v1') {
    return loadLayersTolerant(root);
  }
  const content = await loadContentTolerant(root, {
    skipPages: true,
    includeAssetBytes: false,
  });
  return {
    ok: true,
    layers: { assets: content.value.assets, works: content.value.works },
  };
}

export interface AssetDetail {
  readonly id: string;
  readonly path: string;
  readonly mime: string;
  readonly width: number;
  readonly height: number;
  readonly rawWidth: number;
  readonly rawHeight: number;
  readonly rotation: AssetRotation;
  readonly focalPoint?: AssetFocalPoint;
  readonly ambientColors?: AssetAmbientColors;
  readonly sha256: string;
  readonly title: string;
  readonly titleLocalized?: Localized<string>;
  readonly importedAt: string;
  readonly text: Localized<string>;
  readonly locationName?: Localized<string>;
  readonly exif: ExifSummary | null;
  readonly params: readonly ParamItem[];
  readonly rating?: AssetRating;
  readonly pickFlag?: AssetPickFlag;
  readonly usage: AssetUsage;
}

function projectAssetView(asset: Asset): Omit<AssetDetail, 'usage'> {
  const rotation: AssetRotation = asset.rotation ?? 0;
  const effective = effectiveAssetDimensions({
    width: asset.width,
    height: asset.height,
    rotation,
  });
  return {
    id: asset.id,
    path: asset.originalPath,
    mime: asset.mime,
    width: effective.width,
    height: effective.height,
    rawWidth: asset.width,
    rawHeight: asset.height,
    rotation,
    ...(asset.focalPoint === undefined ? {} : { focalPoint: { ...asset.focalPoint } }),
    ...(asset.ambientColors === undefined ? {} : { ambientColors: { ...asset.ambientColors } }),
    sha256: asset.sha256,
    title: asset.title,
    ...(asset.titleLocalized === undefined ? {} : { titleLocalized: { ...asset.titleLocalized } }),
    importedAt: asset.importedAt,
    text: { ...asset.text },
    ...(asset.locationName === undefined ? {} : { locationName: { ...asset.locationName } }),
    exif: asset.exif === null ? null : { ...asset.exif, location: null },
    params: asset.params.map((item) => ({ ...item })),
    ...(asset.rating === undefined ? {} : { rating: asset.rating }),
    ...(asset.pickFlag === undefined ? {} : { pickFlag: asset.pickFlag }),
  };
}

export async function readAssetDetail(
  root: string,
  rawId: string,
): Promise<ContentResult<AssetDetail>> {
  if (!ID_PATTERN.test(rawId)) {
    return idShapeFailure(rawId);
  }
  // 容错读：某件作品的 YAML 坏了，只少一条引用，素材详情照常回。
  const layers = await loadLibraryLayers(root);
  if (!layers.ok) {
    return failureOf(layers.failure);
  }
  const asset = layers.layers.assets.find((entry) => entry.id === rawId);
  if (asset === undefined) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'not-found', path: ASSETS_INDEX_REL },
    });
  }
  return {
    ok: true,
    value: {
      ...projectAssetView(asset),
      usage: assetUsageFromWorks(layers.layers.works, rawId),
    },
  };
}

/**
 * —— GET /api/library：素材库与作品列表的一次性聚合（studio-http.md §3）——
 *
 * `assets` 是 `AssetSummary` 加 `usage`（与 asset/:id 同一处实现，见上），
 * `series` 是组照作品的 `{ id, memberCount }`（`memberCount` = `members.length`），
 * 消掉素材网格「被引用」与作品列表「组照 · N 张」的逐条 N 次轻量 GET
 * （ADR-0026 §3 第 5 项拍板，2026-10-19）。`kind` / `q` 是服务端过滤：
 * kind 按 mime 前缀，q 按标题与路径末段文件名大小写不敏感匹配。
 */
export interface LibraryAsset {
  readonly id: string;
  readonly path: string;
  readonly mime: string;
  readonly width: number;
  readonly height: number;
  readonly rawWidth: number;
  readonly rawHeight: number;
  readonly rotation: AssetRotation;
  readonly focalPoint?: AssetFocalPoint;
  readonly ambientColors?: AssetAmbientColors;
  readonly sha256: string;
  readonly title: string;
  readonly titleLocalized?: Localized<string>;
  readonly importedAt: string;
  readonly text: Localized<string>;
  readonly locationName?: Localized<string>;
  readonly exif: ExifSummary | null;
  readonly params: readonly ParamItem[];
  readonly rating?: AssetRating;
  readonly pickFlag?: AssetPickFlag;
  readonly usage: AssetUsage;
}

export interface SeriesSummary {
  readonly id: string;
  readonly memberCount: number;
  readonly withdrawn?: true;
}

export interface LibraryPayload {
  readonly assets: readonly LibraryAsset[];
  readonly series: readonly SeriesSummary[];
}

export type LibraryKindQuery = 'image' | 'video';

export interface LibraryQuery {
  readonly kind?: LibraryKindQuery;
  readonly q?: string;
}

function fileNameOf(assetPath: string): string {
  return assetPath.split(/[\\/]/).pop() ?? assetPath;
}

export async function readLibrary(
  root: string | null,
  query: LibraryQuery,
): Promise<ContentResult<LibraryPayload>> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  // 容错读：坏内容文件只少一条引用/一件作品，聚合照常回。
  const layers = await loadLibraryLayers(root);
  if (!layers.ok) {
    return failureOf(layers.failure);
  }
  const kindPrefix = query.kind === undefined ? null : `${query.kind}/`;
  const needle = (query.q ?? '').trim().toLowerCase();
  // W-51：单遍构建资产反向引用索引（O(A + W × M) 替代原先 O(A × W × M)）。
  const usageByAssetId = buildAssetUsageMap(layers.layers.works);
  const assets = layers.layers.assets
    .filter((asset) => kindPrefix === null || asset.mime.startsWith(kindPrefix))
    .filter(
      (asset) =>
        needle.length === 0 ||
        asset.title.toLowerCase().includes(needle) ||
        Object.values(asset.titleLocalized ?? {}).some(
          (val) => typeof val === 'string' && val.toLowerCase().includes(needle),
        ) ||
        fileNameOf(asset.originalPath).toLowerCase().includes(needle),
    )
    .map((asset) => ({
      ...projectAssetView(asset),
      usage: usageByAssetId.get(asset.id) ?? EMPTY_ASSET_USAGE,
    }));
  const series: SeriesSummary[] = layers.layers.works
    .filter((work) => work.kind === 'series')
    .map((work) => ({
      id: work.id,
      memberCount: work.members.length,
      ...(work.withdrawn ? { withdrawn: true as const } : {}),
    }));
  return { ok: true, value: { assets, series } };
}

/**
 * —— POST /api/content/work：建单图作品或组照（studio-http.md §3）——
 *
 * 服务端生成 ULID 与 createdAt；`title` 取素材的文件名（导入时落在 `Asset.title`
 * 里的那份）或「未命名组照」；`text` 空、`customFields: []`；组照的 `sceneNotes`
 * 是 schema 必填字段，初始为空表。coverAssetId 缺省按 null 落盘（跟随首张，M04-R02）。
 */
export type CreateWorkInput =
  | { readonly kind: 'single'; readonly assetId: string }
  | {
      readonly kind: 'series';
      readonly members: readonly string[];
      readonly coverAssetId?: string | null;
    };

export type CreatedId = { readonly id: string };

const SERIES_UNTITLED_TITLE = '未命名组照';

export async function createWork(
  root: string | null,
  input: CreateWorkInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  return runSerialized(deps, async () => {
    let lockOptions: { waitSeconds: number; purpose?: 'block-project' };
    try {
      lockOptions = await pageWriteOptions(root);
    } catch (error) {
      return ioFailure(error);
    }
    const outcome = await withWriteLock(root, { appVersion: deps.appVersion }, lockOptions, () =>
      createWorkInsideLock(root, input, deps),
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

async function createWorkInsideLock(
  root: string,
  input: CreateWorkInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  // 版本门（W16 S7 P3 G01，ADR-0078 / D-227）：锁内读一次 project.json 并复用给地址分配（W-06）。
  let projectDocument: Awaited<ReturnType<typeof readProjectDocument>>;
  try {
    projectDocument = await readProjectDocument(root);
  } catch (error) {
    return ioFailure(error);
  }
  if (!projectDocument.ok || projectDocument.value.kind !== 'v2') {
    return preconditionFailure('invalid-state', PROJECT_FILE_NAME);
  }
  const project = projectDocument.value.value;

  if (input.kind === 'series' && input.members.length === 0) {
    return usageFailureOf('members', 'non-empty ULID[]', '[]');
  }
  const uniqueMembers = input.kind === 'series' ? [...new Set(input.members)] : [];

  let content: Awaited<ReturnType<typeof loadContentTolerant>>;
  try {
    content = await loadContentTolerant(root, { skipPages: true, includeAssetBytes: false });
  } catch (error) {
    return ioFailure(error);
  }
  const assets = content.value.assets;
  const knownAssets = new Set(assets.map((asset) => asset.id));

  // 被引用的 asset 不存在 → precondition（studio-http.md §3）：单图看 assetId，
  // 组照看 members 与 coverAssetId。
  const referencedIds =
    input.kind === 'single'
      ? [input.assetId]
      : [
          ...uniqueMembers,
          ...(input.coverAssetId === null || input.coverAssetId === undefined
            ? []
            : [input.coverAssetId]),
        ];
  if (referencedIds.some((assetId) => !knownAssets.has(assetId))) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'not-found', path: ASSETS_INDEX_REL },
    });
  }
  // W-07 / CHK-05：单图作品跨全部在册作品（含 withdrawn: true）强制素材唯一。
  if (input.kind === 'single') {
    const existingSingle = content.value.works.find(
      (work) => work.kind === 'single' && work.assetId === input.assetId,
    );
    if (existingSingle !== undefined) {
      return singleAssetConflictFailure(existingSingle.id, ASSETS_INDEX_REL);
    }
  }
  if (
    input.kind === 'series' &&
    input.coverAssetId !== undefined &&
    input.coverAssetId !== null &&
    !uniqueMembers.includes(input.coverAssetId)
  ) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'cover-not-in-members' },
    });
  }

  const workId = deps.newId();
  const base = {
    id: workId,
    text: {},
    customFields: [],
    createdAt: deps.now().toISOString(),
  };
  const work =
    input.kind === 'single'
      ? {
          ...base,
          kind: 'single' as const,
          // W-20：自动派生的素材标题按 20 字素截断（对齐 V-02 / I-03），防止新建即触发 CHK-04 阻断。
          title: truncateTitleGraphemes(
            assets.find((asset) => asset.id === input.assetId)?.title ?? '',
          ),
          assetId: input.assetId,
        }
      : {
          ...base,
          kind: 'series' as const,
          title: SERIES_UNTITLED_TITLE,
          members: uniqueMembers,
          coverAssetId: input.coverAssetId ?? null,
          sceneNotes: {},
        };
  const workFile = join(worksDirPath(root), `${workId}.md`);
  const relativePath = toPosix(relative(root, workFile));
  const parsed = WorkSchema.safeParse(work);
  if (!parsed.success) {
    return schemaFailure(relativePath, parsed.error);
  }

  // W-06：同锁为新建作品在全部声明语言分配无冲突地址，并在 project.json 写失败时回滚新作品文件。
  const nextAddresses = allocateWorkAddresses(project, [workId]);
  if (nextAddresses === null) {
    return preconditionFailure('invalid-state', PROJECT_FILE_NAME);
  }
  const parsedProject = ProjectV2Schema.safeParse({ ...project, addresses: nextAddresses });
  if (!parsedProject.success) {
    return schemaFailure(PROJECT_FILE_NAME, parsedProject.error);
  }

  try {
    await writeTextAtomic(workFile, writeFrontMatter(parsed.data, ''));
  } catch (error) {
    return ioFailure(error);
  }
  try {
    await writeProjectV2(root, parsedProject.data);
  } catch (error) {
    await unlinkWithRetry(workFile).catch(() => undefined);
    return ioFailure(error);
  }
  deps.onFilesWritten([relativePath, PROJECT_FILE_NAME]);
  deps.bumpRevision?.();
  return { ok: true, value: { id: workId } };
}

export interface UpdateWorkAddressInput {
  readonly locale: string;
  readonly address: string;
}

/**
 * —— POST /api/content/work/:id/address：按语言改作品地址（W-06 / studio-http.md §3）——
 *
 * 锁内仅修改 `project.addresses[locale][workId]`，作品文件不动。校验：
 * - 作品存在（not-found）；
 * - `locale` 属于 `project.site.locales`（usage）；
 * - 单段 slug（不得含 `/`）、符合 I-02（`checkAddressFormat` ≤60 字素）且首段非保留字（usage）；
 * - 同语言下跨全部页面与作品唯一（I-01 → `precondition / duplicate-address`）。
 */
export async function updateWorkAddress(
  root: string | null,
  rawId: string,
  input: UpdateWorkAddressInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  if (!ID_PATTERN.test(rawId)) {
    return idShapeFailure(rawId);
  }
  return runSerialized(deps, async () => {
    let lockOptions: { waitSeconds: number; purpose?: 'block-project' };
    try {
      lockOptions = await pageWriteOptions(root);
    } catch (error) {
      return ioFailure(error);
    }
    const outcome = await withWriteLock(root, { appVersion: deps.appVersion }, lockOptions, () =>
      updateWorkAddressInsideLock(root, rawId, input, deps),
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

async function updateWorkAddressInsideLock(
  root: string,
  rawId: string,
  input: UpdateWorkAddressInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  const sourceRelative = `${WORKS_REL_PREFIX}/${rawId}.md`;
  let projectDocument: Awaited<ReturnType<typeof readProjectDocument>>;
  try {
    projectDocument = await readProjectDocument(root);
  } catch (error) {
    return ioFailure(error);
  }
  if (!projectDocument.ok || projectDocument.value.kind !== 'v2') {
    return preconditionFailure('invalid-state', sourceRelative);
  }
  const project = projectDocument.value.value;

  const workFile = join(worksDirPath(root), `${rawId}.md`);
  if (!existsSync(workFile)) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'not-found', path: sourceRelative },
    });
  }

  if (!project.site.locales.includes(input.locale)) {
    return usageFailureOf(
      'locale',
      `site.locales 之一（${project.site.locales.join(' | ')}）`,
      input.locale,
    );
  }
  if (input.address.includes('/')) {
    return usageFailureOf('address', '单段地址（不含 /）', input.address);
  }
  if (!checkAddressFormat(input.address)) {
    return usageFailureOf(
      'address',
      'I-02 的地址格式（小写字母数字连字符分段、≤60 字素）',
      input.address,
    );
  }
  const firstSegment = (input.address.split('/')[0] ?? '').toLowerCase();
  const reservedLower = RESERVED_ADDRESSES.map((word) => word.toLowerCase());
  if (reservedLower.includes(firstSegment)) {
    return usageFailureOf('address', '非保留字（RESERVED_ADDRESSES，ADR-0010）', input.address);
  }

  const table = project.addresses[input.locale] ?? {};
  for (const [entityId, existing] of Object.entries(table)) {
    if (entityId !== rawId && existing === input.address) {
      return failureOf({
        errorKind: 'precondition',
        precondition: { reason: 'duplicate-address', path: PROJECT_FILE_NAME },
      });
    }
  }

  const addresses = {
    ...project.addresses,
    [input.locale]: { ...table, [rawId]: input.address },
  };
  const parsedProject = ProjectV2Schema.safeParse({ ...project, addresses });
  if (!parsedProject.success) {
    return schemaFailure(PROJECT_FILE_NAME, parsedProject.error);
  }
  try {
    await writeProjectV2(root, parsedProject.data);
  } catch (error) {
    return ioFailure(error);
  }
  deps.onFilesWritten([PROJECT_FILE_NAME]);
  deps.bumpRevision?.();
  return { ok: true, value: { id: rawId } };
}

export interface AssignTopicInput {
  readonly collectionId: string;
  readonly mode: 'single' | 'series' | 'works';
  readonly ids: readonly string[];
}

export async function assignTopic(
  root: string | null,
  input: AssignTopicInput,
  deps: ImportDeps,
): Promise<ContentResult<{ workIds: string[] }>> {
  if (root === null) return preconditionFailure('not-a-project');
  if (!ID_PATTERN.test(input.collectionId)) return idShapeFailure(input.collectionId);
  const uniqueIds = [...new Set(input.ids)];
  if (uniqueIds.length === 0) return usageFailureOf('ids', 'non-empty ULID[]', '[]');
  for (const id of uniqueIds) {
    if (!ID_PATTERN.test(id)) return idShapeFailure(id);
  }
  return runSerialized(deps, async () => {
    let lockOptions: { waitSeconds: number; purpose?: 'block-project' };
    try {
      lockOptions = await pageWriteOptions(root);
    } catch (error) {
      return ioFailure(error);
    }
    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      lockOptions,
      async (): Promise<ContentResult<{ workIds: string[] }>> => {
        let document: Awaited<ReturnType<typeof readProjectDocument>>;
        let content: Awaited<ReturnType<typeof loadContentTolerant>>;
        try {
          document = await readProjectDocument(root);
          if (!document.ok || document.value.kind !== 'v2') {
            return preconditionFailure('invalid-state');
          }
          content = await loadContentTolerant(root, {
            skipPages: true,
            includeAssetBytes: false,
          });
        } catch (error) {
          return ioFailure(error);
        }
        const project = document.value.value;
        const criticalIssue = content.issues.find(
          (issue) =>
            issue.sourceFile === COLLECTIONS_INDEX_REL ||
            (input.mode !== 'works' && issue.sourceFile === ASSETS_INDEX_REL),
        );
        if (criticalIssue !== undefined) {
          return failureOf({ errorKind: 'schema', issues: [criticalIssue] });
        }
        const { assets, works, collections } = content.value;
        const collection = collections.find((entry) => entry.id === input.collectionId);
        if (collection === undefined || collection.withdrawn) {
          return failureOf({
            errorKind: 'precondition',
            precondition: { reason: 'not-found', path: COLLECTIONS_INDEX_REL },
          });
        }
        const images = new Map(
          assets
            .filter((asset) => asset.mime.startsWith('image/'))
            .map((asset) => [asset.id, asset]),
        );
        const active = works.filter((work) => !work.withdrawn);
        // W-18：mode='works' 校验 active 而非全量 works，严格拒绝已撤下作品（studio-http.md:55）。
        if (
          input.mode === 'works' &&
          uniqueIds.some((id) => !active.some((work) => work.id === id))
        ) {
          return failureOf({
            errorKind: 'precondition',
            precondition: { reason: 'not-found', path: 'content/works' },
          });
        }
        if (input.mode !== 'works' && uniqueIds.some((id) => !images.has(id))) {
          return failureOf({
            errorKind: 'precondition',
            precondition: { reason: 'not-found', path: ASSETS_INDEX_REL },
          });
        }

        const additions: Work[] = [];
        let schemaErr: StudioFailure | null = null;
        const remember = (fields: object): string | null => {
          const id = deps.newId();
          const parsed = WorkSchema.safeParse({
            id,
            text: {},
            customFields: [],
            createdAt: deps.now().toISOString(),
            ...fields,
          });
          if (!parsed.success) {
            schemaErr = schemaFailure(`${WORKS_REL_PREFIX}/${id}.md`, parsed.error);
            return null;
          }
          additions.push(parsed.data);
          return id;
        };

        let workIds: string[];
        if (input.mode === 'works') {
          workIds = uniqueIds;
        } else if (input.mode === 'series') {
          const existing = active.find(
            (work) =>
              work.kind === 'series' &&
              work.members.length === uniqueIds.length &&
              work.members.every((id, index) => id === uniqueIds[index]),
          );
          if (existing !== undefined) {
            workIds = [existing.id];
          } else {
            const created = remember({
              kind: 'series',
              title: SERIES_UNTITLED_TITLE,
              members: uniqueIds,
              coverAssetId: null,
              sceneNotes: {},
            });
            if (created === null) {
              return schemaErr ?? preconditionFailure('invalid-state');
            }
            workIds = [created];
          }
        } else {
          // W-07：跨全部在册单图作品检查唯一性——若资产已归属于已撤下单图，拒绝再建第二个单图！
          workIds = [];
          for (const assetId of uniqueIds) {
            const activeSingle = active.find(
              (work) => work.kind === 'single' && work.assetId === assetId,
            );
            if (activeSingle !== undefined) {
              workIds.push(activeSingle.id);
              continue;
            }
            const withdrawnSingle = works.find(
              (work) => work.kind === 'single' && work.assetId === assetId && work.withdrawn,
            );
            if (withdrawnSingle !== undefined) {
              return singleAssetConflictFailure(withdrawnSingle.id, ASSETS_INDEX_REL);
            }
            const created = remember({
              kind: 'single',
              assetId,
              // W-20：截断自动派生的资产标题至 ≤20 字素。
              title: truncateTitleGraphemes(images.get(assetId)?.title ?? ''),
            });
            if (created === null) {
              return schemaErr ?? preconditionFailure('invalid-state');
            }
            workIds.push(created);
          }
        }

        let collectionOriginal: string;
        let rawCollections: Record<string, unknown>[];
        try {
          collectionOriginal = await readFile(collectionsFilePath(root), 'utf8');
          const parsedCollections: unknown = JSON.parse(collectionOriginal.replace(/^\uFEFF/u, ''));
          if (!Array.isArray(parsedCollections)) {
            return schemaFailure(COLLECTIONS_INDEX_REL, {
              issues: [{ code: 'schema.invalid', path: [] }],
            });
          }
          rawCollections = parsedCollections as Record<string, unknown>[];
        } catch (error) {
          if (error instanceof SyntaxError) {
            return schemaFailure(COLLECTIONS_INDEX_REL, {
              issues: [{ code: 'schema.invalid', path: [] }],
            });
          }
          return ioFailure(error);
        }

        const memberIds = [...new Set([...collection.workIds, ...workIds])];
        const nextCollections = rawCollections.map((entry) =>
          entry['id'] === collection.id ? { ...entry, workIds: memberIds } : entry,
        );
        // W-06：基名优先分配地址（`work-<id>` 空闲时优先，冲突才加 `-2`、`-3`……）。
        const nextAddresses = allocateWorkAddresses(project, workIds);
        if (nextAddresses === null) {
          return preconditionFailure('invalid-state', PROJECT_FILE_NAME);
        }

        const changes = [
          ...additions.map((work) => ({
            path: join(worksDirPath(root), `${work.id}.md`),
            next: writeFrontMatter(work, ''),
            before: null,
          })),
          {
            path: join(root, PROJECT_FILE_NAME),
            next: canonicalJson({
              ...(document.value.rawDocument as Record<string, unknown>),
              addresses: nextAddresses,
            }),
            before: document.value.rawText,
          },
          {
            path: collectionsFilePath(root),
            next: canonicalJson(nextCollections),
            before: collectionOriginal,
          },
        ];
        const written: typeof changes = [];
        try {
          for (const change of changes) {
            if (change.next === change.before) continue;
            const current = await readFile(change.path, 'utf8').catch((error: unknown) => {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
              throw error;
            });
            if (current !== change.before) throw new Error('站点文件在归类期间被其他程序修改');
            await writeTextAtomic(change.path, change.next);
            written.push(change);
          }
        } catch (error) {
          const recoveryErrors: unknown[] = [];
          for (const change of [...written].reverse()) {
            try {
              if ((await readFile(change.path, 'utf8')) !== change.next)
                throw new Error(change.path, { cause: error });
              if (change.before === null) await unlinkWithRetry(change.path);
              else await writeTextAtomic(change.path, change.before);
            } catch (recoveryError) {
              recoveryErrors.push(recoveryError);
            }
          }
          if (recoveryErrors.length > 0)
            return ioFailure(
              new Error('归类失败，部分文件需要核对', {
                cause: new AggregateError([error, ...recoveryErrors]),
              }),
            );
          return ioFailure(error);
        }
        deps.onFilesWritten(written.map((change) => toPosix(relative(root, change.path))));
        deps.bumpRevision?.();
        return { ok: true, value: { workIds } };
      },
    );
    return outcome.ok ? outcome.value : failureOf(outcome.failure);
  });
}

export interface DeleteContentHooks {
  readonly onCommitted?: (commitId: string | null) => void;
}

/**
 * —— POST /api/content/work/:id/delete：移入回收区，不是销毁 ——
 *
 * 走 project-io 的 `moveWorkToTrash`（与 CLI 同一条写路径，ADR-0041 §2.3）。
 */
export async function deleteWork(
  root: string | null,
  rawId: string,
  deps: ImportDeps,
  hooks?: DeleteContentHooks,
): Promise<ContentResult<DeletedEntityPayload> | BlockedDeleteFailure> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  if (!ID_PATTERN.test(rawId)) {
    return idShapeFailure(rawId);
  }
  return runSerialized(deps, async () => {
    try {
      const outcome = await withWriteLock(
        root,
        { appVersion: deps.appVersion },
        await pageWriteOptions(root),
        () => deleteWorkInsideLock(root, rawId, deps, hooks),
      );
      return outcome.ok ? outcome.value : failureOf(outcome.failure);
    } catch (error) {
      return ioFailure(error);
    }
  });
}

/**
 * 回收区失败 → studio-http.md 信封：删除被拦复用既有 precondition 形状（被页面引用
 * 回 `paths`、有子合集回 `children`——失败载荷里的引用清单就是牵连清单），不新增
 * 诊断 code（ADR-0041 §2.3 影响下游；红线 4）。
 */
function trashFailureToEnvelope(
  outcome: Extract<TrashOutcome, { ok: false }>,
): BlockedDeleteFailure | StudioFailure {
  if (outcome.reason === 'referenced-by-page') {
    return {
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'referenced', path: outcome.path },
      paths: (outcome.references?.pageIds ?? []).map(
        (pageId) => `${PAGES_REL_PREFIX}/${pageId}.md`,
      ),
    };
  }
  if (outcome.reason === 'has-children') {
    return {
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'has-children', path: outcome.path },
      children: [...(outcome.references?.childCollectionIds ?? [])],
    };
  }
  if (outcome.reason === 'not-found') {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'not-found', path: outcome.path },
    });
  }
  // unreadable：盘上的东西读不了或写不动（索引损坏、rename 失败等），按 env 报。
  return failureOf({
    errorKind: 'env',
    params: { reason: 'io-error', stderrTail: outcome.detail ?? `unreadable: ${outcome.path}` },
  });
}

/** 删除成功载荷：id + 回收区落点 + 一并解除的引用（ADR-0041 §2.3）。 */
function trashedValue(record: TrashRecord): DeletedEntityPayload {
  return { id: record.id, trashPath: record.trashPath, detached: record.detached };
}

/**
 * 本次删除动过的盘面（监听抑制用）：原位置（文件没了）、回收区（文件进了）与
 * Git 面上的连带改动（`.gitignore` / `collections.json` / `project.json`）。
 */
function suppressPathsOf(record: TrashRecord): readonly string[] {
  return [...record.changedPaths, record.originalPath, record.trashPath];
}

async function deleteWorkInsideLock(
  root: string,
  rawId: string,
  deps: ImportDeps,
  hooks?: DeleteContentHooks,
): Promise<ContentResult<DeletedEntityPayload> | BlockedDeleteFailure> {
  // 版本门（W16 S7 P3 G01，ADR-0078 / D-227）：v1 项目下删除一律拒写，path 用目标作品相对路径。
  const gate = await contentWriteVersionGate(root, `${WORKS_REL_PREFIX}/${rawId}.md`);
  if (gate !== null) {
    return gate;
  }
  let snapshots: DeleteSnapshot[] = [];
  if (existsSync(join(root, '.git'))) {
    try {
      snapshots = await Promise.all([
        readDeleteSnapshot(join(root, GITIGNORE_FILE_NAME)),
        readDeleteSnapshot(collectionsFilePath(root)),
        readDeleteSnapshot(trashManifestPath(root)),
      ]);
    } catch (error) {
      return ioFailure(error);
    }
  }
  let outcome: TrashOutcome;
  try {
    outcome = await moveWorkToTrash(root, { id: rawId, deletedAt: deps.now().toISOString() });
  } catch (error) {
    // `.trash/manifest.json` 损坏时写路径抛出：没有清单就没有取回依据，按 env 报，不伪造成功。
    return ioFailure(error);
  }
  if (!outcome.ok) {
    return trashFailureToEnvelope(outcome);
  }
  deps.onFilesWritten(suppressPathsOf(outcome.record));
  try {
    const commitId = await commitContentDeleteHistory(
      root,
      outcome.record.changedPaths,
      'work trash',
      outcome.record.title.trim() === '' ? rawId : outcome.record.title.trim(),
    );
    hooks?.onCommitted?.(commitId);
  } catch (error) {
    if (!(error instanceof GitIsolatedCommitError && error.headUpdated)) {
      const rollbackErrors = await rollbackDeleteSnapshots(
        root,
        outcome.record.trashPath,
        outcome.record.originalPath,
        snapshots,
      );
      if (rollbackErrors.length > 0) {
        return ioFailure(
          new Error(`${describe(error)} (rollback errors: ${rollbackErrors.join('; ')})`),
        );
      }
    }
    return ioFailure(error);
  }
  return { ok: true, value: trashedValue(outcome.record) };
}

/**
 * —— POST /api/content/collection：建合集（studio-http.md §3）——
 *
 * 服务端生成 ULID；`order` 取同级（同 parentId，含根级）最大值 +1，空同级为 0；
 * `workIds: []`。parentId 给了但不存在 → precondition。
 */
export interface CreateCollectionInput {
  readonly name: string;
  readonly parentId?: string | null;
}

export async function createCollection(
  root: string | null,
  input: CreateCollectionInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  return runSerialized(deps, async () => {
    let lockOptions: { waitSeconds: number; purpose?: 'block-project' };
    try {
      lockOptions = await pageWriteOptions(root);
    } catch (error) {
      return ioFailure(error);
    }
    const outcome = await withWriteLock(root, { appVersion: deps.appVersion }, lockOptions, () =>
      createCollectionInsideLock(root, input, deps),
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

async function createCollectionInsideLock(
  root: string,
  input: CreateCollectionInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  // 版本门（W16 S7 P3 G01，ADR-0078 / D-227）：v1 项目下创建一律拒写，path 用合集索引相对路径。
  const gate = await contentWriteVersionGate(root, COLLECTIONS_INDEX_REL);
  if (gate !== null) {
    return gate;
  }
  // W-20：合集名称 trim 后必须为 1–20 个字素（I-03）。
  const trimmedName = input.name.trim();
  const nameLength = graphemeCount(trimmedName);
  if (nameLength === 0 || nameLength > TITLE_MAX_GRAPHEMES) {
    return usageFailureOf('name', 'trim 后 1–20 个字素（I-03）', `${nameLength} 个字素`);
  }
  let content: Awaited<ReturnType<typeof loadContentTolerant>>;
  try {
    content = await loadContentTolerant(root, { skipPages: true, includeAssetBytes: false });
  } catch (error) {
    return ioFailure(error);
  }
  const collectionsIssue = content.issues.find(
    (issue) => issue.sourceFile === COLLECTIONS_INDEX_REL,
  );
  if (collectionsIssue !== undefined) {
    return failureOf({ errorKind: 'schema', issues: [collectionsIssue] });
  }
  const collections = [...content.value.collections];
  const parentId = input.parentId ?? null;
  if (parentId !== null) {
    const parent = collections.find((collection) => collection.id === parentId);
    if (parent === undefined) {
      return failureOf({
        errorKind: 'precondition',
        precondition: { reason: 'not-found', path: COLLECTIONS_INDEX_REL },
      });
    }
    // W-18：禁止在已撤下的父合集下创建子合集。
    if (parent.withdrawn) {
      return failureOf({
        errorKind: 'precondition',
        precondition: { reason: 'invalid-parent', path: COLLECTIONS_INDEX_REL },
      });
    }
  }
  const siblingOrders = collections
    .filter((collection) => collection.parentId === parentId)
    .map((collection) => collection.order);
  const order = siblingOrders.length === 0 ? 0 : Math.max(...siblingOrders) + 1;

  const collectionId = deps.newId();
  const parsed = CollectionSchema.safeParse({
    id: collectionId,
    parentId,
    name: trimmedName,
    order,
    workIds: [],
  });
  if (!parsed.success) {
    return schemaFailure(COLLECTIONS_INDEX_REL, parsed.error);
  }
  collections.push(parsed.data);
  const file = collectionsFilePath(root);
  try {
    await writeTextAtomic(file, canonicalJson(collections));
  } catch (error) {
    return ioFailure(error);
  }
  deps.onFilesWritten([toPosix(relative(root, file))]);
  deps.bumpRevision?.();
  return { ok: true, value: { id: collectionId } };
}

/**
 * —— POST /api/content/collection/:id/delete：移入回收区 ——
 */
export async function deleteCollection(
  root: string | null,
  rawId: string,
  deps: ImportDeps,
  hooks?: DeleteContentHooks,
): Promise<ContentResult<DeletedEntityPayload> | BlockedDeleteFailure> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  if (!ID_PATTERN.test(rawId)) {
    return idShapeFailure(rawId);
  }
  return runSerialized(deps, async () => {
    try {
      const outcome = await withWriteLock(
        root,
        { appVersion: deps.appVersion },
        await pageWriteOptions(root),
        () => deleteCollectionInsideLock(root, rawId, deps, hooks),
      );
      return outcome.ok ? outcome.value : failureOf(outcome.failure);
    } catch (error) {
      return ioFailure(error);
    }
  });
}

async function deleteCollectionInsideLock(
  root: string,
  rawId: string,
  deps: ImportDeps,
  hooks?: DeleteContentHooks,
): Promise<ContentResult<DeletedEntityPayload> | BlockedDeleteFailure> {
  // 版本门（W16 S7 P3 G01，ADR-0078 / D-227）：v1 项目下删除一律拒写，path 用合集索引相对路径。
  const gate = await contentWriteVersionGate(root, COLLECTIONS_INDEX_REL);
  if (gate !== null) {
    return gate;
  }
  let snapshots: DeleteSnapshot[] = [];
  if (existsSync(join(root, '.git'))) {
    try {
      snapshots = await Promise.all([
        readDeleteSnapshot(join(root, GITIGNORE_FILE_NAME)),
        readDeleteSnapshot(collectionsFilePath(root)),
        readDeleteSnapshot(trashManifestPath(root)),
      ]);
    } catch (error) {
      return ioFailure(error);
    }
  }
  let outcome: TrashOutcome;
  try {
    outcome = await moveCollectionToTrash(root, { id: rawId, deletedAt: deps.now().toISOString() });
  } catch (error) {
    // `.trash/manifest.json` 损坏时写路径抛出：没有清单就没有取回依据，按 env 报，不伪造成功。
    return ioFailure(error);
  }
  if (!outcome.ok) {
    return trashFailureToEnvelope(outcome);
  }
  deps.onFilesWritten(suppressPathsOf(outcome.record));
  try {
    const commitId = await commitContentDeleteHistory(
      root,
      outcome.record.changedPaths,
      'collection trash',
      outcome.record.title.trim() === '' ? rawId : outcome.record.title.trim(),
    );
    hooks?.onCommitted?.(commitId);
  } catch (error) {
    if (!(error instanceof GitIsolatedCommitError && error.headUpdated)) {
      const rollbackErrors = await rollbackDeleteSnapshots(
        root,
        outcome.record.trashPath,
        null,
        snapshots,
      );
      if (rollbackErrors.length > 0) {
        return ioFailure(
          new Error(`${describe(error)} (rollback errors: ${rollbackErrors.join('; ')})`),
        );
      }
    }
    return ioFailure(error);
  }
  return { ok: true, value: trashedValue(outcome.record) };
}

/**
 * —— POST /api/content/page：建页面（studio-http.md §3，ADR-0056 / D-195）——
 *
 * 服务端生成 ULID（`Page` 无 `createdAt` 字段，data-model §6.2 不增字段）；
 * `withdrawn: false`、`modules: []`、`intro` 源语言空串（不代写会印在站上的句子，
 * M09-R02）；地址只写源语言；`order` 省略 = 同级（同 `parentId`）最大值 +1。
 * 首页不是可新建的类型（路由层 `usage`）；`detail-preset` 至多一个（I-09）。
 */
export interface CreatePageInput {
  readonly kind: 'about' | 'gallery' | 'custom' | 'detail-preset';
  readonly title: string;
  readonly address: string;
  readonly parentId?: string | null;
  readonly order?: number;
  readonly inNavigation?: boolean;
}

export async function createPage(
  root: string | null,
  input: CreatePageInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  return runSerialized(deps, async () => {
    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      await pageWriteOptions(root),
      () => createPageInsideLock(root, input, deps),
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

async function createPageInsideLock(
  root: string,
  input: CreatePageInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  // 版本门（W16 S7 P3 G01，ADR-0078 / D-227）：v1 项目下建页一律拒写，path 用
  // project.json（此刻尚未生成 id）。先于标题/地址校验与一切落盘。
  const gate = await contentWriteVersionGate(root, PROJECT_FILE_NAME);
  if (gate !== null) {
    return gate;
  }
  const layers = await loadPageLayers(root);
  if (!layers.ok) {
    return failureOf(layers.failure);
  }
  const project = layers.layers.project;
  const pages = layers.layers.pages;
  const sourceLocale = project.site.sourceLocale;

  // —— 拒绝面（ADR-0056 §2.2-1）：标题按 trim 后校验与存储（I-03 字素上限）——
  const title = input.title.trim();
  const titleLength = graphemeCount(title);
  if (titleLength === 0 || titleLength > 20) {
    return usageFailureOf('title', 'trim 后 1–20 个字素（I-03）', `${titleLength} 个字素`);
  }
  // 地址格式与保留字复用 core-schema 的唯一权威（ADR-0010），不另写正则；
  // 根页禁止包含 /，保留字按首段比对（createPage 禁止 home，不豁免 index）。
  const parentId = input.parentId ?? null;
  if (parentId === null && input.address.includes('/')) {
    return usageFailureOf('address', '根页地址不含 /（I-02）', input.address);
  }
  if (!checkAddressFormat(input.address)) {
    return usageFailureOf(
      'address',
      'I-02 的地址格式（小写字母数字连字符分段、≤60 字素）',
      input.address,
    );
  }
  const reservedLower = RESERVED_ADDRESSES.map((word) => word.toLowerCase());
  const firstSegment = (input.address.split('/')[0] ?? '').toLowerCase();
  if (reservedLower.includes(firstSegment)) {
    return usageFailureOf('address', '非保留字（RESERVED_ADDRESSES，ADR-0010）', input.address);
  }
  const localeAddresses = project.addresses[sourceLocale] ?? {};
  if (Object.values(localeAddresses).includes(input.address)) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'duplicate-address', path: PROJECT_FILE_NAME },
    });
  }
  if (parentId !== null) {
    const parent = pages.find((page) => page.id === parentId);
    if (
      parent === undefined ||
      parent.withdrawn ||
      parent.kind === 'home' ||
      parent.kind === 'detail-preset'
    ) {
      return failureOf({
        errorKind: 'precondition',
        precondition: { reason: 'invalid-parent', path: `${PAGES_REL_PREFIX}/${parentId}.md` },
      });
    }
    // I-07：带父页时地址以「父页同语言地址 + /」开头；父页在该语言无地址则无从校验。
    const parentAddress = localeAddresses[parent.id];
    if (parentAddress !== undefined && !input.address.startsWith(`${parentAddress}/`)) {
      return usageFailureOf('address', `以父页地址 ${parentAddress}/ 开头（I-07）`, input.address);
    }
  }
  if (input.kind === 'detail-preset') {
    const existing = pages.find((page) => page.kind === 'detail-preset');
    if (existing !== undefined) {
      return failureOf({
        errorKind: 'precondition',
        precondition: {
          reason: 'detail-preset-exists',
          path: `${PAGES_REL_PREFIX}/${existing.id}.md`,
        },
      });
    }
  }

  // —— order：省略 = 同级最大 +1；显式给值则同级 ≥ 该值者顺延 +1（ADR-0056）——
  const siblings = pages.filter((page) => page.parentId === parentId);
  let order: number;
  let toBump: readonly { readonly id: string; readonly order: number }[] = [];
  if (input.order === undefined) {
    order = siblings.length === 0 ? 0 : Math.max(...siblings.map((page) => page.order)) + 1;
  } else {
    if (!Number.isInteger(input.order) || input.order < 0) {
      return usageFailureOf('order', '非负整数', String(input.order));
    }
    order = input.order;
    toBump = siblings.filter((page) => page.order >= order);
  }

  const id = deps.newId();
  const inNavigation = input.inNavigation === true;
  const parsedPage = (project.schemaVersion === 2 ? PageV2Schema : PageSchema).safeParse({
    id,
    kind: input.kind,
    parentId,
    title,
    intro: { [sourceLocale]: '' },
    ...(project.schemaVersion === 2
      ? {
          layout: {
            mode: 'blocks',
            blocks: [],
            chrome: { navigation: 'neutral', footer: 'neutral' },
          },
        }
      : { modules: [] }),
    inNavigation,
    order,
    withdrawn: false,
  });
  if (!parsedPage.success) {
    return schemaFailure(`${PAGES_REL_PREFIX}/${id}.md`, parsedPage.error);
  }
  // project.json：地址只写源语言；请求带 inNavigation: true 时同锁追加导航条目
  // （order 取末尾）——ADR-0057 §2.2 的「导航写入同步 frontmatter」在创建侧的落点。
  const addresses = {
    ...project.addresses,
    [sourceLocale]: { ...localeAddresses, [id]: input.address },
  };
  const navigation = inNavigation
    ? [
        ...project.navigation,
        {
          pageId: id,
          label: { [sourceLocale]: title },
          order:
            project.navigation.length === 0
              ? 0
              : Math.max(...project.navigation.map((entry) => entry.order)) + 1,
        },
      ]
    : project.navigation;
  const parsedProject = projectSchema(project).safeParse({ ...project, addresses, navigation });
  if (!parsedProject.success) {
    return schemaFailure(PROJECT_FILE_NAME, parsedProject.error);
  }

  const newPagePath = join(pagesDirPath(root), `${id}.md`);
  const affectedPaths = [
    ...toBump.map((page) => join(pagesDirPath(root), `${page.id}.md`)),
    newPagePath,
    projectFilePath(root),
  ];
  try {
    await withPageFileRollback(affectedPaths, async () => {
      await bumpPageOrders(root, toBump);
      await writeTextAtomic(newPagePath, writeFrontMatter(parsedPage.data, ''));
      await writeProjectDocument(root, parsedProject.data);
    });
  } catch (error) {
    return ioFailure(error);
  }
  deps.onFilesWritten([
    ...toBump.map((page) => `${PAGES_REL_PREFIX}/${page.id}.md`),
    `${PAGES_REL_PREFIX}/${id}.md`,
    PROJECT_FILE_NAME,
  ]);
  return { ok: true, value: { id } };
}

/**
 * —— POST /api/content/page/:id/duplicate：复制页面（studio-http.md §3，ADR-0056 / D-195）——
 *
 * 复制源页当前盘面：标题 / `intro` / `modules` / 正文原样深拷贝，**不修改任何用户
 * 文字**；`withdrawn: false`、`inNavigation: false`（不复制导航）；`parentId` 同
 * 原页；`order` 紧随原页（同级 order 大于原页者顺延 +1）。地址对每个「该语言有
 * 源页地址」的语言在最后一段追加 `-2`、`-3`……直到不冲突，自增结果超 I-02 的
 * 60 字素上限给 `precondition` / `invalid-state`（不静默截断）。首页与
 * `detail-preset` 拒绝复制（首页唯一；详情预设至多一个，I-09）。
 */
export async function duplicatePage(
  root: string | null,
  rawId: string,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  if (!ID_PATTERN.test(rawId)) {
    return idShapeFailure(rawId);
  }
  return runSerialized(deps, async () => {
    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      await pageWriteOptions(root),
      () => duplicatePageInsideLock(root, rawId, deps),
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

async function duplicatePageInsideLock(
  root: string,
  rawId: string,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  // 版本门（W16 S7 P3 G01，ADR-0078 / D-227）：v1 项目下复制页一律拒写，v1 内
  // 既有 v2 页同样不绕过（门先于 legacy/v2 分派与一切落盘）。
  const gate = await contentWriteVersionGate(root, `${PAGES_REL_PREFIX}/${rawId}.md`);
  if (gate !== null) {
    return gate;
  }
  const layers = await loadPageLayers(root);
  if (!layers.ok) {
    return failureOf(layers.failure);
  }
  const project = layers.layers.project;
  const pages = layers.layers.pages;
  const sourceRelative = `${PAGES_REL_PREFIX}/${rawId}.md`;
  const source = pages.find((page) => page.id === rawId);
  if (source !== undefined && 'layout' in source) {
    const document = await readPageDocument(root, rawId);
    return duplicateV2PageInsideLock(root, project, source, document.body, deps);
  }
  if (source === undefined) {
    try {
      const document = await readPageDocument(root, rawId);
      if (document.kind === 'v2') {
        return duplicateV2PageInsideLock(root, project, document.value, document.body, deps);
      }
    } catch {
      // A page rejected by the tolerant layer remains unavailable to this write path.
    }
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'not-found', path: sourceRelative },
    });
  }
  if (source.kind === 'home') {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: sourceRelative },
    });
  }
  if (source.kind === 'detail-preset') {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'detail-preset-exists', path: sourceRelative },
    });
  }

  // 地址逐语言自增：只动「存在源页地址」的语言，其余语言保持无地址。
  const id = deps.newId();
  const addresses: Record<string, Record<string, string>> = { ...project.addresses };
  for (const [locale, table] of Object.entries(project.addresses)) {
    const base = table[rawId];
    if (base === undefined) {
      continue;
    }
    const candidate = nextFreeAddress(base, new Set(Object.values(table)));
    if (candidate === null) {
      return failureOf({
        errorKind: 'precondition',
        precondition: { reason: 'invalid-state', path: sourceRelative },
      });
    }
    addresses[locale] = { ...table, [id]: candidate };
  }

  // 正文也是「当前盘面」的一部分：从源页文件读出原样带走（frontmatter 之外唯一
  // 的用户内容；ADR-0058 只让正文退出界面，不删数据）。
  let body: string;
  try {
    body = readFrontMatterBody(await readFile(join(pagesDirPath(root), `${rawId}.md`), 'utf8'));
  } catch (error) {
    return ioFailure(error);
  }
  const parsedPage = PageSchema.safeParse({
    id,
    kind: source.kind,
    parentId: source.parentId,
    title: source.title,
    ...(source.titleLocalized === undefined
      ? {}
      : { titleLocalized: structuredClone(source.titleLocalized) }),
    intro: structuredClone(source.intro),
    modules: structuredClone(source.modules),
    inNavigation: false,
    order: source.order + 1,
    withdrawn: false,
  });
  if (!parsedPage.success) {
    return schemaFailure(`${PAGES_REL_PREFIX}/${id}.md`, parsedPage.error);
  }
  const parsedProject = projectSchema(project).safeParse({ ...project, addresses });
  if (!parsedProject.success) {
    return schemaFailure(PROJECT_FILE_NAME, parsedProject.error);
  }

  const toBump = pages
    .filter((page) => page.parentId === source.parentId && page.order > source.order)
    .map((page) => ({ id: page.id, order: page.order }));
  const newPagePath = join(pagesDirPath(root), `${id}.md`);
  const affectedPaths = [
    ...toBump.map((page) => join(pagesDirPath(root), `${page.id}.md`)),
    newPagePath,
    projectFilePath(root),
  ];
  try {
    await withPageFileRollback(affectedPaths, async () => {
      await bumpPageOrders(root, toBump);
      await writeTextAtomic(newPagePath, writeFrontMatter(parsedPage.data, body));
      await writeProjectDocument(root, parsedProject.data);
    });
  } catch (error) {
    return ioFailure(error);
  }
  deps.onFilesWritten([
    ...toBump.map((page) => `${PAGES_REL_PREFIX}/${page.id}.md`),
    `${PAGES_REL_PREFIX}/${id}.md`,
    PROJECT_FILE_NAME,
  ]);
  return { ok: true, value: { id } };
}

async function duplicateV2PageInsideLock(
  root: string,
  project: Project | ProjectV2,
  source: PageV2,
  body: string,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId>> {
  const sourceRelative = `${PAGES_REL_PREFIX}/${source.id}.md`;
  if (source.kind === 'home') {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: sourceRelative },
    });
  }
  if (source.kind === 'detail-preset') {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'detail-preset-exists', path: sourceRelative },
    });
  }

  const id = deps.newId();
  const addresses: Record<string, Record<string, string>> = { ...project.addresses };
  for (const [locale, table] of Object.entries(project.addresses)) {
    const base = table[source.id];
    if (base === undefined) continue;
    const candidate = nextFreeAddress(base, new Set(Object.values(table)));
    if (candidate === null) {
      return failureOf({
        errorKind: 'precondition',
        precondition: { reason: 'invalid-state', path: sourceRelative },
      });
    }
    addresses[locale] = { ...table, [id]: candidate };
  }

  const tolerantPages = await readPageDocumentsTolerant(root);
  const pageDocuments = tolerantPages.pages;
  const instanceIds = new Map(
    source.layout.blocks.map((block) => [block.instanceId, deps.newId()] as const),
  );
  const blocks = source.layout.blocks.map((block) => {
    const bindings: Record<string, Binding> | undefined =
      block.source === 'system'
        ? undefined
        : Object.fromEntries(
            Object.entries(block.bindings).map(([slot, binding]): [string, Binding] => {
              if (binding.type !== 'links') return [slot, binding];
              return [
                slot,
                {
                  ...binding,
                  entries: binding.entries.map((entry) => {
                    const target = entry.target;
                    if (target.type !== 'block-anchor' || target.pageId !== source.id) {
                      return entry;
                    }
                    const instanceId = instanceIds.get(target.instanceId);
                    return instanceId === undefined
                      ? entry
                      : {
                          ...entry,
                          target: { ...target, pageId: id, instanceId },
                        };
                  }),
                },
              ];
            }),
          );
    const blockLink =
      block.source !== 'system' &&
      block.blockLink !== undefined &&
      block.blockLink.type === 'block-anchor' &&
      block.blockLink.pageId === source.id
        ? (() => {
            const mappedInstanceId = instanceIds.get(block.blockLink.instanceId);
            return mappedInstanceId === undefined
              ? block.blockLink
              : { ...block.blockLink, pageId: id, instanceId: mappedInstanceId };
          })()
        : block.source !== 'system'
          ? block.blockLink
          : undefined;
    return {
      ...block,
      instanceId: instanceIds.get(block.instanceId) ?? block.instanceId,
      ...(bindings === undefined ? {} : { bindings }),
      ...(blockLink === undefined ? {} : { blockLink }),
    };
  });
  const parsedPage = PageV2Schema.safeParse({
    ...structuredClone(source),
    id,
    inNavigation: false,
    order: source.order + 1,
    withdrawn: false,
    layout: { ...source.layout, blocks },
  });
  if (!parsedPage.success) {
    return schemaFailure(`${PAGES_REL_PREFIX}/${id}.md`, parsedPage.error);
  }
  const parsedProject = projectSchema(project).safeParse({ ...project, addresses });
  if (!parsedProject.success) {
    return schemaFailure(PROJECT_FILE_NAME, parsedProject.error);
  }

  const toBump = pageDocuments
    .map((document) => document.value)
    .filter((page) => page.parentId === source.parentId && page.order > source.order)
    .map((page) => ({ id: page.id, order: page.order }));
  const newPagePath = join(pagesDirPath(root), `${id}.md`);
  const affectedPaths = [
    ...toBump.map((page) => join(pagesDirPath(root), `${page.id}.md`)),
    newPagePath,
    projectFilePath(root),
  ];
  try {
    await withPageFileRollback(affectedPaths, async () => {
      await bumpPageOrders(root, toBump);
      await writeTextAtomic(newPagePath, writeFrontMatter(parsedPage.data, body));
      await writeProjectDocument(root, parsedProject.data);
    });
  } catch (error) {
    return ioFailure(error);
  }
  deps.onFilesWritten([
    ...toBump.map((page) => `${PAGES_REL_PREFIX}/${page.id}.md`),
    `${PAGES_REL_PREFIX}/${id}.md`,
    PROJECT_FILE_NAME,
  ]);
  return { ok: true, value: { id } };
}

/**
 * 地址候选（ADR-0056 §2.2-2 / W-06）：优先尝试 `base` 本身，若已被占用则在最后一段
 * 依次追加 `-2`、`-3`……直到该语言不冲突；候选超 I-02 的 60 字素返回 `null`。
 */
function nextFreeAddress(base: string, taken: ReadonlySet<string>): string | null {
  if (checkAddressFormat(base) && !taken.has(base)) {
    return base;
  }
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!checkAddressFormat(candidate)) {
      return null;
    }
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}

/**
 * 同级顺延：把 `pages` 里的页面逐个 `order + 1` 写回（保留正文与 frontmatter 的
 * 全部原键，只改 `order`）。创建的显式 order 插入与复制紧随原页共用这一条——同级
 * 重排永远一次写完（ADR-0056 / D-195）。文件读不出来 / frontmatter 不是映射时抛出，
 * 调用方按既有 `ioFailure` / env 口径包信封（tolerant 装载过的页面实际不会走到）。
 */
async function bumpPageOrders(
  root: string,
  pages: readonly { readonly id: string; readonly order: number }[],
): Promise<void> {
  for (const page of pages) {
    const file = join(pagesDirPath(root), `${page.id}.md`);
    const text = await readFile(file, 'utf8');
    const front = readFrontMatter(text);
    if (typeof front !== 'object' || front === null || Array.isArray(front)) {
      throw new Error(`frontmatter 不是映射：${toPosix(relative(root, file))}`);
    }
    await writeTextAtomic(
      file,
      writeFrontMatter({ ...front, order: page.order + 1 }, readFrontMatterBody(text)),
    );
  }
}

/**
 * 结构改写被拦下的失败信封（studio-http.md §3 的 structure / address / set-home 行）：
 * 改父级或改地址导致（子）页地址前缀不再合法（I-07）时给 `precondition` /
 * `invalid-state` + 信封顶层 `children`（不再合法的页面 id；与删除守卫同形，
 * D-134 顶层机器字段，界面翻译成标题回显）。级联改写地址不在写路径（ADR-0056）。
 * ADR-0087 / D-244 增补改址守卫原因 `entry-address-protected`（站点入口地址不得
 * 改走）；ADR-0087 / D-243 增补接任板块不兼容的顶层 `incompatible`（逐页指名，
 * 机器数据，翻译在界面）。
 */
export interface IncompatiblePageBlocks {
  readonly pageId: string;
  readonly blocks: readonly string[];
}

export interface BlockedPageStructureFailure {
  readonly ok: false;
  readonly errorKind: 'precondition';
  readonly precondition: {
    readonly reason: 'invalid-state' | 'entry-address-protected';
    readonly path: string;
  };
  readonly children?: readonly string[];
  readonly incompatible?: readonly IncompatiblePageBlocks[];
}

/**
 * —— POST /api/content/page/:id/structure：改父级 / 同级排序（studio-http.md §3，
 * ADR-0056 / D-195，12-B S7）——
 *
 * 请求至少一键（缺一键 / 未知键在路由层给 `usage`）。`parentId` 不存在 →
 * `precondition` / `invalid-parent`；指向自己或自己的后代 → `precondition` /
 * `parent-cycle`（与合集换父同款）。`order` 非整数或 `< 0` → `usage`；同级重排
 * 一次写完：页面离开原同级组时后面的兄弟顺延 -1（补位），进入目标组时 order
 * 大于等于给定值的兄弟顺延 +1（与创建 / 复制的插入同式）——同组内换位两步叠加
 * 即干净的轮转，跨组移动各走各的，全程锁内原子。
 *
 * 本路由**不改地址**；改父级导致本页（含整个子树）地址前缀不再合法（I-07）时
 * 拒绝：`precondition` / `invalid-state` + 顶层 `children`（不再合法的页面 id，
 * 子树深度优先序）。仅调 `order` 或父级原样时不动地址、不做 I-07 判定——既有的
 * 不合法状态归检查链事后报，写路径只拦「这次操作新造成的破坏」。
 */
export interface UpdatePageStructureInput {
  readonly parentId?: string | null;
  readonly order?: number;
}

export async function updatePageStructure(
  root: string | null,
  rawId: string,
  input: UpdatePageStructureInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId> | BlockedPageStructureFailure> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  if (!ID_PATTERN.test(rawId)) {
    return idShapeFailure(rawId);
  }
  return runSerialized(deps, async () => {
    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      await pageWriteOptions(root),
      () => updatePageStructureInsideLock(root, rawId, input, deps),
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

async function updatePageStructureInsideLock(
  root: string,
  rawId: string,
  input: UpdatePageStructureInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId> | BlockedPageStructureFailure> {
  // 版本门（W16 S7 P3 G01，ADR-0078 / D-227）：v1 项目下结构/排序调整一律拒写，
  // 先于父级/顺序校验与 writePageOrders、frontmatter 落盘。
  const gate = await contentWriteVersionGate(root, `${PAGES_REL_PREFIX}/${rawId}.md`);
  if (gate !== null) {
    return gate;
  }
  const layers = await loadPageLayers(root);
  if (!layers.ok) {
    return failureOf(layers.failure);
  }
  const pages = layers.layers.pages;
  const addresses = layers.layers.project.addresses;
  const sourceRelative = `${PAGES_REL_PREFIX}/${rawId}.md`;
  const page = pages.find((entry) => entry.id === rawId);
  if (page === undefined) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'not-found', path: sourceRelative },
    });
  }

  const nextParentId = input.parentId !== undefined ? input.parentId : page.parentId;
  if (
    nextParentId !== null &&
    (page.kind === 'home' || page.kind === 'detail-preset') &&
    input.parentId !== undefined
  ) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'invalid-parent', path: sourceRelative },
    });
  }
  if (input.parentId !== undefined && input.parentId !== null) {
    const parent = pages.find((entry) => entry.id === input.parentId);
    if (
      parent === undefined ||
      parent.withdrawn ||
      parent.kind === 'home' ||
      parent.kind === 'detail-preset'
    ) {
      return failureOf({
        errorKind: 'precondition',
        precondition: {
          reason: 'invalid-parent',
          path: `${PAGES_REL_PREFIX}/${String(input.parentId)}.md`,
        },
      });
    }
    // 换到自己的后代下面成环：沿新父级一路向上，碰到自己即拒（合集换父同式）。
    let cursor: string | null = input.parentId;
    while (cursor !== null) {
      if (cursor === rawId) {
        return failureOf({
          errorKind: 'precondition',
          precondition: { reason: 'parent-cycle', path: sourceRelative },
        });
      }
      cursor = pages.find((entry) => entry.id === cursor)?.parentId ?? null;
    }
  }

  let nextOrder = page.order;
  if (input.order !== undefined) {
    if (!Number.isInteger(input.order) || input.order < 0) {
      return usageFailureOf('order', '非负整数', String(input.order));
    }
    nextOrder = input.order;
  }

  // 改父级才动 I-07：子树（本页 + 全部后代）逐语言核对「父页地址 + /」前缀。
  if (nextParentId !== page.parentId) {
    const broken = brokenSubtreeAddresses(pages, addresses, rawId, nextParentId);
    if (broken.length > 0) {
      return {
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'invalid-state', path: sourceRelative },
        children: broken,
      };
    }
  }

  // —— 同级顺延（一次写完，锁内原子）——
  // 跨组移动：旧组补位（order > 原 order 者 -1），新组让位（order ≥ 目标者 +1），
  // 两组不相交、各算各的；组内换位：先补位（离开原槽位，后面的人 -1）再让位
  //（按补位后的临时 order ≥ 目标者 +1），两步叠加即干净的轮转（0←3 与 0→2 都验证
  // 过相对序不变）。shifts 存的是**最终** order 绝对值，写入用 writePageOrders。
  const others = pages.filter((entry) => entry.id !== rawId);
  const shifts: readonly { readonly id: string; readonly order: number }[] =
    page.parentId !== nextParentId
      ? [
          ...others
            .filter((entry) => entry.parentId === page.parentId && entry.order > page.order)
            .map((entry) => ({ id: entry.id, order: entry.order - 1 })),
          ...others
            .filter((entry) => entry.parentId === nextParentId && entry.order >= nextOrder)
            .map((entry) => ({ id: entry.id, order: entry.order + 1 })),
        ]
      : others
          .filter((entry) => entry.parentId === page.parentId)
          .map((entry) => {
            // 先补位（离开原槽位）得到临时位次，再按临时位次判是否让位（+1）——
            // 让位落在临时值上，不是原值上（否则组内上移会把后面的兄弟多推一格）。
            const temporary = entry.order - (entry.order > page.order ? 1 : 0);
            return {
              id: entry.id,
              original: entry.order,
              order: temporary >= nextOrder ? temporary + 1 : temporary,
            };
          })
          .filter((shift) => shift.order !== shift.original)
          .map(({ id, order }) => ({ id, order }));

  const file = join(pagesDirPath(root), `${rawId}.md`);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    return ioFailure(error);
  }
  const front = readFrontMatter(text);
  if (typeof front !== 'object' || front === null || Array.isArray(front)) {
    return ioFailure(new Error(`frontmatter 不是映射：${sourceRelative}`));
  }

  const affectedPaths = [
    ...shifts.map((shift) => join(pagesDirPath(root), `${shift.id}.md`)),
    file,
  ];
  try {
    await withPageFileRollback(affectedPaths, async () => {
      await writePageOrders(root, shifts);
      await writeTextAtomic(
        file,
        writeFrontMatter(
          { ...front, parentId: nextParentId, order: nextOrder },
          readFrontMatterBody(text),
        ),
      );
    });
  } catch (error) {
    return ioFailure(error);
  }
  deps.onFilesWritten([
    ...shifts.map((shift) => `${PAGES_REL_PREFIX}/${shift.id}.md`),
    sourceRelative,
  ]);
  return { ok: true, value: { id: rawId } };
}

/**
 * 假设 `rootId` 的父级改为 `newParentId` 之后，子树（含本页）里逐语言核对
 * 「父页地址 + /」前缀（I-07）不再成立的页面 id（深度优先序，本页最先）。
 * 父页在该语言无地址则无从校验（与创建 / 地址路由同口径）；只报**本次换父
 * 新造成**的不合法——既有不合法状态归检查链事后报。
 */
function brokenSubtreeAddresses(
  pages: readonly { readonly id: string; readonly parentId: string | null }[],
  addresses: Readonly<Record<string, Readonly<Record<string, string>>>>,
  rootId: string,
  newParentId: string | null,
): readonly string[] {
  const parentOf = new Map<string, string | null>();
  for (const page of pages) {
    parentOf.set(page.id, page.id === rootId ? newParentId : page.parentId);
  }
  const childrenOf = new Map<string, string[]>();
  for (const page of pages) {
    const parent = parentOf.get(page.id) ?? null;
    if (parent === null) {
      continue;
    }
    const list = childrenOf.get(parent) ?? [];
    list.push(page.id);
    childrenOf.set(parent, list);
  }
  const broken: string[] = [];
  const visit = (id: string): void => {
    const parent = parentOf.get(id) ?? null;
    if (parent === null) {
      for (const table of Object.values(addresses)) {
        const own = table[id];
        if (own !== undefined && own.includes('/')) {
          broken.push(id);
          break;
        }
      }
    } else {
      for (const table of Object.values(addresses)) {
        const parentAddress = table[parent];
        const own = table[id];
        if (
          parentAddress !== undefined &&
          own !== undefined &&
          !own.startsWith(`${parentAddress}/`)
        ) {
          broken.push(id);
          break;
        }
      }
    }
    for (const child of childrenOf.get(id) ?? []) {
      visit(child);
    }
  };
  visit(rootId);
  return broken;
}

/** 把若干页面的 order 写成**绝对值**（结构与地址批的同级顺延用；保留正文与全部原键）。 */
async function writePageOrders(
  root: string,
  shifts: readonly { readonly id: string; readonly order: number }[],
): Promise<void> {
  for (const shift of shifts) {
    const file = join(pagesDirPath(root), `${shift.id}.md`);
    const text = await readFile(file, 'utf8');
    const front = readFrontMatter(text);
    if (typeof front !== 'object' || front === null || Array.isArray(front)) {
      throw new Error(`frontmatter 不是映射：${toPosix(relative(root, file))}`);
    }
    await writeTextAtomic(
      file,
      writeFrontMatter({ ...front, order: shift.order }, readFrontMatterBody(text)),
    );
  }
}

/**
 * —— POST /api/content/page/:id/address：按语言改地址（studio-http.md §3，
 * ADR-0056 / D-195，12-B S7）——
 *
 * 锁内只改 `project.addresses[locale][id]`，页面文件不动。`locale` 不在
 * `site.locales` → `usage`；格式 / 保留字同创建路由口径（`checkAddressFormat` /
 * `RESERVED_ADDRESSES`，ADR-0010，不另写正则）→ `usage`；同语言已被其他实体
 * 占用（I-01，比对时排除自己）→ `precondition` / `duplicate-address`。I-07 两个
 * 方向都在锁内判：**向上**——父页在同语言有地址而新地址不以「父页地址 + /」开头
 * → `usage`（与创建路由同口径）；**向下**——改后本页直接子页在该语言的地址前缀
 * 不再合法 → `precondition` / `invalid-state` + 顶层 `children`（不再合法的子页
 * id；级联改写不在本路由，ADR-0056）。旧地址的 `moved-alias` 跳转存根页语义不变
 *（ADR-0048 已接线：上一版产物清单里有旧地址时重建自动生成），本路由不做额外动作。
 */
export interface UpdatePageAddressInput {
  readonly locale: string;
  readonly address: string;
}

export async function updatePageAddress(
  root: string | null,
  rawId: string,
  input: UpdatePageAddressInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId> | BlockedPageStructureFailure> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  if (!ID_PATTERN.test(rawId)) {
    return idShapeFailure(rawId);
  }
  return runSerialized(deps, async () => {
    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      await pageWriteOptions(root),
      () => updatePageAddressInsideLock(root, rawId, input, deps),
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

async function updatePageAddressInsideLock(
  root: string,
  rawId: string,
  input: UpdatePageAddressInput,
  deps: ImportDeps,
): Promise<ContentResult<CreatedId> | BlockedPageStructureFailure> {
  // 版本门（W16 S7 P3 G01，ADR-0078 / D-227）：v1 项目下地址调整一律拒写，
  // 先于 locale/格式/I-07 校验与 project.json 落盘。
  const gate = await contentWriteVersionGate(root, `${PAGES_REL_PREFIX}/${rawId}.md`);
  if (gate !== null) {
    return gate;
  }
  const layers = await loadPageLayers(root);
  if (!layers.ok) {
    return failureOf(layers.failure);
  }
  const project = layers.layers.project;
  const pages = layers.layers.pages;
  const sourceRelative = `${PAGES_REL_PREFIX}/${rawId}.md`;
  const page = pages.find((entry) => entry.id === rawId);
  if (page === undefined) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'not-found', path: sourceRelative },
    });
  }

  if (!project.site.locales.includes(input.locale)) {
    return usageFailureOf(
      'locale',
      `site.locales 之一（${project.site.locales.join(' | ')}）`,
      input.locale,
    );
  }
  if (page.parentId === null && input.address.includes('/')) {
    return usageFailureOf('address', '根页地址不含 /（I-02）', input.address);
  }
  if (!checkAddressFormat(input.address)) {
    return usageFailureOf(
      'address',
      'I-02 的地址格式（小写字母数字连字符分段、≤60 字素）',
      input.address,
    );
  }
  const reservedLower = RESERVED_ADDRESSES.map((word) => word.toLowerCase());
  const firstSegment = (input.address.split('/')[0] ?? '').toLowerCase();
  const isHomeIndex = page.kind === 'home' && input.address === 'index';
  if (reservedLower.includes(firstSegment) && !isHomeIndex) {
    return usageFailureOf('address', '非保留字（RESERVED_ADDRESSES，ADR-0010）', input.address);
  }
  const table = project.addresses[input.locale] ?? {};
  // —— 站点入口地址守卫（ADR-0087 / D-244；红 2 首败修复）——
  // 该页在该语言当前持 `index`（当前首页的语言根）时不得经改址路由改走：改走后
  // 该语言根静默缺产物（构建退出 0 但 dist 根页缺失），改回又被保留字校验拦下，
  // 形成无修复入口的盘面。换绑唯一写入口是 set-home（studio-http.md §5）；
  // 普通页与已让位地址（index-2 系）不受影响。零写盘。
  if (table[rawId] === 'index') {
    return {
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'entry-address-protected', path: sourceRelative },
    };
  }
  for (const [entityId, existing] of Object.entries(table)) {
    if (entityId !== rawId && existing === input.address) {
      return failureOf({
        errorKind: 'precondition',
        precondition: { reason: 'duplicate-address', path: PROJECT_FILE_NAME },
      });
    }
  }
  // 向上：父页在该语言有地址时，新地址必须以「父页地址 + /」开头。
  if (page.parentId !== null) {
    const parentAddress = table[page.parentId];
    if (parentAddress !== undefined && !input.address.startsWith(`${parentAddress}/`)) {
      return usageFailureOf('address', `以父页地址 ${parentAddress}/ 开头（I-07）`, input.address);
    }
  }
  // 向下：改后直接子页在该语言的地址前缀不再合法 → 拒绝并列出子页 id。
  const brokenChildren = pages
    .filter((entry) => entry.parentId === rawId)
    .filter((entry) => {
      const childAddress = table[entry.id];
      return childAddress !== undefined && !childAddress.startsWith(`${input.address}/`);
    })
    .map((entry) => entry.id);
  if (brokenChildren.length > 0) {
    return {
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: sourceRelative },
      children: brokenChildren,
    };
  }

  const addresses = {
    ...project.addresses,
    [input.locale]: { ...table, [rawId]: input.address },
  };
  const parsedProject = projectSchema(project).safeParse({ ...project, addresses });
  if (!parsedProject.success) {
    return schemaFailure(PROJECT_FILE_NAME, parsedProject.error);
  }
  try {
    await writeProjectDocument(root, parsedProject.data);
  } catch (error) {
    return ioFailure(error);
  }
  deps.onFilesWritten([PROJECT_FILE_NAME]);
  return { ok: true, value: { id: rawId } };
}

/**
 * 页面删除成功载荷：写路径的 `TrashRecord.detached` 对页面恒为空（trash.ts 的字段
 * 语义是「解除的引用 id」），牵连清单在 `record.references` 里——按 studio-http.md
 * §3 本行契约把导航槽位装进载荷的 `detached`；**子页 id 分量自 ADR-0056 / D-195
 * 起恒空**（有子页的删除被守卫拒绝，不再有非空来源）。
 */
function pageTrashedValue(record: TrashRecord): PageDeletedPayload {
  return {
    id: record.id,
    trashPath: record.trashPath,
    detached: [...record.references.navigationSlots],
  };
}

/**
 * —— POST /api/content/page/:id/delete：移入回收区（studio-http.md §3，ADR-0043 / D-182）——
 *
 * 走 project-io 的 `movePageToTrash`（与 CLI / 既有两条 delete 同一写路径，不另造
 * 第二份删除语义）：文件按原相对路径移入 `.trash/content/pages/<id>.md`，`project.json`
 * 里指向它的导航条目同步移除（I-10），`project.addresses` 条目保留（ADR-0038 §2.4）。
 * 页面删除**没有「被引用先拒绝」前置**（ADR-0043 §2.2）——其它页面 catalog 指向它的
 * 失效目标交既有检查在下次 `check` 报告（ADR-0037 §6.5 同款），写路径只拦「不存在 /
 * 读不了」。首页（`kind: 'home'`）**在路由层拒绝**（ADR-0044 / D-183）：锁内先判定再
 * 调写路径，给既有 precondition 信封形状 + 既有 kebab 风格 reason token
 * `home-protected`，零新增诊断 code（红线 4）。**有子页同样拒绝**（ADR-0056 /
 * D-195）：存在 `parentId` 指向该页的页面时给 `has-children` + 信封顶层 `children`
 * （子页 id，与合集删除同形）——删父页会让子页的 I-07 地址前缀悬空，「父先删光
 * 子」配回显比检查链事后报友好；守卫在锁内、移入回收区之前，`project-io` 零改动。
 * 锁语义不变：仍是一次删除一把 `.lock`。
 */
export async function deletePage(
  root: string | null,
  rawId: string,
  deps: ImportDeps,
  hooks?: DeleteContentHooks,
): Promise<ContentResult<PageDeletedPayload> | BlockedDeleteFailure> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  if (!ID_PATTERN.test(rawId)) {
    return idShapeFailure(rawId);
  }
  return runSerialized(deps, async () => {
    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      await pageWriteOptions(root),
      () => deletePageInsideLock(root, rawId, deps, hooks),
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

async function deletePageInsideLock(
  root: string,
  rawId: string,
  deps: ImportDeps,
  hooks?: DeleteContentHooks,
): Promise<ContentResult<PageDeletedPayload> | BlockedDeleteFailure> {
  // 版本门（W16 S7 P3 G01，ADR-0078 / D-227）：v1 项目下删除一律拒写，先于
  // 首页/子页守卫与 movePageToTrash（回收区记录与 onFilesWritten 都不发生）。
  const gate = await contentWriteVersionGate(root, `${PAGES_REL_PREFIX}/${rawId}.md`);
  if (gate !== null) {
    return gate;
  }

  // —— 首页禁止删除（ADR-0044 / D-183）：锁内先判定，再动盘 ——
  // 判定直接读 frontmatter 的 `kind`（仓库对首页的既有定义：Page.kind === 'home'，
  // core-schema 的 PageKindSchema / data-model.md §6.2），不整页 schema 校验——有
  // 「病」的页面也能认出首页身份，修好之前更不许删站点入口。文件不存在或读不了时
  // 落到下面写路径的既有 not-found / unreadable 分支，信封形状不变。
  const sourceFile = join(pagesDirPath(root), `${rawId}.md`);
  const sourceRelative = toPosix(relative(root, sourceFile));
  let text: string | null = null;
  try {
    text = await readFile(sourceFile, 'utf8');
  } catch {
    // 读不了（不存在 / 无权限）：落到下面写路径的既有 not-found / unreadable 分支。
  }
  if (text !== null) {
    const front = readFrontMatter(text);
    if (
      typeof front === 'object' &&
      front !== null &&
      !Array.isArray(front) &&
      (front as Record<string, unknown>)['kind'] === 'home'
    ) {
      return {
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'home-protected', path: sourceRelative },
      };
    }
  }

  // —— 有子页拒绝（ADR-0056 / D-195）：锁内、移入回收区之前 ——
  // 判定读 pages 层（loadLayersTolerant 的容错口径），不动 `movePageToTrash` 的
  // 「是否拒绝属产品判断」边界（packages/project-io 零改动）；`children` 回显子页
  // id（与合集删除同形，D-134 顶层机器字段），界面翻译成标题显示。
  const layers = await loadPageLayers(root);
  if (!layers.ok) {
    return failureOf(layers.failure);
  }
  const childPageIds = layers.layers.pages
    .filter((page) => page.parentId === rawId)
    .map((page) => page.id);
  if (childPageIds.length > 0) {
    return {
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'has-children', path: sourceRelative },
      children: childPageIds,
    };
  }

  let snapshots: DeleteSnapshot[] = [];
  if (existsSync(join(root, '.git'))) {
    try {
      snapshots = await Promise.all([
        readDeleteSnapshot(join(root, GITIGNORE_FILE_NAME)),
        readDeleteSnapshot(projectFilePath(root)),
        readDeleteSnapshot(trashManifestPath(root)),
      ]);
    } catch (error) {
      return ioFailure(error);
    }
  }
  let outcome: TrashOutcome;
  try {
    outcome = await movePageToTrash(root, { id: rawId, deletedAt: deps.now().toISOString() });
  } catch (error) {
    // `.trash/manifest.json` 损坏时写路径抛出：没有清单就没有取回依据，按 env 报，不伪造成功。
    return ioFailure(error);
  }
  if (!outcome.ok) {
    // 页面删除实际只会得到 not-found / unreadable；referenced / has-children 两个
    // 分支对页面不可达，但函数是三类删除共用的映射，形状保持一致（红线 2）。
    return trashFailureToEnvelope(outcome);
  }
  deps.onFilesWritten(suppressPathsOf(outcome.record));
  try {
    const commitId = await commitContentDeleteHistory(
      root,
      outcome.record.changedPaths,
      'page trash',
      outcome.record.title.trim() === '' ? rawId : outcome.record.title.trim(),
    );
    hooks?.onCommitted?.(commitId);
  } catch (error) {
    if (!(error instanceof GitIsolatedCommitError && error.headUpdated)) {
      const rollbackErrors = await rollbackDeleteSnapshots(
        root,
        outcome.record.trashPath,
        outcome.record.originalPath,
        snapshots,
      );
      if (rollbackErrors.length > 0) {
        return ioFailure(
          new Error(`${describe(error)} (rollback errors: ${rollbackErrors.join('; ')})`),
        );
      }
    }
    return ioFailure(error);
  }
  return { ok: true, value: pageTrashedValue(outcome.record) };
}

/**
 * 设首页成功载荷（studio-http.md §3 的 set-home 行，ADR-0086 / D-242）：
 * `id` 是接任后的首页 id，`previousHomeId` 是被接替的原首页 id——站里本来就没有
 * kind='home' 页面（老候选站首次立首页）时为 null。机器数据，翻译在界面。
 */
export interface HomePageSetPayload {
  readonly id: string;
  readonly previousHomeId: string | null;
}

/**
 * —— POST /api/content/page/:id/set-home：普通页接任首页（studio-http.md §3，
 * ADR-0086 / D-242）——
 *
 * 「接任」= 一次显式确认的操作里把两张页面文件的 frontmatter `kind` 互换：目标页
 * about/gallery/custom → home，原首页 home → custom；`project.json` 的 addresses
 * 随之换绑（新首页在「站点入口语言」持 `index`，原首页让位 `index-2` 系空闲地址）。
 * 导航、标题、简介、正文、内容块、排序、父子关系一概不动；删除保护与复制禁令随
 * kind 移动，语义自洽。
 *
 * 预校验清单（全部通过前零写盘，任一失败保留原状态）：
 * 1. 版本门先于一切（`contentWriteVersionGate`）：v1 / 未来版本按 invalid-state
 *    拒绝、零副作用；
 * 2. 目标页存在（not-found）；`kind ∈ {about, gallery, custom}`——home 与
 *    detail-preset 给 invalid-state（detail-preset 是版式预设不是普通页；合集没有
 *    页面实体，天然不在候选集）；`withdrawn: true` 拒绝；`parentId === null` 且
 *    无子页（I-07 两向）拒绝，有子页回顶层 `children`（子页 id，改地址同形）；
 * 3. 现有 kind='home' 至多一张（多张是直接改文件造成的脏盘面 → 拒绝，不猜该换谁，
 *    检查链盲区如实保留）；原首页不得带子页——「首页带子页（子页地址 `index/…`）」
 *    是现在就能造出的合法稳定盘面（向导父页候选未排除首页、保留字整串比对不拦
 *    `index/…`），换址后子页前缀破缺会持续触发保存级 `address.parent_prefix_mismatch`
 *    形成无修复机制的坏盘面 → 按 I-07 联动子页的既有口径拒绝并回 `children`；
 * 4. 「站点入口语言集合」非空：原首页持 `index` 的语言；原首页不存在或任何语言都
 *    不持 `index`（首页地址被改走的合法稳定脏盘面，改址路由对首页放行且改回被拦）
 *    时 = 目标页已持有地址的语言；两来源合并为空集 → 拒绝（无语言可承接站点入口）；
 * 5. 逐入口语言：新首页候选恒为 `index`，与该语言全量地址表（页面+作品同池，
 *    CHK-03 口径）任一其他实体冲突 → 拒绝（根地址不可顺延）；原首页让位候选
 *    `index-2` 起在同一全量地址表上顺延不因占用拒绝（`nextFreeAddress` 复用），
 *    仅超 I-02 60 字素 → invalid-state；集合内缺地址语言补 `index`（= 在该语言
 *    发布——「接任即成为全部入口语言的首页」，跳过会让原本可达的语言根退回 404）；
 *    集合外一切地址不动。
 *
 * 写顺序与补偿：写盘前把两份页面文件原字节读入内存 → 锁内按序 `writeTextAtomic`
 * 目标页文件、原首页文件、`project.json`（`writeProjectDocument`，project.json
 * 永远最后写）——任一步抛错把已写文件按原字节覆盖恢复（同锁内；恢复失败升级 env
 * 并如实报），失败最坏停在「原状」，不留双首页、无首页或半切换。
 */
export async function setHomePage(
  root: string | null,
  rawId: string,
  deps: ImportDeps,
): Promise<ContentResult<HomePageSetPayload> | BlockedPageStructureFailure> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  if (!ID_PATTERN.test(rawId)) {
    return idShapeFailure(rawId);
  }
  return runSerialized(deps, async () => {
    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      await pageWriteOptions(root),
      () => setHomePageInsideLock(root, rawId, deps),
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

/** `Page` / `PageV2` 的形状判别：v2 页面带 `layout`（v1 是 `modules`）。 */
function isV2Page(page: Page | PageV2): page is PageV2 {
  return 'layout' in page;
}

async function setHomePageInsideLock(
  root: string,
  rawId: string,
  deps: ImportDeps,
): Promise<ContentResult<HomePageSetPayload> | BlockedPageStructureFailure> {
  // 版本门（W16 S7 P3 G01，ADR-0078 / D-227）：v1 项目下接任一律拒写，先于一切
  // 预校验与落盘（T13 的零副作用锚在门上）。
  const gate = await contentWriteVersionGate(root, `${PAGES_REL_PREFIX}/${rawId}.md`);
  if (gate !== null) {
    return gate;
  }
  const layers = await loadPageLayers(root);
  if (!layers.ok) {
    return failureOf(layers.failure);
  }
  const project = layers.layers.project;
  const pages = layers.layers.pages;
  const sourceRelative = `${PAGES_REL_PREFIX}/${rawId}.md`;
  const target = pages.find((page) => page.id === rawId);
  if (target === undefined) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'not-found', path: sourceRelative },
    });
  }
  // 版本门已保证 v2；这两条只做形状收窄（真实盘面不会进入该分支）。
  if (project.schemaVersion !== 2 || !pages.every(isV2Page)) {
    return preconditionFailure('invalid-state', sourceRelative);
  }
  const pagesV2 = pages.filter(isV2Page);

  // —— 目标页候选资格（§7.2.2；界面入口按同一判据隐藏，这里是服务端兜底）——
  if (target.kind !== 'about' && target.kind !== 'gallery' && target.kind !== 'custom') {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: sourceRelative },
    });
  }
  if (target.withdrawn) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: sourceRelative },
    });
  }
  if (target.parentId !== null) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: sourceRelative },
    });
  }
  const targetChildIds = pagesV2
    .filter((page) => page.parentId === target.id)
    .map((page) => page.id);
  if (targetChildIds.length > 0) {
    return {
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: sourceRelative },
      children: targetChildIds,
    };
  }

  // —— 现有首页（§7.2.3）——
  const homes = pagesV2.filter((page) => page.kind === 'home');
  if (homes.length > 1) {
    // 直接改文件造成的脏盘面：拒绝，不猜该换谁。
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: sourceRelative },
    });
  }
  const currentHome = homes[0];
  if (currentHome !== undefined) {
    const homeChildIds = pagesV2
      .filter((page) => page.parentId === currentHome.id)
      .map((page) => page.id);
    if (homeChildIds.length > 0) {
      return {
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'invalid-state', path: sourceRelative },
        children: homeChildIds,
      };
    }
  }

  // —— 板块-页面类型兼容预校验（ADR-0087 / D-243；红 1 首败修复）——
  // 接任把目标页 kind 变为 'home'、原首页 kind 变为 'custom'；两页已挂板块在各自
  // 「新类型」下必须仍可渲染，否则构建必然以 block.incompatible / page-kind 拦停。
  // 判据与构建链同一份声明：站点样式族 block manifest 的 pageKinds（saveUserComposition
  // 同款家族定位，resolve-blocks 同判据），不另立第二份清单。无法证明兼容（家族目录
  // 读不了、styleFamily 找不到、板块实例无声明）一律按不兼容拒绝——宁可拒绝也不
  // 制造「接任成功、构建必挂」的盘面。任一不兼容 → 写入前拒绝，顶层 incompatible
  // 逐页指名；零写盘，页面文件、地址、导航、Git 全部原样。
  // 接任只校验两张受影响页面实际引用的设计板块（id + 精确版本 + 变体）；同族内
  // 未被本站引用的板块即使 block.json 坏了也不参与（返修 F，ADR-0087 / D-243）。
  const incompatible: IncompatiblePageBlocks[] = [];
  const families = new Map<
    string,
    {
      reference: StyleFamilyReference;
      blocks: Array<{ blockId: string; version: string; variantId: string }>;
    }
  >();
  const projectBlockRefs: Array<{ blockId: string; version: string; variantId: string }> = [];
  const affected = pagesV2.filter((page) => page.id === target.id || page.id === currentHome?.id);
  for (const page of affected)
    for (const block of page.layout.blocks) {
      if (block.source === 'project') {
        projectBlockRefs.push({
          blockId: block.blockId,
          version: block.blockVersion,
          variantId: block.variantId,
        });
        continue;
      }
      if (block.source !== 'design') continue;
      const reference = block.family ?? project.site.styleFamily;
      if (reference === null) continue;
      const group = families.get(reference.digest) ?? { reference, blocks: [] };
      group.blocks.push({
        blockId: block.blockId,
        version: block.blockVersion,
        variantId: block.variantId,
      });
      families.set(reference.digest, group);
    }
  const manifests = new Map<string, readonly string[]>();
  const projectManifests = new Map<string, readonly string[]>();
  let defaultUnavailable = false;
  if (families.size === 0 && projectBlockRefs.length === 0 && project.site.styleFamily !== null) {
    const result = await readProductionFamily(
      deps.productionStyleFamilyRoots ?? [],
      project.site.styleFamily,
      [],
    );
    if (!result.ok) return result;
    defaultUnavailable = result.value === null;
  }
  for (const { reference, blocks } of families.values()) {
    const result = await readProductionFamily(
      deps.productionStyleFamilyRoots ?? [],
      reference,
      blocks,
    );
    if (!result.ok) return result;
    for (const block of result.value?.blocks ?? [])
      manifests.set(
        `${reference.digest}/${block.blockId}/${block.version}`,
        block.manifest.pageKinds,
      );
  }
  if (projectBlockRefs.length > 0) {
    const officialBlockIds = await collectOfficialBlockIds(deps.productionStyleFamilyRoots ?? []);
    const reader = createProjectBlocksReader(root);
    for (const ref of projectBlockRefs) {
      const loaded = await loadProjectBlock(reader, ref, { officialBlockIds });
      if (!loaded.ok) {
        return { ok: false, errorKind: 'diagnostics', diagnostics: loaded.diagnostics };
      }
      projectManifests.set(
        `${ref.blockId}/${ref.version}/${ref.variantId}`,
        loaded.value.bundle.manifest.pageKinds,
      );
    }
  }
  for (const page of affected) {
    const kind = page.id === target.id ? 'home' : 'custom';
    const blocks = page.layout.blocks
      .filter((block) => {
        if (block.source === 'project') {
          return !projectManifests
            .get(`${block.blockId}/${block.blockVersion}/${block.variantId}`)
            ?.includes(kind);
        }
        if (block.source !== 'design') return true;
        const reference = block.family ?? project.site.styleFamily;
        return !manifests
          .get(`${reference?.digest}/${block.blockId}/${block.blockVersion}`)
          ?.includes(kind);
      })
      .map((block) => block.blockId);
    if (blocks.length > 0) incompatible.push({ pageId: page.id, blocks });
  }
  if (defaultUnavailable || incompatible.length > 0)
    return {
      ok: false,
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: sourceRelative },
      incompatible,
    };

  // —— 站点入口语言集合（§7.2.4 第 4 条；地址表键就是语言，逐表物理判定）——
  const addressLocales = Object.keys(project.addresses);
  const homeIndexLocales =
    currentHome === undefined
      ? []
      : addressLocales.filter(
          (locale) => (project.addresses[locale] ?? {})[currentHome.id] === 'index',
        );
  const targetHeldLocales = addressLocales.filter(
    (locale) => (project.addresses[locale] ?? {})[target.id] !== undefined,
  );
  const entryLocales = homeIndexLocales.length > 0 ? homeIndexLocales : targetHeldLocales;
  if (entryLocales.length === 0) {
    return failureOf({
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: sourceRelative },
    });
  }

  // —— 逐入口语言换绑计算（§7.2.4 第 5 条；全部通过前零写盘）——
  const addresses: Record<string, Record<string, string>> = { ...project.addresses };
  for (const locale of entryLocales) {
    const table = project.addresses[locale] ?? {};
    // 新首页候选恒为 index：与「本次不动 + 本次让位之外」的任一实体冲突 → 拒绝。
    for (const [entityId, existing] of Object.entries(table)) {
      if (entityId === target.id) {
        continue;
      }
      if (currentHome !== undefined && entityId === currentHome.id) {
        continue; // 原首页在本次让位，不构成对 index 的占用。
      }
      if (existing === 'index') {
        return failureOf({
          errorKind: 'precondition',
          precondition: { reason: 'invalid-state', path: PROJECT_FILE_NAME },
        });
      }
    }
    const nextTable: Record<string, string> = { ...table, [target.id]: 'index' };
    if (currentHome !== undefined && table[currentHome.id] === 'index') {
      // 让位候选 index-2 起在页面+作品同池全量表上顺延，不因占用拒绝；
      // 超出 I-02 的 60 字素上限（nextFreeAddress 返回 null）才拒绝。
      const fallback = nextFreeAddress('index', new Set(Object.values(table)));
      if (fallback === null) {
        return failureOf({
          errorKind: 'precondition',
          precondition: { reason: 'invalid-state', path: sourceRelative },
        });
      }
      nextTable[currentHome.id] = fallback;
    }
    addresses[locale] = nextTable;
  }

  // —— kind 互换的 schema 守卫与 project.json 校验（落盘前完成）——
  const parsedTarget = PageV2Schema.safeParse({ ...structuredClone(target), kind: 'home' });
  if (!parsedTarget.success) {
    return schemaFailure(sourceRelative, parsedTarget.error);
  }
  let parsedHome: { readonly ok: true; readonly data: PageV2 } | null = null;
  if (currentHome !== undefined) {
    const parsed = PageV2Schema.safeParse({
      ...structuredClone(currentHome),
      kind: 'custom',
    });
    if (!parsed.success) {
      return schemaFailure(`${PAGES_REL_PREFIX}/${currentHome.id}.md`, parsed.error);
    }
    parsedHome = { ok: true, data: parsed.data };
  }
  const parsedProject = projectSchema(project).safeParse({ ...project, addresses });
  if (!parsedProject.success) {
    return schemaFailure(PROJECT_FILE_NAME, parsedProject.error);
  }

  // —— 原字节读入内存（补偿依据），锁内按序原子写：目标页 → 原首页 → project.json ——
  const targetFile = join(pagesDirPath(root), `${target.id}.md`);
  const homeFile =
    currentHome === undefined ? null : join(pagesDirPath(root), `${currentHome.id}.md`);
  let targetText: string;
  let homeText: string | null = null;
  try {
    targetText = await readFile(targetFile, 'utf8');
    if (homeFile !== null) {
      homeText = await readFile(homeFile, 'utf8');
    }
  } catch (error) {
    return ioFailure(error);
  }
  const written: { readonly file: string; readonly original: string }[] = [];
  try {
    await writeTextAtomic(
      targetFile,
      writeFrontMatter(parsedTarget.data, readFrontMatterBody(targetText)),
    );
    written.push({ file: targetFile, original: targetText });
    if (parsedHome !== null && homeFile !== null && homeText !== null) {
      await writeTextAtomic(
        homeFile,
        writeFrontMatter(parsedHome.data, readFrontMatterBody(homeText)),
      );
      written.push({ file: homeFile, original: homeText });
    }
    await writeProjectDocument(root, parsedProject.data);
  } catch (error) {
    // 补偿：按逆序尽力恢复全部已写文件（同锁内），避免首个恢复报错中断后续文件恢复。
    const recoveryErrors: unknown[] = [];
    for (const entry of [...written].reverse()) {
      try {
        await writeTextAtomic(entry.file, entry.original);
      } catch (restoreError) {
        recoveryErrors.push(restoreError);
      }
    }
    if (recoveryErrors.length > 0) {
      return ioFailure(
        new Error('首页切换失败，部分文件恢复未完成', {
          cause: new AggregateError([error, ...recoveryErrors]),
        }),
      );
    }
    return ioFailure(error);
  }
  deps.onFilesWritten([
    `${PAGES_REL_PREFIX}/${target.id}.md`,
    ...(currentHome === undefined ? [] : [`${PAGES_REL_PREFIX}/${currentHome.id}.md`]),
    PROJECT_FILE_NAME,
  ]);
  return {
    ok: true,
    value: {
      id: target.id,
      previousHomeId: currentHome === undefined ? null : currentHome.id,
    },
  };
}

async function pageWriteOptions(
  root: string,
): Promise<{ waitSeconds: number; purpose?: 'block-project' }> {
  const document = await readProjectDocument(root);
  return {
    waitSeconds: 0,
    ...(document.ok && document.value.kind === 'v2' ? { purpose: 'block-project' as const } : {}),
  };
}

function projectSchema(
  project: Project | ProjectV2,
): typeof ProjectSchema | typeof ProjectV2Schema {
  return project.schemaVersion === 2 ? ProjectV2Schema : ProjectSchema;
}

async function writeProjectDocument(root: string, project: Project | ProjectV2): Promise<void> {
  if (project.schemaVersion === 2) await writeProjectV2(root, project);
  else await writeProject(root, project);
}

/**
 * 内容写入口的版本门（W16 S7 P3 G01，ADR-0078 / D-227，data-model.md §11.3-5）：
 * v1 项目维持只读——页面生命周期五路（建页 / 复制页 / 结构 / 地址 / 删页）与作品 /
 * 合集删除两路在产品写锁内、基于**这次锁内读盘**的当前 `project.json` 判版本，
 * 非 v2 一律 `precondition / invalid-state`（path 由调用方按目标实体相对路径给出：
 * 带 id 路由用目标文件路径，新建未生成 id 用 `project.json`）。判定不用 open 缓存，
 * 也不用 `pageWriteOptions` 锁外那次只为选锁用途的读；拒绝先于任何新文件/目录、
 * 页排序/导航/地址联动、回收区记录与 `onFilesWritten`。读盘抛错走既有 env 信封，
 * 读不出文档（未来版本）或不是 v2 一律版本拒绝——语义与 state.ts 的保存门一致
 * 但不共享实现（不跨模块引私有门）。只服务本文件的页面生命周期、两路删除与
 * 两路创建写入口（Q03 开放后：`createWork` / `createCollection` 已接入 `pageWriteOptions`
 * 的 `block-project` 用途并在锁内使用 `loadContentTolerant` 放行合法 v2 写入，v1 仍只读）。
 */
async function contentWriteVersionGate(
  root: string,
  rejectPath: string,
): Promise<StudioFailure | null> {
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

async function withPageFileRollback<T>(
  pathsToSnapshot: readonly string[],
  run: () => Promise<T>,
): Promise<T> {
  const uniquePaths = Array.from(new Set(pathsToSnapshot));
  const snapshots = await Promise.all(uniquePaths.map((p) => readDeleteSnapshot(p)));
  try {
    return await run();
  } catch (error) {
    const recoveryErrors: string[] = [];
    for (const snap of [...snapshots].reverse()) {
      try {
        if (snap.existed && snap.content !== null) {
          await mkdir(dirname(snap.absPath), { recursive: true });
          await writeTextAtomic(snap.absPath, snap.content);
        } else if (!snap.existed) {
          await unlinkWithRetry(snap.absPath).catch((unlinkErr: unknown) => {
            if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
              throw unlinkErr;
            }
          });
        }
      } catch (restoreError) {
        recoveryErrors.push(`${snap.absPath}: ${describe(restoreError)}`);
      }
    }
    if (recoveryErrors.length > 0) {
      throw new Error(`${describe(error)} (rollback errors: ${recoveryErrors.join('; ')})`, {
        cause: error,
      });
    }
    throw error;
  }
}

async function loadPageLayers(
  root: string,
): Promise<
  | { ok: true; layers: { project: Project | ProjectV2; pages: readonly (Page | PageV2)[] } }
  | { ok: false; failure: Failure }
> {
  const document = await readProjectDocument(root);
  if (!document.ok)
    return { ok: false, failure: { errorKind: 'diagnostics', diagnostics: document.diagnostics } };
  if (document.value.kind === 'v1') return loadLayersTolerant(root);
  const tolerant = await readPageDocumentsTolerant(root);
  return {
    ok: true,
    layers: { project: document.value.value, pages: tolerant.pages.map((entry) => entry.value) },
  };
}

export interface BatchUpdateAssetsInput {
  readonly ids: readonly string[];
  readonly rating?: AssetRating;
  readonly pickFlag?: AssetPickFlag;
  readonly locationName?: Readonly<Record<string, string>>;
  readonly text?: Readonly<Record<string, string>>;
}

export interface BatchUpdateAssetsPayload {
  readonly updatedIds: readonly string[];
}

function mergeLocalizedPatch(
  existing: unknown,
  patch: Readonly<Record<string, string>>,
  dropEmptyKeys: boolean,
): Record<string, string> {
  const base: Record<string, string> = {};
  if (typeof existing === 'object' && existing !== null && !Array.isArray(existing)) {
    for (const [locale, value] of Object.entries(existing as Record<string, unknown>)) {
      if (typeof value === 'string') {
        base[locale] = value;
      }
    }
  }
  for (const [locale, rawValue] of Object.entries(patch)) {
    const trimmed = rawValue.trim();
    if (dropEmptyKeys && trimmed === '') {
      delete base[locale];
    } else {
      base[locale] = dropEmptyKeys ? trimmed : rawValue;
    }
  }
  return base;
}

/** —— POST /api/content/assets/batch：持锁批量修改素材星级 / 旗标 / 地点 / 图注（ADR-0102）—— */
export async function batchUpdateAssets(
  root: string | null,
  input: BatchUpdateAssetsInput,
  deps: ImportDeps,
): Promise<ContentResult<BatchUpdateAssetsPayload>> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  const uniqueIds = [...new Set(input.ids)];
  if (uniqueIds.length === 0) {
    return usageFailureOf('ids', 'non-empty ULID[]', '[]');
  }
  for (const id of uniqueIds) {
    if (!ID_PATTERN.test(id)) {
      return idShapeFailure(id);
    }
  }
  if (
    input.rating === undefined &&
    input.pickFlag === undefined &&
    input.locationName === undefined &&
    input.text === undefined
  ) {
    return usageFailureOf('patch', 'rating | pickFlag | locationName | text', 'empty');
  }

  return runSerialized(deps, async () => {
    let lockOptions: { waitSeconds: number; purpose?: 'block-project' };
    try {
      lockOptions = await pageWriteOptions(root);
    } catch (error) {
      return ioFailure(error);
    }

    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      lockOptions,
      async (): Promise<ContentResult<BatchUpdateAssetsPayload>> => {
        const gate = await contentWriteVersionGate(root, ASSETS_INDEX_REL);
        if (gate !== null) {
          return gate;
        }
        const indexFile = join(root, ASSETS_INDEX_REL);
        let rawList: unknown[];
        try {
          const parsedJson: unknown = JSON.parse(
            (await readFile(indexFile, 'utf8')).replace(/^\uFEFF/u, ''),
          );
          if (!Array.isArray(parsedJson)) {
            return schemaFailure(ASSETS_INDEX_REL, {
              issues: [{ code: 'schema.invalid', path: [] }],
            });
          }
          rawList = parsedJson;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return preconditionFailure('invalid-state', ASSETS_INDEX_REL);
          }
          if (error instanceof SyntaxError) {
            return schemaFailure(ASSETS_INDEX_REL, {
              issues: [{ code: 'schema.invalid', path: [] }],
            });
          }
          return ioFailure(error);
        }

        const idIndexMap = new Map<string, number>();
        rawList.forEach((entry, idx) => {
          if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
            const entryId = (entry as Record<string, unknown>)['id'];
            if (typeof entryId === 'string') {
              idIndexMap.set(entryId, idx);
            }
          }
        });

        for (const id of uniqueIds) {
          if (!idIndexMap.has(id)) {
            return failureOf({
              errorKind: 'precondition',
              precondition: { reason: 'not-found', path: ASSETS_INDEX_REL },
            });
          }
        }

        const nextList: Asset[] = [];
        for (let i = 0; i < rawList.length; i += 1) {
          const parsedEntry = AssetSchema.safeParse(rawList[i]);
          if (!parsedEntry.success) {
            return schemaFailure(ASSETS_INDEX_REL, parsedEntry.error);
          }
          nextList.push(parsedEntry.data);
        }

        for (const id of uniqueIds) {
          const idx = idIndexMap.get(id)!;
          const current = nextList[idx]!;
          const updated: Record<string, unknown> = { ...current };
          if (input.rating !== undefined) {
            updated['rating'] = input.rating;
          }
          if (input.pickFlag !== undefined) {
            updated['pickFlag'] = input.pickFlag;
          }
          if (input.locationName !== undefined) {
            const mergedLoc = mergeLocalizedPatch(current.locationName, input.locationName, true);
            if (Object.keys(mergedLoc).length === 0) {
              delete updated['locationName'];
            } else {
              updated['locationName'] = mergedLoc;
            }
          }
          if (input.text !== undefined) {
            updated['text'] = mergeLocalizedPatch(current.text, input.text, false);
          }
          const validated = AssetSchema.safeParse(updated);
          if (!validated.success) {
            return schemaFailure(ASSETS_INDEX_REL, validated.error);
          }
          nextList[idx] = validated.data;
        }

        try {
          await writeAssetsIndex(root, nextList);
        } catch (error) {
          return ioFailure(error);
        }
        deps.onFilesWritten([ASSETS_INDEX_REL]);
        deps.bumpRevision?.();
        return { ok: true, value: { updatedIds: uniqueIds } };
      },
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

export type BatchCreateWorksInput =
  | { readonly mode: 'single'; readonly assetIds: readonly string[] }
  | {
      readonly mode: 'series';
      readonly assetIds: readonly string[];
      readonly title?: string;
      readonly coverAssetId?: string | null;
    };

export interface BatchCreateWorksPayload {
  readonly createdIds: readonly string[];
  readonly skippedAssetIds: readonly string[];
}

/** —— POST /api/content/works/batch-create：持锁批量生成单作或合并新组照（ADR-0102）—— */
export async function batchCreateWorks(
  root: string | null,
  input: BatchCreateWorksInput,
  deps: ImportDeps,
): Promise<ContentResult<BatchCreateWorksPayload>> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  const uniqueAssetIds = [...new Set(input.assetIds)];
  if (uniqueAssetIds.length === 0) {
    return usageFailureOf('assetIds', 'non-empty ULID[]', '[]');
  }
  for (const id of uniqueAssetIds) {
    if (!ID_PATTERN.test(id)) {
      return idShapeFailure(id);
    }
  }
  // W-20：批量建组照若显式传入 title，必须 trim 后为 1–20 个字素（I-03）。
  if (input.mode === 'series' && input.title !== undefined) {
    const trimmedTitle = input.title.trim();
    const titleLen = graphemeCount(trimmedTitle);
    if (titleLen === 0 || titleLen > TITLE_MAX_GRAPHEMES) {
      return usageFailureOf('title', 'trim 后 1–20 个字素（I-03）', `${titleLen} 个字素`);
    }
  }

  return runSerialized(deps, async () => {
    let lockOptions: { waitSeconds: number; purpose?: 'block-project' };
    try {
      lockOptions = await pageWriteOptions(root);
    } catch (error) {
      return ioFailure(error);
    }

    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      lockOptions,
      async (): Promise<ContentResult<BatchCreateWorksPayload>> => {
        let projectDocument: Awaited<ReturnType<typeof readProjectDocument>>;
        try {
          projectDocument = await readProjectDocument(root);
        } catch (error) {
          return ioFailure(error);
        }
        if (!projectDocument.ok || projectDocument.value.kind !== 'v2') {
          return preconditionFailure('invalid-state', PROJECT_FILE_NAME);
        }
        const project = projectDocument.value.value;

        let content: Awaited<ReturnType<typeof loadContentTolerant>>;
        try {
          content = await loadContentTolerant(root, { skipPages: true, includeAssetBytes: false });
        } catch (error) {
          return ioFailure(error);
        }
        const assetMap = new Map(content.value.assets.map((asset) => [asset.id, asset]));
        if (uniqueAssetIds.some((id) => !assetMap.has(id))) {
          return failureOf({
            errorKind: 'precondition',
            precondition: { reason: 'not-found', path: ASSETS_INDEX_REL },
          });
        }

        // W-07：跨全部在册单图作品（含 withdrawn: true）跳过已占用资产，避免产生 CHK-05 冲突。
        const ownedSingleAssetIds = new Set(
          content.value.works.flatMap((work) => (work.kind === 'single' ? [work.assetId] : [])),
        );

        const newWorks: {
          readonly path: string;
          readonly rel: string;
          readonly content: string;
          readonly id: string;
        }[] = [];
        const skippedAssetIds: string[] = [];

        if (input.mode === 'single') {
          for (const assetId of uniqueAssetIds) {
            if (ownedSingleAssetIds.has(assetId)) {
              skippedAssetIds.push(assetId);
              continue;
            }
            const workId = deps.newId();
            const asset = assetMap.get(assetId)!;
            const parsed = WorkSchema.safeParse({
              id: workId,
              kind: 'single',
              // W-20：自动派生标题按 20 字素截断。
              title: truncateTitleGraphemes(asset.title),
              assetId,
              text: {},
              customFields: [],
              createdAt: deps.now().toISOString(),
            });
            if (!parsed.success) {
              return schemaFailure(`${WORKS_REL_PREFIX}/${workId}.md`, parsed.error);
            }
            const workFile = join(worksDirPath(root), `${workId}.md`);
            newWorks.push({
              id: workId,
              path: workFile,
              rel: toPosix(relative(root, workFile)),
              content: writeFrontMatter(parsed.data, ''),
            });
          }
        } else {
          if (
            input.coverAssetId !== undefined &&
            input.coverAssetId !== null &&
            !uniqueAssetIds.includes(input.coverAssetId)
          ) {
            return failureOf({
              errorKind: 'precondition',
              precondition: { reason: 'cover-not-in-members' },
            });
          }
          const workId = deps.newId();
          const seriesTitle =
            input.title !== undefined ? input.title.trim() : SERIES_UNTITLED_TITLE;
          const parsed = WorkSchema.safeParse({
            id: workId,
            kind: 'series',
            title: seriesTitle,
            members: uniqueAssetIds,
            coverAssetId: input.coverAssetId ?? null,
            sceneNotes: {},
            text: {},
            customFields: [],
            createdAt: deps.now().toISOString(),
          });
          if (!parsed.success) {
            return schemaFailure(`${WORKS_REL_PREFIX}/${workId}.md`, parsed.error);
          }
          const workFile = join(worksDirPath(root), `${workId}.md`);
          newWorks.push({
            id: workId,
            path: workFile,
            rel: toPosix(relative(root, workFile)),
            content: writeFrontMatter(parsed.data, ''),
          });
        }

        if (newWorks.length > 0) {
          // W-06：同锁为本批新建作品跨全部语言分配无冲突地址。
          const nextAddresses = allocateWorkAddresses(
            project,
            newWorks.map((item) => item.id),
          );
          if (nextAddresses === null) {
            return preconditionFailure('invalid-state', PROJECT_FILE_NAME);
          }
          const parsedProject = ProjectV2Schema.safeParse({ ...project, addresses: nextAddresses });
          if (!parsedProject.success) {
            return schemaFailure(PROJECT_FILE_NAME, parsedProject.error);
          }

          // W-48：任一作品或 project.json 写失败时逆序用 unlinkWithRetry 回滚全部已落盘新作品文件。
          const writtenPaths: string[] = [];
          try {
            for (const item of newWorks) {
              await writeTextAtomic(item.path, item.content);
              writtenPaths.push(item.path);
            }
            await writeProjectV2(root, parsedProject.data);
          } catch (error) {
            const recoveryErrors: unknown[] = [];
            for (const path of [...writtenPaths].reverse()) {
              try {
                await unlinkWithRetry(path);
              } catch (rollbackError) {
                if ((rollbackError as NodeJS.ErrnoException).code !== 'ENOENT') {
                  recoveryErrors.push(rollbackError);
                }
              }
            }
            if (recoveryErrors.length > 0) {
              return ioFailure(
                new Error('批量创建失败，部分作品文件回滚未完成', {
                  cause: new AggregateError([error, ...recoveryErrors]),
                }),
              );
            }
            return ioFailure(error);
          }
          deps.onFilesWritten([...newWorks.map((item) => item.rel), PROJECT_FILE_NAME]);
          deps.bumpRevision?.();
        }

        return {
          ok: true,
          value: {
            createdIds: newWorks.map((item) => item.id),
            skippedAssetIds,
          },
        };
      },
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

export interface RemoveFromCollectionInput {
  readonly collectionId: string;
  readonly workIds: readonly string[];
}

export interface RemoveFromCollectionPayload {
  readonly collectionId: string;
  readonly removedIds: readonly string[];
  readonly memberCount: number;
}

/** —— POST /api/content/collection/remove：持锁将选中作品移出指定合集（ADR-0102）—— */
export async function removeWorksFromCollection(
  root: string | null,
  input: RemoveFromCollectionInput,
  deps: ImportDeps,
): Promise<ContentResult<RemoveFromCollectionPayload>> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  if (!ID_PATTERN.test(input.collectionId)) {
    return idShapeFailure(input.collectionId);
  }
  const uniqueWorkIds = [...new Set(input.workIds)];
  if (uniqueWorkIds.length === 0) {
    return usageFailureOf('workIds', 'non-empty ULID[]', '[]');
  }
  // W-52：校验每个 workId 均为合法 ULID。
  for (const workId of uniqueWorkIds) {
    if (!ID_PATTERN.test(workId)) {
      return idShapeFailure(workId);
    }
  }

  return runSerialized(deps, async () => {
    let lockOptions: { waitSeconds: number; purpose?: 'block-project' };
    try {
      lockOptions = await pageWriteOptions(root);
    } catch (error) {
      return ioFailure(error);
    }

    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      lockOptions,
      async (): Promise<ContentResult<RemoveFromCollectionPayload>> => {
        const gate = await contentWriteVersionGate(root, COLLECTIONS_INDEX_REL);
        if (gate !== null) {
          return gate;
        }
        let rawText: string;
        let rawList: unknown[];
        try {
          rawText = await readFile(collectionsFilePath(root), 'utf8');
          const parsedJson: unknown = JSON.parse(rawText.replace(/^\uFEFF/u, ''));
          if (!Array.isArray(parsedJson)) {
            return schemaFailure(COLLECTIONS_INDEX_REL, {
              issues: [{ code: 'schema.invalid', path: [] }],
            });
          }
          rawList = parsedJson;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return preconditionFailure('invalid-state', COLLECTIONS_INDEX_REL);
          }
          if (error instanceof SyntaxError) {
            return schemaFailure(COLLECTIONS_INDEX_REL, {
              issues: [{ code: 'schema.invalid', path: [] }],
            });
          }
          return ioFailure(error);
        }

        const targetIdx = rawList.findIndex(
          (entry) =>
            typeof entry === 'object' &&
            entry !== null &&
            !Array.isArray(entry) &&
            (entry as Record<string, unknown>)['id'] === input.collectionId,
        );
        if (targetIdx < 0) {
          return failureOf({
            errorKind: 'precondition',
            precondition: { reason: 'not-found', path: COLLECTIONS_INDEX_REL },
          });
        }
        const targetParsed = CollectionSchema.safeParse(rawList[targetIdx]);
        if (!targetParsed.success) {
          return schemaFailure(COLLECTIONS_INDEX_REL, targetParsed.error);
        }
        if (targetParsed.data.withdrawn) {
          return failureOf({
            errorKind: 'precondition',
            precondition: { reason: 'not-found', path: COLLECTIONS_INDEX_REL },
          });
        }

        const removeSet = new Set(uniqueWorkIds);
        const removedIds = targetParsed.data.workIds.filter((id) => removeSet.has(id));
        const nextWorkIds = targetParsed.data.workIds.filter((id) => !removeSet.has(id));
        const nextCollection = CollectionSchema.safeParse({
          ...targetParsed.data,
          workIds: nextWorkIds,
        });
        if (!nextCollection.success) {
          return schemaFailure(COLLECTIONS_INDEX_REL, nextCollection.error);
        }

        if (removedIds.length > 0) {
          const nextList = rawList.map((entry, idx) =>
            idx === targetIdx ? nextCollection.data : entry,
          );
          try {
            await writeTextAtomic(collectionsFilePath(root), canonicalJson(nextList));
          } catch (error) {
            return ioFailure(error);
          }
          deps.onFilesWritten([COLLECTIONS_INDEX_REL]);
          deps.bumpRevision?.();
        }

        return {
          ok: true,
          value: {
            collectionId: input.collectionId,
            removedIds,
            memberCount: nextWorkIds.length,
          },
        };
      },
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}

/** —— POST /api/media-protection/reapply：按当前配置重绘 assets/public 派生图（原片只读不改）—— */
export async function reapplyProjectMediaProtection(
  root: string | null,
  deps: Pick<ImportDeps, 'appVersion'> &
    Partial<Pick<ImportDeps, 'onFilesWritten' | 'serializeWrite' | 'bumpRevision'>>,
): Promise<ContentResult<ReapplyProtectionSummary>> {
  if (root === null) {
    return preconditionFailure('not-a-project');
  }
  return runSerialized(deps, async () => {
    const initialDoc = await readProjectDocument(root);
    if (!initialDoc.ok || initialDoc.value.kind !== 'v2') {
      return preconditionFailure('invalid-state', PROJECT_FILE_NAME);
    }
    const outcome = await withWriteLock(
      root,
      { appVersion: deps.appVersion },
      { waitSeconds: 0, purpose: 'block-project' },
      async (): Promise<ContentResult<ReapplyProtectionSummary>> => {
        const document = await readProjectDocument(root);
        if (!document.ok || document.value.kind !== 'v2') {
          return preconditionFailure('invalid-state', PROJECT_FILE_NAME);
        }
        try {
          const content = await loadContentTolerant(root, {
            skipPages: true,
            includeAssetBytes: false,
          });
          deps.onFilesWritten?.(
            content.value.assets.map((asset) => `assets/public/${asset.sha256}`),
          );
          const summary = await ensureProjectProtectedVariants(
            root,
            document.value.value,
            content.value.assets,
            content.value.works,
          );
          return { ok: true, value: summary };
        } catch (error) {
          return ioFailure(error);
        }
      },
    );
    if (!outcome.ok) {
      return failureOf(outcome.failure);
    }
    return outcome.value;
  });
}
