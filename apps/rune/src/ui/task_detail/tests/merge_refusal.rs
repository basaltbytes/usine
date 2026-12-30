//! The card of a greyed **Merge** button, through the mounted window.

use rune::{Key, KeyEvent};

use super::history::reconnect;
use super::merge::{HEAD, add_second_pull, card, failed, loaded, refresh, refused, to_operator};
use super::*;
use crate::state::Route;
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

/// The answer to an automatic check of #`pull`.
fn answer(pull: u64, merge: Can) -> BackendEvent {
    loaded(pull, Some(HEAD), Some("squash"), merge)
}

fn pending_checks(reason: &str) -> Can {
    refused("merge.checks_pending", reason)
}

/// Whether **Check again** is unavailable and has the running mark. Fails when it has only one.
fn shows_progress(rt: &Runtime<AppState>) -> bool {
    let shown = rt.elements().into_iter().filter(|el| !el.exiting);
    let mut inside = shown.filter(|el| el.path.split('/').any(|part| part == RECHECK));
    let marked = inside.any(|el| el.key.is_some_and(|key| key.starts_with("usine-tile-")));
    assert_eq!(is_unavailable(&accessibility_node(rt, RECHECK)), marked);
    marked
}

/// The pull requests that the page asked the server to check since the last call.
fn checks(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Vec<u64> {
    let sent = drain_commands(rx).into_iter();
    sent.filter_map(|command| match command {
        AppCommand::CheckMerge { pull_number, .. } => Some(pull_number),
        _ => None,
    })
    .collect()
}

/// The request of the one check that the page asked for since the last call, which is of #188.
fn asked(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> u64 {
    match drain_commands(rx).as_slice() {
        [
            AppCommand::CheckMerge {
                pull_number: 188,
                request,
                ..
            },
        ] => *request,
        sent => panic!("expected one check of #188, got: {sent:?}"),
    }
}

/// Reads the task page again, once without #188 and once with it.
fn close_and_reopen_the_pull(rt: &mut Runtime<AppState>, between: impl Fn(&mut Runtime<AppState>)) {
    let page = rt.state.active_task.as_ref().expect("page");
    let task = page.task.clone().expect("task");
    let mut without = task.clone();
    without.items.retain(|item| item.number != 188);
    for task in [without, task] {
        let event = BackendEvent::TaskLoaded {
            key: page_key(142),
            task,
            item: None,
            merge: None,
            etag: None,
        };
        apply_event(rt, event);
        between(rt);
    }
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
/// place than the page of the run, or that names the run by another label than its loop, or its short
/// ID when the task page doesn't list it.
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

    for (listed, label) in [(true, "core/implement"), (false, "5e0f71c2")] {
        let (mut rt, _rx) = mount_scene("task-merge-refused-run", SIZE, |state| {
            state.hover_cards.close();
            let page = state.active_task.as_mut();
            let task = page.and_then(|page| page.task.as_mut()).expect("task");
            task.runs.retain(|run| listed || run.id != RUN);
        });
        click_key(&mut rt, BUTTON);
        assert_eq!(card(&rt, 188), [BY_RUN, label, "Check again"]);
    }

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

/// Catches a check that shows no progress or starts twice, an automatic answer that ends the
/// progress of the operator's check, an answer that needs the card to open again, and a card that
/// stays after the merge is available.
#[test]
fn check_again_shows_its_progress_and_the_new_state_in_the_same_card() {
    let pending = "Checks on the head are still running.";
    let error = "HTTP 503: GitHub is unavailable";
    for (answer, words) in [
        (answer(188, pending_checks(pending)), pending),
        (failed(142, 188, error), error),
    ] {
        let (mut rt, mut rx) = mount("task-merge-refused");
        click_key(&mut rt, BUTTON);
        assert!(!shows_progress(&rt));
        drain_commands(&mut rx);
        click_key(&mut rt, RECHECK);
        assert!(shows_progress(&rt));
        let request = asked(&mut rx);

        apply_event(&mut rt, answer.clone());
        assert!(card(&rt, 188).iter().any(|text| text == words));
        assert!(shows_progress(&rt), "{words}");
        apply_event(&mut rt, self::answer(188, Can::allowed()));
        assert!(card(&rt, 188).iter().any(|text| text == words));
        click_key(&mut rt, RECHECK);
        assert!(checks(&mut rx).is_empty(), "{words}");

        apply_event(&mut rt, to_operator(request, answer));
        assert!(card(&rt, 188).iter().any(|text| text == words));
        assert!(!shows_progress(&rt), "{words}");
        click_key(&mut rt, RECHECK);
        let request = asked(&mut rx);

        let allowed = self::answer(188, Can::allowed());
        apply_event(&mut rt, to_operator(request, allowed));
        assert!(!is_open(&rt));
        click_key(&mut rt, BUTTON);
        assert!(rt.find("task-merge-confirm-body").is_some());
    }
}

/// Catches an automatic approval, or a head that the task records, that closes the card and moves the
/// focus while the operator's check runs, so that nobody sees its progress and its refusal.
#[test]
fn the_card_waits_for_the_operators_check_when_the_refusal_ends_before() {
    const NEW_HEAD: &str = "c0ffee1234567890";
    type Step = fn(&mut Runtime<AppState>);
    let approve: Step = |rt| {
        let approval = loaded(188, Some(NEW_HEAD), Some("squash"), Can::allowed());
        apply_event(rt, approval);
    };
    let moves: [(&str, Step, Step); 2] = [
        ("approval", |rt| refresh(rt, NEW_HEAD), approve),
        (
            "recorded head",
            |rt| {
                let page = rt.state.active_task.as_mut().expect("page");
                page.merge_checks.clear();
                let items = &mut page.task.as_mut().expect("task").items;
                let pull = items.iter_mut().find(|item| item.number == 188);
                pull.expect("pull request").pull_request = None;
                rt.invalidate();
                rt.frame(1.0 / 60.0);
            },
            |rt| {
                let page = rt.state.active_task.as_ref().expect("page");
                let mut task = page.task.clone().expect("task");
                let recorded = task.items.iter().find_map(|item| item.pull_request.clone());
                let pull = task.items.iter_mut().find(|item| item.number == 188);
                pull.expect("pull request").pull_request = recorded;
                let read = BackendEvent::TaskLoaded {
                    key: page_key(142),
                    task,
                    item: None,
                    merge: None,
                    etag: None,
                };
                apply_event(rt, read);
            },
        ),
    ];
    let ways: [(&str, Step); 2] = [
        ("press", |rt| {
            click_key(rt, BUTTON);
            click_key(rt, RECHECK);
        }),
        ("keyboard", |rt| {
            focus(rt, BUTTON);
            press(rt, Key::Tab);
            press(rt, Key::Text(" ".to_owned()));
        }),
    ];
    for (what, start, end_refusal) in moves {
        for (way, check_again) in ways {
            let (mut rt, mut rx) = mount("task-merge-refused");
            start(&mut rt);
            drain_commands(&mut rx);
            check_again(&mut rt);
            let request = asked(&mut rx);
            let before = (card(&rt, 188), focused(&rt));

            end_refusal(&mut rt);
            wait(&mut rt, 0.5);
            assert!(is_open(&rt), "{what}, {way}");
            assert!(shows_progress(&rt), "{what}, {way}");
            assert_eq!((card(&rt, 188), focused(&rt)), before, "{what}, {way}");

            let pending = "Checks on the head are still running.";
            let refusal = loaded(188, Some(NEW_HEAD), Some("squash"), pending_checks(pending));
            apply_event(&mut rt, to_operator(request, refusal));
            assert_eq!(card(&rt, 188), [pending, "Check again"], "{what}, {way}");
            assert!(!shows_progress(&rt), "{what}, {way}");
            assert_eq!(focused(&rt), before.1, "{what}, {way}");
        }
    }
}

/// Catches a **Merge** that stays greyed after an automatic approval when the operator's check ends
/// without an answer, and a card that opens by itself on a later refusal.
#[test]
fn an_approval_counts_once_the_operators_check_ends_without_an_answer() {
    type End = fn(&mut Runtime<AppState>, u64);
    let ends: [(&str, End); 2] = [
        ("dropped", |rt, request| {
            let dropped = BackendEvent::MergeCheckDropped {
                task: page_key(142),
                pull_number: 188,
                request,
            };
            apply_event(rt, dropped);
        }),
        ("reconnected", |rt, _| reconnect(rt)),
    ];
    for (what, end) in ends {
        let (mut rt, mut rx) = mount("task-merge-refused");
        click_key(&mut rt, BUTTON);
        click_key(&mut rt, RECHECK);
        let request = asked(&mut rx);
        apply_event(&mut rt, answer(188, Can::allowed()));
        assert!(is_open(&rt), "{what}");

        end(&mut rt, request);
        assert!(!is_open(&rt), "{what}");
        assert!(!is_unavailable(&accessibility_node(&rt, BUTTON)), "{what}");
        apply_event(&mut rt, answer(188, pending_checks("Refused again.")));
        assert!(is_unavailable(&accessibility_node(&rt, BUTTON)), "{what}");
        assert!(!is_open(&rt), "{what}");
    }
}

/// Catches progress that never ends, because the actor drops a check when its page closes or the
/// connection ends, and a late answer to the first check that ends the progress of the second one or
/// closes its card.
#[test]
fn a_check_can_start_again_after_the_page_or_the_server_returns() {
    type Interrupt = fn(&mut Runtime<AppState>);
    let interrupts: [(&str, Interrupt); 2] = [
        ("page", |rt| {
            let task = rt.state.route.clone();
            for page in [Route::Overview, task] {
                open_page(&mut rt.state, page);
                rt.invalidate();
                wait(rt, 0.5);
            }
        }),
        ("server", reconnect),
    ];
    for (what, interrupt) in interrupts {
        let (mut rt, mut rx) = mount("task-merge-refused");
        click_key(&mut rt, BUTTON);
        click_key(&mut rt, RECHECK);
        assert!(shows_progress(&rt), "{what}");
        let first = asked(&mut rx);
        interrupt(&mut rt);
        // The pointer rests elsewhere, so that only the focus keeps the card open.
        rt.pointer_move(400.0, 700.0);
        wait(&mut rt, 1.0);
        focus(&mut rt, BUTTON);
        press(&mut rt, Key::Tab);
        assert!(!shows_progress(&rt), "{what}");
        checks(&mut rx);
        press(&mut rt, Key::Text(" ".to_owned()));
        let second = asked(&mut rx);

        let late = answer(188, Can::allowed());
        apply_event(&mut rt, to_operator(first, late));
        wait(&mut rt, 0.5);
        assert!(is_open(&rt), "{what}");
        assert!(shows_progress(&rt), "{what}");
        assert_eq!(focused(&rt).as_deref(), Some(RECHECK), "{what}");
        press(&mut rt, Key::Text(" ".to_owned()));
        assert!(checks(&mut rx).is_empty(), "{what}");

        let pending = "Checks on the head are still running.";
        let current = answer(188, pending_checks(pending));
        apply_event(&mut rt, to_operator(second, current));
        assert_eq!(card(&rt, 188), [pending, "Check again"], "{what}");
        assert!(!shows_progress(&rt), "{what}");
        assert_eq!(focused(&rt).as_deref(), Some(RECHECK), "{what}");
    }
}

/// Catches **Check again** that stays busy after its pull request closed while the check waited, and
/// opened again.
#[test]
fn a_dropped_check_can_start_again_once_the_pull_request_reopens() {
    let (mut rt, mut rx) = mount("task-merge-refused");
    click_key(&mut rt, BUTTON);
    click_key(&mut rt, RECHECK);
    let request = asked(&mut rx);
    close_and_reopen_the_pull(&mut rt, |rt| {
        let dropped = BackendEvent::MergeCheckDropped {
            task: page_key(142),
            pull_number: 188,
            request,
        };
        apply_event(rt, dropped);
    });
    click_key(&mut rt, BUTTON);
    assert!(!shows_progress(&rt));
    checks(&mut rx);
    click_key(&mut rt, RECHECK);
    asked(&mut rx);
}

/// Catches the round button beside an available **Merge** that starts a second check while the first
/// one runs, or that stays off after the answer.
#[test]
fn the_round_button_asks_once_until_its_check_answers() {
    let (mut rt, mut rx) = mount("task-merge-refused");
    apply_event(&mut rt, answer(188, Can::allowed()));
    drain_commands(&mut rx);
    click_key(&mut rt, RECHECK);
    click_key(&mut rt, RECHECK);
    let request = asked(&mut rx);
    let allowed = answer(188, Can::allowed());
    apply_event(&mut rt, to_operator(request, allowed));
    click_key(&mut rt, RECHECK);
    asked(&mut rx);
}

/// Catches a card that opens by itself on a later refusal, also while another pull request stays
/// refused, or after the pull request left the task and came back.
#[test]
fn a_later_refusal_does_not_open_the_card() {
    type Settle = fn(&mut Runtime<AppState>);
    let ways: [(&str, Settle); 2] = [
        ("allowed", |rt| {
            apply_event(rt, answer(188, Can::allowed()));
            assert!(!is_open(rt));
            apply_event(rt, answer(188, pending_checks("Refused again.")));
        }),
        ("removed", |rt| {
            close_and_reopen_the_pull(rt, |rt| {
                assert!(rt.find("task-merge-btn-189").is_some());
            });
        }),
    ];
    for (way, settle) in ways {
        let (mut rt, _rx) = mount("task-merge-refused");
        add_second_pull(&mut rt, HEAD);
        apply_event(&mut rt, answer(189, pending_checks("Refused.")));
        click_key(&mut rt, BUTTON);
        assert!(is_open(&rt), "{way}");
        // No time passes, because the pointer still rests on the button and opens the card again.
        settle(&mut rt);
        assert!(is_unavailable(&accessibility_node(&rt, BUTTON)), "{way}");
        assert!(!is_open(&rt), "{way}");
    }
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
