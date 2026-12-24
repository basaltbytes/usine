//! Where the scrolling areas of a tab are. Rune forgets the position of an area that leaves the
//! screen.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;

use rune::{ElementInfo, ScrollPos, ScrollSource, Tx};

use crate::state::{AppState, Route, TaskTab};
use crate::ui::task_detail;

/// How far two positions can be apart and still be the same, in points.
const SAME: f32 = 0.5;

#[derive(Clone, Copy, Debug)]
struct Area {
    at: [f32; 2],
    /// Whether the area has yet to get back to `at`: its content can come later.
    waiting: bool,
}

/// A row of a virtual list, which has no position of its own to keep.
#[derive(Clone, Debug)]
struct Row {
    path: String,
    /// The distance from the top of the area to the top of the row.
    at: f32,
    waiting: bool,
}

#[derive(Debug, Default)]
struct Store {
    areas: RefCell<BTreeMap<String, Area>>,
    row: RefCell<Option<Row>>,
    /// Whether a position changed since the tabs were saved.
    changed: Cell<bool>,
}

/// The positions of one tab. Clones share them, because an area reports its position while the
/// state can't change.
#[derive(Clone, Debug, Default)]
pub(crate) struct Offsets(Rc<Store>);

impl Offsets {
    pub(super) fn new(positions: BTreeMap<String, [f32; 2]>) -> Self {
        let areas = positions.into_iter().map(|(key, at)| {
            let finite = at.map(|v| if v.is_finite() { v.max(0.0) } else { 0.0 });
            let area = Area {
                at: finite,
                waiting: false,
            };
            (key, area)
        });
        Self(Rc::new(Store {
            areas: RefCell::new(areas.collect()),
            ..Store::default()
        }))
    }

    pub(super) fn positions(&self) -> BTreeMap<String, [f32; 2]> {
        let areas = self.0.areas.borrow();
        areas
            .iter()
            .map(|(key, area)| (key.clone(), area.at))
            .collect()
    }

    pub(super) fn saved(&self) {
        self.0.changed.set(false);
    }

    pub(super) fn changed(&self) -> bool {
        self.0.changed.get()
    }

    /// Keeps what the area `key` reports. An area has no position to keep while it is where it
    /// opens: at its start, or at its end when it `follows_end`, to go on with what comes next.
    pub(crate) fn keeper(&self, key: &str, follows_end: bool) -> impl Fn(ScrollPos) + 'static {
        let (offsets, key) = (self.clone(), key.to_owned());
        move |pos| offsets.report(&key, &pos, follows_end)
    }

    fn report(&self, key: &str, pos: &ScrollPos, follows_end: bool) {
        let mut areas = self.0.areas.borrow_mut();
        let clamped = |at: [f32; 2]| [0, 1].map(|axis| at[axis].clamp(0.0, pos.max[axis].max(0.0)));
        let kept = areas.get_mut(key);
        match pos.source {
            // A page that is still short while it loads can't be at the position yet.
            ScrollSource::None => {
                let opened_at_top = |area: &Area| {
                    !follows_end
                        && !area.waiting
                        && pos.offset == [0.0, 0.0]
                        && clamped(area.at) == area.at
                };
                if kept.is_some_and(|area| opened_at_top(area)) {
                    areas.remove(key);
                }
                return;
            }
            ScrollSource::Programmatic => {
                if let Some(area) = kept.filter(|area| area.waiting) {
                    area.waiting = !same(pos.offset, area.at);
                    if follows_end || same(pos.offset, clamped(area.at)) {
                        return;
                    }
                }
            }
            _ => {}
        }
        let at = clamped(pos.offset);
        let opens_here = if follows_end {
            pos.max[1] - at[1] < 1.0
        } else {
            at == [0.0, 0.0]
        };
        if opens_here {
            areas.remove(key);
        } else {
            areas.insert(key.to_owned(), Area { at, waiting: false });
        }
        self.0.changed.set(true);
    }

    /// Asks for every position, so that the next frame shows the page where it was.
    pub(super) fn restore(&self, diff_shown: bool, tx: &mut Tx) {
        for area in self.0.areas.borrow_mut().values_mut() {
            area.waiting = true;
        }
        if let Some(row) = &mut *self.0.row.borrow_mut() {
            row.waiting = true;
        }
        self.ask_again(diff_shown, tx);
    }

    /// Asks for the positions that the areas haven't reached yet. A row is reached as soon as its
    /// list is there.
    pub(super) fn ask_again(&self, diff_shown: bool, tx: &mut Tx) {
        for (key, area) in self.0.areas.borrow().iter() {
            if area.waiting {
                tx.scroll_to_instant(key.clone(), area.at[0], area.at[1]);
            }
        }
        if diff_shown
            && let Some(row) = &mut *self.0.row.borrow_mut()
            && std::mem::take(&mut row.waiting)
        {
            tx.scroll_key_to(row.path.clone(), row.at);
        }
    }

    /// Keeps only what `elements`, the page as it was last on screen, still shows. `diff` is the
    /// key of the diff on the page.
    fn leave(&self, elements: &[ElementInfo], diff: Option<&str>) {
        let shown = |key: &str| {
            let mut elements = elements.iter().filter(|element| !element.exiting);
            elements.any(|element| element.key.as_deref() == Some(key))
        };
        let mut areas = self.0.areas.borrow_mut();
        areas.retain(|key, area| area.waiting || shown(key));
        *self.0.row.borrow_mut() = diff.and_then(|diff| top_row(elements, diff));
    }
}

pub(super) struct PagePositions {
    offsets: Offsets,
    /// The key of the diff on the page.
    diff: Option<String>,
}

fn same(a: [f32; 2], b: [f32; 2]) -> bool {
    (a[0] - b[0]).abs() < SAME && (a[1] - b[1]).abs() < SAME
}

/// The first row that crosses the top of the diff, or `None` while the diff is at its start.
fn top_row(elements: &[ElementInfo], diff: &str) -> Option<Row> {
    // Rune puts an area with a scroll bar in one more element, so only its own end is known.
    let within = format!("/{diff}/");
    let inside = elements.iter().filter(|element| !element.exiting);
    let inside: Vec<_> = inside
        .filter_map(|element| Some((element.path.split_once(&within)?.1, element.rect)))
        .collect();
    let (_, [_, top, _, _]) = inside
        .iter()
        .find(|(path, _)| *path == "scroll" || path.ends_with("/scroll"))?;
    let row_of = |path: &'_ str| {
        let (_, row) = path.split_once("scroll/rows/")?;
        (!row.contains('/')).then(|| row.to_owned())
    };
    let (row, at) = inside
        .iter()
        .filter_map(|(path, rect)| Some((row_of(path)?, rect)))
        .filter(|(_, [_, y, _, height])| y + height > top + SAME)
        .map(|(row, [_, y, _, _])| (row, y - top))
        .min_by(|(_, a), (_, b)| a.total_cmp(b))?;
    Some(Row {
        path: format!("{diff}/{row}"),
        at,
        waiting: false,
    })
}

impl AppState {
    /// The positions of the page on screen.
    pub(crate) fn offsets(&self) -> Offsets {
        let tab = self.workspace.selected_tab();
        tab.map(|tab| tab.offsets.clone()).unwrap_or_default()
    }

    /// The key of the diff on screen, if the task shows its **Files** and they are loaded.
    fn diff_on_screen(&self) -> Option<String> {
        let task = self.active_task.as_ref()?;
        let view = task.task.as_ref()?;
        let files = matches!(self.route, Route::TaskDetail { .. })
            && task_detail::resolve_active_tab(view, task.active_tab) == TaskTab::Files;
        let pull = files.then(|| task_detail::files::shown_pull_request(view, task))??;
        task.pr_diff_states
            .contains_key(&pull.number)
            .then(|| task_detail::files::diff_key(pull.number))
    }

    /// What has to be read from the screen when the page on it leaves.
    pub(super) fn page_positions(&self) -> PagePositions {
        PagePositions {
            offsets: self.offsets(),
            diff: self.diff_on_screen(),
        }
    }

    /// Reads the positions of the page that this handler left, and puts the next page where it was.
    /// A page that couldn't reach its positions before its data came gets there now.
    pub(super) fn sync_positions(&mut self, tx: &mut Tx) {
        if let Some(PagePositions { offsets, diff }) = self.workspace.left.take() {
            tx.read_elements(move |_: &mut AppState, elements, _| {
                offsets.leave(elements, diff.as_deref());
            });
        }
        let diff_shown = self.diff_on_screen().is_some();
        if std::mem::take(&mut self.workspace.restore_positions) {
            self.offsets().restore(diff_shown, tx);
        } else {
            self.offsets().ask_again(diff_shown, tx);
        }
    }
}
