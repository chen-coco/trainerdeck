const fs = require("node:fs");
const assert = require("node:assert/strict");
const ts = require("typescript");
const js = ts.transpileModule(fs.readFileSync("src/diagnostics.tsx", "utf8"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const api = {};
new Function("exports", "require", js)(api, () => ({ t: (_, en) => en }));
const base = { core_ready: true, runtime_ready: true, bridge_assets_ready: true, connected: true,
  game_available: true, selection_snapshot_v2: true, guarded_commands: true, options: 10, choice_issues: 0, unknown_options: 0 };
for (const [patch, expected] of [
  [{}, /recognized/], [{ connected: false }, /unknown/], [{ status: "unsupported" }, /native/],
  [{ choice_issues: 1 }, /native/], [{ unknown_options: 1 }, /native/], [{ options: 0 }, /Waiting/],
  [{ selection_snapshot_v2: false }, /Upgrade/], [{ runtime_ready: false }, /backend/],
  [{ guarded_commands: false }, /Upgrade/],
  [{ game_available: false }, /Waiting/], [{ connected: false, status: "disconnected" }, /disconnected/],
]) assert.match(api.compatibility({ ...base, ...patch }), expected);
console.log("Local health and menu compatibility checks passed");
