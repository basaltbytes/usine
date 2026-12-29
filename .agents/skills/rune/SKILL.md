---
name: rune
description: "Write, review, or debug Rust UI code built with the Rune framework (`rune`, `rune-kit`, `rune-mac`, `rune-notify`, `rune-mermaid`) in `apps/rune`. Use when adding or modifying views, state, `Live` bindings, `virtual_rows` lists, `SplitView` shells, themes, headless scene snapshots, `Runtime` or `motion_gate` tests, or when bumping the pinned `anomalyco/rune` revision."
---

# Rune

Engineering rules for Rust GPU UI code built on `anomalyco/rune` (`wgpu` / Metal) and `rune-kit`.

## Version pin and Source-First Rule

This workspace pins `anomalyco/rune` to commit `ef8aafd3d218935f9fcfbe1bb697804f3c95f39a` (short rev `ef8aafd`). Because Rune evolves rapidly on `dev`, never guess API names, builder methods, or defaults from memory.

Locate the pinned Cargo checkout before writing or reviewing Rune code:

```sh
RUNE=$(echo ~/.cargo/git/checkouts/rune-*/ef8aafd)
```

Verify signatures and behavior directly in the pinned checkout:

- **Core APIs and re-exports:** `$RUNE/crates/rune/src/lib.rs`, `$RUNE/crates/rune-el/src/`, `$RUNE/crates/rune-core/src/`, and the index `$RUNE/docs/api-index.md`
- **Components and shell:** `$RUNE/crates/rune-kit-core/src/`, `$RUNE/crates/rune-kit/README.md`, and the index `$RUNE/docs/kit-api-index.md`
- **Architecture and performance idioms:** `$RUNE/crates/rune/README.md`, `$RUNE/ARCHITECTURE.md`, `$RUNE/site/src/FastApps.tsx`
- **Audit and tooling scripts:** `$RUNE/scripts/`

If this skill and the pinned checkout disagree, the pinned checkout wins. Update this skill in the same PR when bumping the Rune revision.

## Startup and lifecycle

- **Prewarm the GPU first:** Call `rune::prewarm_gpu()` at the start of `main()` before CLI or config parsing on GUI launches so Metal device and `.metallib` setup overlap with startup.
- **Defer non-visual work:** Start network connections, background runtimes, indexing, tray items, and notification handlers/posting (`rune_notify::on_click`, `available`, `post`) in `App::on_ready` (after Frame 1), keeping `AppSpec::init` fast and synchronous. Register app identity (`rune_notify::register`) early in `main()` before `App::run` so Windows taskbar/`AppUserModelID` and Linux desktop identity are set before window creation.
- **Snap initial data:** Call `tx.instant()` on initial state loads during startup so the first second settles still without launch animations or extra drawables.
- **Keep the UI thread non-blocking:** Never run file I/O, sockets, HTTP, database queries, or subprocesses inside `view`, `poll`, `init`, or event handlers. Move background work to `rune::Latest<T>`, `rune::task`, or a background worker waking via `AppHandle` / `Waker`.
- **Restore macOS window frames:** Read the initial window size with `rune_mac::saved_size(name)` and persist moves/resizes with `rune_mac::remember_frame(name)` (both are no-ops off macOS).
- **Use Rune clocks and env:** Call `rune::time::now()`, `rune::time::system_now()`, and `rune::env::var()` instead of `std::time::*` and `std::env::var` to keep headless virtual clocks and `wasm32` deterministic.

## Zero-rebuild rendering and interaction

- **Drive high-frequency changes with `Live` + `Tx::live_only()`:** Bind scrubbers, hover overlays, chart readouts, canvas pan/zoom, and timers through `Live<T>`, `LiveText`, `LiveShape`, `LiveRev` (`canvas_with_live`), and `Tween`. Call `tx.live_only()` in pointer and gesture handlers that mutate only `Live` handles so Rune skips `view()` rebuilds and Taffy relayout.
- **Keep pointer hover cells out of `view()`:** When a custom `canvas_with_live` needs pointer-hit bookkeeping (such as a hovered chart index), store it in an `Rc<Cell<Option<...>>>` read strictly by pointer handlers and `canvas_with_live` draw closures—never inside `view()`—so `Tx::live_only()` never leaves stale view output.
- **Style element hover declaratively:** Use `.hover(...)`, `.hover_group()`, and `.group_opacity` / `.group_fill` / `.group_border` / `.group_color(...)` instead of storing hover indices in app state. Set `.hover_motion_within(Anim::INSTANT, Anim::INSTANT)` on the window root (or the body passed to `rune_kit::root`) for crisp desktop hover.
- **Restrict `.cache()` to static leaves:** Apply `.cache()` only to static, settled subtrees. Mount `canvas_with_live(...)` overlays and `.inert()` tooltips as siblings rather than children of `.cache()`, because wrapping a `Live` node defeats offscreen texture reuse.
- **Keep `SplitView` main panes flat:** Set `.flat_main(true)` on `rune_kit::shell::SplitView` so the main pane omits its rounded clip mask and preserves `PaintKeep::shift` scroll-translated reuse across truncated text and `.live_text()` subtrees.
- **Avoid persistent `.backdrop_blur()` on Apple Silicon:** Reserve `.backdrop_blur()` strictly for transient overlays. Any persistent rendered backdrop blur forces `CAMetalLayer` to `framebufferOnly = false` (disabling AFBC) and pins ~42–135 MiB in AGX blit slabs.

## Lists, streaming, and first-party crates

- **Virtualize long lists lazily:** Use `El::virtual_rows` (instead of `.virtualize()` over pre-built elements) so only mounted rows build. Pair it with `.virtual_rows_version(rev)` to skip full-list rekeying when row keys stay unchanged, and add `.virtual_rows_append_only()` for append-only streams. Wrap row content in `rune::memo(id, rev, || ...)` keyed by stable ID plus a small edit counter (never by full text content), and capture stable item IDs—never indices—in row handlers.
- **Anchor scrolling feeds:** Chain `.scroll_anchor()` on bottom-pinned (`ScrollSpec { stick_bottom: true }`) or prepending scroll viewports so reading position stays stable when content above changes.
- **Use `.scroll_xy()` for two-axis viewports:** Call `.scroll_xy()` (or `.scroll(spec).scroll_xy()` to keep `stick_bottom`) when a viewport scrolls both horizontally and vertically. Calling `.scroll(spec).scroll_x()` overwrites `ScrollAxes` to `X` and drops vertical scrolling.
- **Use first-party crates before writing custom widgets:**
  - `rune_kit::diff::DiffView` — virtualized unified and split diffs with word highlights, syntax highlighting, and annotations.
  - `rune_kit::ToastStack` (with `Toast` / `ToastRegion`) — stacked toasts with auto-dismiss timers and hover pause.
  - `rune-kit` feature `"mermaid"` (`rune-mermaid`) — native rendering for all 17 Mermaid diagram types and streaming diagrams inside `Markdown`.
  - `rune-notify` — native OS notifications: call `rune_notify::register` early in `main()` before `App::run` for Windows/Linux app identity, and defer `rune_notify::on_click`, `available`, and posting to `App::on_ready` after Frame 1.

## Color, layout, and invariants

- **Tint colors with `.alpha(t)`:** Use `.alpha(t)` so Rune composites tints in its default sRGB blending mode. Avoid `Color::mix(other, t)` for UI tints; it interpolates in linear light and washes out dark-theme midtones.
- **Sanitize dynamic keys:** Pass dynamic IDs through `sanitize_key_segment` (`crate::ui::markdown::sanitize_key_segment`) before embedding them in `.key(...)` whenever `Tx::scroll_into_view_in` targets them, because Rune splits key paths on `'/'`.
- **Bound grown scroll containers:** `.grow(1.0)` sets `flex-basis: 0`. Give an ancestor a bounded height (`.h(..)` or `.h_full()`) and set `.min_h(0.0)` on every intermediate flex column above `.scroll(...)` so the viewport does not collapse to 0 pt or expand unbounded.
- **Code quality and file caps:** Enforce `#![forbid(unsafe_code)]`, zero non-test `.unwrap()` / `.expect()`, and keep Rust source files under 800 non-test lines (1,500-line hard cap). Model multi-phase flows with `rune::machine` enums rather than boolean clusters.
- **Pin hygiene:** Keep every `anomalyco/rune` dependency at the exact same git URL and `rev`. Rune needs no `[patch.crates-io]` entries.
- **Press handlers:** `on_press` and `on_background_press` take `Fn(&mut S)` or `Fn(&mut S, &mut Tx)`. Annotate both parameters of a closure: `|s: &mut AppState, tx: &mut Tx|`. A closure with `&mut Tx` alone compiles with `Tx` as the state, and panics when it runs.

## References

- [`PERFORMANCE.md`](PERFORMANCE.md) — Read when profiling slow frames, memory growth, or GPU cost; diagnosing `PaintKeep`, `.cache()`, `backdrop_blur`, or `virtual_rows` regressions; using `RUNE_COMMIT_BUDGET_MS` or `RUNE_A11Y_WARN`; or running `strobe.json` benchmarks.
- [`TESTING.md`](TESTING.md) — Read when writing headless `Runtime` or `Tx` unit tests, capturing `--snap` / `--tree` fixtures, asserting `set_paint_keep_strict` / `live_only_warnings` / `accessibility_json`, running `rune::motion_gate`, or auditing code with `$RUNE/scripts/app-audit`.
