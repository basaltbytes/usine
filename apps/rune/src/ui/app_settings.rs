//! The Settings dialog: the preferences of the app on this computer. The settings of the instance,
//! which every member shares, are in `ui::settings`.

use rune::{Cursor, El, Tx, col};
use rune_kit::{Dialog, Switch};

use crate::commands::{CommandId, ids};
use crate::slots::Entry;
use crate::state::AppState;
use crate::theme::{ThemedOverlay, UsineTheme};
use crate::ui::components::field_row;
use crate::ui::shell;

pub(crate) fn entries() -> Vec<Entry<El>> {
    vec![
        Entry::new("app-badge", |s| {
            switch_row(
                "Show a badge on usine's icon",
                s.app_badge_on(),
                ids::APP_BADGE_TOGGLE,
                &s.theme,
            )
        })
        .at(10)
        .visible(AppState::supports_app_badge),
    ]
}

/// Whether the dialog has something to show. Without it, nothing offers to open the dialog.
pub(crate) fn has_rows(state: &AppState) -> bool {
    state.slots.app_settings.shows_any(state)
}

/// Whether the window shows the dialog. An edit of `config.json` can hide its last row.
pub(crate) fn is_open(state: &AppState) -> bool {
    state.app_settings_open && has_rows(state)
}

pub(crate) fn open(state: &mut AppState) {
    shell::make_room_for_dialog(state);
    state.app_settings_open = true;
}

pub(crate) fn mount(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !is_open(state) {
        return;
    }
    let rows = state.slots.app_settings.contents(state);
    let rows = rows.map(|(id, row)| row.key(format!("app-settings-{id}")));
    Dialog::new("app-settings", "Settings")
        .open(true)
        .fit()
        .body_padded(true)
        .body_scrollable(true)
        .on_close(|s: &mut AppState| s.app_settings_open = false)
        .child(col().w_full().children(rows))
        .mount(theme, overlays);
}

/// A row whose switch runs `command`. A press anywhere on the row moves the switch.
fn switch_row(label: &str, on: bool, command: CommandId, theme: &UsineTheme) -> El {
    let toggle = move |s: &mut AppState, tx: &mut Tx| {
        s.run_command(command.clone(), tx);
    };
    let switch = Switch::new(on)
        .label(label)
        .hide_label()
        .on_toggle_tx(toggle.clone())
        .build(&theme.kit)
        // The dialog's close button comes first, and the dialog opens on its first switch.
        .autofocus();
    field_row(label, None, switch, theme)
        .cursor(Cursor::Pointer)
        .on_press_tx(toggle)
        // The switch is the one control that the keyboard and assistive technology reach.
        .role("group")
        .focusable(false)
}

#[cfg(test)]
mod tests {
    use rune::{Key, KeyEvent, Runtime};

    use crate::state::AppState;
    use crate::ui::tests::shortcut;
    use crate::ui::tests_layout::mount_scene;

    fn press(rt: &mut Runtime<AppState>, event: KeyEvent) {
        rt.key(event);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
    }

    fn shows_dialog(rt: &Runtime<AppState>) -> bool {
        let mut elements = rt.elements().into_iter();
        elements.any(|e| !e.exiting && e.key.as_deref() == Some("app-settings-app-badge"))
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
            let label = "Show a badge on usine's icon";
            assert_eq!(focused(&rt).as_deref(), Some(label), "{scene}");

            press(&mut rt, Key::Text(" ".to_owned()).into());
            assert!(!rt.state.app_badge_on(), "{scene}");
            press(&mut rt, Key::Enter.into());
            assert!(rt.state.app_badge_on(), "{scene}");

            press(&mut rt, Key::Escape.into());
            assert!(!shows_dialog(&rt), "{scene}");
            assert_eq!(focused(&rt), before, "{scene}");
        }
    }

    /// Catches a press on the switch that also counts as one on its row, which moves it back.
    #[test]
    fn a_press_on_the_label_or_on_the_switch_moves_the_switch_once() {
        let (mut rt, _rx) = mount_scene("app-settings", (1360.0, 860.0), |_| {});
        let elements = rt.elements().into_iter();
        let mut rows = elements.filter(|e| e.key.as_deref() == Some("app-settings-app-badge"));
        let row = rows.next().expect("row");
        assert_eq!(row.role, "group");
        let [x, y, w, h] = row.rect;
        for (at, on) in [(x + 20.0, false), (x + w - 10.0, true)] {
            rt.pointer_move(at, y + h / 2.0);
            rt.pointer_down(at, y + h / 2.0);
            rt.pointer_up(at, y + h / 2.0);
            rt.frame(1.0 / 60.0);
            assert_eq!(rt.state.app_badge_on(), on, "{at}");
        }
    }

    /// Catches a shortcut that opens an empty dialog where the app has no preference to offer.
    #[test]
    fn the_shortcut_does_nothing_while_the_dialog_has_no_row() {
        let (mut rt, _rx) = mount_scene("sidebar", (1360.0, 860.0), |state| {
            state.assume_app_badge();
            let layout = serde_json::json!({ "app_settings": [] });
            assert!(state.slots.set_layout(&layout).is_empty());
        });
        press(&mut rt, shortcut(','));
        assert!(!rt.state.app_settings_open);
    }
}
