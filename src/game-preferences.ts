import type { InstalledTrainer, SteamTarget, TrainerDeckSettings } from "./types";
import { t } from "./i18n";
import { suspendedLaunchOptions } from "./steam";

export type GamePreferences = Partial<Pick<TrainerDeckSettings,
  "auto_search_and_add" | "restore_input_on_qam_close">>;

const prefKey = (appId: number) => "trainerdeck.game.v1." + appId;

export function readGamePreferences(appId: number): GamePreferences {
  if (appId <= 0) return {};
  try {
    const raw = JSON.parse(localStorage.getItem(prefKey(appId)) ?? "{}");
    const prefs: GamePreferences = {};
    for (const key of ["auto_search_and_add", "restore_input_on_qam_close"] as const) {
      if (typeof raw?.[key] === "boolean") prefs[key] = raw[key];
    }
    return prefs;
  } catch {
    return { auto_search_and_add: false };
  }
}

export function storeGamePreferences(appId: number, prefs: GamePreferences) {
  if (Object.keys(prefs).length === 0) localStorage.removeItem(prefKey(appId));
  else localStorage.setItem(prefKey(appId), JSON.stringify(prefs));
}

interface Overview {
  appid?: number;
  app_type?: number;
  display_name?: string;
  sort_as?: string;
  rt_last_time_played_or_installed?: number;
}
interface GameStore {
  allApps?: Iterable<Overview>;
  mapApps?: Map<number, Overview>;
  GetAppOverviewByAppID?: (id: number) => Overview | null;
}

export function localGames(store: GameStore | undefined, query: string) {
  const term = query.trim().toLocaleLowerCase();
  const games = new Map<number, { id: number; name: string; last: number }>();
  const take = (row?: Overview | null) => {
    if (!row) return;
    const id = Number(row.appid);
    if (!Number.isInteger(id) || id <= 0 || id >= 2 ** 32 ||
        ![1, 0x40000000, 8].includes(Number(row.app_type))) return;
    const name = String(row.display_name || row.sort_as || "").trim();
    if (name && (String(id) === term || name.toLocaleLowerCase().includes(term))) {
      games.set(id, { id, name, last: Number(row.rt_last_time_played_or_installed) || 0 });
    }
  };
  try {
    const rows = store?.allApps ?? store?.mapApps?.values();
    if (rows && typeof rows[Symbol.iterator] === "function") {
      for (const row of rows) take(row);
    }
  } catch { /* Some Steam builds only expose lookup by ID. */ }
  if (/^\d{1,10}$/.test(term) && Number(term) > 0 && Number(term) < 2 ** 32) {
    try { take(store?.GetAppOverviewByAppID?.(Number(term))); } catch { /* list may be unavailable */ }
  }
  return [...games.values()].sort((a, b) => b.last - a.last || a.name.localeCompare(b.name)).slice(0, 12);
}

// Allow a retry after Steam accepted the write but the confirmation RPC failed.
export function launchChange(binding: InstalledTrainer, target: SteamTarget, suspend: boolean) {
  if (!binding.bound_at || binding.pending_confirmation || binding.app_id !== target.appId ||
      binding.target_type !== target.targetType || binding.launch_options_field !== target.launchOptionsField ||
      (target.targetType === "shortcut" && (!binding.shortcut_exe?.trim() ||
       binding.shortcut_exe.trim() !== target.shortcutExe?.trim())) ||
      typeof binding.original_launch_options !== "string" || !binding.applied_launch_options) {
    throw new Error(t("游戏或启动项已变化。请到故障恢复核对，未覆盖设置。",
      "Game or launch options changed. Check Recovery. Nothing was overwritten."));
  }
  const disabled = suspendedLaunchOptions(binding.original_launch_options, binding.executable);
  if (![binding.applied_launch_options, binding.original_launch_options, disabled].includes(target.launchOptions)) {
    throw new Error(t("启动项已变化，请先到故障恢复核对。",
      "Launch options changed. Check Recovery before continuing."));
  }
  return suspend ? disabled : binding.applied_launch_options;
}
