# Rune Apps: First-Party Ecosystem, Best Practices, and Agent Skills

Primary-source research compiled from the local pinned `anomalyco/rune` checkout (`950ac58a`), direct GitHub reads of first-party `anomalyco/*` repositories, and verified community skill repositories.

## 1. First-Party Apps Built with Rune

`anomalyco/hex` is only one of several production Rune apps published under [`anomalyco`](https://github.com/anomalyco). Every one of them pins a commit on `anomalyco/rune`'s `dev` branch and mirrors Rune's `[patch.crates-io]` table:

| Repository | Purpose | Key Patterns & Docs to Study |
| --- | --- | --- |
| [`anomalyco/opencode-rune`](https://github.com/anomalyco/opencode-rune) | Native desktop and web client for OpenCode (sister architecture to `usine-rune`) | 4-tier workspace (Psychoscript plugins -> isolated `features/*` crates with `&mut dyn Host` -> embeddable `crates/*` -> thin desktop/web hosts), `AGENTS.md`, `ARCHITECTURE.md`, `docs/memory-and-performance.md`, `docs/fast-builds.md`, `docs/diagnostic-capture.md`, `scripts/guardrails.sh`, `skills/rune-ui/SKILL.md` |
| [`anomalyco/hex`](https://github.com/anomalyco/hex) | Cross-platform native voice dictation and screen annotation app | `AGENTS.md`, `docs/design-system.md`, `docs/perf.md`, `docs/releasing.md`, `strobe.json` AccessKit benchmarks, Linux lavapipe visual goldens, custom WGSL HUD (`src/rune_hud.wgsl`), `platform::Capabilities` parity tests |
| [`anomalyco/anomaly-rune-ui`](https://github.com/anomalyco/anomaly-rune-ui) | Shared Anomaly UI layer unifying Hex, Spaceman, and Deadbolt (`anomaly-showcase`) | `Paint` theme handle, `Utility`/`Vault`/`Workspace` density profiles, `SurfaceLevel` top-lit elevation, `ConfirmButton` (4 s in-place arm/confirm), `Segmented` stretching pill, tiered fuzzy `CommandPalette`, `ShellStyle` (`Panel` / `Hairline` / `Island`), WCAG + color-blindness contrast tests |
| [`anomalyco/graft`](https://github.com/anomalyco/graft) | GitHub Desktop rebuilt 1:1 in Rust with Rune | ~31 MB stripped binary vs ~677 MB Electron, ~6–11 ms first frame, ~0.58 ms median frame CPU, virtualized unified/split diffs, `--scene ... --settle --snap` workflow |
| [`anomalyco/hokum`](https://github.com/anomalyco/hokum) | Wayland notification daemon drawn with Rune | Layer-shell overlays, Nix packaging, minimal footprint |
| [`anomalyco/clip`](https://github.com/anomalyco/clip) | macOS screen recorder, trimmer, and cropper | Native macOS media + GPU canvas overlays |
| [`anomalyco/strobe`](https://github.com/anomalyco/strobe) | Agent-native performance profiler and benchmark referee (CLI + MCP) | Drives release Rune binaries via AccessKit element keys (`strobe.json` in `hex`, `opencode-rune`, and `rune`) |

## 2. Agent Skills for Rune

### Official `anomalyco` Skills

`anomalyco/rune` itself does **not** ship a `skills/` directory or a `SKILL.md` file. Instead, Anomaly Co treats the repo's own Markdown docs and reference examples as the primary agent context:

- `anomalyco/rune`: `AGENTS.md`, `ARCHITECTURE.md`, `docs/memory.md`, `docs/rust-best-practices.md`, `crates/rune/README.md`, `crates/rune-kit/README.md`, `site/src/FastApps.tsx`, and `examples/`.
- `anomalyco/opencode-rune`: publishes [`skills/rune-ui/SKILL.md`](https://github.com/anomalyco/opencode-rune/blob/dev/skills/rune-ui/SKILL.md) (`npx skills add anomalyco/opencode-rune --skill rune-ui`). Note that this skill teaches agents how to emit generative ```` ```ui ```` outline blocks rendered inside OpenCode chat replies—it is **not** a skill for writing Rust/Rune application code.
- `anomalyco/hex`: publishes `skills/hex-annotate` and `skills/hex-personal-commands` (user-facing Hex feature skills, not Rune framework skills).

### Verified Community Rune App-Building Skills

Two active community repositories provide dedicated agent skills for building `anomalyco/rune` applications:

1. **[`lassejlv/skills` — `build-rune-apps`](https://github.com/lassejlv/skills/tree/main/skills/build-rune-apps)**
   - Install: `npx skills add lassejlv/skills --skill build-rune-apps`
   - Structure: `SKILL.md` backed by 12 topic references (`app-model.md`, `project-setup.md`, `layout-style.md`, `kit.md`, `motion.md`, `input-windows.md`, `performance.md`, `headless-validation.md`, `platform-delivery.md`, `examples-map.md`, `paper-to-rune.md`, `sources.md`) plus `scripts/`, `tests/`, and `references/upstream/`.
2. **[`involvex/create-rune-app`](https://github.com/involvex/create-rune-app/tree/main/skills)**
   - Install: `npx skills add involvex/create-rune-app`
   - Structure: 5 modular skills (`rune-ui`, `rune-kit`, `rune-cli`, `rune-android`, and `anomaly-rune-ui`) plus a Rust scaffolding CLI.

Because `anomalyco/rune` evolves quickly on `dev`, community skills can lag behind a pinned `rev`. Pairing a concise project-local skill (or `AGENTS.md` rules) with direct lookups against your pinned Rune checkout (`crates/rune/README.md`, `crates/rune/src/`, `site/src/FastApps.tsx`) prevents API drift.

## 3. Core Best Practices Across `rune`, `opencode-rune`, `hex`, and `anomaly-rune-ui`

### Startup, Threading, and Memory Hygiene

- **Call `rune::prewarm_gpu()` first in `main()`** (`rune/crates/rune/README.md`, `site/src/pages.tsx`): overlaps Metal device/metallib shader pipeline setup with CLI parsing and config loading (cuts cold macOS launch roughly in half).
- **Defer non-visual work to `App::on_ready` and land first-second data with `tx.instant()`** (`rune/AGENTS.md`, `site/src/pages.tsx`): keeps Frame 0 synchronous and prevents startup layout animations and extra macOS drawables.
- **Zero file I/O or blocking work on the UI thread** (`rune/AGENTS.md`, `hex/AGENTS.md`, `FastApps.tsx`): offload work to `rune::Latest<T>`, background threads publishing immutable `Arc<Snapshot>`s, or async runtimes waking via `AppHandle` / `Waker`. Debug builds warn when `init`, `poll`, or handlers stall >8 ms.
- **Keep `poll` honest and idle at 0 CPU** (`FastApps.tsx`): return `true` only when visible state changes; stop `wake_after` timers when work settles; gate background polls on narrow structural stamps (`opencode-rune/docs/memory-and-performance.md`).
- **Avoid persistent `.backdrop_blur()` on Apple Silicon** (`opencode-rune/docs/memory-and-performance.md`): any rendered `backdrop_blur` flips `CAMetalLayer` to `framebufferOnly = false` (disabling AFBC lossless compression) and opens `MTLBlitCommandEncoder`, pinning ~42–135 MiB in AGX blit slabs. Restrict blur strictly to transient overlays.
- **Bound every cache and pack hot structs** (`rune/docs/memory.md`, `opencode-rune/docs/memory-and-performance.md`): enforce entry/byte caps with active + rest eviction (`App::on_rest`), box cold struct/enum variants (`Option<Box<*Cold>>`), and lock 64-bit `size_of` invariants on hot row/part types.
- **Use `rune::time` and `rune::env`** (`rune/clippy.toml`): prefer `rune::time::now()`, `rune::time::system_now()`, and `rune::env::var()` over `std::*` for deterministic headless clocks and `wasm32` compatibility.

### Zero-Rebuild Rendering and Smooth Interaction

- **Drive high-frequency UI updates through `Live` primitives + `Tx::live_only()`** (`rune/crates/rune-core/src/live.rs`, `FastApps.tsx`): use `Live<T>`, `LiveText`, `LiveShape`, `LiveRev` (`canvas_with_live`), and `Tween` for scrubbers, hover overlays, drag ghosts, and timers so pointer moves trigger zero `view()` rebuilds and zero Taffy relayouts.
- **Never store row hover in app state** (`FastApps.tsx`, `scripts/app-audit`, `hex/docs/design-system.md`): use `.hover(...)`, `.hover_group()`, `.group_opacity/fill/border/color(...)`, and set `.hover_motion_within(Anim::INSTANT, Anim::INSTANT)` at the window root for snappy desktop hover.
- **Layer `.cache()` strictly on static leaves** (`rune/src/runtime/paint/cache_layer.rs`): never wrap a `Live` overlay inside `.cache()`; mount `canvas_with(...).cache()` and `canvas_with_live(...)` + `.inert()` tooltips as siblings.
- **Virtualize long lists and anchor streaming feeds** (`FastApps.tsx`, `perf/streaming-commit.md`): use `El::virtual_rows` (+ `.virtual_rows_version(...)` or `.virtual_rows_append_only()`) with per-row `memo(id, rev, ...)` or `Tracked<T>` / `Derived<T>` + `region`, and chain `.scroll_anchor()` on bottom-pinned transcripts and chat threads.
- **Keep `SplitView` / scroll containers free of inherited rounded masks over truncated text** (`rune/src/runtime/paint/shift.rs`): `.flat_main(true)` preserves `PaintKeep::shift` across `.truncate()` / `.live_text()` subtrees and avoids per-label offscreen GPU render targets.
- **Use `El::cycle` + `App::ambient_fps(30.0)` / `unfocused_fps(12.0)`** (`rune/src/app/pacing.rs`, `opencode-rune/AGENTS.md`): cap ambient decorative animations at 30 fps while Rune automatically lifts to full 60/120 Hz during active user input.

### Architecture, Design System, and Compile-Time Discipline

- **File and state hygiene** (`rune/AGENTS.md`, `hex/AGENTS.md`, `opencode-rune/AGENTS.md`, `anomaly-rune-ui/README.md`): keep Rust source files under 800 non-test lines (1,500 hard cap; 600 in shared UI libraries), enforce `#![forbid(unsafe_code)]` and zero non-test `.unwrap()`/`.expect()`, model multi-phase flows with `rune::machine` enums, and keep feature boundaries non-generic (`&mut dyn Host`) so UI edits don't re-monomorphize downstream crates (`opencode-rune/docs/fast-builds.md`).
- **One theme handle (`Paint` / `Kit`) and strict UI restraint** (`hex/docs/design-system.md`, `anomaly-rune-ui/README.md`): no raw color literals outside the theme module, at most one accent `Primary` button per screen, sentence-case UI copy, two-step in-place `ConfirmButton` for everyday destructive actions, `Cx::keyboard_focus_only` so clicks don't flash focus rings while `Tab` always shows them, and AccessKit names on every interactive control.
- **Fast local dev builds** (`opencode-rune/docs/fast-builds.md`, `rune/Cargo.toml`): compile dependencies at `opt-level = 2` (`debug = false`) in `[profile.dev.package."*"]` (avoiding `opt-level = 1` on AArch64 with `rustc 1.99.1`), optionally bumping frame-hot crates (`rune`, `rune-paint`, `rune-text`, `rune-image`, `parley_engine`) to `opt-level = 3`, and use `rune-cli` (`rune dev` + `rune/hot`) for sub-second UI hot-patching.
- **Pin hygiene** (`rune/crates/rune/README.md`, `hex/AGENTS.md`): keep every `anomalyco/rune` crate and all 9 `[patch.crates-io]` entries on one exact `dev` rev; bump pins in dedicated PRs and report framework bugs upstream.

### Verification, Profiling, and Diagnostics Workflow

- **Headless visual and tree inspection**: render named fixture scenes via `--list-scenes`, `--snap out.png --scene NAME --size WxH --scale 2 --settle`, and `--tree tree.json` (which dumps layout rects and the full AccessKit tree).
- **Automated runtime invariants**:
  - `scripts/app-audit` (from `anomalyco/rune`) to catch state-backed hover, blocking I/O, and slow view patterns.
  - `rt.set_paint_keep_strict(true)` + `rt.live_only_warnings().is_empty()` + `rune::memo::region_warnings().is_empty()` in headless `Runtime` tests.
  - `rune::motion_gate` + `--trace run.jsonl` (`scripts/motion-audit`) to catch pop-ins, cut-exits, jumps, and `scroll-commit` regressions.
  - `RUNE_COMMIT_BUDGET_MS=8` (works in release builds) and `RUNE_A11Y_WARN=1` during local development.
- **Live agent inspection and production diagnostics** (`opencode-rune/docs/diagnostic-capture.md`):
  - `--inspect-socket` v2 + `rune inspect mcp` for live semantic inspection (`tree.diff`, revision-fenced `action`, `snap`, `capture.save`).
  - `.runecap` v1 (`PrivacyPolicy::Strict`) diagnostic captures inspectable offline via `rune capture inspect` / `rune capture diff`.
  - `@hona/strobe` (`strobe.json`) for paired, isolated release-binary benchmarks driven via AccessKit element keys.

## 4. Highest-Leverage Opportunities for `apps/rune` (`usine-rune`)

Auditing `apps/rune` directly against `anomalyco/rune`'s `scripts/app-audit` and first-party patterns surfaced concrete upgrades we can adopt when desired:

1. **Quick wins (low effort, immediate payoff):**
   - Call `rune::prewarm_gpu()` at the start of `main()` (when launching the GUI) and pass `tx.instant()` on the first `OverviewLoaded` / `DeskLoaded` transition so startup stays still.
   - Add `.scroll_anchor()` to bottom-pinned scroll viewports (`src/ui/conversations/thread.rs`, `src/ui/run_detail.rs`, `src/ui/run_drawer.rs`).
   - Replace the 3 remaining `scripts/app-audit` state-backed hover sites (`src/ui/loops/nodes.rs:182,430` and `src/ui/task_detail/walkthrough/diagram.rs:458`) with `El::hover` / `hover_group` or `LiveRev` overlays.
   - Re-evaluate `.font_smoothing(FontSmoothing::Off)` in `src/main.rs:217` against Rune's CoreGraphics-matched default `FontSmoothing::On`.
   - Swap `std::time::{Instant, SystemTime}::now` in `src/ui/settings/editor.rs` and `src/ui/overview.rs` to `rune::time`.
2. **First-party crates & `rune-kit` components to replace custom code:**
   - Enable `rune-kit` feature `"mermaid"` (`rune-mermaid`) for all 17 Mermaid diagram types + streaming diagrams inside Markdown and Walkthroughs.
   - Evaluate `rune_kit::diff::DiffView` (virtualized to 50k lines, unified + split, word diffs, syntax highlighting, inline annotations) and `rune_kit::ToastStack` (timer auto-dismiss + hover pause).
   - Add `rune-notify` for native OS notifications when runs fail or need approval while unfocused, and `rune-mac` for window frame restoration and `.app` bundling (`scripts/mac-app`).
3. **Long-list scaling & maintainability:**
   - Adopt `El::virtual_rows` + per-row `memo` / `Tracked<T>` + `region` for long run transcripts, conversation threads, tasks tables, and boot logs.
   - Enable `rt.set_paint_keep_strict(true)` across all 29 scene tests and add `rune::motion_gate` coverage for drawers, sidebar toggle, and board drag.
   - Split oversized files (`state.rs`, `settings/workers.rs`, `settings/instance.rs`, `run_parts.rs`, `settings/editor.rs`, `statistics/charts.rs`) toward Anomaly Co's 800-line target.
