//! The values of `state`, and the nodes with which the user changes them.

use rune::rune_json::Value as Node;

use super::contents::{click, middle};
use super::*;
use crate::plugins::values::{MAX_STATES, MAX_TEXT};
use crate::ui::tests_layout::find_node;

/// The plugin `builds` with the cards `ids`, the command `open` on `mod+shift+u`, the status bar
/// entry `item`, and the sidebar section `list`.
fn plugin_with(ids: &[&str], code: &str) -> ScriptFiles {
    let mut contributes = manifest(ids)["contributes"].clone();
    contributes["commands"] = json!([{ "id": "open", "title": "Open", "key": "mod+shift+u" }]);
    contributes["slots"]["status_bar"] = json!([{ "id": "item", "position": 35 }]);
    contributes["slots"]["sidebar"] = json!([{ "id": "list", "title": "List", "position": 21 }]);
    let code = format!(
        "import {{ data, definePlugin, state }} from \"@usine/desktop\";
import * as ui from \"@usine/desktop/ui\";
{code}"
    );
    plugin("builds", "Builds", contributes, &code)
}

/// The cards `slots`, and nothing in the other places of [`plugin_with`]. `open` is the code of the
/// command.
fn with_command(ids: &[&str], before: &str, open: &str, slots: &str) -> ScriptFiles {
    let code = format!(
        "{before}
export default definePlugin({{
  commands: {{ open: () => {{ {open} }} }},
  slots: {{ overview: {{ {slots} }}, status_bar: {{ item: () => null }}, sidebar: {{ list: () => null }} }},
}});"
    );
    plugin_with(ids, &code)
}

/// What a screen reader gets of the switches of a card: the name of each, and whether it is on.
fn switches_of(rt: &Runtime<AppState>, card: &str) -> Vec<(String, bool)> {
    fn read(node: &Node, found: &mut Vec<(String, bool)>) {
        if node["role"] == "switch" {
            let states = node["states"].as_array().unwrap_or_default();
            let name = node["name"].as_str().unwrap_or_default().to_owned();
            found.push((name, states.iter().any(|state| state == "checked")));
        }
        for child in node["children"].as_array().into_iter().flatten() {
            read(child, found);
        }
    }
    let mut found = Vec::new();
    let tree = rt.accessibility_json();
    if let Some(card) = find_node(&tree, &format!("plugin-card-{card}")) {
        read(card, &mut found);
    }
    found
}

fn is_on(rt: &Runtime<AppState>, name: &str) -> bool {
    let switches = switches_of(rt, "builds.a");
    let found = switches.iter().find(|(label, _)| label == name);
    found
        .unwrap_or_else(|| panic!("no switch {name} in {switches:?}"))
        .1
}

fn place_of(rt: &Runtime<AppState>, name: &str) -> (f32, f32) {
    let mut inside = inside(rt, "builds.a").into_iter();
    let found = inside.find(|e| e.role == "switch" && e.label.as_deref() == Some(name));
    middle(found.unwrap_or_else(|| panic!("no switch {name}")).rect)
}

fn press_switch(rt: &mut Runtime<AppState>, name: &str) {
    let place = place_of(rt, name);
    click(rt, place);
}

/// Presses a switch, and draws only the next frame.
fn press_within_a_frame(rt: &mut Runtime<AppState>, name: &str) {
    let (x, y) = place_of(rt, name);
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(FRAME);
}

fn focused_switch(rt: &Runtime<AppState>) -> Option<String> {
    let mut elements = rt.elements().into_iter();
    let focused = elements.find(|e| e.focused && e.role == "switch")?;
    focused.accessible_name
}

fn tab_to(rt: &mut Runtime<AppState>, name: &str) {
    for _ in 0..80 {
        press_key(rt, Key::Tab);
        if focused_switch(rt).as_deref() == Some(name) {
            return;
        }
    }
    panic!("Tab doesn't reach {name}");
}

fn run(rt: &mut Runtime<AppState>, command: crate::commands::CommandCall) {
    rt.update(|state, tx| {
        state.run_command(command, tx);
    });
    rt.frame(FRAME);
}

/// Catches a switch that shows its old value because the engine or the app keeps its node, and one
/// that the app leaves out because too many containers are around it.
#[test]
fn a_switch_moves_wherever_it_is_without_a_call_into_the_script() {
    let slots = r#"const inside = (depth, node) => depth === 0 ? node : ui.col([inside(depth - 1, node)]);
export default definePlugin({ slots: { overview: { a: () => ui.col({ gap: 8 }, [
  ui.switch(state("card", false), { label: "Card" }),
  ...ui.each([1], (n) => n, (n) => n, () => ui.switch(state("item", false), { label: "Item" })),
  ui.virtualList({ count: 2, renderRow: (at) =>
    ui.switch(state(`row-${at}`, false), { label: `Row ${at}` }) }),
  ui.table({ columns: [{ title: "Cells" }], rows: [
    { cells: [inside(4, ui.switch(state("cell", false), { label: "Cell" }))] },
  ] }),
]) } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    let names = ["Card", "Item", "Row 0", "Row 1", "Cell"];
    let all = |on: bool| names.map(|name| (name.to_owned(), on));
    assert_eq!(switches_of(&rt, "builds.a"), all(false));
    let before = calls(&rt, "builds");
    for on in [true, false, true] {
        for name in names {
            press_within_a_frame(&mut rt, name);
            assert_eq!(is_on(&rt, name), on, "{name}");
        }
        assert_eq!(switches_of(&rt, "builds.a"), all(on));
    }
    assert_eq!(calls(&rt, "builds"), before);
}

/// Catches a place where fewer containers fit around a switch than its description in the contract
/// says, because the app or the engine adds elements above the nodes of a script.
#[test]
fn a_switch_in_a_cell_fits_below_the_containers_that_its_description_says() {
    let slots = json!([{ "id": "a", "title": "A", "position": 1 }]);
    let contributes = json!({
        "pages": [{ "id": "a", "title": "A", "icon": "history" }],
        "slots": { "overview": slots, "inspector.agent": slots, "inspector.worker": slots },
    });
    let code = r#"import { definePlugin, state } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";
const inside = (depth, node) => depth === 0 ? node : ui.col([inside(depth - 1, node)]);
const a = () => ui.table({
  columns: [{ title: "Cells" }],
  rows: Array.from({ length: 10 }, (_, at) => ({
    cells: [inside(at, ui.switch(state(`below-${at}`, false), { label: `${at}` }))],
  })),
});
export default definePlugin({
  pages: { a },
  slots: { overview: { a }, "inspector.agent": { a }, "inspector.worker": { a } },
});"#;
    for (scene, page, most) in [
        ("overview", None, 6),
        ("overview", Some("builds.a"), 8),
        ("agent-detail", None, 1),
        ("worker-detail", None, 1),
    ] {
        let script = plugin("builds", "Builds", contributes.clone(), code);
        let (mut rt, _sent) = mount_in(scene, vec![script], &[]);
        rt.set_viewport((1360.0, 3000.0), 1.0);
        if let Some(page) = page {
            run(&mut rt, ids::PAGE_OPEN.on(page));
        }
        frame(&mut rt);
        frame(&mut rt);
        let switches = rt.elements().into_iter().filter(|e| e.role == "switch");
        let depths = switches.filter_map(|e| e.label?.parse::<usize>().ok());
        let shown: Vec<usize> = depths.collect();
        let expected: Vec<usize> = (0..=most).collect();
        assert_eq!(shown, expected, "{scene} {page:?}");
    }
}

/// Catches a card, a kept item, a row, an entry, or a section that shows the value from before until
/// other data changes, and a card that draws more than once for a press.
#[test]
fn what_reads_a_value_is_drawn_again_in_the_frame_of_the_press() {
    let code = r#"const on = state("on", false);
const word = () => (on.value ? "on" : "off");
let presses = 0;
export default definePlugin({
  commands: { open: () => {} },
  slots: {
    overview: {
      a: () => {
        console.log("draws");
        const read = word();
        return ui.col([
          ui.switch(on, { label: "Switch" }),
          ui.text(`Card ${read}`),
          ui.virtualList({ count: 1, version: "same", renderRow: () => ui.text(`Row ${read}`) }),
        ]);
      },
      b: () => ui.col([
        ui.button(`Pressed ${presses}`, { key: "press", onPress: () => { presses += 1; } }),
        ...ui.each([1], (n) => n, () => "same", () => ui.text(`Item ${word()}`)),
      ]),
    },
    status_bar: { item: () => ({ text: `Entry ${word()}` }) },
    sidebar: { list: () => ({ items: [{ label: `Section ${word()}` }] }) },
  },
});"#;
    let (mut rt, _sent) = mount(vec![plugin_with(&["a", "b"], code)], &[]);
    // From here on, only a draw before the last one read the value for the item.
    rt.click("press");
    frame(&mut rt);
    for word in ["on", "off"] {
        rt.state.desktop_plugins.clear_log("builds");
        press_within_a_frame(&mut rt, "Switch");
        let texts_of = |card: &str| texts(&rt, card).join(" ");
        let (first, second) = (texts_of("builds.a"), texts_of("builds.b"));
        assert!(
            first.ends_with(&format!("Card {word} Row {word}")),
            "{first}"
        );
        assert!(second.ends_with(&format!("Item {word}")), "{second}");
        let entry = entry(&rt, "builds.item").expect("the entry");
        assert_eq!(entry, format!("Entry {word}"));
        let section = super::super::sections::section(&rt, "builds.list");
        assert_eq!(section, ["List".to_owned(), format!("Section {word}")]);
        assert_eq!(log(&rt, "builds"), ["draws"]);
    }
}

/// Catches a handler that runs twice or sees the value from before, one that runs again for the
/// value that it sets, and a value of a command or a timer that shows late or calls a handler.
#[test]
fn on_change_runs_once_after_the_value_changed() {
    let before = r#"const on = state("on", false);
const locked = state("locked", false);
const note = (name, of) => (now) => { console.log(`${name} ${now} ${of.value}`); };"#;
    let slots = r#"a: () => ui.col([
    ui.switch(on, { label: "Switch", onChange: note("switch", on) }),
    ui.switch(locked, { label: "Locked", onChange: (now) => {
      note("locked", locked)(now);
      locked.value = false;
    } }),
  ])"#;
    let open = "on.value = !on.value; setTimeout(() => { on.value = !on.value; }, 100);";
    let (mut rt, _sent) = mount(vec![with_command(&["a"], before, open, slots)], &[]);
    press_within_a_frame(&mut rt, "Switch");
    assert!(is_on(&rt, "Switch"));
    tab_to(&mut rt, "Switch");
    for (key, on) in [(Key::Text(" ".to_owned()), false), (Key::Enter, true)] {
        rt.key(KeyEvent::from(key));
        rt.frame(FRAME);
        assert_eq!(is_on(&rt, "Switch"), on);
    }
    let changes = ["switch true true", "switch false false", "switch true true"];
    assert_eq!(log(&rt, "builds"), changes);

    rt.state.desktop_plugins.clear_log("builds");
    press_within_a_frame(&mut rt, "Locked");
    assert!(!is_on(&rt, "Locked"));
    frame(&mut rt);
    assert!(!is_on(&rt, "Locked"));
    assert_eq!(log(&rt, "builds"), ["locked true true"]);

    rt.state.desktop_plugins.clear_log("builds");
    rt.key(chord('U'));
    rt.frame(FRAME);
    assert!(!is_on(&rt, "Switch"), "the command");
    let waited = (0..20).any(|_| {
        rt.frame(0.02);
        is_on(&rt, "Switch")
    });
    assert!(waited, "the timer");
    assert_eq!(log(&rt, "builds"), Vec::<String>::new());
}

/// Catches an error in `onChange` that nobody hears of, or that doesn't name the card and the line.
#[test]
fn an_error_in_on_change_names_the_card_and_the_line() {
    let slots = r#"export default definePlugin({ slots: { overview: { a: () =>
  ui.switch(state("on", false), { label: "Switch", onChange: () => { missing(); } }),
} } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    press_switch(&mut rt, "Switch");
    let words = "Card a failed: init.js:4: missing is not defined";
    assert!(rt.state.has_error_toast(words));
    assert!(is_on(&rt, "Switch"));
}

/// A card with the switch `Switch` and its value in words.
const SHOWS: &str = r#"a: () => ui.col([
    ui.switch(on, { label: "Switch" }),
    ui.text(`It is ${on.value}`),
  ])"#;

/// Catches values that end with the version that set them, one that a version which doesn't start
/// leaves behind, a value of the type from before, and a save that takes the focus away.
#[test]
fn a_value_outlives_the_version_that_set_it() {
    let on = r#"const on = state("on", false);"#;
    let works = |open: &str| with_command(&["a"], on, open, SHOWS);
    let (mut rt, _sent) = mount(vec![works("for (;;) {}")], &[]);
    press_switch(&mut rt, "Switch");
    tab_to(&mut rt, "Switch");

    save(&mut rt, works("for (;;) { /* saved */ }"));
    assert!(is_on(&rt, "Switch"), "a save");
    assert_eq!(focused_switch(&rt).as_deref(), Some("Switch"));

    for broken in [
        "const = 1;",
        "state('on', false).value = false; state('other', 'a'); missing();",
        "state('on', 'a text'); missing();",
    ] {
        save(&mut rt, with_command(&["a"], broken, "", SHOWS));
        assert!(rt.state.has_error_toast("Couldn't reload Builds: init.js:"));
        assert!(is_on(&rt, "Switch"), "{broken}");
        assert_eq!(texts(&rt, "builds.a").last().expect("a text"), "It is true");
    }

    press(&mut rt, 'U');
    assert_eq!(status(&rt, "builds"), Status::Error);
    wait(&mut rt, 2.3);
    assert!(is_on(&rt, "Switch"), "a start after a limit");

    let other = with_command(
        &["a"],
        r#"const on = state("on", "a text");"#,
        "",
        "a: () => ui.text(`It is ${on.value}`)",
    );
    save(&mut rt, other);
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "It is a text"]);
}

/// Catches a card that stays broken after **Reload**, a value that comes back with a plugin which
/// was off, and a value of one instance that reaches the next.
#[test]
fn a_reset_starts_from_the_initial_value() {
    let card = |initial: bool| {
        let before = format!("const on = state(\"on\", {initial});");
        let draw = r#"a: () => {
    if (on.value) throw new Error("It is on");
    return ui.switch(on, { label: "Switch" });
  }"#;
        with_command(&["a"], &before, "for (;;) {}", draw)
    };
    let reloads = |rt: &mut Runtime<AppState>, target: &str| {
        run(rt, ids::DESKTOP_PLUGINS_RELOAD.on(target));
        assert!(!is_on(rt, "Switch"), "the version before the reload");
        let files = PluginFiles {
            scripts: vec![card(false)],
            restart: true,
            ..PluginFiles::default()
        };
        apply(rt, BackendEvent::PluginFilesLoaded(files));
    };
    let turns_off = |rt: &mut Runtime<AppState>, disabled: &[&str]| {
        let disabled = disabled.iter().map(|id| (*id).to_owned()).collect();
        let files = PluginFiles {
            disabled: Some(disabled),
            ..PluginFiles::default()
        };
        apply(rt, BackendEvent::PluginFilesLoaded(files));
    };
    type Reset<'a> = (&'a str, &'a dyn Fn(&mut Runtime<AppState>));
    let resets: [Reset<'_>; 7] = [
        ("Reload", &|rt| reloads(rt, "builds")),
        ("Reload plugins", &|rt| reloads(rt, "")),
        ("the dialog", &|rt| {
            for _ in 0..2 {
                run(rt, ids::DESKTOP_PLUGINS_TOGGLE.on("builds"));
            }
        }),
        ("config.json", &|rt| {
            turns_off(rt, &["builds"]);
            assert_eq!(status(rt, "builds"), Status::Off);
            turns_off(rt, &[]);
        }),
        ("the folder", &|rt| {
            apply(rt, BackendEvent::PluginFilesLoaded(all(Vec::new(), &[])));
            apply(
                rt,
                BackendEvent::PluginFilesLoaded(all(vec![card(false)], &[])),
            );
        }),
        ("another connection", &connect_elsewhere),
        ("another connection during a pause", &|rt| {
            press(rt, 'U');
            assert_eq!(status(rt, "builds"), Status::Error);
            connect_elsewhere(rt);
            wait(rt, 2.3);
        }),
    ];
    for (name, reset) in resets {
        let (mut rt, _sent) = mount(vec![card(false)], &[]);
        press_switch(&mut rt, "Switch");
        assert_eq!(texts(&rt, "builds.a")[0], "Couldn't show Card a", "{name}");
        reset(&mut rt);
        frame(&mut rt);
        frame(&mut rt);
        assert!(!is_on(&rt, "Switch"), "{name}");
        assert_eq!(status(&rt, "builds"), Status::On, "{name}");
    }
}

/// Catches a script that reads the value of another one, and two switches of one state that show
/// different values, also beside one another.
#[test]
fn a_state_belongs_to_its_script_and_shows_the_same_everywhere() {
    let slots = r#"const on = state("on", false);
const two = (name) => () => ui.col({ gap: 8 }, [
  ui.switch(on, { label: `${name} one` }),
  ui.switch(on, { label: `${name} two` }),
]);
export default definePlugin({ slots: { overview: { a: two("First"), b: two("Second") } } });"#;
    let other = r#"import { addEntry } from "@usine/desktop/init";
import { state } from "@usine/desktop";
const on = state("on", false);
addEntry("status_bar", { id: "on", show: () => ({ text: `It is ${on.value}` }) });"#;
    let scripts = vec![draws(&["a", "b"], slots), user_script(other)];
    let (mut rt, _sent) = mount(scripts, &[]);
    for (name, on) in [
        ("First one", true),
        ("First two", false),
        ("First one", true),
    ] {
        press_switch(&mut rt, name);
        for (card, names) in [
            ("builds.a", ["First one", "First two"]),
            ("builds.b", ["Second one", "Second two"]),
        ] {
            let expected = names.map(|name| (name.to_owned(), on));
            assert_eq!(switches_of(&rt, card), expected, "{name}");
        }
        assert_eq!(entry(&rt, "user.on").as_deref(), Some("It is false"));
    }
}

/// Catches a script that fills the memory with states, and one whose renamed states find no room
/// because the values of an earlier version have it.
#[test]
fn a_script_has_at_most_1000_states() {
    let code = |prefix: &str, count: usize| {
        let before = format!(
            "const states = Array.from({{ length: {count} }}, (_, at) => state(`{prefix}-${{at}}`, false));"
        );
        let open = "for (const one of states) one.value = true;";
        let slots = "a: () => ui.text(`${states.filter((one) => one.value).length} on`)";
        with_command(&["a"], &before, open, slots)
    };
    let on = |rt: &Runtime<AppState>| texts(rt, "builds.a")[1].clone();
    let (mut rt, _sent) = mount(vec![code("old", MAX_STATES)], &[]);
    press(&mut rt, 'U');
    assert_eq!(on(&rt), "1000 on");

    save(&mut rt, code("old", MAX_STATES + 1));
    let words = "Couldn't reload Builds: init.js:3: A script has at most 1,000 states";
    assert!(rt.state.has_error_toast(words));
    save(&mut rt, code("old", MAX_STATES));
    assert_eq!(on(&rt), "1000 on");

    // One new key takes the room of one old value, not of each that the script asks for after it.
    save(&mut rt, code("new", 1));
    save(&mut rt, code("old", MAX_STATES));
    assert_eq!(on(&rt), "999 on");

    save(&mut rt, code("new", MAX_STATES));
    press(&mut rt, 'U');
    assert_eq!(on(&rt), "1000 on");
    save(&mut rt, code("old", MAX_STATES));
    assert_eq!(on(&rt), "0 on");
}

/// Catches a long text that the app keeps whole, one that loses an end that fits, and a cut that
/// nothing explains or that fills the log.
#[test]
fn a_long_text_is_cut_and_the_log_says_so_once() {
    let before = format!(
        r#"const fits = state("fits", "😀".repeat({MAX_TEXT}));
const notes = state("notes", "");
const length = (one) => [...one.value].length;"#
    );
    let open = format!(r#"notes.value = "a".repeat({MAX_TEXT} + 1 + notes.value.length);"#);
    let slots = format!(
        r#"a: () => {{
    const first = state("first", "b".repeat({MAX_TEXT} + 1));
    data.overview();
    return ui.text([fits, notes, first].map(length).join(" "));
  }}"#
    );
    let (mut rt, _sent) = mount(vec![with_command(&["a"], &before, &open, &slots)], &[]);
    assert_eq!(texts(&rt, "builds.a")[1], "10000 0 10000");
    for failed in 1..=3 {
        press(&mut rt, 'U');
        let desk = desk(&rt, failed);
        apply(&mut rt, BackendEvent::DeskLoaded(desk));
    }
    assert_eq!(texts(&rt, "builds.a")[1], "10000 10000 10000");
    let cut = ["first", "notes"].map(|key| {
        format!("state \"{key}\" has more than 10,000 characters. The rest is left out.")
    });
    assert_eq!(log(&rt, "builds"), cut);
}

/// Catches a mistake with a state or a switch whose message doesn't say what to do, and one that
/// nothing reports.
#[test]
fn a_mistake_with_a_state_is_named() {
    let no_key = "state needs a key";
    let needs_a_state = "ui.switch needs a state with true or false";
    let search = "state(\"search\", \"\")";
    let failed = "state(\"only-failed\", false)";
    for (body, expected) in [
        ("state()".to_owned(), no_key),
        ("state('')".to_owned(), no_key),
        ("state(3, '')".to_owned(), no_key),
        (
            "state('a'.repeat(201), '')".to_owned(),
            "The key of a state has more than 200 characters",
        ),
        (
            "state('search', 3)".to_owned(),
            "state \"search\" needs a text, true, or false",
        ),
        (
            "state('search')".to_owned(),
            "state \"search\" needs a text, true, or false",
        ),
        (
            format!("{search} && state('search', false)"),
            "state \"search\" has another type already",
        ),
        (
            format!("{search}.value = 'a'"),
            "draw can't change a state. Change it in a handler.",
        ),
        (
            format!("ui.virtualList({{ count: 1, renderRow: () => ui.text({search}.value) }})"),
            "Read the state before the list",
        ),
        (
            format!(
                "ui.virtualList({{ count: 1, rowKey: () => {search}.value, renderRow: () => ui.text('Row') }})"
            ),
            "Read the state before the list",
        ),
        (
            format!("ui.virtualList({{ count: 1, renderRow: () => {{ {search}.value = 'a'; }} }})"),
            "draw can't change a state. Change it in a handler.",
        ),
        ("ui.switch()".to_owned(), needs_a_state),
        ("ui.switch({ label: 'A' })".to_owned(), needs_a_state),
        (
            "ui.switch({ value: true }, { label: 'A' })".to_owned(),
            needs_a_state,
        ),
        (
            format!("ui.switch({search}, {{ label: 'A' }})"),
            needs_a_state,
        ),
        (
            format!("ui.switch({failed})"),
            "ui.switch: it needs a label",
        ),
        (
            format!("ui.switch({failed}, {{ label: ' ' }})"),
            "ui.switch: it needs a label",
        ),
        (
            format!("ui.switch({failed}, {{ label: 'A', onChange: 'a' }})"),
            "onChange of ui.switch needs a function",
        ),
        (
            format!("ui.switch({failed}, {{ label: 'A', key: 'a' }})"),
            "ui.switch has no property key",
        ),
    ] {
        let slots = format!(
            "export default definePlugin({{ slots: {{ overview: {{ a: () => {body} }} }} }});"
        );
        let script = draws_from(PluginSource::LaunchOption, &["a"], &slots);
        let (mut rt, _sent) = mount(vec![script], &[]);
        frame(&mut rt);
        let problem = problem(&rt, "builds").unwrap_or_default();
        let words = expected.trim_end_matches('.');
        assert_eq!(
            problem.trim_end_matches('.'),
            format!("init.js:3: {words}"),
            "{body}"
        );
    }

    for (set, expected) in [
        (
            format!("{search}.value = 3"),
            "state \"search\" needs a text",
        ),
        (
            format!("{failed}.value = 'yes'"),
            "state \"only-failed\" needs true or false",
        ),
    ] {
        let script = with_command(&["a"], "", &set, "a: () => null");
        let (mut rt, _sent) = mount(vec![script], &[]);
        press(&mut rt, 'U');
        let words = format!("Open failed: init.js:5: {expected}");
        assert!(rt.state.has_error_toast(&words), "{set}: {words}");
    }

    let shows = r#"import { addEntry } from "@usine/desktop/init";
import { state } from "@usine/desktop";
addEntry("status_bar", { id: "a", show: () => { state("on", false).value = true; } });"#;
    let (rt, _sent) = mount(vec![user_script(shows)], &[]);
    let words = "init.js:3: show can't change a state. Change it in a command";
    let problem = problem(&rt, "user").unwrap_or_default();
    assert_eq!(problem.trim_end_matches('.'), words);
}

/// Catches a disabled switch that the pointer or the keyboard still moves, and one that no longer
/// shows what the script sets.
#[test]
fn a_disabled_switch_moves_only_for_the_script() {
    let before = "const on = state(\"on\", false);";
    let slots = r#"a: () => ui.col([
    ui.switch(on, { label: "Off", disabled: true, onChange: () => { console.log("ran"); } }),
    ui.switch(state("other", false), { label: "Other" }),
  ])"#;
    let open = "on.value = !on.value;";
    let (mut rt, _sent) = mount(vec![with_command(&["a"], before, open, slots)], &[]);
    let calls_before = calls(&rt, "builds");
    press_switch(&mut rt, "Off");
    for _ in 0..80 {
        press_key(&mut rt, Key::Tab);
        assert_ne!(focused_switch(&rt).as_deref(), Some("Off"));
    }
    assert!(!is_on(&rt, "Off"));
    assert_eq!(calls(&rt, "builds"), calls_before);
    press(&mut rt, 'U');
    assert!(is_on(&rt, "Off"));
    assert_eq!(log(&rt, "builds"), Vec::<String>::new());
}
