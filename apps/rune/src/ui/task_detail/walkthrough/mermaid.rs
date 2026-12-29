//! Native GPU Mermaid diagram renderer supporting all 17 `rune-mermaid` diagram families with
//! themed styling and a safe, copyable source fallback for unsupported or over-limit
//! diagrams.

use rune::{El, Tx, col, icon, row, text};
use rune_kit::mermaid::{Hover, MermaidError, try_render_with_hover};
use rune_kit::{ControlSize, IconButton, IconButtonVariant};

use crate::state::AppState;
use crate::theme::icons;
use crate::ui::components::{Pill, panel_card};
use crate::ui::markdown::{diagram_frame, diagram_style};
use crate::ui::task_detail::walkthrough::WalkthroughCtx;

/// The width that the sections have in a window of the default size. A diagram that can shrink to
/// it needs no scrolling there.
const MAX_WIDTH: f32 = 731.0;

/// Renders a `Block::Mermaid` diagram natively on the GPU via `rune-mermaid`, falling back
/// cleanly to a labeled, copyable monospace source card when `source` is unsupported, empty,
/// or exceeds layout/item bounds.
pub fn render_mermaid_block(ctx: &WalkthroughCtx<'_>, source: &str, block_key: &str) -> El {
    let theme = ctx.theme;
    let mut style = diagram_style(theme);
    style.max_width = MAX_WIDTH;

    match try_render_with_hover(source, &style, Hover::Edges, theme.ink(theme.colors.accent)) {
        Ok(card) => {
            let viewport = ctx.keep_scroll(
                row().w_full().scroll_x(),
                &format!("{block_key}-diagram-scroll"),
            );
            let card = card
                .role("figure")
                .label(diagram_kind_label(source))
                .description(source.trim());
            diagram_frame(viewport, card, theme).key(block_key)
        }
        Err(err) => render_fallback(source, &err, block_key, ctx),
    }
}

fn diagram_kind_label(source: &str) -> &'static str {
    let first = source
        .split_whitespace()
        .find(|w| !w.starts_with("%%"))
        .unwrap_or("");
    let normalized = first
        .trim_end_matches(':')
        .trim_end_matches("-beta")
        .trim_end_matches("-v2");
    match normalized {
        "graph" | "flowchart" => "Flowchart",
        "sequenceDiagram" => "Sequence diagram",
        "stateDiagram" => "State diagram",
        "classDiagram" => "Class diagram",
        "erDiagram" => "Entity relationship diagram",
        "gantt" => "Gantt chart",
        "pie" => "Pie chart",
        "mindmap" => "Mind map",
        "timeline" => "Timeline",
        "journey" => "User journey",
        "gitGraph" => "Git graph",
        "quadrantChart" => "Quadrant chart",
        "xychart" => "XY chart",
        "sankey" => "Sankey diagram",
        "block" => "Block diagram",
        "requirementDiagram" => "Requirement diagram",
        kind if kind.starts_with("C4") => "C4 diagram",
        _ => "Mermaid diagram",
    }
}

fn mermaid_error_badge(err: &MermaidError) -> String {
    match err {
        MermaidError::Empty => "empty".to_owned(),
        MermaidError::UnsupportedDiagram { header } if !header.is_empty() => header.clone(),
        MermaidError::UnsupportedDiagram { .. } => "unsupported".to_owned(),
        MermaidError::ItemLimitExceeded { limit, kind, .. } => format!(">{limit} {kind}"),
        MermaidError::DepthLimitExceeded { limit, .. } => format!("depth >{limit}"),
        MermaidError::LayoutLimitExceeded { .. } => "layout limit".to_owned(),
        MermaidError::NoItems { .. } => "no items".to_owned(),
        _ => "fallback".to_owned(),
    }
}

fn render_fallback(
    source: &str,
    err: &MermaidError,
    block_key: &str,
    ctx: &WalkthroughCtx<'_>,
) -> El {
    let theme = ctx.theme;
    let badge_text = mermaid_error_badge(err);
    let copy_src = source.to_owned();

    let badge = Pill::new(badge_text)
        .max_w(340.0)
        .build(theme)
        .key(format!("{block_key}-fallback-badge"));

    let copy_btn = IconButton::new(&icons::COPY)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Copy diagram source")
        .help("Copy diagram source")
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            tx.copy(copy_src.clone());
            s.push_toast("Copied diagram source to clipboard", false);
        })
        .build(&theme.kit)
        .key(format!("{block_key}-fallback-copy"));

    panel_card(col(), theme)
        .key(block_key)
        .w_full()
        .min_w(0.0)
        .clip_rounded(theme.kit.radius.md)
        .child(
            row()
                .key(format!("{block_key}-unsupported-header"))
                .w_full()
                .px(12.0)
                .py(6.0)
                .gap(8.0)
                .center_y()
                .justify_between()
                .fill(theme.colors.panel)
                .child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .child(icon(&icons::INFO, 13.5).color(theme.colors.text_muted))
                        .child(
                            text(ctx.strings.mermaid_unavailable())
                                .font(theme.kit.ty.small)
                                .color(theme.colors.text_muted)
                                .wrap()
                                .shrink(),
                        )
                        .child(badge),
                )
                .child(copy_btn),
        )
        .child(
            ctx.keep_scroll(
                col()
                    .w_full()
                    .padding(12.0)
                    .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
                    .scroll_x()
                    .child(
                        text(source.to_owned())
                            .font(theme.kit.ty.mono)
                            .color(theme.colors.text_secondary),
                    ),
                &format!("{block_key}-source-scroll"),
            ),
        )
}
