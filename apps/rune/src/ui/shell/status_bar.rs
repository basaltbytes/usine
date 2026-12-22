//! Status bar across the bottom of the signed-in shell: facts about the whole instance.

use rune::{Color, Cursor, El, Tx, col, el, icon, row, text};
use usine_rune_core::commands::ServerPhase;

use crate::state::{AppState, Route};
use crate::theme::{RADIUS_XXS, UsineTheme, icons};

pub(crate) const HEIGHT: f32 = 24.0;
/// Above this many slots, the item shows its figures without one bar per slot.
const MAX_SLOT_BARS: u64 = 24;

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
    let mut bar = row()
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
        .child(connection_item(state, theme));

    if can_open(state, &Route::Overview) {
        let running = format!("{} running", state.running_total());
        bar = bar.child(
            item("status-running", running.clone(), theme)
                .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                    s.request_navigate_tx(Route::Overview, tx);
                })
                .child(
                    icon(&icons::PLAY, 13.0)
                        .color(theme.colors.text_muted)
                        .group_color(theme.colors.text)
                        .a11y_hidden(),
                )
                .child(figures(running, theme.colors.text_muted, theme)),
        );

        let needs = state.needs_you_total();
        if needs > 0 {
            let verb = if needs == 1 { "needs" } else { "need" };
            let label = format!("{needs} {verb} you");
            bar = bar.child(
                item("status-needs-you", label.clone(), theme)
                    .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                        s.request_navigate_tx(Route::Overview, tx);
                    })
                    .child(dot(theme.colors.needs_you))
                    .child(figures(label, theme.colors.needs_you, theme)),
            );
        }
    }

    bar.children(slots_item(state, theme))
}

fn connection_item(state: &AppState, theme: &UsineTheme) -> El {
    let (status, tone) = match state.server.phase {
        ServerPhase::Ready if state.sse_live => ("Live", theme.colors.run_succeeded),
        ServerPhase::Ready => ("Idle", theme.colors.run_waiting),
        ServerPhase::Error => (ServerPhase::Error.label(), theme.colors.run_failed),
        phase => (phase.label(), theme.colors.run_waiting),
    };
    let instance = instance_name(state);
    item(
        "status-connection",
        format!("{status}, {instance}. Open connections"),
        theme,
    )
    .shrink()
    .min_w(0.0)
    .on_press(|s: &mut AppState| {
        s.updates_modal_open = false;
        s.add_remote_error = None;
        s.connections_modal_open = true;
    })
    .child(dot(tone))
    .child(
        text(status)
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text_secondary)
            .group_color(theme.colors.text)
            .shrink_by(0.0),
    )
    .child(
        text(instance)
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted)
            .group_color(theme.colors.text)
            .truncate()
            .shrink()
            .min_w(0.0),
    )
    .child(
        icon(&icons::CHEVRON_UP_DOWN, 13.0)
            .color(theme.colors.text_muted)
            .group_color(theme.colors.text)
            .shrink_by(0.0)
            .a11y_hidden(),
    )
}

fn slots_item(state: &AppState, theme: &UsineTheme) -> Option<El> {
    if state.in_setup() || !can_open(state, &Route::Workers) {
        return None;
    }
    let slots = || state.desk.workers.iter().map(|worker| &worker.slots);
    let total: u64 = slots().map(|s| s.capacity).sum();
    let used: u64 = slots().map(|s| s.leased).sum();
    if total == 0 {
        return None;
    }

    let label = format!("{used}/{total} slots");
    let bars = total.max(used);
    Some(
        item(
            "status-slots",
            format!("{used} of {total} worker slots in use"),
            theme,
        )
        .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
            s.request_navigate_tx(Route::Workers, tx);
        })
        .children((bars <= MAX_SLOT_BARS).then(|| {
            row()
                .key("status-slot-bars")
                .gap(2.0)
                .center_y()
                .shrink_by(0.0)
                .a11y_hidden()
                .children((0..bars).map(|slot| {
                    el().size(5.0, 11.0)
                        .shrink_by(0.0)
                        .radius(RADIUS_XXS)
                        .fill(if slot < used {
                            theme.colors.run_active
                        } else {
                            theme.colors.surface_hover
                        })
                }))
        }))
        .child(figures(label, theme.colors.text_muted, theme)),
    )
}

/// Whether `route` opens for this user, by the two checks the shell makes before it shows a page.
fn can_open(state: &AppState, route: &Route) -> bool {
    state.can_access_route(route)
        && route
            .operator_view()
            .is_none_or(|view| state.shows_view(view))
}

fn instance_name(state: &AppState) -> String {
    let dir = &state.server.instance_dir;
    state.server.remote_origin.clone().unwrap_or_else(|| {
        dir.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| dir.display().to_string())
    })
}

fn item(key: &'static str, label: String, theme: &UsineTheme) -> El {
    row()
        .key(key)
        .role("button")
        .label(label)
        .h(20.0)
        .px(7.0)
        .gap(6.0)
        .center_y()
        .shrink_by(0.0)
        .radius(theme.kit.radius.xs)
        .hover_group()
        .hover(theme.colors.hover_strong)
        .cursor(Cursor::Pointer)
}

fn figures(label: String, color: Color, theme: &UsineTheme) -> El {
    text(label)
        .font(theme.tabular_xs())
        .color(color)
        .group_color(theme.colors.text)
        .shrink_by(0.0)
}

fn dot(color: Color) -> El {
    el().size(8.0, 8.0)
        .radius(999.0)
        .shrink_by(0.0)
        .fill(color)
        .a11y_hidden()
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rune::{Env, Runtime};
    use usine_rune_core::api::types::FactoryOverview;

    use crate::state::{AppState, Route, scenes};
    use crate::ui::view;

    fn mount(scene: &str, tweak: impl FnOnce(&mut AppState)) -> Runtime<AppState> {
        let mut state = AppState::new(PathBuf::from("/tmp/usine-status-bar-test"), None);
        let (_, setup) = scenes()
            .iter()
            .find(|(name, _)| *name == scene)
            .unwrap_or_else(|| panic!("scene `{scene}` should exist"));
        setup(&mut state);
        tweak(&mut state);
        let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        rt
    }

    fn press(rt: &mut Runtime<AppState>, key: &str) {
        let (x, y) = rt
            .find(key)
            .unwrap_or_else(|| panic!("`{key}` should show"));
        rt.pointer_move(x, y);
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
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
        let mut rt = mount("workers", |_| {});
        press(&mut rt, "status-needs-you");
        assert_eq!(rt.state.route, Route::Overview);
        press(&mut rt, "status-slots");
        assert_eq!(rt.state.route, Route::Workers);
        press(&mut rt, "status-running");
        assert_eq!(rt.state.route, Route::Overview);
        press(&mut rt, "status-connection");
        assert!(rt.state.connections_modal_open);
    }

    #[test]
    fn items_do_not_show_for_users_who_cannot_open_their_page() {
        let member = mount("overview-stats", |s| {
            for grant in &mut s.session_permissions {
                grant.permission = "read".to_owned();
            }
        });
        assert!(member.find("status-running").is_some());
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
