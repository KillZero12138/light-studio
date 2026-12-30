/**
 * AI 写入安全档位判定、零写盘覆盖层校验、If-Match 并发守卫与提案选择性采纳引擎（ADR-0111 / Track 1D）。
 *
 * - `classifyWriteIntent(op, entityCount)`：区分 `'small'` 与 `'large'` 写入影响面；
 * - `shouldStageProposal(tier, size)`：按 `'auto' | 'tiered' | 'staging'` 决定直写或入箱；
 * - `validateProposalOverlay(root, items, deps)`：纯内存叠加 + `@psb/compose` + `@psb/validation` 校验；
 * - `applyProposal(...)`：持 `.lock` + `If-Match` 修订指纹核对 + 应用选中条目 + `@psb/git-service` 单意图提交；
 * - `discardProposal(...)`：仅标记提案为 `'discarded'`，零修改正式项目文件。
 */

import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { findRule, runRule, type CheckInput, type RuleId } from '@psb/checks';
import {
  AssetSchema,
  CollectionSchema,
  DIAGNOSTIC_CODES,
  PageV2Schema,
  ProjectV2Schema,
  WorkSchema,
  type Asset,
  type BlockInstance,
  type BlockResourceView,
  type Collection,
  type Diagnostic,
  type PageV2,
  type ProjectV2,
  type Work,
} from '@psb/core-schema';
import { collectBlockReferences, createBlockSourceSnapshot, resolvePageBlocks } from '@psb/compose';
import { extractAmbientColors, sha256Hex } from '@psb/media';
import {
  GITIGNORE_FILE_NAME,
  ID_PATTERN,
  PROJECT_FILE_NAME,
  blocksDirPath,
  canonicalJson,
  collectionsFilePath,
  computeContentRevision,
  createProjectBlocksReader,
  isPathWithinRoot,
  moveCollectionToTrash,
  movePageToTrash,
  moveWorkToTrash,
  pagesDirPath,
  projectBlockDirPath,
  projectFilePath,
  publicDirPath,
  readAiPolicy,
  readFrontMatterBody,
  readPageDocuments,
  readProjectDocument,
  readProposal,
  readPrototype,
  renameWithRetry,
  resolveSafeOriginalPath,
  trashContentEntityPath,
  trashManifestPath,
  worksDirPath,
  writeAssetsIndex,
  writeFrontMatter,
  writeProjectV2,
  writeProposal,
  writePrototypeFiles,
  writeTextAtomic,
  type ProposalItem,
  type ProposalOperationKind,
  type ProposalOverlaySummary,
  type ProposalRecord,
  type SafetyTier,
} from '@psb/project-io';
import {
  blockResourceView,
  loadBlock,
  loadProjectBlock,
  loadStyleFamily,
  projectBlockResourceView,
  validateRelativePath,
  type ResourceSource,
} from '@psb/templates';
import { TOKEN_NAMES } from '@psb/ui-tokens';
import { aggregateDiagnostics, countDiagnostics, createDiagnostic } from '@psb/validation';

import {
  collectOfficialBlockIds,
  createNodeResourceSource,
  loadBlockSource,
} from './block-source.js';
import { runBuild } from './commands/build.js';
import { runCheck } from './commands/check.js';
import {
  allocateWorkAddresses,
  cliSourceWriteGate,
  commitChanges,
  createDiskRollbackTracker,
  ioFailureOf,
  mergeMediaProtectionPatch,
  nextNavigationOrder,
  pendingHistoryGate,
  syncPrimaryAndLocalized,
  syncSceneNotesAndLocalized,
  validatePageParentHierarchy,
} from './commands/content-shared.js';
import { renderSingleAssetPublicVariants } from './commands/media-protection.js';
import { runPublish } from './commands/publish.js';
import {
  recordDeployLedgerEntry,
  validateDeployLedgerEntryInput,
  type RecordDeployEntryInput,
} from './deploy-ledger.js';
import { envError, preconditionError, schemaError, usageError, type CliFailure } from './errors.js';
import { withWriteLock } from './lock.js';
import { loadBlockContent } from './project.js';
import type { StagedBlockFilesPayload } from './prototype/types.js';
import type { KernelDeps } from './types.js';

export type WriteIntentSize = 'small' | 'large';

const ALWAYS_LARGE_OPERATIONS = new Set<string>([
  'delete-work',
  'delete-collection',
  'delete-page',
  'style-swap',
  'remap-blocks',
  'rebuild-starter',
  'promote-block',
  'enable-custom-block',
  'publish-site',
  'deploy',
  'replace_all',
  'reorder',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 评估写操作影响面：
 * - `small`：单条作品/页面文案或 i18n 更新、素材筛选整理、单块局部参数/单点微调、仅改主题色盘字体；
 * - `large`：整页板块替换或重排、批量 `>= 5` 实体、跨风格族重映射、删除作品/合集/页面、启用自定义板块、部署。
 */
export function classifyWriteIntent(
  op: ProposalOperationKind | (string & {}),
  entityCount = 1,
  options?: {
    readonly subOp?: string;
    readonly mode?: string;
    readonly hasProjectBlock?: boolean;
  },
): WriteIntentSize {
  if (entityCount >= 5) {
    return 'large';
  }
  if (op === 'publish-site' && options?.subOp === 'build') {
    return 'small';
  }
  if (ALWAYS_LARGE_OPERATIONS.has(op)) {
    return 'large';
  }
  if (options?.mode === 'remap-blocks' || options?.mode === 'rebuild-starter') {
    return 'large';
  }
  if (options?.subOp !== undefined && ALWAYS_LARGE_OPERATIONS.has(options.subOp)) {
    return 'large';
  }
  if (op === 'update-page-blocks' || op === 'compose-page-blocks') {
    if (options?.hasProjectBlock === true) {
      return 'large';
    }
    if (
      (options?.subOp === 'replace_at' ||
        options?.subOp === 'patch_params' ||
        options?.subOp === 'tweak-block-params') &&
      entityCount <= 1
    ) {
      return 'small';
    }
    if (options?.subOp === 'append' && entityCount <= 1) {
      return 'small';
    }
    return 'large';
  }
  return 'small';
}

/** 根据安全档位与影响面决定是否暂存为提案。 */
export function shouldStageProposal(tier: SafetyTier, size: WriteIntentSize): boolean {
  if (tier === 'auto') {
    return false;
  }
  if (tier === 'staging') {
    return true;
  }
  return size === 'large';
}

export interface RevisionCheckResult {
  readonly ok: boolean;
  readonly currentRevision: string;
  readonly conflictFailure?: CliFailure;
}

export function revisionConflictFailure(
  expectedRevision: string,
  currentRevision: string,
  path = PROJECT_FILE_NAME,
): CliFailure & { readonly expectedRevision: string; readonly currentRevision: string } {
  return {
    errorKind: 'precondition',
    precondition: { reason: 'revision-conflict', path },
    expectedRevision,
    currentRevision,
  };
}

export async function checkExpectedRevision(
  root: string,
  expectedRevision?: string,
): Promise<
  | { readonly ok: true; readonly currentRevision: string }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const revResult = await computeContentRevision(root);
  if (!revResult.ok) {
    return { ok: false, failure: preconditionError('not-a-project', root) };
  }
  const currentRevision = revResult.value.revision;
  if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
    return {
      ok: false,
      failure: revisionConflictFailure(expectedRevision, currentRevision),
    };
  }
  return { ok: true, currentRevision };
}

export interface StagedProjectBlockEntry {
  readonly blockId: string;
  readonly version: string;
  readonly files: StagedBlockFilesPayload;
  readonly protoId?: string;
  readonly targetPath: string;
}

export interface StagedPrototypeUpdate {
  readonly protoId: string;
  readonly blockId: string;
  readonly version: string;
}

export interface PendingPublishAction {
  readonly itemId?: string;
  readonly mode: 'build' | 'publish';
  readonly locales: readonly string[];
  readonly allowPartial: boolean;
  readonly noCommit: boolean;
  readonly platform?: string;
}

export interface MemorySiteState {
  project: ProjectV2;
  readonly pages: Map<string, { page: PageV2; body: string }>;
  readonly works: Map<string, { work: Work; body: string }>;
  collections: Collection[];
  assets: Asset[];
  readonly deletedPageIds: Set<string>;
  readonly deletedWorkIds: Set<string>;
  readonly deletedCollectionIds: Set<string>;
  readonly touchedPageIds: Set<string>;
  readonly touchedWorkIds: Set<string>;
  readonly rotatedAssetIds: Set<string>;
  readonly stagedBlocks: Map<string, StagedProjectBlockEntry>;
  readonly stagedProtoUpdates: Map<string, StagedPrototypeUpdate>;
  readonly pendingPublishes: PendingPublishAction[];
  readonly pendingDeployRecords: RecordDeployEntryInput[];
  touchedProject: boolean;
  touchedCollections: boolean;
  touchedAssets: boolean;
}

class ProposalInvalidPatchError extends Error {
  constructor(
    readonly arg: string,
    readonly expected: string,
    readonly received: string,
  ) {
    super(`invalid proposal patch for ${arg}`);
  }
}

function mergeAssetLocalizedPatch(
  existing: Readonly<Record<string, string | undefined>> | undefined,
  incoming: unknown,
  dropEmpty: boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (existing !== undefined) {
    for (const [k, v] of Object.entries(existing)) {
      if (typeof v === 'string') {
        out[k] = v;
      }
    }
  }
  if (isRecord(incoming)) {
    for (const [loc, val] of Object.entries(incoming)) {
      if (typeof val !== 'string') continue;
      const trimmed = val.trim();
      if (dropEmpty && trimmed === '') {
        delete out[loc];
      } else {
        out[loc] = dropEmpty ? trimmed : val;
      }
    }
  }
  return out;
}

export interface OverlayValidationOutput {
  readonly ok: true;
  readonly overlay: ProposalOverlaySummary;
  readonly diagnostics: readonly Diagnostic[];
  readonly state: MemorySiteState;
}

export interface OverlayValidationFailure {
  readonly ok: false;
  readonly failure: CliFailure;
  readonly overlay: ProposalOverlaySummary;
}

function applyLocalizedPatch(
  existing: Readonly<Record<string, string | undefined>> | undefined,
  incoming: unknown,
  argName = 'localized',
): Record<string, string> {
  if (!isRecord(incoming)) {
    throw new ProposalInvalidPatchError(argName, 'object of locale -> string', typeof incoming);
  }
  const base: Record<string, string> = {};
  if (existing !== undefined) {
    for (const [k, v] of Object.entries(existing)) {
      if (typeof v === 'string') {
        base[k] = v;
      }
    }
  }
  for (const [loc, val] of Object.entries(incoming)) {
    if (typeof val !== 'string') {
      throw new ProposalInvalidPatchError(`${argName}.${loc}`, 'string', typeof val);
    }
    base[loc] = val;
  }
  return base;
}

function syncPagesInNavigationFromProjectNav(
  state: MemorySiteState,
  prevNav: readonly { readonly pageId: string }[],
  nextNav: readonly { readonly pageId: string }[],
): void {
  const prevIds = new Set(prevNav.map((item) => item.pageId));
  const nextIds = new Set(nextNav.map((item) => item.pageId));
  for (const pageId of new Set([...prevIds, ...nextIds])) {
    const entry = state.pages.get(pageId);
    if (entry === undefined) continue;
    const shouldBeInNav = nextIds.has(pageId);
    if (entry.page.inNavigation !== shouldBeInNav) {
      entry.page = { ...entry.page, inNavigation: shouldBeInNav };
      state.touchedPageIds.add(pageId);
    }
  }
}

function isIncrementalProposalItem(item: ProposalItem): boolean {
  if (
    item.operation === 'update-site-theme' ||
    item.operation === 'update-media-protection' ||
    item.operation === 'update-copy-i18n'
  ) {
    return true;
  }
  if (
    item.operation === 'update-page-blocks' &&
    typeof item.patch?.['blockInstanceId'] === 'string'
  ) {
    return true;
  }
  return false;
}

function hasOverlappingStaleFullSnapshot(
  selectedItems: readonly ProposalItem[],
  allItems: readonly ProposalItem[],
  allAppliedIds: ReadonlySet<string>,
): boolean {
  const touchedTargets = new Set(
    selectedItems.map((item) => `${item.targetKind}:${item.targetId}`),
  );
  return allItems.some((item) => {
    if (allAppliedIds.has(item.id) || item.status === 'discarded') {
      return false;
    }
    if (!touchedTargets.has(`${item.targetKind}:${item.targetId}`)) {
      return false;
    }
    return item.after !== undefined && !isIncrementalProposalItem(item);
  });
}

async function readCurrentMemoryState(
  root: string,
): Promise<
  | { readonly ok: true; readonly state: MemorySiteState }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const projectDoc = await readProjectDocument(root);
  if (!projectDoc.ok) {
    return { ok: false, failure: preconditionError('not-a-project', root) };
  }
  if (projectDoc.value.kind !== 'v2') {
    return { ok: false, failure: preconditionError('invalid-state', PROJECT_FILE_NAME) };
  }

  const content = await loadBlockContent(root, { includePages: false });
  if (!content.ok) {
    return { ok: false, failure: content.failure };
  }

  const pageDocs = await readPageDocuments(root);
  const pages = new Map<string, { page: PageV2; body: string }>();
  for (const doc of pageDocs) {
    if (doc.kind === 'v2') {
      pages.set(doc.value.id, { page: structuredClone(doc.value), body: doc.body });
    }
  }

  const works = new Map<string, { work: Work; body: string }>();
  for (const work of content.value.works) {
    let body: string;
    try {
      const raw = await readFile(join(worksDirPath(root), `${work.id}.md`), 'utf8');
      body = readFrontMatterBody(raw);
    } catch {
      body = '';
    }
    works.set(work.id, { work: structuredClone(work), body });
  }

  return {
    ok: true,
    state: {
      project: structuredClone(projectDoc.value.value),
      pages,
      works,
      collections: structuredClone([...content.value.collections]),
      assets: structuredClone([...content.value.assets]),
      deletedPageIds: new Set(),
      deletedWorkIds: new Set(),
      deletedCollectionIds: new Set(),
      touchedPageIds: new Set(),
      touchedWorkIds: new Set(),
      rotatedAssetIds: new Set(),
      stagedBlocks: new Map(),
      stagedProtoUpdates: new Map(),
      pendingPublishes: [],
      pendingDeployRecords: [],
      touchedProject: false,
      touchedCollections: false,
      touchedAssets: false,
    },
  };
}

export class ProposalTargetNotFoundError extends Error {
  constructor(
    readonly targetKind: string,
    readonly targetId: string,
    readonly targetPath: string,
  ) {
    super(`Missing proposal target: ${targetKind} ${targetId} (${targetPath})`);
    this.name = 'ProposalTargetNotFoundError';
  }
}

function assertValidEntityTargetId(targetId: string, label: string): void {
  if (!ID_PATTERN.test(targetId)) {
    throw new ProposalInvalidPatchError(label, '26-char ULID', targetId);
  }
}

function parseLocalizedStringPatch(raw: unknown, argName: string): Record<string, string> {
  if (!isRecord(raw)) {
    throw new ProposalInvalidPatchError(argName, 'object of locale -> string', typeof raw);
  }
  const out: Record<string, string> = {};
  for (const [loc, val] of Object.entries(raw)) {
    if (typeof val !== 'string') {
      throw new ProposalInvalidPatchError(`${argName}.${loc}`, 'string', typeof val);
    }
    out[loc] = val;
  }
  return out;
}

function parseSceneNotesLocalizedPatch(
  raw: unknown,
  argName: string,
): Record<string, Record<string, string>> {
  if (!isRecord(raw)) {
    throw new ProposalInvalidPatchError(argName, 'object of assetId -> localized map', typeof raw);
  }
  const out: Record<string, Record<string, string>> = {};
  for (const [aid, locMap] of Object.entries(raw)) {
    out[aid] = parseLocalizedStringPatch(locMap, `${argName}.${aid}`);
  }
  return out;
}

function applyItemToMemoryState(state: MemorySiteState, item: ProposalItem): void {
  const patch = item.patch;
  if (
    item.targetKind === 'work' ||
    item.targetKind === 'page' ||
    item.targetKind === 'collection' ||
    item.targetKind === 'asset'
  ) {
    assertValidEntityTargetId(item.targetId, `${item.targetKind}.targetId`);
  }

  switch (item.operation) {
    case 'update-page-blocks': {
      assertValidEntityTargetId(item.targetId, 'page.targetId');
      const entry = state.pages.get(item.targetId);
      if (entry === undefined) {
        if (isRecord(item.after)) {
          const parsed = PageV2Schema.safeParse(item.after);
          if (parsed.success) {
            if (parsed.data.id !== item.targetId) {
              throw new ProposalInvalidPatchError('page.id', item.targetId, parsed.data.id);
            }
            state.pages.set(item.targetId, {
              page: structuredClone(parsed.data),
              body: typeof patch?.['body'] === 'string' ? patch['body'] : '',
            });
            state.touchedPageIds.add(item.targetId);
            return;
          }
        }
        throw new ProposalTargetNotFoundError(
          'page',
          item.targetId,
          `content/pages/${item.targetId}.md`,
        );
      }
      // 优先走 blockInstanceId 增量合并，避免同页并发/分批提案用过期整页 after 快照覆盖先前的改动。
      if (patch !== undefined && typeof patch['blockInstanceId'] === 'string') {
        const instanceId = patch['blockInstanceId'];
        const targetBlock = entry.page.layout.blocks.find((b) => b.instanceId === instanceId);
        if (targetBlock === undefined) {
          throw new ProposalInvalidPatchError(
            'patch.blockInstanceId',
            'existing block instanceId',
            instanceId,
          );
        }
        if (targetBlock.source === 'system') {
          throw new ProposalInvalidPatchError(
            'patch.blockInstanceId',
            'non-system block instanceId',
            `${instanceId} (system)`,
          );
        }
        const pageHeadingPatch =
          patch['pageHeading'] === 'auto' ||
          patch['pageHeading'] === 'show' ||
          patch['pageHeading'] === 'hide'
            ? patch['pageHeading']
            : undefined;
        entry.page = {
          ...entry.page,
          layout: {
            ...entry.page.layout,
            blocks: entry.page.layout.blocks.map((block) => {
              if (block.instanceId !== instanceId || block.source === 'system') {
                return block;
              }
              const nextParams = isRecord(patch['params'])
                ? { ...block.params, ...patch['params'] }
                : block.params;
              const nextBindings = isRecord(patch['bindings'])
                ? { ...block.bindings, ...patch['bindings'] }
                : block.bindings;
              return {
                ...block,
                params: nextParams as typeof block.params,
                bindings: nextBindings as typeof block.bindings,
                ...(patch['surface'] !== undefined
                  ? { surface: patch['surface'] as typeof block.surface }
                  : {}),
                ...(patch['clickAction'] !== undefined
                  ? { clickAction: patch['clickAction'] as typeof block.clickAction }
                  : {}),
                ...(patch['blockLink'] !== undefined
                  ? { blockLink: patch['blockLink'] as typeof block.blockLink }
                  : {}),
              };
            }),
            ...(pageHeadingPatch === undefined ? {} : { pageHeading: pageHeadingPatch }),
          },
        };
        if (typeof patch['body'] === 'string') {
          entry.body = patch['body'];
        }
      } else if (isRecord(item.after) && 'layout' in item.after && 'kind' in item.after) {
        const afterPage = structuredClone(item.after) as unknown as PageV2;
        if (typeof afterPage.id === 'string' && afterPage.id !== item.targetId) {
          throw new ProposalInvalidPatchError('page.id', item.targetId, afterPage.id);
        }
        if (typeof afterPage.kind === 'string' && afterPage.kind !== entry.page.kind) {
          throw new ProposalInvalidPatchError('page.kind', entry.page.kind, afterPage.kind);
        }
        entry.page = {
          ...entry.page,
          layout: structuredClone(afterPage.layout),
        };
        if (typeof patch?.['body'] === 'string') {
          entry.body = patch['body'];
        }
      } else if (isRecord(item.after) && Array.isArray(item.after['blocks'])) {
        entry.page = {
          ...entry.page,
          layout: {
            ...entry.page.layout,
            blocks: structuredClone(item.after['blocks']) as BlockInstance[],
            ...(typeof item.after['pageHeading'] === 'string'
              ? { pageHeading: item.after['pageHeading'] as PageV2['layout']['pageHeading'] }
              : {}),
          },
        };
        if (typeof patch?.['body'] === 'string') {
          entry.body = patch['body'];
        }
      } else if (patch !== undefined) {
        if (isRecord(patch['layout'])) {
          entry.page = {
            ...entry.page,
            layout: structuredClone(patch['layout']) as unknown as PageV2['layout'],
          };
        } else if (Array.isArray(patch['blocks'])) {
          entry.page = {
            ...entry.page,
            layout: {
              ...entry.page.layout,
              blocks: structuredClone(patch['blocks']) as BlockInstance[],
              ...(typeof patch['pageHeading'] === 'string'
                ? { pageHeading: patch['pageHeading'] as PageV2['layout']['pageHeading'] }
                : {}),
              ...(isRecord(patch['chrome'])
                ? { chrome: patch['chrome'] as unknown as PageV2['layout']['chrome'] }
                : {}),
            },
          };
        }
        if (typeof patch['body'] === 'string') {
          entry.body = patch['body'];
        }
      }
      state.touchedPageIds.add(item.targetId);
      return;
    }

    case 'upsert-page': {
      assertValidEntityTargetId(item.targetId, 'page.targetId');
      const existing = state.pages.get(item.targetId);
      const sourcePage = isRecord(item.after)
        ? (item.after as unknown as PageV2)
        : isRecord(patch?.['page'])
          ? (patch['page'] as unknown as PageV2)
          : existing?.page;
      if (sourcePage !== undefined) {
        if (typeof sourcePage.id === 'string' && sourcePage.id !== item.targetId) {
          throw new ProposalInvalidPatchError('page.id', item.targetId, sourcePage.id);
        }
        if (typeof sourcePage.title === 'string' && sourcePage.title.trim().length === 0) {
          throw new ProposalInvalidPatchError('page.title', 'non-empty string', sourcePage.title);
        }
        const nextBody =
          typeof patch?.['body'] === 'string' ? patch['body'] : (existing?.body ?? '');
        state.pages.set(item.targetId, { page: structuredClone(sourcePage), body: nextBody });
        state.deletedPageIds.delete(item.targetId);
        state.touchedPageIds.add(item.targetId);
      }
      if (isRecord(patch?.['addresses'])) {
        const nextAddresses: Record<string, Record<string, string>> = {
          ...state.project.addresses,
        };
        for (const [locale, slug] of Object.entries(patch['addresses'])) {
          if (!state.project.site.locales.includes(locale)) {
            throw new ProposalInvalidPatchError(
              `addresses.${locale}`,
              `declared locale (${state.project.site.locales.join(', ')})`,
              locale,
            );
          }
          if (typeof slug !== 'string') {
            throw new ProposalInvalidPatchError(`addresses.${locale}`, 'string', typeof slug);
          }
          nextAddresses[locale] = { ...(nextAddresses[locale] ?? {}), [item.targetId]: slug };
        }
        state.project = { ...state.project, addresses: nextAddresses };
        state.touchedProject = true;
      }
      if (Array.isArray(patch?.['navigation'])) {
        const prevNav = state.project.navigation;
        const nextNav = structuredClone(patch['navigation']) as ProjectV2['navigation'];
        state.project = {
          ...state.project,
          navigation: nextNav,
        };
        state.touchedProject = true;
        syncPagesInNavigationFromProjectNav(state, prevNav, nextNav);
      } else if (sourcePage !== undefined && typeof sourcePage.inNavigation === 'boolean') {
        const inNavNow = state.project.navigation.some((nav) => nav.pageId === item.targetId);
        if (sourcePage.inNavigation && !inNavNow) {
          state.project = {
            ...state.project,
            navigation: [
              ...state.project.navigation,
              {
                pageId: item.targetId,
                label: { [state.project.site.sourceLocale]: sourcePage.title },
                order: nextNavigationOrder(state.project.navigation),
              },
            ],
          };
          state.touchedProject = true;
        } else if (!sourcePage.inNavigation && inNavNow) {
          state.project = {
            ...state.project,
            navigation: state.project.navigation.filter((nav) => nav.pageId !== item.targetId),
          };
          state.touchedProject = true;
        }
      }
      return;
    }

    case 'delete-page': {
      assertValidEntityTargetId(item.targetId, 'page.targetId');
      if (!state.pages.has(item.targetId)) {
        throw new ProposalTargetNotFoundError(
          'page',
          item.targetId,
          `content/pages/${item.targetId}.md`,
        );
      }
      state.pages.delete(item.targetId);
      state.touchedPageIds.delete(item.targetId);
      state.deletedPageIds.add(item.targetId);
      const nextNav = state.project.navigation.filter((nav) => nav.pageId !== item.targetId);
      if (nextNav.length !== state.project.navigation.length) {
        state.project = { ...state.project, navigation: nextNav };
        state.touchedProject = true;
      }
      return;
    }

    case 'upsert-work': {
      assertValidEntityTargetId(item.targetId, 'work.targetId');
      const existing = state.works.get(item.targetId);
      const sourceWork = isRecord(item.after)
        ? (item.after as unknown as Work)
        : isRecord(patch?.['work'])
          ? (patch['work'] as unknown as Work)
          : existing?.work;
      if (sourceWork !== undefined) {
        if (typeof sourceWork.id === 'string' && sourceWork.id !== item.targetId) {
          throw new ProposalInvalidPatchError('work.id', item.targetId, sourceWork.id);
        }
        if (typeof sourceWork.title === 'string' && sourceWork.title.trim().length === 0) {
          throw new ProposalInvalidPatchError('work.title', 'non-empty string', sourceWork.title);
        }
        if (
          sourceWork.kind === 'series' &&
          Array.isArray(sourceWork.members) &&
          new Set(sourceWork.members).size !== sourceWork.members.length
        ) {
          throw new ProposalInvalidPatchError(
            'work.members',
            'unique asset ids',
            sourceWork.members.join(','),
          );
        }
        const nextBody =
          typeof patch?.['body'] === 'string' ? patch['body'] : (existing?.body ?? '');
        state.works.set(item.targetId, { work: structuredClone(sourceWork), body: nextBody });
        state.deletedWorkIds.delete(item.targetId);
        state.touchedWorkIds.add(item.targetId);
      }
      if (isRecord(patch?.['addresses'])) {
        const nextAddresses: Record<string, Record<string, string>> = {
          ...state.project.addresses,
        };
        for (const [locale, slug] of Object.entries(patch['addresses'])) {
          if (!state.project.site.locales.includes(locale)) {
            throw new ProposalInvalidPatchError(
              `addresses.${locale}`,
              `declared locale (${state.project.site.locales.join(', ')})`,
              locale,
            );
          }
          if (typeof slug !== 'string') {
            throw new ProposalInvalidPatchError(`addresses.${locale}`, 'string', typeof slug);
          }
          nextAddresses[locale] = { ...(nextAddresses[locale] ?? {}), [item.targetId]: slug };
        }
        state.project = { ...state.project, addresses: nextAddresses };
        state.touchedProject = true;
      } else if (existing === undefined && sourceWork !== undefined) {
        const allocated = allocateWorkAddresses(state.project, item.targetId);
        if (allocated.changed) {
          state.project = allocated.project;
          state.touchedProject = true;
        }
      }
      if (typeof patch?.['collectionId'] === 'string') {
        const colId = patch['collectionId'];
        if (!state.collections.some((col) => col.id === colId)) {
          throw new ProposalTargetNotFoundError('collection', colId, 'content/collections.json');
        }
        state.collections = state.collections.map((col) =>
          col.id === colId && !col.workIds.includes(item.targetId)
            ? { ...col, workIds: [...col.workIds, item.targetId] }
            : col,
        );
        state.touchedCollections = true;
      }
      return;
    }

    case 'delete-work': {
      assertValidEntityTargetId(item.targetId, 'work.targetId');
      if (!state.works.has(item.targetId)) {
        throw new ProposalTargetNotFoundError(
          'work',
          item.targetId,
          `content/works/${item.targetId}.md`,
        );
      }
      state.works.delete(item.targetId);
      state.touchedWorkIds.delete(item.targetId);
      state.deletedWorkIds.add(item.targetId);
      let changed = false;
      state.collections = state.collections.map((col) => {
        if (!col.workIds.includes(item.targetId)) {
          return col;
        }
        changed = true;
        return { ...col, workIds: col.workIds.filter((id) => id !== item.targetId) };
      });
      if (changed) {
        state.touchedCollections = true;
      }
      return;
    }

    case 'upsert-collection': {
      if (Array.isArray(item.after)) {
        state.collections = structuredClone(item.after) as Collection[];
        state.touchedCollections = true;
        return;
      }
      if (Array.isArray(patch?.['collections'])) {
        state.collections = structuredClone(patch['collections']) as Collection[];
        state.touchedCollections = true;
        return;
      }
      const nextCol = isRecord(item.after)
        ? (item.after as unknown as Collection)
        : isRecord(patch?.['collection'])
          ? (patch['collection'] as unknown as Collection)
          : undefined;
      if (nextCol !== undefined) {
        assertValidEntityTargetId(item.targetId, 'collection.targetId');
        if (typeof nextCol.id === 'string' && nextCol.id !== item.targetId) {
          throw new ProposalInvalidPatchError('collection.id', item.targetId, nextCol.id);
        }
        if (typeof nextCol.name === 'string' && nextCol.name.trim().length === 0) {
          throw new ProposalInvalidPatchError('collection.name', 'non-empty string', nextCol.name);
        }
        const idx = state.collections.findIndex((c) => c.id === nextCol.id);
        if (idx >= 0) {
          state.collections = state.collections.map((c, i) =>
            i === idx ? structuredClone(nextCol) : c,
          );
        } else {
          state.collections = [...state.collections, structuredClone(nextCol)];
        }
        state.deletedCollectionIds.delete(nextCol.id);
        state.touchedCollections = true;
      }
      return;
    }

    case 'delete-collection': {
      assertValidEntityTargetId(item.targetId, 'collection.targetId');
      if (!state.collections.some((c) => c.id === item.targetId)) {
        throw new ProposalTargetNotFoundError(
          'collection',
          item.targetId,
          'content/collections.json',
        );
      }
      const beforeLen = state.collections.length;
      state.collections = state.collections.filter((c) => c.id !== item.targetId);
      state.deletedCollectionIds.add(item.targetId);
      if (state.collections.length !== beforeLen) {
        state.touchedCollections = true;
      }
      return;
    }

    case 'update-site-theme': {
      const rawTheme = isRecord(item.after)
        ? 'site' in item.after && isRecord(item.after['site'])
          ? (item.after['site']['theme'] as Record<string, unknown> | undefined)
          : item.after
        : isRecord(patch?.['theme'])
          ? patch['theme']
          : patch;
      if (isRecord(rawTheme)) {
        state.project = {
          ...state.project,
          site: {
            ...state.project.site,
            theme: {
              ...(state.project.site.theme ?? {}),
              ...(rawTheme as NonNullable<ProjectV2['site']['theme']>),
            },
          },
        };
        state.touchedProject = true;
      }
      return;
    }

    case 'style-swap': {
      if (isRecord(item.after) && 'schemaVersion' in item.after && 'site' in item.after) {
        state.project = structuredClone(item.after) as unknown as ProjectV2;
        state.touchedProject = true;
      }
      if (patch !== undefined) {
        if (isRecord(patch['project'])) {
          state.project = structuredClone(patch['project']) as unknown as ProjectV2;
          state.touchedProject = true;
        }
        if (isRecord(patch['theme'])) {
          state.project = {
            ...state.project,
            site: {
              ...state.project.site,
              theme: {
                ...(state.project.site.theme ?? {}),
                ...(patch['theme'] as NonNullable<ProjectV2['site']['theme']>),
              },
            },
          };
          state.touchedProject = true;
        }
        if (Array.isArray(patch['pages'])) {
          for (const rawPage of patch['pages']) {
            if (isRecord(rawPage) && typeof rawPage['id'] === 'string') {
              const pageId = rawPage['id'];
              assertValidEntityTargetId(pageId, 'style-swap.page.id');
              const existing = state.pages.get(pageId);
              state.pages.set(pageId, {
                page: structuredClone(rawPage) as unknown as PageV2,
                body: existing?.body ?? '',
              });
              state.touchedPageIds.add(pageId);
            }
          }
        }
        if (Array.isArray(patch['collections'])) {
          state.collections = structuredClone(patch['collections']) as Collection[];
          state.touchedCollections = true;
        }
      }
      return;
    }

    case 'update-copy-i18n': {
      if (item.targetKind === 'project') {
        const nextSite = { ...state.project.site };
        if (typeof patch?.['name'] === 'string') {
          nextSite.name = patch['name'];
        }
        if (typeof patch?.['author'] === 'string') {
          nextSite.author = patch['author'];
        }
        if (patch?.['footer'] !== undefined) {
          const mergedFooter = applyLocalizedPatch(nextSite.footer, patch['footer'], 'site.footer');
          for (const [loc, val] of Object.entries(patch['footer'] as Record<string, unknown>)) {
            if (typeof val === 'string' && val.trim() === '') {
              delete mergedFooter[loc];
            }
          }
          nextSite.footer = mergedFooter;
        }
        if (Array.isArray(patch?.['footerLinks'])) {
          if (patch['footerLinks'].length === 0) {
            delete nextSite.footerLinks;
          } else {
            nextSite.footerLinks = patch['footerLinks'].map((entry: unknown) => {
              if (!isRecord(entry) || !isRecord(entry['label'])) {
                return structuredClone(entry);
              }
              const rawLabel = entry['label'];
              if (Object.values(rawLabel).some((val) => typeof val !== 'string')) {
                return structuredClone(entry);
              }
              const normalizedLabel: Record<string, string> = {};
              for (const [loc, val] of Object.entries(rawLabel)) {
                const trimmed = (val as string).trim();
                if (trimmed !== '') {
                  normalizedLabel[loc] = trimmed;
                }
              }
              const normalizedEntry: Record<string, unknown> = {
                ...structuredClone(entry),
                label: normalizedLabel,
                ...(typeof entry['url'] === 'string' ? { url: entry['url'].trim() } : {}),
              };
              if (normalizedEntry['icon'] === undefined || normalizedEntry['icon'] === 'none') {
                delete normalizedEntry['icon'];
              }
              return normalizedEntry;
            }) as ProjectV2['site']['footerLinks'];
          }
        }
        const nextSettings = { ...state.project.settings };
        if (typeof patch?.['localeSwitcher'] === 'string') {
          nextSettings.localeSwitcher = patch['localeSwitcher'] as NonNullable<
            ProjectV2['settings']['localeSwitcher']
          >;
        }
        const prevNav = state.project.navigation;
        let nextNav = state.project.navigation;
        if (Array.isArray(patch?.['navigation'])) {
          nextNav = structuredClone(patch['navigation']) as ProjectV2['navigation'];
          const navOrders = nextNav.map((n) => n.order);
          if (new Set(navOrders).size !== navOrders.length) {
            throw new ProposalInvalidPatchError(
              'navigation.order',
              'unique order values',
              navOrders.join(','),
            );
          }
          const navPageIds = nextNav.map((n) => n.pageId);
          if (new Set(navPageIds).size !== navPageIds.length) {
            throw new ProposalInvalidPatchError(
              'navigation.pageId',
              'unique page ids',
              navPageIds.join(','),
            );
          }
        }
        state.project = {
          ...state.project,
          site: nextSite,
          settings: nextSettings,
          navigation: nextNav,
        };
        state.touchedProject = true;
        if (Array.isArray(patch?.['navigation'])) {
          syncPagesInNavigationFromProjectNav(state, prevNav, nextNav);
        }
        return;
      }

      const sourceLocale = state.project.site.sourceLocale;

      if (item.targetKind === 'page') {
        const entry = state.pages.get(item.targetId);
        if (entry === undefined) {
          throw new ProposalTargetNotFoundError(
            'page',
            item.targetId,
            `content/pages/${item.targetId}.md`,
          );
        }
        let nextPage: PageV2 = { ...entry.page };
        const incomingTitle =
          patch?.['title'] !== undefined
            ? typeof patch['title'] === 'string'
              ? patch['title']
              : (() => {
                  throw new ProposalInvalidPatchError(
                    'page.title',
                    'string',
                    typeof patch['title'],
                  );
                })()
            : undefined;
        if (incomingTitle !== undefined && incomingTitle.trim().length === 0) {
          throw new ProposalInvalidPatchError('page.title', 'non-empty string', incomingTitle);
        }
        const incomingTitleLocalized =
          patch?.['titleLocalized'] !== undefined
            ? parseLocalizedStringPatch(patch['titleLocalized'], 'page.titleLocalized')
            : undefined;
        if (incomingTitle !== undefined || incomingTitleLocalized !== undefined) {
          const synced = syncPrimaryAndLocalized({
            sourceLocale,
            existingPrimary: nextPage.title,
            existingLocalized: nextPage.titleLocalized,
            ...(incomingTitle === undefined ? {} : { incomingPrimary: incomingTitle }),
            ...(incomingTitleLocalized === undefined
              ? {}
              : { incomingLocalized: incomingTitleLocalized }),
          });
          if (synced.primary.trim().length === 0) {
            throw new ProposalInvalidPatchError('page.title', 'non-empty string', synced.primary);
          }
          nextPage = { ...nextPage, title: synced.primary };
          if (synced.localized === undefined) {
            delete nextPage.titleLocalized;
          } else {
            nextPage.titleLocalized = synced.localized;
          }
        }
        if (patch?.['intro'] !== undefined) {
          nextPage = {
            ...nextPage,
            intro: applyLocalizedPatch(nextPage.intro, patch['intro'], 'page.intro'),
          };
        }
        if (patch?.['blockText'] !== undefined) {
          if (
            !isRecord(patch['blockText']) ||
            typeof patch['blockText']['instanceId'] !== 'string'
          ) {
            throw new ProposalInvalidPatchError(
              'page.blockText',
              'object with string instanceId',
              typeof patch['blockText'],
            );
          }
          const targetInst = patch['blockText']['instanceId'];
          const inputName =
            patch['blockText']['inputName'] === undefined
              ? 'text'
              : typeof patch['blockText']['inputName'] === 'string'
                ? patch['blockText']['inputName']
                : (() => {
                    throw new ProposalInvalidPatchError(
                      'page.blockText.inputName',
                      'string',
                      typeof patch['blockText']['inputName'],
                    );
                  })();
          const valuePatch = patch['blockText']['value'];
          const targetBlock = nextPage.layout.blocks.find((b) => b.instanceId === targetInst);
          if (targetBlock === undefined) {
            throw new ProposalInvalidPatchError(
              'page.blockText.instanceId',
              'existing block instanceId',
              targetInst,
            );
          }
          if (targetBlock.source === 'system') {
            throw new ProposalInvalidPatchError(
              'page.blockText.instanceId',
              'non-system block instanceId',
              `${targetInst} (system)`,
            );
          }
          const prevBinding = targetBlock.bindings[inputName];
          if (prevBinding !== undefined && prevBinding.type !== 'text') {
            throw new ProposalInvalidPatchError(
              `page.blockText.inputName (${inputName})`,
              'text binding slot',
              prevBinding.type,
            );
          }
          const mergedTextValue = applyLocalizedPatch(
            prevBinding?.type === 'text' ? prevBinding.value : {},
            valuePatch,
            'page.blockText.value',
          );
          nextPage = {
            ...nextPage,
            layout: {
              ...nextPage.layout,
              blocks: nextPage.layout.blocks.map((block): BlockInstance => {
                if (block.instanceId !== targetInst || block.source === 'system') {
                  return block;
                }
                return {
                  ...block,
                  bindings: {
                    ...block.bindings,
                    [inputName]: {
                      type: 'text' as const,
                      value: mergedTextValue,
                      ...(prevBinding?.type === 'text' && prevBinding.format !== undefined
                        ? { format: prevBinding.format }
                        : {}),
                    },
                  },
                };
              }),
            },
          };
        }
        if (typeof patch?.['body'] === 'string') {
          entry.body = patch['body'];
        }
        entry.page = nextPage;
        state.touchedPageIds.add(item.targetId);
        return;
      }

      if (item.targetKind === 'work') {
        const entry = state.works.get(item.targetId);
        if (entry === undefined) {
          throw new ProposalTargetNotFoundError(
            'work',
            item.targetId,
            `content/works/${item.targetId}.md`,
          );
        }
        let nextWork: Work = { ...entry.work };
        const incomingTitle =
          patch?.['title'] !== undefined
            ? typeof patch['title'] === 'string'
              ? patch['title']
              : (() => {
                  throw new ProposalInvalidPatchError(
                    'work.title',
                    'string',
                    typeof patch['title'],
                  );
                })()
            : undefined;
        if (incomingTitle !== undefined && incomingTitle.trim().length === 0) {
          throw new ProposalInvalidPatchError('work.title', 'non-empty string', incomingTitle);
        }
        const incomingTitleLocalized =
          patch?.['titleLocalized'] !== undefined
            ? parseLocalizedStringPatch(patch['titleLocalized'], 'work.titleLocalized')
            : undefined;
        if (incomingTitle !== undefined || incomingTitleLocalized !== undefined) {
          const synced = syncPrimaryAndLocalized({
            sourceLocale,
            existingPrimary: nextWork.title,
            existingLocalized: nextWork.titleLocalized,
            ...(incomingTitle === undefined ? {} : { incomingPrimary: incomingTitle }),
            ...(incomingTitleLocalized === undefined
              ? {}
              : { incomingLocalized: incomingTitleLocalized }),
          });
          if (synced.primary.trim().length === 0) {
            throw new ProposalInvalidPatchError('work.title', 'non-empty string', synced.primary);
          }
          nextWork = { ...nextWork, title: synced.primary };
          if (synced.localized === undefined) {
            delete nextWork.titleLocalized;
          } else {
            nextWork.titleLocalized = synced.localized;
          }
        }
        if (patch?.['text'] !== undefined) {
          nextWork = {
            ...nextWork,
            text: applyLocalizedPatch(nextWork.text, patch['text'], 'work.text'),
          };
        }
        const hasSceneNotes = patch?.['sceneNotes'] !== undefined;
        const hasSceneNotesLocalized = patch?.['sceneNotesLocalized'] !== undefined;
        if (hasSceneNotes || hasSceneNotesLocalized) {
          if (nextWork.kind !== 'series') {
            throw new ProposalInvalidPatchError('work.sceneNotes', 'series work', nextWork.kind);
          }
          const incomingNotes = hasSceneNotes
            ? parseLocalizedStringPatch(patch?.['sceneNotes'], 'work.sceneNotes')
            : undefined;
          const incomingNotesLocalized = hasSceneNotesLocalized
            ? parseSceneNotesLocalizedPatch(
                patch?.['sceneNotesLocalized'],
                'work.sceneNotesLocalized',
              )
            : undefined;
          const memberSet = new Set(nextWork.members);
          for (const aid of [
            ...Object.keys(incomingNotes ?? {}),
            ...Object.keys(incomingNotesLocalized ?? {}),
          ]) {
            if (!memberSet.has(aid)) {
              throw new ProposalInvalidPatchError(`work.sceneNotes.${aid}`, 'member asset id', aid);
            }
          }
          const syncedNotes = syncSceneNotesAndLocalized({
            sourceLocale,
            memberIds: nextWork.members,
            existingNotes: nextWork.sceneNotes,
            existingLocalized: nextWork.sceneNotesLocalized,
            ...(incomingNotes === undefined ? {} : { incomingNotes }),
            ...(incomingNotesLocalized === undefined
              ? {}
              : { incomingLocalized: incomingNotesLocalized }),
          });
          nextWork = {
            ...nextWork,
            sceneNotes: syncedNotes.sceneNotes,
          };
          if (syncedNotes.sceneNotesLocalized === undefined) {
            delete nextWork.sceneNotesLocalized;
          } else {
            nextWork.sceneNotesLocalized = syncedNotes.sceneNotesLocalized;
          }
        }
        if (typeof patch?.['body'] === 'string') {
          entry.body = patch['body'];
        }
        entry.work = nextWork;
        state.touchedWorkIds.add(item.targetId);
        return;
      }

      if (item.targetKind === 'collection') {
        const existingCol = state.collections.find((col) => col.id === item.targetId);
        if (existingCol === undefined) {
          throw new ProposalTargetNotFoundError(
            'collection',
            item.targetId,
            'content/collections.json',
          );
        }
        const incomingName =
          patch?.['name'] !== undefined
            ? typeof patch['name'] === 'string'
              ? patch['name']
              : (() => {
                  throw new ProposalInvalidPatchError(
                    'collection.name',
                    'string',
                    typeof patch['name'],
                  );
                })()
            : undefined;
        if (incomingName !== undefined && incomingName.trim().length === 0) {
          throw new ProposalInvalidPatchError('collection.name', 'non-empty string', incomingName);
        }
        const incomingNameLocalized =
          patch?.['nameLocalized'] !== undefined
            ? parseLocalizedStringPatch(patch['nameLocalized'], 'collection.nameLocalized')
            : undefined;
        if (incomingName !== undefined || incomingNameLocalized !== undefined) {
          const synced = syncPrimaryAndLocalized({
            sourceLocale,
            existingPrimary: existingCol.name,
            existingLocalized: existingCol.nameLocalized,
            ...(incomingName === undefined ? {} : { incomingPrimary: incomingName }),
            ...(incomingNameLocalized === undefined
              ? {}
              : { incomingLocalized: incomingNameLocalized }),
          });
          if (synced.primary.trim().length === 0) {
            throw new ProposalInvalidPatchError(
              'collection.name',
              'non-empty string',
              synced.primary,
            );
          }
          state.collections = state.collections.map((col) => {
            if (col.id !== item.targetId) {
              return col;
            }
            const nextCol: Collection = { ...col, name: synced.primary };
            if (synced.localized === undefined) {
              delete nextCol.nameLocalized;
            } else {
              nextCol.nameLocalized = synced.localized;
            }
            return nextCol;
          });
          state.touchedCollections = true;
        }
      }
      return;
    }

    case 'update-media-protection': {
      const nextSettings = { ...state.project.settings };
      if (isRecord(patch?.['mediaProtection'])) {
        const mergedMp = mergeMediaProtectionPatch(
          nextSettings.mediaProtection,
          patch['mediaProtection'],
        );
        if (!mergedMp.ok) {
          throw new ProposalInvalidPatchError(
            'mediaProtection',
            'valid MediaProtectionSettings patch',
            mergedMp.issues.map((issue) => issue.message).join('; '),
          );
        }
        nextSettings.mediaProtection = mergedMp.value;
      } else if (isRecord(item.after)) {
        const mergedMp = mergeMediaProtectionPatch(nextSettings.mediaProtection, item.after);
        if (!mergedMp.ok) {
          throw new ProposalInvalidPatchError(
            'mediaProtection',
            'valid MediaProtectionSettings',
            mergedMp.issues.map((issue) => issue.message).join('; '),
          );
        }
        nextSettings.mediaProtection = mergedMp.value;
      }
      if (typeof patch?.['defaultLightbox'] === 'boolean') {
        nextSettings.defaultLightbox = patch['defaultLightbox'];
      }
      if (typeof patch?.['localeSwitcher'] === 'string') {
        nextSettings.localeSwitcher = patch['localeSwitcher'] as NonNullable<
          ProjectV2['settings']['localeSwitcher']
        >;
      }
      if (isRecord(patch?.['params']) && typeof patch['params']['enabled'] === 'boolean') {
        nextSettings.params = { enabled: patch['params']['enabled'] };
      }
      state.project = { ...state.project, settings: nextSettings };
      state.touchedProject = true;
      return;
    }

    case 'promote-block': {
      if (patch !== undefined) {
        const blockId = typeof patch['blockId'] === 'string' ? patch['blockId'] : undefined;
        const version = typeof patch['version'] === 'string' ? patch['version'] : undefined;
        const protoId = typeof patch['protoId'] === 'string' ? patch['protoId'] : undefined;
        const rawBlockFiles = isRecord(patch['blockFiles']) ? patch['blockFiles'] : undefined;
        if (
          blockId !== undefined &&
          version !== undefined &&
          rawBlockFiles !== undefined &&
          typeof rawBlockFiles['block.json'] === 'string' &&
          typeof rawBlockFiles['index.html'] === 'string' &&
          typeof rawBlockFiles['style.css'] === 'string'
        ) {
          const files: StagedBlockFilesPayload = {
            'block.json': rawBlockFiles['block.json'],
            'index.html': rawBlockFiles['index.html'],
            'style.css': rawBlockFiles['style.css'],
            ...(typeof rawBlockFiles['script.mjs'] === 'string'
              ? { 'script.mjs': rawBlockFiles['script.mjs'] }
              : {}),
            ...(typeof rawBlockFiles['thumb-dark.webp'] === 'string'
              ? { 'thumb-dark.webp': rawBlockFiles['thumb-dark.webp'] }
              : {}),
            ...(typeof rawBlockFiles['thumb-light.webp'] === 'string'
              ? { 'thumb-light.webp': rawBlockFiles['thumb-light.webp'] }
              : {}),
          };
          state.stagedBlocks.set(`${blockId}@${version}`, {
            blockId,
            version,
            files,
            ...(protoId === undefined ? {} : { protoId }),
            targetPath: item.targetPath ?? `blocks/${blockId}/${version}/block.json`,
          });
          if (protoId !== undefined) {
            state.stagedProtoUpdates.set(protoId, { protoId, blockId, version });
          }
        }
        if (isRecord(patch['project'])) {
          state.project = structuredClone(patch['project']) as unknown as ProjectV2;
          state.touchedProject = true;
        }
        if (isRecord(patch['page']) && typeof patch['page']['id'] === 'string') {
          const pageId = patch['page']['id'];
          assertValidEntityTargetId(pageId, 'page.id');
          const existing = state.pages.get(pageId);
          state.pages.set(pageId, {
            page: structuredClone(patch['page']) as unknown as PageV2,
            body: typeof patch['body'] === 'string' ? patch['body'] : (existing?.body ?? ''),
          });
          state.touchedPageIds.add(pageId);
        }
      }
      return;
    }

    case 'curate-media': {
      const updates = Array.isArray(patch?.['updates'])
        ? patch['updates'].filter(isRecord)
        : patch !== undefined && typeof patch['assetId'] === 'string'
          ? [patch]
          : [];
      if (updates.length === 0) {
        throw new ProposalInvalidPatchError('curate-media.updates', 'non-empty array', 'empty');
      }
      const indexById = new Map(state.assets.map((asset, idx) => [asset.id, idx]));
      for (const update of updates) {
        const assetId = typeof update['assetId'] === 'string' ? update['assetId'] : '';
        const idx = indexById.get(assetId);
        if (idx === undefined) {
          throw new ProposalTargetNotFoundError('asset', assetId, 'content/assets.json');
        }
        const current = state.assets[idx]!;
        const prevRotation = current.rotation ?? 0;
        const candidate: Record<string, unknown> = {
          ...current,
          ...(update['rating'] === undefined ? {} : { rating: update['rating'] }),
          ...(update['pickFlag'] === undefined ? {} : { pickFlag: update['pickFlag'] }),
          ...(update['rotation'] === undefined ? {} : { rotation: update['rotation'] }),
          ...(update['focalPoint'] === undefined ? {} : { focalPoint: update['focalPoint'] }),
          ...(update['title'] === undefined ? {} : { title: update['title'] }),
          ...(update['exif'] === undefined ? {} : { exif: update['exif'] }),
          ...(update['params'] === undefined ? {} : { params: update['params'] }),
          ...(update['text'] === undefined
            ? {}
            : { text: mergeAssetLocalizedPatch(current.text, update['text'], false) }),
        };
        if (update['locationName'] !== undefined) {
          const mergedLoc = mergeAssetLocalizedPatch(
            current.locationName,
            update['locationName'],
            true,
          );
          if (Object.keys(mergedLoc).length === 0) {
            delete candidate['locationName'];
          } else {
            candidate['locationName'] = mergedLoc;
          }
        }
        const parsed = AssetSchema.safeParse(candidate);
        if (!parsed.success) {
          throw new ProposalInvalidPatchError(
            'curate-media',
            'valid Asset',
            parsed.error.issues.map((i) => i.message).join('; '),
          );
        }
        if (canonicalJson(parsed.data) !== canonicalJson(current)) {
          state.assets[idx] = parsed.data;
          state.touchedAssets = true;
          if ((parsed.data.rotation ?? 0) !== prevRotation) {
            state.rotatedAssetIds.add(parsed.data.id);
          }
        }
      }
      return;
    }

    case 'publish-site': {
      const mode = patch?.['mode'];
      if (mode !== 'build' && mode !== 'publish') {
        throw new ProposalInvalidPatchError('publish-site.mode', 'build | publish', String(mode));
      }
      const locales = Array.isArray(patch?.['locales'])
        ? patch['locales'].filter((entry): entry is string => typeof entry === 'string')
        : [];
      const allowPartial = patch?.['allowPartial'] === true;
      const noCommit = patch?.['noCommit'] === true;
      const platform = typeof patch?.['platform'] === 'string' ? patch['platform'] : undefined;
      state.pendingPublishes.push({
        itemId: item.id,
        mode,
        locales,
        allowPartial,
        noCommit,
        ...(platform === undefined ? {} : { platform }),
      });
      return;
    }

    case 'record-deployment': {
      if (patch === undefined) {
        throw new ProposalInvalidPatchError('record-deployment', 'object', 'undefined');
      }
      const candidate = patch as unknown as RecordDeployEntryInput;
      const checked = validateDeployLedgerEntryInput(candidate);
      if (!checked.ok) {
        throw new ProposalInvalidPatchError(
          'record-deployment',
          'valid deploy entry',
          checked.error,
        );
      }
      state.pendingDeployRecords.push(candidate);
      return;
    }

    case 'custom': {
      if (patch !== undefined) {
        if (isRecord(patch['project'])) {
          state.project = structuredClone(patch['project']) as unknown as ProjectV2;
          state.touchedProject = true;
        }
        if (isRecord(patch['page']) && typeof patch['page']['id'] === 'string') {
          const pageId = patch['page']['id'];
          assertValidEntityTargetId(pageId, 'page.id');
          const existing = state.pages.get(pageId);
          state.pages.set(pageId, {
            page: structuredClone(patch['page']) as unknown as PageV2,
            body: typeof patch['body'] === 'string' ? patch['body'] : (existing?.body ?? ''),
          });
          state.touchedPageIds.add(pageId);
        }
      }
      return;
    }
  }
}

export function applyProposalItemsToMemoryState(
  state: MemorySiteState,
  items: readonly ProposalItem[],
): void {
  for (const item of items) {
    applyItemToMemoryState(state, item);
  }
}

export function createMemoryProjectBlocksReader(
  entries: readonly StagedProjectBlockEntry[],
): ResourceSource {
  const fileMap = new Map<string, Uint8Array>();
  const dirMap = new Map<string, Set<string>>();
  const encoder = new TextEncoder();

  const addFile = (rel: string, bytes: Uint8Array): void => {
    fileMap.set(rel, bytes);
    const parts = rel.split('/');
    for (let i = 0; i < parts.length - 1; i += 1) {
      const parent = parts.slice(0, i).join('/');
      const child = parts[i] ?? '';
      let set = dirMap.get(parent);
      if (set === undefined) {
        set = new Set();
        dirMap.set(parent, set);
      }
      if (child !== '') {
        set.add(child);
      }
    }
    const dir = parts.slice(0, -1).join('/');
    let leafSet = dirMap.get(dir);
    if (leafSet === undefined) {
      leafSet = new Set();
      dirMap.set(dir, leafSet);
    }
    const leaf = parts[parts.length - 1];
    if (leaf !== undefined && leaf !== '') {
      leafSet.add(leaf);
    }
  };

  for (const entry of entries) {
    const prefix = `${entry.blockId}/${entry.version}`;
    addFile(`${prefix}/block.json`, encoder.encode(entry.files['block.json']));
    addFile(`${prefix}/index.html`, encoder.encode(entry.files['index.html']));
    addFile(`${prefix}/style.css`, encoder.encode(entry.files['style.css']));
    if (entry.files['script.mjs'] !== undefined) {
      addFile(`${prefix}/script.mjs`, encoder.encode(entry.files['script.mjs']));
    }
    if (entry.files['thumb-dark.webp'] !== undefined) {
      addFile(
        `${prefix}/thumb-dark.webp`,
        new Uint8Array(Buffer.from(entry.files['thumb-dark.webp'], 'base64')),
      );
    }
    if (entry.files['thumb-light.webp'] !== undefined) {
      addFile(
        `${prefix}/thumb-light.webp`,
        new Uint8Array(Buffer.from(entry.files['thumb-light.webp'], 'base64')),
      );
    }
  }

  return {
    rootPath(): Promise<string> {
      return Promise.resolve('/__mem_blocks__');
    },
    readFile(relPath: string): Promise<Uint8Array | null> {
      return Promise.resolve(fileMap.get(relPath) ?? null);
    },
    statFile(relPath: string): Promise<'file' | 'directory' | 'other' | null> {
      if (fileMap.has(relPath)) return Promise.resolve('file');
      const key = relPath.replace(/^\/+|\/+$/gu, '');
      if (dirMap.has(key)) return Promise.resolve('directory');
      return Promise.resolve(null);
    },
    listDir(relPath: string): Promise<string[] | null> {
      const key = relPath.replace(/^\/+|\/+$/gu, '');
      const set = dirMap.get(key);
      return Promise.resolve(set === undefined ? null : [...set].sort());
    },
    realpath(relPath: string): Promise<string | null> {
      const normalized = relPath.replace(/^\/+|\/+$/gu, '');
      if (fileMap.has(normalized) || dirMap.has(normalized)) {
        return Promise.resolve(`/__mem_blocks__/${normalized}`);
      }
      return Promise.resolve(null);
    },
  };
}

export async function writeStagedBlockFilesToDisk(
  root: string,
  blockId: string,
  version: string,
  files: StagedBlockFilesPayload,
): Promise<readonly string[]> {
  const projectReal = await realpath(root);
  const blocksRoot = blocksDirPath(projectReal);
  const existingBlocks = await lstat(blocksRoot).catch(() => null);
  if (existingBlocks === null) {
    await mkdir(blocksRoot, { recursive: true });
  }
  const blocksReal = await realpath(blocksRoot);
  if (!isPathWithinRoot(projectReal, blocksReal)) {
    throw new Error('escape');
  }

  const blockDir = projectBlockDirPath(projectReal, blockId);
  const existingBlockDir = await lstat(blockDir).catch(() => null);
  if (existingBlockDir === null) {
    await mkdir(blockDir, { recursive: true });
  }
  const blockReal = await realpath(blockDir);
  if (!isPathWithinRoot(blocksReal, blockReal)) {
    throw new Error('escape');
  }

  const versionDir = projectBlockDirPath(projectReal, blockId, version);
  const existingVersionDir = await lstat(versionDir).catch(() => null);
  if (existingVersionDir === null) {
    await mkdir(versionDir, { recursive: true });
  }
  const versionReal = await realpath(versionDir);
  if (!isPathWithinRoot(blocksReal, versionReal)) {
    throw new Error('escape');
  }

  const writtenRelPaths: string[] = [];
  const textEntries: Array<readonly [string, string]> = [
    ['block.json', files['block.json']],
    ['index.html', files['index.html']],
    ['style.css', files['style.css']],
  ];
  if (files['script.mjs'] !== undefined) {
    textEntries.push(['script.mjs', files['script.mjs']]);
  }

  for (const [name, content] of textEntries) {
    if (validateRelativePath(name) !== null) {
      throw new Error('invalid-path');
    }
    const targetPath = join(versionReal, name);
    const info = await lstat(targetPath).catch(() => null);
    if (info !== null && info.isSymbolicLink()) {
      throw new Error('escape');
    }
    await writeTextAtomic(targetPath, content);
    writtenRelPaths.push(`blocks/${blockId}/${version}/${name}`);
  }

  const binaryEntries: Array<readonly [string, string]> = [];
  if (files['thumb-dark.webp'] !== undefined) {
    binaryEntries.push(['thumb-dark.webp', files['thumb-dark.webp']]);
  }
  if (files['thumb-light.webp'] !== undefined) {
    binaryEntries.push(['thumb-light.webp', files['thumb-light.webp']]);
  }

  for (const [name, base64] of binaryEntries) {
    if (validateRelativePath(name) !== null) {
      throw new Error('invalid-path');
    }
    const targetPath = join(versionReal, name);
    const info = await lstat(targetPath).catch(() => null);
    if (info !== null && info.isSymbolicLink()) {
      throw new Error('escape');
    }
    const tmp = join(versionReal, `.${name}.${process.pid}.tmp`);
    try {
      await writeFile(tmp, Buffer.from(base64, 'base64'));
      await renameWithRetry(tmp, targetPath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
    writtenRelPaths.push(`blocks/${blockId}/${version}/${name}`);
  }

  return writtenRelPaths;
}

async function collectMissingResourcesForPages(
  root: string,
  pages: readonly PageV2[],
  project: ProjectV2,
  existingResources: readonly BlockResourceView[],
  deps: KernelDeps,
  stagedBlocks?: ReadonlyMap<string, StagedProjectBlockEntry>,
): Promise<{
  readonly resources: BlockResourceView[];
  readonly diagnostics: Diagnostic[];
}> {
  const resources = [...existingResources];
  const seen = new Set(
    resources.map(
      (r) => `${r.origin}:${r.styleFamilyId ?? ''}:${r.blockId}:${r.blockVersion}:${r.variantId}`,
    ),
  );
  const diagnostics: Diagnostic[] = [];

  const familyRoots = deps.productionStyleFamilyRoots ?? [];
  const familyByKey = new Map<string, string>();
  for (const candidate of familyRoots) {
    const loaded = await loadStyleFamily(createNodeResourceSource(candidate));
    if (loaded.ok && loaded.value.provenance.status === 'approved') {
      familyByKey.set(
        `${loaded.value.id}/${loaded.value.version}/${loaded.value.digest}`,
        candidate,
      );
    }
  }
  const officialBlockIds = await collectOfficialBlockIds(familyRoots);

  for (const page of pages) {
    if (page.withdrawn) {
      continue;
    }
    for (const block of page.layout.blocks) {
      if (block.source === 'design') {
        const ref = block.family ?? project.site.styleFamily;
        if (ref === null) {
          continue;
        }
        const key = `official:${ref.id}:${block.blockId}:${block.blockVersion}:${block.variantId}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        const famRoot = familyByKey.get(`${ref.id}/${ref.version}/${ref.digest}`);
        if (famRoot === undefined) {
          continue;
        }
        const loaded = await loadBlock(createNodeResourceSource(famRoot), {
          blockId: block.blockId,
          version: block.blockVersion,
          variantId: block.variantId,
        });
        if (!loaded.ok) {
          diagnostics.push(...loaded.diagnostics);
          continue;
        }
        resources.push(
          blockResourceView(loaded.value, {
            admission: 'production-approved',
            familyDigest: ref.digest,
            adapterVersion: loaded.value.manifest.provenance.adapted?.adapterVersion ?? 'native',
          }),
        );
      } else if (block.source === 'project') {
        const key = `project::${block.blockId}:${block.blockVersion}:${block.variantId}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        const stagedEntry = stagedBlocks?.get(`${block.blockId}@${block.blockVersion}`);
        const reader =
          stagedEntry !== undefined
            ? createMemoryProjectBlocksReader([stagedEntry])
            : createProjectBlocksReader(root);
        const loaded = await loadProjectBlock(
          reader,
          {
            blockId: block.blockId,
            version: block.blockVersion,
            variantId: block.variantId,
          },
          { officialBlockIds },
        );
        if (!loaded.ok) {
          diagnostics.push(...loaded.diagnostics);
          continue;
        }
        resources.push(projectBlockResourceView(loaded.value));
      }
    }
  }

  return { resources, diagnostics };
}

/**
 * 纯内存零写盘覆盖层校验与编排：
 * 读取磁盘基线 -> 内存应用变更 -> Zod 校验 -> `@psb/compose` (`resolvePageBlocks`) + `@psb/validation` 诊断门。
 */
export async function validateProposalOverlay(
  root: string,
  items: readonly ProposalItem[],
  deps: KernelDeps,
): Promise<OverlayValidationOutput | OverlayValidationFailure> {
  const loadedState = await readCurrentMemoryState(root);
  if (!loadedState.ok) {
    return {
      ok: false,
      failure: loadedState.failure,
      overlay: { passed: false, errorCount: 1, warningCount: 0 },
    };
  }

  const state = loadedState.state;
  try {
    applyProposalItemsToMemoryState(state, items);
  } catch (error) {
    if (error instanceof ProposalTargetNotFoundError) {
      return {
        ok: false,
        failure: preconditionError('not-found', error.targetPath),
        overlay: { passed: false, errorCount: 1, warningCount: 0 },
      };
    }
    if (error instanceof ProposalInvalidPatchError) {
      return {
        ok: false,
        failure: usageError({
          arg: error.arg,
          expected: error.expected,
          received: error.received,
        }),
        overlay: { passed: false, errorCount: 1, warningCount: 0 },
      };
    }
    throw error;
  }

  const schemaIssues: Array<{
    path: string;
    expected: string;
    received: string;
    sourceFile: string;
  }> = [];
  const projectCheck = ProjectV2Schema.safeParse(state.project);
  if (!projectCheck.success) {
    for (const issue of projectCheck.error.issues) {
      schemaIssues.push({
        path: issue.path.join('.'),
        expected: 'valid ProjectV2',
        received: issue.message,
        sourceFile: PROJECT_FILE_NAME,
      });
    }
  } else {
    state.project = projectCheck.data;
  }

  const collectionsCheck = CollectionSchema.array().safeParse(state.collections);
  if (!collectionsCheck.success) {
    for (const issue of collectionsCheck.error.issues) {
      schemaIssues.push({
        path: issue.path.join('.'),
        expected: 'valid Collection[]',
        received: issue.message,
        sourceFile: 'content/collections.json',
      });
    }
  } else {
    state.collections = collectionsCheck.data;
  }

  if (state.touchedAssets) {
    const assetsCheck = AssetSchema.array().safeParse(state.assets);
    if (!assetsCheck.success) {
      for (const issue of assetsCheck.error.issues) {
        schemaIssues.push({
          path: issue.path.join('.'),
          expected: 'valid Asset[]',
          received: issue.message,
          sourceFile: 'content/assets.json',
        });
      }
    } else {
      state.assets = assetsCheck.data;
    }
  }

  for (const [workId, entry] of state.works) {
    if (!ID_PATTERN.test(workId) || entry.work.id !== workId) {
      schemaIssues.push({
        path: 'id',
        expected: `valid ULID matching targetId (${workId})`,
        received: String(entry.work.id),
        sourceFile: `content/works/${workId}.md`,
      });
      continue;
    }
    const workCheck = WorkSchema.safeParse(entry.work);
    if (!workCheck.success) {
      for (const issue of workCheck.error.issues) {
        schemaIssues.push({
          path: issue.path.join('.'),
          expected: 'valid Work',
          received: issue.message,
          sourceFile: `content/works/${workId}.md`,
        });
      }
    } else {
      entry.work = workCheck.data;
    }
  }

  for (const [pageId, entry] of state.pages) {
    if (!ID_PATTERN.test(pageId) || entry.page.id !== pageId) {
      schemaIssues.push({
        path: 'id',
        expected: `valid ULID matching targetId (${pageId})`,
        received: String(entry.page.id),
        sourceFile: `content/pages/${pageId}.md`,
      });
      continue;
    }
    const pageCheck = PageV2Schema.safeParse(entry.page);
    if (!pageCheck.success) {
      for (const issue of pageCheck.error.issues) {
        schemaIssues.push({
          path: issue.path.join('.'),
          expected: 'valid PageV2',
          received: issue.message,
          sourceFile: `content/pages/${pageId}.md`,
        });
      }
    } else {
      entry.page = pageCheck.data;
    }
  }

  if (schemaIssues.length > 0) {
    return {
      ok: false,
      failure: schemaError(schemaIssues),
      overlay: {
        passed: false,
        errorCount: schemaIssues.length,
        warningCount: 0,
      },
    };
  }

  const baseSource = await loadBlockSource(root, {
    toolVersion: deps.appVersion,
    ...(deps.productionStyleFamilyRoots === undefined
      ? {}
      : { productionStyleFamilyRoots: deps.productionStyleFamilyRoots }),
    ...(deps.runtimeVendorRoots === undefined
      ? {}
      : { runtimeVendorRoots: deps.runtimeVendorRoots }),
  });

  if (!baseSource.ok) {
    return {
      ok: false,
      failure: baseSource.failure,
      overlay: { passed: false, errorCount: 1, warningCount: 0 },
    };
  }

  const overlayPages = [...state.pages.values()].map((entry) => entry.page);
  const overlayWorks = [...state.works.values()].map((entry) => entry.work);

  const needsFullRelationScan =
    state.deletedWorkIds.size > 0 ||
    state.deletedCollectionIds.size > 0 ||
    state.deletedPageIds.size > 0 ||
    state.touchedCollections ||
    state.touchedWorkIds.size > 0 ||
    state.touchedProject;

  const pagesToResolve =
    !needsFullRelationScan && state.touchedPageIds.size > 0
      ? overlayPages.filter((p) => state.touchedPageIds.has(p.id) && !p.withdrawn)
      : overlayPages.filter((p) => !p.withdrawn);

  const collected = await collectMissingResourcesForPages(
    root,
    pagesToResolve,
    state.project,
    baseSource.snapshot.resources,
    deps,
    state.stagedBlocks,
  );

  const rawDiagnostics: Diagnostic[] = [...baseSource.diagnostics, ...collected.diagnostics];

  // 对尚未挂载到页面的 promote-block 暂存文件同样执行内存载入与校验（摘要、CSS 隔离、JS 静态守卫、官方 ID 冲突）
  if (state.stagedBlocks.size > 0) {
    const officialBlockIds = await collectOfficialBlockIds(deps.productionStyleFamilyRoots ?? []);
    const stagedReader = createMemoryProjectBlocksReader([...state.stagedBlocks.values()]);
    for (const stagedEntry of state.stagedBlocks.values()) {
      const stagedLoad = await loadProjectBlock(
        stagedReader,
        { blockId: stagedEntry.blockId, version: stagedEntry.version },
        { officialBlockIds },
      );
      if (!stagedLoad.ok) {
        rawDiagnostics.push(...stagedLoad.diagnostics);
      }
    }
  }

  const overlaySnapshot = createBlockSourceSnapshot({
    ...baseSource.snapshot,
    project: state.project,
    pages: overlayPages,
    works: overlayWorks,
    collections: state.collections,
    assets: state.assets,
    resources: collected.resources,
  });
  const localesToCheck =
    state.project.site.locales.length > 0
      ? state.project.site.locales
      : [state.project.site.sourceLocale];
  const activeWorks = overlayWorks.filter((work) => !work.withdrawn);
  for (const page of pagesToResolve) {
    if (page.kind === 'detail-preset') {
      if (activeWorks.length > 0) {
        for (const work of activeWorks) {
          for (const locale of localesToCheck) {
            const resolved = resolvePageBlocks(page, overlaySnapshot, {
              locale,
              purpose: 'production',
              sha256Hex,
              currentWorkId: work.id,
            });
            rawDiagnostics.push(...resolved.diagnostics);
          }
        }
      } else if (state.touchedPageIds.has(page.id)) {
        for (const locale of localesToCheck) {
          const resolved = resolvePageBlocks(page, overlaySnapshot, {
            locale,
            purpose: 'production',
            sha256Hex,
          });
          rawDiagnostics.push(
            ...resolved.diagnostics.filter(
              (d) => !(d.code === 'block.binding_missing' && d.params['kind'] === 'current-work'),
            ),
          );
        }
      }
      continue;
    }
    for (const locale of localesToCheck) {
      const resolved = resolvePageBlocks(page, overlaySnapshot, {
        locale,
        purpose: 'production',
        sha256Hex,
      });
      rawDiagnostics.push(...resolved.diagnostics);
    }
  }

  // 站点全量不变量校核：运行 @psb/checks（CHK-01..CHK-05, CHK-08, CHK-09）覆盖内存态（W-02）
  const toCleanLocalized = (
    raw: Readonly<Record<string, string | undefined>> | undefined,
  ): Readonly<Record<string, string>> | undefined => {
    if (raw === undefined) {
      return undefined;
    }
    const out: Record<string, string> = {};
    for (const [loc, val] of Object.entries(raw)) {
      if (typeof val === 'string') {
        out[loc] = val;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const overlayCheckInput: CheckInput = {
    project: {
      schemaVersion: 2,
      supportedSchemaVersion: 2,
      site: { ...state.project.site, preset: '' },
      addresses: state.project.addresses,
      navigation: state.project.navigation.map((item) => ({
        pageId: item.pageId,
        order: item.order,
        label: toCleanLocalized(item.label) ?? {},
      })),
    },
    pages: overlayPages.map((page) => {
      const titleLocalized = toCleanLocalized(page.titleLocalized);
      return {
        id: page.id,
        kind: page.kind,
        parentId: page.parentId,
        title: page.title,
        ...(titleLocalized === undefined ? {} : { titleLocalized }),
        modules: [],
        inNavigation: page.inNavigation,
        order: page.order,
      };
    }),
    works: overlayWorks.map((work) => {
      const titleLocalized = toCleanLocalized(work.titleLocalized);
      if (work.kind === 'single') {
        return {
          kind: 'single' as const,
          id: work.id,
          title: work.title,
          ...(titleLocalized === undefined ? {} : { titleLocalized }),
          createdAt: work.createdAt,
          assetId: work.assetId,
        };
      }
      const sceneNotesLocalized =
        work.sceneNotesLocalized === undefined
          ? undefined
          : Object.fromEntries(
              Object.entries(work.sceneNotesLocalized).flatMap(([aid, locMap]) => {
                const cleaned = toCleanLocalized(locMap);
                return cleaned === undefined ? [] : ([[aid, cleaned]] as const);
              }),
            );
      return {
        kind: 'series' as const,
        id: work.id,
        title: work.title,
        ...(titleLocalized === undefined ? {} : { titleLocalized }),
        createdAt: work.createdAt,
        members: work.members,
        coverAssetId: work.coverAssetId,
        sceneNotes: work.sceneNotes,
        ...(sceneNotesLocalized === undefined || Object.keys(sceneNotesLocalized).length === 0
          ? {}
          : { sceneNotesLocalized }),
      };
    }),
    assets: state.assets.map((asset) => {
      const titleLocalized = toCleanLocalized(asset.titleLocalized);
      return {
        id: asset.id,
        sha256: asset.sha256,
        width: asset.width,
        height: asset.height,
        title: asset.title,
        ...(titleLocalized === undefined ? {} : { titleLocalized }),
        originalPath: asset.originalPath,
      };
    }),
    collections: state.collections.map((col) => {
      const nameLocalized = toCleanLocalized(col.nameLocalized);
      return {
        id: col.id,
        parentId: col.parentId,
        name: col.name,
        ...(nameLocalized === undefined ? {} : { nameLocalized }),
        order: col.order,
        workIds: col.workIds,
      };
    }),
    templates: { missing: [] },
    tokenNames: TOKEN_NAMES,
    external: {},
    renderContractVersion: baseSource.snapshot.renderContractVersion,
  };

  const overlayRuleIds: readonly RuleId[] = [
    'CHK-01',
    'CHK-02',
    'CHK-03',
    'CHK-04',
    'CHK-05',
    'CHK-08',
    'CHK-09',
  ];
  for (const ruleId of overlayRuleIds) {
    const rule = findRule(ruleId);
    if (rule !== undefined) {
      const execution = runRule(rule, overlayCheckInput, { stage: rule.level });
      rawDiagnostics.push(...execution.diagnostics);
    }
  }

  // 首页保护（I-02 / W-02）：首页地址如已存在则必须恒为 index，且首页不得被撤下。
  for (const page of overlayPages) {
    if (page.kind !== 'home') {
      continue;
    }
    if (page.withdrawn) {
      return {
        ok: false,
        failure: preconditionError('invalid-state', `content/pages/${page.id}.md`),
        overlay: { passed: false, errorCount: 1, warningCount: 0 },
      };
    }
    for (const [locale, table] of Object.entries(state.project.addresses)) {
      const slug = table?.[page.id];
      if (slug !== undefined && slug !== 'index') {
        rawDiagnostics.push(
          createDiagnostic({
            code: 'address.invalid_chars',
            params: { locale, entityId: page.id, slug, char: slug },
            target: { kind: 'address', id: `${locale}:${slug}` },
          }),
        );
      }
    }
  }

  // 删除父页面保护：若仍有子页面指向被删页面，阻断删除（避免孤儿页面）。
  for (const deletedPageId of state.deletedPageIds) {
    const childIds = overlayPages
      .filter((page) => page.parentId === deletedPageId)
      .map((page) => page.id);
    if (childIds.length > 0) {
      return {
        ok: false,
        failure: preconditionError('invalid-state', `content/pages/${deletedPageId}.md`),
        overlay: { passed: false, errorCount: 1, warningCount: 0 },
      };
    }
  }

  // 被改动页面的父子层级完整性校验（禁悬空、自环、成环、撤下父页、home/detail-preset 父子误挂）。
  const pageHierarchyMap = new Map(
    overlayPages.map((page) => [
      page.id,
      { kind: page.kind, parentId: page.parentId, withdrawn: page.withdrawn },
    ]),
  );
  for (const touchedPageId of state.touchedPageIds) {
    const entry = state.pages.get(touchedPageId);
    if (entry === undefined) continue;
    const parentErr = validatePageParentHierarchy(pageHierarchyMap, {
      id: entry.page.id,
      kind: entry.page.kind,
      parentId: entry.page.parentId,
    });
    if (parentErr !== null) {
      const reason =
        parentErr.details['reason'] === 'parent-cycle' ? 'parent-cycle' : 'invalid-parent';
      return {
        ok: false,
        failure: preconditionError(reason, `content/pages/${entry.page.id}.md`),
        overlay: { passed: false, errorCount: 1, warningCount: 0 },
      };
    }
  }

  // 关系级完整性校核（复用 collectBlockReferences 同步覆盖 bindings、blockLink 与 system.legacy-module，W-08）
  const remainingWorkIds = new Set(overlayWorks.map((w) => w.id));
  const remainingCollectionIds = new Set(state.collections.map((c) => c.id));
  const remainingPageIds = new Set(overlayPages.map((p) => p.id));

  for (const ref of collectBlockReferences(overlayPages)) {
    if (ref.kind === 'work' && !remainingWorkIds.has(ref.entityId)) {
      rawDiagnostics.push(
        createDiagnostic({
          code: 'work.missing',
          params: {
            workId: ref.entityId,
            field: `content/pages/${ref.pageId}.md#block.${ref.instanceId}.${ref.inputName}`,
          },
          target: { kind: 'work', id: ref.entityId },
        }),
      );
    } else if (ref.kind === 'collection' && !remainingCollectionIds.has(ref.entityId)) {
      rawDiagnostics.push(
        createDiagnostic({
          code: 'collection.delete_blocked_by_page',
          params: {
            collectionId: ref.entityId,
            count: 1,
            ids: ref.pageId,
          },
          target: { kind: 'collection', id: ref.entityId },
        }),
      );
    } else if (ref.kind === 'page' && !remainingPageIds.has(ref.entityId)) {
      rawDiagnostics.push(
        createDiagnostic({
          code: 'block.binding_missing',
          params: {
            blockId: ref.blockId,
            inputName: ref.inputName,
            entityId: ref.entityId,
            kind: 'page',
          },
          target: { kind: 'page', id: ref.pageId },
        }),
      );
    }
  }

  for (const deletedColId of state.deletedCollectionIds) {
    const childIds = state.collections
      .filter((col) => col.parentId === deletedColId)
      .map((col) => col.id);
    if (childIds.length > 0) {
      rawDiagnostics.push(
        createDiagnostic({
          code: 'collection.has_children',
          params: {
            collectionId: deletedColId,
            count: childIds.length,
            ids: childIds.join(','),
          },
          target: { kind: 'collection', id: deletedColId },
        }),
      );
    }
  }

  state.project.navigation.forEach((navItem, navIndex) => {
    if (!remainingPageIds.has(navItem.pageId)) {
      rawDiagnostics.push(
        createDiagnostic({
          code: 'page.nav_missing_page',
          params: { navIndex, pageId: navItem.pageId },
          target: { kind: 'project', id: PROJECT_FILE_NAME },
        }),
      );
    }
  });

  const diagnostics = aggregateDiagnostics(rawDiagnostics);
  const counts = countDiagnostics(diagnostics);
  const categories = new Map(DIAGNOSTIC_CODES.map((entry) => [entry.code, entry.category]));
  const blockingErrors = diagnostics.filter(
    (entry) =>
      entry.severity === 'error' &&
      ['save', 'relation', 'source'].includes(categories.get(entry.code) ?? ''),
  );

  const previewPageIds =
    state.touchedPageIds.size > 0
      ? [...state.touchedPageIds].filter((id) => state.pages.has(id))
      : overlayPages.filter((p) => p.kind === 'home').map((p) => p.id);

  const overlay: ProposalOverlaySummary = {
    passed: blockingErrors.length === 0,
    errorCount: blockingErrors.length,
    warningCount: counts.warning,
    ...(previewPageIds.length > 0 ? { previewPageIds } : {}),
  };

  if (blockingErrors.length > 0) {
    return {
      ok: false,
      failure: { errorKind: 'diagnostics', diagnostics: blockingErrors },
      overlay,
    };
  }

  const hasContentOverlay =
    state.touchedProject ||
    state.touchedCollections ||
    state.touchedAssets ||
    state.touchedPageIds.size > 0 ||
    state.touchedWorkIds.size > 0 ||
    state.deletedPageIds.size > 0 ||
    state.deletedWorkIds.size > 0 ||
    state.deletedCollectionIds.size > 0 ||
    state.stagedBlocks.size > 0;
  if (!hasContentOverlay && state.pendingPublishes.some((entry) => entry.mode === 'publish')) {
    const checkOutcome = await runCheck(
      { cwd: root, deps, json: true },
      {
        global: { root, waitSeconds: 0, noCommit: false, quiet: true },
        check: { levels: ['publish'], only: [], assertWritable: false },
      },
    );
    if (
      checkOutcome.failure !== undefined &&
      (checkOutcome.failure.errorKind !== 'diagnostics' ||
        (checkOutcome.failure.diagnostics ?? []).some((diag) => diag.severity === 'error'))
    ) {
      const diagCount = checkOutcome.failure.diagnostics?.length ?? 1;
      return {
        ok: false,
        failure: checkOutcome.failure,
        overlay: {
          ...overlay,
          passed: false,
          errorCount: diagCount,
        },
      };
    }
  }

  return {
    ok: true,
    overlay,
    diagnostics,
    state,
  };
}

export interface StageProposalInput {
  readonly title: string;
  readonly summary?: string;
  readonly items: readonly ProposalItem[];
  readonly safetyTier?: SafetyTier;
  readonly expectedRevision?: string;
  readonly createdBy?: { readonly clientName?: string; readonly sessionId?: string };
}

export interface StageProposalResult {
  readonly proposal: ProposalRecord;
  readonly overlay: ProposalOverlaySummary;
  readonly revision: string;
}

/** 将候选变更打包校验并暂存至 `.studio/ai-proposals/<id>.json`（零修改正式文件）。 */
export async function stageProposal(
  root: string,
  input: StageProposalInput,
  deps: KernelDeps,
): Promise<
  | { readonly ok: true; readonly value: StageProposalResult }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const revCheck = await checkExpectedRevision(root, input.expectedRevision);
  if (!revCheck.ok) {
    return revCheck;
  }
  const policyRes = await readAiPolicy(root, deps.now);
  const effectiveTier = input.safetyTier ?? (policyRes.ok ? policyRes.value.safetyTier : 'tiered');

  const validated = await validateProposalOverlay(root, input.items, deps);
  if (!validated.ok) {
    return { ok: false, failure: validated.failure };
  }

  const nowIso = deps.now().toISOString();
  const id = deps.newId();
  const record: ProposalRecord = {
    version: 1,
    id,
    title: input.title,
    ...(input.summary === undefined ? {} : { summary: input.summary }),
    status: 'pending',
    safetyTier: effectiveTier,
    baseRevision: revCheck.currentRevision,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...(input.createdBy === undefined ? {} : { createdBy: input.createdBy }),
    items: input.items.map((item) => ({
      ...item,
      selectedByDefault: item.selectedByDefault ?? true,
      status: item.status ?? 'pending',
    })),
    overlay: validated.overlay,
  };

  const written = await writeProposal(root, record);
  if (!written.ok) {
    return { ok: false, failure: preconditionError('invalid-state', id) };
  }
  return {
    ok: true,
    value: {
      proposal: written.value,
      overlay: validated.overlay,
      revision: revCheck.currentRevision,
    },
  };
}

/** 把已通过校验的 `MemorySiteState` 原子写入磁盘，并返回受影响路径与完整磁盘回滚函数。 */
export async function commitMemorySiteStateToDisk(
  root: string,
  state: MemorySiteState,
  deps: KernelDeps,
): Promise<
  | {
      readonly ok: true;
      readonly touchedPaths: readonly string[];
      readonly rollback: () => Promise<readonly string[]>;
      readonly warnings?: readonly string[];
    }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const touched = new Set<string>();
  const warnings: string[] = [];
  const nowIso = deps.now().toISOString();
  const tracker = createDiskRollbackTracker();
  const worksRoot = worksDirPath(root);
  const pagesRoot = pagesDirPath(root);

  const failWithTrashOutcome = async (
    outcome: Exclude<Awaited<ReturnType<typeof moveWorkToTrash>>, { ok: true }>,
    fallbackPath: string,
    movedTrashIds: readonly string[],
  ): Promise<{ readonly ok: false; readonly failure: CliFailure }> => {
    const rollbackErrors = await tracker.rollback();
    const suffix =
      movedTrashIds.length > 0 || rollbackErrors.length > 0
        ? ` (movedTrash=${movedTrashIds.join(',')}; rollbackErrors=${rollbackErrors.join('; ')})`
        : '';
    if (outcome.reason === 'unreadable') {
      const detail =
        outcome.detail === undefined ? outcome.path : `${outcome.path}: ${outcome.detail}`;
      return {
        ok: false,
        failure: envError({ reason: 'io-error', stderrTail: `${detail}${suffix}` }),
      };
    }
    return {
      ok: false,
      failure: preconditionError('invalid-state', `${fallbackPath}${suffix}`),
    };
  };

  // Phase 1：先写入非破坏性更新（作品 / 素材 / 页面 / 板块 / 原型），解除旧引用；
  // 若本批含合集或作品删除，延迟写 `collections.json` 至 Phase 2 `move*ToTrash` 之后，
  // 含页面删除则延迟写 `project.json`，确保回收区保留完整 provenance（W-01）。
  const deferCollectionsWrite =
    state.deletedWorkIds.size > 0 || state.deletedCollectionIds.size > 0;
  const deferProjectWrite = state.deletedPageIds.size > 0;

  try {
    for (const workId of state.touchedWorkIds) {
      const entry = state.works.get(workId);
      if (entry === undefined) continue;
      const abs = join(worksRoot, `${workId}.md`);
      if (
        !ID_PATTERN.test(workId) ||
        entry.work.id !== workId ||
        !isPathWithinRoot(worksRoot, abs)
      ) {
        await tracker.rollback();
        return {
          ok: false,
          failure: preconditionError('invalid-state', `content/works/${workId}.md`),
        };
      }
      const rel = `content/works/${workId}.md`;
      await tracker.captureFile(abs);
      await writeTextAtomic(abs, writeFrontMatter(entry.work, entry.body));
      touched.add(rel);
    }

    if (state.touchedCollections && !deferCollectionsWrite) {
      const abs = collectionsFilePath(root);
      await tracker.captureFile(abs);
      await writeTextAtomic(abs, canonicalJson(state.collections));
      touched.add('content/collections.json');
    }

    if (state.touchedAssets) {
      // 旋转发生变化时同步重算双色氛围采样，保证 `content/assets.json` 与新方向一致（P2-04）。
      if (state.rotatedAssetIds.size > 0) {
        for (let idx = 0; idx < state.assets.length; idx += 1) {
          const asset = state.assets[idx]!;
          if (!state.rotatedAssetIds.has(asset.id)) {
            continue;
          }
          const resolvedOriginal = await resolveSafeOriginalPath(root, asset.originalPath);
          if (!resolvedOriginal.ok) {
            continue;
          }
          const sampled = await extractAmbientColors(resolvedOriginal.realPath, {
            rotation: asset.rotation ?? 0,
          }).catch(() => undefined);
          if (sampled !== undefined) {
            state.assets[idx] = { ...asset, ambientColors: sampled };
          }
        }
      }
      await tracker.captureFile(join(root, 'content', 'assets.json'));
      await writeAssetsIndex(root, state.assets);
      touched.add('content/assets.json');
      const allWorks = [...state.works.values()].map((entry) => entry.work);
      for (const assetId of state.rotatedAssetIds) {
        const asset = state.assets.find((item) => item.id === assetId);
        if (asset !== undefined) {
          const variantDir = join(publicDirPath(root), asset.sha256);
          const existingNames = await readdir(variantDir).catch(() => [] as string[]);
          for (const name of existingNames) {
            await tracker.captureFile(join(variantDir, name));
          }
          await renderSingleAssetPublicVariants(
            root,
            state.project,
            asset,
            state.assets,
            allWorks,
          ).catch((error: unknown) => {
            const detail = error instanceof Error ? error.message : String(error);
            warnings.push(`asset-variants:${asset.id}:${detail}`);
          });
          const afterNames = await readdir(variantDir).catch(() => [] as string[]);
          const beforeSet = new Set(existingNames);
          for (const name of afterNames) {
            if (!beforeSet.has(name)) {
              tracker.addUndo(async () => {
                await rm(join(variantDir, name), { force: true });
              });
            }
          }
        }
      }
    }

    for (const pageId of state.touchedPageIds) {
      const entry = state.pages.get(pageId);
      if (entry === undefined) continue;
      const abs = join(pagesRoot, `${pageId}.md`);
      if (
        !ID_PATTERN.test(pageId) ||
        entry.page.id !== pageId ||
        !isPathWithinRoot(pagesRoot, abs)
      ) {
        await tracker.rollback();
        return {
          ok: false,
          failure: preconditionError('invalid-state', `content/pages/${pageId}.md`),
        };
      }
      const rel = `content/pages/${pageId}.md`;
      await tracker.captureFile(abs);
      await writeTextAtomic(abs, writeFrontMatter(entry.page, entry.body));
      touched.add(rel);
    }

    if (state.touchedProject && !deferProjectWrite) {
      await tracker.captureFile(projectFilePath(root));
      await writeProjectV2(root, state.project);
      touched.add(PROJECT_FILE_NAME);
    }

    for (const stagedEntry of state.stagedBlocks.values()) {
      const targetDir = projectBlockDirPath(root, stagedEntry.blockId, stagedEntry.version);
      // 先用 lstat 检查软链接，避免 captureFile 的 readFile 提前跟随软链接读出项目外文件内容。
      for (const ancestor of [
        blocksDirPath(root),
        join(blocksDirPath(root), stagedEntry.blockId),
        targetDir,
      ]) {
        const ancestorStat = await lstat(ancestor).catch(() => null);
        if (ancestorStat !== null && ancestorStat.isSymbolicLink()) {
          await tracker.rollback();
          return {
            ok: false,
            failure: preconditionError(
              'invalid-state',
              `blocks/${stagedEntry.blockId}/${stagedEntry.version}`,
            ),
          };
        }
      }
      for (const [name, content] of Object.entries(stagedEntry.files)) {
        if (content !== undefined) {
          const validRel = validateRelativePath(name);
          const candidatePath = join(targetDir, name);
          if (validRel !== null || !isPathWithinRoot(targetDir, candidatePath)) {
            await tracker.rollback();
            return {
              ok: false,
              failure: preconditionError(
                'invalid-state',
                `blocks/${stagedEntry.blockId}/${stagedEntry.version}/${name}`,
              ),
            };
          }
          // 检查 <ver>/ 之内的各级中间子目录是否被预先替换成软链接。
          const relParts = name.split(/[\\/]+/u).filter((part) => part.length > 0);
          let walkDir = targetDir;
          for (let partIdx = 0; partIdx < relParts.length - 1; partIdx += 1) {
            walkDir = join(walkDir, relParts[partIdx] ?? '');
            const dirStat = await lstat(walkDir).catch(() => null);
            if (dirStat !== null && dirStat.isSymbolicLink()) {
              await tracker.rollback();
              return {
                ok: false,
                failure: preconditionError(
                  'invalid-state',
                  `blocks/${stagedEntry.blockId}/${stagedEntry.version}/${name}`,
                ),
              };
            }
          }
          const fileStat = await lstat(candidatePath).catch(() => null);
          if (fileStat !== null && fileStat.isSymbolicLink()) {
            await tracker.rollback();
            return {
              ok: false,
              failure: preconditionError(
                'invalid-state',
                `blocks/${stagedEntry.blockId}/${stagedEntry.version}/${name}`,
              ),
            };
          }
          await tracker.captureFile(candidatePath);
        }
      }
      const writtenBlockPaths = await writeStagedBlockFilesToDisk(
        root,
        stagedEntry.blockId,
        stagedEntry.version,
        stagedEntry.files,
      );
      for (const rel of writtenBlockPaths) {
        touched.add(rel);
      }
    }

    for (const protoUpdate of state.stagedProtoUpdates.values()) {
      const existingProto = await readPrototype(root, protoUpdate.protoId).catch(() => null);
      if (existingProto !== null) {
        const prevManifest = existingProto.manifest;
        tracker.addUndo(async () => {
          await writePrototypeFiles(root, protoUpdate.protoId, { manifest: prevManifest });
        });
        await writePrototypeFiles(root, protoUpdate.protoId, {
          manifest: {
            ...existingProto.manifest,
            status: 'promoted',
            promotedBlockId: protoUpdate.blockId,
            promotedVersion: protoUpdate.version,
            updatedAt: nowIso,
          },
        });
      }
    }
  } catch (error) {
    const rollbackErrors = await tracker.rollback();
    if (rollbackErrors.length > 0) {
      const baseMsg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        failure: ioFailureOf(
          new Error(`${baseMsg}; rollback failed: ${rollbackErrors.join('; ')}`),
        ),
      };
    }
    return { ok: false, failure: ioFailureOf(error) };
  }

  // Phase 2：先执行删除进回收区（页 → 作品 → 自底向上合集），确保磁盘上保留完整的
  // `collections.json` 与 `project.navigation` 供 `move*ToTrash` 准确记录 provenance（W-01）
  const hasAnyDeletes =
    state.deletedPageIds.size > 0 ||
    state.deletedWorkIds.size > 0 ||
    state.deletedCollectionIds.size > 0;
  if (hasAnyDeletes) {
    try {
      await tracker.captureFile(join(root, GITIGNORE_FILE_NAME));
      await tracker.captureFile(trashManifestPath(root));
      await tracker.captureFile(collectionsFilePath(root));
      await tracker.captureFile(projectFilePath(root));
    } catch (error) {
      await tracker.rollback();
      return { ok: false, failure: ioFailureOf(error) };
    }
  }

  const movedTrashIds: string[] = [];
  for (const pageId of state.deletedPageIds) {
    const sourceFile = join(pagesRoot, `${pageId}.md`);
    const trashFile = join(trashContentEntityPath(root, 'pages'), `${pageId}.md`);
    try {
      await tracker.captureTrashMove(sourceFile, trashFile);
    } catch (error) {
      await tracker.rollback();
      return { ok: false, failure: ioFailureOf(error) };
    }
    const res = await movePageToTrash(root, { id: pageId, deletedAt: nowIso });
    if (!res.ok) {
      return failWithTrashOutcome(res, `content/pages/${pageId}.md`, movedTrashIds);
    }
    movedTrashIds.push(pageId);
    for (const p of res.record.changedPaths) touched.add(p);
    touched.add(res.record.originalPath);
  }

  for (const workId of state.deletedWorkIds) {
    const sourceFile = join(worksRoot, `${workId}.md`);
    const trashFile = join(trashContentEntityPath(root, 'works'), `${workId}.md`);
    try {
      await tracker.captureTrashMove(sourceFile, trashFile);
    } catch (error) {
      await tracker.rollback();
      return { ok: false, failure: ioFailureOf(error) };
    }
    const res = await moveWorkToTrash(root, { id: workId, deletedAt: nowIso });
    if (!res.ok) {
      return failWithTrashOutcome(res, `content/works/${workId}.md`, movedTrashIds);
    }
    movedTrashIds.push(workId);
    for (const p of res.record.changedPaths) touched.add(p);
    touched.add(res.record.originalPath);
  }

  if (state.deletedCollectionIds.size > 0) {
    // 若同一提案既把非删除子合集改了父级、又删除原父合集，需先在盘面仅更新非删除合集的
    // `parentId`（保留待删合集原样），再按自底向上顺序逐一调用 `moveCollectionToTrash`。
    const orderedCollectionDeletes: string[] = [...state.deletedCollectionIds];
    try {
      const colFile = collectionsFilePath(root);
      const rawDisk = JSON.parse(
        (await readFile(colFile, 'utf8')).replace(/^\uFEFF/u, ''),
      ) as unknown;
      if (Array.isArray(rawDisk)) {
        const diskEntries = rawDisk.filter(isRecord);
        const stateParentById = new Map(state.collections.map((c) => [c.id, c.parentId]));
        let patchedReparent = false;
        const patchedDisk = diskEntries.map((entry) => {
          const id = typeof entry['id'] === 'string' ? entry['id'] : '';
          if (state.deletedCollectionIds.has(id) || !stateParentById.has(id)) {
            return entry;
          }
          const nextParent = stateParentById.get(id) ?? null;
          if (
            typeof entry['parentId'] === 'string' &&
            state.deletedCollectionIds.has(entry['parentId']) &&
            nextParent !== entry['parentId']
          ) {
            patchedReparent = true;
            return { ...entry, parentId: nextParent };
          }
          return entry;
        });
        if (patchedReparent) {
          await writeTextAtomic(colFile, canonicalJson(patchedDisk));
          touched.add('content/collections.json');
        }

        // 计算深度以便子合集先于父合集进回收区
        const diskParent = new Map<string, string | null>();
        for (const entry of patchedDisk) {
          if (typeof entry['id'] === 'string') {
            diskParent.set(
              entry['id'],
              typeof entry['parentId'] === 'string' ? entry['parentId'] : null,
            );
          }
        }
        const depthOf = (id: string): number => {
          let depth = 0;
          const seen = new Set<string>([id]);
          let cursor = diskParent.get(id) ?? null;
          while (cursor !== null && !seen.has(cursor)) {
            seen.add(cursor);
            depth += 1;
            cursor = diskParent.get(cursor) ?? null;
          }
          return depth;
        };
        orderedCollectionDeletes.sort((a, b) => depthOf(b) - depthOf(a));
      }
    } catch {
      // Fall back to default iteration order if collections.json cannot be pre-sorted.
    }

    for (const colId of orderedCollectionDeletes) {
      const trashSnapshot = join(trashContentEntityPath(root, 'collections'), `${colId}.json`);
      try {
        await tracker.captureFile(trashSnapshot);
      } catch (error) {
        await tracker.rollback();
        return { ok: false, failure: ioFailureOf(error) };
      }
      const res = await moveCollectionToTrash(root, { id: colId, deletedAt: nowIso });
      if (!res.ok) {
        return failWithTrashOutcome(res, 'content/collections.json', movedTrashIds);
      }
      movedTrashIds.push(colId);
      for (const p of res.record.changedPaths) touched.add(p);
    }
  }

  // Phase 3：收尾对齐非删除类改动（`collections.json` / `project.json`）并写入部署台账
  try {
    if (state.touchedCollections && deferCollectionsWrite) {
      const colFile = collectionsFilePath(root);
      const targetText = canonicalJson(state.collections);
      const currentText = await readFile(colFile, 'utf8').catch(() => null);
      if (currentText !== targetText) {
        await tracker.captureFile(colFile);
        await writeTextAtomic(colFile, targetText);
        touched.add('content/collections.json');
      }
    }
    if (state.touchedProject && deferProjectWrite) {
      const projFile = projectFilePath(root);
      const targetText = canonicalJson(state.project);
      const currentText = await readFile(projFile, 'utf8').catch(() => null);
      if (currentText !== targetText) {
        await tracker.captureFile(projFile);
        await writeProjectV2(root, state.project);
        touched.add(PROJECT_FILE_NAME);
      }
    }
  } catch (error) {
    const rollbackErrors = await tracker.rollback();
    if (rollbackErrors.length > 0) {
      const baseMsg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        failure: ioFailureOf(
          new Error(`${baseMsg}; rollback failed: ${rollbackErrors.join('; ')}`),
        ),
      };
    }
    return { ok: false, failure: ioFailureOf(error) };
  }

  for (const entry of state.pendingDeployRecords) {
    try {
      await tracker.captureFile(join(root, '.studio', 'deployments.json'));
    } catch (error) {
      await tracker.rollback();
      return { ok: false, failure: ioFailureOf(error) };
    }
    const recorded = await recordDeployLedgerEntry(root, entry, {
      now: deps.now,
      newId: deps.newId,
    });
    if (!recorded.ok) {
      const rollbackErrors = await tracker.rollback();
      const suffix =
        movedTrashIds.length > 0 || rollbackErrors.length > 0
          ? ` (movedTrash=${movedTrashIds.join(',')}; rollbackErrors=${rollbackErrors.join('; ')})`
          : '';
      return {
        ok: false,
        failure: preconditionError('invalid-state', `.studio/deployments.json${suffix}`),
      };
    }
  }

  return {
    ok: true,
    touchedPaths: [...touched].sort(),
    rollback: () => tracker.rollback(),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}

function deterministicCommitSummary(proposalId: string, itemCount: number): string {
  const uuidLike = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
  const tsLike = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|\b\d{2}:\d{2}:\d{2}\b/u;
  if (uuidLike.test(proposalId) || tsLike.test(proposalId) || proposalId.trim() === '') {
    return `proposal-${String(itemCount)}-items`;
  }
  return proposalId.trim();
}

export interface ApplyProposalOptions {
  readonly expectedRevision?: string;
  readonly noCommit?: boolean;
  readonly sessionId?: string;
  readonly requireAutoTier?: boolean;
}

const NON_SOURCE_MUTATING_OPERATIONS: ReadonlySet<ProposalOperationKind> = new Set([
  'publish-site',
  'record-deployment',
]);

export interface ApplyProposalResult {
  readonly proposal: ProposalRecord;
  readonly commitId: string | null;
  readonly revision: string;
  readonly touchedPaths: readonly string[];
  readonly publishResults?: readonly Readonly<Record<string, unknown>>[];
  readonly rebasedFromRevision?: string;
  readonly proposalStatusPersisted?: boolean;
  readonly warnings?: readonly string[];
}

const POST_COMMIT_STATUS_RETRY_DELAYS_MS = [25, 75] as const;

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function proposalWriteFailureReason(failed: {
  readonly diagnostics: readonly Diagnostic[];
}): string {
  const raw = failed.diagnostics[0]?.params?.['reason'];
  return typeof raw === 'string' && raw !== '' ? raw : 'write-failed';
}

async function retryWriteProposal(
  root: string,
  proposal: ProposalRecord,
): Promise<
  | { readonly ok: true; readonly value: ProposalRecord }
  | { readonly ok: false; readonly reason: string }
> {
  let lastReason = 'write-failed';
  for (let attempt = 0; attempt <= POST_COMMIT_STATUS_RETRY_DELAYS_MS.length; attempt += 1) {
    const saved = await writeProposal(root, proposal);
    if (saved.ok) {
      return { ok: true, value: saved.value };
    }
    lastReason = `write-failed:${proposalWriteFailureReason(saved)}`;
    const delay = POST_COMMIT_STATUS_RETRY_DELAYS_MS[attempt];
    if (delay !== undefined) {
      await sleepMs(delay);
    }
  }
  return { ok: false, reason: lastReason };
}

/**
 * 采纳暂存提案：
 * 1. 获取 `.lock`（尊重活跃会话锁）；
 * 2. 校验 `If-Match` 修订指纹（同时防陈旧提案覆盖后续改动）；
 * 3. 纯内存零写盘复核选中条目；
 * 4. 原子落盘选中条目并通过 `@psb/git-service`（`formatCommitMessage`）单意图提交；
 * 5. 更新提案状态为 `'applied'` 或 `'partially-applied'`。
 */
export async function applyProposal(
  root: string,
  proposalId: string,
  selectedItemIds: readonly string[] | undefined,
  deps: KernelDeps,
  options: ApplyProposalOptions = {},
): Promise<
  | { readonly ok: true; readonly value: ApplyProposalResult }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const initialRead = await readProposal(root, proposalId);
  if (!initialRead.ok) {
    return {
      ok: false,
      failure: usageError({
        arg: 'proposalId',
        expected: 'valid proposal id',
        received: proposalId,
      }),
    };
  }
  if (initialRead.value === null) {
    return {
      ok: false,
      failure: preconditionError('not-found', `.studio/ai-proposals/${proposalId}.json`),
    };
  }
  if (initialRead.value.status === 'applied' || initialRead.value.status === 'discarded') {
    return {
      ok: false,
      failure: preconditionError('invalid-state', `.studio/ai-proposals/${proposalId}.json`),
    };
  }

  type DeferredPublishPayload = {
    readonly proposal: ProposalRecord;
    readonly selectedItems: readonly ProposalItem[];
    readonly allAppliedIds: ReadonlySet<string>;
    readonly nextStatus: ProposalRecord['status'];
    readonly commitId: string | null;
    readonly currentRevision: string;
    readonly rebasedFromRevision?: string;
    readonly touchedPaths: readonly string[];
    readonly pendingPublishes: readonly PendingPublishAction[];
    readonly warnings: readonly string[];
  };

  const locked = await withWriteLock(
    root,
    {
      appVersion: deps.appVersion,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    },
    { waitSeconds: 0, purpose: 'block-project' },
    async (): Promise<
      | { readonly ok: true; readonly value: ApplyProposalResult }
      | { readonly ok: true; readonly deferred: DeferredPublishPayload }
      | { readonly ok: false; readonly failure: CliFailure }
    > => {
      const sourceGate = await cliSourceWriteGate(root);
      if (sourceGate !== null) {
        return { ok: false, failure: sourceGate };
      }
      const pendingGate = await pendingHistoryGate(root);
      if (pendingGate !== null) {
        return { ok: false, failure: pendingGate };
      }
      if (options.requireAutoTier === true) {
        const policy = await readAiPolicy(root, deps.now);
        if (!policy.ok || policy.value.safetyTier !== 'auto') {
          return {
            ok: false,
            failure: {
              errorKind: 'precondition',
              precondition: {
                reason: 'human-approval-required',
                path: '.studio/ai-policy.json',
              },
            },
          };
        }
      }

      const freshRead = await readProposal(root, proposalId);
      if (!freshRead.ok || freshRead.value === null) {
        return {
          ok: false,
          failure: preconditionError('not-found', `.studio/ai-proposals/${proposalId}.json`),
        };
      }
      const proposal = freshRead.value;
      if (proposal.status === 'applied' || proposal.status === 'discarded') {
        return {
          ok: false,
          failure: preconditionError('invalid-state', `.studio/ai-proposals/${proposalId}.json`),
        };
      }

      const requestedIds =
        selectedItemIds !== undefined
          ? selectedItemIds
          : proposal.items
              .filter((item) => item.selectedByDefault !== false && item.status !== 'applied')
              .map((item) => item.id);
      const selectedSet = new Set(requestedIds);
      const selectedItems = proposal.items.filter(
        (item) =>
          selectedSet.has(item.id) && item.status !== 'applied' && item.status !== 'discarded',
      );

      const revRes = await computeContentRevision(root, deps.now);
      if (!revRes.ok) {
        return { ok: false, failure: preconditionError('not-a-project', root) };
      }
      const currentRevision = revRes.value.revision;
      const isNonSourceOnly =
        selectedItems.length > 0 &&
        selectedItems.every((item) => NON_SOURCE_MUTATING_OPERATIONS.has(item.operation));
      const allowRebasedNonSource =
        isNonSourceOnly &&
        (options.expectedRevision === undefined ||
          options.expectedRevision === proposal.baseRevision ||
          options.expectedRevision === currentRevision);
      // 同时校核调用方 If-Match 与提案自身 baseRevision，禁止传入最新 expectedRevision 绕过陈旧提案检查（W-24）
      if (
        options.expectedRevision !== undefined &&
        options.expectedRevision !== currentRevision &&
        !allowRebasedNonSource
      ) {
        return {
          ok: false,
          failure: revisionConflictFailure(options.expectedRevision, currentRevision),
        };
      }
      if (proposal.baseRevision !== currentRevision && !allowRebasedNonSource) {
        return {
          ok: false,
          failure: revisionConflictFailure(proposal.baseRevision, currentRevision),
        };
      }
      const rebasedFromRevision =
        proposal.baseRevision !== currentRevision && allowRebasedNonSource
          ? proposal.baseRevision
          : undefined;

      if (selectedItems.length === 0) {
        return {
          ok: false,
          failure: usageError({
            arg: 'itemIds',
            expected: 'at least one pending proposal item id',
            received: JSON.stringify(requestedIds),
          }),
        };
      }

      const validated = await validateProposalOverlay(root, selectedItems, deps);
      if (!validated.ok) {
        return { ok: false, failure: validated.failure };
      }

      const written = await commitMemorySiteStateToDisk(root, validated.state, deps);
      if (!written.ok) {
        return written;
      }

      const allAppliedIds = new Set<string>([
        ...(proposal.appliedItemIds ?? []),
        ...selectedItems.map((item) => item.id),
      ]);
      const nextStatus: ProposalRecord['status'] =
        allAppliedIds.size >= proposal.items.length ? 'applied' : 'partially-applied';

      const committed =
        written.touchedPaths.length > 0
          ? await commitChanges({
              root,
              command: 'ai proposal apply',
              summary: deterministicCommitSummary(proposal.id, selectedItems.length),
              details: {
                proposal: ID_PATTERN.test(proposal.id)
                  ? proposal.id
                  : deterministicCommitSummary(proposal.id, selectedItems.length),
                items: selectedItems.length,
                status: nextStatus,
              },
              paths: written.touchedPaths,
              noCommit: options.noCommit === true,
            })
          : { ok: true as const, commitId: null };
      if (!committed.ok) {
        await written.rollback();
        return { ok: false, failure: committed.failure };
      }

      const diskWarnings = written.warnings ?? [];
      if (validated.state.pendingPublishes.length > 0) {
        return {
          ok: true,
          deferred: {
            proposal,
            selectedItems,
            allAppliedIds,
            nextStatus,
            commitId: committed.commitId,
            currentRevision,
            ...(rebasedFromRevision === undefined ? {} : { rebasedFromRevision }),
            touchedPaths: written.touchedPaths,
            pendingPublishes: validated.state.pendingPublishes,
            warnings: diskWarnings,
          },
        };
      }

      const nextRev = await computeContentRevision(root, deps.now);
      const resolvedRevision = nextRev.ok ? nextRev.value.revision : currentRevision;

      const updatedItems: ProposalItem[] = proposal.items.map((item) => {
        if (allAppliedIds.has(item.id)) {
          return { ...item, status: 'applied' };
        }
        if (item.status === 'discarded') {
          return item;
        }
        return {
          ...item,
          status: nextStatus === 'partially-applied' ? 'pending' : 'skipped',
        };
      });

      const shouldAdvanceBaseRevision =
        rebasedFromRevision !== undefined ||
        (nextStatus === 'partially-applied' &&
          !hasOverlappingStaleFullSnapshot(selectedItems, proposal.items, allAppliedIds));

      const updatedProposal: ProposalRecord = {
        ...proposal,
        status: nextStatus,
        ...(shouldAdvanceBaseRevision ? { baseRevision: resolvedRevision } : {}),
        updatedAt: deps.now().toISOString(),
        items: updatedItems,
        appliedItemIds: [...allAppliedIds],
        ...(committed.commitId === null ? {} : { commitId: committed.commitId }),
      };

      const savedProposal = await retryWriteProposal(root, updatedProposal);
      if (!savedProposal.ok) {
        const warning = `proposal-status-not-persisted:${proposalId}:${savedProposal.reason}`;
        const allWarnings = [...diskWarnings, warning];
        const fallbackProposal: ProposalRecord = {
          ...proposal,
          status: nextStatus,
          updatedAt: updatedProposal.updatedAt,
          items: updatedItems,
          appliedItemIds: [...allAppliedIds],
          ...(committed.commitId === null ? {} : { commitId: committed.commitId }),
        };
        return {
          ok: true,
          value: {
            proposal: fallbackProposal,
            commitId: committed.commitId,
            revision: resolvedRevision,
            touchedPaths: written.touchedPaths,
            proposalStatusPersisted: false,
            warnings: allWarnings,
            ...(rebasedFromRevision === undefined ? {} : { rebasedFromRevision }),
          },
        };
      }

      return {
        ok: true,
        value: {
          proposal: savedProposal.value,
          commitId: committed.commitId,
          revision: resolvedRevision,
          touchedPaths: written.touchedPaths,
          ...(diskWarnings.length === 0 ? {} : { warnings: diskWarnings }),
          ...(rebasedFromRevision === undefined ? {} : { rebasedFromRevision }),
        },
      };
    },
  );

  if (!locked.ok) {
    return { ok: false, failure: locked.failure };
  }
  if (!locked.value.ok) {
    return locked.value;
  }
  if (!('deferred' in locked.value)) {
    return locked.value;
  }

  // 非会话锁已释放，此时调用 runBuild / runPublish 不会与 applyProposal 自身的 process 锁死锁；
  // 若外部传入了 sessionId，session 锁仍保持持有，runBuild / runPublish 会按同一 sessionId 重入。
  const { deferred } = locked.value;
  const cmdCtx = { cwd: root, deps, json: true };
  const publishResults: Record<string, unknown>[] = [];
  for (let idx = 0; idx < deferred.pendingPublishes.length; idx += 1) {
    const action = deferred.pendingPublishes[idx]!;
    const global = {
      root,
      waitSeconds: 0,
      noCommit: options.noCommit === true || action.noCommit,
      quiet: true,
      ...(options.sessionId === undefined ? {} : { session: options.sessionId }),
    };
    const outcome =
      action.mode === 'build'
        ? await runBuild(cmdCtx, {
            global,
            build: {
              locales: [...action.locales],
              preview: false,
              allowPartial: action.allowPartial,
            },
          })
        : await runPublish(cmdCtx, {
            global,
            publish: {
              locales: [...action.locales],
              excludes: [],
            },
          });
    if (outcome.failure !== undefined) {
      const pendingItemIds = new Set(
        deferred.pendingPublishes
          .slice(idx)
          .map((pending) => pending.itemId)
          .filter((itemId): itemId is string => itemId !== undefined),
      );
      const committedIds = new Set(
        [...deferred.allAppliedIds].filter((itemId) => !pendingItemIds.has(itemId)),
      );
      const partialStatus: ProposalRecord['status'] =
        committedIds.size > 0 ? 'partially-applied' : deferred.proposal.status;
      const partialSaveLocked = await withWriteLock(
        root,
        {
          appVersion: deps.appVersion,
          ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
        },
        { waitSeconds: 0, purpose: 'block-project' },
        async () => {
          const revRes = await computeContentRevision(root, deps.now);
          const partialItems: ProposalItem[] = deferred.proposal.items.map((item) => {
            if (committedIds.has(item.id)) {
              return { ...item, status: 'applied' };
            }
            if (item.status === 'discarded') {
              return item;
            }
            return { ...item, status: 'pending' };
          });
          const partialProposal: ProposalRecord = {
            ...deferred.proposal,
            status: partialStatus,
            ...(revRes.ok && committedIds.size > 0 ? { baseRevision: revRes.value.revision } : {}),
            updatedAt: deps.now().toISOString(),
            items: partialItems,
            appliedItemIds: [...committedIds],
            ...(deferred.commitId === null ? {} : { commitId: deferred.commitId }),
          };
          return writeProposal(root, partialProposal);
        },
      );
      if (!partialSaveLocked.ok) {
        deps.stderr(
          `psb proposal ${proposalId}: failed to acquire lock to record publish failure (${partialSaveLocked.failure.errorKind})\n`,
        );
      } else if (!partialSaveLocked.value.ok) {
        deps.stderr(
          `psb proposal ${proposalId}: failed to persist publish failure status (${proposalWriteFailureReason(partialSaveLocked.value)})\n`,
        );
      }
      for (const warning of deferred.warnings) {
        deps.stderr(`psb proposal ${proposalId}: ${warning}\n`);
      }
      return { ok: false, failure: outcome.failure };
    }
    publishResults.push({
      mode: action.mode,
      ...(isRecord(outcome.value) ? outcome.value : {}),
    });
  }

  const updatedItems: ProposalItem[] = deferred.proposal.items.map((item) => {
    if (deferred.allAppliedIds.has(item.id)) {
      return { ...item, status: 'applied' };
    }
    if (item.status === 'discarded') {
      return item;
    }
    return {
      ...item,
      status: deferred.nextStatus === 'partially-applied' ? 'pending' : 'skipped',
    };
  });
  const fallbackUpdatedAt = deps.now().toISOString();
  const fallbackProposal: ProposalRecord = {
    ...deferred.proposal,
    status: deferred.nextStatus,
    updatedAt: fallbackUpdatedAt,
    items: updatedItems,
    appliedItemIds: [...deferred.allAppliedIds],
    ...(deferred.commitId === null ? {} : { commitId: deferred.commitId }),
  };

  let lastReason = 'lock-unavailable';
  let lastRevision = deferred.currentRevision;
  for (let attempt = 0; attempt <= POST_COMMIT_STATUS_RETRY_DELAYS_MS.length; attempt += 1) {
    const saveLocked = await withWriteLock(
      root,
      {
        appVersion: deps.appVersion,
        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      },
      { waitSeconds: 0, purpose: 'block-project' },
      async (): Promise<
        | { readonly ok: true; readonly proposal: ProposalRecord; readonly revision: string }
        | { readonly ok: false; readonly reason: string; readonly revision: string }
      > => {
        const nextRev = await computeContentRevision(root, deps.now);
        const resolvedRevision = nextRev.ok ? nextRev.value.revision : deferred.currentRevision;
        const shouldAdvanceBaseRevision =
          deferred.rebasedFromRevision !== undefined ||
          (deferred.nextStatus === 'partially-applied' &&
            !hasOverlappingStaleFullSnapshot(
              deferred.selectedItems,
              deferred.proposal.items,
              deferred.allAppliedIds,
            ));

        const updatedProposal: ProposalRecord = {
          ...deferred.proposal,
          status: deferred.nextStatus,
          ...(shouldAdvanceBaseRevision ? { baseRevision: resolvedRevision } : {}),
          updatedAt: deps.now().toISOString(),
          items: updatedItems,
          appliedItemIds: [...deferred.allAppliedIds],
          ...(deferred.commitId === null ? {} : { commitId: deferred.commitId }),
        };

        const savedProposal = await writeProposal(root, updatedProposal);
        if (!savedProposal.ok) {
          return {
            ok: false,
            reason: `write-failed:${proposalWriteFailureReason(savedProposal)}`,
            revision: resolvedRevision,
          };
        }
        return { ok: true, proposal: savedProposal.value, revision: resolvedRevision };
      },
    );
    if (saveLocked.ok && saveLocked.value.ok) {
      return {
        ok: true,
        value: {
          proposal: saveLocked.value.proposal,
          commitId: deferred.commitId,
          revision: saveLocked.value.revision,
          touchedPaths: deferred.touchedPaths,
          publishResults,
          ...(deferred.warnings.length === 0 ? {} : { warnings: deferred.warnings }),
          ...(deferred.rebasedFromRevision === undefined
            ? {}
            : { rebasedFromRevision: deferred.rebasedFromRevision }),
        },
      };
    }
    if (!saveLocked.ok) {
      lastReason = `lock-${saveLocked.failure.errorKind}`;
    } else if (!saveLocked.value.ok) {
      lastReason = saveLocked.value.reason;
      lastRevision = saveLocked.value.revision;
    }
    const delay = POST_COMMIT_STATUS_RETRY_DELAYS_MS[attempt];
    if (delay !== undefined) {
      await sleepMs(delay);
    }
  }

  return {
    ok: true,
    value: {
      proposal: fallbackProposal,
      commitId: deferred.commitId,
      revision: lastRevision,
      touchedPaths: deferred.touchedPaths,
      publishResults,
      proposalStatusPersisted: false,
      warnings: [...deferred.warnings, `proposal-status-not-persisted:${proposalId}:${lastReason}`],
      ...(deferred.rebasedFromRevision === undefined
        ? {}
        : { rebasedFromRevision: deferred.rebasedFromRevision }),
    },
  };
}

/** 丢弃暂存提案：仅标记 `'discarded'`，绝不触碰任何正式文件。 */
export async function discardProposal(
  root: string,
  proposalId: string,
  deps: KernelDeps,
  options: { readonly sessionId?: string } = {},
): Promise<
  | { readonly ok: true; readonly value: { readonly proposal: ProposalRecord } }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const locked = await withWriteLock(
    root,
    {
      appVersion: deps.appVersion,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    },
    { waitSeconds: 0, purpose: 'block-project' },
    async (): Promise<
      | { readonly ok: true; readonly value: { readonly proposal: ProposalRecord } }
      | { readonly ok: false; readonly failure: CliFailure }
    > => {
      const read = await readProposal(root, proposalId);
      if (!read.ok) {
        return {
          ok: false,
          failure: usageError({
            arg: 'proposalId',
            expected: 'valid proposal id',
            received: proposalId,
          }),
        };
      }
      if (read.value === null) {
        return {
          ok: false,
          failure: preconditionError('not-found', `.studio/ai-proposals/${proposalId}.json`),
        };
      }
      const proposal = read.value;
      if (proposal.status === 'applied') {
        return {
          ok: false,
          failure: preconditionError('invalid-state', `.studio/ai-proposals/${proposalId}.json`),
        };
      }
      const updated: ProposalRecord = {
        ...proposal,
        status: 'discarded',
        updatedAt: deps.now().toISOString(),
        items: proposal.items.map((item) => ({
          ...item,
          status: item.status === 'applied' ? 'applied' : 'discarded',
        })),
      };
      const saved = await writeProposal(root, updated);
      if (!saved.ok) {
        return {
          ok: false,
          failure: preconditionError('invalid-state', `.studio/ai-proposals/${proposalId}.json`),
        };
      }
      return { ok: true, value: { proposal: saved.value } };
    },
  );
  if (!locked.ok) {
    return { ok: false, failure: locked.failure };
  }
  return locked.value;
}
