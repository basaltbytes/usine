//! The ages that cards show, in a window that draws only when something wakes it.

use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;

use chrono::{DateTime, Utc};

use super::super::display::rest;
use super::*;
use crate::plugins::snapshots::Snapshots;

pub(super) type Clock = Rc<Cell<DateTime<Utc>>>;

/// A window with nothing on its page but the cards `ids` of `slots`, which read the time from the
/// clock.
pub(super) fn mount_with_clock(
    ids: &[&str],
    slots: &str,
    start: DateTime<Utc>,
) -> (Runtime<AppState>, Clock) {
    let clock = Rc::new(Cell::new(start));
    let read = Rc::clone(&clock);
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        state.desk_loaded = true;
        state.deterministic_now_ms = None;
        let mut snapshots = Snapshots::default();
        snapshots.clock = Rc::new(move || read.get());
        state.desktop_plugins.snapshots = Rc::new(snapshots);
        state.take_plugin_files(all(vec![draws(ids, slots)], &[]));
    });
    let cards: Vec<_> = ids.iter().map(|id| format!("builds.{id}")).collect();
    configure(&mut rt, json!({}), json!({ "overview": cards }));
    rt.update(|state, _| {
        // Their clocks would wake the window too.
        state.desk.running.clear();
        state.desk.polls.clear();
        state.desktop_plugins.stale = true;
    });
    wait(&mut rt, 1.0);
    (rt, clock)
}

/// Lets the window sleep until something wakes it, and draws the frame that is due then.
pub(super) fn sleep(rt: &mut Runtime<AppState>, clock: &Clock) -> Duration {
    let sleep = rest(rt).expect("a wake for an age");
    clock.set(clock.get() + sleep);
    rt.frame(sleep.as_secs_f64());
    rt.frame(FRAME);
    sleep
}

/// Catches an age that stays because nothing wakes the window, one that the app looks for in
/// another card, and one in a node that the engine keeps after a press. Each card shows its age
/// only in one way, and no two change at the same time.
#[test]
fn each_age_changes_when_it_is_due() {
    let start: DateTime<Utc> = "2026-12-26T21:05:00Z".parse().expect("a time");
    let slots = r#"let presses = 0;
const age = (second) => format.relativeTime(`2026-12-26T21:04:${second}Z`);
export default definePlugin({ slots: { overview: {
  text: () => { console.log("text"); return ui.text(age(10)); },
  row: () => { console.log("row"); return ui.virtualList({ count: 1, version: 1,
    renderRow: () => ui.text(age(20)) }); },
  key: () => { console.log("key"); return ui.virtualList({ count: 1, version: 1,
    rowKey: () => age(30), renderRow: () => ui.text("Row") }); },
  kept: () => { console.log("kept"); return ui.col([
    ui.button("Press", { key: "press", onPress: () => { presses += 1; } }),
    ui.text(presses),
    ...ui.each([1], (n) => n, (n) => n, () => ui.text(age(40))),
  ]); },
} } });"#;
    let ids = ["text", "row", "key", "kept"];
    let (mut rt, clock) = mount_with_clock(&ids, slots, start);
    rt.click("press");
    rt.frame(FRAME);
    assert_eq!(texts(&rt, "builds.kept")[2], "1");

    let shown = |rt: &Runtime<AppState>| {
        ["text", "row", "kept"].map(|card| {
            let texts = texts(rt, &format!("builds.{card}"));
            texts.last().expect("a text").clone()
        })
    };
    let (old, new) = ("just now", "1m ago");
    assert_eq!(shown(&rt), [old, old, old]);
    for (card, expected) in [
        ("text", [new, old, old]),
        ("row", [new, new, old]),
        ("key", [new, new, old]),
        ("kept", [new, new, new]),
    ] {
        rt.state.desktop_plugins.clear_log("builds");
        let slept = sleep(&mut rt, &clock);
        assert!(slept <= Duration::from_secs(10), "{card}: {slept:?}");
        assert_eq!(shown(&rt), expected, "{card}");
        assert_eq!(log(&rt, "builds"), [card]);
    }
}
