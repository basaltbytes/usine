//! Which cards a script has: the ones that it adds, replaces, and removes, and the ones that the
//! user hides.

use super::*;

/// The IDs of the cards of `init.js`, in the order in which it added them.
fn registered(rt: &Runtime<AppState>) -> Vec<String> {
    let cards = rt.state.desktop_plugins.cards_of("user").into_iter();
    cards.map(|(card, _)| card.id).collect()
}

fn show_only(rt: &mut Runtime<AppState>, sections: &[&str]) {
    configure(rt, json!({}), json!({ "overview": sections }));
    wait(rt, 1.0);
}

/// Catches a card that shows late, in another place than its script says, or against the layout of
/// the user, one that stays when its script removes it, one that shows the rows of the card whose
/// ID it takes, and one that goes with the card that it replaced.
#[test]
fn init_js_adds_replaces_and_removes_a_card() {
    let init = r#"import { addCommand, addEntry } from "@usine/desktop/init";
import * as ui from "@usine/desktop/ui";
const add = (name) => addEntry("overview", { id: "a", title: name, position: 1, draw: () =>
  ui.col(ui.each([1], (n) => n, (n) => n, () => ui.text(`Row of ${name}`))) });
const removeFirst = add("First");
let removeSecond;
const steps = [() => { removeSecond = add("Second"); }, removeFirst, () => removeSecond()];
addCommand({ id: "next", title: "Next", key: "mod+shift+u", run: () => steps.shift()() });"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    assert_eq!(texts(&rt, "user.a"), ["First", "Row of First"]);
    assert!(top_of(&rt, "plugin-card-user.a") < top_of(&rt, "section-running"));

    let second = ["Second", "Row of Second"];
    press(&mut rt, 'U');
    assert_eq!(texts(&rt, "user.a"), second);
    press(&mut rt, 'U');
    assert_eq!(texts(&rt, "user.a"), second, "after the first is removed");

    show_only(&mut rt, &["running", "user.a"]);
    assert!(top_of(&rt, "plugin-card-user.a") > top_of(&rt, "section-running"));
    press(&mut rt, 'U');
    wait(&mut rt, 1.0);
    assert!(inside(&rt, "user.a").is_empty());
    assert_eq!(registered(&rt), Vec::<String>::new());
}

/// Catches a card that stays away once the user shows it again, that then shows old data, or whose
/// error counts while the user hides it.
#[test]
fn a_card_that_the_user_hides_comes_back() {
    let init = r#"import { addEntry } from "@usine/desktop/init";
import { data } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";
addEntry("overview", { id: "a", title: "A", draw: () => {
  const { length } = data.overview()?.recentRuns ?? [];
  return length === 4 ? missing : ui.text(length);
} });"#;
    let (mut rt, _sent) = mount(vec![user_script(init)], &[]);
    for (before, after) in [(1, 1), (1, 3)] {
        let shown = desk(&rt, before);
        apply(&mut rt, BackendEvent::DeskLoaded(shown));
        show_only(&mut rt, &["running"]);
        assert!(inside(&rt, "user.a").is_empty());
        let meanwhile = desk(&rt, after);
        apply(&mut rt, BackendEvent::DeskLoaded(meanwhile));
        show_only(&mut rt, &["user.a", "running"]);
        assert_eq!(texts(&rt, "user.a"), ["A", &after.to_string()]);
    }

    let fails = desk(&rt, 4);
    apply(&mut rt, BackendEvent::DeskLoaded(fails));
    assert_eq!(status(&rt, "user"), Status::Error);
    show_only(&mut rt, &["running"]);
    assert_eq!(status(&rt, "user"), Status::On);
    show_only(&mut rt, &["user.a"]);
    assert_eq!(status(&rt, "user"), Status::Error);
}

/// Catches a card without a heading, one that can only fail, and one that `config.json` can't name.
#[test]
fn a_card_that_cannot_work_is_refused() {
    let init = r#"import { addEntry } from "@usine/desktop/init";
const attempt = (card) => {
  try { addEntry("overview", { id: "a", title: "A", draw: () => null, ...card }); }
  catch (error) { console.log(error.message); }
};
attempt({ title: " " });
attempt({ title: undefined });
attempt({ draw: "text" });
attempt({ draw: undefined, show: () => null });
attempt({ id: "Runs" });
attempt({ id: "a".repeat(32) });
attempt({ id: "a".repeat(31) });"#;
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    let no_function = "draw of the card a needs a function";
    let long = "a".repeat(32);
    assert_eq!(
        log(&rt, "user"),
        [
            "The card a needs a title".to_owned(),
            "The card a needs a title".to_owned(),
            no_function.to_owned(),
            no_function.to_owned(),
            "\"Runs\" can't be an ID. Use lowercase letters, digits, and hyphens.".to_owned(),
            format!("The ID \"{long}\" is too long. Use at most 31 characters."),
        ]
    );
    assert_eq!(registered(&rt), ["a".repeat(31)]);
}

/// Catches more cards than a frame can draw, also when the log says that one is left out, and a
/// card that can't be replaced because there are as many as fit.
#[test]
fn a_script_has_at_most_32_cards() {
    let init = r#"import { addEntry } from "@usine/desktop/init";
import * as ui from "@usine/desktop/ui";
const add = (at, title) =>
  addEntry("overview", { id: `c${at}`, title, position: 1, draw: () => ui.text(title) });
for (let at = 0; at < 33; at += 1) add(at, "Old");
add(0, "New");"#;
    let (rt, _sent) = mount(vec![user_script(init)], &[]);
    let expected: Vec<_> = (0..32).map(|at| format!("c{at}")).collect();
    assert_eq!(registered(&rt), expected);
    assert_eq!(texts(&rt, "user.c0"), ["New", "New"]);
    assert!(inside(&rt, "user.c32").is_empty());
    assert_eq!(
        log(&rt, "user"),
        ["Left out: a script has at most 32 cards"]
    );
}
