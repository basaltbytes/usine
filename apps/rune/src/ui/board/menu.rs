//! The `⋯` menu of a card, with the submenus **Run history** and **Move to**, and the dialog that
//! asks before a run is canceled.

use std::rc::Rc;

use crate::commands::ids;
use crate::ui::components::read::DetailPrefetch;
use rune::{El, Key, KeyEvent, Mods, Tx, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Menu, MenuEntry,
    MenuItem, Placement,
};
use usine_rune_core::api::types::{
    BoardLaneView, BoardTaskView, ProjectView, RunSummaryView, is_pr_kind,
};
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::state::{
    AppState, BoardCancelConfirm, BoardMenuSub, TaskRunHistoryCache, elapsed_label, full_time_label,
};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::board::card::{current_run, origin_number, retry_description};
use crate::ui::board::commit_board_move;
use crate::ui::components::{
    MenuItemExt, item_state_icon, mount_with_pages, open_external_url, usine_mark_running_el,
};

/// Formats an item kind + number for sentences, e.g. `issue #142` or `pull request #188`.
pub(crate) fn item_subject(kind: &str, number: u64) -> String {
    let noun = if is_pr_kind(kind) {
        "pull request"
    } else {
        "issue"
    };
    format!("{noun} #{number}")
}

const OPEN_RUN: &str = "card-menu-open-run";
const RUN_HISTORY: &str = "card-menu-run-history";
const MOVE_TO: &str = "card-menu-move-to";

fn menu_key(item: &BoardTaskView) -> String {
    format!("card-menu-{}", item.item_key)
}

/// The `⋯` button of a card, which opens its menu.
pub fn card_menu_trigger(item: &BoardTaskView, is_open: bool, theme: &UsineTheme) -> El {
    let item_key = item.item_key.clone();
    let label = format!("Actions for {}", item_subject(&item.kind, item.number));
    let button = IconButton::new(&icons::DOTS_THREE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(label)
        .expanded(is_open)
        .on_press(move |s: &mut AppState| {
            s.board_ui.open_menu_item = Some(item_key.clone());
            s.board_ui.open_menu_sub = None;
        })
        .build(&theme.kit)
        .key(format!("card-menu-btn-{}", item.item_key));
    let trigger = Menu::new(menu_key(item))
        .trigger(button)
        .open(is_open)
        .build_trigger(&theme.kit)
        .shrink_by(0.0);
    match current_run(item) {
        Some(run) => trigger.prefetch_run(&run.id),
        None => trigger,
    }
}

/// Mounts the open menu of a card.
#[allow(clippy::too_many_arguments)]
pub fn mount_card_menu(
    state: &AppState,
    project: &ProjectView,
    item: &BoardTaskView,
    writable_targets: &[&BoardLaneView],
    read_only: bool,
    move_disabled: bool,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let run = current_run(item);
    let past_count = item.run_count.saturating_sub(u64::from(run.is_some()));

    let mut runs = Vec::new();
    let mut pages = Vec::new();
    if let Some(current) = run {
        let open_run = ids::RUN_OPEN.on(current.id.as_str());
        pages.push((OPEN_RUN.to_owned(), open_run.clone()));
        runs.push(
            MenuItem::new("Open run")
                .key(OPEN_RUN)
                .chord(state.chord(open_run.clone()))
                .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                    close_menu(s);
                    s.follow_link(open_run.clone(), tx);
                }),
        );
    }
    if past_count > 0 {
        runs.push(run_history(state, item, run, theme));
        let past = cached_history(state, item).and_then(|cache| cache.runs.as_ref());
        pages.extend(
            past.into_iter()
                .flatten()
                .map(|run| (past_run_key(run), ids::RUN_OPEN.on(run.id.as_str()))),
        );
    }

    let project_id = project.project_id();
    let mut actions = Vec::new();
    if !read_only && !sending(state, item) {
        actions = run_actions(state, &project_id, item);
    }

    let mut moves = Vec::new();
    if !read_only && !move_disabled && !writable_targets.is_empty() {
        moves.push(move_to(state, &project_id, item, writable_targets));
    }

    let groups = [github_links(item, theme), runs, actions, moves];
    let mut menu = Menu::new(menu_key(item))
        .label(format!(
            "Actions for {}",
            item_subject(&item.kind, item.number)
        ))
        .placement(Placement::BottomEnd)
        .gutter(4.0)
        .min_width(220.0)
        .open(true)
        .on_close(close_menu);
    for (index, group) in groups.into_iter().filter(|g| !g.is_empty()).enumerate() {
        if index > 0 {
            menu = menu.separator();
        }
        menu = group.into_iter().fold(menu, Menu::item);
    }
    let mut layers = Vec::new();
    mount_with_pages(menu, pages, close_menu, theme, &mut layers);
    let surface = format!("{}-menu", menu_key(item));
    overlays.extend(layers.into_iter().map(|layer| {
        if layer.key_ref() == Some(surface.as_str()) {
            layer.chain_on_key(close_submenu)
        } else {
            layer
        }
    }));
}

/// Closes the open submenu with Left while the focus is still on the menu. The kit's own Left needs
/// the focus inside the submenu, and a submenu that loads has no entry to take it.
fn close_submenu(state: &mut AppState, event: &KeyEvent, tx: &mut Tx) -> bool {
    if event.key != Key::Left || event.mods != Mods::default() {
        return false;
    }
    let Some(sub) = state.board_ui.open_menu_sub.take() else {
        return false;
    };
    // A click opens a submenu, or tries again in it, without moving the focus to its item.
    let item = match sub {
        BoardMenuSub::MoveTo => MOVE_TO,
        BoardMenuSub::RunHistory => RUN_HISTORY,
    };
    tx.focus(item, true);
    true
}

fn close_menu(state: &mut AppState) {
    state.board_ui.open_menu_item = None;
    state.board_ui.open_menu_sub = None;
}

/// Whether an action on a run of the card is on its way to the server.
fn sending(state: &AppState, item: &BoardTaskView) -> bool {
    let runs = current_run(item).into_iter().chain(&item.run);
    runs.into_iter().any(|run| state.run_busy(&run.id))
        || state
            .board_ui
            .pending_run_actions
            .contains_key(&item.item_key)
}

/// A link for every issue and pull request of the card.
fn github_links(item: &BoardTaskView, theme: &UsineTheme) -> Vec<MenuItem> {
    let link = |key: &str, kind: &str, state: &str, number: u64, url: &str| {
        let href = url.to_owned();
        let glyph = icon(item_state_icon(kind, state), 14.0);
        MenuItem::new(format!("Open #{number} on GitHub"))
            .key(format!("card-menu-github-{key}"))
            .lead(glyph.color(theme.colors.item_state_tone(state)))
            .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                close_menu(s);
                open_external_url(s, &href, tx);
            })
    };
    if item.items.is_empty() {
        return vec![link(
            &item.item_key,
            &item.kind,
            &item.state,
            item.number,
            &item.url,
        )];
    }
    let members = item.items.iter();
    members
        .map(|m| link(&m.item_key, &m.kind, &m.state, m.number, &m.url))
        .collect()
}

/// What the operator can do with the card's run now.
fn run_actions(state: &AppState, project_id: &str, item: &BoardTaskView) -> Vec<MenuItem> {
    let mut actions = Vec::new();
    let run = current_run(item);
    if let Some(current) = run.filter(|run| run.can.approve.allowed) {
        let rid = current.id.clone();
        actions.push(MenuItem::new("Approve").key("card-menu-approve").on_select(
            move |s: &mut AppState| {
                close_menu(s);
                s.start_run_action(&rid, RunActionKind::Approve, "Approving…");
            },
        ));
    }
    if let Some(current) = run.filter(|run| run.can.retry.allowed) {
        let rid = current.id.clone();
        actions.push(
            MenuItem::new("Retry")
                .key("card-menu-retry")
                .help(retry_description(&current.agent_brain, state))
                .on_select(move |s: &mut AppState| {
                    close_menu(s);
                    s.start_run_action(&rid, RunActionKind::Retry, "Retrying…");
                }),
        );
    }
    if let Some(ended) = item.run.as_ref().filter(|r| r.can.run_again.allowed) {
        let rid = ended.id.clone();
        let project_id = project_id.to_owned();
        let item_key = item.item_key.clone();
        actions.push(
            MenuItem::new("Run again")
                .key("card-menu-run-again")
                .badge(ended.loop_name.clone())
                .on_select(move |s: &mut AppState| {
                    close_menu(s);
                    s.run_again_unchanged(&rid, Some(&project_id), Some(item_key.clone()));
                }),
        );
    }
    if let Some(current) = run.filter(|run| run.can.cancel.allowed) {
        let confirm = BoardCancelConfirm {
            run_id: current.id.clone(),
            loop_name: current.loop_name.clone(),
            item_kind: item.kind.clone(),
            item_number: item.number,
        };
        actions.push(
            MenuItem::new("Cancel run")
                .key("card-menu-cancel")
                .danger(true)
                .on_select(move |s: &mut AppState| {
                    close_menu(s);
                    s.board_ui.confirm_cancel = Some(confirm.clone());
                }),
        );
    }
    actions
}

/// Sends for the earlier runs of a task.
fn load_history(state: &mut AppState, repository: &str, number: u64) {
    let history = &mut state.board_ui.run_history;
    let entry = history.entry((repository.to_owned(), number)).or_default();
    entry.loading = true;
    entry.error = None;
    state.send(AppCommand::LoadTaskRunHistory {
        repository: repository.to_owned(),
        number,
    });
}

/// The submenu of the runs before `displayed`. They load as it opens.
fn run_history(
    state: &AppState,
    item: &BoardTaskView,
    displayed: Option<&RunSummaryView>,
    theme: &UsineTheme,
) -> MenuItem {
    let open = state.board_ui.open_menu_sub == Some(BoardMenuSub::RunHistory);
    let repository = item.repository.clone();
    let number = origin_number(item);
    let entries = if open {
        history_entries(state, item, displayed, theme)
    } else {
        Vec::new()
    };
    let menu = MenuItem::new("Run history")
        .key(RUN_HISTORY)
        .submenu(entries, open);
    with_submenu(menu, BoardMenuSub::RunHistory, move |s| {
        let cache = s.board_ui.run_history.get(&(repository.clone(), number));
        if cache.is_none_or(|c| !c.loading && c.runs.is_none()) {
            load_history(s, &repository, number);
        }
    })
}

/// Opens and closes the submenu `sub` of `item`, and runs `opened` as it opens. A click opens it at
/// once: the kit's menu waits for the pointer to rest on the row.
fn with_submenu(
    item: MenuItem,
    sub: BoardMenuSub,
    opened: impl Fn(&mut AppState) + 'static,
) -> MenuItem {
    let set = Rc::new(move |s: &mut AppState, open: bool| {
        s.board_ui.open_menu_sub = open.then_some(sub);
        if open {
            opened(s);
        }
    });
    let click = set.clone();
    item.on_submenu(move |s: &mut AppState, open| set(s, open))
        .on_select(move |s: &mut AppState| click(s, true))
}

fn cached_history<'a>(
    state: &'a AppState,
    item: &BoardTaskView,
) -> Option<&'a TaskRunHistoryCache> {
    let task = (item.repository.clone(), origin_number(item));
    state.board_ui.run_history.get(&task)
}

fn history_entries(
    state: &AppState,
    item: &BoardTaskView,
    displayed: Option<&RunSummaryView>,
    theme: &UsineTheme,
) -> Vec<MenuEntry> {
    let number = origin_number(item);
    let Some(cache) = cached_history(state, item).filter(|cache| !cache.loading) else {
        return vec![note("Loading runs…")];
    };
    if cache.error.is_some() {
        let repository = item.repository.clone();
        let retry = MenuItem::new("Could not load runs. Retry")
            .key("card-menu-history-retry")
            .danger(true)
            .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                // Picking an item closes the submenu, which shows what comes back.
                s.board_ui.open_menu_sub = Some(BoardMenuSub::RunHistory);
                load_history(s, &repository, number);
                tx.focus_when_shown(format!("{RUN_HISTORY}-sub-menu"), tx.by_keys());
            });
        // The retry goes away as the runs load. Until they arrive, the focus is on **Run history**,
        // as it is while they load for the first time. Without a size, the element returns the focus
        // of the entries around it.
        let focus_return = el()
            .key("focus-return")
            .size(0.0, 0.0)
            .focus_return(RUN_HISTORY);
        return vec![MenuEntry::item(retry), MenuEntry::Custom(focus_return)];
    }
    let runs = cache.runs.iter().flatten();
    let past: Vec<_> = runs
        .filter(|run| Some(&run.id) != displayed.map(|run| &run.id))
        .map(|run| MenuEntry::item(past_run(state, run, theme)))
        .collect();
    if past.is_empty() {
        return vec![note("No earlier runs")];
    }
    past
}

/// An entry that only says something.
fn note(label: &str) -> MenuEntry {
    MenuEntry::item(MenuItem::new(label).disabled(true))
}

fn past_run_key(run: &RunSummaryView) -> String {
    format!("card-menu-history-run-{}", run.id)
}

fn past_run(state: &AppState, run: &RunSummaryView, theme: &UsineTheme) -> MenuItem {
    let open_run = ids::RUN_OPEN.on(run.id.as_str());
    let mark = if run.state == "Running" {
        usine_mark_running_el(12.0, theme)
    } else {
        el().size(6.0, 6.0)
            .radius(999.0)
            .fill(theme.colors.state_tone(run.state.as_str()))
    };
    MenuItem::new(run.loop_name.clone())
        .key(past_run_key(run))
        .lead(row().size(14.0, 14.0).center().child(mark))
        .description(format!(
            "{} · {}",
            run.state.label_text(),
            elapsed_label(&run.opened_at)
        ))
        .tip(
            format!("Opened {}", full_time_label(&run.opened_at)),
            state.chord(open_run.clone()),
        )
        .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
            close_menu(s);
            s.follow_link(open_run.clone(), tx);
        })
}

/// The submenu of the lanes that the card can move to.
fn move_to(
    state: &AppState,
    project_id: &str,
    item: &BoardTaskView,
    writable_targets: &[&BoardLaneView],
) -> MenuItem {
    let menu = MenuItem::new("Move to").key(MOVE_TO);
    if let Some(can) = item.can.as_ref().filter(|can| !can.move_lane.allowed) {
        let menu = menu.submenu(Vec::new(), false).disabled(true);
        return match can.move_lane.reason_plain() {
            Some(reason) => menu.help(reason),
            None => menu,
        };
    }
    let lanes = writable_targets.iter().map(|target| {
        let project_id = project_id.to_owned();
        let to_lane = target.id().to_owned();
        let item = item.clone();
        MenuEntry::item(
            MenuItem::new(target.name())
                .key(format!("card-menu-move-lane-{}", target.id()))
                .on_select(move |s: &mut AppState| {
                    close_menu(s);
                    commit_board_move(s, &project_id, &item, &to_lane);
                }),
        )
    });
    let open = state.board_ui.open_menu_sub == Some(BoardMenuSub::MoveTo);
    with_submenu(
        menu.submenu(lanes.collect(), open),
        BoardMenuSub::MoveTo,
        |_| {},
    )
}

/// Mounts the Cancel-run confirmation dialog into `overlays` when active.
pub fn mount_cancel_dialog(
    confirm: &BoardCancelConfirm,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let run_id = confirm.run_id.clone();
    let title = format!("Cancel {}?", confirm.loop_name);
    let subject = item_subject(&confirm.item_kind, confirm.item_number);
    let description = format!("The run on {subject} stops, including any attempt in progress.");

    let footer = row()
        .gap(8.0)
        .child(
            Button::new("Keep running")
                .variant(ButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .on_press(|s: &mut AppState| s.board_ui.confirm_cancel = None)
                .build(&theme.kit)
                .key("board-cancel-keep-btn"),
        )
        .child(
            Button::new("Confirm cancel")
                .variant(ButtonVariant::Danger)
                .control_size(ControlSize::Regular)
                .on_press(move |s: &mut AppState| {
                    s.board_ui.confirm_cancel = None;
                    s.start_run_action(&run_id, RunActionKind::Cancel, "Canceling…");
                })
                .build(&theme.kit)
                .key("board-cancel-confirm-btn"),
        );

    Dialog::new("board-cancel-run-dialog", title)
        .open(true)
        .fit()
        .body_padded(true)
        .on_close(|s: &mut AppState| s.board_ui.confirm_cancel = None)
        .child(
            text(description)
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap(),
        )
        .footer(footer)
        .mount(theme, overlays);
}
