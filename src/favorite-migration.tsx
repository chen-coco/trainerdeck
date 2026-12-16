import { ButtonItem, PanelSectionRow, ToggleField } from "@decky/ui";
import { useEffect, useRef, useState } from "react";

import { withTimeout } from "./async";
import { getOptionFavorites, getTrainerRuntime, setOptionFavorite } from "./backend";
import { errorText } from "./errors";
import {
  favoriteIds, favoriteMenu, migrationSession, previewFavorites, rememberFavoriteMenu,
  type FavoriteMenu, type MigrationPreview,
} from "./favorite-migration-model";
import { t } from "./i18n";
import type { TrainerRuntimeSnapshot } from "./types";

interface FavoriteMigrationProps {
  runtime: TrainerRuntimeSnapshot;
  disabled: boolean;
  onMigrated: () => void;
}

const note = { fontSize: "12px", lineHeight: 1.5, overflowWrap: "anywhere" as const };
const saving = new Set<string>();

export function FavoriteMigration(props: FavoriteMigrationProps) {
  const session = migrationSession(props.runtime);
  if (!session || !props.runtime.options.length) return null;
  return <MigrationPanel key={session} {...props} session={session} />;
}

function MigrationPanel(props: FavoriteMigrationProps & { session: string }) {
  const { runtime, session, disabled } = props;
  const [sources, setSources] = useState<FavoriteMenu[]>([]);
  const [review, setReview] = useState<MigrationPreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const mounted = useRef(false);
  const latest = useRef(props);
  latest.current = props;
  const menu = favoriteMenu(runtime);
  const identity = JSON.stringify(menu.entries);
  const scope = `${menu.appId}:${menu.hash}`;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    setReview(null);
    setMessage("");
    try {
      setSources(rememberFavoriteMenu(window.localStorage, menu));
    } catch (error) {
      setSources([]);
      setMessage(errorText(error));
    }
  }, [session, identity]);

  if (!sources.length && !message) return null;
  const verify = () => {
    if (!mounted.current || latest.current.disabled ||
        migrationSession(latest.current.runtime) !== session ||
        JSON.stringify(favoriteMenu(latest.current.runtime).entries) !== identity) {
      throw new Error(t("菜单或会话已变化，请重新预览。", "The menu or session changed. Review again."));
    }
  };
  const timeout = t("收藏请求超时，请重新读取确认。", "Favorites request timed out. Reload to check.");
  const read = async (hash: string) =>
    favoriteIds(await withTimeout(getOptionFavorites(menu.appId, hash), 8000, timeout));

  const preview = async () => {
    if (!mounted.current || locked.current || disabled) return;
    locked.current = true;
    setBusy(true);
    setMessage(t("正在核对旧版收藏…", "Checking previous favorites…"));
    try {
      const target = await read(menu.hash);
      verify();
      let candidate: MigrationPreview | undefined;
      for (const source of sources) {
        const ids = await read(source.hash);
        verify();
        if (!ids.size) continue;
        const plan = previewFavorites(source, ids, runtime, target);
        if (!candidate || plan.items.length) candidate = plan;
        if (plan.items.length) break;
      }
      if (candidate) {
        setReview(candidate);
        setSelected(new Set(candidate.items.map(({ id }) => id)));
        setMessage("");
      } else {
        setMessage(t("最近使用的旧版没有收藏。", "No favorites found in recent versions."));
      }
    } catch (error) {
      if (mounted.current) setMessage(errorText(error));
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const confirm = async () => {
    if (!review || !selected.size || !mounted.current || locked.current || disabled) return;
    if (saving.has(scope)) {
      setMessage(t("此版本正在导入收藏，请稍后重新预览。", "An import is in progress. Review again shortly."));
      return;
    }
    locked.current = true;
    saving.add(scope);
    setBusy(true);
    setReview(null);
    const requested = review.items.filter(({ id }) => selected.has(id));
    let attempted = false;
    let completed = 0;
    const progress = () => t(`已导入 ${completed}/${requested.length} 项`, `Imported ${completed}/${requested.length}`);
    setMessage(progress());
    try {
      verify();
      const [sourceIds, targetIds, fresh] = await Promise.all([
        read(review.source.hash), read(menu.hash),
        withTimeout(getTrainerRuntime(menu.appId), 8000, timeout),
      ]);
      verify();
      if (migrationSession(fresh) !== session || fresh.revision < runtime.revision) {
        throw new Error(t("当前会话已变化，请重新预览。", "The session changed. Review again."));
      }
      const checked = previewFavorites(review.source, sourceIds, fresh, targetIds);
      const matches = new Map(checked.items.map(({ id, signature }) => [id, signature]));
      if (requested.some(({ id, signature }) => matches.get(id) !== signature)) {
        throw new Error(t("收藏或修改项已变化，请重新预览。", "Favorites or options changed. Review again."));
      }
      // Use only additive, hash-scoped writes. A partial import can be retried
      // from the next preview without reverting the player's other favorites.
      for (const { id } of requested) {
        verify();
        attempted = true;
        const saved = await withTimeout(setOptionFavorite(menu.appId, menu.hash, id, true), 8000, timeout);
        if (!favoriteIds(saved).has(id)) {
          throw new Error(t("未能确认收藏，请重新预览。", "Favorite was not confirmed. Review again."));
        }
        completed++;
        verify();
        setMessage(progress());
      }
    } catch (error) {
      if (mounted.current) setMessage(`${progress()} · ${errorText(error)}`);
    } finally {
      saving.delete(scope);
      locked.current = false;
      if (mounted.current) {
        setBusy(false);
        if (attempted && migrationSession(latest.current.runtime) === session) latest.current.onMigrated();
      }
    }
  };

  return (
    <>
      {!busy && !review && sources.length > 0 && (
        <PanelSectionRow>
          <ButtonItem layout="below" disabled={disabled} onClick={() => void preview()}>
            {t("预览旧版收藏", "Review previous favorites")}
          </ButtonItem>
        </PanelSectionRow>
      )}
      {message && <PanelSectionRow><div role="status" style={note}>{message}</div></PanelSectionRow>}
      {review && (
        <>
          <PanelSectionRow>
            <div style={note}>
              {t(
                `来源 ${review.source.hash.slice(0, 8)} · 可导入 ${review.items.length} 项 · 已收藏 ${review.existing} 项 · 不匹配 ${review.skipped} 项`,
                `From ${review.source.hash.slice(0, 8)} · ${review.items.length} compatible · ${review.existing} already saved · ${review.skipped} unmatched`,
              )}
              <div>{t("仅添加勾选的收藏，保留两个版本原有的收藏。不会启用修改项。",
                "Adds selected favorites only. Both versions keep existing favorites. No options are activated.")}</div>
            </div>
          </PanelSectionRow>
          {review.items.map(({ id, label }) => (
            <PanelSectionRow key={id}>
              <ToggleField label={label} checked={selected.has(id)} disabled={disabled || busy}
                onChange={(checked) => setSelected((old) => {
                  const next = new Set(old);
                  if (checked) next.add(id);
                  else next.delete(id);
                  return next;
                })} />
            </PanelSectionRow>
          ))}
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={() => { setReview(null); setMessage(""); }}>
              {t("取消", "Cancel")}
            </ButtonItem>
          </PanelSectionRow>
          {review.items.length > 0 && (
            <PanelSectionRow>
              <ButtonItem layout="below" disabled={disabled || busy || !selected.size} onClick={() => void confirm()}>
                {t(`确认导入 ${selected.size} 项`, `Import ${selected.size} favorites`)}
              </ButtonItem>
            </PanelSectionRow>
          )}
        </>
      )}
    </>
  );
}
