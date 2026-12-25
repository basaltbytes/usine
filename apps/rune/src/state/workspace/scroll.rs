//! Where the scrolling areas of a tab are. Rune forgets the position of an area that leaves the
//! screen.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;

use rune::{ElementInfo, ScrollPos, ScrollSource, Tx};
use serde::{Deserialize, Serialize};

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

/// The first row in sight of a diff, which has no position of its own to keep.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Row {
    /// The key of the diff, a slash, and the key of the row.
    key: String,
    /// The distance from the top of the diff to the top of the row. Negative for a row that is cut.
    at: f32,
}

impl Row {
    fn is_in(&self, diff: &str) -> bool {
        self.key.split_once('/').is_some_and(|(of, _)| of == diff)
    }
}

#[derive(Debug, Default)]
struct Store {
    areas: RefCell<BTreeMap<String, Area>>,
    row: RefCell<Option<Row>>,
    /// Whether the diff has yet to get back to `row`: it can load later.
    row_waiting: Cell<bool>,
    /// Whether a position changed since the tabs were saved.
    changed: Cell<bool>,
}

/// The positions of one tab. Clones share them, because an area reports its position while the
/// state can't change.
#[derive(Clone, Debug, Default)]
pub(crate) struct Offsets(Rc<Store>);

impl Offsets {
    pub(super) fn new(positions: BTreeMap<String, [f32; 2]>, row: Option<Row>) -> Self {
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
            row: RefCell::new(row.filter(|row| row.at.is_finite())),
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

    pub(super) fn row(&self) -> Option<Row> {
        self.0.row.borrow().clone()
    }

    /// Notes that the diff on screen scrolled. It tells no position: see
    /// [`AppState::with_diff_row`].
    pub(crate) fn diff_moved(&self) {
        self.0.changed.set(true);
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
    pub(super) fn restore(&self, diff: Option<&str>, tx: &mut Tx) {
        for area in self.0.areas.borrow_mut().values_mut() {
            area.waiting = true;
        }
        self.0.row_waiting.set(self.0.row.borrow().is_some());
        self.ask_again(diff, tx);
    }

    /// Asks for the positions that the areas haven't reached yet. A row is reached as soon as its
    /// diff is there. `diff` is the key of the one on the page.
    pub(super) fn ask_again(&self, diff: Option<&str>, tx: &mut Tx) {
        for (key, area) in self.0.areas.borrow().iter() {
            if area.waiting {
                tx.scroll_to_instant(key.clone(), area.at[0], area.at[1]);
            }
        }
        if diff.is_some_and(|diff| self.row_waits_for(diff))
            && let Some(row) = self.row()
        {
            self.0.row_waiting.set(false);
            tx.scroll_key_to(row.key, row.at);
        }
    }

    fn row_waits(&self) -> bool {
        self.0.row_waiting.get()
    }

    fn row_waits_for(&self, diff: &str) -> bool {
        let row = self.0.row.borrow();
        self.row_waits() && row.as_ref().is_some_and(|row| row.is_in(diff))
    }

    /// Keeps the first row in sight of `diff`, unless `elements` don't show it.
    fn keep_row(&self, elements: &[ElementInfo], diff: &str) {
        // A diff that shows up at its top has not gone back to its row yet.
        if self.row_waits_for(diff) {
            return;
        }
        let Some(row) = top_row(elements, diff) else {
            return;
        };
        self.0.row_waiting.set(false);
        if self.0.row.replace(Some(row.clone())) != Some(row) {
            self.0.changed.set(true);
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
        match diff {
            Some(diff) => self.keep_row(elements, diff),
            None if !self.row_waits() => *self.0.row.borrow_mut() = None,
            None => {}
        }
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

/// The first row in sight of the diff, or `None` when `elements` don't show it.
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
        key: format!("{diff}/{row}"),
        at,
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
        let diff = self.diff_on_screen();
        if std::mem::take(&mut self.workspace.restore_positions) {
            self.offsets().restore(diff.as_deref(), tx);
        } else {
            self.offsets().ask_again(diff.as_deref(), tx);
        }
    }

    /// Whether the page changed since its positions were asked for, without [`Self::sync_positions`]:
    /// a dialog that closes with Escape selects a tab, and **Files** shows a diff.
    pub(super) fn positions_wait(&self) -> bool {
        let offsets = self.offsets();
        self.workspace.left.is_some()
            || self.workspace.restore_positions
            || offsets.row_waits()
                && self
                    .diff_on_screen()
                    .is_some_and(|diff| offsets.row_waits_for(&diff))
    }

    /// Runs `then` once the tab on screen knows the first row in sight of its diff. A handler can
    /// read it only after it ends, so without a diff `then` runs at once.
    pub(in crate::state) fn with_diff_row(
        &mut self,
        tx: &mut Tx,
        then: impl FnOnce(&mut Self, &mut Tx) + 'static,
    ) {
        let Some(diff) = self.diff_on_screen() else {
            return then(self, tx);
        };
        let offsets = self.offsets();
        tx.read_elements(move |state: &mut Self, elements, tx| {
            offsets.keep_row(elements, &diff);
            then(state, tx);
        });
    }
}
