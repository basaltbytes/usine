//! Where a navigation goes, and the confirmation that holds it back while edits are unsaved.

use rune::Tx;

use super::{AppState, ConversationPanelView, EditorSlot, PendingConnectionSwitch, Route};
use crate::commands::{CommandCall, CommandScope};
use crate::ui::loops::{self, PendingLeave};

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
    /// The project's Loops page, with the drawer of the loop `name`.
    Loop {
        project: String,
        name: String,
    },
    /// The instance's Access page, with the form for a new binding, for the member with this
    /// GitHub login if there is one.
    NewBinding {
        login: Option<String>,
    },
    Conversation(ConversationTarget),
    ConnectionSwitch(PendingConnectionSwitch),
}

impl Destination {
    /// The Conversations page on a conversation.
    pub fn conversation(id: &str) -> Self {
        Self::Conversation(ConversationTarget::Existing(id.to_owned()))
    }
}

impl From<Route> for Destination {
    fn from(route: Route) -> Self {
        Self::Route(route)
    }
}

/// How commands open pages. A control runs a command instead: see [`AppState::follow_link`].
impl AppState {
    /// Opens `destination`, after a confirmation when the page to leave has unsaved edits. The
    /// pages swap at once.
    pub(crate) fn open_page(
        &mut self,
        _: CommandScope,
        destination: impl Into<Destination>,
        tx: &mut Tx,
    ) {
        let destination = destination.into();
        let on_conversation = matches!(destination, Destination::Conversation(_));
        let before = self.route.clone();
        if self.request_destination(destination) && (on_conversation || self.route != before) {
            tx.instant();
        }
    }

    /// Opens a run in the drawer, or on its page when the page of a run is open.
    pub(crate) fn open_run(
        &mut self,
        _: CommandScope,
        project: Option<String>,
        run: String,
        tx: &mut Tx,
    ) {
        self.swap_pages(tx, |s| s.open_project_run(run, project));
    }

    /// Opens the history of one entity, in `project` or in the whole instance.
    pub(crate) fn open_history(
        &mut self,
        _: CommandScope,
        project: Option<&str>,
        kind: &str,
        identifier: &str,
        tx: &mut Tx,
    ) {
        let route = match project {
            Some(project) => Route::ProjectHistory {
                project: project.to_owned(),
            },
            None => Route::InstanceHistory,
        };
        self.swap_pages(tx, |s| s.open_entity_history(route, kind, identifier));
    }

    /// Opens the supervisor panel on a conversation.
    pub(crate) fn open_supervisor(&mut self, _: CommandScope, conversation: &str) {
        self.open_conversation_panel(ConversationPanelView::Thread(conversation.to_owned()));
    }

    fn swap_pages(&mut self, tx: &mut Tx, open: impl FnOnce(&mut Self)) {
        let before = self.route.clone();
        open(self);
        if self.route != before {
            tx.instant();
        }
    }
}

impl AppState {
    /// Opens the page on screen again, to read what failed to load.
    pub fn reload_page(&mut self) {
        self.navigate(self.route.clone());
    }

    /// Drops the unsaved edits that the open dialog asks about, and opens what it held back.
    pub fn discard_and_leave(&mut self) {
        if let Some(PendingLeave::To(destination)) = self
            .loops_ui
            .leave_guard
            .take_if(|pending| matches!(pending, PendingLeave::To(_)))
        {
            loops::discard_flow_changes(self);
            self.open_destination(destination);
        } else if let Some(slot) = self.held_editor()
            && let Some(destination) = self.editor_mut(slot).leave_guard.take()
        {
            self.editor_mut(slot).dirty = false;
            self.open_destination(destination);
        }
    }

    /// Opens `destination`, after a confirmation when the page to leave has unsaved edits.
    /// Returns whether it opened.
    pub(in crate::state) fn request_destination(&mut self, destination: Destination) -> bool {
        let opens = !self.guard_leave(&destination);
        if opens {
            self.open_destination(destination);
        }
        opens
    }

    /// Opens `destination` without checking for unsaved edits.
    pub(super) fn open_destination(&mut self, destination: Destination) {
        match destination {
            Destination::Route(route) => self.navigate(route),
            Destination::Loop { project, name } => {
                self.navigate(Route::Loops { project });
                loops::show_loop_drawer(self, &name);
            }
            Destination::NewBinding { login } => {
                self.navigate(Route::InstanceAccess);
                self.entity_editor.start_create("binding", None, login);
            }
            Destination::Conversation(target) => self.open_conversation(target),
            Destination::ConnectionSwitch(switch) => self.execute_connection_switch(switch),
        }
    }

    /// Returns whether unsaved edits hold `destination` back. The guard then opens it once the
    /// operator discards the edits.
    pub(super) fn guard_leave(&mut self, destination: &Destination) -> bool {
        let edited = EditorSlot::ALL
            .into_iter()
            .find(|slot| self.leaving_loses_edits(*slot));
        let leaves = match destination {
            Destination::Route(route) => self.route != *route,
            // The editor of a loop's source covers the drawer, and the drawer of another loop
            // replaces the text in this one. The page keeps its other drafts.
            Destination::Loop { project, name } => {
                !matches!(&self.route, Route::Loops { project: open } if open == project)
                    || edited.is_some()
                    || self.loops_ui.is_yaml_dirty()
                        && self.loops_ui.drawer_loop.as_ref() != Some(name)
            }
            Destination::NewBinding { .. } => true,
            Destination::Conversation(_) if self.route == Route::Conversations => return false,
            Destination::Conversation(_) | Destination::ConnectionSwitch(_) => true,
        };
        let loops = matches!(self.route, Route::Loops { .. })
            && leaves
            && self.loops_ui.has_unsaved_changes();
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
    pub(in crate::state) fn request_navigate(&mut self, route: Route) {
        self.request_destination(Destination::Route(route));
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

    /// Like [`Self::follow_link`], for a link that swaps the pages at once.
    pub fn follow_link_at_once(&mut self, link: impl Into<CommandCall>, tx: &mut Tx) -> bool {
        let ran = self.follow_link(link, tx);
        if ran {
            tx.instant();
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
