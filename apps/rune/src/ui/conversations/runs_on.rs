//! The controls that choose where a conversation runs, with which agent, model, and effort. The
//! section of Settings with the defaults of this computer uses the same ones.

use rune::{El, Tx, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Menu, MenuItem, Placement};
use usine_rune_core::api::types::{BrainSpec, HarnessReport};
use usine_rune_core::conversations::computers::{
    Sentence, agent_label, effort_choices, effort_label, runnable_agents,
};

use crate::commands::{CommandId, ids};
use crate::state::{AppState, Composer, ControlHost, PlaceControl};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::Callout;
use crate::ui::markdown::sanitize_key_segment;

const VALUE_MAX_W: f32 = 168.0;
const MENU_MIN_W: f32 = 200.0;

struct Choice {
    id: String,
    label: String,
    /// The second line of the choice.
    detail: String,
    available: bool,
}

impl Choice {
    fn new(id: &str, label: &str) -> Self {
        Self {
            id: id.to_owned(),
            label: label.to_owned(),
            detail: String::new(),
            available: true,
        }
    }
}

struct Control {
    host: ControlHost,
    kind: PlaceControl,
    name: &'static str,
    /// Runs on the ID of a choice.
    command: CommandId,
    chosen: String,
    choices: Vec<Choice>,
    disabled: bool,
}

impl Control {
    fn key(&self) -> String {
        let host = match self.host {
            ControlHost::Page => "conv",
            ControlHost::Panel => "panel-conv",
            ControlHost::Settings => "computer-default",
        };
        let kind = match self.kind {
            PlaceControl::RunsOn => "runs-on",
            PlaceControl::Agent => "agent",
            PlaceControl::Model => "model",
            PlaceControl::Effort => "effort",
        };
        format!("{host}-{kind}")
    }

    fn is_open(&self, state: &AppState) -> bool {
        !self.disabled && state.computers.menu == Some((self.host, self.kind))
    }

    fn value(&self) -> &str {
        let chosen = self.choices.iter().find(|choice| choice.id == self.chosen);
        chosen.map_or(&self.chosen, |choice| &choice.label)
    }

    fn menu(&self) -> Menu {
        Menu::new(self.key())
            .label(self.name)
            .placement(match self.host {
                ControlHost::Settings => Placement::BottomEnd,
                _ => Placement::TopEnd,
            })
            .gutter(6.0)
            .min_width(MENU_MIN_W)
    }

    fn trigger(&self, state: &AppState, theme: &UsineTheme) -> El {
        let value = self.value().to_owned();
        let label = format!("{}: {value}", self.name);
        let mut button = Button::new(value.clone())
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label_with(move |font, color| {
                text(value)
                    .font(font)
                    .color(color)
                    .truncate()
                    .max_w(VALUE_MAX_W)
            })
            .trailing(
                icon(&icons::CHEVRON_UP_DOWN, 12.0)
                    .color(theme.colors.text_faint)
                    .a11y_hidden(),
            )
            .expanded(self.is_open(state))
            .disabled(self.disabled);
        if !self.disabled {
            let menu = Some((self.host, self.kind));
            button = button.on_press(move |s: &mut AppState| s.computers.menu = menu);
        }
        let key = self.key();
        let button = button
            .build(&theme.kit)
            .key(key)
            .label(label.clone())
            .help(label);
        self.menu()
            .trigger(button)
            .open(self.is_open(state))
            .build_trigger(&theme.kit)
            .shrink_by(0.0)
    }

    fn mount(self, state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
        let raised = self.host == ControlHost::Settings;
        let menu = self.menu();
        let (chosen, command) = (self.chosen, self.command);
        let menu = self.choices.into_iter().fold(menu, |menu, choice| {
            let call = command.clone().on(choice.id.clone());
            let mut item = MenuItem::new(choice.label)
                .key(sanitize_key_segment(&choice.id))
                .checked(choice.id == chosen)
                .disabled(!choice.available);
            if !choice.detail.is_empty() {
                item = item.description(choice.detail);
            }
            if let Some(chord) = state.chord(call.clone()) {
                item = item.shortcut(chord.label());
            }
            menu.item(item.on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.computers.menu = None;
                s.run_command(call.clone(), tx);
            }))
        });
        let mut layers = Vec::new();
        menu.open(true)
            .on_close(|s: &mut AppState| s.computers.menu = None)
            .mount(theme, &mut layers);
        // A dialog lies over whatever isn't raised.
        overlays.extend(
            layers
                .into_iter()
                .map(|layer| if raised { layer.raise() } else { layer }),
        );
    }
}

/// The commands that change the agent, the model, and the effort.
struct BrainCommands(CommandId, CommandId, CommandId);

fn brain_controls(
    host: ControlHost,
    agents: &[HarnessReport],
    brain: &BrainSpec,
    commands: BrainCommands,
    disabled: bool,
) -> Vec<Control> {
    let agent = agents.iter().find(|agent| agent.harness == brain.harness);
    let agent_choices = runnable_agents(agents)
        .map(|agent| Choice::new(&agent.harness, agent_label(&agent.harness)))
        .collect();
    let models = agent.into_iter().flat_map(|agent| &agent.models);
    let models = models.map(|model| Choice::new(&model.id, &model.label));
    let efforts = effort_choices();
    let efforts = efforts
        .iter()
        .map(|effort| Choice::new(effort.id.id(), &effort.label));
    let BrainCommands(set_agent, set_model, set_effort) = commands;
    let control = |kind, name: Sentence, command, chosen: &str, choices| Control {
        host,
        kind,
        name: name.text(),
        command,
        chosen: chosen.to_owned(),
        choices,
        disabled,
    };
    let mut agent = control(
        PlaceControl::Agent,
        Sentence::Agent,
        set_agent,
        &brain.harness,
        agent_choices,
    );
    if agent.choices.is_empty() {
        // The computer is gone, or its agent can't run now.
        let label = agent_label(&brain.harness);
        agent.choices.push(Choice::new(&brain.harness, label));
    }
    let mut effort = control(
        PlaceControl::Effort,
        Sentence::Effort,
        set_effort,
        brain.effort.id(),
        efforts.collect(),
    );
    if !effort
        .choices
        .iter()
        .any(|choice| choice.id == effort.chosen)
    {
        // `config.json` or an older message has an effort that the control doesn't offer.
        let label = effort_label(brain.effort);
        effort
            .choices
            .insert(0, Choice::new(brain.effort.id(), label));
    }
    vec![
        agent,
        control(
            PlaceControl::Model,
            Sentence::Model,
            set_model,
            &brain.model,
            models.collect(),
        ),
        effort,
    ]
}

fn composer_controls(state: &AppState, host: ControlHost, composer: &Composer) -> Vec<Control> {
    let places: Vec<Choice> = state
        .places(composer)
        .into_iter()
        .map(|option| Choice {
            id: option.id.to_string(),
            label: option.label,
            detail: option.detail.line,
            available: option.detail.available,
        })
        .collect();
    if places.is_empty() {
        return Vec::new();
    }
    let disabled = !state.can_choose_place(composer);
    let mut controls = vec![Control {
        host,
        kind: PlaceControl::RunsOn,
        name: Sentence::RunsOn.text(),
        command: ids::CONVERSATION_RUN_ON,
        chosen: state.shown_place(composer).to_string(),
        choices: places,
        disabled,
    }];
    if let Some(place) = state.place_for(composer)
        && let Some(brain) = place.brain()
    {
        controls.extend(brain_controls(
            host,
            &state.agents_at(&place),
            brain,
            BrainCommands(
                ids::CONVERSATION_SET_AGENT,
                ids::CONVERSATION_SET_MODEL,
                ids::CONVERSATION_SET_EFFORT,
            ),
            disabled,
        ));
    }
    controls
}

fn default_controls(state: &AppState) -> Vec<Control> {
    let Some(brain) = state.computers.defaults() else {
        return Vec::new();
    };
    brain_controls(
        ControlHost::Settings,
        state.computers.own_agents(),
        &brain,
        BrainCommands(
            ids::COMPUTER_SET_AGENT,
            ids::COMPUTER_SET_MODEL,
            ids::COMPUTER_SET_EFFORT,
        ),
        false,
    )
}

/// The controls beside the send button, or `None` for a member who has only the instance.
pub(super) fn composer_row(
    state: &AppState,
    composer: &Composer,
    in_panel: bool,
    theme: &UsineTheme,
) -> Option<El> {
    let host = if in_panel {
        ControlHost::Panel
    } else {
        ControlHost::Page
    };
    let controls = composer_controls(state, host, composer);
    if controls.is_empty() {
        return None;
    }
    let controls = controls.iter().map(|control| control.trigger(state, theme));
    Some(
        row()
            .gap(2.0)
            .center_y()
            .flex_wrap()
            .justify_end()
            .children(controls),
    )
}

/// The defaults for new conversations on this computer: the name of each and its control.
pub(crate) fn default_rows(state: &AppState, theme: &UsineTheme) -> Vec<(&'static str, El)> {
    let controls = default_controls(state).into_iter();
    controls
        .map(|control| (control.name, control.trigger(state, theme)))
        .collect()
}

/// Mounts the open menu of a control, over the dialog that holds it.
pub(crate) fn mount_menu(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let Some((host, _)) = state.computers.menu else {
        return;
    };
    let controls = match host {
        ControlHost::Settings if crate::ui::app_settings::is_open(state) => default_controls(state),
        ControlHost::Settings => return,
        ControlHost::Page | ControlHost::Panel => match state.open_composer() {
            Some(composer) if state.conversation_panel.open == (host == ControlHost::Panel) => {
                composer_controls(state, host, &composer)
            }
            _ => return,
        },
    };
    let open = controls.into_iter().find(|control| control.is_open(state));
    if let Some(control) = open {
        control.mount(state, theme, overlays);
    }
}

/// Offers, once and in a new conversation, to run the member's conversations on this computer.
pub(super) fn offer(state: &AppState, theme: &UsineTheme) -> Option<El> {
    if !state.offers_this_computer() {
        return None;
    }
    let agent = runnable_agents(state.computers.this.reports()).next()?;
    let button = |label: &str, variant, command: CommandId, key: &'static str| {
        Button::new(label)
            .variant(variant)
            .control_size(ControlSize::Small)
            .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.run_command(command.clone(), tx);
            })
            .build(&theme.kit)
            .key(key)
    };
    let offer = Callout::neutral()
        .role("note")
        .description(format!(
            "{} is signed in on this computer. Run your conversations with it?",
            agent_label(&agent.harness)
        ))
        .action(button(
            "Use this computer",
            ButtonVariant::Neutral,
            ids::COMPUTER_TOGGLE,
            "computer-offer-use",
        ))
        .action(button(
            "Not now",
            ButtonVariant::GhostMuted,
            ids::COMPUTER_DECLINE,
            "computer-offer-decline",
        ))
        .build(&theme.kit)
        .key("computer-offer");
    Some(offer)
}

#[cfg(test)]
mod tests;
