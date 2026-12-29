//! The section of **App settings** that sets up this computer for the member's conversations, and lists
//! their other computers.

use rune::{El, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextInput};
use usine_rune_core::api::types::{ComputerView, HarnessReport};
use usine_rune_core::commands::{CommandFailure, LinkState};
use usine_rune_core::conversations::computers::{Sentence, agent_label, connection_line};
use usine_rune_core::server::LinkEndReason;

use crate::commands::{CommandCall, ids};
use crate::state::{AGENTS, AgentHelp, AppState, SupervisorPart};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{Callout, SwitchRow, field_row, nested_standard_card, surface_card};
use crate::ui::conversations::runs_on;
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::shell;

const FIELD_W: f32 = 240.0;

/// The key of the row that turns this computer on and off.
const SWITCH: &str = "computer-switch";

/// The key of what a command on this computer shows.
pub(crate) fn part_key(part: &SupervisorPart) -> String {
    match part {
        SupervisorPart::Switch => SWITCH.to_owned(),
        SupervisorPart::Agent(harness) | SupervisorPart::Help(harness, _) => agent_key(harness),
        SupervisorPart::Removal(id) => row_key(id),
    }
}

/// The key of the card about the agent `harness`.
fn agent_key(harness: &str) -> String {
    format!("computer-agent-{harness}")
}

/// The key of the row of the computer `id`.
fn row_key(id: &str) -> String {
    format!("computer-row-{}", sanitize_key_segment(id))
}

/// Whether the window can show the section: the member is signed in, and conversations show.
pub(crate) fn is_available(state: &AppState) -> bool {
    shell::shows_shell(state)
        && state.can_read_overview()
        && state.server.member_login.is_some()
        && state.shows_conversations()
}

/// Whether **App settings** has the section with this computer in it. The operator's layout can
/// leave the section out.
pub(crate) fn is_shown(state: &AppState) -> bool {
    state.can_use_this_computer() && state.slots.app_settings.shows("supervisor", state)
}

/// Returns the vendor's page about installing `harness`.
pub(crate) fn install_page(harness: &str) -> Option<&'static str> {
    match harness {
        "claude" => Some("https://code.claude.com/docs/en/setup"),
        "codex" => Some("https://developers.openai.com/codex/cli"),
        _ => None,
    }
}

/// Returns the command that installs, updates, or signs in to the agent of `report`, whichever it
/// needs, or `None` when it can run.
pub(crate) fn agent_command(report: &HarnessReport) -> Option<&'static str> {
    let claude = match report.harness.as_str() {
        "claude" => true,
        "codex" => false,
        _ => return None,
    };
    if !report.found {
        return Some(match (claude, cfg!(windows)) {
            (true, true) => "irm https://claude.ai/install.ps1 | iex",
            (true, false) => "curl -fsSL https://claude.ai/install.sh | bash",
            (false, _) => "npm install -g @openai/codex",
        });
    }
    if !report.meets_minimum {
        return Some(if claude {
            "claude update"
        } else {
            "npm install -g @openai/codex@latest"
        });
    }
    let sign_in = if claude {
        "claude auth login"
    } else {
        "codex login"
    };
    (!report.signed_in).then_some(sign_in)
}

pub(super) fn section(state: &AppState) -> El {
    let theme = &state.theme;
    let section = col().w_full().gap(8.0);
    if state.server.remote_origin.is_none() {
        return section.child(note("Conversations already run on this computer.", theme));
    }
    if state.computers.unsupported {
        return section.child(note(INSTANCE_NEEDS_UPDATE, theme));
    }
    if state.computers.this.connection_id.is_none() {
        return section.child(note(
            "Add this instance to your connections to run conversations on this computer.",
            theme,
        ));
    }
    section
        .child(subheading("This computer", None, theme))
        .children(link_problem(state, theme))
        .child(
            SwitchRow::new(
                "Run my conversations on this computer",
                state.computers.this.settings.enabled,
                ids::COMPUTER_TOGGLE,
            )
            .hint("Uses your Claude Code or Codex sign-in, which stays on this computer.")
            .build(theme)
            .key(SWITCH),
        )
        .children(link_state(state, theme))
        .child(name_row(state, theme))
        .child(agents_heading(state, theme))
        .children(check_error(state, theme))
        .children(
            AGENTS
                .iter()
                .map(|harness| agent_card(state, harness, theme)),
        )
        .children(defaults(state, theme))
        .child(subheading(Sentence::Computers.text(), None, theme))
        .children(computers(state, theme))
}

const INSTANCE_NEEDS_UPDATE: &str =
    "This instance needs an update before conversations can run on a computer.";

fn note(words: impl Into<String>, theme: &UsineTheme) -> El {
    text(words.into())
        .font(theme.kit.ty.small)
        .color(theme.colors.text_muted)
        .wrap_anywhere()
        .w_full()
}

fn subheading(title: &str, trailing: Option<El>, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .pt(8.0)
        .gap(12.0)
        .center_y()
        .justify_between()
        .child(
            text(title.to_owned())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text),
        )
        .children(trailing)
}

/// A button that runs a command. `name` tells it from the same button of another row.
fn button(
    label: &str,
    name: &str,
    call: impl Into<CommandCall>,
    variant: ButtonVariant,
    theme: &UsineTheme,
) -> El {
    let call = call.into();
    let key = format!("settings-{}", sanitize_key_segment(&call.to_string()));
    let button = Button::new(label)
        .variant(variant)
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(call.clone(), tx);
        })
        .build(&theme.kit)
        .key(key);
    if name.is_empty() {
        button
    } else {
        button.label(format!("{label}: {name}"))
    }
}

/// Returns what the member reads about a command that failed. `ended` is about one without a cause
/// that they can remove. The app's log has the details.
fn failure_line(failure: &CommandFailure, ended: String) -> String {
    match failure {
        CommandFailure::NoCommand => {
            "Usine can't run its own command on this computer. Install Usine again.".to_owned()
        }
        CommandFailure::BrokenPath { harness, path } => format!(
            "There's no program at {}. Correct the path of {}, or clear it.",
            path.display(),
            agent_label(harness),
        ),
        CommandFailure::TimedOut => {
            "The check took too long. Check again when this computer is less busy.".to_owned()
        }
        CommandFailure::Ended => ended,
    }
}

/// Says whether this computer reaches the instance, below its switch.
fn link_state(state: &AppState, theme: &UsineTheme) -> Option<El> {
    let this = &state.computers.this;
    let words = match this.link {
        _ if !this.settings.enabled => return None,
        LinkState::Starting => "Connecting…",
        LinkState::Connected => Sentence::Connected.text(),
        LinkState::Disconnected => "Not connected. Usine connects again by itself.",
        LinkState::Off
        | LinkState::NoId { .. }
        | LinkState::Ended { .. }
        | LinkState::Failed(_) => return None,
    };
    Some(note(words, theme).role("status").key("computer-link-state"))
}

/// Says why the link of this computer ended for good, or why it can't start.
fn link_problem(state: &AppState, theme: &UsineTheme) -> Option<El> {
    let this = &state.computers.this;
    if this.removed {
        let removed =
            "This computer was removed from the instance. Turn the switch on to add it again.";
        let callout = Callout::warning().role("alert").description(removed);
        return Some(callout.build(&theme.kit).key("computer-link-problem"));
    }
    if !this.settings.enabled {
        return None;
    }
    let (words, update) = match &this.link {
        LinkState::Ended {
            reason: LinkEndReason::UpdateComputer,
            ..
        } => (
            "Update Usine to run conversations on this computer.".to_owned(),
            true,
        ),
        LinkState::Ended {
            reason: LinkEndReason::UpdateInstance,
            ..
        } => (INSTANCE_NEEDS_UPDATE.to_owned(), false),
        LinkState::Ended {
            reason: LinkEndReason::Replaced,
            ..
        } => (
            "Another process connected as this computer, so this one stopped. Check again to connect from here."
                .to_owned(),
            false,
        ),
        LinkState::Ended {
            reason: LinkEndReason::Limit,
            ..
        } => (
            "You have the most computers that this instance allows. Remove one, then check again."
                .to_owned(),
            false,
        ),
        // The instance says why it refuses a member.
        LinkState::Ended { message, .. } => (message.clone(), false),
        LinkState::NoId { file } => (
            format!(
                "Usine can't use the file with this computer's ID, {}. Make sure that you can read and write it, then check again. If it's damaged, delete it, and this computer gets a new ID.",
                file.display(),
            ),
            false,
        ),
        LinkState::Failed(failure) => {
            let ended = "Conversations can't run on this computer now. Usine tries again by itself.";
            (failure_line(failure, ended.to_owned()), false)
        }
        LinkState::Off | LinkState::Starting | LinkState::Connected | LinkState::Disconnected => {
            return None;
        }
    };
    let mut callout = Callout::warning().role("alert").description(words);
    if update {
        callout = callout.action(button(
            "Updates…",
            "",
            ids::UPDATES_OPEN,
            ButtonVariant::Neutral,
            theme,
        ));
    }
    Some(callout.build(&theme.kit).key("computer-link-problem"))
}

fn name_row(state: &AppState, theme: &UsineTheme) -> El {
    let save = |s: &mut AppState, tx: &mut Tx| {
        if !s.run_command(ids::COMPUTER_SAVE_NAME, tx) {
            s.save_computer_name();
        }
    };
    let input = TextInput::new(&state.computers.name_input)
        .label("Name")
        .width(Some(FIELD_W))
        .max_len(100)
        .on_edit(|s: &mut AppState| &mut s.computers.name_input)
        .on_submit(save)
        .on_blur(save)
        .build(&theme.kit)
        .key("computer-name-input");
    field_row("Name", None, input, theme)
}

fn agents_heading(state: &AppState, theme: &UsineTheme) -> El {
    let trailing = if state.computers.this.check.running {
        text("Checking…")
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted)
    } else {
        button(
            "Check again",
            "",
            ids::COMPUTER_CHECK,
            ButtonVariant::GhostMuted,
            theme,
        )
    };
    subheading("Agents", Some(trailing), theme)
}

fn check_error(state: &AppState, theme: &UsineTheme) -> Option<El> {
    let failure = state.computers.this.check.error.as_ref()?;
    let ended = "The check stopped before it had a result. Check again.";
    let callout = Callout::danger()
        .role("alert")
        .title("Agents can't be checked")
        .description(failure_line(failure, ended.to_owned()));
    Some(callout.build(&theme.kit).key("computer-check-error"))
}

/// What the row of an agent says about it, beside its name.
fn status(state: &AppState, report: Option<&HarnessReport>, harness: &str) -> String {
    if state.computers.this.signing_in.as_deref() == Some(harness) {
        return "Waiting for sign-in…".to_owned();
    }
    let check = &state.computers.this.check;
    match (report, &check.reports) {
        (
            Some(HarnessReport {
                available: true,
                sign_in: Some(sign_in),
                ..
            }),
            _,
        ) => {
            format!("Signed in · {sign_in}")
        }
        (Some(report), _) => report.line.clone(),
        // The check leaves out an agent whose folder it can't use.
        (None, Some(_)) => "Can't be checked".to_owned(),
        (None, None) if check.running => "Checking…".to_owned(),
        (None, None) => "Not checked yet".to_owned(),
    }
}

fn agent_card(state: &AppState, harness: &str, theme: &UsineTheme) -> El {
    let computers = &state.computers;
    let report = computers.report(harness);
    let name = agent_label(harness);
    let can_run = report.is_some_and(|report| report.available);
    let words = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(2.0)
        .child(
            text(name.to_owned())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text),
        )
        .child(
            text(status(state, report, harness))
                .key(format!("computer-agent-status-{harness}"))
                .font(theme.kit.ty.small)
                .color(if can_run {
                    theme.colors.text_secondary
                } else {
                    theme.colors.text_muted
                })
                .wrap_anywhere(),
        );
    let head = row()
        .w_full()
        .gap(12.0)
        .center_y()
        .child(words)
        .children(agent_action(state, report, harness, theme));
    nested_standard_card(theme)
        .key(agent_key(harness))
        .role("group")
        .label(name)
        .child(head)
        .children(agent_help(state, report, harness, theme))
        .child(path_row(state, harness, theme))
}

fn agent_action(
    state: &AppState,
    report: Option<&HarnessReport>,
    harness: &str,
    theme: &UsineTheme,
) -> Option<El> {
    let name = agent_label(harness);
    let small = |label: &str, call: CommandCall| {
        button(label, name, call, ButtonVariant::Neutral, theme).shrink_by(0.0)
    };
    if state.computers.this.signing_in.as_deref() == Some(harness) {
        return Some(small("Cancel", ids::COMPUTER_CANCEL_SIGN_IN.into()));
    }
    let Some(report) = report else {
        let check = small("Check again", ids::COMPUTER_CHECK.into());
        let idle = !state.computers.this.check.running;
        return idle.then(|| check.key(format!("computer-check-{harness}")));
    };
    if !report.found {
        let open = state.computers.help == Some((harness.to_owned(), AgentHelp::Install));
        return Some(small("Install", ids::COMPUTER_INSTALL.on(harness)).expanded(open));
    }
    let signs_in = report.meets_minimum && !report.signed_in;
    // One sign-in runs at a time.
    (signs_in && state.computers.this.signing_in.is_none())
        .then(|| small("Sign in", ids::COMPUTER_SIGN_IN.on(harness)))
}

fn sign_in_failure(failure: &CommandFailure, agent: &str) -> String {
    let ended =
        format!("The sign-in to {agent} didn't finish. Try again, or sign in from a terminal.");
    failure_line(failure, ended)
}

/// What the member does about an agent that can't run: the command to copy, and why.
fn agent_help(
    state: &AppState,
    report: Option<&HarnessReport>,
    harness: &str,
    theme: &UsineTheme,
) -> Vec<El> {
    let Some(report) = report else {
        return Vec::new();
    };
    let computers = &state.computers;
    let name = agent_label(harness);
    let mut help = Vec::new();
    let failed = computers.this.sign_in_error.as_ref();
    if let Some(error) = failed.filter(|error| error.harness == harness) {
        help.push(
            note(sign_in_failure(&error.failure, name), theme)
                .role("alert")
                .color(theme.colors.run_failed)
                .key(format!("computer-sign-in-error-{harness}")),
        );
    }
    if let Some(problem) = &report.problem {
        help.push(note(problem.clone(), theme));
    }
    let shown = computers.help.as_ref();
    let shown = shown.filter(|(shown, _)| shown == harness);
    let command = |report| agent_command(report).map(|words| command_el(words, harness, theme));
    if !report.found {
        if matches!(shown, Some((_, AgentHelp::Install))) {
            help.extend(command(report));
            help.push(row().child(button(
                "Open the install page",
                name,
                ids::COMPUTER_OPEN_INSTALL_PAGE.on(harness),
                ButtonVariant::GhostMuted,
                theme,
            )));
        }
    } else if !report.meets_minimum {
        let installed = report.version.as_deref().unwrap_or("unknown");
        help.push(note(
            format!(
                "Version {installed} is installed. Conversations need {} or later.",
                report.minimum_version
            ),
            theme,
        ));
        help.extend(command(report));
    } else if !report.signed_in {
        let open = matches!(shown, Some((_, AgentHelp::Terminal)));
        help.push(
            row().child(
                button(
                    "Sign in from a terminal",
                    name,
                    ids::COMPUTER_TERMINAL_SIGN_IN.on(harness),
                    ButtonVariant::GhostMuted,
                    theme,
                )
                .expanded(open),
            ),
        );
        if open {
            help.extend(command(report));
        }
    }
    help
}

fn command_el(command: &str, harness: &str, theme: &UsineTheme) -> El {
    let copy = Button::new("Copy")
        .icon(&icons::COPY)
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small);
    let call = ids::COMPUTER_COPY_COMMAND.on(harness);
    let copy = copy
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(call.clone(), tx);
        })
        .build(&theme.kit)
        .key(format!("computer-copy-{harness}"))
        .label(format!("Copy: {command}"));
    surface_card(row(), theme)
        .key(format!("computer-command-{harness}"))
        .w_full()
        .padding(8.0)
        .gap(8.0)
        .center_y()
        .child(
            text(command.to_owned())
                .font(theme.kit.ty.mono)
                .color(theme.colors.text)
                .selectable(true)
                .wrap_anywhere()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
        .child(copy.shrink_by(0.0))
}

fn path_row(state: &AppState, harness: &str, theme: &UsineTheme) -> El {
    let empty = rune::TextEdit::default();
    let input = state.computers.path_inputs.get(harness).unwrap_or(&empty);
    let report = state.computers.report(harness);
    // The program that the check found shows while the member has no path of their own.
    let found = report.and_then(|report| report.path.clone());
    let (edited, saved) = (harness.to_owned(), harness.to_owned());
    let save = move |s: &mut AppState, tx: &mut Tx| {
        s.run_command(ids::COMPUTER_SAVE_PATH.on(saved.clone()), tx);
    };
    let input = TextInput::new(input)
        .label(format!("{} path", agent_label(harness)))
        .placeholder(found.unwrap_or_default())
        .width(Some(FIELD_W))
        .on_edit_opt(move |s: &mut AppState| s.computers.path_inputs.get_mut(&edited))
        .on_submit(save.clone())
        .on_blur(save)
        .build(&theme.kit)
        .key(format!("computer-path-{harness}"));
    field_row("Path", None, input, theme)
}

fn defaults(state: &AppState, theme: &UsineTheme) -> Vec<El> {
    let rows = runs_on::default_rows(state, theme);
    if rows.is_empty() {
        return Vec::new();
    }
    let rows = rows
        .into_iter()
        .map(|(name, control)| field_row(name, None, control, theme));
    std::iter::once(subheading("New conversations", None, theme))
        .chain(rows)
        .collect()
}

fn computers(state: &AppState, theme: &UsineTheme) -> Vec<El> {
    let computers = &state.computers;
    let mut rows = Vec::new();
    if let Some(error) = &computers.error {
        rows.push(
            Callout::danger()
                .role("alert")
                .title("Computers can't be read")
                .description(error.clone())
                .build(&theme.kit)
                .key("computers-error"),
        );
    }
    if computers.listed.is_empty() && computers.error.is_none() {
        rows.push(note("No computers yet.", theme));
    }
    let listed = computers.listed.iter();
    rows.extend(listed.map(|computer| computer_row(state, computer, theme)));
    rows
}

fn computer_row(state: &AppState, computer: &ComputerView, theme: &UsineTheme) -> El {
    let safe_id = sanitize_key_segment(&computer.id);
    let remove = ids::COMPUTER_REMOVE.on(computer.id.as_str());
    let mut actions = row().gap(6.0).center_y().shrink_by(0.0);
    let asks = state.computers.removing.as_deref() == Some(computer.id.as_str());
    if asks {
        let keep = Button::new("Keep computer")
            .variant(ButtonVariant::Ghost)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut AppState, tx: &mut Tx| {
                s.run_command(ids::COMPUTER_KEEP, tx);
            })
            .build(&theme.kit)
            .key(format!("computer-keep-{safe_id}"));
        actions = actions.child(keep);
    }
    let (label, variant) = if asks {
        ("Confirm remove", ButtonVariant::Danger)
    } else {
        (Sentence::Remove.text(), ButtonVariant::GhostMuted)
    };
    actions = actions.child(button(label, &computer.name, remove, variant, theme));
    let words = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(2.0)
        .child(
            text(computer.name.clone())
                .font(theme.kit.ty.ui)
                .color(theme.colors.text)
                .truncate()
                .help(computer.name.clone()),
        )
        .child(
            text(connection_line(computer, &state.local_now()))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    row()
        .key(row_key(&computer.id))
        .w_full()
        .py(6.0)
        .gap(12.0)
        .center_y()
        .child(words)
        .child(actions)
}

#[cfg(test)]
mod tests;
