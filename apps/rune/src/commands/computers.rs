//! The commands about where conversations run, and about the agents on this computer.

use rune::Tx;
use usine_rune_core::api::types::{BrainSpec, Effort, HarnessReport, PlaceChoice, default_label};
use usine_rune_core::commands::ComputerCommand;
use usine_rune_core::conversations::computers::{
    Sentence, TurnAction, agent_label, runnable_agents, suggested_models,
};

use super::pages::open_supervisor_settings;
use super::{Command, CommandId, Section, Target, ids};
use crate::state::{
    AGENTS, AgentHelp, AppState, BrainChange, Composer, OpenIn, PlaceId, SupervisorPart,
};
use crate::ui::app_settings;
use crate::ui::app_settings::computer::{agent_command, install_page, is_shown};
use crate::ui::components::open_external_url;

pub(super) fn commands() -> Vec<Command> {
    let mut commands = own_computer();
    commands.extend(agents());
    commands.extend(defaults());
    commands.extend(composer());
    commands.extend(turns());
    commands
}

/// What the palette shows beside the commands of the section in **App settings**.
const THIS_COMPUTER: &str = "This computer";

fn shows_section(state: &AppState) -> bool {
    app_settings::computer::is_available(state) && state.can_use_this_computer()
}

fn own_computer() -> Vec<Command> {
    vec![
        // Like a sign-in, the switch moves at once. Unsaved edits hold only the page back, and
        // without the section, no page opens.
        Command::new(ids::COMPUTER_TOGGLE, "", |s, tx| {
            let enabled = !s.computers.this.settings.enabled;
            s.send_computer(ComputerCommand::SetEnabled(enabled));
            show_section(s, SupervisorPart::Switch, tx);
        })
        .titled(|s| {
            let title = if s.computers.this.settings.enabled {
                "Stop running my conversations on this computer"
            } else {
                "Run my conversations on this computer"
            };
            title.into()
        })
        .available(shows_section),
        // The member who takes the offer goes on with the message below it.
        Command::new(ids::COMPUTER_ACCEPT, "Use this computer", |s, _| {
            s.send_computer(ComputerCommand::SetEnabled(true));
        })
        .subtitle("Run conversations on this computer")
        .available(AppState::offers_this_computer),
        Command::new(ids::COMPUTER_DECLINE, "Not now", |s, _| {
            s.send_computer(ComputerCommand::DeclineOffer);
        })
        .subtitle("Run conversations on this computer")
        .available(AppState::offers_this_computer),
        Command::new(ids::COMPUTER_CHECK, "Check the agents again", |s, _| {
            s.send_computer(ComputerCommand::Check { again: true });
        })
        .subtitle(THIS_COMPUTER)
        .available(|s| shows_section(s) && !s.computers.this.check.running),
        Command::new(ids::COMPUTER_SAVE_NAME, "Save the name", |s, _| {
            s.save_computer_name()
        })
        .subtitle(THIS_COMPUTER)
        .available(|s| shows_section(s) && s.computers.has_new_name()),
        Command::on_target(ids::COMPUTER_REMOVE, |s, id, tx| {
            if s.computers.removing.as_deref() == Some(id) {
                s.computers.removing = None;
                let id = id.to_owned();
                s.send_computer(ComputerCommand::Remove { id });
            } else {
                show_section(s, SupervisorPart::Removal(id.to_owned()), tx);
            }
        })
        .subtitle(Sentence::Computers.text())
        // The section asks the question that a second command confirms.
        .available(is_shown)
        .targets(|s| {
            let computers = s.computers.listed.iter();
            let targets = computers.map(|computer| Target {
                id: computer.id.clone(),
                title: format!("{} {}", Sentence::Remove.text(), computer.name),
            });
            targets.collect()
        }),
        Command::new(ids::COMPUTER_KEEP, "Keep computer", |s, _| {
            s.computers.removing = None;
        })
        .subtitle(Sentence::Computers.text())
        .available(|s| s.computers.removing.is_some()),
    ]
}

/// Opens **App settings** at **Supervisor**, where the state of what the command started shows, with
/// `part` of the section. A page that is open already scrolls only as far as it takes to show `part`.
/// Does nothing when the operator's layout leaves the section out.
fn show_section(state: &mut AppState, part: SupervisorPart, tx: &mut Tx) {
    if !is_shown(state) {
        return;
    }
    if app_settings::is_open(state) {
        let key = app_settings::computer::part_key(&part);
        tx.scroll_into_view_in(app_settings::SCROLL, key);
        state.show_supervisor_part(part);
        if state.workspace.open_in == Some(OpenIn::Normal) {
            state.keep_tab_on_screen();
        }
    } else {
        open_supervisor_settings(state, part, tx);
    }
}

/// A command on one agent of this computer, for the agents whose report `fits`.
fn on_agent(
    id: CommandId,
    title: impl Fn(&str) -> String + 'static,
    fits: impl Fn(&AppState, &HarnessReport) -> bool + 'static,
    run: impl Fn(&mut AppState, &str, &mut Tx) + 'static,
) -> Command {
    Command::on_target(id, move |s, harness, tx| run(s, harness, tx))
        .subtitle(THIS_COMPUTER)
        .available(shows_section)
        .target_form(|target| AGENTS.contains(&target))
        .targets(move |s| {
            let reports = s.computers.this.reports().iter();
            let reports = reports.filter(|report| fits(s, report));
            let targets = reports.map(|report| Target {
                id: report.harness.clone(),
                title: title(agent_label(&report.harness)),
            });
            targets.collect()
        })
}

fn show_help(state: &mut AppState, harness: &str, help: AgentHelp, tx: &mut Tx) {
    show_section(state, SupervisorPart::Help(harness.to_owned(), help), tx);
}

fn needs_sign_in(report: &HarnessReport) -> bool {
    report.found && report.meets_minimum && !report.signed_in
}

fn agents() -> Vec<Command> {
    vec![
        on_agent(
            ids::COMPUTER_INSTALL,
            |agent| format!("Install {agent}"),
            |_, report| !report.found,
            |s, harness, tx| show_help(s, harness, AgentHelp::Install, tx),
        ),
        on_agent(
            ids::COMPUTER_OPEN_INSTALL_PAGE,
            |agent| format!("Open the install page of {agent}"),
            |_, report| !report.found,
            |s, harness, tx| {
                if let Some(page) = install_page(harness) {
                    open_external_url(s, page, tx);
                }
            },
        ),
        on_agent(
            ids::COMPUTER_COPY_COMMAND,
            |agent| format!("Copy the command for {agent}"),
            |_, report| agent_command(report).is_some(),
            |s, harness, tx| {
                if let Some(command) = s.computers.report(harness).and_then(agent_command) {
                    tx.copy(command.to_owned());
                    s.push_toast_tx("Command copied", false, tx);
                }
            },
        ),
        on_agent(
            ids::COMPUTER_SIGN_IN,
            |agent| format!("Sign in to {agent}"),
            |s, report| needs_sign_in(report) && s.computers.this.signing_in.is_none(),
            |s, harness, tx| {
                let harness = harness.to_owned();
                show_section(s, SupervisorPart::Agent(harness.clone()), tx);
                s.send_computer(ComputerCommand::SignIn { harness });
            },
        ),
        on_agent(
            ids::COMPUTER_TERMINAL_SIGN_IN,
            |agent| format!("Sign in to {agent} from a terminal"),
            |_, report| needs_sign_in(report),
            |s, harness, tx| show_help(s, harness, AgentHelp::Terminal, tx),
        ),
        Command::new(
            ids::COMPUTER_CANCEL_SIGN_IN,
            "Cancel the sign-in",
            |s, _| {
                s.send_computer(ComputerCommand::CancelSignIn);
            },
        )
        .subtitle(THIS_COMPUTER)
        .available(|s| shows_section(s) && s.computers.this.signing_in.is_some()),
        Command::on_target(ids::COMPUTER_SAVE_PATH, |s, harness, _| {
            s.save_agent_path(harness)
        })
        .subtitle(THIS_COMPUTER)
        .available(shows_section)
        .target_form(|target| AGENTS.contains(&target))
        .targets(|s| {
            let changed = AGENTS
                .iter()
                .filter(|agent| s.computers.has_new_path(agent));
            let targets = changed.map(|agent| Target {
                id: (*agent).to_owned(),
                title: format!("Save the path of {}", agent_label(agent)),
            });
            targets.collect()
        }),
    ]
}

fn labeled(control: Sentence, value: &str) -> String {
    format!("{}: {value}", control.text())
}

fn agent_targets(agents: &[HarnessReport]) -> Vec<Target> {
    let targets = agents.iter().map(|report| Target {
        id: report.harness.clone(),
        title: labeled(Sentence::Agent, agent_label(&report.harness)),
    });
    targets.collect()
}

/// The models that the app suggests for the agent of `brain`.
fn model_targets(s: &AppState, agents: &[HarnessReport], brain: Option<&BrainSpec>) -> Vec<Target> {
    let models = brain.map(|brain| suggested_models(&s.model_catalog, agents, &brain.harness));
    let targets = models.into_iter().flatten().map(|model| Target {
        title: labeled(Sentence::Model, &model.label),
        id: model.id,
    });
    targets.collect()
}

/// The target of an effort command that leaves the effort to the agent. The instance doesn't get it.
const DEFAULT_EFFORT: &str = "default";
/// Goes before an effort that would read as another target.
const LITERAL_EFFORT: &str = "effort:";

/// Returns the target of an effort command that sets `effort`, or that leaves it to the agent.
pub(crate) fn effort_target(effort: Option<&Effort>) -> String {
    match effort.map(Effort::as_str) {
        None => DEFAULT_EFFORT.to_owned(),
        Some(effort) if effort == DEFAULT_EFFORT || effort.starts_with(LITERAL_EFFORT) => {
            format!("{LITERAL_EFFORT}{effort}")
        }
        Some(effort) => effort.to_owned(),
    }
}

/// The default effort, and the ones that the catalog lists for the model of `brain`.
fn effort_targets(s: &AppState, brain: Option<&BrainSpec>) -> Vec<Target> {
    let Some(brain) = brain else {
        return Vec::new();
    };
    let choices = s.model_catalog.effort_choices(&brain.harness, &brain.model);
    let default = Target {
        id: effort_target(None),
        title: labeled(Sentence::Effort, &default_label(choices)),
    };
    let listed = choices.iter().filter_map(|choice| {
        Some(Target {
            id: effort_target(Some(&Effort::new(&choice.id)?)),
            title: labeled(Sentence::Effort, &choice.label),
        })
    });
    std::iter::once(default).chain(listed).collect()
}

/// Returns the change to the effort `target`, or `None` for one that an instance refuses.
fn effort_change(target: &str) -> Option<BrainChange> {
    if target == DEFAULT_EFFORT {
        return Some(BrainChange::Effort(None));
    }
    let effort = target.strip_prefix(LITERAL_EFFORT).unwrap_or(target);
    Effort::new(effort).map(|effort| BrainChange::Effort(Some(effort)))
}

const NEW_CONVERSATIONS: &str = "New conversations on this computer";

fn defaults() -> Vec<Command> {
    let runnable = |s: &AppState| {
        let agents = runnable_agents(s.computers.own_agents());
        agents.cloned().collect::<Vec<_>>()
    };
    let available = |s: &AppState| shows_section(s) && s.default_brain().is_some();
    vec![
        Command::on_target(ids::COMPUTER_SET_AGENT, |s, agent, _| {
            s.change_defaults(&BrainChange::Agent(agent.to_owned()))
        })
        .subtitle(NEW_CONVERSATIONS)
        .available(available)
        .targets(move |s| agent_targets(&runnable(s))),
        Command::on_target(ids::COMPUTER_SET_MODEL, |s, model, _| {
            s.change_defaults(&BrainChange::Model(model.to_owned()))
        })
        .subtitle(NEW_CONVERSATIONS)
        .available(available)
        .rows(move |s| model_targets(s, &runnable(s), s.default_brain().as_ref())),
        Command::on_target(ids::COMPUTER_SET_EFFORT, |s, effort, _| {
            effort_change(effort).is_some_and(|change| s.change_defaults(&change))
        })
        .subtitle(NEW_CONVERSATIONS)
        .available(available)
        .rows(|s| effort_targets(s, s.default_brain().as_ref())),
    ]
}

/// Returns the composer on screen, if the member can change where its message runs.
fn open_composer(state: &AppState) -> Option<Composer> {
    let composer = state.open_composer();
    composer.filter(|composer| state.can_choose_place(composer))
}

/// Returns where the conversation on screen runs its next message, if the member can change that.
fn chosen_place(state: &AppState) -> Option<PlaceChoice> {
    state.place_for(&open_composer(state)?)
}

const THIS_CONVERSATION: &str = "This conversation";

fn composer() -> Vec<Command> {
    let on_computer = |s: &AppState| chosen_place(s).is_some_and(|place| place.brain().is_some());
    vec![
        Command::on_target(ids::CONVERSATION_RUN_ON, |s, place, _| {
            PlaceId::parse(place).is_some_and(|place| s.run_on(&place))
        })
        .subtitle(THIS_CONVERSATION)
        .section(Section::Page)
        .available(|s| open_composer(s).is_some())
        .targets(|s| {
            let places = open_composer(s).map(|composer| s.places(&composer));
            let places = places.into_iter().flatten();
            let places = places.filter(|place| place.detail.available);
            let targets = places.map(|place| Target {
                title: labeled(Sentence::RunsOn, &place.label),
                id: place.id.to_string(),
            });
            targets.collect()
        }),
        Command::on_target(ids::CONVERSATION_SET_AGENT, |s, agent, _| {
            s.change_brain(&BrainChange::Agent(agent.to_owned()))
        })
        .subtitle(THIS_CONVERSATION)
        .section(Section::Page)
        .available(on_computer)
        .targets(|s| {
            let place = chosen_place(s).unwrap_or_default();
            agent_targets(&s.agents_at(&place))
        }),
        Command::on_target(ids::CONVERSATION_SET_MODEL, |s, model, _| {
            s.change_brain(&BrainChange::Model(model.to_owned()))
        })
        .subtitle(THIS_CONVERSATION)
        .section(Section::Page)
        .available(on_computer)
        .rows(|s| {
            let place = chosen_place(s).unwrap_or_default();
            model_targets(s, &s.agents_at(&place), place.brain())
        }),
        Command::on_target(ids::CONVERSATION_SET_EFFORT, |s, effort, _| {
            effort_change(effort).is_some_and(|change| s.change_brain(&change))
        })
        .subtitle(THIS_CONVERSATION)
        .section(Section::Page)
        .available(on_computer)
        .rows(|s| {
            let place = chosen_place(s).unwrap_or_default();
            effort_targets(s, place.brain())
        }),
    ]
}

/// The commands on a turn that waits or failed. Without a target, they act on the latest one.
fn turns() -> Vec<Command> {
    let on_turn = |id: CommandId, action: TurnAction, subtitle: &'static str| {
        Command::on_target(id, move |s, turn, _| s.act_on_turn(turn, action))
            .default_target(move |s| s.turns_with(action).into_iter().next())
            .titled(move |_| action.label().into())
            .subtitle(subtitle)
            .section(Section::Page)
            .available(AppState::shows_conversations)
    };
    vec![
        on_turn(
            ids::TURN_RUN_ON_INSTANCE,
            TurnAction::RunOnInstance,
            "The last message",
        ),
        on_turn(
            ids::TURN_TRY_AGAIN,
            TurnAction::TryAgain,
            "The last message",
        ),
        on_turn(
            ids::TURN_CANCEL,
            TurnAction::Cancel,
            "The message that waits for a computer",
        ),
    ]
}
