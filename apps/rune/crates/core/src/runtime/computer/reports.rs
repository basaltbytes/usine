//! Passes on what a check of the agents here found to the instances, which run turns by their own
//! copy of it.

use tracing::{info, warn};

use super::{ComputerEvent, send_event};
use crate::api::client::UsineClient;
use crate::api::types::HarnessReport;
use crate::commands::{CommandFailure, LinkState};
use crate::runtime::actor::RuntimeActor;
use crate::runtime::refresh::{RefreshSlot, RefreshSource, SlotOptions};

/// What the instance of a link knows about the agents here.
pub(super) struct KnownReports {
    /// The last check that the instance was told of, or the last one before the link started.
    last: Option<Vec<HarnessReport>>,
    /// Whether the instance still has to be told.
    due: bool,
    /// The requests that the instance hasn't answered.
    asking: u32,
    /// Whether the instance has a new report that the app hasn't read yet.
    unread: bool,
}

impl KnownReports {
    pub(super) fn new(last: Option<Vec<HarnessReport>>) -> Self {
        Self {
            last,
            due: false,
            asking: 0,
            unread: false,
        }
    }

    /// Has the instance told of the next check, whatever that finds.
    pub(super) fn pass_on_next(&mut self) {
        self.due = true;
    }

    /// Whether the app waits for a newer report of the instance than the one that it shows.
    pub(super) fn is_awaited(&self) -> bool {
        self.asking > 0 || self.unread
    }

    /// Takes the `reports` of a check. The link itself checked the agents when it started, so a
    /// first result is new to the instance only when a check failed before it.
    fn found(&mut self, reports: &[HarnessReport], after_failure: bool) {
        let last = self.last.as_ref();
        self.due |= last.map_or(after_failure, |last| last != reports);
        self.last = Some(reports.to_vec());
    }
}

impl RuntimeActor {
    /// Has every instance told of the next check, also when it finds what the last one did.
    pub(super) fn pass_on_next_check(&mut self) {
        for link in self.computers.links.values_mut() {
            link.known.pass_on_next();
        }
    }

    pub(super) fn on_checked(&mut self, result: Result<Vec<HarnessReport>, CommandFailure>) {
        let computers = &mut self.computers;
        let check = &mut computers.check;
        check.running = false;
        match result {
            Ok(reports) => {
                let after_failure = check.error.take().is_some();
                for link in computers.links.values_mut() {
                    link.known.found(&reports, after_failure);
                }
                check.reports = Some(reports);
                let connections: Vec<_> = computers.links.keys().cloned().collect();
                for connection in connections {
                    self.pass_on_reports(&connection);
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

    /// Asks the instance of `connection` to have its link check the agents again, if the instance
    /// has to be told of a check. A link that isn't connected waits until it is.
    pub(super) fn pass_on_reports(&mut self, connection: &str) {
        if self.computers.check.running {
            info!(connection_id = %connection, "Not asking the instance yet: the check that runs has a newer result");
            return;
        }
        let Some(link) = self.computers.links.get_mut(connection) else {
            return;
        };
        if !link.known.due {
            info!(connection_id = %connection, "Not asking the instance: it knows the result of the last check");
            return;
        }
        if link.state != LinkState::Connected {
            info!(connection_id = %connection, "The instance learns of the agents once this computer connects");
            return;
        }
        link.known.due = false;
        link.known.asking += 1;
        info!(connection_id = %connection, "Having the instance check the agents here again");
        let (target, run) = (link.target.clone(), link.run);
        let (events, connection) = (self.internal_tx.clone(), connection.to_owned());
        tokio::spawn(async move {
            // Without a client version, an instance of any release answers.
            let asked = match UsineClient::new_remote(&target.origin, target.token.expose()) {
                Ok(client) => client.check_computer(&target.id).await,
                Err(error) => Err(error),
            };
            if let Err(error) = &asked {
                warn!(connection_id = %connection, %error, "The instance has an older report of the agents here");
            }
            let asked = ComputerEvent::Asked {
                connection,
                run,
                checked: asked.is_ok(),
            };
            send_event(&events, asked);
        });
    }

    /// Takes the answer of an instance, which has `checked` the agents or not. One that didn't is
    /// asked again after the next completed check, or when the link connects again. The answers to
    /// two requests can arrive in either order, so the app reads the computers again instead of
    /// showing what an answer says.
    pub(super) fn on_asked(&mut self, connection: &str, run: u64, checked: bool) {
        let Some(link) = self.link(connection, run) else {
            info!(connection_id = %connection, run, "Ignoring an answer about a link that was stopped");
            return;
        };
        link.known.asking = link.known.asking.saturating_sub(1);
        if !checked {
            link.known.pass_on_next();
            return;
        }
        info!(connection_id = %connection, "The instance has a new report of the agents here");
        if self.remote_connection().as_deref() != Some(connection) {
            return;
        }
        let options = SlotOptions {
            source: RefreshSource::AfterWrite,
            ..SlotOptions::default()
        };
        self.dispatch_refresh_slot(RefreshSlot::Computers, options);
        // Without a session, the app reads the computers once it has one.
        let reading = self.refreshes.running(&RefreshSlot::Computers);
        if let Some(link) = self.link(connection, run) {
            link.known.unread = reading;
        }
    }

    /// Shows that the app has read the last reports of the instance, unless a later read runs.
    pub(in crate::runtime) fn on_computers_read(&mut self) {
        if self.refreshes.running(&RefreshSlot::Computers) {
            return;
        }
        let mut read = false;
        for link in self.computers.links.values_mut() {
            read |= std::mem::take(&mut link.known.unread);
        }
        if read {
            self.emit_this_computer();
        }
    }
}
