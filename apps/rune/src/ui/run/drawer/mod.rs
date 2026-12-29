//! Floating non-modal `RunDrawer` overlay (`Result`, `Transcript`, `Prompt`, `Trigger`, and
//! supervisor `Steer` footer).

use rune::{El, ScrollSpec, Spring, SpringPair, Transition, Tx, col, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, ScrollBar, TextArea};
use usine_rune_core::api::types::{ConversationAnchorPayload, RunDetailView};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin};

use crate::commands::{CommandCall, OpensPage, ids};
use crate::state::{AppState, Composer, RunDrawerState, RunDrawerTab, RunState};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    SegmentedControl, loading_skeleton_panel, overlay_surface, with_shortcut_help,
};
use crate::ui::run::parts::{
    RunTarget, edit_and_retry_el, event_document_el, latest_run_message_el, personal_token_row,
    personal_token_warning, provider_retry_banner_el, resolve_run_task_heading, result_message_el,
    run_header_el, run_markdown_el, run_summary_el, run_title, wait_line,
};
use crate::ui::shell::STATUS_BAR_HEIGHT;
use crate::ui::transcript::{
    ConversationParams, conversation_view, current_activity_el, reader_document_for,
    session_composer_view, update_navigation_el,
};

const DRAWER_WIDTH: f32 = 552.0;

/// Mounts the non-modal floating `RunDrawer` card into `overlays` when open.
///
/// Child overlays (such as the `UsageFact` popover, overflow action menu, and `EditAndRetry`
/// agent select listbox) are pushed after the drawer card so they paint above it.
pub fn mount_overlay(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let Some(drawer) = &state.run_drawer else {
        return;
    };

    let mut drawer_overlays: Vec<El> = Vec::new();
    let run_state = state.active_run.as_ref();
    let loaded_detail = run_state
        .and_then(|rs| rs.detail.as_ref())
        .filter(|d| d.run.id == drawer.run_id);

    let card = match (run_state, loaded_detail) {
        (Some(rs), Some(detail)) => {
            loaded_drawer_card(state, drawer, rs, detail, theme, &mut drawer_overlays)
        }
        _ => loading_drawer_card(state, run_state.and_then(|r| r.preview.as_deref()), theme),
    };

    let name = loaded_detail.map_or_else(
        || "Run details".to_owned(),
        |detail| {
            let item = resolve_run_task_heading(detail, state);
            run_title(item.as_ref(), &detail.run.loop_name).to_owned()
        },
    );
    let positioned = overlay_surface(card, theme)
        .key("run-drawer")
        .role("dialog")
        .label(name)
        .w(DRAWER_WIDTH)
        .min_h(0.0)
        .hit()
        .on_press(|_: &mut AppState| {})
        .pin(None, Some(64.0), Some(16.0), Some(STATUS_BAR_HEIGHT + 16.0))
        .transition(
            Transition::offset(DRAWER_WIDTH + 24.0, 0.0)
                .fade_last(0.01)
                .springs(SpringPair::new(
                    Spring::new(0.42, 0.0),
                    Spring::new(0.42, 0.0),
                )),
        );

    overlays.push(positioned);
    overlays.extend(drawer_overlays);
}

fn loading_drawer_card(state: &AppState, preview: Option<&str>, theme: &UsineTheme) -> El {
    col()
        .padding(16.0)
        .gap(12.0)
        .child(
            row()
                .w_full()
                .justify_end()
                .child(drawer_window_controls(state, theme)),
        )
        .child(loading_skeleton_panel(
            preview.unwrap_or("Loading run…"),
            4,
            theme,
        ))
}

fn loaded_drawer_card(
    state: &AppState,
    drawer: &RunDrawerState,
    run_state: &RunState,
    detail: &RunDetailView,
    theme: &UsineTheme,
    drawer_overlays: &mut Vec<El>,
) -> El {
    let run = &detail.run;
    let header = col()
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(8.0)
        .child(run_header_el(
            detail,
            RunTarget::Drawer,
            state,
            Some(drawer_window_controls(state, theme)),
            drawer_overlays,
        ))
        .children(personal_token_row(detail, RunTarget::Drawer, theme))
        .children(personal_token_warning(detail, theme));

    let tabs_bar = drawer_tabs_bar(drawer.tab, theme);
    let tab_body = match drawer.tab {
        RunDrawerTab::Result => {
            result_tab_body(state, drawer, run_state, detail, theme, drawer_overlays)
        }
        RunDrawerTab::Transcript => transcript_tab_body(state, drawer, detail, run_state, theme),
        RunDrawerTab::Prompt => prompt_tab_body(&run.task, &run.repository, state, theme),
        RunDrawerTab::Trigger => trigger_tab_body(detail, drawer.raw_trigger_open, theme),
    };

    let mut card = col()
        .min_h(0.0)
        .child(header)
        .child(tabs_bar)
        .child(tab_body);

    let steer = Composer::Steer(run.id.clone());
    if state.shows_conversations()
        && let Some(project) = state.project_for_repository(&run.repository)
    {
        if let Some(reason) =
            crate::ui::conversations::composer::read_only_reason(state, Some(&project))
        {
            card = card.child(
                text(reason)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted)
                    .wrap()
                    .w_full()
                    .px(16.0)
                    .py(8.0),
            );
        } else if state.shows_composer(&steer) {
            let item_number = resolve_run_task_heading(detail, state).map(|item| item.number);
            card = card.child(steer_footer(
                state,
                drawer,
                detail,
                &project,
                item_number,
                theme,
            ));
        }
    }

    card
}

fn drawer_window_controls(state: &AppState, theme: &UsineTheme) -> El {
    let page = CommandCall::from(ids::RUN_OPEN_PAGE);
    let (label, open) = if state.can_add_tabs() {
        ("Open in new tab", ids::TAB_OPEN.on(page.to_string()))
    } else {
        ("Open run page", page.clone())
    };
    let chord = state.chord(open.clone());
    let open_page = IconButton::new(&icons::EXPAND)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Regular)
        .label(label)
        .help(label)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.follow_link_at_once(open.clone(), tx);
        })
        .build(&theme.kit)
        .opens_page(page)
        .key("run-drawer-expand");
    row()
        .gap(6.0)
        .center_y()
        .child(with_shortcut_help(open_page, chord))
        .child(
            IconButton::new(&icons::CLOSE)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Regular)
                .label("Close")
                .help("Close")
                .on_press(|s: &mut AppState| s.close_run_drawer())
                .build(&theme.kit)
                .key("run-drawer-close"),
        )
}

fn drawer_tabs_bar(active: RunDrawerTab, theme: &UsineTheme) -> El {
    let strip = SegmentedControl::new(
        "run-drawer-tabs",
        "Run details",
        [
            (RunDrawerTab::Result, "Result"),
            (RunDrawerTab::Transcript, "Transcript"),
            (RunDrawerTab::Prompt, "Prompt"),
            (RunDrawerTab::Trigger, "Trigger"),
        ],
        active,
    )
    .as_tabs()
    .fill()
    .on_pick(|s, tab, _| {
        if let Some(drawer) = s.run_drawer.as_mut() {
            if drawer.tab == RunDrawerTab::Transcript
                && tab != drawer.tab
                && let Some(run) = &mut s.active_run
            {
                run.reader.pause_transcript();
            }
            drawer.tab = tab;
        }
    })
    .build(theme);

    col()
        .w_full()
        .px(16.0)
        .pb(8.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(strip)
}

fn result_tab_body(
    state: &AppState,
    drawer: &RunDrawerState,
    run_state: &RunState,
    detail: &RunDetailView,
    theme: &UsineTheme,
    drawer_overlays: &mut Vec<El>,
) -> El {
    let run = &detail.run;
    let mut inner = col()
        .key("run-drawer-result-body")
        .w_full()
        .min_w(0.0)
        .px(16.0)
        .pt(12.0)
        .pb(16.0)
        .gap(12.0);

    if let Some(form) = &drawer.editing
        && let Some(editor) = edit_and_retry_el(
            run,
            form,
            RunTarget::Drawer,
            state,
            theme,
            Some(drawer_overlays),
        )
    {
        inner = inner.child(editor);
    }

    if run.state == "Succeeded" {
        inner = inner.child(result_message_el(
            run.result_message.as_deref().unwrap_or(""),
            &run.repository,
            state,
            theme,
        ));
    } else if run.state == "Running" && wait_line(detail).is_none() {
        let document = reader_document_for(detail, run_state, state);
        if let Some(live_chapter) = document
            .chapters
            .iter()
            .rev()
            .find(|c| c.live)
            .or_else(|| document.chapters.last())
        {
            let mut live_col = col()
                .key("run-live-summary")
                .w_full()
                .min_w(0.0)
                .gap(12.0)
                .child(current_activity_el(live_chapter, state, theme));
            if let Some(banner) = provider_retry_banner_el(detail, theme) {
                live_col = live_col.child(banner);
            }
            if let Some(msg_card) = latest_run_message_el(detail, state, theme) {
                live_col = live_col.child(msg_card);
            }
            inner = inner.child(live_col);
        } else {
            inner = inner.child(run_summary_el(detail, state, theme));
        }
    } else {
        inner = inner.child(run_summary_el(detail, state, theme));
    }

    col()
        .key("run-drawer-result-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(inner)
        .scroll_bar_styled(theme.scroll_bar())
}

fn transcript_tab_body(
    state: &AppState,
    drawer: &RunDrawerState,
    detail: &RunDetailView,
    run_state: &RunState,
    theme: &UsineTheme,
) -> El {
    let document = reader_document_for(detail, run_state, state);
    let is_live = document.chapters.iter().any(|c| c.live)
        || matches!(
            detail.run.state.as_str(),
            "Running" | "Pending" | "Queued" | "Waiting"
        );

    let selection = super::detail::resolve_effective_selection(run_state, &document);
    let composer = session_composer_view(state, run_state, &document, &selection, theme);
    let stream_col = conversation_view(ConversationParams {
        state,
        detail,
        run_state,
        document: &document,
        compact: true,
        filter_attempt_id: None,
        filter_session_key: None,
        theme,
    })
    .key("run-drawer-transcript-body")
    .px(16.0)
    .py(12.0);

    let mut wrapper = col()
        .key("run-drawer-transcript-tab")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(
            col()
                .key("run-drawer-transcript-scroll")
                .w_full()
                .grow(1.0)
                .shrink()
                .min_h(0.0)
                .scroll(ScrollSpec {
                    stick_bottom: is_live,
                })
                .scroll_anchor()
                .drawn_rect_into(&run_state.reader.viewport)
                .on_at_bottom_if(|s: &mut AppState, at_bottom| s.transcript_bottom(at_bottom))
                .child(stream_col)
                .children(composer.map(|input| input.px(16.0).py(12.0)))
                .scroll_bar_styled(theme.scroll_bar()),
        );

    wrapper = wrapper.children(crate::ui::transcript::conversation::restore_position(
        run_state, &document,
    ));
    if let Some(pill) = update_navigation_el(
        "run-drawer-transcript-scroll",
        drawer.at_bottom,
        drawer.unread_count,
        true,
        theme,
    ) {
        wrapper = wrapper.child(pill);
    }

    wrapper
}

fn prompt_tab_body(task: &str, repository: &str, state: &AppState, theme: &UsineTheme) -> El {
    let md = run_markdown_el(
        task,
        repository,
        state,
        "run-drawer-prompt-md",
        false,
        theme,
    );

    col()
        .key("run-drawer-prompt-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(col().w_full().px(16.0).py(12.0).child(md))
        .scroll_bar_styled(theme.scroll_bar())
}

fn trigger_tab_body(detail: &RunDetailView, raw_open: bool, theme: &UsineTheme) -> El {
    col()
        .key("run-drawer-trigger-scroll")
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
                .px(16.0)
                .py(12.0)
                .child(event_document_el(detail, raw_open, theme)),
        )
        .scroll_bar_styled(theme.scroll_bar())
}

fn steer_footer(
    state: &AppState,
    drawer: &RunDrawerState,
    detail: &RunDetailView,
    project: &str,
    item_number: Option<u64>,
    theme: &UsineTheme,
) -> El {
    let proj_submit = project.to_owned();
    let rid_submit = detail.run.id.clone();
    let loop_submit = detail.run.loop_name.clone();
    let repo_submit = detail.run.repository.clone();

    let proj_btn = project.to_owned();
    let rid_btn = detail.run.id.clone();
    let loop_btn = detail.run.loop_name.clone();
    let repo_btn = detail.run.repository.clone();

    use crate::ui::conversations::{attachments::with_files, composer::place_notice};
    let empty_draft = !drawer.steer_files.can_send(&drawer.steer_input.text);
    let target = Composer::Steer(drawer.run_id.clone());
    let sends = state.can_send_from(&target);
    let notice = place_notice(state, &target, theme);
    let paste = target.clone();
    let sending = drawer.steer_sending;

    let send_btn = IconButton::new(&icons::SEND)
        .variant(IconButtonVariant::Contrast)
        .control_size(ControlSize::Small)
        .label("Send to supervisor")
        .help("Message the supervisor about this run")
        .disabled(state.is_messaging_from_run() || empty_draft || !sends)
        .on_press(move |s: &mut AppState| {
            submit_drawer_steer(s, &proj_btn, &rid_btn, &loop_btn, &repo_btn, item_number);
        })
        .build(&theme.kit)
        .key("run-drawer-steer-send");

    let composer = TextArea::new(&drawer.steer_input)
        .placeholder("Message the supervisor about this run")
        .width(None)
        .auto_grow(1, 4)
        .read_only(sending)
        .on_input_paste(move |s, content, tx| paste.paste(s, content, tx))
        .on_edit_opt(|s: &mut AppState| s.run_drawer.as_mut().map(|d| &mut d.steer_input))
        .on_submit(move |s: &mut AppState, _| {
            submit_drawer_steer(
                s,
                &proj_submit,
                &rid_submit,
                &loop_submit,
                &repo_submit,
                item_number,
            );
        })
        .trailing(send_btn)
        .build(&theme.kit)
        .key("run-drawer-steer-input");

    col()
        .key("run-drawer-steer-footer")
        .w_full()
        .px(16.0)
        .py(8.0)
        .fill(theme.colors.panel)
        .corners([0.0, 0.0, theme.kit.radius.lg, theme.kit.radius.lg])
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .children(notice.map(|notice| notice.pb(8.0)))
        .child(with_files(
            composer,
            target,
            &drawer.steer_files,
            sending,
            None,
            theme,
        ))
        .child(crate::ui::transcript::composer::message_keys(theme))
}

fn submit_drawer_steer(
    state: &mut AppState,
    project: &str,
    run_id: &str,
    loop_name: &str,
    repository: &str,
    item_number: Option<u64>,
) {
    let composer = Composer::Steer(run_id.to_owned());
    if !state.can_converse(Some(project))
        || !state.can_send_from(&composer)
        || state.is_messaging_from_run()
    {
        return;
    }
    let Some(drawer) = state.run_drawer.as_mut() else {
        return;
    };
    let draft = drawer.steer_input.text.trim().to_owned();
    if !drawer.steer_files.can_send(&draft) {
        return;
    }
    let uploads = drawer.steer_files.files.clone();
    drawer.steer_sending = true;
    drawer.action_error = None;

    let raw_title = match item_number {
        Some(n) => format!("{loop_name} run on #{n}"),
        None => format!("{loop_name} run"),
    };
    let title: String = raw_title.chars().take(200).collect();
    let preamble = format!("About the {loop_name} run {run_id} on {repository}:");
    let body = format!("{preamble}\n\n{draft}");

    state.send(AppCommand::CreateConversation {
        project: Some(project.to_owned()),
        title: Some(title),
        anchor: Some(ConversationAnchorPayload {
            kind: "run".to_owned(),
            reference: run_id.to_owned(),
        }),
        body,
        uploads,
        place: state.default_place_to_start(),
        origin: ConversationCreateOrigin::RunDrawer,
    });
}

#[cfg(test)]
mod tests;
