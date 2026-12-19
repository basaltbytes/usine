//! Shared Catppuccin Mocha UI primitives and reusable view helpers.

mod gate;
mod labels;
mod link_routing;
mod table;
pub(crate) use table::{Column, DataTable, data_table};

pub use gate::{gate_card, gate_screen};
pub use labels::{
    described_label_chip, github_label_chip, github_label_chip_with_max_w, project_label_chip,
};

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

pub(crate) use link_routing::{is_http_or_https_url, is_root_relative_link};
pub use link_routing::{open_external_url, open_markdown_link, resolve_in_app_route};

use rune::{
    Area, Color, Cursor, Cycle, El, FillRule, Icon, InlineAlign, InlineBox, MotionIntent, Path,
    ScrollSpec, Shadow, Shape, ShapeGradient, Tx, canvas, col, el, icon, row, text,
};
use rune_kit::toast_stack::VISIBLE as MAX_VISIBLE_TOASTS;
use rune_kit::{ScrollBar, Skeleton, Toast, ToastRegion};
use usine_rune_core::api::types::{BrandMark, MarkDrawing, MarkFill};
use usine_rune_core::flow::parse_hex_rgb;

use crate::state::AppState;
use crate::theme::{UsineTheme, icons, rgb, tone_border};

/// Exact 7-tile coordinates on a 64×64 grid matching `apps/web/src/components/usine-mark.tsx`.
const USINE_MARK_TILES: [(f32, f32); 7] = [
    (4.0, 4.0),
    (4.0, 24.0),
    (4.0, 44.0),
    (24.0, 44.0),
    (44.0, 44.0),
    (44.0, 24.0),
    (44.0, 4.0),
];

/// Opacity keyframes for each running mark tile (`0..10%` bright, `10..30%` fade, `30..100%` dim).
const USINE_MARK_RUNNING_STOPS: &[(f32, f32)] = &[(0.0, 1.0), (0.1, 1.0), (0.3, 0.2), (1.0, 0.2)];

/// Renders the authentic static 7-tile Usine mark at `size` logical points.
pub fn usine_mark_el(size: f32) -> El {
    icon(&icons::USINE_MARK, size).a11y_hidden()
}

/// Renders the framed Usine mark container with optical padding matching the application icon
/// (`mark_size = size * 0.72` so the inner 7-tile grid fills ~63% of the squircle).
pub fn usine_mark_badge(size: f32, running: bool, theme: &UsineTheme) -> El {
    let mark_size = (size * 0.72).round();
    let radius = (size * 0.25).round();
    row()
        .size(size, size)
        .radius(radius)
        .center()
        .shrink_by(0.0)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_strong)
        .child(if running {
            usine_mark_running_el(mark_size, theme)
        } else {
            usine_mark_el(mark_size)
        })
}

/// Renders the animated 7-tile running Usine mark on a `64×64` coordinate space scaled to `size`
/// logical points, driven natively by Rune's renderer-owned [`Cycle`].
pub fn usine_mark_running_el(size: f32, theme: &UsineTheme) -> El {
    let scale = size / 64.0;
    let tile_size = 16.0 * scale;
    let tile_rx = 4.0 * scale;
    let dot_size = 12.0 * scale;
    let dot_offset = 26.0 * scale;

    let mut mark = el().size(size, size).shrink_by(0.0).a11y_hidden();
    for (i, (x, y)) in USINE_MARK_TILES.iter().enumerate() {
        // `Cycle::phase` is normalized in `0..1` (`frac(t / period - phase)`), so a 130ms step
        // over a 1.3s period is `0.13 / 1.3 = 0.1` per tile.
        let tile = el()
            .key(format!("usine-tile-{i}"))
            .absolute(x * scale, y * scale)
            .size(tile_size, tile_size)
            .radius(tile_rx)
            .fill(theme.colors.run_active)
            .a11y_hidden()
            .motion_intent(MotionIntent::PULSE)
            .cycle(Cycle {
                period: 1.3,
                phase: (i as f32) * 0.1,
                stops: USINE_MARK_RUNNING_STOPS,
                still: 0.9,
                fps: 30.0,
            });
        mark = mark.child(tile);
    }

    mark.child(
        el().key("usine-center-dot")
            .absolute(dot_offset, dot_offset)
            .size(dot_size, dot_size)
            .radius(dot_size * 0.5)
            .fill(theme.colors.mauve)
            .a11y_hidden(),
    )
}

/// Renders subtle `Skeleton` shimmer lines alongside a clean loading header.
pub fn loading_skeleton_panel(title: &str, subtitle: &str, lines: usize, theme: &UsineTheme) -> El {
    let shimmer_color = theme.colors.surface0.alpha(0.70);
    col()
        .w_full()
        .padding(18.0)
        .gap(14.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(
            row()
                .gap(10.0)
                .center_y()
                .child(usine_mark_running_el(16.0, theme))
                .child(
                    col()
                        .gap(2.0)
                        .child(
                            text(title.to_owned())
                                .font(theme.kit.ty.ui_medium)
                                .color(theme.colors.text),
                        )
                        .child(
                            text(subtitle.to_owned())
                                .font(theme.kit.ty.small)
                                .color(theme.colors.subtext0),
                        ),
                ),
        )
        .child(
            col()
                .w_full()
                .gap(10.0)
                .child(
                    Skeleton::new()
                        .width(220.0)
                        .height(14.0)
                        .color(shimmer_color)
                        .build(&theme.kit)
                        .key("loading-skeleton-heading"),
                )
                .child(
                    Skeleton::new()
                        .lines(lines.max(2))
                        .height(11.0)
                        .color(shimmer_color)
                        .build(&theme.kit)
                        .key("loading-skeleton-lines"),
                ),
        )
}

const BRAND_MARK_CACHE_LIMIT: usize = 256;

static BRAND_MARK_CACHE: OnceLock<Mutex<HashMap<u64, Arc<Shape>>>> = OnceLock::new();

#[inline]
fn fnv1a_update(mut hash: u64, bytes: &[u8]) -> u64 {
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    hash
}

#[inline]
fn fnv1a_f32(hash: u64, val: f32) -> u64 {
    let bits = if val == 0.0 {
        0.0_f32.to_bits()
    } else {
        val.to_bits()
    };
    fnv1a_update(hash, &bits.to_le_bytes())
}

#[inline]
fn fnv1a_str(hash: u64, s: &str) -> u64 {
    let hash = fnv1a_update(hash, &(s.len() as u64).to_le_bytes());
    fnv1a_update(hash, s.as_bytes())
}

fn mark_drawing_hash(drawing: &MarkDrawing) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for v in drawing.view_box {
        h = fnv1a_f32(h, v);
    }
    h = fnv1a_update(h, &(drawing.paths.len() as u64).to_le_bytes());
    for path in &drawing.paths {
        h = fnv1a_str(h, &path.d);
        h = fnv1a_str(h, &path.fill_rule);
        h = fnv1a_f32(h, path.opacity.clamp(0.0, 1.0));
        match &path.fill {
            MarkFill::Color(hex) => {
                h = fnv1a_update(h, &[1]);
                h = fnv1a_str(h, hex);
            }
            MarkFill::LinearGradient(g) => {
                h = fnv1a_update(h, &[2]);
                for coord in [g.x1, g.y1, g.x2, g.y2] {
                    h = fnv1a_f32(h, coord);
                }
                h = fnv1a_update(h, &(g.stops.len() as u64).to_le_bytes());
                for st in &g.stops {
                    h = fnv1a_f32(h, st.offset);
                    h = fnv1a_str(h, &st.color);
                }
            }
        }
    }
    h
}

fn build_brand_mark_shape(drawing: &MarkDrawing) -> Shape {
    let vx = drawing.view_box[0];
    let vy = drawing.view_box[1];
    let vw = drawing.view_box[2].max(1.0);
    let vh = drawing.view_box[3].max(1.0);
    // Keep Shape's view_box anchored at (0, 0) covering (vx + vw, vy + vh) and shift the canvas
    // inside a clipped 14×14 viewport so non-zero SVG viewBox origins never clip or distort paths.
    let mut shape =
        Shape::with_capacity(drawing.paths.len()).view_box((vx + vw).max(1.0), (vy + vh).max(1.0));

    for path in &drawing.paths {
        let rule = if path.fill_rule == "evenodd" {
            FillRule::EvenOdd
        } else {
            FillRule::NonZero
        };
        let alpha = path.opacity.clamp(0.0, 1.0);
        let parsed = Path::from_svg(&path.d);
        let area = Area::new(&parsed, rule);
        if area.is_empty() {
            continue;
        }
        match &path.fill {
            MarkFill::Color(hex) => {
                if let Some((r, g, b)) = parse_hex_rgb(hex) {
                    shape = shape.fill_area(&area, rgb(r, g, b).alpha(alpha));
                }
            }
            MarkFill::LinearGradient(g) => {
                let stops: Vec<(f32, Color)> = g
                    .stops
                    .iter()
                    .filter_map(|st| {
                        parse_hex_rgb(&st.color)
                            .map(|(r, gg, b)| (st.offset, rgb(r, gg, b).alpha(alpha)))
                    })
                    .collect();
                if !stops.is_empty() {
                    let grad = ShapeGradient::linear([g.x1, g.y1], [g.x2, g.y2], stops);
                    shape = shape.fill_area_gradient(&area, grad);
                }
            }
        }
    }
    shape
}

/// Returns a process-wide cached [`Shape`] whose SVG paths are pre-triangulated once into
/// `Arc`-backed [`Area`]s so repeated mounts and scroll frames perform zero triangulation.
pub(crate) fn cached_brand_mark_shape(drawing: &MarkDrawing) -> Arc<Shape> {
    let key = mark_drawing_hash(drawing);
    let cache = BRAND_MARK_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    {
        let guard = cache.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(cached) = guard.get(&key) {
            return Arc::clone(cached);
        }
    }
    let built = Arc::new(build_brand_mark_shape(drawing));
    let mut guard = cache.lock().unwrap_or_else(PoisonError::into_inner);
    if guard.len() >= BRAND_MARK_CACHE_LIMIT {
        guard.clear();
    }
    Arc::clone(guard.entry(key).or_insert_with(|| Arc::clone(&built)))
}

/// Renders a server-supplied [`BrandMark`] vector drawing natively on the GPU in its dark-theme
/// colors (or on a `#eff1f5` Catppuccin Latte tile when `dark == "light-on-tile"`).
pub fn brand_mark_el(mark: &BrandMark) -> El {
    let (drawing, on_tile) = mark.dark_drawing();
    let vx = drawing.view_box[0];
    let vy = drawing.view_box[1];
    let vw = drawing.view_box[2].max(1.0);
    let vh = drawing.view_box[3].max(1.0);
    let shape = cached_brand_mark_shape(drawing);

    let box_size = 14.0_f32;
    let glyph = if vx.abs() > 1e-3 || vy.abs() > 1e-3 {
        let sx = box_size / vw;
        let sy = box_size / vh;
        let full_w = ((vx + vw) * sx).max(box_size);
        let full_h = ((vy + vh) * sy).max(box_size);
        el().size(box_size, box_size)
            .clip_soft(0.0)
            .child(
                canvas((*shape).clone())
                    .absolute(-vx * sx, -vy * sy)
                    .size(full_w, full_h)
                    .a11y_hidden(),
            )
            .a11y_hidden()
    } else {
        canvas((*shape).clone())
            .size(box_size, box_size)
            .a11y_hidden()
    };
    if on_tile {
        row()
            .size(16.0, 16.0)
            .center()
            .radius(3.0)
            .fill(rgb(0xef, 0xf1, 0xf5))
            .child(glyph)
            .cache()
            .a11y_hidden()
    } else {
        row()
            .size(15.0, 16.0)
            .center()
            .child(glyph)
            .cache()
            .a11y_hidden()
    }
}

/// Applies the dual-layer `--shadow-raised` elevation token matching `apps/web/src/index.css`.
pub fn with_raised_shadow(el: El) -> El {
    el.box_shadow(Shadow {
        x: 0.0,
        y: 8.0,
        blur: 24.0,
        spread: -6.0,
        color: Color::BLACK.alpha(0.50),
        inset: false,
    })
    .box_shadow(Shadow {
        x: 0.0,
        y: 2.0,
        blur: 6.0,
        spread: -2.0,
        color: Color::BLACK.alpha(0.35),
        inset: false,
    })
}

/// Renders a GitHub repository mark (`owner/repo`): a rounded `4px` avatar image when `pixels` is
/// supplied, or a crisp rounded monogram tile matching `apps/web/src/components/repository-mark.tsx`.
pub fn repository_mark_with_pixels(
    repository: &str,
    size: f32,
    pixels: Option<&rune::Pixels>,
    theme: &UsineTheme,
) -> El {
    if let Some(px) = pixels {
        return el()
            .size(size, size)
            .shrink_by(0.0)
            .radius(4.0)
            .pixels_fit(px, rune::SurfaceFit::Fill)
            .border(1.0, theme.colors.border_subtle)
            .a11y_hidden();
    }

    let repo_name = repository
        .rsplit_once('/')
        .map(|(_, r)| r)
        .unwrap_or(repository);
    let initial = repo_name
        .chars()
        .find(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase().to_string())
        .unwrap_or_else(|| "R".to_owned());
    let font_size = (size * 0.56).clamp(9.0, 13.0);
    row()
        .size(size, size)
        .shrink_by(0.0)
        .center()
        .radius(4.0)
        .fill(theme.colors.surface1)
        .border(1.0, theme.colors.border_subtle)
        .a11y_hidden()
        .child(
            text(initial)
                .font(rune::TextStyle::new(font_size, 600.0).lh(size))
                .color(theme.colors.text),
        )
}

/// Renders a crisp rounded monogram tile representing a GitHub repository (`owner/repo`).
pub fn repository_mark_el(repository: &str, size: f32, theme: &UsineTheme) -> El {
    repository_mark_with_pixels(repository, size, None, theme)
}

/// Returns the state-specific GitHub issue/PR icon matching `apps/web/src/components/item/mark.tsx`.
pub fn item_state_icon(kind: &str, state: &str) -> &'static Icon {
    match (kind, state) {
        (_, "issue-closed") => &icons::ISSUE_CLOSED,
        (_, "pr-merged") => &icons::PR_MERGED,
        (_, "pr-closed") => &icons::PR_CLOSED,
        ("pr" | "pull_request", _) | (_, "pr-open") => &icons::PULL_REQUEST,
        _ => &icons::ISSUE,
    }
}

const ITEM_MARK_ICON: f32 = 14.0;
const ITEM_MARK_GAP: f32 = 4.0;
const ITEM_MARK_FONT: rune::TextStyle = rune::TextStyle::new(12.0, 400.0)
    .mono()
    .lh(16.0)
    .features("'tnum' 1");

pub fn item_mark_width(number: u64) -> f32 {
    let (width, _) = rune::text::measure(&format!("#{number}"), &[], ITEM_MARK_FONT, None);
    ITEM_MARK_ICON + ITEM_MARK_GAP + width.ceil()
}

/// Renders a GitHub item mark (`icon + #number`) colored by exact item state, optionally clickable
/// to open its GitHub URL.
pub fn item_mark_el(
    kind: &str,
    state: &str,
    number: u64,
    url: Option<&str>,
    theme: &UsineTheme,
) -> El {
    let glyph = item_state_icon(kind, state);
    let tone = theme.colors.item_state_tone(state);
    let state_word = match state {
        "issue-open" | "pr-open" | "open" => "open",
        "pr-merged" | "merged" => "merged",
        "issue-closed" | "pr-closed" | "closed" => "closed",
        other => other,
    };
    let kind_word = if kind == "pr" || kind == "pull_request" || state.starts_with("pr-") {
        "Pull request"
    } else {
        "Issue"
    };
    let tip = format!("{kind_word} #{number}, {state_word}");
    let href = url.filter(|u| is_http_or_https_url(u));

    let num_el = text(format!("#{number}")).font(ITEM_MARK_FONT).color(tone);
    let num_wrap = if href.is_some() {
        el().child(num_el).child(
            el().pin(Some(0.0), None, Some(0.0), Some(0.0))
                .h(1.0)
                .fill(tone)
                .group_opacity(0.0, 1.0)
                .a11y_hidden(),
        )
    } else {
        num_el
    };

    let mut chip = row()
        .gap(ITEM_MARK_GAP)
        .center_y()
        .shrink_by(0.0)
        .help(tip)
        .child(icon(glyph, ITEM_MARK_ICON).color(tone).a11y_hidden())
        .child(num_wrap);

    if let Some(href) = href {
        let href = href.to_owned();
        chip = chip
            .radius(4.0)
            .hover_group()
            .cursor(Cursor::Pointer)
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                open_external_url(s, &href, tx);
            });
    }
    chip
}

/// Renders a semantic status indicator in a uniform `12×12` slot: animated 7-tile `UsineMark` for
/// `"Running"`, or a centered 7px circular dot for settled/waiting states.
pub fn state_dot(state: &str, theme: &UsineTheme) -> El {
    if state.eq_ignore_ascii_case("running") {
        return usine_mark_running_el(12.0, theme);
    }
    let color = theme.colors.state_tone(state);
    row()
        .size(12.0, 12.0)
        .shrink_by(0.0)
        .center()
        .a11y_hidden()
        .child(
            el().size(7.0, 7.0)
                .radius(3.5)
                .shrink_by(0.0)
                .fill(color)
                .a11y_hidden(),
        )
}

/// Renders a compact status pill with a semantic dot (or animated running mark) and readable
/// sentence-case label.
pub fn status_badge(state: &str, label: Option<&str>, theme: &UsineTheme) -> El {
    let tone = theme.colors.state_tone(state);
    let text_label = match label.unwrap_or(state) {
        "AwaitingCi" => "Waiting for CI",
        "HandedOff" => "Handed off",
        "needs-you" | "needs_you" => "Needs attention",
        "live" => "Active",
        "paused" => "Paused",
        other => other,
    };
    let indicator = if state.eq_ignore_ascii_case("running") {
        usine_mark_running_el(12.0, theme)
    } else {
        el().size(6.0, 6.0)
            .radius(3.0)
            .shrink_by(0.0)
            .fill(tone)
            .a11y_hidden()
    };
    row()
        .h(22.0)
        .px(8.0)
        .gap(6.0)
        .center_y()
        .radius(999.0)
        .fill(tone.alpha(0.13))
        .border(1.0, tone_border(tone))
        .child(indicator)
        .child(
            text(text_label.to_owned())
                .font(theme.kit.ty.small_medium)
                .color(tone),
        )
}

/// Section header with title, optional count badge, and optional trailing control.
pub fn section_heading(
    title: &str,
    count: Option<usize>,
    trailing: Option<El>,
    theme: &UsineTheme,
) -> El {
    let mut left = row().gap(8.0).center_y().shrink().child(
        text(title.to_owned())
            .font(theme.heading_lg())
            .color(theme.colors.text),
    );
    if let Some(n) = count {
        left = left.child(
            row()
                .h(20.0)
                .px(7.0)
                .center()
                .radius(999.0)
                .fill(theme.colors.surface0)
                .child(
                    text(n.to_string())
                        .font(theme.tabular_sm())
                        .color(theme.colors.subtext0),
                ),
        );
    }
    let mut bar = row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(12.0)
        .child(left);
    if let Some(right) = trailing {
        bar = bar.child(right);
    }
    bar
}

/// Compact key/value metric pill with tabular numerals.
pub fn metric_pill(
    label: &str,
    value: impl Into<String>,
    tone: Option<Color>,
    theme: &UsineTheme,
) -> El {
    let value_color = tone.unwrap_or(theme.colors.text);
    row()
        .h(26.0)
        .px(10.0)
        .gap(6.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0),
        )
        .child(text(value.into()).font(theme.mono_sm()).color(value_color))
}

/// Top corners of a header inside a one-point card border.
pub fn inset_header_corners(radius: f32) -> [f32; 4] {
    [radius - 1.0, radius - 1.0, 0.0, 0.0]
}

/// Standard Mantle card with subtle hairline border and clean padding.
pub fn panel_card(theme: &UsineTheme) -> El {
    col()
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
}

/// Elevated Surface0 card for nested or highlighted items.
pub fn surface_card(theme: &UsineTheme) -> El {
    col()
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.surface0)
        .border(1.0, theme.colors.border_subtle)
}

/// Clean centered empty state card.
pub fn empty_state(
    glyph: &'static Icon,
    title: &str,
    description: &str,
    action: Option<El>,
    theme: &UsineTheme,
) -> El {
    let mut inner = col()
        .w_full()
        .py(28.0)
        .px(20.0)
        .gap(8.0)
        .items_center()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(
            row()
                .size(34.0, 34.0)
                .radius(8.0)
                .center()
                .fill(theme.colors.surface0)
                .child(icon(glyph, 16.0).color(theme.colors.subtext0)),
        )
        .child(
            text(title.to_owned())
                .font(theme.kit.ty.body_medium)
                .color(theme.colors.text),
        )
        .child(
            text(description.to_owned())
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
                .wrap()
                .max_w(460.0),
        );
    if let Some(btn) = action {
        inner = inner.child(row().pt(6.0).child(btn));
    }
    inner
}

/// Subtle keyboard shortcut badge.
pub fn keycap(label: &str, theme: &UsineTheme) -> El {
    row()
        .h(20.0)
        .px(6.0)
        .center()
        .radius(4.0)
        .fill(theme.colors.surface0)
        .border(1.0, theme.colors.border_subtle)
        .child(
            text(label.to_owned())
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        )
}

/// A leading mark occupies the start of the first line, including when the title wraps.
pub fn page_header(
    title: El,
    mark: Option<(El, f32)>,
    subtitle: Option<El>,
    actions: Option<El>,
    theme: &UsineTheme,
) -> El {
    let style = theme.heading_xl();
    let mut title = title
        .key("page-title")
        .role("heading")
        .font(style)
        .color(theme.colors.text)
        .grow(1.0)
        .shrink()
        .min_w(0.0);
    if let Some((mark, width)) = mark {
        title = title.inline(
            0,
            InlineBox::new(width + 10.0, 20.0).align(InlineAlign::TextCenter),
            row().center_y().child(mark),
        );
    }
    let mut line = row().w_full().gap(12.0).items_start().child(title);
    if let Some(actions) = actions {
        line = line.child(
            row()
                .key("page-actions")
                .min_h(style.line_height)
                .center_y()
                .shrink()
                .min_w(0.0)
                .child(actions),
        );
    }
    let mut header = col().key("page-header").w_full().gap(4.0).child(line);
    if let Some(subtitle) = subtitle {
        header = header.child(col().key("page-subtitle").w_full().child(subtitle));
    }
    header
}

/// Shared content insets for scrolling pages and fixed headers above separate viewports.
pub fn page_frame(content: El) -> El {
    content.w_full().px(24.0).pt(20.0).gap(20.0)
}

/// Standard vertical scrolling page container with balanced padding and native scroll bar.
pub fn page_scroll(key: &str, content: El, theme: &UsineTheme) -> El {
    col()
        .key(key)
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(page_frame(content).pb(20.0))
        .scroll_bar(&theme.kit)
}

/// Floating dismissible toast stack rendered in the overlay layer with auto-dismissal and
/// zero-rebuild hover / focus-within timer pause.
pub fn toast_stack_overlay(state: &AppState, theme: &UsineTheme) -> Option<El> {
    let entries = state.toast_stack.entries();
    if entries.is_empty() {
        return None;
    }
    let start = entries.len().saturating_sub(MAX_VISIBLE_TOASTS);
    let mut region = ToastRegion::new().pin(None, None, Some(20.0), Some(20.0));
    for entry in &entries[start..] {
        let id = entry.id;
        let toast = &entry.options;
        let glyph = if toast.is_error {
            &icons::ALERT
        } else {
            &icons::CHECK
        };
        let tone = if toast.is_error {
            theme.colors.run_failed
        } else {
            theme.colors.run_succeeded
        };
        let item = Toast::new(format!("toast-{id}"), toast.title.clone())
            .wrap_title(true)
            .role(if toast.is_error { "alert" } else { "status" })
            .lead(icon(glyph, 16.0).color(tone))
            .on_hover_change(move |s: &mut AppState, inside, tx| {
                s.handle_toast_hover(id, inside, tx);
                tx.live_only();
            })
            .on_focus_within_change(move |s: &mut AppState, focused, tx| {
                s.handle_toast_focus_within(id, focused, tx);
                tx.live_only();
            })
            .on_close(move |s: &mut AppState| s.dismiss_toast(id))
            .build(&theme.kit);
        region = region.toast(item);
    }
    Some(region.build(&theme.kit))
}

#[cfg(test)]
mod tests {
    use rune::{Cx, El, Env, Runtime, col, row};

    use super::{
        item_mark_el, loading_skeleton_panel, repository_mark_el, repository_mark_with_pixels,
        state_dot, status_badge, usine_mark_running_el,
    };
    use crate::theme::UsineTheme;

    fn test_view(_: &(), _cx: &mut Cx<()>) -> El {
        let theme = UsineTheme::mocha();
        let px = rune::Pixels::new();
        col()
            .w(640.0)
            .h(480.0)
            .padding(16.0)
            .gap(12.0)
            .child(row().key("repo-mark-monogram").child(repository_mark_el(
                "acme/core",
                16.0,
                &theme,
            )))
            .child(
                row()
                    .key("repo-mark-pixels")
                    .child(repository_mark_with_pixels(
                        "acme/core",
                        20.0,
                        Some(&px),
                        &theme,
                    )),
            )
            .child(row().key("item-mark-linked").child(item_mark_el(
                "pr",
                "pr-open",
                188,
                Some("https://github.com/acme/core/pull/188"),
                &theme,
            )))
            .child(
                row()
                    .key("running-mark-wrap")
                    .child(usine_mark_running_el(24.0, &theme)),
            )
            .child(
                row()
                    .key("running-dot-wrap")
                    .child(state_dot("Running", &theme)),
            )
            .child(
                row()
                    .key("succeeded-dot-wrap")
                    .child(state_dot("Succeeded", &theme)),
            )
            .child(
                row()
                    .key("running-badge-wrap")
                    .child(status_badge("Running", None, &theme)),
            )
            .child(loading_skeleton_panel(
                "Loading run…",
                "Fetching run details.",
                4,
                &theme,
            ))
    }

    #[test]
    fn usine_mark_running_state_dot_and_skeleton_panel_render_cleanly() {
        let mut rt = Runtime::new((), test_view, (640.0, 480.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        for idx in 0..7 {
            let tile_key = format!("running-mark-wrap/usine-tile-{idx}");
            assert!(
                rt.find(&tile_key).is_some(),
                "expected animated tile {idx} on usine_mark_running_el"
            );
            let dot_tile_key = format!("running-dot-wrap/usine-tile-{idx}");
            assert!(
                rt.find(&dot_tile_key).is_some(),
                "expected state_dot(\"Running\") to render animated tile {idx}"
            );
            let badge_tile_key = format!("running-badge-wrap/usine-tile-{idx}");
            assert!(
                rt.find(&badge_tile_key).is_some(),
                "expected status_badge(\"Running\") to render animated tile {idx}"
            );
        }
        assert!(rt.find("running-mark-wrap/usine-center-dot").is_some());
        assert!(rt.find("running-dot-wrap/usine-center-dot").is_some());
        assert!(rt.find("succeeded-dot-wrap/usine-tile-0").is_none());
        assert!(rt.find("loading-skeleton-heading").is_some());
        assert!(rt.find("loading-skeleton-lines").is_some());
    }
}
