//! What scripts read, and what they ask of the app.

use std::sync::Mutex;

use super::*;
use crate::commands::Command;

/// Catches an entry that sees the app as it was before another one changed it, and a request that
/// is lost because a later entry of the script never returns.
#[test]
fn a_request_is_served_before_the_next_handler_runs() {
    let init = r#"import { addEntry } from "@usine/desktop/init";
import { app, commands } from "@usine/desktop";
let ran = false;
addEntry("status_bar", { id: "first", position: 1, show: () => {
  if (!ran) commands.run("nav.loops", "core");
  ran = true;
  return { text: "First" };
} });
addEntry("status_bar", { id: "second", position: 2, show: () => {
  console.log(app.route().page);
  AFTER
  return { text: "Second" };
} });"#;
    let (rt, _sent) = mount(vec![user_script(&init.replace("AFTER", ""))], &[]);
    let pages = log(&rt, "user");
    assert!(pages.iter().all(|page| page == "loops"), "{pages:?}");
    assert!(!pages.is_empty());

    let (rt, _sent) = mount(
        vec![user_script(&init.replace("AFTER", "for (;;) {}"))],
        &[],
    );
    assert_eq!(page(&rt), "nav.loops:core");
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
