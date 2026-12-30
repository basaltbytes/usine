//! What **Supervisor** in **App settings** shows for a command on this computer.

use super::ComputersState;
use crate::state::AppState;
use crate::ui::app_settings::computer::is_shown;

/// What a row of an agent shows below itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentHelp {
    Install,
    Terminal,
}

/// What a command on this computer shows in **Supervisor**.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SupervisorPart {
    /// The switch that turns this computer on and off.
    Switch,
    /// The card of an agent.
    Agent(String),
    /// The card of an agent, with instructions, or without them if they show already.
    Help(String, AgentHelp),
    /// The question whether to remove the computer with this ID.
    Removal(String),
}

impl ComputersState {
    /// Drops the instructions that an agent no longer needs, and the question about a computer that
    /// is gone.
    pub(super) fn drop_settled(&mut self) {
        let settled = self.help.as_ref().is_some_and(|(harness, help)| {
            self.report(harness).is_some_and(|report| match help {
                AgentHelp::Install => report.found,
                AgentHelp::Terminal => report.signed_in,
            })
        });
        if settled {
            self.help = None;
        }
        let listed = |id: &String| self.listed.iter().any(|computer| computer.id == *id);
        if self.removing.as_ref().is_some_and(|id| !listed(id)) {
            self.removing = None;
        }
    }
}

impl AppState {
    /// Drops the question whether to remove a computer once the section that asks it is gone, so
    /// that no command confirms a question that nobody can see.
    pub(in crate::state) fn drop_hidden_removal(&mut self) {
        if self.computers.removing.is_some() && !is_shown(self) {
            tracing::info!("Dropped the question about a computer: Supervisor no longer shows");
            self.computers.removing = None;
        }
    }

    /// Shows what `part` asks for beside its row. The page can have waited for an answer about
    /// unsaved edits, so an agent or a computer can have changed since the command.
    pub(crate) fn show_supervisor_part(&mut self, part: SupervisorPart) {
        let computers = &mut self.computers;
        match part {
            SupervisorPart::Switch | SupervisorPart::Agent(_) => {}
            SupervisorPart::Help(harness, help) => {
                let asked = Some((harness, help));
                computers.help = if computers.help == asked { None } else { asked };
            }
            SupervisorPart::Removal(id) => computers.removing = Some(id),
        }
        computers.drop_settled();
    }
}
