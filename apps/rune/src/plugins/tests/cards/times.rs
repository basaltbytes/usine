//! The times that the app counts in cards, in a window that draws only when something wakes it.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use rune::{KeyedWakeKind, Tx};

use super::super::display::rest;
use super::ages::{Clock, mount_with_clock, sleep};
use super::nodes::drawn;
use super::*;

const START: &str = "2026-12-26T21:05:00Z";

fn start() -> DateTime<Utc> {
    START.parse().expect("a time")
}

/// The plugin with the cards `ids` at [`START`]. In `cards`, `ago(5)` is the time five seconds
/// before.
fn mount_times(ids: &[&str], cards: &str) -> (Runtime<AppState>, Clock) {
    let slots = format!(
        "const ago = (seconds) => Date.parse(\"{START}\") - seconds * 1000;
let presses = 0;
export default definePlugin({{ slots: {{ overview: {{ {cards} }} }} }});"
    );
    let mounted = mount_with_clock(ids, &slots, start());
    assert_eq!(problem(&mounted.0, "builds"), None);
    mounted
}

/// What the card shows below its heading.
fn body(rt: &Runtime<AppState>, card: &str) -> Vec<String> {
    texts(rt, &format!("builds.{card}")).split_off(1)
}

fn clocks(rt: &Runtime<AppState>) -> usize {
    rt.state.desktop_plugins.clocks.active_count()
}

/// The wakes that the host of the scripts asks for in one frame, each after how long.
pub(super) fn wakes(rt: &mut Runtime<AppState>) -> Vec<Duration> {
    let now = rt.clock();
    let mut tx = Tx::at(now);
    rt.state.poll_scripts(now, &mut tx);
    let asked = tx.requested();
    let keyed = asked.keyed_wakes().filter_map(|wake| match wake.kind {
        KeyedWakeKind::Cancel => None,
        KeyedWakeKind::After(time) => Some(time),
        other => panic!("another kind of wake: {other:?}"),
    });
    asked.wakes().chain(keyed).collect()
}

/// Catches a clock that stands still, one that runs the script or builds the view again for each
/// second, a page that wakes the app for each of its clocks, and nodes with keys of their own that
/// share a clock.
#[test]
fn two_hundred_clocks_count_with_one_wake_a_second_and_no_call() {
    let (mut rt, clock) = mount_times(
        &["a"],
        "a: () => ui.col(Array.from({ length: 200 }, (_, at) => ui.elapsed(ago(at % 50), { key: at })))",
    );
    assert_eq!(body(&rt, "a")[..3], ["0s", "1s", "2s"]);
    rest(&mut rt);
    assert_eq!(clocks(&rt), 200);
    assert_eq!(wakes(&mut rt), [Duration::from_secs(1)]);
    let before = (calls(&rt, "builds"), rt.stats.rebuilds);
    for second in 1..=5 {
        let sleep = rest(&mut rt).expect("a wake for the clocks");
        assert_eq!(sleep.as_secs_f64().round(), 1.0);
        clock.set(clock.get() + chrono::TimeDelta::seconds(1));
        rt.frame(sleep.as_secs_f64());
        let shown = body(&rt, "a");
        assert_eq!(shown[0], format!("{second}s"));
        assert_eq!(shown[49], format!("{}s", 49 + second));
        assert_eq!(shown.len(), 200);
    }
    assert_eq!((calls(&rt, "builds"), rt.stats.rebuilds), before);
}

/// Catches cards, or nodes of one card, that share a clock because their nodes have the same key,
/// and a clock that stops because the card drew again without building its node.
#[test]
fn each_node_counts_from_its_own_start() {
    let (mut rt, clock) = mount_times(
        &["a", "b"],
        r#"a: () => ui.elapsed(ago(10), { key: "time" }),
  b: () => ui.col([
    ui.button(`Press ${presses}`, { key: "press", onPress: () => { presses += 1; } }),
    ui.row([ui.elapsed(ago(20), { key: "time" })]),
    ui.row([ui.elapsed(ago(30), { key: "time" })]),
    ...ui.each([40], (n) => n, (n) => n, (n) => ui.elapsed(ago(n))),
  ])"#,
    );
    assert_eq!(body(&rt, "a"), ["10s"]);
    assert_eq!(body(&rt, "b"), ["Press 0", "20s", "30s", "40s"]);
    for _ in 0..3 {
        rt.click("press");
        rt.frame(FRAME);
    }
    sleep(&mut rt, &clock);
    sleep(&mut rt, &clock);
    assert_eq!(body(&rt, "a"), ["12s"]);
    assert_eq!(body(&rt, "b"), ["Press 3", "22s", "32s", "42s"]);
}

/// Catches a clock that counts for another card than its own, and so stops when that one is hidden.
#[test]
fn a_clock_goes_on_when_another_card_is_hidden() {
    for (hidden, shown) in [("a", "b"), ("b", "a")] {
        let age = r#"() => ui.relativeTime(ago(300), { key: "time" })"#;
        let (mut rt, clock) = mount_times(
            &["a", "b"],
            &format!(r#"{hidden}: () => ui.elapsed(ago(1), {{ key: "time" }}), {shown}: {age}"#),
        );
        let layout = json!({ "overview": [format!("builds.{shown}")] });
        configure(&mut rt, json!({}), layout);
        let sleep = rest(&mut rt).expect("a wake for the age");
        assert_eq!(sleep.as_secs_f64().round(), 15.0, "{shown}");
        clock.set(clock.get() + chrono::TimeDelta::seconds(70));
        rt.frame(sleep.as_secs_f64());
        assert_eq!(body(&rt, shown), ["6m ago"]);
    }
}

/// Catches a clock that a card draws first while the window is idle, and that stands still because
/// the host looked for clocks before the draw.
#[test]
fn the_first_clock_of_an_idle_window_wakes_it() {
    let (mut rt, _clock) = mount_times(&["a"], r#"a: () => ui.text("Old")"#);
    let wakes = Arc::new(AtomicUsize::new(0));
    let woken = Arc::clone(&wakes);
    let wake = move || {
        woken.fetch_add(1, Ordering::Relaxed);
    };
    let host = &mut rt.state.desktop_plugins;
    host.attach(Arc::new(wake), None);
    let slots = format!(
        r#"let presses = 0;
export default definePlugin({{ slots: {{ overview: {{ a: () => ui.col([
  ui.button("Press", {{ key: "press", onPress: () => {{ presses += 1; }} }}),
  ui.text(presses),
  presses > 1 && ui.elapsed("{START}"),
]) }} }} }});"#
    );
    save(&mut rt, draws(&["a"], &slots));
    assert_eq!(rest(&mut rt), None);

    for (shown, wakes_it) in [(&["Press", "1"][..], false), (&["Press", "2", "0s"], true)] {
        wakes.store(0, Ordering::Relaxed);
        rt.click("press");
        rt.frame(FRAME);
        assert_eq!(body(&rt, "a"), shown);
        assert_eq!(wakes.load(Ordering::Relaxed) > 0, wakes_it, "{shown:?}");
    }
    rt.frame(FRAME);
    assert!(rest(&mut rt).is_some());
}

/// Catches a clock that wakes the app for a card that nobody sees, and one that doesn't go on when
/// the card is back.
#[test]
fn a_clock_stops_with_its_card_and_goes_on_with_it() {
    let cards = r#"a: () => ui.col(ui.each([1], (n) => n, (n) => n, () => ui.elapsed(ago(5))))"#;
    let (mut rt, clock) = mount_times(&["a"], cards);
    assert!(rest(&mut rt).is_some());

    rt.update(|state, _| state.route = Route::Plugins);
    assert_eq!(rest(&mut rt), None);
    clock.set(clock.get() + chrono::TimeDelta::seconds(20));
    rt.update(|state, _| state.route = Route::Overview);
    assert!(rest(&mut rt).is_some());
    assert_eq!(body(&rt, "a"), ["25s"]);

    let off = all(vec![draws(&["a"], "")], &["builds"]);
    rt.update(|state, tx| state.apply_backend_event(BackendEvent::PluginFilesLoaded(off), tx));
    assert_eq!(rest(&mut rt), None);
    assert_eq!(status(&rt, "builds"), Status::Off);
}

/// Catches a clock of an earlier version that wakes the app for the card of the next one, because
/// the window keeps its node for a while.
#[test]
fn a_reload_ends_the_clocks_of_the_version_before_it() {
    let cards = r#"a: () => ui.col(ui.each([1], (n) => n, (n) => n, () => ui.elapsed(ago(5))))"#;
    let (mut rt, _clock) = mount_times(&["a"], cards);
    assert!(rest(&mut rt).is_some());
    let slots =
        r#"export default definePlugin({ slots: { overview: { a: () => ui.text("New") } } });"#;
    save(&mut rt, draws(&["a"], slots));
    assert_eq!(rest(&mut rt), None);
    assert_eq!(body(&rt, "a"), ["New"]);
}

/// Catches a clock, its wake, and the wake for an age in a text that stay when no script is left,
/// because the host then has nothing to do.
#[test]
fn the_last_plugin_takes_its_clocks_along() {
    let card = r#"a: () => ui.col([
    ui.relativeTime(ago(300)),
    ui.text(format.relativeTime("2026-12-26T21:04:30Z")),
  ])"#;
    for event in [
        BackendEvent::PluginRemoved("builds".to_owned()),
        BackendEvent::PluginFilesLoaded(all(Vec::new(), &[])),
    ] {
        let (mut rt, _clock) = mount_times(&["a"], card);
        assert!(rest(&mut rt).is_some());
        assert_eq!((wakes(&mut rt).len(), clocks(&rt)), (2, 1));
        rt.update(|state, tx| state.apply_backend_event(event, tx));
        assert_eq!((rest(&mut rt), clocks(&rt)), (None, 0));
    }
}

/// Catches a clock in a store that grows with each draw, and one that goes on for a node which the
/// card no longer has.
#[test]
fn a_node_that_leaves_its_card_takes_its_clock_along() {
    let (mut rt, _clock) = mount_times(
        &["a"],
        r#"a: () => ui.col([
    ui.button("Press", { key: "press", onPress: () => { presses += 1; } }),
    presses < 3 && ui.elapsed(ago(presses)),
  ])"#,
    );
    for shown in ["0s", "1s", "2s"] {
        rest(&mut rt);
        assert_eq!(body(&rt, "a"), ["Press", shown]);
        rt.click("press");
    }
    assert_eq!(rest(&mut rt), None);
    assert_eq!((body(&rt, "a").len(), clocks(&rt)), (1, 0));
}

/// Catches a duration with an end that counts on, and one that is below zero.
#[test]
fn an_elapsed_node_with_an_end_registers_no_clock() {
    let (mut rt, _clock) = mount_times(
        &["a"],
        r#"a: () => ui.col([
    ui.elapsed("2026-12-26T20:00:00Z", { until: "2026-12-26T21:04:00Z" }),
    ui.elapsed(ago(60), { until: ago(35) }),
    ui.elapsed(ago(35), { until: ago(60) }),
  ])"#,
    );
    assert_eq!(body(&rt, "a"), ["1 h 4 min", "25s", "0s"]);
    assert_eq!((rest(&mut rt), clocks(&rt)), (None, 0));
}

/// Catches an age in another format than the app's, one that stays, and a time in the future that
/// shows a number below zero.
#[test]
fn an_age_follows_the_clock_in_the_format_of_the_app() {
    let (mut rt, clock) = mount_times(
        &["a"],
        r#"a: () => ui.col([
    ui.relativeTime(ago(50)),
    ui.relativeTime("2026-12-26T20:00:00+00:00"),
    ui.relativeTime("2026-10-01T10:00:00Z"),
    ui.relativeTime(ago(-600)),
    ui.elapsed(ago(-600), { until: null }),
  ])"#,
    );
    let shown = |now| [now, "1h ago", "2026-10-01", "just now", "0s"].map(str::to_owned);
    assert_eq!(body(&rt, "a"), shown("just now"));
    rest(&mut rt);
    let before = calls(&rt, "builds");
    clock.set(clock.get() + chrono::TimeDelta::seconds(15));
    rt.frame(15.0);
    assert_eq!(body(&rt, "a"), shown("1m ago"));
    assert_eq!(calls(&rt, "builds"), before);
}

/// Catches ages that wake the app more often than those of the app do.
#[test]
fn an_age_wakes_the_app_at_the_cadence_of_its_ages() {
    let (mut rt, _clock) = mount_times(&["a"], "a: () => ui.relativeTime(ago(300))");
    let sleep = rest(&mut rt).expect("a wake for the age");
    assert_eq!(sleep.as_secs_f64().round(), 15.0);
}

/// Catches a time that the app can't read and shows as it is.
#[test]
fn a_value_that_is_no_time_is_refused() {
    for given in [
        "undefined",
        "null",
        "0 / 0",
        "1 / 0",
        "1e300",
        "'yesterday'",
        "new Date()",
        "true",
    ] {
        for (node, name) in [
            (format!("ui.elapsed({given})"), "ui.elapsed: since"),
            (format!("ui.relativeTime({given})"), "ui.relativeTime: at"),
        ] {
            let (_, problem) = drawn(&node);
            let expected =
                format!("init.js:3: {name} must be a number of milliseconds or an ISO 8601 time");
            assert_eq!(problem, Some(expected), "{node}");
        }
    }
    let (_, problem) = drawn("ui.elapsed(0, { until: 'later' })");
    let words = "init.js:3: ui.elapsed: until must be a number of milliseconds or an ISO 8601 time";
    assert_eq!(problem.as_deref(), Some(words));
}
