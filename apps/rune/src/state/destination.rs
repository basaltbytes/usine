//! Where a navigation goes, and the confirmation that holds it back while it would lose edits.

use rune::Tx;

use super::{
    AppState, ConversationPanelView, OpenIn, PendingConnectionSwitch, Route, SupervisorPart, TabId,
    TabKey,
};
use crate::commands::{CommandCall, CommandScope};
use crate::slots::SettingSection;
use crate::ui::app_settings::computer::is_shown;
use crate::ui::loops::{self, LoopsViewMode};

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

/// What opens, or what closes.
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
    /// The changes to one kind of entity, or to one entity, in `project` or in the instance.
    History {
        project: Option<String>,
        kind: Option<String>,
        identifier: String,
    },
    Conversation(ConversationTarget),
    /// **App settings** at **Supervisor**, for a command on this computer.
    Supervisor(SupervisorPart),
    ConnectionSwitch(PendingConnectionSwitch),
    CloseTabs {
        tabs: Vec<TabId>,
        /// The tab to select if the selected one closes, in place of the one used last.
        next: Option<TabId>,
    },
    /// The window without tabs, on the page of one of them.
    TabsOff(SwitchedIn),
}

/// Where the operator turned an experimental feature on or off.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SwitchedIn {
    /// The switch in **Settings**, or its command. `config.json` doesn't have the change yet.
    Settings,
    /// An edit of `config.json`.
    ConfigFile,
}

impl Destination {
    /// The Conversations page on a conversation.
    pub fn conversation(id: &str) -> Self {
        Self::Conversation(ConversationTarget::Existing(id.to_owned()))
    }

    /// The page that opens, if one does.
    pub(super) fn route(&self) -> Option<Route> {
        Some(match self {
            Self::Route(route) => route.clone(),
            Self::Loop { project, .. } => Route::Loops {
                project: project.clone(),
            },
            Self::NewBinding { .. } => Route::InstanceAccess,
            Self::History { project, .. } => match project {
                Some(project) => Route::ProjectHistory {
                    project: project.clone(),
                },
                None => Route::InstanceHistory,
            },
            Self::Conversation(_) => Route::Conversations,
            Self::Supervisor(_) => Route::AppSettings,
            Self::ConnectionSwitch(_) | Self::CloseTabs { .. } | Self::TabsOff(_) => {
                return None;
            }
        })
    }
}

impl From<Route> for Destination {
    fn from(route: Route) -> Self {
        Self::Route(route)
    }
}

/// What waits until the operator discards the unsaved edits that it would lose.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PendingLeave {
    To(Destination),
    /// The source of the loop `name`, in the place of the loops. `view` shows once it closes.
    LoopSource {
        name: String,
        view: LoopsViewMode,
    },
    /// The loops, in the place of the source.
    CloseSource,
    ViewMode(LoopsViewMode),
    /// The drawer of a loop, in the place of the one that is open, or `None` to close it.
    LoopDrawer(Option<String>),
}

/// How commands open pages. A control runs a command instead: see [`AppState::follow_link`].
impl AppState {
    /// Opens `destination` in the tab that shows it already, or else where the command says, which
    /// is the temporary tab by default. Asks first when that would lose unsaved edits. The pages
    /// swap at once.
    pub(crate) fn open_page(
        &mut self,
        _: CommandScope,
        destination: impl Into<Destination>,
        tx: &mut Tx,
    ) {
        let destination = destination.into();
        let open_in = self.workspace.open_in.unwrap_or(OpenIn::Temporary);
        let on_conversation = matches!(destination, Destination::Conversation(_));
        let before = self.page_on_screen();
        let opened = self.request_destination(destination, open_in);
        if opened {
            self.note_opened();
        }
        if opened && (on_conversation || self.page_on_screen() != before) {
            tx.instant();
        }
    }

    /// Opens the page of a run. Without tabs, it opens the run in the drawer instead, unless the page
    /// of a run is on screen.
    pub(crate) fn open_run(
        &mut self,
        scope: CommandScope,
        project: Option<String>,
        run: String,
        tx: &mut Tx,
    ) {
        let here = self.workspace.open_in.is_none();
        let on_run = matches!(self.route, Route::RunDetail { .. });
        if here && !on_run && !self.can_add_tabs() {
            self.open_project_run(run, project);
        } else {
            if here {
                self.close_conversation_panel();
            }
            let page = Route::RunDetail {
                project,
                run_id: run,
            };
            self.open_page(scope, page, tx);
        }
    }

    /// Opens a run in the drawer over the page on screen.
    pub(crate) fn open_run_drawer(
        &mut self,
        _: CommandScope,
        project: Option<String>,
        run: String,
    ) {
        self.open_project_run(run, project);
    }

    /// Opens the supervisor panel on a conversation.
    pub(crate) fn open_supervisor(&mut self, _: CommandScope, conversation: &str) {
        self.open_conversation_panel(ConversationPanelView::Thread(conversation.to_owned()));
    }

    /// The selected tab and its page, to tell whether a command changed either.
    pub(crate) fn page_on_screen(&self) -> (TabId, Route) {
        (self.workspace.selected(), self.route.clone())
    }
}

impl AppState {
    /// Whether the page on screen is the one that `destination` opens.
    pub(crate) fn shows_destination(&self, destination: &Destination) -> bool {
        let Some(route) = destination.route().map(|route| self.page_for(route)) else {
            return false;
        };
        let on_screen = match route {
            // A run has one page, whichever project its command names.
            Route::RunDetail { .. } => route.tab_key() == self.route.tab_key(),
            _ => route == self.route,
        };
        on_screen
            && match destination {
                Destination::Loop { name, .. } => loops::shown_loop(self) == Some(name),
                Destination::NewBinding { login } => {
                    let form = &self.entity_editor;
                    // GitHub ignores the case of a login.
                    let member = |login: &Option<String>| {
                        login.as_ref().map(|login| login.to_ascii_lowercase())
                    };
                    form.creating
                        && form.kind == "binding"
                        && member(&form.create_member_prefill) == member(login)
                }
                Destination::History {
                    project,
                    kind,
                    identifier,
                } => self.lists_history(project.as_deref(), kind.as_deref(), identifier),
                Destination::Conversation(ConversationTarget::Existing(id)) => {
                    self.page_conversation() == Some(id)
                }
                Destination::Conversation(ConversationTarget::New { scope }) => {
                    let shown = || self.default_new_conversation_scope();
                    self.page_conversation().is_none()
                        && scope.as_ref().is_none_or(|scope| *scope == shown())
                }
                _ => true,
            }
    }

    /// Opens the page on screen again, to read what failed to load.
    pub fn reload_page(&mut self) {
        self.navigate(self.route.clone());
    }

    /// Returns whether `destination` has to wait for an answer about unsaved edits. When nothing
    /// holds it back, it opens.
    pub(in crate::state) fn request_destination(
        &mut self,
        destination: Destination,
        open_in: OpenIn,
    ) -> bool {
        if open_in == OpenIn::Behind && destination.route().is_some() && self.can_add_tabs() {
            self.open_behind(destination);
            return false;
        }
        let opens = !self.guard_leave(&destination);
        if opens {
            self.workspace.page_opened |= destination.route().is_some();
            self.open_destination(destination, open_in);
        }
        opens
    }

    /// Opens `destination` without checking for unsaved edits.
    pub(crate) fn open_destination(&mut self, destination: Destination, open_in: OpenIn) {
        match destination {
            Destination::Route(route) => {
                self.show_page(route, open_in);
                if self.route == Route::Conversations {
                    self.resume_conversation();
                }
            }
            Destination::Loop { project, name } => {
                let route = Route::Loops { project };
                self.workspace.forget_list(&route);
                self.show_page(route, open_in);
                // The source of a loop covers the drawer.
                self.loops_ui.source.reset_if_idle();
                loops::show_loop_drawer(self, &name);
            }
            Destination::NewBinding { login } => {
                // The form is at the top of the page.
                self.workspace.forget_list(&Route::InstanceAccess);
                self.show_page(Route::InstanceAccess, open_in);
                self.entity_editor.start_create("binding", None, login);
            }
            Destination::History {
                project,
                kind,
                identifier,
            } => self.show_history(project, kind, identifier, open_in),
            Destination::Conversation(target) => {
                self.show_page(Route::Conversations, open_in);
                self.open_conversation(target);
            }
            Destination::Supervisor(part) => {
                self.show_page(Route::AppSettings, open_in);
                // The section can have gone while the dialog about unsaved edits was open.
                if is_shown(self) {
                    self.workspace.open_at(SettingSection::Supervisor.key());
                    self.show_supervisor_part(part);
                } else {
                    tracing::info!(?part, "App settings opened without Supervisor");
                }
            }
            Destination::ConnectionSwitch(switch) => self.execute_connection_switch(switch),
            Destination::CloseTabs { tabs, next } => self.close_tabs(&tabs, next),
            Destination::TabsOff(place) => self.turn_tabs_off(place),
        }
    }

    /// Whether `destination` would lose the unsaved edits of the page in tab `id`.
    fn loses_edits(&self, id: TabId, destination: &Destination) -> bool {
        let Some(route) = self.tab_route(id).filter(|_| self.tab_unsaved(id)) else {
            return false;
        };
        let key = route.tab_key();
        let aside = self.workspace.is_set_aside(id);
        // Every settings page that is set aside has an editor of its own.
        let editor_kept = aside && key == TabKey::Settings;
        match destination {
            Destination::CloseTabs { tabs, .. } => tabs.contains(&id),
            Destination::TabsOff(_) => !self.stays_without_tabs(id),
            Destination::ConnectionSwitch(_) => true,
            Destination::NewBinding { .. } if key == TabKey::Settings => !editor_kept,
            // The editor of a loop's source covers the drawer, and the drawer of another loop
            // replaces the text in this one. The page keeps its other drafts, except for a loop
            // that has only a source, which takes the place of the whole page.
            Destination::Loop { project, name } if matches!(route, Route::Loops { project: open } if open == project) =>
            {
                let ui = &self.loops_ui;
                let replaces = if ui.is_unloaded(name, self.configuration.as_ref()) {
                    ui.has_unsaved_changes()
                } else {
                    ui.is_yaml_dirty() && ui.drawer_loop.as_ref() != Some(name)
                };
                ui.source.dirty || replaces
            }
            _ => destination.route().is_some_and(|next| {
                let replaces = if next.tab_key() == key {
                    !editor_kept
                } else {
                    // A window without tabs, and the only tab of the setup, show every page that
                    // opens.
                    !aside && !self.can_add_tabs() && !self.stays_set_aside(route)
                };
                replaces && next != *route
            }),
        }
    }

    /// The tabs whose unsaved edits `destination` would lose.
    fn tabs_at_risk(&self, destination: &Destination) -> impl Iterator<Item = TabId> {
        let tabs = self.workspace.with_set_aside().map(|tab| tab.id);
        tabs.filter(|id| self.loses_edits(*id, destination))
    }

    fn tab_at_risk(&self, destination: &Destination) -> Option<TabId> {
        self.tabs_at_risk(destination).next()
    }

    /// Returns whether unsaved edits hold `destination` back. The dialog then opens it once the
    /// operator discards the edits.
    pub(in crate::state) fn guard_leave(&mut self, destination: &Destination) -> bool {
        let Some(tab) = self.tab_at_risk(destination) else {
            return false;
        };
        tracing::info!(?destination, %tab, "Unsaved edits hold the change back");
        self.hold(PendingLeave::To(destination.clone()));
        true
    }

    /// Asks whether to discard the unsaved edits that `pending` would lose.
    pub(crate) fn hold(&mut self, pending: PendingLeave) {
        self.palette_open = false;
        self.close_menus();
        self.notification_tray_open = false;
        self.tray_confirm_cancel = None;
        self.leave_guard = Some(pending);
    }

    /// Closes the dialog and shows the edits that it asked about.
    pub fn keep_editing(&mut self) {
        let Some(pending) = self.leave_guard.take() else {
            return;
        };
        if let PendingLeave::To(Destination::Loop { name, .. })
        | PendingLeave::LoopSource { name, .. } = &pending
        {
            // An earlier link to the loop can still wait for a read, which would ask again.
            self.loops_ui
                .forget_unloaded_loop(name, self.configuration.as_ref());
        }
        let PendingLeave::To(destination) = pending else {
            return;
        };
        if let Destination::TabsOff(place) = destination {
            match place {
                SwitchedIn::Settings => {}
                SwitchedIn::ConfigFile => self.keep_tabs_on(),
            }
        }
        if let Some(tab) = self.tab_at_risk(&destination) {
            self.select_tab(tab);
        }
    }

    /// Drops the unsaved edits that the dialog asks about, and opens what it held back.
    pub fn discard_and_leave(&mut self) {
        match self.leave_guard.take() {
            Some(PendingLeave::To(destination)) => {
                for tab in self.tabs_at_risk(&destination).collect::<Vec<_>>() {
                    self.discard_edits(tab, &destination);
                }
                self.open_destination(destination, OpenIn::Temporary);
            }
            Some(PendingLeave::LoopSource { name, view }) => {
                loops::discard_flow_changes(self);
                loops::open_source(self, &name, view);
            }
            Some(PendingLeave::CloseSource) => self.loops_ui.source.reset(),
            Some(PendingLeave::ViewMode(mode)) => {
                loops::discard_flow_changes(self);
                loops::set_view_mode(self, mode);
            }
            Some(PendingLeave::LoopDrawer(next)) => {
                loops::discard_yaml(self);
                match next {
                    Some(name) => loops::open_loop_drawer(self, &name),
                    None => {
                        loops::close_loop_drawer(self);
                    }
                }
            }
            None => {}
        }
    }

    /// Drops the edits of the page in `tab` that `destination` would lose.
    fn discard_edits(&mut self, tab: TabId, destination: &Destination) {
        if let Some(Route::Loops { project: open }) = self.tab_route(tab) {
            // The drawer of another loop of the project takes only the place of the open one.
            let config = self.configuration.as_ref();
            if matches!(destination, Destination::Loop { project, name }
                if project == open && !self.loops_ui.is_unloaded(name, config))
            {
                loops::discard_yaml(self);
            } else {
                loops::discard_flow_changes(self);
            }
            self.loops_ui.source.reset();
        } else {
            self.editor_mut(self.editor_slot(tab)).discard();
        }
    }

    /// Opens what the dialog holds back once nothing is lost by it, as after a save.
    pub(super) fn release_held(&mut self) {
        let released = match &self.leave_guard {
            Some(PendingLeave::To(destination)) => self.tab_at_risk(destination).is_none(),
            Some(PendingLeave::CloseSource) => !self.loops_ui.source.dirty,
            Some(PendingLeave::LoopDrawer(_)) => !self.loops_ui.is_yaml_dirty(),
            _ => false,
        };
        if released {
            self.discard_and_leave();
        }
    }

    /// Navigates to `route`, after a confirmation when that loses unsaved edits.
    pub(in crate::state) fn request_navigate(&mut self, route: Route) {
        self.request_destination(Destination::Route(route), OpenIn::Temporary);
    }

    /// Runs the command of a link in a page's content. The next page fades in, where the same
    /// command from the sidebar, the palette, or a key swaps the pages at once. The page with the
    /// link keeps its tab. Returns whether the command was available.
    pub fn follow_link(&mut self, link: impl Into<CommandCall>, tx: &mut Tx) -> bool {
        let before = std::mem::replace(&mut self.workspace.from_page, true);
        let ran = self.follow_link_beside(link, tx);
        self.workspace.from_page = before;
        ran
    }

    /// Like [`Self::follow_link`], for a link outside the page, as in the notification tray. The next
    /// page can take the place of the one on screen.
    pub fn follow_link_beside(&mut self, link: impl Into<CommandCall>, tx: &mut Tx) -> bool {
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
