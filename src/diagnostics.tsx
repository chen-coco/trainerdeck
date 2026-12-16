import { ButtonItem, PanelSectionRow } from "@decky/ui";
import { useEffect, useRef, useState } from "react";
import { withTimeout } from "./async";
import { trainerDiagnostics } from "./backend";
import { errorText } from "./errors";
import { t } from "./i18n";
import type { TrainerHealth } from "./types";

export function compatibility(report: TrainerHealth) {
  if (!report.core_ready || !report.runtime_ready || !report.bridge_assets_ready) {
    return t("同步组件不可用，请检查后端和安装包", "Check the backend and bridge installation");
  }
  if (report.status === "unsupported") return t("此版本请使用原生窗口", "Use the native trainer window");
  if (!report.connected) {
    if (report.status === "disconnected") return t("同步连接已断开", "Bridge disconnected");
    return t("尚未连接，兼容性待确认", "Not connected. Compatibility unknown");
  }
  if (!report.selection_snapshot_v2 || !report.guarded_commands) {
    return t("请升级同步组件并重启游戏", "Upgrade the bridge and restart the game");
  }
  if (!report.game_available) return t("同步已连接，等待游戏", "Connected. Waiting for the game");
  if (!report.options) return t("尚未读到菜单", "Waiting for menu data");
  if (report.unknown_options || report.choice_issues) {
    return t("部分控件需在原生窗口核对", "Check some controls in the native window");
  }
  return t("当前菜单已识别", "Current menu recognized");
}

const mark = (value: boolean | null) => value === null ? t("未知", "Unknown") :
  value ? t("正常", "OK") : t("请检查", "Check");

export function Diagnostics({ appId }: { appId: number }) {
  const [result, setResult] = useState<{ report: TrainerHealth; path: string } | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const guard = useRef(0);
  useEffect(() => () => { guard.current++; }, []);
  const check = async (exportReport: boolean) => {
    if (busy) return;
    const key = ++guard.current;
    setBusy(true);
    setMessage("");
    try {
      const response = await withTimeout(trainerDiagnostics(appId, exportReport), 12000,
        t("健康检查超时，请重试", "Health check timed out. Retry."));
      if (key === guard.current) setResult(response);
    } catch (error) {
      if (key === guard.current) {
        setResult(null);
        setMessage(errorText(error));
      }
    } finally {
      if (key === guard.current) setBusy(false);
    }
  };
  const r = result?.report;
  return <PanelSectionRow>
    <ButtonItem layout="below" disabled={busy} onClick={() => void check(false)}>
      {busy ? t("检查中…", "Checking…") : r ? t("重新检查", "Refresh Health") : t("健康与兼容性检查", "Check Health and Compatibility")}
    </ButtonItem>
    {message && <div role="alert">{message}</div>}
    {r && <>
      <div style={{ padding: "8px 0", fontSize: "13px", lineHeight: 1.6, overflowWrap: "anywhere" }}>
        <strong>{compatibility(r)}</strong>
        <div>TrainerDeck {r.plugin_version} · Python {r.python_version}</div>
        <div>Bridge {r.bridge_version || "—"} · {mark(r.bridge_assets_ready)}</div>
        <div>{t("后端", "Backend")} {mark(r.core_ready)} · {t("同步服务", "Sync")} {mark(r.runtime_ready)}</div>
        <div>{t("设置目录", "Settings")} {mark(r.settings_writable)} · {t("运行目录", "Runtime")} {mark(r.runtime_writable)}</div>
        <div>{t("下载目录", "Downloads")} {mark(r.trainer_writable)}</div>
        <div>{t("绑定", "Bindings")} {r.bindings ?? "?"} · {t("待核对", "Unconfirmed")} {r.pending_bindings ?? "?"}</div>
        <div>{t("修改项", "Options")} {r.options} · {t("未识别", "Unknown")} {r.unknown_options}</div>
        <div>{t("列表异常", "List issues")} {r.choice_issues} · {t("等待回执", "Pending")} {r.pending_commands}</div>
        {result?.path && <div>{t("已保存至", "Saved to")} {result.path}</div>}
      </div>
      <ButtonItem layout="below" disabled={busy} onClick={() => void check(true)}
        description={t("仅保存版本、状态与计数，不上传", "Versions, status and counts only. Stored locally.")}>
        {t("导出脱敏报告", "Export Redacted Report")}
      </ButtonItem>
      <ButtonItem layout="below" disabled={busy} onClick={() => setResult(null)}>{t("收起报告", "Hide Report")}</ButtonItem>
    </>}
  </PanelSectionRow>;
}
