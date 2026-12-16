import { localizedTrainerText, t } from "./i18n";
import { optionFavoriteScope } from "./runtime-options-model";
import type { TrainerRuntimeOption, TrainerRuntimeSnapshot } from "./types";

// Store menu identity only. Live values, location names, session IDs and the
// actual list of favorites stay out of this browser-side history.
export interface FavoriteMenu {
  appId: number;
  hash: string;
  entries: [string, string][];
}

export interface MigrationPreview {
  source: FavoriteMenu;
  items: { id: string; signature: string; label: string }[];
  existing: number;
  skipped: number;
}

const HISTORY_SIZE = 4;
const validId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 128 && id.trim() === id &&
  !/[\x00-\x1f\x7f]/u.test(id);

export function migrationSession(runtime: TrainerRuntimeSnapshot): string {
  const scope = optionFavoriteScope(runtime.app_id, runtime.trainer_sha256);
  if (!scope || runtime.app_id > 0xffffffff || !runtime.connected || !runtime.session_id) return "";
  return JSON.stringify([scope, runtime.epoch, runtime.session_id, runtime.ui_fingerprint]);
}

function signature(option: TrainerRuntimeOption): string {
  const labels = [option.labels.en, option.labels.zh_cn, option.labels.zh_tw]
    .map((value) => value?.trim().normalize("NFC") ?? "");
  if (option.kind === "unknown" || !labels.some(Boolean)) return "";
  return JSON.stringify([option.kind, option.value_type, option.value_apply_mode, ...labels]);
}

export function favoriteMenu(runtime: TrainerRuntimeSnapshot): FavoriteMenu {
  const counts = new Map<string, number>();
  for (const { id } of runtime.options) counts.set(id, (counts.get(id) ?? 0) + 1);
  const entries: FavoriteMenu["entries"] = [];
  for (const option of runtime.options) {
    if (!validId(option.id) || counts.get(option.id) !== 1) continue;
    const key = signature(option);
    if (key && key.length <= 4096) entries.push([option.id, key]);
  }
  return { appId: runtime.app_id, hash: runtime.trainer_sha256.trim().toLowerCase(), entries };
}

function validMenu(menu: FavoriteMenu, appId: number): boolean {
  return menu?.appId === appId && typeof menu.hash === "string" && /^[0-9a-f]{64}$/.test(menu.hash)
    && Array.isArray(menu.entries) && menu.entries.length > 0 && menu.entries.length <= 256
    && menu.entries.every((pair) => Array.isArray(pair) && pair.length === 2 && validId(pair[0])
      && typeof pair[1] === "string" && pair[1].length > 0 && pair[1].length <= 4096)
    && new Set(menu.entries.map(([id]) => id)).size === menu.entries.length;
}

export function rememberFavoriteMenu(storage: Storage, current: FavoriteMenu): FavoriteMenu[] {
  if (!validMenu(current, current.appId) || !optionFavoriteScope(current.appId, current.hash)) return [];
  const key = `trainerdeck.favorite-menus.v1:${current.appId}`;
  const raw = storage.getItem(key);
  let previous: FavoriteMenu[] = [];
  if (raw !== null) {
    try {
      previous = JSON.parse(raw);
      if (!Array.isArray(previous) || previous.length > HISTORY_SIZE ||
          !previous.every((menu) => validMenu(menu, current.appId)) ||
          new Set(previous.map((menu) => menu.hash)).size !== previous.length) throw new Error();
    } catch {
      throw new Error(t("本机旧版菜单记录无效，已保留原记录。", "Local menu history is invalid and was left unchanged."));
    }
  }
  const history = [current, ...previous.filter((old) => old.hash !== current.hash)].slice(0, HISTORY_SIZE);
  const next = JSON.stringify(history);
  if (raw !== next) storage.setItem(key, next);
  return history.slice(1);
}

export function favoriteIds(ids: string[]): Set<string> {
  if (!Array.isArray(ids) || ids.length > 512 || !ids.every(validId)) {
    throw new Error(t("收藏记录无效，请重新读取。", "Invalid favorites response. Reload and try again."));
  }
  return new Set(ids);
}

export function previewFavorites(
  source: FavoriteMenu, sourceIds: Set<string>, runtime: TrainerRuntimeSnapshot, targetIds: Set<string>,
): MigrationPreview {
  const target = favoriteMenu(runtime);
  if (!migrationSession(runtime) || !validMenu(source, target.appId) || source.hash === target.hash) {
    throw new Error(t("游戏或修改器版本已变化，请重新预览。", "The game or trainer changed. Open the preview again."));
  }
  const original = new Map(source.entries);
  const current = new Map(target.entries);
  const items: MigrationPreview["items"] = [];
  let existing = 0;
  for (const option of runtime.options) {
    const key = current.get(option.id);
    if (!sourceIds.has(option.id) || !key || key !== original.get(option.id)) continue;
    if (targetIds.has(option.id)) existing++;
    else items.push({ id: option.id, signature: key, label: localizedTrainerText(option.labels) || option.id });
  }
  return { source, items, existing, skipped: sourceIds.size - items.length - existing };
}
