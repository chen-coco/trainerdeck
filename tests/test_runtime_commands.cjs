const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const transpile = (file) => ts.transpileModule(fs.readFileSync(file, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

const calls = [];
const deadlines = [];
const current = { app_id: 11, epoch: 32, revision: 70, session_id: "s1", trainer_sha256: "abc",
  connected: true, game_available: true, status: "connected" };
const changed = { ...current, revision: 71 };
let reply = changed;
const rpc = (name) => (...args) => { calls.push([name, ...args]); return Promise.resolve(reply); };
const backend = { setTrainerOption: rpc("toggle"), setTrainerOptionValue: rpc("value"), invokeTrainerOption: rpc("action") };
const api = {};
const timers = {};
new Function("exports", "window", transpile("src/async.ts"))(timers, {
  setTimeout: (fn, delay) => { deadlines.push(delay); return setTimeout(fn, 20); }, clearTimeout,
});
new Function("exports", "require", transpile("src/runtime-commands.ts"))(api, (name) => ({
  "./backend": backend, "./async": timers, "./i18n": { t: (_, en) => en },
})[name]);

(async () => {
  assert.equal(api.acceptSnapshot(current, { ...current }, 11), current, "idle poll preserves object identity");
  assert.equal(api.acceptSnapshot(current, changed, 11), changed);
  assert.equal(api.acceptSnapshot(changed, current, 11), changed);
  assert.equal(api.acceptSnapshot(current, { ...changed, app_id: 42 }, 11), current);
  assert.equal(api.acceptSnapshot(current, { ...changed, epoch: 31 }, 11), current);
  const restarted = { ...current, epoch: 33, revision: 1, session_id: "s2" };
  assert.equal(api.acceptSnapshot(current, restarted, 11), restarted);
  const option = { id: "save_location", value: "1" };
  await api.sendRuntimeCommand(current, option, { kind: "toggle", desired: true });
  await api.sendRuntimeCommand(current, option, { kind: "value", value: "01" });
  await api.sendRuntimeCommand(current, option, { kind: "value", value: "01", fromList: true });
  await api.sendRuntimeCommand(current, option, { kind: "action" });
  assert.deepEqual(calls, [
    ["toggle", 11, "s1", "save_location", true, 70],
    ["value", 11, "s1", "save_location", "01", "1", 70, false],
    ["value", 11, "s1", "save_location", "01", "1", 70, true],
    ["action", 11, "s1", "save_location", 70],
  ]);
  assert.deepEqual(deadlines, [8000, 16000, 16000, 8000]);
  for (const mismatch of [{ session_id: "s2" }, { epoch: 33 }, { trainer_sha256: "def" },
    { revision: 1 }, { connected: false }, { app_id: 12 }]) {
    reply = { ...current, ...mismatch };
    await assert.rejects(api.sendRuntimeCommand(current, option, { kind: "action" }), /Session changed/);
  }
  reply = new Promise(() => {});
  const before = calls.length;
  await assert.rejects(api.sendRuntimeCommand(current, option, { kind: "value", value: "营地" }), /Unconfirmed/);
  assert.equal(calls.length, before + 1, "lost receipts must not cause retries");
  console.log("Runtime session, revision, one-shot command and timeout checks passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
