import { withTimeout } from "./async";
import { invokeTrainerOption, setTrainerOption, setTrainerOptionValue } from "./backend";
import { t } from "./i18n";
import type { TrainerRuntimeOption, TrainerRuntimeSnapshot as Snapshot } from "./types";

export type RuntimeCommand =
  | { kind: "toggle"; desired: boolean }
  | { kind: "value"; value: string; fromList?: boolean }
  | { kind: "action" };

export function matchesSession(expected: Snapshot, received: Snapshot | null) {
  return received !== null && received.app_id === expected.app_id &&
    received.epoch === expected.epoch && received.session_id === expected.session_id &&
    received.trainer_sha256 === expected.trainer_sha256;
}

// Revisions are monotonic for one app over the entire backend epoch, including reconnects.
export function acceptSnapshot(current: Snapshot | null, next: Snapshot, selected: number) {
  if (next.app_id !== selected) return current;
  if (!current || current.app_id !== selected) return next;
  if (current.epoch !== next.epoch) return current.epoch > next.epoch ? current : next;
  if (current.revision !== next.revision) return current.revision > next.revision ? current : next;
  if (matchesSession(current, next) && current.status === next.status &&
      current.connected === next.connected && current.message === next.message &&
      current.game_available === next.game_available) return current;
  return next;
}

export async function sendRuntimeCommand(
  runtime: Snapshot, option: TrainerRuntimeOption, command: RuntimeCommand,
): Promise<Snapshot> {
  const args = [runtime.app_id, runtime.session_id, option.id] as const;
  const revision = runtime.revision;
  const reply = command.kind === "toggle"
    ? setTrainerOption(...args, command.desired, revision)
    : command.kind === "value"
      ? setTrainerOptionValue(...args, command.value, option.value ?? "", revision, command.fromList === true)
      : invokeTrainerOption(...args, revision);
  // A staged value can require off, write and on. Each bridge phase has its
  // own four-second deadline. The outer bound also covers a lost Decky RPC.
  const snapshot = await withTimeout(reply, command.kind === "value" ? 16000 : 8000,
    t("操作尚未确认，请核对原生窗口或刷新状态后再试", "Unconfirmed. Check the native window or refresh before retrying."));
  if (!matchesSession(runtime, snapshot) || !snapshot.connected || snapshot.revision < revision) {
    throw new Error(t("会话已变化，无法确认操作", "Session changed. The command could not be confirmed."));
  }
  return snapshot;
}
