/**
 * 作品路由分发器（`#/works/:id`）：
 * - 若全局快照已有 `knownKind`（single / series），首帧零延迟直接挂载对应编辑器；
 * - 若快照暂缺该作品（刚新建的组照尚未同步，或因 schema 错误落入 `state.problems` 的坏组照），
 *   先读 `GET /api/content/work/:id` 的 `frontmatter.kind` 判定真实类型，防止把组照误送进单图编辑器。
 */
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';

import { pickText, useUiLanguage, workEditorMessages } from '../../app/messages.js';
import { useStudioClient } from '../../data/context.js';
import type { AssetSummaryView, WorkSummaryView } from '../../data/types.js';
import { SeriesEditorPage } from '../series-editor/SeriesEditorPage.js';
import { WorkEditorPage } from './WorkEditorPage.js';

export interface WorkRouteDispatcherProps {
  readonly workId: string;
  readonly knownKind?: 'single' | 'series' | undefined;
  readonly assets: readonly AssetSummaryView[];
  readonly works: readonly WorkSummaryView[];
  readonly sourceLocale?: string | undefined;
  readonly locales?: readonly string[] | undefined;
  readonly readOnly?: boolean | undefined;
  readonly onSaved?: (() => void) | undefined;
  readonly onDissolved?: ((workId: string) => void) | undefined;
}

export function WorkRouteDispatcher(props: WorkRouteDispatcherProps): ReactElement {
  const client = useStudioClient();
  const uiLang = useUiLanguage();
  const [probed, setProbed] = useState<{
    readonly workId: string;
    readonly kind: 'single' | 'series';
  } | null>(null);

  useEffect(() => {
    if (props.knownKind !== undefined) {
      return;
    }
    let alive = true;
    void client
      .getWorkContent(props.workId)
      .then((res) => {
        if (!alive) {
          return;
        }
        const detected: 'single' | 'series' =
          res.ok && res.value.frontmatter['kind'] === 'series' ? 'series' : 'single';
        setProbed({ workId: props.workId, kind: detected });
      })
      .catch(() => {
        if (!alive) {
          return;
        }
        setProbed({ workId: props.workId, kind: 'single' });
      });
    return () => {
      alive = false;
    };
  }, [client, props.knownKind, props.workId]);

  const effectiveKind =
    props.knownKind ?? (probed !== null && probed.workId === props.workId ? probed.kind : null);

  if (effectiveKind === null) {
    const weMsg = pickText(workEditorMessages, uiLang);
    return (
      <div className="ed-shell" data-psb="work-route-probing">
        <div className="ed-state-box" data-psb="work-loading">
          <p className="media-empty-title">{weMsg.loading}</p>
        </div>
      </div>
    );
  }

  if (effectiveKind === 'series') {
    return (
      <SeriesEditorPage
        assets={props.assets}
        locales={props.locales}
        onDissolved={props.onDissolved}
        onSaved={props.onSaved}
        readOnly={props.readOnly === true}
        sourceLocale={props.sourceLocale}
        workId={props.workId}
      />
    );
  }

  return (
    <WorkEditorPage
      assets={props.assets}
      locales={props.locales}
      onSaved={props.onSaved}
      readOnly={props.readOnly === true}
      sourceLocale={props.sourceLocale}
      workId={props.workId}
      works={props.works}
    />
  );
}
