# Rune Testing and Verification

Headless rendering, runtime invariant checks, motion gates, transaction unit tests, accessibility assertions, and static audits for pinned `anomalyco/rune` (`ef8aafd`).

## Headless CLI (`--list-scenes`, `--snap`, `--tree`)

Debug builds always compile Rune's headless tooling flags; release builds opt in with `--features tooling` (`rune/tooling`). Headless runs execute the real layout engine and renderer on a deterministic virtual clock with no display server.

```sh
BIN=apps/rune/target/debug/usine-rune

# Discover registered scenes
"$BIN" --list-scenes [--json]

# Render a settled 2x screenshot
"$BIN" --snap /tmp/out.png --scene overview --size 1360x860 --scale 2 --settle

# Render it in another theme. `--theme` is Rune's own flag, for a light or dark system.
"$BIN" --snap /tmp/latte.png --scene overview --size 1360x860 --settle --color-theme catppuccin-latte

# Dump element bounds, drawn rects, styles, and the accessibility tree
"$BIN" --tree /tmp/tree.json --scene overview --size 1360x860 --settle

# Capture a frame-by-frame motion trace for scripts/motion-audit/analyze.py
"$BIN" --scene overview --script demo.json --trace /tmp/run.jsonl
```

Use `--at SECS` instead of `--settle` to capture mid-animation frames, and `--window KEY` / `--list-windows` to inspect secondary windows or overlays.

## Headless `Runtime` tests and invariants

Construct a headless runtime in `cargo test` with `App::headless_runtime(size, env)` (skips `on_ready`), `App::headless_runtime_with_on_ready(size, env)` (runs `on_ready` once after Frame 1), or `Runtime::new(state, view, size, env)`.

Enable three runtime invariants in integration tests:

### 1. Strict `PaintKeep` parity

Enable `rt.set_paint_keep_strict(true)` before driving scrolls, resizes, or state transitions, and assert `rt.paint_keep_mismatches() == 0`. In debug builds, Rune verifies every copied or scroll-shifted subtree against a fresh paint and fails fast on divergence.

### 2. Zero stale `Tx::live_only()` warnings

Debug builds verify `Tx::live_only()` handlers whenever at least 250 ms of virtual clock time elapsed since the last commit (`LIVE_ONLY_CHECK = 0.25` s). Advance the virtual clock past 250 ms across pointer/scroll steps so the checker actually runs, then assert:

```rust
assert!(
    rt.live_only_warnings().is_empty(),
    "unexpected live_only warnings: {:?}",
    rt.live_only_warnings()
);
```

Disable the check with `rt.check_live_only(false)` only during assertions that count exact commits (`FrameStats::commits`) or test time-dependent views, and re-enable `rt.check_live_only(true)` afterward.

### 3. Reactive region hygiene

Assert `rune::memo::region_warnings().is_empty()` when testing `region` / `Tracked<T>` / `Derived<T>` views.

## Standalone handler and `poll` tests (`Tx::at` / `Tx::requested`)

Enable `rune`'s `test-support` feature under `[dev-dependencies]` only:

```toml
[dev-dependencies]
rune = { git = "https://github.com/anomalyco/rune", rev = "ef8aafd3d218935f9fcfbe1bb697804f3c95f39a", features = ["test-support"] }
```

Use `Tx::at(clock_secs)` and `tx.requested()` to unit-test `poll` and handlers without constructing a full `Runtime`:

```rust
use std::time::Duration;
use rune::Tx;

let mut tx = Tx::at(10.0);
poll_live_timers(&mut state, 10.0, &mut tx);
let asked = tx.requested();
assert_eq!(asked.next_wake(), Some(Duration::from_secs(1)));
assert!(!asked.instant());
```

`tx.requested()` exposes read-only accessors without allocating: `next_wake()`, `keyed_wakes()`, `live_only()`, `instant()`, `animated()`, `settle()`, `focus()`, `announcement()`, and `reveals()`.

## Motion gate (`rune::motion_gate`)

Drive interactive transitions (drawers, sidebar toggle, board drags, live tails) through `rune::motion_gate` to catch `rune::motion_gate::RULES` regressions (`pop-in`, `pop-out`, `cut-exit`, `bad-handover`, `jump`, `step-snap`, `excursion`, `ink-overlap`, `scroll-fight`, `pinned-tail-jitter`, `fold-header-overlap`, `transient-dwell`, `invariant`, `offset-jump`, `appear-then-jump`, `jerk`, `stop-start`, `reversal`, `overshoot`, `jiggle`, `pixel-jitter`, `text-swap`, `fade-snap`, `flicker`, `faint`, `load-motion`, `never-settles`, `loop-jump`, `wakes-after-end`, `lands-unseen`, `remount`, `unpinned`, `scroll-commit`, `snap`, `flash`, `changes-twice`, `twice`, `anchor-break`, `lost-visible-anchor`, `fold-sweep`, `sticky-impact`, `finish-snap`, `viewport-phase`, `thumb-phase`, `exit-resurrection`, `alpha-kick`, `ink-gap`, `exclusive-ink`, `handoff-jump`, `premature-reveal`, `raster-seam`, `detached-edge`, `missing-effect`, `wake-after-drain`, and `frame-deadline`):

```rust
use rune::motion_gate::{self, AllowRow, Job, Run};

const ALLOW: &[AllowRow] = &[];

fn toggle_sidebar() -> motion_gate::Recording {
    let mut r = Run::new(build_runtime(), 120.0);
    r.idle(1.0);
    r.step(); // frame 0: settled start
    r.act("toggle sidebar", |rt| Run::tap(rt, "sidebar-toggle"));
    r.play(1.0);
    r.rec
}

#[test]
fn motion_gate_shell() {
    motion_gate::gate_rows(vec![("sidebar/toggle".into(), Box::new(toggle_sidebar) as Job)], ALLOW);
}
```

Mark deliberate snaps on the element (`El::instant_changes`, `El::motion_intent`, or `El::motion(Spring::NONE)`) or via `Tx::instant()` rather than silencing them globally. When an `AllowRow` is genuinely required, cap it with `.max(n)` and explain why.

Run and inspect motion gate findings with `$RUNE/scripts/motion-audit/gate`:

```sh
RUNE=$(echo ~/.cargo/git/checkouts/rune-*/ef8aafd)

# Run filtered motion-gate cells
"$RUNE/scripts/motion-audit/gate" sidebar -- --manifest-path apps/rune/Cargo.toml motion_gate

# Render a contact strip PNG or dump frame tracks around a failing frame
"$RUNE/scripts/motion-audit/gate" --sheet 'sidebar/toggle|12|sidebar' -- --manifest-path apps/rune/Cargo.toml motion_gate
"$RUNE/scripts/motion-audit/gate" --dump 'sidebar/toggle|sidebar|0|30' -- --manifest-path apps/rune/Cargo.toml motion_gate

# Audit a CLI --trace capture (reports trace-level rules such as step, sibling-jump, stall, dog-leg, idle-frames, invisible-work, latency, and hitch)
python3 "$RUNE/scripts/motion-audit/analyze.py" /tmp/run.jsonl
```

## Accessibility testing (`Runtime::accessibility_json`)

Verify accessibility semantics directly in headless tests:

- Read the serialized accessibility tree with `let tree: rune::rune_json::Value = rt.accessibility_json();`. An element with the role `none` isn't in the tree, but its children are.
- Exercise assistive actions with `rt.accessibility_action("key", rune::rune_a11y::Action::Click, None)`.
- Assert that every interactive and icon-only control exposes a non-empty accessible name (`.label(..)`, `.labelled_by(..)`, or `.help(..)`), expected role, and state (`expanded`, `checked`, disabled).

## Static pitfall audit (`$RUNE/scripts/app-audit`)

Run Rune's static heuristic scanner against `apps/rune` before opening a PR:

```sh
RUNE=$(echo ~/.cargo/git/checkouts/rune-*/ef8aafd)
"$RUNE/scripts/app-audit" apps/rune
```

Pass `--strict` to exit non-zero on findings. It flags `virtualize` over pre-built rows, blocking calls near `view`/`poll`/`init`/handlers, unconditional `wake_after <= 33 ms`, `layout()` read only for size, `static` maps without eviction, `window_layout()`, `on_layout`/`on_drawn_layout`/`on_hover`/`on_hover_change` missing `live_only`, and `scroll_to_instant` paired with `wake_after`. Treat every finding as a place to inspect and fix rather than ignore.
