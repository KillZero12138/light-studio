/**
 * `content` / `link` 写入命令的共享机制（ADR-0037 §2.3 / skill-commands.md §7）。
 *
 * 本文件不实现任何命令：只放「一次调用 = 一个意图 = 一次提交」的收尾动作与失败映射。
 * 与 `build-shared.ts` 的分工同理——命令编排留在各命令文件，提交与 git 失败翻译在这里。
 *
 * 两条硬规则：
 * 1. 提交信息由 `@psb/git-service` 的 `formatCommitMessage` 生成：subject
 *    `psb <command>: <summary>`、正文 `- <key>: <value>`、无时间戳无随机串（§7）；
 * 2. 只 stage 本次改动点名的路径（`paths`），不碰工作区里别人的未提交改动。
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { LIMITS, graphemeCount } from '@psb/checks';
import {
  MediaProtectionSettingsSchema,
  RESERVED_ADDRESSES,
  type Diagnostic,
  type MediaProtectionSettings,
  type PageKind,
  type ProjectV2,
} from '@psb/core-schema';
import {
  GitServiceError,
  createGitService,
  formatCommitMessage,
  gitStatus,
} from '@psb/git-service';
import { createDiagnostic } from '@psb/validation';

import {
  PROJECT_FILE_NAME,
  readProjectDocument,
  renameWithRetry,
  unlinkWithRetry,
  writeTextAtomic,
} from '@psb/project-io';

import { envError, internalError, preconditionError, type CliFailure } from '../errors.js';
import { reconcilePendingHistory } from '../import-pending.js';

/** 提交动作的结果：`commitId: null` = 没有可提交的改动或 `--no-commit`。 */
export type CommitAttempt =
  | { readonly ok: true; readonly commitId: string | null }
  | { readonly ok: false; readonly failure: CliFailure };

/**
 * 收尾提交（§7）。
 *
 * `paths` 在工作区里没有变化时不提交——空 commit 是幂等性最容易被破坏的地方（§6）。
 * `--no-commit` 直接跳过。
 */
export async function commitChanges(options: {
  readonly root: string;
  /** 提交 subject 的命令名（如 `content work delete`；多词小写由 formatCommitMessage 校验）。 */
  readonly command: string;
  readonly summary: string;
  readonly details?: Readonly<Record<string, string | number>>;
  /** 本次改动点名的路径（POSIX 相对项目根）；`.trash/` 不在其中（不进 Git）。 */
  readonly paths: readonly string[];
  readonly noCommit: boolean;
}): Promise<CommitAttempt> {
  if (options.noCommit) {
    return { ok: true, commitId: null };
  }
  // 兜底：任何写命令的提交都不得把「HEAD 已记录、index 未对齐」的残留删除带走。
  const pendingGate = await pendingHistoryGate(options.root);
  if (pendingGate !== null) {
    return { ok: false, failure: pendingGate };
  }
  try {
    const status = await gitStatus(options.root);
    if (!status.ok) {
      return { ok: false, failure: envError({ reason: 'git-nonzero' }) };
    }
    const dirty = new Set([
      ...status.value.staged,
      ...status.value.unstaged,
      ...status.value.untracked,
    ]);
    const touched = options.paths.filter((path) => dirty.has(path));
    if (touched.length === 0) {
      return { ok: true, commitId: null };
    }

    const message = formatCommitMessage({
      command: options.command,
      summary: options.summary,
      ...(options.details === undefined ? {} : { details: options.details }),
    });
    const service = createGitService(options.root);
    const committed = await service.commit({ message, paths: touched });
    if (!committed.ok) {
      // `.git/index.lock` 冲突不是重试信号（§7）：env/git-index-locked，退出码 4。
      return { ok: false, failure: envError({ reason: 'git-index-locked' }) };
    }
    return { ok: true, commitId: committed.value.id };
  } catch (error) {
    return { ok: false, failure: gitFailureOf(error) };
  }
}

/** git 异常 → env（§3.4 的封闭 reason 集）。 */
export function gitFailureOf(error: unknown): CliFailure {
  if (error instanceof GitServiceError) {
    const tail = error.stderr.trim();
    return envError({
      reason: tail.includes('index.lock') ? 'git-index-locked' : 'git-nonzero',
      ...(error.exitCode === null ? {} : { exitCode: error.exitCode }),
      ...(tail === '' ? {} : { stderrTail: tail.slice(-2000) }),
    });
  }
  return internalError('content.git');
}

/** IO 异常 → env（磁盘满单独给 reason，其余 io-error；§3.4）。 */
export function ioFailureOf(error: unknown): CliFailure {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOSPC') {
    return envError({ reason: 'disk-full' });
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return envError({ reason: 'permission-denied' });
  }
  return envError({
    reason: 'io-error',
    ...(error instanceof Error ? { stderrTail: error.message } : {}),
  });
}

/**
 * W16 S7 P3 · CLI 源文件写入口只读门（W03/W04，ADR-0078 / D-227、
 * data-model.md §11.3-5、skill-commands.md §12 W16 增补前半）。
 *
 * 只由 `content` / `link` 的写命令在 `withWriteLock` 回调的**首个业务步骤**调用：
 * v1 项目（以及读不出 / 版本过高的 `project.json`）一律拒绝源文件写入；只有
 * `readProjectDocument` 判定为合法 v2 才放行到原业务代码。
 *
 * W16 F1-02 起，`content collection create` 与 `content work create` 已在命令层
 * 定向放行合法 v2（传 `purpose: 'block-project'` 取锁）；delete / trash / link 等
 * 其余写入仍由上游 `versionGate`（supported = 1）在取锁前拒绝，本函数行为不变。
 *
 * 失败复用既有构造：`precondition / invalid-state / project.json`（退出码 2）；
 * 读盘异常走 `ioFailureOf` → `env / io-error`（退出码 4）。不新增诊断 code。
 */
export async function cliSourceWriteGate(root: string): Promise<CliFailure | null> {
  let document: Awaited<ReturnType<typeof readProjectDocument>>;
  try {
    document = await readProjectDocument(root);
  } catch (error) {
    return ioFailureOf(error);
  }
  if (!document.ok || document.value.kind !== 'v2') {
    return preconditionError('invalid-state', PROJECT_FILE_NAME);
  }
  return null;
}

/**
 * 待对齐状态门（W16 F1-02 第四轮，ADR-0084）：HEAD 已记录本次导入、真实 index
 * 尚未对齐时，任何产品提交都必须先经过这里。
 *
 * 只有当前暂存条目仍是故障遗留、且工作目录未被改动时才自动对齐；用户暂存或
 * 外部 HEAD 变化一律保留现场，返回 `precondition / invalid-state / <路径>`（退出 2），
 * 调用方必须在写任何文件之前阻断。Git 层失败返回 env（锁冲突仍是
 * `git-index-locked`，退出 4）。无标记时零行为变化。
 */
export async function pendingHistoryGate(root: string): Promise<CliFailure | null> {
  const pending = await reconcilePendingHistory(root);
  if (pending.ok) {
    return null;
  }
  if (pending.kind === 'conflict') {
    return preconditionError('invalid-state', pending.path ?? 'content/assets.json');
  }
  return envError({
    reason: pending.reason === 'index-lock' ? 'git-index-locked' : 'git-nonzero',
    ...(pending.detail === '' ? {} : { stderrTail: pending.detail.slice(-2000) }),
  });
}

/**
 * 删除被拦时的既有诊断 code 组装（ADR-0037 §2.4.2：零新增 code）。
 *
 * `work.missing` 的 `field` 是引用位置（diagnostics.md §6.2），本批约定的机器格式：
 * `content/pages/<pageId>.md#module.source.workIds`——路径 + 引用通道，可定位可去重。
 */
export function workMissingDiagnostics(workId: string, pageIds: readonly string[]): Diagnostic[] {
  return pageIds.map((pageId) =>
    createDiagnostic({
      code: 'work.missing',
      params: {
        workId,
        field: `content/pages/${pageId}.md#module.source.workIds`,
      },
      target: { kind: 'work', id: workId },
    }),
  );
}

/** `collection.delete_blocked_by_page`（仍被 follow 模块引用，I-11）。 */
export function collectionBlockedByPageDiagnostic(
  collectionId: string,
  pageIds: readonly string[],
): Diagnostic {
  return createDiagnostic({
    code: 'collection.delete_blocked_by_page',
    params: { collectionId, count: pageIds.length, ids: pageIds.join(',') },
    target: { kind: 'collection', id: collectionId },
  });
}

/** `collection.has_children`（删除父合集前子合集未安置，M05-R01 异常分支）。 */
export function collectionHasChildrenDiagnostic(
  collectionId: string,
  childIds: readonly string[],
): Diagnostic {
  return createDiagnostic({
    code: 'collection.has_children',
    params: { collectionId, count: childIds.length, ids: childIds.join(',') },
    target: { kind: 'collection', id: collectionId },
  });
}

// ===== 作品地址分配、地址/标题校验、多语言同步与原子磁盘回滚辅助（Wave 2） =====

const RESERVED_ADDRESS_SET = new Set(RESERVED_ADDRESSES.map((word) => word.toLowerCase()));
const SLUG_SEGMENT_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export function isReservedAddressSegment(segment: string): boolean {
  return RESERVED_ADDRESS_SET.has(segment.toLowerCase());
}

/** 计算新导航项的下一个唯一 `order` 值（基于 `max(order) + 1`）。 */
export function nextNavigationOrder(navigation: readonly { readonly order: number }[]): number {
  if (navigation.length === 0) {
    return 0;
  }
  return Math.max(...navigation.map((item) => item.order)) + 1;
}

/** 校验页面父子层级约束（禁止悬空、自环、祖先成环、撤下父页、home/detail-preset 父页或为 home/detail-preset 设置父页）。 */
export function validatePageParentHierarchy(
  pages: ReadonlyMap<
    string,
    { readonly kind: PageKind; readonly parentId: string | null; readonly withdrawn?: boolean }
  >,
  target: { readonly id: string; readonly kind: PageKind; readonly parentId: string | null },
): { readonly message: string; readonly details: Readonly<Record<string, unknown>> } | null {
  if (target.parentId === null) {
    return null;
  }
  if (target.kind === 'home' || target.kind === 'detail-preset') {
    return {
      message: `${target.kind} 页面不允许设置父页面`,
      details: { reason: 'invalid-parent', pageId: target.id, parentId: target.parentId },
    };
  }
  if (target.parentId === target.id) {
    return {
      message: '页面不能将自己设为父页面',
      details: { reason: 'parent-cycle', pageId: target.id, parentId: target.parentId },
    };
  }
  const parent = pages.get(target.parentId);
  if (parent === undefined) {
    return {
      message: `找不到父页面：${target.parentId}`,
      details: { reason: 'invalid-parent', pageId: target.id, parentId: target.parentId },
    };
  }
  if (parent.withdrawn === true) {
    return {
      message: `父页面已撤下，不能挂接子页面：${target.parentId}`,
      details: { reason: 'invalid-parent', pageId: target.id, parentId: target.parentId },
    };
  }
  if (parent.kind === 'home' || parent.kind === 'detail-preset') {
    return {
      message: `${parent.kind} 页面不允许作为父页面`,
      details: { reason: 'invalid-parent', pageId: target.id, parentId: target.parentId },
    };
  }
  const visited = new Set<string>([target.id]);
  let cursor: string | null = target.parentId;
  while (cursor !== null) {
    if (visited.has(cursor)) {
      return {
        message: '页面父子关系存在循环引用',
        details: { reason: 'parent-cycle', pageId: target.id, parentId: target.parentId },
      };
    }
    visited.add(cursor);
    const node = pages.get(cursor);
    if (node === undefined) {
      break;
    }
    cursor = node.parentId;
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickDefinedEntries(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** 仅提取调用方显式传入的 `mediaProtection` 子字段，避免 Zod 默认值覆盖已有配置。 */
export function extractRawMediaProtectionPatch(
  rawPatch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawPatch)) {
    if (value === undefined) {
      continue;
    }
    if (key === 'watermark' || key === 'antiTheft') {
      out[key] = isPlainRecord(value) ? pickDefinedEntries(value) : value;
    } else if (key === 'exifFrame') {
      if (isPlainRecord(value)) {
        const framePatch = pickDefinedEntries(value);
        if (isPlainRecord(value['fields'])) {
          framePatch['fields'] = pickDefinedEntries(value['fields']);
        }
        out[key] = framePatch;
      } else {
        out[key] = value;
      }
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** 按调用方显式传入的子键深合并 `mediaProtection`，再做 Schema 校验（保留未传子字段）。 */
export function mergeMediaProtectionPatch(
  existing: MediaProtectionSettings | undefined,
  rawPatch: Record<string, unknown>,
):
  | { readonly ok: true; readonly value: MediaProtectionSettings }
  | {
      readonly ok: false;
      readonly issues: readonly {
        readonly code: string;
        readonly path: readonly PropertyKey[];
        readonly message: string;
      }[];
    } {
  const partial = extractRawMediaProtectionPatch(rawPatch);
  const merged: Record<string, unknown> = { ...(existing ?? {}) };
  if ('watermark' in partial) {
    merged['watermark'] = isPlainRecord(partial['watermark'])
      ? { ...(existing?.watermark ?? {}), ...partial['watermark'] }
      : partial['watermark'];
  }
  if ('antiTheft' in partial) {
    merged['antiTheft'] = isPlainRecord(partial['antiTheft'])
      ? { ...(existing?.antiTheft ?? {}), ...partial['antiTheft'] }
      : partial['antiTheft'];
  }
  if ('exifFrame' in partial) {
    if (isPlainRecord(partial['exifFrame'])) {
      const incomingFrame = partial['exifFrame'];
      const nextFrame: Record<string, unknown> = {
        ...(existing?.exifFrame ?? {}),
        ...incomingFrame,
      };
      if ('fields' in incomingFrame) {
        nextFrame['fields'] = isPlainRecord(incomingFrame['fields'])
          ? { ...(existing?.exifFrame?.fields ?? {}), ...incomingFrame['fields'] }
          : incomingFrame['fields'];
      }
      merged['exifFrame'] = nextFrame;
    } else {
      merged['exifFrame'] = partial['exifFrame'];
    }
  }
  const parsed = MediaProtectionSettingsSchema.safeParse(merged);
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues };
  }
  return { ok: true, value: parsed.data };
}

/** 返回首个未被占用的地址：优先基地址 `base`，冲突时依次尝试 `${base}-2`、`${base}-3`... */
export function nextFreeAddress(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) {
    return base;
  }
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${String(suffix)}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}

/**
 * 为作品在所有声明语言下分配确定性且无冲突的 `project.addresses[locale][workId]`
 * （`work-${workId.toLowerCase()}`，冲突时递增 `-2`、`-3`）。已有地址保持不变。
 */
export function allocateWorkAddresses(
  project: ProjectV2,
  workId: string,
): { readonly project: ProjectV2; readonly changed: boolean } {
  const base = `work-${workId.toLowerCase()}`;
  const locales =
    project.site.locales.length > 0 ? project.site.locales : [project.site.sourceLocale];
  let changed = false;
  const nextAddresses: Record<string, Record<string, string>> = { ...project.addresses };
  for (const locale of locales) {
    const existingTable = nextAddresses[locale];
    if (existingTable?.[workId] !== undefined) {
      continue;
    }
    const table: Record<string, string> = { ...(existingTable ?? {}) };
    const taken = new Set(Object.values(table));
    table[workId] = nextFreeAddress(base, taken);
    nextAddresses[locale] = table;
    changed = true;
  }
  if (!changed) {
    return { project, changed: false };
  }
  return {
    project: {
      ...project,
      addresses: nextAddresses,
    },
    changed: true,
  };
}

export interface AddressValidationTarget {
  readonly entityId: string;
  readonly kind: 'work' | 'page';
  readonly pageKind?: 'home' | 'about' | 'gallery' | 'custom' | 'detail-preset';
  readonly parentId?: string | null;
}

/**
 * 校验单条多语地址映射是否满足 I-01/I-02/I-07、保留字首段检查、声明语言检查与首页 index 保护。
 * 通过返回 `null`，失败返回可读错误说明与结构化 reason。
 */
export function validateAddressEntry(options: {
  readonly project: ProjectV2;
  readonly target: AddressValidationTarget;
  readonly locale: string;
  readonly slug: string;
}): { readonly message: string; readonly details: Readonly<Record<string, unknown>> } | null {
  const { project, target, locale, slug } = options;
  if (!project.site.locales.includes(locale)) {
    return {
      message: `地址语言 ${locale} 未在 project.site.locales 中声明`,
      details: { reason: 'undeclared-locale', locale, declared: project.site.locales },
    };
  }
  if (target.kind === 'page' && target.pageKind === 'home') {
    if (slug !== 'index') {
      return {
        message: '首页地址受保护，必须保持为 index',
        details: { reason: 'home-address-protected', locale, slug },
      };
    }
    return null;
  }
  const allowSlash = target.kind === 'page' && (target.parentId ?? null) !== null;
  if (!allowSlash && slug.includes('/')) {
    return {
      message:
        target.kind === 'work'
          ? `作品地址不允许包含斜杠 /：${slug}`
          : `根页面地址不允许包含斜杠 /：${slug}`,
      details: { reason: 'address-invalid-chars', locale, slug },
    };
  }
  const segments = allowSlash ? slug.split('/') : [slug];
  if (segments.some((seg) => !SLUG_SEGMENT_PATTERN.test(seg))) {
    return {
      message: `地址格式不合法（仅允许小写字母、数字与单连字符分段）：${slug}`,
      details: { reason: 'address-invalid-chars', locale, slug },
    };
  }
  if (graphemeCount(slug) > LIMITS.slugMaxGraphemes) {
    return {
      message: `地址长度超过上限（${String(LIMITS.slugMaxGraphemes)} 字素）：${slug}`,
      details: {
        reason: 'address-too-long',
        locale,
        slug,
        length: graphemeCount(slug),
        max: LIMITS.slugMaxGraphemes,
      },
    };
  }
  const firstSegment = (segments[0] ?? '').toLowerCase();
  if (RESERVED_ADDRESS_SET.has(firstSegment)) {
    return {
      message: `地址首段命中保留词「${firstSegment}」：${slug}`,
      details: { reason: 'address-reserved-word', locale, slug, reserved: firstSegment },
    };
  }
  if (target.kind === 'page' && target.parentId !== undefined && target.parentId !== null) {
    const parentSlug = project.addresses[locale]?.[target.parentId];
    if (parentSlug !== undefined && !slug.startsWith(`${parentSlug}/`)) {
      return {
        message: `子页面地址必须以父页面地址「${parentSlug}/」开头：${slug}`,
        details: {
          reason: 'address-parent-prefix-mismatch',
          locale,
          pageId: target.entityId,
          slug,
          parentSlug,
        },
      };
    }
  }
  const table = project.addresses[locale];
  if (table !== undefined) {
    for (const [ownerId, existingSlug] of Object.entries(table)) {
      if (ownerId !== target.entityId && existingSlug === slug) {
        return {
          message: `语言 ${locale} 下地址「${slug}」已被其他实体（${ownerId}）占用`,
          details: { reason: 'address-duplicate', locale, slug, conflictingEntityId: ownerId },
        };
      }
    }
  }
  return null;
}

/** 校验主标题/名称（非空且 ≤ 20 字素）。 */
export function validatePrimaryTitle(
  label: string,
  value: string,
): { readonly message: string; readonly details: Readonly<Record<string, unknown>> } | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return {
      message: `${label}不能为空`,
      details: { reason: 'empty-title', label },
    };
  }
  const length = graphemeCount(trimmed);
  if (length > LIMITS.titleMaxGraphemes) {
    return {
      message: `${label}超过长度上限（最多 ${String(LIMITS.titleMaxGraphemes)} 字，当前 ${String(length)} 字）`,
      details: { reason: 'title-too-long', label, length, max: LIMITS.titleMaxGraphemes },
    };
  }
  return null;
}

/** 校验多语言标题/名称映射中每一项（允许空串表示清除；非空项 ≤ 20 字素）。 */
export function validateLocalizedTitleEntries(
  label: string,
  map: Readonly<Record<string, string>>,
): { readonly message: string; readonly details: Readonly<Record<string, unknown>> } | null {
  for (const [locale, value] of Object.entries(map)) {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const length = graphemeCount(trimmed);
    if (length > LIMITS.titleMaxGraphemes) {
      return {
        message: `${label}.${locale} 超过长度上限（最多 ${String(LIMITS.titleMaxGraphemes)} 字，当前 ${String(length)} 字）`,
        details: {
          reason: 'title-too-long',
          label: `${label}.${locale}`,
          locale,
          length,
          max: LIMITS.titleMaxGraphemes,
        },
      };
    }
  }
  return null;
}

/**
 * 同步主标题/名称与多语言映射（ADR-0117 / W-26）：
 * - 仅改主标题且已有 localized 映射时，同步更新 `localized[sourceLocale]`，防止旧译名遮蔽主标题；
 * - 仅改 localized 且含 `sourceLocale` 非空值时，同步更新主标题；
 * - 两者同时提供时保留合并语义，且仅当 `sourceLocale` 原已存在于 localized 中时才将其与主标题对齐，
 *   避免在未指定源语言译名的新建场景中强行多写一个键。
 */
export function syncPrimaryAndLocalized(options: {
  readonly sourceLocale: string;
  readonly existingPrimary: string;
  readonly existingLocalized: Readonly<Record<string, string | undefined>> | undefined;
  readonly incomingPrimary?: string;
  readonly incomingLocalized?: Readonly<Record<string, string>>;
}): {
  readonly primary: string;
  readonly localized: Record<string, string> | undefined;
} {
  const { sourceLocale, existingPrimary, existingLocalized, incomingPrimary, incomingLocalized } =
    options;
  const baseLocalized: Record<string, string> = {};
  if (existingLocalized !== undefined) {
    for (const [loc, val] of Object.entries(existingLocalized)) {
      if (typeof val === 'string' && val.trim() !== '') {
        baseLocalized[loc] = val.trim();
      }
    }
  }
  const hadSourceLocale = Object.hasOwn(baseLocalized, sourceLocale);
  const hadAnyLocalized = Object.keys(baseLocalized).length > 0;

  let nextPrimary = incomingPrimary !== undefined ? incomingPrimary.trim() : existingPrimary;
  const nextLocalized: Record<string, string> = { ...baseLocalized };

  if (incomingLocalized !== undefined) {
    for (const [loc, val] of Object.entries(incomingLocalized)) {
      const trimmed = val.trim();
      if (trimmed === '') {
        delete nextLocalized[loc];
      } else {
        nextLocalized[loc] = trimmed;
      }
    }
    if (incomingPrimary === undefined) {
      if (Object.hasOwn(incomingLocalized, sourceLocale)) {
        const synced = nextLocalized[sourceLocale];
        if (synced !== undefined && synced !== '') {
          nextPrimary = synced;
        }
      }
    } else if (hadSourceLocale || Object.hasOwn(incomingLocalized, sourceLocale)) {
      if (nextPrimary !== '') {
        nextLocalized[sourceLocale] = nextPrimary;
      }
    }
  } else if (incomingPrimary !== undefined && hadAnyLocalized) {
    if (nextPrimary === '') {
      delete nextLocalized[sourceLocale];
    } else {
      nextLocalized[sourceLocale] = nextPrimary;
    }
  }

  return {
    primary: nextPrimary,
    localized: Object.keys(nextLocalized).length > 0 ? nextLocalized : undefined,
  };
}

/**
 * 同步组照 `sceneNotes` 与 `sceneNotesLocalized`，并按有效 `memberIds` 剪除孤立键（W-25 / W-26）。
 */
export function syncSceneNotesAndLocalized(options: {
  readonly sourceLocale: string;
  readonly memberIds: readonly string[];
  readonly existingNotes: Readonly<Record<string, string>> | undefined;
  readonly existingLocalized:
    Readonly<Record<string, Readonly<Record<string, string | undefined>> | undefined>> | undefined;
  readonly incomingNotes?: Readonly<Record<string, string>>;
  readonly incomingLocalized?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}): {
  readonly sceneNotes: Record<string, string>;
  readonly sceneNotesLocalized: Record<string, Record<string, string>> | undefined;
} {
  const {
    sourceLocale,
    memberIds,
    existingNotes,
    existingLocalized,
    incomingNotes,
    incomingLocalized,
  } = options;
  const memberSet = new Set(memberIds);

  const notes: Record<string, string> = {};
  if (existingNotes !== undefined) {
    for (const [aid, val] of Object.entries(existingNotes)) {
      if (memberSet.has(aid) && typeof val === 'string') {
        notes[aid] = val;
      }
    }
  }

  const localized: Record<string, Record<string, string>> = {};
  if (existingLocalized !== undefined) {
    for (const [aid, locMap] of Object.entries(existingLocalized)) {
      if (!memberSet.has(aid) || locMap === undefined) {
        continue;
      }
      const cleaned: Record<string, string> = {};
      for (const [loc, val] of Object.entries(locMap)) {
        if (typeof val === 'string' && val.trim() !== '') {
          cleaned[loc] = val.trim();
        }
      }
      if (Object.keys(cleaned).length > 0) {
        localized[aid] = cleaned;
      }
    }
  }
  const hadAnyLocalized = Object.keys(localized).length > 0;

  if (incomingNotes !== undefined) {
    for (const [aid, val] of Object.entries(incomingNotes)) {
      if (!memberSet.has(aid)) {
        continue;
      }
      const trimmed = val.trim();
      if (trimmed === '') {
        delete notes[aid];
        const entry = localized[aid];
        if (entry !== undefined) {
          delete entry[sourceLocale];
          if (Object.keys(entry).length === 0) {
            delete localized[aid];
          }
        }
      } else {
        notes[aid] = trimmed;
        if (hadAnyLocalized || localized[aid] !== undefined) {
          localized[aid] = { ...(localized[aid] ?? {}), [sourceLocale]: trimmed };
        }
      }
    }
  }

  if (incomingLocalized !== undefined) {
    for (const [aid, locMap] of Object.entries(incomingLocalized)) {
      if (!memberSet.has(aid)) {
        continue;
      }
      const hadSourceForAsset = localized[aid]?.[sourceLocale] !== undefined;
      const merged: Record<string, string> = { ...(localized[aid] ?? {}) };
      for (const [loc, val] of Object.entries(locMap)) {
        const trimmed = val.trim();
        if (trimmed === '') {
          delete merged[loc];
        } else {
          merged[loc] = trimmed;
        }
      }
      if (incomingNotes === undefined || !Object.hasOwn(incomingNotes, aid)) {
        if (Object.hasOwn(locMap, sourceLocale)) {
          const sourceVal = merged[sourceLocale];
          if (sourceVal !== undefined && sourceVal !== '') {
            notes[aid] = sourceVal;
          } else {
            delete notes[aid];
          }
        }
      } else {
        const primaryNote = notes[aid];
        if (primaryNote !== undefined && primaryNote !== '') {
          merged[sourceLocale] = primaryNote;
        } else if (hadSourceForAsset || Object.hasOwn(locMap, sourceLocale)) {
          delete merged[sourceLocale];
        }
      }
      if (Object.keys(merged).length > 0) {
        localized[aid] = merged;
      } else {
        delete localized[aid];
      }
    }
  }

  return {
    sceneNotes: notes,
    sceneNotesLocalized: Object.keys(localized).length > 0 ? localized : undefined,
  };
}

/** 二进制文件原子落盘（临时文件 + `renameWithRetry`）。 */
export async function writeBytesAtomic(absPath: string, bytes: Uint8Array): Promise<void> {
  const dir = dirname(absPath);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.rollback.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, bytes);
    await renameWithRetry(tmp, absPath);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function isUtf8TextPath(absPath: string): boolean {
  const lower = absPath.toLowerCase();
  return (
    lower.endsWith('.md') ||
    lower.endsWith('.json') ||
    lower.endsWith('.html') ||
    lower.endsWith('.css') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.js') ||
    lower.endsWith('.txt') ||
    lower.endsWith('.gitignore')
  );
}

async function restoreFileBytesAtomic(absPath: string, previous: Buffer | null): Promise<void> {
  if (previous === null) {
    await unlinkWithRetry(absPath);
    return;
  }
  await mkdir(dirname(absPath), { recursive: true });
  if (isUtf8TextPath(absPath)) {
    await writeTextAtomic(absPath, previous.toString('utf8'));
  } else {
    await writeBytesAtomic(absPath, previous);
  }
}

export interface DiskRollbackTracker {
  /** 捕获文件改写前的快照（同一绝对路径仅记录第一次，避免多次改写覆盖原始快照）。 */
  captureFile(absPath: string): Promise<void>;
  /** 捕获即将执行 `.trash/` 移动的源文件与回收站目标文件快照，回滚时优先原子迁回。 */
  captureTrashMove(sourcePath: string, trashPath: string): Promise<void>;
  /** 注册自定义回滚步骤。 */
  addUndo(fn: () => Promise<void>): void;
  /** 按后进先出顺序执行全部回滚，返回失败详情数组（空数组表示完全恢复）。 */
  rollback(): Promise<readonly string[]>;
}

/** 构造原子磁盘回滚追踪器：使用 `writeTextAtomic` / `renameWithRetry` / `unlinkWithRetry` 恢复。 */
export function createDiskRollbackTracker(): DiskRollbackTracker {
  const captured = new Set<string>();
  const undoActions: Array<() => Promise<void>> = [];

  const keyOf = (absPath: string): string => {
    const resolved = resolve(absPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };

  const readOptional = async (absPath: string): Promise<Buffer | null> => {
    try {
      return await readFile(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  };

  return {
    async captureFile(absPath: string): Promise<void> {
      const key = keyOf(absPath);
      if (captured.has(key)) {
        return;
      }
      const previous = await readOptional(absPath);
      captured.add(key);
      undoActions.push(async () => {
        await restoreFileBytesAtomic(absPath, previous);
      });
    },

    async captureTrashMove(sourcePath: string, trashPath: string): Promise<void> {
      const srcKey = keyOf(sourcePath);
      const dstKey = keyOf(trashPath);
      const prevSource = captured.has(srcKey) ? undefined : await readOptional(sourcePath);
      const prevTrash = captured.has(dstKey) ? undefined : await readOptional(trashPath);
      if (prevSource !== undefined) captured.add(srcKey);
      if (prevTrash !== undefined) captured.add(dstKey);

      undoActions.push(async () => {
        if (prevSource !== undefined && prevTrash === null) {
          // 回收站目标原本不存在：优先直接 renameWithRetry 迁回原位，失败再回退原子写 + unlink。
          try {
            await mkdir(dirname(sourcePath), { recursive: true });
            await renameWithRetry(trashPath, sourcePath);
            if (prevSource !== null) {
              // 保证内容与快照逐字节一致（若源文件在迁出前本已存在）。
              const restored = await readOptional(sourcePath);
              if (restored === null || !restored.equals(prevSource)) {
                await restoreFileBytesAtomic(sourcePath, prevSource);
              }
            }
            return;
          } catch {
            // Fall through to atomic restore + unlink.
          }
        }
        if (prevSource !== undefined) {
          await restoreFileBytesAtomic(sourcePath, prevSource);
        }
        if (prevTrash !== undefined) {
          await restoreFileBytesAtomic(trashPath, prevTrash);
        }
      });
    },

    addUndo(fn: () => Promise<void>): void {
      undoActions.push(fn);
    },

    async rollback(): Promise<readonly string[]> {
      const errors: string[] = [];
      for (let i = undoActions.length - 1; i >= 0; i -= 1) {
        try {
          await undoActions[i]!();
        } catch (undoErr) {
          errors.push(undoErr instanceof Error ? undoErr.message : String(undoErr));
        }
      }
      return errors;
    },
  };
}
