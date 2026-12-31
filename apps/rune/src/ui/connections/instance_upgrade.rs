//! The upgrade of an instance that is too old for the app, on the version gate.

use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::commands::{AppCommand, InstanceUpgrade};

use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::components::Callout;
use crate::ui::settings::instance::{
    UPGRADE_NOW, running_upgrade_pill, upgrade_available_copy, upgrade_effect_el,
};
use crate::ui::updates::{command_card, copy_command_button};

/// What the upgrade adds to the version gate.
#[derive(Default)]
pub(super) struct Parts {
    /// The button that asks for the upgrade or confirms it.
    pub button: Option<El>,
    /// What came of the last press, or how to upgrade without the app.
    pub result: Option<El>,
    /// Whether an upgrade runs, whose progress takes the place of the buttons.
    pub running: bool,
}

/// `beside_update` tells whether the screen also has a button that updates the app.
pub(super) fn parts(state: &AppState, beside_update: bool, theme: &UsineTheme) -> Parts {
    if !state.version_gate.requires_instance_upgrade() {
        return Parts::default();
    }
    let button = |label, disabled, command: AppCommand| {
        Button::new(label)
            .variant(if beside_update {
                ButtonVariant::Neutral
            } else {
                ButtonVariant::Contrast
            })
            .control_size(ControlSize::Regular)
            .disabled(disabled)
            .on_press(move |s: &mut AppState| s.send(command.clone()))
            .build(&theme.kit)
    };
    let ask = |disabled| {
        button(
            "Upgrade instance",
            disabled,
            AppCommand::ReadInstanceUpgrade,
        )
        .key("version-gate-upgrade-btn")
    };
    let command = state.version_gate.upgrade_command();
    match &state.instance_upgrade {
        InstanceUpgrade::NoSignIn => Parts {
            result: Some(by_command(command, theme)),
            ..Parts::default()
        },
        InstanceUpgrade::Available => Parts {
            button: Some(ask(false)),
            ..Parts::default()
        },
        InstanceUpgrade::Reading => Parts {
            button: Some(ask(true)),
            ..Parts::default()
        },
        InstanceUpgrade::Confirming {
            version,
            effect,
            sent,
        } => {
            let available = text(upgrade_available_copy(version))
                .role("status")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text)
                .wrap()
                .w_full();
            let effect = effect.as_ref();
            Parts {
                button: Some(
                    button(UPGRADE_NOW, *sent, AppCommand::UpgradeInstance)
                        .key("version-gate-upgrade-now-btn"),
                ),
                result: Some(
                    section()
                        .child(available)
                        .children(effect.map(|sentence| upgrade_effect_el(sentence, theme))),
                ),
                running: false,
            }
        }
        InstanceUpgrade::Running { phase, message } => Parts {
            button: None,
            result: Some(
                section()
                    .child(running_upgrade_pill(*phase, theme))
                    .children(message.as_ref().map(|message| {
                        text(message.clone())
                            .role("status")
                            .font(theme.kit.ty.ui)
                            .color(theme.colors.text)
                            .wrap()
                            .w_full()
                    })),
            ),
            running: true,
        },
        InstanceUpgrade::NotAdmin => Parts {
            result: Some(refusal(
                Callout::warning(),
                "Ask an admin of this instance to upgrade it.",
                theme,
            )),
            ..Parts::default()
        },
        InstanceUpgrade::NoNewerRelease => Parts {
            result: Some(
                section()
                    .child(refusal(
                        Callout::warning(),
                        "This instance has no newer release on its channel.",
                        theme,
                    ))
                    .child(by_command(command, theme)),
            ),
            ..Parts::default()
        },
        InstanceUpgrade::Failed { message } => Parts {
            result: Some(refusal(Callout::danger(), message, theme)),
            ..Parts::default()
        },
    }
}

fn section() -> El {
    col().key("version-gate-upgrade").w_full().gap(8.0)
}

fn by_command(command: &str, theme: &UsineTheme) -> El {
    let command_el = command_card(command, theme).key("version-gate-upgrade-command");
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(col().grow(1.0).min_w(0.0).child(command_el))
        .child(copy_command_button(command, theme).key("version-gate-copy-command-btn"))
}

fn refusal(callout: Callout, message: &str, theme: &UsineTheme) -> El {
    callout
        .role("alert")
        .description(message)
        .build(&theme.kit)
        .key("version-gate-upgrade-refusal")
}
