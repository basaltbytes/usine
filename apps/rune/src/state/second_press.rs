//! The second press of a double click on a control that opens a page. The pages swap between the
//! two presses, so without this the second one acts on whatever the new page has at that place.

use std::cell::Cell;

use rune::{Tx, WakeKey};

use super::{AppState, Route, TabId};

const WAKE: WakeKey = WakeKey::new(0x7072_6573);
/// How far apart the two presses of a double click can be along each axis, in points: 4, and a little
/// more. Rune rounds the edges of an element to 1/64 of a point and gives it no press on its right or
/// bottom edge, so a reach of 4 would leave out a press exactly 4 points away.
pub(crate) const REACH: f32 = 4.0 + 1.0 / 32.0;
/// Until the window tells the system's double-click time, in seconds.
const DEFAULT_INTERVAL: f64 = 0.5;

struct Press {
    /// In seconds. `NEG_INFINITY` once a key was pressed since.
    at: f64,
    /// In window points.
    point: [f32; 2],
    /// The page that was on screen.
    tab: TabId,
    page: Route,
}

pub struct SecondPress {
    interval: Cell<f64>,
    last: Option<Press>,
}

impl Default for SecondPress {
    fn default() -> Self {
        Self {
            interval: Cell::new(DEFAULT_INTERVAL),
            last: None,
        }
    }
}

impl SecondPress {
    /// Sets the longest time between the two presses of a double click, in seconds.
    pub fn set_interval(&self, seconds: f64) {
        self.interval.set(seconds);
    }

    fn ends(&self, press: &Press) -> f64 {
        press.at + self.interval.get()
    }
}

impl AppState {
    /// The last press, if another page came on screen since.
    fn press_of_page_before(&self) -> Option<&Press> {
        let press = self.second_press.last.as_ref()?;
        (press.tab != self.workspace.selected() || press.page != self.route).then_some(press)
    }

    /// Where a press does nothing now, because a press there just changed the page.
    pub(crate) fn dead_point(&self) -> Option<[f32; 2]> {
        let press = self.press_of_page_before()?;
        (self.last_clock < self.second_press.ends(press)).then_some(press.point)
    }

    /// Notes a press at `point`, before the control there handles it.
    pub(crate) fn note_press(&mut self, point: [f32; 2], tx: &mut Tx) {
        let dead = self.dead_point();
        let near = |dead: [f32; 2]| {
            (dead[0] - point[0]).abs() <= REACH && (dead[1] - point[1]).abs() <= REACH
        };
        if self.press_of_page_before().is_none() {
            // The window looks the same.
            tx.live_only();
        } else if dead.is_some_and(near) {
            tracing::info!("Ignored the second press of a double click that changed the page");
            tx.live_only();
            return;
        }
        self.second_press.last = Some(Press {
            at: tx.clock(),
            point,
            tab: self.workspace.selected(),
            page: self.route.clone(),
        });
    }

    /// Ends the double-click time, because a key was pressed. The page on screen takes the next press
    /// at once.
    pub(crate) fn end_second_press(&mut self, tx: &mut Tx) {
        if self.press_of_page_before().is_none() {
            self.second_press.last = None;
        } else if let Some(press) = &mut self.second_press.last {
            press.at = f64::NEG_INFINITY;
            // The view can still have the dead point, and a key that nothing handles doesn't build it
            // again. The poll does, in the frame of this key. The press stays until then, also when
            // more keys come before it.
            tx.request_poll();
        }
    }

    /// Returns whether the view must be built again, because the double-click time ended.
    pub(crate) fn poll_second_press(&mut self, now: f64, tx: &mut Tx) -> bool {
        let Some(press) = self.press_of_page_before() else {
            return false;
        };
        let ends = self.second_press.ends(press);
        if now < ends {
            tx.wake_at_key(WAKE, ends);
            return false;
        }
        self.second_press.last = None;
        true
    }
}
