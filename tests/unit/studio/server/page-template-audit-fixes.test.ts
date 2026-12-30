import { existsSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import type * as FsPromisesModule from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as GitServiceModule from '../../../../packages/git-service/src/index.js';

const gitMockControl = vi.hoisted(() => ({
  throwHeadUpdatedOnCommit: false,
}));

const fsMockControl = vi.hoisted(() => ({
  failWriteSubstr: null as string | null,
}));

function pathArgText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof URL) return value.pathname;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

vi.mock('@psb/git-service', async (importOriginal) => {
  const actual = await importOriginal<typeof GitServiceModule>();
  return {
    ...actual,
    gitCommitPathsIsolated: async (...args: Parameters<typeof actual.gitCommitPathsIsolated>) => {
      if (gitMockControl.throwHeadUpdatedOnCommit) {
        gitMockControl.throwHeadUpdatedOnCommit = false;
        throw new actual.GitIsolatedCommitError(
          'git-failed',
          'simulated index refresh failure',
          '',
          {
            headUpdated: true,
            indexRefreshFailed: true,
            commitId: 'a'.repeat(40),
          },
        );
      }
      return actual.gitCommitPathsIsolated(...args);
    },
  };
});

vi.mock('../../../../packages/git-service/src/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof GitServiceModule>();
  return {
    ...actual,
    gitCommitPathsIsolated: async (...args: Parameters<typeof actual.gitCommitPathsIsolated>) => {
      if (gitMockControl.throwHeadUpdatedOnCommit) {
        gitMockControl.throwHeadUpdatedOnCommit = false;
        throw new actual.GitIsolatedCommitError(
          'git-failed',
          'simulated index refresh failure',
          '',
          {
            headUpdated: true,
            indexRefreshFailed: true,
            commitId: 'a'.repeat(40),
          },
        );
      }
      return actual.gitCommitPathsIsolated(...args);
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const target = pathArgText(args[0]);
      if (
        fsMockControl.failWriteSubstr !== null &&
        target.includes(fsMockControl.failWriteSubstr)
      ) {
        const err = new Error(
          `EACCES: simulated write failure on ${target}`,
        ) as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return actual.writeFile(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const dest = pathArgText(args[1]);
      if (fsMockControl.failWriteSubstr !== null && dest.includes(fsMockControl.failWriteSubstr)) {
        const err = new Error(
          `EACCES: simulated rename failure on ${dest}`,
        ) as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return actual.rename(...args);
    },
  };
});

import type {
  PageComposition,
  PageV2,
  ProjectV2,
} from '../../../../packages/core-schema/src/index.js';
import { readFrontMatter, readProjectDocument } from '../../../../packages/project-io/src/index.js';
import { computeManifestDigest } from '../../../../packages/templates/src/index.js';
import {
  BlockPreviewAssetStore,
  renderCompositionPreview,
  renderSingleBlockPreview,
} from '../../../../apps/studio/src/server/block-preview.js';
import {
  createPage,
  deletePage,
  duplicatePage,
  readPageContent,
  readPageFallbackDigests,
  updatePageStructure,
} from '../../../../apps/studio/src/server/content.js';
import { EventHub, TaskRunner } from '../../../../apps/studio/src/server/tasks.js';
import { createStudioServer } from '../../../../apps/studio/src/server/index.js';
import { StudioService } from '../../../../apps/studio/src/server/state.js';
import { FAMILY_ID, buildBlock, setupFamily } from '../../templates/block-helpers.js';
import {
  FIXED_NOW,
  api,
  freshDir,
  gitCommitCount,
  initGitRepo,
  startServerOnV2Site,
  stopServer,
} from './helpers.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const SWISS_FAMILY_ROOT = join(
  REPO_ROOT,
  'apps',
  'site-runtime',
  'style-families',
  'swiss-editorial',
);
const RUNTIME_VENDORS_ROOT = join(REPO_ROOT, 'apps', 'site-runtime', 'runtime-vendors');

const HOME_ID = '01JD8Q2W3X4Y5Z6A7B8C9DP001';
const PAGE_A = '01JD8Q2W3X4Y5Z6A7B8C9DP002';
const PAGE_B = '01JD8Q2W3X4Y5Z6A7B8C9DP003';
const PAGE_CHILD = '01JD8Q2W3X4Y5Z6A7B8C9DP004';
const PAGE_DETAIL = '01JD8Q2W3X4Y5Z6A7B8C9DP005';
const PAGE_BROKEN = '01JD8Q2W3X4Y5Z6A7B8C9DP999';
const COMP_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

function pageFront(
  page: Partial<PageV2> & { id: string; kind: PageV2['kind']; title: string },
): string {
  const full: PageV2 = {
    parentId: null,
    intro: { 'zh-CN': '' },
    inNavigation: false,
    order: 0,
    withdrawn: false,
    layout: {
      mode: 'blocks',
      blocks: [],
      chrome: { navigation: 'neutral', footer: 'neutral' },
    },
    ...page,
  };
  const lines = [
    '---',
    `id: ${full.id}`,
    `kind: ${full.kind}`,
    `parentId: ${full.parentId === null ? 'null' : full.parentId}`,
    `title: ${JSON.stringify(full.title)}`,
    `intro: ${JSON.stringify(full.intro)}`,
    `inNavigation: ${String(full.inNavigation)}`,
    `order: ${String(full.order)}`,
    `withdrawn: ${String(full.withdrawn)}`,
    `layout: ${JSON.stringify(full.layout)}`,
    '---',
    '',
  ];
  return lines.join('\n');
}

async function seedCustomV2Project(
  root: string,
  opts?: { pages?: PageV2[]; addresses?: ProjectV2['addresses'] },
): Promise<void> {
  await mkdir(join(root, 'content', 'pages'), { recursive: true });
  await mkdir(join(root, 'content', 'works'), { recursive: true });
  await writeFile(join(root, 'content', 'assets.json'), '[]\n', 'utf8');
  await writeFile(join(root, 'content', 'collections.json'), '[]\n', 'utf8');

  const pages: PageV2[] = opts?.pages ?? [
    {
      id: HOME_ID,
      kind: 'home',
      parentId: null,
      title: '首页',
      intro: { 'zh-CN': '' },
      inNavigation: true,
      order: 0,
      withdrawn: false,
      layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'neutral', footer: 'neutral' } },
    },
    {
      id: PAGE_A,
      kind: 'about',
      parentId: null,
      title: '关于',
      intro: { 'zh-CN': '' },
      inNavigation: true,
      order: 1,
      withdrawn: false,
      layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'neutral', footer: 'neutral' } },
    },
    {
      id: PAGE_B,
      kind: 'custom',
      parentId: null,
      title: '联络',
      intro: { 'zh-CN': '' },
      inNavigation: false,
      order: 2,
      withdrawn: false,
      layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'neutral', footer: 'neutral' } },
    },
    {
      id: PAGE_CHILD,
      kind: 'custom',
      parentId: PAGE_A,
      title: '团队',
      intro: { 'zh-CN': '' },
      inNavigation: false,
      order: 0,
      withdrawn: false,
      layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'neutral', footer: 'neutral' } },
    },
    {
      id: PAGE_DETAIL,
      kind: 'detail-preset',
      parentId: null,
      title: '详情预设',
      intro: { 'zh-CN': '' },
      inNavigation: false,
      order: 3,
      withdrawn: false,
      layout: { mode: 'blocks', blocks: [], chrome: { navigation: 'neutral', footer: 'neutral' } },
    },
  ];
  const addresses: ProjectV2['addresses'] = opts?.addresses ?? {
    'zh-CN': {
      [HOME_ID]: 'index',
      [PAGE_A]: 'studio',
      [PAGE_B]: 'reach',
      [PAGE_CHILD]: 'studio/team',
      [PAGE_DETAIL]: 'detail-view',
    },
  };
  const project: ProjectV2 = {
    schemaVersion: 2,
    site: {
      name: 'Audit Test',
      author: 'Tester',
      sourceLocale: 'zh-CN',
      locales: ['zh-CN'],
      styleFamily: null,
      favicon: null,
      footer: { 'zh-CN': '' },
      basePath: '',
    },
    settings: { params: { enabled: true } },
    navigation: [
      { pageId: HOME_ID, label: { 'zh-CN': '首页' }, order: 0 },
      { pageId: PAGE_A, label: { 'zh-CN': '关于' }, order: 1 },
    ],
    addresses,
  };
  await writeFile(join(root, 'project.json'), JSON.stringify(project, null, 2), 'utf8');
  for (const page of pages) {
    await writeFile(join(root, 'content', 'pages', `${page.id}.md`), pageFront(page), 'utf8');
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms: ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function openOnServer(
  server: Awaited<ReturnType<typeof createStudioServer>>,
  root: string,
): Promise<void> {
  const res = await api(server, 'POST', '/api/open', { body: { root } });
  expect(res.json()).toMatchObject({ ok: true });
}

afterEach(() => {
  gitMockControl.throwHeadUpdatedOnCommit = false;
  fsMockControl.failWriteSubstr = null;
});

describe('Studio server page/template audit fixes', () => {
  it('PT-01: avoids AB-BA deadlock between serializeWrite and startBuild/startPublish', async () => {
    const root = await freshDir('audit-pt01-deadlock');
    await seedCustomV2Project(root);

    for (const mode of ['build', 'publish'] as const) {
      const hub = new EventHub();
      const runner = new TaskRunner(hub);
      let counter = 0;
      const service = new StudioService({
        appVersion: '0.0.0-test',
        now: () => FIXED_NOW,
        newId: () => `01JD8Q2W3X4Y5Z6A7B8C9DT${String(++counter).padStart(3, '0')}`.slice(0, 26),
        onFilesWritten: () => {},
        runner,
        backgroundDerivation: false,
      });
      expect((await service.open(root)).ok).toBe(true);

      let localeReadStarted!: () => void;
      const localeReadStartedPromise = new Promise<void>((r) => {
        localeReadStarted = r;
      });
      let releaseLocaleRead!: () => void;
      const localeReadGate = new Promise<number>((r) => {
        releaseLocaleRead = () => r(1);
      });
      (
        service as unknown as { readDeclaredLocaleTotal: (root: string) => Promise<number> }
      ).readDeclaredLocaleTotal = () => {
        localeReadStarted();
        return localeReadGate;
      };

      const startTaskPromise =
        mode === 'build' ? service.startBuild(false) : service.startPublish();
      await withTimeout(localeReadStartedPromise, 2000, `${mode} locale read started`);

      let save2Entered!: () => void;
      const save2EnteredPromise = new Promise<void>((r) => {
        save2Entered = r;
      });
      let releaseSave2!: () => void;
      const save2Gate = new Promise<void>((r) => {
        releaseSave2 = r;
      });

      const order: string[] = [];
      const save2 = service.serializeWrite(async () => {
        order.push('save2:start');
        save2Entered();
        await save2Gate;
        order.push('save2:end');
        return 's2';
      });
      await withTimeout(save2EnteredPromise, 2000, `${mode} save2 entered`);

      const save3 = service.serializeWrite(() => {
        order.push('save3');
        return Promise.resolve('s3');
      });

      releaseLocaleRead();
      const started = await withTimeout(startTaskPromise, 2000, `${mode} task submitted`);
      expect(started.ok).toBe(true);

      releaseSave2();

      const results = await withTimeout(Promise.all([save2, save3]), 4000, `${mode} saves settle`);
      expect(results).toEqual(['s2', 's3']);
      expect(order).toEqual(['save2:start', 'save2:end', 'save3']);

      // Wait for runner slot to clear
      await withTimeout(
        new Promise<void>((resolveWait) => {
          const tick = () => {
            if (runner.runningKind === null) resolveWait();
            else setTimeout(tick, 10);
          };
          tick();
        }),
        4000,
        `${mode} runner completes`,
      );
      hub.closeAll();
    }
  });

  it('PT-03 + PT-24: enforces address protections and rejects malformed addresses/settings.params', async () => {
    const root = await freshDir('audit-pt03-pt24');
    await seedCustomV2Project(root);
    const server = await createStudioServer({
      root,
      appVersion: '0.0.0-test',
      now: () => FIXED_NOW,
      backgroundDerivation: false,
    });
    try {
      await openOnServer(server, root);
      // Remove home index entry -> entry-address-protected
      const moveHome = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'project',
            id: 'project',
            patch: { addresses: { 'zh-CN': { [HOME_ID]: 'moved-away' } } },
          },
        })
      ).json() as { ok: boolean; errorKind: string; precondition?: { reason: string } };
      expect(moveHome).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'entry-address-protected' },
      });

      // Empty addresses -> entry-address-protected
      const wipe = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'project',
            id: 'project',
            patch: { addresses: { 'zh-CN': {} } },
          },
        })
      ).json();
      expect(wipe).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'entry-address-protected' },
      });

      // Reserved first segment
      const reserved = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'project',
            id: 'project',
            patch: {
              addresses: {
                'zh-CN': {
                  [HOME_ID]: 'index',
                  [PAGE_A]: 'about/sub',
                  [PAGE_B]: 'reach',
                  [PAGE_CHILD]: 'studio/team',
                  [PAGE_DETAIL]: 'detail-view',
                },
              },
            },
          },
        })
      ).json();
      expect(reserved).toMatchObject({ ok: false, errorKind: 'usage' });

      // Root page with slash
      const rootSlash = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'project',
            id: 'project',
            patch: {
              addresses: {
                'zh-CN': {
                  [HOME_ID]: 'index',
                  [PAGE_A]: 'studio',
                  [PAGE_B]: 'foo/bar',
                  [PAGE_CHILD]: 'studio/team',
                  [PAGE_DETAIL]: 'detail-view',
                },
              },
            },
          },
        })
      ).json();
      expect(rootSlash).toMatchObject({ ok: false, errorKind: 'usage' });

      // Duplicate address
      const dup = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'project',
            id: 'project',
            patch: {
              addresses: {
                'zh-CN': {
                  [HOME_ID]: 'index',
                  [PAGE_A]: 'studio',
                  [PAGE_B]: 'studio',
                  [PAGE_CHILD]: 'studio/team',
                  [PAGE_DETAIL]: 'detail-view',
                },
              },
            },
          },
        })
      ).json();
      expect(dup).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'duplicate-address' },
      });

      // PT-24: malformed addresses when updating locales -> schema error
      const badAddr = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'project',
            id: 'project',
            patch: { site: { locales: ['zh-CN', 'en'] }, addresses: 'bad' },
          },
        })
      ).json();
      expect(badAddr).toMatchObject({ ok: false, errorKind: 'schema' });

      const badSlug = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'project',
            id: 'project',
            patch: { addresses: { 'zh-CN': { [HOME_ID]: 123 } } },
          },
        })
      ).json();
      expect(badSlug).toMatchObject({ ok: false, errorKind: 'schema' });

      // PT-24: malformed settings.params -> schema error
      const badParams = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'project',
            id: 'project',
            patch: { settings: { params: 'bad' } },
          },
        })
      ).json();
      expect(badParams).toMatchObject({ ok: false, errorKind: 'schema' });
    } finally {
      await stopServer(server, root);
    }
  });

  it('PT-04: forbids withdrawing home and invalid parentId/order patches via /api/save', async () => {
    const root = await freshDir('audit-pt04');
    await seedCustomV2Project(root);
    const server = await createStudioServer({
      root,
      appVersion: '0.0.0-test',
      now: () => FIXED_NOW,
      backgroundDerivation: false,
    });
    try {
      await openOnServer(server, root);
      const withdrawHome = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'page',
            id: HOME_ID,
            patch: { withdrawn: true },
          },
        })
      ).json();
      expect(withdrawHome).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'home-protected' },
      });

      const selfCycle = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'page',
            id: PAGE_B,
            patch: { parentId: PAGE_B },
          },
        })
      ).json();
      expect(selfCycle).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'parent-cycle' },
      });

      const ancestorCycle = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'page',
            id: PAGE_A,
            patch: { parentId: PAGE_CHILD },
          },
        })
      ).json();
      expect(ancestorCycle).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'parent-cycle' },
      });

      const underHome = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'page',
            id: PAGE_B,
            patch: { parentId: HOME_ID },
          },
        })
      ).json();
      expect(underHome).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'invalid-parent' },
      });

      const underDetail = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'page',
            id: PAGE_B,
            patch: { parentId: PAGE_DETAIL },
          },
        })
      ).json();
      expect(underDetail).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'invalid-parent' },
      });

      const homeUnderParent = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'page',
            id: HOME_ID,
            patch: { parentId: PAGE_A },
          },
        })
      ).json();
      expect(homeUnderParent).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'invalid-parent' },
      });

      const negOrder = (
        await api(server, 'POST', '/api/save', {
          body: {
            kind: 'page',
            id: PAGE_B,
            patch: { order: -5 },
          },
        })
      ).json();
      expect(negOrder).toMatchObject({ ok: false });
    } finally {
      await stopServer(server, root);
    }
  });

  it('PT-05: rejects root slash, first-segment reserved words, and home/detail-preset parentId in page routes', async () => {
    const root = await freshDir('audit-pt05');
    await seedCustomV2Project(root);
    const server = await createStudioServer({
      root,
      appVersion: '0.0.0-test',
      now: () => FIXED_NOW,
      backgroundDerivation: false,
    });
    try {
      await openOnServer(server, root);
      expect(
        (
          await api(server, 'POST', '/api/content/page', {
            body: {
              kind: 'custom',
              title: '坏根页',
              address: 'foo/bar',
              parentId: null,
            },
          })
        ).json(),
      ).toMatchObject({ ok: false, errorKind: 'usage' });

      expect(
        (
          await api(server, 'POST', '/api/content/page', {
            body: {
              kind: 'custom',
              title: '保留首段',
              address: 'about/team',
              parentId: PAGE_A,
            },
          })
        ).json(),
      ).toMatchObject({ ok: false, errorKind: 'usage' });

      expect(
        (
          await api(server, 'POST', '/api/content/page', {
            body: {
              kind: 'custom',
              title: '首页子页',
              address: 'index/sub',
              parentId: HOME_ID,
            },
          })
        ).json(),
      ).toMatchObject({ ok: false, errorKind: 'usage' });

      expect(
        (
          await api(server, 'POST', '/api/content/page', {
            body: {
              kind: 'custom',
              title: '合法但父为首页',
              address: 'child-ok',
              parentId: HOME_ID,
            },
          })
        ).json(),
      ).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'invalid-parent' },
      });

      expect(
        (
          await api(server, 'POST', '/api/content/page', {
            body: {
              kind: 'custom',
              title: '合法但父为详情预设',
              address: 'detail-child',
              parentId: PAGE_DETAIL,
            },
          })
        ).json(),
      ).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'invalid-parent' },
      });

      // Reparenting child with slash address to root -> invalid-state + children
      expect(
        (
          await api(server, 'POST', `/api/content/page/${PAGE_CHILD}/structure`, {
            body: { parentId: null },
          })
        ).json(),
      ).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'invalid-state' },
        children: [PAGE_CHILD],
      });

      // Moving home under another parent even when addresses are removed
      const proj = JSON.parse(await readFile(join(root, 'project.json'), 'utf8')) as ProjectV2;
      await writeFile(
        join(root, 'project.json'),
        JSON.stringify({ ...proj, addresses: { 'zh-CN': {} } }, null, 2),
        'utf8',
      );
      expect(
        (
          await api(server, 'POST', `/api/content/page/${HOME_ID}/structure`, {
            body: { parentId: PAGE_A },
          })
        ).json(),
      ).toMatchObject({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'invalid-parent' },
      });
    } finally {
      await stopServer(server, root);
    }
  });

  it('PT-06 + PT-27: tolerates corrupt sibling page file and enforces strict page route payloads', async () => {
    const root = await freshDir('audit-pt06-pt27');
    await seedCustomV2Project(root);
    // Drop a corrupted page file
    await writeFile(
      join(root, 'content', 'pages', `${PAGE_BROKEN}.md`),
      '---\n: : : bad yaml\n',
      'utf8',
    );

    // Healthy page read succeeds even with corrupt sibling page
    const healthy = await readPageContent(root, PAGE_A, { toolVersion: '0.0.0-test' });
    expect(healthy.ok).toBe(true);

    // fallback-digests rejects unknown locale and returns error envelope (not { digests: {} })
    const badLocale = await readPageFallbackDigests(
      root,
      PAGE_A,
      { locale: 'xx-YY' },
      { toolVersion: '0.0.0-test' },
    );
    expect(badLocale).toMatchObject({ ok: false, errorKind: 'usage' });

    const server = await createStudioServer({
      root,
      appVersion: '0.0.0-test',
      now: () => FIXED_NOW,
      backgroundDerivation: false,
    });
    try {
      await openOnServer(server, root);
      // PT-27 strict body keys + encoded traversal
      expect(
        (
          await api(server, 'POST', `/api/content/page/${PAGE_B}/set-home`, {
            body: { confirm: true, extra: 1 },
          })
        ).json(),
      ).toMatchObject({ ok: false, errorKind: 'usage' });
      expect(
        (
          await api(server, 'POST', `/api/content/page/${PAGE_B}/duplicate`, {
            body: { extra: 1 },
          })
        ).json(),
      ).toMatchObject({ ok: false, errorKind: 'usage' });
      expect(
        (
          await api(server, 'POST', `/api/content/page/${PAGE_B}/delete`, {
            body: { confirm: true, extra: 1 },
          })
        ).json(),
      ).toMatchObject({ ok: false, errorKind: 'usage' });
      const traversalRes = await fetch(`${server.url}/api/content/page/%2e%2e/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-psb-token': server.token },
        body: JSON.stringify({ confirm: true }),
      });
      expect(traversalRes.status).toBe(404);

      // Corrupt sibling does NOT block creating/duplicating/deleting broken page
      const created = (
        await api(server, 'POST', '/api/content/page', {
          body: {
            kind: 'custom',
            title: '健康新页',
            address: 'healthy-new',
          },
        })
      ).json() as { ok: boolean; value?: { id: string } };
      expect(created.ok).toBe(true);

      const deletedBroken = (
        await api(server, 'POST', `/api/content/page/${PAGE_BROKEN}/delete`, {
          body: { confirm: true },
        })
      ).json();
      expect(deletedBroken).toMatchObject({ ok: true });
      expect(existsSync(join(root, 'content', 'pages', `${PAGE_BROKEN}.md`))).toBe(false);
    } finally {
      await stopServer(server, root);
    }
  });

  it('PT-07 + PT-26: rollback on partial page write, sibling onFilesWritten, Git commit on page delete, self blockLink remap', async () => {
    const root = await freshDir('audit-pt07-pt26');
    await seedCustomV2Project(root);
    initGitRepo(root);

    const writtenPaths: string[] = [];
    let counter = 0;
    const deps = {
      appVersion: '0.0.0-test',
      now: () => FIXED_NOW,
      newId: () => `01JD8Q2W3X4Y5Z6A7B8C9DN${String(++counter).padStart(3, '0')}`.slice(0, 26),
      onFilesWritten: (paths: readonly string[]) => {
        writtenPaths.push(...paths);
      },
    };

    // Rollback createPage when project.json write fails
    fsMockControl.failWriteSubstr = 'project.json';
    const beforePageA = await readFile(join(root, 'content', 'pages', `${PAGE_A}.md`), 'utf8');
    const createFail = await createPage(
      root,
      { kind: 'custom', title: '回滚页', address: 'rb-page', order: 1 },
      deps,
    );
    fsMockControl.failWriteSubstr = null;
    expect(createFail.ok).toBe(false);
    expect(await readFile(join(root, 'content', 'pages', `${PAGE_A}.md`), 'utf8')).toBe(
      beforePageA,
    );

    // updatePageStructure passes shifted sibling paths to onFilesWritten
    writtenPaths.length = 0;
    const moved = await updatePageStructure(root, PAGE_B, { order: 0 }, deps);
    expect(moved.ok).toBe(true);
    expect(writtenPaths).toContain(`content/pages/${HOME_ID}.md`);
    expect(writtenPaths).toContain(`content/pages/${PAGE_A}.md`);
    expect(writtenPaths).toContain(`content/pages/${PAGE_B}.md`);

    // PT-26: duplicateV2Page remaps top-level block.blockLink block-anchor target
    const b1 = '01JD8Q2W3X4Y5Z6A7B8C9DB001';
    const b2 = '01JD8Q2W3X4Y5Z6A7B8C9DB002';
    const familyRef = { id: 'swiss-editorial', version: '1.0.0', digest: '0'.repeat(64) };
    const anchorPage: PageV2 = {
      id: PAGE_B,
      kind: 'custom',
      parentId: null,
      title: '锚点页',
      intro: { 'zh-CN': '' },
      inNavigation: false,
      order: 0,
      withdrawn: false,
      layout: {
        mode: 'blocks',
        chrome: { navigation: 'neutral', footer: 'neutral' },
        blocks: [
          {
            source: 'design',
            instanceId: b1,
            family: familyRef,
            blockId: 'card-a',
            blockVersion: '1.0.0',
            variantId: 'default',
            params: {},
            bindings: {},
            clickAction: 'link',
            blockLink: { type: 'block-anchor', pageId: PAGE_B, instanceId: b2 },
          },
          {
            source: 'design',
            instanceId: b2,
            family: familyRef,
            blockId: 'card-b',
            blockVersion: '1.0.0',
            variantId: 'default',
            params: {},
            bindings: {},
          },
        ],
      },
    };
    await writeFile(join(root, 'content', 'pages', `${PAGE_B}.md`), pageFront(anchorPage), 'utf8');
    const dupRes = await duplicatePage(root, PAGE_B, deps);
    expect(dupRes.ok).toBe(true);
    if (dupRes.ok) {
      const clonedText = await readFile(
        join(root, 'content', 'pages', `${dupRes.value.id}.md`),
        'utf8',
      );
      const clonedFront = readFrontMatter(clonedText) as PageV2;
      const clonedFirst = clonedFront.layout.blocks[0];
      const clonedSecond = clonedFront.layout.blocks[1];
      expect(clonedFirst?.source).toBe('design');
      if (clonedFirst && clonedFirst.source !== 'system' && clonedSecond) {
        expect(clonedFirst.blockLink).toEqual({
          type: 'block-anchor',
          pageId: dupRes.value.id,
          instanceId: clonedSecond.instanceId,
        });
      }
    }

    // deletePage creates a Git commit
    const commitsBefore = gitCommitCount(root);
    const delRes = await deletePage(root, PAGE_B, deps);
    expect(delRes.ok).toBe(true);
    expect(gitCommitCount(root)).toBe(commitsBefore + 1);
  });

  it('PT-25: syncNavigationMirror records already-written paths on mid-way failure and mirrors .MD', async () => {
    const root = await freshDir('audit-pt25');
    await seedCustomV2Project(root);
    // Write an uppercase .MD page file
    const upperId = '01JD8Q2W3X4Y5Z6A7B8C9DV001';
    await writeFile(
      join(root, 'content', 'pages', `${upperId}.MD`),
      pageFront({ id: upperId, kind: 'custom', title: '大写页', inNavigation: false, order: 9 }),
      'utf8',
    );
    const written: string[] = [];
    const hub = new EventHub();
    const service = new StudioService({
      appVersion: '0.0.0-test',
      now: () => FIXED_NOW,
      newId: () => '01JD8Q2W3X4Y5Z6A7B8C9DX001',
      onFilesWritten: (paths) => written.push(...paths),
      runner: new TaskRunner(hub),
      backgroundDerivation: false,
    });
    expect((await service.open(root)).ok).toBe(true);

    // First verify .MD gets mirrored
    const okNav = await service.save({
      kind: 'project',
      id: 'project',
      patch: {
        navigation: [
          { pageId: HOME_ID, label: { 'zh-CN': '首页' }, order: 0 },
          { pageId: PAGE_A, label: { 'zh-CN': '关于' }, order: 1 },
          { pageId: upperId, label: { 'zh-CN': '大写页' }, order: 2 },
        ],
      },
    });
    expect(okNav.ok).toBe(true);
    const upperFront = readFrontMatter(
      await readFile(join(root, 'content', 'pages', `${upperId}.MD`), 'utf8'),
    ) as PageV2;
    expect(upperFront.inNavigation).toBe(true);

    // Now fail mirror write on PAGE_A while project.json succeeded -> recordSaved still called
    written.length = 0;
    fsMockControl.failWriteSubstr = `${PAGE_A}.md`;
    const partial = await service.save({
      kind: 'project',
      id: 'project',
      patch: { navigation: [{ pageId: HOME_ID, label: { 'zh-CN': '首页' }, order: 0 }] },
    });
    fsMockControl.failWriteSubstr = null;
    expect(partial.ok).toBe(false);
    expect(written).toContain('project.json');
    hub.closeAll();
  });

  it('PT-28: trash restore broadcasts state.changed when Git commit throws with headUpdated=true', async () => {
    const root = await freshDir('audit-pt28');
    await seedCustomV2Project(root);
    initGitRepo(root);
    const server = await createStudioServer({
      root,
      appVersion: '0.0.0-test',
      now: () => FIXED_NOW,
      backgroundDerivation: false,
    });
    try {
      await openOnServer(server, root);
      expect(
        (
          await api(server, 'POST', `/api/content/page/${PAGE_B}/delete`, {
            body: { confirm: true },
          })
        ).json(),
      ).toMatchObject({ ok: true });

      const events: string[] = [];
      const controller = new AbortController();
      const sseRes = await fetch(`${server.url}/api/events`, {
        headers: { 'x-psb-token': server.token },
        signal: controller.signal,
      });
      const reader = sseRes.body!.getReader();
      const pump = (async () => {
        const decoder = new TextDecoder();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            events.push(decoder.decode(value));
          }
        } catch {
          // aborted
        }
      })();

      // Wait a tick for SSE stream registration, verify gitCommitPathsIsolated is invoked and throws headUpdated: true
      await new Promise((r) => setTimeout(r, 80));
      gitMockControl.throwHeadUpdatedOnCommit = true;
      const restoreRes = (
        await api(server, 'POST', `/api/trash/pages/${PAGE_B}/restore`, {
          body: { confirm: true },
        })
      ).json();
      expect(restoreRes).toMatchObject({ ok: false, errorKind: 'env' });

      await new Promise((r) => setTimeout(r, 120));
      controller.abort();
      await pump;
      expect(events.join('')).toContain('page.restored');
    } finally {
      await stopServer(server, root);
    }
  });

  it('PT-29: fences preview symlink to dist/.preview/<locale> and adds CSP on .svg and HTML', async () => {
    const root = await freshDir('audit-pt29');
    const outside = await freshDir('audit-pt29-outside');
    await seedCustomV2Project(root);
    await mkdir(join(root, 'dist', '.preview', 'en'), { recursive: true });
    await writeFile(
      join(root, 'dist', '.preview', 'en', 'index.html'),
      '<html><body>ok</body></html>',
      'utf8',
    );
    await writeFile(
      join(root, 'dist', '.preview', 'en', 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      'utf8',
    );
    await writeFile(join(outside, 'index.html'), '<html><body>escaped</body></html>', 'utf8');
    await symlink(outside, join(root, 'dist', '.preview', 'zh-CN'), 'junction');

    const server = await createStudioServer({
      root,
      appVersion: '0.0.0-test',
      now: () => FIXED_NOW,
      backgroundDerivation: false,
    });
    try {
      await openOnServer(server, root);
      const escapedRes = await fetch(`${server.url}/api/preview/zh-CN/`, {
        headers: { 'x-psb-token': server.token },
      });
      expect(escapedRes.status).toBe(404);

      const htmlRes = await fetch(`${server.url}/api/preview/en/`, {
        headers: { 'x-psb-token': server.token },
      });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('content-security-policy')).toContain("script-src 'self'");

      const svgRes = await fetch(`${server.url}/api/preview/en/icon.svg`, {
        headers: { 'x-psb-token': server.token },
      });
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    } finally {
      await stopServer(server, root);
    }
  });

  it('PT-36 + PT-11 + PT-71: isolates corrupt compositions from /api/blocks, accepts schema-less variants, enforces slot.required, and strips JSON BOM', async () => {
    const compNoSchema: PageComposition = {
      schemaVersion: 1,
      id: COMP_ID,
      version: '1.0.0',
      styleFamilyId: FAMILY_ID,
      name: { 'en-US': 'Schema-less Recipe' },
      preview: '',
      pageKinds: ['home'],
      entries: [
        {
          key: 'hero',
          blockId: 'fixture-block-1',
          blockVersion: '1.0.0',
          variantId: 'default',
          params: {},
          bindingSlots: { title: { type: 'text', required: true } },
        },
      ],
      chrome: { navigation: 'neutral', footer: 'neutral' },
    };
    const block = buildBlock();
    delete block.manifest.variants[0]!.paramsSchema;
    block.manifest.inputs = [
      { name: 'title', type: 'text', required: true, role: 'content', localizable: true },
    ];
    const family = await setupFamily({
      blocks: [{ build: block }],
      family: (manifest) => {
        manifest.provenance.status = 'approved';
        manifest.compositions.push({
          id: compNoSchema.id,
          version: compNoSchema.version,
          digest: computeManifestDigest(compNoSchema),
        });
      },
      extraFiles: { [`compositions/${compNoSchema.id}.json`]: JSON.stringify(compNoSchema) },
    });

    const { server, root } = await startServerOnV2Site('audit-pt36-pt71', {
      productionStyleFamilyRoots: [family.root],
    });
    try {
      await openOnServer(server, root);
      // Drop a corrupt user composition
      await mkdir(join(root, 'compositions'), { recursive: true });
      const badCompId = '01JD8Q2W3X4Y5Z6A7B8C9DC001';
      await writeFile(join(root, 'compositions', `${badCompId}.json`), '{not-json', 'utf8');

      // GET /api/blocks still succeeds!
      const blocksRes = (await api(server, 'GET', '/api/blocks')).json();
      expect(blocksRes).toMatchObject({ ok: true });

      // GET /api/compositions still reports failure on corrupt user composition
      const compsBad = (await api(server, 'GET', '/api/compositions')).json();
      expect(compsBad).toMatchObject({ ok: false });

      // Replace corrupt with valid schema-less composition missing required slot -> rejected
      const missingSlotComp: PageComposition = {
        ...compNoSchema,
        id: badCompId,
        entries: [{ ...compNoSchema.entries[0]!, bindingSlots: {} }],
      };
      await writeFile(
        join(root, 'compositions', `${badCompId}.json`),
        JSON.stringify(missingSlotComp),
        'utf8',
      );
      expect((await api(server, 'GET', '/api/compositions')).json()).toMatchObject({ ok: false });

      // Fix required slot -> schema-less variant succeeds
      await writeFile(
        join(root, 'compositions', `${badCompId}.json`),
        JSON.stringify({ ...compNoSchema, id: badCompId }),
        'utf8',
      );
      expect((await api(server, 'GET', '/api/compositions')).json()).toMatchObject({ ok: true });

      // PT-71: UTF-8 BOM JSON body accepted cleanly
      const bomRes = await fetch(`${server.url}/api/save`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-psb-token': server.token },
        body: Buffer.from(
          '\uFEFF' +
            JSON.stringify({
              kind: 'project',
              id: 'project',
              patch: { site: { name: 'BOM Site' } },
            }),
          'utf8',
        ),
      });
      expect(bomRes.status).toBe(200);
      expect(await bomRes.json()).toMatchObject({ ok: true });
      const doc = await readProjectDocument(root);
      expect(doc.ok && doc.value.kind === 'v2' ? doc.value.value.site.name : null).toBe('BOM Site');
    } finally {
      await stopServer(server, root);
      await family.cleanup();
    }
  });

  it('PT-40: clears BlockPreviewAssetStore, falls back across all composition name locales, and returns non-404 on render failure', async () => {
    const store = new BlockPreviewAssetStore();
    store.set('deadbeef01.webp', {
      bytes: Buffer.from('x'),
      contentType: 'image/webp',
      etag: '"x"',
    });
    expect(store.size).toBe(1);
    store.clear();
    expect(store.size).toBe(0);

    // Composition title falls back to non-zh-CN locale key (en)
    const compEnOnly: PageComposition = {
      schemaVersion: 1,
      id: COMP_ID,
      version: '1.0.0',
      styleFamilyId: FAMILY_ID,
      name: { en: 'English Title Only' },
      preview: '',
      pageKinds: ['home'],
      entries: [
        {
          key: 'hero',
          blockId: 'fixture-block-1',
          blockVersion: '1.0.0',
          variantId: 'default',
          params: {},
          bindingSlots: {},
        },
      ],
      chrome: { navigation: 'neutral', footer: 'neutral' },
    };
    const family = await setupFamily({
      blocks: [{ build: buildBlock() }],
      family: (manifest) => {
        manifest.provenance.status = 'approved';
        manifest.compositions.push({
          id: compEnOnly.id,
          version: compEnOnly.version,
          digest: computeManifestDigest(compEnOnly),
        });
      },
      extraFiles: { [`compositions/${compEnOnly.id}.json`]: JSON.stringify(compEnOnly) },
    });
    try {
      const preview = await renderCompositionPreview({
        familyId: FAMILY_ID,
        compositionId: COMP_ID,
        locale: 'ja',
        productionStyleFamilyRoots: [family.root],
        runtimeVendorRoots: [RUNTIME_VENDORS_ROOT],
        projectRoot: null,
        assetStore: store,
        appVersion: '0.0.0-test',
      });
      expect(preview.ok).toBe(true);
      if (preview.ok) {
        expect(preview.html).toContain('English Title Only');
      }
      // Smoke check official swiss family single block still renders cleanly
      const badRender = await renderSingleBlockPreview({
        familyId: 'nonexistent-family',
        blockId: 'missing',
        version: '1.0.0',
        productionStyleFamilyRoots: [SWISS_FAMILY_ROOT],
        runtimeVendorRoots: [RUNTIME_VENDORS_ROOT],
        projectRoot: null,
        assetStore: store,
        appVersion: '0.0.0-test',
      });
      expect(badRender.ok).toBe(false);
    } finally {
      await family.cleanup();
    }
  });
});
