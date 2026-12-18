//! Boot and recovery screen rendered while the local `@usine/server` process starts or needs repair.

use std::borrow::Cow;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use rune::{El, FileDialogOptions, GrowthSpec, ScrollSpec, Tx, col, el, icon, memo, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, ScrollBar};
use usine_rune_core::commands::{AppCommand, LogStream, ServerPhase};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::usine_mark_badge;
use crate::ui::connections;

/// Dedicated screen shown after the operator signs out so no stale private data or connecting
/// spinner remains visible.
pub fn signed_out_view(state: &AppState, theme: &UsineTheme) -> El {
    let card = if connections::is_remote_connection(state) {
        col()
            .key("signed-out-card")
            .w_full()
            .max_w(520.0)
            .padding(24.0)
            .gap(16.0)
            .radius(theme.kit.radius.lg)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(connections::remote_sign_in_panel(state, theme))
    } else {
        let sign_in_btn = Button::new("Sign in")
            .icon(&icons::KEY)
            .variant(ButtonVariant::Contrast)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| {
                s.signed_out = false;
                if s.server.phase == ServerPhase::Ready {
                    s.send(AppCommand::RefreshAll);
                } else {
                    s.send(AppCommand::RetryServer);
                }
            })
            .build(&theme.kit)
            .key("signed-out-sign-in-btn");

        let connections_btn = Button::new("Connections…")
            .icon(&icons::SERVER)
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| {
                s.updates_modal_open = false;
                s.add_remote_error = None;
                s.renaming_connection_id = None;
                s.connections_modal_open = true;
            })
            .build(&theme.kit)
            .key("signed-out-connections-btn");

        let switch_folder_btn = Button::new("Switch folder…")
            .icon(&icons::FOLDER)
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Regular)
            .on_press_tx(|state: &mut AppState, tx: &mut Tx| {
                let opts = FileDialogOptions {
                    title: "Choose usine instance folder".to_owned(),
                    directory: Some(state.server.instance_dir.clone()),
                    ..Default::default()
                };
                tx.open_folder(opts, |s: &mut AppState, res, _| {
                    if let Ok(Some(path)) = res {
                        s.switch_instance(path);
                    }
                });
            })
            .build(&theme.kit)
            .key("signed-out-switch-folder");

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
                        text("Signed out")
                            .font(theme.heading_xl())
                            .color(theme.colors.text),
                    )
                    .child(
                        text("Sign in to resume this local instance, or switch connections.")
                            .font(theme.kit.ty.ui)
                            .color(theme.colors.subtext0)
                            .wrap()
                            .w_full(),
                    ),
            );

        let target_row = row()
            .w_full()
            .px(14.0)
            .py(10.0)
            .gap(10.0)
            .center_y()
            .radius(theme.kit.radius.md)
            .fill(theme.colors.base)
            .border(1.0, theme.colors.border_subtle)
            .child(
                icon(&icons::FOLDER, 15.0)
                    .color(theme.colors.mauve)
                    .a11y_hidden(),
            )
            .child(
                col()
                    .gap(2.0)
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .child(
                        text("Instance folder")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.subtext0),
                    )
                    .child(
                        text(state.server.instance_dir.display().to_string())
                            .font(theme.kit.ty.mono)
                            .color(theme.colors.text)
                            .truncate()
                            .help(state.server.instance_dir.display().to_string()),
                    ),
            );

        let actions = row()
            .w_full()
            .gap(8.0)
            .center_y()
            .flex_wrap()
            .child(sign_in_btn)
            .child(connections_btn)
            .child(switch_folder_btn);

        col()
            .key("signed-out-card")
            .w_full()
            .max_w(520.0)
            .padding(24.0)
            .gap(16.0)
            .radius(theme.kit.radius.lg)
            .fill(theme.colors.mantle)
            .border(1.0, theme.colors.border_subtle)
            .child(header)
            .child(target_row)
            .child(actions)
    };

    col()
        .key("signed-out-screen")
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
                .center()
                .px(24.0)
                .pb(24.0)
                .child(card),
        )
}

pub fn view(state: &AppState, theme: &UsineTheme) -> El {
    let phase = state.server.phase;
    let is_error = phase == ServerPhase::Error;
    let is_running = matches!(
        phase,
        ServerPhase::Bootstrapping
            | ServerPhase::Starting
            | ServerPhase::CheckingSavedSignIn
            | ServerPhase::Restarting
            | ServerPhase::Ready
    );
    let is_remote = state.server.remote_origin.is_some();

    let heading = match (is_remote, phase) {
        (true, ServerPhase::Error) => "Could not connect to instance",
        (true, _) => "Connecting to remote instance",
        (false, ServerPhase::Idle) => "Local server stopped",
        (false, ServerPhase::Bootstrapping) => "Preparing workspace",
        (false, ServerPhase::Starting) => "Starting local server",
        (false, ServerPhase::CheckingSavedSignIn) => phase.label(),
        (false, ServerPhase::Restarting) => "Restarting local server",
        (false, ServerPhase::Error) => "Local server failed to start",
        (false, ServerPhase::Stopping) => "Stopping local server",
        (false, ServerPhase::Ready) => "Connecting to factory",
    };

    let subtitle = if state.server.error.is_some() {
        None
    } else {
        Some(match (is_remote, phase) {
            (true, ServerPhase::Error) => "Check the instance URL or switch connections.",
            (true, ServerPhase::CheckingSavedSignIn) if cfg!(target_os = "macos") => {
                "macOS may ask if Usine can read your sign-in token from Keychain."
            }
            (true, ServerPhase::CheckingSavedSignIn) => "Checking your saved sign-in…",
            (true, _) => "Checking the connection…",
            (false, ServerPhase::Error) => "Retry the local server or switch connections.",
            (false, ServerPhase::Bootstrapping) => "Preparing the local instance workspace…",
            (false, _) => "Waiting for the local orchestrator health check…",
        })
    };

    let mut title_col = col().gap(3.0).grow(1.0).shrink().min_w(0.0).child(
        text(heading.to_owned())
            .font(theme.heading_xl())
            .color(theme.colors.text),
    );
    if let Some(sub) = subtitle {
        title_col = title_col.child(
            text(sub.to_owned())
                .font(theme.kit.ty.ui)
                .color(theme.colors.subtext0)
                .wrap()
                .w_full(),
        );
    }

    let header = row()
        .w_full()
        .gap(14.0)
        .center_y()
        .child(usine_mark_badge(48.0, is_running, theme))
        .child(title_col);

    let target_heading = if is_remote {
        "Remote instance"
    } else {
        "Instance folder"
    };
    let target_value = if is_remote {
        state
            .server
            .url
            .clone()
            .or_else(|| state.server.remote_origin.clone())
            .unwrap_or_default()
    } else {
        state.server.instance_dir.display().to_string()
    };
    let instance_row = row()
        .w_full()
        .px(14.0)
        .py(10.0)
        .gap(10.0)
        .center_y()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle)
        .child(
            icon(
                if is_remote {
                    &icons::SERVER
                } else {
                    &icons::FOLDER
                },
                15.0,
            )
            .color(theme.colors.mauve)
            .a11y_hidden(),
        )
        .child(
            col()
                .gap(2.0)
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(
                    text(target_heading)
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.subtext0),
                )
                .child(
                    text(target_value.clone())
                        .font(theme.kit.ty.mono)
                        .color(theme.colors.text)
                        .truncate()
                        .help(target_value),
                ),
        );

    let missing_local_server = !is_remote
        && state.server.error.as_deref().is_some_and(|err| {
            err.contains("@usine/server")
                && (err.contains("not found") || err.contains("Unable to locate"))
        });

    let has_logs = !state.logs.is_empty();
    let mut actions = row().w_full().gap(8.0).center_y().flex_wrap();
    let connections_btn = Button::new("Connections…")
        .icon(&icons::SERVER)
        .variant(if missing_local_server {
            ButtonVariant::Contrast
        } else {
            ButtonVariant::Neutral
        })
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut AppState| {
            s.updates_modal_open = false;
            s.add_remote_error = None;
            s.renaming_connection_id = None;
            s.connections_modal_open = true;
        })
        .build(&theme.kit)
        .key("boot-connections-btn");

    let retry_btn = (is_error || phase == ServerPhase::Idle).then(|| {
        let label = match (is_remote, is_error) {
            (true, true) => "Retry connection",
            (true, false) => "Connect",
            (false, true) => "Retry server",
            (false, false) => "Start server",
        };
        Button::new(label)
            .icon(&icons::REFRESH)
            .variant(if missing_local_server {
                ButtonVariant::Neutral
            } else {
                ButtonVariant::Contrast
            })
            .control_size(ControlSize::Regular)
            .on_press(|s: &mut AppState| s.send(AppCommand::RetryServer))
            .build(&theme.kit)
            .key("boot-retry")
    });

    if missing_local_server {
        actions = actions.child(connections_btn).children(retry_btn);
    } else {
        actions = actions.children(retry_btn).child(connections_btn);
    }
    if !is_remote {
        actions = actions.child(
            Button::new("Switch folder…")
                .icon(&icons::FOLDER)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press_tx(|state: &mut AppState, tx: &mut Tx| {
                    let opts = FileDialogOptions {
                        title: "Choose usine instance folder".to_owned(),
                        directory: Some(state.server.instance_dir.clone()),
                        ..Default::default()
                    };
                    tx.open_folder(opts, |s: &mut AppState, res, _| {
                        if let Ok(Some(path)) = res {
                            s.switch_instance(path);
                        }
                    });
                })
                .build(&theme.kit)
                .key("boot-switch-folder"),
        );
    }
    if has_logs && !state.show_logs_in_boot {
        actions = actions.child(
            Button::new("Show logs")
                .icon(&icons::TERMINAL)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.show_logs_in_boot = true)
                .build(&theme.kit)
                .key("boot-toggle-logs"),
        );
    }

    let mut card = col()
        .key("boot-card")
        .w_full()
        .max_w(560.0)
        .padding(24.0)
        .gap(16.0)
        .radius(theme.kit.radius.lg)
        .fill(theme.colors.mantle)
        .border(1.0, theme.colors.border_subtle)
        .child(header)
        .child(instance_row);

    if let Some(err) = &state.server.error {
        card = card.child(
            Callout::danger()
                .role("alert")
                .description(err.clone())
                .build(&theme.kit)
                .key("boot-error-callout"),
        );
    }

    if state.show_logs_in_boot && has_logs {
        card = card.child(log_panel(state, theme));
    }

    card = card.child(actions);

    col()
        .key("boot-screen")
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
                .center()
                .px(24.0)
                .pb(24.0)
                .child(card),
        )
}

fn boot_log_version(state: &AppState) -> u64 {
    let mut hasher = DefaultHasher::new();
    std::mem::discriminant(&state.server.phase).hash(&mut hasher);
    state.server.instance_dir.hash(&mut hasher);
    state.log_base_seq.hash(&mut hasher);
    if let Some(first) = state.logs.first() {
        (first.stream as u8).hash(&mut hasher);
        first.text.hash(&mut hasher);
    }
    hasher.finish()
}

fn log_panel(state: &AppState, theme: &UsineTheme) -> El {
    let lines_col = if state.logs.is_empty() {
        col().key("boot-log-empty").w_full().padding(12.0).child(
            text("Waiting for server output…")
                .font(theme.kit.ty.mono)
                .color(theme.colors.overlay0),
        )
    } else {
        let version = boot_log_version(state);
        let mut rows_col = col()
            .key("boot-log-rows")
            .w_full()
            .padding(12.0)
            .gap(4.0)
            .growth(GrowthSpec::default())
            .instant_changes()
            .virtual_rows_version(version);
        if state.log_base_seq == 0 {
            rows_col = rows_col.virtual_rows_append_only();
        }
        rows_col.virtual_rows(
            state.logs.len(),
            18.0,
            |s: &AppState, i| Cow::Owned(format!("boot-log-{}", s.log_base_seq + i as u64)),
            |s: &AppState, i| {
                let Some(line) = s.logs.get(i) else {
                    return el().w_full().h(18.0);
                };
                let seq = s.log_base_seq + i as u64;
                let theme = &s.theme;
                let mut hasher = DefaultHasher::new();
                (line.stream as u8).hash(&mut hasher);
                line.text.hash(&mut hasher);
                let line_rev = hasher.finish();
                memo(format!("boot-log-{seq}"), line_rev, || {
                    let color = match line.stream {
                        LogStream::Stderr => theme.colors.run_failed,
                        LogStream::System => theme.colors.sapphire,
                        LogStream::Stdout => theme.colors.subtext1,
                    };
                    text(line.text.clone())
                        .key(format!("boot-log-{seq}"))
                        .font(theme.kit.ty.mono)
                        .color(color)
                        .wrap()
                        .w_full()
                })
            },
        )
    };

    let scroll_box = col()
        .key("boot-log-scroll")
        .w_full()
        .h(200.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.crust)
        .border(1.0, theme.colors.border_subtle)
        .scroll(ScrollSpec { stick_bottom: true })
        .scroll_anchor()
        .child(lines_col)
        .scroll_bar(&theme.kit);

    let mut log_header_actions = row().gap(6.0).center_y().child(
        text(format!("{} lines", state.logs.len()))
            .font(theme.tabular_sm())
            .color(theme.colors.overlay0),
    );
    if let Some(log_file) = state.server.log_file.clone() {
        log_header_actions = log_header_actions.child(
            Button::new("Reveal log")
                .icon(&icons::EXTERNAL)
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    if let Err(err) = tx.reveal_path(&log_file) {
                        s.push_toast(format!("Could not reveal log file: {err}"), true);
                    }
                })
                .build(&theme.kit)
                .key("boot-reveal-log"),
        );
    }
    log_header_actions = log_header_actions.child(
        Button::new("Hide")
            .variant(ButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .on_press(|s: &mut AppState| s.show_logs_in_boot = false)
            .build(&theme.kit)
            .key("boot-toggle-logs"),
    );

    col()
        .w_full()
        .gap(6.0)
        .child(
            row()
                .w_full()
                .center_y()
                .justify_between()
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .child(
                            icon(&icons::TERMINAL, 14.0)
                                .color(theme.colors.subtext0)
                                .a11y_hidden(),
                        )
                        .child(
                            text("Server logs")
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.subtext0),
                        ),
                )
                .child(log_header_actions),
        )
        .child(scroll_box)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Env, Runtime};
    use usine_rune_core::commands::{LogLine, LogStream, ServerPhase};

    use crate::state::AppState;
    use crate::ui::view;

    #[test]
    fn boot_log_virtualizes_300_lines_and_preserves_scroll_anchor_with_zero_paint_keep_mismatches()
    {
        let mut state = AppState::new(PathBuf::from("/tmp/usine-boot-virtual"), None);
        state.server.phase = ServerPhase::Starting;
        state.show_logs_in_boot = true;
        state.logs = (0..300)
            .map(|i| LogLine {
                stream: match i % 3 {
                    0 => LogStream::Stdout,
                    1 => LogStream::Stderr,
                    _ => LogStream::System,
                },
                text: format!("boot line {i}: initializing local server subsystem"),
            })
            .collect();

        let mut rt = Runtime::new(state, view, (1280.0, 820.0), Env::new(true, 1.0));
        rt.set_paint_keep_strict(true);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let mounted_logs: Vec<String> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.key)
            .filter(|k| {
                k.starts_with("boot-log-") && k != "boot-log-scroll" && k != "boot-log-rows"
            })
            .collect();
        assert!(
            !mounted_logs.is_empty() && mounted_logs.len() < 120,
            "300-line boot log should lazily mount far fewer than 300 rows, got {}",
            mounted_logs.len()
        );
        assert!(
            mounted_logs.iter().any(|k| k == "boot-log-299"),
            "stick_bottom boot log should mount tail line boot-log-299"
        );
        assert!(
            !mounted_logs.iter().any(|k| k == "boot-log-0"),
            "offscreen head line boot-log-0 must stay unmounted while pinned to bottom"
        );

        // Append more log lines while pinned at bottom -> new tail mounts cleanly.
        for i in 300..310 {
            rt.state.logs.push(LogLine {
                stream: LogStream::Stdout,
                text: format!("boot line {i}: ready check pending"),
            });
        }
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("boot-log-309").is_some());

        // Scroll up inside the boot log viewport, then append lines -> scroll anchor stays stable.
        let (sx, sy) = rt
            .find("boot-log-scroll")
            .expect("boot-log-scroll viewport should be present");
        for _ in 0..12 {
            rt.wheel(sx, sy, 180.0);
            rt.frame(1.0 / 60.0);
        }
        for _ in 0..20 {
            rt.frame(1.0 / 60.0);
        }
        assert_eq!(
            rt.scroll_pinned("boot-log-scroll"),
            Some(false),
            "wheeling up must unpin stick_bottom boot log viewport"
        );

        let scrolled_up_mounted: Vec<String> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.key)
            .filter(|k| {
                k.starts_with("boot-log-") && k != "boot-log-scroll" && k != "boot-log-rows"
            })
            .collect();
        assert!(
            !scrolled_up_mounted.is_empty() && scrolled_up_mounted.len() < 140,
            "scrolled boot log must remain lazily windowed, got {}",
            scrolled_up_mounted.len()
        );

        let anchor_key = rt
            .elements()
            .into_iter()
            .find(|e| {
                e.visible[3] > 0.0
                    && e.key.as_deref().is_some_and(|k| {
                        k.starts_with("boot-log-") && k != "boot-log-scroll" && k != "boot-log-rows"
                    })
            })
            .and_then(|e| e.key)
            .expect("should have a visible anchor log line");
        let before_y = rt
            .presented(&anchor_key)
            .expect("anchor rect before append")
            .0[1];

        for i in 310..325 {
            rt.state.logs.push(LogLine {
                stream: LogStream::Stdout,
                text: format!("boot line {i}: tail append while reading history"),
            });
        }
        rt.invalidate();
        for _ in 0..10 {
            rt.frame(1.0 / 60.0);
        }

        assert_eq!(
            rt.scroll_pinned("boot-log-scroll"),
            Some(false),
            "appending while scrolled up must keep boot log unpinned"
        );
        let after_y = rt
            .presented(&anchor_key)
            .expect("anchor rect after append")
            .0[1];
        assert!(
            (before_y - after_y).abs() < 1.0,
            "scroll_anchor must keep visible boot log line `{anchor_key}` stable ({before_y} vs {after_y})"
        );
        assert_eq!(
            rt.paint_keep_mismatches(),
            0,
            "virtualized boot log must have 0 PaintKeep mismatches"
        );
    }

    #[test]
    fn boot_log_ring_buffer_rotation_keeps_monotonic_keys_version_bump_and_scroll_anchor() {
        use rune::Tx;
        use usine_rune_core::commands::BackendEvent;

        use super::boot_log_version;

        let mut state = AppState::new(PathBuf::from("/tmp/usine-boot-ring"), None);
        state.server.phase = ServerPhase::Starting;
        state.show_logs_in_boot = true;
        let mut tx = Tx::default();
        for i in 0..400u64 {
            state.apply_backend_event(
                BackendEvent::ServerLogLine(LogLine {
                    stream: LogStream::Stdout,
                    text: format!("ring line {i}: startup output"),
                }),
                &mut tx,
            );
        }
        assert_eq!(state.logs.len(), 400);
        assert_eq!(state.log_base_seq, 0);
        let version_at_400 = boot_log_version(&state);

        let mut rt = Runtime::new(state, view, (1280.0, 820.0), Env::new(true, 1.0));
        rt.set_paint_keep_strict(true);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(rt.find("boot-log-399").is_some());

        // Push 25 more lines while pinned to bottom -> ring buffer drains 25 from front,
        // `log_base_seq` advances to 25, version bumps, and monotonic tail key is `boot-log-424`.
        for i in 400..425u64 {
            rt.state.apply_backend_event(
                BackendEvent::ServerLogLine(LogLine {
                    stream: LogStream::Stdout,
                    text: format!("ring line {i}: post-cap output"),
                }),
                &mut tx,
            );
        }
        assert_eq!(rt.state.logs.len(), 400);
        assert_eq!(rt.state.log_base_seq, 25);
        let version_at_425 = boot_log_version(&rt.state);
        assert_ne!(
            version_at_400, version_at_425,
            "ring-buffer rotation must bump boot_log_version"
        );

        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert!(
            rt.find("boot-log-424").is_some(),
            "monotonic tail key boot-log-424 must mount after 425 pushes"
        );
        assert_eq!(rt.paint_keep_mismatches(), 0);

        // Scroll up to read mid-buffer history, then rotate the ring buffer again ->
        // monotonic keys keep `.scroll_anchor()` locked on the visible line.
        let (sx, sy) = rt
            .find("boot-log-scroll")
            .expect("boot-log-scroll viewport");
        for _ in 0..12 {
            rt.wheel(sx, sy, 180.0);
            rt.frame(1.0 / 60.0);
        }
        for _ in 0..20 {
            rt.frame(1.0 / 60.0);
        }
        assert_eq!(rt.scroll_pinned("boot-log-scroll"), Some(false));

        let anchor_key = rt
            .elements()
            .into_iter()
            .find(|e| {
                e.visible[3] > 0.0
                    && e.key.as_deref().is_some_and(|k| {
                        k.starts_with("boot-log-") && k != "boot-log-scroll" && k != "boot-log-rows"
                    })
            })
            .and_then(|e| e.key)
            .expect("visible anchor line before rotation");
        let before_y = rt.presented(&anchor_key).expect("anchor rect before").0[1];

        for i in 425..440u64 {
            rt.state.apply_backend_event(
                BackendEvent::ServerLogLine(LogLine {
                    stream: LogStream::Stdout,
                    text: format!("ring line {i}: rotating while reading"),
                }),
                &mut tx,
            );
        }
        assert_eq!(rt.state.log_base_seq, 40);
        assert_ne!(version_at_425, boot_log_version(&rt.state));
        rt.invalidate();
        for _ in 0..10 {
            rt.frame(1.0 / 60.0);
        }
        let after_y = rt
            .presented(&anchor_key)
            .expect("anchor line must stay mounted with monotonic key after rotation")
            .0[1];
        assert!(
            (before_y - after_y).abs() < 1.0,
            "monotonic keys must keep anchor `{anchor_key}` stable across rotation ({before_y} vs {after_y})"
        );
        assert_eq!(rt.paint_keep_mismatches(), 0);

        // Switching instance resets both `logs` and `log_base_seq`.
        rt.state.reset_instance_state();
        assert!(rt.state.logs.is_empty());
        assert_eq!(rt.state.log_base_seq, 0);
    }
}
