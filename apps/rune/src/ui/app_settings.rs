//! **App settings** (`Route::AppSettings`): the preferences of the app on this computer. The settings
//! of the instance, which every member shares, are in `ui::settings`.

use rune::{El, col, el, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Select, SelectAppearance, SelectOption};
use usine_rune_core::config::FLAGS;

pub(crate) mod computer;

use crate::commands::{CommandId, ids};
use crate::menu_bar::PLACE;
use crate::slots::{Entry, SettingRow, SettingSection};
use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    SwitchRow, compact_empty_state, field_row, page_heading, reveal_current_option,
};
use crate::ui::conversations::runs_on;
use crate::ui::settings::editor::{settings_card, settings_page};
use crate::ui::shell;

/// The key of the page's scrolling area.
pub(crate) const SCROLL: &str = "app-settings-scroll";
const TITLE: &str = "App settings";
const ROW_GAP: f32 = 8.0;
/// The space in **Back** before its icon, which lines up with the title.
const BACK_PADDING: f32 = 14.0;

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
        Entry::new("supervisor", |s| {
            let mut menu = Vec::new();
            runs_on::mount_default_menu(s, &s.theme, &mut menu);
            SettingRow::new(computer::section(s))
                .section(SettingSection::Supervisor)
                .floating(menu)
        })
        .at(30)
        .visible(computer::is_available),
        Entry::new("experimental", experimental_row).at(40),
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
fn experimental_row(state: &AppState) -> SettingRow {
    let theme = &state.theme;
    let switches = FLAGS.iter().map(|flag| {
        let command = ids::EXPERIMENTAL_TOGGLE.on(flag.name());
        SwitchRow::new(flag.label(), state.is_on(*flag), command)
            .build(theme)
            .key(format!("experimental-{}", flag.name()))
    });
    SettingRow::new(col().w_full().children(switches)).section(SettingSection::Experimental)
}

/// Puts `line` under a switch, closer to it than to the next one.
fn with_note(mut switch: SettingRow, line: El) -> SettingRow {
    switch.row = col()
        .w_full()
        .child(switch.row)
        .child(row().w_full().pb(8.0).child(line));
    switch
}

/// Whether the page has something to show, which the operator's layout decides. Without it, nothing
/// offers to open the page.
pub(crate) fn has_rows(state: &AppState) -> bool {
    state.slots.app_settings.shows_any(state)
}

/// Whether the window shows the page, in the shell or in place of a screen without it.
pub(crate) fn is_open(state: &AppState) -> bool {
    if shell::shows_shell(state) {
        state.route == Route::AppSettings
    } else {
        state.app_settings_cover
    }
}

/// Renders `Route::AppSettings`.
pub(crate) fn view(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) -> El {
    let mut sections: Vec<(SettingSection, Vec<El>)> = Vec::new();
    for (id, setting) in state.slots.app_settings.contents(state) {
        overlays.extend(setting.floating);
        let row = setting.row.key(format!("app-settings-{id}"));
        match sections.iter_mut().find(|(of, _)| *of == setting.section) {
            Some((_, rows)) => rows.push(row),
            None => sections.push((setting.section, vec![row])),
        }
    }
    let none = sections.is_empty().then(|| {
        compact_empty_state("The layout in config.json leaves out every setting.", theme)
            .key("app-settings-empty")
    });
    let cards = sections.into_iter().map(|(section, rows)| {
        let body = col().w_full().gap(ROW_GAP).children(rows);
        settings_card(section.title(), None, None, body, theme).key(section.key())
    });
    let content = col()
        .key("app-settings-content")
        .child(page_heading(text(TITLE), None, None, None, theme))
        .children(none)
        .children(cards);
    settings_page(state, SCROLL, content, theme)
}

/// The page in the whole window, with a way back to the screen without the shell that it covers.
pub(crate) fn cover_view(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) -> El {
    let back = Button::new("Back")
        .icon(&icons::ARROW_LEFT)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut AppState| s.app_settings_cover = false)
        .build(&theme.kit)
        .key("app-settings-back");
    col()
        .key("app-settings-screen")
        .w_full()
        .h_full()
        .fill(theme.colors.canvas)
        .child(el().w_full().h(36.0).window_drag())
        .child(
            row()
                .w_full()
                .pl(theme.layout.page_pad_x - BACK_PADDING)
                .child(back),
        )
        .child(view(state, theme, overlays))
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
        .build(&state.theme.kit, &mut list);
    reveal_current_option(&mut list, key, current);
    SettingRow::new(field_row("Theme", None, select, &state.theme)).floating(list)
}

fn switch_row(label: &str, on: bool, command: CommandId, theme: &UsineTheme) -> SettingRow {
    SettingRow::new(SwitchRow::new(label, on, command).build(theme))
}

#[cfg(test)]
mod tests {
    use rune::{Key, KeyEvent, Runtime, rune_json};
    use rune_kit::headless::select_option_key;
    use serde_json::{Value, json};
    use usine_rune_core::commands::{AppCommand, BackendEvent, ServerPhase, ServerSnapshot};
    use usine_rune_core::config::{
        ConnectionKind, OperatorConfig, Presence, PresenceChange, SavedConnection,
    };

    use crate::menu_bar::PLACE;
    use crate::registry::Owner;
    use crate::slots::{Entry, SettingRow, SettingSection};
    use crate::state::{AppState, Route};
    use crate::ui::shell::PAGE;
    use crate::ui::tests::shortcut;
    use crate::ui::tests_layout::{accessibility_node, mount_scene};

    fn press(rt: &mut Runtime<AppState>, event: KeyEvent) {
        rt.key(event);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }

    fn shows(rt: &Runtime<AppState>, key: &str) -> bool {
        let mut elements = rt.elements().into_iter();
        elements.any(|e| !e.exiting && e.key.as_deref() == Some(key))
    }

    /// Whether the window shows the page with the row of the badge.
    fn shows_page(rt: &Runtime<AppState>) -> bool {
        shows(rt, "page-title") && shows(rt, "app-settings-app-badge")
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

    /// Catches settings that open in a dialog over the page, or under the name of another page.
    #[test]
    fn settings_open_as_a_page_in_the_page_area() {
        let (mut rt, _rx) = mount_scene("sidebar", (1360.0, 860.0), AppState::assume_app_badge);
        press(&mut rt, shortcut(','));
        assert_eq!(rt.state.route, Route::AppSettings);
        assert!(shows_page(&rt));
        let elements = rt.elements();
        assert!(elements.iter().all(|e| e.role != "dialog"));
        let title = accessibility_node(&rt, "page-title");
        assert_eq!(title["name"], "App settings");
        let area = elements.iter().find(|e| e.key.as_deref() == Some(PAGE));
        let area = &area.expect("page area").path;
        let row = elements
            .iter()
            .find(|e| e.key.as_deref() == Some("app-settings-app-badge"));
        assert!(row.expect("row").path.starts_with(area));
        assert!(!shows(&rt, "app-settings-back"));
    }

    /// Catches a start screen without the settings, one that they never give back or that loses what
    /// the operator typed, and a page there that only a pointer can use.
    #[test]
    fn a_screen_without_the_shell_shows_the_page_until_back_or_escape() {
        for scene in ["browser-sign-in", "first-launch", "version-mismatch"] {
            let (mut rt, _rx) = mount_scene(scene, (1360.0, 860.0), |state| {
                state.assume_app_badge();
                state.connections_modal_open = false;
                state.add_remote_name = rune::TextEdit::new("Production");
            });
            let texts = |rt: &Runtime<AppState>| {
                let shown = rt.elements().into_iter().filter(|e| !e.exiting);
                shown.filter_map(|e| e.text).collect::<Vec<_>>()
            };
            let before = texts(&rt);
            press(&mut rt, shortcut(','));
            assert!(shows_page(&rt), "{scene}");
            assert!(!shows(&rt, "sidebar-toggle"), "{scene}");

            press(&mut rt, Key::Tab.into());
            assert_eq!(focused(&rt).as_deref(), Some("Back"), "{scene}");
            press(&mut rt, Key::Tab.into());
            let label = format!("Show in {PLACE}");
            assert_eq!(focused(&rt), Some(label), "{scene}");
            press(&mut rt, Key::Text(" ".to_owned()).into());
            assert!(!rt.state.menu_bar_on(), "{scene}");

            rt.click("app-settings-back");
            frame(&mut rt);
            assert!(!shows_page(&rt), "{scene}");
            assert_eq!(texts(&rt), before, "{scene}");
            press(&mut rt, shortcut(','));
            press(&mut rt, Key::Escape.into());
            assert_eq!(texts(&rt), before, "{scene}");
        }
    }

    /// Catches settings that close by themselves once the app is connected.
    #[test]
    fn the_page_stays_open_when_the_shell_takes_the_place_of_the_start_screen() {
        for tabs in [true, false] {
            let (mut rt, mut rx) = mount_scene("first-launch", (1360.0, 860.0), |state| {
                state.assume_app_badge();
                if tabs {
                    state.show_tabs();
                }
            });
            rt.click("first-launch-open-default-btn");
            let folder = std::iter::from_fn(|| rx.try_recv().ok()).find_map(|sent| match sent {
                AppCommand::AddLocalConnection { instance_dir, .. } => Some(instance_dir),
                _ => None,
            });
            let folder = folder.expect("the folder to open");
            press(&mut rt, shortcut(','));
            let connection = SavedConnection {
                id: "local".to_owned(),
                name: "usine".to_owned(),
                kind: ConnectionKind::Local {
                    instance_dir: folder.clone(),
                },
                last_used_at: None,
                computer: None,
            };
            let connected = BackendEvent::ConnectionsUpdated {
                active_connection_id: Some(connection.id.clone()),
                running_connection_id: Some(connection.id.clone()),
                connections: vec![connection],
                keychain_status: rt.state.keychain_status.clone(),
            };
            rt.update(|s, tx| s.apply_backend_event(connected, tx));
            frame(&mut rt);
            assert!(shows_page(&rt) && shows(&rt, "app-settings-back"));
            let mut server = ServerSnapshot::idle(folder);
            server.phase = ServerPhase::Ready;
            let ready = BackendEvent::ServerStatusChanged(server);
            rt.update(|s, tx| s.apply_backend_event(ready, tx));
            frame(&mut rt);
            assert_eq!(rt.state.route, Route::AppSettings);
            assert!(shows_page(&rt) && !shows(&rt, "app-settings-back"));

            // The start screen doesn't open on the settings again.
            rt.state.signed_out = true;
            frame(&mut rt);
            assert!(!shows_page(&rt));
        }
    }

    /// Catches a member without access to a project who can't change the app.
    #[test]
    fn a_member_without_a_project_can_open_the_page() {
        let (mut rt, _rx) = mount_scene("sidebar", (1360.0, 860.0), |state| {
            state.assume_app_badge();
            state.session_loaded = true;
            state.session_permissions.clear();
        });
        press(&mut rt, shortcut(','));
        assert!(shows_page(&rt));
    }

    /// Catches a choice that leaves the window as it was or is lost at the next start, and a list
    /// that the keyboard can't use, that stays open over the next page, or that opens with the
    /// current theme cut off.
    #[test]
    fn a_chosen_theme_shows_at_once_and_is_saved() {
        let (mut rt, mut rx) = mount_scene("app-settings", (1360.0, 860.0), |_| {});
        let surface = |rt: &Runtime<AppState>| {
            let mut elements = rt.elements().into_iter();
            let key = Some(SettingSection::General.key());
            elements
                .find(|e| e.key.as_deref() == key)
                .expect("card")
                .fill
        };
        let before = surface(&rt);
        for _ in 0..200 {
            if focused(&rt).as_deref() == Some("Theme") {
                break;
            }
            press(&mut rt, Key::Tab.into());
        }
        assert_eq!(focused(&rt).as_deref(), Some("Theme"));
        let open = || KeyEvent::from(Key::Text(" ".to_owned()));
        press(&mut rt, open());
        assert!(rt.state.theme_select.is_open());
        press(&mut rt, Key::Escape.into());
        assert!(!rt.state.theme_select.is_open() && shows_page(&rt));

        while rx.try_recv().is_ok() {}
        press(&mut rt, open());
        press(&mut rt, Key::End.into());
        press(&mut rt, Key::Enter.into());
        assert!(!rt.state.theme_select.is_open() && shows_page(&rt));
        assert_ne!(surface(&rt), before);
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
        press(&mut rt, shortcut('k'));
        assert!(!rt.state.theme_select.is_open());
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
            assert!(shows_page(&rt), "{scene}");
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
        rt.click("app-settings-app-badge");
        frame(&mut rt);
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

    /// Catches a page that ignores the operator's layout or the row of a script, that puts two cards
    /// of one section on the page, or that is blank without a row.
    #[test]
    fn the_page_shows_the_rows_of_the_slot() {
        let (mut rt, _rx) = mount_scene("app-settings", (1360.0, 860.0), |_| {});
        let top = |rt: &Runtime<AppState>, key: &str| {
            let ([_, y, _, _], _) = rt.presented(key).unwrap_or_else(|| panic!("missing {key}"));
            y
        };
        let general = SettingSection::General.key();
        let experimental = SettingSection::Experimental.key();
        assert!(top(&rt, general) < top(&rt, experimental));

        let layout = json!({ "app_settings": ["experimental", "app-badge", "...", "theme"] });
        arrange(&mut rt, layout);
        assert!(top(&rt, experimental) < top(&rt, general));
        assert!(top(&rt, "app-settings-app-badge") < top(&rt, "app-settings-menu-bar"));
        assert!(top(&rt, "app-settings-menu-bar") < top(&rt, "app-settings-theme"));
        let elements = rt.elements().into_iter();
        let cards = elements.filter(|e| e.key.as_deref() == Some(general));
        assert_eq!(cards.count(), 1);

        let acme = Owner::Script("acme".to_owned());
        let greeting = Entry::new("greeting", |_| SettingRow::new(rune::text("Hello")));
        let slot = &mut rt.state.slots.app_settings;
        slot.register_for(acme.clone(), greeting);
        frame(&mut rt);
        assert!(top(&rt, "app-settings-greeting") > top(&rt, general));
        rt.state.remove_owner(&acme);
        frame(&mut rt);
        assert!(!shows(&rt, "app-settings-greeting"));

        arrange(&mut rt, json!({ "app_settings": [] }));
        assert_eq!(rt.state.route, Route::AppSettings);
        assert!(shows(&rt, "app-settings-empty") && !shows(&rt, general));
        arrange(&mut rt, json!({ "app_settings": ["app-badge"] }));
        assert!(shows_page(&rt) && !shows(&rt, "app-settings-empty"));
    }

    /// Catches a switch or a command for a badge that Linux can't show, and a page that goes away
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
            for (title, offered) in [("App settings", true), ("Hide app badge", supported)] {
                let titles = palette(&mut rt, title);
                let found = titles.iter().any(|found| found == title);
                assert_eq!(found, offered, "{title}: {titles:?}");
            }
            press(&mut rt, shortcut(','));
            assert!(rt.find("app-settings-theme").is_some());
            assert_eq!(shows_page(&rt), supported);
        }
    }

    /// Catches a shortcut that opens an empty page where the app has no preference to offer.
    #[test]
    fn the_shortcut_does_nothing_while_the_page_has_no_row() {
        let (mut rt, _rx) = mount_scene("sidebar", (1360.0, 860.0), |state| {
            state.assume_app_badge();
            let layout = json!({ "app_settings": [] });
            assert!(state.slots.set_layout(&layout).is_empty());
        });
        press(&mut rt, shortcut(','));
        assert_ne!(rt.state.route, Route::AppSettings);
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
