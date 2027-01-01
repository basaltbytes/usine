//! Theme-aware brand marks and repository monograms.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use rune::{
    Area, Color, Cycle, El, FillRule, MotionIntent, Path, Shape, ShapeGradient, canvas, el, icon,
    row, text,
};
use usine_rune_core::api::types::{BrandMark, MarkDrawing, MarkFill};
use usine_rune_core::flow::parse_hex_rgb;

use crate::theme::{MARK_CONTRAST, UsineTheme, contrast, icons, ink_over, rgb};

/// Exact 7-tile coordinates and static opacities on a 64x64 grid.
pub(crate) const USINE_MARK_TILES: [(f32, f32, f32); 7] = [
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
    let tile_rx = crate::theme::RADIUS_XXS;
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
            .radius(999.0)
            .fill(theme.colors.accent)
            .a11y_hidden(),
    )
}

/// Renders the framed Usine mark squircle (`mark_size = size * 0.72`).
pub fn usine_mark_badge(size: f32, running: bool, theme: &UsineTheme) -> El {
    let mark_size = (size * 0.72).round();
    let radius = theme.kit.radius.lg;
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
    usine_mark_working_el(size, theme.colors.run_active, theme)
}

/// [`usine_mark_running_el`] in another ink, such as a muted one while the app waits for a machine.
pub fn usine_mark_working_el(size: f32, ink: Color, theme: &UsineTheme) -> El {
    let scale = size / 64.0;
    let tile_size = 16.0 * scale;
    let tile_rx = crate::theme::RADIUS_XXS;
    let dot_size = 12.0 * scale;
    let dot_offset = 26.0 * scale;

    let mut mark = el().size(size, size).shrink_by(0.0).a11y_hidden();
    for (i, (x, y, _)) in USINE_MARK_TILES.iter().enumerate() {
        let tile = el()
            .key(format!("usine-tile-{i}"))
            .absolute(x * scale, y * scale)
            .size(tile_size, tile_size)
            .radius(tile_rx)
            .fill(ink)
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
            .radius(999.0)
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

/// Whether a color of `drawing` stands out from the pages of `theme`.
fn stands_out(drawing: &MarkDrawing, theme: &UsineTheme) -> bool {
    let hexes = drawing.paths.iter().flat_map(|path| match &path.fill {
        MarkFill::Color(hex) => vec![hex],
        MarkFill::LinearGradient(gradient) => {
            gradient.stops.iter().map(|stop| &stop.color).collect()
        }
    });
    let mut colors = hexes.filter_map(|hex| parse_hex_rgb(hex));
    let pages = [theme.colors.canvas, theme.colors.panel];
    colors.any(|(r, g, b)| {
        let color = rgb(r, g, b);
        pages
            .iter()
            .all(|page| contrast(color, *page) >= MARK_CONTRAST)
    })
}

/// Renders a server-supplied [`BrandMark`] vector drawing adapted to the active light/dark theme.
/// A logo keeps its own colors, on a tile where the page would hide them.
pub fn brand_mark_el(mark: &BrandMark, theme: &UsineTheme) -> El {
    let (drawing, on_tile) = if theme.kit.dark {
        mark.dark_drawing()
    } else {
        (&mark.light, !stands_out(&mark.light, theme))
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
        el().key("mark-crop")
            .size(box_size, box_size)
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
    // As wide as an icon, so that the names of a list start at the same place.
    let mut tile = row().size(16.0, 16.0).center().child(glyph);
    if on_tile {
        tile = tile
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.brand_tile_bg);
    }
    tile.cache().a11y_hidden()
}

/// Renders the mark of the tool that `plugin` connects to, in one color, with the tool's name for
/// screen readers. Returns `None` for a plugin without a mark. The web app has the same marks in
/// `apps/web/src/components/plugin-mark.tsx`.
pub fn plugin_mark_el(plugin: &str, size: f32, color: Color) -> Option<El> {
    let (name, glyph) = match plugin {
        "github" => ("GitHub", &icons::GITHUB),
        "schedule" => ("Schedule", &icons::CLOCK),
        "sentry" => ("Sentry", &icons::SENTRY),
        _ => return None,
    };
    Some(icon(glyph, size).color(color).label(name))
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
            .radius(theme.kit.radius.xs)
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
    let tile = theme.colors.surface_hover;
    row()
        .size(size, size)
        .shrink_by(0.0)
        .center()
        .radius(theme.kit.radius.xs)
        .fill(tile)
        .border(1.0, theme.colors.border_subtle)
        .a11y_hidden()
        .child(
            text(initial)
                .font(theme.kit.ty.small_medium)
                .color(ink_over(theme.colors.text, tile)),
        )
}

/// Renders a crisp rounded monogram tile representing a GitHub repository (`owner/repo`).
pub fn repository_mark_el(repository: &str, size: f32, theme: &UsineTheme) -> El {
    repository_mark_with_pixels(repository, size, None, theme)
}

#[cfg(test)]
mod tests {
    use rune::{Cx, Env, Runtime};
    use usine_rune_core::api::types::BrandMark;

    use super::*;
    use crate::theme::{first_party, painted};

    /// Catches a logo that is pale on a light theme, such as an orange one.
    #[test]
    fn a_logo_stands_out_in_every_theme() {
        let mark: BrandMark = serde_json::from_value(serde_json::json!({
            "light": {
                "viewBox": [0, 0, 16, 16],
                "paths": [{ "d": "M0 0H16V16H0Z", "fill": "#D97757" }],
            },
            "dark": "light",
        }))
        .expect("mark");
        for preset in first_party() {
            let theme = UsineTheme::new(&preset);
            let el = brand_mark_el(&mark, &theme);
            let view = |el: &El, _: &mut Cx<El>| el.clone();
            let mut rt = Runtime::new(el, view, (16.0, 16.0), Env::new(true, 1.0));
            rt.frame(0.0);
            let fills = rt.elements().into_iter().map(|el| el.fill);
            let ground = fills.fold(theme.colors.panel, |ground, fill| painted(fill, ground));
            let ratio = contrast(rgb(0xd9, 0x77, 0x57), ground);
            assert!(ratio >= MARK_CONTRAST, "{}: {ratio:.2}", preset.id());
        }
    }
}
