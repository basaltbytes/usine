//! The sections that scripts draw in the inspector of an agent and of a worker.

use rune::ElementInfo;
use usine_rune_core::api::types::FactoryOverview;

use super::cards::lists::turn_wheel_over;
use super::sections::section;
use super::versions::{compile, mount_held_in};
use super::*;
use crate::commands::CommandCall;

/// An inspector, with the scene of its page.
#[derive(Clone, Copy)]
struct Inspector {
    slot: &'static str,
    scene: &'static str,
    /// Begins the key of a section.
    key: &'static str,
    /// The field that a handler gets.
    kind: &'static str,
    /// The agent or worker of the scene, and another one.
    ids: [&'static str; 2],
    /// A heading of the app after the sections of the script.
    after: &'static str,
}

const AGENT: Inspector = Inspector {
    slot: "inspector.agent",
    scene: "agent-detail",
    key: "plugin-agent-section",
    kind: "agent",
    ids: ["coding-agent", "reviewer-agent"],
    after: "Used by",
};

const WORKER: Inspector = Inspector {
    slot: "inspector.worker",
    scene: "worker-detail",
    key: "plugin-worker-section",
    kind: "worker",
    ids: ["eu-hetzner-1", "local-worker"],
    after: "Harness logins",
};

impl Inspector {
    /// The plugin `builds` with sections of the IDs `ids` above those of the app. `handlers` is the
    /// code of their functions.
    fn draws(self, ids: &[&str], handlers: &str) -> ScriptFiles {
        let sections = ids.iter().zip(1..);
        let sections = sections
            .map(|(id, at)| json!({ "id": id, "title": format!("Section {id}"), "position": at }));
        let slot = self.slot;
        let contributes = json!({ "slots": { slot: sections.collect::<Vec<_>>() } });
        let code = format!(
            r#"import {{ data, definePlugin }} from "@usine/desktop";
import * as ui from "@usine/desktop/ui";
export default definePlugin({{ slots: {{ "{slot}": {{
{handlers}
}} }} }});"#
        );
        plugin("builds", "Builds", contributes, &code)
    }

    fn mount(self, scripts: Vec<ScriptFiles>) -> Mounted {
        mount_in(self.scene, scripts, &[])
    }

    fn open(self, rt: &mut Runtime<AppState>, id: &str) {
        let open = match self.kind {
            "agent" => ids::AGENT_OPEN,
            _ => ids::WORKER_OPEN,
        };
        run(rt, open.on(id));
    }

    /// The elements in the body of the section `id`.
    fn inside(self, rt: &Runtime<AppState>, id: &str) -> Vec<ElementInfo> {
        let place = format!("/{}-{id}/", self.key);
        shown(rt).filter(|e| e.path.contains(&place)).collect()
    }

    fn texts(self, rt: &Runtime<AppState>, id: &str) -> Vec<String> {
        let inside = self.inside(rt, id).into_iter();
        inside.filter_map(|e| e.text).collect()
    }
}

fn run(rt: &mut Runtime<AppState>, command: CommandCall) {
    rt.update(|state, tx| {
        state.run_command(command, tx);
    });
    frame(rt);
    frame(rt);
}

/// Loads the overview of an instance with the setting `mode` for its pages.
fn show_pages(rt: &mut Runtime<AppState>, mode: &str) {
    let mut overview = rt.state.overview.clone().expect("the overview");
    let FactoryOverview::Ready { web_pages, .. } = &mut overview else {
        panic!("the instance is in setup");
    };
    *web_pages = mode.to_owned();
    apply(rt, BackendEvent::OverviewLoaded(overview));
}

fn shown(rt: &Runtime<AppState>) -> impl Iterator<Item = ElementInfo> {
    rt.elements().into_iter().filter(|e| !e.exiting)
}

/// The headings of the inspector on screen from top to bottom, each with its top edge.
fn headings(rt: &Runtime<AppState>) -> Vec<(String, f32)> {
    let headings = shown(rt).filter(|e| e.path.contains("/inspector-content/"));
    let headings = headings.filter(|e| e.role == "heading");
    headings
        .filter_map(|e| Some((e.text?, e.rect[1])))
        .collect()
}

fn top_of(rt: &Runtime<AppState>, heading: &str) -> f32 {
    let mut headings = headings(rt).into_iter();
    let found = headings.find(|(text, _)| text == heading);
    found.unwrap_or_else(|| panic!("no {heading}")).1
}

/// Catches a section that goes on with the agent or worker of the page before, in a text, in an item
/// that the engine keeps, or in a row, and one that runs without such a page on screen.
#[test]
fn a_section_gets_the_agent_or_worker_on_screen() {
    for on in [AGENT, WORKER] {
        let kind = on.kind;
        let handler = format!(
            r#"a: (shown) => {{
  console.log(JSON.stringify(shown));
  const {{ id }} = shown.{kind};
  data.overview();
  return ui.col([
    ui.text(id),
    ...ui.each([1], (n) => n, () => "same", () => ui.text(`item of ${{id}}`)),
    ui.virtualList({{ count: 1, version: "same", renderRow: () => ui.text(`row of ${{id}}`) }}),
  ]);
}}"#
        );
        let (mut rt, _sent) = on.mount(vec![on.draws(&["a"], &handler)]);
        let [first, second] = on.ids;
        let mut calls = Vec::new();
        for id in [first, second, first] {
            on.open(&mut rt, id);
            let texts = on.texts(&rt, "builds.a");
            assert_eq!(
                texts,
                [id, &format!("item of {id}"), &format!("row of {id}")]
            );
            assert_eq!(headings(&rt)[0].0, "Section a");
            calls.push(format!(r#"{{"{kind}":{{"id":"{id}"}}}}"#));
            assert_eq!(log(&rt, "builds"), calls);
        }

        for page in [ids::NAV_OVERVIEW, ids::NAV_AGENTS, ids::NAV_WORKERS] {
            run(&mut rt, page.into());
            let three = desk(&rt, 3);
            apply(&mut rt, BackendEvent::DeskLoaded(three));
            assert_eq!(log(&rt, "builds"), calls, "{kind} on another page");
        }
    }
}

/// Catches a section with nothing to show that leaves its heading or a gap, and one that stays away.
#[test]
fn a_section_that_returns_null_leaves_nothing() {
    let handler = r#"a: () => {
  const runs = data.overview()?.recentRuns ?? [];
  return runs.length === 3 ? ui.text("Three") : null;
}"#;
    for on in [AGENT, WORKER] {
        let (without, _sent) = on.mount(Vec::new());
        let (mut rt, _sent) = on.mount(vec![on.draws(&["a"], handler)]);
        assert_eq!(headings(&rt), headings(&without));

        let three = desk(&rt, 3);
        apply(&mut rt, BackendEvent::DeskLoaded(three));
        assert_eq!(on.texts(&rt, "builds.a"), ["Three"]);
        assert_eq!(headings(&rt).len(), headings(&without).len() + 1);
        let none = desk(&rt, 0);
        apply(&mut rt, BackendEvent::DeskLoaded(none));
        wait(&mut rt, 1.0);
        assert_eq!(headings(&rt), headings(&without));
    }
}

/// Catches a section that takes the inspector with it, one that runs again in every frame, an error
/// that another agent or worker shows too, and one that counts while the user hides its section.
#[test]
fn a_section_that_throws_shows_its_error_once_and_only_where_it_threw() {
    for on in [AGENT, WORKER] {
        let [first, second] = on.ids;
        let handlers = format!(
            r#"a: ({{ {kind} }}) => {{
  console.log("draws");
  if ({kind}.id === "{first}") return total;
  return ui.text("Fine");
}},
b: () => ui.text("Beside"),"#,
            kind = on.kind
        );
        let (mut rt, _sent) = on.mount(vec![on.draws(&["a", "b"], &handlers)]);
        let error = [
            "Couldn't show Section a",
            "Builds: init.js:6: total is not defined",
            "Reload",
            "Copy error",
        ];
        let draws = |rt: &Runtime<AppState>| {
            let lines = log(rt, "builds").into_iter();
            lines.filter(|line| line == "draws").count()
        };
        for _ in 0..10 {
            frame(&mut rt);
            assert_eq!(on.texts(&rt, "builds.a"), error);
        }
        assert_eq!(draws(&rt), 1);
        assert_eq!(on.texts(&rt, "builds.b"), ["Beside"]);
        assert!(top_of(&rt, "Section a") < top_of(&rt, "Section b"));
        assert!(top_of(&rt, "Section b") < top_of(&rt, on.after));
        assert_eq!(status(&rt, "builds"), Status::Error);

        on.open(&mut rt, second);
        assert_eq!(on.texts(&rt, "builds.a"), ["Fine"]);
        assert_eq!(status(&rt, "builds"), Status::On);
        on.open(&mut rt, first);
        assert_eq!(on.texts(&rt, "builds.a"), error);
        assert_eq!(draws(&rt), 3);

        let errors = |rt: &Runtime<AppState>| entry(rt, "plugins");
        assert_eq!(errors(&rt).as_deref(), Some("1 plugin error"));
        configure(&mut rt, json!({}), json!({ on.slot: ["history"] }));
        assert_eq!(errors(&rt), None, "{} hides the section", on.slot);
        let layout = json!({ on.slot: ["history", "builds.a"] });
        configure(&mut rt, json!({}), layout);
        assert_eq!(errors(&rt).as_deref(), Some("1 plugin error"));
    }
}

/// Catches a scroll that moves the list of another section, because the lists without a key have the
/// same one in each section. Each list is inside a column, because the app gives the outermost node
/// of a section a key of its own.
#[test]
fn two_sections_with_lists_scroll_their_own() {
    let handlers = r#"a: () => ui.col([ui.virtualList({ count: 200, h: 96, estimatedRowHeight: 24, scrollToIndex: 50,
  renderRow: (at) => ui.box({ h: 24 }, [ui.text(`A ${at}`)]) })]),
b: () => ui.col([ui.virtualList({ count: 200, h: 96, estimatedRowHeight: 24, scrollToIndex: 120,
  renderRow: (at) => ui.box({ h: 24 }, [ui.text(`B ${at}`)]) })]),"#;
    let visible = |on: Inspector, rt: &Runtime<AppState>, id: &str| -> Vec<String> {
        let inside = on.inside(rt, id);
        let list = inside.iter().map(|e| e.rect).find(|rect| rect[3] == 96.0);
        let [_, top, _, height] = list.expect("the list");
        let rows = inside.into_iter().filter(|e| {
            let [_, y, _, h] = e.rect;
            y >= top && y + h <= top + height
        });
        rows.filter_map(|e| e.text).collect()
    };
    for on in [AGENT, WORKER] {
        let (mut rt, _sent) = on.mount(vec![on.draws(&["a", "b"], handlers)]);
        let (a, b) = (visible(on, &rt, "builds.a"), visible(on, &rt, "builds.b"));
        assert!(a.contains(&"A 50".to_owned()), "{a:?}");
        assert!(b.contains(&"B 120".to_owned()), "{b:?}");

        let mut lists = on.inside(&rt, "builds.b").into_iter().map(|e| e.rect);
        let list = lists.find(|rect| rect[3] == 96.0).expect("the list");
        turn_wheel_over(&mut rt, list);
        assert_eq!(visible(on, &rt, "builds.a"), a);
        assert_ne!(visible(on, &rt, "builds.b"), b);
    }
}

/// Catches an entry that shows what the script drew for another slot, because the two have one ID.
#[test]
fn entries_with_one_id_in_every_slot_show_their_own() {
    let entry = json!([{ "id": "a", "title": "Entry", "position": 1 }]);
    let slots = json!({ "inspector.agent": entry, "inspector.worker": entry, "overview": entry });
    let code = r#"import { definePlugin } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";
const draw = (name) => () => ui.col(ui.each([1], (n) => n, (n) => n, () => ui.text(name)));
export default definePlugin({ slots: {
  "inspector.agent": { a: draw("Agent") },
  "inspector.worker": { a: draw("Worker") },
  overview: { a: draw("Overview") },
} });"#;
    let script = plugin("builds", "Builds", json!({ "slots": slots }), code);
    let (mut rt, _sent) = AGENT.mount(vec![script]);
    for _ in 0..2 {
        AGENT.open(&mut rt, AGENT.ids[0]);
        assert_eq!(AGENT.texts(&rt, "builds.a"), ["Agent"]);
        WORKER.open(&mut rt, WORKER.ids[0]);
        assert_eq!(WORKER.texts(&rt, "builds.a"), ["Worker"]);
        run(&mut rt, ids::NAV_OVERVIEW.into());
        let card = shown(&rt).filter(|e| e.path.contains("/plugin-card-builds.a/"));
        let card: Vec<String> = card.filter_map(|e| e.text).collect();
        assert_eq!(card, ["Entry", "Overview"]);
    }
}

/// Catches a section that shows a placeholder or its heading before its script is ready, and a plugin
/// that starts although no page shows its section, or never.
#[test]
fn a_section_shows_nothing_until_its_script_is_ready() {
    let script = || AGENT.draws(&["a"], r#"a: () => ui.text("Ready")"#);
    let (without, _sent) = AGENT.mount(Vec::new());
    let ((mut rt, _sent), held) = mount_held_in(AGENT.scene, vec![script()]);
    for _ in 0..3 {
        frame(&mut rt);
        assert_eq!(headings(&rt), headings(&without));
    }
    compile(&held);
    frame(&mut rt);
    frame(&mut rt);
    assert_eq!(headings(&rt)[0].0, "Section a");
    assert_eq!(AGENT.texts(&rt, "builds.a"), ["Ready"]);

    let ((mut rt, _sent), held) = mount_held_in(WORKER.scene, vec![script()]);
    frame(&mut rt);
    assert!(
        held.borrow().is_empty(),
        "it starts on the page of a worker"
    );
    AGENT.open(&mut rt, AGENT.ids[0]);
    compile(&held);
    frame(&mut rt);
    frame(&mut rt);
    assert_eq!(AGENT.texts(&rt, "builds.a"), ["Ready"]);
}

/// Catches a plugin that starts for a section that the user hides, and one that doesn't start once
/// the user shows it.
#[test]
fn a_plugin_waits_while_the_layout_hides_its_section() {
    for on in [AGENT, WORKER] {
        let ((mut rt, _sent), held) = mount_held_in(on.scene, Vec::new());
        configure(&mut rt, json!({}), json!({ on.slot: ["history"] }));
        let script = on.draws(&["a"], r#"a: () => ui.text("Ready")"#);
        let loaded = BackendEvent::PluginFilesLoaded(all(vec![script], &[]));
        apply(&mut rt, loaded);
        frame(&mut rt);
        assert!(held.borrow().is_empty(), "{} starts hidden", on.slot);

        let layout = json!({ on.slot: ["history", "builds.a"] });
        configure(&mut rt, json!({}), layout);
        compile(&held);
        frame(&mut rt);
        frame(&mut rt);
        assert_eq!(on.texts(&rt, "builds.a"), ["Ready"]);
    }
}

/// Catches a plugin that starts for a section on a page that the instance doesn't show, and one that
/// doesn't start once the instance shows the page.
#[test]
fn a_plugin_waits_while_the_instance_hides_the_page() {
    for on in [AGENT, WORKER] {
        let ((mut rt, _sent), held) = mount_held_in(on.scene, Vec::new());
        show_pages(&mut rt, "essential");
        assert!(rt.find("page-not-shown").is_some(), "{}", on.scene);
        let script = on.draws(&["a"], r#"a: () => ui.text("Ready")"#);
        let loaded = BackendEvent::PluginFilesLoaded(all(vec![script], &[]));
        apply(&mut rt, loaded);
        frame(&mut rt);
        assert!(held.borrow().is_empty(), "{} starts hidden", on.slot);

        show_pages(&mut rt, "all");
        compile(&held);
        frame(&mut rt);
        frame(&mut rt);
        assert_eq!(on.texts(&rt, "builds.a"), ["Ready"]);
    }
}

/// Catches an inspector without a limit of its own, which takes too many sections or counts those
/// of another slot.
#[test]
fn a_script_has_at_most_32_sections_in_each_inspector() {
    let init = r#"import { addEntry } from "@usine/desktop/init";
import * as ui from "@usine/desktop/ui";
for (const slot of ["inspector.agent", "inspector.worker"]) {
  for (let at = 0; at < 33; at += 1) {
    addEntry(slot, { id: `s${at}`, title: `Section ${at}`, draw: () => ui.text("Body") });
  }
}"#;
    let expected: Vec<String> = (0..32).map(|at| format!("Section {at}")).collect();
    for on in [AGENT, WORKER] {
        let (rt, _sent) = on.mount(vec![user_script(init)]);
        let sections = headings(&rt).into_iter().map(|(text, _)| text);
        let sections = sections.filter(|text| text.starts_with("Section "));
        assert_eq!(sections.collect::<Vec<_>>(), expected);
        assert_eq!(
            log(&rt, "user"),
            [
                "Left out: a script has at most 32 sections in the inspector of an agent",
                "Left out: a script has at most 32 sections in the inspector of a worker",
            ]
        );
    }
}

/// Catches a plugin that starts although it has no function for a section in its manifest.
#[test]
fn a_declared_section_needs_a_handler() {
    for on in [AGENT, WORKER] {
        let (rt, _sent) = on.mount(vec![on.draws(&["a"], "")]);
        let words = format!("init.js has no handler for the {} section a", on.kind);
        assert_eq!(problem(&rt, "builds").as_deref(), Some(words.as_str()));
    }
}

/// Catches a handler outside the inspectors that gets an argument, even `undefined`, which breaks
/// one such as `(...args) => new Date(...args)`.
#[test]
fn only_the_sections_of_an_inspector_get_an_argument() {
    let handlers = r#"import * as ui from "@usine/desktop/ui";
const given = (...args) => `${args.length} given`;
const draw = (...args) => ui.text(given(...args));
const row = (...args) => ({ items: [{ label: given(...args) }] });
const item = (...args) => ({ text: given(...args) });
const run = (...args) => console.log(given(...args));"#;
    let init = r#"import { addCommand, addEntry } from "@usine/desktop/init";
addEntry("overview", { id: "a", title: "A", draw });
addEntry("inspector.agent", { id: "a", title: "A", draw });
addEntry("sidebar", { id: "a", title: "A", show: row });
addEntry("status_bar", { id: "a", show: item });
addCommand({ id: "run", title: "Run", run });"#;
    let code = r#"import { definePlugin } from "@usine/desktop";
export default definePlugin({ commands: { run }, slots: {
  overview: { a: draw }, "inspector.agent": { a: draw }, sidebar: { a: row }, status_bar: { a: item },
} });"#;
    let titled = json!([{ "id": "a", "title": "A" }]);
    let contributes = json!({
        "commands": [{ "id": "run", "title": "Run" }],
        "slots": {
            "overview": titled,
            "inspector.agent": titled,
            "sidebar": titled,
            "status_bar": [{ "id": "a" }],
        },
    });
    let scripts = vec![
        user_script(&format!("{handlers}\n{init}")),
        plugin(
            "builds",
            "Builds",
            contributes,
            &format!("{handlers}\n{code}"),
        ),
    ];
    let (mut rt, _sent) = AGENT.mount(scripts);
    for script in ["user", "builds"] {
        run(&mut rt, ids::NAV_OVERVIEW.into());
        let id = format!("{script}.a");
        let place = format!("/plugin-card-{id}/");
        let card = shown(&rt).filter(|e| e.path.contains(&place));
        let card: Vec<String> = card.filter_map(|e| e.text).collect();
        assert_eq!(card, ["A", "0 given"], "{script}");
        assert_eq!(section(&rt, &id), ["A", "0 given"], "{script}");
        assert_eq!(entry(&rt, &id).as_deref(), Some("0 given"), "{script}");
        run(&mut rt, CommandCall::from(format!("{script}.run").as_str()));
        assert_eq!(log(&rt, script), ["0 given"]);

        AGENT.open(&mut rt, AGENT.ids[0]);
        assert_eq!(AGENT.texts(&rt, &id), ["1 given"], "{script}");
    }
}

/// Catches a section of `init.js` that ignores the layout of the user or stays once it is removed,
/// and one that the app takes without a title or a function.
#[test]
fn the_layout_and_init_js_arrange_a_section() {
    let init = r#"import { addCommand, addEntry } from "@usine/desktop/init";
import * as ui from "@usine/desktop/ui";
for (const slot of ["inspector.agent", "inspector.worker"]) {
  for (const wrong of [{ title: " " }, { draw: undefined }]) {
    try { addEntry(slot, { id: "a", title: "Mine", draw: () => null, ...wrong }); }
    catch (error) { console.log(error.message); }
  }
  const remove = addEntry(slot, { id: "a", title: "Mine", position: 1, draw: () => ui.text("Body") });
  addCommand({ id: slot.slice(10), title: "Remove", run: remove });
}"#;
    for on in [AGENT, WORKER] {
        let (mut rt, _sent) = on.mount(vec![user_script(init)]);
        let expected = ["agent", "worker"].map(|kind| {
            [
                format!("The {kind} section a needs a title"),
                format!("draw of the {kind} section a needs a function"),
            ]
        });
        assert_eq!(log(&rt, "user"), expected.concat());
        let names = |rt: &Runtime<AppState>| -> Vec<String> {
            headings(rt).into_iter().map(|(text, _)| text).collect()
        };
        assert_eq!(names(&rt)[0], "Mine");

        configure(
            &mut rt,
            json!({}),
            json!({ on.slot: ["history", "user.a"] }),
        );
        assert_eq!(names(&rt), ["History", "Mine"]);
        configure(&mut rt, json!({}), json!({ on.slot: ["history"] }));
        assert_eq!(names(&rt), ["History"]);
        configure(&mut rt, json!({}), json!({}));
        assert_eq!(names(&rt)[0], "Mine");
        let remove = CommandCall::from(format!("user.{}", on.kind).as_str());
        run(&mut rt, remove);
        assert!(!names(&rt).contains(&"Mine".to_owned()));
    }
}

/// Catches an error whose buttons run out of the narrowest inspector.
#[test]
fn the_error_of_a_section_fits_a_narrow_inspector() {
    let scene = AGENT.scene;
    let (mut rt, _sent) = mount_scene(scene, (720.0, 620.0), |state| {
        state.desk_loaded = true;
        let script = AGENT.draws(&["a"], "a: () => total");
        state.take_plugin_files(all(vec![script], &[]));
    });
    frame(&mut rt);
    let pane = shown(&rt).find(|e| e.key.as_deref() == Some("inspector"));
    let [left, _, width, _] = pane.expect("the inspector").rect;
    assert!(width < 200.0, "{width}");
    let buttons = AGENT.inside(&rt, "builds.a").into_iter();
    let buttons: Vec<_> = buttons.filter(|e| e.role == "button").collect();
    assert_eq!(buttons.len(), 2);
    for button in buttons {
        let [x, _, w, _] = button.rect;
        assert!(x >= left && x + w <= left + width, "{:?}", button.rect);
    }
}
