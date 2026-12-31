//! The cards that scripts draw on Overview.

mod ages;
mod budget;
mod lists;
mod nodes;
mod registered;

use std::cell::Cell;
use std::rc::Rc;

use chrono::{DateTime, Utc};
use rune::ElementInfo;

use self::lists::turn_wheel_over;
use super::versions::{compile, mount_held};
use super::*;
use crate::plugins::snapshots::Snapshots;
use crate::plugins::thrown::Names;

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

/// Catches a card that takes the page with it, one that runs again in every frame, one that never
/// does, an error that doesn't say where it is, and one whose buttons do nothing or reload another
/// script.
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
    let (mut rt, mut sent) = mount(vec![draws(&["a", "b"], slots)], &[]);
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
    rt.click("reload");
    let loads = std::iter::from_fn(|| sent.try_recv().ok()).filter_map(|command| match command {
        AppCommand::LoadDesktopPlugins { id } => Some(id),
        _ => None,
    });
    assert_eq!(loads.collect::<Vec<_>>(), [Some("builds".to_owned())]);

    let three = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(three));
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "Three"]);
    assert_eq!(status(&rt, "builds"), Status::On);
}

/// Catches the error of a thrown value that has no stack, without the place where the script threw
/// it, with the place of another one, or with the code of the app in place of its words.
#[test]
fn a_thrown_value_says_where_it_was_thrown() {
    for (draw, problem) in [
        ("\nthrow \"broken\";", "init.js:5: broken"),
        ("\nthrow'broken';", "init.js:5: broken"),
        ("\nreturn fails();", "init.js:3: from a function"),
        (
            "return ui.virtualList({ count: 1, renderRow: () => {\n\nthrow \"row broken\"; } });",
            "init.js:6: row broken",
        ),
        // The class has the name of an error and no stack.
        (
            "class BuildError {}\nthrow new BuildError();",
            "init.js:5: {}",
        ),
        (
            "class TypeError {}\nthrow new TypeError();",
            "init.js:5: {}",
        ),
        ("\nthrow '';", "init.js:5: it threw an empty text"),
        // Another value, or an equal one, is thrown and caught while the first is on its way.
        (
            "try {\nthrow 'broken'; } finally {\ntry { throw 'other'; } catch {} }",
            "init.js:5: broken",
        ),
        (
            "try {\nthrow 'broken'; } finally {\ntry { throw 'broken'; } catch (e) {} }",
            "init.js:5: broken",
        ),
        // The same without a name for what is caught, and more often than the app keeps places.
        (
            "const issue = {}; try {\nthrow issue; } finally {\ntry { throw issue; } catch ({ message }) {} }",
            "init.js:5: {}",
        ),
        (
            "try {\nthrow 'broken'; } finally { for (let at = 0; at < 200; at += 1) {\ntry { throw 'other'; } catch ([first]) {} } }",
            "init.js:5: broken",
        ),
        // The script throws what it caught again, or another value in its place.
        (
            "try {\nthrow 'broken'; } catch (e) {\nthrow e; }",
            "init.js:6: broken",
        ),
        (
            "try {\nthrow 'broken'; } finally {\nthrow 'other'; }",
            "init.js:6: other",
        ),
        ("\nthrow new Error('an error');", "init.js:5: an error"),
        // An error whose stack names no place, or that of its making.
        (
            "const error = new Error('no stack'); error.stack = '';\nthrow error;",
            "init.js:5: no stack",
        ),
        (
            "const error = new Error('made before');\nthrow error;",
            "init.js:4: made before",
        ),
    ] {
        let slots = format!(
            "function fails() {{ throw \"from a function\"; }}
export default definePlugin({{ slots: {{ overview: {{ a: () => {{ {draw}
}} }} }} }});"
        );
        let (mut rt, _sent) = mount(vec![draws(&["a"], &slots)], &[]);
        frame(&mut rt);
        let words = format!("Builds: {problem}");
        assert_eq!(texts(&rt, "builds.a")[1], words, "{draw}");
        let clipboard = rune::clipboard::memory();
        rt.use_clipboard(&clipboard);
        rt.click("copy-error");
        assert_eq!(clipboard.text().expect("a copy").as_str(), words, "{draw}");
    }
}

/// Catches code that does something else in the app than in another engine, because the app adds
/// calls to each `throw` and `catch`.
#[test]
fn a_script_catches_what_it_threw() {
    let init = r#"const caught = (run) => {
  try { run(); } catch (error) { console.log(String(error)); }
};
caught(() => { throw'text' });
caught(() => { throw"text", `other` });
caught(() => { throw('in brackets') });
caught(() => { throw{ toString: () => "object" } });
caught(() => { throw[1, 2] });
caught(() => { throw/a+/ });
caught(() => { throw-1 });
caught(() => { throw new Error("error") });
caught(() => { throw (() => { try { throw 1 } catch { return "inner" } })() });
try { throw { message: "taken apart" } } catch ({ message }) { console.log(message) }
try { throw 1 } catch { console.log("no name") } finally { console.log("finally") }
const name = "outside";
try { throw {} } catch ({ message = name }) { const name = "inside"; console.log(message, name) }
try { throw [1, [2]] } catch ([, [last]]) { var kept = last } console.log(kept)
const thrown = {};
caught(() => { try { throw thrown } catch (e) { if (e === thrown) throw"the same" } });"#;
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    let expected = [
        "text",
        "other",
        "in brackets",
        "object",
        "1,2",
        "/a+/",
        "-1",
        "Error: error",
        "inner",
        "taken apart",
        "no name",
        "finally",
        "outside inside",
        "2",
        "the same",
    ];
    assert_eq!(log(&rt, "user"), expected);
}

/// Catches a name that the app adds to a script and that the script has itself, which then stands
/// for something else.
#[test]
fn a_script_can_have_the_names_that_the_app_adds() {
    let own = |[thrown, caught, value]: [&str; 3]| {
        format!(
            "const {thrown} = 'thrown', {caught} = 'caught', {value} = 'value';
try {{ throw 1 }} catch {{ console.log({thrown}, {caught}, {value}) }}
try {{ throw 2 }} catch (error) {{ console.log(error, {value}) }}
try {{ throw {{ a: 3 }} }} catch ({{ a }}) {{ console.log(a, {value}) }}"
        )
    };
    let plain = own(["__usineThrown", "__usineCaught", "__usineValue"]);
    let Names {
        thrown,
        caught,
        value,
    } = Names::new([plain.as_str()].into_iter());
    let added = own([&thrown, &caught, &value]);
    for init in [plain, added] {
        let (rt, _sent) = mount(vec![user_script(&init)], &[]);
        let expected = ["thrown caught value", "2 value", "3 value"];
        assert_eq!(log(&rt, "user"), expected, "{init}");
    }
}

/// The plugin `builds` in a window whose time the test sets.
fn mount_at(start: DateTime<Utc>, slots: &str) -> (Runtime<AppState>, Rc<Cell<DateTime<Utc>>>) {
    let now = Rc::new(Cell::new(start));
    let clock = Rc::clone(&now);
    let (rt, _sent) = mount_scene("overview", (1360.0, 860.0), |state| {
        state.desk_loaded = true;
        let mut snapshots = Snapshots::default();
        snapshots.clock = Rc::new(move || clock.get());
        state.desktop_plugins.snapshots = Rc::new(snapshots);
        state.take_plugin_files(all(vec![draws(&["a"], slots)], &[]));
    });
    (rt, now)
}

/// Catches a card that fails again for data that only an earlier draw read, or for an age in a row
/// of that one, whether the draw fails or a row after it.
#[test]
fn a_failed_card_waits_only_for_what_its_own_draw_read() {
    let start = Utc::now();
    for fails in [
        "missing()",
        "return ui.virtualList({ count: 1, renderRow: () => missing })",
    ] {
        let slots = format!(
            r#"let fails = false;
export default definePlugin({{ slots: {{ overview: {{ a: () => {{
  console.log("draws");
  if (fails) {fails};
  const {{ length }} = data.overview()?.recentRuns ?? [];
  return ui.col([
    ui.button(`${{length}} runs`, {{ key: "fail", onPress: () => {{ fails = true; }} }}),
    ui.virtualList({{ count: 1, renderRow: () => ui.text(format.relativeTime({:?})) }}),
  ]);
}} }} }} }});"#,
            start.to_rfc3339()
        );
        let (mut rt, now) = mount_at(start, &slots);
        let one = desk(&rt, 1);
        apply(&mut rt, BackendEvent::DeskLoaded(one));
        assert_eq!(texts(&rt, "builds.a"), ["Card a", "1 runs", "just now"]);

        rt.state.desktop_plugins.clear_log("builds");
        rt.click("fail");
        frame(&mut rt);
        frame(&mut rt);
        assert_eq!(texts(&rt, "builds.a")[0], "Couldn't show Card a");
        let failed = log(&rt, "builds");
        assert_eq!(failed[0], "draws");
        let three = desk(&rt, 3);
        apply(&mut rt, BackendEvent::DeskLoaded(three));
        frame(&mut rt);
        assert_eq!(log(&rt, "builds"), failed, "new data after {fails}");
        now.set(start + chrono::Duration::minutes(5));
        frame(&mut rt);
        frame(&mut rt);
        assert_eq!(log(&rt, "builds"), failed, "a later time after {fails}");
    }
}

/// Catches a card whose error stays although the data that its draw read, or the age that its row
/// read, is another one now.
#[test]
fn a_failed_row_goes_when_what_it_read_changes() {
    let start = Utc::now();
    let slots = format!(
        r#"export default definePlugin({{ slots: {{ overview: {{ a: () => {{
  const {{ length }} = data.overview()?.recentRuns ?? [];
  return ui.virtualList({{ count: 1, renderRow: () => {{
    const age = format.relativeTime({:?});
    if (length === 1 || age !== "just now") throw `${{length}} runs, ${{age}}`;
    return ui.text(`${{length}} runs`);
  }} }});
}} }} }} }});"#,
        start.to_rfc3339()
    );
    let (mut rt, now) = mount_at(start, &slots);
    for (count, minutes, shown) in [
        (1, 0, "Builds: init.js:7: 1 runs, just now"),
        (2, 0, "2 runs"),
        (2, 5, "Builds: init.js:7: 2 runs, 5m ago"),
        (2, 0, "2 runs"),
    ] {
        let next = desk(&rt, count);
        now.set(start + chrono::Duration::minutes(minutes));
        apply(&mut rt, BackendEvent::DeskLoaded(next));
        frame(&mut rt);
        assert_eq!(texts(&rt, "builds.a")[1], shown);
    }
}

/// Catches a card whose error stays although the data that its list holds is other data now, because
/// the script kept the list from an earlier draw than the last one. What a draw between them read
/// doesn't bring the card back.
#[test]
fn a_failed_row_of_a_kept_list_goes_when_what_the_list_holds_changes() {
    let start = Utc::now();
    let slots = format!(
        r#"let presses = 0, made = 0;
export default definePlugin({{ slots: {{ overview: {{ a: () => {{
  console.log("draws");
  if (presses === 1) app.connection();
  return ui.col([
    ui.button("Press", {{ key: "press", onPress: () => {{ presses += 1; }} }}),
    ...ui.each([1], (n) => n, (n) => n, () => {{
      made += 1;
      let count, age;
      const list = ui.virtualList({{ h: 96, count: 100, estimatedRowHeight: 24, scrollToIndex: made,
        rowKey: (at) => {{ console.log("key"); return at; }},
        renderRow: (at) => {{
          if (count === 1 && age === "just now" && at >= 30) throw "missing";
          return ui.box({{ h: 24 }}, [ui.text(`${{count}} runs, ${{age}}, row ${{at}}`)]);
        }} }});
      console.log("reads");
      count = data.overview()?.recentRuns.length;
      age = format.relativeTime({:?});
      return list;
    }}),
  ]);
}} }} }} }});"#,
        start.to_rfc3339()
    );
    let missing = "Builds: init.js:15: missing";
    for (change, shown) in [
        ("data", "3 runs, just now, row 2"),
        ("time", "1 runs, 5m ago, row 2"),
        ("connection", missing),
    ] {
        let (mut rt, now) = mount_at(start, &slots);
        rt.state.desktop_plugins.clear_log("builds");
        let one = desk(&rt, 1);
        apply(&mut rt, BackendEvent::DeskLoaded(one));
        // The list asks for the key of a row before the draw reads what the rows hold.
        assert_eq!(log(&rt, "builds")[..3], ["draws", "key", "reads"]);
        for _ in 0..2 {
            rt.click("press");
            frame(&mut rt);
        }
        let row = inside(&rt, "builds.a").into_iter();
        let row = row.filter(|e| e.key.as_deref() == Some("1"));
        let row = row.map(|e| e.rect).next().expect("a row");
        turn_wheel_over(&mut rt, row);
        frame(&mut rt);
        assert_eq!(texts(&rt, "builds.a")[1], missing);

        rt.state.desktop_plugins.clear_log("builds");
        match change {
            "data" => {
                let three = desk(&rt, 3);
                apply(&mut rt, BackendEvent::DeskLoaded(three));
            }
            "time" => now.set(start + chrono::Duration::minutes(5)),
            _ => rt.update(|state, _| {
                state.server.url = Some("https://other.example.com".to_owned());
                state.desktop_plugins.stale = true;
            }),
        }
        frame(&mut rt);
        frame(&mut rt);
        let texts = texts(&rt, "builds.a");
        assert!(
            texts.iter().any(|text| text == shown),
            "{change}: {texts:?}"
        );
        let has_drawn = !log(&rt, "builds").is_empty();
        assert_eq!(has_drawn, shown != missing, "{change}");
    }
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

/// Catches a card that shows an item from before the draw that returned `null`, although the data
/// changed since.
#[test]
fn a_card_that_returned_null_builds_its_items_again() {
    let slots = r#"let isAway = false;
export default definePlugin({ slots: { overview: {
  a: () => isAway ? null : ui.col(ui.each([1], (n) => n, (n) => n, () =>
    ui.text(data.overview()?.recentRuns.length))),
  b: () => ui.col([ui.button("Toggle", { key: "toggle", onPress: () => { isAway = !isAway; } })]),
} } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a", "b"], slots)], &[]);
    let one = desk(&rt, 1);
    apply(&mut rt, BackendEvent::DeskLoaded(one));
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "1"]);
    rt.click("toggle");
    wait(&mut rt, 1.0);
    assert!(inside(&rt, "builds.a").is_empty());
    let three = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(three));
    rt.click("toggle");
    wait(&mut rt, 1.0);
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "3"]);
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
  ui.spacer({ key: "spacer", label: "Spacer", onPress }),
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
        ("button", "Spacer"),
    ];
    assert_eq!(
        reached,
        expected.map(|(role, name)| (role, name.to_owned()))
    );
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

/// Catches a card that vanishes with a script that doesn't start or that a limit ends.
#[test]
fn a_card_shows_why_its_script_stopped() {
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
}

/// Catches a page that waits for its scripts, and a card that is away until its script draws it.
#[test]
fn a_card_shows_its_title_while_its_script_starts() {
    let slots = "export default { slots: { overview: { a: () => ui.text('Ready') } } };";
    let ((mut rt, _sent), held) = mount_held(vec![draws(&["a"], slots)]);
    for _ in 0..3 {
        frame(&mut rt);
        assert_eq!(texts(&rt, "builds.a"), ["Card a"]);
        let mut keys = inside(&rt, "builds.a").into_iter().filter_map(|e| e.key);
        assert!(keys.any(|key| key == "loading-skeleton-lines"));
    }
    compile(&held);
    frame(&mut rt);
    frame(&mut rt);
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "Ready"]);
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
