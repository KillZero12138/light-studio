import { describe, expect, it } from 'vitest';

import { collectBlockReferences } from '../../../packages/compose/src/index.js';
import { checkBlockDeletion } from '../../../packages/checks/src/index.js';
import { instance, page, snapshot } from '../compose/block-helpers.js';

describe('block deletion guards', () => {
  it('guards assets, fixed works, followed collections and linked instances across pages', () => {
    const first = page([
      instance({
        type: 'collection',
        collectionId: 'C1',
        includeDescendants: false,
        selection: 'all',
      }),
      instance({ type: 'works', workIds: ['W2'] }, { instanceId: 'I2' }),
    ]);
    const second = page(
      [
        instance(
          {
            type: 'links',
            entries: [
              {
                label: { zh: '链接' },
                target: { type: 'block-anchor', pageId: 'P1', instanceId: 'I2' },
              },
            ],
          },
          { instanceId: 'I3' },
        ),
      ],
      'P2',
    );
    const input = snapshot([first, second]);
    const refs = collectBlockReferences(input.pages);
    expect(
      checkBlockDeletion(input, refs, { kind: 'asset', id: 'A1' }).map((item) => item.code),
    ).toContain('media.delete_blocked_by_reference');
    expect(
      checkBlockDeletion(input, refs, { kind: 'work', id: 'W2' }).map((item) => item.code),
    ).toContain('block.binding_missing');
    expect(
      checkBlockDeletion(input, refs, { kind: 'collection', id: 'C1' }).map((item) => item.code),
    ).toEqual(['collection.delete_blocked_by_page', 'collection.has_children']);
    expect(
      checkBlockDeletion(input, refs, { kind: 'instance', id: 'I2', pageId: 'P1' }),
    ).toMatchObject([{ target: { kind: 'page', id: 'P2' } }]);
    expect(checkBlockDeletion(input, refs, { kind: 'instance', id: 'I2', pageId: 'P2' })).toEqual(
      [],
    );
  });

  it('allows instance removal after links are handled without mutating works or recipes', () => {
    const first = page([instance()]);
    const input = snapshot([first]);
    const before = JSON.stringify(input);
    expect(
      checkBlockDeletion(input, collectBlockReferences(input.pages), {
        kind: 'instance',
        pageId: 'P1',
        id: 'I1',
      }),
    ).toEqual([]);
    expect(JSON.stringify(input)).toBe(before);
    expect(
      collectBlockReferences([page([instance({ type: 'text', value: { zh: 'W2' } })])]),
    ).toEqual([]);
  });

  it('W-08：collectBlockReferences 与 checkBlockDeletion 捕获 blockLink 对作品、页面和区块锚点的引用', () => {
    const targetPage = page([instance(undefined, { instanceId: 'I_TARGET' })], 'P2');
    const hostPage = page(
      [
        instance(undefined, {
          instanceId: 'I_WORK_LINK',
          bindings: {},
          blockLink: { type: 'work', workId: 'W2' },
        }),
        instance(undefined, {
          instanceId: 'I_ANCHOR_LINK',
          bindings: {},
          blockLink: { type: 'block-anchor', pageId: 'P2', instanceId: 'I_TARGET' },
        }),
      ],
      'P1',
    );
    const input = snapshot([hostPage, targetPage]);
    const refs = collectBlockReferences(input.pages);
    expect(refs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pageId: 'P1',
          instanceId: 'I_WORK_LINK',
          inputName: 'blockLink',
          kind: 'work',
          entityId: 'W2',
        }),
        expect.objectContaining({
          pageId: 'P1',
          instanceId: 'I_ANCHOR_LINK',
          inputName: 'blockLink',
          kind: 'page',
          entityId: 'P2',
        }),
        expect.objectContaining({
          pageId: 'P1',
          instanceId: 'I_ANCHOR_LINK',
          inputName: 'blockLink',
          kind: 'instance',
          entityId: 'I_TARGET',
          targetPageId: 'P2',
        }),
      ]),
    );
    expect(
      checkBlockDeletion(input, refs, { kind: 'work', id: 'W2' }).map((d) => d.code),
    ).toContain('block.binding_missing');
    expect(
      checkBlockDeletion(input, refs, { kind: 'instance', id: 'I_TARGET', pageId: 'P2' }),
    ).toMatchObject([{ code: 'block.binding_missing', target: { kind: 'page', id: 'P1' } }]);
  });
});
