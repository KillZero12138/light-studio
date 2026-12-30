import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  blockSnapshotDigest,
  blockHistoryViews,
  type BlockHistoryInputs,
  composeBlockPages,
  createBlockPageView,
  finalizeBlockManifest,
  type BlockPageView,
} from '@psb/compose';
import type { AssetArtifact, BlockSourceSnapshot, SiteManifestV2 } from '@psb/core-schema';
import {
  ReadableSiteManifestSchema,
  computeExifFrameTotalHeight,
  effectiveAssetDimensions,
} from '@psb/core-schema';
import { sha256Hex } from '@psb/media';
import {
  canonicalJson,
  isActiveTrashEntry,
  readProjectDocument,
  readTrashManifest,
} from '@psb/project-io';
import {
  renderBlockPage,
  type BlockOutputFile,
  type BlockRenderBundle,
  type RuntimeVendorMap,
} from '@psb/site-runtime';
import { assembleReport } from '@psb/validation';
import type { BuildArgs, GlobalArgs } from '../args.js';
import { loadBlockSource } from '../block-source.js';
import { buildBlockCheckInput, readPrevPublishedWorkIds } from '../check-input.js';
import { blockingDiagnostics, runChecks } from '../check-run.js';
import { diagnosticsError, envError, schemaError, usageError, versionError } from '../errors.js';
import { withWriteLock } from '../lock.js';
import { failed, succeeded, type CommandContext, type CommandOutcome } from '../types.js';
import { ensureProjectProtectedVariants } from './media-protection.js';
import {
  DIST_DIR,
  PREVIEW_DIR,
  PUBLISH_RECORD_FILE,
  cleanupStagedLocales,
  promoteStagedLocales,
  recordInputs,
  stageLocale,
  stampOf,
  undeclaredLocale,
  writeIndex,
  trashWorkAssetId,
  type Attempt,
  type ArtifactRecord,
  type StagedLocaleRecord,
  type WritableLocalePlan,
} from './build-shared.js';

export interface BlockLocalePlan extends WritableLocalePlan {
  readonly manifest: SiteManifestV2;
}

export function planBlockLocale(
  ctx: CommandContext,
  input: {
    readonly snapshot: BlockSourceSnapshot;
    readonly bundles: readonly BlockRenderBundle[];
    readonly runtimeVendors?: RuntimeVendorMap;
    readonly locale: string;
    readonly buildId: string;
    readonly purpose: 'production' | 'review';
    readonly previewBasePath?: string;
    readonly verifySourceSnapshot: () => Promise<boolean>;
    readonly previousManifest?: SiteManifestV2;
    readonly history?: BlockHistoryInputs;
  },
): Attempt<BlockLocalePlan> {
  const isMultiLocaleProduction =
    input.previewBasePath === undefined &&
    input.snapshot.project.site.locales.length > 1 &&
    input.snapshot.project.site.basePath !== '';
  const renderSnapshot =
    input.previewBasePath !== undefined
      ? {
          ...input.snapshot,
          project: {
            ...input.snapshot.project,
            site: {
              ...input.snapshot.project.site,
              basePath: input.previewBasePath + '/' + encodeURIComponent(input.locale),
            },
          },
        }
      : isMultiLocaleProduction
        ? {
            ...input.snapshot,
            project: {
              ...input.snapshot.project,
              site: {
                ...input.snapshot.project.site,
                basePath:
                  input.snapshot.project.site.basePath + '/' + encodeURIComponent(input.locale),
              },
            },
          }
        : input.snapshot;
  const hreflangBasePath =
    input.previewBasePath !== undefined
      ? input.previewBasePath
      : isMultiLocaleProduction
        ? input.snapshot.project.site.basePath
        : undefined;
  const resolved = composeBlockPages(renderSnapshot, {
    locale: input.locale,
    purpose: input.purpose,
    sha256Hex,
  });
  const pages: Array<{
    view: BlockPageView;
    html: string;
    blocks: SiteManifestV2['pages'][number]['blocks'];
    resources: string[];
    imagePaths: readonly string[];
  }> = [];
  const output = new Map<string, BlockOutputFile>();
  for (const page of resolved) {
    if (input.snapshot.project.addresses[input.locale]?.[page.pageId] === undefined) continue;
    if (input.purpose === 'production' && (!page.contentReady || !page.publishable))
      return { ok: false, failure: diagnosticsError([...page.diagnostics]) };
    const view = {
      ...createBlockPageView(renderSnapshot, page),
      ...(hreflangBasePath === undefined ? {} : { hreflangBasePath }),
    };
    const rendered = renderBlockPage({
      page: view,
      bundles: input.bundles,
      purpose: input.purpose,
      sha256Hex,
      ...(input.runtimeVendors === undefined ? {} : { runtimeVendors: input.runtimeVendors }),
    });
    if (!rendered.ok) return { ok: false, failure: diagnosticsError(rendered.diagnostics) };
    for (const resource of rendered.value.resources) output.set(resource.path, resource);
    pages.push({
      view,
      html: rendered.value.rendered.html,
      blocks: rendered.value.blocks,
      resources: rendered.value.resources.map((file) => file.path),
      imagePaths: rendered.value.imagePaths,
    });
  }
  const historyViews = blockHistoryViews({
    snapshot: renderSnapshot,
    locale: input.locale,
    current: pages.map((page) => page.view),
    sha256Hex,
    ...(input.previousManifest ? { previous: input.previousManifest } : {}),
    ...(input.history ? { history: input.history } : {}),
  });
  for (const historyView of historyViews) {
    const view = {
      ...historyView,
      ...(hreflangBasePath === undefined ? {} : { hreflangBasePath }),
    };
    const rendered = renderBlockPage({
      page: view,
      bundles: [],
      purpose: input.purpose,
      sha256Hex,
    });
    if (!rendered.ok) return { ok: false, failure: diagnosticsError(rendered.diagnostics) };
    for (const file of rendered.value.resources) output.set(file.path, file);
    pages.push({
      view,
      html: rendered.value.rendered.html,
      blocks: [],
      resources: rendered.value.resources.map((file) => file.path),
      imagePaths: [],
    });
  }
  const usedImages = new Set(pages.flatMap((page) => page.imagePaths));
  const exifFrame = input.snapshot.project.settings.mediaProtection?.exifFrame;
  const mappedAssets: AssetArtifact[] = input.snapshot.assets.map((asset) => {
    const dims = effectiveAssetDimensions(asset);
    return {
      assetId: asset.id,
      sha256: asset.sha256,
      width: dims.width,
      height:
        exifFrame?.enabled === true
          ? computeExifFrameTotalHeight(dims.width, dims.height, exifFrame.borderRatio)
          : dims.height,
      files: [...(input.snapshot.assetFiles?.[asset.id] ?? [])]
        .sort((left, right) => left.w - right.w || left.format.localeCompare(right.format))
        .map((file) => ({
          ...file,
          path: 'assets/' + asset.sha256.slice(0, 12) + '-' + file.w + '.' + file.format,
        }))
        .filter((file) => usedImages.has(file.path)),
      usedBy: [
        ...new Set(
          pages
            .filter((page) =>
              page.imagePaths.some((path) =>
                path.startsWith('assets/' + asset.sha256.slice(0, 12) + '-'),
              ),
            )
            .map((page) => page.view.id),
        ),
      ],
    };
  });
  for (const asset of mappedAssets)
    if (asset.usedBy.length > 0 && asset.files.length === 0)
      return {
        ok: false,
        failure: diagnosticsError([
          {
            code: 'block.resource_invalid',
            severity: 'error',
            params: { blockId: asset.assetId, resource: 'derived-image', reason: 'missing' },
            target: { kind: 'artifact', id: 'assets/' + asset.assetId },
          },
        ]),
      };
  const assets = mappedAssets.filter((asset) => asset.files.length > 0);
  const resources: SiteManifestV2['resources'] = [...output.values()].map((file) => ({
    path: file.path,
    kind: file.kind,
    sha256: file.sha256,
    bytes: file.bytes.byteLength,
    usedBy: [
      ...new Set(
        pages.filter((page) => page.resources.includes(file.path)).map((page) => page.view.id),
      ),
    ],
  }));
  for (const asset of assets)
    for (const file of asset.files) {
      resources.push({
        path: file.path,
        kind: 'image',
        sha256: file.sha256,
        bytes: file.bytes,
        usedBy: asset.usedBy,
      });
      for (const page of pages)
        if (page.imagePaths.includes(file.path)) page.resources.push(file.path);
    }
  const manifest = finalizeBlockManifest({
    snapshot: input.snapshot,
    pages,
    resources,
    assets,
    buildId: input.buildId,
    locale: input.locale,
    builtAt: ctx.deps.now().toISOString(),
    purpose: input.purpose,
    sha256Hex,
  });
  const xml = (value: string): string =>
    value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  const localePrefix =
    input.snapshot.project.site.locales.length > 1 ? '/' + encodeURIComponent(input.locale) : '';
  const sitemap =
    '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
    manifest.pages
      .filter((page) => page.indexable)
      .map(
        (page) =>
          '<url><loc>' +
          xml(
            input.snapshot.project.site.basePath +
              localePrefix +
              '/' +
              (page.address === 'index' ? '' : page.address + '/'),
          ) +
          '</loc></url>',
      )
      .join('') +
    '</urlset>';
  return {
    ok: true,
    value: {
      locale: input.locale,
      manifest,
      rendered: pages.map((page) => ({
        kind: page.view.kind,
        path: page.view.path,
        html: page.html,
      })),
      outputFiles: [...output.values()],
      verifySourceSnapshot: input.verifySourceSnapshot,
      additionalFiles: [
        { path: 'sitemap.xml', content: sitemap },
        { path: 'robots.txt', content: 'User-agent: *\nAllow: /\n' },
      ],
    },
  };
}

async function previousManifest(directory: string): Promise<SiteManifestV2 | undefined> {
  try {
    const parsed = ReadableSiteManifestSchema.safeParse(
      JSON.parse(await readFile(join(directory, 'site-manifest.json'), 'utf8')),
    );
    return parsed.success && parsed.data.schemaVersion === 2 ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface BlockPublishArchive {
  readonly blocking: readonly {
    readonly code: string;
    readonly pageId: string;
    readonly target: 'page' | 'work';
    readonly decision: 'exclude';
    readonly origin: 'user' | 'rule';
  }[];
  readonly excluded: readonly {
    readonly kind: 'page' | 'work';
    readonly id: string;
    readonly code: string;
  }[];
}

export async function runBlockBuild(
  ctx: CommandContext,
  input: {
    readonly global: GlobalArgs;
    readonly build: BuildArgs;
    readonly publish?: {
      readonly id: string;
      readonly excludes?: readonly { readonly kind: 'page' | 'work'; readonly id: string }[];
      readonly record: (
        plan: BlockLocalePlan,
        directory: string,
        archive: BlockPublishArchive,
      ) => Promise<{ readonly previousPublishId: string | null; readonly content: string }>;
    };
  },
): Promise<CommandOutcome> {
  const { global, build, publish } = input;
  const loadOptions = {
    toolVersion: ctx.deps.version,
    ...(ctx.deps.productionStyleFamilyRoots === undefined
      ? {}
      : { productionStyleFamilyRoots: ctx.deps.productionStyleFamilyRoots }),
    ...(ctx.deps.runtimeVendorRoots === undefined
      ? {}
      : { runtimeVendorRoots: ctx.deps.runtimeVendorRoots }),
  };

  // 版本门与语言预检（纯只读，绝不在 `.lock` 之外修改或删除 `assets/public/`，V-07）。
  // 与 `loadBlockSource` 一致地直接读取 `readProjectDocument`，保留非法 v2 形状在
  // `runBuild` / `runPublish` 顶层捕获为 `internal` 的既有错误分层（不经 `readBlockProject` 转成 `schema`）。
  const document = await readProjectDocument(global.root);
  if (!document.ok)
    return failed(
      versionError({
        found: Number(document.diagnostics[0]?.params['found'] ?? 3),
        supported: 2,
      }),
    );
  if (document.value.kind !== 'v2')
    return failed(
      schemaError([
        { path: 'schemaVersion', expected: '2', received: '1', sourceFile: 'project.json' },
      ]),
    );
  const declaredLocales = document.value.value.site.locales;
  const locales = [...new Set(build.locales.length > 0 ? build.locales : declaredLocales)];
  const undeclared = locales.filter((locale) => !declaredLocales.includes(locale));
  if (undeclared.length)
    return failed(
      diagnosticsError(undeclared.map((locale) => undeclaredLocale(locale, declaredLocales))),
    );

  const locked = await withWriteLock(
    global.root,
    {
      appVersion: ctx.deps.appVersion,
      ...(global.session === undefined ? {} : { sessionId: global.session }),
    },
    { waitSeconds: global.waitSeconds, purpose: 'block-artifacts' },
    async () => {
      let loaded = await loadBlockSource(global.root, loadOptions);
      if (!loaded.ok) return { ok: false as const, failure: loaded.failure };
      if (loaded.diagnostics.some((item) => item.severity === 'error'))
        return { ok: false as const, failure: diagnosticsError(loaded.diagnostics) };

      // 受保护/旋转派生图重绘必须在 `.lock` 内部执行；任一资产失败必须中止构建（V-07）。
      // 构建不主动覆写 `content/assets.json` 中既有的 `ambientColors`（旋转时的重算由写入入口持久化）。
      const protectionRun = await ensureProjectProtectedVariants(
        global.root,
        loaded.snapshot.project,
        loaded.snapshot.assets,
        loaded.snapshot.works,
      );
      if (protectionRun.failed > 0) {
        const failureDetail = (protectionRun.failures ?? [])
          .slice(0, 5)
          .map((item) => `${item.assetId}: ${item.reason}`)
          .join('; ');
        return {
          ok: false as const,
          failure: envError({
            reason: 'io-error',
            stderrTail:
              failureDetail.length > 0
                ? `派生图保护/旋转重绘失败（${String(protectionRun.failed)}/${String(protectionRun.total)}）：${failureDetail}`
                : `派生图保护/旋转重绘失败（${String(protectionRun.failed)}/${String(protectionRun.total)}）`,
          }),
        };
      }
      if (protectionRun.rebuilt > 0) {
        loaded = await loadBlockSource(global.root, loadOptions);
        if (!loaded.ok) return { ok: false as const, failure: loaded.failure };
        if (loaded.diagnostics.some((item) => item.severity === 'error'))
          return { ok: false as const, failure: diagnosticsError(loaded.diagnostics) };
      }

      const checks = await buildBlockCheckInput(
        loaded.snapshot,
        {
          locale: locales[0] ?? loaded.snapshot.project.site.sourceLocale,
          locales,
          purpose: 'production',
          sha256Hex,
        },
        { root: global.root, diagnostics: loaded.diagnostics, fullHash: publish !== undefined },
      );
      const run = runChecks(checks, {
        levels:
          publish === undefined
            ? ['save', 'relation', 'source']
            : ['save', 'relation', 'source', 'publish'],
        inputs: loaded.sourceFiles,
        externalInputs: [],
        checkedAt: ctx.deps.now().toISOString(),
        sha256Hex,
      });
      const blocking = blockingDiagnostics(run);
      if (blocking.length > 0) return { ok: false as const, failure: diagnosticsError(blocking) };

      let archive: BlockPublishArchive = { blocking: [], excluded: [] };
      let snapshotForPlan = loaded.snapshot;
      if (publish !== undefined) {
        const rawExcludes = publish.excludes ?? [];
        const seenExcludeKeys = new Set<string>();
        const userExcludes = rawExcludes.filter((item) => {
          const key = `${item.kind}:${item.id}`;
          if (seenExcludeKeys.has(key)) return false;
          seenExcludeKeys.add(key);
          return true;
        });
        const pageIds = new Set(loaded.snapshot.pages.map((page) => page.id));
        const workIds = new Set(loaded.snapshot.works.map((work) => work.id));
        for (const item of userExcludes) {
          const known = item.kind === 'page' ? pageIds.has(item.id) : workIds.has(item.id);
          if (!known) {
            return {
              ok: false as const,
              failure: usageError({
                arg: '--exclude',
                expected: '项目里存在的 page / work 实体（26 位大写 ULID）',
                received: `${item.kind}:${item.id}`,
              }),
            };
          }
        }
        const home = loaded.snapshot.pages.find((page) => page.kind === 'home');
        if (
          home !== undefined &&
          userExcludes.some((item) => item.kind === 'page' && item.id === home.id)
        ) {
          return {
            ok: false as const,
            failure: usageError({
              arg: '--exclude',
              expected: '非首页实体（首页不可排除）',
              received: `page:${home.id}`,
            }),
          };
        }

        const prevPublishedWorkIds = await readPrevPublishedWorkIds(
          global.root,
          loaded.snapshot.project.site.locales,
          loaded.snapshot.works,
        );
        const report = assembleReport({
          level: 'publish',
          diagnostics: run.diagnostics,
          previouslyPublishedWorkIds: [...prevPublishedWorkIds],
        });
        const upgradedWorkIds = report.blocking.flatMap((item) =>
          item.reason === 'previously-published' ? [item.target.id] : [],
        );
        const userExcludedWorkIds = userExcludes
          .filter((item) => item.kind === 'work')
          .map((item) => item.id);
        const upgradedOnly = upgradedWorkIds.filter((id) => !userExcludedWorkIds.includes(id));
        const exclude = {
          pageIds: userExcludes.filter((item) => item.kind === 'page').map((item) => item.id),
          workIds: [...userExcludedWorkIds, ...upgradedOnly],
        };
        archive = {
          blocking: [
            ...userExcludes.map((item) => ({
              code: '',
              pageId: item.id,
              target: item.kind,
              decision: 'exclude' as const,
              origin: 'user' as const,
            })),
            ...upgradedOnly.map((id) => ({
              code: 'work.series_single_member',
              pageId: id,
              target: 'work' as const,
              decision: 'exclude' as const,
              origin: 'rule' as const,
            })),
          ],
          excluded: [
            ...userExcludes.map((item) => ({
              kind: item.kind,
              id: item.id,
              code: '',
            })),
            ...upgradedOnly.map((id) => ({
              kind: 'work' as const,
              id,
              code: 'work.series_single_member',
            })),
          ],
        };
        if (exclude.pageIds.length > 0 || exclude.workIds.length > 0) {
          snapshotForPlan = { ...loaded.snapshot, exclude };
        }
      }

      const history = await loadBlockHistory(global.root);
      const expected = canonicalJson({
        history,
        snapshot: blockSnapshotDigest(loaded.snapshot, sha256Hex),
        files: loaded.sourceFiles,
      });
      const buildId = ctx.deps.newId();

      const plans: BlockLocalePlan[] = [];
      for (const locale of locales) {
        const directory = join(
          global.root,
          DIST_DIR,
          ...(build.preview ? [PREVIEW_DIR] : []),
          locale,
        );
        const previous = await previousManifest(directory);
        const previousDigest = canonicalJson(previous ?? null);
        const planned = planBlockLocale(ctx, {
          snapshot: snapshotForPlan,
          bundles: loaded.bundles,
          runtimeVendors: loaded.runtimeVendors,
          locale,
          buildId,
          purpose: 'production',
          ...(build.preview && ctx.deps.previewBasePath !== undefined
            ? { previewBasePath: ctx.deps.previewBasePath }
            : {}),
          history,
          ...(previous === undefined ? {} : { previousManifest: previous }),
          verifySourceSnapshot: async () => {
            try {
              const current = await loadBlockSource(global.root, loadOptions);
              return (
                current.ok &&
                !current.diagnostics.some((item) => item.severity === 'error') &&
                canonicalJson({
                  history: await loadBlockHistory(global.root),
                  snapshot: blockSnapshotDigest(current.snapshot, sha256Hex),
                  files: current.sourceFiles,
                }) === expected &&
                canonicalJson((await previousManifest(directory)) ?? null) === previousDigest
              );
            } catch {
              return false;
            }
          },
        });
        if (!planned.ok) return planned;
        plans.push(planned.value);
      }
      const distRoot = join(global.root, DIST_DIR);
      const stamp = stampOf(ctx.deps.now());
      const stagedLocales: StagedLocaleRecord[] = [];
      const artifacts: (ArtifactRecord & { readonly previousPublishId?: string | null })[] = [];
      // 先将所有语言完整暂存并校验通过，再统一切换目录，避免多语言新旧产物混杂。
      for (const plan of plans) {
        const record = await publish?.record(plan, join(distRoot, plan.locale), archive);
        const staged = await stageLocale(ctx, {
          root: global.root,
          distRoot,
          stamp,
          plan,
          assetFiles: loaded.snapshot.assetFiles ?? {},
          preview: build.preview,
          quiet: global.quiet,
          ...(record === undefined
            ? {}
            : { extraFiles: [{ path: PUBLISH_RECORD_FILE, content: record.content }] }),
        });
        if (!staged.ok) {
          await cleanupStagedLocales(stagedLocales);
          return staged;
        }
        stagedLocales.push(staged.value);
        artifacts.push(
          record === undefined
            ? staged.value.artifact
            : { ...staged.value.artifact, previousPublishId: record.previousPublishId },
        );
      }
      const promoted = await promoteStagedLocales(ctx, distRoot, stagedLocales);
      if (!promoted.ok) return promoted;
      const indexed = await writeIndex(ctx, distRoot, buildId, artifacts);
      return indexed.ok ? { ok: true as const, value: { buildId, artifacts, archive } } : indexed;
    },
  );
  if (!locked.ok) return failed(locked.failure);
  if (!locked.value.ok) return failed(locked.value.failure);
  const { buildId, artifacts, archive } = locked.value.value;
  const recorded = await recordInputs(ctx, {
    command: publish === undefined ? 'build' : 'publish',
    global,
    summary: publish === undefined ? '构建 v2 静态产物' : '发布 v2 静态产物',
    details: { locales: locales.join('、') },
  });
  if (!recorded.ok) return failed(recorded.failure);
  return succeeded({
    locales,
    preview: build.preview,
    buildId,
    artifacts,
    committed: recorded.value !== null,
    ...(publish === undefined
      ? {}
      : {
          publishId: publish.id,
          blocking: archive.blocking,
          excluded: archive.excluded,
          ...(recorded.value === null ? {} : { commit: recorded.value }),
        }),
  });
}

export async function loadBlockHistory(root: string): Promise<BlockHistoryInputs> {
  const entries = ((await readTrashManifest(root)) ?? []).filter(isActiveTrashEntry);
  const deletedWorks = [];
  for (const entry of entries)
    if (entry.kind === 'work')
      deletedWorks.push({
        id: entry.id,
        title: entry.title,
        assetId: await trashWorkAssetId(root, entry.id),
        collectionIds: entry.references.collectionIds,
      });
  return {
    deletedPages: entries
      .filter((entry) => entry.kind === 'page')
      .map((entry) => ({ id: entry.id, title: entry.title })),
    deletedWorks,
  };
}
