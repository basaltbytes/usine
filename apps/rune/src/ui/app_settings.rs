//! The Settings dialog: the preferences of the app on this computer. The settings of the instance,
//! which every member shares, are in `ui::settings`.

use rune::{El, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, Select, SelectAppearance, SelectOption,
};
use usine_rune_core::config::FLAGS;

pub(crate) mod computer;

use crate::commands::{CommandId, ids};
use crate::menu_bar::PLACE;
use crate::slots::{Entry, SettingRow};
use crate::state::AppState;
use crate::theme::{ThemedOverlay, UsineTheme};
use crate::ui::components::{SwitchRow, field_row, reveal_current_option, section_heading};
use crate::ui::shell;

/// The space above a section, which its subsections have too.
const SECTION_GAP: f32 = 16.0;

pub(crate) fn entries() -> Vec<Entry<SettingRow>> {
    vec![
        Entry::new("login-item", login_item_row)
            .at(5)
            .visible(AppState::can_open_at_login),
        Entry::new("menu-bar", menu_bar_row).at(7),
        Entry::new("theme", theme_row).at(10),
        Entry::new("app-badge", |s| {
            switch_row(
                "Show a badge on usine's icon",
                s.app_badge_on(),
                ids::APP_BADGE_TOGGLE,
                &s.theme,
            )
        })
        .at(20)
        .visible(AppState::supports_app_badge),
        Entry::new("supervisor", |s| SettingRow::new(computer::section(s)))
            .at(30)
            .visible(computer::is_available),
        Entry::new("experimental", experimental_section).at(40),
    ]
}

fn login_item_row(state: &AppState) -> SettingRow {
    let theme = &state.theme;
    let switch = switch_row(
        "Open at login",
        state.opens_at_login(),
        ids::LOGIN_ITEM_TOGGLE,
        theme,
    );
    if !state.login_off_in_system() {
        return switch;
    }
    if cfg!(target_os = "windows") {
        return with_note(switch, note("Turned off in Windows Settings", theme));
    }
    let open = Button::new("Open System Settings")
        .variant(ButtonVariant::Neutral)
        .control_size(ControlSize::Small)
        .on_press(AppState::open_login_settings)
        .build(&theme.kit)
        .key("app-settings-open-system-settings");
    let line = row()
        .w_full()
        .gap(16.0)
        .justify_between()
        .center_y()
        .child(note("Turned off in System Settings", theme))
        .child(open);
    with_note(switch, line)
}

fn menu_bar_row(state: &AppState) -> SettingRow {
    let theme = &state.theme;
    let label = format!("Show in {PLACE}");
    let switch = switch_row(&label, state.menu_bar_on(), ids::MENU_BAR_TOGGLE, theme);
    if state.lacks_system_tray() {
        with_note(switch, note("This desktop has no system tray", theme))
    } else {
        switch
    }
}

fn note(line: &'static str, theme: &UsineTheme) -> El {
    text(line)
        .font(theme.kit.ty.small)
        .color(theme.colors.text_muted)
}

/// A switch for each experimental feature.
fn experimental_section(state: &AppState) -> SettingRow {
    let theme = &state.theme;
    let switches = FLAGS.iter().map(|flag| {
        let command = ids::EXPERIMENTAL_TOGGLE.on(flag.name());
        SwitchRow::new(flag.label(), state.is_on(*flag), command)
            .autofocus()
            .build(theme)
            .key(format!("experimental-{}", flag.name()))
    });
    let section = col()
        .w_full()
        .child(section_heading("Experimental", None, None, theme))
        .children(switches);
    SettingRow::new(section)
}

/// Puts `line` under a switch, closer to it than to the next one.
fn with_note(mut switch: SettingRow, line: El) -> SettingRow {
    switch.row = col()
        .w_full()
        .child(switch.row)
        .child(row().w_full().pb(8.0).child(line));
    switch
}

/// Whether the dialog has something to show, which the operator's layout decides. Without it,
/// nothing offers to open the dialog.
pub(crate) fn has_rows(state: &AppState) -> bool {
    state.slots.app_settings.shows_any(state)
}

/// Whether the window shows the dialog. An edit of `config.json` can hide its last row.
pub(crate) fn is_open(state: &AppState) -> bool {
    state.app_settings_open && has_rows(state)
}

/// Closes the dialog once its last row is gone, so that it doesn't come back with the row.
pub(crate) fn close_without_rows(state: &mut AppState) {
    state.app_settings_open = is_open(state);
}

pub(crate) fn open(state: &mut AppState) {
    shell::make_room_for_dialog(state);
    state.theme_select.close();
    state.app_settings_open = true;
    state.computers.removing = None;
    state.computers.help = None;
    state.check_agents();
    state.read_login_item();
}

pub(crate) fn mount(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !is_open(state) {
        return;
    }
    let mut floating = Vec::new();
    let rows = state.slots.app_settings.contents(state);
    let rows: Vec<El> = rows
        .map(|(id, setting)| {
            floating.extend(setting.floating);
            setting.row.key(format!("app-settings-{id}"))
        })
        .collect();
    Dialog::new("app-settings", "Settings")
        .open(true)
        .fit()
        .body_padded(true)
        .body_scrollable(true)
        .on_close(|s: &mut AppState| s.app_settings_open = false)
        .child(col().w_full().gap(SECTION_GAP).children(rows))
        .mount(theme, overlays);
    overlays.extend(floating);
}

fn theme_row(state: &AppState) -> SettingRow {
    let themes = state.themes.iter();
    let options = themes.map(|theme| SelectOption::new(theme.id(), theme.name()));
    let key = "app-theme";
    let current = state.themes.active().id();
    let mut list = Vec::new();
    let select = Select::options(key, options)
        .appearance(SelectAppearance::Field)
        .width(200.0)
        .match_trigger_width()
        .label("Theme")
        .current(Some(current))
        .open_state(&state.theme_select, |s: &mut AppState| &mut s.theme_select)
        .on_choose(|s: &mut AppState, id, tx| {
            s.run_command(ids::THEME_SELECT.on(id), tx);
        })
        .build(&state.theme.kit, &mut list)
        .autofocus();
    reveal_current_option(&mut list, key, current);
    SettingRow::new(field_row("Theme", None, select, &state.theme)).floating(list)
}

fn switch_row(label: &str, on: bool, command: CommandId, theme: &UsineTheme) -> SettingRow {
    let row = SwitchRow::new(label, on, command)
        // The dialog's close button comes first, and the dialog opens on its first control.
        .autofocus()
        .build(theme);
    SettingRow::new(row)
}

#[cfg(test)]
mod tests {
    use rune::{Key, KeyEvent, Runtime, rune_json};
    use rune_kit::headless::select_option_key;
    use serde_json::{Value, json};
    use usine_rune_core::commands::{AppCommand, BackendEvent};
    use usine_rune_core::config::{OperatorConfig, Presence, PresenceChange};

    use crate::menu_bar::PLACE;
    use crate::registry::Owner;
    use crate::state::AppState;
    use crate::ui::tests::shortcut;
    use crate::ui::tests_layout::{accessibility_node, mount_scene};

    fn press(rt: &mut Runtime<AppState>, event: KeyEvent) {
        rt.key(event);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }

    fn shows_dialog(rt: &Runtime<AppState>) -> bool {
        let mut elements = rt.elements().into_iter();
        elements.any(|e| !e.exiting && e.key.as_deref() == Some("app-settings-app-badge"))
    }

    fn frame(rt: &mut Runtime<AppState>) {
        rt.invalidate();
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }

    /// The controls of the badge row that assistive technology can press.
    fn pressable(rt: &Runtime<AppState>) -> Vec<[rune_json::Value; 3]> {
        fn collect(node: &rune_json::Value, out: &mut Vec<[rune_json::Value; 3]>) {
            let mut actions = node["actions"].as_array().into_iter().flatten();
            if actions.any(|action| action == "click") {
                out.push(["role", "name", "states"].map(|field| node[field].clone()));
            }
            for child in node["children"].as_array().into_iter().flatten() {
                collect(child, out);
            }
        }
        let mut out = Vec::new();
        collect(&accessibility_node(rt, "app-settings-app-badge"), &mut out);
        out
    }

    fn focused(rt: &Runtime<AppState>) -> Option<String> {
        rt.elements().into_iter().find(|e| e.focused)?.label
    }

    /// Catches a dialog that only a pointer can use, and one that the sign-in screen lacks.
    #[test]
    fn the_keyboard_opens_the_dialog_moves_the_switch_and_closes_it() {
        for scene in ["sidebar", "browser-sign-in"] {
            let (mut rt, _rx) = mount_scene(scene, (1360.0, 860.0), AppState::assume_app_badge);
            press(&mut rt, Key::Tab.into());
            let before = focused(&rt);
            press(&mut rt, shortcut(','));
            assert!(shows_dialog(&rt), "{scene}");
            let label = format!("Show in {PLACE}");
            assert_eq!(focused(&rt), Some(label), "{scene}");

            press(&mut rt, Key::Text(" ".to_owned()).into());
            assert!(!rt.state.menu_bar_on(), "{scene}");
            press(&mut rt, Key::Enter.into());
            assert!(rt.state.menu_bar_on(), "{scene}");

            press(&mut rt, Key::Escape.into());
            assert!(!shows_dialog(&rt), "{scene}");
            assert_eq!(focused(&rt), before, "{scene}");
        }
    }

    /// Catches a choice that leaves the window as it was or is lost at the next start, and a list
    /// that the keyboard can't use, that takes the dialog with it when it closes, or that opens
    /// with the current theme cut off.
    #[test]
    fn a_chosen_theme_shows_at_once_and_is_saved() {
        let (mut rt, mut rx) = mount_scene("app-settings", (1360.0, 860.0), |_| {});
        let canvas = |rt: &Runtime<AppState>| {
            let mut elements = rt.elements().into_iter();
            let dialog = elements.find(|e| e.role == "dialog").expect("dialog");
            dialog.fill
        };
        let before = canvas(&rt);
        // The switch of the icon comes first.
        press(&mut rt, Key::Tab.into());
        let open = || KeyEvent::from(Key::Text(" ".to_owned()));
        press(&mut rt, open());
        assert!(rt.state.theme_select.is_open());
        press(&mut rt, Key::Escape.into());
        assert!(!rt.state.theme_select.is_open() && shows_dialog(&rt));

        while rx.try_recv().is_ok() {}
        press(&mut rt, open());
        press(&mut rt, Key::End.into());
        press(&mut rt, Key::Enter.into());
        assert!(!rt.state.theme_select.is_open() && shows_dialog(&rt));
        assert_ne!(canvas(&rt), before);
        assert_eq!(canvas(&rt), rt.state.theme.colors.canvas);
        let chosen = rt.state.themes.active().id().to_owned();
        let mut sent = std::iter::from_fn(|| rx.try_recv().ok());
        assert!(sent.any(|command| matches!(command, AppCommand::SetTheme(id) if id == chosen)));

        press(&mut rt, open());
        let mut elements = rt.elements().into_iter();
        let option = select_option_key("app-theme", &chosen);
        let last = elements
            .find(|e| e.key.as_deref() == Some(&option))
            .expect("option");
        assert_eq!(last.visible, last.rect);
    }

    /// Catches a palette that opens behind a screen without the shell, or that stays open after the
    /// member loses access, and blocks the shortcut unseen.
    #[test]
    fn a_palette_that_the_window_does_not_show_leaves_the_shortcut_working() {
        for scene in ["first-launch", "browser-sign-in", "sidebar"] {
            let (mut rt, _rx) = mount_scene(scene, (1360.0, 860.0), AppState::assume_app_badge);
            press(&mut rt, shortcut('k'));
            let in_shell = scene == "sidebar";
            assert_eq!(rt.state.palette_open, in_shell, "{scene}");
            if in_shell {
                rt.state.session_loaded = true;
                rt.state.session_permissions.clear();
                frame(&mut rt);
            }
            press(&mut rt, shortcut(','));
            assert!(shows_dialog(&rt), "{scene}");
        }
    }

    /// Catches a press on the switch that also counts as one on its row, which moves it back.
    #[test]
    fn a_press_on_the_label_or_on_the_switch_moves_the_switch_once() {
        let (mut rt, _rx) = mount_scene("app-settings", (1360.0, 860.0), |_| {});
        let elements = rt.elements().into_iter();
        let mut rows = elements.filter(|e| e.key.as_deref() == Some("app-settings-app-badge"));
        let row = rows.next().expect("row");
        let [x, y, w, h] = row.rect;
        for (at, on) in [(x + 20.0, false), (x + w - 10.0, true)] {
            rt.pointer_move(at, y + h / 2.0);
            rt.pointer_down(at, y + h / 2.0);
            rt.pointer_up(at, y + h / 2.0);
            rt.frame(1.0 / 60.0);
            assert_eq!(rt.state.app_badge_on(), on, "{at}");
        }
    }

    /// Catches a row that assistive technology offers as a second, unnamed control.
    #[test]
    fn assistive_technology_presses_only_the_named_switch() {
        let (rt, _rx) = mount_scene("app-settings", (1360.0, 860.0), |_| {});
        let controls = pressable(&rt);
        assert_eq!(controls.len(), 1, "{controls:?}");
        assert_eq!(controls[0][0], "switch");
        assert_eq!(controls[0][1], "Show a badge on usine's icon");
    }

    /// Catches a choice that is lost at the next start, and a saved one that the app ignores.
    #[test]
    fn a_press_saves_the_choice_and_a_loaded_choice_moves_the_switch() {
        let (mut rt, mut rx) = mount_scene("app-settings", (1360.0, 860.0), |_| {});
        let checked = |rt: &Runtime<AppState>| {
            let states = pressable(rt)[0][2].clone();
            states
                .as_array()
                .expect("states")
                .contains(&"checked".into())
        };
        while rx.try_recv().is_ok() {}
        press(&mut rt, Key::Tab.into());
        press(&mut rt, Key::Tab.into());
        press(&mut rt, Key::Text(" ".to_owned()).into());
        assert!(!checked(&rt));
        let mut sent = std::iter::from_fn(|| rx.try_recv().ok());
        assert!(sent.any(|command| matches!(
            command,
            AppCommand::ChangePresence(PresenceChange::AppBadge(false))
        )));

        for app_badge in [true, false] {
            let loaded = BackendEvent::PresenceLoaded(Presence {
                app_badge,
                menu_bar: true,
            });
            rt.update(|s, tx| s.apply_backend_event(loaded, tx));
            frame(&mut rt);
            assert_eq!(checked(&rt), app_badge);
        }
    }

    fn arrange(rt: &mut Runtime<AppState>, layout: Value) {
        let config = OperatorConfig {
            layout,
            ..OperatorConfig::default()
        };
        let loaded = BackendEvent::OperatorConfigLoaded(Ok(config));
        rt.update(|s, tx| s.apply_backend_event(loaded, tx));
        frame(rt);
    }

    /// Catches a dialog that closes at every edit of `config.json` or reload of a script.
    #[test]
    fn the_dialog_stays_open_while_a_row_remains() {
        let (mut rt, _rx) = mount_scene("app-settings", (1360.0, 860.0), |_| {});
        arrange(&mut rt, json!({ "app_settings": ["app-badge"] }));
        assert!(shows_dialog(&rt));
        rt.state.remove_owner(&Owner::Script("acme".to_owned()));
        frame(&mut rt);
        assert!(shows_dialog(&rt));
    }

    /// Catches a dialog that comes back by itself when an edit of `config.json` or a script brings
    /// back its last row.
    #[test]
    fn the_dialog_stays_closed_after_its_last_row_left_and_came_back() {
        let (mut rt, _rx) = mount_scene("app-settings", (1360.0, 860.0), |_| {});
        assert!(shows_dialog(&rt));
        arrange(&mut rt, json!({ "app_settings": [] }));
        assert!(!shows_dialog(&rt));
        arrange(&mut rt, json!({ "app_settings": ["app-badge"] }));
        assert!(!shows_dialog(&rt));

        press(&mut rt, shortcut(','));
        assert!(shows_dialog(&rt));
        arrange(&mut rt, json!({ "app_settings": ["app-badge"] }));
        let acme = Owner::Script("acme".to_owned());
        let hidden = |acme: &Owner, rt: &mut Runtime<AppState>| {
            let entry = super::entries().pop().expect("badge row");
            rt.state
                .slots
                .app_settings
                .unregister(&Owner::App, "app-badge");
            rt.state
                .slots
                .app_settings
                .register_for(acme.clone(), entry);
        };
        hidden(&acme, &mut rt);
        rt.state.remove_owner(&acme);
        frame(&mut rt);
        assert!(!shows_dialog(&rt));
        hidden(&acme, &mut rt);
        frame(&mut rt);
        assert!(!shows_dialog(&rt));
    }

    /// Catches a dialog without rows that takes **Escape** from what the window shows.
    #[test]
    fn escape_passes_a_dialog_whose_rows_are_hidden() {
        let (mut rt, _rx) = mount_scene("app-settings", (1360.0, 860.0), |state| {
            let layout = json!({ "app_settings": [] });
            assert!(state.slots.set_layout(&layout).is_empty());
            state.notification_tray_open = true;
        });
        press(&mut rt, Key::Escape.into());
        assert!(!rt.state.notification_tray_open);
    }

    /// Catches a switch or a command for a badge that Linux can't show, and a dialog that goes away
    /// with them.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_offers_the_settings_without_the_badge() {
        let palette = |rt: &mut Runtime<AppState>, query: &str| {
            press(rt, shortcut('k'));
            rt.state.palette_query = rune::TextEdit::new(query);
            frame(rt);
            let shown = rt.elements().into_iter().filter(|e| !e.exiting);
            let rows = shown.filter(|e| {
                let key = e.key.as_deref();
                key.is_some_and(|key| key.starts_with("palette-item-"))
            });
            let labels: Vec<String> = rows.filter_map(|e| e.label).collect();
            press(rt, shortcut('k'));
            labels
        };
        for supported in [true, false] {
            let (mut rt, _rx) = mount_scene("sidebar", (1360.0, 860.0), |state| {
                if supported {
                    state.assume_app_badge();
                }
            });
            for (title, offered) in [("Settings…", true), ("Hide app badge", supported)] {
                let titles = palette(&mut rt, title);
                let found = titles.iter().any(|found| found == title);
                assert_eq!(found, offered, "{title}: {titles:?}");
            }
            press(&mut rt, shortcut(','));
            assert!(rt.find("app-settings-theme").is_some());
            assert_eq!(shows_dialog(&rt), supported);
        }
    }

    /// Catches a shortcut that opens an empty dialog where the app has no preference to offer.
    #[test]
    fn the_shortcut_does_nothing_while_the_dialog_has_no_row() {
        let (mut rt, _rx) = mount_scene("sidebar", (1360.0, 860.0), |state| {
            state.assume_app_badge();
            let layout = json!({ "app_settings": [] });
            assert!(state.slots.set_layout(&layout).is_empty());
        });
        press(&mut rt, shortcut(','));
        assert!(!rt.state.app_settings_open);
    }
    /// Catches a switch for a copy of the app that the system can't open at login, and a line about
    /// the system that stays once it no longer applies.
    #[test]
    fn each_line_under_a_switch_shows_only_while_it_applies() {
        use rune::login_item::LoginItemStatus;

        let (mut rt, _rx) = mount_scene("app-settings", (1360.0, 860.0), |_| {});
        assert!(rt.find("app-settings-login-item").is_none());
        let system = if cfg!(target_os = "windows") {
            "Turned off in Windows Settings"
        } else {
            "Turned off in System Settings"
        };
        for (status, off) in [
            (LoginItemStatus::RequiresApproval, true),
            (LoginItemStatus::Enabled, false),
        ] {
            rt.state.assume_login_item(status);
            frame(&mut rt);
            let row = accessibility_node(&rt, "app-settings-login-item").to_string();
            assert!(row.contains("checked"), "{row}");
            assert_eq!(row.contains(system), off, "{row}");
        }
        for (shown, line) in [(Some(true), false), (Some(false), true), (None, false)] {
            rt.state.assume_menu_bar(shown);
            frame(&mut rt);
            let row = accessibility_node(&rt, "app-settings-menu-bar").to_string();
            // Windows shows the icon as soon as its taskbar is back.
            let line = line && !cfg!(target_os = "windows");
            assert_eq!(row.contains("no system tray"), line, "{row}");
        }
    }
}
