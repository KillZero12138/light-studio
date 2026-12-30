/**
 * Wave 2 CLI / MCP 图片导入审计修复全量回归测试。
 *
 * 覆盖以下全部 14 项修复点：
 * V-01, V-02, V-07, V-16, V-17, V-18, V-19, V-21, V-22, P2-01, P2-02, P2-04, P2-05, P2-23。
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  AssetSchema,
  ProjectV2Schema,
  type Asset,
  type ProjectV2,
} from '../../../packages/core-schema/src/index.js';
import { sha256File, sha256Hex } from '../../../packages/media/src/index.js';
import {
  canonicalJson,
  moveAssetToTrash,
  readTrashManifest,
  writeAiPolicy,
  writeAssetsIndex,
  writeProjectV2,
  writeTextAtomic,
} from '../../../packages/project-io/src/index.js';
import {
  MAX_COMBINED_PATH_BUDGET,
  MAX_INTERNAL_RELATIVE_PATH_LENGTH,
  MAX_ROOT_PATH_LENGTH,
  parseInvocation,
} from '../../../packages/skill-cli/src/args.js';
import { loadBlockSource } from '../../../packages/skill-cli/src/block-source.js';
import {
  buildBlockCheckInput,
  buildCheckInput,
} from '../../../packages/skill-cli/src/check-input.js';
import { runChecks } from '../../../packages/skill-cli/src/check-run.js';
import {
  applyProposal,
  createMcpServer,
  loadAssetFiles,
  loadContentTolerant,
  main,
  readPendingHistory,
  resolveProjectAssetProtection,
  withWriteLock,
  writePendingHistory,
  type KernelDeps,
  type McpServerInstance,
} from '../../../packages/skill-cli/src/index.js';
import {
  verifyFormalFreshness,
  formalLocaleDirectories,
} from '../../../packages/skill-cli/src/export-artifact.js';
import { targetRootOf } from '../../../packages/skill-cli/src/mcp/tools/shared.js';
import { loadBlockContent } from '../../../packages/skill-cli/src/project.js';
import {
  syntheticFixture,
  buildFixture,
  S5_ASSET,
  S5_WORK,
} from '../../support/block-build-fixture.js';
import {
  FIXED_NOW,
  copyMinimalFixture,
  freshDir,
  makeDeps,
  removeDir,
  setupApprovedFamily,
  type TestStyleFamily,
} from './helpers.js';

interface SharpApi {
  (
    input:
      | Buffer
      | {
          create: {
            width: number;
            height: number;
            channels: 3 | 4;
            background: { r: number; g: number; b: number; alpha?: number };
          };
        },
  ): {
    composite(
      inputs: Array<{
        input: Buffer;
        top: number;
        left: number;
      }>,
    ): ReturnType<SharpApi>;
    withExif(exif: Record<string, Record<string, string>>): ReturnType<SharpApi>;
    jpeg(options?: { quality?: number }): {
      toBuffer(): Promise<Buffer>;
      toFile(path: string): Promise<unknown>;
    };
    png(): {
      toBuffer(): Promise<Buffer>;
      toFile(path: string): Promise<unknown>;
    };
    webp(): {
      toBuffer(): Promise<Buffer>;
      toFile(path: string): Promise<unknown>;
    };
  };
}

const MEDIA_PACKAGE_JSON = fileURLToPath(
  new URL('../../../packages/media/package.json', import.meta.url),
);
const sharp = createRequire(MEDIA_PACKAGE_JSON)('sharp') as SharpApi;
const SYNTHETIC_HEIC_PATH = fileURLToPath(
  new URL('../media/fixtures/synthetic-sample.heic', import.meta.url),
);

const createdDirs: string[] = [];
let ulidSeq = 0;

function nextUlid(): string {
  ulidSeq += 1;
  return `01JD8Q2W3X4Y5Z6A7B8C9AF${String(ulidSeq).padStart(3, '0')}`.slice(0, 26);
}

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
          : reject(new Error(`${error.message}: ${String(stderr)}`)),
    );
  });
}

async function createSolidJpeg(
  width: number,
  height: number,
  rgb: { r: number; g: number; b: number },
  exif?: Record<string, Record<string, string>>,
): Promise<Buffer> {
  const base = sharp({
    create: { width, height, channels: 3, background: rgb },
  });
  return (exif ? base.withExif(exif) : base).jpeg({ quality: 90 }).toBuffer();
}

async function createSplitColorPng(
  width: number,
  height: number,
  topRgb: { r: number; g: number; b: number },
  bottomRgb: { r: number; g: number; b: number },
): Promise<Buffer> {
  const half = Math.floor(height / 2);
  const bottomStrip = await sharp({
    create: { width, height: height - half, channels: 3, background: bottomRgb },
  })
    .png()
    .toBuffer();
  return sharp({
    create: { width, height, channels: 3, background: topRgb },
  })
    .composite([{ input: bottomStrip, top: half, left: 0 }])
    .png()
    .toBuffer();
}

async function callMcpToolJson(
  server: McpServerInstance,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const res = await server.handleRequest({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const rawResult = res !== null && 'result' in res ? res.result : undefined;
  const result = rawResult as
    | {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        content?: Array<{ type: string; text?: string }>;
      }
    | undefined;
  const text = result?.content?.find((item) => item.type === 'text')?.text ?? '{}';
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = { text };
  }
  return {
    isError: result?.isError === true,
    data: result?.structuredContent ?? parsed,
  };
}

async function runCli(
  argv: readonly string[],
  root: string,
  overrides: Partial<KernelDeps> = {},
): Promise<{ code: number; envelope: Record<string, unknown>; stderr: string }> {
  const { deps, out, err } = makeDeps(root, { newId: nextUlid, ...overrides });
  const code = await main([...argv], deps);
  return {
    code,
    envelope: JSON.parse(out.join('')) as Record<string, unknown>,
    stderr: err.join(''),
  };
}

function graphemeLength(value: string): number {
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let count = 0;
  for (const _item of seg.segment(value)) {
    count += 1;
  }
  return count;
}

afterEach(async () => {
  for (const dir of createdDirs.splice(0)) {
    await removeDir(dir);
  }
});

describe('Wave 2 CLI / MCP 图片导入审计修复回归（14 项全覆盖）', () => {
  let approvedFamily: TestStyleFamily;

  beforeAll(async () => {
    approvedFamily = await setupApprovedFamily();
  });

  afterAll(async () => {
    await approvedFamily.cleanup();
  });

  // =========================================================================
  // V-01 [P0]: CHK-06 assetFileFacts 路径安全防越界与防符号链接逃逸
  // =========================================================================
  it('V-01: CHK-06 拒绝 originalPath 路径穿越、绝对路径与符号链接，绝不哈希宿主机文件或泄露 actual SHA-256', async () => {
    const outerDir = await freshDir('v01-outer');
    const root = await copyMinimalFixture('v01-proj');
    createdDirs.push(outerDir, root);

    const secretPath = join(outerDir, 'host-secret.txt');
    await writeFile(secretPath, 'TOP_SECRET_HOST_CONTENT_DO_NOT_HASH', 'utf8');
    const secretSha = await sha256File(secretPath);

    const loaded = await loadContentTolerant(root);
    const baseAsset = loaded.value.assets[0]!;

    // 1. 相对路径穿越 & 绝对路径
    const traversalAsset: Asset = {
      ...baseAsset,
      id: nextUlid(),
      sha256: '0'.repeat(64),
      originalPath: '../../host-secret.txt',
    };
    const absoluteAsset: Asset = {
      ...baseAsset,
      id: nextUlid(),
      sha256: '1'.repeat(64),
      originalPath: secretPath.replaceAll('\\', '/'),
    };

    const assetsToTest: Asset[] = [traversalAsset, absoluteAsset];

    // 2. 符号链接原片（若当前 Windows 权限允许创建符号链接则一并验证）
    const symlinkName = `${'2'.repeat(64)}.jpg`;
    const symlinkTarget = join(root, 'assets', 'originals', symlinkName);
    let symlinkCreated = false;
    try {
      await symlink(secretPath, symlinkTarget, 'file');
      symlinkCreated = true;
      assetsToTest.push({
        ...baseAsset,
        id: nextUlid(),
        sha256: '2'.repeat(64),
        originalPath: `assets/originals/${symlinkName}`,
      });
    } catch {
      // Windows 未启用开发者模式时创建符号链接可能返回 EPERM，跳过该子项但保留穿越与绝对路径断言。
    }

    const projectRaw = JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as never;
    const checkInput = await buildCheckInput(
      {
        root,
        project: projectRaw,
        works: loaded.value.works,
        pages: loaded.value.pages,
        assets: assetsToTest,
        collections: loaded.value.collections,
        sourceFiles: loaded.value.sourceFiles,
        assetFiles: {},
      },
      { root, templates: { missing: [] }, assetFullHash: true },
    );

    for (const fact of checkInput.assets) {
      expect(fact.file?.exists).toBe(false);
      expect(fact.file?.sha256).toBeUndefined();
    }

    const run = runChecks(checkInput, {
      levels: ['relation'],
      only: ['CHK-06'],
      inputs: [],
      externalInputs: [],
      checkedAt: FIXED_NOW.toISOString(),
      sha256Hex,
    });
    expect(run.exitCode).toBe(1);
    const codes = run.diagnostics.map((d) => d.code);
    expect(codes).not.toContain('media.sha256_mismatch');
    expect(codes.filter((c) => c === 'media.missing_original')).toHaveLength(
      symlinkCreated ? 3 : 2,
    );
    expect(JSON.stringify(run.diagnostics)).not.toContain(secretSha);

    // 同步验证 v2 `buildBlockCheckInput` 对越界 originalPath 同样拒绝读取与哈希
    const v2Root = await syntheticFixture('v01-v2-block');
    createdDirs.push(v2Root);
    const v2Loaded = await loadBlockSource(v2Root, { toolVersion: '0.0.0-test' });
    expect(v2Loaded.ok).toBe(true);
    if (v2Loaded.ok) {
      const poisonedSnapshot = {
        ...v2Loaded.snapshot,
        assets: [traversalAsset, absoluteAsset],
      };
      const v2CheckInput = await buildBlockCheckInput(
        poisonedSnapshot,
        { locale: 'zh-CN', locales: ['zh-CN'], purpose: 'production', sha256Hex },
        { root: v2Root, fullHash: true },
      );
      for (const fact of v2CheckInput.assets) {
        expect(fact.file?.exists).toBe(false);
        expect(fact.file?.sha256).toBeUndefined();
      }
    }
  });

  // =========================================================================
  // V-02 + V-17: init --assets 与 MCP 标题 ≤20 字素截断、原子拷贝、真 EXIF、全档位派生图
  // =========================================================================
  it('V-02 + V-17: psb init --assets 截断长文件名标题、剥离 GPS 提取 EXIF、生成全档 WebP+AVIF 并可直接 check/build/verify', async () => {
    const projectDir = await freshDir('v17-init-proj');
    const srcDir = await freshDir('v17-init-src');
    createdDirs.push(projectDir, srcDir);
    await mkdir(srcDir, { recursive: true });

    const longName = 'PXL_20260815_123456789_PORTRAIT_Tokyo_Shibuya_HDR.jpg';
    const photoBuf = await createSolidJpeg(
      1200,
      800,
      { r: 60, g: 110, b: 170 },
      {
        IFD0: { Make: 'FUJIFILM', Model: 'X-T5' },
        IFD2: { LensModel: 'XF35mmF1.4 R', ISOSpeedRatings: '400' },
        IFD3: {
          GPSLatitudeRef: 'N',
          GPSLatitude: '35/1 40/1 0/1',
          GPSLongitudeRef: 'E',
          GPSLongitude: '139/1 45/1 0/1',
        },
      },
    );
    await writeFile(join(srcDir, longName), photoBuf);
    const expectedSha = createHash('sha256').update(photoBuf).digest('hex');

    const emojiLongName = '📸东京涉谷夜景街头摄影作品集精选第一卷完整版2026年夏.jpg';
    const photo2Buf = await createSolidJpeg(600, 400, { r: 190, g: 90, b: 60 });
    await writeFile(join(srcDir, emojiLongName), photo2Buf);

    const initRes = await runCli(
      ['init', '--root', projectDir, '--assets', srcDir, '--no-commit'],
      projectDir,
      { productionStyleFamilyRoots: [approvedFamily.root] },
    );
    expect(initRes.code, initRes.stderr).toBe(0);

    const storedAssets = AssetSchema.array().parse(
      JSON.parse(await readFile(join(projectDir, 'content', 'assets.json'), 'utf8')) as unknown,
    );
    expect(storedAssets).toHaveLength(2);
    for (const asset of storedAssets) {
      expect(graphemeLength(asset.title)).toBeLessThanOrEqual(20);
      expect(asset.ambientColors).toBeDefined();
    }

    const first = storedAssets.find((a) => a.sha256 === expectedSha)!;
    expect(first.exif?.readOk).toBe(true);
    expect(first.exif?.camera).toContain('X-T5');
    expect(first.exif?.location).toBeNull();
    expect(first.params.length).toBeGreaterThan(0);

    // V-17: 生成了完整多档 WebP + AVIF 派生图（1200px → 480 / 960 / 1200 双格式）
    const variantNames = (await readdir(join(projectDir, 'assets', 'public', expectedSha))).sort();
    for (const expectedFile of [
      '480.avif',
      '480.webp',
      '960.avif',
      '960.webp',
      '1200.avif',
      '1200.webp',
    ]) {
      expect(variantNames).toContain(expectedFile);
    }

    // 建合集 + 单图作品 → psb check（CHK-04 零报错）→ psb build → psb verify 全链路通过
    const colRes = await runCli(
      ['content', 'collection', 'create', '--root', projectDir, '--no-commit'],
      projectDir,
    );
    expect(colRes.code).toBe(0);
    const colId = String((colRes.envelope['value'] as Record<string, unknown>)['id']);

    const workRes = await runCli(
      [
        'content',
        'work',
        'create',
        '--root',
        projectDir,
        '--collection',
        colId,
        '--assets',
        first.id,
        '--no-commit',
      ],
      projectDir,
    );
    expect(workRes.code).toBe(0);

    const checkRes = await runCli(['check', '--root', projectDir], projectDir, {
      productionStyleFamilyRoots: [approvedFamily.root],
    });
    expect(checkRes.code, JSON.stringify(checkRes.envelope)).toBe(0);

    const buildRes = await runCli(['build', '--root', projectDir, '--no-commit'], projectDir, {
      productionStyleFamilyRoots: [approvedFamily.root],
    });
    expect(buildRes.code, JSON.stringify(buildRes.envelope)).toBe(0);

    const verifyRes = await runCli(['verify', '--root', projectDir], projectDir, {
      productionStyleFamilyRoots: [approvedFamily.root],
    });
    expect(verifyRes.code, JSON.stringify(verifyRes.envelope)).toBe(0);
  });

  // =========================================================================
  // V-07 + P2-23: runBlockBuild 锁内执行保护重绘、保护失败必阻断构建、拒绝非法 Logo 格式
  // =========================================================================
  it('V-07 + P2-23: 持他人锁时 psb build 不碰 assets/public；非法 Logo 格式明确报错并阻断构建', async () => {
    const root = await syntheticFixture('v07-p223');
    createdDirs.push(root);

    // 准备合法光栅原片，确保保护重绘真跑起来
    const assets = AssetSchema.array().parse(
      JSON.parse(await readFile(join(root, 'content', 'assets.json'), 'utf8')) as unknown,
    );
    const photoBuf = await createSolidJpeg(400, 300, { r: 90, g: 120, b: 150 });
    const photoSha = createHash('sha256').update(photoBuf).digest('hex');
    const photoRel = `assets/originals/${photoSha}.jpg`;
    await writeFile(join(root, ...photoRel.split('/')), photoBuf);
    const nextAssets = assets.map((a) =>
      a.id === S5_ASSET
        ? {
            ...a,
            sha256: photoSha,
            bytes: photoBuf.byteLength,
            width: 400,
            height: 300,
            originalPath: photoRel,
          }
        : a,
    );
    await writeAssetsIndex(root, nextAssets);

    const project = ProjectV2Schema.parse(
      JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as unknown,
    );

    // P2-23: SVG / HEIC / RAW Logo 一律在 resolveProjectAssetProtection 中显式抛错（不静默剥离水印）
    await writeFile(
      join(root, 'logo.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      'utf8',
    );
    await copyFile(SYNTHETIC_HEIC_PATH, join(root, 'logo.heic'));

    const svgProject: ProjectV2 = {
      ...project,
      settings: {
        ...project.settings,
        mediaProtection: {
          watermark: {
            enabled: true,
            mode: 'logo',
            text: '',
            logoPath: 'logo.svg',
            position: 'bottom-right',
            opacity: 0.5,
            scale: 0.2,
            margin: 0.05,
          },
        },
      },
    };
    await expect(
      resolveProjectAssetProtection(root, svgProject, nextAssets[0]!, nextAssets, []),
    ).rejects.toThrow(/不支持的水印 Logo 格式/u);

    const heicProject: ProjectV2 = {
      ...project,
      settings: {
        ...project.settings,
        mediaProtection: {
          watermark: {
            enabled: true,
            mode: 'logo',
            text: '',
            logoPath: 'logo.heic',
            position: 'bottom-right',
            opacity: 0.5,
            scale: 0.2,
            margin: 0.05,
          },
        },
      },
    };
    await expect(
      resolveProjectAssetProtection(root, heicProject, nextAssets[0]!, nextAssets, []),
    ).rejects.toThrow(/不支持的水印 Logo 格式/u);

    // 写入他人的 .lock：V-07 验证 runBlockBuild 在锁外绝不修改或创建 assets/public/<sha>/.psb-digest
    const publicDir = join(root, 'assets', 'public', photoSha);
    await mkdir(publicDir, { recursive: true });
    await writeFile(join(publicDir, '400.webp'), Buffer.from('sentinel-before-lock'));
    const textWmProject: ProjectV2 = {
      ...project,
      settings: {
        ...project.settings,
        mediaProtection: {
          watermark: {
            enabled: true,
            mode: 'text',
            text: '© Locked Test',
            position: 'bottom-right',
            opacity: 0.5,
            scale: 0.2,
            margin: 0.05,
          },
        },
      },
    };
    await writeProjectV2(root, textWmProject);
    await writeTextAtomic(
      join(root, '.lock'),
      JSON.stringify({
        pid: process.pid + 99999,
        host: 'other-host',
        startedAt: FIXED_NOW.toISOString(),
        appVersion: '0.0.0-test',
        mode: 'process',
      }),
    );

    const lockedBuild = await runCli(['build', '--root', root, '--no-commit'], root);
    expect(lockedBuild.code).toBe(3);
    expect(lockedBuild.envelope['errorKind']).toBe('locked');
    expect(existsSync(join(publicDir, '.psb-digest'))).toBe(false);
    expect((await readFile(join(publicDir, '400.webp'))).toString('utf8')).toBe(
      'sentinel-before-lock',
    );
    await rm(join(root, '.lock'), { force: true });

    // V-07: 非法 Logo 触发 protectionRun.failed > 0 → runBlockBuild 必须返回 env 错误且不写出 dist/
    await writeProjectV2(root, svgProject);
    const failedBuild = await runCli(['build', '--root', root, '--no-commit'], root);
    expect(failedBuild.code).toBe(4);
    expect(failedBuild.envelope['errorKind']).toBe('env');
    expect(JSON.stringify(failedBuild.envelope)).toContain('派生图保护/旋转重绘失败');
    expect(existsSync(join(root, 'dist', 'zh-CN', 'index.html'))).toBe(false);
  });

  // =========================================================================
  // V-16 + P2-05: 跳过全量原片字节哈希（ADR-0002）、共享 sha256 资产 1-to-many、单图唯一性拦截
  // =========================================================================
  it('V-16 + P2-05: loadBlockContent 零读资产、loadBlockSource 复用已登记 sha256、loadAssetFiles 支持共享 sha256、拒绝重复单图作品', async () => {
    const root = await syntheticFixture('v16-p205');
    createdDirs.push(root);

    const assets = AssetSchema.array().parse(
      JSON.parse(await readFile(join(root, 'content', 'assets.json'), 'utf8')) as unknown,
    );
    const first = assets[0]!;
    const secondId = nextUlid();
    // 构造共享同一 sha256 的第二条素材记录
    const sharedAssets: Asset[] = [...assets, { ...first, id: secondId, title: '共享副本' }];
    await writeAssetsIndex(root, sharedAssets);

    // P2-05: loadAssetFiles 对共享 sha256 的两条素材都必须返回完整派生档位
    const assetFiles = await loadAssetFiles(root, sharedAssets);
    expect((assetFiles[first.id] ?? []).length).toBeGreaterThan(0);
    expect((assetFiles[secondId] ?? []).length).toBe((assetFiles[first.id] ?? []).length);

    // V-16: includeAssetBytes: false 零扫描 assets/originals 与 assets/public
    const light = await loadContentTolerant(root, { skipPages: true, includeAssetBytes: false });
    expect(light.value.sourceFiles.some((f) => f.scope === 'assets')).toBe(false);

    // V-16 (ADR-0002): 保持原片字节长度等于 asset.bytes 但内容故意改写，验证 loadBlockSource
    // 走 stat(size) + asset.sha256 快路径，不逐字节重读全部原片；而 size 变化时回退流式重算。
    const origAbs = join(root, ...first.originalPath.split('/'));
    const origBytes = await readFile(origAbs);
    const sameSizeDifferentContent = Buffer.alloc(origBytes.byteLength, 0x42);
    await writeFile(origAbs, sameSizeDifferentContent);

    const fastLoaded = await loadBlockSource(root, { toolVersion: '0.0.0-test' });
    expect(fastLoaded.ok).toBe(true);
    if (fastLoaded.ok) {
      const origEntry = fastLoaded.sourceFiles.find((f) => f.path === first.originalPath);
      expect(origEntry?.sha256).toBe(first.sha256);
    }

    // 改变字节长度后，应自动重算实际 SHA-256
    const differentSizeBuf = Buffer.concat([origBytes, Buffer.from('extra-byte')]);
    await writeFile(origAbs, differentSizeBuf);
    const resizedLoaded = await loadBlockSource(root, { toolVersion: '0.0.0-test' });
    expect(resizedLoaded.ok).toBe(true);
    if (resizedLoaded.ok) {
      const origEntry = resizedLoaded.sourceFiles.find((f) => f.path === first.originalPath);
      expect(origEntry?.sha256).toBe(sha256Hex(new Uint8Array(differentSizeBuf)));
    }
    // 恢复原片字节
    await writeFile(origAbs, origBytes);

    // loadBlockContent 快速读回（零读资产）
    const blockContent = await loadBlockContent(root, { includePages: false });
    expect(blockContent.ok).toBe(true);

    // P2-05: CLI content work create 拒绝为已归属单图作品的 S5_ASSET 再建第二个单图作品
    const colRes = await runCli(
      ['content', 'collection', 'create', '--root', root, '--no-commit'],
      root,
    );
    expect(colRes.code).toBe(0);
    const colId = String((colRes.envelope['value'] as Record<string, unknown>)['id']);

    const dupCli = await runCli(
      [
        'content',
        'work',
        'create',
        '--root',
        root,
        '--collection',
        colId,
        '--assets',
        S5_ASSET,
        '--no-commit',
      ],
      root,
    );
    expect(dupCli.code).toBe(1);
    expect(dupCli.envelope['errorKind']).toBe('diagnostics');
    expect(JSON.stringify(dupCli.envelope)).toContain('work.single_asset_conflict');

    // P2-05: MCP psb_create_work（直写 & dryRun）与 psb_upsert_works_and_collections 均拒绝重复单图作品
    await writeAiPolicy(root, 'auto', () => FIXED_NOW);
    const demoFamilyRoot = join(root, 'templates', 'style-families', 'demo-family', '1.0.0');
    const { deps } = makeDeps(root, {
      newId: nextUlid,
      productionStyleFamilyRoots: [demoFamilyRoot],
    });
    const server = createMcpServer({ root, quiet: true, deps });

    const dupMcpDirect = await callMcpToolJson(server, 1, 'psb_create_work', {
      assetIds: [S5_ASSET],
      title: '重复单图',
      noCommit: true,
    });
    expect(dupMcpDirect.isError).toBe(true);
    expect(JSON.stringify(dupMcpDirect.data)).toContain('single-asset-conflict');

    const dupMcpDryRun = await callMcpToolJson(server, 2, 'psb_create_work', {
      assetIds: [S5_ASSET],
      title: '重复单图',
      dryRun: true,
    });
    expect(dupMcpDryRun.isError).toBe(true);
    expect(JSON.stringify(dupMcpDryRun.data)).toContain('single-asset-conflict');

    const dupMcpUpsert = await callMcpToolJson(server, 3, 'psb_upsert_works_and_collections', {
      works: [{ assetIds: [S5_ASSET], title: '批量重复单图' }],
      noCommit: true,
    });
    expect(dupMcpUpsert.isError).toBe(true);
    expect(JSON.stringify(dupMcpUpsert.data)).toContain('single-asset-conflict');
  });

  // =========================================================================
  // V-18 + P2-01 + V-02 (MCP): 全档位派生图、不吞渲染错、480px 升级、去重先于 tiered、回滚、回收站对账、暂存保留 ensurePublicVariants
  // =========================================================================
  it('V-18 + P2-01 + V-02: MCP 导入全档位 WebP+AVIF、截断标题、渲染失败回滚、480px 升级、去重先于 tiered、回滚提交失败与对账回收站', async () => {
    const root = await syntheticFixture('v18-p201');
    const srcDir = await freshDir('v18-p201-src');
    createdDirs.push(root, srcDir);
    await mkdir(srcDir, { recursive: true });
    await git(['init', '--quiet'], root);
    await git(['add', '-A'], root);
    await git(['commit', '--quiet', '-m', 'baseline'], root);

    await writeAiPolicy(root, 'auto', () => FIXED_NOW);
    const demoFamilyRoot = join(root, 'templates', 'style-families', 'demo-family', '1.0.0');
    const { deps } = makeDeps(root, {
      newId: nextUlid,
      productionStyleFamilyRoots: [demoFamilyRoot],
    });
    const server = createMcpServer({ root, quiet: true, deps });

    // 1. V-02 + V-18: 长文件名 1200x800 导入 → 标题 ≤20 字素 + 完整 WebP/AVIF 多档
    const longFile = 'IMG_20260815_123456_LONG_FILENAME_LIGHTROOM_EXPORT.jpg';
    const img1 = await createSolidJpeg(1200, 800, { r: 40, g: 80, b: 140 });
    const sha1 = createHash('sha256').update(img1).digest('hex');
    await writeFile(join(srcDir, longFile), img1);

    const imp1 = await callMcpToolJson(server, 1, 'psb_import_and_rescan', {
      directory: srcDir,
      noCommit: true,
    });
    expect(imp1.isError, JSON.stringify(imp1.data)).toBe(false);
    expect((imp1.data['imported'] as unknown[]).length).toBe(1);

    const assetsAfter1 = AssetSchema.array().parse(
      JSON.parse(await readFile(join(root, 'content', 'assets.json'), 'utf8')) as unknown,
    );
    const imported1 = assetsAfter1.find((a) => a.sha256 === sha1)!;
    expect(graphemeLength(imported1.title)).toBeLessThanOrEqual(20);

    const publicDir1 = join(root, 'assets', 'public', sha1);
    const variants1 = (await readdir(publicDir1)).sort();
    for (const file of ['480.avif', '480.webp', '960.avif', '960.webp', '1200.avif', '1200.webp']) {
      expect(variants1).toContain(file);
    }

    // 2. V-18: 旧 480px-only 资产在 ensurePublicVariants: true 时被完整升级
    for (const file of variants1) {
      if (file !== '480.webp') {
        await rm(join(publicDir1, file), { force: true });
      }
    }
    expect(await readdir(publicDir1)).toEqual(['480.webp']);
    const upgradeRes = await callMcpToolJson(server, 2, 'psb_import_and_rescan', {
      ensurePublicVariants: true,
    });
    expect(upgradeRes.isError, JSON.stringify(upgradeRes.data)).toBe(false);
    const pv = upgradeRes.data['publicVariants'] as { generated: number; failed: number };
    expect(pv.generated).toBeGreaterThanOrEqual(1);
    expect(pv.failed).toBe(0);
    expect((await readdir(publicDir1)).sort()).toEqual(variants1);

    // 3. P2-01: 去重先于 tiered 数量判定（4 张已导入 + 1 张新图 = 仅计 1 张新增，tiered 放行）
    const extra3 = [
      { name: 'a2.jpg', rgb: { r: 100, g: 50, b: 60 } },
      { name: 'a3.jpg', rgb: { r: 60, g: 130, b: 60 } },
      { name: 'a4.jpg', rgb: { r: 60, g: 60, b: 160 } },
    ];
    for (const item of extra3) {
      await writeFile(join(srcDir, item.name), await createSolidJpeg(640, 480, item.rgb));
    }
    const seed3 = await callMcpToolJson(server, 3, 'psb_import_and_rescan', {
      directory: srcDir,
      noCommit: true,
    });
    expect(seed3.isError, JSON.stringify(seed3.data)).toBe(false);

    await writeAiPolicy(root, 'tiered', () => FIXED_NOW);
    const img5 = await createSolidJpeg(640, 480, { r: 200, g: 180, b: 40 });
    const sha5 = createHash('sha256').update(img5).digest('hex');
    await writeFile(join(srcDir, 'a5-new.jpg'), img5);

    const tieredDedup = await callMcpToolJson(server, 4, 'psb_import_and_rescan', {
      directory: srcDir,
      noCommit: true,
    });
    expect(tieredDedup.isError, JSON.stringify(tieredDedup.data)).toBe(false);
    expect(
      (tieredDedup.data['imported'] as Array<{ sha256: string }>).map((i) => i.sha256),
    ).toEqual([sha5]);
    expect(
      (tieredDedup.data['skipped'] as Array<{ reason: string }>).filter(
        (s) => s.reason === 'duplicate',
      ),
    ).toHaveLength(4);

    // 4. P2-01: 去重校验既有原片完整性（原片丢失时不静默报 duplicate）
    const img5OrigPath = join(root, 'assets', 'originals', `${sha5}.jpg`);
    await rm(img5OrigPath, { force: true });
    const missingOrigDedup = await callMcpToolJson(server, 5, 'psb_import_and_rescan', {
      directory: srcDir,
      files: ['a5-new.jpg'],
      noCommit: true,
    });
    expect(missingOrigDedup.isError).toBe(false);
    expect(missingOrigDedup.data['skipped']).toEqual([
      expect.objectContaining({ reason: 'existing-original-missing' }),
    ]);
    // 还原原片供后续步骤使用
    await writeFile(img5OrigPath, img5);

    // 5. P2-01: 移入回收站后再重导同一照片，自动对账清理回收站僵尸条目
    const currentAssets = AssetSchema.array().parse(
      JSON.parse(await readFile(join(root, 'content', 'assets.json'), 'utf8')) as unknown,
    );
    const asset5 = currentAssets.find((a) => a.sha256 === sha5)!;
    const trashed = await moveAssetToTrash(root, asset5.id, { deletedAt: FIXED_NOW.toISOString() });
    expect(trashed.ok).toBe(true);
    const trashBefore = (await readTrashManifest(root)) ?? [];
    expect(trashBefore.some((e) => e.kind === 'asset' && e.id === asset5.id)).toBe(true);

    const reimported = await callMcpToolJson(server, 6, 'psb_import_and_rescan', {
      directory: srcDir,
      files: ['a5-new.jpg'],
      noCommit: true,
    });
    expect(reimported.isError, JSON.stringify(reimported.data)).toBe(false);
    expect((reimported.data['imported'] as unknown[]).length).toBe(1);
    const trashAfter = (await readTrashManifest(root)) ?? [];
    expect(trashAfter.some((e) => e.kind === 'asset' && e.id === asset5.id)).toBe(false);

    // 6. P2-01: commitChanges 失败（.git/index.lock 占用）时完整回滚原片、派生目录与 content/assets.json
    const rollbackSrc = await freshDir('v18-rollback-src');
    createdDirs.push(rollbackSrc);
    await mkdir(rollbackSrc, { recursive: true });
    const rollbackImg = await createSolidJpeg(500, 400, { r: 15, g: 210, b: 190 });
    const rollbackSha = createHash('sha256').update(rollbackImg).digest('hex');
    await writeFile(join(rollbackSrc, 'rollback.jpg'), rollbackImg);

    const assetsBeforeRollback = await readFile(join(root, 'content', 'assets.json'), 'utf8');
    const gitIndexLock = join(root, '.git', 'index.lock');
    await writeFile(gitIndexLock, 'locked', 'utf8');
    try {
      const failedCommit = await callMcpToolJson(server, 7, 'psb_import_and_rescan', {
        directory: rollbackSrc,
        noCommit: false,
      });
      expect(failedCommit.isError).toBe(true);
    } finally {
      await rm(gitIndexLock, { force: true });
    }
    expect(await readFile(join(root, 'content', 'assets.json'), 'utf8')).toBe(assetsBeforeRollback);
    expect(existsSync(join(root, 'assets', 'originals', `${rollbackSha}.jpg`))).toBe(false);
    expect(existsSync(join(root, 'assets', 'public', rollbackSha))).toBe(false);

    // 7. V-18: 渲染失败（例如非法 Logo）时不静默吞错且回滚孤儿原片
    const badLogoSrc = await freshDir('v18-bad-logo-src');
    createdDirs.push(badLogoSrc);
    await mkdir(badLogoSrc, { recursive: true });
    const badLogoImg = await createSolidJpeg(500, 400, { r: 220, g: 30, b: 140 });
    const badLogoSha = createHash('sha256').update(badLogoImg).digest('hex');
    await writeFile(join(badLogoSrc, 'fail-render.jpg'), badLogoImg);

    const projBeforeBadLogo = await readFile(join(root, 'project.json'), 'utf8');
    const parsedProj = ProjectV2Schema.parse(JSON.parse(projBeforeBadLogo) as unknown);
    await writeFile(join(root, 'broken.svg'), '<svg></svg>', 'utf8');
    await writeProjectV2(root, {
      ...parsedProj,
      settings: {
        ...parsedProj.settings,
        mediaProtection: {
          watermark: {
            enabled: true,
            mode: 'logo',
            text: '',
            logoPath: 'broken.svg',
            position: 'bottom-right',
            opacity: 0.5,
            scale: 0.2,
            margin: 0.05,
          },
        },
      },
    });
    const renderFailRes = await callMcpToolJson(server, 8, 'psb_import_and_rescan', {
      directory: badLogoSrc,
      noCommit: true,
    });
    expect(renderFailRes.isError).toBe(true);
    expect(existsSync(join(root, 'assets', 'originals', `${badLogoSha}.jpg`))).toBe(false);
    expect(existsSync(join(root, 'assets', 'public', badLogoSha))).toBe(false);
    await writeTextAtomic(join(root, 'project.json'), projBeforeBadLogo);

    // 8. P2-01: staging 下 rescanExif + ensurePublicVariants: true 暂存提案且不丢弃派生图补齐
    await writeAiPolicy(root, 'staging', () => FIXED_NOW);
    const clearedAssets = AssetSchema.array()
      .parse(JSON.parse(await readFile(join(root, 'content', 'assets.json'), 'utf8')) as unknown)
      .map((a) => (a.sha256 === sha1 ? { ...a, exif: null } : a));
    await writeAssetsIndex(root, clearedAssets);
    await rm(publicDir1, { recursive: true, force: true });

    const stagedBoth = await callMcpToolJson(server, 9, 'psb_import_and_rescan', {
      rescanExif: true,
      ensurePublicVariants: true,
    });
    expect(stagedBoth.isError, JSON.stringify(stagedBoth.data)).toBe(false);
    expect(stagedBoth.data['staged']).toBe(true);
    expect(stagedBoth.data['publicVariants']).toMatchObject({ failed: 0 });
    expect((stagedBoth.data['publicVariants'] as { generated: number }).generated).toBeGreaterThan(
      0,
    );
    expect(existsSync(join(publicDir1, '480.webp'))).toBe(true);
    expect(existsSync(join(publicDir1, '1200.avif'))).toBe(true);
  });

  // =========================================================================
  // V-19: 共享 session 锁并发写严格串行化（withSessionWriteMutex）
  // =========================================================================
  it('V-19: 复用同一 mode=session 锁时并行 withWriteLock 严格串行化，不发生并发交错且保持 .lock 原样', async () => {
    const root = await copyMinimalFixture('v19-session-mutex');
    createdDirs.push(root);
    await git(['init', '--quiet'], root);
    await git(['add', '-A'], root);
    await git(['commit', '--quiet', '-m', 'baseline'], root);

    const beginRes = await runCli(['session', 'begin', '--root', root], root);
    expect(beginRes.code).toBe(0);
    const sessionId = String((beginRes.envelope['value'] as Record<string, unknown>)['sessionId']);
    const lockBefore = await readFile(join(root, '.lock'), 'utf8');

    let inFlight = 0;
    let maxConcurrency = 0;
    const events: string[] = [];

    const runSlot = (label: string, holdMs: number) =>
      withWriteLock(root, { appVersion: '0.0.0-test', sessionId }, { waitSeconds: 5 }, async () => {
        inFlight += 1;
        maxConcurrency = Math.max(maxConcurrency, inFlight);
        events.push(`enter:${label}`);
        await new Promise((resolvePromise) => setTimeout(resolvePromise, holdMs));
        events.push(`exit:${label}`);
        inFlight -= 1;
        return label;
      });

    const [r1, r2, r3] = await Promise.all([runSlot('a', 60), runSlot('b', 60), runSlot('c', 60)]);
    expect(r1).toEqual({ ok: true, value: 'a' });
    expect(r2).toEqual({ ok: true, value: 'b' });
    expect(r3).toEqual({ ok: true, value: 'c' });
    expect(maxConcurrency).toBe(1);
    expect(events).toHaveLength(6);
    expect(await readFile(join(root, '.lock'), 'utf8')).toBe(lockBefore);
    expect(existsSync(join(root, '.txn', 'session-write.lock'))).toBe(false);
  });

  // =========================================================================
  // V-21: recordInputs 与 content delete/hide/restore 在写盘前强制走 pendingHistoryGate
  // =========================================================================
  it('V-21: 待对齐冲突态下 psb build 与 content delete/hide/restore 全部在改盘前阻断并保持现场零变化', async () => {
    const root = await syntheticFixture('v21-pending-gate');
    createdDirs.push(root);
    await writeFile(
      join(root, 'content', 'collections.json'),
      canonicalJson([
        { id: '01JD8Q2W3X4Y5Z6A7B8C9DCR01', parentId: null, name: '根合集', order: 0, workIds: [] },
      ]),
    );
    await git(['init', '--quiet'], root);
    await git(['add', '-A'], root);
    await git(['commit', '--quiet', '-m', 'baseline'], root);

    const headSha = (await git(['rev-parse', 'HEAD'], root)).trim();
    // 构造冲突态待对齐标记：工作区暂存了与标记不一致的 content/assets.json
    const assetsPath = join(root, 'content', 'assets.json');
    const origAssetsText = await readFile(assetsPath, 'utf8');
    await writeFile(assetsPath, `${origAssetsText.trimEnd()}\n `, 'utf8');
    await git(['add', '--', 'content/assets.json'], root);
    await writePendingHistory(root, {
      commitId: headSha,
      path: 'content/assets.json',
      indexBefore: null,
    });

    const workPath = join(root, 'content', 'works', `${S5_WORK}.md`);
    const workBefore = await readFile(workPath, 'utf8');
    const collectionsBefore = await readFile(join(root, 'content', 'collections.json'), 'utf8');
    const commitsBefore = Number.parseInt(
      (await git(['rev-list', '--count', 'HEAD'], root)).trim(),
      10,
    );

    // 1. content hide work：必须退出 2，作品文件原字节不动
    const hideRes = await runCli(
      ['content', 'hide', '--root', root, '--type', 'work', '--id', S5_WORK],
      root,
    );
    expect(hideRes.code).toBe(2);
    expect(hideRes.envelope['errorKind']).toBe('precondition');
    expect(await readFile(workPath, 'utf8')).toBe(workBefore);

    // 2. content restore work：必须退出 2，作品文件原字节不动
    const restoreRes = await runCli(
      ['content', 'restore', '--root', root, '--type', 'work', '--id', S5_WORK],
      root,
    );
    expect(restoreRes.code).toBe(2);
    expect(restoreRes.envelope['errorKind']).toBe('precondition');
    expect(await readFile(workPath, 'utf8')).toBe(workBefore);

    // 3. content collection delete：必须退出 2，集合保留且无 .trash/ 落盘
    const delColRes = await runCli(
      ['content', 'collection', 'delete', '--root', root, '--id', '01JD8Q2W3X4Y5Z6A7B8C9DCR01'],
      root,
    );
    expect(delColRes.code).toBe(2);
    expect(delColRes.envelope['errorKind']).toBe('precondition');
    expect(await readFile(join(root, 'content', 'collections.json'), 'utf8')).toBe(
      collectionsBefore,
    );
    expect(existsSync(join(root, '.trash'))).toBe(false);

    // 4. psb build（不传 --no-commit，触发 recordInputs）：必须退出 2，绝不绕过门禁产生新提交
    const buildRes = await runCli(['build', '--root', root], root);
    expect(buildRes.code).toBe(2);
    expect(buildRes.envelope['errorKind']).toBe('precondition');
    expect(Number.parseInt((await git(['rev-list', '--count', 'HEAD'], root)).trim(), 10)).toBe(
      commitsBefore,
    );
    expect(await readPendingHistory(root)).not.toBeNull();
  });

  // =========================================================================
  // V-22: 多语言站点 verify / check --level publish 检查全部已声明语言
  // =========================================================================
  it('V-22: 多语言站点辅助语言（en）被篡改、过期或缺失时，psb verify 与 check --level publish 均失败', async () => {
    const root = await syntheticFixture('v22-multilocale');
    createdDirs.push(root);
    await buildFixture(root);

    // 初始双语（zh-CN + en）均新鲜完整 → verify 通过
    const okVerify = await runCli(['verify', '--root', root], root);
    expect(okVerify.code, JSON.stringify(okVerify.envelope)).toBe(0);

    // 1. 仅篡改辅助语言 dist/en/index.html（zh-CN 完好）→ 必须报 build.asset_hash_mismatch
    const enHtmlPath = join(root, 'dist', 'en', 'index.html');
    const enHtmlBefore = await readFile(enHtmlPath, 'utf8');
    await writeFile(enHtmlPath, `${enHtmlBefore}<!-- tampered -->`, 'utf8');

    const tamperedVerify = await runCli(['verify', '--root', root], root);
    expect(tamperedVerify.code).toBe(1);
    expect(JSON.stringify(tamperedVerify.envelope)).toContain('build.asset_hash_mismatch');
    expect(JSON.stringify(tamperedVerify.envelope)).toContain('dist/en/index.html');
    await writeFile(enHtmlPath, enHtmlBefore, 'utf8');

    // 2. 仅让辅助语言 dist/en/site-manifest.json 指纹过期 → 必须报 build.stale 指向 dist/en
    const enManifestPath = join(root, 'dist', 'en', 'site-manifest.json');
    const enManifestBefore = await readFile(enManifestPath, 'utf8');
    const enManifestJson = JSON.parse(enManifestBefore) as {
      sourceFingerprints: Record<string, string>;
    };
    enManifestJson.sourceFingerprints['content'] = 'f'.repeat(64);
    await writeFile(enManifestPath, JSON.stringify(enManifestJson, null, 2), 'utf8');

    const staleVerify = await runCli(['verify', '--root', root], root);
    expect(staleVerify.code).toBe(1);
    expect(JSON.stringify(staleVerify.envelope)).toContain('build.stale');
    expect(JSON.stringify(staleVerify.envelope)).toContain('dist/en/site-manifest.json');

    // 3. 删掉辅助语言 dist/en/site-manifest.json → 必须失败（不能仅因 zh-CN 在场而绿灯）
    await rm(enManifestPath, { force: true });
    const missingEnVerify = await runCli(['verify', '--root', root], root);
    expect(missingEnVerify.code).toBe(1);
    expect(JSON.stringify(missingEnVerify.envelope)).toContain('dist/en/site-manifest.json');
  });

  // =========================================================================
  // P2-02: parseRoot 与 MCP targetRootOf 统一执行组合路径长度预算与 Windows 保留名校验
  // =========================================================================
  it('P2-02: parseInvocation 与 MCP targetRootOf 统一强制 240 组合路径预算与 Windows 保留名校验', async () => {
    expect(MAX_ROOT_PATH_LENGTH).toBe(MAX_COMBINED_PATH_BUDGET - MAX_INTERNAL_RELATIVE_PATH_LENGTH);

    // 恰达边界（130）放行，超出 1 字符（131）拦截（按平台构造绝对根路径，兼容 POSIX/Windows）
    const rootPrefix = process.platform === 'win32' ? 'C:/' : '/';
    const baseCwd = process.platform === 'win32' ? 'C:/work' : '/work';
    const exactOk = `${rootPrefix}${'a'.repeat(MAX_ROOT_PATH_LENGTH - rootPrefix.length)}`;
    expect(exactOk.length).toBe(MAX_ROOT_PATH_LENGTH);
    const oneOver = `${rootPrefix}${'a'.repeat(MAX_ROOT_PATH_LENGTH - rootPrefix.length + 1)}`;
    expect(oneOver.length).toBe(MAX_ROOT_PATH_LENGTH + 1);

    const parsedOk = parseInvocation(['check', '--root', exactOk], baseCwd);
    expect('errorKind' in parsedOk).toBe(false);

    const parsedOver = parseInvocation(['check', '--root', oneOver], baseCwd);
    expect('errorKind' in parsedOver && parsedOver.errorKind === 'usage').toBe(true);

    // MCP targetRootOf 直接调用 & 通过 createMcpServer tools/call 均拦截超长与保留名
    const root = await syntheticFixture('p202-mcp');
    createdDirs.push(root);
    const { deps } = makeDeps(root);
    const server = createMcpServer({ root, quiet: true, deps });

    expect(() =>
      targetRootOf({ root, quiet: true, serverMode: false, deps }, { root: oneOver }),
    ).toThrow(/站点根路径无效/u);
    expect(() =>
      targetRootOf({ root, quiet: true, serverMode: false, deps }, { root: `${baseCwd}/CON` }),
    ).toThrow(/站点根路径无效/u);

    const mcpOver = await callMcpToolJson(server, 1, 'psb_list_assets_and_works', {
      root: oneOver,
    });
    expect(mcpOver.isError).toBe(true);
    expect(JSON.stringify(mcpOver.data)).toContain('too-long');

    const mcpReserved = await callMcpToolJson(server, 2, 'psb_list_assets_and_works', {
      root: `${baseCwd}/AUX`,
    });
    expect(mcpReserved.isError).toBe(true);
    expect(JSON.stringify(mcpReserved.data)).toContain('reserved-name');
  });

  // =========================================================================
  // P2-04: MCP/Proposal 旋转同步重算 ambientColors + 原地替换 Logo PNG 触发新鲜度失效
  // =========================================================================
  it('P2-04: MCP 与提案旋转同步重算 ambientColors；原地替换水印 Logo PNG 立即令 verifyFormalFreshness 与 verify 判为过期', async () => {
    const root = await syntheticFixture('p204-ambient-logo');
    createdDirs.push(root);

    // 准备上下双色明显不同的照片（上红下蓝），旋转 180° 应互换 top / bottom 色盘
    const splitBuf = await createSplitColorPng(
      200,
      200,
      { r: 220, g: 30, b: 30 },
      { r: 20, g: 50, b: 220 },
    );
    const splitSha = createHash('sha256').update(splitBuf).digest('hex');
    const splitRel = `assets/originals/${splitSha}.png`;
    await writeFile(join(root, ...splitRel.split('/')), splitBuf);

    const assets = AssetSchema.array().parse(
      JSON.parse(await readFile(join(root, 'content', 'assets.json'), 'utf8')) as unknown,
    );
    const seededAssets: Asset[] = assets.map((a) =>
      a.id === S5_ASSET
        ? {
            ...a,
            sha256: splitSha,
            bytes: splitBuf.byteLength,
            mime: 'image/png',
            width: 200,
            height: 200,
            originalPath: splitRel,
            rotation: 0,
            ambientColors: { top: '#dc1e1e', bottom: '#1432dc' },
          }
        : a,
    );
    await writeAssetsIndex(root, seededAssets);

    // 1. MCP psb_curate_media (auto) 旋转 180° → ambientColors.top 变为偏蓝，bottom 变为偏红
    await writeAiPolicy(root, 'auto', () => FIXED_NOW);
    const demoFamilyRoot = join(root, 'templates', 'style-families', 'demo-family', '1.0.0');
    const { deps } = makeDeps(root, {
      newId: nextUlid,
      productionStyleFamilyRoots: [demoFamilyRoot],
    });
    const server = createMcpServer({ root, quiet: true, deps });

    const rotate180 = await callMcpToolJson(server, 1, 'psb_curate_media', {
      assetIds: [S5_ASSET],
      rotation: 180,
      noCommit: true,
    });
    expect(rotate180.isError, JSON.stringify(rotate180.data)).toBe(false);
    const after180 = AssetSchema.array()
      .parse(JSON.parse(await readFile(join(root, 'content', 'assets.json'), 'utf8')) as unknown)
      .find((a) => a.id === S5_ASSET)!;
    expect(after180.ambientColors).toBeDefined();
    expect(after180.ambientColors!.top).not.toBe('#dc1e1e');
    // 顶部 R < B（蓝），底部 R > B（红）
    const topR180 = Number.parseInt(after180.ambientColors!.top.slice(1, 3), 16);
    const topB180 = Number.parseInt(after180.ambientColors!.top.slice(5, 7), 16);
    const botR180 = Number.parseInt(after180.ambientColors!.bottom.slice(1, 3), 16);
    const botB180 = Number.parseInt(after180.ambientColors!.bottom.slice(5, 7), 16);
    expect(topB180).toBeGreaterThan(topR180);
    expect(botR180).toBeGreaterThan(botB180);

    // 2. 提案落盘（staging -> applyProposal -> commitMemorySiteStateToDisk）旋回 0° → top 变回偏红
    await writeAiPolicy(root, 'staging', () => FIXED_NOW);
    const stagedRotate0 = await callMcpToolJson(server, 2, 'psb_curate_media', {
      assetIds: [S5_ASSET],
      rotation: 0,
      noCommit: true,
    });
    expect(stagedRotate0.isError, JSON.stringify(stagedRotate0.data)).toBe(false);
    expect(stagedRotate0.data['staged']).toBe(true);

    const applied = await applyProposal(
      root,
      String(stagedRotate0.data['proposalId']),
      undefined,
      deps,
      { noCommit: true },
    );
    expect(applied.ok, JSON.stringify(applied)).toBe(true);
    const after0 = AssetSchema.array()
      .parse(JSON.parse(await readFile(join(root, 'content', 'assets.json'), 'utf8')) as unknown)
      .find((a) => a.id === S5_ASSET)!;
    const topR0 = Number.parseInt(after0.ambientColors!.top.slice(1, 3), 16);
    const topB0 = Number.parseInt(after0.ambientColors!.top.slice(5, 7), 16);
    expect(topR0).toBeGreaterThan(topB0);

    // 3. 原地替换水印 Logo PNG 字节 → verifyFormalFreshness 与 psb verify 必须立即判为过期
    const logoPathRel = 'logo-watermark.png';
    const logoV1 = await sharp({
      create: {
        width: 48,
        height: 24,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    await writeFile(join(root, logoPathRel), logoV1);

    const project = ProjectV2Schema.parse(
      JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as unknown,
    );
    await writeProjectV2(root, {
      ...project,
      settings: {
        ...project.settings,
        mediaProtection: {
          watermark: {
            enabled: true,
            mode: 'logo',
            text: '',
            logoPath: logoPathRel,
            position: 'bottom-right',
            opacity: 0.6,
            scale: 0.2,
            margin: 0.04,
          },
        },
      },
    });

    const buildRes = await runCli(['build', '--root', root, '--no-commit'], root, {
      productionStyleFamilyRoots: [demoFamilyRoot],
    });
    expect(buildRes.code, JSON.stringify(buildRes.envelope)).toBe(0);

    const verifyFresh = await runCli(['verify', '--root', root], root, {
      productionStyleFamilyRoots: [demoFamilyRoot],
    });
    expect(verifyFresh.code, JSON.stringify(verifyFresh.envelope)).toBe(0);

    const formal = await formalLocaleDirectories(join(root, 'dist'), project.site.locales);
    expect(formal.ok).toBe(true);
    if (!formal.ok) throw new Error('expected formal locales');
    const ctx = { cwd: root, deps, json: true };
    expect(await verifyFormalFreshness(root, ctx, formal.locales)).toBeNull();

    // 原地替换同一路径 logo-watermark.png 为不同字节的合法 PNG（project.json 一个字节都不改）
    const logoV2 = await sharp({
      create: { width: 48, height: 24, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();
    await writeFile(join(root, logoPathRel), logoV2);

    const staleExport = await verifyFormalFreshness(root, ctx, formal.locales);
    expect(staleExport).not.toBeNull();
    expect(staleExport?.errorKind).toBe('precondition');

    const staleVerify = await runCli(['verify', '--root', root], root, {
      productionStyleFamilyRoots: [demoFamilyRoot],
    });
    expect(staleVerify.code).toBe(1);
    expect(JSON.stringify(staleVerify.envelope)).toContain('build.stale');
  });

  // =========================================================================
  // V-18 (回归): hasAllFreshPublicVariants 非正方形图传参顺序正确，命中快路径不重读原件
  // =========================================================================
  it('V-18: 非正方形图 ensurePublicVariants 命中快路径缓存，无需重读原件（参数顺序回归）', async () => {
    const root = await syntheticFixture('v18-nonsquare-cache');
    const srcDir = await freshDir('v18-nonsquare-src');
    createdDirs.push(root, srcDir);
    await mkdir(srcDir, { recursive: true });
    await git(['init', '--quiet'], root);
    await git(['add', '-A'], root);
    await git(['commit', '--quiet', '-m', 'baseline'], root);

    await writeAiPolicy(root, 'auto', () => FIXED_NOW);
    const demoFamilyRoot = join(root, 'templates', 'style-families', 'demo-family', '1.0.0');
    const { deps } = makeDeps(root, {
      newId: nextUlid,
      productionStyleFamilyRoots: [demoFamilyRoot],
    });
    const server = createMcpServer({ root, quiet: true, deps });

    // 导入一张 600x400 非正方形横图（width=480 时有效高度为 320，若参数误传会算出 720）
    const rectImg = await createSolidJpeg(600, 400, { r: 60, g: 130, b: 200 });
    const rectSha = createHash('sha256').update(rectImg).digest('hex');
    await writeFile(join(srcDir, 'rect-600x400.jpg'), rectImg);

    const imp = await callMcpToolJson(server, 1, 'psb_import_and_rescan', {
      directory: srcDir,
      noCommit: true,
    });
    expect(imp.isError, JSON.stringify(imp.data)).toBe(false);

    const assets = AssetSchema.array().parse(
      JSON.parse(await readFile(join(root, 'content', 'assets.json'), 'utf8')) as unknown,
    );
    const rectAsset = assets.find((a) => a.sha256 === rectSha)!;
    expect(rectAsset.width).toBe(600);
    expect(rectAsset.height).toBe(400);

    // 仅保留这张非正方形图在 assets.json 中，并移除原件文件：
    // 若 hasAllFreshPublicVariants 误判失配，ensureMissingPublicVariants 会尝试读原件并报 skippedMissingOriginal=1；
    // 修复后必须命中快路径，skippedExisting=1 且 generated=0、skippedMissingOriginal=0。
    await writeAssetsIndex(root, [rectAsset]);
    await rm(join(root, ...rectAsset.originalPath.split('/')), { force: true });

    const checkCache = await callMcpToolJson(server, 2, 'psb_import_and_rescan', {
      rescanExif: false,
      ensurePublicVariants: true,
      noCommit: true,
    });
    expect(checkCache.isError, JSON.stringify(checkCache.data)).toBe(false);
    const pv = checkCache.data['publicVariants'] as Record<string, unknown>;
    expect(pv['checked']).toBe(1);
    expect(pv['skippedExisting']).toBe(1);
    expect(pv['generated']).toBe(0);
    expect(pv['skippedMissingOriginal']).toBe(0);
    expect(pv['failed']).toBe(0);
  });
});
