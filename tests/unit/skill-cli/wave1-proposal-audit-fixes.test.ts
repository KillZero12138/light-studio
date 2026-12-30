/**
 * Wave 1 提案引擎与 MCP 审计修复回归测试（AMP-03 / AMP-04）。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as ProjectIoModule from '../../../packages/project-io/src/index.js';
import type * as MediaProtectionModule from '../../../packages/skill-cli/src/commands/media-protection.js';
import type * as PublishModule from '../../../packages/skill-cli/src/commands/publish.js';

const hooks = vi.hoisted(() => ({
  renderVariantError: null as Error | null,
  writeProposalFailMessage: null as string | null,
  writeProposalCallCount: 0,
  runPublishFailure: null as {
    readonly errorKind: 'precondition';
    readonly precondition: { readonly reason: 'invalid-state'; readonly path: string };
  } | null,
}));

vi.mock('../../../packages/skill-cli/src/commands/publish.js', async (importOriginal) => {
  const actual = await importOriginal<typeof PublishModule>();
  return {
    ...actual,
    runPublish: async (...args: Parameters<typeof actual.runPublish>) => {
      if (hooks.runPublishFailure !== null) {
        return { kind: 'precondition' as const, failure: hooks.runPublishFailure };
      }
      return actual.runPublish(...args);
    },
  };
});

vi.mock('../../../packages/skill-cli/src/commands/media-protection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof MediaProtectionModule>();
  return {
    ...actual,
    renderSingleAssetPublicVariants: async (
      ...args: Parameters<typeof actual.renderSingleAssetPublicVariants>
    ) => {
      if (hooks.renderVariantError !== null) {
        throw hooks.renderVariantError;
      }
      return actual.renderSingleAssetPublicVariants(...args);
    },
  };
});

vi.mock('../../../packages/project-io/src/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectIoModule>();
  return {
    ...actual,
    writeProposal: async (...args: Parameters<typeof actual.writeProposal>) => {
      hooks.writeProposalCallCount += 1;
      if (hooks.writeProposalFailMessage !== null) {
        const safePath = `${args[1].id}.json`;
        return {
          ok: false as const,
          diagnostics: [
            {
              code: 'template.invalid_json' as const,
              severity: 'error' as const,
              params: { path: safePath, line: 0, reason: hooks.writeProposalFailMessage },
              target: { kind: 'artifact' as const, id: safePath },
            },
          ],
        };
      }
      return actual.writeProposal(...args);
    },
  };
});

import {
  computeContentRevision,
  readPageDocuments,
  readProposal,
  writeAiPolicy,
  writeFrontMatter,
  writeProposal,
  writeTextAtomic,
} from '../../../packages/project-io/src/index.js';
import { AssetSchema, type PageV2 } from '../../../packages/core-schema/src/index.js';
import { createMcpServer } from '../../../packages/skill-cli/src/index.js';
import { applyProposal } from '../../../packages/skill-cli/src/proposal-engine.js';
import { upgradeDirToV2 } from '../../support/block-build-fixture.js';
import { deriveOriginals } from '../../visual/prepare-site.entry.js';
import { FIXED_NOW, REPO_ROOT, copyMinimalFixture, makeDeps, removeDir } from './helpers.js';

const STYLE_FAMILY_ROOTS = [
  join(REPO_ROOT, 'apps', 'site-runtime', 'style-families', 'soft-minimal'),
  join(REPO_ROOT, 'apps', 'site-runtime', 'style-families', 'swiss-editorial'),
];
const RUNTIME_VENDOR_ROOTS = [join(REPO_ROOT, 'apps', 'site-runtime', 'runtime-vendors')];

const createdDirs: string[] = [];

afterEach(async () => {
  hooks.renderVariantError = null;
  hooks.writeProposalFailMessage = null;
  hooks.writeProposalCallCount = 0;
  hooks.runPublishFailure = null;
  for (const dir of createdDirs.splice(0)) {
    await removeDir(dir);
  }
});

async function createV2Site(name: string): Promise<string> {
  const root = await copyMinimalFixture(name);
  createdDirs.push(root);
  await upgradeDirToV2(root);
  await deriveOriginals(root);
  return root;
}

async function callTool(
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
  if (res === null || 'error' in res) {
    throw new Error(`Unexpected JSON-RPC error: ${JSON.stringify(res)}`);
  }
  const payload = res.result as {
    readonly isError?: boolean;
    readonly content: readonly { readonly type: string; readonly text: string }[];
  };
  return {
    isError: payload.isError === true,
    data: JSON.parse(payload.content[0]?.text ?? '{}') as Record<string, unknown>,
  };
}

describe('AMP-03 & AMP-04: project block patch_params staging and proposal persistence resilience', () => {
  it('AMP-03: tiered 策略下 psb_compose_page_blocks(patch_params) 修改私有自定义板块必须暂存提案而非直写', async () => {
    const root = await createV2Site('amp03-project-block');
    await writeAiPolicy(root, 'tiered', () => FIXED_NOW);

    // 写入最小合规的站点私有板块 block.json 供校验
    const blockDir = join(root, 'blocks', 'custom-banner', '1.0.0');
    await mkdir(blockDir, { recursive: true });
    await writeFile(
      join(blockDir, 'block.json'),
      JSON.stringify(
        {
          manifestVersion: 1,
          renderContractVersion: 4,
          id: 'custom-banner',
          version: '1.0.0',
          category: 'text',
          name: { 'zh-CN': '自定义横幅', en: 'Custom Banner' },
          pageKinds: ['home', 'custom', 'gallery', 'about'],
          inputs: [
            { name: 'heading', type: 'text', required: false, role: 'content', localizable: true },
          ],
          fonts: [],
          variants: [
            {
              id: 'default',
              name: { 'zh-CN': '默认', en: 'Default' },
              files: {
                html: { path: 'index.html' },
                css: { path: 'style.css' },
              },
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
    await writeFile(
      join(blockDir, 'index.html'),
      '<section><h2>{{text.heading}}</h2></section>',
      'utf8',
    );
    await writeFile(join(blockDir, 'style.css'), 'section { color: var(--psb-ink); }', 'utf8');

    const pages = await readPageDocuments(root);
    const home = pages.find((p) => p.kind === 'v2');
    expect(home).toBeDefined();
    if (!home) return;

    const projectInstanceId = '01JD8Q2W3X4Y5Z6A7B8C9D0F99';
    const nextHome: PageV2 = {
      ...home.value,
      layout: {
        ...home.value.layout,
        blocks: [
          ...home.value.layout.blocks,
          {
            instanceId: projectInstanceId,
            source: 'project',
            blockId: 'custom-banner',
            blockVersion: '1.0.0',
            variantId: 'default',
            params: {},
            bindings: {},
          },
        ],
      },
    };
    const pagePath = join(root, 'content', 'pages', `${home.value.id}.md`);
    await writeTextAtomic(pagePath, writeFrontMatter(nextHome, home.body));
    const pageBefore = await readFile(pagePath, 'utf8');

    const { deps } = makeDeps(root, {
      productionStyleFamilyRoots: STYLE_FAMILY_ROOTS,
      runtimeVendorRoots: RUNTIME_VENDOR_ROOTS,
    });
    const server = createMcpServer({ root, quiet: true, deps });

    const dryRes = await callTool(server, 1, 'psb_compose_page_blocks', {
      operation: 'patch_params',
      pageId: home.value.id,
      instanceId: projectInstanceId,
      surface: { tone: 'alt' },
      dryRun: true,
      noCommit: true,
    });
    expect(dryRes.isError, JSON.stringify(dryRes.data)).toBe(false);
    expect(dryRes.data['intentSize']).toBe('large');
    expect(dryRes.data['wouldStage']).toBe(true);

    const applyRes = await callTool(server, 2, 'psb_compose_page_blocks', {
      operation: 'patch_params',
      pageId: home.value.id,
      instanceId: projectInstanceId,
      surface: { tone: 'alt' },
      noCommit: true,
    });
    expect(applyRes.isError, JSON.stringify(applyRes.data)).toBe(false);
    expect(applyRes.data['staged']).toBe(true);
    expect(await readFile(pagePath, 'utf8')).toBe(pageBefore);
  });

  it('AMP-04: 旋转派生图渲染失败会进入 warnings 而非被静默吞掉', async () => {
    const root = await createV2Site('amp04-rotate-warn');
    await writeAiPolicy(root, 'staging', () => FIXED_NOW);
    const assets = AssetSchema.array().parse(
      JSON.parse(await readFile(join(root, 'content', 'assets.json'), 'utf8')) as unknown,
    );
    const assetId = assets[0]!.id;

    const { deps } = makeDeps(root, {
      productionStyleFamilyRoots: STYLE_FAMILY_ROOTS,
      runtimeVendorRoots: RUNTIME_VENDOR_ROOTS,
    });
    const server = createMcpServer({ root, quiet: true, deps });

    const staged = await callTool(server, 1, 'psb_curate_media', {
      assetIds: [assetId],
      rotation: 90,
      noCommit: true,
    });
    expect(staged.isError, JSON.stringify(staged.data)).toBe(false);
    expect(staged.data['staged']).toBe(true);

    hooks.renderVariantError = new Error('sharp boom on rotate');
    const applied = await applyProposal(root, String(staged.data['proposalId']), undefined, deps, {
      noCommit: true,
    });
    expect(applied.ok, JSON.stringify(applied)).toBe(true);
    if (applied.ok) {
      expect(applied.value.warnings?.some((w) => w.includes('sharp boom on rotate'))).toBe(true);
    }
  });

  it('AMP-04: 发布失败时若 writeProposal 失败会记录 stderr 且不更新盘面 baseRevision；发布成功后状态落盘失败返回 ok + warning', async () => {
    const root = await createV2Site('amp04-publish-persist');
    await writeAiPolicy(root, 'tiered', () => FIXED_NOW);
    const stderrLines: string[] = [];
    const { deps } = makeDeps(root, {
      productionStyleFamilyRoots: STYLE_FAMILY_ROOTS,
      runtimeVendorRoots: RUNTIME_VENDOR_ROOTS,
      stderr: (text) => stderrLines.push(text),
    });
    const server = createMcpServer({ root, quiet: true, deps });

    // 1. 发布成功但状态落盘持续失败：必须保留 ok: true + publishResults + proposalStatusPersisted: false + warning
    const stagedOk = await callTool(server, 1, 'psb_build_or_publish', {
      mode: 'publish',
      noCommit: true,
    });
    expect(stagedOk.isError, JSON.stringify(stagedOk.data)).toBe(false);
    const propOkId = String(stagedOk.data['proposalId']);

    hooks.writeProposalFailMessage = 'disk full';
    hooks.writeProposalCallCount = 0;
    const appliedOk = await applyProposal(root, propOkId, undefined, deps, { noCommit: true });
    expect(appliedOk.ok, JSON.stringify(appliedOk)).toBe(true);
    if (appliedOk.ok) {
      expect(appliedOk.value.proposalStatusPersisted).toBe(false);
      expect(appliedOk.value.publishResults?.length).toBe(1);
      expect(
        appliedOk.value.warnings?.some((w) => w.includes('proposal-status-not-persisted')),
      ).toBe(true);
    }
    expect(hooks.writeProposalCallCount).toBeGreaterThanOrEqual(2);

    // 2. 发布失败且状态写盘失败：保留失败结果、记录 stderr，且盘面 baseRevision 不被覆盖
    hooks.writeProposalFailMessage = null;
    const revRes = await computeContentRevision(root, deps.now);
    expect(revRes.ok).toBe(true);
    if (!revRes.ok) return;
    const failProposalId = '01JD8Q2W3X4Y5Z6A7B8C9D0F88';
    const originalBaseRev = revRes.value.revision;
    const savedFailProp = await writeProposal(root, {
      version: 1,
      id: failProposalId,
      title: 'Invalid locale publish',
      status: 'pending',
      safetyTier: 'tiered',
      baseRevision: originalBaseRev,
      createdAt: FIXED_NOW.toISOString(),
      updatedAt: FIXED_NOW.toISOString(),
      items: [
        {
          id: 'it-bad-pub',
          title: 'Publish zh-CN',
          operation: 'publish-site',
          targetKind: 'project',
          targetId: 'site',
          risk: 'high',
          patch: { mode: 'publish', locales: ['zh-CN'] },
          selectedByDefault: true,
          status: 'pending',
        },
      ],
    });
    expect(savedFailProp.ok).toBe(true);

    hooks.runPublishFailure = {
      errorKind: 'precondition',
      precondition: { reason: 'invalid-state', path: 'dist' },
    };
    hooks.writeProposalFailMessage = 'readonly proposal';
    stderrLines.length = 0;
    const failedApply = await applyProposal(root, failProposalId, undefined, deps, {
      noCommit: true,
    });
    expect(failedApply.ok).toBe(false);
    expect(stderrLines.some((line) => line.includes('readonly proposal'))).toBe(true);

    hooks.runPublishFailure = null;
    hooks.writeProposalFailMessage = null;
    const afterProp = await readProposal(root, failProposalId);
    expect(afterProp.ok).toBe(true);
    if (afterProp.ok) {
      expect(afterProp.value?.baseRevision).toBe(originalBaseRev);
      expect(afterProp.value?.status).toBe('pending');
    }
  });
});
