import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  enMessages,
  messages,
  setUiLanguage,
  zhCNMessages,
} from '../../../../apps/studio/src/ui/app/messages.js';
import { ServerOnboardingGate } from '../../../../apps/studio/src/ui/app/ServerOnboardingGate.js';
import { MediaProtectionSection } from '../../../../apps/studio/src/ui/components/MediaProtectionSection.js';
import {
  DEFAULT_MEDIA_PROTECTION,
  normalizeMediaProtection,
} from '../../../../apps/studio/src/ui/components/media-protection-model.js';
import { createHttpClient } from '../../../../apps/studio/src/ui/data/client.js';
import { createCollabClient } from '../../../../apps/studio/src/ui/data/collab-client.js';
import { createOnboardingClient } from '../../../../apps/studio/src/ui/data/onboarding-client.js';
import { createProposalsClient } from '../../../../apps/studio/src/ui/data/proposals-client.js';
import { createPrototypeClient } from '../../../../apps/studio/src/ui/data/prototype-client.js';
import { createSafetyClient } from '../../../../apps/studio/src/ui/data/safety-client.js';
import {
  emitIfSessionExpired,
  isSessionExpiredBody,
  readStoredTokenSafely,
} from '../../../../apps/studio/src/ui/data/session-expired.js';
import { createTasteClient } from '../../../../apps/studio/src/ui/data/taste-client.js';
import type { SiteView } from '../../../../apps/studio/src/ui/data/types.js';
import { AiHubPage } from '../../../../apps/studio/src/ui/features/ai-hub/AiHubPage.js';
import {
  RuntimeProvider,
  type RuntimeContextValue,
} from '../../../../apps/studio/src/ui/data/runtime-context.js';
import {
  flushPendingExpand,
  queuePendingExpand,
  resolveReparentExpandTarget,
} from '../../../../apps/studio/src/ui/features/collections/collections-model.js';
import { deploySyncCopy } from '../../../../apps/studio/src/ui/features/publish/deploy-sync-copy.js';
import { DeploySyncView } from '../../../../apps/studio/src/ui/features/publish/DeploySyncSection.js';
import {
  defaultDeploySecretInputs,
  defaultDeploySyncForm,
  type DeploySyncViewProps,
} from '../../../../apps/studio/src/ui/features/publish/deploy-sync-state.js';
import { PreviewPage } from '../../../../apps/studio/src/ui/routes/PreviewPage.js';
import { SettingsPage } from '../../../../apps/studio/src/ui/routes/SettingsPage.js';
import { createElement, renderToStaticMarkup } from '../../../../apps/studio/src/ui/testing.js';
import { createClientFixture } from './client-fixture.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '../../../../');
const readRepoFile = (relPath: string): string =>
  fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');

const SAMPLE_SITE: SiteView = {
  name: '临水映像',
  author: '林晚',
  sourceLocale: 'zh-CN',
  locales: ['zh-CN', 'en'],
  styleFamily: null,
  favicon: null,
  footer: { 'zh-CN': '© 临水映像' },
  basePath: '',
};

const DESKTOP_RUNTIME: RuntimeContextValue = {
  runtimeMode: 'desktop',
  authMode: 'desktop-token',
  authenticated: true,
  initialized: true,
  onLogout: () => Promise.resolve(),
};

function makeDeployViewProps(overrides: Partial<DeploySyncViewProps> = {}): DeploySyncViewProps {
  return {
    isDesktopAvailable: true,
    encryptionAvailable: true,
    readOnly: false,
    publishRunning: false,
    platform: 'cloudflare-pages',
    form: defaultDeploySyncForm(),
    secrets: defaultDeploySecretInputs(),
    vaultMaskedHint: '',
    editingSecret: false,
    vaultMessage: null,
    planning: false,
    syncing: false,
    syncProgress: null,
    preflight: null,
    plan: null,
    diffConfirmOpen: false,
    rollbackTarget: null,
    lastResult: null,
    actionError: null,
    overview: {
      targets: { schemaVersion: 1, targets: {} },
      ledger: {
        schemaVersion: 1,
        updatedAt: '2026-12-30T00:00:00.000Z',
        latest: null,
        history: [],
      },
      snapshots: { snapshots: [], totalBytes: 0 },
    },
    onSelectPlatform: () => undefined,
    onChangeForm: () => undefined,
    onChangeSecrets: () => undefined,
    onSaveTarget: () => undefined,
    onSaveSecret: () => undefined,
    onToggleEditSecret: () => undefined,
    onDeleteSecret: () => undefined,
    onCheckPlan: () => undefined,
    onOpenDiffConfirm: () => undefined,
    onCancelDiffConfirm: () => undefined,
    onConfirmSync: () => undefined,
    onOpenRollback: () => undefined,
    onCancelRollback: () => undefined,
    onConfirmRollback: () => undefined,
    onClearSnapshots: () => undefined,
    ...overrides,
  };
}

function findTagByAttr(html: string, attrName: string, attrValue: string): string {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<[^>]*${attrName}="${escaped}"[^>]*>`, 'u'));
  return match?.[0] ?? '';
}

function make401Response(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  setUiLanguage('zh-CN');
  vi.unstubAllGlobals();
});

describe('Wave 2 Studio UI audit fixes', () => {
  it('SUI-01: SettingsPage unifies saving/reapplying/themeSaving guards and conditional draft resets', () => {
    const src = readRepoFile('apps/studio/src/ui/routes/SettingsPage.tsx');
    expect(src).toContain(
      "const isSavingAny = status === 'saving' || reapplyingProtection || themeStatus === 'saving';",
    );
    expect(src).toContain('disabled={readOnly || isSavingAny}');
    expect(src).toContain('disabled={readOnly || isSavingAny || props.schemaVersion === 1}');
    expect(src).toContain('disabled={readOnly || props.schemaVersion === 1 || isSavingAny}');
    expect(src).toContain(
      'disabled={readOnly || props.schemaVersion === 1 || !themeDirty || isSavingAny}',
    );
    expect(src).not.toContain("disabled={readOnly || status === 'saving'}");
    expect(src).not.toContain(
      "disabled={readOnly || status === 'saving' || props.schemaVersion === 1}",
    );
    expect(src).not.toContain("disabled={readOnly || status === 'saving' || reapplyingProtection}");
    expect(src).toContain(
      'setEditedProtection((prev) => (prev === sentEditedProtection ? null : prev))',
    );
    expect(src).toContain('setEditedName((prev) => (prev === sentEditedName ? null : prev))');
    expect(src).toContain('setEditedTheme((prev) => (prev === sentEditedTheme ? null : prev))');
    expect(src).toContain('draftRevRef.current === startRev');
    expect(src).toContain('themeRevRef.current === startThemeRev');
    expect(src).toContain('nonThemeDirtyRef.current');
  });

  it('SUI-02 & SUI-08 & SUI-09: CollectionsView syncs collapse in effect, closes dialog & restores focus, and separates Select from label', () => {
    const src = readRepoFile('apps/studio/src/ui/features/collections/CollectionsView.tsx');
    const css = readRepoFile('apps/studio/src/ui/styles/collections.css');

    // SUI-02: render-time state sync queues pendingExpand before closing modals and flushes in useEffect
    expect(src).not.toContain('expandParentIfCollapsed(props.createParentId);');
    expect(src).not.toContain('lastReparentOpenRef');
    expect(src).not.toContain('lastReparentTargetRef');
    expect(src).toContain('queuePendingExpand(prev, props.createParentId)');
    expect(src).toContain('resolveReparentExpandTarget({');
    expect(src).toContain('flushedExpandSeqRef.current = flushPendingExpand({');

    // Behavioral check: reparent into collapsed parent triggers onToggleCollapse even after modal/target clear
    const toggled: string[] = [];
    const localExpanded: string[] = [];
    let pending = queuePendingExpand(null, '');
    expect(pending).toBeNull();

    // Reparent transition (true -> false, saved) resolves submitted target before clearing modal state
    const reparentTarget = resolveReparentExpandTarget({
      reparentModalOpen: true,
      submittedReparentTarget: 'col-parent-a',
      reparentDraft: 'col-draft',
    });
    expect(reparentTarget).toBe('col-parent-a');
    pending = queuePendingExpand(pending, reparentTarget!);
    let flushedSeq = flushPendingExpand({
      pendingExpand: pending,
      flushedSeq: 0,
      collapsedIds: new Set(['col-parent-a']),
      onToggleCollapse: (id) => {
        toggled.push(id);
      },
      onExpandLocal: (id) => {
        localExpanded.push(id);
      },
    });
    expect(toggled).toEqual(['col-parent-a']);
    // StrictMode / subsequent render with same seq must NOT double-toggle
    flushedSeq = flushPendingExpand({
      pendingExpand: pending,
      flushedSeq,
      collapsedIds: new Set(['col-parent-a']),
      onToggleCollapse: (id) => {
        toggled.push(id);
      },
      onExpandLocal: (id) => {
        localExpanded.push(id);
      },
    });
    expect(toggled).toEqual(['col-parent-a']);

    // Reparent fallback to reparentDraft when submittedReparentTarget is null; closed modal returns null
    expect(
      resolveReparentExpandTarget({
        reparentModalOpen: true,
        submittedReparentTarget: null,
        reparentDraft: 'col-draft',
      }),
    ).toBe('col-draft');
    expect(
      resolveReparentExpandTarget({
        reparentModalOpen: false,
        submittedReparentTarget: 'col-parent-a',
        reparentDraft: 'col-draft',
      }),
    ).toBeNull();

    // Create inside collapsed parent expands local state when uncontrolled
    pending = queuePendingExpand(pending, 'col-parent-b');
    flushedSeq = flushPendingExpand({
      pendingExpand: pending,
      flushedSeq,
      collapsedIds: new Set(['col-parent-b']),
      onExpandLocal: (id) => {
        localExpanded.push(id);
      },
    });
    expect(localExpanded).toEqual(['col-parent-b']);
    expect(flushedSeq).toBe(2);

    // SUI-08: NativeModalDialog closes dialog and restores opener focus on cleanup
    const modalIdx = src.indexOf('function NativeModalDialog');
    expect(modalIdx).toBeGreaterThan(-1);
    const modalSrc = src.slice(modalIdx, modalIdx + 1200);
    expect(modalSrc).toContain('const opener = document.activeElement');
    expect(modalSrc).toContain('element.close()');
    expect(modalSrc).toContain('opener.focus()');
    expect(modalSrc.indexOf('element.close()')).toBeLessThan(modalSrc.indexOf('opener.focus()'));

    // SUI-09: Select sits outside <label className="del-col-radio"> as a sibling
    expect(src).toContain('<div className="del-col-radio-row">');
    expect(css).toContain('.del-col-radio-row');
    const rowStart = src.indexOf('<div className="del-col-radio-row">');
    const rowEnd = src.indexOf('</div>', rowStart);
    const rowSlice = src.slice(rowStart, rowEnd);
    const labelClose = rowSlice.indexOf('</label>');
    const selectOpen = rowSlice.indexOf('<Select');
    expect(labelClose).toBeGreaterThan(-1);
    expect(selectOpen).toBeGreaterThan(labelClose);
  });

  it('SUI-03 & SUI-10 & SUI-12 (SettingsPage): hidden mirrors have aria-hidden/tabindex=-1, labels bind radiogroups, fold button drops aria-pressed, tablists own only tabs', () => {
    const html = renderToStaticMarkup(
      createElement(SettingsPage, {
        site: SAMPLE_SITE,
        schemaVersion: 2,
        client: createClientFixture(),
        onSave: () => Promise.resolve({ ok: true as const, value: { savedAt: '', revision: 1 } }),
      }),
    );

    // SUI-03
    const themeMirror = findTagByAttr(html, 'data-psb', 'settings-workbench-theme');
    expect(themeMirror).toContain('aria-hidden="true"');
    expect(themeMirror).toContain('tabindex="-1"');
    expect(html).not.toContain('for="settings-workbench-theme"');
    expect(html).toContain('id="settings-workbench-theme-label"');
    expect(findTagByAttr(html, 'data-psb', 'settings-workbench-theme-cards')).toContain(
      'aria-labelledby="settings-workbench-theme-label"',
    );

    // SUI-10
    const foldBtn = findTagByAttr(html, 'data-psb', 'settings-toggle-nav');
    expect(foldBtn).toContain('aria-expanded="true"');
    expect(foldBtn).not.toContain('aria-pressed=');

    // SUI-12
    const navTablists = [
      ...html.matchAll(
        /<div\b[^>]*class="settings-nav-group-tabs"[^>]*role="tablist"[^>]*>([\s\S]*?)<\/div>/gu,
      ),
    ];
    expect(navTablists).toHaveLength(2);
    for (const match of navTablists) {
      const inner = match[1] ?? '';
      expect(inner).not.toContain('role="separator"');
      expect(inner).not.toContain('settings-nav-group-label');
      expect(inner).toContain('role="tab"');
      expect(inner).toContain('aria-controls="set-sec-');
    }
    const settingsSrc = readRepoFile('apps/studio/src/ui/routes/SettingsPage.tsx');
    expect(settingsSrc).toContain("aria-orientation={navHorizontal ? 'horizontal' : 'vertical'}");
    expect(settingsSrc).toContain('handleSettingsTabKeyDown');
  });

  it('SUI-03 (AiHubPage & DeploySyncSection): all hidden mirror Selects are aria-hidden with tabindex=-1 and radiogroups use aria-labelledby', () => {
    const aiHtml = renderToStaticMarkup(
      createElement(
        RuntimeProvider,
        { value: DESKTOP_RUNTIME },
        createElement(AiHubPage, {
          client: createClientFixture(),
          readOnly: false,
          siteContext: {
            siteName: '临水映像',
            projectRoot: 'C:/demo/site',
            assetCount: 4,
            workCount: 2,
            collectionCount: 1,
            pageCount: 2,
            styleFamilyId: 'swiss-editorial',
            locales: ['zh-CN'],
          },
        }),
      ),
    );
    for (const dataPsb of [
      'ai-taste-spacing',
      'ai-taste-tone',
      'ai-taste-voice',
      'ai-taste-watermark',
    ]) {
      const trigger = findTagByAttr(aiHtml, 'data-psb', dataPsb);
      expect(trigger, `${dataPsb} trigger`).toContain('aria-hidden="true"');
      expect(trigger, `${dataPsb} trigger`).toContain('tabindex="-1"');
    }
    expect(aiHtml).not.toContain('for="taste-spacing"');
    expect(aiHtml).not.toContain('for="taste-tone"');
    expect(aiHtml).not.toContain('for="taste-voice"');
    expect(aiHtml).not.toContain('for="taste-watermark"');
    expect(findTagByAttr(aiHtml, 'data-psb', 'ai-taste-spacing-cards')).toContain(
      'aria-labelledby="taste-spacing-label"',
    );
    expect(findTagByAttr(aiHtml, 'data-psb', 'ai-taste-watermark-cards')).toContain(
      'aria-labelledby="taste-watermark-label"',
    );

    const aiSrc = readRepoFile('apps/studio/src/ui/features/ai-hub/AiHubPage.tsx');
    expect(aiSrc).not.toContain('htmlFor="ai-token-scope"');
    expect(aiSrc).not.toContain('htmlFor="ai-token-expiry"');
    expect(aiSrc).toContain('aria-labelledby="ai-token-scope-label"');
    expect(aiSrc).toContain('aria-labelledby="ai-token-expiry-label"');
    const tokenScopeIdx = aiSrc.indexOf('dataPsb="ai-token-scope-select"');
    const tokenExpiryIdx = aiSrc.indexOf('dataPsb="ai-token-expiry-select"');
    const tokenScopeTag = aiSrc.slice(
      Math.max(0, tokenScopeIdx - 120),
      aiSrc.indexOf('/>', tokenScopeIdx),
    );
    const tokenExpiryTag = aiSrc.slice(
      Math.max(0, tokenExpiryIdx - 120),
      aiSrc.indexOf('/>', tokenExpiryIdx),
    );
    expect(tokenScopeTag).toContain('ariaHidden');
    expect(tokenScopeTag).toContain('tabIndex={-1}');
    expect(tokenExpiryTag).toContain('ariaHidden');
    expect(tokenExpiryTag).toContain('tabIndex={-1}');

    const cfHtml = renderToStaticMarkup(
      createElement(DeploySyncView, makeDeployViewProps({ platform: 'cloudflare-pages' })),
    );
    const cfMirror = findTagByAttr(cfHtml, 'class', 'psb-select-trigger pub-sync-sr-mirror');
    expect(cfMirror).toContain('aria-hidden="true"');
    expect(cfMirror).toContain('tabindex="-1"');
    expect(cfHtml).toMatch(
      /role="radiogroup"[^>]*aria-labelledby="[^"]+-cf-env-label"|aria-labelledby="[^"]+-cf-env-label"[^>]*role="radiogroup"/u,
    );

    const ghHtml = renderToStaticMarkup(
      createElement(DeploySyncView, makeDeployViewProps({ platform: 'github-pages' })),
    );
    const ghMirror = findTagByAttr(ghHtml, 'class', 'psb-select-trigger pub-sync-sr-mirror');
    expect(ghMirror).toContain('aria-hidden="true"');
    expect(ghMirror).toContain('tabindex="-1"');
    expect(ghHtml).toMatch(
      /role="radiogroup"[^>]*aria-labelledby="[^"]+-gh-dir-label"|aria-labelledby="[^"]+-gh-dir-label"[^>]*role="radiogroup"/u,
    );
  });

  it('SUI-04: deploy-sync OSS AccessKey labels are localized across zh-TW, en, and ja', () => {
    const zhTW = deploySyncCopy('zh-TW').fields;
    expect(zhTW.ossAkId).toBe('存取金鑰編號（AccessKey ID）');
    expect(zhTW.ossAkSecret).toBe('存取金鑰（AccessKey Secret）');
    expect(zhTW.ossAkId).not.toContain('访问密钥');
    expect(zhTW.ossAkSecret).not.toContain('访问密钥');

    const en = deploySyncCopy('en').fields;
    expect(en.ossAkId).toBe('AccessKey ID');
    expect(en.ossAkSecret).toBe('AccessKey Secret');
    expect(en.ossAkId).not.toMatch(/[\u4e00-\u9fff\u3040-\u30ff]/u);
    expect(en.ossAkSecret).not.toMatch(/[\u4e00-\u9fff\u3040-\u30ff]/u);

    const ja = deploySyncCopy('ja').fields;
    expect(ja.ossAkId).toBe('アクセスキー ID（AccessKey ID）');
    expect(ja.ossAkSecret).toBe('アクセスキーシークレット（AccessKey Secret）');
    expect(ja.ossAkId).not.toContain('访问密钥');
    expect(ja.ossAkSecret).not.toContain('访问密钥');
  });

  it('SUI-05 & SUI-14: SSE recovery handles disconnected->connected, clears task refs on task.done/buffered completion, and closes proposals drawer only after allowed navigation', () => {
    const studioSrc = readRepoFile('apps/studio/src/ui/app/StudioApp.tsx');
    const publishSrc = readRepoFile('apps/studio/src/ui/features/publish/PublishPanel.tsx');

    expect(studioSrc).toContain(
      "(prevStatus === 'reconnecting' || prevStatus === 'disconnected') &&",
    );
    expect(studioSrc).toContain("event.type === 'task.done' || event.type === 'preview.ready'");
    expect(studioSrc).toContain(
      "buffered.some((event) => event.type === 'task.done' && event.taskId === id)",
    );

    expect(publishSrc).toContain(
      "const wasOffline = prevStatus === 'reconnecting' || prevStatus === 'disconnected';",
    );
    expect(publishSrc).toContain("if (event.type === 'task.done' && event.taskId === id)");
    expect(publishSrc).toContain('task.current = null;');

    // SUI-14: proposals drawer closes in onHashChange after BEFORE_ROUTE_CHANGE passes, and on same-hash navigate
    const onHashIdx = studioSrc.indexOf('const onHashChange =');
    const guardIdx = studioSrc.indexOf('BEFORE_ROUTE_CHANGE', onHashIdx);
    const closeIdx = studioSrc.indexOf('setProposalsDrawerOpen(false);', guardIdx);
    expect(closeIdx).toBeGreaterThan(guardIdx);
    expect(studioSrc).toContain(
      "if (typeof window !== 'undefined' && window.location.hash === hash)",
    );
  });

  it('SUI-06: use-dialog-focus excludes hidden/inert/display:none/visibility:hidden and permits external select popups', () => {
    const src = readRepoFile('apps/studio/src/ui/hooks/use-dialog-focus.ts');
    expect(src).toContain('[data-psb-select-popup="true"], [role="listbox"]');
    expect(src).toContain("el.hidden || el.closest('[hidden], [inert]') !== null");
    expect(src).toContain("style.display === 'none' || style.visibility === 'hidden'");
    expect(src).toContain('isInExternalSelectPopup(current, root)');
  });

  it('SUI-07: all secondary and primary clients tolerate throwing sessionStorage and normalize psb:session-expired emission', async () => {
    const events: string[] = [];
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('SecurityError');
      },
    });
    vi.stubGlobal('window', {
      dispatchEvent: (event: Event) => {
        events.push(event.type);
        return true;
      },
    });

    expect(readStoredTokenSafely('psb.studio.token')).toBeUndefined();
    expect(isSessionExpiredBody({ ok: false, errorKind: 'precondition', reason: 'session' })).toBe(
      true,
    );
    expect(
      isSessionExpiredBody({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'session' },
      }),
    ).toBe(true);
    expect(
      isSessionExpiredBody({
        ok: false,
        errorKind: 'precondition',
        precondition: { reason: 'auth-locked' },
      }),
    ).toBe(false);
    expect(emitIfSessionExpired(401, { ok: false, errorKind: 'internal', reason: 'session' })).toBe(
      false,
    );
    expect(events).toHaveLength(0);

    const directReasonFetch: typeof fetch = () =>
      Promise.resolve(make401Response({ ok: false, errorKind: 'precondition', reason: 'session' }));
    const nestedReasonFetch: typeof fetch = () =>
      Promise.resolve(
        make401Response({
          ok: false,
          errorKind: 'precondition',
          precondition: { reason: 'session' },
        }),
      );

    const unsubscribe = createHttpClient({ fetchImpl: directReasonFetch }).subscribe(
      () => undefined,
      { initialRetryMs: 5, maxRetryMs: 5 },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    unsubscribe();
    await createProposalsClient({ fetchImpl: directReasonFetch }).listProposals();
    await createPrototypeClient({ fetchImpl: nestedReasonFetch }).list();
    await createSafetyClient({ fetchImpl: directReasonFetch }).listTrash();
    await createTasteClient({ fetchImpl: nestedReasonFetch }).getTasteProfile();
    await createCollabClient({ fetchImpl: directReasonFetch }).status();
    await createOnboardingClient({ fetchImpl: nestedReasonFetch }).testMcpConnection();

    expect(events).toEqual([
      'psb:session-expired',
      'psb:session-expired',
      'psb:session-expired',
      'psb:session-expired',
      'psb:session-expired',
      'psb:session-expired',
      'psb:session-expired',
    ]);
  });

  it('SUI-10 (PreviewPage): rail fold button keeps aria-expanded without contradictory aria-pressed', () => {
    const html = renderToStaticMarkup(
      createElement(PreviewPage, {
        locale: 'zh-CN',
        probe: { state: 'ready' },
        build: { status: 'idle' },
        siteName: '临水映像',
        client: createClientFixture(),
        onBuild: () => undefined,
        onRefresh: () => undefined,
      }),
    );
    const foldBtn = findTagByAttr(html, 'data-psb', 'preview-toggle-rail');
    expect(foldBtn).toContain('aria-expanded="true"');
    expect(foldBtn).not.toContain('aria-pressed=');
  });

  it('SUI-12 (ServerOnboardingGate): tablist uses horizontal orientation, aria-controls, roving tabIndex, and tabpanel linkage', () => {
    const html = renderToStaticMarkup(
      createElement(ServerOnboardingGate, {
        client: createClientFixture(),
        onProjectReady: () => undefined,
        onLogout: () => Promise.resolve(),
      }),
    );
    expect(html).toContain('aria-orientation="horizontal"');
    expect(html).toContain('aria-controls="onboarding-panel-create"');
    expect(html).toContain('aria-controls="onboarding-panel-restore"');
    expect(html).toContain('id="onboarding-panel-create"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain('aria-labelledby="onboarding-tab-create"');
    const createTab = findTagByAttr(html, 'data-psb', 'onboarding-tab-create');
    const restoreTab = findTagByAttr(html, 'data-psb', 'onboarding-tab-restore');
    expect(createTab).toContain('tabindex="0"');
    expect(restoreTab).toContain('tabindex="-1"');
  });

  it('SUI-15: MediaHostPage routes Escape handling through useEscapeLayer', () => {
    const src = readRepoFile('apps/studio/src/ui/routes/MediaHostPage.tsx');
    expect(src).toContain('useEscapeLayer(trashTarget !== null, ESCAPE_LAYER_PRIORITY.modal,');
    expect(src).not.toContain("window.addEventListener('keydown', onKeyDown);");
  });

  it('SUI-16: MediaProtectionSection labels visible radiogroups instead of hidden mirror selects', () => {
    const normalizedProtection = normalizeMediaProtection(DEFAULT_MEDIA_PROTECTION);
    const html = renderToStaticMarkup(
      createElement(MediaProtectionSection, {
        value: {
          ...normalizedProtection,
          watermark: { ...normalizedProtection.watermark, enabled: true },
          exifFrame: { ...normalizedProtection.exifFrame, enabled: true },
        },
        disabled: false,
        siteAuthor: '林晚',
        sampleAsset: null,
        pngAssets: [],
        reapplying: false,
        reapplySummary: null,
        reapplyError: null,
        onChange: () => undefined,
        onSaveAndReapply: () => undefined,
      }),
    );
    expect(html).not.toContain('for="protection-wm-mode"');
    expect(html).not.toContain('for="protection-ef-theme"');
    expect(html).toContain('id="protection-wm-mode-label"');
    expect(html).toContain('id="protection-ef-theme-label"');
    expect(findTagByAttr(html, 'data-psb', 'protection-watermark-mode-cards')).toContain(
      'aria-labelledby="protection-wm-mode-label"',
    );
    expect(findTagByAttr(html, 'data-psb', 'protection-exif-theme-cards')).toContain(
      'aria-labelledby="protection-ef-theme-label"',
    );
  });

  it('SUI-17: messages proxy falls back recursively for missing nested keys without hiding translated siblings', () => {
    const enOverview = enMessages.overview as unknown as Record<string, Record<string, unknown>>;
    const countsLabels = enOverview['countsLabels']!;
    const descriptor = Object.getOwnPropertyDescriptor(countsLabels, 'pages');
    expect(descriptor).toBeDefined();
    setUiLanguage('en');
    try {
      delete countsLabels['pages'];
      expect(messages.overview.countsLabels.pages).toBe(zhCNMessages.overview.countsLabels.pages);
      expect(messages.overview.countsLabels.works).toBe(enMessages.overview.countsLabels.works);
      expect('pages' in messages.overview.countsLabels).toBe(true);
      expect(Object.keys(messages.overview.countsLabels)).toContain('pages');
    } finally {
      if (descriptor !== undefined) {
        Object.defineProperty(countsLabels, 'pages', descriptor);
      }
    }
  });
});
