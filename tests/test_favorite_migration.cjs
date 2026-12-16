const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

function load(file, modules = {}) {
  const compiled = ts.transpileModule(fs.readFileSync("src/" + file, "utf8"), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  new Function("require", "exports", compiled)((id) => {
    assert.ok(Object.hasOwn(modules, id), "unexpected import " + id);
    return modules[id];
  }, exports);
  return exports;
}

const i18n = { t: (zh) => zh, localizedTrainerText: (labels) => labels.zh_cn || labels.en };
const model = load("favorite-migration-model.ts", {
  "./i18n": i18n, "./runtime-options-model": load("runtime-options-model.ts"),
});
const { favoriteMenu, rememberFavoriteMenu, previewFavorites, migrationSession } = model;
const hash = (letter) => letter.repeat(64);
const storage = () => ({
  data: new Map(),
  getItem(key) { return this.data.get(key) ?? null; },
  setItem(key, value) { this.data.set(key, value); },
});
const option = (id, overrides = {}) => ({
  id, kind: "toggle", labels: { en: id, zh_cn: "项" + id }, value_type: "none", value_apply_mode: "none",
  value: "private-value", choices: ["private-location"], ...overrides,
});
const snapshot = (version, extra = {}) => ({
  app_id: 42, trainer_sha256: hash(version), session_id: "session-" + version,
  epoch: 20, ui_fingerprint: "ui", revision: 10, connected: true, game_available: true,
  options: ["a", "b", "c", "d"].map((id) => option(id)), ...extra,
});

function checkIdentity() {
  const store = storage();
  const first = favoriteMenu(snapshot("a"));
  const second = favoriteMenu(snapshot("b"));
  assert.deepEqual(rememberFavoriteMenu(store, first), []);
  assert.deepEqual(rememberFavoriteMenu(store, first), []);
  assert.deepEqual(rememberFavoriteMenu(store, second), [first]);
  assert.deepEqual(rememberFavoriteMenu(store, first), [second]);
  assert.deepEqual(rememberFavoriteMenu(store, { ...first, appId: 43 }), []);
  assert.doesNotMatch(JSON.stringify([...store.data.values()]), /private-|session-|ui_fingerprint/);
  for (const patch of [{ connected: false }, { app_id: 0 }, { session_id: "" }, { trainer_sha256: "x" }]) {
    assert.equal(migrationSession(snapshot("a", patch)), "");
  }
  const old = snapshot("a", { options: [
    option("dup"), option("dup"), option("newDup"), option("renamed"), option("retyped"),
    option("valueChange"), option("same"), option("saved"), option("blank", { labels: {} }),
  ] });
  const current = snapshot("b", { options: [
    option("dup"), option("newDup"), option("newDup"), option("renamed", { labels: { en: "changed" } }),
    option("retyped", { kind: "action" }), option("valueChange", { value_type: "integer" }),
    option("same", { active: true }), option("saved"), option("blank", { labels: {} }),
  ] });
  const favorites = new Set(old.options.map(({ id }) => id));
  const check = (menu) => previewFavorites(menu, favorites, current, new Set(["saved", "other"]));
  const preview = check(favoriteMenu(old));
  assert.deepEqual(preview.items.map(({ id }) => id), ["same"]);
  assert.equal(preview.existing, 1);
  assert.equal(preview.skipped, favorites.size - 2);
  assert.throws(() => check({ ...first, appId: 43 }));
  assert.throws(() => check(second));
  assert.throws(() => check({ ...first, entries: [first.entries[0], first.entries[0]] }));
  assert.throws(() => model.favoriteIds([null]));
  const bad = storage();
  bad.setItem("trainerdeck.favorite-menus.v1:42", "corrupt");
  assert.throws(() => rememberFavoriteMenu(bad, first));
  assert.equal(bad.getItem("trainerdeck.favorite-menus.v1:42"), "corrupt");
  for (const letter of ["c", "d", "e", "f", "0"]) {
    const earlier = rememberFavoriteMenu(store, favoriteMenu(snapshot(letter)));
    assert.ok(earlier.length <= 3, "limit the number of cached menu versions");
  }
}

function harness() {
  let hooks = [], cursor = 0, key, current = snapshot("a");
  const effects = [];
  const react = {
    useState(initial) {
      const index = cursor++;
      const slot = hooks[index] ??= { value: typeof initial === "function" ? initial() : initial };
      return [slot.value, (next) => { slot.value = typeof next === "function" ? next(slot.value) : next; }];
    },
    useRef(value) { return hooks[cursor++] ??= { current: value }; },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!hooks[i] || deps.some((entry, j) => entry !== hooks[i].deps[j])) {
        hooks[i]?.cleanup?.();
        hooks[i] = { deps };
        effects.push(() => { hooks[i].cleanup = fn(); });
      }
    },
  };
  const jsx = (type, props, id) => ({ type, props, key: id });
  const state = {
    disabled: false, readSnapshot: () => current, writes: [], reads: [], refreshed: 0,
    records: new Map([[hash("a"), ["a", "b", "c"]], [hash("b"), ["c", "d"]]]),
  };
  global.window = { localStorage: storage() };
  const { FavoriteMigration } = load("favorite-migration.tsx", {
    "react": react, "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "@decky/ui": { ButtonItem: "ButtonItem", ToggleField: "ToggleField", PanelSectionRow: "PanelSectionRow" },
    "./favorite-migration-model": model, "./i18n": i18n, "./errors": { errorText: (error) => error.message },
    "./async": { withTimeout: (promise) => promise },
    "./backend": {
      getTrainerRuntime: async () => state.readSnapshot(),
      getOptionFavorites: async (appId, version) => {
        state.reads.push([appId, version]);
        return state.records.get(version) || [];
      },
      setOptionFavorite: async (appId, version, id, favorite) => {
        state.writes.push([appId, version, id, favorite]);
        await state.beforeWrite?.(id);
        const result = [...new Set([...(state.records.get(version) || []), id])];
        state.records.set(version, result);
        return result;
      },
    },
  });
  function render(runtime = current) {
    current = runtime;
    const wrapper = FavoriteMigration({
      runtime, disabled: state.disabled, onMigrated() { state.refreshed++; },
    });
    if (wrapper?.key !== key) {
      hooks.forEach((slot) => slot.cleanup?.());
      hooks = [];
      key = wrapper?.key;
    }
    if (!wrapper) return [];
    cursor = 0;
    const tree = wrapper.type(wrapper.props);
    effects.splice(0).forEach((effect) => effect());
    function walk(node) {
      if (Array.isArray(node)) return node.flatMap(walk);
      return node?.props ? [node, ...walk(node.props.children)] : [];
    }
    return walk(tree);
  }
  const find = (text) => render().find((node) => node.props.children === text || node.props.label === text);
  const click = (text) => {
    const button = find(text);
    assert.ok(button && !button.props.disabled, "expected available control " + text);
    button.props.onClick();
  };
  render();
  assert.deepEqual(render(), [], "the first connected version only records a menu signature");
  render(snapshot("c")); // a newer version with no favorites
  render(snapshot("b"));
  return { state, render, find, click };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
async function preview() {
  const panel = harness();
  assert.deepEqual(panel.state.reads, [], "opening the panel does not read old favorites");
  panel.click("预览旧版收藏");
  await settle();
  assert.deepEqual(panel.state.writes, [], "preview is read-only");
  assert.ok(panel.find("确认导入 2 项"));
  assert.equal(panel.find("项a").props.checked, true);
  assert.equal(panel.find("项c"), undefined, "already saved items are excluded");
  return panel;
}

async function checkPanel() {
  let panel = await preview();
  panel.click("取消");
  assert.deepEqual(panel.state.writes, []);
  panel.click("预览旧版收藏");
  await settle();
  panel.find("项a").props.onChange(false);
  panel.find("项b").props.onChange(false);
  assert.ok(panel.find("确认导入 0 项").props.disabled);
  panel.find("项a").props.onChange(true);
  const confirm = panel.find("确认导入 1 项").props.onClick;
  confirm();
  confirm();
  await settle();
  assert.deepEqual(panel.state.writes, [[42, hash("b"), "a", true]], "only confirmed additions are written once");
  assert.deepEqual(panel.state.records.get(hash("b")), ["c", "d", "a"]);
  assert.deepEqual(panel.state.records.get(hash("a")), ["a", "b", "c"]);
  assert.equal(panel.state.refreshed, 1);

  for (const patch of [
    { trainer_sha256: hash("d") }, { app_id: 50 }, { session_id: "new" }, { revision: 5 },
    { connected: false }, { options: [option("a"), option("b", { kind: "select" })] },
  ]) {
    panel = await preview();
    panel.state.readSnapshot = () => snapshot("b", patch);
    panel.click("确认导入 2 项");
    await settle();
    assert.deepEqual(panel.state.writes, [], "reject stale menu or session before any write");
  }
  panel = await preview();
  panel.state.records.set(hash("a"), ["a"]);
  panel.click("确认导入 2 项");
  await settle();
  assert.deepEqual(panel.state.writes, [], "source changes require a fresh preview");

  panel = await preview();
  panel.state.beforeWrite = (id) => { if (id === "b") throw new Error("offline"); };
  panel.click("确认导入 2 项");
  await settle();
  assert.equal(panel.state.refreshed, 1, "even partial imports refresh the favorites panel");
  assert.deepEqual(panel.state.records.get(hash("b")), ["c", "d", "a"]);
  assert.ok(panel.find("已导入 1/2 项 · offline"));
  panel.click("预览旧版收藏");
  await settle();
  assert.ok(panel.find("确认导入 1 项"), "retry excludes confirmed changes");

  panel = await preview();
  panel.state.beforeWrite = () => panel.render(snapshot("d"));
  panel.click("确认导入 2 项");
  await settle();
  assert.equal(panel.state.writes.length, 1, "a session change stops the remaining writes");
  assert.equal(panel.state.refreshed, 0, "an old reply cannot refresh the next session");
  panel = harness();
  panel.state.disabled = true;
  assert.ok(panel.find("预览旧版收藏").props.disabled);
  assert.deepEqual(panel.render(snapshot("b", { connected: false })), []);
}

checkIdentity();
checkPanel().then(() => console.log("TrainerDeck favorite migration identity, review and race checks passed"))
  .catch((error) => { console.error(error); process.exitCode = 1; });
