const fs = require("node:fs");
const assert = require("node:assert/strict");
const ts = require("typescript");
const source = fs.readFileSync("src/game-preferences.ts", "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText;
const saved = new Map();
const api = {};
new Function("exports", "require", "localStorage", js)(api,
  () => ({ t: (_, en) => en }), {
    getItem: (k) => saved.get(k), setItem: (k, v) => saved.set(k, v), removeItem: (k) => saved.delete(k),
  });
api.storeGamePreferences(17, { auto_search_and_add: true });
assert.deepEqual(api.readGamePreferences(17), { auto_search_and_add: true });
assert.deepEqual(api.readGamePreferences(18), {});
api.storeGamePreferences(17, {});
assert.equal(saved.size, 0);
saved.set("trainerdeck.game.v1.17", "{");
assert.equal(api.readGamePreferences(17).auto_search_and_add, false);
const game = { appid: 4, display_name: "Example", app_type: 1 };
const shortcut = { ...game, appid: 99, display_name: "游戏", app_type: 0x40000000, rt_last_time_played_or_installed: 111 };
const store = { allApps: [game, game, shortcut, { ...game, appid: 7, app_type: 4 }] };
assert.deepEqual(api.localGames(store, "").map(x => x.id), [99, 4]);
assert.deepEqual(api.localGames(store, "游").map(x => x.id), [99]);
assert.deepEqual(api.localGames({ GetAppOverviewByAppID: () => game }, "4").map(x => x.id), [4]);
assert.deepEqual(api.localGames(undefined, "4"), []);
const current = { app_id: 99, target_type: "shortcut", shortcut_exe: "demo.exe", launch_options_field: "app",
  bound_at: "v1", original_launch_options: "", applied_launch_options: "managed" };
const details = { appId: 99, targetType: "shortcut", shortcutExe: "demo.exe", launchOptionsField: "app", launchOptions: "managed" };
assert.equal(api.launchChange(current, details, true), "");
assert.equal(api.launchChange(current, { ...details, launchOptions: "" }, true), "");
assert.equal(api.launchChange(current, { ...details, launchOptions: "" }, false), "managed");
for (const diff of [{ appId: 10 }, { launchOptions: "custom" }, { shortcutExe: "new" }, { launchOptionsField: "shortcut" }]) {
  assert.throws(() => api.launchChange(current, { ...details, ...diff }, true));
}
assert.throws(() => api.launchChange({ ...current, pending_confirmation: true }, details, true));
console.log("Steam target, per-game preferences and guarded suspend checks passed");
