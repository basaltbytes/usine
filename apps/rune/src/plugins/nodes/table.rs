//! The table. `ui.js` gives the cells of all rows one after another, an element for each column.

use rune::{Align, Cursor, El, Tx, col, row};
use rune_psychoscript::{Data, NodeArgs};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::flag;
use super::texts::in_height;
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::{Column, CustomColumn, plugin_table};

/// The smallest width of a column without one.
const MIN_WIDTH: f32 = 96.0;
const MAX_WIDTH: f64 = 10_000.0;
const MAX_GROW: f64 = 1_000.0;

/// `TableColumn` of the contract.
#[derive(Deserialize)]
struct Given {
    title: String,
    #[serde(default)]
    w: Value,
    #[serde(default)]
    grow: Value,
    #[serde(default)]
    align: Value,
}

impl Given {
    fn column(&self) -> Result<CustomColumn<'_>, String> {
        let refuse = |name: &str, allowed: &str| {
            let title = &self.title;
            format!("{name} of the column \"{title}\" must be {allowed}")
        };
        let number = |name: &str, value: &Value, most: f64| match value.as_f64() {
            None if value.is_null() => Ok(None),
            Some(value) if (1.0..=most).contains(&value) => Ok(Some(value as f32)),
            _ => Err(refuse(name, &format!("a number from 1 to {most}"))),
        };
        let width = number("w", &self.w, MAX_WIDTH)?;
        let grow = number("grow", &self.grow, MAX_GROW)?;
        let align = match self.align.as_str() {
            None if self.align.is_null() => Align::Start,
            Some("start") => Align::Start,
            Some("center") => Align::Center,
            Some("end") => Align::End,
            _ => return Err(refuse("align", "start, center, or end")),
        };
        Ok(CustomColumn {
            title: &self.title,
            width: width.unwrap_or(MIN_WIDTH),
            grow: grow.or_else(|| width.is_none().then_some(1.0)),
            align,
        })
    }
}

fn place(cell: El, align: Align) -> El {
    match align {
        Align::Center => cell.justify_center(),
        Align::End => cell.justify_end(),
        _ => cell,
    }
}

fn read<T: DeserializeOwned>(args: &NodeArgs, name: &str) -> Result<T, String> {
    let data = args.data(name).unwrap_or(Data::Nil);
    data.decode().map_err(|error| format!("{name}: {error}"))
}

pub(super) fn table(
    args: &NodeArgs,
    cells: Vec<El>,
    _: &str,
    theme: &UsineTheme,
) -> Result<El, String> {
    let given: Vec<Given> = read(args, "columns")?;
    // For each row, whether it has `onPress`.
    let pressable: Vec<bool> = read(args, "pressable")?;
    let columns = given.iter().map(Given::column);
    let columns = columns.collect::<Result<Vec<_>, _>>()?;
    let aligns: Vec<Align> = columns.iter().map(|column| column.align).collect();
    let columns = columns.into_iter().map(Column::Custom).collect();
    let mut table = plugin_table("plugin", columns);
    if flag(args, "nested")? {
        table = table.nested();
    }
    let press = args.press_later("onPress");
    let mut cells = cells.into_iter();
    let rows = (0i64..).zip(pressable).map(|(at, is_pressable)| {
        let line = aligns.iter().zip(cells.by_ref());
        let line: Vec<El> = line.map(|(align, cell)| place(cell, *align)).collect();
        let base = row().center_y().py(12.0);
        let base = match press.clone().filter(|_| is_pressable) {
            None => base,
            Some(press) => base
                .role("button")
                .focusable(true)
                .cursor(Cursor::Pointer)
                .hover_fill(theme.colors.hover_subtle)
                .on_press(move |state: &mut AppState, tx: &mut Tx| {
                    press.run(state, tx, vec![("row", Data::Integer(at))]);
                }),
        };
        table.line(base, line)
    });
    // The script's own key goes on the frame, so that the card keeps the one from the app.
    let table = col()
        .w_full()
        .min_w(0.0)
        .child(table.build_apart(rows, theme));
    in_height(args, table, theme)
}
