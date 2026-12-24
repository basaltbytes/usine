//! Where a navigation goes, and the confirmation that holds it back while edits are unsaved.

use rune::Tx;

use super::{AppState, EditorSlot, PendingConnectionSwitch, Route};
use crate::commands::CommandCall;
use crate::ui::loops::PendingLeave;

/// What the Conversations page opens on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConversationTarget {
    Existing(String),
    /// The composer. `scope` replaces the draft's scope: a project, or `Some(None)` for the
    /// whole instance.
    New {
        scope: Option<Option<String>>,
    },
}

/// What opens when the operator leaves a page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Destination {
    Route(Route),
    Conversation(ConversationTarget),
    ConnectionSwitch(PendingConnectionSwitch),
}

impl AppState {
    /// Opens `destination`, after a confirmation when the page to leave has unsaved edits.
    /// Returns whether it opened.
    pub fn request_destination(&mut self, destination: Destination) -> bool {
        let opens = !self.guard_leave(&destination);
        if opens {
            self.open_destination(destination);
        }
        opens
    }

    /// Opens `destination` without checking for unsaved edits.
    pub fn open_destination(&mut self, destination: Destination) {
        match destination {
            Destination::Route(route) => self.navigate(route),
            Destination::Conversation(target) => self.open_conversation(target),
            Destination::ConnectionSwitch(switch) => self.execute_connection_switch(switch),
        }
    }

    /// Returns whether unsaved edits hold `destination` back. The guard then opens it once the
    /// operator discards the edits.
    pub(super) fn guard_leave(&mut self, destination: &Destination) -> bool {
        let leaves = match destination {
            Destination::Route(route) => self.route != *route,
            Destination::Conversation(_) if self.route == Route::Conversations => return false,
            Destination::Conversation(_) | Destination::ConnectionSwitch(_) => true,
        };
        let loops = matches!(self.route, Route::Loops { .. })
            && leaves
            && self.loops_ui.has_unsaved_changes();
        let edited = EditorSlot::ALL
            .into_iter()
            .find(|slot| self.editor(*slot).has_unsaved_changes());
        if !loops && edited.is_none() {
            return false;
        }
        self.palette_open = false;
        self.close_menus();
        self.notification_tray_open = false;
        self.tray_confirm_cancel = None;
        if loops {
            self.loops_ui.leave_guard = Some(PendingLeave::To(destination.clone()));
        } else if leaves && let Some(slot) = edited {
            self.editor_mut(slot).leave_guard = Some(destination.clone());
        }
        true
    }

    /// Navigates to `route`, after a confirmation when the page to leave has unsaved edits.
    pub fn request_navigate(&mut self, route: Route) {
        self.request_destination(Destination::Route(route));
    }

    /// Like [`Self::request_navigate`], requesting an instant commit (`tx.instant()`) whenever the
    /// active page swaps so outgoing and incoming screens never crossfade over each other.
    pub fn request_navigate_tx(&mut self, route: Route, tx: &mut Tx) {
        let prev = self.route.clone();
        self.request_navigate(route);
        if self.route != prev {
            tx.instant();
        }
    }

    /// Runs the command of a link in a page's content. The next page fades in, where the same
    /// command from the sidebar, the palette, or a key swaps the pages at once. Returns whether
    /// the command was available.
    pub fn follow_link(&mut self, link: impl Into<CommandCall>, tx: &mut Tx) -> bool {
        let ran = self.run_command(link, tx);
        if ran {
            tx.animated();
        }
        ran
    }

    fn open_conversation(&mut self, target: ConversationTarget) {
        self.enter(Route::Conversations);
        match target {
            ConversationTarget::Existing(id) => self.open_conversation_thread(id, false),
            ConversationTarget::New { scope } => {
                self.start_new_conversation_view(false);
                // A message that fails to send comes back as the draft of its own scope.
                if let Some(scope) = scope
                    && self.conversation_ui.creating_pending.is_none()
                {
                    self.conversation_ui.selected_scope = Some(scope);
                }
            }
        }
    }
}
