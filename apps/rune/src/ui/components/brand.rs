//! Brand marks, repository monograms, and theme-aware elevation shadows.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use rune::{
    Area, Color, Cycle, El, FillRule, MotionIntent, Path, Shadow, Shape, ShapeGradient, canvas, el,
    row, text,
};
use usine_rune_core::api::types::{BrandMark, MarkDrawing, MarkFill};
use usine_rune_core::flow::parse_hex_rgb;

use crate::theme::{UsineTheme, rgb};

/// Exact 7-tile coordinates and static opacities on a 64x64 grid.
const USINE_MARK_TILES: [(f32, f32, f32); 7] = [
    (4.0, 4.0, 0.30),
    (4.0, 24.0, 0.40),
    (4.0, 44.0, 0.50),
    (24.0, 44.0, 0.62),
    (44.0, 44.0, 0.74),
    (44.0, 24.0, 0.87),
    (44.0, 4.0, 1.00),
];

/// Opacity keyframes for each running mark tile (`0..10%` bright, `10..30%` fade, `30..100%` dim).
const USINE_MARK_RUNNING_STOPS: &[(f32, f32)] = &[(0.0, 1.0), (0.1, 1.0), (0.3, 0.2), (1.0, 0.2)];

/// Renders the static 7-tile Usine mark in the active theme's text and accent tones.
pub fn usine_mark_el(size: f32, theme: &UsineTheme) -> El {
    let scale = size / 64.0;
    let tile_size = 16.0 * scale;
    let tile_rx = 4.0 * scale;
    let dot_size = 12.0 * scale;
    let dot_offset = 26.0 * scale;

    let mut mark = el().size(size, size).shrink_by(0.0).a11y_hidden();
    for (i, (x, y, opacity)) in USINE_MARK_TILES.iter().enumerate() {
        let tile = el()
            .key(format!("usine-static-tile-{i}"))
            .absolute(x * scale, y * scale)
            .size(tile_size, tile_size)
            .radius(tile_rx)
            .fill(theme.colors.text.alpha(*opacity))
            .a11y_hidden();
        mark = mark.child(tile);
    }

    mark.child(
        el().key("usine-static-dot")
            .absolute(dot_offset, dot_offset)
            .size(dot_size, dot_size)
            .radius(dot_size * 0.5)
            .fill(theme.colors.accent)
            .a11y_hidden(),
    )
}

/// Renders the framed Usine mark squircle (`mark_size = size * 0.72`).
pub fn usine_mark_badge(size: f32, running: bool, theme: &UsineTheme) -> El {
    let mark_size = (size * 0.72).round();
    let radius = (size * 0.25).round();
    row()
        .size(size, size)
        .radius(radius)
        .center()
        .shrink_by(0.0)
        .fill(theme.colors.canvas)
        .border(1.0, theme.colors.border_strong)
        .child(if running {
            usine_mark_running_el(mark_size, theme)
        } else {
            usine_mark_el(mark_size, theme)
        })
}

/// Renders the animated 7-tile running Usine mark driven by Rune's renderer-owned [`Cycle`].
pub fn usine_mark_running_el(size: f32, theme: &UsineTheme) -> El {
    let scale = size / 64.0;
    let tile_size = 16.0 * scale;
    let tile_rx = 4.0 * scale;
    let dot_size = 12.0 * scale;
    let dot_offset = 26.0 * scale;

    let mut mark = el().size(size, size).shrink_by(0.0).a11y_hidden();
    for (i, (x, y, _)) in USINE_MARK_TILES.iter().enumerate() {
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
            .fill(theme.colors.accent)
            .a11y_hidden(),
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

/// Returns a process-wide cached [`Shape`] whose SVG paths are pre-triangulated once.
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

/// Renders a server-supplied [`BrandMark`] vector drawing adapted to the active light/dark theme.
pub fn brand_mark_el(mark: &BrandMark, theme: &UsineTheme) -> El {
    let (drawing, on_tile) = if theme.kit.dark {
        mark.dark_drawing()
    } else {
        (&mark.light, false)
    };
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
            .fill(theme.colors.brand_tile_bg)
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

/// Applies the theme-aware dual-layer raised elevation shadow.
pub fn with_raised_shadow(el: El, theme: &UsineTheme) -> El {
    let base = theme.colors.shadow;
    let (alpha_far, alpha_near) = if theme.kit.dark {
        (0.50, 0.35)
    } else {
        (0.18, 0.12)
    };
    el.box_shadow(Shadow {
        x: 0.0,
        y: 8.0,
        blur: 24.0,
        spread: -6.0,
        color: base.alpha(alpha_far),
        inset: false,
    })
    .box_shadow(Shadow {
        x: 0.0,
        y: 2.0,
        blur: 6.0,
        spread: -2.0,
        color: base.alpha(alpha_near),
        inset: false,
    })
}

/// Renders a GitHub repository mark (`owner/repo`): a rounded `4px` avatar image when `pixels` is
/// supplied, or a rounded monogram tile.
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
        .fill(theme.colors.surface_hover)
        .border(1.0, theme.colors.border_subtle)
        .a11y_hidden()
        .child(
            text(initial)
                .font(rune::TextStyle::new(font_size, 600.0).lh(size))
                .color(theme.colors.text),
        )
}

/// Renders a rounded monogram tile representing a GitHub repository (`owner/repo`).
pub fn repository_mark_el(repository: &str, size: f32, theme: &UsineTheme) -> El {
    repository_mark_with_pixels(repository, size, None, theme)
}
