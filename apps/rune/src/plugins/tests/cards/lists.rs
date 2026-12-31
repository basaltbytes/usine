//! The items of `ui.each` and the rows of `ui.virtualList`, which the engine keeps and which the app
//! builds after the draw.

use super::*;

/// Catches a card that shows the items of another one of its script, because the engine keeps the
/// items of both under the same keys. Each card draws in a frame of its own.
#[test]
fn two_cards_with_the_same_items_show_their_own() {
    let slots = r#"const list = (name, read) => () => {
  read();
  return ui.col(ui.each([1, 2], (n) => n, () => "same", (n) => ui.text(`${name} ${n}`)));
};
export default definePlugin({ slots: { overview: {
  a: list("First", () => data.overview()),
  b: list("Second", () => app.connection()),
} } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a", "b"], slots)], &[]);
    let check = |rt: &Runtime<AppState>, after: &str| {
        let shown = [texts(rt, "builds.a"), texts(rt, "builds.b")];
        let expected = [
            ["Card a", "First 1", "First 2"],
            ["Card b", "Second 1", "Second 2"],
        ];
        assert_eq!(shown, expected, "{after}");
    };
    check(&rt, "the start");
    for round in 1..=3 {
        let before = calls(&rt, "builds");
        let other = desk(&rt, round);
        apply(&mut rt, BackendEvent::DeskLoaded(other));
        assert_eq!(calls(&rt, "builds"), before + 1);
        check(&rt, "a draw of the first");
        rt.update(|state, _| {
            state.server.url = Some(format!("https://{round}.example.com"));
            state.desktop_plugins.stale = true;
        });
        frame(&mut rt);
        assert_eq!(calls(&rt, "builds"), before + 2);
        check(&rt, "a draw of the second");
    }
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

/// Catches an item that stays as it was although the field that is its version changed, and one that
/// is built again for a field that isn't.
#[test]
fn an_item_is_built_again_when_the_field_of_its_version_changes() {
    let slots = r#"const item = { id: "one", seen: 1, name: "old" };
export default definePlugin({ slots: { overview: { a: () => ui.col([
  ui.button("Name", { key: "name", onPress: () => { item.name = "new"; } }),
  ui.button("See", { key: "see", onPress: () => { item.seen += 1; } }),
  ...ui.each([item], "id", "seen", ({ seen, name }) => ui.text(`${name} ${seen}`)),
]) } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    for (button, shown) in [("name", "old 1"), ("see", "new 2")] {
        rt.click(button);
        frame(&mut rt);
        assert_eq!(texts(&rt, "builds.a")[3], shown, "{button}");
    }
}

/// Catches a list that builds its rows again although neither the data nor their versions changed,
/// and one that builds more than the row whose version did.
#[test]
fn a_list_keeps_the_rows_whose_version_stays() {
    let slots = r#"let presses = 0;
const versions = [1, 1, 1];
const row = (list) => (at) => {
  console.log(`${list} ${at}`);
  return ui.text(`${list} ${at} of ${versions[at]}`);
};
export default definePlugin({ slots: { overview: { a: () => {
  const runs = data.overview()?.recentRuns.length;
  return ui.col([
    ui.button("Press", { key: "press", onPress: () => { presses += 1; } }),
    ui.button("Change", { key: "change", onPress: () => { versions[1] += 1; } }),
    ui.text(`${presses} presses, ${runs} runs`),
    ui.virtualList({ count: 1, version: "same", renderRow: row("whole") }),
    ui.virtualList({ count: 3, rowVersions: [...versions], renderRow: row("each") }),
  ]);
} } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    let one = desk(&rt, 1);
    apply(&mut rt, BackendEvent::DeskLoaded(one));
    let mut built = |button: &str| {
        rt.state.desktop_plugins.clear_log("builds");
        rt.click(button);
        frame(&mut rt);
        (log(&rt, "builds"), texts(&rt, "builds.a")[3..].to_vec())
    };
    let nothing = Vec::<String>::new();
    let rows = ["whole 0 of 1", "each 0 of 1", "each 1 of 1", "each 2 of 1"];
    let (log, shown) = built("press");
    assert_eq!(log, nothing);
    assert_eq!(shown[0], "1 presses, 1 runs");
    assert_eq!(shown[1..], rows);

    let (log, shown) = built("change");
    assert_eq!(log, ["each 1"]);
    assert_eq!(shown[3], "each 1 of 2");
}

/// Catches a list that builds every row, and one that a script has to give a height.
#[test]
fn a_list_builds_only_the_rows_on_screen() {
    let slots = r#"export default definePlugin({ slots: { overview: {
  a: () => ui.virtualList({ count: 1000, estimatedRowHeight: 24, renderRow: (at) => {
    console.log("built");
    return ui.box({ h: 24 }, [ui.text(`Row ${at}`)]);
  } }),
} } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    let rows = texts(&rt, "builds.a");
    assert_eq!(rows[..3], ["Card a", "Row 0", "Row 1"]);
    assert!((20..120).contains(&rows.len()), "{} rows", rows.len());
    let built = log(&rt, "builds").len();
    assert!(built < 200, "{built} rows");

    let page = rt.elements().into_iter();
    let page = page.filter(|e| e.key.as_deref() == Some("overview-scroll"));
    let page = page.map(|e| e.rect).next().expect("the page");
    turn_wheel_over(&mut rt, page);
    let rows = texts(&rt, "builds.a");
    assert!(
        !rows.contains(&"Row 0".to_owned()),
        "the page doesn't move the list"
    );
    assert!((10..120).contains(&rows.len()), "{} rows", rows.len());
}

/// Catches a list with a height of its own that shows only its first rows, and one that moves the
/// page instead.
#[test]
fn a_list_with_a_height_scrolls_by_itself() {
    let slots = r#"export default definePlugin({ slots: { overview: {
  a: () => ui.col([ui.virtualList({ key: "list", h: 96, count: 1000, estimatedRowHeight: 24,
    renderRow: (at) => ui.box({ h: 24 }, [ui.text(`Row ${at}`)]) })]),
} } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    let first = "Row 0".to_owned();
    assert!(texts(&rt, "builds.a").contains(&first));
    let place = top_of(&rt, "plugin-card-builds.a");
    let list = inside(&rt, "builds.a").into_iter();
    let list = list.filter(|e| e.key.as_deref() == Some("list"));
    let list = list.map(|e| e.rect).next().expect("the list");
    assert_eq!(list[3], 96.0);
    turn_wheel_over(&mut rt, list);
    let rows = texts(&rt, "builds.a");
    assert!(!rows.contains(&first), "{rows:?}");
    assert!((4..60).contains(&rows.len()), "{} rows", rows.len());
    assert_eq!(top_of(&rt, "plugin-card-builds.a"), place);
}

/// Turns the wheel 24 times over the middle of `rect`.
pub(in crate::plugins::tests) fn turn_wheel_over(
    rt: &mut Runtime<AppState>,
    [x, y, w, h]: [f32; 4],
) {
    for _ in 0..24 {
        rt.wheel(x + w / 2.0, y + h / 2.0, -200.0);
        rt.frame(FRAME);
    }
}

/// Mounts a card whose list has the fields `list`, and returns the window once it rests. The code
/// is on the lines from 3 on.
fn with_list(list: &str) -> Runtime<AppState> {
    let slots = format!(
        "export default definePlugin({{ slots: {{ overview: {{ a: () =>
  ui.virtualList({{ count: 3, {list} }}) }} }} }});"
    );
    let (mut rt, _sent) = mount(vec![draws(&["a"], &slots)], &[]);
    frame(&mut rt);
    rt
}

/// Checks that the card shows only `problem`, that the plugin has it too, and that the card doesn't
/// draw again.
#[track_caller]
fn assert_failed(mut rt: Runtime<AppState>, problem: &str) {
    let words = format!("Builds: {problem}");
    let shown = [
        "Couldn't show Card a",
        words.as_str(),
        "Reload",
        "Copy error",
    ];
    assert_eq!(texts(&rt, "builds.a"), shown);
    assert_eq!(super::problem(&rt, "builds").as_deref(), Some(problem));
    let before = calls(&rt, "builds");
    for _ in 0..5 {
        frame(&mut rt);
    }
    assert_eq!(calls(&rt, "builds"), before);
}

/// Catches a row or its key that reads what the card doesn't follow, or that runs a command while
/// the app draws.
#[test]
fn a_row_and_its_key_read_no_data_and_run_no_command() {
    let read = "Read data before the list";
    let run = "draw can't run a command. Run it in onPress";
    for (code, refusal) in [
        ("data.overview()", read),
        ("data.projects()", read),
        ("app.route()", read),
        ("app.connection()", read),
        ("commands.run('nav.workers')", run),
    ] {
        let row = format!("renderRow: () => ui.text(String({code}))");
        let key = format!("renderRow: () => ui.text('Row'), rowKey: () => String({code})");
        for list in [row, key] {
            let rt = with_list(&list);
            assert_eq!(rt.state.route, Route::Overview);
            assert_failed(rt, &format!("init.js:4: {refusal}"));
        }
    }
}

/// Catches a row that shows the error of the engine, once for each row, or none at all.
#[test]
fn a_row_that_fails_shows_the_error_of_the_card() {
    let text = "ui.text('Row')";
    for (list, problem) in [
        (
            format!("renderRow: (at) => (at === 1 ? missing : {text})"),
            "init.js:4: missing is not defined",
        ),
        (
            format!("renderRow: () => {text}, rowKey: () => missing"),
            "init.js:4: missing is not defined",
        ),
        (
            format!("renderRow: async () => {text}"),
            "renderRow can't be async",
        ),
        (
            format!("renderRow: () => {text}, rowKey: async (at) => at"),
            "rowKey can't be async",
        ),
        (
            "renderRow: () => ({})".to_owned(),
            "a render function must return a ui node, not a object",
        ),
    ] {
        assert_failed(with_list(&list), problem);
    }
}

/// Catches a card that fails for what its script or the app only writes to the log: an error or a
/// warning in a row, and an error of a listener after the rows are built.
#[test]
fn a_line_in_the_log_fails_no_row() {
    let slots = r#"data.onChange("overview", () => { missing(); });
export default definePlugin({ slots: { overview: { a: () =>
  ui.virtualList({ count: 2, renderRow: (at) => {
    console.error("not fatal");
    return ui.text(`Row ${at}`, { colour: "text" });
  } }) } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    let rows = ["Card a", "Row 0", "Row 1"];
    assert_eq!(texts(&rt, "builds.a"), rows);
    let lines = log(&rt, "builds");
    let count = |words: &str| lines.iter().filter(|line| line.contains(words)).count();
    assert_eq!(count("not fatal"), 2, "{lines:?}");
    assert_eq!(count("ui.text has no property colour"), 1, "{lines:?}");

    let three = desk(&rt, 3);
    apply(&mut rt, BackendEvent::DeskLoaded(three));
    frame(&mut rt);
    assert_eq!(texts(&rt, "builds.a"), rows);
    assert_eq!(status(&rt, "builds"), Status::On);
    let lines = log(&rt, "builds");
    assert!(
        lines
            .iter()
            .any(|line| line.contains("missing is not defined")),
        "{lines:?}"
    );
}

/// Catches the error of a draw that the log gets only a frame later, because the app takes it for
/// one of a row whose key the list asked for during the draw.
#[test]
fn a_draw_that_fails_after_a_key_is_in_the_log_at_once() {
    let slots = r#"export default definePlugin({ slots: { overview: { a: () => {
  const { length } = data.overview()?.recentRuns ?? [];
  const list = ui.virtualList({ count: 9, scrollToIndex: length, rowKey: (at) => {
    console.log("key");
    return at;
  }, renderRow: (at) => ui.text(at) });
  if (length === 3) missing();
  return list;
} } } });"#;
    let (mut rt, _sent) = mount(vec![draws(&["a"], slots)], &[]);
    rt.state.desktop_plugins.clear_log("builds");
    let three = desk(&rt, 3);
    rt.update(|state, tx| state.apply_backend_event(BackendEvent::DeskLoaded(three), tx));
    rt.frame(FRAME);
    let lines = log(&rt, "builds");
    assert_eq!(lines[0], "key", "the list asks for no key");
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines[1].contains("missing is not defined"), "{lines:?}");
}

/// Mounts the cards `ids` with the code `slots`, and returns the window once it rests.
fn with_scrolls(ids: &[&str], slots: &str) -> Runtime<AppState> {
    let code = format!(
        "const row = (list) => (at) => ui.box({{ h: 24 }}, [ui.text(`${{list}} ${{at}}`)]);
export default definePlugin({{ slots: {{ overview: {{ {slots} }} }} }});"
    );
    let (mut rt, _sent) = mount(vec![draws(ids, &code)], &[]);
    wait(&mut rt, 1.0);
    rt
}

/// Checks that the list of `card` shows the row `text`, and no longer its first one.
#[track_caller]
fn assert_scrolled(rt: &Runtime<AppState>, card: &str, text: &str) {
    let first = text.split_once(' ').map(|(list, _)| format!("{list} 0"));
    let first = first.expect("the name of a list");
    let elements = inside(rt, card);
    let place = |text: &str| {
        let mut found = elements.iter().filter(|e| e.text.as_deref() == Some(text));
        found.next().map(|e| e.rect)
    };
    let list = elements.iter().map(|e| e.rect).find(|rect| rect[3] == 96.0);
    let [_, top, _, height] = list.expect("the list");
    let shows = |[_, y, _, h]: [f32; 4]| y >= top && y + h <= top + height;
    let shown = texts(rt, card);
    assert!(place(text).is_some_and(shows), "no {text}: {shown:?}");
    assert!(!place(&first).is_some_and(shows), "{first}: {shown:?}");
}

/// Catches a list that stays at its first row because the card gives another key to what its draw
/// returns, so that nothing has the key that the scroll names.
#[test]
fn a_list_that_a_draw_returns_scrolls_to_its_row() {
    for key in ["", "key: 'list',"] {
        let rt = with_scrolls(
            &["a"],
            &format!(
                "a: () => ui.virtualList({{ {key} count: 200, h: 96, estimatedRowHeight: 24,
               scrollToIndex: 50, renderRow: row('A') }})"
            ),
        );
        assert_scrolled(&rt, "builds.a", "A 50");
    }
}

/// Catches a scroll that moves the list of another card, because the lists without a key have the
/// same one in each card.
#[test]
fn two_cards_with_lists_without_a_key_scroll_their_own() {
    let list = |name: &str, to: usize| {
        format!(
            "ui.virtualList({{ count: 200, h: 96, estimatedRowHeight: 24, scrollToIndex: {to},
               renderRow: row('{name}') }})"
        )
    };
    let (a, b) = (list("A", 50), list("B", 120));
    for slots in [
        format!("a: () => {a}, b: () => {b}"),
        format!("a: () => ui.col([{a}]), b: () => ui.col([{b}])"),
    ] {
        let rt = with_scrolls(&["a", "b"], &slots);
        assert_scrolled(&rt, "builds.a", "A 50");
        assert_scrolled(&rt, "builds.b", "B 120");
    }
}
