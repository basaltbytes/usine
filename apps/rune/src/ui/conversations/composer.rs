//! New-conversation setup view, shared `PanelFooter` gating, and thread follow-up composer.

use chrono::Utc;
use rune::{Color, Cursor, El, Key, KeyEvent, ScrollSpec, Tx, col, icon, row, text};
use rune_kit::{Callout, ControlSize, IconButton, IconButtonVariant, ScrollBar, TextArea};
use usine_rune_core::api::types::{ConversationView, draft_text};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin};
use usine_rune_core::conversations::PendingMessage;

use super::attachments::with_files;
use crate::state::{AppState, Composer};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::conversations::{handle_key as handle_conv_key, scope_display_name, scope_mark_el};
use crate::ui::markdown::sanitize_key_segment;

/// Renders the setup-required notice card when the supervisor has no configured harness yet.
pub fn setup_required_card(reason: &str, theme: &UsineTheme) -> El {
    let detail = if reason.trim().is_empty() {
        "Configure a supervisor harness to start conversations."
    } else {
        reason.trim()
    };
    Callout::warning()
        .title("Supervisor not set up")
        .description(detail)
        .build(&theme.kit)
        .key("conv-setup-required")
}

/// Renders the gated panel footer: setup-required card, refusal / read-only notice, or composer.
fn panel_footer_el(
    state: &AppState,
    read_only_reason: Option<&str>,
    composer_child: El,
    theme: &UsineTheme,
) -> Option<El> {
    let status = state.conversation_status.as_ref();
    let inner = if let Some(setup) = status.filter(|s| s.state == "setup-required") {
        setup_required_card(setup.reason.as_deref().unwrap_or(""), theme)
    } else if let Some(refused) = read_only_reason.or_else(|| status?.refusal.as_deref()) {
        text(refused.to_owned())
            .font(theme.kit.ty.ui)
            .color(theme.colors.subtext0)
            .wrap()
            .w_full()
    } else {
        status?;
        composer_child
    };

    Some(
        col()
            .w_full()
            .shrink_by(0.0)
            .px(16.0)
            .py(12.0)
            .fill(theme.colors.mantle)
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .child(col().w_full().max_w(760.0).self_center().child(inner)),
    )
}

fn access_notice_text(state: &AppState) -> String {
    let placement = state
        .conversation_status
        .as_ref()
        .and_then(|s| s.placement.as_deref());
    let tools = state
        .conversation_status
        .as_ref()
        .and_then(|s| s.tools.as_deref());
    match placement {
        Some("host") => {
            let mut msg = "The supervisor runs on this host with the harness's login and tools, like local runs. A change through usine runs only after a member allows it.".to_owned();
            if matches!(tools, Some("read" | "read-only")) {
                msg.push_str(" Read-only tool access is active.");
            }
            msg
        }
        _ => "Answers come from read access to runs, tasks, and the source. A change runs only after a member allows it.".to_owned(),
    }
}

/// Renders the "New conversation" view (shared by `Route::Conversations` and `ConversationPanel`).
pub fn new_conversation_view(
    state: &AppState,
    in_panel: bool,
    header_controls: Option<El>,
    theme: &UsineTheme,
) -> El {
    let selected_scope = state.default_new_conversation_scope();
    let mut projects = state.conversation_projects().peekable();
    let creating = state.conversation_ui.creating_pending.is_some();

    let back = in_panel.then(|| {
        IconButton::new(&icons::ARROW_LEFT)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("Back to conversations")
            .help("Back to conversations")
            .on_press(|s: &mut AppState| {
                s.return_panel_to_inbox();
            })
            .build(&theme.kit)
            .key("panel-new-back")
    });
    let header = super::pane_header(
        "New conversation",
        back,
        None,
        header_controls,
        in_panel,
        theme,
    );

    let mut scope_pills = row().w_full().gap(6.0).flex_wrap().center_y();

    let instance = state.can_converse(None);
    let has_choices = instance || projects.peek().is_some();
    if instance {
        scope_pills = scope_pills.child(scope_pill_el(
            state,
            None,
            selected_scope.is_none(),
            creating,
            theme,
        ));
    }
    for proj in projects {
        let pid = proj.project_id().into_owned();
        let active = selected_scope.as_deref() == Some(pid.as_str());
        scope_pills = scope_pills.child(scope_pill_el(state, Some(pid), active, creating, theme));
    }

    let scope_section = has_choices.then(|| {
        col()
            .w_full()
            .gap(6.0)
            .child(
                text("Scope")
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.subtext0),
            )
            .child(scope_pills)
    });

    let notice = row()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(8.0)
        .items_start()
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.surface0.alpha(0.32))
        .border(1.0, theme.colors.border_subtle)
        .child(
            row().pt(2.0).shrink_by(0.0).child(
                icon(&icons::INFO, 14.0)
                    .color(theme.colors.subtext0)
                    .a11y_hidden(),
            ),
        )
        .child(
            text(access_notice_text(state))
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .wrap()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        );

    let mut body_inner = col()
        .w_full()
        .max_w(760.0)
        .self_center()
        .px(16.0)
        .py(16.0)
        .gap(16.0)
        .children(scope_section)
        .child(notice);

    if let Some(pending) = &state.conversation_ui.creating_pending {
        body_inner = body_inner.child(optimistic_unsent_bubble(pending, theme));
    }

    let body_scroll = col()
        .key(if in_panel {
            "panel-new-conv-scroll"
        } else {
            "conv-new-scroll"
        })
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        .child(body_inner)
        .scroll_bar_styled(theme.scroll_bar());

    let files = &state.conversation_ui.new_files;
    let draft_empty = !files.can_send(&state.new_conversation_input.text);
    let send_disabled = creating || draft_empty;

    let send_btn = circular_action_button(
        if in_panel {
            "panel-new-conv-send"
        } else {
            "conv-new-send"
        },
        &icons::ARROW_UP,
        if creating { "Sending…" } else { "Send" },
        true,
        send_disabled,
        theme,
        move |s: &mut AppState| submit_new_conversation(s, in_panel),
    );

    let textarea = TextArea::new(&state.new_conversation_input)
        .placeholder("Ask about runs, tasks, or the source")
        .width(None)
        .auto_grow(2, 6)
        .read_only(creating)
        .on_input_paste(|s, content, tx| Composer::New.paste(s, content, tx))
        .on_edit(|s: &mut AppState| &mut s.new_conversation_input)
        .on_key_preview(|s: &mut AppState, ev: &KeyEvent, tx: &mut Tx| {
            ev.key == Key::Escape && handle_conv_key(s, ev, tx)
        })
        .on_submit(move |s: &mut AppState, _| submit_new_conversation(s, in_panel))
        .trailing(send_btn)
        .build(&theme.kit)
        .key(if in_panel {
            "panel-new-conv-input"
        } else {
            "conv-new-input"
        });

    let mut composer_col = col().w_full().gap(8.0);
    if let Some((title, detail)) = &state.conversation_ui.new_error {
        composer_col = composer_col.child(
            Callout::danger()
                .role("alert")
                .title(title.clone())
                .description(detail.clone())
                .build(&theme.kit)
                .key("conv-new-error"),
        );
    }
    composer_col = composer_col
        .child(with_files(textarea, Composer::New, files, creating, theme))
        .child(crate::ui::transcript::composer::shortcut_hint(theme));

    let mut root = col()
        .key(if in_panel {
            "panel-new-conv-view"
        } else {
            "conv-new-view"
        })
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .h_full()
        .min_h(0.0)
        .child(header)
        .child(body_scroll);

    let reason = if state.server.member_login.is_none() {
        Some("Read only. Posting needs a member sign-in".to_owned())
    } else if !has_choices {
        Some("Read only. Posting needs operate access on a project".to_owned())
    } else {
        read_only_reason(state, selected_scope.as_deref())
    };
    if let Some(footer) = panel_footer_el(state, reason.as_deref(), composer_col, theme) {
        root = root.child(footer);
    }

    root
}

fn scope_pill_el(
    state: &AppState,
    project: Option<String>,
    active: bool,
    disabled: bool,
    theme: &UsineTheme,
) -> El {
    let label = scope_display_name(state, project.as_deref());
    let key = match project.as_deref() {
        Some(pid) => format!("conv-scope-{}", sanitize_key_segment(pid)),
        None => "conv-scope-instance".to_owned(),
    };
    let fill = if active {
        theme.colors.mauve.alpha(0.18)
    } else {
        theme.colors.surface0.alpha(0.35)
    };
    let border = if active {
        tone_border(theme.colors.mauve)
    } else {
        theme.colors.border_input
    };
    let mut pill = row()
        .key(key)
        .h(28.0)
        .px(8.0)
        .gap(6.0)
        .center_y()
        .radius(999.0)
        .fill(fill)
        .border(1.0, border)
        .child(scope_mark_el(state, project.as_deref(), 14.0, theme))
        .child(
            text(label)
                .font(if active {
                    theme.kit.ty.small_medium
                } else {
                    theme.kit.ty.small
                })
                .color(if active {
                    theme.colors.text
                } else {
                    theme.colors.subtext1
                }),
        );

    if !disabled {
        let choice = project;
        pill = pill
            .hover(theme.colors.surface0.alpha(0.75))
            .cursor(Cursor::Pointer)
            .on_press(move |s: &mut AppState| {
                s.conversation_ui.selected_scope = Some(choice.clone());
            });
    } else {
        pill = pill.opacity(0.6);
    }

    pill
}

/// Renders the follow-up composer footer beneath a conversation thread, morphing Send -> Stop when
/// a turn is running and the draft is empty.
pub fn thread_composer_footer(
    state: &AppState,
    conv: &ConversationView,
    running_turn_id: Option<&str>,
    in_panel: bool,
    usage: Option<&usine_rune_core::conversations::ConversationUsage>,
    theme: &UsineTheme,
) -> Option<El> {
    let cid = conv.conversation.id.clone();
    let posting_in_flight = state.conversation_ui.posting_pending.contains_key(&cid);
    let empty = Default::default();
    let files = state
        .conversation_ui
        .reply_files
        .get(&cid)
        .unwrap_or(&empty);
    let draft_empty = !files.can_send(&state.composer_input.text);
    let show_stop =
        running_turn_id.is_some() && files.reading.is_none() && draft_empty && !posting_in_flight;

    let action_btn = if let Some(tid) = running_turn_id.filter(|_| show_stop) {
        let canceling = state.conversation_ui.canceling_turns.contains(tid);
        let cid_stop = cid.clone();
        let tid_stop = tid.to_owned();
        circular_action_button(
            if in_panel {
                "panel-conv-stop-btn"
            } else {
                "conv-stop-btn"
            },
            &icons::STOP_SQUARE,
            if canceling { "Stopping…" } else { "Stop" },
            false,
            canceling,
            theme,
            move |s: &mut AppState| {
                if s.conversation_ui.canceling_turns.contains(&tid_stop) {
                    return;
                }
                s.conversation_ui.cancel_errors.remove(&tid_stop);
                s.conversation_ui.canceling_turns.insert(tid_stop.clone());
                s.send(AppCommand::CancelConversationTurn {
                    conversation_id: cid_stop.clone(),
                    turn_id: tid_stop.clone(),
                });
            },
        )
    } else {
        let cid_send = cid.clone();
        circular_action_button(
            if in_panel {
                "panel-conv-send-btn"
            } else {
                "conv-send-btn"
            },
            &icons::ARROW_UP,
            if posting_in_flight {
                "Sending…"
            } else {
                "Send"
            },
            true,
            posting_in_flight || draft_empty,
            theme,
            move |s: &mut AppState| submit_thread_message(s, &cid_send),
        )
    };

    let placeholder = if running_turn_id.is_some() {
        "Ask a follow-up, queued after the running turn"
    } else {
        "Ask about runs, tasks, or the source"
    };

    let cid_submit = cid.clone();
    let target = Composer::Reply(cid.clone());
    let textarea = TextArea::new(&state.composer_input)
        .placeholder(placeholder)
        .width(None)
        .auto_grow(2, 6)
        .read_only(posting_in_flight)
        .on_input_paste(move |s, content, tx| target.paste(s, content, tx))
        .on_edit(|s: &mut AppState| &mut s.composer_input)
        .on_key_preview(|s: &mut AppState, ev: &KeyEvent, tx: &mut Tx| {
            ev.key == Key::Escape && handle_conv_key(s, ev, tx)
        })
        .on_submit(move |s: &mut AppState, _| submit_thread_message(s, &cid_submit))
        .trailing(action_btn)
        .build(&theme.kit)
        .key(if in_panel {
            "panel-conv-composer-input"
        } else {
            "conv-composer-input"
        });

    let mut composer_col = col().w_full().gap(8.0);
    if let Some((title, detail)) = state.conversation_ui.send_errors.get(&cid) {
        composer_col = composer_col.child(
            Callout::danger()
                .role("alert")
                .title(title.clone())
                .description(detail.clone())
                .build(&theme.kit)
                .key("conv-send-error"),
        );
    }

    for turn in &conv.turns {
        if let Some(err) = state.conversation_ui.cancel_errors.get(&turn.id) {
            composer_col = composer_col.child(
                Callout::danger()
                    .role("alert")
                    .title("Could not cancel turn")
                    .description(err.clone())
                    .build(&theme.kit)
                    .key(format!(
                        "conv-cancel-err-{}",
                        sanitize_key_segment(&turn.id)
                    )),
            );
        }
    }

    composer_col = composer_col
        .child(with_files(
            textarea,
            Composer::Reply(cid),
            files,
            posting_in_flight,
            theme,
        ))
        .child(crate::ui::transcript::composer::shortcut_hint(theme));

    if let Some(meter) = usage.and_then(|usage| super::usage::context_meter(usage, theme)) {
        composer_col = composer_col.child(meter);
    }
    let reason = read_only_reason(state, conv.conversation.project_scope());
    panel_footer_el(state, reason.as_deref(), composer_col, theme)
}

pub(crate) fn read_only_reason(state: &AppState, project: Option<&str>) -> Option<String> {
    (!state.can_converse(project)).then(|| {
        format!(
            "Read only. Posting needs operate access on {}",
            scope_display_name(state, project)
        )
    })
}

fn submit_new_conversation(state: &mut AppState, in_panel: bool) {
    if !Composer::New.can_post(state) || state.conversation_ui.creating_pending.is_some() {
        return;
    }
    let body = state.new_conversation_input.text.trim().to_owned();
    let files = &state.conversation_ui.new_files;
    if !files.can_send(&body) {
        return;
    }
    let uploads = files.files.clone();
    let project = state.default_new_conversation_scope();
    let author = state
        .server
        .member_login
        .clone()
        .unwrap_or_else(|| "You".to_owned());
    let origin = if in_panel {
        ConversationCreateOrigin::Panel
    } else {
        ConversationCreateOrigin::Page
    };
    state.conversation_ui.new_error = None;
    state.conversation_ui.last_new_draft = body.clone();
    state.conversation_ui.creating_pending = Some(PendingMessage {
        body: draft_text(&body, &uploads),
        author,
        created_at: Utc::now().to_rfc3339(),
    });
    state.new_conversation_input = rune::TextEdit::default();
    state.send(AppCommand::CreateConversation {
        project,
        title: None,
        anchor: None,
        body,
        uploads,
        origin,
    });
}

fn submit_thread_message(state: &mut AppState, conversation_id: &str) {
    if !Composer::Reply(conversation_id.to_owned()).can_post(state)
        || state
            .conversation_ui
            .posting_pending
            .contains_key(conversation_id)
    {
        return;
    }
    let body = state.composer_input.text.trim().to_owned();
    let files = state
        .conversation_ui
        .reply_files
        .entry(conversation_id.to_owned())
        .or_default();
    if !files.can_send(&body) {
        return;
    }
    let uploads = files.files.clone();
    let author = state
        .server
        .member_login
        .clone()
        .unwrap_or_else(|| "You".to_owned());
    state.conversation_ui.send_errors.remove(conversation_id);
    state
        .conversation_ui
        .composer_drafts
        .remove(conversation_id);
    state
        .conversation_ui
        .last_post_draft
        .insert(conversation_id.to_owned(), body.clone());
    state.conversation_ui.posting_pending.insert(
        conversation_id.to_owned(),
        PendingMessage {
            body: draft_text(&body, &uploads),
            author,
            created_at: Utc::now().to_rfc3339(),
        },
    );
    state.composer_input = rune::TextEdit::default();
    state.send(AppCommand::SendConversationMessage {
        conversation_id: conversation_id.to_owned(),
        body,
        uploads,
    });
}

fn circular_action_button(
    key: &str,
    glyph: &'static rune::Icon,
    label: &'static str,
    primary: bool,
    disabled: bool,
    theme: &UsineTheme,
    on_press: impl Fn(&mut AppState) + 'static,
) -> El {
    let (bg, hover_bg, fg): (Color, Color, Color) = if primary {
        if disabled {
            (
                theme.colors.surface1.alpha(0.55),
                theme.colors.surface1.alpha(0.55),
                theme.colors.overlay0,
            )
        } else {
            (
                theme.colors.mauve,
                theme.colors.mauve.alpha(0.88),
                theme.colors.crust,
            )
        }
    } else if disabled {
        (
            theme.colors.surface1.alpha(0.55),
            theme.colors.surface1.alpha(0.55),
            theme.colors.overlay0,
        )
    } else {
        (
            theme.colors.run_failed.alpha(0.20),
            theme.colors.run_failed.alpha(0.32),
            theme.colors.run_failed,
        )
    };

    let mut btn = row()
        .key(key)
        .size(30.0, 30.0)
        .center()
        .shrink_by(0.0)
        .radius(999.0)
        .fill(bg)
        .label(label)
        .help(label)
        .child(icon(glyph, 14.0).color(fg));

    if !primary && !disabled {
        btn = btn.border(1.0, tone_border(theme.colors.run_failed));
    }

    if !disabled {
        btn = btn
            .hover(hover_bg)
            .cursor(Cursor::Pointer)
            .on_press(on_press);
    }

    btn
}

fn optimistic_unsent_bubble(pending: &PendingMessage, theme: &UsineTheme) -> El {
    row()
        .key("conv-new-pending-bubble")
        .w_full()
        .justify_end()
        .child(
            col()
                .max_w(520.0)
                .gap(4.0)
                .items_end()
                .opacity(0.60)
                .child(
                    col()
                        .px(12.0)
                        .py(8.0)
                        .radius(theme.kit.radius.md)
                        .fill(theme.colors.surface0.alpha(0.70))
                        .border(1.0, theme.colors.border_subtle)
                        .child(
                            text(pending.body.clone())
                                .font(theme.kit.ty.ui)
                                .color(theme.colors.text)
                                .wrap(),
                        ),
                )
                .child(
                    text("Not sent")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                ),
        )
}
