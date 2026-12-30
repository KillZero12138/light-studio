import { DIAGNOSTIC_CODES, PageLayoutSchema, type Diagnostic, type PageV2 } from '@psb/core-schema';
import { resolvePageBlocks } from '@psb/compose';
import { sha256Hex } from '@psb/media';
import { readPageDocumentsTolerant, readProjectDocument } from '@psb/project-io';
import { loadBlockSource } from './block-source.js';
import type { CliFailure } from './errors.js';

export async function validateBlockPageDraft(
  root: string,
  page: PageV2,
  options: {
    readonly toolVersion: string;
    readonly productionStyleFamilyRoots?: readonly string[];
    readonly runtimeVendorRoots?: readonly string[];
    readonly includeRelations?: boolean;
    readonly allLocales?: boolean;
  },
): Promise<
  | { readonly ok: true; readonly diagnostics: readonly Diagnostic[] }
  | { readonly ok: false; readonly failure: CliFailure }
> {
  const { includeRelations = false, allLocales = false, ...sourceOptions } = options;
  const loaded = await loadBlockSource(root, { ...sourceOptions, pageOverride: page });
  if (!loaded.ok) return loaded;
  const locales =
    allLocales && loaded.snapshot.project.site.locales.length > 0
      ? loaded.snapshot.project.site.locales
      : [loaded.snapshot.project.site.sourceLocale];
  const resolvedDiagnostics: Diagnostic[] = [];
  if (allLocales && page.kind === 'detail-preset') {
    const activeWorks = loaded.snapshot.works.filter((work) => !work.withdrawn);
    if (activeWorks.length > 0) {
      for (const work of activeWorks) {
        for (const locale of locales) {
          resolvedDiagnostics.push(
            ...resolvePageBlocks(page, loaded.snapshot, {
              locale,
              purpose: 'production',
              sha256Hex,
              currentWorkId: work.id,
            }).diagnostics,
          );
        }
      }
    } else {
      for (const locale of locales) {
        resolvedDiagnostics.push(
          ...resolvePageBlocks(page, loaded.snapshot, {
            locale,
            purpose: 'production',
            sha256Hex,
          }).diagnostics.filter(
            (d) => !(d.code === 'block.binding_missing' && d.params['kind'] === 'current-work'),
          ),
        );
      }
    }
  } else {
    for (const locale of locales) {
      resolvedDiagnostics.push(
        ...resolvePageBlocks(page, loaded.snapshot, {
          locale,
          purpose: 'production',
          sha256Hex,
        }).diagnostics,
      );
    }
  }
  const diagnostics = [...loaded.diagnostics, ...resolvedDiagnostics];
  const allowedCategories = includeRelations ? ['save', 'relation', 'source'] : ['save', 'source'];
  const categories = new Map(DIAGNOSTIC_CODES.map((entry) => [entry.code, entry.category]));
  const blocking = diagnostics.filter(
    (entry) =>
      entry.severity === 'error' && allowedCategories.includes(categories.get(entry.code) ?? ''),
  );
  return blocking.length > 0
    ? { ok: false, failure: { errorKind: 'diagnostics', diagnostics: blocking } }
    : { ok: true, diagnostics };
}

/** 只读计算 v2 板块页各板块输入当前的真实服务端 `acknowledgementDigest`（不取写锁、不落盘）。 */
export async function computePageFallbackDigests(
  root: string,
  pageId: string,
  options: {
    readonly toolVersion: string;
    readonly productionStyleFamilyRoots?: readonly string[];
    readonly runtimeVendorRoots?: readonly string[];
    readonly layoutOverride?: unknown;
    readonly locale?: string;
  },
): Promise<Readonly<Record<string, Readonly<Record<string, string>>>> | null> {
  const document = await readProjectDocument(root);
  if (!document.ok || document.value.kind !== 'v2') {
    return null;
  }
  const pageDocs = await readPageDocumentsTolerant(root);
  const found = pageDocs.pages.find((doc) => doc.kind === 'v2' && doc.value.id === pageId);
  if (found === undefined || found.kind !== 'v2') {
    return null;
  }
  let targetPage = found.value;
  if (options.layoutOverride !== undefined) {
    const parsedLayout = PageLayoutSchema.safeParse(options.layoutOverride);
    if (!parsedLayout.success) {
      return null;
    }
    targetPage = { ...targetPage, layout: parsedLayout.data };
  }
  const loaded = await loadBlockSource(root, {
    toolVersion: options.toolVersion,
    pageOverride: targetPage,
    tolerantPages: true,
    ...(options.productionStyleFamilyRoots === undefined
      ? {}
      : { productionStyleFamilyRoots: options.productionStyleFamilyRoots }),
    ...(options.runtimeVendorRoots === undefined
      ? {}
      : { runtimeVendorRoots: options.runtimeVendorRoots }),
  });
  if (!loaded.ok) {
    return null;
  }
  const resolvedPage =
    loaded.snapshot.pages.find((candidate) => candidate.id === pageId) ?? targetPage;
  const resolved = resolvePageBlocks(resolvedPage, loaded.snapshot, {
    locale: options.locale ?? loaded.snapshot.project.site.sourceLocale,
    purpose: 'production',
    sha256Hex,
  });
  const digests: Record<string, Record<string, string>> = {};
  for (const block of resolved.blocks) {
    const inputDigests: Record<string, string> = {};
    for (const [inputName, inputValue] of Object.entries(block.inputs)) {
      inputDigests[inputName] = inputValue.acknowledgementDigest;
    }
    digests[block.instanceId] = inputDigests;
  }
  return digests;
}
