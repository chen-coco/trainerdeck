import { toaster } from "@decky/api";
import { ButtonItem, DialogButton, Focusable, PanelSectionRow, TextField } from "@decky/ui";
import { useEffect, useRef, useState } from "react";

import { withTimeout } from "./async";
import { getTrainerRuntime, setTrainerOption, setTrainerOptionValue } from "./backend";
import { errorText } from "./errors";
import { t } from "./i18n";
import {
  assertSameSession, deleteProfile, enabledItems, executeChanges, prepareChanges, profileScope,
  profileSession, readProfiles, restorableItems, saveProfile,
  type ProfileChange, type ProfileItem, type ProfileOperation, type TrainerProfile,
} from "./profiles-core";
import { currentRunningAppId } from "./steam";
import type { InstalledTrainer, TrainerRuntimeSnapshot as Snapshot } from "./types";

interface ProfileProps {
  runtime: Snapshot;
  binding: InstalledTrainer | null;
  disabled: boolean;
  onSnapshot: (snapshot: Snapshot) => void;
  onBusy: (active: boolean) => void;
  onApplied?: () => void;
}

// A QAM remount must keep the confirmed pause record. Never persist a session
// identifier or replay it after a game restart.
let paused: { key: string; revision: number; items: ProfileItem[] } | undefined;
let running = false;
const note = { fontSize: "12px", lineHeight: 1.5, overflowWrap: "anywhere" as const };
const button = { minWidth: 0, width: "100%", padding: "8px 4px", fontSize: "14px" };
const pair = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "6px", width: "100%" };

export function TrainerProfiles(props: ProfileProps) {
  const { binding, runtime } = props;
  const session = profileSession(runtime);
  if (!binding || binding.pending_confirmation || binding.suspended || !session ||
    (binding.app_id !== undefined && binding.app_id !== runtime.app_id)) return null;
  const key = JSON.stringify([session, binding.id, binding.bound_at]);
  return <ProfileControls key={key} {...props} sessionKey={key} />;
}

function ProfileControls({
  runtime, sessionKey, disabled, onSnapshot, onBusy, onApplied,
}: ProfileProps & { sessionKey: string }) {
  const [profiles, setProfiles] = useState<TrainerProfile[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const [review, setReview] = useState<{
    profile: TrainerProfile; changes: ProfileChange[]; deleting: boolean;
  } | null>(null);
  const [progress, setProgress] = useState("");
  const mounted = useRef(true);
  const cancelled = useRef(false);
  const latest = useRef(runtime);
  latest.current = runtime;
  const scope = profileScope(runtime);
  const enabled = enabledItems(runtime);
  const pausedHere = paused?.key === sessionKey ? paused : undefined;
  const suspended = pausedHere ? restorableItems(runtime, pausedHere.items) : [];
  const busy = Boolean(progress);
  const pending = runtime.options.some((option) => option.pending || option.value_pending || option.action_pending);
  const blocked = busy || disabled || !runtime.connected || !runtime.game_available || pending;

  useEffect(() => {
    mounted.current = true;
    try { setProfiles(readProfiles(window.localStorage, scope)); }
    catch (error) { setMessage(errorText(error)); }
    return () => { mounted.current = false; cancelled.current = true; };
  }, [scope]);

  useEffect(() => {
    if (!paused || paused.key !== sessionKey || running || pending || !runtime.connected ||
      !runtime.game_available || runtime.revision < paused.revision) return;
    // A manually enabled option no longer belongs to the pause record, even
    // when the player later turns it off again.
    const remaining = restorableItems(runtime, paused.items);
    paused = remaining.length ? { key: sessionKey, revision: runtime.revision, items: remaining } : undefined;
  }, [runtime, sessionKey, pending, busy]);

  const run = async (mode: ProfileOperation | "save", changes: ProfileChange[] = []) => {
    if (running || blocked) return;
    running = true;
    cancelled.current = false;
    onBusy(true);
    setReview(null);
    setMessage("");
    let completed = 0;
    const current = () => mounted.current && !cancelled.current && currentRunningAppId() === runtime.app_id
      && latest.current.connected && latest.current.game_available === true
      && profileSession(latest.current) === profileSession(runtime);
    const timeout = t("等待确认超时，请检查当前状态", "Confirmation timed out. Check the current state.");
    const read = (app: number) => withTimeout(getTrainerRuntime(app), 5000, timeout);
    const report = (text: string) => {
      if (mounted.current) setMessage(text);
      else toaster.toast({ title: "TrainerDeck", body: text });
    };
    const counter = () => t(`已确认 ${completed}/${changes.length} 项`, `${completed}/${changes.length} confirmed`);
    try {
      if (mode === "save") {
        setProgress(t("正在读取已开启项目…", "Reading enabled options…"));
        const fresh = await read(runtime.app_id);
        if (!current()) return;
        assertSameSession(runtime, fresh);
        onSnapshot(fresh);
        if (fresh.options.some((option) => option.pending || option.value_pending || option.action_pending)) {
          throw new Error(t("还有操作未确认，请稍后再保存", "An operation is pending. Save again shortly."));
        }
        const saved = saveProfile(window.localStorage, fresh, name);
        setProfiles(saved);
        setName("");
        report(t(`已保存“${saved[0].name}”`, `Saved “${saved[0].name}”`));
        return;
      }
      setProgress(counter());
      await executeChanges(runtime, mode, changes, {
        read, current, publish: onSnapshot,
        toggle: (...args) => withTimeout(setTrainerOption(...args), 8000, timeout),
        write: (...args) => withTimeout(setTrainerOptionValue(...args), 16000, timeout),
        confirmed(item, snapshot) {
          const items = paused?.key === sessionKey ? paused.items.filter((entry) => entry.id !== item.id) : [];
          if (mode === "pause") items.push(item);
          paused = items.length ? { key: sessionKey, revision: snapshot.revision, items } : undefined;
          completed++;
          if (mounted.current) setProgress(counter());
        },
      });
      report(counter());
    } catch (error) {
      const label = changes[completed]?.label;
      report([mode === "save" ? "" : counter(), label, errorText(error)].filter(Boolean).join(" · "));
      if (mode !== "save" && current()) {
        try {
          const fresh = await read(runtime.app_id);
          assertSameSession(runtime, fresh);
          if (current()) onSnapshot(fresh);
        } catch { /* Normal panel polling will reconcile an uncertain result. */ }
      }
    } finally {
      running = false;
      if (mounted.current) setProgress("");
      try {
        if (completed > 0 && currentRunningAppId() === runtime.app_id) onApplied?.();
      } finally { onBusy(false); }
    }
  };

  const pauseOrResume = () => {
    const mode = suspended.length ? "resume" : "pause";
    try {
      void run(mode, prepareChanges(runtime, mode, suspended.length ? suspended : enabled));
    } catch (error) { setMessage(errorText(error)); }
  };
  const preview = (profile: TrainerProfile) => {
    setMessage("");
    try {
      const changes = prepareChanges(runtime, "apply", profile.items);
      if (changes.length) setReview({ profile, changes, deleting: false });
      else setMessage(t("方案中的项目均已开启且数值一致", "All profile settings already match."));
    } catch (error) { setMessage(errorText(error)); }
  };
  const confirm = () => {
    if (!review) return;
    if (!review.deleting) { void run("apply", review.changes); return; }
    try {
      setProfiles(deleteProfile(window.localStorage, review.profile));
      setMessage(t("已删除方案，当前修改保持不变", "Profile deleted. Current settings were kept."));
    } catch (error) { setMessage(errorText(error)); }
    setReview(null);
  };

  return (
    <>
      <PanelSectionRow>
        <Focusable flow-children="horizontal" style={pair}>
          <DialogButton style={button} disabled={busy} onClick={() => {
            setExpanded(!expanded); setReview(null); setMessage("");
          }}>
            {expanded ? t("收起方案", "Close profiles") : t(`方案 (${profiles.length})`, `Profiles (${profiles.length})`)}
          </DialogButton>
          <DialogButton style={button} disabled={blocked || !!review || !(suspended.length || enabled.length)} onClick={pauseOrResume}>
            {suspended.length
              ? t(`恢复 ${suspended.length} 项`, `Resume (${suspended.length})`)
              : t(`暂停 ${enabled.length} 项`, `Pause (${enabled.length})`)}
          </DialogButton>
        </Focusable>
      </PanelSectionRow>
      {busy && (
        <PanelSectionRow>
          <ButtonItem layout="below" description={progress} onClick={() => { cancelled.current = true; }}>
            {t("停止后续操作", "Stop remaining changes")}
          </ButtonItem>
        </PanelSectionRow>
      )}
      {message && <PanelSectionRow><div style={note} role="status">{message}</div></PanelSectionRow>}
      {expanded && !busy && !review && (
        <>
          <PanelSectionRow>
            <div style={note}>
              {t("仅在本机保存当前游戏和本版修改器已开启的可逆开关及关联数值。应用时保留其他项目。暂停记录仅限本次游戏。",
                "Profiles are local to this game and trainer version. They save enabled toggles and linked values, leaving other options alone. Pause lasts for this session.")}
            </div>
          </PanelSectionRow>
          {profiles.map((profile) => (
            <PanelSectionRow key={profile.name}>
              <div style={{ width: "100%" }}>
                <div style={note}>{profile.name} · {t(`${profile.items.length} 项`, `${profile.items.length} options`)}</div>
                <Focusable flow-children="horizontal" style={pair}>
                  <DialogButton style={button} disabled={blocked} onClick={() => preview(profile)}>
                    {t("查看并应用", "Review")}
                  </DialogButton>
                  <DialogButton style={button} onClick={() => setReview({ profile, changes: [], deleting: true })}>
                    {t("删除", "Delete")}
                  </DialogButton>
                </Focusable>
              </div>
            </PanelSectionRow>
          ))}
          <PanelSectionRow>
            <TextField label={t("新方案名称", "New profile name")} value={name} bShowClearAction
              onChange={(event) => setName(event.currentTarget.value)} />
          </PanelSectionRow>
          <PanelSectionRow>
            <ButtonItem layout="below" disabled={blocked || !name.trim() || !enabled.length} onClick={() => void run("save")}>
              {t(`保存已开启的 ${enabled.length} 项`, `Save ${enabled.length} enabled options`)}
            </ButtonItem>
          </PanelSectionRow>
        </>
      )}
      {review && (
        <>
          <PanelSectionRow>
            <div style={note}>
              {review.deleting
                ? t(`删除“${review.profile.name}”？`, `Delete “${review.profile.name}”?`)
                : t(`“${review.profile.name}”将更改以下项目`, `“${review.profile.name}” will change these options`)}
              {review.changes.map((change) => (
                <div key={change.item.id}>
                  {change.label} · {change.writeValue
                    ? change.previous
                      ? t(`${change.previousValue} → ${change.item.value}，关闭后重新开启`,
                          `${change.previousValue} → ${change.item.value}, toggle off and back on`)
                      : t(`${change.previousValue} → ${change.item.value}，同时开启`,
                          `${change.previousValue} → ${change.item.value}, enable`)
                    : t("开启", "Enable")}
                </div>
              ))}
            </div>
          </PanelSectionRow>
          <PanelSectionRow>
            <Focusable flow-children="horizontal" style={pair}>
              <DialogButton style={button} onClick={() => setReview(null)}>{t("取消", "Cancel")}</DialogButton>
              <DialogButton style={button} disabled={!review.deleting && blocked} onClick={confirm}>
                {review.deleting ? t("确认删除", "Delete") : t("应用方案", "Apply")}
              </DialogButton>
            </Focusable>
          </PanelSectionRow>
        </>
      )}
    </>
  );
}
