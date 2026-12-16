import { ButtonItem, DialogButton, Dropdown, Focusable, TextField, ToggleField } from "@decky/ui";
import { useEffect, useRef, useState } from "react";
import { FaExclamationCircle } from "react-icons/fa";
import { localizedTrainerText, runtimeErrorText, t } from "./i18n";
import { stepRuntimeValue } from "./runtime-controls";
import type { TrainerRuntimeOption } from "./types";

export function SmallNote({ children }: { children: string }) {
  return (
    <div style={{ fontSize: "12px", lineHeight: 1.35, opacity: 0.78 }}>
      {children}
    </div>
  );
}

export function RuntimeOptionRow({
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
  onValue: (value: string, fromList?: boolean) => Promise<boolean>;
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

  // Submitting an unchanged staged value can still turn on its paired switch.
  // Apply the same guard to a keyboard submission and the on-screen button.
  const unchangedValue = (input: string) => {
    if (option.value_apply_mode === "invoke") return false;
    const value = input.trim();
    const original = (option.value ?? "").trim();
    return value === original || (valueIsNumeric && value !== "" && original !== "" &&
      Number.isFinite(Number(value)) && Number(value) === Number(original));
  };

  const submitValue = async () => {
    if (rowDisabled || !hasEditor || submitting.current || composing.current) return;
    const current = latestEdit.current;
    const value = (current?.value ?? option.value ?? "").trim();
    if (unchangedValue(value)) return;
    const error = validateValue(value, current?.fromList === true);
    setValidationError(error);
    if (error) return;
    submitting.current = true;
    try {
      // The final RPC result can arrive without a rendered pending frame. On
      // success resume following the native control, even when it was cleared.
      if (await onValue(value, current?.fromList === true) && latestEdit.current === current) updateEdit(null);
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
    runtimeErrorText(option.action_error || option.value_error || option.error || "") ||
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
                  disabled={rowDisabled || Boolean(choiceError) || unchangedValue(draft)}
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
