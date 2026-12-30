import { describe, expect, it } from 'vitest';

import * as skillCli from '../../../packages/skill-cli/src/index.js';

describe('@psb/skill-cli W16 S6 shared read exports', () => {
  it('exposes the tolerant content reader used by Studio v2 state projection', () => {
    expect(typeof skillCli.loadContentTolerant).toBe('function');
  });

  it('PDR-02: exposes buildMultiLocaleGatewayHtml for Studio web-release reuse', () => {
    expect(typeof skillCli.buildMultiLocaleGatewayHtml).toBe('function');
    const html = skillCli.buildMultiLocaleGatewayHtml({
      siteName: 'Demo',
      defaultLocale: 'zh-CN',
      locales: ['zh-CN', 'en'],
    });
    expect(html).toContain('./zh-CN/index.html');
    expect(html).toContain('./en/index.html');
  });
});
