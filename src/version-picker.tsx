import { toaster } from "@decky/api";
import { DialogButton, Dropdown, Focusable } from "@decky/ui";
import { useEffect, useRef, useState } from "react";

import { withTimeout } from "./async";
import { downloadTrainerVersion, listTrainerVersions } from "./backend";
import { errorText } from "./errors";
import { t } from "./i18n";
import type { InstalledTrainer, TrainerVersionList } from "./types";

interface VersionPickerProps {
  installation: InstalledTrainer;
  disabled: boolean;
  onBusy: (active: boolean) => boolean | void;
  onDownloaded: (item: InstalledTrainer) => void | Promise<void>;
}

type Candidate = TrainerVersionList["candidates"][number];
type Operation = "check" | "download";
type SharedState = typeof globalThis & {
  __trainerDeckInstallLockV1?: { startedAt: number; token: string };
};

function versionLabel(file: Candidate, index: number, latestId: string) {
  return [
    String(index + 1) + ".",
    file.version || t("版本未知", "Unknown version"),
    file.added_at.slice(0, 10),
    file.id === latestId ? t("最近添加", "Newest") : "",
    file.matches_installed ? t("本地同链接", "Same link") : "",
  ].filter(Boolean).join("  ");
}

function failure(reason: string) {
  if (/429|too many requests|rate limit|请求过多|限频/i.test(reason)) {
    return t("FLiNG 暂时限制了请求，请稍后重试。", "FLiNG is rate limiting requests. Try again later.");
  }
  if (/已变化|已下架|版本标识|重新查询|已失效/i.test(reason)) {
    return t("这个文件已变更或下架，请重新检查版本。", "This file changed or was removed. Check versions again.");
  }
  if (/找不到已安装|本地修改器版本/i.test(reason)) {
    return t("本地文件已变化，请刷新修改器库。", "The local installation changed. Refresh the library.");
  }
  if (/没有可识别|官方详情页|来源地址|重定向/i.test(reason)) {
    return t("未找到可验证的 FLiNG 文件。", "No verified FLiNG files were found.");
  }
  if (/timeout|timed out|network|offline|连接|超时|网络|请求失败|查询 FLiNG 版本失败/i.test(reason)) {
    return t("无法连接 FLiNG，请检查网络后重试。", "Cannot reach FLiNG. Check your connection and retry.");
  }
  return reason;
}

function comparison(catalog: TrainerVersionList) {
  if (catalog.update_status === "newer_candidate") {
    return t("发现比当前下载链接更晚添加的文件。", "A file was added after the one linked to this installation.");
  }
  if (catalog.update_status === "same_link") {
    return t("最近添加的文件与本地记录使用同一链接。", "The newest file uses the same link as this installation.");
  }
  return t("无法确定哪个文件比本地版本更新。", "Could not determine which file is newer than your local version.");
}

export function VersionPicker({ installation, disabled, onBusy, onDownloaded }: VersionPickerProps) {
  const { id, folder, provider, page_url } = installation;
  const [catalog, setCatalog] = useState<TrainerVersionList | null>(null);
  const [selection, setSelection] = useState("");
  const [operation, setOperation] = useState<Operation | null>(null);
  const [message, setMessage] = useState("");
  const generation = useRef(0);
  const mounted = useRef(false);
  const eligible = provider === "fling-official" && !!page_url;
  const enabled = useRef(false);
  enabled.current = eligible && !disabled && !operation;
  const selected = catalog?.candidates.find((item) => item.id === selection);

  useEffect(() => {
    mounted.current = true;
    setCatalog(null);
    setSelection("");
    setMessage("");
    setOperation(null);
    return () => {
      mounted.current = false;
      generation.current += 1;
    };
  }, [id, folder, page_url]);

  if (!eligible) return null;

  const run = async (file?: Candidate) => {
    if (!mounted.current || !enabled.current) return;
    const shared = globalThis as SharedState;
    // The QAM and library can be mounted independently. Use the install lock
    // that also guards ordinary downloads, even if this row is filtered out.
    if (shared.__trainerDeckInstallLockV1) {
      setMessage(t("已有任务正在进行，请稍候。", "Another operation is in progress. Please wait."));
      return;
    }
    if (onBusy(true) === false) return;
    const lock = { startedAt: Date.now(), token: "version:" + id + ":" + Date.now() };
    shared.__trainerDeckInstallLockV1 = lock;
    const request = generation.current;
    const current = () => mounted.current && generation.current === request;
    setOperation(file ? "download" : "check");
    setMessage("");
    try {
      if (!file) {
        const result = await withTimeout(
          listTrainerVersions(id, folder), 15000,
          t("查询 FLiNG 超时，请稍后重试。", "FLiNG timed out. Please retry later."),
        );
        if (!current()) return;
        if (!result.candidates.length) {
          throw new Error(t("未找到可下载的版本。", "No downloadable versions were found."));
        }
        setCatalog(result);
        setSelection(result.latest_id || result.candidates[0].id);
        return;
      }

      // A timed-out mutation could still be writing files. Hold both locks
      // until the backend actually finishes, including after navigation.
      const installed = await downloadTrainerVersion(id, folder, file.id);
      const notice = t(
        "原绑定已保留。要切换或回滚，请在库中选择相应版本并绑定当前游戏。",
        "Your binding is unchanged. To switch or roll back, bind the desired local version to the current game.",
      );
      toaster.toast({
        title: t("版本已下载到修改器库", "Version downloaded to library"),
        body: (installed.download_name || file.download_name) + " · " + notice,
        duration: 7000,
      });
      if (current()) setMessage(notice);
      try {
        await onDownloaded(installed);
      } catch {
        const refresh = t("下载已完成，请手动刷新修改器库。", "Download complete. Refresh the library manually.");
        if (current()) setMessage(refresh);
      }
    } catch (error) {
      const reason = errorText(error);
      const message = failure(reason);
      if (current()) {
        setCatalog(null);
        setSelection("");
        setMessage(message);
      } else if (file) {
        toaster.toast({ title: t("版本下载失败", "Version download failed"), body: message });
      }
    } finally {
      if (shared.__trainerDeckInstallLockV1 === lock) delete shared.__trainerDeckInstallLockV1;
      if (current()) setOperation(null);
      onBusy(false);
    }
  };

  const blocked = disabled || operation !== null;
  return (
    <Focusable flow-children="vertical" style={{
      display: "flex", flexDirection: "column", gap: "7px", margin: "8px 0",
      fontSize: "12px", lineHeight: 1.5, overflowWrap: "anywhere",
    }}>
      <DialogButton disabled={blocked} onClick={() => void run()}>
        {operation === "check" ? t("正在查询 FLiNG…", "Checking FLiNG…")
          : catalog || message ? t("重新检查版本", "Check Versions Again")
          : t("检查可用版本", "Check Versions")}
      </DialogButton>
      {message && <div role="status">{message}</div>}
      {catalog && selected && <>
        <div role="status">{comparison(catalog)}</div>
        {(catalog.game_version || catalog.page_updated) && (
          <div style={{ opacity: 0.8 }}>
            {[
              catalog.game_version && t("页面适用游戏版本 ", "Listed game version ") + catalog.game_version,
              catalog.page_updated && t("页面更新于 ", "Page updated ") + catalog.page_updated,
            ].filter(Boolean).join(" · ")}
          </div>
        )}
        <Dropdown
          focusable
          disabled={blocked}
          menuLabel={t("选择 FLiNG 文件", "Select FLiNG file")}
          rgOptions={catalog.candidates.map((file, index) => ({
            data: file.id, label: versionLabel(file, index, catalog.latest_id),
          }))}
          selectedOption={selected.id}
          onChange={({ data }) => {
            if (enabled.current && catalog.candidates.some((file) => file.id === data)) {
              setSelection(data);
              setMessage("");
            }
          }}
        />
        <div>
          <div>{selected.download_name}</div>
          <div>{[
            selected.added_at && t("文件添加于 ", "File added ") + selected.added_at,
            selected.size,
          ].filter(Boolean).join(" · ")}</div>
          <div style={{ opacity: 0.8 }}>{t(
            "下载到库中，保留原文件和游戏绑定。",
            "Downloads a separate copy and keeps your current binding.",
          )}</div>
        </div>
        <Focusable flow-children="horizontal" style={{ display: "flex", gap: "8px" }}>
          <DialogButton style={{ minWidth: 0, flex: 2 }} disabled={blocked} onClick={() => void run(selected)}>
            {operation === "download" ? t("正在下载…", "Downloading…")
              : selected.matches_installed ? t("重新下载此文件", "Download Again")
              : t("下载所选版本", "Download Selected")}
          </DialogButton>
          <DialogButton
            style={{ minWidth: 0, flex: 1 }}
            disabled={blocked}
            onClick={() => { setCatalog(null); setMessage(""); }}
          >
            {t("收起", "Close")}
          </DialogButton>
        </Focusable>
      </>}
    </Focusable>
  );
}
