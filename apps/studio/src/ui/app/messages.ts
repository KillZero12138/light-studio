/**
 * Studio 界面文案门面（Facade）。
 *
 * 实际语言状态管理与 4 语翻译表拆分在 `../i18n/locale-store.ts` 与 `../i18n/messages/*.ts`：
 * - 支持 `zh-CN` / `zh-TW` / `en` / `ja`（标准 BCP-47，与 `@psb/i18n` 对齐）
 * - 支持运行期即时切换与多端持久化（URL `?lang=` → localStorage → 桌面壳偏好 → 系统语言 → `zh-CN`）
 * - 保留深层 `Proxy` 出口（`messages` / `errorKindLabels`）与模块级 `workEditorMessages`，
 *   保证既有组件无需改动调用方式即可随 `useUiLanguage()` 实时更新。
 */

import type { ErrorKind } from '../data/types.js';
import {
  formatLocaleList,
  isSupportedLocale,
  listSeparator,
  LOCALES,
  LOCALE_NATIVE_NAMES,
  pickText,
  resolveLocale,
  resolveUiLanguage,
  setUiLanguage,
  SOURCE_LOCALE,
  subscribeUiLanguage,
  UI_LOCALE_STORAGE_KEY,
  uiLanguage,
  useUiLanguage,
} from '../i18n/locale-store.js';
import type {
  Locale,
  ResolveUiLanguageOptions,
  SetUiLanguageOptions,
  StudioLang,
} from '../i18n/locale-store.js';
import { enErrorKindLabels, enMessages, enWorkEditorMessages } from '../i18n/messages/en.js';
import { jaErrorKindLabels, jaMessages, jaWorkEditorMessages } from '../i18n/messages/ja.js';
import { zhCNMessages, zhErrorKindLabels, zhWorkEditorMessages } from '../i18n/messages/zh-CN.js';
import type {
  ErrorKindMessages,
  StudioMessages,
  StudioMessagesShape,
  UiMessages,
  WorkEditorMessages,
} from '../i18n/messages/zh-CN.js';
import {
  zhTWErrorKindLabels,
  zhTWMessages,
  zhTWWorkEditorMessages,
} from '../i18n/messages/zh-TW.js';

export {
  enErrorKindLabels,
  enMessages,
  enWorkEditorMessages,
  formatLocaleList,
  isSupportedLocale,
  jaErrorKindLabels,
  jaMessages,
  jaWorkEditorMessages,
  listSeparator,
  LOCALES,
  LOCALE_NATIVE_NAMES,
  pickText,
  resolveLocale,
  resolveUiLanguage,
  setUiLanguage,
  SOURCE_LOCALE,
  subscribeUiLanguage,
  UI_LOCALE_STORAGE_KEY,
  uiLanguage,
  useUiLanguage,
  zhCNMessages,
  zhErrorKindLabels,
  zhTWErrorKindLabels,
  zhTWMessages,
  zhTWWorkEditorMessages,
  zhWorkEditorMessages,
};
export type {
  ErrorKindMessages,
  Locale,
  ResolveUiLanguageOptions,
  SetUiLanguageOptions,
  StudioLang,
  StudioMessages,
  StudioMessagesShape,
  UiMessages,
  WorkEditorMessages,
};

/** `{name}` 形占位符的唯一插值实现；缺键保留 `{name}` 原样，方便发现漏传。 */
export function interpolate(
  template: string,
  params: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => {
    const value = params[key];
    return value === undefined ? match : String(value);
  });
}

const TABLES: Readonly<Record<Locale, UiMessages>> = {
  'zh-CN': zhCNMessages,
  'zh-TW': zhTWMessages,
  en: enMessages,
  ja: jaMessages,
};

const ERROR_KIND_TABLES: Readonly<Record<Locale, ErrorKindMessages>> = {
  'zh-CN': zhErrorKindLabels,
  'zh-TW': zhTWErrorKindLabels,
  en: enErrorKindLabels,
  ja: jaErrorKindLabels,
};

type LangTable = Record<string | symbol, unknown>;

function asLangTable(value: unknown): LangTable | null | undefined {
  return value !== null && typeof value === 'object' ? (value as LangTable) : undefined;
}

function localizePath(
  getNode: () => LangTable | null | undefined,
  getFallback: () => LangTable | null | undefined,
): unknown {
  const holder: LangTable = {};
  return new Proxy(holder, {
    get(_target, key) {
      const node = getNode();
      const fallback = getFallback();
      const rawValue = node !== null && node !== undefined ? node[key] : undefined;
      if (rawValue !== undefined) {
        return localizeValue(
          rawValue,
          () => asLangTable(getNode()?.[key]),
          () => asLangTable(getFallback()?.[key]),
        );
      }
      const fallbackValue = fallback !== null && fallback !== undefined ? fallback[key] : undefined;
      if (fallbackValue === undefined) {
        return undefined;
      }
      return localizeValue(
        fallbackValue,
        () => asLangTable(getNode()?.[key]),
        () => asLangTable(getFallback()?.[key]),
      );
    },
    has(_target, key) {
      return getNode()?.[key] !== undefined || getFallback()?.[key] !== undefined;
    },
    ownKeys() {
      const merged = new Set<string | symbol>([
        ...Reflect.ownKeys(getFallback() ?? {}),
        ...Reflect.ownKeys(getNode() ?? {}),
      ]);
      return Array.from(merged);
    },
    getOwnPropertyDescriptor(_target, key) {
      const node = getNode();
      const descriptor =
        node !== null && node !== undefined
          ? Reflect.getOwnPropertyDescriptor(node, key)
          : undefined;
      if (descriptor !== undefined) {
        return { ...descriptor, configurable: true };
      }
      const fallback = getFallback();
      const fbDescriptor =
        fallback !== null && fallback !== undefined
          ? Reflect.getOwnPropertyDescriptor(fallback, key)
          : undefined;
      return fbDescriptor === undefined ? undefined : { ...fbDescriptor, configurable: true };
    },
  });
}

function localizeValue(
  value: unknown,
  getChild: () => LangTable | null | undefined,
  getFallbackChild: () => LangTable | null | undefined,
): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return localizePath(getChild, getFallbackChild);
  }
  return value;
}

/** 界面文案动态代理：读取时实时转向当前语言表，缺键逐级回退 `zh-CN`。 */
export const messages: UiMessages = new Proxy({} as UiMessages, {
  get(_target, key: string | symbol): unknown {
    const lang = uiLanguage();
    const table = TABLES[lang] as unknown as LangTable;
    const value = table[key];
    if (value !== undefined) {
      return localizeValue(
        value,
        () => asLangTable((TABLES[uiLanguage()] as unknown as LangTable)[key]),
        () => asLangTable((zhCNMessages as unknown as LangTable)[key]),
      );
    }
    if (import.meta.env.DEV === true) {
      console.warn(`[studio:i18n] ${String(key)} 在 ${lang} 表里缺键，回退 zh-CN`);
    }
    const fallback = (zhCNMessages as unknown as LangTable)[key];
    return localizeValue(
      fallback,
      () => asLangTable((TABLES[uiLanguage()] as unknown as LangTable)[key]),
      () => asLangTable((zhCNMessages as unknown as LangTable)[key]),
    );
  },
});

/** `errorKind` → 界面提示（按当前语言动态读取）。 */
export const errorKindLabels: Readonly<Record<ErrorKind, string>> = new Proxy(zhErrorKindLabels, {
  get(_target, key: string): string {
    const table = ERROR_KIND_TABLES[uiLanguage()] as Record<string, string>;
    return table[key] ?? zhErrorKindLabels[key as ErrorKind];
  },
});

/** 作品编辑页四语文案表（按显式 `Locale` 索引，缺键由组件回退）。 */
export const workEditorMessages: Readonly<Record<Locale, WorkEditorMessages>> = {
  'zh-CN': zhWorkEditorMessages,
  'zh-TW': zhTWWorkEditorMessages,
  en: enWorkEditorMessages,
  ja: jaWorkEditorMessages,
};
