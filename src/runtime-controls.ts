import type { TrainerRuntimeOption, TrainerRuntimeSnapshot } from "./types";

type NumericOption = Pick<TrainerRuntimeOption,
  "kind" | "value_controllable" | "value_type" | "value_apply_mode" |
  "minimum" | "maximum" | "step"
>;

// Work in integer units so repeated increments do not accumulate binary
// rounding noise. Decline values that cannot round-trip at the chosen scale.
function decimalPlaces(value: number): number {
  const [mantissa, exponent = "0"] = String(value).split("e");
  return Math.max(0, (mantissa.split(".")[1]?.length ?? 0) - Number(exponent));
}

export function stepRuntimeValue(
  option: NumericOption,
  draft: string,
  direction: -1 | 1,
): string | null {
  const integer = option.value_type === "integer";
  if (!option.value_controllable || option.kind === "select" ||
      option.value_apply_mode === "none" || (!integer && option.value_type !== "number")) {
    return null;
  }
  const text = draft.trim();
  if (text.length > 200 || !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text)) {
    return null;
  }
  const value = Number(text);
  const step = option.step ?? (integer ? 1 : 0.1);
  if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0 ||
      (integer && (!Number.isSafeInteger(value) || !Number.isSafeInteger(step)))) {
    return null;
  }
  const withinRange = (n: number) =>
    (option.minimum === undefined || n >= option.minimum) &&
    (option.maximum === undefined || n <= option.maximum);
  if (!withinRange(value)) return null;
  const scale = 10 ** Math.max(decimalPlaces(value), decimalPlaces(step));
  const units = Math.round(value * scale);
  const increment = Math.round(step * scale);
  const result = units + direction * increment;
  if (!Number.isSafeInteger(units) || units / scale !== value ||
      !Number.isSafeInteger(increment) || increment / scale !== step ||
      !Number.isSafeInteger(result)) return null;
  const next = result / scale;
  return next !== value && withinRange(next) ? String(next) : null;
}

// Keep just one navigation hint in memory. It must not survive a new game
// session or select a control from a different trainer build.
let lastFocus: { session: string; id: string } | undefined;

export function runtimeFocusSession(
  runtime: Pick<TrainerRuntimeSnapshot, "app_id" | "trainer_sha256" | "session_id">,
): string {
  return runtime.session_id && runtime.app_id > 0
    ? JSON.stringify([runtime.app_id, runtime.trainer_sha256.toLowerCase(), runtime.session_id])
    : "";
}

export function rememberRuntimeFocus(session: string, id: string): void {
  if (session && id) lastFocus = { session, id };
}

export function preferredRuntimeFocus(session: string, visibleIds: string[]): string | undefined {
  if (lastFocus?.session === session && visibleIds.includes(lastFocus.id)) return lastFocus.id;
  return visibleIds[0];
}
