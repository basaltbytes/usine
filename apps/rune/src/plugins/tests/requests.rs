//! What scripts read, and what they ask of the app.

use std::sync::Mutex;

use super::*;
use crate::commands::Command;
use crate::slots::Tone;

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
    let problem = problem(&rt, "user").expect("problem");
    assert!(problem.chars().count() < 600, "{}", problem.len());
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
}

/// Catches a function that the types offer and scripts don't have, and the reverse.
#[test]
fn scripts_have_the_functions_of_the_contract() {
    let init = r#"import * as desktop from "@usine/desktop";
import * as init from "@usine/desktop/init";
const names = (module, before) => Object.keys(module).flatMap((name) =>
  typeof module[name] === "function" ? [before + name] : names(module[name], `${before}${name}.`));
console.log(names(desktop, "").sort().join(" "));
console.log(names(init, "").sort().join(" "));"#;
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    let declared = contract::MODULES.iter().map(|module| {
        let mut functions = module.functions.to_vec();
        functions.sort_unstable();
        functions.join(" ")
    });
    assert_eq!(log(&rt, "user"), declared.collect::<Vec<_>>());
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
    let shows = |rt: &Runtime<AppState>| {
        let mut texts = rt.elements().into_iter().filter_map(|e| e.text);
        texts.any(|text| text == "init.js: Timer ready")
    };
    assert!(!shows(&rt));
    for _ in 0..10 {
        rt.frame(0.1);
    }
    assert!(shows(&rt));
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
    let folder = tempfile::tempdir().expect("a folder");
    let file = folder.path().join("usine.log");
    let writer = std::fs::File::create(&file).expect("a file");
    let subscriber = tracing_subscriber::fmt()
        .with_writer(Mutex::new(writer))
        .with_ansi(false)
        .finish();
    let log = tracing::subscriber::with_default(subscriber, || {
        let builds = plugin("builds", "Builds", contributes, refuses);
        let (mut rt, _sent) = mount(vec![builds], &[]);
        press(&mut rt, 'U');
        for _ in 0..5 {
            frame(&mut rt);
        }
        log(&rt, "builds")
    });
    let written = std::fs::read_to_string(&file).expect("the log");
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
