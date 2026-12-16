//! First-launch welcome screen shown when no saved connections exist yet (`#1769`).
//!
//! Lets new operators choose between connecting to a remote instance or opening a local instance
//! folder without silently bootstrapping `~/usine` on disk first.

use std::path::{Path, PathBuf};

use rune::{El, ScrollSpec, Tx, col, el, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, TextInput};
use usine_rune_core::commands::{AppCommand, ServerPhase};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::usine_mark_badge;
use crate::ui::connections::{pick_instance_folder, submit_add_remote};

/// Returns `true` when the app has loaded an empty connection list with no explicit CLI target
/// and should present the first-launch onboarding screen.
pub fn is_first_launch(state: &AppState) -> bool {
    state.connections_loaded
        && !state.explicit_cli_target
        && state.connections.is_empty()
        && state.active_connection_id.is_none()
        && state.running_connection_id.is_none()
        && state.server.phase == ServerPhase::Idle
        && state.server.remote_origin.is_none()
        && state.server.error.is_none()
        && !state.signed_out
        && state.overview.is_none()
}

/// Renders the calm first-launch onboarding screen with remote and local connection choices.
pub fn view(state: &AppState, theme: &UsineTheme) -> El {
    let header = row()
        .w_full()
        .gap(14.0)
        .center_y()
        .child(usine_mark_badge(48.0, false, theme))
        .child(
            col()
                .gap(3.0)
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(
                    text("Welcome to usine")
                        .font(theme.heading_xl())
                        .color(theme.colors.text),
                )
                .child(
                    text("Connect to a remote instance or open a local instance folder.")
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.subtext0)
                        .wrap()
                        .w_full(),
                ),
        );

    let card = col()
        .key("first-launch-card")
        .w_full()
        .max_w(540.0)
        .padding(24.0)
        .gap(16.0)
        .radius(theme.kit.radius.lg)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(header)
        .child(remote_section(state, theme))
        .child(local_section(state, theme));

    col()
        .key("first-launch-screen")
        .w_full()
        .h_full()
        .fill(theme.colors.crust)
        .child(el().w_full().h(36.0).window_drag())
        .child(
            col()
                .w_full()
                .grow(1.0)
                .shrink()
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: false,
                })
                .child(
                    col()
                        .w_full()
                        .grow(1.0)
                        .center()
                        .px(24.0)
                        .py(16.0)
                        .child(card),
                ),
        )
}

fn remote_section(state: &AppState, theme: &UsineTheme) -> El {
    let origin_input = TextInput::new(&state.add_remote_origin)
        .placeholder("https://usine.example.com")
        .label("Remote instance origin")
        .width(None)
        .invalid(state.add_remote_error.is_some())
        .on_edit(|s: &mut AppState| &mut s.add_remote_origin)
        .on_change(|s: &mut AppState, _| s.add_remote_error = None)
        .on_submit(|s: &mut AppState, _| submit_add_remote(s))
        .build(&theme.kit)
        .key("first-launch-origin-input");

    let name_input = TextInput::new(&state.add_remote_name)
        .placeholder("e.g. Production")
        .label("Connection display name")
        .width(None)
        .on_edit(|s: &mut AppState| &mut s.add_remote_name)
        .on_submit(|s: &mut AppState, _| submit_add_remote(s))
        .build(&theme.kit)
        .key("first-launch-name-input");

    let connect_btn = Button::new("Connect")
        .icon(&icons::ARROW_UP_RIGHT)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press(submit_add_remote)
        .build(&theme.kit)
        .key("first-launch-connect-btn");

    let mut box_col = col()
        .key("first-launch-remote-card")
        .w_full()
        .padding(16.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    icon(&icons::SERVER, 15.0)
                        .color(theme.colors.mauve)
                        .a11y_hidden(),
                )
                .child(
                    text("Connect to a remote instance")
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text),
                ),
        )
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(
                    text("Origin URL")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                )
                .child(origin_input),
        )
        .child(
            col()
                .w_full()
                .gap(4.0)
                .child(
                    text("Display name (optional)")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                )
                .child(name_input),
        );

    if let Some(err) = &state.add_remote_error {
        box_col = box_col.child(
            Callout::danger()
                .role("alert")
                .description(err.clone())
                .build(&theme.kit)
                .key("first-launch-remote-error"),
        );
    }

    box_col.child(row().w_full().justify_end().pt(2.0).child(connect_btn))
}

fn local_section(state: &AppState, theme: &UsineTheme) -> El {
    let default_dir = state.server.instance_dir.clone();
    let default_display = format_local_dir_short(&default_dir);
    let open_default_label = format!("Open {default_display}");

    let open_default_btn = Button::new(open_default_label)
        .icon(&icons::FOLDER)
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .on_press(move |s: &mut AppState| open_local_folder(s, default_dir.clone()))
        .build(&theme.kit)
        .key("first-launch-open-default-btn");

    let choose_folder_btn = Button::new("Choose folder…")
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
            pick_instance_folder(s, tx, open_local_folder);
        })
        .build(&theme.kit)
        .key("first-launch-choose-folder-btn");

    col()
        .key("first-launch-local-card")
        .w_full()
        .padding(16.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    icon(&icons::FOLDER, 15.0)
                        .color(theme.colors.subtext0)
                        .a11y_hidden(),
                )
                .child(
                    text("Open a local folder")
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text),
                ),
        )
        .child(
            text("Start a local server for an instance folder on this machine.")
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        )
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .child(open_default_btn)
                .child(choose_folder_btn),
        )
}

fn open_local_folder(state: &mut AppState, path: PathBuf) {
    state.add_remote_error = None;
    state.send(AppCommand::AddLocalConnection {
        instance_dir: path,
        name: None,
    });
}

fn format_local_dir_short(path: &Path) -> String {
    if let Ok(home) = std::env::var("HOME") {
        let home_path = Path::new(&home);
        if let Ok(rel) = path.strip_prefix(home_path) {
            if rel.as_os_str().is_empty() {
                return "~".to_owned();
            }
            return format!("~/{}", rel.display());
        }
    }
    let display = path.display().to_string();
    if display.len() > 28
        && let Some(name) = path.file_name().and_then(|s| s.to_str())
    {
        return format!("~/{name}");
    }
    display
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Env, Runtime};
    use tokio::sync::mpsc;
    use usine_rune_core::commands::AppCommand;

    use crate::state::AppState;
    use crate::ui::{on_key, view};

    #[test]
    fn first_launch_validates_remote_form_and_opens_local_folder() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let default_dir = PathBuf::from("/Users/operator/usine");
        let mut state = AppState::new(default_dir.clone(), Some(tx));
        state.connections_loaded = true;

        let mut rt = Runtime::new(state, view, (960.0, 620.0), Env::new(true, 1.0));
        rt.set_paint_keep_strict(true);
        rt.on_key = Some(on_key);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert!(rt.find("first-launch-screen").is_some());
        assert!(rt.find("first-launch-origin-input").is_some());
        assert!(rt.find("first-launch-open-default-btn").is_some());
        assert!(rt.find("first-launch-choose-folder-btn").is_some());

        // Blank origin shows inline error instead of sending a command.
        rt.click("first-launch-connect-btn");
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("first-launch-remote-error").is_some());
        assert!(rx.try_recv().is_err());

        // Valid remote origin dispatches AddRemoteConnection.
        rt.state.add_remote_origin.text = "https://prod.usine.example.com".to_owned();
        rt.state.add_remote_name.text = "Prod".to_owned();
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        rt.click("first-launch-connect-btn");
        rt.frame(1.0 / 60.0);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::AddRemoteConnection { origin, name })
                if origin == "https://prod.usine.example.com" && name.as_deref() == Some("Prod")
        ));

        // Clicking Open default folder dispatches AddLocalConnection.
        rt.click("first-launch-open-default-btn");
        rt.frame(1.0 / 60.0);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::AddLocalConnection { instance_dir, name: None })
                if instance_dir == default_dir
        ));
        assert_eq!(rt.paint_keep_mismatches(), 0);
    }
}
