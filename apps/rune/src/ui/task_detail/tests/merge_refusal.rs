//! The card of a greyed **Merge** button, through the mounted window.

use rune::{Key, KeyEvent};

use super::*;
use crate::ui::tests_layout::{accessibility_node, mount_scene};

const SIZE: (f32, f32) = (1360.0, 860.0);
const BUTTON: &str = "task-merge-btn-188";
const RECHECK: &str = "task-recheck-merge-188";
const LINK: &str = "ref-run-task-merge-188-card-5e0f71c2-0";
const RUN: &str = "5e0f71c2-8a4d-4c1b-9d57-2f6b3a90c4e8";
const BY_RUN: &str =
    "An attempt is running on the task, in run 5e0f71c2-8a4d-4c1b-9d57-2f6b3a90c4e8.";
const BY_METHOD: &str =
    "The repository setting names the squash method, which the repository doesn't allow.";

/// A scene of a refusal, before the card opens.
fn mount(scene: &str) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    mount_scene(scene, SIZE, |state| {
        state.hover_cards.close();
    })
}

fn wait(rt: &mut Runtime<AppState>, seconds: f64) {
    for _ in 0..(seconds * 60.0).ceil() as usize {
        rt.frame(1.0 / 60.0);
    }
}

fn press(rt: &mut Runtime<AppState>, key: impl Into<KeyEvent>) {
    rt.key(key.into());
    wait(rt, 0.5);
}

fn back_tab() -> KeyEvent {
    let mut event = KeyEvent::from(Key::Tab);
    event.mods.shift = true;
    event
}

fn focus(rt: &mut Runtime<AppState>, key: &'static str) {
    rt.update(|_, tx| tx.focus(key, true));
    wait(rt, 0.5);
}

fn is_open(rt: &Runtime<AppState>) -> bool {
    let mut shown = rt.elements().into_iter().filter(|el| !el.exiting);
    shown.any(|el| el.key.as_deref() == Some("task-merge-188-card-card"))
}

fn focused(rt: &Runtime<AppState>) -> Option<String> {
    let mut elements = rt.elements().into_iter();
    elements.find(|el| el.focused).and_then(|el| el.key)
}

/// Catches a reason in the header, where it was cut, and a second control there that checks again.
#[test]
fn the_header_has_only_the_greyed_button() {
    for (scene, reason) in [
        ("task-merge-refused-run", BY_RUN),
        ("task-merge-refused", BY_METHOD),
    ] {
        let (rt, _rx) = mount(scene);
        assert!(!collect_text(&rt).iter().any(|text| text == reason));
        assert!(rt.find(RECHECK).is_none(), "{scene}");
        let button = accessibility_node(&rt, BUTTON);
        assert_eq!(button["name"], "Merge #188");
        assert!(is_unavailable(&button));
        assert_eq!(button["description"], reason);
    }
}

/// Catches a way to the reason that opens nothing, a reason that the card cuts, and a card that
/// lacks the run that the reason names.
#[test]
fn hover_focus_and_a_press_open_the_card_with_the_whole_reason_and_the_run() {
    type Open = fn(&mut Runtime<AppState>);
    let ways: [(&str, Open); 3] = [
        ("hover", |rt| {
            let (x, y) = rt.find(BUTTON).expect("button");
            rt.pointer_move(x, y);
            wait(rt, 0.5);
        }),
        ("focus", |rt| focus(rt, BUTTON)),
        ("press", |rt| {
            rt.click(BUTTON);
            rt.frame(1.0 / 60.0);
        }),
    ];
    for (way, open) in ways {
        let (mut rt, _rx) = mount("task-merge-refused-run");
        open(&mut rt);
        assert!(is_open(&rt), "{way}");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        let elements = rt.elements();
        let mut texts = elements.iter();
        let reason = texts
            .find(|el| el.text.as_deref() == Some(BY_RUN))
            .unwrap_or_else(|| panic!("{way}: no reason"));
        assert!(!reason.truncate, "{way}");
        assert!(rt.find(LINK).is_some(), "{way}");
        assert!(rt.find(RECHECK).is_some(), "{way}");
    }
}

/// Catches a card that closes on the way into it, or that stays after the pointer left.
#[test]
fn the_card_stays_while_the_pointer_is_over_it() {
    let (mut rt, _rx) = mount("task-merge-refused-run");
    let (x, y) = rt.find(BUTTON).expect("button");
    rt.pointer_move(x, y);
    wait(&mut rt, 0.5);
    let (x, y) = rt.find(RECHECK).expect("in the card");
    rt.pointer_move(x, y);
    wait(&mut rt, 1.0);
    assert!(is_open(&rt));
    rt.pointer_move(400.0, 700.0);
    wait(&mut rt, 1.0);
    assert!(!is_open(&rt));
}

/// Catches a card that offers a run that the reason doesn't name, and a link that opens another
/// place than the page of the run.
#[test]
fn the_card_links_to_the_run_only_when_the_reason_names_one() {
    let (mut rt, _rx) = mount("task-merge-refused");
    click_key(&mut rt, BUTTON);
    assert!(is_open(&rt));
    let run = |rt: &Runtime<AppState>| {
        let mut keys = rt.elements().into_iter().filter_map(|el| el.key);
        keys.any(|key| key.starts_with("ref-run-task-merge-188-card"))
    };
    assert!(!run(&rt));

    type Follow = fn(&mut Runtime<AppState>);
    let ways: [Follow; 2] = [
        |rt| click_key(rt, LINK),
        |rt| {
            focus(rt, LINK);
            press(rt, Key::Text(" ".to_owned()));
        },
    ];
    for follow in ways {
        let (mut rt, mut rx) = mount("task-merge-refused-run");
        click_key(&mut rt, BUTTON);
        assert!(run(&rt));
        drain_commands(&mut rx);
        follow(&mut rt);
        let sent = drain_commands(&mut rx);
        let mut opened = sent.iter();
        assert!(
            opened.any(|sent| matches!(sent, AppCommand::OpenRun { run_id, .. } if run_id == RUN)),
            "{sent:?}"
        );
        assert!(!is_open(&rt));
    }
}

/// Catches a check that shows no progress or starts twice, an answer that needs the card to open
/// again, and a card that stays after the merge is available.
#[test]
fn check_again_shows_its_progress_and_the_new_state_in_the_same_card() {
    let (mut rt, mut rx) = mount("task-merge-refused");
    click_key(&mut rt, BUTTON);
    drain_commands(&mut rx);
    for _ in 0..2 {
        click_key(&mut rt, RECHECK);
        assert!(is_unavailable(&accessibility_node(&rt, RECHECK)));
    }
    let sent = drain_commands(&mut rx);
    assert!(
        matches!(
            sent.as_slice(),
            [AppCommand::CheckMerge {
                pull_number: 188,
                ..
            }]
        ),
        "{sent:?}"
    );

    let head = "a91f4c82d1b20e31";
    let answer = |merge: Can| BackendEvent::MergeCheckLoaded {
        task: page_key(142),
        pull_number: 188,
        merge: PullRequestMergeCheckView {
            pull_request: 188,
            head: Some(head.to_owned()),
            method: Some("squash".to_owned()),
            can: MergeCan { merge },
        },
    };
    let pending = "Checks on the head are still running.";
    apply_event(
        &mut rt,
        answer(Can::refused(Message {
            code: "merge.checks_pending".to_owned(),
            data: json!({}),
            message: pending.to_owned(),
        })),
    );
    assert!(is_open(&rt));
    assert!(collect_text(&rt).iter().any(|text| text == pending));
    assert!(!is_unavailable(&accessibility_node(&rt, RECHECK)));

    apply_event(&mut rt, answer(Can::allowed()));
    assert!(!is_open(&rt));
    click_key(&mut rt, BUTTON);
    assert!(rt.find("task-merge-confirm-body").is_some());
}

/// Catches a card whose link and action the keyboard doesn't reach, one that Escape doesn't close or
/// that opens again when the focus comes back, and a card that traps the focus.
#[test]
fn the_keyboard_reads_the_reason_and_reaches_the_link_and_the_action() {
    let (mut rt, _rx) = mount("task-merge-refused-run");
    focus(&mut rt, BUTTON);
    assert!(is_open(&rt));
    press(&mut rt, Key::Tab);
    assert_eq!(focused(&rt).as_deref(), Some(LINK));
    press(&mut rt, Key::Tab);
    assert_eq!(focused(&rt).as_deref(), Some(RECHECK));
    assert!(is_open(&rt));
    press(&mut rt, Key::Escape);
    assert!(!is_open(&rt));
    assert_eq!(focused(&rt).as_deref(), Some(BUTTON));

    press(&mut rt, Key::Text(" ".to_owned()));
    assert!(is_open(&rt));
    press(&mut rt, Key::Tab);
    press(&mut rt, back_tab());
    assert_eq!(focused(&rt).as_deref(), Some(BUTTON));
    assert!(is_open(&rt));

    for _ in 0..3 {
        press(&mut rt, Key::Tab);
    }
    assert!(!is_open(&rt));
    assert_eq!(focused(&rt).as_deref(), Some(BUTTON));
    press(&mut rt, Key::Tab);
    assert_ne!(focused(&rt).as_deref(), Some(BUTTON));
    assert!(!is_open(&rt));
}

/// Catches Escape that leaves the card open while the focus is still on the button.
#[test]
fn escape_on_the_button_closes_the_card() {
    let (mut rt, _rx) = mount("task-merge-refused");
    focus(&mut rt, BUTTON);
    assert!(is_open(&rt));
    press(&mut rt, Key::Escape);
    assert!(!is_open(&rt));
    assert_eq!(focused(&rt).as_deref(), Some(BUTTON));
}
