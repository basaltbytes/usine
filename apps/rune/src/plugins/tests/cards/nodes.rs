//! What the nodes of `@usine/desktop/ui` show, and the properties that they refuse.

use super::*;

/// The card of a plugin that draws `body`, and the problem of the plugin.
pub(super) fn drawn(body: &str) -> (Runtime<AppState>, Option<String>) {
    let slots =
        format!("export default definePlugin({{ slots: {{ overview: {{ a: () => {body} }} }} }});");
    let (rt, _sent) = mount(vec![draws(&["a"], &slots)], &[]);
    let problem = problem(&rt, "builds");
    (rt, problem)
}

/// Catches a size or a count that draws nothing, or that draws something else than the script says.
#[test]
fn a_number_outside_its_range_is_refused() {
    let size = "ui.icon: size must be a number from 1 to 256";
    let count = "ui.heading: count must be a whole number";
    for (given, refusal) in [
        ("ui.icon('check', { size: 0 })", size),
        ("ui.icon('check', { size: 0.5 })", size),
        ("ui.icon('check', { size: 257 })", size),
        ("ui.icon('check', { size: '12' })", size),
        ("ui.heading('A', { count: -1 })", count),
        ("ui.heading('A', { count: 1.5 })", count),
        ("ui.heading('A', { count: '1' })", count),
    ] {
        let (_, problem) = drawn(given);
        assert_eq!(problem, Some(format!("init.js:3: {refusal}")), "{given}");
    }

    let allowed = "ui.col([
  ui.icon('check', { key: 'small', size: 1 }),
  ui.icon('check', { key: 'large', size: 256 }),
  ui.heading('None', { count: 0 }),
])";
    let (rt, problem) = drawn(allowed);
    assert_eq!(problem, None);
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "None", "0"]);
    let width = |key: &str| {
        let nodes = inside(&rt, "builds.a").into_iter();
        let mut nodes = nodes.filter(|e| e.key.as_deref() == Some(key));
        nodes.next().expect("the icon").rect[2]
    };
    assert_eq!((width("small"), width("large")), (1.0, 256.0));
}

/// Catches a long container that nothing explains, also when its children are in lists of their
/// own, and a warning about one that is short enough.
#[test]
fn the_log_names_a_container_with_more_than_200_children() {
    let with = |last: usize| {
        let texts = |length: usize| format!("Array.from({{ length: {length} }}, () => ui.text(1))");
        let (rt, _) = drawn(&format!(
            "ui.col({{ key: \"all\" }}, [{}, null, [false, {}]])",
            texts(100),
            texts(last)
        ));
        assert_eq!(texts_count(&rt), 100 + last);
        log(&rt, "builds")
    };
    assert_eq!(with(100), Vec::<String>::new());
    let words = "ui.col \"all\" in Card a has more than 200 children. Use ui.virtualList.";
    assert_eq!(with(101), [words]);
}

/// How many texts the card has below its heading.
fn texts_count(rt: &Runtime<AppState>) -> usize {
    texts(rt, "builds.a").len() - 1
}

/// Catches an empty state that the types offer and that a script can't draw, and one that ignores
/// what the script says about it.
#[test]
fn an_empty_state_takes_its_properties() {
    let (rt, problem) = drawn(
        "ui.row({ w: 400 }, [
  ui.empty('No builds', { key: 'none', grow: 1 }),
  ui.box({ h: 20, grow: 3 }),
])",
    );
    assert_eq!(problem, None);
    assert_eq!(texts(&rt, "builds.a"), ["Card a", "No builds"]);
    let mut nodes = inside(&rt, "builds.a").into_iter();
    let empty = nodes.find(|e| e.key.as_deref() == Some("none"));
    assert_eq!(empty.expect("the empty state").rect[2], 100.0);
}

/// Catches a text style that has the name of one of the app and looks like another.
#[test]
fn a_heading_of_a_script_looks_like_that_of_the_app() {
    let (rt, _) = drawn(
        "ui.col([
  ui.text('Large', { style: 'heading-xl' }),
  ui.text('Section', { style: 'heading-lg' }),
  ui.heading('Heading'),
])",
    );
    let style_of = |shown: &str| {
        let mut elements = rt.elements().into_iter();
        // The sidebar has the name of the page too.
        let text = elements
            .find(|e| e.text.as_deref() == Some(shown) && e.path.contains("/overview-scroll/"));
        let text = text.unwrap_or_else(|| panic!("no {shown}"));
        (text.text_style.expect("a style"), text.rect[3])
    };
    assert_eq!(style_of("Large"), style_of("Overview"));
    for heading in ["Section", "Heading"] {
        assert_eq!(style_of(heading), style_of("Card a"), "{heading}");
    }
}
