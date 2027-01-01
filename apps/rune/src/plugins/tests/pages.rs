//! The pages that scripts add.

use rune::ElementInfo;

use super::cards::lists::turn_wheel_over;
use super::sections::{highlighted, lists};
use super::versions::{compile, mount_held};
use super::*;
use crate::commands::CommandCall;

/// The plugin `builds` with pages of the IDs `ids`. `handlers` is the code of their functions, which
/// begin on line 4.
fn draws(ids: &[&str], handlers: &str) -> ScriptFiles {
    let pages = ids
        .iter()
        .map(|id| json!({ "id": id, "title": format!("Page {id}"), "icon": "history" }));
    let contributes = json!({
        "commands": [{ "id": "open", "title": "Open builds", "key": "mod+shift+u" }],
        "pages": pages.collect::<Vec<_>>(),
    });
    let code = format!(
        r#"import {{ commands, data, definePlugin }} from "@usine/desktop";
import * as ui from "@usine/desktop/ui";
export default definePlugin({{ commands: {{ open: () => commands.run("page.open", "builds.a") }}, pages: {{
{handlers}
}} }});"#
    );
    plugin("builds", "Builds", contributes, &code)
}

fn run(rt: &mut Runtime<AppState>, command: &str) {
    rt.update(|state, tx| {
        let call = CommandCall::from(command);
        assert!(state.run_command(call, tx), "{command} can't run");
    });
    frame(rt);
    frame(rt);
}

/// The elements of the page on screen, without the sidebar and the toolbar.
fn shown(rt: &Runtime<AppState>) -> impl Iterator<Item = ElementInfo> {
    let elements = rt.elements().into_iter().filter(|e| !e.exiting);
    elements.filter(|e| e.path.contains("/plugin-page"))
}

fn texts(rt: &Runtime<AppState>) -> Vec<String> {
    shown(rt).filter_map(|e| e.text).collect()
}

/// Whether the toolbar names `plugin` and then `title`.
fn names_the_page(rt: &Runtime<AppState>, plugin: &str, title: &str) -> bool {
    let elements = rt.elements().into_iter();
    let path = elements.filter(|e| !e.exiting && e.path.contains("/breadcrumbs-"));
    let path: Vec<String> = path.filter_map(|e| e.text).collect();
    path == [plugin, title]
}

/// Catches a command that the app has but that opens nothing, from the palette, a key, or a script.
#[test]
fn a_page_opens_from_the_palette_and_from_a_script() {
    let script = draws(&["a"], r#"a: () => ui.text("Ready")"#);
    let (mut rt, _sent) = mount(vec![script], &[]);
    let opened = |rt: &mut Runtime<AppState>, by: &str| {
        frame(rt);
        assert_eq!(page(rt), "page.open:builds.a", "{by}");
        assert_eq!(texts(rt), ["Page a", "Ready"], "{by}");
        assert!(names_the_page(rt, "Builds", "Page a"), "{by}");
        rt.state.route = Route::Overview;
        frame(rt);
    };

    rt.state.palette_open = true;
    rt.state.palette_query = TextEdit::new("Page a");
    rt.state.palette_query.focused = true;
    frame(&mut rt);
    let listed: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    let at = listed.iter().position(|text| text == "Destinations");
    let rows = &listed[at.expect("the heading")..];
    assert_eq!(rows[1..3], ["Page a", "Builds"]);
    press_key(&mut rt, Key::Enter);
    opened(&mut rt, "palette");

    press(&mut rt, 'U');
    opened(&mut rt, "commands.run");

    configure(&mut rt, json!({ "mod+u": "page.open:builds.a" }), json!({}));
    press(&mut rt, 'u');
    opened(&mut rt, "key");
}

/// Catches an empty page for a plugin that is off or gone and for a page that it doesn't have, and a
/// palette that lists the page of a plugin that is off.
#[test]
fn a_page_that_is_not_there_says_so() {
    let script = || draws(&["a"], r#"a: () => ui.text("Ready")"#);
    let missing = ["This page isn't available", "Desktop plugins"];
    for (target, off) in [
        ("builds.a", &["builds"][..]),
        ("builds.b", &[]),
        ("gone.a", &[]),
        ("user.a", &[]),
    ] {
        let scripts = vec![script(), user_script("")];
        let (mut rt, _sent) = mount(scripts, off);
        run(&mut rt, &format!("page.open:{target}"));
        assert_eq!(texts(&rt), missing, "{target}");
        assert_eq!(rt.state.desktop_plugins.pages().len(), 1 - off.len());
        rt.click("plugin-page-plugins");
        frame(&mut rt);
        assert!(rt.state.desktop_plugins.dialog_open, "{target}");
    }

    let (mut rt, _sent) = mount(vec![script()], &[]);
    run(&mut rt, "page.open:builds.a");
    run(&mut rt, "desktop-plugins.toggle:builds");
    assert_eq!(texts(&rt), missing);
    run(&mut rt, "desktop-plugins.toggle:builds");
    assert_eq!(texts(&rt), ["Page a", "Ready"]);
}

/// Catches a page that draws while another one is on screen, also one of the same plugin.
#[test]
fn only_the_page_on_screen_draws() {
    let handler = |id: &str| {
        format!(r#"{id}: () => {{ console.log("{id}"); data.overview(); return null; }}"#)
    };
    let handlers = [handler("a"), handler("b")].join(",\n");
    let (mut rt, _sent) = mount(vec![draws(&["a", "b"], &handlers)], &[]);
    let mut drawn = Vec::<&str>::new();
    for (round, (command, draws)) in [
        ("nav.overview", None),
        ("page.open:builds.a", Some("a")),
        ("page.open:builds.b", Some("b")),
        ("nav.board:core", None),
    ]
    .into_iter()
    .enumerate()
    {
        run(&mut rt, command);
        drawn.extend(draws);
        assert_eq!(log(&rt, "builds"), drawn, "{command}");
        let changed = desk(&rt, round + 1);
        apply(&mut rt, BackendEvent::DeskLoaded(changed));
        drawn.extend(draws);
        assert_eq!(log(&rt, "builds"), drawn, "new data on {command}");
    }
}

/// Catches a list that gets all the height it asks for, so that every row is built, one that stops
/// above the end of the window, and a header that scrolls away with the rows.
#[test]
fn a_list_that_is_the_body_fills_the_page_below_the_header() {
    let list = r#"a: () => ui.virtualList({ count: 1000, rowHeight: 24, renderRow: (at) => {
  console.log(at);
  return ui.box({ h: 24 }, [ui.text(`Row ${at}`)]);
} })"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], list)], &[]);
    run(&mut rt, "page.open:builds.a");
    let built = log(&rt, "builds").len();
    assert!((20..100).contains(&built), "{built} rows");

    let area = |rt: &Runtime<AppState>| {
        let mut elements = shown(rt);
        let area = elements.find(|e| e.key.as_deref() == Some("plugin-page-scroll"));
        area.expect("the area that scrolls").rect
    };
    let heading = |rt: &Runtime<AppState>| {
        let heading = shown(rt).find(|e| e.text.as_deref() == Some("Page a"));
        heading.expect("the header").rect
    };
    let [x, y, w, h] = area(&rt);
    let bar = rt.find("status-bar").expect("the status bar");
    assert!((800.0..bar.1).contains(&(y + h)), "ends at {}", y + h);
    let header = heading(&rt);
    turn_wheel_over(&mut rt, [x, y, w, h]);
    frame(&mut rt);
    assert_eq!(heading(&rt), header);
    let first = texts(&rt).into_iter().nth(1).expect("a row");
    assert_ne!(first, "Row 0");
}

/// Catches a body that the window cuts off because only a list scrolls.
#[test]
fn a_body_that_is_no_list_scrolls_with_its_header() {
    let lines = r#"a: () => ui.col(Array.from({ length: 100 }, (_, at) => ui.text(`Line ${at}`)))"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], lines)], &[]);
    run(&mut rt, "page.open:builds.a");
    let top = |rt: &Runtime<AppState>, text: &str| {
        let found = shown(rt).find(|e| e.text.as_deref() == Some(text));
        found.unwrap_or_else(|| panic!("no {text}")).rect[1]
    };
    assert!(top(&rt, "Line 99") > 860.0);
    turn_wheel_over(&mut rt, [300.0, 200.0, 900.0, 500.0]);
    frame(&mut rt);
    assert!(top(&rt, "Line 99") < 860.0);
    assert!(top(&rt, "Page a") < 0.0);
}

/// Catches an item of the sidebar that isn't highlighted on its page, and one that is on another page
/// of the same plugin.
#[test]
fn the_item_of_the_page_is_highlighted() {
    let show = r#"() => ({ items: [
  { label: "A", command: "page.open", target: "pages.a" },
  { label: "B", command: "page.open:pages.b" },
] })"#;
    let (mut rt, _sent) = mount(vec![lists("", show)], &[]);
    for (route, expected) in [
        ("pages.a", &["A"][..]),
        ("pages.b", &["B"]),
        ("pages.c", &[]),
    ] {
        run(&mut rt, &format!("page.open:{route}"));
        assert_eq!(highlighted(&rt, "builds.queue"), expected, "{route}");
    }
}

/// Catches an error that takes the header with it, and a page that throws again in every frame.
#[test]
fn a_page_that_throws_shows_its_error_once() {
    let throws = r#"a: () => {
  console.log("draws");
  if (data.overview()?.recentRuns.length !== 3) throw new Error("No builds");
  return ui.text("Three");
}"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], throws)], &[]);
    run(&mut rt, "page.open:builds.a");
    for _ in 0..10 {
        frame(&mut rt);
        assert_eq!(
            texts(&rt),
            [
                "Page a",
                "Couldn't show Page a",
                "Builds: init.js:6: No builds",
                "Reload",
                "Copy error",
            ]
        );
    }
    let draws = log(&rt, "builds")
        .into_iter()
        .filter(|line| line == "draws");
    assert_eq!(draws.count(), 1);
    assert_eq!(status(&rt, "builds"), Status::Error);

    let three = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(three));
    assert_eq!(texts(&rt), ["Page a", "Three"]);
    assert_eq!(status(&rt, "builds"), Status::On);
}

/// Catches a page that says it isn't available while its script starts. Only once `init.js` runs is
/// it known which pages it has.
#[test]
fn a_page_loads_while_its_script_starts() {
    let plugin = draws(&["a"], r#"a: () => ui.text("Ready")"#);
    let init = r#"import { addPage } from "@usine/desktop/init";
import * as ui from "@usine/desktop/ui";
addPage({ id: "a", title: "Page a", icon: "history", draw: () => ui.text("Ready") });"#;
    for (script, title) in [(plugin, "Page a"), (user_script(init), "user.a")] {
        let target = format!("page.open:{}.a", script.id());
        let ((mut rt, _sent), held) = mount_held(vec![script]);
        run(&mut rt, &target);
        assert_eq!(texts(&rt), [title], "{target}");
        let lines = shown(&rt).filter(|e| e.path.contains("/loading-skeleton"));
        assert!(lines.count() > 0, "{target}");
        compile(&held);
        frame(&mut rt);
        frame(&mut rt);
        assert_eq!(texts(&rt), ["Page a", "Ready"], "{target}");
    }
}

/// Catches a page of `init.js` that the app takes without a part it needs, one page too many, and one
/// that stays once the script removes it.
#[test]
fn init_js_adds_at_most_32_pages_and_removes_them() {
    let init = r#"import { addCommand, addPage } from "@usine/desktop/init";
const page = { title: "Mine", icon: "history", draw: () => null };
for (const wrong of [{ title: " " }, { icon: "bug" }, { draw: undefined }]) {
  try { addPage({ id: "wrong", ...page, ...wrong }); }
  catch (error) { console.log(error.message); }
}
const all = Array.from({ length: 33 }, (_, at) => addPage({ id: `p${at}`, ...page }));
addCommand({ id: "remove", title: "Remove", run: () => all[0]() });"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    let ids = |rt: &Runtime<AppState>| -> Vec<String> {
        let pages = rt.state.desktop_plugins.pages().into_iter();
        pages.map(|page| page.id).collect()
    };
    let expected: Vec<String> = (0..32).map(|at| format!("user.p{at}")).collect();
    assert_eq!(ids(&rt), expected);
    assert_eq!(
        log(&rt, "user"),
        [
            "The page wrong needs a title",
            "There is no icon \"bug\"",
            "draw of the page wrong needs a function",
            "Left out: a script has at most 32 pages",
        ]
    );
    run(&mut rt, "user.remove");
    assert_eq!(ids(&rt), expected[1..]);
}

/// Catches a plugin that starts although it has no function for a page in its manifest, and details
/// that leave the pages out.
#[test]
fn a_declared_page_needs_a_handler_and_the_details_list_it() {
    let (mut rt, _sent) = mount(vec![draws(&["a", "b"], "b: () => null")], &[]);
    run(&mut rt, "page.open:builds.b");
    let words = "init.js has no handler for the page a";
    assert_eq!(problem(&rt, "builds").as_deref(), Some(words));

    run(&mut rt, "desktop-plugins.open:builds");
    let shown: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    let group = shown.iter().position(|text| text == "Pages");
    let group = &shown[group.expect("the group")..];
    assert_eq!(group[1..5], ["Page a", "builds.a", "Copy ID", "Page b"]);
}
