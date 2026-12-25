//! Card `⋯` contextual action menu popover, lazy `Run history` submenu, `Move to` writable lanes
//! submenu, and Cancel-run confirmation dialog matching
//! `apps/web/src/features/projects/components/card/menu.tsx`.

use crate::commands::ids;
use crate::ui::components::read::DetailPrefetch;
use rune::{Color, Cursor, El, Tx, col, el, icon, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, Dialog, IconButton, IconButtonVariant, Placement, Popover,
};
use usine_rune_core::api::types::{
    BoardLaneView, BoardTaskView, ProjectView, RunSummaryView, is_pr_kind,
};
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::state::{AppState, BoardCancelConfirm, BoardMenuSub, elapsed_label, full_time_label};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::board::card::{current_run, origin_number, retry_description};
use crate::ui::board::commit_board_move;
use crate::ui::components::{
    MENU_MAX_WIDTH, compact_empty_state, item_state_icon, keycaps, open_external_url, surface_card,
    usine_mark_running_el, with_menu_shortcut,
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

/// Renders the card's top-right `⋯` contextual overflow menu button.
pub fn card_menu_trigger(item: &BoardTaskView, is_open: bool, theme: &UsineTheme) -> El {
    let item_key = item.item_key.clone();
    let label = format!("Actions for {}", item_subject(&item.kind, item.number));
    IconButton::new(&icons::DOTS_THREE)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(label)
        .expanded(is_open)
        .on_press(move |s: &mut AppState| {
            if s.board_ui.open_menu_item.as_deref() == Some(item_key.as_str()) {
                close_menu(s);
            } else {
                s.board_ui.open_menu_item = Some(item_key.clone());
                s.board_ui.open_menu_sub = None;
            }
        })
        .build(&theme.kit)
        .key(format!("card-menu-btn-{}", item.item_key))
}

/// Mounts the open `CardMenu` popover anchored to the card's `⋯` button.
#[allow(clippy::too_many_arguments)]
pub fn mount_card_menu(
    state: &AppState,
    project: &ProjectView,
    lane: &BoardLaneView,
    item: &BoardTaskView,
    writable_targets: &[&BoardLaneView],
    read_only: bool,
    move_disabled: bool,
    theme: &UsineTheme,
    overlays: &mut Vec<El>,
) {
    let run = current_run(item);
    let past_count = item.run_count.saturating_sub(u64::from(run.is_some()));
    let ended = item.run.as_ref().filter(|r| r.can.run_again.allowed);

    let mut groups: Vec<El> = Vec::new();

    // Group 1: GitHub links for every linked member (fallback to top-level item if empty).
    let mut links_col = col().w_full().gap(2.0);
    if item.items.is_empty() {
        links_col = links_col.child(github_link_row(
            &item.item_key,
            &item.kind,
            &item.state,
            item.number,
            &item.url,
            theme,
        ));
    } else {
        for member in &item.items {
            links_col = links_col.child(github_link_row(
                &member.item_key,
                &member.kind,
                &member.state,
                member.number,
                &member.url,
                theme,
            ));
        }
    }
    groups.push(links_col);

    // Group 2: Open current run + lazy Run history submenu.
    if run.is_some() || past_count > 0 {
        let mut runs_col = col().w_full().gap(2.0);
        if let Some(current) = run {
            let open_run = ids::RUN_OPEN.on(current.id.as_str());
            let chord = state.chord(open_run.clone());
            runs_col = runs_col.child(with_menu_shortcut(
                menu_row(
                    "card-menu-open-run",
                    "Open run",
                    None,
                    theme.colors.text,
                    None,
                    theme,
                    move |s: &mut AppState, tx: &mut Tx| {
                        close_menu(s);
                        s.follow_link(open_run.clone(), tx);
                    },
                )
                .prefetch_run(&current.id),
                chord,
                theme,
            ));
        }
        if past_count > 0 {
            runs_col = runs_col.child(run_history_section(state, item, run, theme));
        }
        groups.push(runs_col);
    }

    // Group 3: Contextual run actions (Approve / Retry / Run again / Cancel run).
    let sending = run.is_some_and(|r| state.board_ui.pending_run_actions.contains_key(&r.id))
        || item
            .run
            .as_ref()
            .is_some_and(|r| state.board_ui.pending_run_actions.contains_key(&r.id))
        || state
            .board_ui
            .pending_run_actions
            .contains_key(&item.item_key);
    let offered = ended.is_some()
        || run
            .is_some_and(|r| r.can.approve.allowed || r.can.retry.allowed || r.can.cancel.allowed);

    if !read_only && !sending && offered {
        let mut actions_col = col().w_full().gap(2.0);
        if let Some(current) = run {
            if current.can.approve.allowed {
                let rid = current.id.clone();
                actions_col = actions_col.child(menu_row(
                    "card-menu-approve",
                    "Approve",
                    None,
                    theme.colors.text,
                    None,
                    theme,
                    move |s: &mut AppState, _tx: &mut Tx| {
                        close_menu(s);
                        s.board_ui
                            .pending_run_actions
                            .insert(rid.clone(), "Approving…".to_owned());
                        s.send(AppCommand::RunAction {
                            run_id: rid.clone(),
                            action: RunActionKind::Approve,
                        });
                    },
                ));
            }
            if current.can.retry.allowed {
                let rid = current.id.clone();
                let tip = retry_description(&current.agent_brain, state);
                actions_col = actions_col.child(menu_row(
                    "card-menu-retry",
                    "Retry",
                    None,
                    theme.colors.text,
                    Some(tip),
                    theme,
                    move |s: &mut AppState, _tx: &mut Tx| {
                        close_menu(s);
                        s.board_ui
                            .pending_run_actions
                            .insert(rid.clone(), "Retrying…".to_owned());
                        s.send(AppCommand::RunAction {
                            run_id: rid.clone(),
                            action: RunActionKind::Retry,
                        });
                    },
                ));
            }
        }
        if let Some(ended_run) = ended {
            let rid = ended_run.id.clone();
            let project_id = project.project_id().into_owned();
            let item_key = item.item_key.clone();
            let loop_badge = text(ended_run.loop_name.clone())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .truncate();
            actions_col = actions_col.child(menu_row(
                "card-menu-run-again",
                "Run again",
                Some(loop_badge),
                theme.colors.text,
                None,
                theme,
                move |s: &mut AppState, _tx: &mut Tx| {
                    close_menu(s);
                    s.board_ui
                        .pending_run_actions
                        .insert(item_key.clone(), "Opening a run…".to_owned());
                    s.run_again_unchanged(&rid, Some(&project_id), Some(item_key.clone()));
                },
            ));
        }
        if let Some(current) = run
            && current.can.cancel.allowed
        {
            let confirm = BoardCancelConfirm {
                run_id: current.id.clone(),
                loop_name: current.loop_name.clone(),
                item_kind: item.kind.clone(),
                item_number: item.number,
            };
            actions_col = actions_col.child(menu_row(
                "card-menu-cancel",
                "Cancel run",
                None,
                theme.ink(theme.colors.run_failed),
                None,
                theme,
                move |s: &mut AppState, _tx: &mut Tx| {
                    close_menu(s);
                    s.board_ui.confirm_cancel = Some(confirm.clone());
                },
            ));
        }
        groups.push(actions_col);
    }

    // Group 4: Move to writable lanes submenu.
    if !read_only && !move_disabled && !writable_targets.is_empty() {
        groups.push(move_to_section(
            state,
            project.project_id().as_ref(),
            lane.id(),
            item,
            writable_targets,
            theme,
        ));
    }

    let mut body = col().key("board-card-menu-body").w_full().gap(2.0);
    for (idx, group) in groups.into_iter().enumerate() {
        if idx > 0 {
            body = body.child(
                el().w_full()
                    .h(1.0)
                    .my(2.0)
                    .fill(theme.colors.border_subtle)
                    .a11y_hidden(),
            );
        }
        body = body.child(group);
    }

    Popover::new("board-card-menu")
        .anchor_key(format!("card-menu-btn-{}", item.item_key))
        .placement(Placement::BottomEnd)
        .gutter(4.0)
        .padding(4.0)
        .min_width(220.0)
        .max_width(MENU_MAX_WIDTH)
        .open(true)
        .on_close(|s: &mut AppState| close_menu(s))
        .child(body)
        .mount(theme, overlays);
}

fn close_menu(state: &mut AppState) {
    state.board_ui.open_menu_item = None;
    state.board_ui.open_menu_sub = None;
}

fn github_link_row(
    item_key: &str,
    kind: &str,
    state_key: &str,
    number: u64,
    url: &str,
    theme: &UsineTheme,
) -> El {
    let glyph = item_state_icon(kind, state_key);
    let tone = theme.colors.item_state_tone(state_key);
    let href = url.to_owned();

    row()
        .key(format!("card-menu-github-{item_key}"))
        .w_full()
        .h(28.0)
        .px(8.0)
        .gap(6.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            close_menu(s);
            open_external_url(s, &href, tx);
        })
        .child(
            row()
                .gap(4.0)
                .center_y()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .child(text("Open").font(theme.kit.ty.ui).color(theme.colors.text))
                .child(icon(glyph, 13.0).color(tone))
                .child(
                    text(format!("#{number}"))
                        .font(theme.mono_sm())
                        .color(theme.ink(tone)),
                )
                .child(
                    text("on GitHub")
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.text),
                ),
        )
        .child(icon(&icons::EXTERNAL, 13.0).color(theme.colors.text_muted))
}

fn run_history_section(
    state: &AppState,
    item: &BoardTaskView,
    displayed_run: Option<&RunSummaryView>,
    theme: &UsineTheme,
) -> El {
    let expanded = state.board_ui.open_menu_sub == Some(BoardMenuSub::RunHistory);
    let repo = item.repository.clone();
    let orig_num = origin_number(item);

    let trigger = row()
        .key("card-menu-run-history")
        .w_full()
        .h(28.0)
        .px(8.0)
        .gap(6.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if s.board_ui.open_menu_sub == Some(BoardMenuSub::RunHistory) {
                s.board_ui.open_menu_sub = None;
            } else {
                s.board_ui.open_menu_sub = Some(BoardMenuSub::RunHistory);
                let cache_key = (repo.clone(), orig_num);
                let needs_load = s
                    .board_ui
                    .run_history
                    .get(&cache_key)
                    .is_none_or(|c| !c.loading && c.runs.is_none());
                if needs_load {
                    let entry = s.board_ui.run_history.entry(cache_key).or_default();
                    entry.loading = true;
                    entry.error = None;
                    s.send(AppCommand::LoadTaskRunHistory {
                        repository: repo.clone(),
                        number: orig_num,
                    });
                }
            }
        })
        .child(
            text("Run history")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text),
        )
        .child(
            icon(
                if expanded {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                13.0,
            )
            .color(theme.colors.text_muted),
        );

    if !expanded {
        return trigger;
    }

    let cache = state
        .board_ui
        .run_history
        .get(&(item.repository.clone(), orig_num));
    let mut sub_list = surface_card(col(), theme)
        .key("card-menu-run-history-list")
        .w_full()
        .mt(2.0)
        .padding(4.0)
        .gap(2.0);

    if cache.is_none_or(|c| c.loading) {
        sub_list = sub_list.child(
            row().w_full().h(26.0).px(8.0).center_y().child(
                text("Loading runs…")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            ),
        );
    } else if let Some(c) = cache
        && c.error.is_some()
    {
        let repo_retry = item.repository.clone();
        sub_list = sub_list.child(
            row()
                .key("card-menu-history-retry")
                .w_full()
                .h(26.0)
                .px(8.0)
                .center_y()
                .radius(theme.kit.radius.xs)
                .hover(theme.colors.surface)
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut AppState| {
                    let entry = s
                        .board_ui
                        .run_history
                        .entry((repo_retry.clone(), orig_num))
                        .or_default();
                    entry.loading = true;
                    entry.error = None;
                    s.send(AppCommand::LoadTaskRunHistory {
                        repository: repo_retry.clone(),
                        number: orig_num,
                    });
                })
                .child(
                    text("Could not load runs. Retry")
                        .font(theme.kit.ty.small)
                        .color(theme.ink(theme.colors.run_failed)),
                ),
        );
    } else if let Some(runs) = cache.and_then(|c| c.runs.as_ref()) {
        let displayed_id = displayed_run.map(|r| r.id.as_str());
        let past_runs: Vec<&RunSummaryView> = runs
            .iter()
            .filter(|r| Some(r.id.as_str()) != displayed_id)
            .collect();
        if past_runs.is_empty() {
            sub_list = sub_list.child(compact_empty_state("No earlier runs", theme));
        } else {
            for r in past_runs {
                let open_run = ids::RUN_OPEN.on(r.id.as_str());
                let chord = state.chord(open_run.clone());
                let indicator = if r.state == "Running" {
                    usine_mark_running_el(12.0, theme)
                } else {
                    el().size(6.0, 6.0)
                        .radius(999.0)
                        .fill(theme.colors.state_tone(r.state.as_str()))
                        .a11y_hidden()
                };
                let mut entry = row()
                    .key(format!("card-menu-history-run-{}", r.id))
                    .w_full()
                    .h(26.0)
                    .px(8.0)
                    .gap(8.0)
                    .center_y()
                    .justify_between()
                    .radius(theme.kit.radius.xs)
                    .hover(theme.colors.surface)
                    .cursor(Cursor::Pointer)
                    .prefetch_run(&r.id)
                    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                        close_menu(s);
                        s.follow_link(open_run.clone(), tx);
                    })
                    .child(
                        text(r.loop_name.clone())
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.text)
                            .truncate()
                            .shrink(),
                    )
                    .child(
                        row()
                            .gap(6.0)
                            .center_y()
                            .child(indicator)
                            .child(
                                text(r.state.label_text())
                                    .font(theme.kit.ty.small)
                                    .color(theme.colors.text_muted),
                            )
                            .child(
                                text(elapsed_label(&r.opened_at))
                                    .font(theme.mono_sm())
                                    .color(theme.colors.text_muted)
                                    .help(format!("Opened {}", full_time_label(&r.opened_at))),
                            )
                            .children(chord.map(|chord| keycaps(chord, theme))),
                    );
                if let Some(chord) = chord {
                    entry = entry.shortcut_hint(chord.label());
                }
                sub_list = sub_list.child(entry);
            }
        }
    }

    col().w_full().child(trigger).child(sub_list)
}

fn move_to_section(
    state: &AppState,
    project_id: &str,
    _current_lane_id: &str,
    item: &BoardTaskView,
    writable_targets: &[&BoardLaneView],
    theme: &UsineTheme,
) -> El {
    if let Some(can) = item.can.as_ref().filter(|can| !can.move_lane.allowed) {
        let row = row()
            .key("card-menu-move-to")
            .w_full()
            .h(28.0)
            .px(8.0)
            .center_y()
            .justify_between()
            .role("button")
            .label("Move to")
            .disabled(true)
            .child(
                text("Move to")
                    .font(theme.kit.ty.ui)
                    .color(theme.detail_ink),
            )
            .child(icon(&icons::CHEVRON_RIGHT, 13.0).color(theme.colors.text_faint));
        return match can.move_lane.reason_plain() {
            Some(reason) => row.help(reason),
            None => row,
        };
    }

    let expanded = state.board_ui.open_menu_sub == Some(BoardMenuSub::MoveTo);

    let trigger = row()
        .key("card-menu-move-to")
        .w_full()
        .h(28.0)
        .px(8.0)
        .gap(6.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .on_press(|s: &mut AppState| {
            if s.board_ui.open_menu_sub == Some(BoardMenuSub::MoveTo) {
                s.board_ui.open_menu_sub = None;
            } else {
                s.board_ui.open_menu_sub = Some(BoardMenuSub::MoveTo);
            }
        })
        .child(
            text("Move to")
                .font(theme.kit.ty.ui)
                .color(theme.colors.text),
        )
        .child(
            icon(
                if expanded {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                13.0,
            )
            .color(theme.colors.text_muted),
        );

    if !expanded {
        return trigger;
    }

    let mut sub_list = surface_card(col(), theme)
        .key("card-menu-move-to-list")
        .w_full()
        .mt(2.0)
        .padding(4.0)
        .gap(2.0);

    for target in writable_targets {
        let pid = project_id.to_owned();
        let to_lane_id = target.id().to_owned();
        let item_snapshot = item.clone();
        sub_list = sub_list.child(
            row()
                .key(format!("card-menu-move-lane-{}", target.id()))
                .w_full()
                .h(26.0)
                .px(8.0)
                .center_y()
                .radius(theme.kit.radius.xs)
                .hover(theme.colors.surface)
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut AppState| {
                    close_menu(s);
                    commit_board_move(s, &pid, &item_snapshot, &to_lane_id);
                })
                .child(
                    text(target.name().to_owned())
                        .font(theme.kit.ty.ui)
                        .color(theme.colors.text)
                        .truncate(),
                ),
        );
    }

    col().w_full().child(trigger).child(sub_list)
}

fn menu_row(
    key: &str,
    label: &str,
    trailing: Option<El>,
    ink: Color,
    tip: Option<String>,
    theme: &UsineTheme,
    on_press: impl Fn(&mut AppState, &mut Tx) + 'static,
) -> El {
    let mut r = row()
        .key(key)
        .w_full()
        .h(28.0)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .justify_between()
        .radius(theme.kit.radius.sm)
        .hover(theme.colors.hover_subtle)
        .cursor(Cursor::Pointer)
        .on_press_tx(on_press)
        .child(text(label.to_owned()).font(theme.kit.ty.ui).color(ink));

    if let Some(help) = tip {
        r = r.help(help);
    }
    if let Some(right) = trailing {
        r = r.child(right);
    }
    r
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
                    s.board_ui
                        .pending_run_actions
                        .insert(run_id.clone(), "Canceling…".to_owned());
                    s.send(AppCommand::RunAction {
                        run_id: run_id.clone(),
                        action: RunActionKind::Cancel,
                    });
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
