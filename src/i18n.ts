import type { LocalizedTrainerText } from "./types";

export type UiLanguage = "zh" | "en";

function normalizeLocale(locale: string | null | undefined): string {
  return String(locale ?? "").trim().toLowerCase().replace(/_/g, "-");
}

export function systemLocale(): string {
  if (typeof navigator === "undefined") {
    return "en";
  }
  return navigator.languages?.[0] || navigator.language || "en";
}

export function resolveUiLanguage(
  locale: string | null | undefined = systemLocale(),
): UiLanguage {
  const normalized = normalizeLocale(locale);
  return normalized === "zh" || normalized.startsWith("zh-") ? "zh" : "en";
}

export function t(
  chinese: string,
  english: string,
  locale: string | null | undefined = systemLocale(),
): string {
  return resolveUiLanguage(locale) === "zh" ? chinese : english;
}

export function runtimeErrorText(message: string, locale = systemLocale()): string {
  if (message === "choice-unavailable" || message === "所选项已失效，请重新选择或手动输入") {
    return t("所选项已失效，请重新选择。", "Selection unavailable. Choose again.", locale);
  }
  if (message === "ui-command-expired") {
    return t("操作在排队时已过期，未执行。请核对当前状态。", "The queued action expired before it ran. Check the current state.", locale);
  }
  return message;
}

export function localizedTrainerText(
  value: LocalizedTrainerText,
  locale: string | null | undefined = systemLocale(),
): string {
  const normalized = normalizeLocale(locale);
  if (
    /^zh-hant(?:-|$)/.test(normalized) ||
    normalized.startsWith("zh-tw") ||
    normalized.startsWith("zh-hk") ||
    normalized.startsWith("zh-mo")
  ) {
    return value.zh_tw || value.zh_cn || value.en || "";
  }
  if (resolveUiLanguage(normalized) === "zh") {
    return value.zh_cn || value.zh_tw || value.en || "";
  }
  return value.en || value.zh_cn || value.zh_tw || "";
}
