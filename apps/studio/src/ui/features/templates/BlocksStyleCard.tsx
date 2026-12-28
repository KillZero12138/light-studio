import type { ReactElement } from 'react';
import { SurfaceCard } from '@psb/ui-kit';
import { pickText, useUiLanguage, type Locale } from '../../app/messages.js';
import type { SiteView } from '../../data/types.js';
import { blockText } from '../page-editor/block-editor-messages.js';

const STYLE_FAMILY_LABELS: Readonly<Record<string, Readonly<Record<Locale, string>>>> = {
  'swiss-editorial': {
    'zh-CN': '瑞士杂志风',
    'zh-TW': '瑞士雜誌風',
    en: 'Swiss Editorial',
    ja: 'スイス・エディトリアル',
  },
  'soft-minimal': {
    'zh-CN': '柔和极简风',
    'zh-TW': '柔和極簡風',
    en: 'Soft Minimal',
    ja: 'ソフト・ミニマル',
  },
  'black-gold': {
    'zh-CN': '黑金',
    'zh-TW': '黑金',
    en: 'Black & Gold',
    ja: 'ブラック＆ゴールド',
  },
};

export function BlocksStyleCard(props: {
  readonly site: SiteView;
  readonly schemaVersion?: number;
  readonly flat?: boolean;
}): ReactElement {
  const lang = useUiLanguage();
  const text = blockText(lang);
  const isLegacyV1 =
    props.schemaVersion !== undefined
      ? props.schemaVersion === 1
      : props.site.styleFamily == null && props.site.preset !== undefined;

  const familyId = props.site.styleFamily?.id;
  const familyLabelMap = familyId !== undefined ? STYLE_FAMILY_LABELS[familyId] : undefined;
  const displayStyleName =
    familyLabelMap !== undefined
      ? pickText(familyLabelMap, lang)
      : (familyId ??
        (isLegacyV1 ? (props.site.preset ?? text.unknown) : text.noDefaultStyleFamily));

  const body = (
    <>
      <div className="psb-style-family-card">
        <p className="psb-style-family-value">{displayStyleName}</p>
        <div className="psb-style-family-actions">
          <a className="psb-button psb-button--secondary psb-button--sm" href="#/pages">
            {text.openPages}
          </a>
        </div>
      </div>
      {isLegacyV1 ? <p className="psb-hint">{text.legacy}</p> : null}
    </>
  );

  if (props.flat === true) {
    return (
      <section className="psb-st-subsection" data-psb="blocks-style-section">
        <div className="psb-st-subhead">
          <h3 className="psb-st-subhead-label">{text.style}</h3>
        </div>
        {body}
      </section>
    );
  }

  return <SurfaceCard title={text.style}>{body}</SurfaceCard>;
}
