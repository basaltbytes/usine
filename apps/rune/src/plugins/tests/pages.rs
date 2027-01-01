//! The pages that scripts add.

use std::collections::BTreeSet;

use rune::ElementInfo;

use super::cards::lists::turn_wheel_over;
use super::sections::{highlighted, lists};
use super::versions::{compile, mount_held};
use super::*;
use crate::commands::CommandCall;
use crate::theme::icons;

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

/// Where the first element of the page that `is` accepts stands.
#[track_caller]
fn rect(rt: &Runtime<AppState>, is: impl Fn(&ElementInfo) -> bool) -> [f32; 4] {
    shown(rt).find(is).expect("the element").rect
}

/// A plugin with the page `a`, which logs its start.
fn logs_its_start(id: &str) -> ScriptFiles {
    let page = json!({ "id": "a", "title": format!("{id} a"), "icon": "history" });
    let code = r#"import { definePlugin } from "@usine/desktop";
console.log("started");
export default definePlugin({ pages: { a: () => null } });"#;
    plugin(id, id, json!({ "pages": [page] }), code)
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

/// Catches a command that the app has but that opens nothing, from the palette, a key, or a script, and
/// a row of the palette without the icon of its page.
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
    let entries = rt.state.commands.entries(&rt.state).into_iter();
    let icons = entries.filter(|entry| entry.title == "Page a");
    let icons: Vec<_> = icons
        .map(|entry| entry.icon.map(|icon| icon.name))
        .collect();
    assert_eq!(icons, [Some(icons::HISTORY.name)]);
    let drawn = rt.elements();
    let row = drawn
        .iter()
        .find(|e| e.role == "button" && e.label.as_deref() == Some("Page a"))
        .expect("the row of the page");
    let inside = format!("{}/", row.path);
    let drawn = drawn.iter().filter(|e| e.role == "icon");
    assert_eq!(drawn.filter(|e| e.path.starts_with(&inside)).count(), 1);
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

/// Catches a plugin that starts for the page of another one, or for a page that it doesn't have.
#[test]
fn only_the_plugin_of_the_page_on_screen_starts() {
    let scripts = ["builds", "deploys"].map(logs_its_start);
    let (mut rt, _sent) = mount(scripts.to_vec(), &[]);
    run(&mut rt, "page.open:deploys.b");
    assert_eq!(texts(&rt)[0], "This page isn't available");
    for id in ["builds", "deploys"] {
        assert_eq!(log(&rt, id), [""; 0], "{id}");
    }
    run(&mut rt, "page.open:builds.a");
    assert_eq!(log(&rt, "builds"), ["started"]);
    assert_eq!(log(&rt, "deploys"), [""; 0]);
}

/// Catches a page that shows the card on Overview with the same ID.
#[test]
fn a_page_and_a_card_can_have_the_same_id() {
    let contributes = json!({
        "slots": { "overview": [{ "id": "a", "title": "Card a" }] },
        "pages": [{ "id": "a", "title": "Page a", "icon": "history" }],
    });
    let code = r#"import { definePlugin } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";
export default definePlugin({
  slots: { overview: { a: () => ui.text("card") } },
  pages: { a: () => ui.text("page") },
});"#;
    let script = plugin("builds", "Builds", contributes, code);
    let (mut rt, _sent) = mount(vec![script], &[]);
    run(&mut rt, "page.open:builds.a");
    assert_eq!(texts(&rt), ["Page a", "page"]);
}

/// Catches a listener that isn't told when one page of a script takes the place of another, and one that
/// is told of data that didn't change with the page.
#[test]
fn a_listener_hears_of_every_page_that_opens() {
    let init = r#"import { app, data } from "@usine/desktop";
app.onRoute((route) => console.log(JSON.stringify(route)));
data.onChange("overview", () => console.log("overview"));
data.onChange("projects", () => console.log("projects"));"#;
    let scripts = ["builds", "deploys"].map(|id| {
        let page = |own| json!({ "id": own, "title": own, "icon": "history" });
        let code = r#"import { definePlugin } from "@usine/desktop";
export default definePlugin({ pages: { a: () => null, b: () => null } });"#;
        plugin(id, id, json!({ "pages": [page("a"), page("b")] }), code)
    });
    let scripts = scripts.into_iter().chain([user_script(init)]).collect();
    let (mut rt, _sent) = mount(scripts, &[]);
    let before = log(&rt, "user").len();
    let pages = ["builds.a", "builds.b", "deploys.b", "deploys.b", "builds.b"];
    for page in pages {
        run(&mut rt, &format!("page.open:{page}"));
    }
    let told = log(&rt, "user").split_off(before);
    // One page opens twice in a row.
    assert_eq!(told, [r#"{"page":"page","project":null}"#; 4]);
}

/// Catches a list that gets all the height it asks for, so that every row is built, one that fills
/// only a part of the window because the script gave it a height, and a header that scrolls away with
/// the rows.
#[test]
fn a_list_that_is_the_body_fills_the_page_below_the_header() {
    for size in ["", "grow: 1,", "h: 96,", "maxH: 96,", "h: 1200,"] {
        let list = format!(
            r#"a: () => ui.virtualList({{ {size} count: 1000, estimatedRowHeight: 24, renderRow: (at) => {{
  console.log(at);
  return ui.box({{ key: `row-${{at}}`, h: 24 }}, [ui.text(`Row ${{at}}`)]);
}} }})"#
        );
        let (mut rt, _sent) = mount(vec![draws(&["a"], &list)], &[]);
        run(&mut rt, "page.open:builds.a");
        let built = log(&rt, "builds").into_iter();
        let built: BTreeSet<usize> = built.map(|at| at.parse().expect("a row")).collect();
        assert!((20..100).contains(&built.len()), "{size} {built:?}");

        let area = rect(&rt, |e| e.key.as_deref() == Some("plugin-page-scroll"));
        let [_, y, _, h] = area;
        let list = rect(&rt, |e| {
            let key = e.key.as_deref();
            key.is_some_and(|key| key.starts_with("plugin-page-builds.a"))
        });
        assert_eq!(list[3], 24_000.0, "{size}");
        let bar = rt.find("status-bar").expect("the status bar");
        assert!(
            (800.0..bar.1).contains(&(y + h)),
            "{size} ends at {}",
            y + h
        );
        let heading = |rt: &Runtime<AppState>| rect(rt, |e| e.text.as_deref() == Some("Page a"));
        let header = heading(&rt);
        assert!(header[1] + header[3] <= y, "{size}");
        // The first and the last row in the area, and where the last one ends.
        let rows = |rt: &Runtime<AppState>| {
            let rows = shown(rt).filter_map(|e| {
                let at: usize = e.text?.strip_prefix("Row ")?.parse().ok()?;
                let [_, top, _, height] = e.rect;
                (top + height > y && top < y + h).then_some((at, top + height))
            });
            let rows: Vec<_> = rows.collect();
            let (first, _) = *rows.first().expect("a row");
            let (last, end) = *rows.last().expect("a row");
            (first, last, end)
        };
        let fills = |(first, last, end): (usize, usize, f32)| {
            assert!(last - first > 20, "{size} shows the rows {first} to {last}");
            assert!(end > y + h - 24.0, "{size} ends at {end}");
        };
        let before = rows(&rt);
        assert_eq!(before.0, 0, "{size}");
        fills(before);
        turn_wheel_over(&mut rt, area);
        frame(&mut rt);
        assert_eq!(heading(&rt), header, "{size}");
        let after = rows(&rt);
        assert!(after.0 > before.1, "{size} starts at the row {}", after.0);
        fills(after);
    }
}

/// Catches a list beside other parts that takes the place of the whole body, or loses its height.
#[test]
fn a_list_inside_the_body_keeps_its_height_and_scrolls_with_the_page() {
    let body = r#"a: () => ui.col([
  ui.virtualList({ key: "list", h: 96, count: 1000, estimatedRowHeight: 24,
    renderRow: (at) => ui.box({ h: 24 }, [ui.text(`Row ${at}`)]) }),
  ui.box({ h: 1200 }),
  ui.text("End"),
])"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], body)], &[]);
    run(&mut rt, "page.open:builds.a");
    let list = rect(&rt, |e| e.key.as_deref() == Some("list"));
    assert_eq!(list[3], 96.0);
    turn_wheel_over(&mut rt, [300.0, 500.0, 900.0, 200.0]);
    frame(&mut rt);
    let top = |text: &str| rect(&rt, |e| e.text.as_deref() == Some(text))[1];
    assert!(top("End") < 860.0);
    assert!(top("Page a") < 0.0);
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

/// Catches a page that comes back after a restart and says it isn't available until the app has read the
/// plugins.
#[test]
fn a_page_loads_until_the_plugins_are_read() {
    let (mut rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        let id = "builds.a".parse().expect("the ID of a page");
        state.route = Route::PluginPage { id };
    });
    frame(&mut rt);
    assert_eq!(texts(&rt), ["builds.a"]);
    let lines = shown(&rt).filter(|e| e.path.contains("/loading-skeleton"));
    assert!(lines.count() > 0);

    let script = draws(&["a"], r#"a: () => ui.text("Ready")"#);
    let files = all(vec![script], &[]);
    apply(&mut rt, BackendEvent::PluginFilesLoaded(files));
    frame(&mut rt);
    assert_eq!(texts(&rt), ["Page a", "Ready"]);
}

/// Catches a page of `init.js` that the app takes without a part it needs or with an ID that
/// `page.open` can't name, one page too many, and one
/// that stays once the script removes it.
#[test]
fn init_js_adds_at_most_32_pages_and_removes_them() {
    let init = r#"import { addCommand, addPage } from "@usine/desktop/init";
const page = { title: "Mine", icon: "history", draw: () => null };
const ids = ["A", "1", "x.y", "a".repeat(32)].map((id) => ({ id }));
for (const wrong of [{ title: " " }, { icon: "bug" }, { draw: undefined }, ...ids]) {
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
    let not_an_id = "can't be an ID. Use lowercase letters, digits, and hyphens.";
    assert_eq!(
        log(&rt, "user"),
        [
            "The page wrong needs a title",
            "There is no icon \"bug\"",
            "draw of the page wrong needs a function",
            &format!("\"A\" {not_an_id}"),
            &format!("\"1\" {not_an_id}"),
            &format!("\"x.y\" {not_an_id}"),
            &format!(
                "The ID \"{}\" is too long. Use at most 31 characters.",
                "a".repeat(32)
            ),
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
