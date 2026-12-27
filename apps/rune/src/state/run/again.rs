//! Where a run that **Run again** starts opens. The server can take a while to answer, and the
//! operator can have opened something else since.

use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::state::{AppState, OpenIn, Route, RunState, TabKey};

/// What was on screen when the operator selected **Run again**.
#[derive(Clone, Debug)]
pub struct AskedFrom {
    page: Route,
    /// The run in the drawer.
    drawer: Option<String>,
}

/// The run that `command` runs again.
pub(in crate::state) fn repeated_run(command: &AppCommand) -> Option<&str> {
    match command {
        AppCommand::RunAgainUnchanged { run_id, .. }
        | AppCommand::RunAction {
            run_id,
            action: RunActionKind::RunAgain { .. },
        } => Some(run_id),
        _ => None,
    }
}

impl AppState {
    pub(in crate::state) fn asked_from(&self) -> AskedFrom {
        AskedFrom {
            page: self.route.clone(),
            drawer: self.run_drawer.as_ref().map(|d| d.run_id.clone()),
        }
    }

    /// Whether the page that asked to run `repeated` again is on screen, without the drawer of
    /// another run that the operator opened since.
    fn still_shows(&self, asked: &AskedFrom, repeated: &str) -> bool {
        let drawer = self.run_drawer.as_ref().map(|d| d.run_id.as_str());
        self.route == asked.page
            && (drawer.is_none() || drawer == Some(repeated) || drawer == asked.drawer.as_deref())
    }

    /// Opens the run that **Run again** of `repeated` started, unless the operator left the place
    /// that `asked` for it.
    pub(in crate::state) fn open_claimed_run(
        &mut self,
        asked: Option<&AskedFrom>,
        repeated: &str,
        run_id: String,
        project: Option<String>,
    ) {
        if !asked.is_some_and(|asked| self.still_shows(asked, repeated)) {
            tracing::info!(
                repeated,
                run_id,
                "Left the new run closed: the page that asked for it is gone"
            );
            return;
        }
        let on_its_page =
            self.run_drawer.is_none() && self.route.tab_key() == TabKey::Run(repeated.to_owned());
        if !on_its_page {
            self.open_project_run(run_id, project);
            return;
        }
        // A form that is still there has a prompt that another action left alone.
        let editing = |run: &mut RunState| run.editing.is_some();
        let has_prompt = self.run_for_update(repeated).is_some_and(editing);
        let route = Route::RunDetail { project, run_id };
        if has_prompt {
            self.show_page(route, OpenIn::NewTab);
        } else {
            self.replace_page_in(self.workspace.selected(), route);
        }
    }
}
