English | [Русский](README.ru.md)

# zcode-lot-map

A port of lot-map to ZCode Desktop as an MCP App: a metadata panel for one chat
next to the chat itself, with no calls to the model.
Policies: ZCode Desktop panel only, no terminal renderer and no LLM/token overhead.

<p align="center">
  <img src="docs/Screen.jpg" alt="lot-map 0.3.5 panel in dark theme: station map and event feed" width="405">
</p>

## Where this came from

The project grew out of [alexeyw/lot-map](https://github.com/alexeyw/lot-map) — a chat map for Claude Code (MIT):
the station geometry, icons, arc arrows, route curves and SMIL animations all come from there,
and we re-planted them on ZCode Desktop and taught them to read its SQLite — read-only.

Thanks to the original author: if you like the map, it is largely their doing.
If something is off — that part is on us. We still have not taught the map
to do and show everything we wanted, but we are working on it. The MIT notice is in `plugins/lot-map/THIRD-PARTY-NOTICES.txt`.

## Status

Current version — **0.3.11**: the central **Model** block stays live for the whole turn
while the model is thinking and generating. Before, the block was empty for most of the
reasoning phase: ZCode writes `model_usage`/`turn_usage` rows and message parts only once
the generation is over. Now the plugin reads the one signal the profile database carries in
flight — the latest assistant message has no `finish` mark yet. Two guards keep interrupted
and failed turns from showing as "working": a 30-minute window from the message creation
time, and a completed turn record (`cancelled`/`error`) dated no earlier than the message.
While a tool is running in the open turn the caption is not asserted: the "Now" line falls
back to the earlier "Model is writing". Only the scalar `finish` mark is read from the
message; the text of messages and parts is still never read.
Before that — **0.3.10**: the subagent row in the event feed shows the **task name**
from the parent `Agent` call (e.g. "Map plan42 diff: db/tools/digest"). In 0.3.8–0.3.9 the
row was built from the child session title, which for real subagents is the first line of the
input (`title_source = first_input`) — so the feed showed "You are doing a READ-ONLY
conformance mapping…" instead of the task. Messages and parts of the conversation are still
never read.
Before that — **0.3.9**: added the `browserTools` setting (pre-populated with 7 browser
MCP prefixes, additive to the built-in `mcp__node_repl__`), moved `mcp__megamemory__` into
the default value of `memoryTools` (clearing either setting leaves only its built-in rule),
and expanded built-in tool classification (`RespondToCoordinator`, `TaskOutput`, `TaskStop`
→ Subagents; `Todo*`, `EnterPlanMode`/`ExitPlanMode`, `Cron*`, `OffPeak*` → Model).
Before that — **0.3.8**: a subagent got a name in the event feed — the row reads
"Subagents <name> running/done" instead of "Subagents Agent running". The name came from the
child session title (trimmed to 120 characters); see 0.3.10 for why that was replaced.
Before that — **0.3.7**: one universal package for ZCode Desktop on Windows x64,
Linux x64/arm64 and macOS arm64/x64; Node is provided by the host (ZCode Desktop
fallback, Node 24). What is new: the "model is thinking" label is precise now —
`modelActivity` distinguishes queue / thinking / writing / pause by the first token and
turn boundaries; subagent avatars restart correctly after `error`/`done` (two hung
subagents show as "Active 2"); the call pulse keeps a visible gap between its three
particles (90 ms ≈ 11 px) and compensates for the event age; the "unknown" caption is no
longer drawn on inactive stations. The marketplace is renamed `dev-zcode-lot-map` →
`zcode-lot-map`.
The previous release — [v0.3.6](https://github.com/BloodyEagle/zcode-lot-map/releases/tag/v0.3.6) —
made the package universal (Node from the host, no bundled runtime), moved the subagent
orbit 10 px out (41/34/37), added the three-particle pulse cascade, rich face animations
and per-key avatar colours, plus the `memoryTools` setting.
Earlier —
[v0.3.5](https://github.com/BloodyEagle/zcode-lot-map/releases/tag/v0.3.5) —
Windows x64 only: live subagent statuses (`interrupted`/`error` turn the "Agents" station
off; service requests are not counted as model work), avatars of running subagents
(only `running`, one per child, up to 8, reduced motion respected, gone on
`done`/`error`/`unknown`) and a legible red fault counter.

Earlier — [v0.3.4](https://github.com/BloodyEagle/zcode-lot-map/releases/tag/v0.3.4):
rendering parity with the original `alexeyw/lot-map` (MIT) — station icons, arc arrows, the
diverging ring, route curves, `×N`/error badges, SMIL animations; local time in the feed;
scrolling only in the event list, the map stays put; the running model name in the center;
the context window from the ZCode model registry; a safe action label; `sessionDbPath`
autodetect, a "newest first" feed with an anchor, a "model thinking" ring, an animation
toggle (`motion`), a 45 s RPC timeout.
Earlier — [v0.3.3](https://github.com/BloodyEagle/zcode-lot-map/releases/tag/v0.3.3)
with the `lot-map-0.3.3-windows-x64.zip` archive and `SHA256SUMS.txt`: a compact
radial map from 400 px and a measured context ring; [v0.3.2](https://github.com/BloodyEagle/zcode-lot-map/releases/tag/v0.3.2).
In the Desktop sidebar the panel is about 405 px wide — by default it shows the
compact radial "model in the center" map (400–639 px); from 640 px — wide,
below 400 px — narrow.

### The context ring — an approximation

The numerator is the `input_tokens` of the last **completed** main turn.
The denominator is taken automatically from the ZCode model registry
(`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` → `config.modelConfigRules.modelRules[]`,
the last matching `modelMatch`, `properties.contextWindow` only); the personal
provider config is not read. The `contextWindow` setting is a fallback
if the model is not found in the registry. The ring is not equal to the host
indicator and updates only when a turn completes. Without a registry, a setting
and a completed turn — "no data".

## Structure

| Directory | Purpose |
|---|---|
| `contract.lock.json` | Integrator lockfile: DTO `BoardSnapshotV1/1`, enums, rules, baseline, canaries |
| `src/contracts/` | DTO types + zod guard (`board-snapshot.ts`), RPC constants (`rpc.ts`) |
| `fixtures/` | Synthetic fixtures: `valid/` (canonical snapshots), `invalid/` (contract violations with canaries) — see `fixtures/README.md` |
| `src/server/` | `transport/server-factory.ts` (registrations), `main.ts` (stdio input), `db/` (read-only SQLite), `board/` (snapshot + tool classification) |
| `src/ui/` | `bootstrap/panel-app.ts` (page: RPC/lifecycle, theme, i18n), `map/board-map.ts` (geometry and SVG map), `panel-template.html` |
| `plugins/` | Source manifests and the place for local build artifacts: `marketplace.json` + `lot-map/.zcode-plugin/plugin.json`. May contain old bundles, so it is not used as an install source |
| `scripts/` | `build-spike.mjs`, `check-package.mjs`, `print-descriptor.mjs`, `leak-guard.mjs`; `fetch-runtime.mjs` — legacy dev-only tool for the Windows 0.3.5 artifact, not used by the universal package |
| `docs/g1-manual-checklist.md` | G1 manual verification steps in Desktop |

## Commands

```sh
npm install && npm run build && npm run check-package
npm run print-descriptor
```

`npm run fetch-runtime` is a legacy dev-only step for the Windows 0.3.5 artifact;
the universal package does not use it.

Manual install and verification — `docs/g1-manual-checklist.md`. Do not run
anything from the workspace as a plugin: the installed copy lives in the ZCode cache.

## Installation

**Requirements:** ZCode Desktop 4.1.2.11125 (verified host) on Windows x64,
Linux x64/arm64 or macOS arm64/x64. One universal ZIP serves all desktop platforms.
The plugin needs no bundled Node and no npm: Node is provided by the host
(ZCode Desktop fallback, Node 24). A plain CLI without a system Node needs Node 24
installed separately.

The ready package is published in the [0.3.7 release](https://github.com/BloodyEagle/zcode-lot-map/releases/tag/v0.3.7):

1. Download `lot-map-0.3.7.zip` (universal) and `SHA256SUMS.txt` from the release page.
2. Verify the archive SHA-256 against `SHA256SUMS.txt`.
3. Unpack the archive into any permanent directory; the marketplace root is the
   directory with `marketplace.json`. After installation do not move or delete
   the source directory.
4. Plugin Marketplace → Add → Add plugin marketplace → specify the path to the root →
   Personal → tick the risk checkbox → add.
5. Install/Update for `lot-map`. If `lot-map` is already installed in another version,
   click Update in the plugin list, then reopen the panel.
6. Open the panel with an active saved chat: New tab → View all plugins →
   Personal → lot-map → Open. The panel opens only next to a saved chat.

Plugin settings:

| Field | Values | Default | Why |
|---|---|---|---|
| `Session DB path` (`sessionDbPath`) | empty — auto; `off` — do not open the database; full path to `db.sqlite` | empty | Auto takes the profile database only if the current chat is found in it. The panel shows no data on an empty chat — set the full path manually |
| `Context window size` (`contextWindow`) | empty — from the model registry; a number — fallback | empty | Context window for the ring. Non-numeric values are ignored |
| `Animations` (`motion`) | toggle: on — full animations; off — follow the system | off | On machines with Windows animations disabled, pulses and motion are not shown — turn the toggle on |
| `Memory tools` (`memoryTools`) | comma-separated `mcp__…` prefixes or exact tool names; empty — built-in only | `mcp__megamemory__` | Tools for the Memory station, additive to the built-in `memory`. Default matches all tools starting with `mcp__megamemory__`; clearing the field leaves only the built-in `memory` |
| `Browser tools` (`browserTools`) | comma-separated `mcp__…` prefixes or exact tool names; empty — built-in only | `mcp__chrome_dev__,mcp__chrome-devtools__,mcp__firefox__,mcp__firefox-devtools__,mcp__yandex-devtools__,mcp__yandex-browser__,mcp__playwright__` | Tools for the Browser station, additive to the built-in `mcp__node_repl__`. Clearing the field leaves only `mcp__node_repl__` |

Warning: a panel opened from the global Marketplace on an empty chat will show
no data — open it next to a saved chat.

If the panel shows "data unavailable": open it next to a saved chat; check
`Session DB path`; click "Refresh".

Local build — the same path for a developer: the install source comes from the
build directory with `marketplace.json` (for example `<build-dir>/marketplace`),
not from the source `plugins/` and not from the `lot-map/` subfolder. Build order — in "Commands".
