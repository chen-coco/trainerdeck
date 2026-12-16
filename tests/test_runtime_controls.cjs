const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "runtime-controls.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const controls = {};
new Function("exports", compiled)(controls);
const { stepRuntimeValue, runtimeFocusSession, rememberRuntimeFocus, preferredRuntimeFocus } = controls;

const number = {
  kind: "toggle_with_input", value_controllable: true, value_type: "number",
  value_apply_mode: "stage_then_toggle",
};
const integer = { ...number, value_type: "integer" };
assert.equal(stepRuntimeValue(integer, "12", -1), "11");
assert.equal(stepRuntimeValue(number, "0.2", 1), "0.3");
assert.equal(stepRuntimeValue({ ...number, step: 0.25 }, "-.5", 1), "-0.25");
assert.equal(stepRuntimeValue({ ...number, step: 1e-7 }, "2e-7", 1), "3e-7");
assert.equal(stepRuntimeValue({ ...integer, step: 5 }, "3", -1), "-2");
const bounded = { ...number, minimum: -1, maximum: 1, step: 0.1 };
assert.equal(stepRuntimeValue(bounded, "0.9", 1), "1");
assert.equal(stepRuntimeValue(bounded, "-0.9", -1), "-1");
for (const [current, direction] of [["-1", -1], ["0.95", 1], ["1.1", -1], ["-2", 1]]) {
  assert.equal(stepRuntimeValue(bounded, current, direction), null);
}
let value = "0";
for (let index = 0; index < 10; index++) value = stepRuntimeValue(bounded, value, 1);
assert.equal(value, "1");
for (let index = 0; index < 10; index++) value = stepRuntimeValue(bounded, value, -1);
assert.equal(value, "0", "stepping back must return to the original draft");
for (const text of ["", " ", "+", ".", "1.", "1e", "1e999", "NaN", "Infinity", "0xff", "1,2", "camp"]) {
  assert.equal(stepRuntimeValue(number, text, 1), null, "do not step incomplete or invalid input");
}
for (const step of [0, -1, NaN, Infinity]) {
  assert.equal(stepRuntimeValue({ ...number, step }, "1", 1), null);
}
assert.equal(stepRuntimeValue(integer, "1.1", 1), null);
assert.equal(stepRuntimeValue({ ...integer, step: 0.5 }, "1", 1), null);
assert.equal(stepRuntimeValue(integer, "9007199254740991", 1), null);
for (const patch of [
  { value_type: "text" }, { kind: "select" }, { value_controllable: false },
  { value_type: "none" }, { value_apply_mode: "none" },
]) {
  assert.equal(stepRuntimeValue({ ...number, ...patch }, "001", 1), null);
}

const runtime = { session_id: "test-one", app_id: 12, trainer_sha256: "a".repeat(64) };
const ids = ["favorite", "other"];
const session = runtimeFocusSession(runtime);
assert.equal(preferredRuntimeFocus(session, ids), "favorite");
rememberRuntimeFocus(session, "other");
assert.equal(preferredRuntimeFocus(session, ids), "other");
assert.equal(preferredRuntimeFocus(session, ["favorite"]), "favorite");
assert.equal(preferredRuntimeFocus(session, []), undefined);
for (const patch of [{ session_id: "test-two" }, { app_id: 13 }, { trainer_sha256: "b".repeat(64) }]) {
  assert.equal(preferredRuntimeFocus(runtimeFocusSession({ ...runtime, ...patch }), ids), "favorite");
}
assert.equal(runtimeFocusSession({ ...runtime, session_id: "" }), "");
rememberRuntimeFocus("", "other");
assert.equal(preferredRuntimeFocus("", ids), "favorite");
console.log("TrainerDeck numeric draft and session focus checks passed");
