//! Status bar across the bottom of the signed-in shell. It draws the items of the `status_bar`
//! slot.

mod entries;

pub(crate) use entries::{can_open, connection_status, entries};

use rune::{Color, Cursor, El, Icon, Tx, col, el, icon, row, text};

use crate::commands::OpensPage;
use crate::slots::{Mark, StatusItem, Tone};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{slot_bars, with_shortcut_help};

pub(crate) const HEIGHT: f32 = 24.0;

/// Places the status bar under `split`, which keeps the rest of the window's height.
pub(super) fn under(state: &AppState, split: El) -> El {
    col()
        .key("shell-frame")
        .w_full()
        .h_full()
        .child(
            el().key("shell-split")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .child(split),
        )
        .child(view(state, &state.theme))
}

fn view(state: &AppState, theme: &UsineTheme) -> El {
    let items = state.slots.status_bar.contents(state);
    row()
        .key("status-bar")
        .role("group")
        .label("Status bar")
        .w_full()
        .h(HEIGHT)
        .shrink_by(0.0)
        .px(6.0)
        .gap(2.0)
        .center_y()
        .fill(theme.colors.sunken)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .border_layout()
        .children(items.map(|(id, content)| item(state, id, content, theme)))
}

fn item(state: &AppState, id: &str, item: StatusItem, theme: &UsineTheme) -> El {
    let StatusItem {
        text: words,
        detail,
        mark,
        tone,
        label,
        tooltip,
        opens_chooser,
        press,
    } = item;
    let label = label.unwrap_or_else(|| match &detail {
        Some(detail) => format!("{words}, {detail}"),
        None => words.clone(),
    });
    let mut line = row()
        .key(format!("status-{id}"))
        .label(label)
        .h(20.0)
        .px(7.0)
        .gap(6.0)
        .center_y()
        .radius(theme.kit.radius.xs);
    line = if detail.is_some() {
        line.shrink().min_w(0.0)
    } else {
        line.shrink_by(0.0)
    };
    if let Some(tooltip) = tooltip {
        line = line.help(tooltip);
    }
    line = match press {
        Some(command) => {
            let chord = state.chord(command.clone());
            let button = line
                .role("button")
                .hover_group()
                .hover(theme.colors.hover_strong)
                .cursor(Cursor::Pointer)
                .focusable(true)
                .press_on_return()
                // The bar is barely taller than the item, so a ring around it would be cut.
                .focus_ring(2.0, -2.0, theme.kit.c.border_focus)
                .opens_page(command.clone())
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    s.run_command(command.clone(), tx);
                });
            with_shortcut_help(button, chord)
        }
        None => line.role("group"),
    };

    let words = text(words).group_color(theme.colors.text).shrink_by(0.0);
    let words = match (&detail, tone) {
        // Set apart from the muted detail after it.
        (Some(_), Tone::Neutral) => words
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text_secondary),
        (Some(_), tone) => words
            .font(theme.kit.ty.small_medium)
            .color(theme.ink(color(tone, theme))),
        (None, tone) => words
            .font(theme.tabular_xs())
            .color(theme.ink(color(tone, theme))),
    };
    line.children(mark.and_then(|mark| draw_mark(mark, theme)))
        .child(words)
        .children(detail.map(|detail| {
            text(detail)
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.text_muted))
                .group_color(theme.colors.text)
                .truncate()
                .shrink()
                .min_w(0.0)
        }))
        .children(opens_chooser.then(|| glyph(&icons::CHEVRON_UP_DOWN, theme)))
}

fn color(tone: Tone, theme: &UsineTheme) -> Color {
    match tone {
        Tone::Neutral => theme.colors.text_muted,
        Tone::Good => theme.colors.run_succeeded,
        Tone::Waiting => theme.colors.run_waiting,
        Tone::Attention => theme.colors.needs_you,
        Tone::Bad => theme.colors.run_failed,
    }
}

fn draw_mark(mark: Mark, theme: &UsineTheme) -> Option<El> {
    match mark {
        Mark::Dot(tone) => Some(
            el().size(8.0, 8.0)
                .radius(999.0)
                .shrink_by(0.0)
                .fill(color(tone, theme))
                .a11y_hidden(),
        ),
        Mark::Icon(icon) => Some(glyph(icon, theme)),
        Mark::Meter { used, capacity } => slot_bars(used, capacity, theme),
    }
}

fn glyph(glyph: &'static Icon, theme: &UsineTheme) -> El {
    icon(glyph, 13.0)
        .color(theme.colors.text_muted)
        .group_color(theme.colors.text)
        .shrink_by(0.0)
        .a11y_hidden()
}

#[cfg(test)]
mod tests {
    use rune::{Key, KeyEvent, Mods, Runtime};
    use usine_rune_core::api::types::{DeskView, FactoryOverview};
    use usine_rune_core::commands::BackendEvent;

    use crate::state::{AppState, Route};
    use crate::ui::tests_layout;

    fn mount(scene: &str, tweak: impl FnOnce(&mut AppState)) -> Runtime<AppState> {
        tests_layout::mount_scene(scene, (1360.0, 860.0), tweak).0
    }

    fn rect(rt: &Runtime<AppState>, key: &str) -> [f32; 4] {
        rt.elements()
            .into_iter()
            .find(|element| element.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("`{key}` should show"))
            .rect
    }

    #[test]
    fn items_open_their_page() {
        let mut rt = mount("workers", |s| s.desk.usage.tokens = 1_000);
        rt.click("status-usage");
        assert_eq!(rt.state.route, Route::Overview);
        rt.click("status-slots");
        assert_eq!(rt.state.route, Route::Workers);
        rt.click("status-needs-you");
        assert_eq!(rt.state.route, Route::Overview);
        rt.click("status-slots");
        assert_eq!(rt.state.route, Route::Workers);
        rt.click("status-running");
        assert_eq!(rt.state.route, Route::Overview);
        rt.click("status-connection");
        assert!(rt.state.connections_modal_open);
    }

    /// Catches an item that Tab skips, or that ignores one of the two keys that press a button.
    #[test]
    fn the_keyboard_reaches_and_activates_an_item() {
        let press = |rt: &mut Runtime<AppState>, key| {
            rt.key(KeyEvent {
                key,
                mods: Mods::default(),
            });
            rt.frame(1.0 / 60.0);
        };
        for key in [Key::Enter, Key::Text(" ".to_owned())] {
            let mut rt = mount("workers", |s| s.desk.usage.tokens = 1_000);
            let reached = (0..200).any(|_| {
                press(&mut rt, Key::Tab);
                let focused = rt.elements().into_iter().find(|e| e.focused);
                focused.is_some_and(|e| e.key.as_deref() == Some("status-usage"))
            });
            assert!(reached, "Tab does not reach the status bar");
            assert_eq!(rt.state.route, Route::Workers);
            press(&mut rt, key.clone());
            assert_eq!(rt.state.route, Route::Overview, "{key:?}");
        }
    }

    #[test]
    fn items_do_not_show_for_users_who_cannot_open_their_page() {
        let member = mount("overview-stats", |s| {
            for grant in &mut s.session_permissions {
                grant.permission = "read".to_owned();
            }
            s.desk.usage.tokens = 1_000;
        });
        assert!(member.find("status-running").is_some());
        assert!(member.find("status-usage").is_some());
        assert!(member.find("status-slots").is_none(), "Workers needs admin");

        let essential = mount("overview-stats", |s| {
            if let Some(FactoryOverview::Ready { web_pages, .. }) = s.overview.as_mut() {
                *web_pages = "essential".to_owned();
            }
        });
        assert!(essential.find("status-running").is_some());
        assert!(essential.find("status-slots").is_none());

        let without_access = mount("no-project-access", |_| {});
        assert!(without_access.find("status-connection").is_some());
        assert!(without_access.find("status-running").is_none());
        assert!(without_access.find("status-needs-you").is_none());
    }

    /// Catches a partial cost shown as the total, a total shown as partial because the usage of a
    /// run couldn't be read, and a cost that stays after the last run ends.
    #[test]
    fn an_unpriced_run_makes_the_cost_a_minimum_until_the_last_run_ends() {
        let label = |rt: &Runtime<AppState>| {
            let mut shown = rt.elements().into_iter().filter(|e| !e.exiting);
            shown
                .find(|e| e.key.as_deref() == Some("status-usage"))?
                .label
        };
        let desk = |rt: &mut Runtime<AppState>, change: fn(&mut DeskView)| {
            let mut desk = rt.state.desk.clone();
            change(&mut desk);
            rt.update(|s, tx| s.apply_backend_event(BackendEvent::DeskLoaded(desk), tx));
            rt.settle_all();
            rt.frame(1.0 / 60.0);
        };
        let mut rt = mount("status-bar-usage", |_| {});
        let total = "~$3.42, 1.24M tokens, 2 running runs";
        assert_eq!(label(&rt).as_deref(), Some(total));

        desk(&mut rt, |desk| {
            desk.usage.measured = 1;
            desk.usage.cost.as_mut().expect("cost").priced = 1;
        });
        let without_unread = "~$3.42, 1.24M tokens, 1 running run";
        assert_eq!(label(&rt).as_deref(), Some(without_unread));

        desk(&mut rt, |desk| {
            desk.usage.measured = 2;
            desk.usage.cost.as_mut().expect("cost").estimate = false;
        });
        let minimum = "at least $3.42, 1.24M tokens, 2 running runs";
        assert_eq!(label(&rt).as_deref(), Some(minimum));

        desk(&mut rt, |desk| {
            desk.running.clear();
            desk.usage = Default::default();
        });
        assert_eq!(label(&rt), None);
    }

    /// Catches usage that shows to a member without Overview, before a run reports tokens, or
    /// after the last run ended.
    #[test]
    fn usage_needs_overview_a_running_run_and_tokens() {
        type Change = fn(&mut AppState);
        let cases: [(&str, bool, Change); 4] = [
            ("as it is", true, |_| {}),
            ("no access", false, |s| s.session_permissions.clear()),
            ("no run", false, |s| s.desk.running.clear()),
            ("no tokens", false, |s| s.desk.usage.tokens = 0),
        ];
        for (case, shows, change) in cases {
            let rt = mount("status-bar-usage", change);
            assert!(rt.find("status-connection").is_some(), "{case}");
            assert_eq!(rt.find("status-usage").is_some(), shows, "{case}");
        }
    }

    #[test]
    fn run_drawer_and_toasts_do_not_cover_the_bar() {
        let rt = mount("run-drawer", |s| s.push_toast("Saved", false));
        let bar_top = rect(&rt, "status-bar")[1];
        let id = rt.state.toast_stack.entries()[0].id;
        for overlay in ["run-drawer".to_owned(), format!("toast-{id}")] {
            let [_, y, _, h] = rect(&rt, &overlay);
            assert!(y + h <= bar_top, "`{overlay}` covers the status bar");
        }
    }
}
