//! The cards that scripts draw on Overview.

use std::cell::Cell;
use std::rc::Rc;

use chrono::{DateTime, Utc};
use rune::ElementInfo;

use super::*;
use crate::plugins::engine::{Cause, Job};
use crate::plugins::snapshots::Snapshots;

/// The plugin `builds` with cards of the IDs `ids`, above the sections of the app. `slots` is the
/// code of its handlers.
fn draws(ids: &[&str], slots: &str) -> ScriptFiles {
    draws_from(PluginSource::Installed, ids, slots)
}

fn draws_from(source: PluginSource, ids: &[&str], slots: &str) -> ScriptFiles {
    let cards = ids.iter().zip(1..);
    let cards =
        cards.map(|(id, at)| json!({ "id": id, "title": format!("Card {id}"), "position": at }));
    let manifest = json!({
        "id": "builds",
        "name": "Builds",
        "version": "0.1.0",
        "contract": "0.2",
        "contributes": { "slots": { "overview": cards.collect::<Vec<_>>() } },
    });
    let code = format!(
        "import {{ app, commands, data, definePlugin, format }} from \"@usine/desktop\";
import * as ui from \"@usine/desktop/ui\";
{slots}"
    );
    plugin_from(source, "builds", &manifest, &code)
}

fn inside(rt: &Runtime<AppState>, card: &str) -> Vec<ElementInfo> {
    let key = format!("plugin-card-{card}");
    let place = format!("/{key}/");
    let elements = rt.elements().into_iter().filter(|e| !e.exiting);
    elements
        .filter(|e| e.key.as_deref() == Some(&key) || e.path.contains(&place))
        .collect()
}

fn texts(rt: &Runtime<AppState>, card: &str) -> Vec<String> {
    inside(rt, card)
        .into_iter()
        .filter_map(|e| e.text)
        .collect()
}

/// The top edge of a section of the page.
fn top_of(rt: &Runtime<AppState>, section: &str) -> f32 {
    let place = format!("/overview-content/{section}");
    let mut elements = rt.elements().into_iter();
    let section = elements.find(|e| e.path.ends_with(&place));
    section.unwrap_or_else(|| panic!("no {place}")).rect[1]
}

/// Catches a card that shows the rows of another one of its script, because the engine gives the
/// lists of both the same keys.
#[test]
fn two_cards_with_the_same_items_show_their_own_rows() {
    let slots = r#"const list = (name) => () =>
  ui.col(ui.each([1, 2], (n) => n, (n) => n, (n) => ui.text(`${name} ${n}`)));
export default definePlugin({ slots: { overview: { a: list("First"), b: list("Second") } } });"#;
    let (rt, _sent) = mount(vec![draws(&["a", "b"], slots)], &[]);
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "First 1", "First 2"]);
    assert_eq!(texts(&rt, "builds.b"), ["Card b", "Second 1", "Second 2"]);
}

/// Catches a list whose rows stay as they were when the data changes, because the engine keeps them
/// until the script runs.
#[test]
fn new_data_reaches_the_rows_of_a_list() {
    let slots = r#"export default definePlugin({ slots: { overview: { a: () => {
  const runs = data.overview()?.recentRuns ?? [];
  const failed = runs.filter((run) => run.state === "failed").length;
  return ui.col([
    ui.virtualList({ count: 1, renderRow: () => ui.text(`${failed} in a list`) }),
    ui.virtualList({ count: 1, version: "same", renderRow: () => ui.text(`${failed} by version`) }),
    ...ui.each([1], (n) => n, () => "same", () => ui.text(`${failed} in each`)),
  ]);
} } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    for failed in [2, 3] {
        let desk = desk(&rt, failed);
        apply(&mut rt, BackendEvent::DeskLoaded(desk));
        let expected = ["in a list", "by version", "in each"].map(|of| format!("{failed} {of}"));
        assert_eq!(texts(&rt, "builds.a")[1..], expected);
    }
}

/// Catches a hover that runs the script, and one that does nothing at all.
#[test]
fn moving_the_pointer_over_a_card_makes_no_call_into_the_script() {
    let slots = r#"export default definePlugin({ slots: { overview: { a: () => ui.col([
  ui.row({ key: "line", pad: 8, hover: "hover-strong" }, [ui.text("Hover me")]),
  ui.button("Run", { key: "run", help: "Runs it", onPress: () => {} }),
  ui.virtualList({ count: 20, renderRow: (at) => ui.text(`Row ${at}`) }),
]) } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    let line = |rt: &Runtime<AppState>| {
        let mut inside = inside(rt, "builds.a").into_iter();
        inside
            .find(|e| e.key.as_deref() == Some("line"))
            .expect("the line")
    };
    let (before, at_rest) = (calls(&rt, "builds"), line(&rt));
    let [x, y, w, h] = at_rest.rect;
    for step in 0..40 {
        rt.pointer_move(x + w / 2.0, y + h / 2.0 + step as f32 * 4.0);
        rt.frame(FRAME);
    }
    rt.pointer_move(x + w / 2.0, y + h / 2.0);
    wait(&mut rt, 1.0);
    assert_ne!(line(&rt).effective_fill, at_rest.effective_fill);
    assert_eq!(calls(&rt, "builds"), before);
}

/// Catches a list that builds every row, and one that a script has to give a height.
#[test]
fn a_list_builds_only_the_rows_on_screen() {
    let slots = r#"let built = 0;
export default definePlugin({ slots: { overview: {
  a: () => ui.virtualList({ count: 1000, estimatedRowHeight: 24, renderRow: (at) => {
    console.log("built");
    return ui.box({ h: 24 }, [ui.text(`Row ${at}`)]);
  } }),
  b: () => ui.virtualList({ h: 96, count: 1000, estimatedRowHeight: 24, renderRow: (at) =>
    ui.box({ h: 24 }, [ui.text(`Row ${at}`)]) }),
} } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a", "b"], slots)], &[]);
    let rows = texts(&rt, "builds.a");
    assert_eq!(rows[..3], ["Card a", "Row 0", "Row 1"]);
    assert!((20..120).contains(&rows.len()), "{} rows", rows.len());
    let built = log(&rt, "builds").len();
    assert!(built < 200, "{built} rows");

    let page = rt.elements().into_iter();
    let page = page.filter(|e| e.key.as_deref() == Some("overview-scroll"));
    let [x, y, w, h] = page.map(|e| e.rect).next().expect("the page");
    for _ in 0..24 {
        rt.wheel(x + w / 2.0, y + h / 2.0, -200.0);
        rt.frame(FRAME);
    }
    let rows = texts(&rt, "builds.a");
    assert!(
        !rows.contains(&"Row 0".to_owned()),
        "the page doesn't move the list"
    );
    assert!((10..120).contains(&rows.len()), "{} rows", rows.len());
}

/// Catches a card that takes the page with it, one that runs again in every frame, one that never
/// does, and an error that doesn't say where it is.
#[test]
fn a_card_that_throws_shows_its_error_once() {
    let slots = r#"export default definePlugin({ slots: { overview: {
  a: () => {
    const runs = data.overview()?.recentRuns ?? [];
    console.log("draws");
    if (runs.length !== 3) return total;
    return ui.text("Three");
  },
  b: () => ui.text("Fine"),
} } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a", "b"], slots)], &[]);
    let drawn = |rt: &Runtime<AppState>| {
        let lines = log(rt, "builds").into_iter();
        lines.filter(|line| line == "draws").count()
    };
    let shown = [
        "Couldn't show Card a",
        "Builds: init.js:7: total is not defined",
        "Reload",
        "Copy error",
    ];
    let first = drawn(&rt);
    for _ in 0..10 {
        frame(&mut rt);
        assert_eq!(texts(&rt, "builds.a"), shown);
    }
    assert_eq!((first, drawn(&rt)), (1, 1));
    assert_eq!(texts(&rt, "builds.b"), ["Card b", "Fine"]);
    assert!(top_of(&rt, "section-running") > top_of(&rt, "plugin-card-builds.b"));
    assert_eq!(status(&rt, "builds"), Status::Error);
    assert_eq!(
        problem(&rt, "builds").as_deref(),
        Some("init.js:7: total is not defined")
    );

    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    rt.click("copy-error");
    assert_eq!(clipboard.text().expect("a copy").as_str(), shown[1]);

    let three = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(three));
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "Three"]);
    assert_eq!(status(&rt, "builds"), Status::On);
}

/// Catches a card with nothing to show that leaves its heading or a gap, and one that stays away.
#[test]
fn a_card_that_returns_null_leaves_nothing() {
    let slots = r#"export default definePlugin({ slots: { overview: { a: () => {
  const runs = data.overview()?.recentRuns ?? [];
  return runs.length === 3 ? ui.text("Three") : null;
} } } });"#;
    let (without, _sent) = mount(Vec::new(), &[]);
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    assert!(inside(&rt, "builds.a").is_empty());
    assert_eq!(
        top_of(&rt, "section-running"),
        top_of(&without, "section-running")
    );

    let three = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(three));
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "Three"]);
    let none = desk(&rt, 0);
    apply(&mut rt, BackendEvent::DeskLoaded(none));
    wait(&mut rt, 1.0);
    assert!(inside(&rt, "builds.a").is_empty());
}

/// Catches a press whose effect shows a frame later, or only once the data changes, and an error of
/// a control that nobody hears of.
#[test]
fn a_press_draws_the_card_again_in_the_same_frame() {
    let slots = r#"let count = 0;
const press = () => { count += 1; };
export default definePlugin({ slots: { overview: { a: () => ui.col([
  ui.text(`${count} presses`),
  ui.button("Add", { key: "add", onPress: press }),
  ui.iconButton("play", { key: "play", label: "Add one", onPress: press }),
  ui.link("Add too", { key: "too", onPress: press }),
  ui.box({ key: "box", label: "Box", onPress: press }, [ui.icon("check")]),
  ui.virtualList({ count: 1, renderRow: () =>
    ui.row([ui.button(`Row ${count}`, { key: "row", onPress: press })]) }),
  ui.button("Fail", { key: "fail", onPress: async () => { missing(); } }),
  ui.button("Off", { key: "off", disabled: true, onPress: press }),
]) } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    for (key, count) in [
        ("add", 1),
        ("play", 2),
        ("too", 3),
        ("box", 4),
        ("row", 5),
        ("off", 5),
    ] {
        rt.click(key);
        rt.frame(FRAME);
        let texts = texts(&rt, "builds.a");
        assert!(
            texts.contains(&format!("{count} presses")),
            "{key}: {texts:?}"
        );
        assert!(texts.contains(&format!("Row {count}")), "{key}: {texts:?}");
    }
    rt.click("fail");
    frame(&mut rt);
    let words = "Card a failed: init.js:13: missing is not defined";
    assert!(rt.state.has_error_toast(words));
}

/// Catches a control that the keyboard doesn't reach, or that a screen reader can't name.
#[test]
fn tab_reaches_every_control_of_a_card() {
    let slots = r#"const onPress = () => {};
export default definePlugin({ slots: { overview: { a: () => ui.row([
  ui.button("Run", { key: "run", onPress }),
  ui.iconButton("play", { key: "play", label: "Start", onPress }),
  ui.link("Open", { key: "open", href: "https://example.com" }),
  ui.box({ key: "box", label: "Box", onPress }, [ui.icon("check")]),
]) } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    let mut reached = Vec::new();
    for _ in 0..80 {
        press_key(&mut rt, Key::Tab);
        let focused = inside(&rt, "builds.a").into_iter().find(|e| e.focused);
        let Some(focused) = focused else { continue };
        assert!(focused.focus_visible);
        let name = focused.accessible_name.expect("a name");
        let control = (focused.role, name);
        if !reached.contains(&control) {
            reached.push(control);
        }
    }
    let expected = [
        ("button", "Run"),
        ("button", "Start"),
        ("link", "Open"),
        ("button", "Box"),
    ];
    assert_eq!(
        reached,
        expected.map(|(role, name)| (role, name.to_owned()))
    );
}

/// Catches a card that shows an old age, in its text or in a row that the engine keeps.
#[test]
fn the_ages_in_a_card_and_its_rows_go_on() {
    let start = Utc::now();
    let slots = format!(
        r#"let presses = 0;
const age = () => format.relativeTime("{}");
export default definePlugin({{ slots: {{ overview: {{ a: () => ui.col([
  ui.button(`Press ${{presses}}`, {{ key: "press", onPress: () => {{ presses += 1; }} }}),
  ...ui.each([1], (n) => n, (n) => n, () => ui.text(`Each ${{age()}}`)),
  ui.virtualList({{ count: 1, version: 1, renderRow: () => ui.text(`Row ${{age()}}`) }}),
]) }} }} }});"#,
        start.to_rfc3339()
    );
    let now = Rc::new(Cell::new(start));
    let clock: Rc<Cell<DateTime<Utc>>> = Rc::clone(&now);
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        let mut snapshots = Snapshots::default();
        snapshots.clock = Rc::new(move || clock.get());
        state.desktop_plugins.snapshots = Rc::new(snapshots);
        state.take_plugin_files(all(vec![draws(&["a"], &slots)], &[]));
    });
    frame(&mut rt);
    for minutes in 0..3 {
        now.set(start + chrono::Duration::seconds(60 * minutes + 1));
        frame(&mut rt);
        let age = match minutes {
            0 => "just now".to_owned(),
            minutes => format!("{minutes}m ago"),
        };
        let expected = [format!("Each {age}"), format!("Row {age}")];
        assert_eq!(texts(&rt, "builds.a")[2..], expected);
        // The engine keeps the nodes of the lists, which then don't tell again what they read.
        rt.click("press");
        frame(&mut rt);
    }
}

/// Catches a row that shows the engine's error or none, and one that reads what the card doesn't
/// follow.
#[test]
fn a_row_that_fails_shows_the_error_of_the_card() {
    let slots = r#"const list = (row) => () => ui.virtualList({ count: 3, renderRow: row });
export default definePlugin({ slots: { overview: {
  a: list((at) => (at === 1 ? missing : ui.text("Row"))),
  b: list(() => ui.text(String(data.projects()?.length))),
  c: list(() => ui.text(app.route().page)),
} } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a", "b", "c"], slots)], &[]);
    frame(&mut rt);
    assert_eq!(
        texts(&rt, "builds.a")[1],
        "Builds: init.js:5: missing is not defined"
    );
    for card in ["builds.b", "builds.c"] {
        let shown = texts(&rt, card);
        assert!(
            shown[1].ends_with(": Read data before the list"),
            "{shown:?}"
        );
    }
    let before = calls(&rt, "builds");
    for _ in 0..5 {
        frame(&mut rt);
    }
    assert_eq!(calls(&rt, "builds"), before);
}

/// Catches a mistake in a card whose message doesn't say what to do.
#[test]
fn a_mistake_in_a_card_is_named() {
    for (body, expected) in [
        (
            "ui.text('A', { color: 'red' })",
            "There is no color \"red\"",
        ),
        (
            "ui.text('A', { color: '#ff0000' })",
            "There is no color \"#ff0000\"",
        ),
        (
            "ui.text('A', { style: 'huge' })",
            "There is no style \"huge\"",
        ),
        ("ui.col({ role: 'dialog' })", "There is no role \"dialog\""),
        ("ui.text({})", "ui.text needs a text"),
        ("ui.icon('bug')", "ui.icon: there is no icon \"bug\""),
        ("ui.status('done')", "ui.status: there is no state \"done\""),
        ("ui.button('A', {})", "ui.button: it needs onPress"),
        (
            "ui.iconButton('play', { onPress() {} })",
            "ui.iconButton: it needs a label",
        ),
        (
            "ui.link('A', { href: 'file:///etc/hosts' })",
            "ui.link: href must be an http or https address",
        ),
        (
            "commands.run('nav.board')",
            "draw can't run a command. Run it in onPress",
        ),
        (
            "ui.col({ colour: 'text' })",
            "ui.col has no property colour",
        ),
    ] {
        let slots = format!(
            "export default definePlugin({{ slots: {{ overview: {{ a: () => {body} }} }} }});"
        );
        let script = draws_from(PluginSource::LaunchOption, &["a"], &slots);
        let (rt, _sent) = mount(vec![script], &[]);
        let problem = problem(&rt, "builds").unwrap_or_default();
        assert_eq!(problem, format!("init.js:3: {expected}"), "{body}");
    }
}

/// Catches an unknown property that ends a card of an installed plugin, and a long container that
/// nothing explains.
#[test]
fn an_installed_plugin_draws_what_it_can_and_its_log_says_what_not() {
    let slots = r#"export default definePlugin({ slots: { overview: { a: () => ui.col({ key: "all", colour: "text" },
  Array.from({ length: 201 }, (_, at) => ui.text(at))) } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    for failed in [1, 2] {
        let desk = desk(&rt, failed);
        apply(&mut rt, BackendEvent::DeskLoaded(desk));
    }
    assert_eq!(texts(&rt, "builds.a").len(), 202);
    let expected = [
        "ui.col has no property colour",
        "ui.col \"all\" in Card a has more than 200 children. Use ui.virtualList.",
    ];
    assert_eq!(log(&rt, "builds"), expected);
}

/// Catches a script that gets around the contract through the engine's own module, and tags of JSX
/// that draw nothing.
#[test]
fn tags_draw_the_nodes_of_the_contract_and_the_engine_is_closed() {
    let entry = |code: &str| {
        let manifest = json!({
            "id": "builds",
            "name": "Builds",
            "version": "0.1.0",
            "contract": "0.2",
            "contributes": { "slots": { "overview": [{ "id": "a", "title": "Card a", "position": 1 }] } },
        });
        let place = Place::Plugin {
            folder: "builds".to_owned(),
            source: PluginSource::Installed,
        };
        script(
            place,
            &[("plugin.json", &manifest.to_string()), ("init.jsx", code)],
        )
    };
    let tags = r#"import { definePlugin } from "@usine/desktop";
const Line = ({ of }) => <text style="mono-sm">Line {of}</text>;
export default definePlugin({ slots: { overview: { a: () => (
  <col gap={4}>
    <Line of="one" />
    <>{[1, 2].map((n) => <pill tone="good">{n}</pill>)}</>
    <button onPress={() => {}}>Run</button>
  </col>
) } } });"#;
    let (rt, _sent) = mount(vec![entry(tags)], &[]);
    assert_eq!(
        texts(&rt, "builds.a"),
        ["Card a", "Line one", "1", "2", "Run"]
    );

    for name in ["text", "hex", "h", "each", "default"] {
        let code = format!(
            "import {{ {name} as node }} from \"@rune/ui\";
export default {{ slots: {{ overview: {{ a: () => node(\"#ff0000\") }} }} }};"
        );
        let (rt, _sent) = mount(vec![entry(&code)], &[]);
        let problem = problem(&rt, "builds").unwrap_or_default();
        assert!(
            problem.ends_with("Use @usine/desktop/ui"),
            "{name}: {problem}"
        );
    }
}

/// Catches a card that shows late, in another place than its script says, or against the layout of
/// the user, one that stays when its script removes it, and one that shows the rows of the card
/// whose ID it takes.
#[test]
fn init_js_adds_replaces_and_removes_a_card() {
    let init = r#"import { addCommand, addEntry } from "@usine/desktop/init";
import * as ui from "@usine/desktop/ui";
const add = (name) => addEntry("overview", { id: "a", title: name, position: 1, draw: () =>
  ui.col(ui.each([1], (n) => n, (n) => n, () => ui.text(`Row of ${name}`))) });
const adds = [() => add("Second"), () => remove()];
let remove = add("First");
addCommand({ id: "next", title: "Next", key: "mod+shift+u", run: () => {
  const next = adds.shift()();
  if (next) remove = next;
} });"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    assert_eq!(texts(&rt, "user.a"), ["First", "Row of First"]);
    assert!(top_of(&rt, "plugin-card-user.a") < top_of(&rt, "section-running"));

    press(&mut rt, 'U');
    assert_eq!(texts(&rt, "user.a"), ["Second", "Row of Second"]);

    configure(
        &mut rt,
        json!({}),
        json!({ "overview": ["running", "user.a"] }),
    );
    assert!(top_of(&rt, "plugin-card-user.a") > top_of(&rt, "section-running"));
    configure(&mut rt, json!({}), json!({ "overview": ["running"] }));
    wait(&mut rt, 1.0);
    assert!(inside(&rt, "user.a").is_empty());
    configure(&mut rt, json!({}), json!({}));

    press(&mut rt, 'U');
    wait(&mut rt, 1.0);
    assert!(inside(&rt, "user.a").is_empty());
}

/// Catches a card that is away until its script has started, and one that vanishes with a script
/// that doesn't start or that a limit ends.
#[test]
fn a_card_shows_that_its_script_starts_and_why_it_stopped() {
    let slots = r#"export default definePlugin({ slots: { overview: { a: () => {
  if (data.overview()?.recentRuns.length === 3) for (;;) {}
  return ui.text("Drawn");
} } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    let three = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(three));
    frame(&mut rt);
    let stopped = [
        "Couldn't show Card a",
        "Builds: Stopped: it ran for too long",
        "Reload",
        "Copy error",
    ];
    assert_eq!(texts(&rt, "builds.a"), stopped);
    assert!(
        rt.state
            .has_error_toast("Builds stopped: it ran for too long")
    );

    let is_async = "export default { slots: { overview: { a: async () => null } } };";
    let (rt, _sent) = mount(vec![draws(&["a"], is_async)], &[]);
    assert_eq!(texts(&rt, "builds.a")[1], "Builds: draw can't be async");

    let (mut rt, _sent) = mount(vec![draws(&["a"], "missing();")], &[]);
    assert_eq!(
        texts(&rt, "builds.a")[1],
        "Builds: init.js:3: missing is not defined"
    );
    let fixed = draws(
        &["a"],
        "export default { slots: { overview: { a: () => ui.text('Fixed') } } };",
    );
    save(&mut rt, fixed);
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "Fixed"]);

    // The app compiles beside the window, which draws until then.
    rt.update(|state, _| {
        let host = &mut state.desktop_plugins;
        let script = host.get_mut("builds").expect("script");
        script.state = ScriptState::Starting;
        script.next = script.last.clone().map(|version| Job {
            id: 0,
            version,
            cause: Cause::Again,
            ready: None,
        });
    });
    rt.state.is_scene_fixture = false;
    frame(&mut rt);
    assert_eq!(texts(&rt, "builds.a"), ["Card a"]);
    let keys = inside(&rt, "builds.a").into_iter().filter_map(|e| e.key);
    assert!(keys.into_iter().any(|key| key == "loading-skeleton-lines"));
}

/// Catches a card that keeps the colors of the theme before.
#[test]
fn a_card_takes_the_colors_of_another_theme() {
    let slots = r#"export default definePlugin({ slots: { overview: { a: () => ui.col([
  ui.text("Engine", { key: "engine", color: "accent" }),
  ui.icon("check", { key: "app" }),
  ui.virtualList({ count: 1, version: 1, renderRow: () =>
    ui.row([ui.text("Row", { key: "row", color: "accent" })]) }),
]) } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    let colors = |rt: &Runtime<AppState>| {
        let inside = inside(rt, "builds.a");
        ["engine", "app", "row"].map(|key| {
            let node = inside.iter().find(|e| e.key.as_deref() == Some(key));
            node.unwrap_or_else(|| panic!("no {key}"))
                .text_color
                .expect("a color")
        })
    };
    for theme in ["catppuccin-latte", "nord"] {
        rt.update(|state, _| state.launch_with_theme(theme).expect("a theme"));
        wait(&mut rt, 1.0);
        let c = &rt.state.theme.colors;
        assert_eq!(colors(&rt), [c.accent, c.text_muted, c.accent], "{theme}");
    }
}
