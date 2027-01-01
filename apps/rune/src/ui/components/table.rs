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
pub(crate) enum Column<'a> {
    Flex(&'a str, f32),
    Left(&'a str, f32),
    Right(&'a str, f32),
    Custom(CustomColumn<'a>),
}

/// A column that a plugin describes.
#[derive(Clone, Copy)]
pub(crate) struct CustomColumn<'a> {
    pub title: &'a str,
    /// The smallest width of a column that grows, and otherwise its only one.
    pub width: f32,
    /// The share of the room that the other columns leave.
    pub grow: Option<f32>,
    pub align: Align,
}

impl<'a> Column<'a> {
    fn parts(self) -> CustomColumn<'a> {
        let (title, width, grow, align) = match self {
            Self::Flex(title, width) => (title, width, Some(1.0), Align::Start),
            Self::Left(title, width) => (title, width, None, Align::Start),
            Self::Right(title, width) => (title, width, None, Align::End),
            Self::Custom(column) => return column,
        };
        CustomColumn {
            title,
            width,
            grow,
            align,
        }
    }

    fn size(self, cell: El) -> El {
        let CustomColumn { width, grow, .. } = self.parts();
        match grow {
            Some(share) => cell.grow(share).shrink().min_w(width),
            None => cell.w(width).shrink_by(0.0),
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

pub(crate) struct Table<'a, C> {
    prefix: &'a str,
    columns: C,
    nested: bool,
}

/// A table whose rows have one cell for each of its `N` columns.
pub(crate) type DataTable<'a, const N: usize> = Table<'a, [Column<'a>; N]>;

pub(crate) const fn data_table<'a, const N: usize>(
    prefix: &'a str,
    columns: [Column<'a>; N],
) -> DataTable<'a, N> {
    Table {
        prefix,
        columns,
        nested: false,
    }
}

/// A table whose columns only a plugin knows.
pub(crate) const fn plugin_table<'a>(
    prefix: &'a str,
    columns: Vec<Column<'a>>,
) -> Table<'a, Vec<Column<'a>>> {
    Table {
        prefix,
        columns,
        nested: false,
    }
}

impl<C> Table<'_, C> {
    pub const fn nested(mut self) -> Self {
        self.nested = true;
        self
    }
}

impl<const N: usize> DataTable<'_, N> {
    pub fn row(&self, base: El, cells: [El; N]) -> El {
        self.line(base, cells)
    }

    /// Keep the last cell's controls outside the row's navigation target.
    pub fn row_with_action(&self, navigation: El, cells: [El; N]) -> El {
        let mut cells: Vec<El> = self.cells(cells).collect();
        let action = cells.pop();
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
}

impl<'a, C: AsRef<[Column<'a>]>> Table<'a, C> {
    fn cells(&self, cells: impl IntoIterator<Item = El>) -> impl Iterator<Item = El> {
        let columns = self.columns.as_ref().iter();
        columns.zip(cells).map(|(column, cell)| column.size(cell))
    }

    fn frame(&self, base: El) -> El {
        base.w_full().px(INSET).gap(GAP)
    }

    /// A row with one of `cells` for each column.
    pub fn line(&self, base: El, cells: impl IntoIterator<Item = El>) -> El {
        self.frame(base).children(self.cells(cells))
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
        self.card(self.body(rows, theme), BodyLayout::Rows, Some(state), theme)
    }

    /// Like [`Self::build`], for a table that is no part of a page of the app: the tab doesn't keep
    /// how far it is scrolled sideways.
    pub fn build_apart(&self, rows: impl IntoIterator<Item = El>, theme: &UsineTheme) -> El {
        self.card(self.body(rows, theme), BodyLayout::Rows, None, theme)
    }

    fn body(&self, rows: impl IntoIterator<Item = El>, theme: &UsineTheme) -> El {
        let rows = rows.into_iter().enumerate();
        col()
            .w_full()
            .children(rows.map(|(i, r)| self.indexed_row(i, r, theme)))
    }

    /// The body owns vertical scrolling, so the header stays visible above virtual rows.
    pub fn sticky(&self, body: El, state: &AppState, theme: &UsineTheme) -> El {
        self.card(body, BodyLayout::Scrolling, Some(state), theme)
    }

    fn card(
        &self,
        body: El,
        layout: BodyLayout,
        state: Option<&AppState>,
        theme: &UsineTheme,
    ) -> El {
        let radius = if self.nested {
            theme.kit.radius.sm
        } else {
            theme.kit.radius.md
        };
        let columns = self.columns.as_ref();
        let labels = columns.iter().map(|column| {
            let CustomColumn { title, align, .. } = column.parts();
            text(title)
                .font(theme.kit.ty.small_medium)
                .color(theme.ink(theme.colors.text_muted))
                .align(align)
        });
        let header = self
            .line(row().center_y(), labels)
            .key(format!("{}-table-header", self.prefix))
            .h(32.0)
            .shrink_by(0.0)
            .corners(inset_header_corners(radius))
            .fill(theme.colors.surface.alpha(0.32))
            .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);

        let mut content = table_content(columns.iter().map(|column| column.parts().width))
            .child(header)
            .child(body);
        let area = format!("{}-table-x-scroll", self.prefix);
        let viewport = row().key(area.clone()).w_full().scroll_x();
        let mut viewport = match state {
            Some(state) => super::keep_scroll(viewport, &area, state),
            None => viewport,
        };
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
