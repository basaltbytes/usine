use rune::{Align, El, col, row, text};

use super::inset_header_corners;
use crate::theme::UsineTheme;

const INSET: f32 = 12.0;
const GAP: f32 = 12.0;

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

    pub fn cells(&self, cells: [El; N]) -> [El; N] {
        let mut index = 0;
        cells.map(|cell| {
            let column = self.columns[index];
            index += 1;
            column.size(cell)
        })
    }

    pub fn row(&self, base: El, cells: [El; N]) -> El {
        base.w_full().px(INSET).gap(GAP).children(self.cells(cells))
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

    pub fn build(&self, rows: impl IntoIterator<Item = El>, theme: &UsineTheme) -> El {
        let body = col().w_full().children(
            rows.into_iter()
                .enumerate()
                .map(|(i, r)| self.indexed_row(i, r, theme)),
        );
        self.card(body, false, theme)
    }

    /// The body owns vertical scrolling, so the header stays visible above virtual rows.
    pub fn sticky(&self, body: El, theme: &UsineTheme) -> El {
        self.card(body, true, theme)
    }

    fn card(&self, body: El, sticky: bool, theme: &UsineTheme) -> El {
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
                .color(theme.colors.subtext0)
                .align(align)
        });
        let header = self
            .row(row().center_y(), labels)
            .key(format!("{}-table-header", self.prefix))
            .h(32.0)
            .shrink_by(0.0)
            .corners(inset_header_corners(radius))
            .fill(theme.colors.surface0.alpha(0.32))
            .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);

        let minimum = 2.0 * INSET
            + GAP * (N - 1) as f32
            + self.columns.into_iter().map(Column::width).sum::<f32>();
        // An automatic width in scroll_x expands to the longest unwrapped value.
        let mut content = col()
            .grow(1.0)
            .w(0.0)
            .min_w(minimum)
            .child(header)
            .child(body);
        let mut viewport = row()
            .key(format!("{}-table-x-scroll", self.prefix))
            .w_full()
            .scroll_x();
        let mut card = col()
            .key(format!("{}-table", self.prefix))
            .w_full()
            .radius(radius)
            .fill(theme.colors.mantle)
            .border_layout()
            .border(1.0, theme.colors.border_subtle)
            .clip_soft(0.0);
        if sticky {
            content = content.h_full().min_h(0.0);
            viewport = viewport.grow(1.0).min_h(0.0);
            card = card.grow(1.0).min_h(0.0);
        }
        card.child(viewport.child(content))
    }
}
