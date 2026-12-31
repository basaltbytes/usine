//! The sections that scripts add to the sidebar.

use std::collections::BTreeSet;

use super::versions::{compile, mount_held};
use super::*;
use crate::ui::components::percent_encode;

/// The plugin `builds` with the section `queue` under **Overview**. `show` is the code of its
/// handler, and `before` runs once.
fn lists(before: &str, show: &str) -> ScriptFiles {
    let section = json!({ "id": "queue", "title": "Queue", "position": 21 });
    let contributes = json!({
        "commands": [{ "id": "note", "title": "Write a note" }],
        "slots": { "sidebar": [section] },
    });
    let code = format!(
        r#"import {{ commands, data, definePlugin, format }} from "@usine/desktop";
{before}
export default definePlugin({{
  commands: {{ note: () => console.log("ran") }},
  slots: {{ sidebar: {{ queue: {show} }} }},
}});"#
    );
    plugin("builds", "Builds", contributes, &code)
}

/// The texts of a section of the sidebar from top to bottom, with its heading.
pub(super) fn section(rt: &Runtime<AppState>, id: &str) -> Vec<String> {
    let place = format!("/section-{id}/");
    let elements = rt.elements().into_iter().filter(|e| !e.exiting);
    elements
        .filter(|e| e.path.contains(&place))
        .filter_map(|e| e.text)
        .collect()
}

/// The key of the first item of the script's section that runs `command`.
fn item(command: &str) -> String {
    format!("nav-builds.queue-{}-1", percent_encode(command))
}

/// The folds that the app has asked to save since the last call.
fn folds(sent: &mut UnboundedReceiver<AppCommand>) -> Vec<(String, bool)> {
    let sent = std::iter::from_fn(|| sent.try_recv().ok());
    let folds = sent.filter_map(|command| match command {
        AppCommand::SetSidebarFolded { key, folded } => Some((key, folded)),
        _ => None,
    });
    folds.collect()
}

fn top_of(rt: &Runtime<AppState>, key: &str) -> f32 {
    rt.find(key).unwrap_or_else(|| panic!("no {key}")).1
}

/// The rows of the script's section that are highlighted.
fn highlighted(rt: &Runtime<AppState>) -> Vec<String> {
    let elements = rt.elements().into_iter().filter(|e| e.item_selected);
    let keys = elements.filter_map(|e| e.key);
    keys.filter(|key| key.starts_with("nav-builds.")).collect()
}

/// Moves with the keyboard to the row `key` of the sidebar.
fn focus(rt: &mut Runtime<AppState>, key: &str) {
    let in_sidebar = |rt: &Runtime<AppState>| focused(rt).is_some_and(|k| k.starts_with("nav-"));
    for _ in 0..60 {
        if in_sidebar(rt) {
            break;
        }
        press_key(rt, Key::Tab);
    }
    press_key(rt, Key::Home);
    for _ in 0..200 {
        if focused(rt).as_deref() == Some(key) {
            return;
        }
        press_key(rt, Key::Down);
    }
    panic!("the keyboard never reached {key}");
}

/// Catches a row that only the mouse can use, one that drops the target of its command, and a
/// second row with the same command that the keyboard can't reach.
#[test]
fn an_item_runs_its_command_by_a_press_and_with_enter() {
    let show = r#"() => ({ items: [
  { label: "Board", icon: "board", command: "nav.board", target: "core" },
  { label: "Note", command: "builds.note" },
  { label: "Again", command: "nav.board:core" },
] })"#;
    let (mut rt, _sent) = mount(vec![lists("", show)], &[]);
    assert_eq!(
        section(&rt, "builds.queue"),
        ["Queue", "Board", "Note", "Again"]
    );
    let board = item("nav.board:core");
    rt.click(&board);
    frame(&mut rt);
    assert_eq!(page(&rt), "nav.board:core");
    rt.click(&item("builds.note"));
    frame(&mut rt);
    assert_eq!(log(&rt, "builds"), ["ran"]);

    for row in [board.clone(), board.replace("-1", "-2")] {
        rt.state.route = Route::Overview;
        frame(&mut rt);
        focus(&mut rt, &row);
        press_key(&mut rt, Key::Enter);
        assert_eq!(page(&rt), "nav.board:core", "{row}");
    }
}

/// Catches an Enter that runs the command of another item, because new data moved the items while
/// the keyboard was on one.
#[test]
fn the_focus_stays_on_its_item_when_others_move() {
    let show = r#"() => ({
  items: (data.overview()?.recentRuns ?? []).map((run) => ({
    label: run.id, command: "loop.open", target: `core/${run.id}`,
  })),
})"#;
    let (mut rt, _sent) = mount(vec![lists("", show)], &[]);
    let one = desk(&rt, 1);
    let mut newest_first = desk(&rt, 2);
    newest_first.last_outcomes.reverse();
    let oldest_first = desk(&rt, 2);
    apply(&mut rt, BackendEvent::DeskLoaded(one));
    let first = item("loop.open:core/run-0");
    focus(&mut rt, &first);
    for (desk, labels) in [
        (newest_first, ["Queue", "run-1", "run-0"]),
        (oldest_first, ["Queue", "run-0", "run-1"]),
    ] {
        apply(&mut rt, BackendEvent::DeskLoaded(desk));
        assert_eq!(section(&rt, "builds.queue"), labels);
        assert_eq!(focused(&rt).as_ref(), Some(&first), "{labels:?}");
        press_key(&mut rt, Key::Enter);
        let opened = rt.state.loops_ui.drawer_loop.as_deref();
        assert_eq!(opened, Some("core/run-0"), "{labels:?}");
        rt.state.loops_ui.drawer_loop = None;
    }
}

/// Catches a fold that the app doesn't save or doesn't apply when it starts, one that only the arrow
/// reaches, and a command that folds a section without a heading. The preferences tests of the core
/// cover that `config.json` keeps it.
#[test]
fn a_folded_section_is_still_folded_after_a_restart() {
    let queue = || lists("", r#"() => ({ items: [{ label: "Item" }] })"#);
    let id = "builds.queue";
    let (mut rt, mut sent) = mount(vec![queue()], &[]);
    rt.click("section-builds.queue/section-header");
    frame(&mut rt);
    assert_eq!(section(&rt, id), ["Queue"]);
    assert_eq!(folds(&mut sent), [(id.to_owned(), true)]);
    for (command, texts) in [
        (ids::SIDEBAR_UNFOLD, &["Queue", "Item"][..]),
        (ids::SIDEBAR_FOLD, &["Queue"]),
    ] {
        rt.update(|state, tx| assert!(state.run_command(command.on(id), tx)));
        frame(&mut rt);
        assert_eq!(section(&rt, id), texts);
    }

    let (mut restarted, _sent) = mount(vec![queue()], &[]);
    let saved = BackendEvent::PreferencesLoaded {
        workspace: Default::default(),
        review_comments: None,
        folded_lanes: Default::default(),
        folded_sidebar: BTreeSet::from([id.to_owned()]),
        reader: Default::default(),
    };
    apply(&mut restarted, saved);
    assert_eq!(section(&restarted, id), ["Queue"]);
}

/// Catches a section without a heading that folds because another one of its script has one, and a
/// section that the user hides whose handler still runs.
#[test]
fn a_section_that_does_not_show_neither_folds_nor_draws() {
    let init = r#"import { addEntry } from "@usine/desktop/init";
import { data } from "@usine/desktop";
addEntry("sidebar", { id: "none", title: "None", show: () => null });
addEntry("sidebar", { id: "runs", title: "Runs", show: () => {
  const { length } = data.overview()?.recentRuns ?? [];
  console.log(`draws ${length}`);
  return { items: [{ label: `${length} runs` }] };
} });"#;
    let (mut rt, mut sent) = mount(vec![user_script(init)], &[]);
    rt.update(|state, tx| assert!(!state.run_command(ids::SIDEBAR_FOLD.on("user.none"), tx)));
    assert_eq!(folds(&mut sent), []);

    configure(&mut rt, json!({}), json!({ "sidebar": ["user.none"] }));
    rt.state.desktop_plugins.clear_log("user");
    let seven = desk(&rt, 7);
    apply(&mut rt, BackendEvent::DeskLoaded(seven));
    assert_eq!(log(&rt, "user"), Vec::<String>::new());
    configure(&mut rt, json!({}), json!({}));
    assert_eq!(section(&rt, "user.runs"), ["Runs", "7 runs"]);
}

/// Catches items that stay as they were when a command changes only what the script itself holds.
#[test]
fn a_command_that_changes_the_script_reaches_its_items() {
    let init = r#"import { addCommand, addEntry } from "@usine/desktop/init";
let step = 0;
addCommand({ id: "step", title: "Step", key: "mod+shift+u", run: () => { step += 1; } });
addEntry("sidebar", { id: "steps", title: "Steps", show: () => ({ items: [{ label: `Step ${step}` }] }) });"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    assert_eq!(section(&rt, "user.steps"), ["Steps", "Step 0"]);
    press(&mut rt, 'U');
    assert_eq!(section(&rt, "user.steps"), ["Steps", "Step 1"]);
}

/// Catches a section with nothing to show that leaves its heading or a gap, one that shows before
/// its script is ready, and one whose plugin never starts.
#[test]
fn a_section_that_has_nothing_to_show_leaves_nothing() {
    let (without, _sent) = mount(Vec::new(), &[]);
    let next = "section-running";
    let (rt, _sent) = mount(vec![lists("", "() => null")], &[]);
    assert_eq!(status(&rt, "builds"), Status::On);
    assert!(rt.find("section-builds.queue").is_none());
    assert_eq!(top_of(&rt, next), top_of(&without, next));

    let show = r#"() => ({ items: [{ label: "Item" }] })"#;
    let ((mut rt, _sent), held) = mount_held(vec![lists("", show)]);
    for _ in 0..3 {
        frame(&mut rt);
        assert!(rt.find("section-builds.queue").is_none());
    }
    compile(&held);
    frame(&mut rt);
    frame(&mut rt);
    assert_eq!(section(&rt, "builds.queue"), ["Queue", "Item"]);
}

/// Catches items that show old data until a press, a title that the handler can't replace, and a
/// section that runs its script in every frame.
#[test]
fn new_data_reaches_the_items_without_a_press() {
    let show = r#"() => {
  const failed = data.overview()?.recentRuns.filter((run) => run.state === "failed") ?? [];
  return {
    title: failed.length === 2 ? "Two failed" : undefined,
    items: failed.map((run) => ({ label: run.id, count: 1200 })),
  };
}"#;
    let (mut rt, _sent) = mount(vec![lists("", show)], &[]);
    let one = desk(&rt, 1);
    apply(&mut rt, BackendEvent::DeskLoaded(one));
    assert_eq!(section(&rt, "builds.queue"), ["Queue", "run-0", "1,200"]);
    let two = desk(&rt, 2);
    apply(&mut rt, BackendEvent::DeskLoaded(two));
    assert_eq!(
        section(&rt, "builds.queue"),
        ["Two failed", "run-0", "1,200", "run-1", "1,200"]
    );
    let before = calls(&rt, "builds");
    for _ in 0..10 {
        frame(&mut rt);
    }
    assert_eq!(calls(&rt, "builds"), before);
}

/// Catches a list that fills the sidebar, items that nothing brings on screen, and a list that stays
/// long after a fold.
#[test]
fn the_51st_item_is_behind_show_more() {
    let show =
        "() => ({ items: Array.from({ length: 120 }, (_, at) => ({ label: `Item ${at + 1}` })) })";
    let (mut rt, _sent) = mount(vec![lists("", show)], &[]);
    let ends = |rt: &Runtime<AppState>| {
        let texts = section(rt, "builds.queue");
        (texts.len() - 1, texts.last().expect("a row").clone())
    };
    let more = || "Show more".to_owned();
    assert_eq!(ends(&rt), (51, more()));
    let more_row = |rt: &mut Runtime<AppState>| {
        focus(rt, "nav-more-builds.queue");
        press_key(rt, Key::Enter);
    };
    more_row(&mut rt);
    let texts = section(&rt, "builds.queue");
    assert_eq!(texts[51], "Item 51");
    assert_eq!(ends(&rt), (101, more()));
    more_row(&mut rt);
    assert_eq!(ends(&rt), (120, "Item 120".to_owned()));

    for command in [ids::SIDEBAR_FOLD, ids::SIDEBAR_UNFOLD] {
        rt.update(|state, tx| assert!(state.run_command(command.on("builds.queue"), tx)));
        frame(&mut rt);
    }
    assert_eq!(ends(&rt), (51, more()));
}

/// Catches a highlight that is missing, that stays on the page before, or that needs the exact form
/// in which the app names a page.
#[test]
fn the_item_of_the_page_on_screen_is_highlighted() {
    let show = r#"() => ({ items: [
  { label: "Overview", command: "nav.overview" },
  { label: "Board", command: "nav.board:core" },
  { label: "Run", command: "run.open", target: "run-142" },
  { label: "Conversation", command: "conversation.open:conv-1" },
  { label: "No command" },
] })"#;
    let (mut rt, _sent) = mount(vec![lists("", show)], &[]);
    let run = |project: Option<&str>| Route::RunDetail {
        project: project.map(str::to_owned),
        run_id: "run-142".to_owned(),
    };
    let board = |project: &str| Route::Board {
        project: project.to_owned(),
    };
    rt.state.conversation_ui.selected_conversation_id = Some("conv-1".to_owned());
    for (route, expected) in [
        (Route::Overview, Some("nav.overview")),
        (board("core"), Some("nav.board:core")),
        (board("billing"), None),
        (run(Some("core")), Some("run.open:run-142")),
        (run(None), Some("run.open:run-142")),
        (Route::Conversations, Some("conversation.open:conv-1")),
        (Route::Workers, None),
    ] {
        rt.state.route = route.clone();
        frame(&mut rt);
        let expected = expected.map(item);
        assert_eq!(highlighted(&rt), Vec::from_iter(expected), "{route:?}");
    }
}

/// Catches an item that opens its page and isn't highlighted there, because the command names the
/// page in another form than the app does, and one that is highlighted for another loop or history
/// of the same page.
#[test]
fn an_item_is_highlighted_from_its_press_until_another_page_opens() {
    let commands = [
        "loop.open:core/implement",
        "loop.open:core/review",
        "history.open:agent/coding-agent",
        "history.open:agent/reviewer",
        "history.open:loop/core/implement@core",
        "task.open:core/acme/core#0142",
        "run.open:/run-142",
        "agent.open:coding-agent",
    ];
    let items = commands.map(|command| json!({ "label": command, "command": command }));
    let show = format!("() => ({{ items: {} }})", json!(items));
    let (mut rt, _sent) = mount(vec![lists("", &show)], &[]);
    // A run opens in the drawer in a window without tabs, unless the page of a run is on screen.
    let run = Route::RunDetail {
        project: None,
        run_id: "run-141".to_owned(),
    };
    for command in commands {
        rt.state.route = run.clone();
        frame(&mut rt);
        assert_eq!(highlighted(&rt), Vec::<String>::new(), "before {command}");
        rt.click(&item(command));
        frame(&mut rt);
        assert_ne!(rt.state.route, run, "{command}");
        assert_eq!(highlighted(&rt), [item(command)], "{command}");
    }
}

/// Catches a section that vanishes or takes the sidebar with it when it throws, an error that nobody
/// counts, and a script that runs again in every frame because of it.
#[test]
fn a_section_that_throws_keeps_its_heading_and_says_so_once() {
    let show = r#"() => {
  console.log("draws");
  if (data.overview()?.recentRuns.length !== 3) return missing;
  return { items: [{ label: "Three" }] };
}"#;
    let (mut rt, _sent) = mount(vec![lists("", show)], &[]);
    let draws = |rt: &Runtime<AppState>| {
        let lines = log(rt, "builds").into_iter();
        lines.filter(|line| line == "draws").count()
    };
    let before = draws(&rt);
    for _ in 0..10 {
        frame(&mut rt);
    }
    assert_eq!((before, draws(&rt)), (1, 1));
    assert_eq!(section(&rt, "builds.queue"), ["Queue", "Couldn't show"]);
    assert_eq!(entry(&rt, "plugins").as_deref(), Some("1 plugin error"));
    let words = "init.js:7: missing is not defined";
    assert_eq!(problem(&rt, "builds").as_deref(), Some(words));

    rt.click("nav-failed-builds.queue");
    frame(&mut rt);
    assert!(rt.state.desktop_plugins.dialog_open);
    rt.update(|state, _| crate::ui::desktop_plugins::close(state));

    let three = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(three));
    assert_eq!(section(&rt, "builds.queue"), ["Queue", "Three"]);
    assert_eq!(status(&rt, "builds"), Status::On);
}

/// Catches a plugin that changes something on the server through its sidebar, a refusal that fills
/// the log or takes the row away, and a detail that vanishes without a word.
#[test]
fn an_item_that_the_app_does_not_take_as_it_is_says_so_once() {
    let show = r#"() => {
  const { length } = data.overview()?.recentRuns ?? [];
  return { items: [
    { label: `Retry ${length}`, command: "run.retry" },
    { label: "Again", command: "run.retry" },
    { label: "Both", count: 3, detail: "three" },
    { label: "Both", count: 4, detail: "four", colour: "red" },
  ] };
}"#;
    let (mut rt, _sent) = mount(vec![lists("", show)], &[]);
    for count in [1, 2] {
        let next = desk(&rt, count);
        apply(&mut rt, BackendEvent::DeskLoaded(next));
        assert_eq!(
            section(&rt, "builds.queue"),
            [
                "Queue",
                &format!("Retry {count}"),
                "Again",
                "Both",
                "3",
                "Both",
                "4"
            ]
        );
    }
    let mut elements = rt.elements().into_iter();
    let row = elements.find(|e| e.key.as_deref() == Some("nav-builds.queue-0"));
    assert!(!row.expect("the row").focusable);
    assert_eq!(
        log(&rt, "builds"),
        [
            "builds.queue: ignored items.colour",
            "builds.queue: an item with a count shows no detail",
            "A plugin can't run run.retry",
        ]
    );
}

/// Catches a section of `init.js` against the layout of the user, one in another place than its
/// script says, and one that stays after its script removes it.
#[test]
fn init_js_adds_and_removes_a_section_that_the_user_orders_and_hides() {
    let init = r#"import { addCommand, addEntry } from "@usine/desktop/init";
const show = () => ({ items: [{ label: "Item" }] });
const remove = addEntry("sidebar", { id: "mine", title: "Mine", position: 45, show });
addEntry("status_bar", { id: "mine", show: () => ({ text: "Bar" }) });
addCommand({ id: "remove", title: "Remove", key: "mod+shift+u", run: remove });
try { addEntry("sidebar", { id: "untitled", show }); } catch (error) { console.log(error.message); }"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    assert_eq!(log(&rt, "user"), ["The section untitled needs a title"]);
    assert_eq!(section(&rt, "user.mine"), ["Mine", "Item"]);
    assert_eq!(entry(&rt, "user.mine").as_deref(), Some("Bar"));
    let (mine, running) = ("section-user.mine", "section-running");
    assert!(top_of(&rt, mine) > top_of(&rt, running));

    configure(
        &mut rt,
        json!({}),
        json!({ "sidebar": ["user.mine", "running"] }),
    );
    wait(&mut rt, 1.0);
    assert!(top_of(&rt, mine) < top_of(&rt, running));
    configure(&mut rt, json!({}), json!({ "sidebar": ["running"] }));
    wait(&mut rt, 1.0);
    assert!(rt.find(mine).is_none());

    configure(&mut rt, json!({}), json!({}));
    assert_eq!(section(&rt, "user.mine"), ["Mine", "Item"]);
    press(&mut rt, 'U');
    wait(&mut rt, 1.0);
    assert!(rt.find(mine).is_none());
}

/// Catches a mistake in a section whose message doesn't say where it is.
#[test]
fn a_mistake_in_a_section_is_named() {
    for (shown, expected) in [
        ("[]", "show must return an object or null"),
        ("{}", "items is missing"),
        ("{ items: 'a' }", "items must be a list"),
        ("{ items: ['a'] }", "items[0] must be an object"),
        (
            "{ items: [{ label: 'A' }, { icon: 'play' }] }",
            "items[1]: label is missing",
        ),
        (
            "{ items: [{ label: 'A', icon: 'bug' }] }",
            "items[0]: there is no icon \"bug\"",
        ),
        (
            "{ items: [{ label: 'A', count: 1.5 }] }",
            "items[0]: count must be a whole number",
        ),
    ] {
        let (rt, _sent) = mount(vec![lists("", &format!("() => ({shown})"))], &[]);
        let expected = format!("builds.queue: {expected}");
        assert_eq!(problem(&rt, "builds"), Some(expected), "{shown}");
    }
}
