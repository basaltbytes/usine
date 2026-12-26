# apps/rune (`usine-rune`)

Native Rust + Rune desktop client for `usine`.

Load the `rune` skill (`.agents/skills/rune/SKILL.md`) before writing, reviewing, or debugging Rune views, state, `Live` bindings, `virtual_rows` lists, themes, performance, or headless tests in this workspace.

Before you add a control to a view, find its component in the table in [Controls](README.md#controls). The scene `controls` shows their states and sizes.

## Workspace layout

- **`apps/rune/` (`usine-rune`)** — Rune GPU desktop GUI (`src/main.rs`, `src/state/`, `src/theme.rs`, `src/ui/`).
- **`apps/rune/crates/core/` (`usine-rune-core`)** — Pure-Rust backend (server lifecycle, loopback HTTP client, SSE stream, Tokio actor, smoke test).

## Verification

Run Rust checks offline from `apps/rune/` (or pass `--manifest-path apps/rune/Cargo.toml` from the repository root):

```sh
cargo fmt --all --check
cargo clippy --locked --offline --workspace --all-targets -- -D warnings
cargo deny --locked check licenses bans sources
cargo nextest run --offline --workspace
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

Run Rune's static pitfall audit against the pinned Cargo checkout (`950ac58`):

```sh
RUNE=$(echo ~/.cargo/git/checkouts/rune-*/950ac58)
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

- `#![forbid(unsafe_code)]` and workspace lints in `apps/rune/Cargo.toml` apply across both crates (`unused_must_use`, `await_holding_lock`, `await_holding_refcell_ref`, `dbg_macro`, `disallowed_methods`, and `let_underscore_must_use` denied; `todo`, `unwrap_used`, and `expect_used` warned).

## Pin hygiene

`apps/rune/Cargo.toml` pins `anomalyco/rune` at `950ac58a169ed6e65730475acd431e6c81af31da`. Every Rune dependency (`rune`, `rune-kit`, `rune-mac`, `rune-notify`, dev-dep `rune`) and all 9 `[patch.crates-io]` entries must use the exact same git URL and `rev`.

Bump the pin in a dedicated PR, update the pinned rev in `.agents/skills/rune/SKILL.md` and this file, and verify zero unused-patch warnings and full pin alignment (requires Python 3.11+):

```sh
RUNE=$(echo ~/.cargo/git/checkouts/rune-*/950ac58)
python3 "$RUNE/scripts/check_rune_pins.py" \
  --rune-manifest "$RUNE/Cargo.toml" \
  --manifest apps/rune/Cargo.toml \
  --lock apps/rune/Cargo.lock
```
