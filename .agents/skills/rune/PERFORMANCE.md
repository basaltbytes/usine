# Rune Performance and Profiling

Deep diagnostics for GPU cost, paint reuse, memory bounds, list virtualization, and benchmarking on pinned `anomalyco/rune` (`ef8aafd`).

## Runtime diagnostics and environment flags

Use Rune's built-in environment flags during local runs and release profiling:

| Variable | Builds | Behavior |
| --- | --- | --- |
| `RUNE_COMMIT_BUDGET_MS=8` | Debug and release | Prints one stderr line per second when a commit exceeds the budget (ms), breaking down `view`, `layout (text)`, `apply`, the dominant phase, and `CommitWhy` causes. |
| `RUNE_PERF_WARN=1` | Debug only (on by default) | Warns once per site on >8 ms blocked main-thread stalls, `virtualize` over >200 rows (>4x mounted), `poll` returning `true` for 30 unchanged frames, 120 idle frames in 2 s, commits during scroll, `scroll_to_instant` stepped in `wake_after`, and >100 ms first frames. Set `=0` to silence. |
| `RUNE_A11Y_WARN=1` | Debug only (on by default) | Warns once per site when a focusable control has no accessible name (`El::label`, `El::labelled_by`, inner text, or `.help`). Set `=0` to silence. |
| `RUNE_PAINT_KEEP_STRICT=1` | Debug only (off by default) | Panics immediately when `PaintKeep`'s self-check finds a copied or scroll-shifted subtree that diverges from a fresh paint. |

### Launch timing

Read `rune::marks::marks` and `rune::process_age` to separate OS/framework overhead (`loop.*`, `window.*`, `gpu.*`, `renderer.*`) from app-controlled time (`main`, `AppSpec::init`, `AppSpec::fonts`, `AppSpec::setup`, `window.created`, `frame.first.build`). Move app-controlled work past `frame.first.presented` via `App::on_ready`.

## Paint reuse (`PaintKeep` and `PaintKeep::shift`)

`PaintKeep` (`$RUNE/crates/rune-runtime-paint/src/runtime/paint/keep.rs`) copies instances, hit rects, glyphs, and drawn rects for unchanged subtrees. During scrolling, `PaintKeep::shift` (`$RUNE/crates/rune-runtime-paint/src/runtime/paint/shift.rs`) translates clean subtrees by the rigid scroll delta without re-walking descendants.

Common causes that break `PaintKeep::shift` or trigger per-scroll commits:

- **Inherited rounded clips:** An ancestor with `clip_radius` / `clip_corners` (such as a rounded `SplitView` card) disqualifies or complicates scroll-translated reuse over truncated text and `.live_text()` subtrees. Enable `.flat_main(true)` on `SplitView`.
- **Whole-rect window layout reads:** `Cx::window_layout(key)` changes on every scroll frame and forces a full view commit. Read `Cx::layout_size(key)` when you need dimensions, or `Cx::layout_with` / `Cx::window_layout_with` so the view commits only when your derived value changes.
- **Scroll layout callbacks without `live_only`:** `.on_layout` and `.on_drawn_layout` fire every scroll frame inside a scroll container. Use the `_tx` variants and call `tx.live_only()` when updating only `Live` values or bookkeeping.
- **State-backed hover during scroll:** Scrolling moves rows beneath a stationary pointer; storing hover in app state commits the view on every row crossing.

## GPU memory and `.cache()`

- **`.cache()` / `.cache_key(u64)` (`cache_layer.rs`):** Rasterizes a settled subtree once into an offscreen texture and composites that texture while ancestor `live_offset` or `live_scale` moves it. Active springs, transitions, or `Live` bindings inside the subtree force live painting and re-caching churn. Place `.cache()` only on static leaf layers (such as chart backgrounds or gridlines) and mount `canvas_with_live(...)` highlights and `.inert()` tooltips as siblings.
- **Apple Silicon `.backdrop_blur()` overhead:** Any rendered `El::backdrop_blur` flips `CAMetalLayer` to `framebufferOnly = false`, disabling AFBC lossless compression and opening `MTLBlitCommandEncoder`, which pins ~42–135 MiB in AGX blit slabs. Restrict `.backdrop_blur()` strictly to transient overlays (such as popovers or command palettes), or use `El::system_material` for native OS translucency.
- **Bounded caches and rest eviction:** Bound every in-memory cache by both entry count and decoded pixel bytes (not encoded byte size). Trim or evict cold caches in `App::on_rest`; Rune automatically releases spare layouts, images, and GPU targets after 10 s idle (`App::trim_heap_at_rest`). Avoid `static` maps without eviction.

## Virtualization, memoization, and frame pacing

- **Tuning `El::virtual_rows`:**
  - `.virtual_rows_version(rev)` skips per-row key evaluation across the full list when keys did not reorder or change—making commits independent of total row count. Always bump `rev` on filter, sort, or in-place key replacement.
  - `.virtual_rows_append_only()` makes growing tail appends O(appended rows) instead of O(total rows). Combine with a version bump on resets or filters.
  - `.virtual_overscan(overscan, edge)` adjusts mounted viewports beyond the visible area (defaults of `virtual_rows`: `overscan = 0.75`, `edge = 0.35`). Lower values cut per-frame work on fixed-height tables; higher values shift the mounted window less often.
- **Reactive subtrees (`Tracked<T>`, `Derived<T>`, `region`):** Store `Derived<T>` on app state for expensive pure derivations; `region` and `Derived` track `Tracked<T>` reads automatically, including lazy reads inside `virtual_rows` closures. For `rune::memo(id, version, build)`, keep `version` tiny (an ID and counter); never hash whole Markdown strings or large structs per frame.
- **Idle 0% CPU and ambient pacing:**
  - `poll` runs on every awake frame—return `true` only when visible state changed, and stop `tx.wake_after` loops as soon as work settles.
  - Smooth scroll glides belong in `tx.scroll_to_with(..., Spring::...)`, not a `wake_after` loop calling `scroll_to_instant`.
  - Pair decorative `El::cycle` animations with `App::ambient_fps(30.0)` and `App::unfocused_fps(12.0)`. Rune lifts automatically back to 60/120 Hz during active user input.

## Benchmarking with `strobe.json`

Take performance measurements from `--profile perf` (never debug builds). Compare paired, alternating runs by median, keep outliers, and note what headless runs omit (GPU upload and display presentation).

Rune and first-party apps benchmark release binaries with `@hona/strobe` driven via AccessKit element keys (see `$RUNE/perf/strobe.json` and `$RUNE/perf/launch.bench.ts`):

- Build with `CARGO_PROFILE_PERF_DEBUG=line-tables-only` and `CARGO_PROFILE_PERF_STRIP=false` so stack traces resolve to exact Rust source lines.
- Unset ambient overrides (`RUNE_*`, `WGPU_*`, `__COMPAT_LAYER`) and isolate directories with `RUNE_DIRS_ROOT` in `strobe.json` app entries.
- Workflow:
  - `strobe bench <bench.ts> --base <ref> --head .` — paired median comparison.
  - `strobe record --bench <bench.ts>#<case> --head . --target <app>` — capture CPU stacks.
  - `strobe query <rec> hotspots --thread main --sort total` — inspect hotspots by function and `file:line`.
