//! The time of a card and its rows, and what the app does after it is over.

use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use super::super::super::watchdog::Watchdog;
use super::super::watch::eventually;
use super::*;

/// The code of cards that work for `busy(ms)` once three runs failed.
const BUSY: &str = r#"const busy = (ms) => {
  if (!slow()) return;
  console.log("works");
  const end = Date.now() + ms;
  while (Date.now() < end) {}
};
let isSlow = false;
const slow = () => isSlow;
const read = () => { isSlow = data.overview()?.recentRuns.length === 3; };
"#;

/// A window whose cards aren't slow yet, and how often a script woke it.
fn mount_with_waker(ids: &[&str], slots: &str) -> (Runtime<AppState>, Arc<AtomicUsize>) {
    let wakes = Arc::new(AtomicUsize::new(0));
    let woken = Arc::clone(&wakes);
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        state.desk_loaded = true;
        let wake = move || {
            woken.fetch_add(1, Ordering::Relaxed);
        };
        state.desktop_plugins.attach(Arc::new(wake), None);
        state.take_plugin_files(all(vec![draws(ids, slots)], &[]));
    });
    frame(&mut rt);
    assert_eq!(status(&rt, "builds"), Status::On);
    (rt, wakes)
}

/// Draws the one frame in which the cards get slow.
fn slow_down(rt: &mut Runtime<AppState>) {
    let three = desk(rt, 3);
    rt.update(|state, tx| state.apply_backend_event(BackendEvent::DeskLoaded(three), tx));
    rt.frame(FRAME);
}

/// Catches cards that hold the window together with many draws, rows, or keys, each of which is
/// short enough, and a script that goes on after that until something else wakes the window.
#[test]
fn the_draws_the_rows_and_the_keys_of_a_frame_share_the_limit() {
    let row = "ui.box({ h: 24 }, [ui.text(at)])";
    let list = |fields: &str| {
        format!(
            "() => {{ read(); return ui.virtualList({{ count: 8, estimatedRowHeight: 24, {fields} }}); }}"
        )
    };
    let rows = list(&format!("renderRow: (at) => {{ busy(28); return {row}; }}"));
    let keys = list(&format!(
        "rowKey: (at) => {{ busy(28); return at; }}, renderRow: (at) => {row}"
    ));
    let draw = "() => { read(); busy(56); return ui.text(\"Card\"); }".to_owned();
    // The app asks for many keys in one call, which has only the time that the draw left.
    let draw_and_keys = keys.replacen("read();", "read(); busy(56);", 1);
    // Each limit is that of the calls that begin within 100 ms.
    for (what, cards, most) in [
        ("rows", vec![rows], 4),
        ("keys", vec![keys], 4),
        ("a draw and its keys", vec![draw_and_keys], 3),
        ("draws", vec![draw.clone(), draw.clone(), draw], 2),
    ] {
        let ids = &["a", "b", "c"][..cards.len()];
        let cards = ids.iter().zip(&cards);
        let cards: Vec<_> = cards.map(|(id, draw)| format!("{id}: {draw}")).collect();
        let slots = format!(
            "{BUSY}export default definePlugin({{ slots: {{ overview: {{ {} }} }} }});",
            cards.join(", ")
        );
        let (mut rt, wakes) = mount_with_waker(ids, &slots);
        wakes.store(0, Ordering::Relaxed);
        slow_down(&mut rt);
        let worked = log(&rt, "builds").len();
        assert!((1..=most).contains(&worked), "{what}: {worked} calls");
        assert!(wakes.load(Ordering::Relaxed) > 0, "{what}: no wake");

        rt.frame(FRAME);
        assert_eq!(status(&rt, "builds"), Status::Error, "{what}");
        assert_eq!(
            texts(&rt, "builds.a")[1],
            "Builds: Stopped: it ran for too long",
            "{what}"
        );
    }
}

/// Catches a row that fails after the draw and whose error shows only once something else wakes
/// the window.
#[test]
fn a_row_that_fails_wakes_the_window() {
    let slots = format!(
        "{BUSY}export default definePlugin({{ slots: {{ overview: {{ a: () => {{
  read();
  return ui.virtualList({{ count: 1, renderRow: () => (slow() ? missing : ui.text(\"Row\")) }});
}} }} }} }});"
    );
    let (mut rt, wakes) = mount_with_waker(&["a"], &slots);
    wakes.store(0, Ordering::Relaxed);
    slow_down(&mut rt);
    assert!(wakes.load(Ordering::Relaxed) > 0);
    rt.frame(FRAME);
    let shown = texts(&rt, "builds.a");
    assert!(shown[1].ends_with("missing is not defined"), "{shown:?}");
}

/// Catches a row that blocks the window at every launch, because nothing notes which script it is.
#[test]
fn a_row_that_blocks_the_window_is_noted() {
    let folder = tempfile::tempdir().expect("a folder");
    let note = folder.path().join("blocked.json");
    let slots = format!(
        "{BUSY}export default definePlugin({{ slots: {{ overview: {{ a: () => {{
  read();
  return ui.virtualList({{ count: 1, renderRow: () => {{ busy(1000); return ui.text(\"Row\"); }} }});
}} }} }} }});"
    );
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        state.desk_loaded = true;
        let watchdog = Watchdog::with_limit(note.clone(), Duration::from_millis(60));
        state.desktop_plugins.watchdog = Some(Rc::new(watchdog));
        state.take_plugin_files(all(vec![draws(&["a"], &slots)], &[]));
    });
    frame(&mut rt);
    slow_down(&mut rt);
    eventually(|| note.exists().then_some(()));
}
