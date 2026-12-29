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
    key: String,
    /// The distance from the top of the diff to the top of the row. Negative for a row that is cut.
    at: f32,
}

#[derive(Debug)]
struct DiffRow {
    row: Row,
    /// Whether the diff has yet to get back to `row`: it is off the screen, or not loaded.
    waiting: bool,
}

#[derive(Debug, Default)]
struct Store {
    areas: RefCell<BTreeMap<String, Area>>,
    /// By the key of the diff. A task has one for each pull request and each range of an
    /// attempt.
    rows: RefCell<BTreeMap<String, DiffRow>>,
    /// Whether a position changed since the tabs were saved.
    changed: Cell<bool>,
}

/// The positions of one tab. Clones share them, because an area reports its position while the
/// state can't change.
#[derive(Clone, Debug, Default)]
pub(crate) struct Offsets(Rc<Store>);

impl Offsets {
    pub(super) fn new(positions: BTreeMap<String, [f32; 2]>, rows: BTreeMap<String, Row>) -> Self {
        let areas = positions.into_iter().map(|(key, at)| {
            let finite = at.map(|v| if v.is_finite() { v.max(0.0) } else { 0.0 });
            let area = Area {
                at: finite,
                waiting: false,
            };
            (key, area)
        });
        let rows = rows.into_iter().filter(|(_, row)| row.at.is_finite());
        let rows = rows.map(|(diff, row)| (diff, DiffRow { row, waiting: true }));
        Self(Rc::new(Store {
            areas: RefCell::new(areas.collect()),
            rows: RefCell::new(rows.collect()),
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

    pub(super) fn rows(&self) -> BTreeMap<String, Row> {
        let rows = self.0.rows.borrow();
        rows.iter()
            .map(|(diff, kept)| (diff.clone(), kept.row.clone()))
            .collect()
    }

    /// Notes that the diff on screen scrolled. It tells no position: see
    /// [`AppState::with_positions`].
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
        for kept in self.0.rows.borrow_mut().values_mut() {
            kept.waiting = true;
        }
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
        if let Some(diff) = diff
            && let Some(kept) = self.0.rows.borrow_mut().get_mut(diff)
            && std::mem::take(&mut kept.waiting)
        {
            tx.scroll_key_to(format!("{diff}/{}", kept.row.key), kept.row.at);
        }
    }

    fn row_waits_for(&self, diff: &str) -> bool {
        let rows = self.0.rows.borrow();
        rows.get(diff).is_some_and(|kept| kept.waiting)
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
        let mut rows = self.0.rows.borrow_mut();
        if rows.get(diff).is_none_or(|kept| kept.row != row) {
            let waiting = false;
            rows.insert(diff.to_owned(), DiffRow { row, waiting });
            self.0.changed.set(true);
        }
    }

    /// Keeps the row of a diff that leaves the screen, for when it comes back.
    fn leave_diff(&self, elements: &[ElementInfo], diff: &str) {
        self.keep_row(elements, diff);
        if let Some(kept) = self.0.rows.borrow_mut().get_mut(diff) {
            kept.waiting = true;
        }
    }

    /// Keeps only the areas that `elements`, the page as it was last on screen, still shows.
    fn leave_areas(&self, elements: &[ElementInfo]) {
        let shown = |key: &str| {
            let mut elements = elements.iter().filter(|element| !element.exiting);
            elements.any(|element| element.key.as_deref() == Some(key))
        };
        let mut areas = self.0.areas.borrow_mut();
        areas.retain(|key, area| area.waiting || shown(key));
    }

    fn is(&self, other: &Self) -> bool {
        Rc::ptr_eq(&self.0, &other.0)
    }
}

/// A page as the window draws it.
#[derive(Clone)]
pub(super) struct DrawnPage {
    offsets: Offsets,
    /// The key of the diff on the page.
    diff: Option<String>,
    /// Whether an error or a placeholder takes the place of the page.
    replaced: bool,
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
    Some(Row { key: row, at })
}

impl AppState {
    /// The positions of the page on screen.
    pub(crate) fn offsets(&self) -> Offsets {
        let tab = self.workspace.selected_tab();
        tab.map(|tab| tab.offsets.clone()).unwrap_or_default()
    }

    /// The key of the diff on screen, if the task shows its **Files** and they are loaded.
    fn diff_key_on_screen(&self) -> Option<String> {
        let task = self.active_task.as_ref()?;
        let view = task.shown_task()?;
        let files = matches!(self.route, Route::TaskDetail { .. })
            && task_detail::resolve_active_tab(view, task.active_tab) == TaskTab::Files;
        files.then(|| task_detail::files::shown_diff_key(view, task))?
    }

    fn page_to_draw(&self) -> DrawnPage {
        DrawnPage {
            offsets: self.offsets(),
            diff: self.diff_key_on_screen(),
            replaced: matches!(self.route, Route::TaskDetail { .. })
                && self
                    .active_task
                    .as_ref()
                    .is_none_or(|task| task.shown_task().is_none()),
        }
    }

    /// Whether the content of the page is back after an error or a placeholder.
    fn page_is_back(&self) -> bool {
        let drawn = self.workspace.drawn.borrow();
        drawn.as_ref().is_some_and(|drawn| {
            let next = self.page_to_draw();
            drawn.replaced && !next.replaced && drawn.offsets.is(&next.offsets)
        })
    }

    /// Notes which page the window draws now, so that its positions are read before it leaves.
    pub(crate) fn note_drawn_page(&self) {
        self.workspace.drawn.replace(Some(self.page_to_draw()));
    }

    /// Whether the page that the window drew last, or its diff, gives way to another one.
    fn leaves_drawn_page(&self) -> bool {
        let drawn = self.workspace.drawn.borrow();
        drawn.as_ref().is_some_and(|drawn| {
            let next = self.page_to_draw();
            !drawn.offsets.is(&next.offsets) || drawn.diff != next.diff
        })
    }

    /// Reads the positions of the page that this handler left, and puts the next page where it was.
    /// A page that couldn't reach its positions before its data came gets there now.
    pub(super) fn sync_positions(&mut self, tx: &mut Tx) {
        if self.leaves_drawn_page() {
            self.with_positions(tx, |_, _| {});
        }
        let diff = self.diff_key_on_screen();
        let back = self.page_is_back();
        if std::mem::take(&mut self.workspace.restore_positions) || back {
            self.offsets().restore(diff.as_deref(), tx);
        } else {
            self.offsets().ask_again(diff.as_deref(), tx);
        }
    }

    /// Shows the element `key` near the top of the page that this handler opened, in place of the
    /// position that the page had.
    pub(crate) fn scroll_page_to(&mut self, key: &str, tx: &mut Tx) {
        /// Above the element, in points.
        const GAP: f32 = 16.0;
        self.workspace.restore_positions = false;
        tx.scroll_key_to(key, GAP);
    }

    /// Whether the page changed since its positions were asked for, without [`Self::sync_positions`]:
    /// a dialog that closes with Escape selects a tab, and a control of a task shows another diff.
    pub(super) fn positions_wait(&self) -> bool {
        self.workspace.restore_positions
            || self.leaves_drawn_page()
            || self
                .diff_key_on_screen()
                .is_some_and(|diff| self.offsets().row_waits_for(&diff))
    }

    /// Runs `then` once the positions of the page that the window drew last are known. A handler
    /// can read them only after it ends. When the page stays and has no diff, they are known
    /// already, and `then` runs at once.
    pub(in crate::state) fn with_positions(
        &mut self,
        tx: &mut Tx,
        then: impl FnOnce(&mut Self, &mut Tx) + 'static,
    ) {
        let drawn = self.workspace.drawn.borrow().clone();
        let next = self.page_to_draw();
        let Some(DrawnPage {
            offsets,
            diff,
            replaced,
        }) = drawn.filter(|drawn| drawn.diff.is_some() || !drawn.offsets.is(&next.offsets))
        else {
            return then(self, tx);
        };
        let page_leaves = !offsets.is(&next.offsets);
        let diff_leaves = page_leaves || diff != next.diff;
        tx.read_elements(move |state: &mut Self, elements, tx| {
            if page_leaves && !replaced {
                offsets.leave_areas(elements);
            }
            match diff {
                Some(diff) if diff_leaves => offsets.leave_diff(elements, &diff),
                Some(diff) => offsets.keep_row(elements, &diff),
                None => {}
            }
            then(state, tx);
        });
    }
}
