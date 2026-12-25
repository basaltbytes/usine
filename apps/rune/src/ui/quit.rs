//! Asks before the app quits and stops a conversation that runs on this computer.

use rune::{App, CloseResponse, QuitReason, QuitResponse, Tx};

use crate::state::AppState;

/// Registers what the app answers when the system asks it to quit, and when the member closes the
/// window. Closing the last window quits the app without a quit request, and Windows and Linux have
/// no such request at all.
pub fn ask_first(app: App<AppState>) -> App<AppState> {
    app.on_quit_request_with_reason(quit_request)
        .on_close_request(close_request)
}

fn quit_request(state: &mut AppState, reason: QuitReason, _: &mut Tx) -> QuitResponse {
    // The system ends the session whatever the app answers.
    if reason == QuitReason::SessionEnd || state.can_quit() {
        QuitResponse::Quit
    } else {
        QuitResponse::Defer
    }
}

fn close_request(state: &mut AppState, _: &mut Tx) -> CloseResponse {
    if state.can_quit() {
        CloseResponse::Close
    } else {
        CloseResponse::Defer
    }
}

#[cfg(test)]
mod tests {
    use rune::{AppSpec, Env, Runtime, Shell};

    use super::*;
    use crate::ui::scenes::computers::on_remote;

    fn app(open_turns: u64) -> Runtime<AppState> {
        let init = || AppState::new("/tmp/usine-quit-test".into(), None);
        let spec = AppSpec::new("usine", (1360.0, 860.0), init, crate::ui::view);
        let mut rt =
            ask_first(App::new(spec)).headless_runtime((1360.0, 860.0), Env::new(true, 1.0));
        rt.update(|state, _| {
            on_remote(state, true, Vec::new());
            state.computers.this.open_turns = open_turns;
        });
        frame(&mut rt);
        rt
    }

    fn frame(rt: &mut Runtime<AppState>) {
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }

    /// Catches a window that closes over a running conversation, and an app that asks when none
    /// runs or when the system ends the session.
    #[test]
    fn closing_the_window_and_quitting_ask_only_while_a_conversation_runs_here() {
        assert_eq!(app(0).request_close(), CloseResponse::Close);
        assert_eq!(app(0).request_quit(QuitReason::User), QuitResponse::Quit);
        assert_eq!(
            app(1).request_quit(QuitReason::SessionEnd),
            QuitResponse::Quit
        );

        let mut rt = app(1);
        assert_eq!(rt.request_close(), CloseResponse::Defer);
        assert!(!rt.window_closed());
        frame(&mut rt);
        let dialog = rt.accessibility_json().to_string();
        assert!(dialog.contains("A conversation is running on this computer"));
        rt.click("quit-keep-running");
        frame(&mut rt);
        assert!(!rt.state.computers.quit_asked);
        assert_eq!(rt.shell_request, None);

        assert_eq!(rt.request_quit(QuitReason::User), QuitResponse::Defer);
        frame(&mut rt);
        rt.click("quit-confirm");
        assert_eq!(rt.shell_request, Some(Shell::Quit));
    }
}
