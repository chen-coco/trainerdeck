# TrainerDeck FLiNG unified managed bridge

This directory contains the Bridge 1.0.0 implementation bundled with TrainerDeck v1.0.0
for FLiNG's managed WPF and WinForms trainers. It does not send keyboard
input and it preserves CheatDeck's hotkey and original-window workflows.

The release has one external Bridge host:

- `TrainerDeckBridgeLauncher.exe` prepares a hidden cached copy of the trainer,
  patches only its encrypted `UI/101` managed resource, optionally starts that
  copy, and waits for it. The Host embeds a CLR2/net35 and a CLR4/net40 Bridge
  payload with the same `TrainerDeckBridge` assembly identity. It requires the
  target UI's metadata runtime and sole `mscorlib` reference to agree, selects
  the exactly matching payload, and publishes that payload to the dedicated
  cache as `TrainerDeckBridge.dll`. Unknown or mixed generations fail closed.
  Neither payload is a standalone release file, and the downloaded original
  trainer is never overwritten.

The selected in-process Bridge combines the core's menu payload with a thin WPF
or WinForms control adapter, then calls FLiNG's own `ExecuteTrainerCommand` or
`ToggleCheat` delegate on the UI's native dispatch context.

This is a compatibility prototype, not an anti-cheat bypass. Do not use a
trainer in an online or anti-cheat-protected game.

## Why the tooltip is part of the runtime model

Static analysis of the official *Like a Dragon: Infinite Wealth* trainer shows
that each language's menu line carries its tooltip after `**`. For example:

```text
Ctrl+数字键 3 - <input default="999">编辑恢复道具数量 --recovery_items **在打开物品菜单查看物品时生效。
Ctrl+Num 3 - Edit Recovery Items Amount **Takes effect when you view items in the items menu.
```

FLiNG's menu protocol uses `**` as the label/tooltip delimiter. WPF generations
also store those values in `m_tooltip_texts[0..2]`; older WinForms generations
can be completed from the captured menu payload. The bridge publishes:

- `tooltips` with `zh-CN`, `zh-TW`, and `en` values;
- non-empty tooltip text, from which Decky renders the exclamation indicator;
- `tooltip_style: "important"`, preserving a case-insensitive `{important}`
  marker or a red warning visual where the UI exposes one (`"normal"`
  otherwise).

Tooltip text is not scraped from the download page and is not inferred from a
hotkey description.

## Runtime behavior

`EntryPoint.Start(object mainWindow)` is intentionally idempotent. Once attached,
the bridge:

1. reads `trainerdeck-bridge.json` beside the cached trainer;
2. connects only to the manifest's `127.0.0.1` endpoint;
3. receives the core menu payload captured from `TrainerCall_SetOptionList`,
   parses its `**` tooltip metadata, and combines it with opaque option IDs
   exposed by the WPF or WinForms adapter;
4. publishes menu snapshots containing localized groups, IDs, labels and
   tooltips, control kind, input value/constraints, availability, and game
   state; only the injected core callback is authoritative for later states;
5. sends transport heartbeats from a dedicated background thread, independently
   from UI state capture;
6. receives a session-bound command containing `option_id`, `desired`, and the
   expected bridge revision;
7. rejects the request if the game is not running, the option is unavailable,
   or its current state is unknown;
8. posts one command at a time with WPF/WinForms `BeginInvoke`; if the current
   state differs from `desired`, calls the existing
   `ExecuteTrainerCommand` or `ToggleCheat` delegate via `DynamicInvoke` on
   the framework adapter's UI dispatch context, then queues the protocol reply
   to a background worker so the trainer message pump never writes the socket;
9. scopes every non-hello write to the authenticated connection generation, so
   a late command result cannot be emitted on a replacement connection;
10. leaves the trainer's own window visibility and taskbar behavior unchanged.
   State polling and panel commands never call `Hide()`, `Show()`, `Activate()`,
   or change `ShowInTaskbar`, so the original trainer remains available without
   the bridge repeatedly taking foreground focus.

A `command_accepted` includes the native result `status`. In particular, an
action reports `status: "applied"` only after its native delegate returns, so
the backend can clear that action's pending state and confirm completion.
For toggles, `status: "queued"` still means only that the native delegate was
invoked. The bridge never flips an optimistic local boolean. A later `snapshot` frame,
updated by the injected `TrainerCall_SetCheatOptionState` protocol hook, is the
state authority. A control's visual state is never used to infer that a later
click succeeded.

For newer WPF trainers, the two-string ABI is
`ExecuteTrainerCommand(option.ID, args)`. A normal trainer option must pass an
empty `args` string; the second argument is not the numeric input value. The
native core reads that value through its existing
`TrainerCall_GetInputValue(option.ID)` callback after the managed control has
been updated. Non-empty `args` are reserved for control commands such as
changing a hotkey.

Input values publish `value_controllable`, `value_type`, and
`value_apply_mode`. A `value_command` carries both the expected bridge revision
and an exact `expected_value` CAS. On the trainer UI thread the bridge validates
length, finite numeric values, min/max, and adjustment step; writes only through
`SetInputValue(string)` or a confirmed writable input property; and accepts the
command only after reading the value back. A `stage_then_toggle` write returns
`status: "staged"`, `operation: "value"`, and `invoked: false`; it does not claim
that the native core has applied the value. The backend requires both that
receipt and a snapshot echo before advancing the transaction. If the option was
active it performs core-off -> write -> core-on; if it was inactive it performs
write -> core-on. Completion requires the final authoritative core state to be
active.

An `invoke` value first writes the managed control and then calls FLiNG's native
delegate (including when the submitted value is unchanged). Its receipt is
`status: "applied"`, `operation: "value"`, and `invoked: true`; the backend also
requires a snapshot echo. With the two-string WPF ABI, that delegate
is invoked as `ExecuteTrainerCommand(option.ID, "")`, and the native core reads
the staged value through `TrainerCall_GetInputValue`.

`<combobox>` controls publish `kind: "select"`, `value_type: "text"`,
`value_apply_mode: "invoke"`, `choices`, `choice_editable`, and `choice_status`.
Bridge 1.0.0 advertises `queued_command_guard_v1` and `selection_source_v1`. It rechecks the connection and queue deadline before executing a command. For a value chosen from a dropdown, it verifies the item still exists before invoking the native action.

The Bridge also advertises `selection_snapshot_v2`. It reads each WPF ComboBox
independently and republishes changes to item order, content, status or text
entry permissions even if the selected text stays the same. A command receipt
can precede a subsequent list update.

- `ready` indicates a complete list, which can be empty.
- `partial` keeps the verified subset when an entry is invalid, enumeration
  fails partway through, or a limit is reached.
- `unavailable` carries an empty list when no entries can be verified.

Each capture inspects up to 512 items and publishes up to 128 unique names in
order. Names must be nonempty strings of at most 200 UTF-16 code units with
no control characters or surrounding whitespace. `"01"` and `"1"` remain
distinct. The Bridge accepts string items and plain string content from WPF
ComboBoxItem objects. Manual entry requires a confirmed editable ComboBox
with `IsReadOnly` false. A picker can submit only a verified item from its
current list. Unknown permissions or a disabled control block submission.

Editable dropdowns display an input field alongside the list at all times. Both
Save Location and Teleport in Dawnwalker's original UI are editable; regression
checks preserve and verify those defaults before testing a selection-only
control separately. Typing a current or newly listed value must never unmount
the input field. Frontend regression tests flush state synchronization effects
to cover consecutive digits, snapshot refreshes, and native selection resets.

Selection writes require an exact pre-invocation readback and the applied/invoked
receipt plus a fresh snapshot. The selected value may change or clear after
invocation because the native trainer can update or delete a saved location.
Other value controls still require the requested value to echo in the snapshot.

Button-only `<input_set>` controls (the exact tag or any tag carrying the
`no_textbox` marker) publish `action_controllable: true` and no writable value.
An `action_command` is revision-CAS protected and calls the original trainer
delegate on the UI thread. One-argument generations receive only the option ID;
a confirmed two-string delegate receives the option ID and an empty `args`
string. The bridge never invents or exposes an editable value for this case.
If menu metadata cannot be parsed, the control's own WPF textbox `Visibility`
also identifies a hidden input; parent-window visibility is not used. Unknown
widget tags remain disabled rows without discarding known menu definitions.
Definitions are associated with explicit control IDs, with positional fallback
only for a complete list whose IDs do not contradict that alignment.

Run `powershell -File tests/Test-BridgeSelections.ps1` after building to verify
selection writes, dynamic lists, button-only actions, ID matching, and fallback
behavior for both payloads in a .NET Framework 4 WPF fixture. Optional
`-UiAssembly`, `-ChineseMenu`, and
`-EnglishMenu` paths run the same checks against a locally extracted Dawnwalker
UI assembly and its original menu resources. These tests substitute the native
command delegate and do not verify game-memory effects.

## Framed JSON protocol

Every frame is:

```text
uint32_le JSON_UTF8_length
byte[JSON_UTF8_length] JSON_UTF8
```

The maximum frame size is manifest-controlled and capped at 16 MiB. The
bridge's first `hello` authenticates the stream with the per-AppID random
token; every later bridge-to-backend frame repeats that token. Backend commands
stay on the authenticated stream and carry the bound session ID plus expected
revision. The transport is deliberately plain TCP because it is restricted to
`127.0.0.1`.

Bridge to backend:

```json
{"type":"hello","protocol":1,"token":"...","app_id":2072450,"session_id":"0123456789abcdef0123456789abcdef","trainer_sha256":"...","ui_fingerprint":"...","bridge_version":"1.0.0","capabilities":["toggle_command_v1","action_command_v1","value_snapshot_v1","value_command_v1","value_command_receipt_v1","trainer_window_visible_v1","auto_return_confirmation_v1","localized_widget_fallback_v1","nonblocking_ui_commands_v1","independent_heartbeat_v1","selection_snapshot_v2","selection_source_v1","queued_command_guard_v1"]}
{"type":"snapshot","token":"...","session_id":"0123456789abcdef0123456789abcdef","revision":1,"game_available":true,"options":[{"id":"N1","kind":"toggle_with_input_adjustment","labels":{"zh_cn":"游戏速度","zh_tw":"遊戲速度","en":"Game Speed"},"tooltips":{},"group":{},"tooltip_style":"normal","active":false,"controllable":true,"value":"1.0","value_controllable":true,"value_type":"number","value_apply_mode":"stage_then_toggle","minimum":0.5,"maximum":10.0,"step":0.5}]}
{"type":"command_accepted","token":"...","session_id":"0123456789abcdef0123456789abcdef","request_id":"42","status":"queued"}
{"type":"command_accepted","token":"...","session_id":"0123456789abcdef0123456789abcdef","request_id":"43","status":"staged","operation":"value","value":"1.5","invoked":false}
{"type":"command_accepted","token":"...","session_id":"0123456789abcdef0123456789abcdef","request_id":"45","status":"applied","operation":"value","value":"999","invoked":true}
{"type":"command_accepted","token":"...","session_id":"0123456789abcdef0123456789abcdef","request_id":"44","status":"applied","operation":"action","invoked":true}
{"type":"heartbeat","token":"...","session_id":"0123456789abcdef0123456789abcdef"}
```

Backend to bridge:

```json
{"type":"hello_ack","protocol":1,"session_id":"0123456789abcdef0123456789abcdef"}
{"type":"command","session_id":"0123456789abcdef0123456789abcdef","request_id":"42","option_id":"N1","desired":true,"expected_bridge_revision":1}
{"type":"value_command","session_id":"0123456789abcdef0123456789abcdef","request_id":"43","option_id":"N1","value":"1.5","expected_value":"1.0","expected_bridge_revision":1}
{"type":"action_command","session_id":"0123456789abcdef0123456789abcdef","request_id":"44","option_id":"A1","expected_bridge_revision":1}
```

## Manifest

Copy `trainerdeck-bridge.example.json` to
`trainerdeck-bridge.json` beside the launcher. Generate a new,
unpredictable token whenever a trainer binding is prepared. The running bridge
reloads the live manifest selected at startup before reconnecting. A normal Host
launch passes the outer manifest path to the prepared child; a manually started
cached copy falls back to its adjacent snapshot. A Decky backend restart can
therefore rotate its port and token without restarting the game. The launcher
rejects any host other than the literal `127.0.0.1`.

Under Proton, a Linux trainer path is normally visible to the launcher through
Wine's `Z:` drive, for example:

```json
"trainer_relative": "Game Trainer.exe"
```

`cacheDirectory` may be empty. The default is:

```text
%LOCALAPPDATA%\TrainerDeck\BridgeCache\<trainer-hash>-a<AppID>-s<session-token-hash>\
```

Each directory is an immutable launch generation. The patched EXE, selected
canonical `TrainerDeckBridge.dll`, and the exact manifest loaded for that
session are first written to unique staging files and then published atomically.
This prevents concurrent launches or a backend token rotation from combining
files from different sessions. For a normal launch, the Host also passes the
path of the atomically replaced outer manifest to the prepared child. Reconnects
therefore follow a new backend port/token without rewriting the immutable cache
snapshot or restarting the trainer. The launcher marks the cache directory and
its runtime files hidden where the Wine-backed filesystem supports the Windows
hidden attribute.

## Preparing and launching

Preparation only performs static PE/resource and managed-IL rewriting. It does
not start the trainer:

```powershell
.\TrainerDeckBridgeLauncher.exe --prepare-only
```

If preparation fails in this mode, the launcher returns a non-zero exit code
and does not start either copy.

Without `--prepare-only`, the launcher starts the prepared copy, forwards all
other arguments, waits for it, and returns its exit code:

```powershell
.\TrainerDeckBridgeLauncher.exe
```

The launcher is a `WinExe`, so it does not add a console window beside the
trainer. If patching or starting the cached copy fails in normal mode, it logs
the failure to `trainerdeck-bridge-launcher.log` and starts the untouched
original EXE (fail-open). This preserves the existing CheatDeck/original-window
workflow when a trainer generation is not compatible with the bridge.

Preparation performs these steps:

1. copy the original EXE to a staging file inside the dedicated cache;
2. read the named `UI/101` resource and preserve its language ID;
3. derive the 32-byte repeating XOR key using the standard first 32 bytes of a
   managed MZ header as known plaintext;
4. decrypt the embedded UI and validate the `MZ` signature;
5. inspect the UI metadata runtime and its single `mscorlib` reference, then
   extract the exactly matching CLR2 or CLR4 Bridge payload from the Host;
6. use Mono.Cecil to route every return from
   `TrainerCall_SetFunctionPointers` through
   `TrainerDeckBridge.EntryPoint.Start(this)`;
7. in `TrainerCall_SetOptionList`, capture the two direct string payloads before
   `SetupCheatOptions(string,string)` and call
   `ReportMenuPayload(this, zhCn, en)` without consuming the original stack;
8. in `TrainerCall_SetCheatOptionState`, capture its unique
   `ReadString`/`ReadInt32` protocol values and call
   `ReportOptionState(this, id, rawState == 1)` while preserving the original
   state-update stack;
9. re-encrypt the patched UI with the same key;
10. update `UI/101` in the staging copy and atomically publish the cached copy,
    selected payload under the canonical cache name, and the loaded manifest
    into the same immutable session generation.

Unsupported resource formats or UI assemblies fail closed. The launcher does
not fall back to keyboard input.

The embedded Host path has synthetic `--prepare-only` regressions for both CLR2
and CLR4 UIs without using a downloaded trainer sample. This is not dynamic
Proton validation.

## Building

Install a current .NET SDK. The two Bridge payloads target .NET Framework 3.5
and 4.0, while the launcher targets .NET Framework 4.6.2. The bridge and launcher
use the shared dependency-free JSON codec instead of `System.Web.Extensions`,
and reference-assembly packages allow all targets to be cross-compiled on Linux:

```powershell
.\build.ps1
```

or:

```bash
./build.sh
```

The launcher uses the `Mono.Cecil` PackageReference. Output is collected under
the repository's `bin/bridge/` directory with:

```text
TrainerDeckBridge.Clr2.dll
TrainerDeckBridge.Clr4.dll
TrainerDeckBridgeLauncher.exe
Mono.Cecil.dll
trainerdeck-bridge.example.json
THIRD_PARTY_NOTICES.txt
```

The two payload DLLs are build-only inspection artifacts. They are embedded
into the Host and deliberately omitted from the plugin ZIP. Only
`TrainerDeckBridgeLauncher.exe` and `Mono.Cecil.dll` are external runtime
binaries in a release package.

Building and static preparation do not execute a trainer sample. Dynamic
validation should be done only in a disposable Windows VM or a dedicated
Steam Deck/Proton test prefix.
