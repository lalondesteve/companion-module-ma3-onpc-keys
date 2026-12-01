# grandMA3 onPC Keys

Companion module that presses grandMA3 console hardware keys, special executors, and numbered executors in grandMA3 onPC without needing window focus, and provides live feedback (labels, Appearance colors, and active playback state) for the X-keys row (`X1`–`X16`).

## Zero console setup

With the default **grandMA3 Terminal** transport, nothing needs to be configured inside grandMA3 onPC or your show file — no OSC setup, no Web Remote, no MA3 plugins, and no ShCuts changes.

1. Add a **grandMA3 onPC Keys** connection in Companion and click **Save**. The defaults connect to `127.0.0.1`, detect the active user and latest Terminal, use Display `1`, and check X-key feedback every `2 seconds`.
2. Drag presets from **X-Keys row (live feedback)**, **Programming**, and **Executors** onto your Stream Deck.

## How it works

Each press runs one line of Lua inside onPC on the configured display:

```lua
Keyboard(<display>, 'press'|'release', '<key>', shift, ctrl, alt)
```

- **Hardware keys & executors:** dispatched by grandMA3 `KeyCode` (and `ExecutorIndex` / `SpecialExec`). If the user's `KeyboardShortCuts` profile already has a usable shortcut for that key, onPC uses it directly; otherwise the module binds a temporary unused `Ctrl+Alt+<key>` shortcut for the moment of the press and deletes it right after.
- **ShCuts preservation:** `KeyboardShortcutsActive` is enabled only for the duration of the `Keyboard()` call and immediately restored, so your computer keyboard keeps behaving as before.
- **MA key combinations:** holding the `MA` (`MA1`) or `MA 2` (`MA2`) preset holds the actual MA virtual key inside onPC, so pressing any other key while holding `MA` triggers its MA combination just like on a console.
- **ShCuts on/off & Desk Lock:** `ShCuts on/off` toggles `KeyboardShortcutsActive` directly; `Desk Lock` sends onPC's `F9` framework shortcut.
- **X-Keys live feedback:** on grandMA3, `X1`–`X8` are executors `291`–`298` and `X9`–`X16` are executors `191`–`198`. The persistent grandMA3 Terminal session auto-detects and logs into the active onPC user (or the user you specify) and polls `CurrentExecPage()` + `GetExecutor(291..298, 191..198)` to populate button labels, Appearance colors, active playback state, and the current page readout.

Optional **OSC first** and **OSC only** transports are also available if you prefer sending `/cmd,s,Lua "..."` over UDP (configure Menu → In & Out → OSC in onPC with Receive Command and Enable Input).

## Actions

- **Hardware key:** all 144 grandMA3 `SCVirtualKeyCode` keys (Command & edit, Syntax & numbers, Objects, Playback, Modes & system, Navigation / grid / MAtricks, X1–X16, Encoders 1–5 inside/outside, onPC Displays 2–7), 15 Special Executor buttons/encoders (Blackout / GrandKnob, XFade A/B, Master Rate/Speed, Exec Time, Prog Time), plus `ShCuts on/off` and `Desk Lock`.
- **Executor key:** press, release, or tap any numbered executor (`101`–`490`) on the current page.
- **Custom shortcut:** send any raw MA shortcut notation such as `S`, `Ctrl+Alt+S`, `Delete`, or `F10`.

## Feedbacks & Variables

- **Feedbacks:**
  - **X-key assigned:** true when an object is assigned to `X1`–`X16` on the active page (or fixed).
  - **X-key Appearance color:** uses the assigned object's grandMA3 Appearance background with automatic text contrast. If the background is transparent, it samples the Appearance's PNG image and applies the MA3 image tint. PNGs up to 64 KiB and 4 megapixels are supported.
  - **X-key active / running:** true when a sequence assigned to `X1`–`X16` currently has active playback.
- **Variables:** `page_number`, `page_name`, and for each `X1`–`X16`: `x1_label`..`x16_label` (falls back to `X1`..`X16`), `x1_name`..`x16_name`, `x1_key`..`x16_key`, `x1_active`..`x16_active`.

## Presets

- **X-Keys row (live feedback):** Top row (`X1`–`X8` · Exec `291`–`298`), Bottom row (`X9`–`X16` · Exec `191`–`198`), and Page indicator & navigation — pre-wired with live labels and all three feedbacks (live right in the Presets picker too).
- **Programming:** Numbers & syntax (`0`–`9`, `/`, `+`, `-`, `.`, `Thru`, `If`, `At`), Commands (including `On`, `Off`, `Goto`), Objects, Playback, Modes & system, Navigation / grid / MAtricks, onPC displays, and Special executors.
- **Executors:** Wing 1 rows (`101`–`115`, `201`–`215`, `301`–`315`, `401`–`415`).

## Config

| Field                      | Default                                      |
| -------------------------- | -------------------------------------------- |
| Transport                  | grandMA3 Terminal _(zero onPC setup)_        |
| onPC IP / OSC port         | 127.0.0.1 / 8081                             |
| User / Password (optional) | _(auto-detect active onPC user)_ / _(empty)_ |
| Display                    | 1                                            |
| Terminal executable        | _(auto-detect latest installed)_             |
| X-key feedback poll (ms)   | 2000 _(minimum; 0 to disable)_               |
