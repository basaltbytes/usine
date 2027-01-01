//! The controls that choose where a conversation runs, with which agent, model, and effort. The
//! section of Settings with the defaults of this computer uses the same ones.

use rune::{El, Tx, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, Combobox, ComboboxOption, ComboboxState, ControlSize, Menu, MenuItem,
    Placement,
};
use usine_rune_core::api::types::{
    BrainSpec, Effort, HarnessReport, ModelOptionChoice, default_label,
};
use usine_rune_core::conversations::computers::{
    Sentence, agent_label, runnable_agents, suggested_models,
};

use crate::commands::{CommandCall, CommandId, effort_target, ids};
use crate::state::{AppState, Composer, ControlHost, PlaceControl};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::Callout;
use crate::ui::markdown::sanitize_key_segment;

const VALUE_MAX_W: f32 = 168.0;
const MENU_MIN_W: f32 = 200.0;
const VALUES_W: f32 = 480.0;
const VALUES_MAX_H: f32 = 280.0;
/// The ID of the entry for the text that the member types. The others have their position.
const TYPED: &str = "typed";
/// The ID of the choice that leaves the effort to the agent. No effort is blank.
const UNSET: &str = "";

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

impl From<&ModelOptionChoice> for Choice {
    fn from(choice: &ModelOptionChoice) -> Self {
        Self {
            detail: choice.description.clone().unwrap_or_default(),
            ..Self::new(&choice.id, &choice.label)
        }
    }
}

/// What a control accepts beside its choices, although neither the catalog nor the computer lists it.
struct TypedValue {
    /// Says what the member can type.
    placeholder: &'static str,
    /// What the member reads about a text that `read` refuses.
    refusal: &'static str,
    /// Returns the text as the harness gets it, or `None` for one that it can't get.
    read: fn(&str) -> Option<String>,
}

const TYPED_MODEL: TypedValue = TypedValue {
    placeholder: "Search or enter a model",
    refusal: "",
    read: |text| {
        let model = text.trim();
        (!model.is_empty()).then(|| model.to_owned())
    },
};

const TYPED_EFFORT: TypedValue = TypedValue {
    placeholder: "Search or enter an effort",
    refusal: "An effort can have at most 64 characters.",
    read: |text| Effort::new(text).map(|effort| effort.as_str().to_owned()),
};

struct Control {
    host: ControlHost,
    kind: PlaceControl,
    name: &'static str,
    /// Runs on a choice: see [`Control::call`].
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

    /// Returns the text that the control accepts beside its choices, or `None` for a menu.
    const fn typed(&self) -> Option<&'static TypedValue> {
        match self.kind {
            PlaceControl::RunsOn | PlaceControl::Agent => None,
            PlaceControl::Model => Some(&TYPED_MODEL),
            PlaceControl::Effort => Some(&TYPED_EFFORT),
        }
    }

    fn is_open(&self, state: &AppState) -> bool {
        let open = if self.typed().is_some() {
            let list = state.computers.value_list(self.host, self.kind);
            list.is_some_and(ComboboxState::is_open)
        } else {
            state.computers.menu == Some((self.host, self.kind))
        };
        !self.disabled && open
    }

    fn value(&self) -> &str {
        let chosen = self.choices.iter().find(|choice| choice.id == self.chosen);
        chosen.map_or(&self.chosen, |choice| &choice.label)
    }

    /// Returns what chooses `value`, the ID of a choice or a typed text.
    fn call(&self, value: &str) -> CommandCall {
        self.command.clone().on(match self.kind {
            PlaceControl::Effort => effort_target(Effort::new(value).as_ref()),
            _ => value.to_owned(),
        })
    }

    fn placement(&self) -> Placement {
        match self.host {
            ControlHost::Settings => Placement::BottomEnd,
            _ => Placement::TopEnd,
        }
    }

    fn menu(&self) -> Menu {
        Menu::new(self.key())
            .label(self.name)
            .placement(self.placement())
            .gutter(6.0)
            .min_width(MENU_MIN_W)
    }

    /// Returns the choices that match what the member types, and that text itself.
    fn values(&self, typed: &TypedValue, state: &AppState) -> Combobox<AppState> {
        let list = state.computers.value_list(self.host, self.kind);
        let list = list.cloned().unwrap_or_default();
        let other = (typed.read)(&list.search().text);
        let query = list.search().text.trim().to_lowercase();
        // The default effort answers only to the start of its label, so that `low` finds `Low` and
        // not `Default (Low)`.
        let matches = |(_, choice): &&(usize, &Choice)| {
            let label = choice.label.to_lowercase();
            if choice.id == UNSET {
                label.starts_with(&query)
            } else {
                label.contains(&query) || choice.id.to_lowercase().contains(&query)
            }
        };
        let choices: Vec<_> = self.choices.iter().enumerate().collect();
        let mut options: Vec<_> = choices
            .iter()
            .filter(matches)
            .map(|(index, choice)| {
                ComboboxOption::new(index.to_string(), &choice.label).detail(&choice.detail)
            })
            .collect();
        let refused = other.is_none() && !query.is_empty();
        let other = other.filter(|other| self.choices.iter().all(|choice| choice.id != *other));
        if let Some(other) = &other {
            options.push(ComboboxOption::new(TYPED, format!("Use \"{other}\"")));
        }
        let current = self.choices.iter().position(|c| c.id == self.chosen);
        let calls: Vec<_> = self
            .choices
            .iter()
            .map(|choice| self.call(&choice.id))
            .collect();
        let other = other.map(|other| self.call(&other));
        let (host, kind) = (self.host, self.kind);
        let values = Combobox::new(self.key(), &list, &options, move |s: &mut AppState| {
            s.computers.value_list_mut(host, kind)
        })
        .label(self.name)
        .search_placeholder(typed.placeholder)
        .external_filter(true)
        .current(current.map(|index| index.to_string()).as_deref())
        .placement(self.placement())
        .width(VALUES_W)
        .max_height(VALUES_MAX_H)
        .on_choose(move |s, id, tx| {
            let listed = id.parse().ok().and_then(|index: usize| calls.get(index));
            if let Some(call) = listed.or(other.as_ref()) {
                s.run_command(call.clone(), tx);
            }
        });
        if refused {
            values.empty_message(typed.refusal)
        } else {
            values
        }
    }

    fn trigger(&self, state: &AppState, theme: &UsineTheme) -> El {
        let typed = self.typed();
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
            let menu = typed.is_none().then_some((self.host, self.kind));
            button = button.on_press(move |s: &mut AppState| s.computers.menu = menu);
        }
        let key = self.key();
        let button = button
            .build(&theme.kit)
            .key(key)
            .label(label.clone())
            .help(label);
        if let Some(typed) = typed {
            let values = self.values(typed, state);
            let values = values.trigger(button).disabled(self.disabled);
            return values.build_trigger(&theme.kit).shrink_by(0.0);
        }
        self.menu()
            .trigger(button)
            .open(self.is_open(state))
            .build_trigger(&theme.kit)
            .shrink_by(0.0)
    }

    fn mount(self, state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
        if let Some(typed) = self.typed() {
            return self.values(typed, state).mount(theme, overlays);
        }
        let menu = self.menu();
        let menu = self.choices.iter().fold(menu, |menu, choice| {
            let call = self.call(&choice.id);
            let mut item = MenuItem::new(choice.label.clone())
                .key(sanitize_key_segment(&choice.id))
                .checked(choice.id == self.chosen)
                .disabled(!choice.available);
            if !choice.detail.is_empty() {
                item = item.description(choice.detail.clone());
            }
            if let Some(chord) = state.chord(call.clone()) {
                item = item.shortcut(chord.label());
            }
            menu.item(item.on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.computers.menu = None;
                s.run_command(call.clone(), tx);
            }))
        });
        menu.open(true)
            .on_close(|s: &mut AppState| s.computers.menu = None)
            .mount(theme, overlays);
    }
}

/// The commands that change the agent, the model, and the effort.
struct BrainCommands(CommandId, CommandId, CommandId);

fn brain_controls(
    state: &AppState,
    host: ControlHost,
    agents: &[HarnessReport],
    brain: &BrainSpec,
    commands: BrainCommands,
    disabled: bool,
) -> Vec<Control> {
    let agent_choices = runnable_agents(agents)
        .map(|agent| Choice::new(&agent.harness, agent_label(&agent.harness)))
        .collect();
    let catalog = &state.model_catalog;
    let models = suggested_models(catalog, agents, &brain.harness);
    let models = models
        .iter()
        .map(|model| Choice::new(&model.id, &model.label));
    let efforts = catalog.effort_choices(&brain.harness, &brain.model);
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
    let effort = control(
        PlaceControl::Effort,
        Sentence::Effort,
        set_effort,
        brain.effort.as_ref().map_or(UNSET, Effort::as_str),
        std::iter::once(Choice::new(UNSET, &default_label(efforts)))
            .chain(efforts.iter().map(Choice::from))
            .collect(),
    );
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
            state,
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
    let Some(brain) = state.default_brain() else {
        return Vec::new();
    };
    brain_controls(
        state,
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

/// Mounts the open menu of a default, over the page with the defaults.
pub(crate) fn mount_default_menu(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    mount_open(default_controls(state), state, theme, overlays);
}

/// Mounts the open menu of a control beside a send button.
pub(crate) fn mount_menu(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if let Some(composer) = state.open_composer() {
        let host = if state.conversation_panel.open {
            ControlHost::Panel
        } else {
            ControlHost::Page
        };
        mount_open(
            composer_controls(state, host, &composer),
            state,
            theme,
            overlays,
        );
    }
}

fn mount_open(
    controls: Vec<Control>,
    state: &AppState,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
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
            .on_press(move |s: &mut AppState, tx: &mut Tx| {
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
            ids::COMPUTER_ACCEPT,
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
