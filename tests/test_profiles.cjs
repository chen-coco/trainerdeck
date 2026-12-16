const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

function load(file, imports = {}) {
  const compiled = ts.transpileModule(fs.readFileSync("src/" + file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
    fileName: file,
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", compiled.outputText)((name) => {
    assert.ok(Object.hasOwn(imports, name), "unexpected import " + name);
    return imports[name];
  }, module, module.exports);
  return module.exports;
}

const i18n = load("i18n.ts");
const core = load("profiles-core.ts", {
  "./i18n": i18n,
  "./runtime-options-model": load("runtime-options-model.ts"),
});
const {
  profileScope, profileSession, enabledItems, saveProfile, readProfiles, deleteProfile,
  restorableItems, prepareChanges, executeChanges,
} = core;
const option = (id, extra = {}) => ({
  id, labels: { en: id, zh_cn: id }, active: true, controllable: true, pending: false,
  value_pending: false, action_pending: false, kind: "toggle", value_controllable: false,
  value_type: "none", value_apply_mode: "none", action_controllable: false, ...extra,
});
const speed = option("speed", {
  kind: "toggle_with_input_adjustment", value_type: "number", value_apply_mode: "stage_then_toggle",
  value: "1.5", minimum: 0, maximum: 5, step: 0.1, value_controllable: true,
});
const base = {
  app_id: 42, trainer_sha256: "A".repeat(64), session_id: "session", epoch: 5, revision: 10,
  game_available: true, connected: true, ui_fingerprint: "original",
  options: [
    option("shield"), speed, option("off", { active: false }), option("unconfirmed", { active: null }),
    option("locked", { controllable: false }), option("pending", { value_pending: true }),
    option("apply", { kind: "action", action_controllable: true }),
    option("teleport", { kind: "select", value_type: "text", value_apply_mode: "invoke" }),
    option("once", { kind: "input", value_type: "integer", value_apply_mode: "invoke" }),
    option("bad", { kind: "toggle", value_apply_mode: "invoke" }),
    option("unknown", { kind: "unknown" }), { ...speed, id: "invalid", value: "NaN" },
  ],
};
function update(snapshot, id, patch) {
  return { ...snapshot, revision: snapshot.revision + 1,
    options: snapshot.options.map((item) => item.id === id ? { ...item, ...patch } : item) };
}
const items = enabledItems(base);
assert.deepEqual(items.map((entry) => entry.id), ["shield", "speed"]);
assert.equal(items[1].value, "1.5");
assert.deepEqual(enabledItems({ ...base, connected: false }), []);
assert.deepEqual(enabledItems({ ...base, game_available: false }), []);
assert.deepEqual(enabledItems({ ...base, trainer_sha256: "" }), []);
assert.notEqual(profileSession(base), profileSession({ ...base, session_id: "new" }));
assert.notEqual(profileSession(base), profileSession({ ...base, epoch: 6 }));

const records = new Map();
const storage = {
  getItem: (key) => records.get(key) ?? null,
  setItem: (key, value) => records.set(key, value),
};
const scope = profileScope(base);
assert.equal(scope, "42:" + "a".repeat(64));
const saved = saveProfile(storage, base, "  探索  ")[0];
assert.equal(saved.name, "探索");
assert.equal(readProfiles(storage, scope)[0].items.length, 2);
assert.deepEqual(readProfiles(storage, profileScope({ ...base, app_id: 43 })), []);
assert.deepEqual(readProfiles(storage, profileScope({ ...base, trainer_sha256: "b".repeat(64) })), []);
assert.throws(() => saveProfile(storage, base, "探索"));
assert.throws(() => saveProfile(storage, base, " "));
assert.throws(() => saveProfile(storage, base, "x".repeat(49)));
assert.throws(() => saveProfile(storage, { ...base, options: [] }, "empty"));
assert.throws(() => deleteProfile(storage, { ...saved, items: [items[0]] }));
assert.deepEqual(deleteProfile(storage, saved), []);
const malformed = { getItem: () => "{bad" };
assert.throws(() => readProfiles(malformed, scope));
assert.throws(() => readProfiles({ getItem: () => JSON.stringify([{ ...saved, scope: "other" }]) }, scope));
assert.throws(() => prepareChanges(base, "apply", [items[0], items[0]]));
assert.throws(() => prepareChanges(base, "apply", [{ ...items[0], id: "teleport" }]));
assert.throws(() => prepareChanges(base, "apply", [{ ...items[0], value: "123" }]));
assert.throws(() => prepareChanges(update(base, "shield", { labels: { en: "changed" } }), "apply", items));
assert.throws(() => prepareChanges(update(base, "speed", { maximum: 10 }), "apply", items));
for (const value of ["0x10", "Infinity", "0\n", "9", "-1", "", " 1", "1,", "x".repeat(201)]) {
  assert.throws(() => prepareChanges(base, "apply", [{ ...items[1], value }]));
}
assert.equal(prepareChanges(base, "apply", items).length, 0);
assert.equal(prepareChanges(update(base, "speed", { value: "1.50" }), "apply", items).length, 0);
const off = update(update(base, "shield", { active: false }), "speed", { active: false });
const changed = update(off, "speed", { value: "3" });
assert.deepEqual(restorableItems(off, items), items);
assert.deepEqual(restorableItems(changed, items), [items[0]]);
assert.deepEqual(restorableItems(base, items), []);

function client(start, overrides = {}) {
  let state = start;
  const calls = [], confirmed = [], published = [];
  const commit = (id, patch) => (state = update(state, id, patch));
  return {
    calls, confirmedIds: confirmed, published,
    current: () => true, read: async () => state,
    publish: (snapshot) => published.push(snapshot),
    confirmed: (entry) => confirmed.push(entry.id),
    toggle: async (...args) => {
      calls.push(args);
      return commit(args[2], { active: args[3] });
    },
    write: async (...args) => {
      calls.push(args);
      return commit(args[2], { value: args[3], active: true });
    },
    ...overrides,
  };
}

async function checkBatches() {
  const pause = prepareChanges(base, "pause", items);
  let api = client(base);
  await executeChanges(base, "pause", pause, api);
  assert.deepEqual(api.calls, [[42, "session", "shield", false, 10], [42, "session", "speed", false, 11]]);
  assert.deepEqual(api.confirmedIds, ["shield", "speed"]);
  api = client(off);
  await executeChanges(off, "resume", prepareChanges(off, "resume", items), api);
  assert.deepEqual(api.calls, [[42, "session", "shield", true, 12], [42, "session", "speed", true, 13]]);
  api = client(changed);
  const apply = prepareChanges(changed, "apply", items);
  await executeChanges(changed, "apply", apply, api);
  assert.deepEqual(api.calls, [[42, "session", "shield", true, 13], [42, "session", "speed", "1.5", "3", 14]]);
  assert.deepEqual(api.confirmedIds, ["shield", "speed"]);
  for (const patch of [
    { session_id: "new" }, { app_id: 43 }, { epoch: 6 }, { trainer_sha256: "b".repeat(64) },
    { revision: 8 }, { game_available: false }, { connected: false }, { ui_fingerprint: "changed" },
  ]) {
    api = client({ ...base, ...patch });
    await assert.rejects(executeChanges(base, "pause", pause, api));
    assert.equal(api.calls.length, 0);
    assert.equal(api.published.length, 0);
  }
  api = client(update(base, "shield", { pending: true }));
  await assert.rejects(executeChanges(base, "pause", pause, api));
  assert.equal(api.calls.length, 0);
  api = client(changed, { write: async () => { throw new Error("timeout"); } });
  await assert.rejects(executeChanges(changed, "apply", apply, api), /timeout/);
  assert.deepEqual(api.confirmedIds, ["shield"]);
  api = client(base, { toggle: async () => base });
  await assert.rejects(executeChanges(base, "pause", pause, api));
  assert.deepEqual(api.confirmedIds, []);
  api = client(base, { toggle: async () => ({ ...off, session_id: "new" }) });
  await assert.rejects(executeChanges(base, "pause", pause, api));
  assert.deepEqual(api.confirmedIds, []);
  let reads = 0;
  api = client(base, { read: async () => ++reads === 1 ? base : update(base, "speed", { value: "4" }) });
  await assert.rejects(executeChanges(base, "pause", pause, api));
  assert.deepEqual(api.confirmedIds, ["shield"], "manual numeric edits stop the next command");
  let active = true;
  api = client(base, { current: () => active, read: async () => { active = false; return base; } });
  await assert.rejects(executeChanges(base, "pause", pause, api));
  assert.equal(api.calls.length, 0, "unmount during refresh cancels the next write");
}

async function checkPanel() {
  // Render the actual TSX with Decky controls as inert nodes. Closing QAM
  // destroys the hooks but keeps the plugin module and current session alive.
  let hooks = [], cursor = 0, effects = [], runtime = { ...base, options: base.options.slice(0, 3) };
  let nextGame = 42, blockSpeed = false;
  const busy = [], writes = [], applied = [];
  const react = {
    useState(value) {
      const i = cursor++;
      hooks[i] ??= { value };
      return [hooks[i].value, (next) => { hooks[i].value = next; }];
    },
    useRef(value) { return hooks[cursor++] ??= { current: value }; },
    useEffect(callback, deps) {
      const i = cursor++;
      if (!hooks[i] || !hooks[i].deps.every((item, j) => item === deps[j])) {
        hooks[i]?.dispose?.();
        hooks[i] = { deps };
        effects.push(() => { hooks[i].dispose = callback(); });
      }
    },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const backend = {
    getTrainerRuntime: async () => runtime,
    setTrainerOption: async (app, session, id, desired, revision) => {
      assert.equal(app, runtime.app_id);
      assert.equal(session, runtime.session_id);
      assert.equal(revision, runtime.revision);
      if (blockSpeed && id === "speed") throw new Error("unconfirmed");
      writes.push([id, desired]);
      return update(runtime, id, { active: desired });
    },
  };
  global.window = { localStorage: storage };
  const { TrainerProfiles } = load("profiles.tsx", {
    "react": react,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "@decky/api": { toaster: { toast() {} } },
    "@decky/ui": Object.fromEntries(["ButtonItem", "DialogButton", "PanelSectionRow", "Focusable", "TextField"]
      .map((name) => [name, name])),
    "./async": { withTimeout: (promise) => promise },
    "./backend": backend,
    "./i18n": { ...i18n, t: (zh) => zh },
    "./errors": { errorText: (error) => error.message },
    "./profiles-core": core,
    "./steam": { currentRunningAppId: () => nextGame },
  });
  function render() {
    cursor = 0;
    const element = TrainerProfiles({
      runtime, binding: { id: "bound", app_id: 42 }, disabled: false, onSnapshot: (state) => { runtime = state; },
      onBusy: (flag) => busy.push(flag), onApplied: () => applied.push(true),
    });
    const tree = element.type(element.props);
    effects.splice(0).forEach((fn) => fn());
    function nodes(node) {
      if (Array.isArray(node)) return node.flatMap(nodes);
      return node?.props ? [node, ...nodes(node.props.children)] : [];
    }
    return nodes(tree);
  }
  const find = (label) => render().find((node) => node.props.children === label);
  async function click(label) {
    const node = find(label);
    assert.ok(node && !node.props.disabled, "expected enabled " + label);
    node.props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
  }
  function remount() {
    hooks.forEach((hook) => hook.dispose?.());
    hooks = [];
    render();
  }
  render();
  await click("方案 (0)");
  render().find((node) => node.type === "TextField").props.onChange({ currentTarget: { value: "探索" } });
  await click("保存已开启的 2 项");
  assert.deepEqual(writes, [], "saving a named profile never issues a command");
  for (const active of [false, true]) {
    runtime = update(runtime, "speed", { active, value: "3" });
    await click("查看并应用");
    const text = render().find((node) =>
      node.type === "div" && node.props.children?.[0] === "speed")?.props.children.join("");
    assert.match(text, /3 → 1\.5/);
    assert.match(text, active ? /关闭后重新开启/ : /同时开启/);
    await click("取消");
    assert.deepEqual(writes, [], "reviewing a staged value must not change the switch");
  }
  runtime = update(runtime, "speed", { active: true, value: "1.5" });
  blockSpeed = true;
  await click("暂停 2 项");
  assert.deepEqual(writes, [["shield", false]]);
  remount();
  blockSpeed = false;
  await click("恢复 1 项");
  assert.deepEqual(writes[1], ["shield", true], "only confirmed changes are resumed after a partial failure");
  await click("暂停 2 项");
  runtime = update(runtime, "speed", { active: true });
  render();
  runtime = update(runtime, "speed", { active: false });
  await click("恢复 1 项");
  assert.equal(runtime.options[1].active, false, "a manually changed option stays untouched");
  await click("方案 (1)");
  await click("查看并应用");
  assert.equal(runtime.options[1].active, false, "preview is read-only");
  await click("应用方案");
  assert.equal(runtime.options[1].active, true);
  await click("删除");
  await click("确认删除");
  assert.deepEqual(readProfiles(storage, scope), []);
  await click("暂停 2 项");
  runtime = { ...runtime, session_id: "new" };
  remount();
  assert.ok(!find("恢复 2 项"), "a new session never inherits a pause record");
  runtime = update(runtime, "shield", { active: true });
  nextGame = 43;
  const count = writes.length;
  await click("暂停 1 项");
  assert.equal(writes.length, count);
  assert.deepEqual(busy, Array(8).fill([true, false]).flat());
  assert.equal(applied.length, 6, "focus recovery is offered only after confirmed changes");
}

checkBatches().then(checkPanel).then(() => console.log("TrainerDeck profile storage, command and panel tests passed"))
  .catch((error) => { console.error(error); process.exitCode = 1; });
