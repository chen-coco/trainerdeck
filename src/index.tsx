import {
  addEventListener,
  definePlugin,
  removeEventListener,
  routerHook,
  toaster,
} from "@decky/api";
import {
  ButtonItem,
  DialogButton,
  Dropdown,
  Focusable,
  Navigation,
  PanelSection,
  PanelSectionRow,
  staticClasses,
  TextField,
  ToggleField,
} from "@decky/ui";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { FaBolt, FaExclamationCircle } from "react-icons/fa";

import { withTimeout } from "./async";
import { decideAutomaticAdd } from "./automatic-add";
import {
  bindTrainer,
  confirmTrainerBinding,
  setBindingSuspended,
  downloadTrainer,
  getBinding,
  getBackendStatus,
  getSettings,
  getTrainerRuntime,
  invokeTrainerOption,
  prepareTrainerBridge,
  setTrainerOption,
  setTrainerOptionValue,
} from "./backend";
import { GamePicker, GameSettings } from "./game-picker";
import { launchChange, readGamePreferences, storeGamePreferences } from "./game-preferences";
import type { GamePreferences } from "./game-preferences";
import { searchFlingTrainersMany } from "./fling";
import { localizedTrainerText, t } from "./i18n";
import { LIBRARY_ROUTE, TrainerLibrary } from "./library";
import { Diagnostics } from "./diagnostics";
import { FavoriteMigration } from "./favorite-migration";
import { TrainerProfiles } from "./profiles";
import { stepRuntimeValue } from "./runtime-controls";
import { RuntimeOptionsPanel } from "./runtime-options";
import { qamInputRecoveryController } from "./input-recovery";
import {
  cancelInputRecoverySession,
  registerInputRecoveryUi,
  requestInputRecoveryTransition,
  unregisterInputRecoveryUi,
} from "./input-recovery-route";
import {
  buildTrainerLaunchOptions,
  currentRunningAppId,
  hasCheatDeckLaunchConfiguration,
  readAppDetails,
  readAppSummary,
  recoverTrainerLaunchOptions,
  resolveManualSteamSearchPlan,
  writeLaunchOptionsSafely,
} from "./steam";
import {
  DEFAULT_SETTINGS,
  SETTINGS_CHANGED_EVENT,
  SETTINGS_ROUTE,
  TrainerDeckSettingsPage,
} from "./settings";
import {
  RECOVERY_ROUTE,
  restoreTrainerLaunchBinding,
  TrainerDeckRecoveryPage,
} from "./recovery";
import type {
  InstalledTrainer,
  BackendStatus,
  SteamTarget,
  TrainerDeckSettings,
  TrainerEntry,
  TrainerRuntimeOption,
  TrainerRuntimeSnapshot,
} from "./types";

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }
  return String(error);
}

function notify(title: string, body: string): void {
  toaster.toast({ title, body, duration: 5000 });
}

function SmallNote({ children }: { children: string }) {
  return (
    <div style={{ fontSize: "12px", lineHeight: 1.35, opacity: 0.78 }}>
      {children}
    </div>
  );
}

function launchOptionsBeforeBinding(
  details: SteamTarget,
  binding: InstalledTrainer | null,
): string {
  if (!binding) {
    return details.launchOptions;
  }
  const recordedTargetType = binding.target_type === "steam" ||
      binding.target_type === "shortcut"
    ? binding.target_type
    : null;
  if (recordedTargetType && recordedTargetType !== details.targetType) {
    throw new Error(t(
      "当前 AppID 的目标类型与已有绑定不一致；请先恢复并解除旧绑定",
      "The current AppID type does not match its existing binding. Restore and remove the old binding first.",
    ));
  }
  if (
    recordedTargetType === "shortcut" &&
    binding.shortcut_exe?.trim() &&
    binding.shortcut_exe.trim() !== details.shortcutExe?.trim()
  ) {
    throw new Error(t(
      "非 Steam 快捷方式的可执行文件已变化；请先恢复并解除旧绑定",
      "The Non-Steam shortcut executable has changed. Restore and remove the old binding first.",
    ));
  }
  const managedExecutables = [
    binding.managed_launch_executable || "",
    ...(binding.candidate_launch_executables || []),
  ];
  const recover = (launchOptions: string) =>
    recoverTrainerLaunchOptions(
      launchOptions,
      managedExecutables,
      binding.original_launch_options,
      binding.applied_launch_options || "",
    );
  const recordedField = binding.launch_options_field === "app" ||
      binding.launch_options_field === "shortcut"
    ? binding.launch_options_field
    : null;

  if (recordedField) {
    const recordedOptions = recordedField === "app"
      ? details.appLaunchOptions
      : details.shortcutLaunchOptions;
    if (recordedOptions === undefined) {
      throw new Error(t(
        "Steam 没有返回旧绑定使用的启动项字段；为避免覆盖原设置，请先使用“一键恢复启动项”处理旧绑定",
        "Steam did not return the launch option field used by the old binding. Use launch option recovery first to avoid overwriting existing settings.",
      ));
    }
    const recovered = recover(recordedOptions);
    if (recordedField !== details.launchOptionsField && recovered.changed) {
      throw new Error(t(
        "检测到旧绑定使用另一种启动项字段；请先使用“一键恢复启动项”清理旧绑定，再重新添加修改器",
        "The old binding uses a different launch option field. Recover the old binding before adding the trainer again.",
      ));
    }
    return recordedField === details.launchOptionsField
      ? recovered.launchOptions
      : details.launchOptions;
  }

  if (details.targetType === "shortcut") {
    const appRecovery = recover(details.appLaunchOptions);
    const shortcutRecovery = details.shortcutLaunchOptions === undefined
      ? null
      : recover(details.shortcutLaunchOptions);
    const appOwned = appRecovery.changed;
    const shortcutOwned = Boolean(shortcutRecovery?.changed);
    if (appOwned && shortcutOwned) {
      throw new Error(t(
        "普通启动项和快捷方式启动项中都检测到旧绑定；请先使用“一键恢复启动项”逐项确认并清理",
        "An old binding was found in both regular and shortcut launch options. Use launch option recovery to review and clean each one first.",
      ));
    }
    const ownedField = appOwned ? "app" : shortcutOwned ? "shortcut" : null;
    if (ownedField && ownedField !== details.launchOptionsField) {
      throw new Error(t(
        "检测到旧版绑定使用另一种启动项字段；请先使用“一键恢复启动项”清理旧绑定，再重新添加修改器",
        "A legacy binding uses a different launch option field. Recover the old binding before adding the trainer again.",
      ));
    }
    if (details.launchOptionsField === "app") {
      return appRecovery.launchOptions;
    }
    return shortcutRecovery?.launchOptions ?? details.launchOptions;
  }

  return recover(details.appLaunchOptions).launchOptions;
}

const REQUIRED_RUNTIME_CAPABILITIES = [
  "action_command_v1",
  "value_command_v1",
  "value_command_receipt_v1",
  "trainer_window_visible_v1",
  "auto_return_confirmation_v1",
  "localized_widget_fallback_v1",
  "nonblocking_ui_commands_v1",
  "independent_heartbeat_v1",
  "selection_snapshot_v2",
] as const;

function RuntimeOptionRow({
  option,
  disabled,
  connected,
  gameAvailable,
  onToggle,
  onValue,
  onAction,
}: {
  option: TrainerRuntimeOption;
  disabled: boolean;
  connected: boolean;
  gameAvailable: boolean;
  onToggle: (desired: boolean) => void;
  onValue: (value: string) => Promise<boolean>;
  onAction: () => void;
}) {
  type Edit = { value: string; fromList: boolean };
  const [edit, setEdit] = useState<Edit | null>(null);
  const latestEdit = useRef<Edit | null>(null);
  const submitting = useRef(false);
  const composing = useRef(false);
  const draft = edit?.value ?? option.value ?? "";
  const [focused, setFocused] = useState(false);
  const [gamepadFocused, setGamepadFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [tooltipPinned, setTooltipPinned] = useState(false);
  const [validationError, setValidationError] = useState("");
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const label = localizedTrainerText(option.labels) || option.id;
  const tooltip = localizedTrainerText(option.tooltips);
  const hasSelect = option.kind === "select";
  const hasToggle = !hasSelect && option.controllable && option.active !== null;
  const hasValue = option.value_controllable && (
    !hasSelect || (option.value_type === "text" && option.value_apply_mode === "invoke")
  );
  const editableChoice = hasSelect && hasValue && option.choice_editable === true;
  const choices = option.choice_status === "unavailable" ? [] : option.choices ?? [];
  const canChoose = hasSelect && hasValue && choices.length > 0;
  const hasEditor = hasValue && (!hasSelect || editableChoice || canChoose);
  const hasAction = !hasSelect && option.action_controllable && !hasToggle && !hasValue;
  const valueIsNumeric = option.value_type !== "text";
  const rowDisabled =
    disabled ||
    !connected ||
    (hasSelect && !hasEditor) ||
    option.pending ||
    option.value_pending ||
    option.action_pending ||
    !gameAvailable;
  const tooltipVisible =
    Boolean(tooltip) &&
    (focused || gamepadFocused || hovered || tooltipPinned);
  const tooltipColor =
    option.tooltip_style === "important" ? "#ff6b73" : "#66c0f4";

  useEffect(() => {
    // Keep the actual picker/input in view while Steam's keyboard is open.
    if (hasSelect || (!focused && !gamepadFocused) || !tooltip) {
      return;
    }
    const timer = window.setTimeout(() => {
      tooltipRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [focused, gamepadFocused, hasSelect, tooltip]);

  const updateEdit = (next: Edit | null) => {
    // Steam can deliver the last input event and button click in the same render.
    latestEdit.current = next;
    setEdit(next);
    setValidationError("");
  };
  const validateValue = (value: string, fromList: boolean): string => {
    if (!value) {
      return hasSelect
        ? editableChoice
          ? t("请输入名称或数值", "Enter a name or value")
          : t("请从列表中选择", "Choose from the list")
        : t("请输入数值", "Enter a value");
    }
    if (value.includes("\0")) return t("输入含有无效字符", "Invalid character in input");
    if (value.length > 200) return t("输入内容过长", "The value is too long");
    // A list entry removed during editing must not silently become free text.
    if (hasSelect && (fromList || !editableChoice) && !choices.includes(value)) {
      return editableChoice
        ? t("所选项已失效，请重新选择或手动输入", "Selection unavailable. Choose again or type a value.")
        : t("请从列表中选择", "Choose from the list");
    }
    if (!valueIsNumeric) {
      return "";
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return t("请输入有效数字", "Enter a valid number");
    }
    if (option.value_type === "integer" && !Number.isInteger(numeric)) {
      return t("该项目只接受整数", "This option only accepts whole numbers");
    }
    if (option.minimum !== undefined && numeric < option.minimum) {
      return t(
        `不能小于 ${option.minimum}`,
        `Cannot be less than ${option.minimum}`,
      );
    }
    if (option.maximum !== undefined && numeric > option.maximum) {
      return t(
        `不能大于 ${option.maximum}`,
        `Cannot be greater than ${option.maximum}`,
      );
    }
    return "";
  };

  const submitValue = async () => {
    if (rowDisabled || !hasEditor || submitting.current || composing.current) return;
    const current = latestEdit.current;
    const value = (current?.value ?? option.value ?? "").trim();
    const error = validateValue(value, current?.fromList === true);
    setValidationError(error);
    if (error) return;
    submitting.current = true;
    try {
      // The final RPC result can arrive without a rendered pending frame. On
      // success resume following the native control, even when it was cleared.
      if (await onValue(value) && latestEdit.current === current) updateEdit(null);
    } finally {
      submitting.current = false;
    }
  };

  const labelNode = (
    <span style={{ alignItems: "center", display: "inline-flex", gap: "7px" }}>
      <span>{label}</span>
      {tooltip && (
        <FaExclamationCircle
          aria-label={t("此修改项有说明", "This trainer option has a description")}
          color={tooltipColor}
          title={tooltip}
        />
      )}
    </span>
  );
  const rangeDescription = [
    option.minimum !== undefined
      ? t(`最小 ${option.minimum}`, `Minimum ${option.minimum}`)
      : "",
    option.maximum !== undefined
      ? t(`最大 ${option.maximum}`, `Maximum ${option.maximum}`)
      : "",
    option.step !== undefined ? t(`步长 ${option.step}`, `Step ${option.step}`) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const actionLabel = hasSelect
    ? option.id === "save_location"
      ? t("保存", "Save")
      : option.id === "teleport"
        ? t("传送", "Teleport")
        : t("应用", "Apply")
    : option.value_apply_mode === "invoke" ? t("执行", "Run") : t("应用", "Apply");
  const choiceError = hasSelect && hasEditor
    ? validateValue(draft.trim(), edit?.fromList === true)
    : "";
  const choiceHint = () => {
    if (!hasSelect) return "";
    if (option.choice_status === "unavailable") {
      return editableChoice
        ? t("无法读取列表，仍可手动输入。", "List unavailable. You can still type a value.")
        : t("无法读取列表，请在原修改器中查看。", "List unavailable. Check the trainer window.");
    }
    if (option.choice_status === "partial") {
      return editableChoice
        ? t("只读到部分选项，也可手动输入。", "Some options are missing. You can also type a value.")
        : t("只读到部分选项，请在原修改器中查看完整列表。", "Check the trainer window for the full list.");
    }
    if (!choices.length) {
      return editableChoice
        ? t("列表为空，请手动输入名称或数值。", "The list is empty. Enter a name or value.")
        : t("列表为空，暂时没有可选项。", "There are no options to choose from yet.");
    }
    return "";
  };
  const hint = choiceHint();
  const showSteps = hasEditor && !hasSelect &&
    (option.value_type === "integer" || option.value_type === "number") &&
    option.value_apply_mode !== "none" &&
    (option.step === undefined || (Number.isFinite(option.step) && option.step > 0));
  const adjustDraft = (direction: -1 | 1) => {
    if (rowDisabled || !showSteps || submitting.current || composing.current) return;
    const value = stepRuntimeValue(option, latestEdit.current?.value ?? option.value ?? "", direction);
    if (value !== null) updateEdit({ value, fromList: false });
  };
  const description =
    (hasSelect ? "" : validationError) ||
    option.action_error ||
    option.value_error ||
    option.error ||
    (option.action_pending
      ? t("正在执行修改器动作…", "Running trainer action…")
      : option.value_pending
      ? hasSelect
        ? t("等待修改器确认…", "Waiting for the trainer…")
        : t(
          `正在写入数值 ${option.desired_value ?? draft}…`,
          `Writing value ${option.desired_value ?? draft}…`,
        )
      : option.pending
      ? t(
        `等待修改器核心确认${option.desired ? "开启" : "关闭"}…`,
        `Waiting for the trainer core to confirm ${option.desired ? "enabled" : "disabled"}…`,
      )
      : !connected
        ? t(
          "bridge 连接已断开，状态暂不可用",
          "The bridge is disconnected; status is temporarily unavailable",
        )
      : !gameAvailable
        ? t(
          "游戏尚未被修改器检测到",
          "The trainer has not detected the game yet",
        )
        : hasSelect && !hasValue
          ? option.value
            ? t(`只读 · ${option.value}`, `Read only · ${option.value}`)
            : t("此项暂不支持写入", "This option is currently read only")
        : option.value !== undefined && !hasValue
          ? t(
            `当前值：${option.value}（当前 bridge 只读）`,
            `Current value: ${option.value} (read-only with this bridge)`,
          )
        : option.active === null && !hasValue
          ? t("当前状态不可用", "Current status unavailable")
          : "");

  const dropdown = canChoose && (
    <Dropdown
      focusable
      rgOptions={choices.map((value) => ({ data: value, label: value }))}
      selectedOption={choices.includes(draft) ? draft : undefined}
      strDefaultLabel={t("选择已有值", "Choose a value")}
      menuLabel={label}
      disabled={rowDisabled}
      onChange={({ data }) => {
        if (rowDisabled || submitting.current || typeof data !== "string" || !choices.includes(data)) return;
        updateEdit({ value: data, fromList: true });
      }}
    />
  );

  return (
    <Focusable
      flow-children="vertical"
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        const next = event.relatedTarget as Node | null;
        if (!next || !event.currentTarget.contains(next)) {
          setFocused(false);
        }
      }}
      onGamepadFocus={() => setGamepadFocused(true)}
      onGamepadBlur={() => setGamepadFocused(false)}
      onActivate={
        rowDisabled && tooltip
          ? () => setTooltipPinned((current) => !current)
          : undefined
      }
      onOKActionDescription={rowDisabled && tooltip
        ? t("查看说明", "View description")
        : undefined}
      aria-label={rowDisabled && tooltip
        ? t(`${label}：查看说明`, `${label}: View description`)
        : undefined}
      role={rowDisabled && tooltip ? "button" : undefined}
      tabIndex={rowDisabled && tooltip ? 0 : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{ width: "100%" }}
    >
      {hasToggle && (
        <ToggleField
          label={labelNode}
          description={description || undefined}
          checked={option.active as boolean}
          disabled={rowDisabled}
          tooltip={tooltip || undefined}
          onChange={onToggle}
        />
      )}

      {(hasValue || hasSelect) && (
        <div style={{ marginTop: hasToggle ? "6px" : 0, minWidth: 0, overflowWrap: "anywhere" }}>
          {!hasToggle && (
            <div style={{ fontSize: "14px", fontWeight: 600, marginBottom: "6px" }}>
              {labelNode}
            </div>
          )}
          {editableChoice && dropdown && (
            <div style={{ marginBottom: "6px", minWidth: 0 }}>{dropdown}</div>
          )}
          {hasEditor && (
            <Focusable
              flow-children="horizontal"
              style={{
                alignItems: "end",
                display: "flex",
                flexWrap: "wrap",
                gap: "6px",
              }}
            >
              <div style={{ minWidth: 0, flex: "1 1 105px" }}>
                {hasSelect && !editableChoice ? dropdown : (
                  <TextField
                    label={hasSelect
                      ? t("名称或数值", "Name or value")
                      : hasToggle ? t("数值", "Value") : undefined}
                    description={rangeDescription || undefined}
                    value={draft}
                    mustBeNumeric={valueIsNumeric}
                    rangeMin={option.minimum}
                    rangeMax={option.maximum}
                    disabled={rowDisabled}
                    inputMode={valueIsNumeric ? "decimal" : "text"}
                    onCompositionStart={() => { composing.current = true; }}
                    onCompositionEnd={() => { composing.current = false; }}
                    onBlur={() => { composing.current = false; }}
                    onChange={(event) => {
                      if (rowDisabled || submitting.current) return;
                      updateEdit({ value: event.currentTarget.value, fromList: false });
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || composing.current ||
                          event.nativeEvent?.isComposing || event.keyCode === 229) return;
                      event.preventDefault();
                      event.stopPropagation?.();
                      // For a combo, finishing keyboard input must never invoke the action.
                      if (!hasSelect && !event.repeat) void submitValue();
                    }}
                  />
                )}
              </div>
              <div style={{ display: "flex", gap: "4px", marginLeft: "auto" }}>
                {showSteps && ([-1, 1] as const).map((direction) => {
                  const next = stepRuntimeValue(option, draft, direction);
                  const action = direction < 0 ? t("减少", "Decrease") : t("增加", "Increase");
                  return (
                    <DialogButton
                      key={direction}
                      disabled={rowDisabled || next === null}
                      onClick={() => adjustDraft(direction)}
                      onOKActionDescription={next === null ? action : `${action} → ${next}`}
                      style={{ minWidth: "36px", width: "36px", padding: 0 }}
                    >
                      <span aria-label={action}>{direction < 0 ? "−" : "+"}</span>
                    </DialogButton>
                  );
                })}
                <DialogButton
                  disabled={
                    rowDisabled || Boolean(choiceError) ||
                    (draft === (option.value ?? "") && option.value_apply_mode !== "invoke")
                  }
                  onClick={submitValue}
                  onOKActionDescription={actionLabel}
                  style={{ minWidth: "60px", width: "auto", padding: "0 8px" }}
                >
                  {actionLabel}
                </DialogButton>
              </div>
            </Focusable>
          )}
          {hint && <SmallNote>{hint}</SmallNote>}
          {!description && choiceError && (draft.trim() || !hint) && (
            <SmallNote>{choiceError}</SmallNote>
          )}
          {!description && option.value_apply_mode === "stage_then_toggle" && (
            <SmallNote>
              {option.active === true
                ? t(
                  "应用时会自动关闭并重新开启此功能，使新数值由修改器核心重新载入。",
                  "Applying will turn this option off and on again so the trainer core reloads the new value.",
                )
                : t(
                  "应用时会写入新数值并同时开启此功能。",
                  "Applying will write the new value and enable this option.",
                )}
            </SmallNote>
          )}
          {description && <SmallNote>{description}</SmallNote>}
        </div>
      )}

      {hasAction && (
        <div
          style={{
            alignItems: "center",
            display: "grid",
            gap: "10px",
            gridTemplateColumns: "minmax(0, 1fr) auto",
          }}
        >
          <div>
            <div style={{ fontSize: "14px", fontWeight: 600 }}>{labelNode}</div>
            <SmallNote>
              {description || t(
                "这是一次性动作；按下“应用”后会直接调用修改器原功能。",
                "This is a one-time action. Select Apply to invoke the trainer's original function.",
              )}
            </SmallNote>
          </div>
          <DialogButton
            disabled={rowDisabled}
            onClick={onAction}
            style={{ minWidth: "76px" }}
          >
            {option.action_pending
              ? t("应用中…", "Applying…")
              : t("应用", "Apply")}
          </DialogButton>
        </div>
      )}

      {!hasToggle && !hasValue && !hasAction && !hasSelect && (
        <ButtonItem
          layout="below"
          highlightOnFocus
          description={
            description ||
            (option.kind === "action"
              ? t(
                "该数值/动作项目尚未开放直接写入",
                "Direct input is not available for this value or action yet",
              )
              : t(
                "该项目不支持直接同步",
                "This option does not support direct synchronization",
              ))
          }
          tooltip={tooltip || undefined}
        >
          {labelNode}
        </ButtonItem>
      )}

      {tooltipVisible && (
        <div
          ref={tooltipRef}
          role="note"
          aria-live="polite"
          style={{
            background: `${tooltipColor}18`,
            borderLeft: `3px solid ${tooltipColor}`,
            borderRadius: "4px",
            color: "#f2f2f2",
            fontSize: "12px",
            lineHeight: 1.45,
            marginTop: "7px",
            padding: "8px 10px",
            whiteSpace: "pre-wrap",
          }}
        >
          {tooltip}
        </div>
      )}
    </Focusable>
  );
}

interface InstallAndBindOptions {
  installation?: InstalledTrainer;
  allowExplicitTargetSelection?: boolean;
  automatic?: boolean;
  automaticOperationKey?: string;
  shouldContinue?: () => boolean;
}

interface SharedInstallLock {
  startedAt: number;
  token: string;
}

type TrainerDeckGlobal = typeof globalThis & {
  __trainerDeckAutomaticDownloadHandledV1?: Record<string, number>;
  __trainerDeckInstallLockV1?: SharedInstallLock;
};

const AUTOMATIC_DOWNLOAD_HANDLED_MS = 30 * 60 * 1000;

function sharedInstallLock(): SharedInstallLock | null {
  return (globalThis as TrainerDeckGlobal).__trainerDeckInstallLockV1 ?? null;
}

function acquireSharedInstallLock(token: string): boolean {
  const shared = globalThis as TrainerDeckGlobal;
  if (shared.__trainerDeckInstallLockV1) {
    return false;
  }
  shared.__trainerDeckInstallLockV1 = { startedAt: Date.now(), token };
  return true;
}

function releaseSharedInstallLock(token: string): void {
  const shared = globalThis as TrainerDeckGlobal;
  if (shared.__trainerDeckInstallLockV1?.token === token) {
    delete shared.__trainerDeckInstallLockV1;
  }
}

function automaticDownloadWasHandled(key: string): boolean {
  const shared = globalThis as TrainerDeckGlobal;
  const handledAt = shared.__trainerDeckAutomaticDownloadHandledV1?.[key] ?? 0;
  if (handledAt > 0 && Date.now() - handledAt < AUTOMATIC_DOWNLOAD_HANDLED_MS) {
    return true;
  }
  if (handledAt > 0 && shared.__trainerDeckAutomaticDownloadHandledV1) {
    delete shared.__trainerDeckAutomaticDownloadHandledV1[key];
  }
  return false;
}

function markAutomaticDownloadHandled(key: string): void {
  const shared = globalThis as TrainerDeckGlobal;
  const handled = shared.__trainerDeckAutomaticDownloadHandledV1 ?? {};
  handled[key] = Date.now();
  shared.__trainerDeckAutomaticDownloadHandledV1 = handled;
}

// A full-page library transaction may outlive the quick-access panel.
const restartNeeded = new Map<number, string>();
let manualTargetId = 0;

function Content({ libraryPage = false }: { libraryPage?: boolean }) {
  const initialRunningAppId = useRef(currentRunningAppId()).current;
  const [globalSettings, setSettings] =
    useState<TrainerDeckSettings>(DEFAULT_SETTINGS);
  const [settingsStatus, setSettingsStatus] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [backendStatus, setBackendStatus] = useState<BackendStatus | null>(null);
  const [backendMessage, setBackendMessage] = useState("");
  const [backendChecking, setBackendChecking] = useState(true);
  const [selectedAppId, setSelectedAppId] = useState(initialRunningAppId || manualTargetId);
  const [overrides, setOverrides] = useState(() => ({
    id: selectedAppId, prefs: readGamePreferences(selectedAppId),
  }));
  const prefs = overrides.id === selectedAppId ? overrides.prefs : readGamePreferences(selectedAppId);
  const settings = { ...globalSettings, ...prefs };
  const saveGameSettings = (changes: GamePreferences) => {
    const next = Object.keys(changes).length ? { ...prefs, ...changes } : {};
    try {
      storeGamePreferences(selectedAppId, next);
      setOverrides({ id: selectedAppId, prefs: next });
    } catch (error) {
      notify(t("本游戏设置保存失败", "Failed to save game settings"), errorText(error));
    }
  };
  const [runningAppId, setRunningAppId] = useState(initialRunningAppId);
  const [target, setTarget] = useState<SteamTarget | null>(null);
  const [binding, setBinding] = useState<InstalledTrainer | null>(null);
  const [bindingReady, setBindingReady] = useState(false);
  const [bindingRetryAttempt, setBindingRetryAttempt] = useState(0);
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [automaticQuery, setAutomaticQuery] = useState("");
  const [automaticQueryReady, setAutomaticQueryReady] = useState(false);
  const [resultMode, setResultMode] = useState<"manual" | "automatic">("manual");
  const [results, setResults] = useState<TrainerEntry[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [libraryBusy, setLibraryBusy] = useState(false);
  const [libraryRefreshKey, setLibraryRefreshKey] = useState(0);
  const [searchStage, setSearchStage] = useState("");
  const [needsRestart, setNeedsRestart] = useState(false);
  const [runtime, setRuntime] = useState<TrainerRuntimeSnapshot | null>(null);
  const [favoriteRefresh, setFavoriteRefresh] = useState(0);
  const [profileBusy, setProfileBusy] = useState(false);
  const profileRecovery = useRef<ReturnType<typeof qamInputRecoveryController.beginOperation>>(null);
  const profileApplied = useRef(false);
  const [runtimeRequest, setRuntimeRequest] = useState<string | null>(null);
  const runtimeOperation = useRef<symbol | null>(null);
  const lastAutomaticAdd = useRef("");
  const searchRequest = useRef(0);
  const searchAbort = useRef<AbortController | null>(null);
  const activeSearchMode = useRef<"manual" | "automatic" | null>(null);
  const backendRequest = useRef(0);
  const selectedAppIdRef = useRef(selectedAppId);
  const targetRef = useRef(target);
  const bindingRef = useRef(binding);
  const settingsRef = useRef(settings);
  const automaticAddGeneration = useRef(0);
  const automaticAddInFlight = useRef<string | null>(null);
  const automaticDownloadHandled = useRef<string | null>(null);
  const automaticAddManuallySuppressed = useRef(false);
  const automaticAddWasEnabled = useRef(settings.auto_search_and_add);
  const bindingRequest = useRef(0);
  const installInFlight = useRef<string | null>(null);
  selectedAppIdRef.current = selectedAppId;
  targetRef.current = target;
  bindingRef.current = binding;
  settingsRef.current = settings;

  useEffect(() => {
    return () => {
      // A download/bind transaction owns the page-global lock and must finish
      // so its recovery record and Steam write stay paired. Earlier automatic
      // work is cancellable and must not survive a remounted Decky panel.
      if (installInFlight.current === null) {
        automaticAddGeneration.current += 1;
        searchAbort.current?.abort();
        searchRequest.current += 1;
      }
    };
  }, []);

  const acceptRuntimeSnapshot = useCallback(
    (snapshot: TrainerRuntimeSnapshot) => {
      if (snapshot.app_id !== selectedAppIdRef.current) return;
      setRuntime((current) =>
        selectedAppIdRef.current !== snapshot.app_id ? current :
        current &&
        current.app_id === snapshot.app_id &&
        (current.epoch > snapshot.epoch ||
          (current.epoch === snapshot.epoch &&
            current.revision > snapshot.revision))
          ? current
          : snapshot,
      );
    },
    [],
  );

  const checkBackend = useCallback(async () => {
    const request = backendRequest.current + 1;
    backendRequest.current = request;
    setBackendChecking(true);
    setBackendMessage("");
    try {
      const status = await withTimeout(
        getBackendStatus(),
        2500,
        t(
          "TrainerDeck Python 后端未连接",
          "TrainerDeck Python backend is not connected",
        ),
      );
      if (backendRequest.current !== request) {
        return;
      }
      setBackendStatus(status);
      if (!status.core_ready) {
        setBackendMessage(
          status.core_error || t(
            "后端存储尚未初始化，下载和设置保存暂不可用",
            "Backend storage is not initialized; downloads and settings cannot be saved.",
          ),
        );
      } else if (!status.runtime_ready) {
        setBackendMessage(
          status.runtime_error || t(
            "修改器面板同步组件尚未启动",
            "The trainer panel synchronization component has not started.",
          ),
        );
      }
    } catch (error) {
      if (backendRequest.current !== request) {
        return;
      }
      setBackendStatus(null);
      setBackendMessage(errorText(error));
    } finally {
      if (backendRequest.current === request) {
        setBackendChecking(false);
      }
    }
  }, []);

  useEffect(() => {
    void checkBackend();
    return () => {
      backendRequest.current += 1;
    };
  }, [checkBackend]);

  const runSearch = useCallback(async (
    value: string,
    mode: "manual" | "automatic" = "manual",
  ): Promise<TrainerEntry[]> => {
    if (mode === "manual") {
      automaticAddGeneration.current += 1;
      automaticAddManuallySuppressed.current = true;
    }
    const term = value.trim();
    if (term.length < 2) {
      notify("TrainerDeck", t("请输入至少 2 个字符", "Enter at least 2 characters"));
      return [];
    }
    searchAbort.current?.abort();
    const controller = new AbortController();
    searchAbort.current = controller;
    activeSearchMode.current = mode;
    const request = searchRequest.current + 1;
    searchRequest.current = request;
    let timedOut = false;
    const totalTimer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 22000);
    setBusy("search");
    setSearchStage(
      mode === "automatic"
        ? t("正在搜索当前游戏…", "Searching for the current game…")
        : t("正在在线解析游戏名…", "Resolving the game name online…"),
    );
    try {
      const currentTarget = targetRef.current;
      const automaticNeedsResolution =
        mode === "automatic" && /[\u3400-\u9fff\uf900-\ufaff]/u.test(term);
      const plan = mode === "automatic" && !automaticNeedsResolution
        ? {
            originalQuery: term,
            queries: [
              {
                query: term,
                source: "current-game" as const,
                score: 2000,
                steamCandidates: currentTarget
                  ? [
                      {
                        appId: currentTarget.appId,
                        name: term,
                        localizedName: currentTarget.name,
                        sourceQuery: term,
                      },
                    ]
                  : [],
              },
            ],
            fallbackQueries: [],
            warnings: [],
          }
        : await resolveManualSteamSearchPlan(
            term,
            currentTarget ?? undefined,
            controller.signal,
          );
      if (searchRequest.current !== request || controller.signal.aborted) {
        return [];
      }
      const searchQueries = mode === "manual"
        ? [...plan.queries, ...plan.fallbackQueries]
        : plan.queries;
      if (!searchQueries.length) {
        const message = plan.warnings[0] ?? t(
          "没有解析出可搜索的英文游戏名",
          "No searchable English game name could be resolved.",
        );
        setResults([]);
        setWarnings([message]);
        notify(t("没有找到结果", "No results found"), message);
        return [];
      }
      setSearchStage(t("正在搜索 FLiNG…", "Searching FLiNG…"));
      const response = await searchFlingTrainersMany(searchQueries, {
        mode: mode === "automatic" ? "exact" : "series",
        signal: controller.signal,
        concurrency: 3,
      });
      if (searchRequest.current !== request || controller.signal.aborted) {
        return [];
      }
      const currentAppId = targetRef.current?.appId ?? 0;
      const sortedItems = [...response.items].sort(
        (left, right) =>
          Number(right.compatible_app_ids?.includes(currentAppId) ?? false) -
          Number(left.compatible_app_ids?.includes(currentAppId) ?? false),
      );
      const visibleItems = sortedItems;
      setResultMode(mode);
      setResults(visibleItems);
      const resolvedNames = searchQueries
        .map((candidate) => candidate.query)
        .filter((candidate, index, values) => values.indexOf(candidate) === index)
        .slice(0, 5);
      const resolutionNote =
        mode === "manual" &&
          (/[\u3400-\u9fff\uf900-\ufaff]/u.test(term) || resolvedNames.length > 1)
          ? t(
            `在线搜索将“${term}”解析为：${resolvedNames.join("、")}`,
            `Online search resolved “${term}” as: ${resolvedNames.join(", ")}`,
          )
          : "";
      const resultCountNote =
        mode === "manual" && visibleItems.length > 0
          ? t(
            `部分名称搜索共找到 ${visibleItems.length} 个匹配结果。`,
            `Partial-name search found ${visibleItems.length} matching results.`,
          )
          : "";
      setWarnings([
        ...(resolutionNote ? [resolutionNote] : []),
        ...(resultCountNote ? [resultCountNote] : []),
        ...plan.warnings,
        ...response.warnings,
      ]);
      if (!visibleItems.length) {
        notify(
          t("没有找到结果", "No results found"),
          plan.warnings[0] || response.warnings[0] || resolutionNote ||
            t(
              "请尝试更完整的中文名或英文名",
              "Try a more complete Chinese or English game name.",
            ),
        );
      }
      return visibleItems;
    } catch (error) {
      if (controller.signal.aborted) {
        if (timedOut && searchRequest.current === request) {
          const message = t(
            "在线解析与 FLiNG 搜索在 22 秒内没有完成，请检查网络后重试",
            "Online name resolution and FLiNG search did not finish within 22 seconds. Check your connection and try again.",
          );
          setResults([]);
          setWarnings([message]);
          notify(t("搜索超时", "Search timed out"), message);
        }
        return [];
      }
      if (searchRequest.current === request) {
        const message = errorText(error);
        setResults([]);
        setWarnings([message]);
        notify(t("搜索失败", "Search failed"), message);
      }
      return [];
    } finally {
      window.clearTimeout(totalTimer);
      if (searchAbort.current === controller) {
        searchAbort.current = null;
        activeSearchMode.current = null;
      }
      if (searchRequest.current === request) {
        setBusy(null);
        setSearchStage("");
      }
    }
  }, []);

  const cancelSearch = useCallback(() => {
    searchAbort.current?.abort();
    searchAbort.current = null;
    activeSearchMode.current = null;
    searchRequest.current += 1;
    setBusy((current) => (current === "search" ? null : current));
    setSearchStage("");
    notify("TrainerDeck", t("已取消本次搜索", "Search cancelled"));
  }, []);

  useEffect(() => {
    let alive = true;
    setSettingsStatus("loading");
    void withTimeout(
      getSettings(),
      8000,
      t("设置后端暂未响应", "The settings backend is not responding yet"),
    )
      .then((value) => {
        if (alive) {
          setSettings({ ...DEFAULT_SETTINGS, ...value });
          setSettingsStatus("ready");
        }
      })
      .catch((error: unknown) => {
        if (alive) {
          const message = errorText(error);
          setSettingsStatus("error");
          notify(t("读取设置失败", "Could not read settings"), message);
        }
      });
    const handleSettingsChanged = (event: Event) => {
      const detail = (event as CustomEvent<TrainerDeckSettings>).detail;
      if (detail) {
        setSettings({ ...DEFAULT_SETTINGS, ...detail });
        setSettingsStatus("ready");
      }
    };
    window.addEventListener(SETTINGS_CHANGED_EVENT, handleSettingsChanged);
    return () => {
      alive = false;
      window.removeEventListener(SETTINGS_CHANGED_EVENT, handleSettingsChanged);
    };
  }, []);

  useEffect(() => {
    let refreshTimer: number | undefined;
    let pollTimer: number | undefined;
    const initial = currentRunningAppId();
    let observedAppId = initial;
    if (initial > 0) {
      manualTargetId = 0;
      setRunningAppId(initial);
      setSelectedAppId(initial);
    }
    const applyRunningApp = (appId: number) => {
      const previousAppId = observedAppId;
      if (previousAppId !== appId) restartNeeded.delete(previousAppId);
      if (appId > 0) manualTargetId = 0;
      observedAppId = appId;
      setRunningAppId(appId);
      setSelectedAppId((selected) =>
        appId > 0 ? appId : selected === previousAppId ? 0 : selected,
      );
    };
    const gameSessions = (
      globalThis as typeof globalThis & {
        SteamClient?: typeof SteamClient;
      }
    ).SteamClient?.GameSessions;
    let registration: { unregister(): void } | undefined;
    if (
      typeof gameSessions?.RegisterForAppLifetimeNotifications === "function"
    ) {
      try {
        registration = gameSessions.RegisterForAppLifetimeNotifications(
          (notification) => {
            const appId = Number(notification.unAppID);
            if (notification.bRunning && appId > 0) {
              if (refreshTimer !== undefined) {
                window.clearTimeout(refreshTimer);
                refreshTimer = undefined;
              }
              applyRunningApp(appId);
              return;
            }
            if (!notification.bRunning) {
              if (refreshTimer !== undefined) {
                window.clearTimeout(refreshTimer);
              }
              refreshTimer = window.setTimeout(() => {
                refreshTimer = undefined;
                applyRunningApp(currentRunningAppId());
              }, 200);
            }
          },
        );
      } catch (error) {
        console.warn(
          "TrainerDeck could not subscribe to Steam game sessions; using polling",
          error,
        );
      }
    }
    if (!registration) {
      pollTimer = window.setInterval(() => {
        const current = currentRunningAppId();
        if (current !== observedAppId) {
          applyRunningApp(current);
        }
      }, 2000);
    }
    return () => {
      if (refreshTimer !== undefined) {
        window.clearTimeout(refreshTimer);
      }
      if (pollTimer !== undefined) {
        window.clearInterval(pollTimer);
      }
      registration?.unregister();
    };
  }, []);

  useEffect(() => {
    let alive = true;
    automaticAddGeneration.current += 1;
    automaticAddInFlight.current = null;
    automaticDownloadHandled.current = null;
    automaticAddManuallySuppressed.current = false;
    runtimeOperation.current = null;
    setRuntimeRequest(null);
    bindingRequest.current += 1;
    searchAbort.current?.abort();
    searchAbort.current = null;
    activeSearchMode.current = null;
    searchRequest.current += 1;
    setBusy((current) => (current === "search" ? null : current));
    setSearchStage("");
    setShowSearch(false);
    setOverrides({ id: selectedAppId, prefs: readGamePreferences(selectedAppId) });
    setQuery("");
    setAutomaticQuery("");
    setAutomaticQueryReady(false);
    lastAutomaticAdd.current = "";
    setResults([]);
    setWarnings([]);
    bindingRef.current = null;
    setBindingReady(false);
    setBindingRetryAttempt(0);
    if (selectedAppId <= 0) {
      setTarget(null);
      setBinding(null);
      setRuntime(null);
      setBindingReady(true);
      return () => {
        alive = false;
      };
    }
    setTarget(null);
    setBinding(null);
    setRuntime(null);
    if (currentRunningAppId() !== selectedAppId) restartNeeded.delete(selectedAppId);
    setNeedsRestart(false);
    void readAppSummary(selectedAppId)
      .then((details) => {
        if (!alive) {
          return;
        }
        const updated = {
          ...details,
          running: currentRunningAppId() === selectedAppId,
        };
        setTarget(updated);
        setQuery((current) => current.trim() || updated.name);
      })
      .catch((error: unknown) => {
        if (alive) notify(t("读取 Steam 游戏信息失败", "Could not read Steam game information"), errorText(error));
      });
    return () => {
      alive = false;
    };
  }, [selectedAppId]);

  useEffect(() => {
    if (
      selectedAppId <= 0 ||
      bindingReady ||
      (bindingRetryAttempt > 0 && backendStatus?.core_ready !== true)
    ) {
      return;
    }
    let alive = true;
    const appId = selectedAppId;
    const request = bindingRequest.current + 1;
    bindingRequest.current = request;
    const delay = bindingRetryAttempt === 0
      ? 0
      : Math.min(8000, 500 * (2 ** bindingRetryAttempt));
    const timer = window.setTimeout(() => {
      void withTimeout(
        getBinding(appId),
        3500,
        t("读取修改器绑定超时", "Reading the trainer binding timed out"),
      )
        .then((savedBinding) => {
          if (
            alive &&
            bindingRequest.current === request &&
            selectedAppIdRef.current === appId
          ) {
            bindingRef.current = savedBinding;
            setBinding(savedBinding);
            setNeedsRestart(Boolean(savedBinding?.bound_at && currentRunningAppId() === appId &&
              restartNeeded.get(appId) === savedBinding.bound_at));
            setBindingReady(true);
          }
        })
        .catch((error: unknown) => {
          if (
            !alive ||
            bindingRequest.current !== request ||
            selectedAppIdRef.current !== appId
          ) {
            return;
          }
          setBindingReady(false);
          if (bindingRetryAttempt === 0) {
            notify(
              t("读取修改器绑定失败", "Could not read the trainer binding"),
              errorText(error),
            );
          } else {
            console.warn("TrainerDeck binding retry failed", error);
          }
          setBindingRetryAttempt((current) =>
            current === bindingRetryAttempt ? current + 1 : current
          );
        });
    }, delay);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [
    backendStatus?.core_ready,
    bindingReady,
    bindingRetryAttempt,
    selectedAppId,
  ]);

  useEffect(() => {
    const wasEnabled = automaticAddWasEnabled.current;
    automaticAddWasEnabled.current = settings.auto_search_and_add;
    if (settings.auto_search_and_add && !wasEnabled) {
      automaticAddGeneration.current += 1;
      automaticAddInFlight.current = null;
      automaticAddManuallySuppressed.current = false;
      lastAutomaticAdd.current = "";
    }
    if (
      settingsStatus === "ready" &&
      settings.auto_search_and_add &&
      target?.running
    ) {
      setAutomaticQuery(target.name);
      setAutomaticQueryReady(target.name.trim().length >= 2);
      return;
    }
    setAutomaticQuery("");
    setAutomaticQueryReady(false);
    if (!settings.auto_search_and_add) {
      automaticAddGeneration.current += 1;
      automaticAddInFlight.current = null;
      automaticAddManuallySuppressed.current = false;
      if (activeSearchMode.current === "automatic") {
        searchAbort.current?.abort();
      }
      lastAutomaticAdd.current = "";
    }
  }, [
    settings.auto_search_and_add,
    settingsStatus,
    target?.appId,
    target?.name,
    target?.running,
  ]);

  useEffect(() => {
    setTarget((current) =>
      current
        ? {
            ...current,
            running: current.appId === runningAppId,
          }
        : current,
    );
  }, [runningAppId]);

  useEffect(() => {
    let alive = true;
    let pollTimer: number | undefined;
    const appId = selectedAppId;
    if (libraryPage || appId <= 0 || !binding || binding.suspended || binding.pending_confirmation || binding.app_id !== appId) {
      setRuntime(null);
      return () => {
        alive = false;
      };
    }

    const receiveSnapshot = (snapshot: TrainerRuntimeSnapshot) => {
      if (alive && snapshot.app_id === appId) {
        acceptRuntimeSnapshot(snapshot);
      }
    };
    const registeredListener = addEventListener<[TrainerRuntimeSnapshot]>(
      "trainer_runtime_changed",
      receiveSnapshot,
    );

    let refreshing = false;
    let reported = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        receiveSnapshot(await withTimeout(getTrainerRuntime(appId), 8000,
          t("读取修改器面板超时", "Trainer panel timed out")));
        reported = false;
      } catch (error) {
        if (alive && !reported) {
          reported = true;
          notify(t("读取修改器面板失败", "Could not read the trainer panel"), errorText(error));
        }
      } finally {
        refreshing = false;
      }
    };
    refresh();
    pollTimer = window.setInterval(refresh, 3000);
    return () => {
      alive = false;
      if (pollTimer !== undefined) {
        window.clearInterval(pollTimer);
      }
      removeEventListener<[TrainerRuntimeSnapshot]>(
        "trainer_runtime_changed",
        registeredListener,
      );
    };
  }, [acceptRuntimeSnapshot, binding, libraryPage, selectedAppId]);

  const appendWarning = useCallback((message: string) => {
    setWarnings((current) =>
      current.includes(message) ? current : [...current, message]
    );
  }, []);

  const installAndBind = useCallback(async (
    entry: TrainerEntry,
    options: InstallAndBindOptions = {},
  ): Promise<boolean> => {
    const {
      installation,
      allowExplicitTargetSelection = false,
      automatic = false,
      automaticOperationKey = "",
      shouldContinue = () => true,
    } = options;
    const operationTarget = targetRef.current;
    if (
      !operationTarget ||
      operationTarget.appId !== selectedAppIdRef.current
    ) {
      if (!automatic) {
        notify(
          t("无法绑定", "Cannot bind trainer"),
          t(
            "请先启动要绑定的 Steam 游戏或非 Steam 快捷方式",
            "Start the Steam game or Non-Steam shortcut you want to bind first.",
          ),
        );
      }
      return false;
    }
    if (
      !entry.compatible_app_ids?.includes(operationTarget.appId) &&
      !allowExplicitTargetSelection
    ) {
      if (!automatic) {
        notify(
          t("无法绑定", "Cannot bind trainer"),
          t(
            "这个搜索结果没有与当前目标精确匹配；请从当前非 Steam 快捷方式或手动搜索结果中明确选择后再绑定。",
            "This search result is not an exact match for the current target. Explicitly select it from the current Non-Steam shortcut or manual search results before binding.",
          ),
        );
      }
      return false;
    }
    if (installInFlight.current !== null || sharedInstallLock() !== null) {
      if (!automatic) {
        notify(
          t("操作正在进行", "Operation in progress"),
          t(
            "已有修改器正在下载或绑定，请稍候",
            "Another trainer is being downloaded or bound. Please wait.",
          ),
        );
      }
      return false;
    }

    const operationAppId = operationTarget.appId;
    const operationTargetType = operationTarget.targetType;
    const operationShortcutExe = operationTarget.shortcutExe?.trim() ?? "";
    const operationRunning = operationTarget.running;
    const operationToken = `${operationAppId}:${entry.id}:${Date.now()}`;
    if (!acquireSharedInstallLock(operationToken)) {
      if (!automatic) {
        notify(
          t("操作正在进行", "Operation in progress"),
          t(
            "已有修改器正在下载或绑定，请稍候",
            "Another trainer is being downloaded or bound. Please wait.",
          ),
        );
      }
      return false;
    }
    installInFlight.current = operationToken;
    setBusy(`install:${entry.id}`);

    let pending: InstalledTrainer | null = null;
    const automaticStopped = (message?: string): false => {
      if (message) {
        appendWarning(message);
      }
      return false;
    };
    const sameTargetIdentity = (details: SteamTarget): boolean => {
      if (
        details.appId !== operationAppId ||
        details.targetType !== operationTargetType
      ) {
        return false;
      }
      if (operationTargetType !== "shortcut") {
        return true;
      }
      return (details.shortcutExe?.trim() ?? "") === operationShortcutExe;
    };
    const automaticStillEnabled = async (): Promise<boolean> => {
      if (!shouldContinue()) {
        return false;
      }
      const persisted = await withTimeout(
        getSettings(),
        3000,
        t(
          "读取自动添加设置超时",
          "Reading automatic setup settings timed out",
        ),
      );
      const override = readGamePreferences(operationAppId).auto_search_and_add;
      return shouldContinue() && (override ?? (persisted.auto_search_and_add === true));
    };

    try {
      let automaticLaunchOptionsField = operationTarget.launchOptionsField;
      if (automatic) {
        if (!await automaticStillEnabled()) {
          return false;
        }
        const preflight = await readAppDetails(operationAppId);
        if (!shouldContinue() || !sameTargetIdentity(preflight)) {
          return automaticStopped(
            t(
              "自动添加期间当前游戏发生变化，已停止下载和绑定。",
              "The current game changed during automatic setup, so downloading and binding were stopped.",
            ),
          );
        }
        automaticLaunchOptionsField = preflight.launchOptionsField;
        if (hasCheatDeckLaunchConfiguration(preflight)) {
          return automaticStopped(
            t(
              "检测到当前游戏已有 CheatDeck/修改器启动设置，已跳过自动搜索和添加；仍可手动搜索。",
              "Existing CheatDeck or trainer launch options were detected for the current game. Automatic search and setup were skipped; manual search is still available.",
            ),
          );
        }
        const existingBinding = await withTimeout(
          getBinding(operationAppId),
          3500,
          t(
            "复查修改器绑定超时",
            "Rechecking the trainer binding timed out",
          ),
        );
        if (!shouldContinue()) {
          return false;
        }
        if (existingBinding) {
          bindingRef.current = existingBinding;
          if (selectedAppIdRef.current === operationAppId) {
            setBinding(existingBinding);
            setBindingReady(true);
          }
          return automaticStopped(
            t(
              "当前游戏已经绑定修改器，已跳过自动添加。",
              "The current game already has a trainer binding. Automatic setup was skipped.",
            ),
          );
        }
      }

      if (automatic && automaticOperationKey) {
        automaticDownloadHandled.current = automaticOperationKey;
        markAutomaticDownloadHandled(automaticOperationKey);
      }
      const installed = installation ?? await downloadTrainer(entry);
      setLibraryRefreshKey((value) => value + 1);
      if (automatic && !await automaticStillEnabled()) {
        return automaticStopped(
          t(
            "自动下载已完成，但当前游戏或设置已经变化，因此没有写入绑定和启动项。",
            "The automatic download completed, but the current game or settings changed, so no binding or launch options were written.",
          ),
        );
      }
      const bridge = await prepareTrainerBridge(operationAppId, installed.id, installed.folder);
      if (automatic && !shouldContinue()) {
        return automaticStopped(
          t(
            "修改器已下载，但当前游戏或设置已经变化，因此没有写入绑定和启动项。",
            "The trainer was downloaded, but the current game or settings changed, so no binding or launch options were written.",
          ),
        );
      }
      const latestDetails = await readAppDetails(operationAppId);
      if (!sameTargetIdentity(latestDetails)) {
        throw new Error(
          operationTargetType === "shortcut"
            ? t(
              "非 Steam 快捷方式在下载期间已被替换；修改器已下载，但没有写入启动项",
              "The Non-Steam shortcut was replaced during the download. The trainer was downloaded, but launch options were not changed.",
            )
            : t(
              "Steam 目标类型在下载期间发生变化；修改器已下载，但没有写入启动项",
              "The Steam target type changed during the download. The trainer was downloaded, but launch options were not changed.",
            ),
        );
      }
      const latestShortcutExe = latestDetails.shortcutExe?.trim() ?? "";
      if (automatic) {
        if (!await automaticStillEnabled()) {
          return automaticStopped(
            t(
              "修改器已下载，但自动添加设置已经关闭，因此没有写入绑定和启动项。",
              "The trainer was downloaded, but automatic setup was turned off, so no binding or launch options were written.",
            ),
          );
        }
        if (
          !shouldContinue() ||
          latestDetails.launchOptionsField !== automaticLaunchOptionsField
        ) {
          return automaticStopped(
            t(
              "修改器已下载，但当前游戏或启动项字段已经变化，因此没有写入绑定。",
              "The trainer was downloaded, but the current game or launch option field changed, so no binding was written.",
            ),
          );
        }
        if (hasCheatDeckLaunchConfiguration(latestDetails)) {
          return automaticStopped(
            t(
              "下载期间检测到当前游戏已加入 CheatDeck/修改器启动设置，因此没有覆盖现有配置。",
              "CheatDeck or trainer launch options were added to the current game during the download, so the existing configuration was not overwritten.",
            ),
          );
        }
        const existingBinding = await withTimeout(
          getBinding(operationAppId),
          3500,
          t(
            "写入前复查修改器绑定超时",
            "Rechecking the trainer binding before writing timed out",
          ),
        );
        if (!shouldContinue()) {
          return false;
        }
        if (existingBinding) {
          bindingRef.current = existingBinding;
          if (selectedAppIdRef.current === operationAppId) {
            setBinding(existingBinding);
            setBindingReady(true);
          }
          return automaticStopped(
            t(
              "下载期间当前游戏已经绑定修改器，因此没有重复写入启动项。",
              "The current game was bound to a trainer during the download, so launch options were not written again.",
            ),
          );
        }
      }

      const managedLaunchExecutable = bridge.supported
        ? bridge.launch_executable
        : installed.executable;
      // Re-read the recovery record when reusing a library item as well as
      // downloading: a different panel may have updated it in the meantime.
      const operationBinding = automatic ? null : await withTimeout(
        getBinding(operationAppId),
        3500,
        t("复查修改器绑定超时", "Rechecking the trainer binding timed out"),
      );
      const originalLaunchOptions = launchOptionsBeforeBinding(
        latestDetails,
        automatic ? null : operationBinding,
      );
      const launchOptions = buildTrainerLaunchOptions(
        originalLaunchOptions,
        managedLaunchExecutable,
        installed.executable,
      );
      // bindTrainer first records the recovery data. Once this transaction
      // starts, finish the guarded Steam write even if the menu closes.
      pending = await bindTrainer(
        operationAppId,
        installed.id,
        managedLaunchExecutable,
        originalLaunchOptions,
        launchOptions,
        latestDetails.name,
        latestDetails.targetType,
        latestShortcutExe || operationShortcutExe,
        latestDetails.launchOptionsField,
        installed.folder,
        true,
      );
      await writeLaunchOptionsSafely(latestDetails, launchOptions);
      const saved = await confirmTrainerBinding(operationAppId, installed.id, pending.bound_at ?? "");
      pending = null;
      if (operationRunning && saved.bound_at) restartNeeded.set(operationAppId, saved.bound_at);
      if (selectedAppIdRef.current === operationAppId) {
        bindingRequest.current += 1;
        bindingRef.current = saved;
        setShowSearch(false);
        setBinding(saved);
        setBindingReady(true);
        setNeedsRestart(operationRunning);
      }
      notify(
        automatic
          ? t("已自动下载并添加", "Automatically downloaded and added")
          : installation
            ? t("已绑定本地修改器", "Local trainer bound")
            : t("已下载并绑定", "Downloaded and bound"),
        bridge.supported
          ? operationRunning
            ? t(
              "同步组件与启动参数已写入；请退出并重新启动游戏",
              "The synchronization component and launch parameters were written. Exit and restart the game.",
            )
            : t(
              "同步组件已准备，将随游戏在同一 Proton 前缀启动",
              "The synchronization component is ready and will start with the game in the same Proton prefix.",
            )
          : t(
            `修改器已绑定，但同步组件不可用：${bridge.reason}`,
            `The trainer was bound, but synchronization is unavailable: ${bridge.reason}`,
          ),
      );
      return true;
    } catch (error) {
      if (pending && selectedAppIdRef.current === operationAppId) {
        bindingRequest.current += 1;
        bindingRef.current = pending;
        setBinding(pending);
        setBindingReady(true);
      }
      notify(
        pending ? t("已保存恢复记录，启动项待核对", "Recovery saved. Check launch options") :
        automatic
          ? t("自动添加失败", "Automatic setup failed")
          : installation
            ? t("绑定失败", "Binding failed")
            : t("安装失败", "Installation failed"),
        errorText(error),
      );
      return false;
    } finally {
      if (installInFlight.current === operationToken) {
        installInFlight.current = null;
        setBusy((current) =>
          current === `install:${entry.id}` ? null : current
        );
      }
      releaseSharedInstallLock(operationToken);
      setLibraryRefreshKey((value) => value + 1);
    }
  }, [appendWarning]);

  useEffect(() => {
    // The settings library is a manual management page. Opening it must not
    // start a search, download, or automatic binding transaction.
    if (libraryPage) return;
    const currentTarget = target;
    const decision = decideAutomaticAdd({
      appId: currentTarget?.appId ?? 0,
      backendReady: backendStatus?.core_ready === true,
      bindingReady,
      cheatDeckConfigured: currentTarget
        ? hasCheatDeckLaunchConfiguration(currentTarget)
        : false,
      enabled: settings.auto_search_and_add,
      hasBinding: binding !== null,
      query: automaticQuery,
      queryReady: automaticQueryReady,
      settingsReady: settingsStatus === "ready",
      targetRunning: currentTarget?.running === true,
    });
    if (decision.action === "wait" || !currentTarget) {
      return;
    }

    const shortcutIdentity = currentTarget.shortcutExe?.trim() ?? "";
    const targetIdentity = [
      currentTarget.targetType,
      currentTarget.launchOptionsField,
      shortcutIdentity,
    ].join(":");
    const operationKey = `${decision.key}:${targetIdentity}`;
    if (decision.action === "skip-cheatdeck") {
      if (lastAutomaticAdd.current !== operationKey) {
        lastAutomaticAdd.current = operationKey;
        appendWarning(
          t(
            "检测到当前游戏已有 CheatDeck/修改器启动设置，已跳过自动搜索和添加；仍可手动搜索。",
            "Existing CheatDeck or trainer launch options were detected for the current game. Automatic search and setup were skipped; manual search is still available.",
          ),
        );
      }
      return;
    }
    if (
      lastAutomaticAdd.current === operationKey ||
      automaticAddInFlight.current !== null ||
      automaticDownloadHandled.current === operationKey ||
      automaticDownloadWasHandled(operationKey) ||
      automaticAddManuallySuppressed.current ||
      installInFlight.current !== null ||
      sharedInstallLock() !== null ||
      busy !== null || libraryBusy
    ) {
      return;
    }

    const operationAppId = currentTarget.appId;
    const operationTargetType = currentTarget.targetType;
    const operationLaunchOptionsField = currentTarget.launchOptionsField;
    const generation = automaticAddGeneration.current;
    const automaticToken = `${operationKey}:${generation}:${Date.now()}`;
    lastAutomaticAdd.current = operationKey;
    automaticAddInFlight.current = automaticToken;

    const targetStillMatches = (): boolean => {
      const latest = targetRef.current;
      return Boolean(
        latest &&
          latest.appId === operationAppId &&
          latest.targetType === operationTargetType &&
          latest.launchOptionsField === operationLaunchOptionsField &&
          (latest.shortcutExe?.trim() ?? "") === shortcutIdentity,
      );
    };
    const shouldContinue = (): boolean =>
      automaticAddGeneration.current === generation &&
      settingsRef.current.auto_search_and_add &&
      selectedAppIdRef.current === operationAppId &&
      currentRunningAppId() === operationAppId &&
      bindingRef.current === null &&
      targetStillMatches();

    void (async () => {
      try {
        const preflight = await readAppDetails(operationAppId);
        if (!shouldContinue()) {
          return;
        }
        if (
          preflight.targetType !== operationTargetType ||
          preflight.launchOptionsField !== operationLaunchOptionsField ||
          (preflight.shortcutExe?.trim() ?? "") !== shortcutIdentity
        ) {
          appendWarning(
            t(
              "当前游戏信息在自动添加前发生变化，已停止本次操作。",
              "The current game information changed before automatic setup, so the operation was stopped.",
            ),
          );
          return;
        }
        if (hasCheatDeckLaunchConfiguration(preflight)) {
          appendWarning(
            t(
              "检测到当前游戏已有 CheatDeck/修改器启动设置，已跳过自动搜索和添加；仍可手动搜索。",
              "Existing CheatDeck or trainer launch options were detected for the current game. Automatic search and setup were skipped; manual search is still available.",
            ),
          );
          return;
        }

        const existingBinding = await withTimeout(
          getBinding(operationAppId),
          3500,
          t(
            "自动搜索前读取修改器绑定超时",
            "Reading the trainer binding before automatic search timed out",
          ),
        );
        if (!shouldContinue()) {
          return;
        }
        if (existingBinding) {
          bindingRef.current = existingBinding;
          if (selectedAppIdRef.current === operationAppId) {
            setBinding(existingBinding);
            setBindingReady(true);
          }
          appendWarning(t(
            "当前游戏已经绑定修改器，已跳过自动搜索和添加。",
            "The current game already has a trainer binding. Automatic search and setup were skipped.",
          ));
          return;
        }

        const entries = await runSearch(decision.query, "automatic");
        if (!shouldContinue() || entries.length === 0) {
          return;
        }
        if (operationTargetType !== "steam") {
          appendWarning(
            t(
              "非 Steam 快捷方式无法用商店 AppID 自动核验；已显示搜索结果，请手动确认后下载并绑定。",
              "A Non-Steam shortcut cannot be verified automatically using a store AppID. Review the displayed results before downloading and binding.",
            ),
          );
          return;
        }

        const exactEntries = new Map(
          entries
            .filter(
              (entry) =>
                entry.provider === "fling-official" &&
                entry.search_match === "exact-app" &&
                entry.compatible_app_ids?.includes(operationAppId),
            )
            .map((entry) => [entry.id, entry] as const),
        );
        if (exactEntries.size !== 1) {
          appendWarning(
            exactEntries.size === 0
              ? t(
                "没有找到能用当前 Steam AppID 唯一核验的修改器，已停止自动下载；请手动搜索确认。",
                "No trainer could be uniquely verified against the current Steam AppID. Automatic download was stopped; use manual search to confirm.",
              )
              : t(
                "找到多个能匹配当前 Steam AppID 的修改器，已停止自动下载；请手动选择。",
                "Multiple trainers match the current Steam AppID. Automatic download was stopped; choose one manually.",
              ),
          );
          return;
        }
        const entry = exactEntries.values().next().value;
        if (entry) {
          await installAndBind(entry, {
            automatic: true,
            automaticOperationKey: operationKey,
            shouldContinue,
          });
        }
      } catch (error) {
        if (shouldContinue()) {
          notify(
            t("自动搜索和添加失败", "Automatic search and setup failed"),
            errorText(error),
          );
        }
      } finally {
        if (automaticAddInFlight.current === automaticToken) {
          automaticAddInFlight.current = null;
        }
      }
    })();
  }, [
    appendWarning,
    automaticQuery,
    automaticQueryReady,
    backendStatus?.core_ready,
    binding,
    bindingReady,
    busy,
    installAndBind,
    libraryBusy,
    libraryPage,
    runSearch,
    settings.auto_search_and_add,
    settingsStatus,
    target,
  ]);

  const downloadOnly = async (entry: TrainerEntry) => {
    if (installInFlight.current !== null || sharedInstallLock() !== null) {
      notify(
        t("操作正在进行", "Operation in progress"),
        t(
          "已有修改器正在下载或绑定，请稍候",
          "Another trainer is being downloaded or bound. Please wait.",
        ),
      );
      return;
    }
    const operationToken = `download:${entry.id}:${Date.now()}`;
    if (!acquireSharedInstallLock(operationToken)) {
      notify(
        t("操作正在进行", "Operation in progress"),
        t(
          "已有修改器正在下载或绑定，请稍候",
          "Another trainer is being downloaded or bound. Please wait.",
        ),
      );
      return;
    }
    installInFlight.current = operationToken;
    setBusy(`download:${entry.id}`);
    try {
      const installed = await downloadTrainer(entry);
      setLibraryRefreshKey((value) => value + 1);
      notify(
        t("修改器已下载", "Trainer downloaded"),
        installed.folder || installed.executable,
      );
    } catch (error) {
      notify(t("下载失败", "Download failed"), errorText(error));
    } finally {
      if (installInFlight.current === operationToken) {
        installInFlight.current = null;
        setBusy((current) =>
          current === `download:${entry.id}` ? null : current
        );
      }
      releaseSharedInstallLock(operationToken);
    }
  };

  const changeSuspension = async () => {
    if (!binding || !target || binding.app_id !== target.appId || selectedAppId !== target.appId) return;
    const appId = target.appId;
    const token = `suspend:${appId}:${Date.now()}`;
    if (!acquireSharedInstallLock(token)) return;
    const suspend = !binding.suspended;
    setBusy("suspension");
    try {
      const current = await getBinding(appId);
      if (!current || current.bound_at !== binding.bound_at || current.id !== binding.id) {
        throw new Error(t("绑定已变化，请重新打开面板", "Binding changed. Reopen this panel."));
      }
      const details = await readAppDetails(appId);
      const next = launchChange(current, details, suspend);
      if (selectedAppIdRef.current !== appId) return;
      if (next !== details.launchOptions) await writeLaunchOptionsSafely(details, next);
      const updated = await setBindingSuspended(appId, current.id, current.bound_at ?? "", suspend);
      restartNeeded.delete(appId);
      if (!suspend && target.running && updated.bound_at) restartNeeded.set(appId, updated.bound_at);
      if (appId === selectedAppIdRef.current) {
        setNeedsRestart(!suspend && target.running);
        setBinding(updated);
        setRuntime(null);
        setLibraryRefreshKey((n) => n + 1);
      }
      notify(suspend ? t("已暂时禁用", "Temporarily disabled") : t("已恢复随游戏启动", "Enabled on launch"),
        t("下次启动游戏时生效，当前进程不受影响。", "Takes effect next launch. Current processes are unchanged."));
    } catch (error) {
      notify(t("未能确认启动状态，请重新核对", "Check launch state and retry"), errorText(error));
    } finally {
      setBusy(null);
      releaseSharedInstallLock(token);
    }
  };

  const recheckBinding = async () => {
    if (!binding?.pending_confirmation || !target || binding.app_id !== target.appId) return;
    const appId = target.appId;
    setBusy("recheck");
    try {
      const details = await readAppDetails(appId);
      if (selectedAppIdRef.current !== appId || details.appId !== appId ||
          details.targetType !== binding.target_type || details.launchOptionsField !== binding.launch_options_field ||
          (details.targetType === "shortcut" && details.shortcutExe?.trim() !== binding.shortcut_exe?.trim()) ||
          !binding.applied_launch_options || details.launchOptions !== binding.applied_launch_options) {
        throw new Error(t("Steam 当前设置与记录不同。请先从故障恢复核对启动项，未覆盖任何设置。",
          "Steam settings differ. Check Recovery. Nothing was overwritten."));
      }
      const confirmed = await confirmTrainerBinding(appId, binding.id, binding.bound_at ?? "");
      if (appId === selectedAppIdRef.current) {
        bindingRef.current = confirmed;
        setBinding(confirmed);
        setNeedsRestart(target.running);
        if (target.running && confirmed.bound_at) restartNeeded.set(appId, confirmed.bound_at);
      }
      setLibraryRefreshKey((value) => value + 1);
      notify(t("已核对启动项", "Launch options confirmed"), confirmed.title);
    } catch (error) {
      notify(t("暂未确认绑定", "Binding not confirmed"), errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const prepareCurrentBridge = async () => {
    if (!target || target.appId !== selectedAppId || !binding) {
      return;
    }
    const operationAppId = target.appId;
    let pending: InstalledTrainer | null = null;
    setBusy("prepare-bridge");
    try {
      const bridge = await prepareTrainerBridge(operationAppId, binding.id, binding.folder);
      if (!bridge.supported) {
        notify(t("同步组件不可用", "Synchronization unavailable"), bridge.reason);
        return;
      }
      const latestDetails = await readAppDetails(operationAppId);
      const originalLaunchOptions = launchOptionsBeforeBinding(
        latestDetails,
        binding,
      );
      const launchOptions = buildTrainerLaunchOptions(
        originalLaunchOptions,
        bridge.launch_executable,
        binding.executable,
      );
      if (selectedAppIdRef.current !== operationAppId) {
        throw new Error(t(
          "目标游戏已经变化，已停止更新启动项",
          "The target game changed, so updating launch options was stopped.",
        ));
      }
      pending = await bindTrainer(
        operationAppId,
        binding.id,
        bridge.launch_executable,
        originalLaunchOptions,
        launchOptions,
        latestDetails.name,
        latestDetails.targetType,
        latestDetails.shortcutExe ?? "",
        latestDetails.launchOptionsField,
        binding.folder,
        true,
      );
      await writeLaunchOptionsSafely(latestDetails, launchOptions);
      const refreshedBinding = await confirmTrainerBinding(operationAppId, binding.id, pending.bound_at ?? "");
      pending = null;
      if (target.running && refreshedBinding.bound_at) restartNeeded.set(operationAppId, refreshedBinding.bound_at);
      if (selectedAppIdRef.current === operationAppId) {
        setBinding(refreshedBinding);
        setNeedsRestart(target.running);
      }
      notify(
        t("同步组件已准备", "Synchronization ready"),
        target.running
          ? t(
            "请退出并重新启动游戏，使 bridge 与修改器一同加载",
            "Exit and restart the game so the bridge loads with the trainer.",
          )
          : t(
            "下次启动游戏时将自动连接修改器面板",
            "The trainer panel will connect automatically the next time the game starts.",
          ),
      );
    } catch (error) {
      if (pending && selectedAppIdRef.current === operationAppId) setBinding(pending);
      notify(
        pending ? t("启动项待核对", "Check launch options") : t("准备同步组件失败", "Could not prepare synchronization"),
        errorText(error),
      );
    } finally {
      setBusy(null);
    }
  };

  const changeRuntimeOption = async (
    option: TrainerRuntimeOption,
    desired: boolean,
  ) => {
    if (
      !target ||
      target.appId !== selectedAppId ||
      !runtime ||
      runtime.app_id !== target.appId ||
      runtimeOperation.current !== null
    ) {
      return false;
    }
    const ticket = Symbol();
    runtimeOperation.current = ticket;
    const operationAppId = target.appId;
    const inputRecoveryOperation =
      settingsRef.current.restore_input_on_qam_close
        ? qamInputRecoveryController.beginOperation(operationAppId)
        : null;
    let operationSucceeded = false;
    setRuntimeRequest(option.id);
    try {
      const snapshot = await setTrainerOption(
        operationAppId,
        runtime.session_id,
        option.id,
        desired,
        runtime.revision,
      );
      if (runtimeOperation.current !== ticket || snapshot.session_id !== runtime.session_id ||
          snapshot.app_id !== selectedAppIdRef.current) return false;
      acceptRuntimeSnapshot(snapshot);
      operationSucceeded = true;
      return true;
    } catch (error) {
      if (runtimeOperation.current !== ticket) return false;
      notify(t("修改器操作失败", "Trainer operation failed"), errorText(error));
      try {
        acceptRuntimeSnapshot(await getTrainerRuntime(operationAppId));
      } catch {
        // The event/polling path will retry without inventing a local state.
      }
      return false;
    } finally {
      const request = qamInputRecoveryController.finishOperation(
        inputRecoveryOperation,
        operationSucceeded,
      );
      if (runtimeOperation.current === ticket) {
        if (request) requestInputRecoveryTransition(request);
        runtimeOperation.current = null;
        setRuntimeRequest(null);
      }
    }
  };

  const changeRuntimeValue = async (
    option: TrainerRuntimeOption,
    value: string,
  ) => {
    if (
      !target ||
      target.appId !== selectedAppId ||
      !runtime ||
      runtime.app_id !== target.appId ||
      runtimeOperation.current !== null
    ) {
      return false;
    }
    const ticket = Symbol();
    runtimeOperation.current = ticket;
    const operationAppId = target.appId;
    const inputRecoveryOperation =
      settingsRef.current.restore_input_on_qam_close
        ? qamInputRecoveryController.beginOperation(operationAppId)
        : null;
    let operationSucceeded = false;
    setRuntimeRequest(option.id);
    try {
      const snapshot = await setTrainerOptionValue(
        operationAppId,
        runtime.session_id,
        option.id,
        value,
        option.value ?? "",
        runtime.revision,
      );
      if (runtimeOperation.current !== ticket || snapshot.session_id !== runtime.session_id ||
          snapshot.app_id !== selectedAppIdRef.current) return false;
      acceptRuntimeSnapshot(snapshot);
      operationSucceeded = true;
      return true;
    } catch (error) {
      if (runtimeOperation.current !== ticket) return false;
      notify(
        t("写入修改器数值失败", "Could not write trainer value"),
        errorText(error),
      );
      try {
        acceptRuntimeSnapshot(await getTrainerRuntime(operationAppId));
      } catch {
        // The event/polling path will retry without inventing a local value.
      }
      return false;
    } finally {
      const request = qamInputRecoveryController.finishOperation(
        inputRecoveryOperation,
        operationSucceeded,
      );
      if (runtimeOperation.current === ticket) {
        if (request) requestInputRecoveryTransition(request);
        runtimeOperation.current = null;
        setRuntimeRequest(null);
      }
    }
  };

  const invokeRuntimeAction = async (option: TrainerRuntimeOption) => {
    if (
      !target ||
      target.appId !== selectedAppId ||
      !runtime ||
      runtime.app_id !== target.appId ||
      runtimeOperation.current !== null
    ) {
      return false;
    }
    const ticket = Symbol();
    runtimeOperation.current = ticket;
    const operationAppId = target.appId;
    const inputRecoveryOperation =
      settingsRef.current.restore_input_on_qam_close
        ? qamInputRecoveryController.beginOperation(operationAppId)
        : null;
    let operationSucceeded = false;
    setRuntimeRequest(option.id);
    try {
      const snapshot = await invokeTrainerOption(
        operationAppId,
        runtime.session_id,
        option.id,
        runtime.revision,
      );
      if (runtimeOperation.current !== ticket || snapshot.session_id !== runtime.session_id ||
          snapshot.app_id !== selectedAppIdRef.current) return false;
      acceptRuntimeSnapshot(snapshot);
      operationSucceeded = true;
      return true;
    } catch (error) {
      if (runtimeOperation.current !== ticket) return false;
      notify(
        t("执行修改器动作失败", "Trainer action failed"),
        errorText(error),
      );
      try {
        acceptRuntimeSnapshot(await getTrainerRuntime(operationAppId));
      } catch {
        // The event/polling path will retry without inventing local success.
      }
      return false;
    } finally {
      const request = qamInputRecoveryController.finishOperation(
        inputRecoveryOperation,
        operationSucceeded,
      );
      if (runtimeOperation.current === ticket) {
        if (request) requestInputRecoveryTransition(request);
        runtimeOperation.current = null;
        setRuntimeRequest(null);
      }
    }
  };

  const removeBinding = async () => {
    if (!target || target.appId !== selectedAppId) {
      return;
    }
    const operationAppId = target.appId;
    setBusy("unbind");
    try {
      if (selectedAppIdRef.current !== operationAppId) {
        throw new Error(t(
          "目标游戏已经变化，已停止解除绑定",
          "The target game changed, so unbinding was stopped.",
        ));
      }
      if (!binding) {
        throw new Error(t(
          "当前游戏没有 TrainerDeck 绑定",
          "The current game does not have a TrainerDeck binding.",
        ));
      }
      await restoreTrainerLaunchBinding({
        app_id: operationAppId,
        managed_launch_executable: binding.managed_launch_executable || "",
        candidate_launch_executables:
          binding.candidate_launch_executables || [],
        original_launch_options: binding.original_launch_options ?? null,
        applied_launch_options: binding.applied_launch_options || "",
        target_type: binding.target_type ?? null,
        shortcut_exe: binding.shortcut_exe || "",
      });
      restartNeeded.delete(operationAppId);
      if (settingsRef.current.auto_search_and_add) {
        try {
          const next = { ...readGamePreferences(operationAppId), auto_search_and_add: false };
          storeGamePreferences(operationAppId, next);
          if (selectedAppIdRef.current === operationAppId) setOverrides({ id: operationAppId, prefs: next });
        } catch (error) {
          notify(t("未保存此游戏的自动添加偏好", "Could not save automatic setup preferences"), errorText(error));
        }
      }
      if (selectedAppIdRef.current === operationAppId) {
        automaticAddManuallySuppressed.current = true;
        setBinding(null);
        bindingRef.current = null;
        setRuntime(null);
      }
      setLibraryRefreshKey((value) => value + 1);
      notify(
        t("已解除绑定", "Trainer unbound"),
        t(
          "启动项已恢复，文件已保留。可在本游戏设置中重新开启自动添加。",
          "Launch options restored. Files kept. Re-enable automatic setup in Game Preferences.",
        ),
      );
    } catch (error) {
      notify(t("解除绑定失败", "Could not unbind trainer"), errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const openSettingsPage = useCallback(() => {
    try {
      cancelInputRecoverySession();
      Navigation.CloseSideMenus?.();
      Navigation.Navigate(SETTINGS_ROUTE);
    } catch (error) {
      notify(t("打开设置失败", "Could not open settings"), errorText(error));
    }
  }, []);

  const openRecoveryPage = useCallback(() => {
    try {
      cancelInputRecoverySession();
      Navigation.CloseSideMenus?.();
      Navigation.Navigate(RECOVERY_ROUTE);
    } catch (error) {
      notify(
        t("打开恢复页面失败", "Could not open recovery page"),
        errorText(error),
      );
    }
  }, []);

  const bindInstalledTrainer = useCallback((installation: InstalledTrainer) => {
    automaticAddGeneration.current += 1;
    automaticAddManuallySuppressed.current = true;
    return installAndBind(installation, {
      installation,
      allowExplicitTargetSelection: true,
    });
  }, [installAndBind]);

  const onLibraryOperationChange = useCallback((active: boolean) => {
    if (active) {
      automaticAddGeneration.current += 1;
      automaticAddManuallySuppressed.current = true;
    }
    setLibraryBusy(active);
  }, []);

  const disabled = busy !== null || libraryBusy || profileBusy;
  const profileOperation = (active: boolean) => {
    setProfileBusy(active);
    if (active) {
      profileApplied.current = false;
      profileRecovery.current = settingsRef.current.restore_input_on_qam_close
        ? qamInputRecoveryController.beginOperation(selectedAppId)
        : null;
    } else {
      const request = qamInputRecoveryController.finishOperation(profileRecovery.current, profileApplied.current);
      profileRecovery.current = null;
      if (request) requestInputRecoveryTransition(request);
    }
  };
  const runtimeUpgradeRequired = Boolean(
    runtime?.connected &&
      !REQUIRED_RUNTIME_CAPABILITIES.every((capability) =>
        (runtime.capabilities ?? []).includes(capability),
      ),
  );
  const nativeTrainerWindowAvailable = Boolean(
    runtime?.connected &&
      (runtime.capabilities ?? []).includes("trainer_window_visible_v1"),
  );

  const picker = runningAppId <= 0 && (
    <GamePicker current={selectedAppId} disabled={disabled}
      onSelect={(id) => { manualTargetId = id; setSelectedAppId(id); }} />
  );

  if (libraryPage) {
    return (
      <Focusable style={{
        boxSizing: "border-box", display: "flex", flexDirection: "column",
        minHeight: "100%", overflowY: "auto", paddingTop: "48px", paddingBottom: "24px",
      }}>
        {picker}
        <TrainerLibrary
          alwaysExpanded
          target={target}
          backendReady={backendStatus?.core_ready === true}
          busy={busy !== null}
          refreshKey={libraryRefreshKey}
          onBind={bindInstalledTrainer}
          onOperationChange={onLibraryOperationChange}
        />
        <PanelSection title={t("启动项管理", "Launch Options")}>
          <PanelSectionRow>
            <ButtonItem layout="below" disabled={disabled} onClick={openRecoveryPage}>
              {t("管理与恢复启动项", "Manage and Restore Launch Options")}
            </ButtonItem>
          </PanelSectionRow>
        </PanelSection>
      </Focusable>
    );
  }

  return (
    <Focusable style={{ display: "flex", flexDirection: "column" }}>
      {picker}
      <PanelSection title={t("当前目标", "Current Target")}>
        <PanelSectionRow>
          <div>
            <div style={{ fontWeight: 600 }}>
              {target
                ? target.targetType === "shortcut"
                  ? t(
                    `${target.name} · 非 Steam 快捷方式`,
                    `${target.name} · Non-Steam shortcut`,
                  )
                  : t(
                    `${target.name} · Steam 游戏`,
                    `${target.name} · Steam game`,
                  )
                : selectedAppId > 0
                  ? t("正在读取当前游戏信息", "Reading current game information")
                  : t("当前没有游戏在运行", "No game is currently running")}
            </div>
            {!binding && <SmallNote>
              {target?.running
                ? target.targetType === "shortcut"
                  ? t(
                    "已识别当前运行的非 Steam 快捷方式；绑定会写入该快捷方式自己的启动项。",
                    "The running Non-Steam shortcut was detected. Binding will update that shortcut's own launch options.",
                  )
                  : t(
                    "已识别当前运行的 Steam 游戏；可以直接搜索和绑定修改器。",
                    "The running Steam game was detected. You can search for and bind a trainer directly.",
                  )
                : target ? t("已选择此游戏。绑定后将在下次启动时生效。", "Selected. Binding takes effect on next launch.") : t(
                  "启动游戏后会自动识别；也可以在下方输入中文或英文游戏名搜索。",
                  "Start a game to detect it automatically, or enter a Chinese or English game name below.",
                )}
            </SmallNote>}
          </div>
        </PanelSectionRow>
      </PanelSection>

      {!backendChecking &&
        (backendMessage || (backendStatus && !backendStatus.ok)) && (
          <PanelSection title={t("插件后端", "Plugin Backend")}>
            <PanelSectionRow>
              <ButtonItem
                layout="below"
                description={
                  backendStatus?.core_ready
                    ? t(
                      `搜索、下载和设置可用；面板同步暂不可用：${backendMessage}`,
                      `Search, downloads, and settings are available; panel synchronization is unavailable: ${backendMessage}`,
                    )
                    : t(
                      `搜索仍可用；下载、绑定和设置保存暂不可用：${backendMessage}`,
                      `Search is still available; downloads, binding, and settings storage are unavailable: ${backendMessage}`,
                    )
                }
                onClick={() => void checkBackend()}
              >
                {t("重新检测后端", "Check Backend Again")}
              </ButtonItem>
            </PanelSectionRow>
          </PanelSection>
        )}

      {binding && (
        <PanelSection title={t("修改器面板", "Trainer Panel")}>
          <PanelSectionRow>
            <div>
              <div style={{ fontWeight: 600 }}>{binding.title}</div>
              <SmallNote>
                {binding.suspended
                  ? t("已暂时禁用。下次启动游戏时不会加载修改器。", "Disabled. The trainer will not load on the next launch.")
                  : binding.pending_confirmation
                  ? t("Steam 启动项尚未确认。请重新核对，或到故障恢复检查原设置。",
                      "Steam launch options are unconfirmed. Check them again or open Recovery.")
                  : needsRestart
                  ? t(
                    "本次游戏启动时尚未加载修改器，请重启游戏。",
                    "The trainer was not loaded for this game session. Restart the game.",
                  )
                  : runtimeUpgradeRequired
                    ? t(
                      `${nativeTrainerWindowAvailable ? "原生修改器窗口保持可用；" : ""}当前仍在运行旧版同步组件${runtime?.bridge_version ? ` ${runtime.bridge_version}` : ""}；请升级同步组件并重启游戏，以支持可编辑下拉框。`,
                      `${nativeTrainerWindowAvailable ? "The native trainer window remains available; " : ""}an older synchronization component${runtime?.bridge_version ? ` ${runtime.bridge_version}` : ""} is still running. Upgrade and restart the game to use editable dropdowns.`,
                    )
                  : runtime?.connected && runtime.game_available
                    ? nativeTrainerWindowAvailable
                      ? t(
                        "已连接 · 原生修改器窗口与 TrainerDeck 菜单同时可用",
                        "Connected · Native window and TrainerDeck available",
                      )
                      : t(
                        "已连接 · 可连续操作",
                        "Connected · Menu stays open after changes",
                      )
                    : runtime?.status === "disconnected" &&
                        runtime.options.length > 0
                      ? t(
                        `${runtime.message || "bridge 连接已断开"}；上次识别的 ${runtime.options.length} 个修改项已保留，自动重连前暂不可操作。`,
                        `${runtime.message || "The bridge is disconnected"}. ${runtime.options.length} previously detected trainer options were preserved and cannot be used until automatic reconnection.`,
                      )
                    : runtime?.message ||
                      (runtime?.status === "waiting"
                        ? t(
                          "同步组件已准备；启动游戏后将自动连接。",
                          "Synchronization is ready and will connect automatically after the game starts.",
                        )
                        : runtime?.status === "unsupported"
                          ? t(
                            "当前安装暂不支持直接同步。",
                            "This installation does not currently support direct synchronization.",
                          )
                          : target?.running
                            ? t(
                              "正在等待修改器 bridge 连接。",
                              "Waiting for the trainer bridge to connect.",
                            )
                            : t(
                              "修改器已绑定；启动游戏后将随同一 Proton 前缀运行。",
                              "The trainer is bound and will run in the same Proton prefix after the game starts.",
                            ))}
              </SmallNote>
            </div>
          </PanelSectionRow>
          {binding.pending_confirmation ? (
            <PanelSectionRow>
              <ButtonItem layout="below" disabled={disabled} onClick={() => void recheckBinding()}>
                {t("重新核对启动项", "Recheck Launch Options")}
              </ButtonItem>
            </PanelSectionRow>
          ) : !binding.suspended && (!runtime?.connected || runtimeUpgradeRequired) && (
            <PanelSectionRow>
              <ButtonItem
                layout="below"
                disabled={disabled}
                onClick={() => void prepareCurrentBridge()}
              >
                {busy === "prepare-bridge"
                  ? t("正在准备同步组件…", "Preparing synchronization…")
                  : runtimeUpgradeRequired
                    ? t(
                      "升级直接同步组件",
                      "Upgrade Direct Synchronization",
                    )
                    : t(
                      "准备或修复直接同步",
                      "Prepare or Repair Direct Synchronization",
                    )}
              </ButtonItem>
            </PanelSectionRow>
          )}
          {runtime && runtime.app_id === selectedAppId && (
            <TrainerProfiles runtime={runtime} binding={binding}
              disabled={disabled || needsRestart || runtimeUpgradeRequired || runtimeRequest !== null}
              onBusy={profileOperation} onSnapshot={acceptRuntimeSnapshot}
              onApplied={() => { profileApplied.current = true; }} />
          )}
          {runtime?.connected && runtime.app_id === selectedAppId && !needsRestart &&
            !binding.pending_confirmation && !binding.suspended && !runtimeUpgradeRequired && (
            <FavoriteMigration runtime={runtime} disabled={disabled || runtimeRequest !== null}
              onMigrated={() => setFavoriteRefresh((n) => n + 1)} />
          )}
          {runtime && (
            <RuntimeOptionsPanel
              refreshKey={favoriteRefresh}
              runtime={runtime}
              renderOption={(option) => (
                <RuntimeOptionRow
                  key={`${runtime.session_id}:${option.id}`}
                  option={option}
                  connected={runtime.connected === true}
                  disabled={
                    disabled || needsRestart || binding.pending_confirmation === true || runtimeUpgradeRequired ||
                    runtimeRequest !== null || !runtime.connected ||
                    runtime.game_available !== true
                  }
                  gameAvailable={runtime.game_available === true}
                  onToggle={(desired) => void changeRuntimeOption(option, desired)}
                  onValue={(value) => changeRuntimeValue(option, value)}
                  onAction={() => void invokeRuntimeAction(option)}
                />
              )}
            />
          )}
          {!binding.pending_confirmation && <PanelSectionRow>
            <ButtonItem layout="below" disabled={disabled || runtimeRequest !== null}
              description={t("下次启动生效，保留绑定和文件", "Applies next launch. Keeps binding and files.")}
              onClick={() => void changeSuspension()}>
              {binding.suspended ? t("恢复随游戏启动", "Enable on Launch") : t("临时禁用此修改器", "Temporarily Disable")}
            </ButtonItem>
          </PanelSectionRow>}
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              disabled={disabled}
              onClick={() => void removeBinding()}
            >
              {t("解除绑定（保留文件）", "Unbind (Keep Files)")}
            </ButtonItem>
          </PanelSectionRow>
        </PanelSection>
      )}

      {binding && (
        <PanelSectionRow>
          <ButtonItem layout="below" disabled={disabled} onClick={() => setShowSearch((open) => !open)}>
            {showSearch ? t("收起搜索", "Hide Search") : t("搜索其他修改器", "Find Another Trainer")}
          </ButtonItem>
        </PanelSectionRow>
      )}
      {(!binding || showSearch) && (
      <PanelSection title={t("搜索修改器", "Search Trainers")}>
        <PanelSectionRow>
          <TextField
            label={t(
              "游戏名（支持中文/英文部分名称，会列出多个匹配结果）",
              "Game name (partial Chinese or English names are supported)",
            )}
            value={query}
            disabled={disabled}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                void runSearch(query, "manual");
              }
            }}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            disabled={libraryBusy || (busy !== null && busy !== "search")}
            onClick={() =>
              busy === "search"
                ? cancelSearch()
                : void runSearch(query, "manual")
            }
          >
            {busy === "search"
              ? t(
                `${searchStage || "正在搜索…"}（点此取消）`,
                `${searchStage || "Searching…"} (select to cancel)`,
              )
              : t("搜索", "Search")}
          </ButtonItem>
        </PanelSectionRow>
        {warnings.map((warning) => (
          <PanelSectionRow key={warning}>
            <SmallNote>{warning}</SmallNote>
          </PanelSectionRow>
        ))}
        {results.map((entry) => {
          const exactAppMatch = Boolean(
            target && entry.compatible_app_ids?.includes(target.appId),
          );
          const manualTargetBinding = Boolean(
            target && resultMode === "manual" && target.appId === selectedAppId,
          );
          const automaticShortcutBinding = Boolean(
            target &&
              resultMode === "automatic" &&
              target.targetType === "shortcut" &&
              target.appId === selectedAppId,
          );
          const explicitTargetBinding =
            (manualTargetBinding || automaticShortcutBinding) && !exactAppMatch;
          const canBind =
            exactAppMatch || manualTargetBinding || automaticShortcutBinding;
          const matchLabel = exactAppMatch
            ? target?.targetType === "shortcut"
              ? t(
                "非 Steam 快捷方式名称匹配",
                "Non-Steam shortcut name match",
              )
              : t("游戏名称匹配，版本待核对", "Game title match. Check version")
            : automaticShortcutBinding
              ? t(
                `自动搜索结果；选择后将绑定当前非 Steam 快捷方式 ${target?.name}`,
                `Automatic search result; selecting it will bind the current Non-Steam shortcut ${target?.name}`,
              )
            : manualTargetBinding
              ? target?.targetType === "shortcut"
                ? t(
                  `手动选择后将绑定非 Steam 快捷方式 ${target.name}`,
                  `Manual selection will bind the Non-Steam shortcut ${target.name}`,
                )
                : t(
                  `手动选择后将绑定 Steam 游戏 ${target?.name}`,
                  `Manual selection will bind the Steam game ${target?.name}`,
                )
            : entry.search_match === "series"
              ? t("系列部分匹配", "Partial series match")
              : t("未确认对应当前游戏", "Not verified for the current game");
          return (
            <PanelSectionRow key={entry.id}>
              <div style={{ marginBottom: "6px" }}>
                <div style={{ fontWeight: 600 }}>{entry.title}</div>
                <SmallNote>
                  {`${entry.provider}${entry.version
                    ? ` · ${entry.version}`
                    : t(" · 版本待核对", " · Check version")} · ${matchLabel}`}
                </SmallNote>
              </div>
              <ButtonItem
                layout="below"
                disabled={disabled || backendStatus?.core_ready !== true}
                onClick={() =>
                  canBind
                    ? void installAndBind(entry, {
                        allowExplicitTargetSelection: explicitTargetBinding,
                      })
                    : void downloadOnly(entry)
                }
              >
                {backendChecking
                  ? t("正在检测插件后端…", "Checking plugin backend…")
                  : backendStatus?.core_ready !== true
                    ? t(
                      "后端不可用，暂不能下载",
                      "Backend unavailable; downloads are disabled",
                    )
                    : busy === `install:${entry.id}` ||
                        busy === `download:${entry.id}`
                      ? t("正在下载与解压…", "Downloading and extracting…")
                      : canBind
                        ? explicitTargetBinding
                          ? target?.targetType === "shortcut"
                            ? t(
                              "下载并绑定当前非 Steam 快捷方式",
                              "Download and Bind Current Non-Steam Shortcut",
                            )
                            : t(
                              "下载并绑定当前 Steam 游戏",
                              "Download and Bind Current Steam Game",
                            )
                          : t(
                            "下载并绑定当前目标",
                            "Download and Bind Current Target",
                          )
                        : t("仅下载", "Download Only")}
              </ButtonItem>
            </PanelSectionRow>
          );
        })}
      </PanelSection>
      )}

      {target && target.appId === selectedAppId && <GameSettings key={selectedAppId}
        disabled={disabled || settingsStatus !== "ready"} settings={settings} onChange={saveGameSettings} />}
      <PanelSection title={t("安全提示", "Safety Notice")}>
        <PanelSectionRow>
          <SmallNote>
            {t(
              "仅建议用于单机或离线游戏。插件不会绕过反作弊；修改器是第三方 Windows 程序，下载和运行前请自行确认来源与风险。",
              "Recommended only for single-player or offline games. This plugin does not bypass anti-cheat systems. Trainers are third-party Windows programs; verify their source and risks before downloading or running them.",
            )}
          </SmallNote>
        </PanelSectionRow>
      </PanelSection>

      <PanelSection title={t("故障恢复", "Recovery")}>
        <Diagnostics key={selectedAppId} appId={selectedAppId} />
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            description={t(
              "游戏无法启动时，按目标类型恢复 TrainerDeck 改写前的启动项",
              "If a game no longer starts, restore the launch options from before TrainerDeck changed them.",
            )}
            onClick={openRecoveryPage}
          >
            {t("一键恢复启动项", "Restore Launch Options")}
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>

      <PanelSection title={t("设置", "Settings")}>
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={openSettingsPage}>
            {t("打开设置", "Open Settings")}
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>
    </Focusable>
  );
}

function TrainerDeckLibraryPage() {
  return <Content libraryPage />;
}

export default definePlugin(() => {
  registerInputRecoveryUi();
  // The quick-access panel can be unmounted for the entire game restart.
  let lifetime: { unregister(): void } | undefined;
  try {
    const sessions = (globalThis as typeof globalThis & { SteamClient?: typeof SteamClient }).SteamClient?.GameSessions;
    lifetime = sessions?.RegisterForAppLifetimeNotifications?.((event) => {
      const id = Number(event.unAppID);
      if (!event.bRunning) restartNeeded.delete(id);
      if (event.bRunning) manualTargetId = 0;
    });
  } catch (error) {
    console.warn("TrainerDeck app lifetime subscription unavailable", error);
  }
  routerHook.addRoute(SETTINGS_ROUTE, TrainerDeckSettingsPage, { exact: true });
  routerHook.addRoute(RECOVERY_ROUTE, TrainerDeckRecoveryPage, { exact: true });
  routerHook.addRoute(LIBRARY_ROUTE, TrainerDeckLibraryPage, { exact: true });
  return {
    name: "TrainerDeck",
    titleView: <div className={staticClasses.Title}>TrainerDeck</div>,
    content: <Content />,
    icon: <FaBolt />,
    onDismount() {
      lifetime?.unregister();
      restartNeeded.clear();
      manualTargetId = 0;
      unregisterInputRecoveryUi();
      routerHook.removeRoute(SETTINGS_ROUTE);
      routerHook.removeRoute(RECOVERY_ROUTE);
      routerHook.removeRoute(LIBRARY_ROUTE);
      console.log("TrainerDeck frontend unloaded");
    },
  };
});
