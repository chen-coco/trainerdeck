const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const ts = require("typescript");

// Execute the actual row's JSX and event handlers with lightweight host
// primitives. Steam's React/Decky runtime is supplied by the device at runtime.
const source = fs.readFileSync("src/runtime-row.tsx", "utf8");
const rowSource = source.slice(source.indexOf("function RuntimeOptionRow("));
assert.ok(rowSource.length > 1000);
const compiled = ts.transpileModule(rowSource + "\nexports.Row = RuntimeOptionRow;", {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const controls = {};
new Function("exports", ts.transpileModule(fs.readFileSync("src/runtime-controls.ts", "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText)(controls);

function rowHarness(option, reply = async () => true) {
  const slots = [];
  let cursor = 0;
  let changed = false;
  let effects = [];
  const emitted = [];
  const jsx = (type, props) => ({ type, props: props || {} });
  const context = {
    exports: {}, require: () => ({ jsx, jsxs: jsx }),
    stepRuntimeValue: controls.stepRuntimeValue,
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value) => {
        const next = typeof value === "function" ? value(slots[index]) : value;
        if (!Object.is(slots[index], next)) { slots[index] = next; changed = true; }
      }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect(effect, dependencies) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || dependencies.some((value, offset) => !Object.is(value, previous[offset]))) {
        slots[index] = dependencies;
        effects.push(effect);
      }
    },
    t: (zh) => zh,
    runtimeErrorText: (value) => value,
    localizedTrainerText: (value) => value?.zh_cn || value?.en || "",
  };
  for (const name of ["Dropdown", "TextField", "DialogButton", "ButtonItem", "Focusable", "ToggleField", "SmallNote", "FaExclamationCircle"])
    context[name] = name;
  vm.runInNewContext(compiled, context);
  return {
    emitted,
    render(update, props = {}) {
      option = { ...option, ...update };
      let tree;
      // Flush state synchronization effects so a field disappearing during
      // typing cannot be hidden by a render-only hook stub.
      for (let pass = 0; ; pass++) {
        assert.ok(pass < 20, "row effects must settle");
        cursor = 0;
        changed = false;
        effects = [];
        tree = context.exports.Row({
          option, disabled: false, connected: true, gameAvailable: true,
          onToggle() {}, onAction() { emitted.push("action"); },
          onValue(value, fromList) { emitted.push(value); return reply(value, fromList); },
          ...props,
        });
        for (const effect of effects) effect();
        if (!changed) break;
      }
      const nodes = [];
      function visit(value) {
        if (Array.isArray(value)) return value.forEach(visit);
        if (value && typeof value === "object") { nodes.push(value); visit(value.props?.children); }
      }
      visit(tree);
      return (type) => nodes.filter((node) => node.type === type);
    },
  };
}

const base = {
  id: "save_location", labels: { zh_cn: "保存位置" }, tooltips: {}, group: {},
  kind: "select", active: false, controllable: false, action_controllable: false,
  value_controllable: true, value_type: "text", value_apply_mode: "invoke",
  value: "1", choices: ["1", "01", "营地"], choice_editable: true,
};
const field = (nodes) => nodes("TextField")[0].props;
const dropdown = (nodes) => nodes("Dropdown")[0].props;
const action = (nodes) => nodes("DialogButton").at(-1).props;
const notes = (nodes) => nodes("SmallNote").map((node) => node.props.children).join(" ");
const type = (nodes, value) => field(nodes).onChange({ currentTarget: { value } });
const choose = (nodes, data) => dropdown(nodes).onChange({ data });
const submit = (nodes) => action(nodes).onClick();
function enter(nodes, overrides = {}) {
  let prevented = false;
  field(nodes).onKeyDown({
    key: "Enter", preventDefault() { prevented = true; }, stopPropagation() {},
    ...overrides,
  });
  return prevented;
}

async function checkEditableInput() {
  const sources = [];
  const save = rowHarness(base, async (_value, fromList) => {
    sources.push(fromList === true);
    return true;
  });
  let nodes = save.render();
  assert.equal(nodes("Dropdown").length, 1);
  assert.equal(nodes("TextField").length, 1);
  assert.equal(action(nodes).children, "保存");
  assert.equal(nodes("DialogButton").length, 1, "numeric-looking location names must not offer steps");
  assert.equal(action(nodes).onOKActionDescription, "保存");
  assert.equal(dropdown(nodes).focusable, true);
  assert.ok(nodes("Focusable").some(({ props }) => props["flow-children"] === "horizontal"),
    "the input and its explicit action share a gamepad navigation row");
  assert.equal(field(nodes).value, "1");
  assert.equal(field(nodes).mustBeNumeric, false);
  assert.equal(dropdown(nodes).rgOptions[1].data, "01", "preserve leading zeros");
  assert.equal(dropdown(nodes).rgOptions.length, 3, "editing needs no synthetic dropdown option");
  type(nodes, "");
  nodes = save.render();
  assert.equal(nodes("TextField").length, 1, "clearing the field must keep it mounted");
  assert.equal(action(nodes).disabled, true);
  await submit(nodes);
  assert.deepEqual(save.emitted, [], "empty location names must not execute");
  type(nodes, "1");
  nodes = save.render();
  assert.equal(nodes("TextField").length, 1, "matching the current value must not close the input");
  type(nodes, "12");
  nodes = save.render();
  assert.equal(field(nodes).value, "12");
  assert.equal(dropdown(nodes).selectedOption, undefined);
  const pending = submit(nodes);
  nodes = save.render({ value_pending: true });
  assert.equal(field(nodes).disabled, true);
  assert.equal(dropdown(nodes).disabled, true);
  await submit(nodes);
  await pending;
  assert.deepEqual(save.emitted, ["12"], "a typed value outside the list executes exactly once");
  nodes = save.render({ value_pending: false, value: "12", choices: [...base.choices, "12"] });
  assert.equal(nodes("TextField").length, 1);
  assert.equal(dropdown(nodes).selectedOption, "12");
  type(nodes, "山谷营地");
  await submit(save.render());
  nodes = save.render({ value: "山谷营地" });
  choose(nodes, "01");
  nodes = save.render();
  assert.equal(field(nodes).value, "01", "selecting updates the editable text");
  assert.deepEqual(save.emitted, ["12", "山谷营地"], "selecting only edits the draft");
  await submit(nodes);
  nodes = save.render({ value: "01" });
  assert.deepEqual(sources, [false, false, true], "only an explicit list selection requires membership at dispatch");
  type(nodes, "0012");
  nodes = save.render({ value: "2", choices: ["2", "01"] });
  assert.equal(field(nodes).value, "0012", "refreshes must preserve an unfinished edit");
  await submit(nodes);
  assert.deepEqual(save.emitted, ["12", "山谷营地", "01", "0012"]);
  // Fast RPC / batched renders may omit the pending frame entirely.
  nodes = save.render({ value: "", value_error: "" });
  assert.equal(field(nodes).value, "", "resume following a native reset without a pending frame");
  assert.equal(action(nodes).disabled, true);
  await submit(nodes);
  assert.equal(save.emitted.length, 4, "a cleared selection cannot resubmit stale text");
}

async function checkKeyboardAndTiming() {
  const row = rowHarness({ ...base, id: "teleport", value: "", choices: [] });
  let nodes = row.render();
  assert.equal(action(nodes).children, "传送");
  assert.equal(nodes("Dropdown").length, 0, "no fake or disabled picker for an empty list");
  assert.match(notes(nodes), /列表为空/);
  assert.equal(field(nodes).disabled, false);
  type(nodes, "007");
  nodes = row.render();
  assert.equal(enter(nodes), true);
  assert.deepEqual(row.emitted, [], "the keyboard's Done key does not invoke a combo action");
  await submit(nodes);
  assert.deepEqual(row.emitted, ["007"]);
  nodes = row.render({ value: "007" });
  field(nodes).onCompositionStart();
  type(nodes, "ying");
  nodes = row.render();
  assert.equal(enter(nodes), false, "let the IME handle composition");
  await submit(nodes);
  field(nodes).onCompositionEnd();
  assert.equal(enter(nodes, { nativeEvent: { isComposing: true } }), false);
  assert.equal(enter(nodes, { keyCode: 229 }), false);
  assert.deepEqual(row.emitted, ["007"], "IME selection never submits a partial word");
  type(nodes, "营地");
  await submit(nodes);
  assert.deepEqual(row.emitted, ["007", "营地"], "clicks see input even before a render");

  let finish;
  const fast = rowHarness(base, () => new Promise((resolve) => { finish = resolve; }));
  nodes = fast.render();
  choose(nodes, "01");
  const first = submit(nodes);
  await submit(nodes);
  assert.deepEqual(fast.emitted, ["01"], "block duplicate clicks until the RPC settles");
  finish(false);
  await first;
  nodes = fast.render({ value_error: "操作失败" });
  assert.equal(field(nodes).value, "01", "a rejected write preserves the draft for retry");
  assert.match(notes(nodes), /操作失败/);
  const retry = submit(nodes);
  finish(true);
  await retry;
  assert.deepEqual(fast.emitted, ["01", "01"]);
  nodes = fast.render({ value_error: "", value: "" });
  assert.equal(field(nodes).value, "");
}

async function checkListChanges() {
  const row = rowHarness({ ...base, id: "custom_option", labels: { en: "Profile" } });
  let nodes = row.render({ choice_status: "partial" });
  assert.equal(action(nodes).children, "应用", "other games keep a generic label");
  assert.match(notes(nodes), /部分选项/);
  assert.equal(dropdown(nodes).disabled, false);
  choose(nodes, "01");
  nodes = row.render({ choice_status: "ready", choices: ["1", "营地"] });
  assert.equal(dropdown(nodes).selectedOption, undefined);
  assert.equal(action(nodes).disabled, true, "a removed list item must not turn into manual input");
  assert.match(notes(nodes), /失效/);
  await submit(nodes);
  assert.deepEqual(row.emitted, []);
  type(nodes, "001");
  nodes = row.render({ choice_status: "unavailable" });
  assert.equal(nodes("Dropdown").length, 0, "discard unavailable options even if cached");
  assert.equal(field(nodes).disabled, false);
  assert.match(notes(nodes), /无法读取列表/);
  assert.equal(action(nodes).disabled, false);
  await submit(nodes);
  assert.deepEqual(row.emitted, ["001"]);
  nodes = row.render({ choice_status: "ready", value: "001", choices: ["001"] });
  assert.equal(dropdown(nodes).selectedOption, "001");
  choose(nodes, "not in list");
  assert.equal(field(row.render()).value, "001", "stale dropdown callbacks cannot manufacture choices");
  for (const bad of ["  ", "x".repeat(201), "a\0b"]) {
    type(nodes, bad);
    nodes = row.render();
    assert.equal(action(nodes).disabled, true);
    await submit(nodes);
  }
  assert.deepEqual(row.emitted, ["001"]);
}

async function checkRestrictions() {
  const row = rowHarness({ ...base, choice_editable: false });
  let nodes = row.render();
  assert.equal(dropdown(nodes).rgOptions.length, 3);
  assert.equal(nodes("TextField").length, 0);
  await submit(nodes);
  await submit(nodes);
  assert.deepEqual(row.emitted, ["1", "1"], "a confirmed choice can be used repeatedly");
  nodes = row.render({ choice_status: "partial", value: "other" });
  assert.equal(action(nodes).disabled, true);
  await submit(nodes);
  choose(nodes, "01");
  nodes = row.render();
  assert.equal(action(nodes).disabled, false);
  await submit(nodes);
  assert.deepEqual(row.emitted, ["1", "1", "01"]);
  for (const update of [
    { choices: [], choice_status: "ready" },
    { choice_status: "unavailable" },
    { value_controllable: false, action_controllable: true, controllable: true },
    { value_apply_mode: "none" },
    { value_type: "number" },
  ]) {
    nodes = rowHarness({ ...base, choice_editable: false, ...update }).render();
    assert.equal(nodes("DialogButton").length, 0, "no executable fallback without a writable choice");
    assert.equal(nodes("Dropdown").length, 0);
    assert.equal(nodes("TextField").length, 0);
    assert.equal(nodes("ToggleField").length, 0);
    assert.ok(notes(nodes), "explain the read-only state");
  }
  nodes = rowHarness({ ...base, value_controllable: false }).render();
  assert.equal(nodes("TextField").length, 0, "editable metadata cannot override a write restriction");
  assert.match(notes(nodes), /只读/);
  nodes = rowHarness({
    ...base, value_controllable: false, choice_editable: false, choices: [], choice_status: "ready",
  }).render();
  assert.match(notes(nodes), /列表为空/, "a verified empty native list is distinct from a read failure");
  const blocked = rowHarness(base);
  for (const state of [{ disabled: true }, { connected: false }, { gameAvailable: false }]) {
    nodes = blocked.render({}, state);
    assert.equal(field(nodes).disabled, true);
    assert.equal(dropdown(nodes).disabled, true);
    assert.equal(action(nodes).disabled, true);
    await submit(nodes);
  }
  assert.deepEqual(blocked.emitted, []);
}

async function checkOtherControls() {
  const marker = rowHarness({
    ...base, kind: "action", value_type: "none", value_apply_mode: "none",
    value_controllable: false, action_controllable: true, value: undefined,
  });
  let nodes = marker.render();
  assert.equal(nodes("Dropdown").length, 0);
  assert.equal(nodes("TextField").length, 0, "marker teleport must never demand a value");
  await submit(nodes);
  assert.deepEqual(marker.emitted, ["action"]);
  const numeric = rowHarness({
    ...base, kind: "toggle_with_input", controllable: true, value_type: "integer",
    value_apply_mode: "stage_then_toggle", minimum: 1, maximum: 10,
  });
  nodes = numeric.render();
  assert.equal(nodes("ToggleField").length, 1);
  assert.equal(field(nodes).mustBeNumeric, true);
  assert.equal(action(nodes).disabled, true);
  assert.equal(enter(nodes), true);
  await submit(nodes);
  assert.deepEqual(numeric.emitted, [], "Enter must not activate an off switch with an unchanged value");
  type(nodes, "4");
  nodes = numeric.render();
  assert.equal(action(nodes).disabled, false);
  for (const original of ["1", " 1 ", "01", "1.0"]) {
    type(nodes, original);
    enter(nodes); // the keyboard's final input can precede the next render
    nodes = numeric.render();
    assert.equal(action(nodes).disabled, true);
    await submit(nodes);
  }
  assert.deepEqual(numeric.emitted, [], "returning to the original number must not activate the switch");
  const minus = (tree) => tree("DialogButton")[0].props;
  const plus = (tree) => tree("DialogButton")[1].props;
  assert.equal(nodes("DialogButton").length, 3);
  assert.equal(minus(nodes).disabled, true);
  assert.equal(plus(nodes).disabled, false);
  plus(nodes).onClick();
  plus(nodes).onClick();
  nodes = numeric.render();
  assert.equal(field(nodes).value, "3", "two fast steps accumulate before the next render");
  assert.deepEqual(numeric.emitted, [], "stepping must never write a value");
  minus(nodes).onClick();
  nodes = numeric.render();
  await submit(nodes);
  assert.deepEqual(numeric.emitted, ["2"], "only explicit confirmation writes the draft");
  nodes = numeric.render({ value: "2" });
  type(nodes, "10");
  nodes = numeric.render();
  assert.equal(plus(nodes).disabled, true);
  plus(nodes).onClick();
  assert.equal(field(numeric.render()).value, "10", "boundaries block stepping even for stale clicks");
  nodes = numeric.render({ value_pending: true });
  assert.equal(minus(nodes).disabled, true);
  minus(nodes).onClick();
  nodes = numeric.render({ value_pending: false });
  assert.equal(field(nodes).value, "10");
  type(nodes, "11");
  await submit(numeric.render());
  assert.deepEqual(numeric.emitted, ["2"], "ordinary numeric limits still apply");
  type(nodes, "7");
  enter(numeric.render());
  assert.deepEqual(numeric.emitted, ["2", "7"], "ordinary numeric fields retain Enter");
}

(async () => {
  await checkEditableInput();
  await checkKeyboardAndTiming();
  await checkListChanges();
  await checkRestrictions();
  await checkOtherControls();
  console.log("TrainerDeck selection rendering and interaction checks passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
