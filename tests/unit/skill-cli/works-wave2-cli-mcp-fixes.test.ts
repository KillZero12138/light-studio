/**
 * Works Management Wave 2 (`fix-works-cli-mcp`) 回归测试集。
 *
 * 逐条覆盖 16 个规范缺陷（W-01、W-02、W-03、W-04、W-06、W-08、W-24、W-25、W-26、
 * W-27、W-28 + W-56、W-29、W-36、W-37、W-38、W-55），全部采用真实磁盘/Git/锁/MCP
 * 调用链验证，零业务模块 mock。
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { Work } from '../../../packages/core-schema/src/index.js';
import {
  canonicalJson,
  computeContentRevision,
  readFrontMatter,
  readPageDocuments,
  readProposal,
  readTrashManifest,
  writeAiPolicy,
  writeFrontMatter,
  writeTextAtomic,
  type ProposalItem,
} from '../../../packages/project-io/src/index.js';
import {
  applyProposal,
  createMcpServer,
  loadLayersTolerant,
  main,
} from '../../../packages/skill-cli/src/index.js';
import { callMcpTool } from '../../../packages/skill-cli/src/mcp/tools.js';
import { loadBlockContentTolerant } from '../../../packages/skill-cli/src/project.js';
import {
  commitMemorySiteStateToDisk,
  stageProposal,
  validateProposalOverlay,
} from '../../../packages/skill-cli/src/proposal-engine.js';
import { upgradeDirToV2 } from '../../support/block-build-fixture.js';
import { deriveOriginals } from '../../visual/prepare-site.entry.js';
import { REPO_ROOT, copyMinimalFixture, FIXED_NOW, makeDeps, removeDir } from './helpers.js';

const STYLE_FAMILY_ROOTS = [
  join(REPO_ROOT, 'apps', 'site-runtime', 'style-families', 'soft-minimal'),
  join(REPO_ROOT, 'apps', 'site-runtime', 'style-families', 'swiss-editorial'),
];
const RUNTIME_VENDOR_ROOTS = [join(REPO_ROOT, 'apps', 'site-runtime', 'runtime-vendors')];

const WORK_EXISTING = '01JD8Q2W3X4Y5Z6A7B8C9D0E2G';
const ASSET_EXISTING = '01JD8Q2W3X4Y5Z6A7B8C9D0E1F';
const HOME_ID = '01JD8Q2W3X4Y5Z6A7B8C9D0E3H';
const ASSET_A = '01JD8Q2W3X4Y5Z6A7B8C9DW2A1';
const ASSET_B = '01JD8Q2W3X4Y5Z6A7B8C9DW2A2';
const ASSET_C = '01JD8Q2W3X4Y5Z6A7B8C9DW2A3';
const COL_ROOT = '01JD8Q2W3X4Y5Z6A7B8C9DW2C1';
const COL_CHILD = '01JD8Q2W3X4Y5Z6A7B8C9DW2C2';
const COL_OTHER = '01JD8Q2W3X4Y5Z6A7B8C9DW2C3';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

const createdDirs: string[] = [];

afterEach(async () => {
  for (const dir of createdDirs.splice(0)) {
    await removeDir(dir);
  }
});

function git(args: readonly string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'user.name=psb-test',
        '-c',
        'user.email=psb@test.local',
        ...args,
      ],
      { cwd, windowsHide: true },
      (error, stdout, stderr) =>
        error === null
          ? resolvePromise(String(stdout))
          : reject(new Error(`${error.message}: ${stderr}`)),
    );
  });
}

async function prepareV2Repo(
  name: string,
  options: { readonly locales?: readonly string[]; readonly initGit?: boolean } = {},
): Promise<string> {
  const root = await copyMinimalFixture(name);
  createdDirs.push(root);

  const extraSha = createHash('sha256').update(TINY_PNG).digest('hex');
  const extraRel = `assets/originals/${extraSha}.png`;
  await mkdir(join(root, 'assets', 'originals'), { recursive: true });
  await writeFile(join(root, ...extraRel.split('/')), TINY_PNG);

  const assetsFile = join(root, 'content', 'assets.json');
  const assets = JSON.parse(await readFile(assetsFile, 'utf8')) as Array<Record<string, unknown>>;
  for (const [id, title] of [
    [ASSET_A, '测试图A'],
    [ASSET_B, '测试图B'],
    [ASSET_C, '测试图C'],
  ] as const) {
    assets.push({
      id,
      sha256: extraSha,
      bytes: TINY_PNG.byteLength,
      mime: 'image/png',
      width: 1,
      height: 1,
      originalPath: extraRel,
      importedAt: FIXED_NOW.toISOString(),
      title,
      text: {},
      exif: null,
      params: [],
    });
  }
  await writeFile(assetsFile, canonicalJson(assets), 'utf8');

  await writeFile(
    join(root, 'content', 'collections.json'),
    canonicalJson([
      {
        id: COL_ROOT,
        parentId: null,
        name: '主合集',
        order: 0,
        workIds: [WORK_EXISTING],
        withdrawn: false,
      },
      {
        id: COL_OTHER,
        parentId: null,
        name: '备用合集',
        order: 1,
        workIds: [],
        withdrawn: false,
      },
    ]),
    'utf8',
  );

  await upgradeDirToV2(root);
  if (options.locales !== undefined) {
    const projectPath = join(root, 'project.json');
    const project = JSON.parse(await readFile(projectPath, 'utf8')) as {
      site: { locales: string[]; sourceLocale: string };
      addresses: Record<string, Record<string, string>>;
    };
    project.site.locales = [...options.locales];
    for (const loc of options.locales) {
      project.addresses[loc] = { ...(project.addresses[project.site.sourceLocale] ?? {}) };
    }
    await writeFile(projectPath, canonicalJson(project), 'utf8');
  }
  await deriveOriginals(root);

  if (options.initGit !== false) {
    await git(['init', '--quiet'], root);
    await git(['add', '-A'], root);
    await git(['commit', '--quiet', '-m', 'fixture baseline'], root);
  }
  return root;
}

function makeTestDeps(root: string) {
  return makeDeps(root, {
    productionStyleFamilyRoots: STYLE_FAMILY_ROOTS,
    runtimeVendorRoots: RUNTIME_VENDOR_ROOTS,
  });
}

async function callToolJson(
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
  const result =
    res !== null && 'result' in res
      ? (res.result as { content?: Array<{ text?: string }>; isError?: boolean })
      : undefined;
  const text = result?.content?.[0]?.text ?? '{}';
  return {
    isError: result?.isError === true,
    data: JSON.parse(text) as Record<string, unknown>,
  };
}

describe('Works Management Wave 2: CLI & MCP fixes', () => {
  it('W-01: delete-collection 成功落回收区，delete-work / delete-page 保留完整 provenance', async () => {
    const root = await prepareV2Repo('w01-trash-order');
    await writeAiPolicy(root, 'auto', () => FIXED_NOW);
    const { deps } = makeTestDeps(root);
    const server = createMcpServer({ root, quiet: true, deps });

    // 1. 删除合集（此前 100% 失败 invalid-state）
    const delCol = await callToolJson(server, 1, 'psb_upsert_works_and_collections', {
      deleteCollectionIds: [COL_OTHER],
      noCommit: true,
    });
    expect(delCol.isError, JSON.stringify(delCol.data)).toBe(false);
    expect(existsSync(join(root, '.trash', 'content', 'collections', `${COL_OTHER}.json`))).toBe(
      true,
    );

    // 2. 删除作品：.trash/manifest.json 必须保留 detached / references.collectionIds / landingTargetId
    const delWork = await callToolJson(server, 2, 'psb_upsert_works_and_collections', {
      deleteWorkIds: [WORK_EXISTING],
      noCommit: true,
    });
    expect(delWork.isError, JSON.stringify(delWork.data)).toBe(false);

    // 3. 创建导航页面并删除：.trash/manifest.json 必须保留 references.navigationSlots
    const createdPage = await callToolJson(server, 3, 'psb_manage_pages_and_nav', {
      action: 'create_page',
      kind: 'custom',
      title: '测试导航页',
      inNavigation: true,
      noCommit: true,
    });
    expect(createdPage.isError, JSON.stringify(createdPage.data)).toBe(false);
    const pageDocs = await readPageDocuments(root);
    const customPage = pageDocs.find(
      (doc) => doc.kind === 'v2' && doc.value.title === '测试导航页',
    );
    expect(customPage).toBeDefined();

    const delPage = await callToolJson(server, 4, 'psb_manage_pages_and_nav', {
      action: 'delete_page',
      pageId: customPage!.value.id,
      noCommit: true,
    });
    expect(delPage.isError, JSON.stringify(delPage.data)).toBe(false);

    const manifest = await readTrashManifest(root);
    expect(manifest).not.toBeNull();
    const colEntry = manifest!.find((e) => e.kind === 'collection' && e.id === COL_OTHER);
    expect(colEntry).toBeDefined();

    const workEntry = manifest!.find((e) => e.kind === 'work' && e.id === WORK_EXISTING);
    expect(workEntry?.detached).toEqual([COL_ROOT]);
    expect(workEntry?.references.collectionIds).toEqual([COL_ROOT]);

    const pageEntry = manifest!.find((e) => e.kind === 'page' && e.id === customPage!.value.id);
    expect(pageEntry?.references.navigationSlots.length).toBeGreaterThan(0);
  }, 60_000);

  it('W-02: validateProposalOverlay 运行 @psb/checks 拦截违规不变量；5 个 MCP 工具拦截超长/空标题', async () => {
    const root = await prepareV2Repo('w02-overlay-checks');
    await writeAiPolicy(root, 'auto', () => FIXED_NOW);
    const { deps } = makeTestDeps(root);
    const server = createMcpServer({ root, quiet: true, deps });

    const tooLong = '一二三四五六七八九十一二三四五六七八九十一'; // 21 字素 > 20
    expect(
      (
        await callToolJson(server, 1, 'psb_create_work', {
          assetIds: [ASSET_A],
          title: tooLong,
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 2, 'psb_create_work', {
          assetIds: [ASSET_A],
          title: '   ',
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 3, 'psb_manage_collection', {
          action: 'create',
          name: tooLong,
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 4, 'psb_manage_collection', {
          action: 'rename',
          collectionId: COL_ROOT,
          name: '  ',
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 5, 'psb_upsert_works_and_collections', {
          works: [{ assetIds: [ASSET_A], title: tooLong }],
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 6, 'psb_update_copy_and_i18n', {
          updates: [{ targetKind: 'work', targetId: WORK_EXISTING, title: tooLong }],
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 7, 'psb_update_copy_and_i18n', {
          updates: [{ targetKind: 'work', targetId: WORK_EXISTING, title: '' }],
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 8, 'psb_manage_pages_and_nav', {
          action: 'create_page',
          title: tooLong,
          noCommit: true,
        })
      ).isError,
    ).toBe(true);

    // 直接通过 validateProposalOverlay 验证 CHK-04 / CHK-05 / CHK-08 / CHK-09 拦截
    const duplicateSingleId = '01JD8Q2W3X4Y5Z6A7B8C9DW2W1';
    const dupSingle: Work = {
      id: duplicateSingleId,
      kind: 'single',
      title: '冲突单图',
      text: {},
      customFields: [],
      createdAt: FIXED_NOW.toISOString(),
      withdrawn: false,
      assetId: ASSET_EXISTING,
    };
    const chk05 = await validateProposalOverlay(
      root,
      [
        {
          id: '01JD8Q2W3X4Y5Z6A7B8C9DI001',
          title: 'dup single',
          operation: 'upsert-work',
          targetKind: 'work',
          targetId: duplicateSingleId,
          risk: 'low',
          after: dupSingle,
        },
      ],
      deps,
    );
    expect(chk05.ok).toBe(false);
    if (!chk05.ok && chk05.failure.errorKind === 'diagnostics') {
      expect(chk05.failure.diagnostics?.map((d) => d.code)).toContain('work.single_asset_conflict');
    }

    // collection.cycle 被 CHK-09 拦截
    const cycleRes = await validateProposalOverlay(
      root,
      [
        {
          id: '01JD8Q2W3X4Y5Z6A7B8C9DI002',
          title: 'cycle col',
          operation: 'upsert-collection',
          targetKind: 'collection',
          targetId: COL_ROOT,
          risk: 'low',
          after: {
            id: COL_ROOT,
            parentId: COL_OTHER,
            name: '主合集',
            order: 0,
            workIds: [WORK_EXISTING],
            withdrawn: false,
          },
        },
        {
          id: '01JD8Q2W3X4Y5Z6A7B8C9DI003',
          title: 'cycle col 2',
          operation: 'upsert-collection',
          targetKind: 'collection',
          targetId: COL_OTHER,
          risk: 'low',
          after: {
            id: COL_OTHER,
            parentId: COL_ROOT,
            name: '备用合集',
            order: 1,
            workIds: [],
            withdrawn: false,
          },
        },
      ],
      deps,
    );
    expect(cycleRes.ok).toBe(false);
    if (!cycleRes.ok && cycleRes.failure.errorKind === 'diagnostics') {
      expect(cycleRes.failure.diagnostics?.map((d) => d.code)).toContain('collection.cycle');
    }
  }, 60_000);

  it('W-03: proposal-engine 拦截路径穿越 targetId 与 id 不匹配，零越界写入', async () => {
    const root = await prepareV2Repo('w03-path-traversal');
    const { deps } = makeTestDeps(root);
    const validWork: Work = {
      id: '01JD8Q2W3X4Y5Z6A7B8C9DW2W2',
      kind: 'single',
      title: '越界作品',
      text: {},
      customFields: [],
      createdAt: FIXED_NOW.toISOString(),
      withdrawn: false,
      assetId: ASSET_A,
    };

    const traversal = await validateProposalOverlay(
      root,
      [
        {
          id: '01JD8Q2W3X4Y5Z6A7B8C9DI004',
          title: 'traversal',
          operation: 'upsert-work',
          targetKind: 'work',
          targetId: '../../outside-escape',
          risk: 'low',
          after: validWork,
        },
      ],
      deps,
    );
    expect(traversal.ok).toBe(false);

    const mismatched = await validateProposalOverlay(
      root,
      [
        {
          id: '01JD8Q2W3X4Y5Z6A7B8C9DI005',
          title: 'mismatch',
          operation: 'upsert-work',
          targetKind: 'work',
          targetId: '01JD8Q2W3X4Y5Z6A7B8C9DW2W3',
          risk: 'low',
          after: validWork,
        },
      ],
      deps,
    );
    expect(mismatched.ok).toBe(false);
    expect(existsSync(join(root, 'outside-escape.md'))).toBe(false);
  }, 60_000);

  it('W-04: Git 提交失败（.git/index.lock）完整回滚磁盘与 .trash，且提案不被卡死在 revision-conflict', async () => {
    const root = await prepareV2Repo('w04-git-rollback');
    await writeAiPolicy(root, 'staging', () => FIXED_NOW);
    const { deps } = makeTestDeps(root);
    const server = createMcpServer({ root, quiet: true, deps });

    // 暂存一个删除合集提案
    const staged = await callToolJson(server, 1, 'psb_upsert_works_and_collections', {
      deleteCollectionIds: [COL_OTHER],
    });
    expect(staged.isError, JSON.stringify(staged.data)).toBe(false);
    const proposalId = String(staged.data['proposalId']);
    const collectionsBefore = await readFile(join(root, 'content', 'collections.json'), 'utf8');

    // 模拟 .git/index.lock 占用导致 commitChanges 失败
    const indexLock = join(root, '.git', 'index.lock');
    await writeFile(indexLock, '', 'utf8');

    const failedApply = await applyProposal(root, proposalId, undefined, deps);
    expect(failedApply.ok).toBe(false);
    // 磁盘、collections.json 与 .trash 均已完整回滚
    expect(await readFile(join(root, 'content', 'collections.json'), 'utf8')).toBe(
      collectionsBefore,
    );
    expect(existsSync(join(root, '.trash', 'content', 'collections', `${COL_OTHER}.json`))).toBe(
      false,
    );
    const proposalAfterFail = await readProposal(root, proposalId);
    expect(proposalAfterFail.ok && proposalAfterFail.value?.status).toBe('pending');

    // 解除 index.lock 后再次 apply 必须成功（不陷入 revision-conflict）
    await rm(indexLock, { force: true });
    const retriedApply = await applyProposal(root, proposalId, undefined, deps);
    expect(retriedApply.ok, JSON.stringify(retriedApply)).toBe(true);

    // CLI content work delete 遇到 index.lock 同样回滚 .trash 与 works/
    await writeFile(indexLock, '', 'utf8');
    const cliRun = makeTestDeps(root);
    const cliDelCode = await main(
      ['content', 'work', 'delete', '--root', root, '--id', WORK_EXISTING],
      cliRun.deps,
    );
    expect(cliDelCode).toBe(4);
    expect(existsSync(join(root, 'content', 'works', `${WORK_EXISTING}.md`))).toBe(true);
    expect(existsSync(join(root, '.trash', 'content', 'works', `${WORK_EXISTING}.md`))).toBe(false);

    // CLI content collection create 遇到 index.lock 回滚 collections.json
    const colBeforeCli = await readFile(join(root, 'content', 'collections.json'), 'utf8');
    const cliColRun = makeTestDeps(root);
    const cliColCode = await main(
      ['content', 'collection', 'create', '--root', root],
      cliColRun.deps,
    );
    expect(cliColCode).toBe(4);
    expect(await readFile(join(root, 'content', 'collections.json'), 'utf8')).toBe(colBeforeCli);

    // CLI content hide 遇到 index.lock 回滚 withdrawn 字段
    const workBeforeHide = await readFile(
      join(root, 'content', 'works', `${WORK_EXISTING}.md`),
      'utf8',
    );
    const cliHideRun = makeTestDeps(root);
    const cliHideCode = await main(
      ['content', 'hide', '--root', root, '--type', 'work', '--id', WORK_EXISTING],
      cliHideRun.deps,
    );
    expect(cliHideCode).toBe(4);
    expect(await readFile(join(root, 'content', 'works', `${WORK_EXISTING}.md`), 'utf8')).toBe(
      workBeforeHide,
    );
    await rm(indexLock, { force: true });
  }, 60_000);

  it('W-06: CLI/MCP 创建作品自动分配多语 project.addresses，update_address 支持作品地址与格式校验', async () => {
    const root = await prepareV2Repo('w06-work-addresses', { locales: ['zh-CN', 'en'] });
    await writeAiPolicy(root, 'auto', () => FIXED_NOW);
    const { deps } = makeTestDeps(root);
    const server = createMcpServer({ root, quiet: true, deps });

    // 1. MCP psb_create_work（直写路径）分配多语地址
    const created = await callToolJson(server, 1, 'psb_create_work', {
      assetIds: [ASSET_A],
      title: '海边微光',
      noCommit: true,
    });
    expect(created.isError, JSON.stringify(created.data)).toBe(false);
    const workId = String(created.data['id']);
    const expectedSlug = `work-${workId.toLowerCase()}`;
    const projectAfterCreate = JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as {
      addresses: Record<string, Record<string, string>>;
    };
    expect(projectAfterCreate.addresses['zh-CN']?.[workId]).toBe(expectedSlug);
    expect(projectAfterCreate.addresses['en']?.[workId]).toBe(expectedSlug);

    // 2. psb_manage_pages_and_nav(action="update_address") 支持更新作品地址
    const updated = await callToolJson(server, 2, 'psb_manage_pages_and_nav', {
      action: 'update_address',
      workId,
      addresses: { 'zh-CN': 'sea-glow', en: 'sea-glow-en' },
      noCommit: true,
    });
    expect(updated.isError, JSON.stringify(updated.data)).toBe(false);
    const projectAfterUpdate = JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as {
      addresses: Record<string, Record<string, string>>;
    };
    expect(projectAfterUpdate.addresses['zh-CN']?.[workId]).toBe('sea-glow');
    expect(projectAfterUpdate.addresses['en']?.[workId]).toBe('sea-glow-en');

    // 3. 拦截含斜杠、保留字、未声明语言、重复地址
    expect(
      (
        await callToolJson(server, 3, 'psb_manage_pages_and_nav', {
          action: 'update_address',
          workId,
          addresses: { 'zh-CN': 'nested/slug' },
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 4, 'psb_manage_pages_and_nav', {
          action: 'update_address',
          workId,
          addresses: { 'zh-CN': 'assets' },
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 5, 'psb_manage_pages_and_nav', {
          action: 'update_address',
          workId,
          addresses: { ja: 'sea-ja' },
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 6, 'psb_manage_pages_and_nav', {
          action: 'update_address',
          workId,
          addresses: { 'zh-CN': 'morning' },
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
  }, 60_000);

  it('W-08: validateProposalOverlay 扫描 block.blockLink 与 system.legacy-module 阻断误删', async () => {
    const root = await prepareV2Repo('w08-blocklink-legacy');
    const { deps } = makeTestDeps(root);
    const docs = await readPageDocuments(root);
    const home = docs.find((d) => d.kind === 'v2' && d.value.id === HOME_ID);
    expect(home?.kind).toBe('v2');
    if (home?.kind !== 'v2') return;

    // 场景 A：通过真实官方板块的 block.blockLink 引用 WORK_EXISTING
    const server = createMcpServer({ root, quiet: true, deps });
    const search = await callToolJson(server, 1, 'psb_search_blocks_catalog', {
      pageKind: 'home',
      limit: 5,
    });
    expect(search.isError).toBe(false);
    const catalogBlocks = (search.data['items'] ?? search.data['blocks']) as Array<{
      blockId: string;
      version: string;
      family: { id: string; version: string; digest: string };
      variants: Array<{ id: string }>;
    }>;
    const firstBlock = catalogBlocks[0]!;

    const withBlockLink = {
      ...home.value,
      layout: {
        ...home.value.layout,
        blocks: [
          {
            source: 'design' as const,
            instanceId: '01JD8Q2W3X4Y5Z6A7B8C9DW2B1',
            blockId: firstBlock.blockId,
            blockVersion: firstBlock.version,
            variantId: firstBlock.variants[0]?.id ?? 'default',
            family: firstBlock.family,
            params: {},
            bindings: {},
            blockLink: { type: 'work' as const, workId: WORK_EXISTING },
          },
        ],
      },
    };
    await writeTextAtomic(home.path, writeFrontMatter(withBlockLink, ''));

    const delItem: ProposalItem = {
      id: '01JD8Q2W3X4Y5Z6A7B8C9DI008',
      title: 'delete work',
      operation: 'delete-work',
      targetKind: 'work',
      targetId: WORK_EXISTING,
      risk: 'high',
    };
    const blockedByLink = await validateProposalOverlay(root, [delItem], deps);
    expect(blockedByLink.ok).toBe(false);
    if (!blockedByLink.ok && blockedByLink.failure.errorKind === 'diagnostics') {
      expect(blockedByLink.failure.diagnostics?.map((d) => d.code)).toContain('work.missing');
    }

    // 场景 B：仅通过 system.legacy-module fixed 引用 WORK_EXISTING
    const withLegacy = {
      ...home.value,
      layout: {
        ...home.value.layout,
        blocks: [
          {
            source: 'system' as const,
            instanceId: '01JD8Q2W3X4Y5Z6A7B8C9DW2B2',
            blockId: 'system.legacy-module' as const,
            blockVersion: '1.0.0',
            variantId: 'default',
            params: {},
            bindings: {},
            legacyPayload: {
              type: 'gallery',
              title: '旧版固定画廊',
              source: { mode: 'fixed', workIds: [WORK_EXISTING] },
            },
          },
        ],
      },
    };
    await writeTextAtomic(home.path, writeFrontMatter(withLegacy, ''));
    const blockedByLegacy = await validateProposalOverlay(root, [delItem], deps);
    expect(blockedByLegacy.ok).toBe(false);
    if (!blockedByLegacy.ok && blockedByLegacy.failure.errorKind === 'diagnostics') {
      expect(blockedByLegacy.failure.diagnostics?.map((d) => d.code)).toContain('work.missing');
    }
  }, 60_000);

  it('W-24: applyProposal 不允许传入最新 expectedRevision 绕过陈旧 proposal.baseRevision 覆盖并发改动', async () => {
    const root = await prepareV2Repo('w24-stale-proposal');
    await writeAiPolicy(root, 'staging', () => FIXED_NOW);
    const { deps } = makeTestDeps(root);

    const staged = await stageProposal(
      root,
      {
        title: '改作品标题',
        items: [
          {
            id: '01JD8Q2W3X4Y5Z6A7B8C9DI024',
            title: '改标题',
            operation: 'update-copy-i18n',
            targetKind: 'work',
            targetId: WORK_EXISTING,
            risk: 'low',
            patch: { title: 'AI 提案标题' },
          },
        ],
      },
      deps,
    );
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;

    // 模拟人类并发修改了站点，使 currentRevision 前进到 R2
    const workPath = join(root, 'content', 'works', `${WORK_EXISTING}.md`);
    const rawWork = await readFile(workPath, 'utf8');
    await writeTextAtomic(workPath, rawWork.replace('第一张照片', '人类新标题'));
    const rev2 = await computeContentRevision(root, deps.now);
    expect(rev2.ok).toBe(true);
    if (!rev2.ok) return;
    expect(rev2.value.revision).not.toBe(staged.value.proposal.baseRevision);

    // 即使调用方传入最新 R2 作为 expectedRevision，陈旧提案仍必须被 revision-conflict 拦截
    const applied = await applyProposal(root, staged.value.proposal.id, undefined, deps, {
      expectedRevision: rev2.value.revision,
      noCommit: true,
    });
    expect(applied.ok).toBe(false);
    if (!applied.ok) {
      expect(applied.failure).toMatchObject({
        errorKind: 'precondition',
        precondition: { reason: 'revision-conflict' },
      });
    }
  }, 60_000);

  it('W-25 & W-26: psb_upsert_works_and_collections 与 psb_update_copy_and_i18n 全量校验、孤立注记清理与多语同步', async () => {
    const root = await prepareV2Repo('w25-w26-upsert-i18n', { locales: ['zh-CN', 'en'] });
    await writeAiPolicy(root, 'auto', () => FIXED_NOW);
    const { deps } = makeTestDeps(root);
    const server = createMcpServer({ root, quiet: true, deps });

    // W-25: 拒绝非字符串项、重复 assetIds、不存在 collectionId、悬空 collections[].workIds、无效 coverAssetId
    expect(
      (
        await callToolJson(server, 1, 'psb_upsert_works_and_collections', {
          works: [{ assetIds: [ASSET_A, 123] }],
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 2, 'psb_upsert_works_and_collections', {
          works: [{ assetIds: [ASSET_A, ASSET_A], title: '重复成员' }],
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 3, 'psb_upsert_works_and_collections', {
          works: [
            { assetIds: [ASSET_A], title: '幽灵合集', collectionId: '01JD8Q2W3X4Y5Z6A7B8C9DFFFF' },
          ],
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 4, 'psb_upsert_works_and_collections', {
          collections: [{ name: '悬空作品', workIds: ['01JD8Q2W3X4Y5Z6A7B8C9DFFFF'] }],
          noCommit: true,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await callToolJson(server, 5, 'psb_upsert_works_and_collections', {
          works: [{ assetIds: [ASSET_A, ASSET_B], title: '错封面', coverAssetId: ASSET_C }],
          noCommit: true,
        })
      ).isError,
    ).toBe(true);

    // 创建带 sceneNotes、coverAssetId、titleLocalized 的组照
    const createSeries = await callToolJson(server, 6, 'psb_upsert_works_and_collections', {
      works: [
        {
          assetIds: [ASSET_A, ASSET_B, ASSET_C],
          title: '山海组照',
          titleLocalized: { 'zh-CN': '山海组照', en: 'Sea Series' },
          coverAssetId: ASSET_C,
          sceneNotes: { [ASSET_A]: '第一帧', [ASSET_C]: '第三帧' },
          sceneNotesLocalized: { [ASSET_C]: { 'zh-CN': '第三帧', en: 'Frame 3' } },
        },
      ],
      noCommit: true,
    });
    expect(createSeries.isError, JSON.stringify(createSeries.data)).toBe(false);
    const listed = await callToolJson(server, 7, 'psb_list_assets_and_works', {});
    const seriesWork = (listed.data['works'] as Array<Record<string, unknown>>).find(
      (w) => w['title'] === '山海组照',
    )!;
    const seriesId = String(seriesWork['id']);

    // 缩减成员移除 ASSET_C：自动将 coverAssetId 重置为 null 并清理孤立 sceneNotes / sceneNotesLocalized
    const shrinkSeries = await callToolJson(server, 8, 'psb_upsert_works_and_collections', {
      works: [{ id: seriesId, assetIds: [ASSET_A, ASSET_B] }],
      noCommit: true,
    });
    expect(shrinkSeries.isError, JSON.stringify(shrinkSeries.data)).toBe(false);
    const shrunkFront = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${seriesId}.md`), 'utf8'),
    ) as Record<string, unknown>;
    expect(shrunkFront['coverAssetId']).toBeNull();
    expect(shrunkFront['sceneNotes']).toEqual({ [ASSET_A]: '第一帧' });
    expect(shrunkFront['sceneNotesLocalized']).toBeUndefined();

    // W-26: psb_update_copy_and_i18n 支持 titleLocalized / sceneNotes / sceneNotesLocalized 且同步主标题与源语言译名
    const copyUpdate = await callToolJson(server, 9, 'psb_update_copy_and_i18n', {
      updates: [
        {
          targetKind: 'work',
          targetId: seriesId,
          title: '山海新名',
          sceneNotes: { [ASSET_A]: '第一帧改版' },
          sceneNotesLocalized: { [ASSET_A]: { en: 'Frame 1 Revised' } },
        },
        {
          targetKind: 'collection',
          targetId: COL_ROOT,
          nameLocalized: { 'zh-CN': '精选主集', en: 'Featured' },
        },
      ],
      noCommit: true,
    });
    expect(copyUpdate.isError, JSON.stringify(copyUpdate.data)).toBe(false);

    const updatedSeries = readFrontMatter(
      await readFile(join(root, 'content', 'works', `${seriesId}.md`), 'utf8'),
    ) as Record<string, unknown>;
    expect(updatedSeries['title']).toBe('山海新名');
    expect(updatedSeries['titleLocalized']).toEqual({ 'zh-CN': '山海新名', en: 'Sea Series' });
    expect(updatedSeries['sceneNotes']).toEqual({ [ASSET_A]: '第一帧改版' });
    expect(updatedSeries['sceneNotesLocalized']).toEqual({
      [ASSET_A]: { 'zh-CN': '第一帧改版', en: 'Frame 1 Revised' },
    });

    // psb_manage_collection(action="rename") 同步更新 nameLocalized[sourceLocale] 防止旧译名遮蔽
    const renameCol = await callToolJson(server, 10, 'psb_manage_collection', {
      action: 'rename',
      collectionId: COL_ROOT,
      name: '总精选集',
      noCommit: true,
    });
    expect(renameCol.isError, JSON.stringify(renameCol.data)).toBe(false);
    const colsAfter = JSON.parse(
      await readFile(join(root, 'content', 'collections.json'), 'utf8'),
    ) as Array<{ id: string; name: string; nameLocalized?: Record<string, string> }>;
    const rootCol = colsAfter.find((c) => c.id === COL_ROOT);
    expect(rootCol?.name).toBe('总精选集');
    expect(rootCol?.nameLocalized).toEqual({ 'zh-CN': '总精选集', en: 'Featured' });
  }, 60_000);

  it('W-27: 容错读盘拦截 frontmatter.id≠文件名 / 重复 ID，且损坏 collections.json 不再崩退 5', async () => {
    const root = await prepareV2Repo('w27-tolerant-loader');

    // 1. 拷贝一个同 id 不同文件名的作品文件
    const originalWorkText = await readFile(
      join(root, 'content', 'works', `${WORK_EXISTING}.md`),
      'utf8',
    );
    await writeFile(join(root, 'content', 'works', 'copied-mismatch.md'), originalWorkText, 'utf8');

    // 2. 损坏 collections.json 语法
    await writeFile(join(root, 'content', 'collections.json'), '{ broken json', 'utf8');

    const loadedV2 = await loadBlockContentTolerant(root);
    expect(loadedV2.ok).toBe(true);
    if (!loadedV2.ok) return;
    expect(loadedV2.value.works.map((w) => w.id)).toEqual([WORK_EXISTING]);
    expect(loadedV2.value.collections).toEqual([]);
    expect(loadedV2.issues.some((i) => i.sourceFile === 'content/works/copied-mismatch.md')).toBe(
      true,
    );
    expect(loadedV2.issues.some((i) => i.sourceFile === 'content/collections.json')).toBe(true);

    // CLI content list 与只读 MCP 工具均正常降级并返回 broken，不抛 SyntaxError / exit 5
    const cliList = makeTestDeps(root);
    const listCode = await main(['content', 'list', '--root', root], cliList.deps);
    expect(listCode).toBe(0);
    const listEnv = JSON.parse(cliList.out.join('')) as { value: { brokenCount: number } };
    expect(listEnv.value.brokenCount).toBeGreaterThanOrEqual(2);

    const server = createMcpServer({ root, quiet: true, deps: makeTestDeps(root).deps });
    const mcpList = await callToolJson(server, 1, 'psb_list_assets_and_works', {});
    expect(mcpList.isError, JSON.stringify(mcpList.data)).toBe(false);

    // v1 loadLayersTolerant 同样安全容错不抛 SyntaxError
    const v1Root = await copyMinimalFixture('w27-v1-tolerant');
    createdDirs.push(v1Root);
    await writeFile(join(v1Root, 'content', 'collections.json'), '{ invalid', 'utf8');
    const v1Loaded = await loadLayersTolerant(v1Root);
    expect(v1Loaded.ok).toBe(true);
    if (v1Loaded.ok) {
      expect(v1Loaded.layers.collections).toEqual([]);
      expect(v1Loaded.issues.some((i) => i.sourceFile === 'content/collections.json')).toBe(true);
    }
  }, 60_000);

  it('W-28 & W-56: v2 删除容忍坏页与坏作品文件；损坏 .trash/manifest.json 映射为 env 错误', async () => {
    const root = await prepareV2Repo('w28-w56-delete');
    // 写入无关损坏页面与损坏作品文件
    await writeFile(
      join(root, 'content', 'pages', '01JD8Q2W3X4Y5Z6A7B8C9DBADP.md'),
      'broken page',
      'utf8',
    );
    const badWorkId = '01JD8Q2W3X4Y5Z6A7B8C9DBADW';
    await writeFile(
      join(root, 'content', 'works', `${badWorkId}.md`),
      'not yaml frontmatter',
      'utf8',
    );

    const cliDel = makeTestDeps(root);
    const code = await main(
      ['content', 'work', 'delete', '--root', root, '--id', badWorkId, '--no-commit'],
      cliDel.deps,
    );
    expect(code).toBe(0);
    expect(existsSync(join(root, '.trash', 'content', 'works', `${badWorkId}.md`))).toBe(true);

    // 移除测试用坏页后再测试 W-56（.trash/manifest.json 损坏映射为 env / io-error）
    await rm(join(root, 'content', 'pages', '01JD8Q2W3X4Y5Z6A7B8C9DBADP.md'), { force: true });
    await writeFile(join(root, '.trash', 'manifest.json'), '{ broken manifest', 'utf8');
    const { deps } = makeTestDeps(root);
    const validated = await validateProposalOverlay(
      root,
      [
        {
          id: '01JD8Q2W3X4Y5Z6A7B8C9DI056',
          title: 'del col',
          operation: 'delete-collection',
          targetKind: 'collection',
          targetId: COL_OTHER,
          risk: 'high',
        },
      ],
      deps,
    );
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const committed = await commitMemorySiteStateToDisk(root, validated.state, deps);
    expect(committed.ok).toBe(false);
    if (!committed.ok) {
      expect(committed.failure.errorKind).toBe('env');
    }
  }, 60_000);

  it('W-29: psb link set 触发 pendingHistoryGate（含 --no-commit）且在既有合集环上安全退出不死循环', async () => {
    const root = await prepareV2Repo('w29-link-guards');

    // 1. 构造已有环 COL_CHILD <-> COL_OTHER，link set --collection COL_ROOT --parent COL_CHILD 必须返回 parent-cycle 而不卡死
    await writeFile(
      join(root, 'content', 'collections.json'),
      canonicalJson([
        {
          id: COL_ROOT,
          parentId: null,
          name: '主合集',
          order: 0,
          workIds: [WORK_EXISTING],
          withdrawn: false,
        },
        {
          id: COL_CHILD,
          parentId: COL_OTHER,
          name: '环一',
          order: 1,
          workIds: [],
          withdrawn: false,
        },
        {
          id: COL_OTHER,
          parentId: COL_CHILD,
          name: '环二',
          order: 2,
          workIds: [],
          withdrawn: false,
        },
      ]),
      'utf8',
    );
    const cycleRun = makeTestDeps(root);
    const cycleCode = await main(
      [
        'link',
        'set',
        '--root',
        root,
        '--collection',
        COL_ROOT,
        '--parent',
        COL_CHILD,
        '--no-commit',
      ],
      cycleRun.deps,
    );
    expect(cycleCode).toBe(2);
    expect(JSON.parse(cycleRun.out.join(''))).toMatchObject({
      precondition: { reason: 'parent-cycle' },
    });

    // 2. 存在未对齐 pending-history 冲突时，即使 --no-commit 也在写盘前被阻断
    await writeFile(
      join(root, 'content', 'collections.json'),
      canonicalJson([
        {
          id: COL_ROOT,
          parentId: null,
          name: '主合集',
          order: 0,
          workIds: [WORK_EXISTING],
          withdrawn: false,
        },
        {
          id: COL_OTHER,
          parentId: null,
          name: '备用合集',
          order: 1,
          workIds: [],
          withdrawn: false,
        },
      ]),
      'utf8',
    );
    const colBefore = await readFile(join(root, 'content', 'collections.json'), 'utf8');
    const headOid = (await git(['rev-parse', 'HEAD'], root)).trim();
    // 构造真实待对齐冲突：标记记录 indexBefore=null，而用户暂存了改动后的 assets.json
    await writeFile(
      join(root, 'content', 'assets.json'),
      '[\n  {"user":"staged-conflict"}\n]\n',
      'utf8',
    );
    await git(['add', '--', 'content/assets.json'], root);
    await mkdir(join(root, '.txn'), { recursive: true });
    await writeFile(
      join(root, '.txn', 'studio-import-pending.json'),
      JSON.stringify({
        version: 2,
        commitId: headOid,
        path: 'content/assets.json',
        indexBefore: null,
      }),
      'utf8',
    );
    const pendingRun = makeTestDeps(root);
    const pendingCode = await main(
      [
        'link',
        'set',
        '--root',
        root,
        '--work',
        WORK_EXISTING,
        '--collection',
        COL_OTHER,
        '--no-commit',
      ],
      pendingRun.deps,
    );
    expect(pendingCode, pendingRun.out.join('')).toBe(2);
    expect(JSON.parse(pendingRun.out.join(''))).toMatchObject({
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: 'content/assets.json' },
    });
    expect(await readFile(join(root, 'content', 'collections.json'), 'utf8')).toBe(colBefore);
  }, 60_000);

  it('W-36: callMcpTool 纵深拦截 read-only 令牌写调用；handleManageCollection 批量变更遵守 tiered 暂存', async () => {
    const root = await prepareV2Repo('w36-scope-tiered');
    await writeAiPolicy(root, 'tiered', () => FIXED_NOW);
    const { deps } = makeTestDeps(root);
    const readOnlyCtx = { root, quiet: true, deps, tokenScope: 'read-only' as const };

    // 只读令牌允许只读工具与只读子动作
    expect((await callMcpTool(readOnlyCtx, 'psb_list_assets_and_works', {})).isError).toBe(false);
    expect(
      (await callMcpTool(readOnlyCtx, 'psb_manage_proposals', { action: 'list' })).isError,
    ).toBe(false);
    expect(
      (await callMcpTool(readOnlyCtx, 'psb_session_control', { action: 'status' })).isError,
    ).toBe(false);

    // 只读令牌拒绝写工具与写入子动作
    expect(
      (await callMcpTool(readOnlyCtx, 'psb_create_work', { assetIds: [ASSET_A] })).isError,
    ).toBe(true);
    expect(
      (await callMcpTool(readOnlyCtx, 'psb_manage_proposals', { action: 'apply', proposalId: 'x' }))
        .isError,
    ).toBe(true);
    expect(
      (await callMcpTool(readOnlyCtx, 'psb_session_control', { action: 'begin' })).isError,
    ).toBe(true);

    // tiered 档位下，批量操作 >= 5 个作品的 handleManageCollection 必须暂存提案而非直写
    const extraWorks: string[] = [WORK_EXISTING];
    for (let i = 1; i <= 5; i += 1) {
      const wid = `01JD8Q2W3X4Y5Z6A7B8C9DW36${String(i)}`;
      extraWorks.push(wid);
      await writeTextAtomic(
        join(root, 'content', 'works', `${wid}.md`),
        writeFrontMatter(
          {
            id: wid,
            kind: 'series',
            title: `批量作品${String(i)}`,
            text: {},
            customFields: [],
            createdAt: FIXED_NOW.toISOString(),
            withdrawn: false,
            members: [ASSET_A, ASSET_B],
            coverAssetId: ASSET_A,
            sceneNotes: {},
          },
          '',
        ),
      );
    }
    const server = createMcpServer({ root, quiet: true, deps });
    const bulkSet = await callToolJson(server, 1, 'psb_manage_collection', {
      action: 'set_works',
      collectionId: COL_OTHER,
      workIds: extraWorks,
      noCommit: true,
    });
    expect(bulkSet.isError, JSON.stringify(bulkSet.data)).toBe(false);
    expect(bulkSet.data['staged']).toBe(true);
  }, 60_000);

  it('W-37: v2 曾公开组照缩为 1 张时 verify 报 wouldBlock 且 publish 逐件排除留档；未曾公开的 1 张组照仅警告', async () => {
    const root = await prepareV2Repo('w37-v2-publish-i08');
    const seriesId = '01JD8Q2W3X4Y5Z6A7B8C9DW371';
    const neverPubSeriesId = '01JD8Q2W3X4Y5Z6A7B8C9DW372';

    const writeSeries = async (id: string, title: string, members: readonly string[]) => {
      await writeTextAtomic(
        join(root, 'content', 'works', `${id}.md`),
        writeFrontMatter(
          {
            id,
            kind: 'series',
            title,
            text: {},
            customFields: [],
            createdAt: FIXED_NOW.toISOString(),
            withdrawn: false,
            members: [...members],
            coverAssetId: members[0] ?? null,
            sceneNotes: {},
          },
          '',
        ),
      );
    };

    // 写入 2 成员组照与地址（确保进入首版发布产物）
    await writeSeries(seriesId, '已公开组照', [ASSET_A, ASSET_B]);
    const projPath = join(root, 'project.json');
    const project = JSON.parse(await readFile(projPath, 'utf8')) as {
      addresses: Record<string, Record<string, string>>;
    };
    project.addresses['zh-CN']![seriesId] = 'pub-series';
    await writeTextAtomic(projPath, canonicalJson(project));

    // 首版发布：2 成员组照正常发布
    const pub1 = makeTestDeps(root);
    const pub1Code = await main(['publish', '--root', root, '--no-commit'], pub1.deps);
    expect(pub1Code, pub1.out.join('')).toBe(0);
    expect(existsSync(join(root, 'dist', 'zh-CN', 'pub-series', 'index.html'))).toBe(true);

    // 缩减为 1 成员，并新建一个从未公开过的 1 成员组照作对照
    await writeSeries(seriesId, '已公开组照', [ASSET_A]);
    await writeSeries(neverPubSeriesId, '新建一图组照', [ASSET_B]);
    project.addresses['zh-CN']![neverPubSeriesId] = 'new-single-series';
    await writeTextAtomic(projPath, canonicalJson(project));

    // psb verify：只对曾公开的 seriesId 给出 wouldBlock，未公开的 neverPubSeriesId 不在其中
    const verifyRun = makeTestDeps(root);
    const verifyCode = await main(['verify', '--root', root], verifyRun.deps);
    const verifyEnv = JSON.parse(verifyRun.out.join('')) as {
      value?: { wouldBlock?: Array<{ code: string; target: { id: string }; reason: string }> };
    };
    expect([0, 1]).toContain(verifyCode);
    expect(verifyEnv.value?.wouldBlock).toEqual([
      {
        code: 'work.series_single_member',
        target: { kind: 'work', id: seriesId },
        reason: 'previously-published',
      },
    ]);

    // 再次发布：曾公开的 seriesId 被逐件排除并写入 publish-record.json，新建的 neverPubSeriesId 仍照常发布
    const pub2 = makeTestDeps(root);
    const pub2Code = await main(['publish', '--root', root, '--no-commit'], pub2.deps);
    expect(pub2Code, pub2.out.join('')).toBe(0);
    const pub2Env = JSON.parse(pub2.out.join('')) as {
      value?: {
        blocking?: Array<{ code: string; pageId: string; origin: string }>;
        excluded?: Array<{ kind: string; id: string; code: string }>;
      };
    };
    expect(pub2Env.value?.blocking).toEqual([
      {
        code: 'work.series_single_member',
        pageId: seriesId,
        target: 'work',
        decision: 'exclude',
        origin: 'rule',
      },
    ]);
    expect(pub2Env.value?.excluded).toEqual([
      { kind: 'work', id: seriesId, code: 'work.series_single_member' },
    ]);
    expect(existsSync(join(root, 'dist', 'zh-CN', 'pub-series', 'index.html'))).toBe(false);
    expect(existsSync(join(root, 'dist', 'zh-CN', 'new-single-series', 'index.html'))).toBe(true);
  }, 60_000);

  it('W-38: remove_works 可清悬空 workId，collection create 写 withdrawn:false 且 order=max+1，重复 --assets 被拒，hide 首页在锁内检查', async () => {
    const root = await prepareV2Repo('w38-edge-cases');
    await writeAiPolicy(root, 'auto', () => FIXED_NOW);
    const { deps } = makeTestDeps(root);
    const server = createMcpServer({ root, quiet: true, deps });

    // 1. 注入悬空 workId 后，remove_works 必须能移除它修复合集
    const ghostWorkId = '01JD8Q2W3X4Y5Z6A7B8C9DFFFF';
    await writeFile(
      join(root, 'content', 'collections.json'),
      canonicalJson([
        {
          id: COL_ROOT,
          parentId: null,
          name: '主合集',
          order: 5,
          workIds: [WORK_EXISTING, ghostWorkId],
          withdrawn: false,
        },
      ]),
      'utf8',
    );
    const repaired = await callToolJson(server, 1, 'psb_manage_collection', {
      action: 'remove_works',
      collectionId: COL_ROOT,
      workIds: [ghostWorkId],
      noCommit: true,
    });
    expect(repaired.isError, JSON.stringify(repaired.data)).toBe(false);

    // 2. CLI collection create 写入显式 withdrawn: false 且 order = max(5) + 1 = 6（不产生重复 order）
    const cliCol = makeTestDeps(root);
    const colCode = await main(
      ['content', 'collection', 'create', '--root', root, '--no-commit'],
      cliCol.deps,
    );
    expect(colCode).toBe(0);
    const colsAfter = JSON.parse(
      await readFile(join(root, 'content', 'collections.json'), 'utf8'),
    ) as Array<{ id: string; order: number; withdrawn?: boolean }>;
    expect(colsAfter[1]?.order).toBe(6);
    expect(colsAfter[1]?.withdrawn).toBe(false);

    // 3. CLI & MCP 拒绝重复 --assets / assetIds
    const cliDup = makeTestDeps(root);
    expect(
      await main(
        [
          'content',
          'work',
          'create',
          '--root',
          root,
          '--collection',
          COL_ROOT,
          '--assets',
          `${ASSET_A},${ASSET_A}`,
          '--no-commit',
        ],
        cliDup.deps,
      ),
    ).toBe(2);
    expect(
      (
        await callToolJson(server, 2, 'psb_create_work', {
          assetIds: [ASSET_A, ASSET_A],
          noCommit: true,
        })
      ).isError,
    ).toBe(true);

    // 4. runHideOrRestore 首页校验在写锁内：他人持锁时应先返回 locked/3 而非锁外返回 usage/2
    await writeTextAtomic(
      join(root, '.lock'),
      JSON.stringify({
        pid: 999_001,
        host: 'other-host',
        startedAt: FIXED_NOW.toISOString(),
        appVersion: '0.0.0-test',
        mode: 'process',
      }),
    );
    const lockedHide = makeTestDeps(root);
    const lockedCode = await main(
      ['content', 'hide', '--root', root, '--type', 'page', '--id', HOME_ID],
      lockedHide.deps,
    );
    expect(lockedCode).toBe(3);
  }, 60_000);

  it('W-55: buildUsageMap 覆盖 coverAssetId / sceneNotes 且去重；list_assets_and_works 返回多语/地址/分页截断元信息', async () => {
    const root = await prepareV2Repo('w55-media-introspection', { locales: ['zh-CN', 'en'] });
    const seriesId = '01JD8Q2W3X4Y5Z6A7B8C9DW551';
    await writeTextAtomic(
      join(root, 'content', 'works', `${seriesId}.md`),
      writeFrontMatter(
        {
          id: seriesId,
          kind: 'series',
          title: '光影系列',
          titleLocalized: { 'zh-CN': '光影系列', en: 'Light Series' },
          text: { 'zh-CN': '说明' },
          customFields: [{ key: 'location', label: '地点', value: '青岛' }],
          createdAt: FIXED_NOW.toISOString(),
          withdrawn: false,
          members: [ASSET_A, ASSET_A],
          coverAssetId: ASSET_B,
          sceneNotes: { [ASSET_C]: '孤立注记引用' },
          sceneNotesLocalized: { [ASSET_C]: { en: 'Orphan note' } },
        },
        '',
      ),
    );
    const projPath = join(root, 'project.json');
    const project = JSON.parse(await readFile(projPath, 'utf8')) as {
      addresses: Record<string, Record<string, string>>;
    };
    project.addresses['zh-CN']![seriesId] = 'light-series';
    project.addresses['en']![seriesId] = 'light-series-en';
    await writeTextAtomic(projPath, canonicalJson(project));

    const { deps } = makeTestDeps(root);
    const server = createMcpServer({ root, quiet: true, deps });

    const page1 = await callToolJson(server, 1, 'psb_list_assets_and_works', {
      limit: 1,
      offset: 0,
    });
    expect(page1.isError, JSON.stringify(page1.data)).toBe(false);
    expect(page1.data['totalWorks']).toBe(2);
    expect(page1.data['truncated']).toBe(true);
    expect(page1.data['worksTruncated']).toBe(true);
    expect((page1.data['works'] as unknown[]).length).toBe(1);

    const all = await callToolJson(server, 2, 'psb_list_assets_and_works', {
      limit: 50,
      offset: 0,
    });
    expect(all.isError).toBe(false);
    expect(all.data['truncated']).toBe(false);

    const assetsList = all.data['assets'] as Array<{
      id: string;
      usage: { singleWorkId: string | null; seriesWorkIds: string[] };
    }>;
    // ASSET_A 在 members 重复出现两次但 seriesWorkIds 去重为 1 次
    expect(assetsList.find((a) => a.id === ASSET_A)?.usage.seriesWorkIds).toEqual([seriesId]);
    // ASSET_B 仅在 coverAssetId，ASSET_C 仅在 sceneNotes，均被统计为已使用
    expect(assetsList.find((a) => a.id === ASSET_B)?.usage.seriesWorkIds).toEqual([seriesId]);
    expect(assetsList.find((a) => a.id === ASSET_C)?.usage.seriesWorkIds).toEqual([seriesId]);

    const worksList = all.data['works'] as Array<Record<string, unknown>>;
    const seriesItem = worksList.find((w) => w['id'] === seriesId)!;
    expect(seriesItem['titleLocalized']).toEqual({ 'zh-CN': '光影系列', en: 'Light Series' });
    expect(seriesItem['sceneNotes']).toEqual({ [ASSET_C]: '孤立注记引用' });
    expect(seriesItem['sceneNotesLocalized']).toEqual({ [ASSET_C]: { en: 'Orphan note' } });
    expect(seriesItem['customFields']).toEqual([{ key: 'location', label: '地点', value: '青岛' }]);
    expect(seriesItem['addresses']).toEqual({
      'zh-CN': 'light-series',
      en: 'light-series-en',
    });
  }, 60_000);
});
