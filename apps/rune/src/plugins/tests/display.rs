//! How the app shows what scripts add: their keys, entries, logs, and times.

use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rune::{KeyPlatform, Tx};

use super::sections::section;
use super::*;
use crate::plugins::snapshots::Snapshots;

/// The code of a plugin whose command and entry are `open` and `item` of `id`.
fn says_that_it_ran(id: &str) -> String {
    format!(
        r#"import {{ definePlugin }} from "@usine/desktop";
export default definePlugin({{
  commands: {{ open: () => console.log("ran") }},
  slots: {{ status_bar: {{ item: () => ({{
    text: "Item", tooltip: "Show {id}", command: "{id}.open",
  }}) }} }},
}});"#
    )
}

/// A plugin whose command says that it ran, with `key`.
fn ran_by(id: &str, key: &str) -> ScriptFiles {
    opens(id, key, &says_that_it_ran(id))
}

/// What the details in **Desktop plugins** show beside a command.
#[derive(Debug, PartialEq)]
pub(super) enum Shown {
    NoKey,
    Key,
    /// The key with a line through it, and its tooltip.
    Struck(String),
}

fn used_by(title: &str) -> Shown {
    Shown::Struck(format!("Used by {title}"))
}

/// Opens the details of the script `id`, reads what they show beside `command`, and closes them.
pub(super) fn in_details(rt: &mut Runtime<AppState>, id: &str, command: &str) -> Shown {
    rt.update(|state, tx| {
        state.run_command(ids::DESKTOP_PLUGINS_OPEN.on(id), tx);
    });
    frame(rt);
    let row = format!("/desktop-plugins-added-{command}/");
    let elements = rt.elements().into_iter();
    let inside: Vec<_> = elements.filter(|e| e.path.contains(&row)).collect();
    assert!(!inside.is_empty(), "no row for {command}");
    let caps = inside
        .iter()
        .any(|e| e.key.as_deref() == Some("keycaps") && e.visible[2] > 0.0);
    let shown = match inside.iter().find(|e| e.role == "note") {
        Some(note) => {
            let line = inside.iter().find(|e| {
                let [_, y, width, height] = e.visible;
                let middle = note.rect[1] + note.rect[3] / 2.0;
                height == 1.0 && width >= note.rect[2] && (y - middle).abs() <= 1.0
            });
            assert!(caps && line.is_some_and(|line| line.fill.a > 0.0));
            Shown::Struck(note.help.clone().expect("tooltip"))
        }
        None if caps => Shown::Key,
        None => Shown::NoKey,
    };
    rt.update(|state, _| crate::ui::desktop_plugins::close(state));
    frame(rt);
    shown
}

fn element(rt: &Runtime<AppState>, key: &str) -> rune::ElementInfo {
    let mut elements = rt.elements().into_iter().filter(|e| !e.exiting);
    let element = elements.find(|e| e.key.as_deref() == Some(key));
    element.unwrap_or_else(|| panic!("missing {key}"))
}

/// The key that assistive technology reads for the element `key`.
fn read_out(rt: &Runtime<AppState>, key: &str) -> Option<String> {
    let node = accessibility_node(rt, key);
    node["shortcut"].as_str().map(str::to_owned)
}

/// Checks that the tooltip of the status bar entry of the plugin `id` shows `keys`, or none.
#[track_caller]
fn assert_in_tooltip(rt: &Runtime<AppState>, id: &str, keys: Option<&str>) {
    let item = format!("status-{id}.item");
    let chord = keys.map(|keys| keys.parse::<rune::Chord>().expect("chord"));
    let mut words = vec![format!("Show {id}")];
    let caps = chord.map(|chord| chord.keycaps_on(KeyPlatform::current()));
    words.extend(caps.into_iter().flatten());
    assert_eq!(element(rt, &item).help, Some(words.join(" ")), "{id}");
    assert_eq!(read_out(rt, &item), chord.map(|c| c.label()), "{id}");
}

/// Checks that the row of the plugin `id` in the palette shows `keys`, or none.
#[track_caller]
fn assert_in_palette(rt: &mut Runtime<AppState>, id: &str, keys: Option<&str>) {
    press(rt, 'k');
    assert!(rt.state.palette_open);
    rt.state.palette_query = TextEdit::new(format!("Open {id}"));
    rt.state.palette_query.focused = true;
    frame(rt);
    let row = format!("palette-item-{id}.open");
    let inside = format!("/{row}/");
    let mut elements = rt.elements().into_iter().filter(|e| !e.exiting);
    let caps = elements.any(|e| {
        e.path.contains(&inside) && e.key.as_deref() == Some("keycaps") && e.visible[2] > 0.0
    });
    assert_eq!(caps, keys.is_some(), "{id}");
    let label = keys.map(|keys| keys.parse::<rune::Chord>().expect("chord").label());
    assert_eq!(read_out(rt, &row), label, "{id}");
    press_key(rt, Key::Escape);
    assert!(!rt.state.palette_open);
}

/// Checks that the key of `id`.open shows as one that runs it, or as one that `other` has.
#[track_caller]
fn assert_shows(rt: &mut Runtime<AppState>, id: &str, keys: &str, other: Option<&str>) {
    let shown = in_details(rt, id, &format!("{id}.open"));
    assert_eq!(shown, other.map_or(Shown::Key, used_by), "{id}");
    let keys = other.is_none().then_some(keys);
    assert_in_tooltip(rt, id, keys);
    assert_in_palette(rt, id, keys);
}

/// Draws frames as a window does, until none is due. Returns how long the window can sleep.
pub(super) fn rest(rt: &mut Runtime<AppState>) -> Option<Duration> {
    for _ in 0..600 {
        let moves = rt.frame(FRAME);
        let sleep = rt.next_wake();
        if !moves && sleep.is_none_or(|sleep| sleep.as_secs_f64() > FRAME) {
            return sleep;
        }
    }
    panic!("the window never rests");
}

/// Catches a shortcut that the details, the palette, and the tooltip of an entry show for a
/// command, while the key runs a command of the app or of another plugin.
#[test]
fn a_shown_key_runs_its_command() {
    let (mut rt, _sent) = mount(vec![ran_by("builds", "mod+shift+b")], &[]);
    let open = rt.state.sidebar.is_open();
    press(&mut rt, 'B');
    assert_ne!(rt.state.sidebar.is_open(), open);
    assert_eq!(log(&rt, "builds"), Vec::<String>::new());
    assert_shows(&mut rt, "builds", "mod+shift+b", Some("Toggle sidebar"));

    let keys = "mod+shift+u";
    let both = vec![ran_by("builds", keys), ran_by("deploys", keys)];
    let (mut rt, _sent) = mount(both, &[]);
    press(&mut rt, 'U');
    assert_eq!(log(&rt, "builds"), ["ran"]);
    assert_shows(&mut rt, "builds", keys, None);
    assert_shows(&mut rt, "deploys", keys, Some("Open builds"));

    // The user gives the key to another command, to one that can't run here, and to none.
    for (call, shown) in [
        (json!("view.refresh"), used_by("Refresh all")),
        (json!("inspector.toggle"), Shown::NoKey),
        (Value::Null, Shown::NoKey),
    ] {
        configure(&mut rt, json!({ keys: call }), json!({}));
        assert_eq!(in_details(&mut rt, "builds", "builds.open"), shown);
        assert_in_tooltip(&rt, "builds", None);
        assert_in_palette(&mut rt, "builds", None);
    }
}

/// Catches a plugin whose key is hidden on every page because one page has a command for it, one
/// that shows the key on that page too, and two that both show it where that command can't run.
#[test]
fn a_key_shows_where_no_command_of_the_page_has_it() {
    let keys = "mod+alt+i";
    let both = vec![ran_by("builds", keys), ran_by("deploys", keys)];
    let (mut rt, _sent) = mount(both, &[]);
    let mut event = shortcut('i');
    event.mods.alt = true;
    rt.key(event);
    frame(&mut rt);
    assert_eq!(log(&rt, "builds"), ["ran"]);
    assert_eq!(log(&rt, "deploys"), Vec::<String>::new());
    assert_shows(&mut rt, "builds", keys, None);
    assert_shows(&mut rt, "deploys", keys, Some("Open builds"));

    rt.state.route = Route::WorkerDetail {
        worker: "local".to_owned(),
    };
    frame(&mut rt);
    for id in ["builds", "deploys"] {
        assert_shows(&mut rt, id, keys, Some("Hide inspector"));
    }
}

/// Catches details that ask which command has the key in the dialog, where no command of the page
/// runs.
#[test]
fn the_details_name_the_command_of_the_page_behind_them() {
    let builds = vec![ran_by("builds", "mod+enter")];
    let (mut rt, _sent) = mount_in("agent-detail-unsaved", builds, &[]);
    assert_shows(&mut rt, "builds", "mod+enter", Some("Save changes"));
}

/// Catches a key of `init.js` that disappears from the details once the user gives it to another
/// command.
#[test]
fn the_details_show_a_key_of_init_js_that_another_command_has() {
    let init = r#"import { addCommand } from "@usine/desktop/init";
addCommand({ id: "failed", title: "Failed", key: "mod+shift+u", run: () => {} });"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    assert_eq!(in_details(&mut rt, "user", "user.failed"), Shown::Key);
    configure(&mut rt, json!({ "mod+shift+u": "view.refresh" }), json!({}));
    let shown = in_details(&mut rt, "user", "user.failed");
    assert_eq!(shown, used_by("Refresh all"));
}

/// Catches a key that shows as taken by **Send comments** while the focus is on a control that
/// leaves it to the plugin, and one that shows as the plugin's while the diff has it.
#[test]
fn a_key_follows_the_focus_on_the_page() {
    let keys = "mod+enter";
    let builds = vec![ran_by("builds", keys)];
    let (mut rt, _sent) = mount_in("task-files-comments-pending", builds, &[]);
    let send = KeyEvent {
        key: Key::Enter,
        mods: shortcut('u').mods,
    };
    rt.update(|_, tx| tx.focus("task-tab-files", true));
    frame(&mut rt);
    assert_eq!(focused(&rt).as_deref(), Some("task-tab-files"));
    rt.key(send.clone());
    frame(&mut rt);
    assert_eq!(log(&rt, "builds"), ["ran"]);
    assert_shows(&mut rt, "builds", keys, None);

    rt.update(|_, tx| tx.blur());
    frame(&mut rt);
    assert_shows(&mut rt, "builds", keys, Some("Send comments"));
    // The palette leaves the focus on another control.
    rt.update(|_, tx| tx.blur());
    frame(&mut rt);
    rt.key(send);
    frame(&mut rt);
    assert_eq!(log(&rt, "builds"), ["ran"]);
}

/// Moves the focus and nothing else, and lets the window come to rest.
fn move_focus(rt: &mut Runtime<AppState>, to: impl FnOnce(&mut Tx)) {
    rt.update_if(|_, tx| {
        to(tx);
        false
    });
    // The focus moves at the end of this frame.
    rt.frame(FRAME);
    rest(rt);
}

/// Catches a hint that stays as it was when the focus moves, because nothing draws the window
/// again.
#[test]
fn a_hint_changes_as_soon_as_the_focus_moves() {
    let keys = "mod+enter";
    let builds = vec![ran_by("builds", keys)];
    let (mut rt, _sent) = mount_in("task-files-comments-pending", builds, &[]);
    rest(&mut rt);
    assert_in_tooltip(&rt, "builds", None);

    move_focus(&mut rt, |tx| tx.focus("task-tab-files", true));
    assert_in_tooltip(&rt, "builds", Some(keys));
    move_focus(&mut rt, Tx::blur);
    assert_in_tooltip(&rt, "builds", None);

    // The focus moves as a dialog closes. Without motion, no other frame follows.
    rt.update(|state, tx| {
        state.run_command(ids::DESKTOP_PLUGINS_OPEN, tx);
    });
    rest(&mut rt);
    rt.update(|state, tx| {
        crate::ui::desktop_plugins::close(state);
        tx.focus("task-tab-files", true);
        tx.instant();
    });
    rest(&mut rt);
    assert_eq!(focused(&rt).as_deref(), Some("task-tab-files"));
    assert_in_tooltip(&rt, "builds", Some(keys));
}

/// Catches an age of zero minutes in a script, and one that stays after the first minute because
/// nothing wakes the window.
#[test]
fn the_age_of_an_entry_changes_after_a_minute() {
    age_changes_after_a_minute(
        r#"addEntry("status_bar", { id: "age", show: () => ({ text: age() }) });"#,
        |rt| entry(rt, "user.age"),
    );
    age_changes_after_a_minute(
        r#"addEntry("sidebar", { id: "age", title: "Age", show: () => ({ items: [{ label: age() }] }) });"#,
        |rt| section(rt, "user.age").pop(),
    );
}

/// `adds` adds an entry that shows `age()`, and `shown_in` reads it.
fn age_changes_after_a_minute(adds: &str, shown_in: fn(&Runtime<AppState>) -> Option<String>) {
    let init = format!(
        r#"import {{ addEntry }} from "@usine/desktop/init";
import {{ format }} from "@usine/desktop";
const age = () => format.relativeTime("2026-12-26T21:05:00Z");
{adds}"#
    );
    let start: DateTime<Utc> = "2026-12-26T21:05:00Z".parse().expect("a time");
    let now = Rc::new(Cell::new(start + Duration::from_millis(57_500)));
    let clock = Rc::clone(&now);
    // No clock of the app runs on this page.
    let (mut rt, _sent) = mount_scene("members", (1360.0, 860.0), |state| {
        state.deterministic_now_ms = None;
        let mut snapshots = Snapshots::default();
        snapshots.clock = Rc::new(move || clock.get());
        state.desktop_plugins.snapshots = Rc::new(snapshots);
        state.take_plugin_files(all(vec![user_script(&init)], &[]));
    });
    assert_eq!(shown_in(&rt).as_deref(), Some("just now"), "{adds}");
    for (least, most, shown) in [(2, 3, "1m ago"), (59, 60, "2m ago")] {
        let sleep = rest(&mut rt).expect("a wake for the age");
        let expected = Duration::from_secs(least)..=Duration::from_secs(most);
        assert!(expected.contains(&sleep), "{shown}: {sleep:?}");
        now.set(now.get() + sleep);
        rt.frame(sleep.as_secs_f64());
        assert_eq!(shown_in(&rt).as_deref(), Some(shown), "{adds}");
    }
}

/// Catches an age of zero minutes on a page of the app.
#[test]
fn overview_says_just_now_for_a_whole_minute() {
    let closed = |seconds: i64| {
        let (rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
            let outcome = state.desk.last_outcomes.first().expect("an outcome");
            let closed = chrono::DateTime::parse_from_rfc3339(&outcome.closed_at);
            let closed = closed.expect("a time").timestamp_millis();
            state.deterministic_now_ms = Some(closed + seconds * 1_000);
        });
        let id = &rt.state.desk.last_outcomes[0].run.id;
        let row = format!("/outcome-{id}/");
        let elements = rt.elements().into_iter();
        let texts = elements.filter(|e| e.path.contains(&row));
        texts.filter_map(|e| e.text).collect::<Vec<_>>()
    };
    for (seconds, shown) in [(45, "just now"), (59, "just now"), (60, "1m ago")] {
        let texts = closed(seconds);
        assert!(
            texts.iter().any(|text| text == shown),
            "{seconds}: {texts:?}"
        );
    }
}

/// The overview of the instance `host` in a window of this width, with an `init.js` that has
/// `entries` and one that throws.
fn bar_with(entries: &str, width: f32, host: &str) -> Runtime<AppState> {
    let init = format!(
        r#"import {{ addEntry }} from "@usine/desktop/init";
{entries}
addEntry("status_bar", {{ id: "fails", position: 7, show: () => nope }});"#
    );
    let (mut rt, _sent) = mount_scene("overview", (width, 620.0), |state| {
        state.desk_loaded = true;
        state.server.remote_origin = Some(host.to_owned());
        state.take_plugin_files(all(vec![user_script(&init)], &[]));
    });
    frame(&mut rt);
    rt
}

/// The items of the status bar from left to right, each with its place.
fn bar_items(rt: &Runtime<AppState>) -> Vec<(String, [f32; 4])> {
    let elements = rt.elements().into_iter().filter(|e| !e.exiting);
    let mut items: Vec<(String, [f32; 4])> = elements
        .filter_map(|e| Some((e.key?.strip_prefix("status-")?.to_owned(), e.rect)))
        .filter(|(id, _)| id != "bar")
        .collect();
    items.sort_by(|a, b| a.1[0].total_cmp(&b.1[0]));
    items
}

/// Left and right of the items in the bar.
const BAR_PADDING: f32 = 6.0;

/// Catches an entry that is left out though the bar has room for it, and one that stays without
/// room.
#[test]
fn an_entry_stays_exactly_while_it_fits() {
    let host = "usine.production.us-east-1.developer-tools.engineering.example.org";
    let short = r#"addEntry("status_bar", { id: "a", position: 5, show: () => ({ text: "A" }) });"#;
    let wide = bar_items(&bar_with(short, 1360.0, host));
    let (last, [x, _, width, _]) = wide.last().expect("items");
    assert_eq!(last, "plugins");
    let fits = x + width + BAR_PADDING;
    let ids = |width: f32| {
        let items = bar_items(&bar_with(short, width, host)).into_iter();
        items.map(|(id, _)| id).collect::<Vec<_>>()
    };
    let all: Vec<_> = wide.iter().map(|(id, _)| id.clone()).collect();
    assert_eq!(ids(fits + 0.25), all);
    let without_last: Vec<_> = all.into_iter().filter(|id| id != "user.fails").collect();
    assert_eq!(ids(fits - 0.25), without_last);
}

/// Catches an error count that leaves the window because the name of the instance is long, and
/// items of the app that nobody can reach then.
#[test]
fn the_error_count_stays_beside_items_that_scroll() {
    let host = "usine-production-01.us-east-1.platform.developer-experience.internal.engineering.example.com";
    let wide = bar_items(&bar_with("", 1360.0, host));
    let mut rt = bar_with("", 960.0, host);
    let expected = wide.iter().filter(|(id, _)| id != "user.fails");
    let shown = bar_items(&rt);
    let size = |(id, rect): &(String, [f32; 4])| (id.clone(), rect[2]);
    assert_eq!(
        shown.iter().map(size).collect::<Vec<_>>(),
        expected.map(size).collect::<Vec<_>>()
    );

    let item = |rt: &Runtime<AppState>, key: &str| {
        let mut elements = rt.elements().into_iter();
        let item = elements.find(|e| e.key.as_deref() == Some(key));
        item.unwrap_or_else(|| panic!("missing {key}"))
    };
    let seen = |rt: &Runtime<AppState>, key: &str| {
        let item = item(rt, key);
        item.visible[2] > item.rect[2] - 1.0
    };
    let count = item(&rt, "status-plugins").rect;
    assert!(count[0] + count[2] <= 960.0 - BAR_PADDING, "{count:?}");
    assert!(seen(&rt, "status-plugins"));

    let (last, _) = &shown[shown.len() - 2];
    let last = format!("status-{last}");
    assert!(!seen(&rt, &last), "{last} has room");
    rt.wheel_xy(100.0, count[1] + count[3] / 2.0, -400.0, 0.0);
    wait(&mut rt, 1.0);
    assert!(seen(&rt, &last), "{last} is out of reach");
    assert!(seen(&rt, "status-plugins"));
    assert_eq!(item(&rt, "status-plugins").rect, count);
}

/// Catches a meter that covers the next entry because it doesn't shrink, one that takes the room of
/// the text, and one that is left out though the bar has room for it.
#[test]
fn a_meter_shows_only_while_its_entry_shows_whole() {
    let host = "usine.production.us-east-1.developer-tools.engineering.internal.example.org";
    let meter = r#"addEntry("status_bar", { id: "load", position: 5,
  show: () => ({ text: "workers of the pool", meter: { used: 12, capacity: 24 } }) });"#;
    let has_meter = |rt: &Runtime<AppState>| {
        let entry = element(rt, "status-user.load");
        let [left, _, width, _] = entry.rect;
        let inside = format!("{}/", entry.path);
        let elements = rt.elements().into_iter();
        let parts: Vec<_> = elements.filter(|e| e.path.starts_with(&inside)).collect();
        for part in &parts {
            let [x, _, part_width, _] = part.rect;
            let fits = x >= left && x + part_width <= left + width;
            assert!(fits, "{:?} in {:?}", part.rect, entry.rect);
        }
        let text = parts.iter().find(|e| e.text.is_some()).expect("text");
        assert!(text.rect[2] >= 30.0, "{:?}", text.rect);
        parts.len() > 1
    };
    let wide = bar_with(meter, 1360.0, host);
    assert!(has_meter(&wide));
    let (last, [x, _, width, _]) = bar_items(&wide).pop().expect("items");
    assert_eq!(last, "plugins");
    let fits = x + width + BAR_PADDING;
    assert!(has_meter(&bar_with(meter, fits + 0.25, host)));
    // From the first width without the meter to one at which the text is cut.
    for less in [0.25, 100.0, 200.0, 230.0] {
        let rt = bar_with(meter, fits - less, host);
        assert!(!has_meter(&rt), "{less}");
    }
}

/// Catches entries of a script that push those of the app out of a narrow window or shrink them,
/// one that is cut to less than a few letters, and one that is left out though it has room.
#[test]
fn the_entries_of_a_script_give_way_to_those_of_the_app() {
    let of_app = |items: &[(String, [f32; 4])]| -> Vec<(String, f32)> {
        let own = items.iter().filter(|(id, _)| !id.starts_with("user."));
        own.map(|(id, rect)| (id.clone(), rect[2])).collect()
    };
    let long = r#"const text = "This text has fifty nine characters which the app allows ok";
for (const id of ["a", "b"]) addEntry("status_bar", { id, position: 5, show: () => ({ text, detail: text }) });"#;
    let many = r#"for (let n = 1; n <= 14; n += 1)
  addEntry("status_bar", { id: `n${n}`, position: 5, show: () => ({ text: `Entry number ${n}` }) });"#;

    let alone = bar_items(&bar_with("", 1360.0, "localhost"));
    for (entries, count) in [(long, 3), (many, 15)] {
        let rt = bar_with(entries, 960.0, "localhost");
        let shown = bar_items(&rt);
        assert_eq!(of_app(&shown), of_app(&alone));
        let mut end = 0.0;
        for (id, [x, _, width, _]) in &shown {
            assert!(*x >= end, "{id} starts at {x}, before {end}");
            end = x + width;
        }
        assert!(end <= 960.0, "the last entry ends at {end}");
        let of_script: Vec<_> = shown
            .iter()
            .filter(|(id, _)| id.starts_with("user."))
            .collect();
        if count == 3 {
            assert_eq!(of_script.len(), count, "{shown:?}");
        } else {
            assert!((1..count).contains(&of_script.len()), "{shown:?}");
            for (at, (id, _)) in of_script.iter().enumerate() {
                assert_eq!(*id, format!("user.n{}", at + 1), "left out from the right");
            }
            assert!(end + 80.0 > 960.0, "room for one more after {end}");
        }
        for (id, rect) in of_script.iter().filter(|(id, _)| id != "user.fails") {
            assert!(rect[2] >= 79.5, "{id} has {}", rect[2]);
        }
    }
}

/// Catches a long word in a log, such as a URL, that is cut at the edge of the dialog.
#[test]
fn a_log_line_without_spaces_wraps() {
    let (rt, _sent) = mount_scene("desktop-plugins-detail-used-key", (960.0, 620.0), |_| {});
    let elements = rt.elements();
    let log = elements
        .iter()
        .find(|e| e.key.as_deref() == Some("desktop-plugins-log"));
    let [x, _, width, _] = log.expect("log").rect;
    let line = elements.iter().find(|e| {
        let text = e.text.as_deref();
        text.is_some_and(|text| text.starts_with("https://builds"))
    });
    let line = line.expect("line");
    let text_width = line.text_size.expect("text")[0];
    assert!(
        line.rect[0] + text_width <= x + width,
        "{text_width} in {width}"
    );
}

/// Catches a clock that shows another hour than the computer's, a form that a locale changes, and
/// a date without a time that ends the script.
#[test]
fn a_clock_shows_the_local_time() {
    let init = r#"const now = new Date("2026-12-26T21:05:09Z");
console.log(now.toLocaleTimeString("fr-FR", { hour: "2-digit" }));
console.log(now.toLocaleDateString());
console.log(now.toLocaleString());
console.log(new Date(NaN).toLocaleString());"#;
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    let now = chrono::DateTime::parse_from_rfc3339("2026-12-26T21:05:09Z").expect("a time");
    let now = now.with_timezone(&chrono::Local);
    let forms = ["%H:%M:%S", "%Y-%m-%d", "%Y-%m-%d %H:%M:%S"];
    let mut expected = forms.map(|form| now.format(form).to_string()).to_vec();
    expected.push("Invalid Date".to_owned());
    assert_eq!(log(&rt, "user"), expected);
}
