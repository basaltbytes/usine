//! Shared data table primitives: framed scroll-x tables, uniform header rows, data rows, and
//! aligned column header/value cells.

use rune::{Color, El, col, row, text};
use rune_kit::ScrollBar;

use crate::theme::UsineTheme;

/// Wraps a table column inside a standard framed panel card with horizontal scrolling.
pub fn table_card(
    scroll_key: impl Into<String>,
    min_w: f32,
    header: El,
    rows: Vec<El>,
    theme: &UsineTheme,
) -> El {
    let table = col().w_full().min_w(min_w).child(header).children(rows);

    col()
        .w_full()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.panel)
        .border(1.0, theme.colors.border_subtle)
        .clip_soft(0.0)
        .child(
            col()
                .key(scroll_key.into())
                .w_full()
                .scroll_x()
                .child(table)
                .scroll_bar(&theme.kit),
        )
}

/// Uniform `32px` table header band with subtle surface tint and bottom hairline divider.
pub fn table_header_row(cells: Vec<El>, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .h(32.0)
        .px(14.0)
        .gap(12.0)
        .center_y()
        .fill(theme.colors.surface.alpha(0.28))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .children(cells)
}

/// Uniform table body row with consistent padding, subtle hover fill, and optional top divider.
pub fn table_data_row(idx: usize, interactive: bool, cells: Vec<El>, theme: &UsineTheme) -> El {
    let mut r = row()
        .w_full()
        .px(14.0)
        .py(10.0)
        .gap(12.0)
        .center_y()
        .children(cells);
    if idx > 0 {
        r = r.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
    }
    if interactive {
        r = r.hover(theme.colors.hover_subtle);
    }
    r
}

/// Standard left-aligned column header label.
pub fn table_head_cell(label: &str, width: Option<f32>, theme: &UsineTheme) -> El {
    let mut t = text(label.to_owned())
        .font(theme.kit.ty.small_medium)
        .color(theme.colors.text_muted)
        .single_line();
    if let Some(w) = width {
        t = t.w(w).shrink_by(0.0);
    } else {
        t = t.grow(1.0).shrink().min_w(0.0);
    }
    t
}

/// Right-aligned numeric column header cell with fixed width.
pub fn table_right_head_cell(label: &str, width: f32, theme: &UsineTheme) -> El {
    row().w(width).shrink_by(0.0).justify_end().child(
        text(label.to_owned())
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text_muted)
            .single_line(),
    )
}

/// Right-aligned tabular numeric cell with fixed width.
pub fn table_right_value_cell(
    value: impl Into<String>,
    width: f32,
    color: Color,
    theme: &UsineTheme,
) -> El {
    row().w(width).shrink_by(0.0).justify_end().child(
        text(value.into())
            .font(theme.table_cell_tabular())
            .color(color)
            .single_line(),
    )
}
