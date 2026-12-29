use rune::{Align, El, col, row, text};
use rune_kit::ScrollBar;

use super::inset_header_corners;
use crate::state::AppState;
use crate::theme::UsineTheme;

const INSET: f32 = 12.0;
const GAP: f32 = 12.0;

enum BodyLayout {
    Rows,
    Scrolling,
}

#[derive(Clone, Copy)]
pub(crate) enum Column {
    Flex(&'static str, f32),
    Left(&'static str, f32),
    Right(&'static str, f32),
}

impl Column {
    fn width(self) -> f32 {
        match self {
            Self::Flex(_, w) | Self::Left(_, w) | Self::Right(_, w) => w,
        }
    }

    fn size(self, cell: El) -> El {
        match self {
            Self::Flex(_, min) => cell.grow(1.0).shrink().min_w(min),
            Self::Left(_, w) | Self::Right(_, w) => cell.w(w).shrink_by(0.0),
        }
    }
}

/// The content of a table in a `row().scroll_x()`: it fills the viewport, and scrolls once its
/// columns no longer fit at their minimum widths.
pub(crate) fn table_content(columns: impl IntoIterator<Item = f32>) -> El {
    let (count, widths) = columns
        .into_iter()
        .fold((0u16, 0.0), |(count, sum), width| (count + 1, sum + width));
    let gaps = GAP * f32::from(count.saturating_sub(1));
    // An automatic width in scroll_x expands to the longest unwrapped value.
    col().grow(1.0).w(0.0).min_w(2.0 * INSET + gaps + widths)
}

pub(crate) struct DataTable<'a, const N: usize> {
    prefix: &'a str,
    columns: [Column; N],
    nested: bool,
}

pub(crate) const fn data_table<const N: usize>(
    prefix: &str,
    columns: [Column; N],
) -> DataTable<'_, N> {
    DataTable {
        prefix,
        columns,
        nested: false,
    }
}

impl<const N: usize> DataTable<'_, N> {
    pub const fn nested(mut self) -> Self {
        self.nested = true;
        self
    }

    fn cells(&self, cells: [El; N]) -> [El; N] {
        let mut index = 0;
        cells.map(|cell| {
            let column = self.columns[index];
            index += 1;
            column.size(cell)
        })
    }

    fn frame(&self, base: El) -> El {
        base.w_full().px(INSET).gap(GAP)
    }

    pub fn row(&self, base: El, cells: [El; N]) -> El {
        self.frame(base).children(self.cells(cells))
    }

    /// Keep the last cell's controls outside the row's navigation target.
    pub fn row_with_action(&self, navigation: El, cells: [El; N]) -> El {
        let mut cells = self.cells(cells).into_iter();
        let action = cells.next_back();
        self.frame(row().items_start())
            .child(
                navigation
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .gap(GAP)
                    .children(cells),
            )
            .children(action)
    }

    pub fn indexed_row(&self, index: usize, content: El, theme: &UsineTheme) -> El {
        let mut line = col()
            .w_full()
            .key(format!("{}-table-row-{index}", self.prefix));
        if index > 0 {
            line = line.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
        }
        line.child(content)
    }

    pub fn build(
        &self,
        rows: impl IntoIterator<Item = El>,
        state: &AppState,
        theme: &UsineTheme,
    ) -> El {
        let body = col().w_full().children(
            rows.into_iter()
                .enumerate()
                .map(|(i, r)| self.indexed_row(i, r, theme)),
        );
        self.card(body, BodyLayout::Rows, state, theme)
    }

    /// The body owns vertical scrolling, so the header stays visible above virtual rows.
    pub fn sticky(&self, body: El, state: &AppState, theme: &UsineTheme) -> El {
        self.card(body, BodyLayout::Scrolling, state, theme)
    }

    fn card(&self, body: El, layout: BodyLayout, state: &AppState, theme: &UsineTheme) -> El {
        let radius = if self.nested {
            theme.kit.radius.sm
        } else {
            theme.kit.radius.md
        };
        let labels = self.columns.map(|c| {
            let (label, align) = match c {
                Column::Left(label, _) | Column::Flex(label, _) => (label, Align::Start),
                Column::Right(label, _) => (label, Align::End),
            };
            text(label)
                .font(theme.kit.ty.small_medium)
                .color(theme.ink(theme.colors.text_muted))
                .align(align)
        });
        let header = self
            .row(row().center_y(), labels)
            .key(format!("{}-table-header", self.prefix))
            .h(32.0)
            .shrink_by(0.0)
            .corners(inset_header_corners(radius))
            .fill(theme.colors.surface.alpha(0.32))
            .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);

        let mut content = table_content(self.columns.map(Column::width))
            .child(header)
            .child(body);
        let area = format!("{}-table-x-scroll", self.prefix);
        let viewport = row().key(area.clone()).w_full().scroll_x();
        let mut viewport = super::keep_scroll(viewport, &area, state);
        let mut card = if self.nested {
            super::surface_card(col(), theme)
        } else {
            super::panel_card(col(), theme)
        }
        .key(format!("{}-table", self.prefix))
        .w_full()
        .border_layout()
        .clip_soft(0.0);
        if let BodyLayout::Scrolling = layout {
            content = content.h_full().min_h(0.0);
            viewport = viewport.grow(1.0).min_h(0.0);
            card = card.grow(1.0).min_h(0.0);
        }
        // The bar shows at rest too, because nothing else says that a table has more columns.
        let bar = theme.scroll_bar().horizontal().always_visible();
        card.child(viewport.child(content).scroll_bar_styled(bar))
    }
}
