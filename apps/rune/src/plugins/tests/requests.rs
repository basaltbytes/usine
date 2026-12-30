//! What scripts read, and what they ask of the app.

use usine_rune_core::api::types::{FactoryOverview, NeedView};

use super::versions::{compile, mount_held};
use super::*;
use crate::commands::Command;
use crate::slots::Tone;
use crate::theme::icons;
use crate::ui::tests::traced;

/// Catches a request that is lost because a later entry of the script never returns.
#[test]
fn a_request_is_served_before_the_next_entry_draws() {
    let init = r#"import { addEntry } from "@usine/desktop/init";
import { toast } from "@usine/desktop";
addEntry("status_bar", { id: "first", position: 1, show: () => {
  toast("First drawn");
  return { text: "First" };
} });
addEntry("status_bar", { id: "second", position: 2, show: () => { for (;;) {} } });"#;
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    assert!(rt.state.has_toast("init.js: First drawn"));
}

/// Catches an entry that runs a command in every frame, because the answer has it draw again.
#[test]
fn an_entry_cannot_run_a_command() {
    let mount_entry = |show: &str| {
        let init = format!(
            r#"import {{ addEntry }} from "@usine/desktop/init";
import {{ commands }} from "@usine/desktop";
addEntry("status_bar", {{ id: "refresh", show: () => {{ {show} return {{ text: "Fresh" }}; }} }});"#
        );
        let (mut rt, mut sent) = mount(vec![user_script(&init)], &[]);
        let before = calls(&rt, "user");
        for _ in 0..10 {
            frame(&mut rt);
        }
        assert_eq!(calls(&rt, "user"), before, "{show}");
        assert!(sent.try_recv().is_err(), "{show}");
        rt
    };
    let rt = mount_entry(r#"commands.run("view.refresh");"#);
    let words = problem(&rt, "user").expect("problem");
    assert!(words.contains("show can't run a command"), "{words}");

    let rt = mount_entry(r#"Promise.resolve().then(() => commands.run("view.refresh"));"#);
    assert_eq!(entry(&rt, "user.refresh").as_deref(), Some("Fresh"));
}

/// A plugin with the command `open` on mod+shift+u, and `more`.
fn two_commands(open: &str, more: &str) -> ScriptFiles {
    let contributes = json!({
        "commands": [
            { "id": "open", "title": "Open", "key": "mod+shift+u" },
            { "id": "more", "title": "More" },
        ],
    });
    let code = format!(
        r#"import {{ commands, definePlugin }} from "@usine/desktop";
export default definePlugin({{ commands: {{ open: {open}, more: {more} }} }});"#
    );
    plugin("builds", "Builds", contributes, &code)
}

fn count(log: &[String], text: &str) -> usize {
    log.iter().filter(|line| *line == text).count()
}

/// Catches commands that each run several others, and hold the window although no single call
/// takes long.
#[test]
fn a_script_runs_a_few_commands_in_one_frame() {
    let open = r#"() => commands.run("builds.more")"#;
    let more = r#"() => {
      console.log("ran");
      for (let at = 0; at < 10; at += 1) commands.run("builds.more");
    }"#;
    let (mut rt, _sent) = mount(vec![two_commands(open, more)], &[]);
    press(&mut rt, 'U');
    let lines = log(&rt, "builds");
    let refusal = "A script runs at most 32 commands in one frame";
    assert_eq!(count(&lines, refusal), 1, "{lines:?}");
    let ran = count(&lines, "ran");
    assert!((2..=32).contains(&ran), "{ran}");
    frame(&mut rt);
    assert_eq!(status(&rt, "builds"), Status::On);

    let busy = r#"() => { const end = Date.now() + 40; while (Date.now() < end) {} }"#;
    let open = r#"() => { for (let at = 0; at < 5; at += 1) commands.run("builds.more"); }"#;
    let (mut rt, _sent) = mount(vec![two_commands(open, busy)], &[]);
    press(&mut rt, 'U');
    let words = "Builds stopped: it ran for too long";
    assert!(rt.state.has_error_toast(words));
}

/// Catches a loop that queues more work than the window can do, and a promise that never settles
/// because its request was left out.
#[test]
fn a_handler_asks_for_a_few_things_at_a_time() {
    let open = r#"async () => {
      const all = Array.from({ length: 100 }, () => commands.run("worker.open"));
      const reasons = (await Promise.all(all)).map((answer) => answer.reason);
      const left = reasons.filter((reason) => reason.startsWith("Requests left out"));
      console.log(`${reasons.length} answers, ${left.length} left out`);
    }"#;
    let (mut rt, _sent) = mount(vec![two_commands(open, "() => {}")], &[]);
    press(&mut rt, 'U');
    frame(&mut rt);
    let lines = log(&rt, "builds");
    assert_eq!(count(&lines, "100 answers, 68 left out"), 1, "{lines:?}");
    let refusal = "Requests left out: a script has at most 32 at the same time";
    assert_eq!(count(&lines, refusal), 1, "{lines:?}");
}

/// Catches a command whose error nobody reads, because what it asked for before fills the queue.
#[test]
fn a_command_that_fails_after_it_filled_the_queue_says_why() {
    let asks = r#"for (let at = 0; at < 32; at += 1) commands.run("worker.open");"#;
    let fails = r#"throw new Error("failed after queue filled");"#;
    for open in [
        format!("() => {{ {asks} {fails} }}"),
        format!("async () => {{ {asks} {fails} }}"),
        format!("async () => {{ await null; {asks} {fails} }}"),
    ] {
        let (mut rt, _sent) = mount(vec![two_commands(&open, "() => {}")], &[]);
        press(&mut rt, 'U');
        frame(&mut rt);
        let toast = "Open failed: init.js:2: failed after queue filled";
        assert!(rt.state.has_error_toast(toast), "{open}");
        let lines = log(&rt, "builds");
        let logged = lines.iter().any(|line| line.contains("after queue filled"));
        assert!(logged, "{lines:?}");
    }
}

/// Whether the window shows `text` now, which a toast that newer ones hide doesn't.
fn shows(rt: &Runtime<AppState>, text: &str) -> bool {
    let mut texts = rt.elements().into_iter().filter_map(|e| e.text);
    texts.any(|shown| shown == text)
}

/// Catches an error that is stored and never seen, because newer toasts take its place.
#[test]
fn the_error_of_a_command_stays_on_screen_whatever_else_is_said() {
    let toasts = r#"for (const at of [1, 2, 3]) toast(`Step ${at}`, { tone: "bad" });"#;
    let commands = r#"for (const at of [1, 2, 3]) commands.run("sidebar.says", String(at));"#;
    let fails = r#"throw new Error("batch failed");"#;
    let own = "Batch failed: init.js:4: batch failed";
    let of_plugin = "More failed: init.js:2: batch failed";
    for (run, error) in [
        (format!("{toasts} {fails}"), own),
        (
            format!(r#"{toasts} commands.run("desktop-plugins.toggle", "user"); {fails}"#),
            own,
        ),
        (
            format!("setTimeout(() => {{ {toasts} }}, 500); {fails}"),
            own,
        ),
        (format!("{commands} {fails}"), own),
        (
            format!(r#"commands.run("builds.more"); {commands} {toasts}"#),
            of_plugin,
        ),
    ] {
        let init = format!(
            r#"import {{ addCommand }} from "@usine/desktop/init";
import {{ commands, toast }} from "@usine/desktop";
addCommand({{ id: "batch", title: "Batch", key: "mod+shift+y", run: () => {{
  {run}
}} }});"#
        );
        let builds = two_commands("() => {}", &format!("() => {{ {fails} }}"));
        let (mut rt, _sent) = mount(vec![builds, user_script(&init)], &[]);
        let id = crate::commands::CommandId::try_from("sidebar.says".to_owned()).expect("an ID");
        let says = Command::on_target(id, |state: &mut AppState, at, tx: &mut rune::Tx| {
            state.push_toast_tx(format!("App step {at}"), false, tx);
        });
        rt.state.commands.register(says);
        // The plugin starts now, so that its command runs inside that of `init.js`.
        press(&mut rt, 'U');
        press(&mut rt, 'Y');
        for tenth in 1..=75 {
            assert!(shows(&rt, error), "{run}: hidden after {tenth} tenths");
            rt.frame(0.1);
        }
    }
}

/// Catches an error that names another command than the one that ran, or only an ID, because the
/// command changed meanwhile.
#[test]
fn an_error_names_the_command_as_it_was_asked_for() {
    let replaces = r#"addCommand({ id: "build", title: "Cancel build", run: () => {} });"#;
    let fails = r#"throw new Error("failed to launch");"#;
    for run in [
        format!("() => {{ {replaces} {fails} }}"),
        format!("() => {{ remove(); {fails} }}"),
        format!("async () => {{ await null; {replaces} {fails} }}"),
        format!("async () => {{ remove(); await null; {fails} }}"),
    ] {
        let init = format!(
            r#"import {{ addCommand }} from "@usine/desktop/init";
const remove = addCommand({{ id: "build", title: "Start build", key: "mod+shift+u", run: {run} }});"#
        );
        let (mut rt, _sent) = mount(vec![user_script(&init)], &[]);
        press(&mut rt, 'U');
        frame(&mut rt);
        let toast = "Start build failed: init.js:2: failed to launch";
        assert!(shows(&rt, toast), "{run}");
    }

    // A save arrives between the press and the start.
    let titled = |title: &str| {
        let contributes = json!({
            "commands": [{ "id": "open", "title": title, "key": "mod+shift+u" }],
        });
        let code = format!(
            r#"import {{ definePlugin }} from "@usine/desktop";
export default definePlugin({{ commands: {{ open: () => {{ {fails} }} }} }});"#
        );
        plugin("builds", "Builds", contributes, &code)
    };
    let ((mut rt, _sent), held) = mount_held(vec![titled("Start build")]);
    frame(&mut rt);
    press(&mut rt, 'U');
    save(&mut rt, titled("Cancel build"));
    compile(&held);
    for _ in 0..3 {
        frame(&mut rt);
    }
    assert!(shows(
        &rt,
        "Start build failed: init.js:2: failed to launch"
    ));
}

/// Catches a command that fails more than once, and fills the window and the log.
#[test]
fn one_run_of_a_command_fails_once() {
    let open = r#"() => ({ then: (_, failed) => {
      for (let at = 0; at < 100; at += 1) failed(new Error("again"));
    } })"#;
    let (mut rt, _sent) = mount(vec![two_commands(open, "() => {}")], &[]);
    press(&mut rt, 'U');
    let lines = log(&rt, "builds");
    let failures = lines.iter().filter(|line| line.contains("again")).count();
    assert_eq!(failures, 1, "{lines:?}");
}

/// Catches commands that pile up while a script starts, and one that is left out without a word.
#[test]
fn a_script_that_starts_has_a_few_commands_wait() {
    let builds = two_commands(r#"() => console.log("ran")"#, "() => {}");
    let (log, written) = traced(|| {
        let ((mut rt, _sent), held) = mount_held(vec![builds]);
        for at in 1..=33 {
            let mut ran = false;
            rt.update(|state, tx| ran = state.run_command("builds.open", tx));
            assert_eq!(ran, at <= 32, "{at}");
        }
        compile(&held);
        for _ in 0..3 {
            frame(&mut rt);
        }
        log(&rt, "builds")
    });
    assert_eq!(count(&log, "ran"), 32, "{log:?}");
    let refusal = "builds.open can't run: 32 commands wait for the script to start";
    assert_eq!(count(&log, refusal), 1, "{log:?}");
    let mut traced = written.lines().filter(|line| line.contains(refusal));
    let line = traced.next().expect("a trace");
    assert!(line.contains("plugin=builds"), "{line}");
}

/// Catches a script that can run no more commands after a frame in which it ran too many.
#[test]
fn a_script_can_run_commands_again_in_the_next_frame() {
    let open = r#"() => { for (let at = 0; at < 32; at += 1) commands.run("builds.more"); }"#;
    let more = r#"() => console.log("ran")"#;
    let (mut rt, _sent) = mount(vec![two_commands(open, more)], &[]);
    for presses in 1..=2 {
        press(&mut rt, 'U');
        assert_eq!(count(&log(&rt, "builds"), "ran"), presses * 32);
    }
}

/// Catches a script that still acts after it was turned off, with what it asked for before.
#[test]
fn a_script_that_turns_itself_off_does_nothing_more() {
    let init = r#"import { addCommand } from "@usine/desktop/init";
import { commands, toast } from "@usine/desktop";
addCommand({ id: "off", title: "Off", key: "mod+shift+u", run: () => {
  toast("Before");
  commands.run("desktop-plugins.toggle", "user");
  toast("After");
} });"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    press(&mut rt, 'U');
    assert_eq!(status(&rt, "user"), Status::Off);
    assert!(rt.state.has_toast("init.js: Before"));
    assert!(!rt.state.has_toast("init.js: After"));
}

/// Catches a toast that is taller than the window, and an error that takes seconds to lay out.
#[test]
fn what_a_script_says_is_cut() {
    let long = r#"import { addCommand } from "@usine/desktop/init";
import { toast } from "@usine/desktop";
toast("word ".repeat(100000));
addCommand({ id: "a", title: "Long ".repeat(100000), key: "mod+shift+u",
  run: () => { throw new Error("x".repeat(100000)); } });"#;
    let (mut rt, _sent) = mount(vec![user_script(long)], &[]);
    press(&mut rt, 'U');
    save(
        &mut rt,
        user_script(r#"throw new Error("y".repeat(100000));"#),
    );
    let entries = rt.state.toast_stack.entries();
    let titles: Vec<&str> = entries.iter().map(|e| e.options.title.as_str()).collect();
    for start in ["init.js: word", "Long", "Couldn't reload init.js"] {
        let title = titles.iter().find(|title| title.starts_with(start));
        let title = title.unwrap_or_else(|| panic!("{start}"));
        let length = title.chars().count();
        assert!((190..=200).contains(&length), "{start}: {length}");
    }
    let commands = rt.state.desktop_plugins.commands_of("user");
    assert_eq!(commands[0].title.chars().count(), 100);
}

/// Catches an error in **Desktop plugins** that takes seconds to lay out, whatever it is about,
/// and one that is cut where it names its place.
#[test]
fn every_problem_is_cut_and_names_its_place() {
    let long_id = json!({ "commands": [{ "id": "a".repeat(9_000), "title": "A" }] });
    let title = json!({ "commands": [{ "id": "a", "title": "A", "key": "u".repeat(9_000) }] });
    let throws = format!("throw new Error(\"{}\");", "x".repeat(5_000));
    let entry_throws = format!(
        "import {{ addEntry }} from \"@usine/desktop/init\";\n\
         addEntry(\"status_bar\", {{ id: \"a\", show: () => {{ {throws} }} }});"
    );
    for (script, id, start) in [
        (
            plugin("builds", "Builds", long_id, ""),
            "builds",
            "contributes.commands[0].id is too long: builds.aaa",
        ),
        (
            plugin("builds", "Builds", title, ""),
            "builds",
            "contributes.commands[0].key isn't a key chord",
        ),
        (user_script(&throws), "user", "init.js:1: xxx"),
        (user_script(&entry_throws), "user", "init.js:2: xxx"),
    ] {
        let (rt, _sent) = mount(vec![script], &[]);
        let problem = problem(&rt, id).expect("problem");
        assert!(problem.starts_with(start), "{problem}");
        let length = problem.chars().count();
        assert!(length <= 500, "{start}: {length}");
    }
}

/// Catches a warning that looks like a success.
#[test]
fn a_toast_has_the_tone_that_the_script_gave_it() {
    let init = r#"import { toast } from "@usine/desktop";
toast("plain");
toast("later", { tone: "waiting" });
toast("look", { tone: "attention" });"#;
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    let entries = rt.state.toast_stack.entries();
    let tones: Vec<Tone> = entries.iter().map(|e| e.options.tone).collect();
    assert_eq!(tones, [Tone::Neutral, Tone::Waiting, Tone::Attention]);

    let elements = rt.elements();
    let marks = entries.iter().map(|toast| {
        let place = format!("toast-{}/", toast.id);
        let mut inside = elements.iter().filter(|e| e.path.contains(&place));
        inside.find_map(|e| e.key.clone().filter(|key| key.starts_with("usine-")))
    });
    let marks: Vec<Option<String>> = marks.collect();
    let expected = [&icons::INFO, &icons::CLOCK, &icons::BELL];
    assert_eq!(marks, expected.map(|icon| Some(icon.name.to_owned())));
}

/// Catches a function that the types offer and scripts don't have, and the reverse.
#[test]
fn scripts_have_the_functions_of_the_contract() {
    let init = r#"import * as desktop from "@usine/desktop";
import * as ui from "@usine/desktop/ui";
import * as init from "@usine/desktop/init";
const names = (module, before) => Object.keys(module).flatMap((name) =>
  typeof module[name] === "function" ? [before + name] : names(module[name], `${before}${name}.`));
console.log(names(desktop, "").sort().join(" "));
console.log(names(ui, "").sort().join(" "));
console.log(names(init, "").sort().join(" "));"#;
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    let declared = contract::MODULES.iter().map(|module| {
        let mut functions = module.functions.to_vec();
        functions.sort_unstable();
        functions.join(" ")
    });
    assert_eq!(log(&rt, "user"), declared.collect::<Vec<_>>());
}

/// Has a plugin fold and unfold `target` in the sidebar after `change`. Checks that both commands run
/// and the app saves each when the sidebar `has` the group, and neither otherwise.
fn assert_folds(target: &str, has: bool, change: impl FnOnce(&mut Runtime<AppState>)) {
    let code = format!(
        r#"import {{ commands, definePlugin }} from "@usine/desktop";
const answer = async (id) => console.log((await commands.run(id, "{target}")).ran);
export default definePlugin({{
  commands: {{ open: async () => {{
    await answer("sidebar.fold");
    await answer("sidebar.unfold");
  }} }},
  slots: {{ status_bar: {{ item: () => null }} }},
}});"#
    );
    let builds = opens("builds", "mod+shift+u", &code);
    let (mut rt, mut sent) = mount_in("sidebar", vec![builds], &[]);
    change(&mut rt);
    press(&mut rt, 'U');
    for _ in 0..3 {
        frame(&mut rt);
    }
    let mut lines = log(&rt, "builds");
    lines.retain(|line| line == "true" || line == "false");
    let sent = std::iter::from_fn(|| sent.try_recv().ok());
    let saved = sent.filter_map(|command| match command {
        AppCommand::SetSidebarFolded { key, folded } => Some((key, folded)),
        _ => None,
    });
    let saved: Vec<(String, bool)> = saved.collect();
    assert_eq!(lines, [has.to_string(), has.to_string()], "{target}");
    let expected = [(target.to_owned(), true), (target.to_owned(), false)];
    let expected = if has { &expected[..] } else { &[] };
    assert_eq!(saved, expected, "{target}");
}

/// Catches a script that writes any text into `config.json` through the groups of the sidebar.
#[test]
fn a_script_folds_only_the_groups_that_the_sidebar_has() {
    for (target, has) in [
        ("running", true),
        ("conversations", true),
        ("agents", true),
        ("workers", true),
        ("project:core", true),
        ("junk-1", false),
        // The sidebar shows this section, but it doesn't fold.
        ("projects", false),
        ("project:junk", false),
        ("project:", false),
        ("core", false),
    ] {
        assert_folds(target, has, |_| {});
    }
}

/// Catches a script that folds a group without a row in a section that the sidebar still shows: the
/// agents and the workers for a member who isn't an admin, and a project that is gone.
#[test]
fn a_script_folds_no_group_that_its_section_does_not_list() {
    let lose_groups = |rt: &mut Runtime<AppState>| {
        let session = json!({
            "member": null,
            "permissions": [{
                "permission": "read",
                "scope": { "_tag": "Project", "project": "core" },
            }],
        });
        let session = serde_json::from_value(session).expect("a session");
        apply(rt, BackendEvent::SessionLoaded(session));
        let mut overview = rt.state.overview.clone().expect("overview");
        let FactoryOverview::Ready { projects, .. } = &mut overview else {
            panic!("the scene is set up");
        };
        projects.retain(|project| project.project_id() != "billing");
        apply(rt, BackendEvent::OverviewLoaded(overview));

        assert!(
            rt.find("nav-instance-settings").is_some(),
            "the section Instance"
        );
        assert!(rt.state.project_by_id("billing").is_some(), "still cached");
    };
    for (target, has) in [
        ("agents", false),
        ("workers", false),
        ("project:billing", false),
        ("project:core", true),
    ] {
        assert_folds(target, has, lose_groups);
    }
}

/// Catches a script that folds a group which the user's layout leaves out of the sidebar.
#[test]
fn a_script_folds_no_group_that_the_layout_leaves_out() {
    let sections = ["running", "conversations", "projects", "instance"];
    for (left_out, targets) in [
        ("running", &["running"][..]),
        ("conversations", &["conversations"]),
        ("projects", &["project:core"]),
        ("instance", &["agents", "workers"]),
    ] {
        let mut layout = sections.to_vec();
        layout.retain(|section| *section != left_out);
        for target in targets {
            assert_folds(target, false, |rt| {
                configure(rt, json!({}), json!({ "sidebar": layout }));
            });
        }
    }
}

/// Catches a listener or a timer that reads what an earlier listener has already changed.
#[test]
fn every_listener_reads_what_the_one_before_it_changed() {
    let init = r#"import { app, commands } from "@usine/desktop";
let left = false;
app.onRoute(() => { if (!left) commands.run("nav.loops", "core"); left = true; });
app.onRoute((route) => console.log(route.page));"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    rt.state.route = Route::Workers;
    frame(&mut rt);
    frame(&mut rt);
    let pages = log(&rt, "user");
    assert!(!pages.is_empty());
    assert!(pages.iter().all(|page| page == "loops"), "{pages:?}");
}

/// Catches a notice that nobody sees, because a window without other changes doesn't draw again.
#[test]
fn a_timer_shows_its_notice_in_an_idle_window() {
    let init = r#"import { toast } from "@usine/desktop";
setTimeout(() => toast("Timer ready"), 500);"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    assert!(!shows(&rt, "init.js: Timer ready"));
    for _ in 0..10 {
        rt.frame(0.1);
    }
    assert!(shows(&rt, "init.js: Timer ready"));
}

/// Catches a refusal that leaves no trace, or one in every frame.
#[test]
fn each_refusal_is_in_both_logs_once() {
    let refuses = r#"import { commands, definePlugin, toast } from "@usine/desktop";
let runs = 0;
export default definePlugin({
  commands: {
    open: () => {
      commands.run("worker.open");
      for (const at of [1, 2, 3, 4]) toast(`Toast ${at}`);
      commands.run("builds.again");
    },
    again: () => { runs += 1; if (runs < 20) commands.run("builds.again"); },
  },
  slots: { status_bar: { item: () => ({ text: "Retry", command: "run.retry" }) } },
});"#;
    let contributes = json!({
        "commands": [
            { "id": "open", "title": "Open", "key": "mod+shift+u" },
            { "id": "again", "title": "Again" },
        ],
        "slots": { "status_bar": [{ "id": "item" }] },
    });
    let (log, written) = traced(|| {
        let builds = plugin("builds", "Builds", contributes, refuses);
        let (mut rt, _sent) = mount(vec![builds], &[]);
        press(&mut rt, 'U');
        for _ in 0..5 {
            frame(&mut rt);
        }
        log(&rt, "builds")
    });
    for reason in [
        "worker.open can't run now",
        "Toast left out: at most three show in ten seconds",
        "builds.again can't run: too many commands run inside one another",
        "A plugin can't run run.retry",
    ] {
        assert_eq!(
            log.iter().filter(|line| *line == reason).count(),
            1,
            "{log:?}"
        );
        let traced = written.lines().filter(|line| line.contains(reason));
        let traced: Vec<&str> = traced.collect();
        assert_eq!(traced.len(), 1, "{reason}: {written}");
        assert!(traced[0].contains("plugin=builds"), "{traced:?}");
    }
}

/// Catches a script that changes the copy which its other handlers read.
#[test]
fn a_script_cannot_change_what_it_reads() {
    let init = r#"import { addEntry } from "@usine/desktop/init";
import { data } from "@usine/desktop";
const attempt = (change) => { try { change(); } catch { /* A module is strict. */ } };
addEntry("status_bar", { id: "runs", show: () => {
  const runs = data.overview().recentRuns;
  attempt(() => { runs[0].state = "mine"; });
  attempt(() => { runs.push(runs[0]); });
  const now = data.overview().recentRuns;
  return { text: `${now.length} ${now[0].state}` };
} });"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    let desk = desk(&rt, 2);
    apply(&mut rt, BackendEvent::DeskLoaded(desk));
    assert_eq!(entry(&rt, "user.runs").as_deref(), Some("2 failed"));
}

/// Catches a script that reads old data after a command, until the server sends something.
#[test]
fn a_command_refreshes_what_scripts_read() {
    let init = r#"import { addCommand } from "@usine/desktop/init";
import { app, commands } from "@usine/desktop";
addCommand({ id: "move", title: "Move", key: "mod+shift+u", run: async () => {
  await commands.run("sidebar.move");
  console.log(app.connection().url);
} });"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    let id = crate::commands::CommandId::try_from("sidebar.move".to_owned()).expect("an ID");
    let command = Command::new(id, "Move", |state: &mut AppState, _: &mut rune::Tx| {
        state.server.url = Some("https://moved.example.com".to_owned());
    });
    rt.state.commands.register(command);
    press(&mut rt, 'U');
    frame(&mut rt);
    assert_eq!(log(&rt, "user"), ["https://moved.example.com"]);
}

/// Catches a state for which a script gets another word than its types have.
#[test]
fn a_script_reads_each_run_state_in_the_words_of_the_contract() {
    let init = r#"import { addEntry } from "@usine/desktop/init";
import { data } from "@usine/desktop";
addEntry("status_bar", { id: "states", show: () => {
  console.log(data.overview().recentRuns.map((run) => run.state).join(" "));
  return null;
} });"#;
    let states = [
        ("Pending", "pending"),
        ("Queued", "queued"),
        ("Waiting", "waiting"),
        ("Running", "running"),
        ("AwaitingCi", "awaiting_ci"),
        ("Succeeded", "succeeded"),
        ("HandedOff", "handed_off"),
        ("Failed", "failed"),
        ("Canceled", "canceled"),
        ("SomethingNew", "unknown"),
    ];
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    let mut desk = desk(&rt, states.len());
    for (outcome, (tag, _)) in desk.last_outcomes.iter_mut().zip(states) {
        outcome.run = sample_run_summary(&format!("run-{tag}"), "core/implement", tag);
    }
    apply(&mut rt, BackendEvent::DeskLoaded(desk));
    let words = states.map(|(_, word)| word).join(" ");
    assert_eq!(log(&rt, "user").pop(), Some(words));
    for (_, word) in states {
        let declared = format!("| \"{word}\"");
        assert!(contract::TYPES.contains(&declared), "{word}");
    }
}

/// Catches a need or a reason for which a script gets the word of another one.
#[test]
fn a_script_reads_each_need_and_each_reason_in_the_words_of_the_contract() {
    let init = r#"import { addEntry } from "@usine/desktop/init";
import { data } from "@usine/desktop";
addEntry("status_bar", { id: "words", show: () => {
  const { needs, stalled } = data.overview();
  console.log(needs.map((need) => need.kind).join(" "));
  console.log(stalled.map((item) => item.reason).join(" "));
  return null;
} });"#;
    let needs = [
        ("ApprovalNeed", "approval"),
        ("BackgroundWaitNeed", "background_wait"),
        ("BoardProjectionNeed", "board_projection"),
        ("CheckRunsWithheldNeed", "check_runs_withheld"),
        ("ConfigFileNeed", "config_file"),
        ("CycleBudgetNeed", "cycle_budget"),
        ("EffectExpansionFailureNeed", "effect_expansion_failure"),
        ("EffectFailureNeed", "effect_failure"),
        ("GitHubAccessNeed", "github_access"),
        ("GitHubAccessCheckFailedNeed", "github_access_check_failed"),
        ("GitHubTokenNeed", "github_token"),
        ("PermissionRequestNeed", "permission_request"),
        ("PoolLimitNeed", "pool_limit"),
        ("ProviderCapacityNeed", "provider_capacity"),
        ("RunFailureNeed", "run_failure"),
        ("SourceFailureNeed", "source_failure"),
        ("UnconfiguredWorkerNeed", "unconfigured_worker"),
        ("UnconfirmedStopNeed", "unconfirmed_stop"),
        ("UnresponsiveWorkerNeed", "unresponsive_worker"),
        ("UpgradeDrainNeed", "upgrade_drain"),
        ("WorkerGatewayNeed", "worker_gateway"),
        ("WorkerPausedNeed", "worker_paused"),
        ("WorkerPreflightNeed", "worker_preflight"),
        ("WorkerQuotaNeed", "worker_quota"),
        ("SomethingNewNeed", "unknown"),
    ];
    let reasons = [
        ("AwaitingApproval", "awaiting_approval"),
        ("AwaitingPoll", "awaiting_poll"),
        ("BehindRun", "behind_run"),
        ("ClosedUnchanged", "closed_unchanged"),
        ("ConfigurationHeld", "configuration_held"),
        ("CycleBudgetUsedUp", "cycle_budget_used_up"),
        ("SuppressedForOperator", "held_for_operator"),
        ("LoopPaused", "loop_paused"),
        ("QueuedForWorker", "queued_for_worker"),
        ("RunFailed", "run_failed"),
        ("WaitingForStop", "waiting_for_stop"),
        ("WaitingForUpgrade", "waiting_for_upgrade"),
        ("SomethingNew", "unknown"),
    ];
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    let mut overview = rt.state.overview.clone().expect("overview");
    let raised = needs.map(|(tag, _)| NeedView::from_raw(json!({ "_tag": tag, "id": tag })));
    overview.set_attention(raised.to_vec(), Vec::new());
    let mut desk = desk(&rt, 0);
    let run = sample_run_summary("run-1", "core/implement", "Failed");
    let stalled = reasons.map(|(tag, _)| {
        let stalled = json!({
            "repository": "acme/core",
            "loop": "implement",
            "item": {
                "itemKey": "acme/core#1",
                "kind": "issue",
                "state": "open",
                "number": 1,
                "title": "One",
                "url": "https://example.com/1",
            },
            "reason": {
                "_tag": tag,
                "run": run,
                "runId": "run-1",
                "loop": "implement",
                "stop": { "runId": "run-1", "attemptNumber": 1, "worker": "local" },
                "wait": { "target": "1.0.0", "since": "2026-12-08T21:41:00Z" },
            },
        });
        serde_json::from_value(stalled).expect(tag)
    });
    desk.not_moving = stalled.into();
    apply(&mut rt, BackendEvent::OverviewLoaded(overview));
    apply(&mut rt, BackendEvent::DeskLoaded(desk));

    let words = |words: &[(&str, &str)]| {
        let words: Vec<&str> = words.iter().map(|(_, word)| *word).collect();
        for word in &words {
            let declared = format!("| \"{word}\"");
            assert!(contract::TYPES.contains(&declared), "{word}");
        }
        words.join(" ")
    };
    let read = log(&rt, "user");
    assert_eq!(read[read.len() - 2..], [words(&needs), words(&reasons)]);
}

/// Catches a plugin that reaches a command through `tab.open` that it can't run by itself, and one
/// that can't open a page in a tab.
#[test]
fn a_plugin_opens_only_its_pages_in_a_tab() {
    let open = r#"async () => {
      for (const page of ["conversation.new", "nav.loops:core"]) {
        const answer = await commands.run(`tab.open:${page}`);
        console.log(`${page}: ${answer.ran}`);
      }
    }"#;
    let (mut rt, _sent) = mount(vec![two_commands(open, "() => {}")], &[]);
    rt.update(|state, _| state.show_tabs());
    frame(&mut rt);
    let tabs = rt.state.workspace.len();
    press(&mut rt, 'U');
    frame(&mut rt);
    let lines = log(&rt, "builds");
    let refusal = "A plugin can't run conversation.new";
    assert_eq!(count(&lines, refusal), 1, "{lines:?}");
    assert_eq!(count(&lines, "conversation.new: false"), 1, "{lines:?}");
    assert_eq!(count(&lines, "nav.loops:core: true"), 1, "{lines:?}");
    assert_eq!(rt.state.workspace.len(), tabs + 1);
}

/// Catches a script that reaches tabs while they are off, and a refusal that it isn't told about.
#[test]
fn a_command_on_tabs_is_refused_while_tabs_are_off() {
    let open = r#"async () => {
      for (const command of ["tab.new", "tab.open:nav.loops:core"]) {
        const answer = await commands.run(command);
        console.log(`${command}: ${answer.ran}, ${answer.reason}`);
      }
    }"#;
    let (mut rt, _sent) = mount(vec![two_commands(open, "() => {}")], &[]);
    let before = page(&rt);
    press(&mut rt, 'U');
    frame(&mut rt);
    let lines = log(&rt, "builds");
    assert_eq!(count(&lines, "Tabs are off"), 2, "{lines:?}");
    for command in ["tab.new", "tab.open:nav.loops:core"] {
        let answer = format!("{command}: false, Tabs are off");
        assert_eq!(count(&lines, &answer), 1, "{lines:?}");
    }
    assert!(!rt.state.palette_open);
    assert_eq!(page(&rt), before);
}

/// Catches a key of `init.js` that does nothing without a word in its log, from the start or once
/// tabs are turned off.
#[test]
fn a_key_of_init_js_for_a_tab_is_refused_while_tabs_are_off() {
    let init = r#"import { bindKey } from "@usine/desktop/init";
bindKey("mod+u", "tab.new");"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    configure(&mut rt, Value::Null, Value::Null);
    let refusals = |rt: &Runtime<AppState>| {
        let lines = log(rt, "user").into_iter();
        lines
            .filter(|line| line.ends_with("(Tabs are off)"))
            .count()
    };
    let before = refusals(&rt);
    assert!(before > 0, "{:?}", log(&rt, "user"));
    press(&mut rt, 'u');
    assert!(!rt.state.palette_open);

    for refused in [before, before + 1] {
        rt.update(|state, tx| assert!(state.run_command("experimental.toggle:tabs", tx)));
        frame(&mut rt);
        assert_eq!(refusals(&rt), refused, "{:?}", log(&rt, "user"));
    }
}

/// Catches a command that never opens a page because `tab.open` has another one inside, and that
/// nothing explains.
#[test]
fn a_tab_opens_a_page_and_not_another_tab() {
    let open = r#"async () => {
      for (const open of ["tab.open:tab.open", "tab.open-behind:tab.open", "tab.open"]) {
        const answer = await commands.run(`${open}:nav.overview`);
        console.log(`${open}: ${answer.ran}`);
      }
    }"#;
    let (mut rt, _sent) = mount(vec![two_commands(open, "() => {}")], &[]);
    rt.update(|state, _| state.show_tabs());
    rt.state.route = Route::Workers;
    frame(&mut rt);
    let tabs = rt.state.workspace.len();
    press(&mut rt, 'U');
    for _ in 0..3 {
        frame(&mut rt);
    }
    let lines = log(&rt, "builds");
    for line in [
        "tab.open can't run tab.open: name a command that opens a page",
        "tab.open:tab.open: false",
        "tab.open-behind can't run tab.open: name a command that opens a page",
        "tab.open-behind:tab.open: false",
        "tab.open: true",
    ] {
        assert_eq!(count(&lines, line), 1, "{line}: {lines:?}");
    }
    assert_eq!(rt.state.workspace.len(), tabs + 1);
    assert_eq!(page(&rt), "nav.overview");
}

/// Catches a command ID that ends the app, because reading it takes a call for each `tab.open`.
#[test]
fn a_command_that_nests_itself_is_refused() {
    let nested = r#"const nested = "tab.open:".repeat(100_000) + "nav.overview";"#;
    let refusal = |lines: &[String], bytes: usize| {
        let mut lines = lines.iter();
        let words = format!("…\" has {bytes} bytes. Use at most 512.");
        lines.any(|line| line.starts_with("The command ID \"tab.open:") && line.ends_with(&words))
    };

    let entry_of = |item: &str| {
        let init = format!(
            r#"import {{ addEntry }} from "@usine/desktop/init";
{nested}
addEntry("status_bar", {{ id: "a", show: () => ({{ text: "A", {item} }}) }});"#
        );
        let (mut rt, _sent) = mount(vec![user_script(&init)], &[]);
        // While tabs are off, that is the reason for the refusal.
        rt.update(|state, _| state.show_tabs());
        frame(&mut rt);
        assert_eq!(status(&rt, "user"), Status::On, "{item}");
        assert_eq!(entry(&rt, "user.a").as_deref(), Some("A"), "{item}");
        log(&rt, "user")
    };
    assert!(refusal(&entry_of("command: nested"), 900_012));
    assert!(refusal(
        &entry_of(r#"command: "tab.open", target: nested"#),
        900_012
    ));

    let run = format!(
        r#"import {{ commands }} from "@usine/desktop";
{nested}
commands.run(nested).then(({{ ran }}) => console.log(`ran: ${{ran}}`));"#
    );
    let (mut rt, _sent) = mount(vec![user_script(&run)], &[]);
    for _ in 0..3 {
        frame(&mut rt);
    }
    let lines = log(&rt, "user");
    assert!(refusal(&lines, 900_012), "{lines:?}");
    assert_eq!(count(&lines, "ran: false"), 1, "{lines:?}");

    let bind = format!(
        r#"import {{ bindKey }} from "@usine/desktop/init";
{nested}
bindKey("mod+u", nested);"#
    );
    let (rt, _sent) = mount(vec![user_script(&bind)], &[]);
    let words = problem(&rt, "user").expect("problem");
    assert!(
        words.contains("has 900012 bytes. Use at most 512"),
        "{words}"
    );
}
