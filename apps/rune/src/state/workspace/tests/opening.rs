//! What opens a page, and what the page before leaves for the next one.

use rune::PhysicalKeyCode;
use usine_rune_core::api::types::{Can, ConfigurationRevisionPage, RunAgainResult};

use super::off::open_off;
use super::scrolling::texts;
use super::*;
use crate::ui::on_frame_drawn;

type Texts = Vec<(String, [f32; 2])>;

const TOAST: &str = "Opened a new run";
/// A double-click time that ends after the page stops moving, in seconds. No frame that something
/// else asked for ends it then.
const IDLE_BEFORE_END: f64 = 3.0;
/// A point of the task page without a control.
const EMPTY: (f32, f32) = (1350.0, 700.0);
const SERVER: &str = "http://127.0.0.1:4680";

fn claimed(run_id: &str) -> BackendEvent {
    BackendEvent::RunAgainFinished {
        item_key: None,
        run_id: run_id.to_owned(),
        project: Some("core".to_owned()),
        result: Ok(RunAgainResult::Claimed {
            run_id: "run-new".to_owned(),
            event_id: "event-new".to_owned(),
        }),
        open_on_claim: true,
    }
}

fn can_run_again(state: &mut AppState) {
    let run = state.active_run.as_mut().expect("a run");
    let run = &mut run.detail.as_mut().expect("a loaded run").run;
    run.state = "Succeeded".into();
    run.can.run_again = Can::allowed();
}

fn shown_run(rt: &Runtime<AppState>) -> Option<&str> {
    match &rt.state.route {
        Route::RunDetail { run_id, .. } => Some(run_id),
        _ => None,
    }
}

/// Presses `point` twice, `after` seconds apart. A hand moves a little in between.
fn press_twice(rt: &mut Runtime<AppState>, (x, y): (f32, f32), after: f64) {
    press_at(rt, (x, y));
    rt.frame(after);
    press_at(rt, (x + 1.0, y));
}

/// Lets `seconds` pass without input: the window draws only when something asked for a frame.
fn idle(rt: &mut Runtime<AppState>, seconds: f64) {
    let mut left = seconds;
    let mut moving = false;
    loop {
        let wake = rt.next_wake().map_or(f64::INFINITY, |w| w.as_secs_f64());
        let wait = if moving { FRAME } else { wake.max(FRAME) };
        if wait > left {
            return;
        }
        moving = rt.frame(wait);
        left -= wait;
    }
}

fn press_at(rt: &mut Runtime<AppState>, (x, y): (f32, f32)) {
    rt.pointer_move(x, y);
    rt.button_down(x, y, PointerButton::Primary);
    rt.button_up(x, y, PointerButton::Primary);
    settle(rt);
}

/// Catches a new run that takes the place of another run, opened before the server answered.
#[test]
fn a_late_new_run_leaves_the_run_on_screen() {
    let (mut rt, mut rx) = open("run", 860.0, can_run_again);
    click(&mut rt, "run-page-actions-more");
    click(&mut rt, "run-page-more-run-again");
    let asked = |cmd: &AppCommand| {
        matches!(cmd, AppCommand::RunAgainUnchanged { run_id, .. } if run_id == "run-142")
            || matches!(cmd, AppCommand::RunAction { run_id, .. } if run_id == "run-142")
    };
    assert!(sent(&mut rx).iter().any(asked));
    run(&mut rt, "run.open:core/run-31");
    apply(&mut rt, claimed("run-142"));

    assert_eq!(shown_run(&rt), Some("run-31"));
    assert_eq!(rt.state.workspace.len(), 1);
    assert!(on_screen(&rt, TOAST));
}

/// Catches a new run that stays closed though the page of the first one is still on screen.
#[test]
fn a_new_run_replaces_the_run_it_repeats() {
    let (mut rt, _rx) = open("run", 860.0, can_run_again);
    click(&mut rt, "run-page-actions-more");
    click(&mut rt, "run-page-more-run-again");
    apply(&mut rt, claimed("run-142"));

    assert_eq!(shown_run(&rt), Some("run-new"));
    assert_eq!(rt.state.workspace.len(), 1);
}

fn title_of_running_task(rt: &Runtime<AppState>) -> (f32, f32) {
    let running = rt.elements().into_iter();
    let title = running
        .filter(|e| e.path.contains("/running-run-142/"))
        .find(|e| e.role == "button")
        .expect("the title of the task");
    let [x, y, w, h] = title.rect;
    (x + w / 2.0, y + h / 2.0)
}

/// Sets the double-click time of the system, and draws a frame as the window of the app does.
fn set_double_click_time(rt: &mut Runtime<AppState>, seconds: f64) {
    rt.double_click_interval = seconds;
    rt.frame(FRAME);
    on_frame_drawn(rt);
}

/// Shows Overview with the title of a running task over the place where the page of the task has the
/// loop of its run. Returns that place.
fn title_over_the_loop_of_the_run(tabs: bool) -> (Window, (f32, f32)) {
    let (mut rt, rx) = open_off("overview", 860.0, |state| {
        if tabs {
            state.show_tabs();
        }
        // The data of the page that the first press opens.
        scene("task", state);
        state.route = Route::Overview;
        // No clock on the page draws a frame while the window is idle.
        state.deterministic_now_ms = Some(chrono::Utc::now().timestamp_millis());
    });
    let title = title_of_running_task(&rt);
    press_at(&mut rt, title);
    let under = rt
        .find("task-step-loop-run-142")
        .expect("the loop of the run");
    click(&mut rt, "nav-overview");
    rt.frame(1.0);
    wheel_over(&mut rt, "overview-scroll", title.1 - under.1);
    let title = title_of_running_task(&rt);
    assert!((title.1 - under.1).abs() < 8.0, "{title:?} over {under:?}");
    ((rt, rx), (under.0, title.1))
}

/// Presses the left Ctrl key or lets it go, as the window reports it on Linux.
fn control(rt: &mut Runtime<AppState>, pressed: bool) {
    let held = Mods {
        cmd: pressed,
        ctrl: pressed,
        ..Mods::default()
    };
    rt.physical_input(PhysicalInput::Modifiers(held));
    rt.physical_input(PhysicalInput::Key {
        key: PhysicalKeyCode::ControlLeft,
        mods: held,
        pressed,
        repeat: false,
        text: None,
        consumed_mods: Mods::default(),
    });
    // The window handles a key when it arrives, in a frame that takes no time.
    rt.frame(0.0);
}

/// Catches a second press that acts on the page that the first one opened, a press that does
/// nothing long after the first one, and a time that isn't the one of the system.
#[test]
fn a_double_click_on_a_task_title_opens_the_task_alone() {
    // The double-click time of the system, the time between the presses, and whether the second
    // one opens the run.
    let cases = [
        (0.5, 0.1, false),
        (0.5, 1.0, true),
        (0.2, 0.3, true),
        (0.9, 0.7, false),
        (IDLE_BEFORE_END, IDLE_BEFORE_END + 0.5, true),
    ];
    for (interval, after, opens_run) in cases {
        let ((mut rt, _rx), (x, y)) = title_over_the_loop_of_the_run(false);
        set_double_click_time(&mut rt, interval);
        press_at(&mut rt, (x, y));
        idle(&mut rt, after);
        press_at(&mut rt, (x + 1.0, y));

        assert!(matches!(rt.state.route, Route::TaskDetail { .. }));
        let case = format!("{after} s of {interval} s");
        assert_eq!(rt.state.run_drawer.is_some(), opens_run, "{case}");
    }
}

/// Catches a reach that isn't 4 points on every side, from a whole point and from between two.
#[test]
fn a_double_click_reaches_four_points_in_each_direction() {
    for whole in [false, true] {
        for (right, down) in [(1.0, 0.0), (-1.0, 0.0), (0.0, 1.0), (0.0, -1.0)] {
            for (apart, opens_run) in [(4.0, false), (4.1, true)] {
                let ((mut rt, _rx), (x, y)) = title_over_the_loop_of_the_run(false);
                let (x, y) = if whole {
                    (x.round(), y.round())
                } else {
                    (x, y)
                };
                press_at(&mut rt, (x, y));
                idle(&mut rt, 0.1);
                press_at(&mut rt, (x + right * apart, y + down * apart));

                assert!(matches!(rt.state.route, Route::TaskDetail { .. }));
                let case = format!("({right}, {down}) * {apart} from ({x}, {y})");
                assert_eq!(rt.state.run_drawer.is_some(), opens_run, "{case}");
            }
        }
    }
}

/// Catches a click with Ctrl that does nothing because Ctrl alone didn't count as a key.
#[test]
fn a_click_with_control_after_a_page_opened_opens_a_tab() {
    let ((mut rt, _rx), (x, y)) = title_over_the_loop_of_the_run(true);
    press_at(&mut rt, (x, y));
    idle(&mut rt, 0.3);
    control(&mut rt, true);
    press_at(&mut rt, (x + 1.0, y));
    control(&mut rt, false);

    assert!(matches!(rt.state.route, Route::TaskDetail { .. }));
    let opened = pages(&rt.state);
    assert_eq!(opened.len(), 2, "{opened:?}");
    assert!(matches!(&opened[1], Route::RunDetail { run_id, .. } if run_id == "run-142"));
}

/// Catches a key that ends the double-click time when it comes up, though it was down before the
/// first press.
#[test]
fn a_released_control_key_leaves_the_second_press_without_effect() {
    let ((mut rt, _rx), (x, y)) = title_over_the_loop_of_the_run(false);
    control(&mut rt, true);
    press_at(&mut rt, (x, y));
    assert!(matches!(rt.state.route, Route::TaskDetail { .. }));
    control(&mut rt, false);
    press_at(&mut rt, (x + 1.0, y));

    assert!(rt.state.run_drawer.is_none());
}

/// Catches a key that leaves the next press at the same point without effect, at once or for good,
/// also when more input follows the key before the window draws again.
#[test]
fn a_press_after_a_key_is_not_the_second_one_of_a_double_click() {
    // The time until the keys, how many come before the next frame, whether a press on nothing
    // follows them, and the time until the press at the same point. The window handles a key when
    // it arrives, in a frame that takes no time, so 0 is a press before the next drawn frame.
    let cases = [
        (0.1, 1, false, 0.0),
        (0.1, 2, false, 0.0),
        (0.1, 1, false, FRAME),
        (2.0, 1, false, 0.04),
        (2.0, 1, false, 3.0),
        (2.0, 2, false, 0.04),
        (2.0, 2, false, 3.0),
        (0.1, 1, true, 3.0),
    ];
    for (before, keys, press_on_nothing, after) in cases {
        let ((mut rt, _rx), (x, y)) = title_over_the_loop_of_the_run(false);
        set_double_click_time(&mut rt, IDLE_BEFORE_END);
        press_at(&mut rt, (x, y));
        idle(&mut rt, before);
        for _ in 0..keys {
            // Nothing on the page of the task takes it.
            rt.key(Key::Escape.into());
        }
        if press_on_nothing {
            press_at(&mut rt, EMPTY);
        }
        rt.frame(after.min(FRAME));
        idle(&mut rt, after - FRAME);
        assert!(rt.state.run_drawer.is_none());
        press_at(&mut rt, (x + 1.0, y));

        let case = format!("{keys} keys, a press on nothing: {press_on_nothing}, {after} s");
        assert!(rt.state.run_drawer.is_some(), "{case}");
    }
}

/// Catches a group of the sidebar that folds on the second press of a double click, or when the
/// operator selects its page again.
#[test]
fn only_the_arrow_of_a_sidebar_group_folds_it() {
    for (row, entity) in [
        ("nav-agents", "nav-agent-coding-agent"),
        ("nav-workers", "nav-worker-local-worker"),
    ] {
        let (mut rt, _rx) = open("sidebar", 1600.0, |_| {});
        let point = rt.find(row).expect("the row");
        press_twice(&mut rt, point, 0.1);
        assert!(rt.find(entity).is_some(), "{row}");
        rt.frame(1.0);
        click(&mut rt, row);
        assert!(rt.find(entity).is_some(), "{row}");

        click(&mut rt, &row.replace("nav-", "nav-fold-"));
        assert!(rt.find(entity).is_none(), "{row}");
    }
}

/// Catches a copied link of a conversation that opens Overview, and an address of the conversation
/// list or of its form that opens a conversation.
#[test]
fn the_copied_link_of_a_conversation_opens_it() {
    let opened_by = |link: &dyn Fn(&AppState) -> String| {
        let (mut rt, _rx) = open("conversations", 1600.0, |state| {
            state.server.url = Some(SERVER.to_owned());
            let link = link(state);
            let thread = state.active_conversation.as_mut().expect("a conversation");
            let mut messages = thread.messages.iter_mut();
            let answer = messages.find(|message| message.role == "supervisor");
            answer.expect("an answer").body = json!(format!("See [this conversation]({link})."));
        });
        let mut elements = rt.elements().into_iter();
        let shown = elements.find(|e| e.text.as_deref() == Some("this conversation"));
        let [x, y, w, h] = shown.expect("the link in the message").rect;
        press_at(&mut rt, (x + w / 2.0, y + h / 2.0));
        let conversation = rt.state.page_conversation().map(str::to_owned);
        (rt.state.route.clone(), conversation)
    };
    let copied = |state: &AppState| state.conversation_link("conv-2").expect("a link");
    let path = |state: &AppState| copied(state).replace(SERVER, "");
    let opened = (Route::Conversations, Some("conv-2".to_owned()));
    assert_eq!(opened_by(&copied), opened);
    assert_eq!(opened_by(&path), opened);
    for id in ["", "inbox", "new"] {
        let (route, _) = opened_by(&|_| format!("{SERVER}/?conversation={id}"));
        assert_eq!(route, Route::Overview, "{id:?}");
    }
}

/// Opens the scene `name` in a low window, scrolls `area`, and tells what it shows before and after.
fn scrolled(name: &str, area: &str, tabs: bool) -> (Window, [Texts; 2]) {
    let (mut rt, rx) = open_off(name, 420.0, |state| {
        if tabs {
            state.show_tabs();
        }
    });
    let start = texts(&rt, area);
    wheel_over(&mut rt, area, 40.0);
    let left = texts(&rt, area);
    assert_ne!(left, start, "{area} scrolls");
    ((rt, rx), [start, left])
}

/// Catches a list that opens at its top after another page took its place.
#[test]
fn a_list_comes_back_at_its_position_in_the_same_session() {
    // A scene, its area, what opens another page, and the command that opens the list.
    let cases = [
        (
            "board",
            "lane-scroll-ready",
            "board-card-acme/core#151",
            "nav.board:core",
        ),
        (
            "overview",
            "overview-scroll",
            "nav-board-core",
            "nav.overview",
        ),
        ("tasks", "tasks-scroll", "nav-overview", "nav.tasks:core"),
        ("agents", "agents-list-scroll", "nav-overview", "nav.agents"),
    ];
    for tabs in [true, false] {
        for (scene, area, other, page) in cases {
            let ((mut rt, _rx), [_, left]) = scrolled(scene, area, tabs);
            let list = rt.state.route.clone();
            click(&mut rt, other);
            assert_ne!(rt.state.route, list, "{scene}");
            run(&mut rt, page);

            assert_eq!(rt.state.route, list, "{scene}");
            assert_eq!(rt.state.workspace.len(), 1, "{scene}");
            assert_eq!(texts(&rt, area), left, "{scene}, {tabs}");
        }
    }
}

/// Catches a list that opens at its top after its tab closed.
#[test]
fn a_list_comes_back_at_its_position_in_a_new_tab() {
    const CARD: &str = "board-card-acme/core#151";
    let ((mut rt, _rx), _) = scrolled("board", "lane-scroll-ready", true);
    let left = top(&rt, CARD);
    primary_click(&mut rt, "nav-overview");
    press(&mut rt, shortcut('w'));
    assert_eq!(pages(&rt.state), [Route::Overview]);

    primary_click(&mut rt, "nav-board-core");
    press(&mut rt, shortcut('2'));
    assert_eq!(rt.state.route, board());
    assert!((top(&rt, CARD) - left).abs() < 1.0);
}

/// Catches the page of one item that opens where the operator left it, and not at its top.
#[test]
fn the_page_of_an_item_opens_at_its_top() {
    const DOCUMENT: &str = "document-scroll-worker-eu-hetzner-1";
    let ((mut rt, _rx), [start, _]) = scrolled("worker-detail", DOCUMENT, false);
    let worker = rt.state.route.clone();
    click(&mut rt, "nav-overview");
    run(&mut rt, "worker.open:eu-hetzner-1");
    assert_eq!(rt.state.route, worker);
    assert_eq!(texts(&rt, DOCUMENT), start);
}

/// Catches a history that keeps its position when it lists other changes, or that loses it when it
/// lists the same ones.
#[test]
fn a_history_opens_at_its_top_when_its_filter_changes() {
    const HISTORY: &str = "history-scroll-instance";
    for (page, same) in [
        ("nav.history", true),
        ("history.open:agent/coding-agent", false),
    ] {
        let ((mut rt, _rx), [start, left]) = scrolled("history", HISTORY, false);
        let revisions = rt.state.history_ui.revisions.clone();
        click(&mut rt, "nav-overview");
        run(&mut rt, page);
        let kind = rt.state.history_ui.kind_filter.clone();
        apply(
            &mut rt,
            BackendEvent::ConfigurationRevisionsLoaded {
                project: None,
                kind,
                identifier: None,
                before: None,
                result: Ok(ConfigurationRevisionPage {
                    revisions,
                    next_before: None,
                }),
            },
        );
        let expected = if same { &left } else { &start };
        assert_eq!(texts(&rt, HISTORY).first(), expected.first(), "{page}");
    }
}
