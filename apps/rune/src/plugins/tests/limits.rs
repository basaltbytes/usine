//! What a script can use before the app stops it.

use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Local, TimeZone, Utc};
use rune::ColorScheme;
use usine_rune_core::commands::EventSink;
use usine_rune_core::config::{DesktopPaths, LaunchOptions};
use usine_rune_core::keychain::MemorySecretStore;
use usine_rune_core::runtime::start_isolated_runtime;

use super::super::LogLevel;
use super::super::log::Clock;
use super::super::watchdog::Watchdog;
use super::sections::{focus, section};
use super::watch::{Events, eventually};
use super::*;
use crate::window::{MIN_WINDOW_SIZE, desktop_app};

/// A command on mod+shift+u that keeps the processor busy for `milliseconds`.
fn busy(milliseconds: u32) -> ScriptFiles {
    user_script(&format!(
        r#"import {{ addCommand }} from "@usine/desktop/init";
addCommand({{ id: "work", title: "Work", key: "mod+shift+u", run: () => {{
  const end = Date.now() + {milliseconds};
  while (Date.now() < end) {{}}
}} }});"#
    ))
}

/// Catches limits that are wider than the guide says. Both scripts would end by themselves.
#[test]
fn a_script_stops_soon_after_a_limit() {
    let (mut rt, _sent) = mount(vec![busy(1_000)], &[]);
    press(&mut rt, 'U');
    assert!(
        rt.state
            .has_error_toast("init.js stopped: it ran for too long")
    );

    let holds = r#"import { addCommand } from "@usine/desktop/init";
const held = [];
addCommand({ id: "hold", title: "Hold", key: "mod+shift+u", run: () => {
  held.push(new Uint8Array(8 << 20));
} });"#;
    let (mut rt, _sent) = mount(vec![user_script(holds)], &[]);
    for _ in 0..2 {
        press(&mut rt, 'U');
        assert_eq!(status(&rt, "user"), Status::On);
    }
    for _ in 0..6 {
        press(&mut rt, 'U');
    }
    assert!(rt.state.has_error_toast("init.js stopped: out of memory"));
}

/// Catches a script that stays stopped although its last stop was long ago.
#[test]
fn a_second_stop_counts_only_within_five_minutes() {
    let (mut rt, _sent) = mount(vec![busy(1_000)], &[]);
    let stop = |rt: &mut Runtime<AppState>| {
        press(rt, 'U');
        assert_eq!(status(rt, "user"), Status::Error);
        wait(rt, 2.3);
    };
    stop(&mut rt);
    assert_eq!(status(&rt, "user"), Status::On);
    rt.frame(301.0);
    stop(&mut rt);
    assert_eq!(status(&rt, "user"), Status::On);
    rt.frame(200.0);
    stop(&mut rt);
    assert_eq!(status(&rt, "user"), Status::Error);
}

/// Catches a failed save that has the app forget the last stop, so that the same command stops the
/// script again and again.
#[test]
fn a_save_that_fails_does_not_forget_a_stop() {
    let fails_to_start = "throw new Error('not yet');";
    for broken in ["const = 1;", fails_to_start] {
        let (mut rt, _sent) = mount(vec![busy(1_000)], &[]);
        press(&mut rt, 'U');
        wait(&mut rt, 2.4);
        assert_eq!(entry_count(&rt), 1);
        save(&mut rt, user_script(broken));
        assert_eq!(entry_count(&rt), 1, "the version that ran goes on");
        press(&mut rt, 'U');
        wait(&mut rt, 2.4);
        assert_eq!(entry_count(&rt), 0, "{broken}");

        // A version that starts has no stops yet.
        save(&mut rt, busy(1_001));
        press(&mut rt, 'U');
        wait(&mut rt, 2.4);
        assert_eq!(entry_count(&rt), 1);
    }
}

/// How many scripts run.
fn entry_count(rt: &Runtime<AppState>) -> usize {
    let scripts = rt.state.desktop_plugins.scripts.iter();
    scripts.filter(|script| script.running().is_some()).count()
}

/// Catches timers that all come due in the first frame, because the script's clock starts at zero.
#[test]
fn a_timer_waits_from_the_start_of_its_script() {
    let (mut rt, _sent) = mount(Vec::new(), &[]);
    rt.frame(60.0);
    let init = r#"setTimeout(() => console.log("late"), 1000);
setTimeout(() => console.log("soon"), 0);"#;
    save(&mut rt, user_script(init));
    // A delay under 50 ms counts as 50 ms, and the save took one frame.
    rt.frame(FRAME);
    assert_eq!(log(&rt, "user"), Vec::<String>::new());
    // The delay also counts the time that the start took until then, which is longer on a busy computer.
    for _ in 0..12 {
        rt.frame(FRAME);
    }
    assert_eq!(log(&rt, "user"), ["soon"]);
    for _ in 0..11 {
        rt.frame(0.1);
    }
    assert_eq!(log(&rt, "user"), ["soon", "late"]);
}

/// Catches a script whose timers add up to more than a frame can hold.
#[test]
fn a_script_has_at_most_a_hundred_timers() {
    let init = r#"for (let at = 0; at < 99; at += 1) setTimeout(() => {}, 100);
setInterval(() => {}, 60000);
const attempt = (name) => {
  try { setTimeout(() => {}, 100); console.log(`${name} fits`); }
  catch (error) { console.log(error.message); }
};
attempt("one more");
"#;
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    assert_eq!(log(&rt, "user"), ["A script has at most 100 timers"]);
}

/// Catches a timer for next month that runs in every frame, because its delay doesn't fit.
#[test]
fn a_very_long_delay_does_not_become_none() {
    let init = r#"setInterval(() => console.log("interval"), 30 * 24 * 3600 * 1000);
setTimeout(() => console.log("timeout"), Infinity);
task.delay(30 * 24 * 3600, () => console.log("task"));"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    wait(&mut rt, 1.0);
    assert_eq!(log(&rt, "user"), Vec::<String>::new());
}

/// Catches a timer that fills the log with one error, or with one refusal, and an entry that has
/// frames of the engine or other words than the toasts.
#[test]
fn a_timer_that_fails_again_and_again_has_one_clean_entry() {
    let refused = "Toast left out: at most three show in ten seconds";
    for (body, expected) in [
        (
            "total += 1;",
            "ReferenceError: total is not defined\n    at ",
        ),
        (
            "(async () => { total += 1; })();",
            "Unhandled promise rejection: ReferenceError: total is not defined",
        ),
        ("toast('Again');", refused),
    ] {
        let init = format!(
            "import {{ toast }} from \"@usine/desktop\";\nsetInterval(() => {{ {body} }}, 100);"
        );
        let (mut rt, _sent) = mount(vec![user_script(&init)], &[]);
        wait(&mut rt, 2.0);
        let script = rt.state.desktop_plugins.get("user").expect("script");
        let lines = script.log();
        let [line] = lines.as_slice() else {
            panic!("{lines:?}");
        };
        let mut places = line.text.lines().skip(1);
        assert!(line.text.starts_with(expected), "{}", line.text);
        assert!(
            places.all(|place| place.contains("init.js:2:")),
            "{}",
            line.text
        );
        let repeats = line.repeats().expect("a count");
        let (count, last) = repeats.split_once(", last at ").expect("a time");
        let count: usize = count.trim_start_matches('×').parse().expect("a count");
        assert!(count > 10, "{repeats}");
        assert!(
            chrono::NaiveTime::parse_from_str(last, "%H:%M:%S").is_ok(),
            "{repeats}"
        );
        assert_eq!(script.status(), Status::On);
    }
}

/// Catches a count with the time of the first entry, and entries that become one although their
/// level or the end of a long text differs.
#[test]
fn only_equal_entries_in_a_row_share_a_count_and_the_last_time() {
    let init = r#"import { addCommand } from "@usine/desktop/init";
const long = "x".repeat(2000);
addCommand({ id: "slow", title: "Slow", key: "mod+shift+u", run: () => console.warn("slow") });
addCommand({ id: "others", title: "Others", key: "mod+shift+y", run: () => {
  console.error("slow");
  console.log("slow");
  console.log(`${long}1`);
  console.log(`${long}2`);
} });
addCommand({ id: "again", title: "Again", key: "mod+shift+i", run: () => {
  console.log(`${long}2`);
} });"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    let presses: [(char, Clock); 5] = [
        ('U', || at_second(1)),
        ('U', || at_second(2)),
        ('U', || at_second(9)),
        ('Y', || at_second(12)),
        ('I', || at_second(13)),
    ];
    for (key, clock) in presses {
        let script = rt.state.desktop_plugins.get("user").expect("script");
        script.log.borrow_mut().clock = clock;
        press(&mut rt, key);
    }
    let script = rt.state.desktop_plugins.get("user").expect("script");
    let long = "x".repeat(2_000);
    let lines = script.log().into_iter();
    let shown: Vec<_> = lines
        .map(|line| (line.level, line.repeats(), line.text))
        .collect();
    let times = |repeats: &str| Some(repeats.to_owned());
    let expected = [
        (LogLevel::Warn, times("×3, last at 14:05:09"), "slow"),
        (LogLevel::Error, None, "slow"),
        (LogLevel::Info, None, "slow"),
        (LogLevel::Info, None, &long),
        (LogLevel::Info, times("×2, last at 14:05:13"), &long),
    ];
    assert_eq!(
        shown,
        expected.map(|(level, repeats, text)| (level, repeats, text.to_owned()))
    );
}

/// Five past two in the afternoon, and `second` seconds, on the clock of the user.
fn at_second(second: u32) -> DateTime<Utc> {
    let time = Local.with_ymd_and_hms(2026, 1, 5, 14, 5, second);
    time.single().expect("a time").to_utc()
}

/// Catches a log that grows for as long as a script writes, and one that drops its new entries.
#[test]
fn the_newest_entries_push_out_the_oldest() {
    let init = "for (let at = 0; at <= 200; at += 1) console.log(at);";
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    let expected: Vec<String> = (1..=200).map(|at| at.to_string()).collect();
    assert_eq!(log(&rt, "user"), expected);
}

/// Catches a log that puts what the script writes in other words, such as an error that it quotes.
#[test]
fn what_a_script_writes_keeps_its_words() {
    let init = r#"console.log("Unknown identifier 'custom'.");
console.error("ReferenceError: Unknown identifier 'custom'.");
try { total += 1; } catch (error) { console.warn(error.message); }"#;
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    let expected = [
        "Unknown identifier 'custom'.",
        "ReferenceError: Unknown identifier 'custom'.",
        "Unknown identifier 'total'.",
    ];
    assert_eq!(log(&rt, "user"), expected);
}

/// The start of a script that works for `ms`, always or only with the data of `desk(rt, 3)`.
const BUSY: &str = r#"import { addCommand, addEntry } from "@usine/desktop/init";
import { app, commands, data } from "@usine/desktop";
const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end) {} };
const busyWithThree = (ms) => { if (data.overview()?.recentRuns.length === 3) busy(ms); };
"#;

/// Has the app load new data, and returns the state of the script `init` after that.
fn status_with_new_data(init: &str) -> Status {
    let (mut rt, _sent) = mount(vec![user_script(&format!("{BUSY}{init}"))], &[]);
    assert_eq!(status(&rt, "user"), Status::On, "{init}");
    let desk_with = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(desk_with));
    status(&rt, "user")
}

/// Catches a script that holds the window with many calls, none of which goes over the limit.
#[test]
fn the_calls_of_a_script_in_one_frame_share_the_limit() {
    let listeners = r#"for (let at = 0; at < 20; at += 1)
  data.onChange("overview", () => busyWithThree(60));"#;
    let entries = r#"for (let at = 0; at < 20; at += 1) addEntry("status_bar", { id: `e${at}`,
  show: () => { busyWithThree(60); return { text: "A" }; } });"#;
    let one_of_each = r#"data.onChange("overview", () => busyWithThree(60));
addEntry("status_bar", { id: "e", show: () => { busyWithThree(60); return { text: "A" }; } });"#;
    let entry_and_section = r#"
addEntry("status_bar", { id: "e", show: () => { busyWithThree(60); return { text: "A" }; } });
addEntry("sidebar", { id: "s", title: "S", show: () => { busyWithThree(60); return { items: [] }; } });"#;
    for init in [listeners, entries, one_of_each, entry_and_section] {
        assert_eq!(status_with_new_data(init), Status::Error, "{init}");
    }
}

/// Catches a frame that forgets the time before its first listener, or that gives timers or the
/// list of what a script registered a limit of their own.
#[test]
fn every_kind_of_call_counts_toward_the_limit_of_a_frame() {
    let nested = r#"addCommand({ id: "work", title: "Work", run: () => {
  busy(60);
  commands.run("nav.loops", "core");
} });
addCommand({ id: "go", title: "Go", key: "mod+shift+u", run: () => commands.run("user.work") });
app.onRoute(() => busy(60));"#;
    let (mut rt, _sent) = mount(vec![user_script(&format!("{BUSY}{nested}"))], &[]);
    press(&mut rt, 'U');
    assert_eq!(status(&rt, "user"), Status::Error, "a command, a listener");

    // The entry reads the page that the timer opens, so both run in the frame of the timer.
    let timer = r#"setTimeout(() => {
  busy(60);
  commands.run("nav.loops", "core");
}, 500);
addEntry("status_bar", { id: "page", show: () => {
  if (app.route().page === "loops") busy(60);
  return { text: "A" };
} });"#;
    let (mut rt, _sent) = mount(vec![user_script(&format!("{BUSY}{timer}"))], &[]);
    assert_eq!(status(&rt, "user"), Status::On, "before the timer");
    wait(&mut rt, 1.0);
    assert_eq!(status(&rt, "user"), Status::Error, "a timer, an entry");

    // The app lists what a script registered with the `map` of the script's arrays, three times.
    let lists = r#"const map = Array.prototype.map;
Array.prototype.map = function (each) { busyWithThree(20); return map.call(this, each); };
data.onChange("overview", () => {
  busy(60);
  addCommand({ id: "late", title: "Late", run: () => {} });
});"#;
    assert_eq!(status_with_new_data(lists), Status::Error, "{lists}");
}

/// Catches a script that stops for the time of another one.
#[test]
fn each_script_has_the_limit_for_itself() {
    let listens = r#"data.onChange("overview", () => { busy(60); console.log("told"); });"#;
    let init = format!("{BUSY}{listens}");
    let builds = format!(
        r#"import {{ data, definePlugin }} from "@usine/desktop";
const busy = (ms) => {{ const end = Date.now() + ms; while (Date.now() < end) {{}} }};
{listens}
export default definePlugin({{
  commands: {{ open: () => {{}} }},
  slots: {{ status_bar: {{ item: () => null }} }},
}});"#
    );
    let scripts = vec![opens("builds", "mod+shift+u", &builds), user_script(&init)];
    let (mut rt, _sent) = mount(scripts, &[]);
    let desk_with = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(desk_with));
    for id in ["builds", "user"] {
        assert_eq!(status(&rt, id), Status::On, "{id}");
        assert_eq!(log(&rt, id), ["told"], "{id}");
    }
}

/// A plugin that starts with its command `open`, which works for 60 ms and opens a page. Its
/// listener then works for as long. Each writes a line to the log.
fn works_on_a_command() -> ScriptFiles {
    let contributes = json!({
        "commands": [{ "id": "open", "title": "Open", "key": "mod+shift+u" }],
    });
    let code = r#"import { app, commands, definePlugin } from "@usine/desktop";
const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end) {} };
app.onRoute(({ page }) => { busy(60); console.log(page); });
export default definePlugin({
  commands: { open: () => { busy(60); console.log("open"); commands.run("nav.loops", "core"); } },
});"#;
    plugin("builds", "Builds", contributes, code)
}

/// Catches a key that stops a plugin only because the plugin had to start first.
#[test]
fn a_command_of_the_user_has_its_own_limit_also_when_it_starts_the_plugin() {
    let (mut rt, _sent) = mount(vec![works_on_a_command()], &[]);
    for start in ["waiting", "running"] {
        rt.state.route = Route::Workers;
        frame(&mut rt);
        rt.state.desktop_plugins.clear_log("builds");
        let runs = entry_count(&rt) == 1;
        assert_eq!(runs, start == "running");
        press(&mut rt, 'U');
        frame(&mut rt);
        assert_eq!(status(&rt, "builds"), Status::On, "{start}");
        assert_eq!(log(&rt, "builds"), ["open", "loops"], "{start}");
    }
}

/// Catches commands that wait for a script to start, and then hold the window together or give a
/// script more than its share of the frame. Also catches two keys in one frame that share a limit
/// although the script already runs.
#[test]
fn only_the_commands_that_wait_for_a_script_share_a_limit() {
    let press_twice = |rt: &mut Runtime<AppState>| {
        for _ in 0..2 {
            rt.key(chord('U'));
        }
        frame(rt);
    };
    let (mut rt, _sent) = mount(vec![works_on_a_command()], &[]);
    press_twice(&mut rt);
    assert_eq!(status(&rt, "builds"), Status::Error, "two that wait");

    let (mut rt, _sent) = mount(vec![works_on_a_command()], &[]);
    press(&mut rt, 'U');
    frame(&mut rt);
    rt.state.desktop_plugins.clear_log("builds");
    press_twice(&mut rt);
    assert_eq!(status(&rt, "builds"), Status::On, "two that don't wait");
    // The page is already open, so the listener has nothing to do.
    assert_eq!(log(&rt, "builds"), ["open", "open"]);

    let init = r#"import { addCommand } from "@usine/desktop/init";
import { commands } from "@usine/desktop";
addCommand({ id: "go", title: "Go", key: "mod+shift+y", run: () => commands.run("builds.open") });"#;
    let (mut rt, _sent) = mount(vec![works_on_a_command(), user_script(init)], &[]);
    press(&mut rt, 'Y');
    frame(&mut rt);
    assert_eq!(status(&rt, "builds"), Status::Error, "one of a script");
}

/// Catches time that adds up over frames, which would stop every script in the end.
#[test]
fn each_frame_has_the_limit_for_itself() {
    let init = r#"data.onChange("overview", () => { busy(40); console.log("told"); });"#;
    let (mut rt, _sent) = mount(vec![user_script(&format!("{BUSY}{init}"))], &[]);
    for failed in 1..=5 {
        let desk_with = desk(&rt, failed);
        apply(&mut rt, BackendEvent::DeskLoaded(desk_with));
        assert_eq!(status(&rt, "user"), Status::On, "after change {failed}");
    }
    assert_eq!(log(&rt, "user"), ["told"; 5]);
}

/// Catches a script that registers more than a frame can call, one that doesn't start because of
/// that, and a listener or an entry that still counts after its script removed it.
#[test]
fn a_script_has_at_most_64_listeners_and_32_entries_in_each_slot() {
    let init = r#"import { app, data } from "@usine/desktop";
import { addEntry } from "@usine/desktop/init";
let calls = 0;
let loads = 0;
const removes = [];
for (let at = 0; at < 40; at += 1) {
  removes.push(app.onRoute(() => { calls += 1; }));
  data.onChange("projects", () => {});
  data.onChange("overview", () => { loads += 1; });
}
const entry = (id, text) => addEntry("status_bar", { id, show: () => ({ text }) });
const first = entry("e0", "Old");
for (let at = 0; at < 33; at += 1) addEntry("overview", { id: `c${at}`, title: "C", draw: () => null });
for (let at = 0; at < 33; at += 1) addEntry("sidebar", { id: `s${at}`, title: `Section ${at}`, show: () => ({ items: [] }) });
for (let at = 1; at < 40; at += 1) entry(`e${at}`, "A");
console.log("goes on");
entry("e1", "New");
first();
entry("late", "Late");
removes[0]();
app.onRoute(() => console.log(`${calls} calls, ${loads} loads`));"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    let too_many_listeners = "Left out: a script has at most 64 listeners";
    let too_many_entries = "Left out: a script has at most 32 status bar entries";
    let mut expected = vec![too_many_listeners; 56];
    expected.push("Left out: a script has at most 32 cards");
    expected.push("Left out: a script has at most 32 sidebar sections");
    expected.extend([too_many_entries; 8]);
    expected.push("goes on");
    assert_eq!(log(&rt, "user"), expected);
    assert_eq!(status(&rt, "user"), Status::On);

    let headings = (0..33).map(|at| section(&rt, &format!("user.s{at}")));
    let mut expected: Vec<_> = (0..32).map(|at| vec![format!("Section {at}")]).collect();
    expected.push(Vec::new());
    assert_eq!(headings.collect::<Vec<_>>(), expected);
    let ids = rt.state.desktop_plugins.entries_of("user");
    assert_eq!(ids.len(), 32);
    assert!(ids.contains(&"user.late".to_owned()), "{ids:?}");
    let desk_with = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(desk_with));
    rt.state.route = Route::Workers;
    frame(&mut rt);
    // 22 listeners for the page had room, of which the script removed one, and 21 for each of the
    // other two.
    let lines = log(&rt, "user");
    assert_eq!(lines.last().expect("a line"), "21 calls, 21 loads");
}

/// Catches a section whose items the app reads without an end, items that go without a word, and a
/// **Show more** that stops before the last item.
#[test]
fn a_section_has_at_most_500_items() {
    let shown = |count: usize| {
        let init = format!(
            r#"import {{ addEntry }} from "@usine/desktop/init";
const items = Array.from({{ length: {count} }}, (_, at) => ({{ label: `Item ${{at + 1}}` }}));
addEntry("sidebar", {{ id: "all", title: "All", show: () => ({{ items }}) }});"#
        );
        let (mut rt, _sent) = mount(vec![user_script(&init)], &[]);
        // The focus stays on the row while items appear above it.
        focus(&mut rt, "user.all", "Show more");
        for _ in 0..9 {
            let last = section(&rt, "user.all").pop();
            assert_eq!(last.as_deref(), Some("Show more"));
            press_key(&mut rt, Key::Enter);
        }
        let last = section(&rt, "user.all").pop();
        (last.expect("a row"), log(&rt, "user"))
    };
    assert_eq!(shown(500), ("Item 500".to_owned(), Vec::new()));
    let left_out = "user.all: left out the items after the first 500";
    assert_eq!(
        shown(501),
        ("Item 500".to_owned(), vec![left_out.to_owned()])
    );
}

/// Catches a loop that registers more than the window can hold.
#[test]
fn a_script_adds_at_most_a_hundred_of_each() {
    for (adds, what) in [
        (
            "addCommand({ id: `a${at}`, title: 'A', run: () => {} })",
            "commands",
        ),
        ("bindKey('mod+u', null)", "keys"),
    ] {
        let init = format!(
            r#"import {{ addCommand, bindKey }} from "@usine/desktop/init";
let at = 0;
try {{ for (; at < 1000; at += 1) {adds}; }} catch (error) {{ console.log(at, error.message); }}"#
        );
        let (rt, _sent) = mount(vec![user_script(&init)], &[]);
        let expected = format!("100 A script has at most 100 {what}");
        assert_eq!(log(&rt, "user"), [expected]);
    }
}

/// Catches a key of a command that goes past the limit for keys, and a command that is lost when
/// its new version doesn't fit.
#[test]
fn the_keys_of_commands_count_as_keys() {
    let run = |adds: &str| {
        let init = format!(
            r#"import {{ addCommand, bindKey }} from "@usine/desktop/init";
const chords = ["mod", "alt", "shift+alt", "mod+alt"].flatMap((held) =>
  Array.from("abcdefghijklmnopqrstuvwxy", (key) => `${{held}}+${{key}}`));
const command = (id, key, says = id) =>
  addCommand({{ id, title: "A", key, run: () => console.log(`${{says}} ran`) }});
const attempt = (add) => {{ try {{ add(); }} catch (error) {{ console.log(error.message); }} }};
{adds}"#
        );
        let (mut rt, _sent) = mount(vec![user_script(&init)], &[]);
        press(&mut rt, 'Y');
        log(&rt, "user")
    };
    let full = "A script has at most 100 keys";
    let bound_first = r#"for (const chord of chords) bindKey(chord, null);
attempt(() => command("extra", "mod+shift+y"));
command("keyless");"#;
    assert_eq!(run(bound_first), [full]);

    // The new key takes the place of the old one, and a command that had none keeps its handler.
    let commands_first = r#"chords.slice(1).forEach((chord, at) => command(`c${at}`, chord));
bindKey(chords[0], null);
attempt(() => bindKey("mod+shift+y", null));
attempt(() => command("c0", "mod+shift+y", "replaced"));"#;
    // The command `c99` would be the 100th, so there is room for it.
    let had_none = format!(
        "{commands_first}\ncommand(\"c99\");\nattempt(() => command(\"c99\", \"mod+shift+y\"));"
    );
    assert_eq!(run(commands_first), [full, "replaced ran"]);
    assert_eq!(run(&had_none), [full, full, "replaced ran"]);
}

/// Catches a script that blocks the window again after every launch: from its call, through the
/// note of the watchdog, to the start of the app that reads it.
#[test]
fn a_script_that_blocks_the_window_is_off_after_a_relaunch() {
    let folder = tempfile::tempdir().expect("a folder");
    let root = folder.path();
    let paths = DesktopPaths::from_roots(
        root.join("config"),
        root.join("cache"),
        root.join("data"),
        root.join("instance"),
    );
    let note = paths.blocked_plugin_file.clone();
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        let watchdog = Watchdog::with_limit(note.clone(), Duration::from_millis(20));
        state.desktop_plugins.watchdog = Some(Rc::new(watchdog));
        state.take_plugin_files(all(vec![busy(1_000)], &[]));
    });
    // The time limit ends the call after 100 ms. A regular expression would go on.
    press(&mut rt, 'U');
    eventually(|| note.exists().then_some(()));

    let events = Arc::new(Events::default());
    let sink: Arc<dyn EventSink> = Arc::<Events>::clone(&events);
    let store = Arc::new(MemorySecretStore::persistent());
    let runtime = start_isolated_runtime(LaunchOptions::default(), sink, store, paths);
    let told = eventually(|| {
        events.take().into_iter().find_map(|event| match event {
            BackendEvent::PluginFilesLoaded(files) => Some(files),
            _ => None,
        })
    });
    runtime.shutdown_and_wait();

    let (mut rt, _sent) = mount(Vec::new(), &[]);
    let mut files = all(vec![busy(1_000)], &[]);
    (files.disabled, files.blocked) = (told.disabled, told.blocked);
    apply(&mut rt, BackendEvent::PluginFilesLoaded(files));
    assert_eq!(status(&rt, "user"), Status::Off);
    let words = "init.js is off because usine stopped responding while it ran";
    assert!(rt.state.has_toast(words));
}

/// Catches a window at rest that keeps what its scripts left behind, also because the app of a
/// launch doesn't hear that its window rests.
#[test]
fn the_garbage_of_a_script_goes_when_the_window_rests() {
    let init = r#"import { addCommand } from "@usine/desktop/init";
addCommand({ id: "work", title: "Work", key: "mod+shift+u", run: () => {
  const lines = [];
  for (let at = 0; at < 2000; at += 1) lines.push({ text: `Line ${at}` });
} });"#;
    let app = desktop_app(MIN_WINDOW_SIZE, ColorScheme::Dark, || {
        unreachable!("no window")
    });
    let at_rest = app.on_rest.expect("a callback");
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    let used = |rt: &Runtime<AppState>| {
        let engine = rt.state.desktop_plugins.engine("user").expect("it runs");
        engine.script.allocated_bytes().total()
    };
    rt.update_if(at_rest);
    let before = used(&rt);
    press(&mut rt, 'U');
    let left = used(&rt) - before;
    assert!(left > 200_000, "{left} bytes");
    assert!(!rt.update_if(at_rest), "nothing to draw");
    let kept = used(&rt) - before;
    assert!(kept < left / 4, "{kept} of {left} bytes");
}
