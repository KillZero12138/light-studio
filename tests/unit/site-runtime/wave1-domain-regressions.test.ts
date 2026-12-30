import { chromium } from '@playwright/test';
import { describe, expect, it } from 'vitest';

import { createBlockPageView, resolvePageBlocks } from '../../../packages/compose/src/index.js';
import type { BlockSourceSnapshot, PageV2 } from '../../../packages/core-schema/src/index.js';
import {
  LIGHTBOX_CSS,
  LIGHTBOX_SCRIPT_SOURCE,
  renderBlockPage,
} from '../../../packages/site-runtime/src/index.js';
import { hash, page, snapshot as baseSnapshot } from '../compose/block-helpers.js';

function stripExports(source: string): string {
  return source.replace(/\bexport\s+(?=(?:function|const|let|class)\b)/g, '');
}

describe('wave1 domain site-runtime regressions', () => {
  it('PT-73: neutralBlock sets target="_blank" only for http(s) URLs, not mailto: or tel:', () => {
    const emptyPage: PageV2 = page([]);
    const snap: BlockSourceSnapshot = {
      ...baseSnapshot([emptyPage]),
      project: {
        ...baseSnapshot([emptyPage]).project,
        site: {
          ...baseSnapshot([emptyPage]).project.site,
          locales: ['zh'],
          sourceLocale: 'zh',
        },
      },
      resources: [],
    };
    const resolved = resolvePageBlocks(emptyPage, snap, {
      locale: 'zh',
      purpose: 'review',
      sha256Hex: hash,
    });
    const baseView = createBlockPageView(snap, resolved);
    const view = {
      ...baseView,
      resolved: {
        ...baseView.resolved,
        blocks: [
          {
            instanceId: 'I1',
            source: 'system' as const,
            blockId: 'system.legacy-module',
            variantId: 'default',
            blockVersion: '1.0.0',
            params: {},
            state: 'ready' as const,
            diagnostics: [],
            dependencies: baseView.resolved.dependencies,
            inputDigest: baseView.resolved.dependencies.digest,
            inputs: {
              'entry-0': {
                type: 'links' as const,
                value: { title: '官网入口', href: 'https://example.com/' },
                count: 1,
                status: 'ready' as const,
                acknowledgementDigest: baseView.resolved.dependencies.digest,
                dependencies: baseView.resolved.dependencies,
              },
              'entry-1': {
                type: 'links' as const,
                value: { title: '邮件入口', href: 'mailto:entry@example.com' },
                count: 1,
                status: 'ready' as const,
                acknowledgementDigest: baseView.resolved.dependencies.digest,
                dependencies: baseView.resolved.dependencies,
              },
              contacts: {
                type: 'links' as const,
                value: [
                  { label: '官网', href: 'https://example.com/' },
                  { label: '邮箱', href: 'mailto:hello@example.com' },
                  { label: '电话', href: 'tel:+8613800138000' },
                ],
                count: 3,
                status: 'ready' as const,
                acknowledgementDigest: baseView.resolved.dependencies.digest,
                dependencies: baseView.resolved.dependencies,
              },
            },
          },
        ],
      },
    };
    const rendered = renderBlockPage({
      page: view,
      bundles: [],
      purpose: 'review',
      sha256Hex: hash,
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;

    const html = rendered.value.rendered.html;
    expect(html).toContain(
      '<a href="https://example.com/" target="_blank" rel="noopener noreferrer">官网入口</a>',
    );
    expect(html).toContain('<a href="mailto:entry@example.com">邮件入口</a>');
    expect(html).toContain(
      '<a href="https://example.com/" target="_blank" rel="noopener noreferrer">官网</a>',
    );
    expect(html).toContain('<a href="mailto:hello@example.com">邮箱</a>');
    expect(html).toContain('<a href="tel:+8613800138000">电话</a>');
  });

  it('PT-52 & PT-53: lightbox allows non-image anchor text navigation and adds keyboard attrs to dynamically mounted images', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const tab = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      const svgBody =
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="#446"/></svg>';
      await tab.route('https://example.local/photo.svg', async (route) => {
        await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svgBody });
      });
      await tab.route('https://example.local/', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: `<!doctype html>
            <html lang="en">
            <head><style>${LIGHTBOX_CSS}</style></head>
            <body>
              <section id="sec-anchor" data-psb-lightbox="1">
                <a id="card-link" href="#navigated">
                  <img id="card-img" src="photo.svg" alt="Card" data-psb-lb-src="photo.svg" style="width:120px;height:80px;display:block">
                  <span id="card-text">About</span>
                </a>
                <div data-psb-media>
                  <a id="outer-media-link" href="#outer-nav">
                    <span id="outer-text">Read more</span>
                    <img id="outer-img" src="photo.svg" alt="Outer" data-psb-lb-src="photo.svg" style="width:120px;height:80px;display:block">
                  </a>
                </div>
                <a id="inner-media-link" href="#inner-nav">
                  <div id="inner-media-box" data-psb-media style="width:140px;height:100px;padding:10px">
                    <img id="inner-media-img" src="photo.svg" alt="Inner" data-psb-lb-src="photo.svg" style="width:120px;height:80px;display:block">
                  </div>
                  <span id="inner-media-text">Details</span>
                </a>
              </section>
              <section id="sec-dynamic" data-psb-lightbox="1"></section>
              <script type="module">${stripExports(LIGHTBOX_SCRIPT_SOURCE)}</script>
            </body>
            </html>`,
        });
      });
      await tab.goto('https://example.local/');

      // Wait for initial enhancement (confirms module loaded)
      await tab.waitForFunction(() => document.querySelector('#card-img') !== null);

      // PT-52: clicking sibling text inside <a> must navigate instead of opening lightbox
      await tab.click('#card-text');
      await tab.waitForFunction(() => location.hash === '#navigated');
      expect(await tab.locator('.psb-lb-overlay').count()).toBe(0);

      // PT-52: clicking text when [data-psb-media] wraps <a> must still navigate
      await tab.click('#outer-text');
      await tab.waitForFunction(() => location.hash === '#outer-nav');
      expect(await tab.locator('.psb-lb-overlay').count()).toBe(0);

      // PT-52: clicking sibling text next to inner [data-psb-media] must navigate
      await tab.click('#inner-media-text');
      await tab.waitForFunction(() => location.hash === '#inner-nav');
      expect(await tab.locator('.psb-lb-overlay').count()).toBe(0);

      // PT-52: clicking the actual <img> inside <a> opens lightbox
      await tab.click('#card-img');
      await tab.waitForSelector('.psb-lb-overlay.is-open');
      await tab.keyboard.press('Escape');
      await tab.waitForFunction(() => document.querySelector('.psb-lb-overlay') === null);

      // PT-52: clicking inner [data-psb-media] frame area (outside <img>) opens lightbox
      await tab.click('#inner-media-box', { position: { x: 4, y: 4 } });
      await tab.waitForSelector('.psb-lb-overlay.is-open');
      await tab.keyboard.press('Escape');
      await tab.waitForFunction(() => document.querySelector('.psb-lb-overlay') === null);

      // PT-53: dynamically appended img gets tabindex, role="button", and aria-label
      const dynAttrs = await tab.evaluate(async () => {
        const sec = document.querySelector('#sec-dynamic')!;
        const img = document.createElement('img');
        img.id = 'dyn-img';
        img.alt = 'Dynamic sunset';
        img.src = 'photo.svg';
        img.setAttribute('data-psb-lb-src', 'photo.svg');
        sec.appendChild(img);
        await new Promise((r) => setTimeout(r, 20));
        return {
          tabindex: img.getAttribute('tabindex'),
          role: img.getAttribute('role'),
          ariaLabel: img.getAttribute('aria-label'),
        };
      });
      expect(dynAttrs).toEqual({
        tabindex: '0',
        role: 'button',
        ariaLabel: 'Dynamic sunset',
      });

      // PT-53: keyboard Enter opens lightbox on dynamically mounted image
      await tab.focus('#dyn-img');
      await tab.keyboard.press('Enter');
      await tab.waitForSelector('.psb-lb-overlay.is-open');
    } finally {
      await browser.close();
    }
  });
});
