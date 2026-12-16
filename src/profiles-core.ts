import { localizedTrainerText, t } from "./i18n";
import { optionFavoriteScope } from "./runtime-options-model";
import type { TrainerRuntimeOption as Option, TrainerRuntimeSnapshot as Snapshot } from "./types";

export interface ProfileItem {
  id: string;
  signature: string;
  value?: string;
}

export interface TrainerProfile {
  scope: string;
  name: string;
  items: ProfileItem[];
}

export type ProfileOperation = "apply" | "pause" | "resume";
export interface ProfileChange {
  item: ProfileItem;
  label: string;
  previous: boolean;
  previousValue?: string;
  writeValue: boolean;
}

export function profileScope(snapshot: Snapshot): string {
  return optionFavoriteScope(snapshot.app_id, snapshot.trainer_sha256);
}

export function profileSession(snapshot: Snapshot): string {
  const scope = profileScope(snapshot);
  return scope && snapshot.session_id
    ? JSON.stringify([scope, snapshot.epoch, snapshot.session_id, snapshot.ui_fingerprint])
    : "";
}

function validText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit
    && value.trim() === value && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function validValue(option: Option, value: unknown): value is string {
  if (!validText(value, 200)) return false;
  if (option.value_type === "text") return true;
  if (option.value_type !== "number" && option.value_type !== "integer") return false;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return false;
  const number = Number(value);
  return Number.isFinite(number)
    && (option.value_type !== "integer" || (/^[+-]?\d+$/.test(value) && Number.isSafeInteger(number)))
    && (option.minimum === undefined || number >= option.minimum)
    && (option.maximum === undefined || number <= option.maximum);
}

function sameValue(option: Option, value?: string): boolean {
  return option.value === value || (value !== undefined && validValue(option, option.value)
    && option.value_type !== "text" && Number(option.value) === Number(value));
}

// Explicitly allow stateful controls only. No action, picker or invoke-mode
// value has a path into the batch executor, including via edited storage.
function signature(option: Option): string {
  if (!option.controllable || typeof option.active !== "boolean" || option.action_controllable
    || option.pending || option.action_pending || option.value_pending || !validText(option.id, 128)) return "";
  if (option.kind === "toggle") {
    if (option.value_controllable || option.value_apply_mode !== "none" || option.value_type !== "none") return "";
  } else if ((option.kind !== "toggle_with_input" && option.kind !== "toggle_with_input_adjustment")
    || !option.value_controllable || option.value_apply_mode !== "stage_then_toggle"
    || !validValue(option, option.value)) return "";
  return JSON.stringify([option.id, option.kind, option.value_type, option.value_apply_mode,
    option.minimum, option.maximum, option.step, option.labels.en, option.labels.zh_cn, option.labels.zh_tw]);
}

export function enabledItems(snapshot: Snapshot): ProfileItem[] {
  if (!snapshot.connected || !snapshot.game_available || !profileSession(snapshot)) return [];
  const result: ProfileItem[] = [];
  for (const option of snapshot.options) {
    if (option.active !== true) continue;
    const key = signature(option);
    if (key) result.push({ id: option.id, signature: key, value: option.value_controllable ? option.value : undefined });
  }
  return result;
}

function checkItems(items: ProfileItem[]): void {
  if (!Array.isArray(items) || !items.length || items.length > 256
    || items.some((item) => !item || !validText(item.id, 128) || typeof item.signature !== "string"
      || !item.signature || (item.value !== undefined && !validText(item.value, 200)))
    || new Set(items.map((item) => item.id)).size !== items.length) {
    throw new Error(t("方案内容无效，请重新保存", "Invalid profile. Save a new copy."));
  }
}

function storageKey(scope: string): string {
  if (!/^[1-9]\d*:[0-9a-f]{64}$/.test(scope)) {
    throw new Error(t("尚未识别游戏或修改器版本", "Game or trainer version unavailable."));
  }
  return `trainerdeck.profiles.v1:${scope}`;
}

export function readProfiles(storage: Storage, scope: string): TrainerProfile[] {
  const raw = storage.getItem(storageKey(scope));
  if (raw === null) return [];
  try {
    const profiles: TrainerProfile[] = JSON.parse(raw);
    if (!Array.isArray(profiles)) throw new Error();
    const names = new Set<string>();
    for (const profile of profiles) {
      if (profile.scope !== scope || !validText(profile.name, 48) || names.has(profile.name)) throw new Error();
      names.add(profile.name);
      checkItems(profile.items);
    }
    return profiles;
  } catch {
    throw new Error(t("无法读取本地方案，原数据已保留", "Cannot read local profiles. Existing data was preserved."));
  }
}

export function saveProfile(storage: Storage, snapshot: Snapshot, input: string): TrainerProfile[] {
  const name = input.trim();
  if (!validText(name, 48)) throw new Error(t("方案名称请输入 1 至 48 个字符", "Enter a name of 1 to 48 characters."));
  const scope = profileScope(snapshot);
  const profiles = readProfiles(storage, scope);
  if (profiles.some((profile) => profile.name === name)) {
    throw new Error(t("已有同名方案，请更换名称", "That name is already in use."));
  }
  const items = enabledItems(snapshot);
  if (!items.length) throw new Error(t("当前没有已开启的可保存项目", "No enabled options can be saved."));
  checkItems(items);
  profiles.unshift({ name, scope, items });
  storage.setItem(storageKey(scope), JSON.stringify(profiles));
  return profiles;
}

export function deleteProfile(storage: Storage, profile: TrainerProfile): TrainerProfile[] {
  const profiles = readProfiles(storage, profile.scope);
  const index = profiles.findIndex((stored) => JSON.stringify(stored) === JSON.stringify(profile));
  if (index === -1) throw new Error(t("方案已变化，请重新打开", "The profile changed. Reopen it."));
  profiles.splice(index, 1);
  storage.setItem(storageKey(profile.scope), JSON.stringify(profiles));
  return profiles;
}

function matchingOption(snapshot: Snapshot, item: ProfileItem): Option | undefined {
  const matches = snapshot.options.filter((option) => option.id === item.id);
  const option = matches[0];
  if (matches.length !== 1 || !item.signature || signature(option) !== item.signature) return;
  return option.kind === "toggle"
    ? (item.value === undefined ? option : undefined)
    : (validValue(option, item.value) ? option : undefined);
}

export function restorableItems(snapshot: Snapshot, items: ProfileItem[]): ProfileItem[] {
  return items.filter((item) => {
    const option = matchingOption(snapshot, item);
    return option?.active === false && (item.value === undefined || sameValue(option, item.value));
  });
}

function conflict(label: string): Error {
  return new Error(t(`“${label}”已变化或暂不可用，请重新检查`, `“${label}” changed or is unavailable. Review again.`));
}

export function prepareChanges(snapshot: Snapshot, mode: ProfileOperation, items: ProfileItem[]): ProfileChange[] {
  checkItems(items);
  const changes: ProfileChange[] = [];
  for (const item of items) {
    const option = matchingOption(snapshot, item);
    if (!option) throw conflict(item.id);
    const label = localizedTrainerText(option.labels) || item.id;
    const valueChanged = item.value !== undefined && !sameValue(option, item.value);
    if (mode !== "apply" && valueChanged) throw conflict(label);
    if (option.active === (mode !== "pause") && !valueChanged) continue;
    changes.push({ item, label, previous: option.active === true, previousValue: option.value,
      writeValue: mode === "apply" && valueChanged });
  }
  return changes;
}

interface BatchClient {
  read(app: number): Promise<Snapshot>;
  toggle(app: number, session: string, id: string, active: boolean, revision: number): Promise<Snapshot>;
  write(app: number, session: string, id: string, value: string, old: string, revision: number): Promise<Snapshot>;
  current(): boolean;
  publish(snapshot: Snapshot): void;
  confirmed(item: ProfileItem, snapshot: Snapshot): void;
}

export function assertSameSession(start: Snapshot, now: Snapshot): void {
  if (!profileSession(start) || profileSession(start) !== profileSession(now)
    || !now.connected || !now.game_available || !Number.isSafeInteger(now.revision)
    || now.revision < start.revision) {
    throw new Error(t("游戏或修改器会话已变化，请重新打开面板", "Game or trainer session changed. Reopen the panel."));
  }
}

export async function executeChanges(
  start: Snapshot, mode: ProfileOperation, changes: ProfileChange[], client: BatchClient,
): Promise<void> {
  assertSameSession(start, start);
  const desired = mode !== "pause";
  let previous = start;
  const checkCurrent = () => {
    if (!client.current()) throw new Error(t("已停止后续操作", "Remaining changes stopped."));
  };
  for (const change of changes) {
    checkCurrent();
    const latest = await client.read(start.app_id);
    checkCurrent();
    assertSameSession(previous, latest);
    client.publish(latest);
    const { item, label } = change;
    const option = matchingOption(latest, item);
    // Use the state shown at confirmation as a guard against manual edits,
    // while taking the newest revision for every individual RPC.
    if (!option || option.active !== change.previous || option.value !== change.previousValue) throw conflict(label);
    const args = [latest.app_id, latest.session_id, item.id] as const;
    const writeValue = mode === "apply" && item.value !== undefined && !sameValue(option, item.value);
    checkCurrent();
    const result = writeValue
      ? await client.write(...args, item.value!, option.value!, latest.revision)
      : await client.toggle(...args, desired, latest.revision);
    assertSameSession(latest, result);
    const confirmed = matchingOption(result, item);
    if (result.revision <= latest.revision || !confirmed || confirmed.active !== desired
      || (item.value !== undefined && !sameValue(confirmed, item.value))) {
      throw new Error(t(`未能确认“${label}”的结果`, `Could not confirm “${label}”.`));
    }
    previous = result;
    client.confirmed(item, result);
    if (client.current()) client.publish(result);
  }
}
