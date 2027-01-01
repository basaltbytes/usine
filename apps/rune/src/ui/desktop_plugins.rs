//! The **Desktop plugins** dialog: `init.js` and the plugins, whether each runs, and what each
//! adds.

pub(crate) mod create;

use rune::{Cursor, El, Key, KeyEvent, Tx, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant};

use crate::commands::{CommandCall, NEW_PLUGIN, REVEAL_PLUGINS, ids};
use crate::plugins::{AddedCommand, HostedScript, LogLevel, Status};
use crate::state::AppState;
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{
    Callout, Switch, compact_empty_state, dialog_footer, keycaps, panel_card, struck_keycaps,
    surface_card, tone_pill,
};
use crate::ui::shell;

const DIALOG: &str = "desktop-plugins-modal";
const BACK: &str = "desktop-plugins-back";
/// The lines of the log that show without scrolling.
const LOG_HEIGHT: f32 = 180.0;

/// Opens the dialog in place of what floats over the page, on the details of `id` when there is
/// such a script.
pub(crate) fn open(state: &mut AppState, id: &str, tx: &mut Tx) {
    let was_open = state.desktop_plugins.dialog_open;
    shell::make_room_for_dialog(state);
    let host = &mut state.desktop_plugins;
    let detail = host.get(id).map(|script| script.id().to_owned());
    // An open dialog keeps the focus trap, so the focus follows its new content.
    if was_open && detail.is_some() {
        tx.focus(BACK, tx.focus_visible());
    }
    host.dialog_open = true;
    host.detail = detail;
}

fn show_list(state: &mut AppState, tx: &mut Tx) {
    if let Some(id) = state.desktop_plugins.detail.take() {
        tx.focus(row_key(&id), tx.focus_visible());
    }
}

/// Closes the dialog, and the one that creates a plugin. The next time it opens on the list.
pub(crate) fn close(state: &mut AppState) {
    state.desktop_plugins.new_plugin = None;
    state.desktop_plugins.dialog_open = false;
    state.desktop_plugins.detail = None;
}

pub(crate) fn mount(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let host = &state.desktop_plugins;
    if let Some(form) = &host.new_plugin {
        create::mount(form, theme, overlays);
    }
    if !host.dialog_open {
        return;
    }
    let detail = host.detail.as_deref().and_then(|id| host.get(id));
    let body = match detail {
        Some(script) => details(state, script, theme),
        None => list(state, theme),
    };
    let mut dialog = Dialog::new(DIALOG, "Desktop plugins")
        .open(true)
        .fit()
        .body_padded(true)
        .body_scrollable(true)
        .on_close(close)
        .child(body);
    if detail.is_none() {
        dialog = dialog.footer(dialog_footer(vec![new_plugin_button(theme)]));
    }
    dialog.mount(theme, overlays);
}

fn new_plugin_button(theme: &UsineTheme) -> El {
    Button::new(NEW_PLUGIN)
        .icon(&icons::PLUS)
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::DESKTOP_PLUGINS_NEW, tx);
        })
        .build(&theme.kit)
        .key("desktop-plugins-new")
}

fn row_key(id: &str) -> String {
    format!("desktop-plugin-{id}")
}

fn list(state: &AppState, theme: &UsineTheme) -> El {
    let scripts = state.desktop_plugins.listed();
    if scripts.is_empty() {
        if !state.desktop_plugins.is_loaded() {
            return compact_empty_state(Status::Loading.label(), theme);
        }
        return col()
            .w_full()
            .gap(12.0)
            .items_start()
            .child(compact_empty_state("No plugins", theme))
            .child(
                Button::new(REVEAL_PLUGINS)
                    .icon(&icons::FOLDER)
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Regular)
                    .on_press(|s: &mut AppState, tx: &mut Tx| {
                        s.run_command(ids::DESKTOP_PLUGINS_REVEAL, tx);
                    })
                    .build(&theme.kit)
                    .key("desktop-plugins-reveal"),
            );
    }
    let keys: Vec<String> = scripts.iter().map(|script| row_key(script.id())).collect();
    let rows = scripts.iter().enumerate().map(|(place, script)| {
        let above = place.checked_sub(1).and_then(|at| keys.get(at)).cloned();
        let below = keys.get(place + 1).cloned();
        script_row(script, (above, below), place == 0, theme)
    });
    col()
        .key("desktop-plugins-list")
        .role("list")
        .label("Desktop plugins")
        .w_full()
        .gap(6.0)
        .children(rows)
}

fn script_row(
    script: &HostedScript,
    (above, below): (Option<String>, Option<String>),
    first: bool,
    theme: &UsineTheme,
) -> El {
    let id = script.id().to_owned();
    let status = script.status();
    let mut label = script.name().to_owned();
    if let Some(version) = script.version() {
        label = format!("{label}, {version}");
    }
    let opened = id.clone();
    let toggled = id.clone();
    let mut select = row()
        .key(row_key(&id))
        .role("button")
        .label(format!("{label}, {}", status.label()))
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .px(8.0)
        .py(8.0)
        .gap(12.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .cursor(Cursor::Pointer)
        .hover(theme.colors.hover_subtle)
        .focusable(true)
        .focus_ring(2.0, -2.0, theme.kit.c.border_focus)
        .child(glyph(script, theme))
        .child(name(script, theme))
        .child(status_mark(status, theme))
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::DESKTOP_PLUGINS_OPEN.on(opened.as_str()), tx);
        })
        .on_key(move |s: &mut AppState, ev: &KeyEvent, tx: &mut Tx| {
            let mods = &ev.mods;
            if mods.cmd || mods.ctrl || mods.alt || mods.logo || mods.shift {
                return false;
            }
            let next = match &ev.key {
                Key::Up => &above,
                Key::Down => &below,
                Key::Enter => {
                    return s.run_command(ids::DESKTOP_PLUGINS_OPEN.on(toggled.as_str()), tx);
                }
                Key::Text(typed) if typed == " " => {
                    return s.run_command(ids::DESKTOP_PLUGINS_TOGGLE.on(toggled.as_str()), tx);
                }
                _ => return false,
            };
            if let Some(next) = next {
                tx.focus(next.as_str(), true);
            }
            true
        });
    if first {
        select = select.autofocus();
    }
    panel_card(row(), theme)
        .key(format!("desktop-plugin-row-{id}"))
        .role("listitem")
        .w_full()
        .pr(12.0)
        .gap(8.0)
        .center_y()
        .child(select)
        .child(switch(script, theme))
}

fn glyph(script: &HostedScript, theme: &UsineTheme) -> El {
    let glyph = if script.is_users() {
        &icons::CODE
    } else {
        &icons::PLUG
    };
    icon(glyph, 15.0)
        .color(theme.colors.text_muted)
        .shrink_by(0.0)
        .a11y_hidden()
}

/// The name of a script, and its version.
fn name(script: &HostedScript, theme: &UsineTheme) -> El {
    let version = script.version().map(|version| {
        text(version.to_owned())
            .font(theme.mono_sm())
            .color(theme.colors.text_muted)
            .truncate()
            .shrink()
    });
    row()
        .gap(8.0)
        .center_y()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .child(
            text(script.name().to_owned())
                .font(theme.kit.ty.ui_medium)
                .color(theme.colors.text)
                .truncate()
                .shrink()
                .min_w(0.0),
        )
        .children(version)
}

fn status_mark(status: Status, theme: &UsineTheme) -> El {
    let label = status.label();
    let tone = match status {
        Status::Error => theme.colors.run_failed,
        Status::NotCompatible => theme.colors.warning,
        Status::On => theme.colors.run_succeeded,
        Status::Off | Status::Loading => theme.colors.text_muted,
    };
    tone_pill(label, tone, theme).shrink_by(0.0)
}

fn switch(script: &HostedScript, theme: &UsineTheme) -> El {
    let id = script.id().to_owned();
    Switch::new(script.name(), script.is_on())
        .on_toggle_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::DESKTOP_PLUGINS_TOGGLE.on(id.as_str()), tx);
        })
        .build(theme)
        .key(format!("desktop-plugin-switch-{}", script.id()))
}

fn details(state: &AppState, script: &HostedScript, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let id = script.id().to_owned();
    let back = IconButton::new(&icons::ARROW_LEFT)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Back to the list")
        .on_press(show_list)
        .build(k)
        .key(BACK)
        .autofocus();
    let reload = Button::new("Reload")
        .icon(&icons::REFRESH)
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::DESKTOP_PLUGINS_RELOAD.on(id.as_str()), tx);
        })
        .build(k)
        .key("desktop-plugins-reload");
    let header = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(back)
        .child(name(script, theme))
        .child(status_mark(script.status(), theme))
        .child(reload)
        .child(switch(script, theme));

    let mut body = col()
        .key(format!("desktop-plugin-details-{}", script.id()))
        // Escape goes back to the list before it closes the dialog.
        .on_escape(show_list)
        .w_full()
        .gap(16.0)
        .child(header);
    if let Some(problem) = script.problem() {
        let copied = problem.clone();
        let copy = Button::new("Copy error")
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .on_press(move |_: &mut AppState, tx: &mut Tx| tx.copy(copied.clone()))
            .build(k)
            .key("desktop-plugins-copy-error");
        let problem = Callout::danger().role("status").description(problem);
        body = body.child(problem.action(copy).build(k).key("desktop-plugins-problem"));
    }

    let host = &state.desktop_plugins;
    let commands = host.commands_of(script.id()).into_iter().map(|command| {
        let key = key_of(state, &command, theme);
        added_row(&command.id, Some(command.title), key, theme)
    });
    let commands: Vec<El> = commands.collect();
    let entries = host.entries_of(script.id()).into_iter();
    let entries: Vec<El> = entries
        .map(|id| added_row(&id, None, None, theme))
        .collect();
    let pages = host.pages_of(script.id()).into_iter();
    let pages: Vec<El> = pages
        .map(|page| added_row(&page.id, Some(page.title), None, theme))
        .collect();
    for (title, rows) in [
        ("Commands", commands),
        ("Status bar", entries),
        ("Pages", pages),
    ] {
        if !rows.is_empty() {
            let card = panel_card(col(), theme)
                .w_full()
                .padding(4.0)
                .children(rows);
            body = body.child(section(title, Vec::new(), card, theme));
        }
    }
    body.child(logs(script, theme))
}

/// The key that runs `command`. Without one, a key that it asks for and another command has.
fn key_of(state: &AppState, command: &AddedCommand, theme: &UsineTheme) -> Option<El> {
    if let Some(chord) = state.chord(CommandCall::from(command.id.as_str())) {
        return Some(keycaps(chord, theme).key("keycaps"));
    }
    command.keys.iter().find_map(|chord| {
        let used_by = state.command_on(chord)?;
        Some(struck_keycaps(*chord, &used_by, theme))
    })
}

fn small_button(label: &str) -> Button {
    Button::new(label.to_owned())
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
}

fn section(title: &str, actions: Vec<El>, body: El, theme: &UsineTheme) -> El {
    let title = text(title.to_owned())
        .role("heading")
        .font(theme.kit.ty.small_medium)
        .color(theme.colors.text_secondary);
    col()
        .w_full()
        .gap(6.0)
        .child(
            row()
                .w_full()
                .h(24.0)
                .gap(4.0)
                .center_y()
                .child(title)
                .child(rune::spacer())
                .children(actions),
        )
        .child(body)
}

/// A command, an entry, or a page of a script, with the ID that `config.json` uses.
fn added_row(id: &str, title: Option<String>, key: Option<El>, theme: &UsineTheme) -> El {
    let shown_id = text(id.to_owned())
        .font(theme.mono_sm())
        .color(theme.colors.text_muted)
        .truncate();
    let title = title.map(|title| {
        text(title)
            .font(theme.kit.ty.ui)
            .color(theme.colors.text)
            .truncate()
    });
    let copied = id.to_owned();
    let copy = small_button("Copy ID")
        .on_press(move |_: &mut AppState, tx: &mut Tx| tx.copy(copied.clone()))
        .build(&theme.kit)
        .description(id.to_owned())
        .key(format!("desktop-plugins-copy-{id}"));
    row()
        .key(format!("desktop-plugins-added-{id}"))
        .w_full()
        .px(8.0)
        .py(4.0)
        .gap(12.0)
        .center_y()
        .child(
            col()
                .gap(2.0)
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .children(title)
                .child(shown_id),
        )
        .children(key)
        .child(copy)
}

fn logs(script: &HostedScript, theme: &UsineTheme) -> El {
    let k = &theme.kit;
    let lines = script.log();
    if lines.is_empty() {
        return section(
            "Logs",
            Vec::new(),
            compact_empty_state("No logs yet", theme),
            theme,
        );
    }
    let all = lines.iter().map(|line| match line.repeats() {
        Some(repeats) => format!("{} ({repeats})", line.text),
        None => line.text.clone(),
    });
    let all = all.collect::<Vec<_>>().join("\n");
    let copy = small_button("Copy logs")
        .on_press(move |_: &mut AppState, tx: &mut Tx| tx.copy(all.clone()))
        .build(k)
        .key("desktop-plugins-copy-logs");
    let id = script.id().to_owned();
    let clear = small_button("Clear")
        .on_press(move |s: &mut AppState| s.desktop_plugins.clear_log(&id))
        .build(k)
        .key("desktop-plugins-clear-logs");
    let shown = lines.into_iter().map(|line| {
        let color = match line.level {
            LogLevel::Info => theme.colors.text_secondary,
            LogLevel::Warn => theme.ink(theme.colors.warning),
            LogLevel::Error => theme.ink(theme.colors.run_failed),
        };
        let repeats = line.repeats().map(|repeats| {
            text(repeats)
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
        });
        let words = text(line.text).font(theme.mono_sm()).color(color);
        row()
            .w_full()
            .gap(8.0)
            .child(words.wrap_anywhere().grow(1.0).min_w(0.0))
            .children(repeats)
    });
    let shown = surface_card(col(), theme)
        .key("desktop-plugins-log")
        .w_full()
        .max_h(LOG_HEIGHT)
        .scroll(rune::ScrollSpec { stick_bottom: true })
        .child(col().w_full().padding(8.0).gap(4.0).children(shown));
    section("Logs", vec![copy, clear], shown, theme)
}
