const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

function load(file, imports) {
  const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  new Function("exports", "require", compiled)(exports, (name) => {
    assert.ok(Object.hasOwn(imports, name), "Unexpected import " + name);
    return imports[name];
  });
  return exports;
}

const installation = {
  id: "existing", folder: "/library/existing", provider: "fling-official",
  page_url: "https://flingtrainer.com/trainer/example/", title: "Example",
};
const catalog = {
  game_version: "v1–v2+", page_updated: "2026-11-18",
  latest_id: "newest", update_status: "newer_candidate",
  candidates: [
    { id: "newest", version: "v2", download_name: "New.zip", added_at: "2026-11-17 10:05", size: "2 MB", matches_installed: false },
    { id: "current", version: "v1", download_name: "Current.zip", added_at: "2026-11-05 10:05", size: "2 MB", matches_installed: true },
    { id: "legacy", version: "v1", download_name: "Old.zip", added_at: "2026-09-10 09:00", size: "1 MB", matches_installed: false },
  ],
};

function pending() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function mount(props = {}, backend = {}, language = "en") {
  const slots = [], busy = [], downloaded = [], notices = [];
  let alive = true, tree, effects, cursor, changed;
  const react = {
    useState(initial) {
      const key = cursor++;
      if (!(key in slots)) slots[key] = initial;
      return [slots[key], (next) => {
        assert.ok(alive, "No state updates after unmount");
        if (slots[key] !== next) { slots[key] = next; changed = true; }
      }];
    },
    useRef(initial) {
      const key = cursor++;
      return slots[key] ??= { current: initial };
    },
    useEffect(effect, deps) {
      const key = cursor++;
      const previous = slots[key];
      if (!previous || deps.some((value, i) => previous.deps[i] !== value)) {
        effects.push(() => {
          previous?.cleanup?.();
          slots[key] = { deps, cleanup: effect() };
        });
      }
    },
  };
  const jsx = (type, props) => ({ type, props });
  const i18n = { t: (zh, en) => language === "zh" ? zh : en };
  const { VersionPicker } = load("src/version-picker.tsx", {
    "@decky/api": { toaster: { toast: (notice) => notices.push(notice) } },
    "@decky/ui": { DialogButton: "button", Dropdown: "dropdown", Focusable: "group" },
    "react": react,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "./backend": { listTrainerVersions: async () => catalog, ...backend },
    "./async": load("src/async.ts", {}),
    "./errors": load("src/errors.ts", { "./i18n": i18n }),
    "./i18n": i18n,
  });
  function render(next = {}) {
    Object.assign(props, next);
    for (let i = 0; i < 10; i++) {
      cursor = 0;
      effects = [];
      changed = false;
      tree = VersionPicker({
        installation, disabled: false,
        onBusy(active) { busy.push(active); },
        onDownloaded(item) { downloaded.push(item); },
        ...props,
      });
      effects.forEach((effect) => effect());
      if (!changed) return;
    }
    assert.fail("Version picker render did not settle");
  }
  function nodes(node) {
    if (Array.isArray(node)) return node.flatMap(nodes);
    return node && typeof node === "object" ? [node, ...nodes(node.props.children)] : [];
  }
  function text(node) {
    if (Array.isArray(node)) return node.map(text).join(" ");
    if (typeof node === "string") return node;
    return node?.props ? text(node.props.children) : "";
  }
  function find(type, label) {
    const node = nodes(tree).find((item) => item.type === type && (!label || text(item) === label));
    assert.ok(node, "Missing " + (label || type) + " in " + text(tree));
    return node.props;
  }
  render();
  return {
    busy, downloaded, notices, render,
    text: () => text(tree),
    button: (label) => find("button", label),
    dropdown: () => find("dropdown"),
    click(label) {
      const button = find("button", label);
      assert.ok(!button.disabled);
      button.onClick();
      render();
    },
    async flush() { await new Promise(setImmediate); if (alive) render(); },
    unmount() { alive = false; slots.forEach((slot) => slot?.cleanup?.()); },
  };
}

global.window = { setTimeout, clearTimeout };

(async () => {
  const requests = [];
  const query = pending(), download = pending();
  const view = mount({}, {
    listTrainerVersions(...args) { requests.push(["check", ...args]); return query.promise; },
    downloadTrainerVersion(...args) { requests.push(["download", ...args]); return download.promise; },
  });
  assert.equal(requests.length, 0, "Opening the library never starts network requests");
  const check = view.button("Check Versions");
  check.onClick();
  check.onClick();
  view.render();
  assert.deepEqual(requests, [["check", "existing", "/library/existing"]]);
  assert.ok(view.button("Checking FLiNG…").disabled);
  query.resolve(catalog);
  await view.flush();
  assert.match(view.text(), /2026-11-18/);
  assert.match(view.text(), /2026-11-17 10:05/);
  assert.match(view.text(), /New.zip/);
  assert.deepEqual(view.busy, [true, false]);
  assert.equal(view.dropdown().selectedOption, "newest");
  assert.equal(view.dropdown().rgOptions.length, 3);
  view.dropdown().onChange({ data: "current" });
  view.render();
  assert.ok(view.button("Download Again"));
  view.dropdown().onChange({ data: "legacy" });
  view.render();
  view.dropdown().onChange({ data: "https://example.com" });
  view.render();
  assert.match(view.text(), /Old.zip/);
  assert.equal(requests.length, 1, "Selecting an entry only previews the file");
  const save = view.button("Download Selected");
  save.onClick();
  save.onClick();
  view.render();
  assert.deepEqual(requests[1], ["download", "existing", "/library/existing", "legacy"]);
  assert.equal(requests.length, 2);
  assert.ok(view.dropdown().disabled);
  assert.ok(view.button("Downloading…").disabled);
  const other = mount();
  other.click("Check Versions");
  assert.match(other.text(), /in progress/);
  assert.deepEqual(other.busy, []);
  const old = { folder: "/library/old", download_name: "Old.zip" };
  download.resolve(old);
  await view.flush();
  assert.deepEqual(view.busy, [true, false, true, false]);
  assert.deepEqual(view.downloaded, [old]);
  assert.match(view.text(), /binding is unchanged/);
  assert.match(view.notices[0].body, /roll back/);
  assert.equal(globalThis.__trainerDeckInstallLockV1, undefined);

  let denied = 0;
  const blocked = mount({ onBusy: () => false }, { listTrainerVersions() { denied++; } });
  blocked.click("Check Versions");
  assert.equal(denied, 0);
  assert.equal(globalThis.__trainerDeckInstallLockV1, undefined);
  assert.equal(mount({ installation: { ...installation, provider: "external" } }).text(), "");
  assert.ok(mount({ disabled: true }).button("Check Versions").disabled);
  assert.ok(mount({}, {}, "zh").button("检查可用版本"));

  for (const [error, pattern] of [
    ["HTTP Error 429: Too Many Requests", /rate limiting/],
    ["查询 FLiNG 版本失败：offline", /connection/],
    ["所选版本已变化或已下架，请重新查询", /changed or was removed/],
  ]) {
    const failed = mount({}, { downloadTrainerVersion: async () => { throw new Error(error); } });
    failed.click("Check Versions");
    await failed.flush();
    failed.click("Download Selected");
    await failed.flush();
    assert.match(failed.text(), pattern);
    assert.ok(failed.button("Check Versions Again"));
    assert.deepEqual(failed.downloaded, []);
    assert.equal(globalThis.__trainerDeckInstallLockV1, undefined);
  }

  const later = pending();
  const detached = mount({}, { downloadTrainerVersion: () => later.promise });
  detached.click("Check Versions");
  await detached.flush();
  detached.click("Download Selected");
  detached.unmount();
  assert.ok(globalThis.__trainerDeckInstallLockV1, "Navigation does not release an unfinished download");
  later.resolve(old);
  await detached.flush();
  assert.deepEqual(detached.busy, [true, false, true, false]);
  assert.equal(detached.notices.length, 1);
  assert.equal(globalThis.__trainerDeckInstallLockV1, undefined);

  const changed = pending();
  const replaced = mount({}, { listTrainerVersions: () => changed.promise });
  replaced.click("Check Versions");
  replaced.render({ installation: { ...installation, folder: "/another-copy" } });
  changed.resolve(catalog);
  await replaced.flush();
  assert.doesNotMatch(replaced.text(), /New.zip/);
  assert.ok(replaced.button("Check Versions"));
  console.log("Version picker interaction checks passed");
})().catch((error) => { console.error(error); process.exitCode = 1; });
