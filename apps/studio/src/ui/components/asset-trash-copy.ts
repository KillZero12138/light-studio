/**
 * 统一回收站四语文案与失败原因映射（独立纯数据/函数模块，保持组件文件热刷新纯净）。
 */
import { pickText, type Locale } from '../app/messages.js';

export interface TrashCopy {
  readonly heading: string;
  readonly localNotice: string;
  readonly refreshBtn: string;
  readonly tabAll: string;
  readonly tabAsset: string;
  readonly tabWork: string;
  readonly tabCollection: string;
  readonly tabPage: string;
  readonly kindAsset: string;
  readonly kindWork: string;
  readonly kindCollection: string;
  readonly kindPage: string;
  readonly loading: string;
  readonly empty: string;
  readonly emptyCategory: string;
  readonly fileMissing: string;
  readonly detachedCollections: (count: number) => string;
  readonly detachedWorks: (count: number) => string;
  readonly prevInNav: string;
  readonly restoreBtn: string;
  readonly restoringBtn: string;
  readonly purgeBtn: string;
  readonly confirmPurgeBtn: string;
  readonly purgingBtn: string;
  readonly cancelBtn: string;
  readonly restoredAssetNotice: string;
  readonly restoredWorkNotice: string;
  readonly restoredCollectionNotice: string;
  readonly restoredPageNotice: string;
  readonly promotedToRootSuffix: string;
  readonly navNotRestoredSuffix: string;
  readonly addressAdjustedSuffix: string;
  readonly purgedNotice: string;
  readonly errorLoad: string;
  readonly errorRestore: string;
  readonly errorMissingAsset: (count: number) => string;
  readonly jumpToAssetsBtn: string;
  readonly errorHomeProtected: string;
  readonly errorDetailPresetExists: string;
  readonly errorAlreadyExists: string;
  readonly errorLocked: string;
  readonly errorTargetExists: string;
  readonly errorFileMissing: string;
  readonly errorNotFound: string;
  readonly errorSingleAssetConflict: (conflictingWorkId?: string) => string;
  readonly skippedCollectionsSuffix: (count: number) => string;
  readonly skippedWorksSuffix: (count: number) => string;
  readonly errorPurge: string;
}

export const TRASH_COPY: Readonly<Record<Locale, TrashCopy>> = {
  'zh-CN': {
    heading: '回收站',
    localNotice: '回收站仅保存在本机项目目录中，切换设备或重新克隆仓库后不可用。',
    refreshBtn: '刷新列表',
    tabAll: '全部',
    tabAsset: '原片',
    tabWork: '作品',
    tabCollection: '合集',
    tabPage: '页面',
    kindAsset: '原片',
    kindWork: '作品',
    kindCollection: '合集',
    kindPage: '页面',
    loading: '正在读取回收站…',
    empty: '回收站为空',
    emptyCategory: '当前分类为空',
    fileMissing: '原文件缺失',
    detachedCollections: (n) => `原属 ${n} 个合集`,
    detachedWorks: (n) => `原含 ${n} 件作品`,
    prevInNav: '删除前在顶部导航中',
    restoreBtn: '恢复',
    restoringBtn: '恢复中…',
    purgeBtn: '彻底删除',
    confirmPurgeBtn: '确认彻底删除',
    purgingBtn: '删除中…',
    cancelBtn: '取消',
    restoredAssetNotice: '已恢复至原片库',
    restoredWorkNotice: '已恢复作品',
    restoredCollectionNotice: '已恢复合集',
    restoredPageNotice: '已恢复页面',
    promotedToRootSuffix: '（原上级已不存在，已自动移至顶层）',
    navNotRestoredSuffix: '（未自动挂回顶部导航，可在页面设置中按需开启）',
    addressAdjustedSuffix: '（已自动避开冲突网址）',
    purgedNotice: '已彻底删除',
    errorLoad: '读取回收站失败',
    errorRestore: '恢复失败',
    errorMissingAsset: (n) => `该作品引用的 ${n} 张原片不在照片库中，请先恢复对应原片`,
    jumpToAssetsBtn: '查看原片回收站',
    errorHomeProtected: '站点已有首页，无法重复恢复另一个首页',
    errorDetailPresetExists: '站点已有作品详情样板页，无法重复恢复',
    errorAlreadyExists: '项目中已存在相同编号的内容，无法重复恢复',
    errorLocked: '当前有其他操作正在写入站点，请稍后重试',
    errorTargetExists: '目标位置已存在同名文件，无法覆盖恢复',
    errorFileMissing: '回收站中的备份文件已缺失，无法恢复',
    errorNotFound: '未找到对应的回收站条目，请刷新列表后重试',
    errorSingleAssetConflict: (conflictingWorkId) =>
      conflictingWorkId !== undefined && conflictingWorkId.length > 0
        ? `这张原片当前已关联其他单图作品（${conflictingWorkId}），请先移出或替换该单图作品后再恢复`
        : '这张原片当前已关联其他单图作品，请先移出或替换该单图作品后再恢复',
    skippedCollectionsSuffix: (n) => `（有 ${n} 个关联已失效的合集未自动恢复）`,
    skippedWorksSuffix: (n) => `（有 ${n} 件关联已失效的作品未自动恢复）`,
    errorPurge: '彻底删除失败',
  },
  'zh-TW': {
    heading: '回收站',
    localNotice: '回收站僅保存在本機專案目錄中，更換裝置或重新下載儲存庫後無法使用。',
    refreshBtn: '重新整理',
    tabAll: '全部',
    tabAsset: '原片',
    tabWork: '作品',
    tabCollection: '合集',
    tabPage: '頁面',
    kindAsset: '原片',
    kindWork: '作品',
    kindCollection: '合集',
    kindPage: '頁面',
    loading: '正在讀取回收站…',
    empty: '回收站為空',
    emptyCategory: '目前分類為空',
    fileMissing: '原檔遺失',
    detachedCollections: (n) => `原屬 ${n} 個合集`,
    detachedWorks: (n) => `原含 ${n} 件作品`,
    prevInNav: '刪除前位於頂部導覽',
    restoreBtn: '還原',
    restoringBtn: '還原中…',
    purgeBtn: '徹底刪除',
    confirmPurgeBtn: '確認徹底刪除',
    purgingBtn: '刪除中…',
    cancelBtn: '取消',
    restoredAssetNotice: '已還原至原片庫',
    restoredWorkNotice: '已還原作品',
    restoredCollectionNotice: '已還原合集',
    restoredPageNotice: '已還原頁面',
    promotedToRootSuffix: '（原上層已不存在，已自動移至頂層）',
    navNotRestoredSuffix: '（未自動加回頂部導覽，可於頁面設定按需開啟）',
    addressAdjustedSuffix: '（已自動避開衝突網址）',
    purgedNotice: '已徹底刪除',
    errorLoad: '讀取回收站失敗',
    errorRestore: '還原失敗',
    errorMissingAsset: (n) => `此作品引用的 ${n} 張原片不在相片庫中，請先還原對應原片`,
    jumpToAssetsBtn: '前往原片分類',
    errorHomeProtected: '網站已有首頁，無法重複還原另一個首頁',
    errorDetailPresetExists: '網站已有作品詳情樣板頁，無法重複還原',
    errorAlreadyExists: '專案中已存在相同編號的內容，無法重複還原',
    errorLocked: '目前有其他操作正在寫入網站，請稍後再試',
    errorTargetExists: '目標位置已存在同名檔案，無法覆蓋還原',
    errorFileMissing: '回收站中的備份檔案已遺失，無法還原',
    errorNotFound: '找不到對應的回收站項目，請重新整理後再試',
    errorSingleAssetConflict: (conflictingWorkId) =>
      conflictingWorkId !== undefined && conflictingWorkId.length > 0
        ? `這張原片目前已關聯其他單圖作品（${conflictingWorkId}），請先移出或替換該單圖作品後再還原`
        : '這張原片目前已關聯其他單圖作品，請先移出或替換該單圖作品後再還原',
    skippedCollectionsSuffix: (n) => `（有 ${n} 個關聯已失效的合集未自動還原）`,
    skippedWorksSuffix: (n) => `（有 ${n} 件關聯已失效的作品未自動還原）`,
    errorPurge: '徹底刪除失敗',
  },
  en: {
    heading: 'Trash',
    localNotice:
      'Trash is stored locally in this project folder and is not synced across machines.',
    refreshBtn: 'Refresh',
    tabAll: 'All',
    tabAsset: 'Originals',
    tabWork: 'Works',
    tabCollection: 'Collections',
    tabPage: 'Pages',
    kindAsset: 'Original',
    kindWork: 'Work',
    kindCollection: 'Collection',
    kindPage: 'Page',
    loading: 'Loading trash…',
    empty: 'Trash is empty',
    emptyCategory: 'No items in this category',
    fileMissing: 'File missing',
    detachedCollections: (n) => `Previously in ${n} collection${n === 1 ? '' : 's'}`,
    detachedWorks: (n) => `${n} work${n === 1 ? '' : 's'} previously included`,
    prevInNav: 'Previously in top navigation',
    restoreBtn: 'Restore',
    restoringBtn: 'Restoring…',
    purgeBtn: 'Delete permanently',
    confirmPurgeBtn: 'Confirm delete',
    purgingBtn: 'Deleting…',
    cancelBtn: 'Cancel',
    restoredAssetNotice: 'Original restored to library',
    restoredWorkNotice: 'Work restored',
    restoredCollectionNotice: 'Collection restored',
    restoredPageNotice: 'Page restored',
    promotedToRootSuffix: ' (moved to top level because its parent no longer exists)',
    navNotRestoredSuffix: ' (not added back to top navigation automatically)',
    addressAdjustedSuffix: ' (URL adjusted to avoid conflict)',
    purgedNotice: 'Permanently deleted',
    errorLoad: 'Failed to load trash',
    errorRestore: 'Failed to restore item',
    errorMissingAsset: (n) =>
      `${n} original photo${n === 1 ? '' : 's'} referenced by this work ${n === 1 ? 'is' : 'are'} missing — restore them first`,
    jumpToAssetsBtn: 'Go to Originals',
    errorHomeProtected: 'Site already has a home page and cannot restore a second one',
    errorDetailPresetExists: 'Site already has a detail preset page and cannot restore another',
    errorAlreadyExists: 'An active item with the same ID already exists',
    errorLocked: 'Another operation is currently writing to this site; please retry shortly',
    errorTargetExists: 'A file already exists at the target path and cannot be overwritten',
    errorFileMissing: 'The trashed backup file is missing and cannot be restored',
    errorNotFound: 'Trash entry not found; please refresh the list',
    errorSingleAssetConflict: (conflictingWorkId) =>
      conflictingWorkId !== undefined && conflictingWorkId.length > 0
        ? `This photo is already linked to another active single work (${conflictingWorkId}). Remove or swap that work first before restoring.`
        : 'This photo is already linked to another active single work. Remove or swap that work first before restoring.',
    skippedCollectionsSuffix: (n) => ` (${n} stale collection link${n === 1 ? '' : 's'} skipped)`,
    skippedWorksSuffix: (n) => ` (${n} stale work link${n === 1 ? '' : 's'} skipped)`,
    errorPurge: 'Failed to delete permanently',
  },
  ja: {
    heading: 'ゴミ箱',
    localNotice: 'ゴミ箱はこの端末のプロジェクトフォルダ内にのみ保存されます。',
    refreshBtn: '再読込',
    tabAll: 'すべて',
    tabAsset: '原版',
    tabWork: '作品',
    tabCollection: 'コレクション',
    tabPage: 'ページ',
    kindAsset: '原版',
    kindWork: '作品',
    kindCollection: 'コレクション',
    kindPage: 'ページ',
    loading: 'ゴミ箱を読み込み中…',
    empty: 'ゴミ箱は空です',
    emptyCategory: 'この分類には項目がありません',
    fileMissing: '元ファイルなし',
    detachedCollections: (n) => `元のコレクション: ${n}件`,
    detachedWorks: (n) => `元の作品数: ${n}件`,
    prevInNav: '削除前はナビゲーションに表示',
    restoreBtn: '復元',
    restoringBtn: '復元中…',
    purgeBtn: '完全削除',
    confirmPurgeBtn: '完全削除を確定',
    purgingBtn: '削除中…',
    cancelBtn: 'キャンセル',
    restoredAssetNotice: '原版をライブラリーへ復元しました',
    restoredWorkNotice: '作品を復元しました',
    restoredCollectionNotice: 'コレクションを復元しました',
    restoredPageNotice: 'ページを復元しました',
    promotedToRootSuffix: '（親項目が存在しないため最上位へ復元しました）',
    navNotRestoredSuffix: '（上部ナビゲーションへは自動追加していません）',
    addressAdjustedSuffix: '（重複回避のためURLを調整しました）',
    purgedNotice: '完全に削除しました',
    errorLoad: 'ゴミ箱の読み込みに失敗しました',
    errorRestore: '復元に失敗しました',
    errorMissingAsset: (n) =>
      `この作品が参照する原版 ${n} 枚が不足しています。先に原版を復元してください`,
    jumpToAssetsBtn: '原版タブへ移動',
    errorHomeProtected: 'ホームページが既に存在するため復元できません',
    errorDetailPresetExists: '詳細テンプレートページが既に存在するため復元できません',
    errorAlreadyExists: '同じ ID の項目が既に存在します',
    errorLocked: '別の処理が書き込み中のため、しばらくしてから再試行してください',
    errorTargetExists: '復元先に同名ファイルが存在するため上書きできません',
    errorFileMissing: 'ゴミ箱内の元ファイルが失われているため復元できません',
    errorNotFound: '該当するゴミ箱項目が見つかりません。再読込してください',
    errorSingleAssetConflict: (conflictingWorkId) =>
      conflictingWorkId !== undefined && conflictingWorkId.length > 0
        ? `この原版写真はすでに別の単写真作品（${conflictingWorkId}）で使用されています。先にその作品を外すか写真を差し替えてから復元してください`
        : 'この原版写真はすでに別の単写真作品で使用されています。先にその作品を外すか写真を差し替えてから復元してください',
    skippedCollectionsSuffix: (n) => `（無効なコレクション参照 ${n} 件をスキップしました）`,
    skippedWorksSuffix: (n) => `（無効な作品参照 ${n} 件をスキップしました）`,
    errorPurge: '完全削除に失敗しました',
  },
};

export function resolveTrashRestoreFailureMessage(
  lang: Locale,
  errorKind: string,
  reason: string | undefined,
  conflictingWorkId?: string,
): string {
  const copy = pickText(TRASH_COPY, lang);
  if (errorKind === 'locked') {
    return copy.errorLocked;
  }
  if (reason === 'single-asset-conflict') {
    return copy.errorSingleAssetConflict(conflictingWorkId);
  }
  if (reason === 'already-exists') {
    return copy.errorAlreadyExists;
  }
  if (reason === 'target-exists') {
    return copy.errorTargetExists;
  }
  if (reason === 'file-missing') {
    return copy.errorFileMissing;
  }
  if (reason === 'not-found') {
    return copy.errorNotFound;
  }
  return copy.errorRestore;
}

export function resolveTrashPurgeFailureMessage(
  lang: Locale,
  errorKind: string,
  reason: string | undefined,
): string {
  const copy = pickText(TRASH_COPY, lang);
  if (errorKind === 'locked') {
    return copy.errorLocked;
  }
  if (reason === 'not-found') {
    return copy.errorNotFound;
  }
  return copy.errorPurge;
}
