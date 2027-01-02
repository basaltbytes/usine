//! Tests of the script host in a window.

mod cards;
mod console;
mod create;
mod display;
mod fetch;
mod guide;
mod inspectors;
mod limits;
mod pages;
mod requests;
mod sections;
mod versions;
mod watch;

use rune::{Key, KeyEvent, Runtime, TextEdit};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{Can, DeskView};
use usine_rune_core::commands::{AppCommand, BackendEvent};
use usine_rune_core::config::OperatorConfig;
use usine_rune_core::plugins::contract::{self, SlotUse};
use usine_rune_core::plugins::{Place, PluginFiles, PluginSource, ScriptFiles};

use super::pages::CardSlot;
use super::{ScriptState, Status};
use crate::commands::{ids, page_call};
use crate::state::{AppState, Route};
use crate::ui::scenes::plugins::{all, plugin, plugin_from, script, user_script};
use crate::ui::scenes::sample_run_summary;
use crate::ui::tests::shortcut;
use crate::ui::tests_layout::{accessibility_node, mount_scene};

type Mounted = (Runtime<AppState>, UnboundedReceiver<AppCommand>);

const FRAME: f64 = 1.0 / 60.0;

/// Counts the failed runs, as the example of the guide does.
const COUNTS_FAILED: &str = r#"
import { addCommand, addEntry } from "@usine/desktop/init";
import { commands, data } from "@usine/desktop";
addCommand({
  id: "failed",
  title: "Show failed runs",
  key: "mod+shift+u",
  run: () => commands.run("nav.loops", "core"),
});
addEntry("status_bar", {
  id: "failed",
  position: 25,
  show: () => {
    const failed = data.overview()?.recentRuns.filter((run) => run.state === "failed") ?? [];
    return { text: `${failed.length} failed`, tone: "bad", command: "user.failed" };
  },
});
"#;

fn mount(scripts: Vec<ScriptFiles>, off: &[&str]) -> Mounted {
    mount_in("overview", scripts, off)
}

fn mount_in(scene: &str, scripts: Vec<ScriptFiles>, off: &[&str]) -> Mounted {
    let (mut rt, mut sent) = mount_scene(scene, (1360.0, 860.0), |state| {
        state.desk_loaded = true;
        state.take_plugin_files(all(scripts, off));
    });
    frame(&mut rt);
    while sent.try_recv().is_ok() {}
    (rt, sent)
}

fn frame(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.settle_all();
    rt.frame(FRAME);
}

/// Lets `secs` go by, a frame at a time.
fn wait(rt: &mut Runtime<AppState>, secs: f64) {
    let mut left = secs;
    while left > 0.0 {
        rt.frame(0.1);
        left -= 0.1;
    }
    frame(rt);
}

/// The command key with `key`, and with Shift when `key` is in upper case.
fn chord(key: char) -> KeyEvent {
    let mut event = shortcut(key.to_ascii_lowercase());
    event.mods.shift = key.is_ascii_uppercase();
    event
}

fn press(rt: &mut Runtime<AppState>, key: char) {
    rt.key(chord(key));
    frame(rt);
}

fn press_key(rt: &mut Runtime<AppState>, key: Key) {
    rt.key(KeyEvent::from(key));
    frame(rt);
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|state, tx| state.apply_backend_event(event, tx));
    frame(rt);
}

/// Has the app read `script` again after a save.
fn save(rt: &mut Runtime<AppState>, script: ScriptFiles) {
    let files = PluginFiles {
        scripts: vec![script],
        ..PluginFiles::default()
    };
    apply(rt, BackendEvent::PluginFilesLoaded(files));
}

/// Has the app connect to another instance, which shows the same overview.
fn connect_elsewhere(rt: &mut Runtime<AppState>) {
    let overview = rt.state.overview.clone().expect("overview");
    let mut server = rt.state.server.clone();
    server.remote_origin = Some("other.example.com".to_owned());
    server.url = Some("https://other.example.com".to_owned());
    apply(rt, BackendEvent::ServerStatusChanged(server));
    apply(rt, BackendEvent::OverviewLoaded(overview));
}

fn configure(rt: &mut Runtime<AppState>, keymap: Value, layout: Value) {
    let config = OperatorConfig {
        keymap,
        layout,
        ..Default::default()
    };
    apply(rt, BackendEvent::OperatorConfigLoaded(Ok(config)));
}

/// The entries of the status bar from left to right, each with its text.
fn status_bar(rt: &Runtime<AppState>) -> Vec<(String, String)> {
    let elements = rt.elements();
    let shown = elements.iter().filter(|e| !e.exiting);
    let items = shown.filter_map(|e| {
        let id = e.key.as_deref()?.strip_prefix("status-")?;
        (id != "bar").then_some((e.rect[0], id, &e.path))
    });
    let mut items: Vec<_> = items.collect();
    items.sort_by(|a, b| a.0.total_cmp(&b.0));
    let text_of = |path: &str| {
        let inside = elements.iter().filter(|e| e.path.starts_with(path));
        let texts: Vec<&str> = inside.filter_map(|e| e.text.as_deref()).collect();
        texts.join(" ")
    };
    let items = items.into_iter();
    items
        .map(|(_, id, path)| (id.to_owned(), text_of(path)))
        .collect()
}

fn entry(rt: &Runtime<AppState>, id: &str) -> Option<String> {
    let mut entries = status_bar(rt).into_iter();
    entries.find_map(|(entry, text)| (entry == id).then_some(text))
}

fn ids_of(rt: &Runtime<AppState>) -> Vec<String> {
    status_bar(rt).into_iter().map(|(id, _)| id).collect()
}

fn calls(rt: &Runtime<AppState>, id: &str) -> u64 {
    let script = rt.state.desktop_plugins.get(id).expect("script");
    script.running().expect("it runs").engine.calls_made()
}

fn status(rt: &Runtime<AppState>, id: &str) -> Status {
    let script = rt.state.desktop_plugins.get(id).expect("script");
    script.status()
}

fn problem(rt: &Runtime<AppState>, id: &str) -> Option<String> {
    let script = rt.state.desktop_plugins.get(id).expect("script");
    script.problem()
}

fn page(rt: &Runtime<AppState>) -> String {
    page_call(&rt.state.route).to_string()
}

fn focused(rt: &Runtime<AppState>) -> Option<String> {
    rt.elements().into_iter().find(|e| e.focused)?.key
}

fn desk(rt: &Runtime<AppState>, failed: usize) -> DeskView {
    let mut desk = rt.state.desk.clone();
    let outcome = desk.last_outcomes.first().cloned().expect("an outcome");
    let outcomes = (0..failed).map(|at| {
        let mut outcome = outcome.clone();
        outcome.run = sample_run_summary(&format!("run-{at}"), "core/implement", "Failed");
        outcome
    });
    desk.last_outcomes = outcomes.collect();
    desk
}

/// What a plugin with the command `open` on `key` and the entry `item` declares.
fn declares(id: &str, key: &str) -> Value {
    json!({
        "commands": [{ "id": "open", "title": format!("Open {id}"), "key": key }],
        "slots": { "status_bar": [{ "id": "item", "position": 35 }] },
    })
}

/// A plugin with the command `open` on `key` and the entry `item`.
fn opens(id: &str, key: &str, code: &str) -> ScriptFiles {
    let contributes = declares(id, key);
    let mut name = id.to_owned();
    name[..1].make_ascii_uppercase();
    plugin(id, &name, contributes, code)
}

/// The plugin `builds` for the contract 0.99, which the app doesn't have.
fn newer(code: &str) -> ScriptFiles {
    for_contract("0.99", declares("builds", "mod+shift+u"), json!([]), code)
}

/// The plugin `builds` for the contract `version`, in which the fields can have another form.
fn for_contract(version: &str, contributes: Value, egress: Value, code: &str) -> ScriptFiles {
    let manifest = json!({
        "id": "builds",
        "name": "Builds",
        "version": "0.2.0",
        "contract": version,
        "contributes": contributes,
        "egress": egress,
    });
    plugin_from(PluginSource::Installed, "builds", &manifest, code)
}

/// The log of a script, with an entry that it counts as often as that came.
fn log(rt: &Runtime<AppState>, id: &str) -> Vec<String> {
    let script = rt.state.desktop_plugins.get(id).expect("script");
    let lines = script.log().into_iter();
    lines
        .flat_map(|line| std::iter::repeat_n(line.text, line.count))
        .collect()
}

/// The code of a plugin whose command opens `page`, and whose entry says `text`.
fn code(page: &str, text: &str) -> String {
    format!(
        r#"import {{ commands, definePlugin }} from "@usine/desktop";
export default definePlugin({{
  commands: {{ open: () => commands.run("{page}", "core") }},
  slots: {{ status_bar: {{ item: () => ({{ text: "{text}", command: "builds.open" }}) }} }},
}});"#
    )
}

/// Catches a handler that only one of the key, the palette, and the status bar reaches.
#[test]
fn a_command_runs_from_its_key_the_palette_and_its_entry() {
    let (mut rt, _sent) = mount(vec![user_script(COUNTS_FAILED)], &[]);
    let opened = |rt: &mut Runtime<AppState>, by: &str| {
        assert_eq!(page(rt), "nav.loops:core", "{by}");
        rt.state.route = Route::Overview;
        frame(rt);
    };

    press(&mut rt, 'U');
    opened(&mut rt, "key");

    rt.click("status-user.failed");
    frame(&mut rt);
    opened(&mut rt, "status bar entry");

    rt.state.palette_open = true;
    rt.state.palette_query = TextEdit::new("Show failed runs");
    rt.state.palette_query.focused = true;
    frame(&mut rt);
    press_key(&mut rt, Key::Enter);
    opened(&mut rt, "palette");
}

/// Catches scripts that bypass the user's `config.json`.
#[test]
fn keymap_and_layout_apply_to_what_a_script_adds() {
    let (mut rt, _sent) = mount(vec![user_script(COUNTS_FAILED)], &[]);
    assert_eq!(
        ids_of(&rt),
        ["connection", "running", "user.failed", "needs-you", "usage"]
    );

    configure(
        &mut rt,
        json!({ "mod+shift+u": null, "mod+u": "user.failed" }),
        json!({ "status_bar": ["user.failed", "connection"] }),
    );
    assert_eq!(ids_of(&rt), ["user.failed", "connection"]);
    press(&mut rt, 'U');
    assert_eq!(rt.state.route, Route::Overview);
    press(&mut rt, 'u');
    assert_eq!(page(&rt), "nav.loops:core");

    configure(&mut rt, json!({}), json!({ "status_bar": ["connection"] }));
    assert_eq!(ids_of(&rt), ["connection"]);
}

/// Catches a script that runs in every frame.
#[test]
fn an_idle_frame_calls_no_script() {
    let (mut rt, _sent) = mount(vec![user_script(COUNTS_FAILED)], &[]);
    assert!(entry(&rt, "user.failed").is_some());
    let before = calls(&rt, "user");
    for _ in 0..10 {
        frame(&mut rt);
    }
    assert_eq!(calls(&rt, "user"), before);
}

/// Catches an entry that shows old data, and one that runs for data that it didn't read.
#[test]
fn an_entry_follows_only_the_data_that_it_read() {
    let (mut rt, _sent) = mount(vec![user_script(COUNTS_FAILED)], &[]);
    let desk_with = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(desk_with.clone()));
    assert_eq!(entry(&rt, "user.failed").as_deref(), Some("3 failed"));

    let before = calls(&rt, "user");
    // The same data again, and a page that the entry didn't read.
    apply(&mut rt, BackendEvent::DeskLoaded(desk_with));
    rt.state.route = Route::Workers;
    frame(&mut rt);
    assert_eq!(calls(&rt, "user"), before);
}

/// Catches a typo that empties the status bar, and one that nothing explains.
#[test]
fn a_save_that_fails_keeps_the_version_that_ran() {
    let (mut rt, _sent) = mount(vec![user_script(COUNTS_FAILED)], &[]);
    let before = entry(&rt, "user.failed");
    assert!(before.is_some());

    save(&mut rt, user_script("const one = 1;\nconst = 2;\n"));
    assert_eq!(entry(&rt, "user.failed"), before);
    assert!(
        rt.state
            .has_error_toast("Couldn't reload init.js: init.js:2: ")
    );
    assert_eq!(status(&rt, "user"), Status::Error);

    save(&mut rt, user_script("const one = 1;\n\ntotal();\n"));
    assert_eq!(entry(&rt, "user.failed"), before);
    let words = "Couldn't reload init.js: init.js:3: total is not defined";
    assert!(rt.state.has_error_toast(words));

    // The same file as at the start applies again.
    save(
        &mut rt,
        user_script(&COUNTS_FAILED.replace("} failed`", "} broke`")),
    );
    let text = entry(&rt, "user.failed").expect("entry");
    assert!(text.ends_with("broke"), "{text}");
    assert_eq!(status(&rt, "user"), Status::On);
}

/// Catches a script that applies in part when it fails at its first start.
#[test]
fn a_first_start_that_fails_adds_nothing() {
    let (rt, _sent) = mount(
        vec![user_script(&format!("{COUNTS_FAILED}\ntotal();"))],
        &[],
    );
    assert_eq!(entry(&rt, "user.failed"), None);
    assert_eq!(entry(&rt, "plugins").as_deref(), Some("1 plugin error"));
}

/// Catches a plugin that loses its key to another one when it starts again, and one that never
/// gets it because it was installed later.
#[test]
fn a_plugin_that_reloads_keeps_the_key_that_it_had() {
    let first = opens("builds", "mod+shift+u", &code("nav.board", "Builds"));
    let second = opens("deploys", "mod+shift+u", &code("nav.loops", "Deploys"));
    let (mut rt, _sent) = mount(vec![first, second], &[]);
    press(&mut rt, 'U');
    assert_eq!(page(&rt), "nav.board:core");

    let changed = opens("builds", "mod+shift+u", &code("nav.board", "Changed"));
    save(&mut rt, changed);
    assert_eq!(entry(&rt, "builds.item").as_deref(), Some("Changed"));
    rt.state.route = Route::Overview;
    frame(&mut rt);
    press(&mut rt, 'U');
    assert_eq!(page(&rt), "nav.board:core");

    let alphabetically_first = opens("alerts", "mod+shift+u", &code("nav.tasks", "Alerts"));
    save(&mut rt, alphabetically_first);
    press(&mut rt, 'U');
    assert_eq!(page(&rt), "nav.tasks:core");
}

/// Catches a loop that takes the other scripts with it, and one that starts again for ever.
#[test]
fn an_endless_loop_stops_one_script_which_starts_again_once() {
    let loops = r#"import { definePlugin } from "@usine/desktop";
export default definePlugin({
  commands: { open: () => { for (;;) {} } },
  slots: { status_bar: { item: () => ({ text: "Loops" }) } },
});"#;
    let builds = opens("builds", "mod+shift+y", &code("nav.board", "Builds"));
    let (mut rt, _sent) = mount(vec![builds, opens("endless", "mod+shift+u", loops)], &[]);

    press(&mut rt, 'U');
    assert!(
        rt.state
            .has_error_toast("Endless stopped: it ran for too long")
    );
    assert_eq!(status(&rt, "endless"), Status::Error);
    assert_eq!(entry(&rt, "endless.item"), None);
    assert_eq!(entry(&rt, "builds.item").as_deref(), Some("Builds"));

    wait(&mut rt, 2.2);
    assert_eq!(status(&rt, "endless"), Status::On);
    assert_eq!(entry(&rt, "endless.item").as_deref(), Some("Loops"));

    press(&mut rt, 'U');
    wait(&mut rt, 5.0);
    assert_eq!(status(&rt, "endless"), Status::Error);
    press(&mut rt, 'Y');
    assert_eq!(page(&rt), "nav.board:core");
}

/// Catches a script that fills the memory, and one whose many small timers hold every frame.
#[test]
fn a_script_stops_at_the_memory_limit_and_when_its_timers_together_take_too_long() {
    let fills = r#"import { addCommand } from "@usine/desktop/init";
addCommand({ id: "fill", title: "Fill", key: "mod+shift+u", run: () => {
  const all = [];
  for (;;) all.push("x".repeat(1 << 20) + all.length);
} });"#;
    let (mut rt, _sent) = mount(vec![user_script(fills)], &[]);
    press(&mut rt, 'U');
    assert!(rt.state.has_error_toast("init.js stopped: out of memory"));

    let timers = r#"const work = () => { const end = Date.now() + 1e9; let n = 0;
  while (n < 400000) n += 1; };
for (let i = 0; i < 90; i += 1) setTimeout(work, 100);"#;
    let (mut rt, _sent) = mount(vec![user_script(timers)], &[]);
    wait(&mut rt, 0.5);
    assert!(
        rt.state
            .has_error_toast("init.js stopped: it ran for too long")
    );
}

/// Catches a handler that throws and takes the status bar with it.
#[test]
fn an_entry_that_throws_says_so_and_the_others_stay() {
    let throws = r#"import { addEntry } from "@usine/desktop/init";
addEntry("status_bar", { id: "bad", position: 25, show: () => total });
addEntry("status_bar", { id: "good", position: 26, show: () => ({ text: "Good" }) });"#;
    let (mut rt, _sent) = mount(vec![user_script(throws)], &[]);
    assert_eq!(entry(&rt, "user.bad").as_deref(), Some("init.js"));
    assert_eq!(entry(&rt, "user.good").as_deref(), Some("Good"));
    assert!(entry(&rt, "running").is_some());
    assert_eq!(entry(&rt, "plugins").as_deref(), Some("1 plugin error"));

    rt.click("status-user.bad");
    frame(&mut rt);
    assert!(rt.state.desktop_plugins.dialog_open);
    assert_eq!(rt.state.desktop_plugins.detail.as_deref(), Some("user"));
}

/// Catches a command whose error only the log has.
#[test]
fn a_command_that_throws_names_its_title_and_the_message() {
    let throws = r#"import { addCommand } from "@usine/desktop/init";
addCommand({ id: "a", title: "Show failed runs", key: "mod+shift+u", run: () => total });
addCommand({ id: "b", title: "Wait", key: "mod+shift+y", run: async () => { throw new Error("late"); } });"#;
    let (mut rt, _sent) = mount(vec![user_script(throws)], &[]);
    press(&mut rt, 'U');
    assert!(rt.state.has_error_toast("Show failed runs failed: "));
    assert!(rt.state.has_error_toast("total is not defined"));
    press(&mut rt, 'Y');
    assert!(rt.state.has_error_toast("Wait failed: "));
}

/// Catches a plugin that changes something on the server without the user.
#[test]
fn a_plugin_only_opens_and_arranges_and_init_js_runs_everything() {
    // The page of a task whose run can be retried.
    let retries = |script: ScriptFiles, by: &dyn Fn(&mut Runtime<AppState>)| {
        let (mut rt, mut sent) = mount_in("task", vec![script], &[]);
        let task = rt.state.active_task.as_mut().and_then(|t| t.task.as_mut());
        task.expect("task").runs[0].can.retry = Can::allowed();
        frame(&mut rt);
        by(&mut rt);
        frame(&mut rt);
        let sent = std::iter::from_fn(|| sent.try_recv().ok());
        let actions = sent.filter(|sent| matches!(sent, AppCommand::RunAction { .. }));
        (actions.count(), rt)
    };
    let key = |rt: &mut Runtime<AppState>| press(rt, 'U');

    let plugin = r#"import { commands, definePlugin } from "@usine/desktop";
export default definePlugin({
  commands: { open: async () => console.log(JSON.stringify(await commands.run("run.retry"))) },
  slots: { status_bar: { item: () => ({ text: "Retry", command: "run.retry" }) } },
});"#;
    let builds = opens("builds", "mod+shift+u", plugin);
    let entry = |id: &'static str| move |rt: &mut Runtime<AppState>| rt.click(id);
    assert_eq!(retries(builds.clone(), &entry("status-builds.item")).0, 0);
    let (actions, rt) = retries(builds, &key);
    assert_eq!(actions, 0);
    let log = log(&rt, "builds");
    let refusal = "A plugin can't run run.retry";
    assert!(log.iter().any(|line| line == refusal), "{log:?}");
    let answer = format!(r#"{{"ran":false,"reason":"{refusal}"}}"#);
    assert!(log.contains(&answer), "{log:?}");

    let init = r#"import { addCommand, addEntry } from "@usine/desktop/init";
import { commands } from "@usine/desktop";
addCommand({ id: "retry", title: "Retry", key: "mod+shift+u",
  run: () => commands.run("run.retry") });
addEntry("status_bar", { id: "retry", show: () => ({ text: "Retry", command: "run.retry" }) });"#;
    assert_eq!(retries(user_script(init), &key).0, 1);
    let press_entry = entry("status-user.retry");
    assert_eq!(retries(user_script(init), &press_entry).0, 1);
}

/// Catches a plugin that leaves something behind, and a switch that the next start forgets.
#[test]
fn a_plugin_that_is_off_gives_back_what_it_covered() {
    // The plugin covers the key of a plugin that comes after it.
    let first = opens("builds", "mod+shift+u", &code("nav.board", "Builds"));
    let second = opens("deploys", "mod+shift+u", &code("nav.loops", "Deploys"));
    let scripts = vec![first, second];
    let (mut rt, mut sent) = mount(scripts.clone(), &[]);
    rt.update(|state, tx| {
        state.run_command(ids::DESKTOP_PLUGINS_TOGGLE.on("builds"), tx);
    });
    frame(&mut rt);
    let saved = std::iter::from_fn(|| sent.try_recv().ok()).any(|sent| {
        matches!(sent, AppCommand::SetPluginEnabled { id, enabled: false } if id == "builds")
    });
    assert!(saved);

    let (after_restart, _sent) = mount(scripts, &["builds"]);
    for mut rt in [rt, after_restart] {
        assert_eq!(status(&rt, "builds"), Status::Off);
        assert_eq!(entry(&rt, "builds.item"), None);
        assert!(!rt.state.commands.can_run(&"builds.open".into(), &rt.state));
        press(&mut rt, 'U');
        assert_eq!(page(&rt), "nav.loops:core");
    }
}

/// Catches a plugin that runs against functions that this version doesn't have, or that it had
/// before, and an error about a field that has another form in the contract of the plugin.
#[test]
fn a_plugin_for_another_contract_is_not_started() {
    let ours = declares("builds", "mod+shift+u");
    for (version, contributes, egress) in [
        ("0.8", ours, json!([])),
        ("0.99", json!(["open"]), json!({ "ci.example.com": "all" })),
    ] {
        let code = code("nav.board", "Builds");
        let other = for_contract(version, contributes, egress, &code);
        let (mut rt, _sent) = mount(vec![other], &[]);
        assert_eq!(status(&rt, "builds"), Status::NotCompatible, "{version}");
        assert_eq!(entry(&rt, "builds.item"), None);
        rt.update(|state, tx| {
            state.run_command(ids::DESKTOP_PLUGINS_OPEN.on("builds"), tx);
        });
        frame(&mut rt);
        let words = format!(
            "Builds requires contract {version}. This version of usine has {}.",
            contract::VERSION
        );
        let mut shown = rt.elements().into_iter().filter_map(|e| e.text);
        assert!(shown.any(|text| text == words), "{version}");
    }
}

/// Catches a script that is off without a word after it blocked the window.
#[test]
fn a_script_that_blocked_the_window_is_named_and_off() {
    let builds = opens("builds", "mod+shift+u", &code("nav.board", "Builds"));
    let (mut rt, _sent) = mount(Vec::new(), &[]);
    let mut files = all(vec![builds], &["builds"]);
    files.blocked = Some("builds".to_owned());
    apply(&mut rt, BackendEvent::PluginFilesLoaded(files));
    let words = "Builds is off because usine stopped responding while it ran";
    assert!(rt.state.has_toast(words));
    assert_eq!(status(&rt, "builds"), Status::Off);

    // `--no-plugins` reads no scripts, so only the ID is known.
    let (mut rt, _sent) = mount(Vec::new(), &[]);
    let mut files = all(Vec::new(), &["user"]);
    files.blocked = Some("user".to_owned());
    apply(&mut rt, BackendEvent::PluginFilesLoaded(files));
    let words = "init.js is off because usine stopped responding while it ran";
    assert!(rt.state.has_toast(words));
}

/// Catches a slot that scripts can't use and that no row of the contract explains, and one that the
/// contract opens and no script can draw in.
#[test]
fn every_slot_has_a_row_in_the_contract() {
    let mut slots = crate::slots::Slots::default();
    let named: Vec<&str> = slots.named().iter().map(|(name, _)| *name).collect();
    let rows: Vec<&str> = contract::SLOTS.iter().map(|(name, _)| *name).collect();
    assert_eq!(named, rows);
    let views = contract::SLOTS
        .iter()
        .filter(|(_, slot_use)| *slot_use == SlotUse::Shape("view"));
    let mut views: Vec<&str> = views.map(|(name, _)| *name).collect();
    let slots = CardSlot::ALL.iter().filter(|slot| **slot != CardSlot::Page);
    let mut drawn: Vec<&str> = slots.map(|slot| slot.name()).collect();
    views.sort_unstable();
    drawn.sort_unstable();
    assert_eq!(views, drawn);
    for (name, slot_use) in contract::SLOTS {
        match slot_use {
            // The app draws no other shape.
            SlotUse::Shape("status" | "rows" | "view") => {}
            SlotUse::Shape(shape) => panic!("{name}: {shape}"),
            SlotUse::Closed(reason) => assert!(!reason.is_empty(), "{name}"),
        }
    }
}

/// Catches a plugin that starts although nothing needs it, and a command that is lost while its
/// plugin starts.
#[test]
fn a_plugin_starts_when_its_entry_shows_or_its_command_runs() {
    let builds = opens("builds", "mod+shift+u", &code("nav.board", "Builds"));
    let (mut rt, _sent) = mount(Vec::new(), &[]);
    configure(&mut rt, json!({}), json!({ "status_bar": ["connection"] }));
    let loaded = BackendEvent::PluginFilesLoaded(all(vec![builds], &[]));
    apply(&mut rt, loaded);
    let waits = |rt: &Runtime<AppState>| {
        let script = rt.state.desktop_plugins.get("builds").expect("script");
        matches!(script.state, ScriptState::Waiting(..))
    };
    assert!(waits(&rt));
    press(&mut rt, 'U');
    frame(&mut rt);
    assert!(!waits(&rt));
    assert_eq!(page(&rt), "nav.board:core");
}

/// Catches a plugin that declares nothing yet adds something in code, and declared parts that
/// have no code.
#[test]
fn the_manifest_and_the_code_of_a_plugin_agree() {
    let imports = r#"import { addCommand } from "@usine/desktop/init";
addCommand({ id: "a", title: "A", run: () => {} });"#;
    let (rt, _sent) = mount(vec![opens("builds", "mod+shift+u", imports)], &[]);
    let words = problem(&rt, "builds").expect("problem");
    assert!(words.contains("Declare it in plugin.json"), "{words}");

    let nothing = r#"import { definePlugin } from "@usine/desktop";
export default definePlugin({ commands: { open: () => {} } });"#;
    let (rt, _sent) = mount(vec![opens("builds", "mod+shift+u", nothing)], &[]);
    let words = problem(&rt, "builds").expect("problem");
    assert!(words.contains("item"), "{words}");
}

/// Catches a script that covers the window with its toasts.
#[test]
fn a_script_shows_three_toasts_in_ten_seconds() {
    let shouts = r#"import { toast } from "@usine/desktop";
for (const at of [1, 2, 3, 4]) toast(`Toast ${at}`, { tone: "bad" });"#;
    let (rt, _sent) = mount(vec![user_script(shouts)], &[]);
    assert!(rt.state.has_error_toast("init.js: Toast 1"));
    assert!(rt.state.has_error_toast("init.js: Toast 3"));
    assert!(!rt.state.has_error_toast("Toast 4"));
}

/// Catches scripts that go on with the runs of the instance that the user left.
#[test]
fn every_script_starts_again_when_the_connection_changes() {
    let counts = r#"import { addEntry } from "@usine/desktop/init";
let drawn = 0;
addEntry("status_bar", { id: "count", show: () => ({ text: `${drawn += 1} drawn` }) });
setTimeout(() => {}, 60);"#;
    let (mut rt, _sent) = mount(vec![user_script(counts)], &[]);
    wait(&mut rt, 0.3);
    assert_eq!(entry(&rt, "user.count").as_deref(), Some("2 drawn"));
    connect_elsewhere(&mut rt);
    assert_eq!(entry(&rt, "user.count").as_deref(), Some("1 drawn"));
}

/// Catches unknown IDs that are reported before the scripts could register theirs, and mistakes
/// that `--no-plugins` hides.
#[test]
fn an_unknown_id_is_named_after_the_scripts_started() {
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |_| {});
    let theme = BackendEvent::ThemeLoaded(Some("acme.midnight".to_owned()));
    apply(&mut rt, theme);
    let keymap = json!({ "mod+u": "user.failed", "mod+shift+y": "user.typo" });
    configure(&mut rt, keymap, json!({}));
    assert!(!rt.state.has_toast("user."));
    assert!(!rt.state.has_toast("acme.midnight"));
    let loaded = all(vec![user_script(COUNTS_FAILED)], &[]);
    apply(&mut rt, BackendEvent::PluginFilesLoaded(loaded));
    frame(&mut rt);
    assert!(rt.state.has_toast("user.typo"));
    assert!(rt.state.has_toast("acme.midnight"));
    assert!(!rt.state.has_toast("user.failed"));

    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        state.desktop_plugins.leave_out();
        state.take_plugin_files(all(Vec::new(), &[]));
    });
    let keymap = json!({ "mod+u": "user.failed", "mod+shift+y": "nav.typo" });
    configure(&mut rt, keymap, json!({}));
    assert!(rt.state.has_toast("nav.typo"));
    assert!(!rt.state.has_toast("user.failed"));
}

/// Opens the dialog from the account menu with the keyboard.
fn open_dialog() -> Mounted {
    let scripts = vec![
        user_script(COUNTS_FAILED),
        opens("builds", "mod+shift+b", &code("nav.board", "Builds")),
    ];
    let (mut rt, sent) = mount(scripts, &[]);
    for _ in 0..200 {
        press_key(&mut rt, Key::Tab);
        if focused(&rt).as_deref() == Some("sidebar-account") {
            break;
        }
    }
    press_key(&mut rt, Key::Enter);
    let elements = rt.elements().into_iter();
    let items = elements.filter(|e| e.role == "menuitem" && !e.exiting);
    let mut labels = items.filter_map(|e| e.label);
    let place = labels.position(|label| label == "Desktop plugins…");
    for _ in 0..place.expect("the menu lists the dialog") {
        press_key(&mut rt, Key::Down);
    }
    press_key(&mut rt, Key::Enter);
    wait(&mut rt, 0.5);
    assert!(rt.state.desktop_plugins.dialog_open);
    (rt, sent)
}

/// Catches a dialog that only the mouse can use, and one that loses the place of the focus.
#[test]
fn the_keyboard_reaches_every_part_of_the_dialog() {
    let (mut rt, _sent) = open_dialog();
    assert_eq!(focused(&rt).as_deref(), Some("desktop-plugin-user"));
    press_key(&mut rt, Key::Down);
    assert_eq!(focused(&rt).as_deref(), Some("desktop-plugin-builds"));

    press_key(&mut rt, Key::Text(" ".to_owned()));
    assert_eq!(status(&rt, "builds"), Status::Off);
    let switch = accessibility_node(&rt, "desktop-plugin-switch-builds");
    assert_eq!(switch["name"], "Builds", "{switch}");
    let states = switch["states"].as_array().expect("a switch has a state");
    assert!(states.contains(&"unchecked".into()), "{switch}");
    press_key(&mut rt, Key::Text(" ".to_owned()));
    assert_ne!(status(&rt, "builds"), Status::Off);
    let switch = accessibility_node(&rt, "desktop-plugin-switch-builds");
    let states = switch["states"].as_array().expect("a switch has a state");
    assert!(states.contains(&"checked".into()), "{switch}");

    press_key(&mut rt, Key::Enter);
    assert_eq!(rt.state.desktop_plugins.detail.as_deref(), Some("builds"));
    assert_eq!(focused(&rt).as_deref(), Some("desktop-plugins-back"));
    press_key(&mut rt, Key::Escape);
    assert_eq!(rt.state.desktop_plugins.detail, None);
    assert!(rt.state.desktop_plugins.dialog_open);
    assert_eq!(focused(&rt).as_deref(), Some("desktop-plugin-builds"));
    press_key(&mut rt, Key::Escape);
    wait(&mut rt, 0.5);
    assert!(!rt.state.desktop_plugins.dialog_open);
    assert_eq!(focused(&rt).as_deref(), Some("sidebar-account"));
}

/// Catches details that Escape closes with the dialog when the focus is on another control.
#[test]
fn escape_leaves_the_details_first_from_any_control() {
    let (mut rt, _sent) = open_dialog();
    press_key(&mut rt, Key::Enter);
    press_key(&mut rt, Key::Tab);
    press_key(&mut rt, Key::Tab);
    press_key(&mut rt, Key::Escape);
    assert!(rt.state.desktop_plugins.dialog_open);
    assert_eq!(rt.state.desktop_plugins.detail, None);
}

/// Catches details that show the key of the manifest after the user moved it, and a log that hides
/// how often an entry came.
#[test]
fn the_details_show_full_ids_the_key_that_works_and_the_log() {
    let (rt, _sent) = mount_scene("desktop-plugins-detail", (1360.0, 860.0), |_| {});
    let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    for shown in [
        "builds.open",
        "builds.running",
        "Watching the builds of acme/core",
        "E",
    ] {
        assert!(texts.iter().any(|text| text == shown), "{shown}: {texts:?}");
    }
    assert!(!texts.iter().any(|text| text == "B"));
    let repeats = texts.iter().any(|text| text.starts_with("×3, last at "));
    assert!(repeats, "{texts:?}");
}

/// Catches modules of `lib/` and TypeScript that discovery finds but the engine can't run.
#[test]
fn init_ts_runs_and_imports_from_lib_but_not_from_outside() {
    let mount_files = |entry: &str| {
        let lib = "export const words = (count: number): string => `${count} runs`;";
        let files = [("init.ts", entry), ("lib/words.ts", lib)];
        mount(vec![script(Place::User, &files)], &[]).0
    };
    let rt = mount_files(
        r#"import { addEntry } from "@usine/desktop/init";
import type { StatusItem } from "@usine/desktop";
import { words } from "./lib/words";
addEntry("status_bar", { id: "runs", show: (): StatusItem => ({ text: words(3) }) });"#,
    );
    assert_eq!(entry(&rt, "user.runs").as_deref(), Some("3 runs"));

    let rt = mount_files(r#"import config from "../config.json"; console.log(config);"#);
    let words = problem(&rt, "user").expect("problem");
    assert!(words.contains("../config.json"), "{words}");
}
