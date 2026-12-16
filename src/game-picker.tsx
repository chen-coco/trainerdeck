import { ButtonItem, PanelSection, PanelSectionRow, TextField, ToggleField } from "@decky/ui";
import { useMemo, useState } from "react";
import { localGames } from "./game-preferences";
import type { GamePreferences } from "./game-preferences";
import { t } from "./i18n";
import type { TrainerDeckSettings } from "./types";

export function GamePicker({ disabled, current, onSelect }: {
  disabled: boolean; current: number; onSelect: (appId: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const games = useMemo(() => open ? localGames(window.appStore, query) : [], [query, open]);
  const choose = (id: number) => {
    onSelect(id);
    setOpen(false);
    setQuery("");
  };
  return (
    <PanelSection title={t("启动前绑定", "Bind Before Launch")}>
      <PanelSectionRow>
        <ButtonItem layout="below" disabled={disabled} onClick={() => setOpen(!open)}>
          {open ? t("收起游戏列表", "Hide Games") : current ? t("切换游戏", "Change Game") : t("从本机游戏库选择", "Choose a Library Game")}
        </ButtonItem>
      </PanelSectionRow>
      {open && <>
        <PanelSectionRow>
          <TextField label={t("游戏名或 AppID", "Name or AppID")} value={query} disabled={disabled}
            onChange={(event) => setQuery(event.currentTarget.value)} />
        </PanelSectionRow>
        {games.map(({ id, name }) => (
          <PanelSectionRow key={id}>
            <ButtonItem layout="below" disabled={disabled || id === current}
              description={String(id)} onClick={() => choose(id)}>{name}</ButtonItem>
          </PanelSectionRow>
        ))}
        {!games.length && <PanelSectionRow>
          {t("未找到游戏。可输入本机游戏的 AppID，或运行游戏后再打开插件。",
            "No games found. Enter a local AppID or start the game and reopen the plugin.")}
        </PanelSectionRow>}
        {current > 0 && <PanelSectionRow>
          <ButtonItem layout="below" disabled={disabled} onClick={() => choose(0)}>
            {t("清除当前选择", "Clear Selection")}
          </ButtonItem>
        </PanelSectionRow>}
      </>}
    </PanelSection>
  );
}

export function GameSettings({ settings, disabled, onChange }: {
  settings: TrainerDeckSettings; disabled: boolean; onChange: (prefs: GamePreferences) => void;
}) {
  const [open, setOpen] = useState(false);
  return <PanelSection title={t("游戏偏好", "Game Preferences")}>
    <PanelSectionRow>
      <ButtonItem layout="below" onClick={() => setOpen(!open)}>
        {open ? t("收起本游戏设置", "Hide Overrides") : t("单独设置此游戏", "Customize This Game")}
      </ButtonItem>
    </PanelSectionRow>
    {open && <>
      <PanelSectionRow><ToggleField label={t("自动搜索并添加", "Automatic Setup")}
        checked={settings.auto_search_and_add} disabled={disabled}
        onChange={(auto_search_and_add) => onChange({ auto_search_and_add })} /></PanelSectionRow>
      <PanelSectionRow><ToggleField label={t("关闭侧栏时恢复输入", "Restore Input on Close")}
        checked={settings.restore_input_on_qam_close} disabled={disabled}
        onChange={(restore_input_on_qam_close) => onChange({ restore_input_on_qam_close })} /></PanelSectionRow>
      <PanelSectionRow><ButtonItem layout="below" disabled={disabled}
        onClick={() => onChange({})}>{t("恢复跟随全局设置", "Use Global Settings")}</ButtonItem></PanelSectionRow>
    </>}
  </PanelSection>;
}
