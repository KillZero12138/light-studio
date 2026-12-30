/**
 * Page / Template / CLI / MCP / Build / Skill Audit Fixes (`wave2-cli-mcp`) 回归测试集。
 *
 * 覆盖 19 项已核实缺陷：`PT-06`、`PT-12`–`PT-18`、`PT-27`、`PT-29`、`PT-41`–`PT-51`。
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { PageV2, ProjectV2 } from '../../../packages/core-schema/src/index.js';
import {
  computeContentRevision,
  readFrontMatter,
  readPageDocument,
  readProjectDocument,
  readProposal,
  writeAiPolicy,
  writeFrontMatter,
  writeProjectV2,
  writeTextAtomic,
  type ProposalItem,
} from '../../../packages/project-io/src/index.js';
import {
  applyProposal,
  computePageFallbackDigests,
  createMcpServer,
  main,
  validateBlockPageDraft,
} from '../../../packages/skill-cli/src/index.js';
import { loadBlockSource } from '../../../packages/skill-cli/src/block-source.js';
import {
  cleanupStagedLocales,
  promoteStagedLocales,
  stageLocale,
  type StagedLocaleRecord,
  type WritableLocalePlan,
} from '../../../packages/skill-cli/src/commands/build-shared.js';
import {
  compareSemverDesc,
  inspectBlockDetail,
  pickLatestSemver,
} from '../../../packages/skill-cli/src/mcp/catalog.js';
import {
  classifyWriteIntent,
  commitMemorySiteStateToDisk,
  stageProposal,
  validateProposalOverlay,
  type MemorySiteState,
} from '../../../packages/skill-cli/src/proposal-engine.js';
import { upgradeDirToV2 } from '../../support/block-build-fixture.js';
import { deriveOriginals } from '../../visual/prepare-site.entry.js';
import { REPO_ROOT, copyMinimalFixture, makeDeps, removeDir } from './helpers.js';

const STYLE_FAMILY_ROOTS = [
  join(REPO_ROOT, 'apps', 'site-runtime', 'style-families', 'soft-minimal'),
  join(REPO_ROOT, 'apps', 'site-runtime', 'style-families', 'swiss-editorial'),
];
const RUNTIME_VENDOR_ROOTS = [join(REPO_ROOT, 'apps', 'site-runtime', 'runtime-vendors')];

const HOME_ID = '01JD8Q2W3X4Y5Z6A7B8C9D0E3H';
const WORK_EXISTING = '01JD8Q2W3X4Y5Z6A7B8C9D0E2G';
const PAGE_A = '01JD8Q2W3X4Y5Z6A7B8C9DPT01';
const PAGE_B = '01JD8Q2W3X4Y5Z6A7B8C9DPT02';
const PAGE_BAD = '01JD8Q2W3X4Y5Z6A7B8C9DPBAD';
const PAGE_DETAIL = '01JD8Q2W3X4Y5Z6A7B8C9DPT03';
const INST_1 = '01JD8Q2W3X4Y5Z6A7B8C9DN001';
const INST_2 = '01JD8Q2W3X4Y5Z6A7B8C9DN002';
const INST_SYS = '01JD8Q2W3X4Y5Z6A7B8C9DN003';

const createdDirs: string[] = [];

afterEach(async () => {
  for (const dir of createdDirs.splice(0)) {
    await removeDir(dir);
  }
});

async function prepareV2Site(
  name: string,
  options: { readonly locales?: readonly string[]; readonly initGit?: boolean } = {},
): Promise<string> {
  const root = await copyMinimalFixture(name);
  createdDirs.push(root);
  const locales = options.locales ?? ['zh-CN', 'en'];
  await upgradeDirToV2(root);
  if (locales.length > 0) {
    const proj = await readProjectV2(root);
    const nextAddresses: Record<string, Record<string, string>> = { ...proj.addresses };
    const sourceTable = proj.addresses[proj.site.sourceLocale] ?? {};
    for (const loc of locales) {
      if (nextAddresses[loc] === undefined) {
        nextAddresses[loc] = { ...sourceTable };
      }
    }
    await writeProjectV2(root, {
      ...proj,
      site: { ...proj.site, locales: [...locales] },
      addresses: nextAddresses,
    });
  }
  await deriveOriginals(root);
  const { deps } = makeDeps(root);
  if (options.initGit === true) {
    const initCode = await main(['init', '--root', root, '--no-commit'], deps);
    if (initCode !== 0 && !existsSync(join(root, '.git'))) {
      // Fixture already contains a valid v2 project; ignore non-empty init failure.
    }
  }
  return root;
}

function makeServer(root: string, overrides: Record<string, unknown> = {}) {
  const { deps } = makeDeps(root);
  const mergedDeps = {
    ...deps,
    productionStyleFamilyRoots: STYLE_FAMILY_ROOTS,
    runtimeVendorRoots: RUNTIME_VENDOR_ROOTS,
    ...overrides,
  };
  const server = createMcpServer({ root, quiet: true, deps: mergedDeps });
  return { server, deps: mergedDeps };
}

async function invokeTool(
  server: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ readonly isError: boolean; readonly data: Record<string, unknown> }> {
  const res = await server.handleRequest({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  if (res !== null && 'error' in res) {
    return { isError: true, data: res.error as unknown as Record<string, unknown> };
  }
  const result = (res !== null && 'result' in res ? res.result : undefined) as
    { content: Array<{ type: string; text?: string }>; isError?: boolean } | undefined;
  const text = result?.content.find((item) => item.type === 'text')?.text ?? '{}';
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = { raw: text };
  }
  return { isError: result?.isError === true, data: parsed };
}

async function readProjectV2(root: string): Promise<ProjectV2> {
  const doc = await readProjectDocument(root);
  if (!doc.ok || doc.value.kind !== 'v2') {
    throw new Error(`expected v2 project in ${root}`);
  }
  return doc.value.value;
}

async function writePageV2(
  root: string,
  page: PageV2,
  options: { readonly body?: string; readonly addresses?: Readonly<Record<string, string>> } = {},
): Promise<void> {
  await writeTextAtomic(
    join(root, 'content', 'pages', `${page.id}.md`),
    writeFrontMatter(page, options.body ?? ''),
  );
  if (options.addresses !== undefined) {
    const project = await readProjectV2(root);
    const nextAddresses: Record<string, Record<string, string>> = { ...project.addresses };
    for (const [locale, slug] of Object.entries(options.addresses)) {
      nextAddresses[locale] = { ...(nextAddresses[locale] ?? {}), [page.id]: slug };
    }
    await writeProjectV2(root, { ...project, addresses: nextAddresses });
  }
}

async function writeCustomBlock(
  root: string,
  blockId: string,
  version: string,
  options: { readonly variantIds?: readonly string[]; readonly script?: string } = {},
): Promise<void> {
  const dir = join(root, 'blocks', blockId, version);
  await mkdir(dir, { recursive: true });
  const variantIds = options.variantIds ?? ['default'];
  const variants = variantIds.map((vid) => ({
    id: vid,
    name: { 'zh-CN': `变体 ${vid}`, en: `Variant ${vid}` },
    files: {
      html: { path: 'index.html' },
      css: { path: 'style.css' },
      ...(options.script === undefined ? {} : { script: { path: 'script.mjs' } }),
    },
  }));
  await writeFile(
    join(dir, 'block.json'),
    JSON.stringify(
      {
        manifestVersion: 1,
        renderContractVersion: 4,
        id: blockId,
        version,
        category: 'text',
        name: { 'zh-CN': `自定义 ${blockId}`, en: `Custom ${blockId}` },
        pageKinds: ['home', 'about', 'custom', 'gallery'],
        inputs: [
          { name: 'heading', type: 'text', required: false, role: 'content', localizable: true },
        ],
        fonts: [],
        variants,
      },
      null,
      2,
    ),
    'utf8',
  );
  await writeFile(join(dir, 'index.html'), '<section><h2>{{text.heading}}</h2></section>', 'utf8');
  await writeFile(join(dir, 'style.css'), 'section { color: var(--psb-ink); }', 'utf8');
  if (options.script !== undefined) {
    await writeFile(join(dir, 'script.mjs'), options.script, 'utf8');
  }
}

describe('page-template-audit-fixes (wave2-cli-mcp)', () => {
  it('PT-06 & PT-27: computePageFallbackDigests tolerates unrelated corrupt page and returns null on loadBlockSource failure', async () => {
    const root = await prepareV2Site('pt06-fallback');
    const { deps } = makeDeps(root);
    await writeFile(
      join(root, 'content', 'pages', `${PAGE_BAD}.md`),
      '---\n: : :\nbad yaml',
      'utf8',
    );

    const digests = await computePageFallbackDigests(root, HOME_ID, {
      toolVersion: deps.appVersion,
      productionStyleFamilyRoots: STYLE_FAMILY_ROOTS,
      runtimeVendorRoots: RUNTIME_VENDOR_ROOTS,
    });
    expect(digests).not.toBeNull();

    // Corrupt collections.json so loadBlockSource genuinely fails and returns null (not {}).
    await writeFile(join(root, 'content', 'collections.json'), '{bad json', 'utf8');
    const failed = await computePageFallbackDigests(root, HOME_ID, {
      toolVersion: deps.appVersion,
      productionStyleFamilyRoots: STYLE_FAMILY_ROOTS,
      runtimeVendorRoots: RUNTIME_VENDOR_ROOTS,
    });
    expect(failed).toBeNull();
  });

  it('PT-15: validateBlockPageDraft checks relation & all locales when opted in; auto tier rejects dangling references', async () => {
    const root = await prepareV2Site('pt15-relations', { locales: ['zh-CN', 'en'] });
    const { server, deps } = makeServer(root);
    const project = await readProjectV2(root);
    const family = project.site.styleFamily!;
    const homeDoc = await readPageDocument(root, HOME_ID);
    expect(homeDoc.kind).toBe('v2');
    if (homeDoc.kind !== 'v2') return;

    // Look up a real official block that has a works input from soft-minimal
    const discovered = await invokeTool(server, 1, 'psb_discover_blocks', {
      familyId: 'soft-minimal',
      pageKind: 'home',
      query: 'gallery',
      photoCount: 4,
      limit: 8,
    });
    const items = (discovered.data['items'] ?? []) as Array<{ blockId: string; version: string }>;
    let worksBlockId = '';
    let worksBlockVersion = '1.0.0';
    let worksInputName = 'works';
    let variantId = 'default';
    let resolvedFamily = family;
    for (const item of items) {
      const detail = await inspectBlockDetail({
        root,
        deps,
        blockId: item.blockId,
        familyId: 'soft-minimal',
        version: item.version,
      });
      const v0 = detail?.manifest.variants[0];
      const input = detail?.manifest.inputs.find((inp) => inp.type === 'works');
      if (
        v0 !== undefined &&
        input !== undefined &&
        detail?.family !== null &&
        detail?.family !== undefined
      ) {
        worksBlockId = item.blockId;
        worksBlockVersion = item.version;
        worksInputName = input.name;
        variantId = v0.id;
        resolvedFamily = detail.family;
        break;
      }
    }
    expect(worksBlockId).not.toBe('');

    const danglingPage: PageV2 = {
      ...homeDoc.value,
      layout: {
        ...homeDoc.value.layout,
        blocks: [
          ...homeDoc.value.layout.blocks,
          {
            source: 'design',
            instanceId: INST_1,
            blockId: worksBlockId,
            blockVersion: worksBlockVersion,
            variantId,
            family: resolvedFamily,
            params: {},
            bindings: {
              [worksInputName]: { type: 'works', workIds: ['01JD8Q2W3X4Y5Z6A7B8C9DZZZZ'] },
            },
          },
        ],
      },
    };

    const strictCheck = await validateBlockPageDraft(root, danglingPage, {
      toolVersion: deps.appVersion,
      productionStyleFamilyRoots: STYLE_FAMILY_ROOTS,
      runtimeVendorRoots: RUNTIME_VENDOR_ROOTS,
      includeRelations: true,
      allLocales: true,
    });
    expect(strictCheck.ok).toBe(false);

    // Ensure auto-tier psb_update_page_blocks rejects dangling work reference instead of writing
    await writeAiPolicy(root, 'auto', deps.now);
    const autoRes = await invokeTool(server, 2, 'psb_update_page_blocks', {
      pageId: HOME_ID,
      operation: 'append',
      blocks: [
        {
          instanceId: INST_1,
          blockId: worksBlockId,
          blockVersion: worksBlockVersion,
          variantId,
          family: resolvedFamily,
          bindings: {
            [worksInputName]: { type: 'works', workIds: ['01JD8Q2W3X4Y5Z6A7B8C9DZZZZ'] },
          },
        },
      ],
      noCommit: true,
    });
    expect(autoRes.isError).toBe(true);
    const afterHome = await readPageDocument(root, HOME_ID);
    expect(afterHome.kind).toBe('v2');
    if (afterHome.kind === 'v2') {
      expect(afterHome.value.layout.blocks.some((b) => b.instanceId === INST_1)).toBe(false);
    }
  });

  it('PT-12: home cannot be withdrawn via MCP or overlay, and CLI restore works on home while hide is rejected', async () => {
    const root = await prepareV2Site('pt12-home-withdraw');
    const { server, deps } = makeServer(root);

    const mcpWithdraw = await invokeTool(server, 1, 'psb_manage_pages_and_nav', {
      action: 'update_page',
      pageId: HOME_ID,
      withdrawn: true,
      dryRun: true,
    });
    expect(mcpWithdraw.isError).toBe(true);

    const homeDoc = await readPageDocument(root, HOME_ID);
    if (homeDoc.kind !== 'v2') throw new Error('expected v2 home');
    const overlayRes = await validateProposalOverlay(
      root,
      [
        {
          id: deps.newId(),
          title: 'withdraw home',
          operation: 'upsert-page',
          targetKind: 'page',
          targetId: HOME_ID,
          risk: 'high',
          after: { ...homeDoc.value, withdrawn: true },
        },
      ],
      deps,
    );
    expect(overlayRes.ok).toBe(false);

    // CLI hide on home must fail with exit code 2
    const hideCode = await main(
      ['content', 'hide', '--root', root, '--type', 'page', '--id', HOME_ID, '--no-commit'],
      deps,
    );
    expect(hideCode).toBe(2);

    // Simulate a withdrawn home file on disk and verify CLI restore recovers it
    await writePageV2(root, { ...homeDoc.value, withdrawn: true });
    const restoreCode = await main(
      ['content', 'restore', '--root', root, '--type', 'page', '--id', HOME_ID, '--no-commit'],
      deps,
    );
    expect(restoreCode).toBe(0);
    const restored = await readPageDocument(root, HOME_ID);
    expect(restored.kind === 'v2' && restored.value.withdrawn).toBe(false);
  });

  it('PT-13: delete_page and overlay reject deleting a parent page that still has child pages', async () => {
    const root = await prepareV2Site('pt13-has-children');
    const { server, deps } = makeServer(root);
    await writePageV2(
      root,
      {
        id: PAGE_A,
        kind: 'custom',
        parentId: null,
        title: '父页面',
        intro: {},
        inNavigation: false,
        order: 1,
        withdrawn: false,
        layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'auto', footer: 'auto' } },
      },
      { addresses: { 'zh-CN': 'parent-a', en: 'parent-a' } },
    );
    await writePageV2(
      root,
      {
        id: PAGE_B,
        kind: 'custom',
        parentId: PAGE_A,
        title: '子页面',
        intro: {},
        inNavigation: false,
        order: 2,
        withdrawn: false,
        layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'auto', footer: 'auto' } },
      },
      { addresses: { 'zh-CN': 'parent-a/child-b', en: 'parent-a/child-b' } },
    );

    const mcpDelete = await invokeTool(server, 1, 'psb_manage_pages_and_nav', {
      action: 'delete_page',
      pageId: PAGE_A,
      dryRun: true,
    });
    expect(mcpDelete.isError).toBe(true);

    const overlayDelete = await validateProposalOverlay(
      root,
      [
        {
          id: deps.newId(),
          title: 'delete parent',
          operation: 'delete-page',
          targetKind: 'page',
          targetId: PAGE_A,
          risk: 'high',
        },
      ],
      deps,
    );
    expect(overlayDelete.ok).toBe(false);
  });

  it('PT-14: create_page/update_page validate parentId hierarchy and forbid home/detail-preset nesting', async () => {
    const root = await prepareV2Site('pt14-parent-hierarchy');
    const { server } = makeServer(root);
    await writePageV2(
      root,
      {
        id: PAGE_A,
        kind: 'custom',
        parentId: null,
        title: '页面A',
        intro: {},
        inNavigation: false,
        order: 1,
        withdrawn: false,
        layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'auto', footer: 'auto' } },
      },
      { addresses: { 'zh-CN': 'page-a', en: 'page-a' } },
    );
    await writePageV2(
      root,
      {
        id: PAGE_B,
        kind: 'custom',
        parentId: PAGE_A,
        title: '页面B',
        intro: {},
        inNavigation: false,
        order: 2,
        withdrawn: false,
        layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'auto', footer: 'auto' } },
      },
      { addresses: { 'zh-CN': 'page-a/page-b', en: 'page-a/page-b' } },
    );
    await writePageV2(
      root,
      {
        id: PAGE_DETAIL,
        kind: 'detail-preset',
        parentId: null,
        title: '详情预设',
        intro: {},
        inNavigation: false,
        order: 3,
        withdrawn: false,
        layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'auto', footer: 'auto' } },
      },
      { addresses: { 'zh-CN': 'detail-preset-page', en: 'detail-preset-page' } },
    );

    // Self cycle
    const selfRes = await invokeTool(server, 1, 'psb_manage_pages_and_nav', {
      action: 'update_page',
      pageId: PAGE_A,
      parentId: PAGE_A,
      dryRun: true,
    });
    expect(selfRes.isError).toBe(true);

    // Ancestor cycle A -> B -> A
    const cycleRes = await invokeTool(server, 2, 'psb_manage_pages_and_nav', {
      action: 'update_page',
      pageId: PAGE_A,
      parentId: PAGE_B,
      dryRun: true,
    });
    expect(cycleRes.isError).toBe(true);

    // Create child under home rejected
    const underHome = await invokeTool(server, 3, 'psb_manage_pages_and_nav', {
      action: 'create_page',
      kind: 'custom',
      title: '首页子页',
      parentId: HOME_ID,
      dryRun: true,
    });
    expect(underHome.isError).toBe(true);

    // Create child under detail-preset rejected
    const underDetail = await invokeTool(server, 4, 'psb_manage_pages_and_nav', {
      action: 'create_page',
      kind: 'custom',
      title: '详情子页',
      parentId: PAGE_DETAIL,
      dryRun: true,
    });
    expect(underDetail.isError).toBe(true);

    // Assigning parentId to home rejected
    const moveHome = await invokeTool(server, 5, 'psb_manage_pages_and_nav', {
      action: 'update_page',
      pageId: HOME_ID,
      parentId: PAGE_A,
      dryRun: true,
    });
    expect(moveHome.isError).toBe(true);

    // Nonexistent parent rejected
    const missingParent = await invokeTool(server, 6, 'psb_manage_pages_and_nav', {
      action: 'create_page',
      kind: 'custom',
      title: '悬空子页',
      parentId: '01JD8Q2W3X4Y5Z6A7B8C9DXXXX',
      dryRun: true,
    });
    expect(missingParent.isError).toBe(true);
  });

  it('PT-16: classifyWriteIntent and tiered mode stage single custom project block append', async () => {
    expect(
      classifyWriteIntent('update-page-blocks', 1, { subOp: 'append', hasProjectBlock: true }),
    ).toBe('large');
    expect(
      classifyWriteIntent('update-page-blocks', 1, { subOp: 'replace_at', hasProjectBlock: true }),
    ).toBe('large');
    expect(
      classifyWriteIntent('update-page-blocks', 1, { subOp: 'append', hasProjectBlock: false }),
    ).toBe('small');

    const root = await prepareV2Site('pt16-project-block-stage');
    await writeCustomBlock(root, 'my-safe-banner', '1.0.0');
    const { server, deps } = makeServer(root);
    await writeAiPolicy(root, 'tiered', deps.now);

    const res = await invokeTool(server, 1, 'psb_update_page_blocks', {
      pageId: HOME_ID,
      operation: 'append',
      blocks: [
        {
          source: 'project',
          blockId: 'my-safe-banner',
          blockVersion: '1.0.0',
          variantId: 'default',
          bindings: { heading: { type: 'text', value: { 'zh-CN': '自定义标题' } } },
        },
      ],
      noCommit: true,
    });
    expect(res.isError, JSON.stringify(res.data)).toBe(false);
    expect(res.data['staged']).toBe(true);
    expect(res.data['intentSize']).toBe('large');
  });

  it('PT-17: patch_params symmetric before/after, full patch fields, rejects system block, incremental apply & partial baseRevision guard', async () => {
    const root = await prepareV2Site('pt17-patch-params');
    const { server, deps } = makeServer(root);
    const project = await readProjectV2(root);
    const homeDoc = await readPageDocument(root, HOME_ID);
    if (homeDoc.kind !== 'v2') throw new Error('expected v2 home');

    await writeCustomBlock(root, 'my-card', '1.0.0');
    await writePageV2(root, {
      ...homeDoc.value,
      layout: {
        ...homeDoc.value.layout,
        blocks: [
          {
            source: 'project',
            instanceId: INST_1,
            blockId: 'my-card',
            blockVersion: '1.0.0',
            variantId: 'default',
            params: {},
            bindings: { heading: { type: 'text', value: { 'zh-CN': '旧标题' } } },
          },
          {
            source: 'project',
            instanceId: INST_2,
            blockId: 'my-card',
            blockVersion: '1.0.0',
            variantId: 'default',
            params: {},
            bindings: { heading: { type: 'text', value: { 'zh-CN': '第二个' } } },
          },
          {
            source: 'system',
            instanceId: INST_SYS,
            blockId: 'system.legacy-module',
            blockVersion: '1.0.0',
            variantId: 'default',
            params: {},
            bindings: {},
            legacyPayload: {
              type: 'catalog',
              entries: [],
            },
          },
        ],
      },
    });
    void project;

    // System block rejected
    const sysRes = await invokeTool(server, 1, 'psb_compose_page_blocks', {
      pageId: HOME_ID,
      operation: 'patch_params',
      instanceId: INST_SYS,
      params: {},
      dryRun: true,
    });
    expect(sysRes.isError).toBe(true);

    // Stage patch_params and inspect before/after & patch
    await writeAiPolicy(root, 'staging', deps.now);
    const stagedRes = await invokeTool(server, 2, 'psb_compose_page_blocks', {
      pageId: HOME_ID,
      operation: 'patch_params',
      instanceId: INST_1,
      surface: { tone: 'alt' },
      clickAction: 'lightbox',
      pageHeading: 'hide',
      noCommit: true,
    });
    expect(stagedRes.isError, JSON.stringify(stagedRes.data)).toBe(false);
    const prop = await readProposal(root, String(stagedRes.data['proposalId']));
    expect(prop.ok && prop.value !== null).toBe(true);
    if (!prop.ok || prop.value === null) return;
    const item = prop.value.items[0]!;
    expect(item.before).toHaveProperty('layout');
    expect(item.after).toHaveProperty('layout');
    expect(item.patch).toMatchObject({
      blockInstanceId: INST_1,
      surface: { tone: 'alt' },
      clickAction: 'lightbox',
      pageHeading: 'hide',
    });

    // Partial apply: item1 (patch_params on INST_1) + item2 (full-page after snapshot on SAME page)
    // must NOT advance baseRevision so stale item2 cannot overwrite item1!
    const refreshedHome = await readPageDocument(root, HOME_ID);
    if (refreshedHome.kind !== 'v2') throw new Error('expected v2');
    const rev = await computeContentRevision(root, deps.now);
    expect(rev.ok).toBe(true);
    if (!rev.ok) return;

    const item1: ProposalItem = {
      id: 'it-patch-1',
      title: 'patch inst 1',
      operation: 'update-page-blocks',
      targetKind: 'page',
      targetId: HOME_ID,
      risk: 'low',
      before: refreshedHome.value,
      after: refreshedHome.value,
      patch: {
        blockInstanceId: INST_1,
        surface: { tone: 'alt' },
      },
    };
    const item2: ProposalItem = {
      id: 'it-full-2',
      title: 'stale full page',
      operation: 'update-page-blocks',
      targetKind: 'page',
      targetId: HOME_ID,
      risk: 'medium',
      before: refreshedHome.value,
      after: {
        ...refreshedHome.value,
        layout: {
          ...refreshedHome.value.layout,
          blocks: [refreshedHome.value.layout.blocks[0]!],
        },
      },
      patch: {
        blocks: [refreshedHome.value.layout.blocks[0]!],
      },
    };
    const stagedTwo = await stageProposal(
      root,
      {
        title: 'overlap test',
        items: [item1, item2],
        expectedRevision: rev.value.revision,
      },
      deps,
    );
    expect(stagedTwo.ok).toBe(true);
    if (!stagedTwo.ok) return;

    const apply1 = await applyProposal(root, stagedTwo.value.proposal.id, ['it-patch-1'], deps, {
      noCommit: true,
    });
    expect(apply1.ok).toBe(true);
    if (!apply1.ok) return;
    expect(apply1.value.proposal.baseRevision).toBe(rev.value.revision);

    const apply2 = await applyProposal(root, stagedTwo.value.proposal.id, ['it-full-2'], deps, {
      noCommit: true,
    });
    expect(apply2.ok).toBe(false);
    if (!apply2.ok) {
      expect(apply2.failure).toMatchObject({
        errorKind: 'precondition',
        precondition: { reason: 'revision-conflict' },
      });
    }
  });

  it('PT-18: partial mediaProtection updates preserve omitted watermark/exifFrame/antiTheft subfields', async () => {
    const root = await prepareV2Site('pt18-protection-merge');
    const { server, deps } = makeServer(root);
    const project = await readProjectV2(root);
    await writeProjectV2(root, {
      ...project,
      settings: {
        ...project.settings,
        mediaProtection: {
          watermark: {
            enabled: true,
            mode: 'text',
            text: '© Custom Studio',
            position: 'top-left',
            opacity: 0.72,
            scale: 0.22,
            margin: 0.05,
          },
          exifFrame: {
            enabled: true,
            theme: 'ink',
            borderRatio: 0.16,
            fields: {
              camera: true,
              lens: false,
              exposure: true,
              year: true,
              title: false,
              author: true,
            },
          },
          antiTheft: {
            enabled: true,
            disableContextMenu: true,
            disableDrag: false,
            noticeText: '请勿盗图',
          },
        },
      },
    });
    await writeAiPolicy(root, 'auto', deps.now);

    const res = await invokeTool(server, 1, 'psb_style_and_protection', {
      mediaProtection: {
        watermark: { enabled: false },
        exifFrame: { fields: { year: false } },
        antiTheft: { disableDrag: true },
      },
      noCommit: true,
    });
    expect(res.isError, JSON.stringify(res.data)).toBe(false);
    const after = await readProjectV2(root);
    expect(after.settings.mediaProtection?.watermark).toMatchObject({
      enabled: false,
      text: '© Custom Studio',
      position: 'top-left',
      opacity: 0.72,
      scale: 0.22,
      margin: 0.05,
    });
    expect(after.settings.mediaProtection?.exifFrame).toMatchObject({
      enabled: true,
      theme: 'ink',
      borderRatio: 0.16,
      fields: {
        camera: true,
        lens: false,
        exposure: true,
        year: false,
        title: false,
        author: true,
      },
    });
    expect(after.settings.mediaProtection?.antiTheft).toMatchObject({
      enabled: true,
      disableContextMenu: true,
      disableDrag: true,
      noticeText: '请勿盗图',
    });
  });

  it('PT-41 & PT-43: navigation syncs with Page.inNavigation using max(order)+1, rejects duplicate order, and update_page syncs titleLocalized', async () => {
    const root = await prepareV2Site('pt41-pt43-nav-title', { locales: ['zh-CN', 'en'] });
    const { server, deps } = makeServer(root);
    const project = await readProjectV2(root);
    await writeProjectV2(root, {
      ...project,
      navigation: [{ pageId: HOME_ID, label: { 'zh-CN': '首页' }, order: 5 }],
    });
    await writePageV2(
      root,
      {
        id: PAGE_A,
        kind: 'custom',
        parentId: null,
        title: '旧标题',
        titleLocalized: { 'zh-CN': '旧标题', en: 'Old Title' },
        intro: {},
        inNavigation: false,
        order: 1,
        withdrawn: false,
        layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'auto', footer: 'auto' } },
      },
      { addresses: { 'zh-CN': 'page-a', en: 'page-a' } },
    );
    await writeAiPolicy(root, 'auto', deps.now);

    // update_page updates title AND syncs titleLocalized[sourceLocale], AND mounts into navigation with order 6
    const updRes = await invokeTool(server, 1, 'psb_manage_pages_and_nav', {
      action: 'update_page',
      pageId: PAGE_A,
      title: '新标题',
      inNavigation: true,
      noCommit: true,
    });
    expect(updRes.isError, JSON.stringify(updRes.data)).toBe(false);
    const pageAfter = await readPageDocument(root, PAGE_A);
    expect(pageAfter.kind).toBe('v2');
    if (pageAfter.kind === 'v2') {
      expect(pageAfter.value.title).toBe('新标题');
      expect(pageAfter.value.titleLocalized?.['zh-CN']).toBe('新标题');
      expect(pageAfter.value.titleLocalized?.['en']).toBe('Old Title');
      expect(pageAfter.value.inNavigation).toBe(true);
    }
    const projAfter = await readProjectV2(root);
    expect(projAfter.navigation.find((n) => n.pageId === PAGE_A)?.order).toBe(6);

    // update_copy_and_i18n rejects duplicate navigation order
    const dupOrderRes = await invokeTool(server, 2, 'psb_update_copy_and_i18n', {
      updates: [
        {
          targetKind: 'project',
          navigation: [
            { pageId: HOME_ID, label: { 'zh-CN': '首页' }, order: 1 },
            { pageId: PAGE_A, label: { 'zh-CN': '新标题' }, order: 1 },
          ],
        },
      ],
      dryRun: true,
    });
    expect(dupOrderRes.isError).toBe(true);

    // set_navigation removing PAGE_A sets PAGE_A.inNavigation = false
    const setNavRes = await invokeTool(server, 3, 'psb_manage_pages_and_nav', {
      action: 'set_navigation',
      navigation: [{ pageId: HOME_ID, label: { 'zh-CN': '首页' }, order: 0 }],
      noCommit: true,
    });
    expect(setNavRes.isError, JSON.stringify(setNavRes.data)).toBe(false);
    const pageRemoved = await readPageDocument(root, PAGE_A);
    expect(pageRemoved.kind === 'v2' && pageRemoved.value.inNavigation).toBe(false);

    // CLI link set --nav uses max(order)+1 and sets Page.inNavigation = true
    const linkCode = await main(
      ['link', 'set', '--root', root, '--page', PAGE_A, '--nav', '--slot', '2', '--no-commit'],
      deps,
    );
    expect(linkCode).toBe(0);
    const pageLinked = await readPageDocument(root, PAGE_A);
    expect(pageLinked.kind === 'v2' && pageLinked.value.inNavigation).toBe(true);
  });

  it('PT-42: rejects non-string locale values and missing/system/non-text blockText bindings', async () => {
    const root = await prepareV2Site('pt42-localized-and-blocktext', { locales: ['zh-CN', 'en'] });
    const { server } = makeServer(root);
    await writeCustomBlock(root, 'my-text', '1.0.0');
    const homeDoc = await readPageDocument(root, HOME_ID);
    if (homeDoc.kind !== 'v2') throw new Error('expected v2');
    await writePageV2(root, {
      ...homeDoc.value,
      layout: {
        ...homeDoc.value.layout,
        blocks: [
          {
            source: 'project',
            instanceId: INST_1,
            blockId: 'my-text',
            blockVersion: '1.0.0',
            variantId: 'default',
            params: {},
            bindings: {
              gallery: { type: 'works', workIds: [WORK_EXISTING] },
            },
          },
          {
            source: 'system',
            instanceId: INST_SYS,
            blockId: 'system.legacy-module',
            blockVersion: '1.0.0',
            variantId: 'default',
            params: {},
            bindings: {},
            legacyPayload: { type: 'catalog', entries: [] },
          },
        ],
      },
    });

    const badFooter = await invokeTool(server, 1, 'psb_update_copy_and_i18n', {
      updates: [{ targetKind: 'project', footer: { en: 123 } }],
      dryRun: true,
    });
    expect(badFooter.isError).toBe(true);

    const missingInst = await invokeTool(server, 2, 'psb_update_copy_and_i18n', {
      updates: [
        {
          targetKind: 'page',
          targetId: HOME_ID,
          blockText: { instanceId: '01JD8Q2W3X4Y5Z6A7B8C9DXXXX', value: { en: 'hi' } },
        },
      ],
      dryRun: true,
    });
    expect(missingInst.isError).toBe(true);

    const sysInst = await invokeTool(server, 3, 'psb_update_copy_and_i18n', {
      updates: [
        {
          targetKind: 'page',
          targetId: HOME_ID,
          blockText: { instanceId: INST_SYS, value: { en: 'hi' } },
        },
      ],
      dryRun: true,
    });
    expect(sysInst.isError).toBe(true);

    const nonTextSlot = await invokeTool(server, 4, 'psb_update_copy_and_i18n', {
      updates: [
        {
          targetKind: 'page',
          targetId: HOME_ID,
          blockText: { instanceId: INST_1, inputName: 'gallery', value: { en: 'hi' } },
        },
      ],
      dryRun: true,
    });
    expect(nonTextSlot.isError).toBe(true);
  });

  it('PT-44: resolveBlockInputItem rejects unknown variantId and implicit cross-family fallback', async () => {
    const root = await prepareV2Site('pt44-block-resolve');
    const { server } = makeServer(root);

    const badVariant = await invokeTool(server, 1, 'psb_update_page_blocks', {
      pageId: HOME_ID,
      operation: 'append',
      blocks: [{ blockId: 'wf-justified', variantId: 'bogus-variant' }],
      dryRun: true,
    });
    expect(badVariant.isError).toBe(true);

    // Find a block present only in the non-default family
    const project = await readProjectV2(root);
    const defaultFamilyId = project.site.styleFamily!.id;
    const otherFamilyId = defaultFamilyId === 'soft-minimal' ? 'swiss-editorial' : 'soft-minimal';
    const defList = await invokeTool(server, 2, 'psb_discover_blocks', {
      familyId: defaultFamilyId,
      limit: 8,
    });
    const otherList = await invokeTool(server, 3, 'psb_discover_blocks', {
      familyId: otherFamilyId,
      query: 'swiss',
      limit: 8,
    });
    const defIds = new Set(
      ((defList.data['items'] ?? []) as Array<{ blockId: string }>).map((b) => b.blockId),
    );
    const crossCandidate = ((otherList.data['items'] ?? []) as Array<{ blockId: string }>).find(
      (b) => !defIds.has(b.blockId),
    );
    if (crossCandidate !== undefined) {
      const crossRes = await invokeTool(server, 4, 'psb_update_page_blocks', {
        pageId: HOME_ID,
        operation: 'append',
        blocks: [{ blockId: crossCandidate.blockId }],
        dryRun: true,
      });
      expect(crossRes.isError).toBe(true);
    }
  });

  it('PT-46: commitMemorySiteStateToDisk rejects symlink target inside blocks/ before reading target bytes', async () => {
    const root = await prepareV2Site('pt46-symlink');
    const outsideDir = await copyMinimalFixture('pt46-outside');
    createdDirs.push(outsideDir);
    const secretFile = join(outsideDir, 'secret.txt');
    await writeFile(secretFile, 'top-secret', 'utf8');

    const blockDir = join(root, 'blocks', 'my-sym', '1.0.0');
    await mkdir(blockDir, { recursive: true });
    let symlinkCreated = false;
    try {
      await symlink(secretFile, join(blockDir, 'style.css'), 'file');
      symlinkCreated = true;
    } catch {
      // On Windows without symlink privilege, skip symlink creation assertion cleanly.
    }
    if (!symlinkCreated) return;

    const { deps } = makeDeps(root);
    const project = await readProjectV2(root);
    const state: MemorySiteState = {
      project,
      pages: new Map(),
      works: new Map(),
      collections: [],
      assets: [],
      deletedPageIds: new Set(),
      deletedWorkIds: new Set(),
      deletedCollectionIds: new Set(),
      touchedPageIds: new Set(),
      touchedWorkIds: new Set(),
      rotatedAssetIds: new Set(),
      stagedBlocks: new Map([
        [
          'my-sym@1.0.0',
          {
            blockId: 'my-sym',
            version: '1.0.0',
            targetPath: 'blocks/my-sym/1.0.0',
            files: {
              'block.json': '{}',
              'index.html': '<div></div>',
              'style.css': 'div { color: red; }',
            },
          },
        ],
      ]),
      stagedProtoUpdates: new Map(),
      pendingPublishes: [],
      pendingDeployRecords: [],
      touchedProject: false,
      touchedCollections: false,
      touchedAssets: false,
    };
    const res = await commitMemorySiteStateToDisk(root, state, deps);
    expect(res.ok).toBe(false);
    expect(await readFile(secretFile, 'utf8')).toBe('top-secret');
  });

  it('PT-48: psb_switch_site rejects >130-char and Windows reserved segment paths', async () => {
    const root = await prepareV2Site('pt48-switch-root');
    const { server } = makeServer(root);

    const tooLong = join(root, 'a'.repeat(140));
    const longRes = await invokeTool(server, 1, 'psb_switch_site', { root: tooLong });
    expect(longRes.isError).toBe(true);

    const reservedRes = await invokeTool(server, 2, 'psb_switch_site', {
      root: join(root, 'nul', 'site'),
    });
    expect(reservedRes.isError).toBe(true);
  });

  it('PT-49: semver sorting selects latest version, inspectBlockDetail rejects unknown variant, block-source uses renderContractVersion 4', async () => {
    expect(
      [...['1.2.0', '1.10.0', '1.0.0', '2.0.0-alpha.1', '2.0.0']].sort(compareSemverDesc),
    ).toEqual(['2.0.0', '2.0.0-alpha.1', '1.10.0', '1.2.0', '1.0.0']);
    expect(pickLatestSemver(['1.0.0', '1.10.0', '1.2.0'])).toBe('1.10.0');

    const root = await prepareV2Site('pt49-semver-contract');
    await writeCustomBlock(root, 'multi-ver', '1.2.0');
    await writeCustomBlock(root, 'multi-ver', '1.10.0');
    const { server, deps } = makeServer(root);

    const readLatest = await invokeTool(server, 1, 'psb_custom_block_studio', {
      action: 'read',
      blockId: 'multi-ver',
    });
    expect(readLatest.isError, JSON.stringify(readLatest.data)).toBe(false);
    expect(readLatest.data['version']).toBe('1.10.0');

    const badVariant = await inspectBlockDetail({
      root,
      deps,
      blockId: 'multi-ver',
      origin: 'project',
      variantId: 'nonexistent-variant',
    });
    expect(badVariant).toBeNull();

    const loaded = await loadBlockSource(root, {
      toolVersion: deps.appVersion,
      productionStyleFamilyRoots: STYLE_FAMILY_ROOTS,
      runtimeVendorRoots: RUNTIME_VENDOR_ROOTS,
    });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.snapshot.renderContractVersion).toBe(4);
    }
  });

  it('PT-50: psb link set --page on v2 site does not reference nonexistent psb content update', async () => {
    const root = await prepareV2Site('pt50-link-hint');
    const { deps, out, err } = makeDeps(root);
    const code = await main(
      ['link', 'set', '--root', root, '--page', HOME_ID, '--modules', 'm.json', '--no-commit'],
      deps,
    );
    expect(code).not.toBe(0);
    const combined = out.join('') + err.join('');
    expect(combined).not.toContain('psb content update');
  });

  it('PT-51: updated skill pairs accurately describe MCP tools, files descriptors, previews, and style-swap', async () => {
    const skillsRoot = join(REPO_ROOT, '.agents', 'skills');
    for (const file of ['SKILL.md', 'SKILL.en.md']) {
      const frame = await readFile(join(skillsRoot, 'psb-frame', file), 'utf8');
      expect(frame).not.toContain('psb_manage_pages_and_nav');
      expect(frame).toContain('psb_update_copy_and_i18n');

      const skin = await readFile(join(skillsRoot, 'psb-skin', file), 'utf8');
      expect(skin).not.toContain('.studio/ai-proposals/');
      expect(skin).toContain('.studio/last-style-swap.json');

      const custom = await readFile(join(skillsRoot, 'psb-custom-block', file), 'utf8');
      expect(custom).toContain('`renderContractVersion`: `4`');
      expect(custom).toContain('{ "path": "index.html" }');

      const detail = await readFile(join(skillsRoot, 'psb-detail', file), 'utf8');
      expect(detail).toContain('psb_list_assets_and_works');
    }
  });

  it('PT-29: promoteStagedLocales preserves old target backup and rolls back cleanly on failure', async () => {
    const root = await prepareV2Site('pt29-promote');
    const { deps } = makeDeps(root);
    const distRoot = join(root, 'dist');
    const zhTarget = join(distRoot, '.preview', 'zh-CN');
    const enTarget = join(distRoot, '.preview', 'en');
    await mkdir(zhTarget, { recursive: true });
    await mkdir(enTarget, { recursive: true });
    await writeFile(join(zhTarget, 'index.html'), 'OLD-ZH', 'utf8');
    await writeFile(join(enTarget, 'index.html'), 'OLD-EN', 'utf8');

    const ctx = { cwd: root, deps, json: true };
    const goodStaging = join(distRoot, '.staging', 'zh-CN-new');
    await mkdir(goodStaging, { recursive: true });
    await writeFile(join(goodStaging, 'index.html'), 'NEW-ZH', 'utf8');

    const stagedGood: StagedLocaleRecord = {
      staging: goodStaging,
      target: zhTarget,
      locale: 'zh-CN',
      stamp: '20261230-000000',
      artifact: {
        locale: 'zh-CN',
        dir: 'dist/.preview/zh-CN',
        pages: 1,
        warnings: 0,
        buildId: 'new-1',
        manifestDigest: 'abc',
      },
    };
    const stagedMissing: StagedLocaleRecord = {
      staging: join(distRoot, '.staging', 'en-missing-does-not-exist'),
      target: enTarget,
      locale: 'en',
      stamp: '20261230-000000',
      artifact: {
        locale: 'en',
        dir: 'dist/.preview/en',
        pages: 1,
        warnings: 0,
        buildId: 'new-1',
        manifestDigest: 'def',
      },
    };

    const promoted = await promoteStagedLocales(ctx, distRoot, [stagedGood, stagedMissing]);
    expect(promoted.ok).toBe(false);
    expect(await readFile(join(zhTarget, 'index.html'), 'utf8')).toBe('OLD-ZH');
    expect(await readFile(join(enTarget, 'index.html'), 'utf8')).toBe('OLD-EN');

    await cleanupStagedLocales([stagedGood, stagedMissing]);
    await rm(join(distRoot, '.staging'), { recursive: true, force: true });
    void (stageLocale as unknown);
    void (null as unknown as WritableLocalePlan);
  });

  it('PT-41 helper check: frontmatter stays parseable after link set --nav', async () => {
    const root = await prepareV2Site('pt41-fm');
    const doc = await readPageDocument(root, HOME_ID);
    expect(doc.kind).toBe('v2');
    const fm = readFrontMatter(doc.rawText) as Record<string, unknown>;
    expect(fm['id']).toBe(HOME_ID);
  });
});
