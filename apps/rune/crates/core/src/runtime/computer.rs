//! Keeps `usine computer` running for each connection whose member turned it on, checks the agents
//! on this computer, and runs their sign-in.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};

use crate::api::types::HarnessReport;
use crate::commands::{
    AgentCheck, AppCommand, BackendEvent, CommandFailure, ComputerCommand, LinkState, SignInError,
    ThisComputer,
};
use crate::config::{
    ComputerSettings, DesktopPaths, MovedConnection, clean_computer_name, default_computer_name,
    same_origin,
};
use crate::keychain::SecretStoreError;
use crate::runtime::actor::RuntimeActor;
use crate::runtime::connections::ActiveTarget;
use crate::runtime::fetch::InternalEvent;
#[cfg(test)]
use crate::server::UsineCli;
use crate::server::{CommandEnd, ComputerReport, LinkEndReason, LinkTarget, LinkToken};

mod ids;
mod link;

use ids::{ComputerIds, Unsaved};
pub(crate) use link::Restart;
use link::{CliSource, keep_link};

/// The item of the secret store with the computer IDs that aren't in their file yet.
const UNSAVED_IDS: &str = "computer-ids";

/// How long the app waits for its commands to stop when it quits.
const SHUTDOWN: Duration = Duration::from_secs(8);

/// What a command that the app runs on this computer says. `run` tells it from an earlier one.
#[derive(Debug)]
pub(crate) enum ComputerEvent {
    Report {
        connection: String,
        run: u64,
        report: ComputerReport,
    },
    Failed {
        connection: String,
        run: u64,
        failure: CommandFailure,
    },
    Checked(Result<Vec<HarnessReport>, CommandFailure>),
    SignInEnded {
        harness: String,
        result: Result<(), CommandEnd>,
    },
}

struct Link {
    target: LinkTarget,
    run: u64,
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
    state: LinkState,
    open_turns: u64,
}

struct SignIn {
    harness: String,
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
}

pub(super) struct Computers {
    ids: ComputerIds,
    /// The unsaved IDs that the secret store has, or `None` before the app read them.
    stored_ids: Option<Unsaved>,
    /// Whether a connection, its token, or its settings changed since the links were last updated.
    stale: AtomicBool,
    links: HashMap<String, Link>,
    /// The links that end, by connection. The next one of a connection waits for it.
    stopping: HashMap<String, JoinHandle<()>>,
    /// The connections whose switch the member turned on, until their link connects.
    turned_on: HashSet<String>,
    /// The connections whose instance removed this computer, until the member turns it on again.
    removed: HashSet<String>,
    runs: u64,
    check: AgentCheck,
    check_again: bool,
    sign_in: Option<SignIn>,
    sign_in_error: Option<SignInError>,
    pub(super) restart: Restart,
    #[cfg(test)]
    pub(super) cli: Option<UsineCli>,
}

impl Computers {
    pub(super) fn new(paths: &DesktopPaths) -> Self {
        Self {
            ids: ComputerIds::open(paths),
            stored_ids: None,
            stale: AtomicBool::new(true),
            links: HashMap::new(),
            stopping: HashMap::new(),
            turned_on: HashSet::new(),
            removed: HashSet::new(),
            runs: 0,
            check: AgentCheck::default(),
            check_again: false,
            sign_in: None,
            sign_in_error: None,
            restart: Restart::default(),
            #[cfg(test)]
            cli: None,
        }
    }

    pub(super) fn mark_stale(&self) {
        self.stale.store(true, Ordering::Release);
    }

    /// Stops the link of `connection`, if there is one.
    fn stop_link(&mut self, connection: &str) {
        if let Some(link) = self.links.remove(connection) {
            if link.stop.send(true).is_err() {
                debug!("The link of this computer already ended");
            }
            self.stopping.insert(connection.to_owned(), link.task);
        }
    }
}

impl RuntimeActor {
    fn cli_source(&self) -> CliSource {
        CliSource {
            server_entry: self.options.server_entry.clone(),
            env_cache: self.paths.env_cache_file.clone(),
            log_file: self.paths.log_dir.join("computer.log"),
            client_version: self.client_version.clone(),
            client_contract: self.client_contract,
            supported_api_major: self.supported_api_major,
            allow_version_mismatch: self.options.allow_version_mismatch,
            #[cfg(test)]
            cli: self.computers.cli.clone(),
        }
    }

    /// Returns the ID of the open connection when it is a saved remote one.
    fn remote_connection(&self) -> Option<String> {
        let id = self.active_target.connection_id()?;
        let connection = self.config.values().connection_by_id(id)?;
        connection.is_remote().then(|| id.to_owned())
    }

    /// Returns the ID of this computer on the instance of the open connection, or `None` when the app
    /// can't use the file that has it.
    fn computer_id(&self) -> Option<String> {
        let ids = &self.computers.ids;
        let id = match self.remote_connection() {
            Some(connection) => ids.of(&connection),
            None => ids.first(),
        };
        id.map(ToOwned::to_owned)
    }

    /// Starts and stops links so that each connection with the switch on and a sign-in has one.
    pub(super) fn sync_computers(&mut self) {
        if !self.computers.stale.swap(false, Ordering::AcqRel) {
            return;
        }
        let mut wanted = HashMap::new();
        if !self.headless && self.computers.ids.first().is_some() {
            let connections = self.config.values().connections.clone();
            for connection in connections {
                let Some(origin) = connection.origin() else {
                    continue;
                };
                let settings = connection.computer.clone().unwrap_or_default();
                // Reading a sign-in also reads the IDs that an earlier start couldn't save.
                if settings.enabled
                    && let Some(token) = self.computer_token(&connection.id, origin)
                    && let Some(id) = self.computers.ids.of(&connection.id)
                {
                    let target = LinkTarget {
                        origin: origin.to_owned(),
                        token,
                        id: id.to_owned(),
                        harnesses: self.config.values().harnesses.clone(),
                    };
                    wanted.insert(connection.id.clone(), (target, settings));
                }
            }
        }
        let stale: Vec<String> = self
            .computers
            .links
            .iter()
            .filter(|(id, link)| {
                wanted
                    .get(*id)
                    .is_none_or(|(target, _)| *target != link.target)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in stale {
            info!(connection_id = %id, "Stopping the link of this computer");
            self.computers.stop_link(&id);
        }
        for (id, (target, settings)) in wanted {
            if !self.computers.links.contains_key(&id) {
                self.start_link(id, target, &settings);
                // The place of a new conversation needs the agents that can run here.
                if self.computers.check.reports.is_none() {
                    self.check_agents(false);
                }
            }
        }
        self.emit_this_computer();
    }

    /// Returns the token of connection `id` for the server at `origin`. A token from the command
    /// line stays with the server that the app started with, whatever origin `config.json` gives its
    /// connection later.
    fn computer_token(&mut self, id: &str, origin: &str) -> Option<LinkToken> {
        let saved = self.token_for(id, origin).unwrap_or_else(|error| {
            warn!(connection_id = %id, %error, "This computer can't read its sign-in");
            None
        });
        if let ActiveTarget::Remote {
            connection_id: Some(active),
            origin: server,
            cli_token: Some(token),
            ..
        } = &self.active_target
            && active == id
            && same_origin(server, origin)
        {
            return Some(LinkToken::new(token.clone()));
        }
        saved.map(LinkToken::new)
    }

    fn start_link(&mut self, id: String, target: LinkTarget, settings: &ComputerSettings) {
        info!(connection_id = %id, origin = %target.origin, "Starting the link of this computer");
        self.computers.runs += 1;
        let run = self.computers.runs;
        let (stop, stopped) = watch::channel(false);
        let name = settings.name.clone().unwrap_or_else(default_computer_name);
        let previous = self.computers.stopping.remove(&id);
        let (events, connection) = (self.internal_tx.clone(), id.clone());
        let send = move |result| {
            let connection = connection.clone();
            let event = match result {
                Ok(report) => ComputerEvent::Report {
                    connection,
                    run,
                    report,
                },
                Err(failure) => ComputerEvent::Failed {
                    connection,
                    run,
                    failure,
                },
            };
            send_event(&events, event);
        };
        let link = keep_link(
            self.cli_source(),
            target.clone(),
            name,
            self.computers.restart,
            stopped,
            previous,
            send,
        );
        let link = Link {
            target,
            run,
            stop,
            task: tokio::spawn(link),
            state: LinkState::Starting,
            open_turns: 0,
        };
        self.computers.links.insert(id, link);
    }

    /// Reads or saves the IDs of this computer again when the app couldn't use their file.
    fn retry_ids(&mut self) {
        let ids = &self.computers.ids;
        if ids.first().is_some() && ids.unsaved().is_empty() {
            return;
        }
        self.computers.ids.read();
        self.save_ids();
    }

    fn save_ids(&mut self) {
        self.store_unsaved_ids();
        self.computers.ids.save();
        self.store_unsaved_ids();
        self.computers.mark_stale();
    }

    /// Finishes the changes of computer IDs that an earlier start of the app couldn't save. The app
    /// calls this only when it reads a sign-in, so that others get no question about their keychain.
    pub(super) fn load_unsaved_ids(&mut self) {
        if self.computers.stored_ids.is_some() {
            return;
        }
        let item = match self.with_store(|store| store.get(UNSAVED_IDS)) {
            Ok(item) => item,
            Err(error) => {
                warn!(%error, "Failed to read the unsaved IDs of this computer");
                return;
            }
        };
        let unsaved = item.map(|item| serde_json::from_str::<Unsaved>(&item));
        let unsaved = unsaved.transpose().unwrap_or_else(|error| {
            warn!(%error, "Not using the unsaved IDs of this computer");
            None
        });
        let unsaved = unsaved.unwrap_or_default();
        self.computers.stored_ids = Some(unsaved.clone());
        if !unsaved.is_empty() {
            info!("Saving the computer IDs that an earlier start couldn't save");
            self.computers.ids.take_over(unsaved);
            self.retry_ids();
        }
    }

    /// Keeps the IDs that aren't saved for the next start, and forgets them once they are.
    fn store_unsaved_ids(&mut self) {
        let unsaved = self.computers.ids.unsaved().clone();
        let stored = self.computers.stored_ids.as_ref();
        if stored.map_or(unsaved.is_empty(), |stored| *stored == unsaved) {
            return;
        }
        let result = if unsaved.is_empty() {
            self.with_store(|store| store.delete(UNSAVED_IDS))
        } else {
            serde_json::to_string(&unsaved)
                .map_err(|error| SecretStoreError::Backend(error.to_string()))
                .and_then(|item| self.with_store(|store| store.set(UNSAVED_IDS, &item)))
        };
        match result {
            Ok(()) => self.computers.stored_ids = Some(unsaved),
            Err(error) => {
                warn!(%error, "The next start of the app doesn't know the unsaved IDs of this computer");
            }
        }
    }

    /// Follows connections to the IDs that an edit of `config.json` gave them.
    pub(super) fn follow_computer_ids(&mut self, moved: &[MovedConnection]) {
        self.computers.ids.follow(moved);
        self.store_unsaved_ids();
    }

    /// Uses the ID in the file for `connection`, which the member disconnected or removed, when the
    /// file conflicts with the one that the app couldn't save. The connections that waited for that
    /// get their own IDs.
    pub(super) fn settle_computer_id(&mut self, connection: &str) {
        if self.computers.ids.settle_conflict(connection) {
            self.save_ids();
        }
    }

    /// Starts the link of the open connection again when it ended for good or had no ID, since the
    /// cause can be gone. A removed computer has no link to start.
    pub(super) fn retry_ended_link(&mut self) {
        self.retry_ids();
        let Some(id) = self.remote_connection() else {
            return;
        };
        let link = self.computers.links.get(&id);
        if let Some(LinkState::Ended { reason, .. }) = link.map(|link| &link.state) {
            info!(connection_id = %id, ?reason, "Trying the ended link of this computer again");
            self.computers.stop_link(&id);
            self.computers.mark_stale();
        }
    }

    pub(super) fn emit_this_computer(&self) {
        let computers = &self.computers;
        let connection_id = self.remote_connection();
        let open = connection_id.as_deref();
        let link = if let Some(file) = open.and_then(|id| computers.ids.unusable_file(id)) {
            LinkState::NoId { file }
        } else {
            let link = open.and_then(|id| computers.links.get(id));
            link.map(|link| link.state.clone()).unwrap_or_default()
        };
        let config = self.config.values();
        let computer = ThisComputer {
            id: self.computer_id().unwrap_or_default(),
            default_name: default_computer_name(),
            settings: connection_id
                .as_deref()
                .map(|id| config.computer_settings(id))
                .unwrap_or_default(),
            harnesses: config.harnesses.clone(),
            check: computers.check.clone(),
            signing_in: computers.sign_in.as_ref().map(|run| run.harness.clone()),
            sign_in_error: computers.sign_in_error.clone(),
            link,
            removed: connection_id
                .as_ref()
                .is_some_and(|id| computers.removed.contains(id)),
            open_turns: computers.links.values().map(|link| link.open_turns).sum(),
            connection_id,
        };
        self.sink.emit(BackendEvent::ThisComputerChanged(computer));
    }

    pub(super) fn handle_computer_command(&mut self, command: ComputerCommand) {
        match command {
            ComputerCommand::Check { again } => {
                let checked = self.computers.check.reports.is_some();
                if self.remote_connection().is_some() && (again || !checked) {
                    self.check_agents(again);
                }
                if again {
                    self.retry_ended_link();
                }
            }
            ComputerCommand::SetEnabled(enabled) => {
                if let Some(id) = self.remote_connection() {
                    let computers = &mut self.computers;
                    computers.removed.remove(&id);
                    if enabled {
                        computers.turned_on.insert(id);
                    } else {
                        computers.turned_on.remove(&id);
                    }
                }
                self.change_computer(move |settings| {
                    settings.enabled = enabled;
                    settings.answered = true;
                });
                if enabled {
                    self.retry_ids();
                    self.check_agents(false);
                }
            }
            ComputerCommand::DeclineOffer => self.change_computer(|settings| {
                settings.answered = true;
            }),
            ComputerCommand::SetName(name) => {
                let name = clean_computer_name(&name);
                let shown = name.clone().unwrap_or_else(default_computer_name);
                self.change_computer(move |settings| settings.name.clone_from(&name));
                if self.client.is_some()
                    && let Some(id) = self.computer_id()
                {
                    self.dispatch_mutation(AppCommand::RenameComputer { id, name: shown });
                }
            }
            ComputerCommand::SetDefaults(brain) => self.change_computer(move |settings| {
                settings.agent = Some(brain.harness.clone());
                settings.model = Some(brain.model.clone());
                settings.effort = Some(brain.effort.clone());
            }),
            ComputerCommand::SetPath { harness, path } => {
                let saved = self.save_action("Save the path of an agent", |config| {
                    config.set_harness_path(&harness, path.clone());
                });
                if saved.is_some() {
                    self.computers.mark_stale();
                    self.check_agents(true);
                }
            }
            ComputerCommand::SignIn { harness } => self.start_sign_in(harness),
            ComputerCommand::CancelSignIn => {
                if let Some(sign_in) = &self.computers.sign_in
                    && sign_in.stop.send(true).is_err()
                {
                    debug!("The sign-in of an agent already ended");
                }
            }
            ComputerCommand::Remove { id } => {
                if self.computer_id().as_ref() == Some(&id) {
                    self.change_computer(|settings| settings.enabled = false);
                }
                self.dispatch_mutation(AppCommand::RemoveComputer { id });
            }
        }
        self.emit_this_computer();
    }

    /// Saves `change` to the settings of the open connection.
    fn change_computer(&mut self, change: impl Fn(&mut ComputerSettings)) {
        let Some(id) = self.remote_connection() else {
            debug!("The open connection has no settings for this computer");
            return;
        };
        let saved = self.save_action("Save the settings of this computer", |config| {
            config.change_computer(&id, &change);
        });
        if saved.is_some() {
            self.emit_connections_updated();
        }
    }

    /// Checks the agents here, and once more when the member asks `again` during a check.
    fn check_agents(&mut self, again: bool) {
        if self.headless {
            return;
        }
        if self.computers.check.running {
            self.computers.check_again |= again;
            return;
        }
        self.computers.check.running = true;
        let source = self.cli_source();
        let harnesses = self.config.values().harnesses.clone();
        let events = self.internal_tx.clone();
        tokio::spawn(async move {
            let result = match source.find().await {
                Ok(cli) => cli.check(&harnesses).await,
                Err(error) => Err(error),
            };
            send_event(&events, ComputerEvent::Checked(result));
        });
    }

    fn start_sign_in(&mut self, harness: String) {
        if self.computers.sign_in.is_some() {
            return;
        }
        info!(%harness, "Starting the sign-in of an agent");
        self.computers.sign_in_error = None;
        let source = self.cli_source();
        let harnesses = self.config.values().harnesses.clone();
        let events = self.internal_tx.clone();
        let (stop, stopped) = watch::channel(false);
        let name = harness.clone();
        let task = tokio::spawn(async move {
            let result = match source.find().await {
                Ok(cli) => cli.sign_in(&name, &harnesses, stopped).await,
                Err(error) => Err(CommandEnd::Failed(error)),
            };
            let ended = ComputerEvent::SignInEnded {
                harness: name,
                result,
            };
            send_event(&events, ended);
        });
        self.computers.sign_in = Some(SignIn {
            harness,
            stop,
            task,
        });
    }

    pub(super) fn on_computer_event(&mut self, event: ComputerEvent) {
        match event {
            ComputerEvent::Report {
                connection,
                run,
                report,
            } => self.on_link_report(&connection, run, report),
            ComputerEvent::Failed {
                connection,
                run,
                failure,
            } => {
                warn!(connection_id = %connection, ?failure, "usine computer ended");
                if let Some(link) = self.link(&connection, run) {
                    link.state = LinkState::Failed(failure);
                    link.open_turns = 0;
                }
            }
            ComputerEvent::Checked(result) => self.on_checked(result),
            ComputerEvent::SignInEnded { harness, result } => {
                self.computers.sign_in = None;
                match result {
                    Ok(()) => {
                        info!(%harness, "Signed in to an agent");
                        self.check_agents(true);
                    }
                    Err(CommandEnd::Stopped) => info!(%harness, "Stopped the sign-in of an agent"),
                    Err(CommandEnd::Failed(failure)) => {
                        warn!(%harness, ?failure, "The sign-in of an agent failed");
                        self.computers.sign_in_error = Some(SignInError { harness, failure });
                    }
                }
            }
        }
        self.emit_this_computer();
    }

    fn link(&mut self, connection: &str, run: u64) -> Option<&mut Link> {
        let link = self.computers.links.get_mut(connection);
        link.filter(|link| link.run == run)
    }

    fn on_link_report(&mut self, connection: &str, run: u64, report: ComputerReport) {
        let Some(link) = self.link(connection, run) else {
            info!(connection_id = %connection, run, "Ignoring a report of a link that was stopped");
            return;
        };
        debug!(connection_id = %connection, ?report, "The link of this computer changed");
        match report {
            ComputerReport::Connected { name } => {
                link.state = LinkState::Connected;
                self.computers.turned_on.remove(connection);
                // The instance keeps the name that the member gave there.
                let config = self.config.values();
                let settings = config.computer_settings(connection);
                if settings.name.unwrap_or_else(default_computer_name) != name {
                    let connection = connection.to_owned();
                    self.keep_preference(move |config| {
                        config.change_computer(&connection, |settings| {
                            settings.name = Some(name.clone());
                        });
                    });
                }
            }
            ComputerReport::Disconnected => {
                link.state = LinkState::Disconnected;
                link.open_turns = 0;
            }
            ComputerReport::Turns { open } => link.open_turns = open,
            ComputerReport::Ended { reason, message } => {
                info!(connection_id = %connection, ?reason, "The link of this computer ended for good");
                link.state = LinkState::Ended { reason, message };
                link.open_turns = 0;
                if reason == LinkEndReason::Removed {
                    self.on_removed(connection);
                }
            }
        }
    }

    /// Turns the switch off when the instance of `connection` removed this computer, or adds the
    /// computer under a new ID when the member turned the switch on since. Until then it keeps the
    /// removed ID, which the instance refuses again if the app stops before it saves the switch.
    fn on_removed(&mut self, connection: &str) {
        self.computers.stop_link(connection);
        self.computers.mark_stale();
        if self.computers.turned_on.remove(connection) {
            info!(connection_id = %connection, "Adding this computer to the instance again");
            self.computers.ids.renew(connection);
            self.store_unsaved_ids();
            return;
        }
        info!(connection_id = %connection, "A member removed this computer, so its switch is off");
        self.computers.removed.insert(connection.to_owned());
        let id = connection.to_owned();
        self.keep_preference(move |config| {
            config.change_computer(&id, |settings| settings.enabled = false);
        });
        self.emit_connections_updated();
    }

    fn on_checked(&mut self, result: Result<Vec<HarnessReport>, CommandFailure>) {
        let check = &mut self.computers.check;
        check.running = false;
        match result {
            Ok(reports) => {
                let changed = check.reports.as_ref().is_some_and(|old| *old != reports);
                check.reports = Some(reports);
                check.error = None;
                let id = self.remote_connection();
                let link = id.and_then(|id| self.computers.links.get(&id));
                // The instance runs turns by its own copy of the report.
                if changed
                    && link.is_some_and(|link| link.state == LinkState::Connected)
                    && let Some(id) = self.computer_id()
                {
                    self.dispatch_mutation(AppCommand::ReportComputer { id });
                }
            }
            Err(failure) => {
                warn!(?failure, "The agents on this computer can't be checked");
                check.error = Some(failure);
            }
        }
        if std::mem::take(&mut self.computers.check_again) {
            self.check_agents(false);
        }
    }

    /// Stops every command that the app runs here, and waits for them.
    pub(super) async fn stop_computers(&mut self) {
        let connections: Vec<String> = self.computers.links.keys().cloned().collect();
        for connection in connections {
            self.computers.stop_link(&connection);
        }
        let mut tasks: Vec<_> = self
            .computers
            .stopping
            .drain()
            .map(|(_, task)| task)
            .collect();
        if let Some(sign_in) = self.computers.sign_in.take() {
            if sign_in.stop.send(true).is_err() {
                debug!("The sign-in of an agent already ended");
            }
            tasks.push(sign_in.task);
        }
        let stopped = async {
            for task in tasks {
                if task.await.is_err() {
                    warn!("A command of this computer panicked");
                }
            }
        };
        if tokio::time::timeout(SHUTDOWN, stopped).await.is_err() {
            warn!("usine computer didn't stop in time");
        }
    }
}

fn send_event(events: &mpsc::UnboundedSender<InternalEvent>, event: ComputerEvent) {
    if events.send(InternalEvent::Computer(event)).is_err() {
        debug!("The app quit before a command of this computer ended");
    }
}

#[cfg(test)]
mod tests;
