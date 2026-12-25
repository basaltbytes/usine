//! Keeps `usine computer` running for each connection whose member turned it on, checks the agents
//! on this computer, and runs their sign-in.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::api::types::HarnessReport;
use crate::commands::{
    AgentCheck, AppCommand, BackendEvent, ComputerCommand, LinkState, SignInError, ThisComputer,
};
use crate::config::{
    ComputerSettings, DesktopPaths, ServerCompatibility, atomic_write, clean_computer_name,
    default_computer_name, discover_server_entry_for_instance,
};
use crate::runtime::actor::RuntimeActor;
use crate::runtime::connections::ActiveTarget;
use crate::runtime::fetch::InternalEvent;
use crate::server::{CommandEnd, ComputerReport, LinkEndReason, LinkTarget, UsineCli};
use crate::shell_env::load_runtime_env;

/// How long the app waits before it starts `usine computer` again, first and at most.
const RESTART: (Duration, Duration) = (Duration::from_secs(2), Duration::from_secs(60));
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
        error: String,
    },
    Checked(Result<Vec<HarnessReport>, String>),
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
    id: String,
    /// Whether a connection, its token, or its settings changed since the links were last updated.
    stale: AtomicBool,
    links: HashMap<String, Link>,
    /// The links that end, by connection. The next one of a connection waits for it.
    stopping: HashMap<String, JoinHandle<()>>,
    runs: u64,
    check: AgentCheck,
    check_again: bool,
    sign_in: Option<SignIn>,
    sign_in_error: Option<SignInError>,
    #[cfg(test)]
    pub(super) cli: Option<UsineCli>,
}

impl Computers {
    pub(super) fn new(paths: &DesktopPaths) -> Self {
        Self {
            id: computer_id(paths),
            stale: AtomicBool::new(true),
            links: HashMap::new(),
            stopping: HashMap::new(),
            runs: 0,
            check: AgentCheck::default(),
            check_again: false,
            sign_in: None,
            sign_in_error: None,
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

/// Returns the ID that this installation of the app has on every instance, and creates it once. It
/// isn't in `config.json`, which a member can copy to another computer.
fn computer_id(paths: &DesktopPaths) -> String {
    let file = paths.data_dir.join("computer-id");
    if let Ok(text) = std::fs::read_to_string(&file)
        && let Ok(id) = Uuid::parse_str(text.trim())
    {
        return id.to_string();
    }
    let id = Uuid::new_v4().to_string();
    if let Err(error) = atomic_write(&file, id.as_bytes()) {
        warn!(%error, "The ID of this computer can't be saved, so it lasts until the app quits");
    }
    id
}

/// Finds the `usine` CLI that belongs to this app each time that a command starts, since an update
/// can replace it.
struct CliSource {
    server_entry: Option<PathBuf>,
    env_cache: PathBuf,
    log_file: PathBuf,
    client_version: String,
    client_contract: Option<&'static str>,
    supported_api_major: Option<u64>,
    allow_version_mismatch: bool,
    #[cfg(test)]
    cli: Option<UsineCli>,
}

impl CliSource {
    async fn find(&self) -> Result<UsineCli, String> {
        #[cfg(test)]
        if let Some(cli) = &self.cli {
            return Ok(cli.clone());
        }
        let env = load_runtime_env(&self.env_cache).await;
        let compat = ServerCompatibility {
            client_version: &self.client_version,
            client_contract: self.client_contract,
            supported_api_major: self.supported_api_major,
            allow_version_mismatch: self.allow_version_mismatch,
        };
        let entry =
            discover_server_entry_for_instance(self.server_entry.as_deref(), None, &env, compat)
                .map_err(|error| error.to_string())?;
        UsineCli::new(entry, env, self.log_file.clone()).map_err(|error| error.to_string())
    }
}

/// Runs the link of `target` again each time that it ends, until it ended for good or `stop` says so.
async fn keep_link(
    source: CliSource,
    target: LinkTarget,
    name: String,
    mut stop: watch::Receiver<bool>,
    previous: Option<JoinHandle<()>>,
    send: impl Fn(Result<ComputerReport, String>) + Send + Sync,
) {
    if let Some(previous) = previous
        && previous.await.is_err()
    {
        warn!("The earlier link of this computer panicked");
    }
    let (first, most) = RESTART;
    let mut delay = first;
    while !*stop.borrow() {
        let mut ended = false;
        let end = match source.find().await {
            Err(error) => CommandEnd::Failed(error),
            Ok(cli) => {
                let report = |report: ComputerReport| {
                    match report {
                        ComputerReport::Connected { .. } => delay = first,
                        ComputerReport::Ended { .. } => ended = true,
                        _ => {}
                    }
                    send(Ok(report));
                };
                cli.link(&target, &name, &mut stop, report).await
            }
        };
        match end {
            CommandEnd::Failed(error) if !ended => send(Err(error)),
            _ => return,
        }
        tokio::select! {
            () = tokio::time::sleep(delay) => delay = (delay * 2).min(most),
            _ = stop.changed() => {}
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

    /// Starts and stops links so that each connection with the switch on and a sign-in has one.
    pub(super) fn sync_computers(&mut self) {
        if !self.computers.stale.swap(false, Ordering::AcqRel) {
            return;
        }
        let mut wanted = HashMap::new();
        if !self.headless {
            let connections = self.config.values().connections.clone();
            for connection in connections {
                let Some(origin) = connection.origin() else {
                    continue;
                };
                let settings = connection.computer.clone().unwrap_or_default();
                if settings.enabled
                    && let Some(token) = self.computer_token(&connection.id, origin)
                {
                    let target = LinkTarget {
                        origin: origin.to_owned(),
                        token,
                        id: self.computers.id.clone(),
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
            }
        }
        self.emit_this_computer();
    }

    /// Returns the token of connection `id`. A token from the command line stays with its origin.
    fn computer_token(&self, id: &str, origin: &str) -> Option<String> {
        if let ActiveTarget::Remote {
            connection_id: Some(active),
            cli_token: Some(token),
            ..
        } = &self.active_target
            && active == id
        {
            return Some(token.clone());
        }
        self.token_for(id, origin).unwrap_or_else(|error| {
            warn!(connection_id = %id, %error, "This computer can't read its sign-in");
            None
        })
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
                Err(error) => ComputerEvent::Failed {
                    connection,
                    run,
                    error,
                },
            };
            send_event(&events, event);
        };
        let link = keep_link(
            self.cli_source(),
            target.clone(),
            name,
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

    pub(super) fn emit_this_computer(&self) {
        let computers = &self.computers;
        let connection_id = self.remote_connection();
        let link = connection_id
            .as_ref()
            .and_then(|id| computers.links.get(id));
        let config = self.config.values();
        let computer = ThisComputer {
            id: computers.id.clone(),
            default_name: default_computer_name(),
            settings: connection_id
                .as_deref()
                .map(|id| config.computer_settings(id))
                .unwrap_or_default(),
            harnesses: config.harnesses.clone(),
            check: computers.check.clone(),
            signing_in: computers.sign_in.as_ref().map(|run| run.harness.clone()),
            sign_in_error: computers.sign_in_error.clone(),
            link: link.map(|link| link.state.clone()).unwrap_or_default(),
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
            }
            ComputerCommand::SetEnabled(enabled) => {
                self.change_computer(move |settings| {
                    settings.enabled = enabled;
                    settings.answered = true;
                });
                if enabled {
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
                if self.client.is_some() {
                    self.dispatch_mutation(AppCommand::RenameComputer {
                        id: self.computers.id.clone(),
                        name: shown,
                    });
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
                if id == self.computers.id {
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
                error,
            } => {
                warn!(connection_id = %connection, %error, "usine computer ended. Starting it again");
                if let Some(link) = self.link(&connection, run) {
                    link.state = LinkState::Failed(error);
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
                    Err(CommandEnd::Failed(message)) => {
                        warn!(%harness, error = %message, "The sign-in of an agent failed");
                        self.computers.sign_in_error = Some(SignInError { harness, message });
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
            debug!(connection_id = %connection, "Ignoring a report of a link that was stopped");
            return;
        };
        debug!(connection_id = %connection, ?report, "The link of this computer changed");
        match report {
            ComputerReport::Connected { name } => {
                link.state = LinkState::Connected;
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
                link.state = LinkState::Ended { reason, message };
                link.open_turns = 0;
                if reason == LinkEndReason::Removed {
                    // Starting again would add the computer that its member removed.
                    let id = connection.to_owned();
                    self.keep_preference(move |config| {
                        config.change_computer(&id, |settings| settings.enabled = false);
                    });
                    self.computers.stop_link(connection);
                    self.emit_connections_updated();
                }
            }
        }
    }

    fn on_checked(&mut self, result: Result<Vec<HarnessReport>, String>) {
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
                if changed && link.is_some_and(|link| link.state == LinkState::Connected) {
                    self.dispatch_mutation(AppCommand::ReportComputer {
                        id: self.computers.id.clone(),
                    });
                }
            }
            Err(error) => {
                warn!(%error, "The agents on this computer can't be checked");
                check.error = Some(error);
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
