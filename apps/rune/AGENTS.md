# apps/rune (`usine-rune`)

Native Rust + Rune desktop client for `usine`.

Load the `rune` skill (`.agents/skills/rune/SKILL.md`) before writing, reviewing, or debugging Rune views, state, `Live` bindings, `virtual_rows` lists, themes, performance, or headless tests in this workspace.

Before you add a control to a view, find its component in the table in [Controls](README.md#controls). The scene `controls` shows their states and sizes. For UI labels, field hints, empty states, and errors, follow the `software-copy` skill and omit hints that repeat the label or unit.

## Workspace layout

- **`apps/rune/` (`usine-rune`)** — Rune GPU desktop GUI (`src/main.rs`, `src/window.rs`, `src/state/`, `src/theme.rs`, `src/ui/`).
- **`apps/rune/crates/core/` (`usine-rune-core`)** — Pure-Rust backend (server lifecycle, loopback HTTP client, SSE stream, Tokio actor, smoke test).
- **`apps/rune/crates/plugin-contract/` (`usine-rune-plugin-contract`)** — What `init.js` and plugin folders can import, declare, and read. After a change to `contract.json`, `manifest.json`, or `ui.json`, run `cargo run -p usine-rune-plugin-contract -- --write`.

## Verification

Run Rust checks offline from `apps/rune/` (or pass `--manifest-path apps/rune/Cargo.toml` from the repository root):

```sh
cargo fmt --all --check
cargo clippy --locked --offline --workspace --all-targets -- -D warnings
cargo deny --locked check licenses bans sources
cargo nextest run --offline --workspace
cargo run --locked --offline -p usine-rune-plugin-contract -- --check
```

On a machine with an empty Cargo cache, such as a fresh worker, run `cargo fetch --locked` first.

Check crate dependencies, file sizes, and module layout from the repository root:

```sh
node scripts/ci/rune-core-dependencies.mjs
node scripts/ci/rust-file-size.mjs
node scripts/ci/rune-radii.mjs
node scripts/ci/rune-controls.mjs
node scripts/ci/rust-module-shape.mjs
```

Run Rune's static pitfall audit against the pinned Cargo checkout (`ef8aafd`):

```sh
RUNE=$(echo ~/.cargo/git/checkouts/rune-*/ef8aafd)
"$RUNE/scripts/app-audit" apps/rune
```

Inspect registered scenes headlessly without a display server (debug builds always include tooling; release builds need `--features tooling`):

```sh
cargo run --manifest-path apps/rune/Cargo.toml -- --list-scenes
cargo run --manifest-path apps/rune/Cargo.toml -- --snap /tmp/overview.png --scene overview --size 1360x860 --scale 2 --settle
cargo run --manifest-path apps/rune/Cargo.toml -- --tree /tmp/overview.json --scene overview --size 1360x860 --settle
```

For end-to-end verification against a built `@usine/server`, run the live smoke test against a temporary instance directory:

```sh
SMOKE_DIR=$(mktemp -d)
cargo run --manifest-path apps/rune/Cargo.toml -- --smoke-test "$SMOKE_DIR"
rm -rf "$SMOKE_DIR"
```

## Workspace invariants

- `#![forbid(unsafe_code)]` and workspace lints in `apps/rune/Cargo.toml` apply across the crates (`unused_must_use`, `await_holding_lock`, `await_holding_refcell_ref`, `dbg_macro`, `disallowed_methods`, and `let_underscore_must_use` denied; `todo`, `unwrap_used`, and `expect_used` warned).

## Scripts

`crates/core/src/plugins/` finds, reads, and watches the scripts of the user. `src/plugins/` runs them, each in its own `rune_psychoscript::Script`.

- A script never gets a reference to `AppState`. It reads the copies in `snapshots.rs`, and what it asks for waits in a queue until it has returned.
- The host starts, stops, and starts again a whole `Accepted` version: the code with its manifest. Tests build their scripts with `RawScript::check`, as the reader does.
- `trial.rs` compiles each script in another process of the app first, because the parser exits on deeply nested code. Compile scripts only through `Compiler`, which runs the trial for every script outside a scene.
- `imports.rs` finds files imported by a script. Only those files are compiled, and only changes to those files or `plugin.json` restart the script. The trial returns them because discovery requires the parser.
- A save or a reload of a plugin that nothing needs yet only compiles it (`Cause::Checked`).
- `ui.js` wraps the engine's nodes and lets only the properties of `ui.json` through. A node that looks like a control of the app goes in `nodes/` and builds the app's own component. Add each new node to the scene `plugin-nodes`.
- `Engine::card` draws a card while the view renders, and keeps it until its script runs or what it read changes. The page asks `AppState::script_card`, never the engine. A section of an inspector is a card in another slot: `script_inspector_section` draws it, and `Page` in `pages.rs` is part of what it read. A page is a card too, in `CardSlot::Page`, which is no slot of the contract: `script_page` draws it.
- An idle frame enters no script, and neither does a hover. `Engine::calls_made` tells a test how many calls there were.
- Read each command ID that a script gives with `read_call` in `api.rs`, which limits its length. `CommandCall::from` doesn't.
- `http.fetch` of `init.js` has its limits and its waiting requests in `fetch.rs`, and its rules in `plugins/http.rs` of the core crate. `check_address` decides about the first address and each redirect. Don't send these requests with a client of `api/client`, which has the token of the instance. `http/proxy.rs` reads the proxy of the system for them, because the feature `system-proxy` of `reqwest` changes every client. A scene answers them with `PluginHost::answer_with`.
- The values of `state` are in `values.rs`, in the `HostedScript`, so they outlive a version. A start that fails puts them back. The command `desktop-plugins.reload`, a script that is off (`load_script`), and another connection (`restart_scripts`) clear them, and a removed script takes them along. A new place that ends a script for good has to clear them too.
- A node that shows a value of `state` goes in `nodes/forms.rs`, in the list `FORMS`. The engine keeps nodes, so build the component inside `El::retained`, which reads the value in each view. Rune leaves such a node out, without an error, from 32 levels below the root of the window on.
- A command that only opens or arranges something needs `Command::open_to_plugins`. Without it, plugins can't run the command.
- A new slot needs a row in `slots` of `contract.json`. If its entries are plain data that the app draws, such as a sidebar section, implement `Shows` in `draw.rs` for what they show.
- **New desktop plugin…** writes the files of `examples/desktop-plugins/hello`. `plugins/create.rs` in the core crate puts the new ID and name in place of `"hello"` and `"Hello"`, so the example can't use these two texts for anything else. To check its types and those of the example `workers`, run the ignored test `a_new_plugin_passes_the_type_check` with the path of `tsc` in `USINE_TEST_TSC`.
- `RUNE-PIN:` marks a workaround for the pinned engine. Check these comments when you bump the pin.

## Pin hygiene

`apps/rune/Cargo.toml` pins `anomalyco/rune` at `ef8aafd3d218935f9fcfbe1bb697804f3c95f39a`. Every Rune dependency (`rune`, `rune-kit`, `rune-mac`, `rune-notify`, `rune-psychoscript`, dev-dep `rune`) must use the exact same git URL and `rev`. Rune needs no `[patch.crates-io]` entries.

Bump the pin in a dedicated PR, update the pinned rev in the files of `.agents/skills/rune/` and in this file, and verify full pin alignment (requires Python 3.11+):

```sh
RUNE=$(echo ~/.cargo/git/checkouts/rune-*/ef8aafd)
python3 "$RUNE/scripts/check_rune_pins.py" \
  --rune-manifest "$RUNE/Cargo.toml" \
  --manifest apps/rune/Cargo.toml \
  --lock apps/rune/Cargo.lock
```
