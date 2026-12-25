//! Opening usine at login. The system holds this setting, and the user can change it there, so the
//! app only asks the system and never saves an answer.

use rune::AppHandle;
use rune::login_item::{self, LoginItemError, LoginItemOptions, LoginItemStatus};
use tracing::{info, warn};

use super::AppState;

#[derive(Default)]
pub(super) struct LoginItem {
    /// What the system answered last.
    status: Option<LoginItemStatus>,
    /// What the operator chose while the system doesn't have it yet.
    wanted: Option<bool>,
    /// A change is on its way to the system. A second one waits for its answer.
    changing: bool,
    /// Grows with each change that the system gets. The answer to a read from before one is old,
    /// and no read starts until the change has its own answer.
    changes: u64,
    /// Asks the system. Without it, in tests, scenes, and headless runs, no question has an answer.
    ask: Option<Box<dyn Fn(Question)>>,
}

/// What the app asks the system, which can take a while to answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Question {
    /// Whether usine opens at login. [`AppState::on_login_status`] takes the answer, with the
    /// number of `changes` at the time of the question.
    Status { changes: u64 },
    /// To open usine at login, or no longer. [`AppState::on_login_change`] takes the answer.
    Change { on: bool },
}

fn ask_system(app: &AppHandle<AppState>, question: Question) {
    let answer = app.clone();
    let spawned = rune::task::spawn("usine-login-item", move || match question {
        Question::Status { changes } => {
            let status = login_item::status_with(&options());
            answer.update(move |state, _| state.on_login_status(changes, status));
        }
        Question::Change { on } => {
            let result = login_item::set_enabled_with(on, &options());
            answer.update(move |state, _| state.on_login_change(on, result));
        }
    });
    if let Err(err) = spawned {
        warn!(error = %err, ?question, "Could not ask the system about opening at login");
        if let Question::Change { on } = question {
            let error = LoginItemError::Failed(err.to_string());
            app.update(move |state, _| state.on_login_change(on, Err(error)));
        }
    }
}

fn options() -> LoginItemOptions {
    LoginItemOptions::new()
        .app_id("dev.usine.desktop")
        .display_name("usine")
}

impl AppState {
    /// Whether this copy of the app can open at login. One outside an app bundle on macOS, or in a
    /// Flatpak sandbox, can't.
    pub(crate) fn can_open_at_login(&self) -> bool {
        use LoginItemStatus::{Disabled, Enabled, RequiresApproval};
        matches!(
            self.login_item.status,
            Some(Enabled | Disabled | RequiresApproval)
        )
    }

    pub(crate) fn opens_at_login(&self) -> bool {
        use LoginItemStatus::{Enabled, RequiresApproval};
        let answered = matches!(self.login_item.status, Some(Enabled | RequiresApproval));
        self.login_item.wanted.unwrap_or(answered)
    }

    /// Whether the user turned the app off in the settings of the system.
    pub(crate) fn login_off_in_system(&self) -> bool {
        self.opens_at_login() && self.login_item.status == Some(LoginItemStatus::RequiresApproval)
    }

    pub(crate) fn ask_system_about_login(&mut self, app: AppHandle<AppState>) {
        self.login_item.ask = Some(Box::new(move |question| ask_system(&app, question)));
    }

    /// Asks the system again, because the user can change the setting there.
    pub(crate) fn read_login_item(&mut self) {
        if self.login_item.changing {
            info!("Didn't read whether usine opens at login: the answer to a change tells it");
            return;
        }
        if let Some(ask) = &self.login_item.ask {
            ask(Question::Status {
                changes: self.login_item.changes,
            });
        }
    }

    fn on_login_status(&mut self, changes: u64, status: LoginItemStatus) {
        if self.login_item.changes != changes {
            info!(?status, "Ignored an old answer about opening at login");
            return;
        }
        info!(?status, "Read whether usine opens at login");
        self.login_item.status = Some(status);
    }

    /// Moves the switch at once. [`Self::on_login_change`] moves it back when the system refuses.
    pub(crate) fn toggle_login_item(&mut self) {
        let on = !self.opens_at_login();
        self.login_item.wanted = Some(on);
        if !self.login_item.changing {
            self.change_login_item(on);
        }
    }

    fn change_login_item(&mut self, on: bool) {
        let Some(ask) = &self.login_item.ask else {
            return;
        };
        self.login_item.changing = true;
        self.login_item.changes += 1;
        ask(Question::Change { on });
    }

    fn on_login_change(&mut self, on: bool, result: Result<LoginItemStatus, LoginItemError>) {
        self.login_item.changing = false;
        match result {
            Ok(status) => {
                info!(on, ?status, "Changed whether usine opens at login");
                self.login_item.status = Some(status);
                match self.login_item.wanted.take() {
                    Some(wanted) if wanted != on => {
                        self.login_item.wanted = Some(wanted);
                        self.change_login_item(wanted);
                    }
                    _ => {}
                }
            }
            Err(err) => {
                warn!(on, error = %err, "The system refused to change opening at login");
                self.login_item.wanted = None;
                self.push_toast(format!("Open at login: {err}"), true);
                self.read_login_item();
            }
        }
    }

    /// Opens the page of System Settings that lists the login items. Only macOS has this link.
    pub(crate) fn open_login_settings(&mut self) {
        let Some(app) = self.app_handle().cloned() else {
            return;
        };
        let spawned = rune::task::spawn("usine-login-item-settings", move || {
            if let Err(err) = login_item::open_settings() {
                warn!(error = %err, "Could not open System Settings");
                app.update(move |state, _| {
                    state.push_toast(format!("Open System Settings: {err}"), true);
                });
            }
        });
        if let Err(err) = spawned {
            warn!(error = %err, "Could not open System Settings");
        }
    }

    /// Stands in for an answer of the system, for the scenes and the tests.
    pub(crate) fn assume_login_item(&mut self, status: LoginItemStatus) {
        self.login_item.status = Some(status);
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::rc::Rc;

    use LoginItemStatus::{Disabled, Enabled, NotFound, RequiresApproval, Unsupported};
    use rune::Tx;

    use super::*;
    use crate::commands::ids;
    use crate::ui::app_settings;

    type Questions = Rc<RefCell<Vec<Question>>>;

    /// An app whose questions to the system wait for the test to answer them.
    fn waiting() -> (AppState, Questions) {
        let mut state = AppState::new("/tmp/usine-login-item-test".into(), None);
        let questions = Questions::default();
        let asked = questions.clone();
        let ask = move |question| asked.borrow_mut().push(question);
        state.login_item.ask = Some(Box::new(ask));
        state.assume_login_item(Disabled);
        (state, questions)
    }

    fn toggle(state: &mut AppState) -> bool {
        state.run_command(ids::LOGIN_ITEM_TOGGLE, &mut Tx::at(1.0))
    }

    /// The number of changes in the one question that waits, which asks for the status.
    fn status_question(questions: &Questions) -> u64 {
        match questions.take()[..] {
            [Question::Status { changes }] => changes,
            ref other => panic!("expected one question for the status: {other:?}"),
        }
    }

    /// Catches a switch that says on while the system says off, and a refusal that nobody sees.
    #[test]
    fn the_switch_moves_at_once_and_back_when_the_system_refuses() {
        let (mut state, questions) = waiting();
        toggle(&mut state);
        assert!(state.opens_at_login());
        assert_eq!(questions.take(), [Question::Change { on: true }]);
        let refused = LoginItemError::Denied("a policy forbids it".to_owned());
        state.on_login_change(true, Err(refused));
        assert!(!state.opens_at_login());
        assert!(state.has_error_toast("a policy forbids it"));
        let changes = status_question(&questions);
        state.on_login_status(changes, RequiresApproval);
        assert!(state.opens_at_login() && state.login_off_in_system());

        for outside in [NotFound, Unsupported] {
            state.assume_login_item(outside);
            assert!(!toggle(&mut state));
        }
    }

    /// Catches a switch that a read from before or during a change moves back, and one that misses
    /// what the user changed in the settings of the system.
    #[test]
    fn only_a_read_from_after_the_last_change_moves_the_switch() {
        let (mut state, questions) = waiting();
        app_settings::open(&mut state);
        let before = status_question(&questions);
        toggle(&mut state);
        assert_eq!(questions.take(), [Question::Change { on: true }]);
        app_settings::open(&mut state);
        assert_eq!(questions.take(), []);
        state.on_login_status(before, Disabled);
        state.on_login_change(true, Ok(Enabled));
        assert!(state.opens_at_login());
        state.on_login_status(before, Disabled);
        assert!(state.opens_at_login());

        app_settings::open(&mut state);
        let after = status_question(&questions);
        state.on_login_status(after, Disabled);
        assert!(!state.opens_at_login());
    }

    /// Catches a second press during a change that is lost, or sent before the first has its answer.
    #[test]
    fn a_second_press_waits_for_the_answer_to_the_first() {
        let (mut state, questions) = waiting();
        toggle(&mut state);
        toggle(&mut state);
        assert!(!state.opens_at_login());
        assert_eq!(questions.take(), [Question::Change { on: true }]);
        state.on_login_change(true, Ok(Enabled));
        assert!(!state.opens_at_login());
        assert_eq!(questions.take(), [Question::Change { on: false }]);
        state.on_login_change(false, Ok(Disabled));
        assert!(!state.opens_at_login());
        assert_eq!(questions.take(), []);
    }
}
